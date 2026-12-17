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
  warmupTurns: 50
};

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

export function updateCentroidEma(centroid, vec, eta = 0.1) {
  const next = new Float32Array(centroid.length);
  for (let i = 0; i < centroid.length; i++) {
    next[i] = (1 - eta) * centroid[i] + eta * vec[i];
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
  const d = valueClass === 'important' ? config.decayImportant : config.decayDaily;
  let sum = 0;
  for (const h of hits) {
    const deltaTurns = Math.max(0, turnNo - h.turn_no);
    const deltaDays = Math.max(0, (nowMs - h.hit_at) / DAY);
    // TM-03 修复：baseTurns 偏置拉平初始衰减斜率，
    // 使单次命中的激活权重和在 9~16 轮（而非 2~3 轮）内降到一半。
    const effAge = config.baseTurns + deltaTurns + config.gammaDays * Math.min(deltaDays, config.dMaxDays) + 1;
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
        const nextCentroid = updateCentroidEma(unpackVector(topic.centroid), vec, config.eta);
        store.upsertTopic({
          ...topic,
          centroid: packVector(nextCentroid),
          tier: 'working',
          below_k_turns: 0,
          revive_count: (topic.revive_count || 0) + 1,
          updated_at: nowMs
        });
        store.addTopicHit({ topicId: topic.id, turnNo, hitAt: nowMs, weight: 1.0, source: 'user' });
        store.addTopicHit({ topicId: topic.id, turnNo, hitAt: nowMs, weight: config.reviveWeight, source: 'revive' });
        revived.push({ id: topic.id, title: topic.title, sim });
        matched.push({ id: topic.id, title: topic.title, sim });
        // 跳过常规 working 匹配逻辑（fall through to step 4）
      } else {
        // 弱命中但冷区无更强匹配，正常走 working 匹配
        for (const { topic, sim } of workingScored) {
          // TM-02 修复：只有主话题领先次话题 ≥ 0.08 才更新质心，接近打平均不更新
          const shouldUpdateCentroid =
            workingScored.length === 1 ||
            workingScored[0].sim - (workingScored[1]?.sim ?? 0) >= 0.08;
          if (shouldUpdateCentroid && topic.id === workingScored[0].topic.id) {
            const nextCentroid = updateCentroidEma(unpackVector(topic.centroid), vec, config.eta);
            store.upsertTopic({ ...topic, centroid: packVector(nextCentroid), below_k_turns: 0, updated_at: nowMs });
          } else {
            store.upsertTopic({ ...topic, below_k_turns: 0, updated_at: nowMs });
          }
          store.addTopicHit({ topicId: topic.id, turnNo, hitAt: nowMs, weight: 1.0, source: 'user' });
          matched.push({ id: topic.id, title: topic.title, sim });
        }
      }
    } else {
      // 强命中（Sw ≥ thetaRevive）：正常更新，但 TM-02 仍需分离激活与学习
      for (const { topic, sim } of workingScored) {
        // 多命中时：只有最高相似度话题领先 ≥ 0.08 才更新质心
        const shouldUpdateCentroid =
          workingScored.length === 1 ||
          workingScored[0].sim - (workingScored[1]?.sim ?? 0) >= 0.08;
        if (shouldUpdateCentroid && topic.id === workingScored[0].topic.id) {
          const nextCentroid = updateCentroidEma(unpackVector(topic.centroid), vec, config.eta);
          store.upsertTopic({ ...topic, centroid: packVector(nextCentroid), below_k_turns: 0, updated_at: nowMs });
        } else {
          store.upsertTopic({ ...topic, below_k_turns: 0, updated_at: nowMs });
        }
        store.addTopicHit({ topicId: topic.id, turnNo, hitAt: nowMs, weight: 1.0, source: 'user' });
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
      const nextCentroid = updateCentroidEma(unpackVector(topic.centroid), vec, config.eta);
      store.upsertTopic({
        ...topic,
        centroid: packVector(nextCentroid),
        tier: 'working',
        below_k_turns: 0,
        revive_count: (topic.revive_count || 0) + 1,
        updated_at: nowMs
      });
      store.addTopicHit({ topicId: topic.id, turnNo, hitAt: nowMs, weight: 1.0, source: 'user' });
      store.addTopicHit({ topicId: topic.id, turnNo, hitAt: nowMs, weight: config.reviveWeight, source: 'revive' });
      revived.push({ id: topic.id, title: topic.title, sim });
      matched.push({ id: topic.id, title: topic.title, sim });
    } else {
      // 3. 都不匹配 -> 新建话题
      const id = newTopicId || `topic:${scope}:${turnNo}:${nowMs}`;
      const title = dryTopic.trim().slice(0, 40);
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
        updated_at: nowMs
      };
      store.upsertTopic(row);
      store.addTopicHit({ topicId: id, turnNo, hitAt: nowMs, weight: 1.0, source: 'user' });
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

  // 5. 重算全局激活值 + 滞回挤出
  const allTopics = store.listTopics(scope);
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

  return { skipped: false, matched, revived, created, evicted };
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
 */
export function renderWorkingSetForContext(store, {
  scope = 'general',
  maxChars = 1400,
  minCards = 3,
  maxCards = 6,
  focusTopicIds = []
} = {}) {
  const working = store.listTopics(scope, 'working');
  if (working.length === 0) {
    return { items: [], activeTopicIds: [], rendered: '' };
  }

  const focusSet = new Set(focusTopicIds);
  const ordered = [
    ...working.filter((t) => focusSet.has(t.id)),
    ...working.filter((t) => !focusSet.has(t.id))
  ];

  const selected = [];
  let usedChars = 0;
  for (const t of ordered) {
    if (selected.length >= maxCards) break;
    const badge = t.value_class === 'important' ? '★' : '';
    const isFocused = focusSet.has(t.id);
    const cardText = !isFocused && t.card.length > 160 ? `${t.card.slice(0, 160).trim()}……` : t.card;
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
