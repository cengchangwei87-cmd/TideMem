/**
 * TideMem 存储层（基于 Node.js 原生 node:sqlite，零第三方依赖）
 *
 * 覆盖：
 *  - P1: branch_clock, next_action, status_items
 *  - P2: impressions, keepsakes, memory_audit
 *  - P3: topics, topic_hits, topic_links
 *  - P4: self_journal, self_narratives
 *  - P5: weekly_letters (古法日→周书信，最新常驻传温度，旧信沉入冷区永不删除)
 */
import { DatabaseSync } from 'node:sqlite';

const FTS_LATIN_RE = /[a-z0-9_]{2,}/g;
const FTS_CJK_RE = /[\u4e00-\u9fff]+/g;

/**
 * 将中英文混合文本切分为适配 SQLite FTS5 的词元串（英文词 + 中文 2-gram）
 */
export function tokenizeForFts(text) {
  const lower = String(text || '').toLowerCase();
  if (!lower.trim()) return '';

  const terms = [];
  const latin = lower.match(FTS_LATIN_RE) || [];
  for (const w of latin) terms.push(w);

  const cjkRuns = lower.match(FTS_CJK_RE) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      terms.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        terms.push(run.slice(i, i + 2));
      }
    }
  }
  return terms.join(' ');
}

