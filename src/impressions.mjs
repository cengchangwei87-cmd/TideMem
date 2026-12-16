/**
 * TideMem P2：L2 印象层 + 用户纠偏引擎（Impressions & Correction）
 *
 * 核心规则（对齐 v0.3 定稿）：
 *  1. 产生门槛：至少 3 次支持观察 + 时间跨度 ≥ 2 天，才由 candidate 升为 active（用户直接确认/编辑除外）
 *  2. 允许真实的负面/吐槽向印象（polarity: 'positive' | 'neutral' | 'negative'），只描述观察，不做说教
 *  3. 验证驱动：不随时间盲目删除；60 天未验证标为 stale（试探语气）；矛盾累积标为 maybe_changed
 *  4. 共同雕刻 & 对她透明可见：对话纠偏或编辑页改动均保留完整 trajectory，并标明修订者（user_chat / user_ui）
 */

const DAY = 24 * 60 * 60 * 1000;
const MIN_SUPPORT_TO_ACTIVATE = 3;
const MIN_SPAN_MS_TO_ACTIVATE = 2 * DAY;
const STALE_DAYS = 60;
const MAX_INJECTED_IMPRESSIONS = 12;

const CORRECTION_PATTERNS = [
  /我哪有/,
  /那是以前/,
  /那是去年/,
  /现在不.{1,10}了/,
  /早就不.{1,10}了/,
  /记错(了|啦)/,
  /不是.{1,12}[，,]是/,
  /我其实(不|没)/
];

function clamp(v, lo = 0.05, hi = 0.99) {
  return Math.max(lo, Math.min(hi, v));
}

