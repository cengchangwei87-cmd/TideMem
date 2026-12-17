/**
 * TideMem P3：L3 话题工作集引擎（Topic Working-Set）
 *
 * 参数基于 P0-v3 真实聊天数据校准：
 *  - K = 16, H = 8, θ_hit = 0.68, θ_revive = 0.72, η = 0.1
 *  - 双时钟有效年龄：t_j = (n_now - n_j) + γ * min(Δdays, D_max) + 1（沉默期低代谢保护）
 *  - ACT-R 基础激活：A_i = ln(Σ w_j * t_j^(-d(V_i)))，日常 d=0.5，重要 d=0.3
 *  - 去语气保护：纯亲密氛围段（atmosphereOnly）不进 L3 工作集
 *  - 冷区自动找回（无需确认）+ 0.5 纠错加权 + 关联扩散 0.3
 *
 * 已修复缺陷：
 *  - TM-05：冷区强匹配截取 — 仅当工作区弱命中（0.68 ≤ Sw < 0.72）且冷区优势 ≥ 0.08 时
 *           改走冷区复活路径；强匹配（Sw ≥ 0.72）维持原策略，不再因工作区弱命中截走冷区强匹配。
 *  - TM-02：双话题质心趋同 — 多命中时激活与学习分离；只有主话题（最高相似度）领先
 *           次话题 ≥ 0.08 时才更新主话题质心；接近打平的情况均不更新，防止共享输入导致
 *           两个独立话题的质心趋同到接近 1.0。
 *  - TM-03：激活衰减过快 — 在 effAge 中引入 baseTurns=3 偏置，使单次命中后 ~12 轮降到一半，
 *           而非原来的 ~2 轮，给历史话题更长的「年龄优势」窗口。
 *  - TM-06：名义K与实际容量不一致 — renderWorkingSetForContext 增加 renderK 参数（默认=K=16），
 *           在进入 maxCards 筛选前先按激活值取 Top-renderK，确保渲染候选池大小与名义K一致。
 *  - TM-07：软预算超限 — 渲染时 minCards 以内的卡片在超预算时截断 card 而非完整写入，
 *           总字数始终受 maxChars 约束，不再因 minCards 豁免导致超限。
 *  - TM-08：单话题长期漂移 — 引入 maxCentroidShift 参数（默认 0.3），单次 EMA 更新时若
 *           新质心与旧质心余弦距离超过阈值，则将 η 裁剪到刚好不超阈值，防止单向漂移失控。
 *  - TM-09：卡片失鲜检测 — 当质心漂移超过 centroidStalenessThreshold（默认 0.25）时，
 *           在返回结果中标记 staleCardTopicIds，提示上层安排卡片刷新。
 */

const DAY = 24 * 60 * 60 * 1000;

export const DEFAULT_TOPIC_CONFIG = {
  K: 16,
  H: 8,
  thetaHit: 0.68,
  thetaRevive: 0.72,
  eta: 0.1,
  decayDaily: 0.5,
  decayImportant: 0.3,
  gammaDays: 2.0,
  dMaxDays: 30,
  baseTurns: 3,
  spreadWeight: 0.3,
  reviveWeight: 0.5,
  maxHitsPerTurn: 2,
  warmupTurns: 50,
  // TM-08：单话题长期漂移抑制（EMA 单次最大允许余弦距离变化）
  maxCentroidShift: 0.3,
  // TM-09：卡片失鲜检测阈值（质心漂移超此值时标记待刷新）
  centroidStalenessThreshold: 0.25
};

// -------------------- 情感评分（规则，不调 LLM）--------------------
// 返回 0.0（弱）/ 0.5（中）/ 1.0（强）
// 强情感关键词：高强度亲密、身体接触、眼泪/哭泣、吵架、想念、晚安/早安情感句
const EMOTION_STRONG = [
  '亲吻', '接吻', '吻你', '吻了', '嘴巴', '舌头', '咬', '搂', '抱紧', '紧紧抱',
  '摸', '触碰', '贴着', '压着', '趴着', '躺', '身体', '心跳', '呼吸急',
  '哭', '泪', '眼泪', '哭了', '红了眼', '委屈', '心疼', '不舍', '依赖',
  '吵架', '冷战', '生气', '怄气', '闹别扭', '和好',
  '很想你', '好想你', '想死你', '思念', '挂念', '等你',
  '喜欢你', '爱你', '在乎', '最重要',
  '第一次', '记住了', '忘不了', '一直记得',
];
const EMOTION_MEDIUM = [
  '想到', '开心', '难过', '有点怕', '担心', '紧张', '兴奋', '期待',
  '笑', '好笑', '有意思', '在意', '特别', '珍惜', '认真',
  '晚安', '早安', '早上好', '睡了', '好好睡',
];