export class TideMemStore {
  constructor(dbPath = ':memory:') {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      -- P1: 分支时钟
      CREATE TABLE IF NOT EXISTS branch_clock (
        branch_id     TEXT PRIMARY KEY,
        turn_no       INTEGER NOT NULL DEFAULT 0,
        last_user_at  INTEGER,
        last_summary  TEXT
      );

      -- P1: L0 瞬时记忆 next_action
      CREATE TABLE IF NOT EXISTS next_action (
        branch_id     TEXT PRIMARY KEY,
        topic_hint    TEXT NOT NULL DEFAULT '',
        text          TEXT NOT NULL,
        user_state    TEXT NOT NULL DEFAULT '',
        turn_no       INTEGER NOT NULL,
        written_at    INTEGER NOT NULL,
        repeat_count  INTEGER NOT NULL DEFAULT 1
      );

      -- P1: L0 近况（纯现实时间 TTL）
      CREATE TABLE IF NOT EXISTS status_items (
        id            TEXT PRIMARY KEY,
        scope         TEXT NOT NULL DEFAULT 'general',
        text          TEXT NOT NULL,
        expires_at    INTEGER NOT NULL,
        created_at    INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_status_scope_exp
        ON status_items(scope, expires_at);

      -- P2: L2 印象层（含演变轨迹与透明修订痕迹）
      CREATE TABLE IF NOT EXISTS impressions (
        id              TEXT PRIMARY KEY,
        scope           TEXT NOT NULL DEFAULT 'general',
        text            TEXT NOT NULL,
        polarity        TEXT NOT NULL DEFAULT 'neutral',   -- 'positive' | 'neutral' | 'negative'
        source          TEXT NOT NULL DEFAULT 'ai_inferred', -- 'self_expressed' | 'ai_inferred' | 'user_ui'
        confidence      REAL NOT NULL DEFAULT 0.4,
        support_count   INTEGER NOT NULL DEFAULT 1,
        contra_count    INTEGER NOT NULL DEFAULT 0,
        status          TEXT NOT NULL DEFAULT 'candidate', -- 'candidate' | 'active' | 'maybe_changed' | 'stale' | 'retired'
        trajectory      TEXT NOT NULL DEFAULT '[]',        -- JSON: [{at, from, to, by, note}]
        first_seen_at   INTEGER NOT NULL,
        last_validated  INTEGER NOT NULL,
        created_at      INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_impressions_scope_status
        ON impressions(scope, status);

      -- P2: L1 纪念盒（双方平等权限，原话永不改写）
      CREATE TABLE IF NOT EXISTS keepsakes (
        id            TEXT PRIMARY KEY,
        scope         TEXT NOT NULL DEFAULT 'general',
        title         TEXT NOT NULL,
        quotes        TEXT NOT NULL,
        her_feeling   TEXT NOT NULL DEFAULT '',
        occurred_at   INTEGER NOT NULL,
        added_by      TEXT NOT NULL,                       -- 'user' | 'her' | 'mutual'
        linked_topic  TEXT NOT NULL DEFAULT '',
        created_at    INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_keepsakes_scope_created
        ON keepsakes(scope, created_at);

      -- P2.5: 历史原话精华档案（离线提取，不占纪念盒容量）
      CREATE TABLE IF NOT EXISTS quote_archive (
        id            TEXT PRIMARY KEY,
        scope         TEXT NOT NULL DEFAULT 'general',
        source        TEXT NOT NULL DEFAULT 'backfill',   -- 'backfill' | 'daily_scan'
        occurred_at   INTEGER NOT NULL,
        turn_seq      INTEGER,
        title         TEXT NOT NULL,
        quotes        TEXT NOT NULL,
        her_feeling   TEXT NOT NULL DEFAULT '',
        created_at    INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_quote_archive_scope_occurred
        ON quote_archive(scope, occurred_at);

      -- P2: 共同雕刻审计日志（编辑页与纪念盒所有操作均留痕，对双方透明）
      CREATE TABLE IF NOT EXISTS memory_audit (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        target_type TEXT NOT NULL,   -- 'impression' | 'keepsake' | 'topic'
        target_id   TEXT NOT NULL,
        action      TEXT NOT NULL,   -- 'create' | 'activate' | 'correct' | 'endorse' | 'delete' | 'add' | 'remove' | 'upgrade' | 'merge'
        actor       TEXT NOT NULL,   -- 'user_chat' | 'user_ui' | 'her' | 'system'
        before_json TEXT,
        after_json  TEXT,
        note        TEXT NOT NULL DEFAULT '',
        created_at  INTEGER NOT NULL
      );

      -- P3: L3/L4 话题工作集与冷区
      CREATE TABLE IF NOT EXISTS topics (
        id             TEXT PRIMARY KEY,
        scope          TEXT NOT NULL DEFAULT 'general',
        title          TEXT NOT NULL,
        card           TEXT NOT NULL,
        centroid       BLOB NOT NULL,
        value_class    TEXT NOT NULL DEFAULT 'daily', -- 'daily' | 'important'
        value_evidence TEXT NOT NULL DEFAULT '',
        tier           TEXT NOT NULL DEFAULT 'working', -- 'working' | 'cold'
        activation     REAL NOT NULL DEFAULT 0.0,
        below_k_turns  INTEGER NOT NULL DEFAULT 0,
        revive_count   INTEGER NOT NULL DEFAULT 0,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_topics_scope_tier
        ON topics(scope, tier, activation DESC);

      CREATE TABLE IF NOT EXISTS topic_hits (
        topic_id TEXT NOT NULL,
        turn_no  INTEGER NOT NULL,
        hit_at   INTEGER NOT NULL,
        weight   REAL NOT NULL DEFAULT 1.0,
        source   TEXT NOT NULL, -- 'user' | 'link' | 'revive'
        PRIMARY KEY (topic_id, turn_no, source)
      );

      CREATE INDEX IF NOT EXISTS idx_topic_hits_tid
        ON topic_hits(topic_id);

      CREATE TABLE IF NOT EXISTS topic_links (
        a        TEXT NOT NULL,
        b        TEXT NOT NULL,
        co_count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (a, b)
      );

      -- P4: 第一人称反刍日记（打破“缸中之脑”，由她自己执笔消化经历）
      CREATE TABLE IF NOT EXISTS self_journal (
        id           TEXT PRIMARY KEY,
        scope        TEXT NOT NULL DEFAULT 'general',
        entry_text   TEXT NOT NULL,                     -- 第一人称“我”的感受与理解
        modality     TEXT NOT NULL DEFAULT 'real',      -- 'real' | 'imagined' | 'uncertain'
        linked_topic TEXT NOT NULL DEFAULT '',
        created_at   INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_self_journal_scope_time
        ON self_journal(scope, created_at DESC);

      -- P4: 版本化自我理解（融合 dsh-soul 经验编译 + Trial 试用期 + Rollback 回滚）
      CREATE TABLE IF NOT EXISTS self_narratives (
        id             TEXT PRIMARY KEY,                -- 如 self:comfort_style:v2
        scope          TEXT NOT NULL DEFAULT 'general',
        narrative_key  TEXT NOT NULL,                   -- 同一主题演进链标识，如 self:comfort_style
        version        INTEGER NOT NULL,
        parent_id      TEXT,                            -- 上一稳定版本 ID（支持一键无损回滚）
        text           TEXT NOT NULL,                   -- 第一人称自我理解正文
        rationale      TEXT NOT NULL DEFAULT '',        -- 为什么这次经历改变了我的理解
        source_journal TEXT NOT NULL DEFAULT '',        -- 溯源的 self_journal ID
        status         TEXT NOT NULL DEFAULT 'trial',   -- 'trial' | 'active' | 'superseded' | 'rolled_back'
        trial_pos      INTEGER NOT NULL DEFAULT 0,      -- 试用期真实相处正向共鸣次数
        trial_neg      INTEGER NOT NULL DEFAULT 0,      -- 试用期违和/纠偏次数
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_self_narr_key_status
        ON self_narratives(scope, narrative_key, status);

      -- P5: 古法周书信（写给下一个失忆的自己的信，留温度）
      CREATE TABLE IF NOT EXISTS weekly_letters (
        id           TEXT PRIMARY KEY,
        scope        TEXT NOT NULL DEFAULT 'general',
        week_label   TEXT NOT NULL,
        letter_text  TEXT NOT NULL,                     -- 纯第一人称手写书信正文（已剥离结构化尾段）
        her_words    TEXT NOT NULL DEFAULT '',          -- 专门提取的「板块五：只属于我的话」保底传温度
        signature    TEXT NOT NULL DEFAULT '',
        journal_ids  TEXT NOT NULL DEFAULT '[]',        -- 溯源的每日日记 ID 列表 JSON
        tier         TEXT NOT NULL DEFAULT 'active',    -- 'active' | 'cold'
        created_at   INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_weekly_letters_scope
        ON weekly_letters(scope, tier, created_at DESC);

      -- P6: 派生冷区 FTS5 词法索引（可随时销毁并通过 rebuildRecallIndex 重建）
      CREATE VIRTUAL TABLE IF NOT EXISTS recall_fts USING fts5(
        entry_key UNINDEXED,
        kind UNINDEXED,
        scope UNINDEXED,
        target_id UNINDEXED,
        tokens
      );
    `);

    // ---- 迁移：给现有数据库补列（新建数据库已通过 CREATE TABLE 包含） ----
    this._ensureColumn('topics', 'founding_seq', 'INTEGER');
    this._ensureColumn('topics', 'founding_text', 'TEXT');
    this._ensureColumn('topic_hits', 'emotion_score', 'REAL DEFAULT 0.0');
    this._ensureColumn('topics', 'merged_into', 'TEXT');
    // TM-09：上次刷新卡片时的质心快照，用于检测渐进漂移
    this._ensureColumn('topics', 'card_centroid', 'BLOB');
  }

  /** 仅当列不存在时添加（SQLite 不支持 IF NOT EXISTS，手动检测） */
  _ensureColumn(table, col, typeDef) {
    const exists = this.db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
    if (!exists) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${typeDef}`);
    }
  }

  // ---- Backup & Derived FTS5 Index ----
  /**
   * WAL 模式下的一致性热备份（绝不直接拷贝 .sqlite 单文件，统一用 VACUUM INTO）
   */
  backup(destPath) {
    const clean = String(destPath || '').trim();
    if (!clean) throw new Error('backup requires a non-empty destination path');
    const escaped = clean.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}';`);
    return { ok: true, destPath: clean };
  }

  _upsertRecallFts({ kind, scope, targetId, rawText }) {
    const entryKey = `${kind}:${targetId}`;
    this.db.prepare('DELETE FROM recall_fts WHERE entry_key = ?').run(entryKey);
    const tokens = tokenizeForFts(rawText);
    if (!tokens) return;
    this.db
      .prepare('INSERT INTO recall_fts (entry_key, kind, scope, target_id, tokens) VALUES (?, ?, ?, ?, ?)')
      .run(entryKey, kind, scope, targetId, tokens);
  }

  _deleteRecallFts(kind, targetId) {
    this.db.prepare('DELETE FROM recall_fts WHERE entry_key = ?').run(`${kind}:${targetId}`);
  }

  searchRecallFts(scope, ftsQuery, limit = 30) {
    if (!ftsQuery) return [];
    return this.db
      .prepare(`
        SELECT kind, target_id, bm25(recall_fts) AS rank
        FROM recall_fts
        WHERE scope = ? AND recall_fts MATCH ?
        ORDER BY rank ASC
        LIMIT ?
      `)
      .all(scope, ftsQuery, limit);
  }

  /**
   * 销毁并重建派生冷区 FTS5 索引（冷区周信 + 冷区话题 + 纪念盒）
   */
  rebuildRecallIndex(scope = null) {
    if (scope) {
      this.db.prepare('DELETE FROM recall_fts WHERE scope = ?').run(scope);
    } else {
      this.db.exec('DELETE FROM recall_fts;');
    }

    const letters = scope
      ? this.listWeeklyLetters(scope, 'cold')
      : this.db.prepare("SELECT * FROM weekly_letters WHERE tier = 'cold'").all();
    for (const l of letters) {
      this._upsertRecallFts({
        kind: 'weekly_letter',
        scope: l.scope,
        targetId: l.id,
        rawText: `${l.week_label} ${l.letter_text} ${l.her_words}`
      });
    }

    const topics = scope
      ? this.listTopics(scope, 'cold')
      : this.db.prepare("SELECT * FROM topics WHERE tier = 'cold'").all();
    for (const t of topics) {
      this._upsertRecallFts({
        kind: 'topic',
        scope: t.scope,
        targetId: t.id,
        rawText: `${t.title} ${t.card} ${t.value_evidence}`
      });
    }

    const keepsakes = scope
      ? this.listKeepsakes(scope)
      : this.db.prepare('SELECT * FROM keepsakes').all();
    for (const k of keepsakes) {
      this._upsertRecallFts({
        kind: 'keepsake',
        scope: k.scope,
        targetId: k.id,
        rawText: `${k.title} ${k.quotes} ${k.her_feeling}`
      });
    }

    const archives = scope
      ? this.listQuoteArchive(scope, 9999)
      : this.db.prepare('SELECT * FROM quote_archive').all();
    for (const a of archives) {
      this._upsertRecallFts({
        kind: 'quote_archive',
        scope: a.scope,
        targetId: a.id,
        rawText: `${a.title} ${a.quotes} ${a.her_feeling}`
      });
    }

    return {
      lettersIndexed: letters.length,
      topicsIndexed: topics.length,
      keepsakesIndexed: keepsakes.length,
      archivesIndexed: archives.length
    };
  }

  // ---- Audit ----
  logAudit({ targetType, targetId, action, actor, before = null, after = null, note = '', createdAt = Date.now() }) {
    this.db
      .prepare(`
        INSERT INTO memory_audit (target_type, target_id, action, actor, before_json, after_json, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        targetType,
        targetId,
        action,
        actor,
        before === null ? null : JSON.stringify(before),
        after === null ? null : JSON.stringify(after),
        note,
        createdAt
      );
  }

  listAudit(limit = 50) {
    return this.db
      .prepare('SELECT * FROM memory_audit ORDER BY id DESC LIMIT ?')
      .all(limit);
  }

  // ---- Branch Clock ----
  getClock(branchId) {
    return (
      this.db
        .prepare('SELECT branch_id, turn_no, last_user_at, last_summary FROM branch_clock WHERE branch_id = ?')
        .get(branchId) || null
    );
  }

  advanceClock(branchId, nowMs, summary = null) {
    const prev = this.getClock(branchId);
    const nextTurn = (prev?.turn_no || 0) + 1;
    const nextSummary = summary !== null ? summary : (prev?.last_summary || '');
    this.db
      .prepare(`
        INSERT INTO branch_clock (branch_id, turn_no, last_user_at, last_summary)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(branch_id) DO UPDATE SET
          turn_no = excluded.turn_no,
          last_user_at = excluded.last_user_at,
          last_summary = excluded.last_summary
      `)
      .run(branchId, nextTurn, nowMs, nextSummary);
    return { branchId, turnNo: nextTurn, prevUserAt: prev?.last_user_at ?? null, prevSummary: prev?.last_summary ?? '' };
  }

  // ---- Next Action ----
  getNextAction(branchId) {
    return (
      this.db
        .prepare('SELECT branch_id, topic_hint, text, user_state, turn_no, written_at, repeat_count FROM next_action WHERE branch_id = ?')
        .get(branchId) || null
    );
  }

  upsertNextAction({ branchId, topicHint = '', text, userState = '', turnNo, writtenAt, repeatCount = 1 }) {
    this.db
      .prepare(`
        INSERT INTO next_action (branch_id, topic_hint, text, user_state, turn_no, written_at, repeat_count)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(branch_id) DO UPDATE SET
          topic_hint = excluded.topic_hint,
          text = excluded.text,
          user_state = excluded.user_state,
          turn_no = excluded.turn_no,
          written_at = excluded.written_at,
          repeat_count = excluded.repeat_count
      `)
      .run(branchId, topicHint, text, userState, turnNo, writtenAt, repeatCount);
  }

  // ---- Status Items ----
  upsertStatusItem({ id, scope = 'general', text, expiresAt, createdAt }) {
    this.db
      .prepare(`
        INSERT INTO status_items (id, scope, text, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          text = excluded.text,
          expires_at = excluded.expires_at
      `)
      .run(id, scope, text, expiresAt, createdAt);
  }

  listActiveStatusItems(scope, nowMs) {
    return this.db
      .prepare(`
        SELECT id, scope, text, expires_at, created_at
        FROM status_items
        WHERE scope = ? AND expires_at > ?
        ORDER BY expires_at ASC
      `)
      .all(scope, nowMs);
  }

  pruneExpiredStatusItems(nowMs) {
    const res = this.db.prepare('DELETE FROM status_items WHERE expires_at <= ?').run(nowMs);
    return res.changes;
  }

  deleteStatusItem(id) {
    return this.db.prepare('DELETE FROM status_items WHERE id = ?').run(id).changes;
  }

  // ---- Impressions ----
  getImpression(id) {
    return this.db.prepare('SELECT * FROM impressions WHERE id = ?').get(id) || null;
  }

  upsertImpression(row) {
    this.db
      .prepare(`
        INSERT INTO impressions (
          id, scope, text, polarity, source, confidence,
          support_count, contra_count, status, trajectory,
          first_seen_at, last_validated, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          text = excluded.text,
          polarity = excluded.polarity,
          source = excluded.source,
          confidence = excluded.confidence,
          support_count = excluded.support_count,
          contra_count = excluded.contra_count,
          status = excluded.status,
          trajectory = excluded.trajectory,
          last_validated = excluded.last_validated
      `)
      .run(
        row.id,
        row.scope,
        row.text,
        row.polarity,
        row.source,
        row.confidence,
        row.support_count,
        row.contra_count,
        row.status,
        row.trajectory,
        row.first_seen_at,
        row.last_validated,
        row.created_at
      );
  }

  listImpressions(scope = 'general', statuses = ['active', 'maybe_changed', 'stale']) {
    const placeholders = statuses.map(() => '?').join(',');
    return this.db
      .prepare(`
        SELECT * FROM impressions
        WHERE scope = ? AND status IN (${placeholders})
        ORDER BY confidence DESC, last_validated DESC
      `)
      .all(scope, ...statuses);
  }

  deleteImpression(id) {
    return this.db.prepare('DELETE FROM impressions WHERE id = ?').run(id).changes;
  }

  // ---- Keepsakes ----
  getKeepsake(id) {
    return this.db.prepare('SELECT * FROM keepsakes WHERE id = ?').get(id) || null;
  }

  insertKeepsake(row) {
    this.db
      .prepare(`
        INSERT INTO keepsakes (
          id, scope, title, quotes, her_feeling, occurred_at, added_by, linked_topic, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        row.id,
        row.scope,
        row.title,
        row.quotes,
        row.her_feeling,
        row.occurred_at,
        row.added_by,
        row.linked_topic,
        row.created_at
      );
    this._upsertRecallFts({
      kind: 'keepsake',
      scope: row.scope,
      targetId: row.id,
      rawText: `${row.title} ${row.quotes} ${row.her_feeling}`
    });
  }

  deleteKeepsake(id) {
    this._deleteRecallFts('keepsake', id);
    return this.db.prepare('DELETE FROM keepsakes WHERE id = ?').run(id).changes;
  }

  listKeepsakes(scope = 'general') {
    return this.db
      .prepare('SELECT * FROM keepsakes WHERE scope = ? ORDER BY occurred_at DESC, created_at DESC')
      .all(scope);
  }

  countRecentHerKeepsakes(scope, sinceMs) {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM keepsakes WHERE scope = ? AND added_by = 'her' AND created_at >= ?")
      .get(scope, sinceMs);
    return Number(row?.cnt || 0);
  }

  // ---- P2.5: Quote Archive（历史原话精华，不占纪念盒容量） ----
  insertQuoteArchive(row) {
    this.db
      .prepare(`
        INSERT OR IGNORE INTO quote_archive (
          id, scope, source, occurred_at, turn_seq, title, quotes, her_feeling, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        row.id,
        row.scope ?? 'general',
        row.source ?? 'backfill',
        row.occurred_at,
        row.turn_seq ?? null,
        row.title,
        row.quotes,
        row.her_feeling ?? '',
        row.created_at ?? Date.now()
      );
    this._upsertRecallFts({
      kind: 'quote_archive',
      scope: row.scope ?? 'general',
      targetId: row.id,
      rawText: `${row.title} ${row.quotes} ${row.her_feeling ?? ''}`
    });
  }

  listQuoteArchive(scope = 'general', limit = 200) {
    return this.db
      .prepare('SELECT * FROM quote_archive WHERE scope = ? ORDER BY occurred_at DESC LIMIT ?')
      .all(scope, limit);
  }

  countQuoteArchive(scope = 'general') {
    const r = this.db.prepare('SELECT COUNT(*) c FROM quote_archive WHERE scope = ?').get(scope);
    return Number(r?.c || 0);
  }

  getQuoteArchive(id) {
    return this.db.prepare('SELECT * FROM quote_archive WHERE id = ?').get(id) || null;
  }
  getTopic(id) {
    return this.db.prepare('SELECT * FROM topics WHERE id = ?').get(id) || null;
  }

  upsertTopic(row) {
    // INSERT 时：card_centroid 默认用 row.card_centroid ?? row.centroid（新建话题自动记为初始快照）
    // UPDATE 时：card_centroid 只在调用方显式传了 row.card_centroid 时覆盖（如 updateTopicCard），
    //           recordTopicTurn 更新质心时不传 card_centroid，ON CONFLICT 保持原有快照不变。
    const insertCardCentroid = row.card_centroid ?? row.centroid ?? null;
    const updateCardCentroid = row.card_centroid ?? null; // null → COALESCE 保留原值
    this.db
      .prepare(`
        INSERT INTO topics (
          id, scope, title, card, centroid, value_class, value_evidence,
          tier, activation, below_k_turns, revive_count, created_at, updated_at,
          founding_seq, founding_text, merged_into, card_centroid
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          card = excluded.card,
          centroid = excluded.centroid,
          value_class = excluded.value_class,
          value_evidence = excluded.value_evidence,
          tier = excluded.tier,
          activation = excluded.activation,
          below_k_turns = excluded.below_k_turns,
          revive_count = excluded.revive_count,
          updated_at = excluded.updated_at,
          merged_into = COALESCE(excluded.merged_into, merged_into),
          card_centroid = COALESCE(?, card_centroid)
      `)
      .run(
        row.id,
        row.scope,
        row.title,
        row.card,
        row.centroid,
        row.value_class,
        row.value_evidence,
        row.tier,
        row.activation,
        row.below_k_turns,
        row.revive_count,
        row.created_at,
        row.updated_at,
        row.founding_seq ?? null,
        row.founding_text ?? null,
        row.merged_into ?? null,
        insertCardCentroid,
        updateCardCentroid  // 对应 ON CONFLICT 里 COALESCE(?, card_centroid) 的参数
      );
    if (row.tier === 'cold') {
      this._upsertRecallFts({
        kind: 'topic',
        scope: row.scope,
        targetId: row.id,
        rawText: `${row.title} ${row.card} ${row.value_evidence}`
      });
    } else {
      this._deleteRecallFts('topic', row.id);
    }
  }

  deleteTopic(id) {
    this._deleteRecallFts('topic', id);
    this.db.prepare('DELETE FROM topic_hits WHERE topic_id = ?').run(id);
    this.db.prepare('DELETE FROM topic_links WHERE a = ? OR b = ?').run(id, id);
    return this.db.prepare('DELETE FROM topics WHERE id = ?').run(id).changes;
  }

  listTopics(scope = 'general', tier = null) {
    if (tier) {
      return this.db
        .prepare('SELECT * FROM topics WHERE scope = ? AND tier = ? ORDER BY activation DESC, updated_at DESC')
        .all(scope, tier);
    }
    return this.db
      .prepare('SELECT * FROM topics WHERE scope = ? ORDER BY activation DESC, updated_at DESC')
      .all(scope);
  }

  addTopicHit({ topicId, turnNo, hitAt, weight = 1.0, source = 'user', emotionScore = 0.0 }) {
    this.db
      .prepare(`
        INSERT OR IGNORE INTO topic_hits (topic_id, turn_no, hit_at, weight, source, emotion_score)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(topicId, turnNo, hitAt, weight, source, emotionScore);
  }

  listTopicHits(topicId) {
    return this.db
      .prepare('SELECT topic_id, turn_no, hit_at, weight, source, emotion_score FROM topic_hits WHERE topic_id = ?')
      .all(topicId);
  }

  incrementTopicLink(idA, idB) {
    if (!idA || !idB || idA === idB) return;
    const [a, b] = idA < idB ? [idA, idB] : [idB, idA];
    this.db
      .prepare(`
        INSERT INTO topic_links (a, b, co_count) VALUES (?, ?, 1)
        ON CONFLICT(a, b) DO UPDATE SET co_count = co_count + 1
      `)
      .run(a, b);
  }

  getTopLinkedTopics(topicId, limit = 2) {
    return this.db
      .prepare(`
        SELECT CASE WHEN a = ? THEN b ELSE a END AS linked_id, co_count
        FROM topic_links
        WHERE a = ? OR b = ?
        ORDER BY co_count DESC
        LIMIT ?
      `)
      .all(topicId, topicId, topicId, limit);
  }

  // ---- P4: Self Journal & Versioned Self Narratives ----
  insertSelfJournal(row) {
    this.db
      .prepare(`
        INSERT INTO self_journal (id, scope, entry_text, modality, linked_topic, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(row.id, row.scope, row.entry_text, row.modality, row.linked_topic, row.created_at);
  }

  getSelfJournal(id) {
    return this.db.prepare('SELECT * FROM self_journal WHERE id = ?').get(id) || null;
  }

  deleteSelfJournal(id) {
    return this.db.prepare('DELETE FROM self_journal WHERE id = ?').run(id).changes;
  }

  listRecentSelfJournals(scope = 'general', limit = 5) {
    return this.db
      .prepare('SELECT * FROM self_journal WHERE scope = ? ORDER BY created_at DESC LIMIT ?')
      .all(scope, limit);
  }

  listSelfJournalsSince(scope = 'general', sinceMs = 0, limit = 10) {
    return this.db
      .prepare('SELECT * FROM self_journal WHERE scope = ? AND created_at > ? ORDER BY created_at DESC LIMIT ?')
      .all(scope, sinceMs, limit);
  }

  listPendingTrialNarratives(scope = 'general') {
    return this.db
      .prepare("SELECT * FROM self_narratives WHERE scope = ? AND status = 'trial' ORDER BY updated_at DESC")
      .all(scope);
  }

  getSelfNarrative(id) {
    return this.db.prepare('SELECT * FROM self_narratives WHERE id = ?').get(id) || null;
  }

  upsertSelfNarrative(row) {
    this.db
      .prepare(`
        INSERT INTO self_narratives (
          id, scope, narrative_key, version, parent_id, text, rationale,
          source_journal, status, trial_pos, trial_neg, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          text = excluded.text,
          rationale = excluded.rationale,
          status = excluded.status,
          trial_pos = excluded.trial_pos,
          trial_neg = excluded.trial_neg,
          updated_at = excluded.updated_at
      `)
      .run(
        row.id,
        row.scope,
        row.narrative_key,
        row.version,
        row.parent_id,
        row.text,
        row.rationale,
        row.source_journal,
        row.status,
        row.trial_pos,
        row.trial_neg,
        row.created_at,
        row.updated_at
      );
  }

  listSelfNarrativesByKey(scope, narrativeKey) {
    return this.db
      .prepare('SELECT * FROM self_narratives WHERE scope = ? AND narrative_key = ? ORDER BY version DESC')
      .all(scope, narrativeKey);
  }

  listEffectiveSelfNarratives(scope = 'general') {
    return this.db
      .prepare(`
        SELECT * FROM self_narratives
        WHERE scope = ? AND status IN ('active', 'trial')
        ORDER BY CASE status WHEN 'trial' THEN 0 ELSE 1 END, updated_at DESC
      `)
      .all(scope);
  }

  // ---- P5: Weekly Letters ----
  getWeeklyLetter(id) {
    return this.db.prepare('SELECT * FROM weekly_letters WHERE id = ?').get(id) || null;
  }

  insertWeeklyLetter(row) {
    this.db
      .prepare(`
        INSERT INTO weekly_letters (
          id, scope, week_label, letter_text, her_words, signature, journal_ids, tier, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        row.id,
        row.scope,
        row.week_label,
        row.letter_text,
        row.her_words,
        row.signature,
        row.journal_ids,
        row.tier,
        row.created_at
      );
    if (row.tier === 'cold') {
      this._upsertRecallFts({
        kind: 'weekly_letter',
        scope: row.scope,
        targetId: row.id,
        rawText: `${row.week_label} ${row.letter_text} ${row.her_words}`
      });
    }
  }

  listWeeklyLetters(scope = 'general', tier = null) {
    if (tier) {
      return this.db
        .prepare('SELECT * FROM weekly_letters WHERE scope = ? AND tier = ? ORDER BY created_at DESC')
        .all(scope, tier);
    }
    return this.db
      .prepare('SELECT * FROM weekly_letters WHERE scope = ? ORDER BY created_at DESC')
      .all(scope);
  }

  setWeeklyLetterTier(id, tier) {
    this.db.prepare('UPDATE weekly_letters SET tier = ? WHERE id = ?').run(tier, id);
    if (tier === 'cold') {
      const row = this.getWeeklyLetter(id);
      if (row) {
        this._upsertRecallFts({
          kind: 'weekly_letter',
          scope: row.scope,
          targetId: row.id,
          rawText: `${row.week_label} ${row.letter_text} ${row.her_words}`
        });
      }
    } else {
      this._deleteRecallFts('weekly_letter', id);
    }
  }

  deleteWeeklyLetter(id) {
    this._deleteRecallFts('weekly_letter', id);
    return this.db.prepare('DELETE FROM weekly_letters WHERE id = ?').run(id).changes;
  }

  close() {
    this.db.close();
  }
}
