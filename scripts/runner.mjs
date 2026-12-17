/**
 * TideMem 离线管线运行器（runner）
 *
 * 把 dreaming.mjs 里空挂着的"执笔"步骤全部接上真实 LLM 调用，
 * 并附带一个端到端冒烟测试脚本（直接 node scripts/runner.mjs 运行）。
 *
 * 覆盖的三条管线：
 *  1. 每日日记（daily journal）：用 DeepSeek 写今天的第一人称日记并存库
 *  2. 每周周信（weekly letter）：用 DeepSeek 写周信、自动过免疫闸口、进 Trial
 *  3. 对话 next_action 异步抽取：回复后异步用 DeepSeek 抽 JSON 存库
 *
 * 用法：
 *   TIDEMEM_DEEPSEEK_KEY=sk-xxx TIDEMEM_DASHSCOPE_KEY=sk-yyy node scripts/runner.mjs
 *   或在宿主系统中 import { runDailyPipeline, runWeeklyPipeline, runAsyncNextAction } from './runner.mjs'
 */

import { TideMemStore } from '../src/store.mjs';
import { runDailyDreaming, prepareWeeklyDreaming, commitWeeklyDreaming } from '../src/dreaming.mjs';
import { buildAsyncNextActionPrompt, parseAsyncNextActionOutput, recordNextAction } from '../src/next-action.mjs';
import { buildImpressionReviewPrompt, applyImpressionReview } from '../src/impressions.mjs';
import { writeSelfJournal } from '../src/self-compile.mjs';
import { chatRetry, embed } from '../src/llm-client.mjs';
import { recordTopicTurn } from '../src/topics.mjs';
import { runTopicMerge } from '../src/topic-merge.mjs';

const SCOPE = 'general';

/**
 * 每日日记管线：
 *  1. runDailyDreaming 拿到 dailyJournalPrompt 和 impressionReviewPrompt
 *  2. 把 dailyJournalPrompt 喂给 DeepSeek，得到日记正文
 *  3. 把日记存入 store.insertSelfJournal
 *  4. 若有印象复核 prompt，同步用 DeepSeek 跑复核并存库
 *
 * @param {TideMemStore} store
 * @param {object} opts
 * @param {string} opts.companionName
 * @param {string} opts.dateLabel   例如 "2026-12-17 周三"
 * @param {string} opts.todayConversation  今天对话原文
 * @param {number} [opts.nowMs]
 * @returns {Promise<{ journalId: string, journalText: string, impressionReviewResult: any }>}
 */
export async function runDailyPipeline(store, {
  companionName = '浅川秋',
  dateLabel = '',
  todayConversation = '',
  scope = SCOPE,
  nowMs = Date.now()
}) {
  if (!todayConversation.trim()) {
    return { journalId: null, journalText: '', impressionReviewResult: null, skipped: true };
  }

  const { dailyJournalPrompt, impressionReviewPrompt } = runDailyDreaming(store, {
    scope,
    companionName,
    dateLabel,
    todayConversation,
    nowMs
  });

  // 1. 写日记（经 writeSelfJournal 过防驯化闸口）
  if (!dailyJournalPrompt) {
    return { journalId: null, journalText: '', impressionReviewResult: null, skipped: true };
  }

  console.log('[runner] 正在生成每日日记…');
  const journalText = await chatRetry(dailyJournalPrompt, {
    temperature: 0.75,
    maxTokens: 2048
  });

  const journalId = `journal:${scope}:${nowMs}`;
  const journalRes = writeSelfJournal(store, {
    id: journalId,
    scope,
    entryText: journalText,
    modality: 'real',
    nowMs
  });
  if (!journalRes.ok) {
    throw new Error(`日记落库失败：${journalRes.reason || JSON.stringify(journalRes).slice(0, 200)}`);
  }
  console.log(`[runner] 日记已写入：${journalId}（${journalText.length} 字）`);

  // 2. 印象复核（可选）
  let impressionReviewResult = null;
  if (impressionReviewPrompt) {
    console.log('[runner] 正在运行印象复核…');
    try {
      const reviewRaw = await chatRetry(impressionReviewPrompt, {
        temperature: 0.3,
        maxTokens: 1024
      });
      impressionReviewResult = applyImpressionReview(store, reviewRaw, { nowMs });
      console.log(`[runner] 印象复核完成：${JSON.stringify(impressionReviewResult).slice(0, 200)}`);
    } catch (err) {
      console.warn('[runner] 印象复核失败（非致命）：', err.message);
    }
  }

  return { journalId, journalText, impressionReviewResult };
}

