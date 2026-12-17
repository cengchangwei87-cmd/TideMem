/**
 * MemArena-02 混合方案评测（话题召回 + 时序约束 + 向量精排）
 *
 * 流程：
 *  1. 话题路由：题目向量 ↔ 话题质心余弦 → Top-N 个话题（N 可调）
 *  2. 候选集：这 N 个话题下 topic_hits 的 turn_no（映射回 seq 后必须 < at_seq）
 *  3. 向量精排：对候选消息计算 seq 向量与题目向量余弦，取 Top-K
 *  4. 检查 need[seq] 是否在 Top-K 中
 *
 * 用法：
 *   cd D:\记忆系统2.0
 *   node scripts/benchmark-02-hybrid.mjs [--topics N] [--topk K1,K2,...]
 */

import fs from 'node:fs';
import path from 'node:path';

const BASE = 'D:/记忆系统2.0';
const DB_PATH = path.join(BASE, 'data/replay-1797490423938.db');
const VEC_CACHE = path.join(BASE, 'data/memarena-20261216/vec_cache.json');

// ---- args ----
function getArg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
}
const TOPICS_N = Number(getArg('--topics', '20'));
const TOPKS = getArg('--topk', '1,3,5,10').split(',').map(Number);

// === 加载 chat_history，建立映射 ===
const historyLines = fs.readFileSync(
  path.join(BASE, 'data/benchmark-import/chat_history.jsonl'), 'utf8'
).trim().split('\n').map(JSON.parse);
const userMsgs = historyLines.filter(r => r.role === 'user');
const seqToTurnNo = new Map(userMsgs.map((r, i) => [r.seq, i + 1]));
const turnNoToSeq = new Map(userMsgs.map((r, i) => [i + 1, r.seq]));
const seqToText = new Map(userMsgs.map(r => [r.seq, r.content]));
const seqToTs = new Map(userMsgs.map(r => [r.seq, r.timestamp_ms]));

// === 加载话题和 topic_hits ===
const { TideMemStore } = await import('../src/store.mjs');
const { buildTopicAnchors, getTopicAnchors, ensureAnchorTable } = await import('../src/topic-anchors.mjs');
const store = new TideMemStore(DB_PATH);
const db = store.db;

function decodeF32(buf) {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}

const topics = db.prepare('SELECT id, centroid FROM topics WHERE centroid IS NOT NULL').all()
  .map(r => ({ id: r.id, vec: decodeF32(r.centroid) }));
const topicToTurns = new Map();
for (const row of db.prepare('SELECT topic_id, turn_no FROM topic_hits').all()) {
  if (!topicToTurns.has(row.topic_id)) topicToTurns.set(row.topic_id, new Set());
  topicToTurns.get(row.topic_id).add(row.turn_no);
}

// 子锚点：大话题用锚点集代替全量 hits
ensureAnchorTable(db);
const topicAnchors = new Map(); // topic_id -> Set<turn_no>
for (const row of db.prepare('SELECT topic_id, turn_no FROM topic_anchors').all()) {
  if (!topicAnchors.has(row.topic_id)) topicAnchors.set(row.topic_id, new Set());
  topicAnchors.get(row.topic_id).add(row.turn_no);
}
console.log(`锚点覆盖话题数: ${topicAnchors.size}，总锚点: ${[...topicAnchors.values()].reduce((s,v)=>s+v.size,0)}`);

store.close();

// === 加载缓存和题目 ===
const cache = JSON.parse(fs.readFileSync(VEC_CACHE, 'utf8'));

const q02text = fs.readFileSync(
  path.join(BASE, 'data/memarena-20261216/按轮次/02_原话定位专项_100.txt'), 'utf8'
);
const q02ann = fs.readFileSync(
  path.join(BASE, 'data/memarena-20261216/标注/02_原话出处.jsonl'), 'utf8'
).trim().split('\n').map(JSON.parse);
const annMap = new Map(q02ann.map(a => [a.at, a]));

