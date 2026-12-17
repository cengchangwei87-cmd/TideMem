/**
 * TideMem 真实聊天回放脚本
 *
 * 用途：用 benchmark-chat-export-20261216.jsonl 验证完整链路
 *   runTopicTurn（embed + ACT-R） → runDailyPipeline（日记） → runWeeklyPipeline（周信）
 *
 * 运行方式：
 *   TIDEMEM_DEEPSEEK_KEY=sk-xxx TIDEMEM_DASHSCOPE_KEY=sk-yyy \
 *     node scripts/replay-benchmark.mjs [--dry-run] [--limit N] [--day N]
 *
 *   --dry-run   只跑 embed + topic，跳过 LLM 日记/周信生成
 *   --limit N   只处理前 N 条 user 消息（默认全量）
 *   --day N     只处理第 N 天（1-18），用于单日调试
 *
 * 输出：
 *   D:\记忆系统2.0\data\replay-{timestamp}.db  — 完整的 TideMemStore
 *   控制台：每轮 topic 命中/新建/复活/失鲜，日/周 pipeline 结果摘要
 */

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '..');

// ---- 解析命令行参数 ----
const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const limitIdx = args.indexOf('--limit');
const LIMIT = limitIdx >= 0 ? parseInt(args[limitIdx + 1]) : Infinity;
const dayIdx = args.indexOf('--day');
const ONLY_DAY = dayIdx >= 0 ? parseInt(args[dayIdx + 1]) : null;

const JSONL = resolve(ROOT, 'data/benchmark-import/chat_history.jsonl');
const DB_PATH = resolve(ROOT, `data/replay-${Date.now()}.db`);

console.log(`\n${'='.repeat(60)}`);
console.log(`TideMem 真实聊天回放`);
console.log(`  模式: ${DRY_RUN ? 'dry-run（跳过LLM生成）' : '完整链路'}`);
console.log(`  消息上限: ${LIMIT === Infinity ? '全量' : LIMIT}`);
console.log(`  仅第${ONLY_DAY ? ONLY_DAY + '天' : '全部天'}`);
console.log(`  DB: ${DB_PATH}`);
console.log(`${'='.repeat(60)}\n`);

// ---- 加载模块 ----
const { TideMemStore } = await import('../src/store.mjs');
const { runTopicTurn, runDailyPipeline, runWeeklyPipeline } = await import('./runner.mjs');

const store = new TideMemStore(DB_PATH);
const SCOPE = 'general';
const COMPANION = '浅川秋';

