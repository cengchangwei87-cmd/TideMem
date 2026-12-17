/**
 * TM-03 回归测试：历史年龄优势（激活衰减速度）
 *
 * 缺陷：单次命中后激活权重和（e^A）仅 2 轮即减半，远快于目标 9~16 轮。
 * 修复：在 effAge 中引入 baseTurns=3 偏置，使理论连续半衰期达到 12 轮。
 *
 * 口径：e^A = Σ w·t^-d（ACT-R 权重和），正实数，单调衰减。
 *       "减半" = e^A 降至首次命中时的 50%。
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { TideMemStore } from '../src/store.mjs';
import { recordTopicTurn, computeTopicActivation, packVector } from '../src/topics.mjs';

const DIM = 8;
const T0 = 1_700_000_000_000;

function makeVec(dim, entries) {
  const v = new Float32Array(dim).fill(0);
  for (const [i, val] of entries) v[i] = val;
  return v;
}

test('TM-03: 单次命中后激活减半需 ≥ 9 轮（baseTurns 偏置修复）', () => {
  const store = new TideMemStore(':memory:');
  const scope = 'general';
  const vecA = makeVec(DIM, [[0, 1.0]]);

  store.upsertTopic({
    id: 'topic:A', scope, title: 'A', card: 'A', centroid: packVector(vecA),
    value_class: 'daily', value_evidence: '', tier: 'working',
    activation: 0, below_k_turns: 0, revive_count: 0,
    created_at: T0, updated_at: T0
  });

  // 轮 1：命中 A
  recordTopicTurn(store, { scope, turnNo: 1, dryTopic: 'A', vector: vecA, nowMs: T0 });

  const hits = store.listTopicHits('topic:A');
  const A0 = computeTopicActivation(hits, { turnNo: 1, nowMs: T0, valueClass: 'daily' });
  const eA0 = Math.exp(A0);

  // 在 9 轮内 e^A 不应减半（≥ eA0/2）
  for (let n = 1; n <= 8; n++) {
    const act = computeTopicActivation(hits, { turnNo: 1 + n, nowMs: T0, valueClass: 'daily' });
    const eAn = Math.exp(act);
    assert.ok(
      eAn > eA0 / 2,
      `第 ${n} 轮后 e^A(${eAn.toFixed(4)}) 不应降到基线一半以下（${(eA0/2).toFixed(4)}）`
    );
  }

  // 16 轮后 e^A 应已降到一半以下（衰减确实发生，不是无限慢）
  const act16 = computeTopicActivation(hits, { turnNo: 17, nowMs: T0, valueClass: 'daily' });
  const eA16 = Math.exp(act16);
  assert.ok(eA16 < eA0 / 2, `16 轮后 e^A(${eA16.toFixed(4)}) 应已低于基线一半（${(eA0/2).toFixed(4)}）`);
});

test('TM-03: important 话题（d=0.3）衰减比 daily（d=0.5）慢', () => {
  const hits = [{ turn_no: 1, hit_at: T0, weight: 1 }];
  const nowMs = T0;

  // 10 轮后
  const dailyAct = computeTopicActivation(hits, { turnNo: 11, nowMs, valueClass: 'daily' });
  const importantAct = computeTopicActivation(hits, { turnNo: 11, nowMs, valueClass: 'important' });

  assert.ok(
    Math.exp(importantAct) > Math.exp(dailyAct),
    `important(e^A=${Math.exp(importantAct).toFixed(4)}) 应 > daily(e^A=${Math.exp(dailyAct).toFixed(4)})`
  );
});
