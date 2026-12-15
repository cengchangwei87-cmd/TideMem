/**
 * TideMem P1：瞬时记忆 next_action 解析、降级过期与升级判定
 *
 * 决策（v0.3）：由主模型 M 在回复末尾顺带输出 <tidemem_next> JSON 块，
 * 后端剥离后再展示给用户，不额外增加小模型调用。
 */

const HOUR = 60 * 60 * 1000;
const TAG_RE = /<tidemem_next>\s*([\s\S]*?)\s*<\/tidemem_next>/i;

/**
 * 从主模型回复中提取并剥离 <tidemem_next> 尾段
 * 期望 JSON 格式：
 * {
 *   "topic_hint": "简短主题（可选）",
 *   "next": "1~3 行：聊到哪、下一步怎么接",
 *   "user_state": "对方当前状态（可选）",
 *   "promised": false,
 *   "status": [{ "text": "这周准备期末", "ttl_hours": 120 }] // 可选近况
 * }
 */
export function extractNextActionFromReply(rawReply) {
  const text = String(rawReply || '');
  const match = text.match(TAG_RE);
  if (!match) {
    return { visibleReply: text.trim(), payload: null };
  }

  const visibleReply = text.replace(TAG_RE, '').trim();
  const body = match[1].trim();
  let parsed = null;
  try {
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start >= 0 && end > start) {
      parsed = JSON.parse(body.slice(start, end + 1));
    }
  } catch {
    // 容错：若模型没输出合法 JSON，直接将纯文本作为 next
    if (body) {
      parsed = { next: body };
    }
  }

  if (!parsed || typeof parsed.next !== 'string' || !parsed.next.trim()) {
    return { visibleReply, payload: null };
  }

  const statusList = Array.isArray(parsed.status)
    ? parsed.status
        .filter((s) => s && typeof s.text === 'string' && s.text.trim())
        .map((s) => ({
          text: s.text.trim().slice(0, 120),
          ttlHours: Math.max(1, Math.min(24 * 30, Number(s.ttl_hours) || 24))
        }))
    : [];

  return {
    visibleReply,
    payload: {
      topicHint: typeof parsed.topic_hint === 'string' ? parsed.topic_hint.trim().slice(0, 60) : '',
      text: parsed.next.trim().slice(0, 400),
      userState: typeof parsed.user_state === 'string' ? parsed.user_state.trim().slice(0, 120) : '',
      promised: Boolean(parsed.promised),
      status: statusList
    }
  };
}

/**
 * 写入 next_action，并计算是否应该建议升级为 L1 开放线程（threads）
 */
export function recordNextAction(store, { branchId, turnNo, nowMs, payload, scope = 'general' }) {
  if (!payload) return { shouldPromoteToThread: false, repeatCount: 0 };

  const prev = store.getNextAction(branchId);
  const sameTopic =
    prev &&
    payload.topicHint &&
    prev.topic_hint &&
    prev.topic_hint.toLowerCase() === payload.topicHint.toLowerCase() &&
    nowMs - prev.written_at <= 24 * HOUR;

  const repeatCount = sameTopic ? (prev.repeat_count || 1) + 1 : 1;

  store.upsertNextAction({
    branchId,
    topicHint: payload.topicHint,
    text: payload.text,
    userState: payload.userState,
    turnNo,
    writtenAt: nowMs,
    repeatCount
  });

  // 顺带写入现实近况（带 TTL）
  for (let i = 0; i < (payload.status || []).length; i++) {
    const s = payload.status[i];
    const id = `status:${scope}:${nowMs}:${i}`;
    store.upsertStatusItem({
      id,
      scope,
      text: s.text,
      expiresAt: nowMs + s.ttlHours * HOUR,
      createdAt: nowMs
    });
  }

  const shouldPromoteToThread = Boolean(payload.promised) || repeatCount >= 3;
  return { shouldPromoteToThread, repeatCount };
}

/**
 * 读取并按现实时间间隔渲染 next_action：
 *  - < 2 小时：原样注入
 *  - 2 ~ 24 小时：降级为“上次聊到：……”
 *  - > 24 小时：不再注入（过期）
 */
export function renderNextActionForContext(record, nowMs) {
  if (!record || !record.text) {
    return { status: 'empty', rendered: '' };
  }
  const ageMs = Math.max(0, nowMs - record.written_at);
  if (ageMs > 24 * HOUR) {
    return { status: 'expired', rendered: '' };
  }
  if (ageMs >= 2 * HOUR) {
    return {
      status: 'degraded',
      rendered: `[上次聊到] ${record.text}（已过去一段时间，请先自然确认对方当前状态）`
    };
  }
  const statePart = record.user_state ? `\n对方当前状态：${record.user_state}` : '';
  return {
    status: 'fresh',
    rendered: `[当前接续] ${record.text}${statePart}`
  };
}

/**
 * 附在主模型系统提示词末尾的指令片段
 */
export const NEXT_ACTION_SYSTEM_INSTRUCTION = `在每轮回复的最末尾，附上一个简短的隐藏记录块（用户不可见），格式严格如下：
<tidemem_next>
{"topic_hint":"当前在聊的简短主题（纯聊天氛围可留空）","next":"1~2句：刚才聊到哪，下一步怎么接","user_state":"对方此刻状态（可留空）","promised":false,"status":[]}
</tidemem_next>
若对方提到明确的近期现实日程（如“这周期末”“明天出门”），可在 status 中添加 {"text":"...","ttl_hours":72}。`;
