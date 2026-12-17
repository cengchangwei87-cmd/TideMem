/**
 * MemArena-02 向量检索评测
 *
 * 评测 TideMem 对 chat_history.jsonl 原始消息的向量检索能力
 * 指标：Recall@1 / @3 / @5 / @10
 *
 * 步骤：
 *  1. 加载 chat_history.jsonl，对所有 user 消息做 embed（批量，有缓存）
 *  2. 对 100 道题的文本做 embed
 *  3. 对每题按余弦相似度找 Top-10，检查 need[] 是否命中
 *
 * 用法：
 *   cd D:\记忆系统2.0
 *   node scripts/benchmark-02-vec.mjs
 *
 * 需要环境变量（自动从 preference-memory/.env 读取，或提前设置）：
 *   TIDEMEM_DASHSCOPE_KEY  或  MEMORY_MODEL_API_KEY (百炼 key)
 *   TIDEMEM_EMBED_BASE     或  MEMORY_MODEL_BASE_URL (百炼兼容端点)
 */

import fs from 'node:fs';
import path from 'node:path';

// === 加载 .env，兼容 MEMORY_MODEL_* 和 TIDEMEM_* 两套变量名 ===
const ENV_PATH = 'C:\\Users\\35536\\Desktop\\记忆系统\\preference-memory\\.env';
if (fs.existsSync(ENV_PATH)) {
  for (const line of fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq <= 0 || line.startsWith('#')) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    process.env[k] = v;
  }
  // 变量名别名映射
  if (!process.env.TIDEMEM_DASHSCOPE_KEY && process.env.MEMORY_MODEL_API_KEY)
    process.env.TIDEMEM_DASHSCOPE_KEY = process.env.MEMORY_MODEL_API_KEY;
  if (!process.env.TIDEMEM_EMBED_BASE && process.env.MEMORY_MODEL_BASE_URL)
    process.env.TIDEMEM_EMBED_BASE = process.env.MEMORY_MODEL_BASE_URL;
  console.log('已加载 .env，embed base:', process.env.TIDEMEM_EMBED_BASE?.replace(/key=.+/, 'key=***'));
}

// 动态 import，确保在 env 设置完毕后才加载（ESM 静态 import 会被 hoist）
const { embed } = await import('../src/llm-client.mjs');

const BASE = 'D:/记忆系统2.0';
const CACHE_FILE = path.join(BASE, 'data/memarena-20261216/vec_cache.json');

// === 1. 加载数据 ===
console.log('加载 chat_history.jsonl ...');
const historyLines = fs.readFileSync(path.join(BASE, 'data/benchmark-import/chat_history.jsonl'), 'utf8')
  .trim().split('\n').map(JSON.parse);
// 只取 user 消息（标准答案 need 全指向 user）
const userMsgs = historyLines.filter(r => r.role === 'user');
console.log(`user 消息共 ${userMsgs.length} 条`);

// 加载 02组 100 题的 at 和 text（从按轮次的 txt 解析）
console.log('加载 02组题目 ...');
const q02text = fs.readFileSync(
  path.join(BASE, 'data/memarena-20261216/按轮次/02_原话定位专项_100.txt'), 'utf8'
);
const q02ann = fs.readFileSync(
  path.join(BASE, 'data/memarena-20261216/标注/02_原话出处.jsonl'), 'utf8'
).trim().split('\n').map(JSON.parse);

