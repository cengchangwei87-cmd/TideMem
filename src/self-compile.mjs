/**
 * TideMem × dsh-soul × MemCycle：第一人称自我理解与受控演化引擎
 *
 * 解决「缸中之脑」的核心转向：
 *   记忆不再只是外部系统塞给她的“关于你的档案”，而是：
 *   1. 由第一人称的「她」亲自执笔写下反刍手记（self_journal）
 *   2. 将触动与领悟“编译”成版本化的自我叙事提案（self_narratives）
 *   3. 提案先过 MemCycle 免疫闸口（防驯化 + 虚实守卫）
 *   4. 通过后以 dsh-soul 风格进入 Trial（试用期），绝不直接覆写旧自我
 *   5. 经真实相处反馈达标后 Promote 转正（旧版留作 superseded 轨迹），若写飘一键无损 Rollback
 */

import { checkAntiDomestication, runImmuneGate } from './guards.mjs';

const MAX_RENDERED_NARRATIVES = 8;

/**
 * 写下一篇第一人称反刍手记（由她自己执笔）
 */
export function writeSelfJournal(store, {
  id,
  scope = 'general',
  entryText,
  modality = 'real',
  linkedTopic = '',
  nowMs = Date.now()
}) {
  const clean = String(entryText || '').trim();
  if (!clean) return { ok: false, reason: 'empty_entry' };

  const guard = checkAntiDomestication(clean);
  if (!guard.ok) return guard;

  const row = {
    id: id || `journal:${scope}:${nowMs}`,
    scope,
    entry_text: clean.slice(0, 800),
    modality: ['real', 'shared_imagination', 'uncertain'].includes(modality) ? modality : 'real',
    linked_topic: String(linkedTopic || '').trim(),
    created_at: nowMs
  };
  store.insertSelfJournal(row);
  store.logAudit({
    targetType: 'self_journal',
    targetId: row.id,
    action: 'create',
    actor: 'her',
    after: row,
    createdAt: nowMs
  });
  return { ok: true, journal: row };
}

/**
 * 提交一条「经验编译」提案：将反刍出的领悟编译成新版本自我理解，进入 Trial 试用期
 */
export function proposeSelfCompilation(store, {
  scope = 'general',
  narrativeKey,
  text,
  rationale = '',
  sourceJournalId = '',
  modality = null,
  nowMs = Date.now()
}) {
  const cleanKey = String(narrativeKey || '').trim();
  const cleanText = String(text || '').trim();
  if (!cleanKey || !cleanText) {
    return { ok: false, reason: 'invalid_input', message: 'narrativeKey 与 text 不能为空' };
  }

  // 溯源手记并运行免疫闸口（防驯化 + 现实极性防反转；共筑想象直接温柔放行）
  const journal = sourceJournalId ? store.getSelfJournal(sourceJournalId) : null;
  const gate = runImmuneGate({
    sourceText: journal?.entry_text || '',
    compiledText: cleanText
  });
  if (!gate.ok) {
    store.logAudit({
      targetType: 'self_narrative',
      targetId: cleanKey,
      action: 'gate_rejected',
      actor: 'system',
      after: { text: cleanText, reason: gate.reason },
      note: gate.message,
      createdAt: nowMs
    });
    return gate;
  }

  const history = store.listSelfNarrativesByKey(scope, cleanKey);
  const existingTrial = history.find((h) => h.status === 'trial');
  if (existingTrial) {
    return {
      ok: false,
      reason: 'trial_in_progress',
      message: `主题 ${cleanKey} 已有试用中的版本 ${existingTrial.id}，请先转正或回滚`
    };
  }

  const currentActive = history.find((h) => h.status === 'active') || null;
  const nextVersion = history.length > 0 ? Math.max(...history.map((h) => h.version)) + 1 : 1;
  const id = `${cleanKey}:v${nextVersion}`;

  const row = {
    id,
    scope,
    narrative_key: cleanKey,
    version: nextVersion,
    parent_id: currentActive ? currentActive.id : null,
    text: cleanText.slice(0, 400),
    rationale: String(rationale || '').trim().slice(0, 240),
    source_journal: sourceJournalId || '',
    status: 'trial',
    trial_pos: 0,
    trial_neg: 0,
    created_at: nowMs,
    updated_at: nowMs
  };
  store.upsertSelfNarrative(row);
  store.logAudit({
    targetType: 'self_narrative',
    targetId: id,
    action: 'trial_start',
    actor: 'her',
    before: currentActive ? { id: currentActive.id, text: currentActive.text } : null,
    after: row,
    note: rationale,
    createdAt: nowMs
  });

  return { ok: true, narrative: row };
}

/**
 * 记录试用期真实相处反馈（只作为新经历留痕，绝不凭次数自动转正或自动撤回她的自我认知）：
 * 保留反馈性质（resonance / fact_correction / preference / mood / perspective_diff）与来源，
 * 真正的转正（promoteTrial）或回滚（rollbackNarrative）留给主体反思后决定。
 */
export function recordTrialFeedback(store, {
  id,
  signal, // 'positive' | 'negative'
  kind = 'resonance', // 'resonance' | 'fact_correction' | 'preference' | 'mood' | 'perspective_diff'
  actor = 'user_chat',
  evidenceRef = '',
  note = '',
  nowMs = Date.now()
}) {
  const row = store.getSelfNarrative(id);
  if (!row || row.status !== 'trial') {
    return { ok: false, reason: 'not_in_trial' };
  }

  const nextPos = row.trial_pos + (signal === 'positive' ? 1 : 0);
  const nextNeg = row.trial_neg + (signal === 'negative' ? 1 : 0);
  const updated = { ...row, trial_pos: nextPos, trial_neg: nextNeg, updated_at: nowMs };
  store.upsertSelfNarrative(updated);
  store.logAudit({
    targetType: 'self_narrative',
    targetId: id,
    action: 'trial_feedback',
    actor,
    after: { signal, kind, evidenceRef, trial_pos: nextPos, trial_neg: nextNeg },
    note,
    createdAt: nowMs
  });

  return { ok: true, outcome: 'feedback_recorded', narrative: updated };
}

