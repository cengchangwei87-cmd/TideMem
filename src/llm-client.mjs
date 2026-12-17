/**
 * TideMem LLM 接入层（v0.9.0 计划 · 填补“没有身体的器官”）
 *
 * 现状（v0.8.0）：所有“执笔”环节（每日日记、周信、印象复核、异步 next_action 抽取、
 * 编译一致性复核）只提供了 prompt 构造函数与结果落库函数，中间的模型调用不存在。
 * 本模块把这一层补上：
 *   - chat：DeepSeek OpenAI 兼容接口（主力文本模型）
 *   - embedding：阿里百炼 DashScope 兼容接口（text-embedding-v3）
 *
 * 使用前设置环境变量：
 *   TIDEMEM_DEEPSEEK_KEY   DeepSeek API key
 *   TIDEMEM_DASHSCOPE_KEY  百炼 API key
 *   TIDEMEM_CHAT_MODEL     默认 deepseek-chat
 *   TIDEMEM_CHAT_BASE      默认 https://api.deepseek.com
 *   TIDEMEM_EMBED_MODEL    默认 text-embedding-v3
 *   TIDEMEM_EMBED_BASE     默认 https://dashscope.aliyuncs.com/compatible-mode/v1
 *
 * Node 22 内置 fetch，无需第三方依赖。
 */

const HOUR = 60 * 60 * 1000;

export const LLM_DEFAULTS = {
  chatBase: process.env.TIDEMEM_CHAT_BASE || 'https://api.deepseek.com',
  chatModel: process.env.TIDEMEM_CHAT_MODEL || 'deepseek-chat',
  chatKey: process.env.TIDEMEM_DEEPSEEK_KEY || '',
  embedBase:
    process.env.TIDEMEM_EMBED_BASE ||
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
  embedModel: process.env.TIDEMEM_EMBED_MODEL || 'text-embedding-v3',
  embedKey: process.env.TIDEMEM_DASHSCOPE_KEY || ''
};

function assertKey(key, name) {
  if (!key) throw new Error(`缺少 API key：${name}`);
}

async function fetchJson(url, init, { timeoutMs = 120_000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* keep raw text */ }
    if (!res.ok) {
      const detail = json?.error?.message || text.slice(0, 500);
      throw new Error(`HTTP ${res.status}: ${detail}`);
    }
    return json ?? { raw: text };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 调用 DeepSeek chat（OpenAI 兼容 /chat/completions）
 * @param {string} prompt 单条用户 prompt
 * @param {object} [opts]
 * @param {string} [opts.system] 系统提示词
 * @param {string} [opts.model] 覆盖默认模型
 * @param {number} [opts.maxTokens]
 * @param {number} [opts.temperature]
 * @param {number} [opts.timeoutMs]
 */
export async function chat(prompt, {
  system,
  model,
  maxTokens = 4096,
  temperature = 0.7,
  timeoutMs = 120_000
} = {}) {
  const base = LLM_DEFAULTS.chatBase.replace(/\/+$/, '');
  const key = LLM_DEFAULTS.chatKey;
  if (!key) throw new Error('缺少 DeepSeek API key：请设置 TIDEMEM_DEEPSEEK_KEY');

  const body = {
    model: model || LLM_DEFAULTS.chatModel,
    messages: [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: String(prompt || '') }
    ],
    max_tokens: maxTokens,
    temperature,
    stream: false
  };

  const json = await fetchJson(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`
    },
    body: JSON.stringify(body)
  }, { timeoutMs });

  const content = json?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error(`模型返回为空：${JSON.stringify(json).slice(0, 300)}`);
  }
  return content;
}

/**
 * 调用百炼 embedding（OpenAI 兼容 /embeddings）
 * @param {string|string[]} input 单条或多条文本
 */
export async function embed(input, {
  model,
  dimensions,
  timeoutMs = 60_000
} = {}) {
  const base = LLM_DEFAULTS.embedBase.replace(/\/+$/, '');
  const key = LLM_DEFAULTS.embedKey;
  if (!key) throw new Error('缺少百炼 API key：请设置 TIDEMEM_DASHSCOPE_KEY');

  const texts = Array.isArray(input) ? input : [String(input || '')];
  if (texts.length === 0 || texts.some((t) => !String(t).trim())) {
    throw new Error('embed 输入不能为空');
  }

  const body = {
    model: model || LLM_DEFAULTS.embedModel,
    input: texts,
    ...(dimensions ? { dimensions } : {})
  };

  const json = await fetchJson(`${base}/embeddings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`
    },
    body: JSON.stringify(body)
  }, { timeoutMs });

  const data = json?.data;
  if (!Array.isArray(data) || data.length !== texts.length) {
    throw new Error(`embedding 返回数量不匹配：${JSON.stringify(json).slice(0, 300)}`);
  }
  const vectors = data
    .sort((a, b) => a.index - b.index)
    .map((d) => Float32Array.from(d.embedding || []));
  return Array.isArray(input) ? vectors : vectors[0];
}

/**
 * 带 2 次重试的 chat（指数退避），供离线管线使用
 */
export async function chatRetry(prompt, opts = {}, { retries = 2 } = {}) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    try {
      return await chat(prompt, opts);
    } catch (err) {
      lastErr = err;
      if (i < retries) {
        await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
      }
    }
  }
  throw lastErr;
}