// 解析题目文本：格式为 【#211】\n文本\n\n【#221】\n文本...
const q02Questions = [];
const qBlocks = q02text.split(/\n(?=【#\d+】)/);
for (const block of qBlocks) {
  const m = block.match(/【#(\d+)】\s*([\s\S]*)/);
  if (!m) continue;
  const at = parseInt(m[1]);
  const text = m[2].trim();
  if (text) q02Questions.push({ at, text });
}
console.log(`题目解析 ${q02Questions.length} 条`);

// 建 at -> annotation 映射
const annMap = new Map(q02ann.map(a => [a.at, a]));

// 建 seq -> text 映射（用于还原标准答案文本，调试用）
const seqToContent = new Map(historyLines.map(r => [r.seq, r.content]));

// === 2. Embedding 缓存 ===
let cache = {};
if (fs.existsSync(CACHE_FILE)) {
  cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  console.log(`加载缓存 ${Object.keys(cache).length} 条`);
}

function saveCache() {
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache), 'utf8');
}

// 批量 embed，每批 25 条，间隔 500ms，带重试
async function batchEmbed(items, keyFn, textFn, batchSize = 10) {
  const todo = items.filter(it => !cache[keyFn(it)]);
  console.log(`待 embed ${todo.length} / ${items.length}`);
  
  for (let i = 0; i < todo.length; i += batchSize) {
    const batch = todo.slice(i, i + batchSize);
    const texts = batch.map(it => textFn(it).slice(0, 2000)); // 截断超长文本
    process.stdout.write(`  embed batch ${Math.floor(i/batchSize)+1}/${Math.ceil(todo.length/batchSize)} (${i+batch.length}/${todo.length})...\r`);
    
    let vecs = null;
    for (let retry = 0; retry < 3; retry++) {
      try {
        vecs = await embed(texts);
        break;
      } catch(e) {
        if (retry === 2) throw e;
        await new Promise(r => setTimeout(r, 2000 * (retry + 1)));
      }
    }
    
    for (let j = 0; j < batch.length; j++) {
      cache[keyFn(batch[j])] = Array.from(vecs[j]);
    }
    
    if (i + batchSize < todo.length) {
      await new Promise(r => setTimeout(r, 500));
    }
    
    // 每100条存一次缓存
    if ((i + batchSize) % 100 === 0) saveCache();
  }
  if (todo.length > 0) {
    console.log('\n  embed 完成');
    saveCache();
  }
}

// 余弦相似度
function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

// === 3. Embed 历史 user 消息 ===
console.log('\n=== 阶段1：embed 历史 user 消息 ===');
await batchEmbed(
  userMsgs,
  r => `seq:${r.seq}`,
  r => r.content
);

// === 4. Embed 题目 ===
console.log('\n=== 阶段2：embed 02组题目 ===');
await batchEmbed(
  q02Questions,
  q => `q02:${q.at}`,
  q => q.text
);

// === 5. 评测 ===
console.log('\n=== 阶段3：评测 Recall@K ===');
const Ks = [1, 3, 5, 10];
const hitAt = { 1: 0, 3: 0, 5: 0, 10: 0 };
const missed = [];
let valid = 0;

for (const q of q02Questions) {
  const ann = annMap.get(q.at);
  if (!ann || !ann.need || ann.need.length === 0) continue;
  
  const qVec = cache[`q02:${q.at}`];
  if (!qVec) { console.warn(`缺 embedding: q02:${q.at}`); continue; }
  
  // 计算与所有 user 消息的相似度（排除题目自身所在位置）
  const scores = [];
  for (const msg of userMsgs) {
    if (msg.seq === q.at) continue; // 排除自身
    const hVec = cache[`seq:${msg.seq}`];
    if (!hVec) continue;
    scores.push({ seq: msg.seq, sim: cosine(qVec, hVec) });
  }
  scores.sort((a, b) => b.sim - a.sim);
  
  const needSet = new Set(ann.need);
  valid++;
  
  for (const K of Ks) {
    const topK = new Set(scores.slice(0, K).map(s => s.seq));
    if ([...needSet].some(n => topK.has(n))) {
      hitAt[K]++;
    }
  }
  
  // 记录 Miss@10
  const top10Seqs = scores.slice(0, 10).map(s => s.seq);
  if (![...needSet].some(n => top10Seqs.includes(n))) {
    missed.push({
      at: q.at,
      need: ann.need,
      text: q.text.slice(0, 80),
      needText: ann.need.map(s => seqToContent.get(s)?.slice(0, 60)).join(' | '),
      top3: scores.slice(0, 3).map(s => ({ seq: s.seq, sim: s.sim.toFixed(4) }))
    });
  }
}

console.log(`\n有效题目: ${valid} / ${q02Questions.length}`);
console.log('\n=== Recall@K 结果 ===');
for (const K of Ks) {
  const pct = (hitAt[K] / valid * 100).toFixed(1);
  console.log(`  Recall@${K}: ${hitAt[K]}/${valid} = ${pct}%`);
}

console.log(`\n=== Miss@10 (${missed.length} 题) ===`);
for (const m of missed.slice(0, 20)) {
  console.log(`  #${m.at} 题文:"${m.text}"...`);
  console.log(`       答案 seq=${m.need}: "${m.needText}"`);
  console.log(`       Top3: ${m.top3.map(t=>`#${t.seq}(${t.sim})`).join(', ')}`);
}

// 写结果到文件
const result = {
  timestamp: new Date().toISOString(),
  valid,
  total: q02Questions.length,
  recall: Object.fromEntries(Ks.map(K => [`@${K}`, (hitAt[K]/valid*100).toFixed(1)+'%'])),
  hitAt,
  missed: missed.length,
  missedDetail: missed
};
const outPath = path.join(BASE, 'data/memarena-20261216/result-02-vec.json');
fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
console.log(`\n结果已写入: ${outPath}`);
