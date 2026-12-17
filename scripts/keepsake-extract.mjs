/**
 * 离线纪念盒候选提取
 * 对每天的对话，让 LLM 从中选出最值得收入纪念盒的一两句原话，写入 keepsakes 表。
 *
 * 判断标准（prompt 里说明）：
 *   1. 情感独特：这句话的情绪密度、表达方式在 18 天里是有个性的，不是泛泛的日常
 *   2. 有原话价值：是对方（用户）的原话，不是复述总结
 *   3. 记住后有用：以后对话里能自然地接上、引用、体现记忆
 *
 * 用法：
 *   TIDEMEM_DEEPSEEK_KEY=sk-xxx node scripts/keepsake-extract.mjs [--dry-run] [--day N]
 *
 * 输出：写入 replay-1797490423938.db 的 keepsakes 表，每天最多 2 条，addedBy='her'
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB_PATH = path.resolve(ROOT, 'data/replay-1797490423938.db');
const JSONL = path.resolve(ROOT, 'data/benchmark-import/chat_history.jsonl');

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const dayIdx = args.indexOf('--day');
const ONLY_DAY = dayIdx >= 0 ? parseInt(args[dayIdx + 1]) : null;
const MAX_PER_DAY = 2;

const { TideMemStore } = await import('../src/store.mjs');
const { chatRetry } = await import('../src/llm-client.mjs');

// ---- 加载消息 ----
async function loadMessages() {
  const lines = [];
  const rl = createInterface({ input: createReadStream(JSONL), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim()) lines.push(JSON.parse(line));
  }
  return lines;
}

const allMsgs = await loadMessages();
console.log(`加载 ${allMsgs.length} 条消息`);

// 按天分组（用时间戳转本地日期）
function toDateKey(tsMs) {
  return new Date(tsMs).toISOString().slice(0, 10);
}

const days = new Map();
for (const msg of allMsgs) {
  const ts = msg.timestamp_ms || (msg.timestamp ? new Date(msg.timestamp).getTime() : null);
  if (!ts) continue;
  const dk = toDateKey(ts);
  if (!days.has(dk)) days.set(dk, []);
  days.get(dk).push({ ...msg, _ts: ts });
}
const sortedDays = [...days.keys()].sort();
console.log(`天数: ${sortedDays.length}，首天: ${sortedDays[0]}，末天: ${sortedDays.at(-1)}`);

// ---- 构建判断 prompt ----
function buildPrompt(dayMsgs) {
  // 只用 user 消息，每条截到 150 字
  const userMsgsFiltered = dayMsgs
    .filter(m => m.role === 'user')
    .map(m => `[${m.seq}] ${String(m.content || '').slice(0, 150)}`)
    .join('\n');

  return `你是一个记忆整理助手。以下是某天的全部用户发言（seq 是消息序号）：

${userMsgsFiltered}

请从中找出最多 2 句最值得永久收藏的原话，判断标准：
1. 情感浓度高：这句话有独特的情绪密度，不是泛泛日常
2. 有原话价值：是用户真实说出的话，不是陈述事实
3. 以后有用：以后对话里能自然引用，体现真实记忆

以 JSON 数组输出，每条格式：
{"seq": 消息序号, "title": "5字以内的记忆标题", "quotes": "原话原文（最多80字）", "her_feeling": "记录这句话时你（AI）内心的一句感受（最多30字）"}

如果当天没有符合条件的话，返回空数组 []。
只输出 JSON 数组，不要其他文字。`;
}

// ---- 主流程 ----
const store = new TideMemStore(DB_PATH);
const SCOPE = 'general';

let totalInserted = 0;
let daysDone = 0;

for (const [dayIdx2, dayKey] of sortedDays.entries()) {
  if (ONLY_DAY !== null && dayIdx2 + 1 !== ONLY_DAY) continue;
  const dayMsgs = days.get(dayKey);
  const userCount = dayMsgs.filter(m => m.role === 'user').length;
  if (userCount === 0) continue;

  console.log(`\n[${dayIdx2 + 1}/${sortedDays.length}] ${dayKey}（${userCount} 条用户消息）`);

  if (DRY_RUN) {
    console.log(`  [dry-run] 跳过 LLM 调用`);
    daysDone++;
    continue;
  }

  const prompt = buildPrompt(dayMsgs);
  let raw;
  try {
    raw = await chatRetry(prompt, { model: 'deepseek-chat', maxTokens: 500 });
  } catch (err) {
    console.warn(`  LLM 调用失败：${err.message}，跳过`);
    continue;
  }

  // 解析 JSON
  let items;
  try {
    const jsonStr = raw.match(/\[[\s\S]*\]/)?.[0] || '[]';
    items = JSON.parse(jsonStr);
    if (!Array.isArray(items)) items = [];
  } catch (err) {
    console.warn(`  JSON 解析失败：${err.message}，raw=${raw.slice(0, 100)}`);
    items = [];
  }

  // 限制每天最多 MAX_PER_DAY 条
  const toInsert = items.slice(0, MAX_PER_DAY);
  for (const item of toInsert) {
    if (!item.seq || !item.title || !item.quotes) continue;
    const refMsg = dayMsgs.find(m => m.seq == item.seq);
    const occurredAt = refMsg?._ts || dayMsgs[0]?._ts || Date.now();

    // 写入前查重：相同原话已存在就跳过（不同 UUID 不会触发 OR IGNORE）
    const dup = store.db.prepare(`SELECT id FROM quote_archive WHERE quotes = ? LIMIT 1`).get(String(item.quotes).slice(0, 200));
    if (dup) {
      console.log(`  ↷ 已存在，跳过：${String(item.quotes).slice(0, 30)}`);
      continue;
    }

    try {
      store.insertQuoteArchive({
        id: randomUUID(),
        scope: SCOPE,
        source: 'backfill',
        occurred_at: occurredAt,
        turn_seq: Number(item.seq) || null,
        title: String(item.title).slice(0, 20),
        quotes: String(item.quotes).slice(0, 200),
        her_feeling: String(item.her_feeling || '').slice(0, 50),
        created_at: Date.now()
      });
      totalInserted++;
      console.log(`  ✓ [${item.seq}] "${item.title}" — ${item.quotes.slice(0, 40)}`);
    } catch (err) {
      console.warn(`  写入异常：${err.message}`);
    }
  }

  if (toInsert.length === 0) {
    console.log(`  当天无符合条件的原话`);
  }

  daysDone++;
  // 避免 API 频控
  await new Promise(r => setTimeout(r, 300));
}

const final = store.db.prepare('SELECT COUNT(*) c FROM quote_archive').get();
console.log(`\n提取完成：写入 ${totalInserted} 条，历史精华档案当前总数 ${final.c}`);
store.close();
