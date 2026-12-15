/**
 * TideMem 三合一统一上下文组装器（MemCycle 守卫 × TideMem 潮汐 × dsh-soul 自我编译）
 *
 * 顺序设计（先确立第一人称“我是谁”，再看“我眼里的你与当下潮汐”）：
 *   0. 任务型查询硬隔离（沿用 MemCycle v1.3.0：工具/代码请求短路私密记忆）
 *   1. 第一人称自我理解与近期反刍手记（打破“提词器”感）
 *   2. L2 主观印象层（含对她透明可见的用户修订轨迹）
 *   3. L1 海边纪念盒（自动联动 L3 活跃话题唤醒原话全文 / 纪念日 / 目录）
 *   4. L3 话题工作集卡片（按 ACT-R 激活值降序，带预算控长）
 *   5. L0 当下层（时间感知信号 + 有效近况 + next_action）
 */

import { isTaskQuery } from './guards.mjs';
import { renderSelfUnderstandingForContext } from './self-compile.mjs';
import { buildL0ContextBlock } from './p1-context.mjs';
import { renderImpressionsForContext } from './impressions.mjs';
import { renderKeepsakesForContext } from './keepsakes.mjs';
import { renderWorkingSetForContext } from './topics.mjs';

export function assembleTideMemContext(store, {
  branchId,
  scope = 'general',
  userQuery = '',
  extraActiveTopicIds = [],
  nowMs = Date.now(),
  tzOffsetMinutes = 480,
  workingSetMaxChars = 2200
}) {
  // MemCycle 防线 B：纯工具/任务型查询结构性短路，绝不误触私密回忆
  if (userQuery && isTaskQuery(userQuery)) {
    return {
      taskShortCircuited: true,
      selfView: { narratives: [], journals: [], rendered: '' },
      impressions: { items: [], rendered: '' },
      keepsakes: { fullItems: [], anniversaryItems: [], titleItems: [], rendered: '' },
      workingSet: { items: [], activeTopicIds: [], rendered: '' },
      l0: { rendered: '' },
      memoryPrefix: '',
      turnTail: ''
    };
  }

  const selfView = renderSelfUnderstandingForContext(store, { scope });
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

  const headerBlocks = [
    selfView.rendered,
    impressions.rendered,
    keepsakes.rendered,
    workingSet.rendered
  ].filter(Boolean);

  return {
    taskShortCircuited: false,
    selfView,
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