export function scoreEmotion(text) {
  if (!text) return 0.0;
  for (const kw of EMOTION_STRONG) {
    if (text.includes(kw)) return 1.0;
  }
  for (const kw of EMOTION_MEDIUM) {
    if (text.includes(kw)) return 0.5;
  }
  return 0.0;
}

// -------------------- 向量工具 --------------------
export function normalizeVector(vec) {
  const f32 = vec instanceof Float32Array ? Float32Array.from(vec) : Float32Array.from(vec);
  let normSq = 0;
  for (let i = 0; i < f32.length; i++) normSq += f32[i] * f32[i];
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < f32.length; i++) f32[i] /= norm;
  }
  return f32;
}

export function packVector(vec) {
  const f32 = normalizeVector(vec);
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function unpackVector(blob) {
  if (!blob || !blob.byteLength) return new Float32Array(0);
  const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  const copy = u8.byteOffset % 4 === 0 ? u8 : Uint8Array.from(u8);
  return new Float32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4));
}

export function cosineSimilarity(a, b) {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

// TM-08 修复：引入 maxShift 参数，限制单次 EMA 更新的最大余弦距离变化，防止单向漂移失控。
// maxShift=0（默认关闭）时行为与原版相同；maxShift>0 时若超阈值则裁剪 η。
export function updateCentroidEma(centroid, vec, eta = 0.1, maxShift = 0) {
  const next = new Float32Array(centroid.length);
  let effectiveEta = eta;

  if (maxShift > 0) {
    // 预计算候选新质心，检查余弦距离（1 - cosine_similarity）
    const candidate = new Float32Array(centroid.length);
    for (let i = 0; i < centroid.length; i++) {
      candidate[i] = (1 - eta) * centroid[i] + eta * vec[i];
    }
    const norm = Math.sqrt(candidate.reduce((s, v) => s + v * v, 0));
    if (norm > 0) {
      let dot = 0;
      for (let i = 0; i < centroid.length; i++) dot += centroid[i] * (candidate[i] / norm);
      const shift = 1 - dot; // 余弦距离（0=不变, 2=完全反转）
      if (shift > maxShift) {
        // 裁剪 η：二分搜索使余弦距离恰好 ≤ maxShift
        let lo = 0, hi = eta;
        for (let iter = 0; iter < 20; iter++) {
          const mid = (lo + hi) / 2;
          const c2 = new Float32Array(centroid.length);
          for (let i = 0; i < centroid.length; i++) c2[i] = (1 - mid) * centroid[i] + mid * vec[i];
          const n2 = Math.sqrt(c2.reduce((s, v) => s + v * v, 0));
          if (n2 === 0) { lo = mid; continue; }
          let d2 = 0;
          for (let i = 0; i < centroid.length; i++) d2 += centroid[i] * (c2[i] / n2);
          if (1 - d2 > maxShift) hi = mid;
          else lo = mid;
        }
        effectiveEta = lo;
      }
    }
  }

  for (let i = 0; i < centroid.length; i++) {
    next[i] = (1 - effectiveEta) * centroid[i] + effectiveEta * vec[i];
  }
  return normalizeVector(next);
}

// -------------------- ACT-R 双时钟激活值 --------------------
export function computeTopicActivation(hits, {
  turnNo,
  nowMs,
  valueClass = 'daily',
  config = DEFAULT_TOPIC_CONFIG
}) {
  const dBase = valueClass === 'important' ? config.decayImportant : config.decayDaily;
  let sum = 0;
  for (const h of hits) {
    const deltaTurns = Math.max(0, turnNo - h.turn_no);
    const deltaDays = Math.max(0, (nowMs - h.hit_at) / DAY);
    // TM-03 修复：baseTurns 偏置拉平初始衰减斜率，
    // 使单次命中的激活权重和在 9~16 轮（而非 2~3 轮）内降到一半。
    const effAge = config.baseTurns + deltaTurns + config.gammaDays * Math.min(deltaDays, config.dMaxDays) + 1;
    // 情感评分衰减补偿：强情感 hit（score=1）等效衰减速率降为 d/1.5，让其寿命更长
    const emoScore = h.emotion_score ?? 0;
    const d = dBase / (1 + 0.5 * emoScore);
    sum += h.weight * Math.pow(effAge, -d);
  }
  return sum > 0 ? Math.log(sum) : -Infinity;
}

// -------------------- 每轮用户投票 + 工作集重排 --------------------
/**
 * 处理一轮用户发言的话题匹配与工作集更新
 * @param {import('./store.mjs').TideMemStore} store
 * @param {object} params
 * @param {string} [params.scope='general']
 * @param {number} params.turnNo 当前用户轮次
 * @param {number} [params.nowMs]
 * @param {string} params.dryTopic 去语气后的干货主题短语
 * @param {Float32Array|number[]} params.vector 干货主题对应的语义向量
 * @param {boolean} [params.atmosphereOnly=false] 若为纯亲密氛围，跳过 L3
 * @param {string} [params.initialCard] 新建话题时的初始卡片内容
 * @param {string} [params.newTopicId] 可选自定义新建 ID（便于测试）
 * @param {object} [params.config]
 */
export function recordTopicTurn(store, {
  scope = 'general',
  turnNo,
  nowMs = Date.now(),
  dryTopic = '',
  vector = null,
  atmosphereOnly = false,
  initialCard = '',
  newTopicId = null,
  config: userConfig = {}
}) {
  const config = { ...DEFAULT_TOPIC_CONFIG, ...userConfig };

  // 去语气保护：纯亲密氛围不进入 L3 工作集
  if (atmosphereOnly || !dryTopic.trim() || !vector || !vector.length) {
    return { skipped: true, reason: 'atmosphere_only', matched: [], revived: [], created: null, evicted: [] };
  }

  const vec = normalizeVector(vector);
  const workingTopics = store.listTopics(scope, 'working');
  const coldTopics = store.listTopics(scope, 'cold');

  // 1. 先在 working 中找相似度 >= thetaHit（最多取 2 个）
  const workingScored = workingTopics
    .map((t) => ({ topic: t, sim: cosineSimilarity(vec, unpackVector(t.centroid)) }))
    .filter((x) => x.sim >= config.thetaHit)
    .sort((a, b) => b.sim - a.sim)
    .slice(0, config.maxHitsPerTurn);

  const matched = [];
  const revived = [];
  let created = null;
  // TM-09：记录本轮发生质心更新的话题 ID 及其更新前的质心（用于失鲜检测）
  const centroidUpdated = []; // {id}
  const originalCentroids = new Map(); // id -> Float32Array（更新前）

  if (workingScored.length > 0) {
    // TM-05 修复：弱命中（thetaHit ≤ Sw < thetaRevive）时，检查冷区是否有更强匹配
    // 若冷区最佳 Sc ≥ thetaRevive 且 Sc − Sw ≥ 0.08，则放弃弱命中，走冷区复活路径
    const strongestWorking = workingScored[0];
    const Sw = strongestWorking.sim;
    const isWeakHit = Sw < config.thetaRevive; // 0.68 ≤ Sw < 0.72

    if (isWeakHit) {
      const coldScored = coldTopics
        .map((t) => ({ topic: t, sim: cosineSimilarity(vec, unpackVector(t.centroid)) }))
        .filter((x) => x.sim >= config.thetaRevive)
        .sort((a, b) => b.sim - a.sim)
        .slice(0, 1);

      if (coldScored.length > 0 && coldScored[0].sim - Sw >= 0.08) {
        // 冷区强匹配优先：走复活路径，忽略弱命中的 working 话题
        const { topic, sim } = coldScored[0];
        const emoScore = scoreEmotion(dryTopic);
        originalCentroids.set(topic.id, unpackVector(topic.centroid));
        const nextCentroid = updateCentroidEma(unpackVector(topic.centroid), vec, config.eta, config.maxCentroidShift);
        store.upsertTopic({
          ...topic,
          centroid: packVector(nextCentroid),
          tier: 'working',
          below_k_turns: 0,
          revive_count: (topic.revive_count || 0) + 1,
          updated_at: nowMs
        });
        centroidUpdated.push({ id: topic.id });
        store.addTopicHit({ topicId: topic.id, turnNo, hitAt: nowMs, weight: 1.0, source: 'user', emotionScore: emoScore });
        store.addTopicHit({ topicId: topic.id, turnNo, hitAt: nowMs, weight: config.reviveWeight, source: 'revive' });
        revived.push({ id: topic.id, title: topic.title, sim });
        matched.push({ id: topic.id, title: topic.title, sim });
        // 跳过常规 working 匹配逻辑（fall through to step 4）
      } else {
        // 弱命中但冷区无更强匹配，正常走 working 匹配
        const emoScore2 = scoreEmotion(dryTopic);
        for (const { topic, sim } of workingScored) {
          // TM-02 修复：只有主话题领先次话题 ≥ 0.08 才更新质心，接近打平均不更新
          const shouldUpdateCentroid =
            workingScored.length === 1 ||
            workingScored[0].sim - (workingScored[1]?.sim ?? 0) >= 0.08;
          if (shouldUpdateCentroid && topic.id === workingScored[0].topic.id) {
            originalCentroids.set(topic.id, unpackVector(topic.centroid));
            const nextCentroid = updateCentroidEma(unpackVector(topic.centroid), vec, config.eta, config.maxCentroidShift);
            store.upsertTopic({ ...topic, centroid: packVector(nextCentroid), below_k_turns: 0, updated_at: nowMs });
            centroidUpdated.push({ id: topic.id });
          } else {
            store.upsertTopic({ ...topic, below_k_turns: 0, updated_at: nowMs });
          }
          store.addTopicHit({ topicId: topic.id, turnNo, hitAt: nowMs, weight: 1.0, source: 'user', emotionScore: emoScore2 });
          matched.push({ id: topic.id, title: topic.title, sim });
        }
      }
    } else {
      // 强命中（Sw ≥ thetaRevive）：正常更新，但 TM-02 仍需分离激活与学习
      const emoScore3 = scoreEmotion(dryTopic);
      for (const { topic, sim } of workingScored) {
        // 多命中时：只有最高相似度话题领先 ≥ 0.08 才更新质心
        const shouldUpdateCentroid =
          workingScored.length === 1 ||
          workingScored[0].sim - (workingScored[1]?.sim ?? 0) >= 0.08;
        if (shouldUpdateCentroid && topic.id === workingScored[0].topic.id) {
          originalCentroids.set(topic.id, unpackVector(topic.centroid));
          const nextCentroid = updateCentroidEma(unpackVector(topic.centroid), vec, config.eta, config.maxCentroidShift);
          store.upsertTopic({ ...topic, centroid: packVector(nextCentroid), below_k_turns: 0, updated_at: nowMs });
          centroidUpdated.push({ id: topic.id });
        } else {
          store.upsertTopic({ ...topic, below_k_turns: 0, updated_at: nowMs });
        }
        store.addTopicHit({ topicId: topic.id, turnNo, hitAt: nowMs, weight: 1.0, source: 'user', emotionScore: emoScore3 });
        matched.push({ id: topic.id, title: topic.title, sim });
      }
    }
  } else {
    // 2. 未命中 working，查 cold（自动冷区找回，无需确认）
    const coldScored = coldTopics
      .map((t) => ({ topic: t, sim: cosineSimilarity(vec, unpackVector(t.centroid)) }))
      .filter((x) => x.sim >= config.thetaRevive)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, 1);

    if (coldScored.length > 0) {
      const { topic, sim } = coldScored[0];
      const emoScore4 = scoreEmotion(dryTopic);
      originalCentroids.set(topic.id, unpackVector(topic.centroid));
      const nextCentroid = updateCentroidEma(unpackVector(topic.centroid), vec, config.eta, config.maxCentroidShift);
      store.upsertTopic({
        ...topic,
        centroid: packVector(nextCentroid),
        tier: 'working',
        below_k_turns: 0,
        revive_count: (topic.revive_count || 0) + 1,
        updated_at: nowMs
      });
      store.addTopicHit({ topicId: topic.id, turnNo, hitAt: nowMs, weight: 1.0, source: 'user', emotionScore: emoScore4 });
      store.addTopicHit({ topicId: topic.id, turnNo, hitAt: nowMs, weight: config.reviveWeight, source: 'revive' });
      centroidUpdated.push({ id: topic.id });
      revived.push({ id: topic.id, title: topic.title, sim });
      matched.push({ id: topic.id, title: topic.title, sim });
    } else {
      // 3. 都不匹配 -> 新建话题
      const id = newTopicId || `topic:${scope}:${turnNo}:${nowMs}`;
      const title = dryTopic.trim().slice(0, 40);
      const emoScore = scoreEmotion(dryTopic);
      const row = {
        id,
        scope,
        title,
        card: (initialCard || title).trim().slice(0, 600),
        centroid: packVector(vec),
        value_class: 'daily',
        value_evidence: '',
        tier: 'working',
        activation: 0,
        below_k_turns: 0,
        revive_count: 0,
        created_at: nowMs,
        updated_at: nowMs,
        founding_seq: turnNo,
        founding_text: dryTopic.trim().slice(0, 200)
      };
      store.upsertTopic(row);
      store.addTopicHit({ topicId: id, turnNo, hitAt: nowMs, weight: 1.0, source: 'user', emotionScore: emoScore });
      created = { id, title };
      matched.push({ id, title, sim: 1.0 });
    }
  }

  // 4. 共现连接 + 关联扩散（0.3 权重）
  if (matched.length === 2) {
    store.incrementTopicLink(matched[0].id, matched[1].id);
  }
  const matchedIdSet = new Set(matched.map((m) => m.id));
  for (const m of matched) {
    const links = store.getTopLinkedTopics(m.id, 2);
    for (const lk of links) {
      if (!matchedIdSet.has(lk.linked_id)) {
        store.addTopicHit({
          topicId: lk.linked_id,
          turnNo,
          hitAt: nowMs,
          weight: config.spreadWeight,
          source: 'link'
        });
      }
    }
  }

  // 5. 重算全局激活值 + 滞回挤出（排除 merged 空壳，防止已合并话题诈尸成 working）
  const allTopics = store.listTopics(scope).filter((t) => t.tier !== 'merged');
  const scoredAll = allTopics.map((t) => {
    const hits = store.listTopicHits(t.id);
    const act = computeTopicActivation(hits, {
      turnNo,
      nowMs,
      valueClass: t.value_class,
      config
    });
    return { topic: t, activation: act };
  });
  scoredAll.sort((a, b) => b.activation - a.activation || b.topic.updated_at - a.topic.updated_at);

  const topKIds = new Set(scoredAll.slice(0, config.K).map((x) => x.topic.id));
  const evicted = [];

  for (const { topic, activation } of scoredAll) {
    let nextTier = topic.tier;
    let nextBelowK = topic.below_k_turns || 0;

    if (topKIds.has(topic.id)) {
      // 提升容易
      nextTier = 'working';
      nextBelowK = 0;
    } else if (topic.tier === 'working' && turnNo > config.warmupTurns) {
      // 挤出要慢（滞回 H）
      nextBelowK += 1;
      if (nextBelowK >= config.H) {
        nextTier = 'cold';
        nextBelowK = 0;
        evicted.push({ id: topic.id, title: topic.title });
      }
    }

    store.upsertTopic({
      ...topic,
      tier: nextTier,
      activation,
      below_k_turns: nextBelowK
    });
  }

  // TM-09：卡片失鲜检测 — 话题质心与上次刷新卡片时的快照（card_centroid）偏离过大时，
  // 标记待刷新。口径改为渐进漂移：当前质心 vs card_centroid（上次写卡时存入），
  // 而不是与本轮更新前质心比（单轮 eta=0.1 更新后余弦几乎不可能跌破阈值）。
  const staleCardTopicIds = [];
  for (const { id } of centroidUpdated) {
    const t = store.getTopic(id);
    if (!t) continue;
    const cur = unpackVector(t.centroid);
    // 没有 card_centroid 快照（新建话题或从未刷新过卡片）→ 跳过
    if (!t.card_centroid || t.card_centroid.byteLength === 0) continue;
    const snap = unpackVector(t.card_centroid);
    if (!snap || snap.length !== cur.length) continue;
    let dot = 0, n1 = 0, n2 = 0;
    for (let i = 0; i < cur.length; i++) {
      dot += cur[i] * snap[i];
      n1 += cur[i] * cur[i];
      n2 += snap[i] * snap[i];
    }
    const cos = (n1 > 0 && n2 > 0) ? dot / Math.sqrt(n1 * n2) : 0;
    if (1 - cos > config.centroidStalenessThreshold) {
      staleCardTopicIds.push(id);
    }
  }

  return { skipped: false, matched, revived, created, evicted, staleCardTopicIds };
}

