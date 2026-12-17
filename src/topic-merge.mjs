/**
 * TideMem 话题合并模块
 * 
 * 触发条件（保守）：
 *   cosineSim(质心A, 质心B) >= SIM_THRESHOLD (0.82)
 *   jaccard(hitsA, hitsB)   >= JAC_THRESHOLD (0.08)
 * 
 * 合并策略：
 *   - 保留 activation 最高的为主话题
 *   - 其余话题的 topic_hits 改写为主话题 id
 *   - 主话题质心用 hits 数量加权平均重算
 *   - 被合并话题的 tier 置为 'merged'，merged_into 记录主话题 id
 * 
 * 导出：runTopicMerge(store, opts?) → { merged, skipped, clusters }
 */

const SIM_THRESHOLD = 0.82;
const JAC_THRESHOLD = 0.08;

// ---- 工具函数 ----

function decodeF32(buf) {
  if (!buf) return null;
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}

function encodeF32(arr) {
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
}

function cosineSim(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-10);
}

function jaccard(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const v of setA) { if (setB.has(v)) inter++; }
  return inter / (setA.size + setB.size - inter);
}

/** Union-Find */
class UnionFind {
  constructor(ids) {
    this.parent = new Map(ids.map(id => [id, id]));
  }
  find(x) {
    while (this.parent.get(x) !== x) {
      const p = this.parent.get(x);
      this.parent.set(x, this.parent.get(p)); // 路径压缩
      x = p;
    }
    return x;
  }
  union(a, b) {
    this.parent.set(this.find(a), this.find(b));
  }
  clusters() {
    const map = new Map();
    for (const id of this.parent.keys()) {
      const root = this.find(id);
      if (!map.has(root)) map.set(root, []);
      map.get(root).push(id);
    }
    return [...map.values()].filter(c => c.length > 1);
  }
}

/**
 * 执行话题合并
 * @param {TideMemStore} store
 * @param {object} opts
 * @param {number} [opts.simThreshold=0.82]
 * @param {number} [opts.jacThreshold=0.08]
 * @param {boolean} [opts.dryRun=false]  - 只报告，不落库
 * @param {Function} [opts.log]          - 日志回调 (msg: string) => void
 * @returns {{ merged: number, skipped: number, clusters: Array }}
 */
