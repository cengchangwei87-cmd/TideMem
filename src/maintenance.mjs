/**
 * TideMem 轻量每日维护（Maintenance）
 *
 * 将原本混在每轮上下文渲染热路径里的低频写操作收拢到此处统一执行，
 * 保持渲染热路径纯只读、不写 SQLite：
 *  1. 物理清理已过期的 L0 现实近况（status_items）
 *  2. 扫描并持久化超过 60 天未验证的 L2 印象（active -> stale）
 */

import { refreshStaleImpressions } from './impressions.mjs';

export function runDailyMaintenance(store, {
  scope = 'general',
  nowMs = Date.now()
} = {}) {
  const prunedStatusCount = store.pruneExpiredStatusItems(nowMs);
  const markedStaleCount = refreshStaleImpressions(store, { scope, nowMs });

  return {
    scope,
    nowMs,
    prunedStatusCount,
    markedStaleCount
  };
}