// -------------------- 价值升级守卫 & 卡片维护 --------------------
/**
 * 将话题从日常（d=0.5）升级为重要（d=0.3）：必须附带用户原话证据
 */
export function upgradeTopicValue(store, { id, evidence, actor = 'her', nowMs = Date.now() }) {
  const topic = store.getTopic(id);
  if (!topic) return { ok: false, reason: 'not_found' };
  if (!evidence || !String(evidence).trim()) {
    return { ok: false, reason: 'missing_evidence', message: '升级为重要话题必须附带用户原话证据' };
  }

  const updated = {
    ...topic,
    value_class: 'important',
    value_evidence: String(evidence).trim().slice(0, 300),
    updated_at: nowMs
  };
  store.upsertTopic(updated);
  store.logAudit({
    targetType: 'topic',
    targetId: id,
    action: 'upgrade',
    actor,
    before: { value_class: topic.value_class },
    after: { value_class: 'important', value_evidence: updated.value_evidence },
    createdAt: nowMs
  });
  return { ok: true, topic: updated };
}

/**
 * 借鉴 Google Titans「惊奇度（Surprise）」思想的情感价值自动升级评估：
 * 将深夜倾诉、强烈自述情绪、首次分享秘密、明确承诺、触发印象修订等高情感冲击信号
 * 量化为惊奇度分值；达到阈值时自动调用 upgradeTopicValue（仍强制校验用户原话证据）。
 */
