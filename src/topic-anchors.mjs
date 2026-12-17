/**
 * 子锚点模块 (src/topic-anchors.mjs)
 *
 * 功能：对 hits 超过阈值的大话题，按时间分段（每段 N 轮），
 *       从每段中选 emotion_score 最高、相同时取 turn_no 最早 的一条 user hit，
 *       存入 topic_anchors 表作为"情感锚点"。
 *
 * 用途：检索时大话题的候选不再是全部几千条 hits，而是这些锚点，
 *       从而让情感独特的原话在精排中胜过同语域的普通消息。
 *
 * 表结构：
 *   topic_anchors(topic_id, turn_no, emotion_score, segment_no, created_at)
 *   PK(topic_id, segment_no) — 每话题每段一条
 *
 * 导出：
 *   buildTopicAnchors(store, opts) → { processed, segments }
 *   getTopicAnchors(store, topicId) → AnchorRow[]
 */

const ANCHOR_HITS_THRESHOLD = 100;  // 话题 hits 超过此数量才建锚点
const SEGMENT_SIZE = 50;            // 每段包含多少轮

export function ensureAnchorTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS topic_anchors (
      topic_id    TEXT NOT NULL,
      turn_no     INTEGER NOT NULL,
      emotion_score REAL NOT NULL DEFAULT 0.0,
      segment_no  INTEGER NOT NULL,
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (topic_id, segment_no)
    );
    CREATE INDEX IF NOT EXISTS idx_topic_anchors_topic
      ON topic_anchors(topic_id);
  `);
}

/**
 * 为大话题构建情感锚点
 * @param {object} store  TideMemStore 实例
 * @param {object} opts
 * @param {number} [opts.hitsThreshold=100]  触发建锚点的 hits 下限
 * @param {number} [opts.segmentSize=50]     每段包含多少轮
 * @param {string} [opts.scope='general']
 * @param {boolean} [opts.rebuild=false]     true=清空重建，false=增量
 * @returns {{ processed: number, anchors: number }}
 */
export function buildTopicAnchors(store, {
  hitsThreshold = ANCHOR_HITS_THRESHOLD,
  segmentSize = SEGMENT_SIZE,
  scope = 'general',
  rebuild = false,
} = {}) {
  const db = store.db;
  ensureAnchorTable(db);

  if (rebuild) {
    db.exec('DELETE FROM topic_anchors');
  }

  // 找出 hits 超阈值的话题（排除 merged 话题）
  const bigTopics = db.prepare(`
    SELECT t.id, COUNT(h.turn_no) AS hit_count
    FROM topics t
    JOIN topic_hits h ON t.id = h.topic_id
    WHERE t.scope = ? AND (t.tier IS NULL OR t.tier != 'merged')
      AND h.source = 'user'
    GROUP BY t.id
    HAVING hit_count >= ?
  `).all(scope, hitsThreshold);

  let processed = 0, totalAnchors = 0;

  const upsertAnchor = db.prepare(`
    INSERT OR REPLACE INTO topic_anchors (topic_id, turn_no, emotion_score, segment_no, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);

  const nowMs = Date.now();

  for (const { id: topicId, hit_count } of bigTopics) {
    // 获取该话题所有 user hits，按 turn_no 排序
    const hits = db.prepare(`
      SELECT turn_no, emotion_score
      FROM topic_hits
      WHERE topic_id = ? AND source = 'user'
      ORDER BY turn_no ASC
    `).all(topicId);

    if (hits.length < hitsThreshold) continue;

    // 按 turn_no 范围分段：[min, min+segmentSize), [min+segmentSize, min+2*segmentSize), ...
    const minTurn = hits[0].turn_no;
    const maxTurn = hits[hits.length - 1].turn_no;
    const totalSegments = Math.ceil((maxTurn - minTurn + 1) / segmentSize);

    // 建 segment → hits 映射
    const segments = new Map();
    for (const h of hits) {
      const segNo = Math.floor((h.turn_no - minTurn) / segmentSize);
      if (!segments.has(segNo)) segments.set(segNo, []);
      segments.get(segNo).push(h);
    }

    // 每段选情感分最高、相同时取 turn_no 最小的那条
    db.exec('BEGIN');
    try {
      let anchorsBuilt = 0;
      for (const [segNo, segHits] of segments) {
        // 只选强情感 (>=0.5) 的；没有强情感就选 turn_no 最小的
        const strong = segHits.filter(h => h.emotion_score >= 0.5);
        const pool = strong.length > 0 ? strong : segHits;
        const best = pool.reduce((a, b) =>
          b.emotion_score > a.emotion_score ? b :
          b.emotion_score === a.emotion_score && b.turn_no < a.turn_no ? b : a
        );
        upsertAnchor.run(topicId, best.turn_no, best.emotion_score, segNo, nowMs);
        anchorsBuilt++;
      }
      db.exec('COMMIT');
      totalAnchors += anchorsBuilt;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    processed++;
  }

  return { processed, anchors: totalAnchors };
}

/**
 * 获取话题的情感锚点列表（用于检索时替代全量 hits）
 * @param {object} store
 * @param {string} topicId
 * @returns {Array<{turn_no, emotion_score, segment_no}>}
 */
export function getTopicAnchors(store, topicId) {
  const db = store.db;
  ensureAnchorTable(db);
  return db.prepare(`
    SELECT turn_no, emotion_score, segment_no
    FROM topic_anchors WHERE topic_id = ?
    ORDER BY segment_no ASC
  `).all(topicId);
}
