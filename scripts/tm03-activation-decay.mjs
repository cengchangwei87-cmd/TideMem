/**
 * TM-03 实测脚本：历史年龄优势（激活衰减过快）
 *
 * 缺陷描述：话题在 K=16 轮不活跃后，激活应降到一半；
 *           当前实现衰减过快（约 3 轮即减半）。
 *
 * 口径：取 e^A = Σ w_j * t_j^-d（ACT-R 权重和），正实数、单调衰减，
 *      "降到一半" 即 e^A 相对刚命中时的值减半。
 */
import { TideMemStore } from '../src/store.mjs';
import { recordTopicTurn, computeTopicActivation } from '../src/topics.mjs';
import { packVector } from '../src/topics.mjs';

const DIM = 8;

function makeVec(dims, assignments) {
  const v = new Float32Array(DIM).fill(0);
  for (const [i, val] of assignments) v[i] = val;
  return v;
}

// 同一天内推进（gammaDays 项为 0），纯轮次衰减
const T0 = Date.now();
const store = new TideMemStore(':memory:');
const scope = 'general';

// 话题 A：dim0 方向
const vecA = makeVec(DIM, [[0, 1.0]]);
store.upsertTopic({
  id: 'topic:A', scope, title: 'A', card: 'A', centroid: packVector(vecA),
  value_class: 'daily', value_evidence: '', tier: 'working',
  activation: 0, below_k_turns: 0, revive_count: 0,
  created_at: T0, updated_at: T0
});

// 用与 A 完全相同的向量命中一次（t=0），之后只喂 B/C 噪声话题，让 A 自然衰减
recordTopicTurn(store, {
  scope, turnNo: 1, dryTopic: 'A', vector: vecA, nowMs: T0
});

// 记录基线权重和 e^A（单命中 w=1, effAge=1 → e^A = 1）
const hits0 = store.listTopicHits('topic:A');
const A0 = computeTopicActivation(hits0, { turnNo: 1, nowMs: T0, valueClass: 'daily' });
const eA0 = Math.exp(A0);
console.log(`t=0   turns=1   e^A = ${eA0.toFixed(6)}`); // 应为 1.0

// 话题 B、C：与 A 正交，用于填充轮次（不命中 A）
const vecB = makeVec(DIM, [[1, 1.0]]);
const vecC = makeVec(DIM, [[2, 1.0]]);
store.upsertTopic({
  id: 'topic:B', scope, title: 'B', card: 'B', centroid: packVector(vecB),
  value_class: 'daily', value_evidence: '', tier: 'working',
  activation: 0, below_k_turns: 0, revive_count: 0,
  created_at: T0, updated_at: T0
});
store.upsertTopic({
  id: 'topic:C', scope, title: 'C', card: 'C', centroid: packVector(vecC),
  value激活: 0, value_class: 'daily', value_evidence: '', tier: 'working',
  activation: 0, below_k_turns: 0, revive_count: 0,
  created_at: T0, updated_at: T0
});

let turn = 2;
const rows = [];
for (let n = 1; n <= 40; n++) {
  // 交替喂 B/C，让 A 不被再次命中
  const noise = (n % 2 === 0) ? vecB : vecC;
  recordTopicTurn(store, {
    scope, turnNo: turn, dryTopic: 'noise', vector: noise, nowMs: T0 + n * 1000
  });
  turn++;
  const hits = store.listTopicHits('topic:A');
  const act = computeTopicActivation(hits, { turnNo: turn, nowMs: T0 + n * 0, valueClass: 'daily' });
  rows.push({ n, eA: Math.exp(act) });
}

// 找首次减半点（相对基线 e^A0）
let halfAt = null;
for (const r of rows) {
  if (r.eA <= eA0 / 2) { halfAt = r.n; break; }
}
console.log(`\n首次降到基线一半的轮次（噪声循环后）: ${halfAt === null ? '未出现' : halfAt}`);
if (halfAt !== null) {
  console.log(`目标: K=16 轮后降到一半；实际: ${halfAt} 轮 → ${halfAt <= 16 ? '太快(缺陷存在)' : '达标'}`);
} else {
  console.log('40 轮内未减半 → 衰减过慢（另一个问题）');
}

// 打印衰减曲线
console.log('\n衰减曲线（n = 距上次命中的轮数, e^A）:');
for (const r of rows.slice(0, 20)) {
  const bar = '#'.repeat(Math.max(0, Math.round(r.eA * 40)));
  console.log(`n=${String(r.n).padStart(2)}  e^A=${r.eA.toFixed(6)}  ${bar}`);
}