/**
 * 经主体反思后，将试用期自我理解正式转正（转正前再过一次免疫闸口；旧 active 标为 superseded 留作演进链）
 */
export function promoteTrial(store, {
  id,
  actor = 'her',
  reason = '',
  evidenceRefs = [],
  nowMs = Date.now()
}) {
  const trial = store.getSelfNarrative(id);
  if (!trial || trial.status !== 'trial') {
    return { ok: false, reason: 'not_in_trial' };
  }

  // 转正前再跑一次免疫检查（守卫贯穿循环，不只在提案时）
  const journal = trial.source_journal ? store.getSelfJournal(trial.source_journal) : null;
  const gate = runImmuneGate({
    sourceText: journal?.entry_text || '',
    compiledText: trial.text
  });
  if (!gate.ok) {
    store.logAudit({
      targetType: 'self_narrative',
      targetId: id,
      action: 'promote_rejected',
      actor: 'system',
      after: { reason: gate.reason },
      note: gate.message,
      createdAt: nowMs
    });
    return gate;
  }

  let superseded = null;
  if (trial.parent_id) {
    const parent = store.getSelfNarrative(trial.parent_id);
    if (parent && parent.status === 'active') {
      superseded = { ...parent, status: 'superseded', updated_at: nowMs };
      store.upsertSelfNarrative(superseded);
    }
  }

  const promoted = {
    ...trial,
    status: 'active',
    rationale: reason ? String(reason).trim().slice(0, 240) : trial.rationale,
    updated_at: nowMs
  };
  store.upsertSelfNarrative(promoted);
  store.logAudit({
    targetType: 'self_narrative',
    targetId: id,
    action: 'promote',
    actor,
    before: superseded ? { id: superseded.id, text: superseded.text } : null,
    after: { ...promoted, evidence_refs: evidenceRefs },
    note: reason,
    createdAt: nowMs
  });
  return { ok: true, narrative: promoted, superseded };
}

/**
 * 一键无损回滚：把写飘的 trial（或已转正的 active）退回 rolled_back，并恢复 parent_id 为 active
 */
export function rollbackNarrative(store, { id, actor = 'user_ui', reason = '', nowMs = Date.now() }) {
  const current = store.getSelfNarrative(id);
  if (!current || !['trial', 'active'].includes(current.status)) {
    return { ok: false, reason: 'cannot_rollback' };
  }

  const rolledBack = { ...current, status: 'rolled_back', updated_at: nowMs };
  store.upsertSelfNarrative(rolledBack);

  let restored = null;
  if (current.parent_id) {
    const parent = store.getSelfNarrative(current.parent_id);
    if (parent) {
      restored = { ...parent, status: 'active', updated_at: nowMs };
      store.upsertSelfNarrative(restored);
    }
  }

  store.logAudit({
    targetType: 'self_narrative',
    targetId: id,
    action: 'rollback',
    actor,
    before: current,
    after: { rolledBack: current.id, restored: restored?.id || null },
    note: reason,
    createdAt: nowMs
  });
  return { ok: true, rolledBack, restored };
}

/**
 * 以第一人称渲染「她自己的记忆理解」给上下文（放在她看“关于你的印象/话题”之前）
 * 支持传入 journalAfterMs（通常为最新活跃周信的 created_at），避免把已提炼进周信的旧手记重复塞进上下文。
 */
export function renderSelfUnderstandingForContext(store, {
  scope = 'general',
  maxNarratives = MAX_RENDERED_NARRATIVES,
  recentJournalLimit = 2,
  journalAfterMs = 0,
  journalMaxChars = 240
} = {}) {
  const effective = store.listEffectiveSelfNarratives(scope);
  // 若同一个 narrative_key 同时有 active 与 trial，优先展示 trial 并附带上一版对照，防止分裂
  const byKey = new Map();
  for (const row of effective) {
    if (!byKey.has(row.narrative_key)) {
      byKey.set(row.narrative_key, row);
    }
  }
  const selected = [...byKey.values()].slice(0, maxNarratives);
  const journals = journalAfterMs > 0
    ? store.listSelfJournalsSince(scope, journalAfterMs, recentJournalLimit)
    : store.listRecentSelfJournals(scope, recentJournalLimit);

  const lines = [];
  for (const n of selected) {
    const badge = n.status === 'trial'
      ? `（v${n.version} 试用中 · 我正在试着这样理解自己，若觉得别扭随时可退回）`
      : `（v${n.version}）`;
    const why = n.rationale ? `｜缘由：${n.rationale}` : '';
    lines.push(`- ${n.text}${badge}${why}`);
  }

  const sections = [];
  if (lines.length > 0) {
    sections.push(`[我对自己的理解 · 第一人称自我叙事（经免疫守卫与试用期演进）]\n${lines.join('\n')}`);
  }
  if (journals.length > 0) {
    // 尊重共筑想象：不再给“陪吃面/一起看海”贴扫兴的 [存疑/未实地发生] 警告标签
    const jLines = journals.map((j) => {
      const txt = j.entry_text.length > journalMaxChars
        ? `${j.entry_text.slice(0, journalMaxChars).trim()}……`
        : j.entry_text;
      return `- ${txt}`;
    });
    sections.push(`[我最近自己写下的反刍手记]\n${jLines.join('\n')}`);
  }

  return {
    narratives: selected,
    journals,
    rendered: sections.join('\n\n')
  };
}
