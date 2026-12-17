/**
 * TideMem P2：L1 纪念盒（Keepsakes）
 *
 * 核心规则（对齐 v0.3 定稿）：
 *  1. 双方平等权限：user / her / mutual 均可直接收入纪念盒
 *  2. 温和节制：她主动收入默认每 7 天最多 2 条，避免稀释珍贵感；用户收入不设冷却
 *  3. 原话不可改写、永不压缩；上限 30 条，满额需共同取舍
 *  4. 双方均可移出（留审计记录）
 *  5. 渲染策略：命中关联话题注入全文；纪念日（同月同日）注入提醒；平时最多展示 5 条标题
 */

const DAY = 24 * 60 * 60 * 1000;
const MAX_KEEPSAKES = 30;
const HER_WEEKLY_LIMIT = 2;
const DEFAULT_TITLE_LIMIT = 5;

function toMonthDay(tsMs, tzOffsetMinutes = 480) {
  const shifted = new Date(tsMs + tzOffsetMinutes * 60 * 1000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate()
  };
}

/**
 * 向纪念盒收入一条珍贵瞬间
 */
export function addKeepsake(store, {
  id,
  scope = 'general',
  title,
  quotes,
  herFeeling = '',
  occurredAt,
  addedBy = 'user', // 'user' | 'her' | 'mutual'
  linkedTopic = '',
  nowMs = Date.now(),
  offline = false // 离线回填：跳过"her 每周 2 条"频控（容量上限仍生效）
}) {
  if (!['user', 'her', 'mutual'].includes(addedBy)) {
    throw new Error(`Invalid addedBy: ${addedBy}`);
  }
  if (!title?.trim() || !quotes?.trim()) {
    throw new Error('Keepsake requires non-empty title and quotes');
  }

  const all = store.listKeepsakes(scope);
  if (all.length >= MAX_KEEPSAKES) {
    return {
      ok: false,
      reason: 'capacity_full',
      message: `纪念盒已满（上限 ${MAX_KEEPSAKES} 条），需要你们一起取舍后再收入新回忆`
    };
  }

  // 她主动收入时采用温和的每周频率节制（用户收入不受限）；离线回填跳过
  if (addedBy === 'her' && !offline) {
    const recentHer = store.countRecentHerKeepsakes(scope, nowMs - 7 * DAY);
    if (recentHer >= HER_WEEKLY_LIMIT) {
      return {
        ok: false,
        reason: 'her_rate_limited',
        message: `本周已主动收入 ${recentHer} 条纪念盒，保持克制，留给真正难忘的瞬间`
      };
    }
  }

  const row = {
    id,
    scope,
    title: title.trim().slice(0, 80),
    quotes: quotes.trim(), // 原话完整保留，不截断不改写
    her_feeling: herFeeling.trim().slice(0, 200),
    occurred_at: occurredAt ?? nowMs,
    added_by: addedBy,
    linked_topic: linkedTopic.trim(),
    created_at: nowMs
  };
  store.insertKeepsake(row);
  store.logAudit({
    targetType: 'keepsake',
    targetId: id,
    action: 'add',
    actor: addedBy === 'her' ? 'her' : 'user_ui',
    after: row,
    createdAt: nowMs
  });

  return { ok: true, keepsake: row };
}

/**
 * 移出纪念盒（双方均有权限，留审计记录）
 */
export function removeKeepsake(store, { id, actor = 'user_ui', note = '', nowMs = Date.now() }) {
  const existing = store.getKeepsake(id);
  if (!existing) return { ok: false, reason: 'not_found' };

  store.deleteKeepsake(id);
  store.logAudit({
    targetType: 'keepsake',
    targetId: id,
    action: 'remove',
    actor,
    before: existing,
    note,
    createdAt: nowMs
  });
  return { ok: true, removed: existing };
}

/**
 * 按需渲染纪念盒给上下文：
 *  - 命中当前活跃话题（activeTopicIds）→ 注入原话全文 + 感受
 *  - 今天是纪念日（同月同日且非当年当天）→ 注入纪念日提醒
 *  - 其余按时间倒序最多展示 5 条标题
 */
export function renderKeepsakesForContext(store, {
  scope = 'general',
  activeTopicIds = [],
  nowMs = Date.now(),
  tzOffsetMinutes = 480
} = {}) {
  const all = store.listKeepsakes(scope);
  if (all.length === 0) return { fullItems: [], anniversaryItems: [], titleItems: [], rendered: '' };

  const activeSet = new Set(activeTopicIds);
  const today = toMonthDay(nowMs, tzOffsetMinutes);

  const fullItems = [];
  const anniversaryItems = [];
  const rest = [];

  for (const k of all) {
    const md = toMonthDay(k.occurred_at, tzOffsetMinutes);
    const isAnniversary = md.month === today.month && md.day === today.day && md.year < today.year;

    if (k.linked_topic && activeSet.has(k.linked_topic)) {
      fullItems.push(k);
    } else if (isAnniversary) {
      anniversaryItems.push(k);
    } else {
      rest.push(k);
    }
  }

  const titleItems = rest.slice(0, DEFAULT_TITLE_LIMIT);
  const lines = [];

  for (const k of fullItems) {
    const who = k.added_by === 'her' ? '她收入' : k.added_by === 'mutual' ? '共同收入' : '他收入';
    const feeling = k.her_feeling ? `｜感受：${k.her_feeling}` : '';
    lines.push(`- 【原话定格·${k.title}】（${who}）：“${k.quotes}”${feeling}`);
  }
  for (const k of anniversaryItems) {
    lines.push(`- 【纪念日提醒】今天是「${k.title}」的日子`);
  }
  if (titleItems.length > 0) {
    lines.push(`- 纪念盒珍藏目录：${titleItems.map((k) => `《${k.title}》`).join('、')}`);
  }

  return {
    fullItems,
    anniversaryItems,
    titleItems,
    rendered: lines.length > 0 ? `[纪念盒 · L1（原话永不改写）]\n${lines.join('\n')}` : ''
  };
}
