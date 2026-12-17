/**
 * MemArena-02 话题路由检索评测
 *
 * 方案：用题目向量 ↔ 话题质心余弦，路由到 Top-N 个话题，
 * 取这些话题下的 topic_hits turn_no 集合，
 * 检查标准答案 need[seq] 对应的 turn_no 是否命中。
 *
 * 指标：Recall@T（T=1,3,5,10 个话题）
 * 对比基线：benchmark-02-vec.mjs（纯向量 Recall@K）
 *
 * 用法：
 *   cd D:\记忆系统2.0
 *   node scripts/benchmark-02-topic.mjs
 */

import fs from 'node:fs';
import path from 'node:path';

// === 加载 .env ===
const ENV_PATH = 'C:\\Users\\35536\\Desktop\\记忆系统\\preference-memory\\.env';
if (fs.existsSync(ENV_PATH)) {
  for (const line of fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq <= 0 || line.startsWith('#')) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    process.env[k] = v;
  }
  if (!process.env.TIDEMEM_DASHSCOPE_KEY && process.env.MEMORY_MODEL_API_KEY)
    process.env.TIDEMEM_DASHSCOPE_KEY = process.env.MEMORY_MODEL_API_KEY;
  if (!process.env.TIDEMEM_EMBED_BASE && process.env.MEMORY_MODEL_BASE_URL)
    process.env.TIDEMEM_EMBED_BASE = process.env.MEMORY_MODEL_BASE_URL;
}

const { TideMemStore } = await import('../src/store.mjs');

const BASE = 'D:/记忆系统2.0';
const DB_PATH = path.join(BASE, 'data/replay-1797490423938.db');
const VEC_CACHE = path.join(BASE, 'data/memarena-20261216/vec_cache.json');

// === 1. 加载已有的 embedding 缓存（题目向量） ===
const cache = JSON.parse(fs.readFileSync(VEC_CACHE, 'utf8'));
console.log(`加载 embedding 缓存 ${Object.keys(cache).length} 条`);

// === 2. 加载 chat_history，建立 seq -> turn_no 映射 ===
console.log('建立 seq -> turn_no 映射...');
const historyLines = fs.readFileSync(
  path.join(BASE, 'data/benchmark-import/chat_history.jsonl'), 'utf8'
).trim().split('\n').map(JSON.parse);
const userMsgs = historyLines.filter(r => r.role === 'user');
// turn_no = user 消息在 user-only 序列中的位置（1-based）
const seqToTurnNo = new Map(userMsgs.map((r, i) => [r.seq, i + 1]));
const turnNoToSeq = new Map(userMsgs.map((r, i) => [i + 1, r.seq]));
console.log(`user 消息 ${userMsgs.length} 条，seq 范围 ${userMsgs[0].seq}–${userMsgs.at(-1).seq}`);

// === 3. 从回放 DB 加载话题质心向量 ===
console.log('加载话题质心...');
const store = new TideMemStore(DB_PATH);
const db = store.db;

// 解码 Uint8Array -> Float32Array（4096 bytes = 1024 float32）
function decodeF32(buf) {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}

const topicsRaw = db.prepare('SELECT id, centroid FROM topics WHERE centroid IS NOT NULL').all();
const topics = topicsRaw.map(r => ({
  id: r.id,
  vec: decodeF32(r.centroid)
}));
console.log(`话题 ${topics.length} 个（有质心）`);

// === 4. 加载 topic_hits：topic_id -> Set<turn_no> ===
console.log('加载 topic_hits...');
const topicHitsRows = db.prepare('SELECT topic_id, turn_no FROM topic_hits').all();
const topicToTurns = new Map();
for (const row of topicHitsRows) {
  if (!topicToTurns.has(row.topic_id)) topicToTurns.set(row.topic_id, new Set());
  topicToTurns.get(row.topic_id).add(row.turn_no);
}
console.log(`topic_hits 覆盖 ${topicToTurns.size} 个话题`);

store.close();

// === 5. 加载 02组题目和标注 ===
const q02text = fs.readFileSync(
  path.join(BASE, 'data/memarena-20261216/按轮次/02_原话定位专项_100.txt'), 'utf8'
);
const q02ann = fs.readFileSync(
  path.join(BASE, 'data/memarena-20261216/标注/02_原话出处.jsonl'), 'utf8'
).trim().split('\n').map(JSON.parse);
const annMap = new Map(q02ann.map(a => [a.at, a]));

