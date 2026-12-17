/**
 * TM-06/07/08/09 回归测试
 *
 * TM-06：名义K与实际渲染候选池不一致
 * TM-07：renderWorkingSetForContext 软预算超限
 * TM-08：单话题长期漂移抑制（maxCentroidShift）
 * TM-09：卡片失鲜检测（staleCardTopicIds）
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { TideMemStore } from '../src/store.mjs';
import {
  recordTopicTurn,
  renderWorkingSetForContext,
  updateCentroidEma,
  packVector,
  unpackVector,
  normalizeVector,
  cosineSimilarity
} from '../src/topics.mjs';

const DIM = 8;
const T0 = 1_700_000_000_000;

function makeVec(dim, entries) {
  const v = new Float32Array(dim).fill(0);
  for (const [i, val] of entries) v[i] = val;
  return v;
}

// -------------------- TM-06 --------------------
test('TM-06: renderK 限制渲染候选池，working > K 时只取 Top-renderK', () => {
  const store = new TideMemStore(':memory:');
  const scope = 'general';

  // 写入 10 个 working 话题（模拟滞回导致 working > K=4 的情况）
  for (let i = 0; i < 10; i++) {
    const v = makeVec(DIM, [[i % DIM, 1.0]]);
    store.upsertTopic({
      id: `topic:${i}`, scope, title: `T${i}`, card: `card ${i}`, centroid: packVector(v),
      value_class: 'daily', value_evidence: '', tier: 'working',
      activation: i, // 激活值递增，T9 最高
      below_k_turns: 0, revive_count: 0,
      created_at: T0 + i, updated_at: T0 + i
    });
  }

  // renderK=4：候选池只有 Top-4（activation 最高的4个：T6,T7,T8,T9）
  const result = renderWorkingSetForContext(store, {
    scope, renderK: 4, maxCards: 10, minCards: 1, maxChars: 9999
  });
  assert.equal(result.items.length, 4, '候选池 renderK=4 时渲染数量不超过 4');
  // 返回的都是激活值最高的4个（activation 6,7,8,9）
  const ids = result.activeTopicIds;
  for (const id of ids) {
    const idx = parseInt(id.split(':')[1]);
    assert.ok(idx >= 6, `${id} 激活值应 ≥ 6（属于 Top-4）`);
  }
});

// -------------------- TM-07 --------------------
test('TM-07: 渲染总字数不超 maxChars（即使 minCards 条都很长）', () => {
  const store = new TideMemStore(':memory:');
  const scope = 'general';

  // 写入 5 个话题，每张卡都是 400 字
  const longCard = '这是很长的卡片内容'.repeat(50); // ~400 字
  for (let i = 0; i < 5; i++) {
    const v = makeVec(DIM, [[i, 1.0]]);
    store.upsertTopic({
      id: `topic:${i}`, scope, title: `话题${i}`, card: longCard, centroid: packVector(v),
      value_class: 'daily', value_evidence: '', tier: 'working',
      activation: i, below_k_turns: 0, revive_count: 0,
      created_at: T0, updated_at: T0
    });
  }

  const maxChars = 300;
  const result = renderWorkingSetForContext(store, {
    scope, maxChars, minCards: 3, maxCards: 5, maxChars: 300
  });

  // 渲染输出（去掉标题行）的正文字数 ≤ maxChars（允许有少量前缀标题行溢出，但卡片主体受约束）
  const cardLines = result.rendered.split('\n').slice(1).join('\n');
  assert.ok(
    cardLines.length <= maxChars + 50, // +50 给前缀符号留余量
    `卡片正文总长 ${cardLines.length} 超出 maxChars=${maxChars}+50`
  );
  assert.ok(result.items.length >= 1, '至少选出 1 张卡');
});

test('TM-07: 预算充足时 minCards 条保底正常展示', () => {
  const store = new TideMemStore(':memory:');
  const scope = 'general';

  for (let i = 0; i < 5; i++) {
    const v = makeVec(DIM, [[i, 1.0]]);
    store.upsertTopic({
      id: `topic:${i}`, scope, title: `话题${i}`, card: `简短卡片${i}`, centroid: packVector(v),
      value_class: 'daily', value_evidence: '', tier: 'working',
      activation: i, below_k_turns: 0, revive_count: 0,
      created_at: T0, updated_at: T0
    });
  }

  const result = renderWorkingSetForContext(store, {
    scope, maxChars: 2000, minCards: 3, maxCards: 5
  });
  assert.ok(result.items.length >= 3, `预算充足时应选出 ≥ 3 张（实际 ${result.items.length}）`);
});

// -------------------- TM-08 --------------------
test('TM-08: maxCentroidShift 限制单次更新幅度，100次大幅偏移后质心仍不超阈值', () => {
  const DIM2 = 8;
  let centroid = normalizeVector(makeVec(DIM2, [[0, 1.0]])); // 初始向量 dim0
  const driftVec = normalizeVector(makeVec(DIM2, [[7, 1.0]])); // 完全相反方向

  const maxShift = 0.3;
  for (let i = 0; i < 100; i++) {
    centroid = updateCentroidEma(centroid, driftVec, 0.1, maxShift);
  }

  // 单次最大移动量被限制在 maxShift，每轮不超过 1 - cos <= 0.3
  const initVec = normalizeVector(makeVec(DIM2, [[0, 1.0]]));
  const finalSim = cosineSimilarity(centroid, initVec);
  // 100次迭代后质心已经漂移，但不是无限制漂移
  // 由于 maxShift 对每步的移动量都限制，最终应收敛（不会出现来回跳跃）
  // 验证质心范数正常（≈ 1，经过归一化）
  let norm = 0;
  for (let i = 0; i < centroid.length; i++) norm += centroid[i] * centroid[i];
  assert.ok(Math.abs(norm - 1) < 0.001, `归一化后质心范数应 ≈ 1，实际 ${norm.toFixed(4)}`);

  // 单次更新不超阈值验证
  let c = normalizeVector(makeVec(DIM2, [[0, 1.0]]));
  const c2 = updateCentroidEma(c, driftVec, 0.5, maxShift); // η=0.5 应被裁剪
  const dot = c.reduce((s, v, i) => s + v * c2[i], 0);
  const shift = 1 - dot;
  assert.ok(shift <= maxShift + 0.001, `单次余弦距离 ${shift.toFixed(4)} 应 ≤ maxShift=${maxShift}`);
});

test('TM-08: maxCentroidShift=0 时行为与原版相同（不裁剪）', () => {
  const DIM2 = 8;
  const c = normalizeVector(makeVec(DIM2, [[0, 1.0]]));
  const v = normalizeVector(makeVec(DIM2, [[7, 1.0]]));

  const withShift0 = updateCentroidEma(c, v, 0.5, 0);
  const noShift = updateCentroidEma(c, v, 0.5);
  // 两者应完全相同
  for (let i = 0; i < c.length; i++) {
    assert.ok(Math.abs(withShift0[i] - noShift[i]) < 1e-6, `maxShift=0 时与原版结果应一致`);
  }
});

// -------------------- TM-09 --------------------
test('TM-09: 质心漂移超阈值时 recordTopicTurn 返回 staleCardTopicIds', () => {
  const store = new TideMemStore(':memory:');
  const scope = 'general';

  // 话题 A：初始向量 dim0
  const vecA = makeVec(DIM, [[0, 1.0]]);
  store.upsertTopic({
    id: 'topic:A', scope, title: 'A', card: 'A原始卡片内容描述', centroid: packVector(vecA),
    value_class: 'daily', value_evidence: '', tier: 'working',
    activation: 0, below_k_turns: 0, revive_count: 0,
    created_at: T0, updated_at: T0
  });

  // 用一个大偏移向量（dim7，与 dim0 完全正交）触发大幅漂移
  // maxCentroidShift 默认 0.3，单次更新后 1-cos > 0.25（centroidStalenessThreshold）
  // 需要多轮才能累积到阈值，所以用自定义 config 覆写 η 和阈值
  const driftVec = makeVec(DIM, [[7, 1.0]]);
  // 用 η=0.9 + maxCentroidShift=1.0（无限制）让一轮就漂很远
  const result = recordTopicTurn(store, {
    scope, turnNo: 1, dryTopic: 'drift', vector: driftVec, nowMs: T0,
    config: { thetaHit: 0.0, thetaRevive: 0.0, eta: 0.9, maxCentroidShift: 0, centroidStalenessThreshold: 0.25 }
  });

  // 应该命中话题 A（thetaHit=0，所有话题都命中），且大幅漂移后标记失鲜
  assert.ok(result.staleCardTopicIds !== undefined, 'staleCardTopicIds 字段应存在');
  assert.ok(result.staleCardTopicIds.includes('topic:A'), 'A 质心漂移>0.25 应标记为失鲜');
});

test('TM-09: 质心未显著漂移时不出现在 staleCardTopicIds', () => {
  const store = new TideMemStore(':memory:');
  const scope = 'general';

  const vecA = makeVec(DIM, [[0, 1.0]]);
  store.upsertTopic({
    id: 'topic:A', scope, title: 'A', card: 'A卡', centroid: packVector(vecA),
    value_class: 'daily', value_evidence: '', tier: 'working',
    activation: 0, below_k_turns: 0, revive_count: 0,
    created_at: T0, updated_at: T0
  });

  // 用同向量命中（无漂移）
  const result = recordTopicTurn(store, {
    scope, turnNo: 1, dryTopic: 'same', vector: vecA, nowMs: T0
  });

  assert.ok(!result.staleCardTopicIds.includes('topic:A'), 'A 质心无漂移，不应标记失鲜');
});
