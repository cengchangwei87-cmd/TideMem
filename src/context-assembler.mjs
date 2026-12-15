/**
 * TideMem 四维融合统一上下文组装器
 * （古法周书信温度 × 第一人称自我编译 × TideMem 潮汐工作集 × MemCycle 免疫守卫）
 *
 * 顺序设计（先继承温度与“我是谁”，再看“我眼里的你与当下潮汐”）：
 *   0. 任务型查询硬隔离（纯工具/代码请求短路私密记忆）
 *   1. 上一封我写给失忆的自己的周信（优先继承温度）
 *   2. 第一人称自我叙事（含试用期标注）与近期反刍手记
 *   3. L2 主观印象层（含对她透明可见的用户修订轨迹）
 *   4. L1 海边纪念盒（自动联动 L3 活跃话题唤醒原话全文 / 纪念日 / 目录）
 *   5. L3 话题工作集卡片（按 ACT-R 激活值降序，带预算控长）
 *   6. L0 当下层（时间感知信号 + 有效近况 + next_action）
 */

import { isTaskQuery } from './guards.mjs';
import { renderWeeklyLetterForContext } from './letters.mjs';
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
  workingSetMaxChars = 2200,
  letterMaxChars = 1600
}) {
  // 纯工具/任务型查询结构性短路，绝不误触私密回忆
  if (userQuery && isTaskQuery(userQuery)) {
    return {
      taskShortCircuited: true,
      weeklyLetter: { letter: null, rendered: '' },
      selfView: { narratives: [], journals: [], rendered: '' },
      impressions: { items: [], rendered: '' },
      keepsakes: { fullItems: [], anniversaryItems: [], titleItems: [], rendered: '' },
      workingSet: { items: [], activeTopicIds: [], rendered: '' },
      l0: { rendered: '' },
      memoryPrefix: '',
      turnTail: ''
    };
  }

  const weeklyLetter = renderWeeklyLetterForContext(store, { scope, maxChars: letterMaxChars });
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
    weeklyLetter.rendered,
    selfView.rendered,
    impressions.rendered,
    keepsakes.rendered,
    workingSet.rendered
  ].filter(Boolean);

  return {
    taskShortCircuited: false,
    weeklyLetter,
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
