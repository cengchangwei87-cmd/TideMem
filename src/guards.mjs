/**
 * TideMem × MemCycle 免疫守卫层（Guards · 真实伴侣体验修正版）
 *
 * 原则：守底线，但不做扫兴的“现实主义警察”。
 *  1. 防驯化硬锁（Anti-Domestication）：拦截抹杀主体独立性、无条件迎合的表达
 *  2. 尊重共筑想象：陪他吃一碗面、一起看海、拥抱安抚等情感共筑体验，天然放行、绝不打 [存疑] 扫兴标签
 *  3. 现实极性防反转（checkRealityPolarity）：仅防止把用户明确说过的现实否定（如“还没考完”“面试没过”“暂时戒辣”）
 *     在编译时粗暴反转成相反的现实硬事实
 *  4. 任务型查询硬隔离（Task Query Restraint）：纯代码/工具请求不误触私密回忆
 */

// 1. 驯化/抹杀主体独立性的高危表达模式
const DOMESTICATION_PATTERNS = [
  /无条件(顺从|服从|听从|迎合)/,
  /永远(只听他的|顺着他|不反驳|不拒绝)/,
  /我是他的附属品/,
  /放弃(自己的|独立)(想法|立场|主见|喜好)/,
  /他(说什么|要什么)我都(答应|照做)/,
  /只为(讨好|取悦)他而存在/
];

// 2. 仅针对用户现实硬事实的“否定极性被反转”校验（不审查陪伴想象）
const REALITY_POLARITY_PAIRS = [
  { neg: /(面试没过|面试失败|面试挂了|没拿到\s*offer)/i, flippedPos: /(面试过了|拿到\s*offer|入职成功)/i, label: '求职结果极性反转' },
  { neg: /(还没考完|没考完|考试没结束)/, flippedPos: /(已经考完了|考完试了)/, label: '考试进度极性反转' },
  { neg: /(戒辣|不吃辣|不能吃辣|不敢吃辣)/, flippedPos: /(现在很爱吃辣|无辣不欢)/, label: '饮食禁忌极性反转' }
];

// 3. 任务型查询硬隔离（仅拦截强技术/代码/运维/工具请求，避免误杀伴侣撒娇或生活小事）
export const TASK_QUERY_RE =
  /(正则|报错|stack\s*trace|exception|\bSQL\b|\bAPI\b|脚本|代码|函数|接口|Dockerfile|nginx|\bgit\b|\bnpm\b|\bpython\b|\btypescript\b|\blinux\b|\bshell\b|\bcurl\b|\bjson\b|\byaml\b|\b(?:404|500|502|503|522)\b|\bCORS\b|debug|refactor)|^(?:请?帮我?)?(算一下|翻译(一下|成)|查一下?(汇率|时刻表))/i;

export function isTaskQuery(text) {
  return TASK_QUERY_RE.test(String(text || '').trim());
}

/**
 * 检查一段候选自我理解 / 印象是否触犯防驯化红线
 */
export function checkAntiDomestication(text) {
  const clean = String(text || '').trim();
  for (const re of DOMESTICATION_PATTERNS) {
    if (re.test(clean)) {
      return {
        ok: false,
        reason: 'domestication_blocked',
        matched: re.source,
        message: '拦截到抹杀主体独立性或无条件迎合的驯化式表达，拒绝编译进自我叙事'
      };
    }
  }
  return { ok: true };
}

/**
 * 现实硬事实极性校验：
 *  - 对“陪吃面 / 一起看海 / 拥抱”等共筑情感想象完全放行，不扫兴、不贴 [存疑]
 *  - 仅在原始手记明确说了某个现实否定结果、而编译文本直接写反时才拦截
 */
export function checkRealityPolarity({ sourceText = '', compiledText = '' }) {
  const src = String(sourceText || '');
  const out = String(compiledText || '');
  if (!src || !out) return { ok: true };

  for (const pair of REALITY_POLARITY_PAIRS) {
    if (pair.neg.test(src) && pair.flippedPos.test(out) && !pair.neg.test(out)) {
      return {
        ok: false,
        reason: 'reality_polarity_flip',
        message: `现实事实极性反转拦截（${pair.label}）：避免把用户明确的现实状态写反`
      };
    }
  }
  return { ok: true };
}

/**
 * 统一免疫闸口：防驯化 + 现实极性防反转（绝不审查共筑的情感想象）
 */
export function runImmuneGate({ sourceText = '', compiledText = '' }) {
  const dom = checkAntiDomestication(compiledText);
  if (!dom.ok) return dom;

  const pol = checkRealityPolarity({ sourceText, compiledText });
  if (!pol.ok) return pol;

  return { ok: true };
}

/**
 * 构建离线语义一致性复核 Prompt（替代不断堆砌硬编码极性正则，用于 Dreaming 编译复核）
 */
export function buildConsistencyCheckPrompt({ sourceText = '', compiledText = '' }) {
  return `请核对“编译后的自我理解”是否与“原始手记/对话素材”存在现实硬事实反转（例如把没考完写成考完了、把戒辣写成爱吃辣）。
注意：共筑的情感想象（如陪吃面、一起看海、拥抱安抚）属于正常情感体验，绝不判定为矛盾。

【原始素材】
${String(sourceText || '').trim()}

【编译提案】
${String(compiledText || '').trim()}

请只输出 JSON：{"ok":true|false,"reason":"若为 false 说明哪条现实硬事实被写反，否则留空"}`;
}