export function runTopicMerge(store, {
  simThreshold = SIM_THRESHOLD,
  jacThreshold = JAC_THRESHOLD,
  dryRun = false,
  log = console.log,
} = {}) {
  const db = store.db;

  // 1. 加载所有有质心的话题（排除已合并的空壳）
  const topicsRaw = db.prepare(
    "SELECT id, title, tier, activation, centroid FROM topics WHERE centroid IS NOT NULL AND tier != 'merged'"
  ).all();

  const topics = topicsRaw
    .map(t => ({ ...t, vec: decodeF32(t.centroid) }))
    .filter(t => t.vec !== null);

  log(`[merge] 话题总数: ${topics.length}（含质心）`);

  // 2. 加载 topic_hits → Map<topic_id, Set<turn_no>>
  const hitsRows = db.prepare('SELECT topic_id, turn_no FROM topic_hits').all();
  const topicHitsMap = new Map();
  for (const { topic_id, turn_no } of hitsRows) {
    if (!topicHitsMap.has(topic_id)) topicHitsMap.set(topic_id, new Set());
    topicHitsMap.get(topic_id).add(turn_no);
  }

  // 3. 扫描全量话题对，找满足条件的候选
  const uf = new UnionFind(topics.map(t => t.id));
  let pairsFound = 0;

  for (let i = 0; i < topics.length; i++) {
    for (let j = i + 1; j < topics.length; j++) {
      const sim = cosineSim(topics[i].vec, topics[j].vec);
      if (sim < simThreshold) continue;

      const hA = topicHitsMap.get(topics[i].id);
      const hB = topicHitsMap.get(topics[j].id);
      const jac = jaccard(hA, hB);
      if (jac < jacThreshold) continue;

      uf.union(topics[i].id, topics[j].id);
      pairsFound++;
      log(`[merge] 候选对 sim=${sim.toFixed(4)} jac=${jac.toFixed(4)} ` +
          `"${topics[i].title.slice(0, 15)}" ↔ "${topics[j].title.slice(0, 15)}"`);
    }
  }

  log(`[merge] 满足条件的话题对: ${pairsFound}`);

  const clusters = uf.clusters();
  log(`[merge] 合并簇: ${clusters.length} 个`);

  if (clusters.length === 0) {
    log('[merge] 无需合并，退出');
    return { merged: 0, skipped: 0, clusters: [] };
  }

  if (dryRun) {
    log('[merge] dry-run 模式，不落库');
    for (const cluster of clusters) {
      const members = topics.filter(t => cluster.includes(t.id));
      log(`  簇(${members.length}): ${members.map(t => `"${t.title.slice(0, 20)}"`).join(' + ')}`);
    }
    return { merged: 0, skipped: 0, clusters };
  }

  // 4. 对每个簇执行合并
  const topicMap = new Map(topics.map(t => [t.id, t]));
  let totalMerged = 0;
  const resultClusters = [];

  // 确保 topics 表有 merged_into 列（如果不存在就加上）
  const cols = db.prepare('PRAGMA table_info(topics)').all().map(c => c.name);
  if (!cols.includes('merged_into')) {
    db.prepare('ALTER TABLE topics ADD COLUMN merged_into TEXT').run();
    log('[merge] 已添加 topics.merged_into 列');
  }

  const stmtUpdateHitsTopic = db.prepare(
    // 迁移次话题 hits 到主话题，包含 emotion_score
    'INSERT OR IGNORE INTO topic_hits (topic_id, turn_no, hit_at, weight, source, emotion_score) ' +
    'SELECT ?, turn_no, hit_at, weight, source, emotion_score FROM topic_hits WHERE topic_id = ?'
  );
  const stmtDeleteOldHits = db.prepare(
    'DELETE FROM topic_hits WHERE topic_id = ?'
  );
  const stmtMarkMerged = db.prepare(
    "UPDATE topics SET tier = 'merged', merged_into = ? WHERE id = ?"
  );
  const stmtUpdateCentroid = db.prepare(
    'UPDATE topics SET centroid = ? WHERE id = ?'
  );

  const hasFts = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='recall_fts'"
  ).get();

  const mergeClusters = (clusters) => {
    db.exec('BEGIN');
    try {
      for (const cluster of clusters) {
        const members = cluster.map(id => topicMap.get(id)).filter(Boolean);
        if (members.length < 2) continue;

        // 选 activation 最高的为主话题
        const primary = members.reduce((best, t) =>
          (t.activation ?? 0) > (best.activation ?? 0) ? t : best
        );
        const secondaries = members.filter(t => t.id !== primary.id);

        log(`[merge] 合并: 主话题 "${primary.title.slice(0, 25)}" (act=${primary.activation?.toFixed(3)})`);
        for (const s of secondaries) {
          log(`  ← 吸收 "${s.title.slice(0, 25)}" (act=${s.activation?.toFixed(3)})`);
        }

        // 计算新质心：hits 数量加权平均
        const hitsCount = (id) => topicHitsMap.get(id)?.size ?? 1;
        const totalHits = members.reduce((sum, t) => sum + hitsCount(t.id), 0);
        const dim = primary.vec.length;
        const newCentroid = new Float32Array(dim);
        for (const t of members) {
          const w = hitsCount(t.id) / totalHits;
          for (let i = 0; i < dim; i++) newCentroid[i] += w * t.vec[i];
        }
        // 归一化
        let norm = 0;
        for (let i = 0; i < dim; i++) norm += newCentroid[i] * newCentroid[i];
        norm = Math.sqrt(norm);
        for (let i = 0; i < dim; i++) newCentroid[i] /= norm;

        // 写库
        stmtUpdateCentroid.run(encodeF32(newCentroid), primary.id);

        for (const s of secondaries) {
          stmtUpdateHitsTopic.run(primary.id, s.id);  // 迁移 hits（含 emotion_score）
          stmtDeleteOldHits.run(s.id);                 // 删除次话题旧 hits
          stmtMarkMerged.run(primary.id, s.id);
          // FTS：删次话题 entry_key，重刷主话题（不能用 UPDATE target_id，会破坏 entry_key 映射）
          if (hasFts) {
            store._deleteRecallFts('topic', s.id);
          }
          totalMerged++;
        }

        // FTS 重刷主话题（合并后标题未变但确保主话题 entry_key 存在）
        if (hasFts) {
          const primaryRow = db.prepare('SELECT * FROM topics WHERE id = ?').get(primary.id);
          if (primaryRow) {
            store._upsertRecallFts({
              kind: 'topic',
              scope: primaryRow.scope,
              targetId: primary.id,
              rawText: `${primaryRow.title} ${primaryRow.card || ''}`
            });
          }
        }

        resultClusters.push({
          primaryId: primary.id,
          primaryTitle: primary.title,
          absorbed: secondaries.map(s => ({ id: s.id, title: s.title }))
        });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  mergeClusters(clusters);

  log(`[merge] 完成：合并了 ${totalMerged} 个话题（话题数 ${topics.length} → ${topics.length - totalMerged}）`);
  return { merged: totalMerged, skipped: 0, clusters: resultClusters };
}