/**
 * 每周周信管线：
 *  1. prepareWeeklyDreaming 拿到 weeklyLetterPrompt 和 journalIds
 *  2. 把 prompt 喂给 DeepSeek，得到周信全文（含可选 <tidemem_compile> 块）
 *  3. commitWeeklyDreaming（saveWeeklyLetter）：落盘 + 旧信归档 + Trial 处理
 *
 * @returns {Promise<{ letterId: string, letterText: string, compilationResults: any[], trialDecisionResults: any[] }>}
 */
export async function runWeeklyPipeline(store, {
  companionName = '浅川秋',
  weekLabel = '本周',
  scope = SCOPE,
  nowMs = Date.now()
}) {
  const { weeklyLetterPrompt, journalIds, pendingTrials, spotCheckTargets } = prepareWeeklyDreaming(store, {
    scope,
    companionName,
    weekLabel
  });

  console.log(`[runner] 正在写周信（本周日记 ${journalIds.length} 篇，待复盘 Trial ${pendingTrials.length} 条）…`);
  const rawLetterText = await chatRetry(weeklyLetterPrompt, {
    temperature: 0.72,
    maxTokens: 4096
  });

  const letterId = `letter:${scope}:${nowMs}`;
  const result = commitWeeklyDreaming(store, {
    id: letterId,
    scope,
    weekLabel,
    rawLetterText,
    journalIds,
    nowMs
  });

  if (!result.ok) {
    throw new Error(`周信落盘失败：${result.reason}`);
  }

  console.log(`[runner] 周信已写入：${letterId}（${rawLetterText.length} 字，编译提案 ${result.compilationResults.length} 条，Trial 决断 ${result.trialDecisionResults.length} 条）`);
  if (spotCheckTargets.length > 0) {
    console.log(`[runner] 底片抽查目标（防漂移）：${spotCheckTargets.map((t) => t.text.slice(0, 30)).join(' | ')}`);
  }

  return {
    letterId,
    letterText: result.letter.letter_text,
    compilationResults: result.compilationResults,
    trialDecisionResults: result.trialDecisionResults
  };
}

/**
 * 对话 next_action 异步抽取管线：
 *  主模型流式回复结束后，异步调用 DeepSeek 轻量抽取 next_action JSON，存库。
 *
 * @param {TideMemStore} store
 * @param {object} opts
 * @param {string} opts.branchId
 * @param {number} opts.turnNo
 * @param {string} opts.userMessage
 * @param {string} opts.assistantReply
 * @param {number} [opts.nowMs]
 * @returns {Promise<{ shouldPromoteToThread: boolean, repeatCount: number } | null>}
 */
export async function runAsyncNextAction(store, {
  branchId,
  turnNo,
  userMessage,
  assistantReply,
  scope = SCOPE,
  nowMs = Date.now()
}) {
  const prevRecord = store.getNextAction(branchId);
  const prevNextAction = prevRecord?.text || '';

  const prompt = buildAsyncNextActionPrompt({ userMessage, assistantReply, prevNextAction });

  let rawOutput;
  try {
    rawOutput = await chatRetry(prompt, {
      temperature: 0.3,
      maxTokens: 256,
      model: 'deepseek-chat'
    });
  } catch (err) {
    console.warn('[runner] next_action 抽取失败（非致命）：', err.message);
    return null;
  }

  const payload = parseAsyncNextActionOutput(rawOutput);
  if (!payload) {
    console.warn('[runner] next_action 解析失败，原始输出：', rawOutput?.slice(0, 200));
    return null;
  }

  const result = recordNextAction(store, { branchId, turnNo, nowMs, payload, scope });
  return result;
}

/**
 * 每日话题合并管线（建议在每日 pipeline 结束后调用）：
 *  扫描全量话题，把语义重叠（cosine > 0.82）且词汇重叠（Jaccard > 0.08）的话题合并成一个。
 *  合并后 hits 迁移、recalls 更新、FTS 索引重建。
 *
 * @param {TideMemStore} store
 * @param {object} [opts]
 * @param {string} [opts.scope]
 * @param {boolean} [opts.dryRun]  true 时只输出合并计划，不执行
 * @returns {{ merged: number, groupsFound: number }}
 */