const questions = [];
for (const block of q02text.split(/\n(?=【#\d+】)/)) {
  const m = block.match(/【#(\d+)】\s*([\s\S]*)/);
  if (!m) continue;
  const at = parseInt(m[1]);
  const text = m[2].trim();
  if (text) questions.push({ at, text });
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

// === 评测 ===
// 时序衰减参数（alpha 可调）：score = vecSim * exp(-alpha * daysDiff)
// alpha=0 → 纯向量（基线）；alpha>0 → 越近期权重越高
const ALPHA = parseFloat(getArg('--alpha', '0'));
const MS_PER_DAY = 24 * 60 * 60 * 1000;

console.log(`混合方案：话题召回 Top-${TOPICS_N} + 时序约束(seq<at) + 向量精排 Top-K`);
console.log(`评测 Recall@K（K=最终交付消息数）\n`);

const hitAt = Object.fromEntries(TOPKS.map(K => [K, 0]));
const recalled = { 0: 0 }; // 召回阶段命中率（时序过滤后）
let valid = 0;
const misses = [];

for (const q of questions) {
  const ann = annMap.get(q.at);
  if (!ann || !ann.need || ann.need.length === 0) continue;
  const qVec = cache[`q02:${q.at}`];
  if (!qVec) continue;
  const qF32 = Float32Array.from(qVec);

  const needSet = new Set(ann.need);
  valid++;

  // 1) 话题路由 Top-N
  const topicScores = topics.map(t => ({ id: t.id, sim: cosine(qF32, t.vec) }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, TOPICS_N);

  // 2) 候选 turn（含时序约束）—— 仍用全量 hits，锚点只用于精排加权
  const atSeq = q.at; // at 即原 seq
  const candidates = new Map(); // seq -> { topicSim, isAnchor }
  for (const t of topicScores) {
    const turns = topicToTurns.get(t.id);  // 全量
    if (!turns) continue;
    const anchors = topicAnchors.get(t.id); // 锚点集（可能 undefined）
    for (const tn of turns) {
      const seq = turnNoToSeq.get(tn);
      if (seq == null || seq >= atSeq) continue;
      const isAnchor = anchors ? anchors.has(tn) : false;
      const prev = candidates.get(seq);
      if (prev === undefined || t.sim > prev.topicSim) {
        candidates.set(seq, { topicSim: t.sim, isAnchor });
      } else if (t.sim === prev.topicSim && isAnchor) {
        candidates.set(seq, { topicSim: t.sim, isAnchor: true });
      }
    }
  }

  // 召回阶段命中？
  const recallHit = ann.need.some(n => candidates.has(n));
  if (recallHit) recalled[0]++;
  else misses.push({ at: q.at, need: ann.need, text: q.text.slice(0, 50), top3: topicScores.slice(0,3).map(t=>t.id.slice(-24)) });

  // 3) 向量精排：纯向量（实验结论：纯向量>融合方案）
  // 锚点记录在 isAnchor 供上层使用，不直接参与精排分数
  // 时序衰减：score = vecSim * exp(-alpha * daysDiff)，alpha=0 时退化为纯向量
  const qTs = seqToTs.get(q.at) ?? 0;
  const ranked = [...candidates.entries()]
    .map(([seq, { topicSim, isAnchor }]) => {
      const vecSim = cosine(qF32, Float32Array.from(cache[`seq:${seq}`] || []));
      let score = vecSim;
      if (ALPHA > 0 && qTs) {
        const candTs = seqToTs.get(seq) ?? 0;
        const daysDiff = candTs ? Math.max(0, (qTs - candTs) / MS_PER_DAY) : 0;
        score = vecSim * Math.exp(-ALPHA * daysDiff);
      }
      return { seq, topicSim, vecSim, score, isAnchor };
    })
    .sort((a, b) => b.score - a.score);

  for (const K of TOPKS) {
    const topKSet = new Set(ranked.slice(0, K).map(r => r.seq));
    if (ann.need.some(n => topKSet.has(n))) hitAt[K]++;
  }
}

console.log(`有效题目: ${valid}`);
console.log(`召回命中（话题Top-${TOPICS_N}+时序）: ${recalled[0]}/${valid} = ${(recalled[0]/valid*100).toFixed(1)}%`);
for (const K of TOPKS) {
  console.log(`  Final Recall@${K}: ${hitAt[K]}/${valid} = ${(hitAt[K]/valid*100).toFixed(1)}%`);
}

if (misses.length) {
  console.log(`\n=== 召回阶段 miss（${misses.length} 题）===`);
  for (const m of misses.slice(0, 10)) {
    console.log(`  #${m.at} need=${m.need} "${m.text}"`);
    console.log(`       top3话题: ${m.top3.join(' | ')}`);
  }
}

const result = {
  timestamp: new Date().toISOString(),
  topicsN: TOPICS_N,
  valid,
  recallStage: `${recalled[0]}/${valid} = ${(recalled[0]/valid*100).toFixed(1)}%`,
  finalRecall: Object.fromEntries(TOPKS.map(K => [`@${K}`, (hitAt[K]/valid*100).toFixed(1)+'%'])),
  hitAt,
  missAfterRecall: misses.length
};
fs.writeFileSync(path.join(BASE, 'data/memarena-20261216/result-02-hybrid.json'), JSON.stringify(result, null, 2), 'utf8');
console.log(`\n结果已写入: ${path.join(BASE, 'data/memarena-20261216/result-02-hybrid.json')}`);
