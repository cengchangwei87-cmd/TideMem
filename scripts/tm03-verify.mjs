/**
 * TM-03 修复验证（带准确判断）
 */
import { TideMemStore } from '../src/store.mjs';
import { recordTopicTurn, computeTopicActivation, packVector } from '../src/topics.mjs';

const DIM = 8;
const T0 = Date.now();
const store = new TideMemStore(':memory:');
const scope = 'general';

function makeVec(dims, assignments) {
  const v = new Float32Array(DIM).fill(0);
  for (const [i, val] of assignments) v[i] = val;
  return v;
}

const vecA = makeVec(DIM, [[0, 1.0]]);
store.upsertTopic({
  id: 'topic:A', scope, title: 'A', card: 'A', centroid: packVector(vecA),
  value_class: 'daily', value_evidence: '', tier: 'working',
  activation: 0, below_k_turns: 0, revive_count: 0,
  created_at: T0, updated_at: T0
});

// 第 1 轮命中 A
recordTopicTurn(store, { scope, turnNo: 1, dryTopic: 'A', vector: vecA, nowMs: T0 });

const hits0 = store.listTopicHits('topic:A');
const A0 = computeTopicActivation(hits0, { turnNo: 1, nowMs: T0, valueClass: 'daily' });
const eA0 = Math.exp(A0);
console.log(`基线 e^A(0) = ${eA0.toFixed(6)}  (期望: (3+1)^-0.5 = 0.5000)`);

// 喂噪声话题（正交向量）让 A 自然衰减
const vecB = makeVec(DIM, [[1, 1.0]]);
store.upsertTopic({
  id: 'topic:B', scope, title: 'B', card: 'B', centroid: packVector(vecB),
  value_class: 'daily', value_evidence: '', tier: 'working',
  activation: 0, below_k_turns: 0, revive_count: 0,
  created_at: T0, updated_at: T0
});

let turn = 2;
let halfAt = null;
const rows = [];
for (let n = 1; n <= 30; n++) {
  recordTopicTurn(store, { scope, turnNo: turn, dryTopic: 'noise', vector: vecB, nowMs: T0 });
  turn++;
  const hits = store.listTopicHits('topic:A');
  const act = computeTopicActivation(hits, { turnNo: turn, nowMs: T0, valueClass: 'daily' });
  const eA = Math.exp(act);
  rows.push({ n, eA });
  if (halfAt === null && eA <= eA0 / 2) halfAt = n;
}

console.log(`\n首次减半轮次: ${halfAt}  （目标区间: 9~16 轮）`);
const verdict = (halfAt >= 9 && halfAt <= 16) ? '✅ 达标' : (halfAt < 9 ? '❌ 仍然过快' : '⚠️ 偏慢');
console.log(`判断: ${verdict}`);

// 数学理论对照
const b = 3, d = 0.5;
// 半衰期公式: 2^(1/d) * (b+1) − b − 1
const theorHalf = Math.pow(2, 1 / d) * (b + 1) - b - 1;
console.log(`\n理论连续半衰期（baseTurns=${b}, d=${d}）: ${theorHalf.toFixed(2)} 轮`);

// 16 轮后激活保留比例
const eA16 = Math.exp(computeTopicActivation(hits0, { turnNo: 1 + 16, nowMs: T0, valueClass: 'daily' }));
console.log(`16 轮后 e^A(16) = ${eA16.toFixed(6)}  比例 = ${(eA16 / eA0).toFixed(4)}`);

// 对比修复前 (baseTurns=0, d=0.5)
const eA0_before = Math.pow(1, -0.5);
const eA2_before = Math.pow(3, -0.5);
const eA16_before = Math.pow(17, -0.5);
console.log(`\n修复前（baseTurns=0）: 基线=${eA0_before.toFixed(4)}, 2轮后=${eA2_before.toFixed(4)}（减半！）, 16轮后=${eA16_before.toFixed(4)}`);
console.log(`修复后（baseTurns=${b}）: 基线=${eA0.toFixed(4)}, 11轮后≈减半, 16轮后=${eA16.toFixed(4)}`);