export function runDailyMerge(store, { scope = SCOPE, dryRun = false } = {}) {
  const result = runTopicMerge(store, { scope, dryRun, log: (msg) => console.log('[merge]', msg) });
  console.log(`[runner] 话题合并完成：合并 ${result.merged} 组，话题总数 ${result.afterCount}`);
  return result;
}

/**
 * 对话轮次话题匹配管线
 *
 * 在宿主收到用户消息、剥离完去语气主题短语后调用。
 * dryTopic 由宿主或小模型提取；若无法提取可传入空字符串（系统会跳过 L3）。
 *
 * @returns {Promise<{ matched: any[], revived: any[], created: any, evicted: any[], focusTopicIds: string[] }>}
 */
export async function runTopicTurn(store, {
  scope = SCOPE,
  turnNo,
  dryTopic = '',
  atmosphereOnly = false,
  initialCard = '',
  nowMs = Date.now()
}) {
  if (atmosphereOnly || !dryTopic.trim()) {
    return { matched: [], revived: [], created: null, evicted: [], focusTopicIds: [] };
  }

  let vector;
  try {
    vector = await embed(dryTopic);
  } catch (err) {
    console.warn('[runner] 话题向量化失败（跳过 L3）：', err.message);
    return { matched: [], revived: [], created: null, evicted: [], focusTopicIds: [] };
  }

  const result = recordTopicTurn(store, {
    scope,
    turnNo,
    nowMs,
    dryTopic,
    vector,
    atmosphereOnly,
    initialCard
  });

  const focusTopicIds = result.matched.map((m) => m.id);
  return { ...result, focusTopicIds };
}

// ─────────────────────────────────────────────────────────────
// 端到端冒烟测试（直接 node scripts/runner.mjs 运行）
// ─────────────────────────────────────────────────────────────
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
if (resolve(process.argv[1]) === resolve(__filename)) {
  await smoke();
}

async function smoke() {
  // TideMemStore 构造函数接受 dbPath 字符串（':memory:' 表示内存库）
  const store = new TideMemStore(':memory:');
  const nowMs = Date.now();
  const scope = 'general';
  const companionName = '浅川秋';

  console.log('\n===== [1/3] 话题向量化 & L3 命中测试 =====');
  const topicResult = await runTopicTurn(store, {
    scope,
    turnNo: 1,
    dryTopic: '期末考试',
    atmosphereOnly: false,
    initialCard: '聊到期末考试压力、备考状态',
    nowMs
  });
  console.log('话题匹配结果：', JSON.stringify(topicResult, null, 2));

  console.log('\n===== [2/3] 每日日记生成测试 =====');
  const todayConv = `用户：今天考试考完了，紧张了好久，好在感觉还行。
浅川秋：考完啦！紧张了这么久，终于能松口气了。感觉还行是什么意思，是觉得自己发挥出来了，还是不好判断？
用户：感觉发挥得不错，就是有道大题没想起来公式。
浅川秋：那道题没想起来公式，但其他的都答上来了，这已经很好啦。考完之后有没有想吃点什么犒劳自己？`;

  const journalResult = await runDailyPipeline(store, {
    companionName,
    dateLabel: new Date(nowMs).toLocaleDateString('zh-CN', { weekday: 'long' }),
    todayConversation: todayConv,
    scope,
    nowMs
  });
  console.log(`日记 ID：${journalResult.journalId}`);
  console.log('日记前 200 字：\n', journalResult.journalText?.slice(0, 200));

  console.log('\n===== [3/3] 对话 next_action 抽取测试 =====');
  const nextResult = await runAsyncNextAction(store, {
    branchId: 'branch:test',
    turnNo: 2,
    userMessage: '考完了，想去吃顿好的',
    assistantReply: '那去吃吧，你最近辛苦了。想吃什么？',
    scope,
    nowMs
  });
  console.log('next_action 结果：', JSON.stringify(nextResult, null, 2));

  console.log('\n===== 冒烟测试完成 =====');
}