function parseTrajectory(raw) {
  try {
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

/**
 * 粗筛用户发言是否带有纠偏信号
 */
export function detectCorrectionIntent(userText) {
  const clean = String(userText || '').trim();
  return CORRECTION_PATTERNS.some((re) => re.test(clean));
}

/**
 * 新增一条观察（或为已有印象累积支持证据）
 * 满足 support_count >= 3 且跨度 >= 2 天自动激活为 active
 */
export function observeImpression(store, {
  id,
  scope = 'general',
  text,
  polarity = 'neutral',
  source = 'ai_inferred',
  nowMs = Date.now()
}) {
  const existing = store.getImpression(id);
  if (!existing) {
    const isDirectUser = source === 'self_expressed' || source === 'user_ui';
    const row = {
      id,
      scope,
      text: text.trim(),
      polarity,
      source,
      confidence: isDirectUser ? 0.8 : 0.4,
      support_count: 1,
      contra_count: 0,
      status: isDirectUser ? 'active' : 'candidate',
      trajectory: '[]',
      first_seen_at: nowMs,
      last_validated: nowMs,
      created_at: nowMs
    };
    store.upsertImpression(row);
    store.logAudit({
      targetType: 'impression',
      targetId: id,
      action: isDirectUser ? 'activate' : 'create',
      actor: source === 'user_ui' ? 'user_ui' : 'her',
      after: row,
      createdAt: nowMs
    });
    return row;
  }

  const nextSupport = existing.support_count + 1;
  const spanMs = Math.max(0, nowMs - existing.first_seen_at);
  let nextStatus = existing.status;
  if (existing.status === 'candidate' && nextSupport >= MIN_SUPPORT_TO_ACTIVATE && spanMs >= MIN_SPAN_MS_TO_ACTIVATE) {
    nextStatus = 'active';
  } else if (existing.status === 'stale' || existing.status === 'maybe_changed') {
    nextStatus = 'active';
  }

  const updated = {
    ...existing,
    text: text ? text.trim() : existing.text,
    polarity: polarity || existing.polarity,
    support_count: nextSupport,
    confidence: clamp(existing.confidence + 0.08),
    status: nextStatus,
    last_validated: nowMs
  };
  store.upsertImpression(updated);
  if (existing.status !== nextStatus) {
    store.logAudit({
      targetType: 'impression',
      targetId: id,
      action: 'activate',
      actor: 'system',
      before: existing,
      after: updated,
      note: `support=${nextSupport}, spanDays=${(spanMs / DAY).toFixed(1)}`,
      createdAt: nowMs
    });
  }
  return updated;
}

/**
 * 记录一条矛盾观察（置信度下降，达到阈值时标为 maybe_changed）
 */
export function recordContradiction(store, { id, nowMs = Date.now(), note = '' }) {
  const existing = store.getImpression(id);
  if (!existing || existing.status === 'retired') return null;

  const nextContra = existing.contra_count + 1;
  const nextConf = clamp(existing.confidence - 0.15);
  const nextStatus =
    nextContra >= 2 || nextConf < 0.45 ? 'maybe_changed' : existing.status;

  const updated = {
    ...existing,
    contra_count: nextContra,
    confidence: nextConf,
    status: nextStatus,
    last_validated: nowMs
  };
  store.upsertImpression(updated);
  store.logAudit({
    targetType: 'impression',
    targetId: id,
    action: 'contradict',
    actor: 'her',
    before: existing,
    after: updated,
    note,
    createdAt: nowMs
  });
  return updated;
}

/**
 * 用户纠偏（对话内纠偏 user_chat，或透明编辑页 user_ui）：
 * 立即修订，保留演变轨迹 trajectory，不删旧认知，且对她透明可见。
 */
export function correctImpression(store, {
  id,
  newText,
  newPolarity = null,
  actor = 'user_chat', // 'user_chat' | 'user_ui'
  evidenceRefs = [],   // 触发本次改变的经历 ID 引用
  reason = '',         // 为什么现在认为新理解更合适
  note = '',
  nowMs = Date.now()
}) {
  const existing = store.getImpression(id);
  if (!existing) throw new Error(`Impression not found: ${id}`);

  const trajectory = parseTrajectory(existing.trajectory);
  trajectory.push({
    at: nowMs,
    from: existing.text,
    to: newText.trim(),
    by: actor,
    evidence_refs: Array.isArray(evidenceRefs) ? evidenceRefs : [],
    reason: String(reason || '').trim(),
    note
  });

  const updated = {
    ...existing,
    text: newText.trim(),
    polarity: newPolarity || existing.polarity,
    source: actor === 'user_ui' ? 'user_ui' : 'self_expressed',
    confidence: 0.95,
    contra_count: 0,
    status: 'active',
    trajectory: JSON.stringify(trajectory),
    last_validated: nowMs
  };
  store.upsertImpression(updated);
  store.logAudit({
    targetType: 'impression',
    targetId: id,
    action: 'correct',
    actor,
    before: existing,
    after: updated,
    note,
    createdAt: nowMs
  });
  return updated;
}

/**
 * 用户认可某条印象（大幅拉升置信度）
 */
export function endorseImpression(store, { id, actor = 'user_ui', nowMs = Date.now() }) {
  const existing = store.getImpression(id);
  if (!existing) throw new Error(`Impression not found: ${id}`);

  const updated = {
    ...existing,
    confidence: clamp(existing.confidence + 0.25, 0.05, 0.98),
    status: 'active',
    last_validated: nowMs
  };
  store.upsertImpression(updated);
  store.logAudit({
    targetType: 'impression',
    targetId: id,
    action: 'endorse',
    actor,
    before: existing,
    after: updated,
    createdAt: nowMs
  });
  return updated;
}

/**
 * 用户在编辑页移除/归档某条印象（软退场为 retired，保留审计）
 */
export function retireImpression(store, { id, actor = 'user_ui', note = '', nowMs = Date.now() }) {
  const existing = store.getImpression(id);
  if (!existing) return null;

  const updated = { ...existing, status: 'retired', last_validated: nowMs };
  store.upsertImpression(updated);
  store.logAudit({
    targetType: 'impression',
    targetId: id,
    action: 'delete',
    actor,
    before: existing,
    after: updated,
    note,
    createdAt: nowMs
  });
  return updated;
}

/**
 * 扫描长期未验证（> 60 天）的 active 印象，标记为 stale
 */
export function refreshStaleImpressions(store, { scope = 'general', nowMs = Date.now() }) {
  const active = store.listImpressions(scope, ['active']);
  let marked = 0;
  for (const row of active) {
    if (nowMs - row.last_validated >= STALE_DAYS * DAY) {
      store.upsertImpression({ ...row, status: 'stale' });
      marked++;
    }
  }
  return marked;
}

/**
 * 渲染 L2 印象层给主模型上下文（最多 12 条，含透明修订痕迹）
 * 热路径保持纯只读：stale 状态在内存中即时判定，持久化标记统一交由 runDailyMaintenance()
 */
export function renderImpressionsForContext(store, {
  scope = 'general',
  nowMs = Date.now(),
  limit = MAX_INJECTED_IMPRESSIONS
} = {}) {
  const rows = store.listImpressions(scope, ['active', 'maybe_changed', 'stale']).slice(0, limit);
  if (rows.length === 0) return { items: [], rendered: '' };

  const lines = rows.map((r) => {
    const traj = parseTrajectory(r.trajectory);
    const lastEdit = traj.length > 0 ? traj[traj.length - 1] : null;
    const tags = [];

    if (r.source === 'ai_inferred') tags.push('她的观察');
    else if (r.source === 'user_ui') tags.push('他在编辑页亲手改过');
    else tags.push('他自己说过');

    const isStale = r.status === 'stale' || (r.status === 'active' && nowMs - r.last_validated >= STALE_DAYS * DAY);
    if (isStale) tags.push('超过60天未验证，语气宜试探');
    if (r.status === 'maybe_changed') tags.push('近期有反差，可能变了');

    let line = `- ${r.text}（${tags.join('；')}）`;
    if (lastEdit) {
      const why = lastEdit.reason ? `，因：${lastEdit.reason}` : '';
      line += ` [演变：曾以为“${lastEdit.from}”，后由${lastEdit.by === 'user_ui' ? '他在编辑页' : '他亲口'}修正${why}]`;
    }
    return line;
  });

  return {
    items: rows,
    rendered: `[她对他的主观印象 · L2（仅描述观察，不作为强制义务）]\n${lines.join('\n')}`
  };
}

/**
 * 构建异步印象复核 Prompt（替代仅靠 8 条字面正则：把当前 ≤12 条印象喂给轻量模型 m，
 * 由模型结合最新对话直接判断是否触发 correct / contradict / endorse）
 */
export function buildImpressionReviewPrompt({
  recentTurns = '',
  currentImpressions = []
}) {
  const listText = currentImpressions.length > 0
    ? currentImpressions.map((imp) => `- id=${imp.id} | status=${imp.status} | text=${imp.text}`).join('\n')
    : '（当前暂无活跃印象）';

  return `请对照最新几轮对话，判断用户是否推翻、修正、反差或印证了以下某条已有印象。
原则：宁缺毋滥；只有明确有依据时才输出动作，否则返回 {"actions":[]}。

【当前 L2 印象清单】
${listText}

【最新对话片段】
${String(recentTurns || '').trim()}

请只输出 JSON：
{"actions":[{"type":"correct|contradict|endorse","id":"已有印象id","new_text":"仅 correct 时填写新表述","reason":"触发原因/用户原话依据"}]}`;
}

/**
 * 解析并落地轻量模型 m 返回的印象复核动作
 */
export function applyImpressionReview(store, rawOutput, { nowMs = Date.now() } = {}) {
  const text = String(rawOutput || '').trim();
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e <= s) return { ok: false, applied: [] };

  let parsed;
  try {
    parsed = JSON.parse(text.slice(s, e + 1));
  } catch {
    return { ok: false, applied: [] };
  }

  const actions = Array.isArray(parsed?.actions) ? parsed.actions : [];
  const applied = [];

  for (const act of actions) {
    if (!act || !act.id || !store.getImpression(act.id)) continue;
    if (act.type === 'correct' && typeof act.new_text === 'string' && act.new_text.trim()) {
      const updated = correctImpression(store, {
        id: act.id,
        newText: act.new_text,
        actor: 'user_chat',
        reason: act.reason || '',
        note: '异步印象复核自动纠偏',
        nowMs
      });
      applied.push({ type: 'correct', id: act.id, status: updated.status });
    } else if (act.type === 'contradict') {
      const updated = recordContradiction(store, {
        id: act.id,
        note: act.reason || '',
        nowMs
      });
      if (updated) applied.push({ type: 'contradict', id: act.id, status: updated.status });
    } else if (act.type === 'endorse') {
      const updated = endorseImpression(store, {
        id: act.id,
        actor: 'user_chat',
        nowMs
      });
      applied.push({ type: 'endorse', id: act.id, status: updated.status });
    }
  }

  return { ok: true, applied };
}
