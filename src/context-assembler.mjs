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
import { recallMemory } from './recall.mjs';

export function assembleTideMemContext(store, {
  branchId,
  scope = 'general',
  userQuery = '',
  extraActiveTopicIds = [],
  nowMs = Date.now(),
  tzOffsetMinutes = 480,
  workingSetMaxChars = 1400,
  workingSetMaxCards = 6,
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
      recall: { rendered: '', archives: [], totalHits: 0 },
      l0: { rendered: '' },
      staticPrefix: '',
      dynamicContext: '',
      memoryPrefix: '',
      turnTail: ''
    };
  }

  const weeklyLetter = renderWeeklyLetterForContext(store, { scope, maxChars: letterMaxChars });
  // 仅注入最新周信之后写下的新手记，避免与周信内容语义重叠
  const selfView = renderSelfUnderstandingForContext(store, {
    scope,
    journalAfterMs: weeklyLetter.letter?.created_at || 0
  });
  const workingSet = renderWorkingSetForContext(store, {
    scope,
    maxChars: workingSetMaxChars,
    maxCards: workingSetMaxCards,
    focusTopicIds: extraActiveTopicIds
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

  // 7. 按需翻找旧回忆（FTS 兜底，无需向量 API）：
  //    命中 quote_archive（历史精华）与 keepsakes（实时纪念盒）原话，注入动态区
  const recall = (userQuery && !isTaskQuery(userQuery))
    ? recallMemory(store, userQuery, { scope, maxChars: 800 })
    : { rendered: '', archives: [], totalHits: 0 };

  // 按变化频率分层，最大化 Prompt Cache 前缀缓存命中率：
  //  - staticPrefix：日/周级稳定内容（周信 + 第一人称自我叙事 + L2 印象）
  //  - dynamicContext：轮次级动态内容（L1 联动纪念盒 + L3 活跃话题工作集 + 按需旧回忆）
  const staticPrefix = [
    weeklyLetter.rendered,
    selfView.rendered,
    impressions.rendered
  ].filter(Boolean).join('\n\n');

  const dynamicContext = [
    keepsakes.rendered,
    workingSet.rendered,
    recall.rendered
  ].filter(Boolean).join('\n\n');

  const memoryPrefix = [staticPrefix, dynamicContext].filter(Boolean).join('\n\n');

  return {
    taskShortCircuited: false,
    weeklyLetter,
    selfView,
    impressions,
    keepsakes,
    workingSet,
    recall,
    l0,
    /** 日/周级稳定记忆前缀（推荐紧跟人设/P0，吃满 Prompt Cache） */
    staticPrefix,
    /** 轮次级动态记忆区（随当前话题浮沉变化） */
    dynamicContext,
    /** 兼容字段：staticPrefix + dynamicContext 合并后的完整记忆前缀 */
    memoryPrefix,
    /** 放在近期对话末尾、紧贴用户新消息的当下信号区 */
    turnTail: l0.rendered
  };
}
