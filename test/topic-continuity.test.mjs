/**
 * TideMem · TM-05 冷区纠偏局部回归测试
 *
 * 验证弱命中（0.68 ≤ Sw < 0.72）时，冷区强匹配（Sc ≥ Sw + 0.08）能正确截取并复活冷区话题，
 * 而强命中（Sw ≥ 0.72）不受干扰。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TideMemStore } from '../src/store.mjs';
import { recordTopicTurn, packVector, normalizeVector } from '../src/topics.mjs';

function makeVec(dims, ...nonzero) {
  const v = new Float32Array(dims);
  for (const [i, val] of nonzero) v[i] = val;
  return normalizeVector(v);
}

function simpleStore() {
  return new TideMemStore(':memory:');
}

test('TM-05: 弱命中(Sw=0.70)时冷区强匹配(Sc≥0.78)优先复活冷区话题', () => {
  const store = simpleStore();
  const scope = 'general';
  const DIM = 8;

  // 建立一个 working 话题 A，质心偏向 dim0（命中 Sw ≈ 0.70 时用的向量）
  const vecA = makeVec(DIM, [0, 0.95], [1, 0.3]);
  store.upsertTopic({
    id: 'topic:A', scope, title: 'A', card: 'A', centroid: packVector(vecA),
    value_class: 'daily', value_evidence: '', tier: 'working',
    activation: 0, below_k_turns: 0, revive_count: 0,
    created_at: 1, updated_at: 1
  });

  // 建立一个 cold 话题 B，质心非常接近查询向量（Sc > Sw + 0.08）
  const vecB = makeVec(DIM, [0, 0.5], [2, 0.86]);
  store.upsertTopic({
    id: 'topic:B', scope, title: 'B', card: 'B', centroid: packVector(vecB),
    value_class: 'daily', value_evidence: '', tier: 'cold',
    activation: 0, below_k_turns: 0, revive_count: 0,
    created_at: 1, updated_at: 1
  });

  // 查询向量接近 B（Sc 高）但也和 A 有一定相似（Sw ∈ [0.68, 0.72)）
  const query = makeVec(DIM, [0, 0.5], [2, 0.86]);

  const result = recordTopicTurn(store, {
    scope, turnNo: 10, dryTopic: 'test', vector: query, nowMs: Date.now()
  });

  // 冷区话题 B 应该被复活，not 话题 A（弱命中被截走）
  const hasB = result.matched.some((m) => m.id === 'topic:B');
  assert.ok(hasB, `冷区话题 B 应被复活进 matched，实际: ${JSON.stringify(result.matched)}`);
  assert.ok(result.revived.some((r) => r.id === 'topic:B'), 'B 应出现在 revived 列表');

  const topicB = store.getTopic('topic:B');
  assert.equal(topicB.tier, 'working', 'B 应该从 cold 升入 working');
});

test('TM-05: 强命中(Sw≥0.72)时不触发冷区截取逻辑', () => {
  const store = simpleStore();
  const scope = 'general';
  const DIM = 8;

  // working 话题 A，与查询高度相似（Sw 接近 1，>= thetaRevive=0.72）
  const vecA = makeVec(DIM, [0, 1.0]);
  store.upsertTopic({
    id: 'topic:A', scope, title: 'A', card: 'A', centroid: packVector(vecA),
    value_class: 'daily', value_evidence: '', tier: 'working',
    activation: 0, below_k_turns: 0, revive_count: 0,
    created_at: 1, updated_at: 1
  });

  // cold 话题 B，与查询相似度较低（不超过 thetaRevive，不会触发复活）
  const vecB = makeVec(DIM, [3, 1.0]);  // 正交于查询，相似度 ≈ 0
  store.upsertTopic({
    id: 'topic:B', scope, title: 'B', card: 'B', centroid: packVector(vecB),
    value_class: 'daily', value_evidence: '', tier: 'cold',
    activation: 0, below_k_turns: 0, revive_count: 0,
    created_at: 1, updated_at: 1
  });

  const query = makeVec(DIM, [0, 1.0]);

  const result = recordTopicTurn(store, {
    scope, turnNo: 10, dryTopic: 'test', vector: query, nowMs: Date.now()
  });

  // 应命中 working 话题 A，B 不被 TM-05 路径复活
  assert.ok(result.matched.some((m) => m.id === 'topic:A'), 'A 应被命中');
  assert.ok(!result.revived.some((r) => r.id === 'topic:B'), 'B 不应出现在 revived 列表（强命中不走截取）');

  // B 的 revive_count 应为 0（没经过复活路径）
  const topicB = store.getTopic('topic:B');
  assert.equal(topicB.revive_count, 0, 'B 的 revive_count 应为 0，未走复活路径');
});

test('TM-05: 弱命中但冷区无更强匹配时正常命中 working', () => {
  const store = simpleStore();
  const scope = 'general';
  const DIM = 8;

  // working 话题 A，与查询弱命中 ∈ [0.68, 0.72)
  const vecA = makeVec(DIM, [0, 0.95], [1, 0.3]);
  store.upsertTopic({
    id: 'topic:A', scope, title: 'A', card: 'A', centroid: packVector(vecA),
    value_class: 'daily', value_evidence: '', tier: 'working',
    activation: 0, below_k_turns: 0, revive_count: 0,
    created_at: 1, updated_at: 1
  });

  // cold 话题 B，与查询相似度低（不到 thetaRevive=0.72）
  const vecB = makeVec(DIM, [3, 1.0]);
  store.upsertTopic({
    id: 'topic:B', scope, title: 'B', card: 'B', centroid: packVector(vecB),
    value_class: 'daily', value_evidence: '', tier: 'cold',
    activation: 0, below_k_turns: 0, revive_count: 0,
    created_at: 1, updated_at: 1
  });

  // 查询向量与 A 有弱命中，与 B 几乎无关
  const query = makeVec(DIM, [0, 0.95], [1, 0.3]);

  const result = recordTopicTurn(store, {
    scope, turnNo: 10, dryTopic: 'test', vector: query, nowMs: Date.now()
  });

  assert.ok(result.matched.some((m) => m.id === 'topic:A'), '冷区无更强匹配时仍应命中 A');
  assert.equal(result.revived.length, 0, '无复活');
});
