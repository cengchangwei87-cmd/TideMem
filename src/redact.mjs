/**
 * TideMem 连带彻底遗忘引擎（Redact · 落地的「遗忘权」）
 *
 * 借鉴 meru-mind 的合规级 redact 思想：
 *  - 开启 PRAGMA secure_delete = ON，确保 SQLite 物理擦除已删页内容
 *  - 支持按单条 ID 彻底抹除，或按关键词/事件做跨层连带抹除（印象、话题+命中+关联、纪念盒、近况、手记、周信 + FTS5 索引）
 *  - 审计日志只记录“已抹除行为与数量”，绝不把被删原文回写到 memory_audit 造成二次残留
 */

function matchesKeyword(text, kwLower) {
  return String(text || '').toLowerCase().includes(kwLower);
}

/**
 * 彻底抹除单条记忆或按关键词连带抹除相关记忆（含派生 FTS5 索引）
 */
export function redactMemory(store, {
  scope = 'general',
  targetType = 'keyword', // 'impression' | 'topic' | 'keepsake' | 'weekly_letter' | 'self_journal' | 'keyword'
  id = '',
  keyword = '',
  cascadeLinked = true,
  actor = 'user_ui',
  reason = '',
  nowMs = Date.now()
} = {}) {
  store.db.exec('PRAGMA secure_delete = ON;');

  const counts = {
    impressions: 0,
    topics: 0,
    keepsakes: 0,
    weeklyLetters: 0,
    selfJournals: 0,
    statusItems: 0
  };

  if (targetType === 'impression' && id) {
    counts.impressions += store.deleteImpression(id);
  } else if (targetType === 'keepsake' && id) {
    counts.keepsakes += store.deleteKeepsake(id);
  } else if (targetType === 'weekly_letter' && id) {
    counts.weeklyLetters += store.deleteWeeklyLetter(id);
  } else if (targetType === 'self_journal' && id) {
    counts.selfJournals += store.deleteSelfJournal(id);
  } else if (targetType === 'topic' && id) {
    counts.topics += store.deleteTopic(id);
    if (cascadeLinked) {
      for (const k of store.listKeepsakes(scope)) {
        if (k.linked_topic === id) {
          counts.keepsakes += store.deleteKeepsake(k.id);
        }
      }
      const journals = store.db
        .prepare('SELECT id FROM self_journal WHERE scope = ? AND linked_topic = ?')
        .all(scope, id);
      for (const j of journals) {
        counts.selfJournals += store.deleteSelfJournal(j.id);
      }
    }
  } else if (targetType === 'keyword') {
    const kw = String(keyword || '').trim().toLowerCase();
    if (!kw) return { ok: false, reason: 'empty_keyword', counts, totalRedacted: 0 };

    // 1. 现实近况
    const statuses = store.db.prepare('SELECT id, text FROM status_items WHERE scope = ?').all(scope);
    for (const s of statuses) {
      if (matchesKeyword(s.text, kw)) {
        counts.statusItems += store.deleteStatusItem(s.id);
      }
    }

    // 2. L2 印象（含 trajectory）
    const imps = store.db.prepare('SELECT id, text, trajectory FROM impressions WHERE scope = ?').all(scope);
    for (const imp of imps) {
      if (matchesKeyword(imp.text, kw) || matchesKeyword(imp.trajectory, kw)) {
        counts.impressions += store.deleteImpression(imp.id);
      }
    }

    // 3. L3/L4 话题（同步清理 hits、links 与 FTS5）
    const topics = store.listTopics(scope);
    const removedTopicIds = new Set();
    for (const t of topics) {
      if (matchesKeyword(t.title, kw) || matchesKeyword(t.card, kw) || matchesKeyword(t.value_evidence, kw)) {
        counts.topics += store.deleteTopic(t.id);
        removedTopicIds.add(t.id);
      }
    }

    // 4. L1 纪念盒（同步清理 FTS5）
    for (const k of store.listKeepsakes(scope)) {
      const hitText = matchesKeyword(k.title, kw) || matchesKeyword(k.quotes, kw) || matchesKeyword(k.her_feeling, kw);
      const hitLinked = cascadeLinked && k.linked_topic && removedTopicIds.has(k.linked_topic);
      if (hitText || hitLinked) {
        counts.keepsakes += store.deleteKeepsake(k.id);
      }
    }

    // 5. 反刍手记
    const journals = store.db.prepare('SELECT id, entry_text, linked_topic FROM self_journal WHERE scope = ?').all(scope);
    for (const j of journals) {
      const hitText = matchesKeyword(j.entry_text, kw);
      const hitLinked = cascadeLinked && j.linked_topic && removedTopicIds.has(j.linked_topic);
      if (hitText || hitLinked) {
        counts.selfJournals += store.deleteSelfJournal(j.id);
      }
    }

    // 6. 周书信（同步清理 FTS5）
    for (const l of store.listWeeklyLetters(scope)) {
      if (matchesKeyword(l.week_label, kw) || matchesKeyword(l.letter_text, kw) || matchesKeyword(l.her_words, kw)) {
        counts.weeklyLetters += store.deleteWeeklyLetter(l.id);
      }
    }
  } else {
    return { ok: false, reason: 'invalid_target', counts, totalRedacted: 0 };
  }

  const totalRedacted = Object.values(counts).reduce((a, b) => a + b, 0);

  // 零泄漏审计：不把被抹除的原文写进 before_json / after_json
  store.logAudit({
    targetType,
    targetId: id || `keyword:${scope}`,
    action: 'redact',
    actor,
    before: null,
    after: { redacted: true, counts, totalRedacted },
    note: String(reason || '').trim(),
    createdAt: nowMs
  });

  return { ok: true, counts, totalRedacted };
}