const q02Questions = [];
for (const block of q02text.split(/\n(?=【#\d+】)/)) {
  const m = block.match(/【#(\d+)】\s*([\s\S]*)/);
  if (!m) continue;
  const at = parseInt(m[1]);
  const text = m[2].trim();
  if (text) q02Questions.push({ at, text });
}
console.log(`\n题目 ${q02Questions.length} 道`);

// === 余弦相似度 ===
function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

// === 6. 评测 ===
console.log('\n=== 话题路由评测 ===');
const Ts = [1, 3, 5, 10, 20]; // 路由到 Top-T 个话题
const hitAt = Object.fromEntries(Ts.map(T => [T, 0]));
const missed = [];
let valid = 0;
let noVec = 0;

for (const q of q02Questions) {
  const ann = annMap.get(q.at);
  if (!ann || !ann.need || ann.need.length === 0) continue;

  const qVec = cache[`q02:${q.at}`];
  if (!qVec) { noVec++; continue; }
  const qF32 = Float32Array.from(qVec);

  // 把 need[seq] 转换为 turn_no
  const needTurnNos = ann.need.map(seq => seqToTurnNo.get(seq)).filter(Boolean);
  if (needTurnNos.length === 0) continue;

  valid++;

  // 对所有话题计算余弦相似度
  const topicScores = topics.map(t => ({
    id: t.id,
    sim: cosine(qF32, t.vec)
  }));
  topicScores.sort((a, b) => b.sim - a.sim);

  for (const T of Ts) {
    const topT = topicScores.slice(0, T);
    // 收集 topT 话题下的所有 turn_no
    const candidateTurns = new Set();
    for (const t of topT) {
      const turns = topicToTurns.get(t.id);
      if (turns) for (const tn of turns) candidateTurns.add(tn);
    }
    // 检查 needTurnNos 是否命中
    if (needTurnNos.some(tn => candidateTurns.has(tn))) {
      hitAt[T]++;
    }
  }

  // 记录 Miss@10
  const top10 = topicScores.slice(0, 10);
  const top10Turns = new Set();
  for (const t of top10) {
    const turns = topicToTurns.get(t.id);
    if (turns) for (const tn of turns) top10Turns.add(tn);
  }
  if (!needTurnNos.some(tn => top10Turns.has(tn))) {
    missed.push({
      at: q.at,
      need: ann.need,
      needTurnNos,
      text: q.text.slice(0, 60),
      top3Topics: top10.slice(0, 3).map(t => ({ id: t.id.slice(-30), sim: t.sim.toFixed(4) }))
    });
  }
}

console.log(`\n有效题目: ${valid} / ${q02Questions.length}（无缓存向量: ${noVec}）`);
console.log('\n=== Recall@T 结果（T=路由到的话题数）===');
for (const T of Ts) {
  const pct = (hitAt[T] / valid * 100).toFixed(1);
  const coveredTurns = (() => {
    let s = new Set();
    // 仅统计：Top-T 话题平均覆盖多少 turn
    return '?';
  })();
  console.log(`  Recall@${T} 个话题: ${hitAt[T]}/${valid} = ${pct}%`);
}

console.log(`\n=== Miss@10话题 (${missed.length} 题) ===`);
for (const m of missed.slice(0, 10)) {
  console.log(`  #${m.at} need-turns=${m.needTurnNos} text:"${m.text}"`);
  console.log(`       Top3话题: ${m.top3Topics.map(t=>`${t.id}(${t.sim})`).join(', ')}`);
}

// 额外：Top-10 话题平均覆盖多少个 turn_no
const avgCoverage = (() => {
  const sample = topicScores_placeholder => {};
  let totalCoverage = 0;
  let cnt = 0;
  for (const q of q02Questions.slice(0, 20)) {
    const qVec = cache[`q02:${q.at}`];
    if (!qVec) continue;
    const qF32 = Float32Array.from(qVec);
    const scores = topics.map(t => ({ id: t.id, sim: cosine(qF32, t.vec) }))
      .sort((a, b) => b.sim - a.sim).slice(0, 10);
    let cov = new Set();
    for (const t of scores) {
      const turns = topicToTurns.get(t.id);
      if (turns) for (const tn of turns) cov.add(tn);
    }
    totalCoverage += cov.size;
    cnt++;
  }
  return cnt ? (totalCoverage / cnt).toFixed(0) : 0;
})();
console.log(`\n平均 Top-10 话题覆盖 turn 数（前20题样本）: ${avgCoverage}`);

// 写结果
const result = {
  timestamp: new Date().toISOString(),
  valid,
  total: q02Questions.length,
  recall: Object.fromEntries(Ts.map(T => [`@T${T}`, (hitAt[T]/valid*100).toFixed(1)+'%'])),
  hitAt,
  missed: missed.length,
  note: '话题路由方案，T=路由到的话题数'
};
const outPath = path.join(BASE, 'data/memarena-20261216/result-02-topic.json');
fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
console.log(`\n结果已写入: ${outPath}`);
