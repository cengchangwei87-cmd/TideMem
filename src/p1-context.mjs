/**
 * TideMem P1：上下文 L0（当下层）统一组装入口
 *
 * 把「时间感知信号 + 有效近况 + next_action」组合成可直接贴在用户新消息前的轻量块。
 */

import { buildTimeSenseSignal } from './time-sense.mjs';
import { renderNextActionForContext } from './next-action.mjs';

export function buildL0ContextBlock(store, {
  branchId,
  scope = 'general',
  nowMs = Date.now(),
  tzOffsetMinutes = 480
}) {
  const clock = store.getClock(branchId);
  const timeSignal = buildTimeSenseSignal({
    lastUserAtMs: clock?.last_user_at ?? null,
    nowMs,
    lastSummary: clock?.last_summary ?? '',
    tzOffsetMinutes
  });

  // 热路径只读：查询时已按 expires_at > nowMs 过滤，物理清理统一交由 runDailyMaintenance()
  const activeStatuses = store.listActiveStatusItems(scope, nowMs);

  const nextRecord = store.getNextAction(branchId);
  const nextView = renderNextActionForContext(nextRecord, nowMs);

  const lines = [];
  if (timeSignal.shouldInject) {
    lines.push(timeSignal.rendered);
  }
  if (activeStatuses.length > 0) {
    lines.push(`[近期现实近况] ${activeStatuses.map((s) => s.text).join('；')}`);
  }
  if (nextView.rendered) {
    lines.push(nextView.rendered);
  }

  return {
    timeSignal,
    activeStatuses,
    nextActionStatus: nextView.status,
    rendered: lines.join('\n')
  };
}