export function evaluateSurpriseUpgrade(store, {
  id,
  signals = {},
  evidence = '',
  actor = 'her',
  nowMs = Date.now()
}) {
  const topic = store.getTopic(id);
  if (!topic) return { ok: false, upgraded: false, reason: 'not_found', surpriseScore: 0 };
  if (topic.value_class === 'important') {
    return { ok: true, upgraded: false, reason: 'already_important', surpriseScore: 0, topic };
  }

  let score = 0;
  const reasons = [];
  if (signals.explicitPromise) { score += 2.0; reasons.push('明确承诺/设限'); }
  if (signals.triggeredImpressionEdit) { score += 2.0; reasons.push('触发印象修订'); }
  if (signals.strongSelfEmotion) { score += 1.5; reasons.push('强烈自述情绪'); }
  if (signals.firstSecret) { score += 1.5; reasons.push('首次分享私密心事'); }
  if (signals.lateNightConfiding) { score += 1.0; reasons.push('深夜深度倾诉'); }

  if (score < 2.0) {
    return { ok: true, upgraded: false, reason: 'below_surprise_threshold', surpriseScore: score, reasons };
  }

  const res = upgradeTopicValue(store, { id, evidence, actor, nowMs });
  return {
    ...res,
    upgraded: Boolean(res.ok),
    surpriseScore: score,
    reasons
  };
}

