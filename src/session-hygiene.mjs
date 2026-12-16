/**
 * TideMem 短期上下文卫生层（Session Hygiene · 防上下文中毒）
 *
 * 参考 Anthropic Context Editing & OpenAI Short-Term Memory Management：
 *  1. 隔离 OOC / 客服腔坏样本（如“作为一个人工智能语言模型……请问还有什么可以帮您”），
 *     防止坏样本留在短期窗口里持续污染后续伴侣语气（Context Poisoning）
 *  2. 折叠连续复读死循环轮次
 *  3. 超长会话优雅裁剪，保留最近 maxRecentMessages 条高质量对话
 */

const OOC_PATTERNS = [
  /作为(一个)?\s*(AI|人工智能|大语言模型|语言模型)/i,
  /我是(一个)?(由.*训练的)?(AI|人工智能)?(助手|语言模型)/i,
  /请问还有什么(可以|能)帮(您|你)/,
  /抱歉[，,]?我(无法|不能)作为人类/,
  /如果(您|你)还有其他问题[，,]?欢迎随时(咨询|提问)/
];

export function isOocReply(text) {
  const clean = String(text || '').trim();
  if (!clean) return false;
  return OOC_PATTERNS.some((re) => re.test(clean));
}

function bigramSet(text) {
  const clean = String(text || '').replace(/\s+/g, '').toLowerCase();
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) {
    set.add(clean.slice(i, i + 2));
  }
  return set;
}

function jaccardSimilarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) {
    if (b.has(x)) inter += 1;
  }
  return inter / (a.size + b.size - inter);
}

/**
 * 清理短期对话历史，防止 OOC / 复读循环引发上下文中毒
 * @param {Array<{role: string, content: string}>} messages
 */
export function sanitizeSessionHistory(messages = [], {
  maxRecentMessages = 16,
  foldOoc = true,
  foldLoops = true,
  loopSimThreshold = 0.85
} = {}) {
  const list = Array.isArray(messages) ? messages : [];
  let foldedOocCount = 0;
  let foldedLoopCount = 0;

  const cleaned = [];
  let lastAssistantBigrams = null;

  for (const msg of list) {
    if (!msg || typeof msg.content !== 'string') continue;

    if (msg.role === 'assistant') {
      if (foldOoc && isOocReply(msg.content)) {
        foldedOocCount += 1;
        cleaned.push({
          role: 'system',
          content: '[上下文卫生：已折叠一段出戏的客服腔回复，请保持自然伴侣语气继续]'
        });
        continue;
      }

      if (foldLoops) {
        const curBigrams = bigramSet(msg.content);
        if (lastAssistantBigrams && jaccardSimilarity(lastAssistantBigrams, curBigrams) >= loopSimThreshold) {
          foldedLoopCount += 1;
          continue;
        }
        lastAssistantBigrams = curBigrams;
      }
    }

    cleaned.push({ ...msg });
  }

  let trimmedCount = 0;
  let finalMessages = cleaned;
  if (cleaned.length > maxRecentMessages) {
    trimmedCount = cleaned.length - maxRecentMessages;
    finalMessages = cleaned.slice(cleaned.length - maxRecentMessages);
  }

  return {
    messages: finalMessages,
    foldedOocCount,
    foldedLoopCount,
    trimmedCount
  };
}