// ---- 读取并按天分组 ----
async function loadMessages() {
  const lines = [];
  const rl = createInterface({ input: createReadStream(JSONL), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    lines.push(JSON.parse(line));
  }
  return lines;
}

function groupByDay(messages) {
  const days = new Map(); // 'YYYY-MM-DD' -> { messages, dayLabel, firstMs, lastMs }
  for (const msg of messages) {
    const date = msg.timestamp.slice(0, 10); // 'YYYY-MM-DD'
    if (!days.has(date)) {
      const dow = ['日','一','二','三','四','五','六'][new Date(msg.timestamp).getDay()];
      days.set(date, { messages: [], dayLabel: `${date} 周${dow}`, firstMs: msg.timestamp_ms, lastMs: msg.timestamp_ms });
    }
    const d = days.get(date);
    d.messages.push(msg);
    d.lastMs = msg.timestamp_ms;
  }
  return [...days.entries()].sort(([a], [b]) => a.localeCompare(b));
}

// ---- 统计结构 ----
const stats = {
  totalUserMsgs: 0, totalEmbedCalls: 0,
  totalMatched: 0, totalRevived: 0, totalCreated: 0, totalEvicted: 0, totalStale: 0,
  embedErrors: 0, topicErrors: 0, dailyOk: 0, weeklyOk: 0, dailyErrors: 0, weeklyErrors: 0,
  topicGrowth: [], // {day, working, cold}
};

// ---- 主回放循环 ----
const allMessages = await loadMessages();
console.log(`已读取 ${allMessages.length} 条消息`);
const days = groupByDay(allMessages);
console.log(`共 ${days.length} 天，从 ${days[0][0]} 到 ${days[days.length - 1][0]}\n`);

// 按周分组（周日到周六，或按实际7天窗口）
const weeklyGroups = []; // [{weekLabel, days[]}]
let curWeek = null;
for (const [i, [date, dayData]] of days.entries()) {
  const dow = new Date(date + 'T00:00:00+08:00').getDay(); // 0=Sun
  if (!curWeek || dow === 1) { // 周一起新周
    if (curWeek) weeklyGroups.push(curWeek);
    curWeek = { weekLabel: `${date} 起的一周`, days: [] };
  }
  curWeek.days.push([date, dayData]);
}
if (curWeek) weeklyGroups.push(curWeek);
console.log(`按周分组：共 ${weeklyGroups.length} 周\n`);

let userTurnNo = 0;
let processedUserMsgs = 0;

for (const [dayIdx2, [date, dayData]] of days.entries()) {
  if (ONLY_DAY !== null && dayIdx2 + 1 !== ONLY_DAY) continue;

  console.log(`\n${'─'.repeat(50)}`);
  console.log(`📅 第 ${dayIdx2 + 1} 天：${dayData.dayLabel}（${dayData.messages.length} 条消息）`);

  const userMsgs = dayData.messages.filter((m) => m.role === 'user' && m.content.trim().length > 2);
  const assistantMsgs = dayData.messages.filter((m) => m.role === 'assistant');
  const todayConversation = dayData.messages
    .map((m) => `[${m.role === 'user' ? '主人' : '她'}] ${m.content.slice(0, 200)}`)
    .join('\n');

  let dayMatched = 0, dayRevived = 0, dayCreated = 0, dayEvicted = 0, dayStale = 0;

  for (const msg of userMsgs) {
    if (processedUserMsgs >= LIMIT) break;
    userTurnNo++;
    processedUserMsgs++;
    stats.totalUserMsgs++;

    // 用 user message content 作为 dryTopic（真实场景应由小模型提取，这里直接用原文）
    const dryTopic = msg.content.trim().slice(0, 120);
    // 过滤纯亲密氛围短句（<5字 或 只含表情/数字）
    const isAtmosphere = dryTopic.length < 5 || /^[\u2764\u{1F300}-\u{1FFFF}0-9\s]+$/u.test(dryTopic);

    let topicResult = { matched: [], revived: [], created: null, evicted: [], staleCardTopicIds: [] };
    if (!isAtmosphere) {
      try {
        stats.totalEmbedCalls++;
        topicResult = await runTopicTurn(store, {
          scope: SCOPE, turnNo: userTurnNo, dryTopic, nowMs: msg.timestamp_ms
        });
      } catch (err) {
        stats.topicErrors++;
        console.error(`  ❌ [T${userTurnNo}] topic错误：${err.message.slice(0, 80)}`);
        continue;
      }
    }

    dayMatched += topicResult.matched?.length || 0;
    dayRevived += topicResult.revived?.length || 0;
    if (topicResult.created) dayCreated++;
    dayEvicted += topicResult.evicted?.length || 0;
    dayStale += topicResult.staleCardTopicIds?.length || 0;

    // 打印有意义的事件
    if (topicResult.created) {
      console.log(`  ✨ [T${userTurnNo}] 新建话题: 「${topicResult.created.title}」`);
    }
    if (topicResult.revived?.length) {
      for (const r of topicResult.revived) console.log(`  🔄 [T${userTurnNo}] 复活话题: 「${r.title}」`);
    }
    if (topicResult.evicted?.length) {
      for (const e of topicResult.evicted) console.log(`  ❄️ [T${userTurnNo}] 冷区: 「${e.title}」`);
    }
    if (topicResult.staleCardTopicIds?.length) {
      for (const id of topicResult.staleCardTopicIds) {
        const t = store.getTopic(id);
        console.log(`  ⚠️ [T${userTurnNo}] 卡片失鲜: 「${t?.title || id}」`);
      }
    }
  }

  // 本日汇总
  const workingNow = store.listTopics(SCOPE, 'working').length;
  const coldNow = store.listTopics(SCOPE, 'cold').length;
  stats.topicGrowth.push({ day: date, working: workingNow, cold: coldNow });

  console.log(`  📊 当日：命中${dayMatched} 复活${dayRevived} 新建${dayCreated} 冷区${dayEvicted} 失鲜${dayStale}`);
  console.log(`  📦 话题库：working=${workingNow}  cold=${coldNow}  合计=${workingNow + coldNow}`);

  stats.totalMatched += dayMatched;
  stats.totalRevived += dayRevived;
  stats.totalCreated += dayCreated;
  stats.totalEvicted += dayEvicted;
  stats.totalStale += dayStale;

  if (processedUserMsgs >= LIMIT) {
    console.log('\n（达到 --limit 上限，提前结束）');
    break;
  }

  // ── 日记 Pipeline ──
  if (!DRY_RUN && userMsgs.length > 0) {
    console.log(`  📝 运行日记 Pipeline（${date}）…`);
    try {
      const jRes = await runDailyPipeline(store, {
        companionName: COMPANION,
        dateLabel: dayData.dayLabel,
        todayConversation,
        scope: SCOPE,
        nowMs: dayData.lastMs
      });
      if (jRes.skipped) {
        console.log(`  ⏭️ 日记跳过（无内容）`);
      } else {
        stats.dailyOk++;
        console.log(`  ✅ 日记已落库：${jRes.journalId}（${jRes.journalText.length} 字）`);
        if (jRes.impressionReviewResult?.ok) {
          const r = jRes.impressionReviewResult;
          console.log(`  🧠 印象复核：确认${r.confirmed?.length||0} 修订${r.revised?.length||0} 新增${r.added?.length||0}`);
        }
      }
    } catch (err) {
      stats.dailyErrors++;
      console.error(`  ❌ 日记Pipeline失败：${err.message.slice(0, 100)}`);
    }
  }
}

// ── 周信 Pipeline（每周末跑一次）──
if (!DRY_RUN && ONLY_DAY === null) {
  for (const wg of weeklyGroups) {
    console.log(`\n${'─'.repeat(50)}`);
    console.log(`📮 周信 Pipeline：${wg.weekLabel}`);
    const lastDay = wg.days[wg.days.length - 1];
    const weekEndMs = lastDay[1].lastMs;
    try {
      const wRes = await runWeeklyPipeline(store, {
        companionName: COMPANION,
        weekLabel: wg.weekLabel,
        scope: SCOPE,
        nowMs: weekEndMs
      });
      stats.weeklyOk++;
      console.log(`  ✅ 周信已落库：${wRes.letterId}（${wRes.letterText.length} 字）`);
      console.log(`     编译提案 ${wRes.compilationResults.length} 条，Trial 决断 ${wRes.trialDecisionResults.length} 条`);
    } catch (err) {
      stats.weeklyErrors++;
      console.error(`  ❌ 周信Pipeline失败：${err.message.slice(0, 100)}`);
    }
  }
}

// ── 最终汇总 ──
console.log(`\n${'='.repeat(60)}`);
console.log(`📈 回放完毕`);
console.log(`  处理 user 消息: ${stats.totalUserMsgs}`);
console.log(`  embed 调用: ${stats.totalEmbedCalls}`);
console.log(`  embed 错误: ${stats.embedErrors}，topic 错误: ${stats.topicErrors}`);
console.log(`  话题命中: ${stats.totalMatched}  复活: ${stats.totalRevived}  新建: ${stats.totalCreated}`);
console.log(`  冷区挤出: ${stats.totalEvicted}  卡片失鲜: ${stats.totalStale}`);
console.log(`  日记 ok/err: ${stats.dailyOk}/${stats.dailyErrors}`);
console.log(`  周信 ok/err: ${stats.weeklyOk}/${stats.weeklyErrors}`);

// 话题增长曲线
console.log(`\n📊 话题库每日增长：`);
for (const r of stats.topicGrowth) {
  const bar = '█'.repeat(Math.min(40, Math.round((r.working + r.cold) / 2)));
  console.log(`  ${r.day}  working=${String(r.working).padStart(3)}  cold=${String(r.cold).padStart(3)}  ${bar}`);
}

// 最终 working 话题列表（按激活值排序）
const finalWorking = store.listTopics(SCOPE, 'working')
  .sort((a, b) => (b.activation ?? 0) - (a.activation ?? 0))
  .slice(0, 20);
console.log(`\n🏆 最终 working 话题 Top-${finalWorking.length}（按激活值）：`);
for (const t of finalWorking) {
  const badge = t.value_class === 'important' ? '★' : ' ';
  console.log(`  ${badge} [${(t.activation ?? 0).toFixed(2).padStart(6)}] ${t.title}`);
}

console.log(`\n  DB 已保存至：${DB_PATH}`);
console.log(`${'='.repeat(60)}\n`);
