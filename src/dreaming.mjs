/**
 * TideMem 离线巩固编排器（Dreaming · 日常轻巩固 + 每周深巩固）
 *
 * 借鉴 Anthropic《The Components of Agent Memory》的 Dreaming 思想，
 * 把散落在各模块的原子能力串成完整离线闭环：
 *  - 每日轻巩固（runDailyDreaming）：
 *      1. 执行 runDailyMaintenance（清理过期近况 + 持久化 60 天 stale 印象）
 *      2. 自动扫描并合并高度相似的碎片话题（mergeTopics）
 *      3. 生成当日极简日记 Prompt 与异步印象复核 Prompt
 *  - 每周深巩固（prepareWeeklyDreaming -> commitWeeklyDreaming）：
 *      1. 汇总本周新日记、L3 焦点、以及当前挂起的 Trial 自我理解列表
 *      2. 抽样 1~2 条最久未验证的活跃印象/重要话题，供回查原始底片防漂移
 *      3. 周信落盘时自动完成：旧信沉入冷区 + 新提案入 Trial + 旧 Trial 转正/回滚决断
 */

import { runDailyMaintenance } from './maintenance.mjs';
import { cosineSimilarity, mergeTopics, unpackVector } from './topics.mjs';
import { buildImpressionReviewPrompt } from './impressions.mjs';
import {
  buildDailyJournalPrompt,
  buildWeeklyLetterPrompt,
  saveWeeklyLetter
} from './letters.mjs';

/**
 * 自动扫描并合并工作集中高度相似的碎片话题
 */
export function autoMergeFragmentedTopics(store, {
  scope = 'general',
  simThreshold = 0.88,
  nowMs = Date.now()
} = {}) {
  const working = store.listTopics(scope, 'working');
  const removed = new Set();
  const mergedPairs = [];

  for (let i = 0; i < working.length; i++) {
    const target = working[i];
    if (removed.has(target.id)) continue;
    let vecT = unpackVector(target.centroid);
    if (!vecT.length) continue;

    for (let j = i + 1; j < working.length; j++) {
      const source = working[j];
      if (removed.has(source.id)) continue;
      const vecS = unpackVector(source.centroid);
      if (!vecS.length) continue;

      const sim = cosineSimilarity(vecT, vecS);
      if (sim >= simThreshold) {
        const res = mergeTopics(store, {
          targetId: target.id,
          sourceId: source.id,
          nowMs
        });
        if (res.ok) {
          removed.add(source.id);
          vecT = unpackVector(res.topic.centroid);
          mergedPairs.push({ targetId: target.id, sourceId: source.id, sim });
        }
      }
    }
  }

  return mergedPairs;
}

/**
 * 每日夜间轻巩固：维护清理 + 碎片话题合并 + 生成日记与印象复核 Prompt
 */
export function runDailyDreaming(store, {
  scope = 'general',
  companionName = '浅川秋',
  dateLabel = '',
  todayConversation = '',
  mergeSimThreshold = 0.88,
  nowMs = Date.now()
} = {}) {
  const maintenance = runDailyMaintenance(store, { scope, nowMs });
  const mergedTopics = autoMergeFragmentedTopics(store, {
    scope,
    simThreshold: mergeSimThreshold,
    nowMs
  });

  const workingTopics = store.listTopics(scope, 'working');
  const activeTopicTitles = workingTopics.slice(0, 6).map((t) => t.title);
  const currentImpressions = store.listImpressions(scope, ['active', 'maybe_changed', 'stale']).slice(0, 12);

  const dailyJournalPrompt = todayConversation
    ? buildDailyJournalPrompt({
        companionName,
        dateLabel,
        activeTopicTitles,
        todayConversation
      })
    : '';

  const impressionReviewPrompt = todayConversation && currentImpressions.length > 0
    ? buildImpressionReviewPrompt({
        recentTurns: todayConversation,
        currentImpressions
      })
    : '';

  return {
    maintenance,
    mergedTopics,
    dailyJournalPrompt,
    impressionReviewPrompt
  };
}

/**
 * 每周深巩固（准备阶段）：收集本周日记、挂起 Trial 与底片抽查目标，生成周信 Prompt
 */
export function prepareWeeklyDreaming(store, {
  scope = 'general',
  companionName = '浅川秋',
  weekLabel = '本周',
  spotCheckLimit = 2
} = {}) {
  const activeLetters = store.listWeeklyLetters(scope, 'active');
  const lastLetterAt = activeLetters.length > 0 ? activeLetters[0].created_at : 0;

  const dailyJournals = lastLetterAt > 0
    ? store.listSelfJournalsSince(scope, lastLetterAt, 14).reverse()
    : store.listRecentSelfJournals(scope, 14).reverse();

  const workingTopics = store.listTopics(scope, 'working');
  const currentSelfNarratives = store.listEffectiveSelfNarratives(scope);
  const currentImpressions = store.listImpressions(scope, ['active', 'maybe_changed', 'stale']);
  const pendingTrials = store.listPendingTrialNarratives(scope);

  // 挑选最久未验证的活跃印象作为底片抽查目标（防多次改写后记忆漂移）
  const spotCheckTargets = [...currentImpressions]
    .sort((a, b) => a.last_validated - b.last_validated)
    .slice(0, spotCheckLimit)
    .map((imp) => ({
      type: 'impression',
      id: imp.id,
      text: imp.text,
      lastValidated: imp.last_validated
    }));

  const weeklyLetterPrompt = buildWeeklyLetterPrompt({
    companionName,
    weekLabel,
    dailyJournals,
    workingTopics,
    currentSelfNarratives,
    currentImpressions,
    pendingTrials
  });

  return {
    weeklyLetterPrompt,
    journalIds: dailyJournals.map((j) => j.id),
    pendingTrials,
    spotCheckTargets
  };
}

/**
 * 每周深巩固（落盘阶段）：保存周信 + 归档旧信 + 自动执行 Trial 转正/回滚 + 新提案入 Trial
 */
export function commitWeeklyDreaming(store, params) {
  return saveWeeklyLetter(store, params);
}
