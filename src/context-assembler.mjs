/**
 * TideMem 统一上下文组装器（P1 + P2 + P3）
 *
 * 按设计方案第 8 节顺序输出：
 *   1. L2 印象层（含对她可见的用户修订痕迹）
 *   2. L1 纪念盒（自动联动 L3 活跃话题唤醒原话全文 / 纪念日 / 目录）
 *   3. L3 话题工作集卡片（按 ACT-R 激活值降序，带预算控长）
 *   4. L0 当下层（时间感知信号 + 有效近况 + next_action）
 */

import { buildL0ContextBlock } from './p1-context.mjs';
import { renderImpressionsForContext } from './impressions.mjs';
import { renderKeepsakesForContext } from './keepsakes.mjs';
import { renderWorkingSetForContext } from './topics.mjs';

export function assembleTideMemContext(store, {
  branchId,
  scope = 'general',
  extraActiveTopicIds = [],
  nowMs = Date.now(),
  tzOffsetMinutes = 480,
  workingSetMaxChars = 2200
}) {
  const workingSet = renderWorkingSetForContext(store, {
    scope,
    maxChars: workingSetMaxChars
  });
  const activeTopicIds = [...new Set([...workingSet.activeTopicIds, ...extraActiveTopicIds])];

  const impressions = renderImpressionsForContext(store, { scope, nowMs });
  const keepsakes = renderKeepsakesForContext(store, {
    scope,
    activeTopicIds,
    nowMs,
    tzOffsetMinutes
  });
  const l0 = buildL0ContextBlock(store, { branchId, scope, nowMs, tzOffsetMinutes });

  const headerBlocks = [impressions.rendered, keepsakes.rendered, workingSet.rendered].filter(Boolean);
  return {
    impressions,
    keepsakes,
    workingSet,
    l0,
    /** 放在人设/P0 之后、近期对话之前的稳定记忆区 */
    memoryPrefix: headerBlocks.join('\n\n'),
    /** 放在近期对话末尾、紧贴用户新消息的当下信号区 */
    turnTail: l0.rendered
  };
}