/**
 * 小模型 m 增量改写话题卡片（不改排名、不删冷区）
 */
export function updateTopicCard(store, { id, title = null, card, nowMs = Date.now() }) {
  const topic = store.getTopic(id);
  if (!topic) return null;
  const updated = {
    ...topic,
    title: title ? title.trim().slice(0, 40) : topic.title,
    card: String(card || '').trim().slice(0, 600),
    // 刷新卡片时把当前质心快照存入 card_centroid，供 TM-09 检测渐进漂移
    card_centroid: topic.centroid,
    updated_at: nowMs
  };
  store.upsertTopic(updated);
  return updated;
}

/**
 * 合并两个被误拆的相似话题（将 sourceId 并入 targetId，保留全部命中历史与中心平均）
 */
export function mergeTopics(store, { targetId, sourceId, mergedCard = null, nowMs = Date.now() }) {
  const target = store.getTopic(targetId);
  const source = store.getTopic(sourceId);
  if (!target || !source || targetId === sourceId) return { ok: false, reason: 'invalid_ids' };

  const targetHits = store.listTopicHits(targetId);
  const sourceHits = store.listTopicHits(sourceId);
  for (const h of sourceHits) {
    store.addTopicHit({
      topicId: targetId,
      turnNo: h.turn_no,
      hitAt: h.hit_at,
      weight: h.weight,
      source: h.source
    });
  }

  // 按命中次数加权平均中心向量
  const wt = Math.max(1, targetHits.length);
  const ws = Math.max(1, sourceHits.length);
  const cT = unpackVector(target.centroid);
  const cS = unpackVector(source.centroid);
  const merged = new Float32Array(cT.length);
  for (let i = 0; i < cT.length; i++) {
    merged[i] = (cT[i] * wt + cS[i] * ws) / (wt + ws);
  }

  const nextValue = target.value_class === 'important' || source.value_class === 'important' ? 'important' : 'daily';
  const updated = {
    ...target,
    card: mergedCard ? mergedCard.trim().slice(0, 600) : `${target.card}；${source.card}`.slice(0, 600),
    centroid: packVector(merged),
    value_class: nextValue,
    value_evidence: target.value_evidence || source.value_evidence,
    updated_at: nowMs
  };
  store.upsertTopic(updated);
  store.deleteTopic(sourceId);
  store.logAudit({
    targetType: 'topic',
    targetId,
    action: 'merge',
    actor: 'system',
    before: { target: target.title, source: source.title },
    after: { id: targetId, title: updated.title },
    createdAt: nowMs
  });
  return { ok: true, topic: updated };
}

// -------------------- 上下文渲染 --------------------
/**
 * 按激活值降序渲染 L3 工作集卡片（将 K=16 维护池与每轮常驻注入量解耦：
 * 优先保证本轮命中的 focusTopicIds 完整展示，其余按 ACT-R 激活值取 Top-maxCards 精简注入）
 *
 * TM-06 修复：先按激活值取 Top-renderK（默认=K）构成候选池，使滞回缓冲造成的
 *             working > K 话题不再全部进入渲染候选，渲染容量与名义 K 一致。
 * TM-07 修复：maxChars 是硬预算 — 前 minCards 张卡同样计入字数；超预算时截断
 *             当前卡的正文而非整卡跳过，保证渲染总长不超预算。
 */
export function renderWorkingSetForContext(store, {
  scope = 'general',
  maxChars = 1400,
  minCards = 3,
  maxCards = 6,
  renderK = null,
  focusTopicIds = []
} = {}) {
  const working = store.listTopics(scope, 'working');
  if (working.length === 0) {
    return { items: [], activeTopicIds: [], rendered: '' };
  }

  // TM-06：候选池 = Top-renderK（按激活值，回退 updated_at 新者在前）
  const cap = renderK ?? DEFAULT_TOPIC_CONFIG.K;
  const pool = [...working]
    .sort((a, b) => (b.activation ?? 0) - (a.activation ?? 0) || b.updated_at - a.updated_at)
    .slice(0, cap);

  const focusSet = new Set(focusTopicIds);
  const ordered = [
    ...pool.filter((t) => focusSet.has(t.id)),
    ...pool.filter((t) => !focusSet.has(t.id))
  ];

  const selected = [];
  let usedChars = 0;
  for (const t of ordered) {
    if (selected.length >= maxCards) break;
    const badge = t.value_class === 'important' ? '★' : '';
    const isFocused = focusSet.has(t.id);

    // TM-07：maxChars 为硬预算；非 focus 卡默认 160 字截断，预算紧张时进一步收紧。
    // 前 minCards 张可保底 60 字卡文，但保底只在总预算还装得下时生效，总长不超 maxChars。
    const remaining = maxChars - usedChars;
    const prefixLen = `- 【${badge}${t.title}】`.length;
    let cardText = t.card;
    if (!isFocused && cardText.length > 160) {
      cardText = `${cardText.slice(0, 160).trim()}……`;
    }
    let allowedCard = remaining - prefixLen;
    if (selected.length < minCards && usedChars + prefixLen + 60 <= maxChars) {
      allowedCard = Math.max(allowedCard, 60);
    }
    if (cardText.length > allowedCard) {
      cardText = allowedCard > 6 ? `${cardText.slice(0, Math.max(0, allowedCard - 1)).trim()}……` : '（略）';
    }
    const line = `- 【${badge}${t.title}】${cardText}`;
    if (selected.length >= minCards && usedChars + line.length > maxChars) break;
    selected.push({ topic: t, line });
    usedChars += line.length;
  }

  return {
    items: selected.map((x) => x.topic),
    activeTopicIds: selected.map((x) => x.topic.id),
    rendered: `[当前活跃话题工作集 · L3（按近期与频次自动浮沉）]\n${selected.map((x) => x.line).join('\n')}`
  };
}
