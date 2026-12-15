#!/usr/bin/env node
/**
 * TideMem P0-v2 离线回放脚本
 *
 * 相比 v1 的关键升级：
 *   1. 修复 Telegram rich_message 解析，准确区分用户（sheng changwei）与伴侣（千川秋）
 *   2. 将聚类单位从“单句”升级为“连续会话段（Session Segment，默认 15 分钟间隔切分）”，
 *      严格遵守「只用用户原话投票」原则
 *   3. 支持接入真实语义向量（DashScope text-embedding-v3，带本地缓存），并自动扫描多组 θ_hit
 *   4. 输出完整的幂律检验、Random / LRU / LFU / ACT-R 命中率曲线与抖动率报告
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

// -------------------- CLI 参数 --------------------
const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

const EXPORT_DIR = getArg(
  '--export-dir',
  'C:\\Users\\35536\\Desktop\\记忆系统\\ChatExport_2026-12-12'
);
const ENV_FILE = getArg(
  '--env-file',
  'C:\\Users\\35536\\Desktop\\记忆系统\\preference-memory\\.env'
);
const MODE = getArg('--mode', 'embedding'); // 'embedding' | 'tfidf'
const SEG_GAP_MIN = Number(getArg('--seg-gap-min', '15'));
const SEG_MAX_TURNS = Number(getArg('--seg-max-turns', '12'));
const SEG_MAX_CHARS = Number(getArg('--seg-max-chars', '1200'));
const ETA = Number(getArg('--eta', '0.1'));
const DECAY_D = Number(getArg('--d', '0.5'));
const GAMMA_DAYS = Number(getArg('--gamma', '2.0'));
const D_MAX = Number(getArg('--dmax', '30'));
const HYSTERESIS_H = Number(getArg('--h', '8'));
const BURST_WINDOW_MS = 90 * 1000;

// -------------------- 读取 .env --------------------
function loadEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    out[k] = v;
  }
  return out;
}

// -------------------- HTML 解析（修复 rich_message） --------------------
function decodeHtml(str) {
  return str
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\u00a0/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseTelegramDate(title) {
  const m = title.match(/(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const [, dd, mm, yyyy, hh, mi, ss] = m;
  return new Date(`${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+08:00`).getTime();
}

function listExportHtmlFiles(dir) {
  const files = fs.readdirSync(dir).filter((f) => /^messages\d*\.html$/i.test(f));
  files.sort((a, b) => {
    const na = a.match(/\d+/) ? Number(a.match(/\d+/)[0]) : 1;
    const nb = b.match(/\d+/) ? Number(b.match(/\d+/)[0]) : 1;
    return na - nb;
  });
  return files.map((f) => path.join(dir, f));
}

function parseChatExport(dir) {
  const files = listExportHtmlFiles(dir);
  const messages = [];
  let currentSender = null;
  let chatTitle = '';

  for (const file of files) {
    const html = fs.readFileSync(file, 'utf8');
    if (!chatTitle) {
      const tm = html.match(/<div class="text bold">\s*([\s\S]*?)\s*<\/div>/);
      if (tm) chatTitle = decodeHtml(tm[1]);
    }
    const parts = html.split(/<div class="message /);
    for (let i = 1; i < parts.length; i++) {
      const block = parts[i];
      if (block.startsWith('service"')) continue;

      const joined = /^default clearfix joined"/.test(block);
      const idMatch = block.match(/id="message(\d+)"/);
      const dateMatch = block.match(/class="pull_right date details" title="([^"]+)"/);
      const fromMatch = block.match(/<div class="from_name">\s*([\s\S]*?)\s*<\/div>/);
      // Match both <div class="text"> and <div class="text rich_message" ...>
      const textMatch = block.match(/<div class="text(?:\s+[^"]*)?"[^>]*>([\s\S]*?)<\/div>/);

      if (!joined && fromMatch) {
        currentSender = decodeHtml(fromMatch[1]);
      }
      if (!dateMatch || !textMatch || !currentSender) continue;

      const ts = parseTelegramDate(dateMatch[1]);
      const text = decodeHtml(textMatch[1]);
      if (!ts || !text) continue;

      messages.push({
        id: idMatch ? Number(idMatch[1]) : messages.length,
        ts,
        sender: currentSender,
        text
      });
    }
  }
  messages.sort((a, b) => a.ts - b.ts || a.id - b.id);
  return { chatTitle, filesCount: files.length, messages };
}

// -------------------- 合并用户轮次 & 切分为会话段 --------------------
function buildUserTurns(messages, userSender) {
  const turns = [];
  let cur = null;

  for (const msg of messages) {
    if (msg.sender !== userSender) {
      if (cur) {
        turns.push(cur);
        cur = null;
      }
      continue;
    }
    if (/^\/[a-z0-9_]+(\s|$)/i.test(msg.text)) continue;

    if (cur && msg.ts - cur.endTs <= BURST_WINDOW_MS) {
      cur.texts.push(msg.text);
      cur.endTs = msg.ts;
    } else {
      if (cur) turns.push(cur);
      cur = {
        startTs: msg.ts,
        endTs: msg.ts,
        texts: [msg.text]
      };
    }
  }
  if (cur) turns.push(cur);

  return turns.map((t, idx) => ({
    turnNo: idx + 1,
    ts: t.startTs,
    endTs: t.endTs,
    text: t.texts.join('\n')
  }));
}

function buildSessionSegments(userTurns, gapMin, maxTurns, maxChars) {
  const gapMs = gapMin * 60 * 1000;
  const segments = [];
  let cur = null;

  for (const turn of userTurns) {
    const canAppend =
      cur &&
      turn.ts - cur.endTs <= gapMs &&
      cur.turnCount < maxTurns &&
      cur.text.length + turn.text.length + 1 <= maxChars;

    if (canAppend) {
      cur.text += '\n' + turn.text;
      cur.endTs = turn.endTs;
      cur.endTurnNo = turn.turnNo;
      cur.turnCount++;
    } else {
      if (cur) segments.push(cur);
      cur = {
        segNo: segments.length + 1,
        startTs: turn.ts,
        endTs: turn.endTs,
        startTurnNo: turn.turnNo,
        endTurnNo: turn.turnNo,
        turnCount: 1,
        text: turn.text
      };
    }
  }
  if (cur) segments.push(cur);

  // Filter out pure 1-3 char noise-only segments
  return segments.filter((s) => s.text.replace(/\s+/g, '').length >= 6);
}

// -------------------- Embedding 获取与本地缓存 --------------------
async function fetchEmbeddingsWithCache(segments, env) {
  const cachePath = path.join(PROJECT_ROOT, 'reports', 'p0-embeddings-cache.json');
  const model = env.MEMORY_EMBEDDING_MODEL || 'text-embedding-v3';
  const baseUrl = (env.MEMORY_MODEL_BASE_URL || '').replace(/\/+$/, '');
  const apiKey = (env.MEMORY_MODEL_API_KEY || '').trim();

  let cache = {};
  if (fs.existsSync(cachePath)) {
    try {
      cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    } catch {
      cache = {};
    }
  }

  const keyOf = (text) => `${model}::${text.slice(0, 1000)}`;
  const missing = [];
  for (const seg of segments) {
    const k = keyOf(seg.text);
    if (!cache[k]) missing.push({ key: k, text: seg.text.slice(0, 2000) });
  }

  if (missing.length > 0) {
    if (!baseUrl || !apiKey) {
      throw new Error('Missing MEMORY_MODEL_BASE_URL or MEMORY_MODEL_API_KEY for embedding mode');
    }
    console.log(`[TideMem P0-v2] Fetching ${missing.length} segment embeddings via ${model}...`);
    for (let i = 0; i < missing.length; i += 10) {
      const batch = missing.slice(i, i + 10);
      const res = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          input: batch.map((b) => b.text)
        }),
        signal: AbortSignal.timeout(20000)
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Embedding HTTP ${res.status}: ${errText.slice(0, 200)}`);
      }
      const json = await res.json();
      const data = json.data || [];
      data.sort((a, b) => a.index - b.index);
      for (let j = 0; j < batch.length; j++) {
        const vec = data[j].embedding;
        // L2 normalize immediately
        let norm = 0;
        for (let d = 0; d < vec.length; d++) norm += vec[d] * vec[d];
        norm = Math.sqrt(norm) || 1;
        cache[batch[j].key] = vec.map((v) => Math.round((v / norm) * 1e5) / 1e5);
      }
      if ((i / 10) % 5 === 0) {
        fs.writeFileSync(cachePath, JSON.stringify(cache), 'utf8');
      }
    }
    fs.writeFileSync(cachePath, JSON.stringify(cache), 'utf8');
    console.log(`[TideMem P0-v2] Cached embeddings to ${cachePath}`);
  } else {
    console.log(`[TideMem P0-v2] Loaded all ${segments.length} embeddings from cache.`);
  }

  return {
    model,
    vectors: segments.map((seg) => Float32Array.from(cache[keyOf(seg.text)]))
  };
}

function cosineDense(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function updateDenseCentroid(centroid, vec, eta) {
  const next = new Float32Array(centroid.length);
  let normSq = 0;
  for (let i = 0; i < centroid.length; i++) {
    const v = (1 - eta) * centroid[i] + eta * vec[i];
    next[i] = v;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq) || 1;
  for (let i = 0; i < next.length; i++) next[i] /= norm;
  return next;
}

// -------------------- 简单高频词提取（用于给聚出来的话题贴可读预览） --------------------
const STOP_BG = new Set([
  '什么', '这个', '那个', '就是', '可以', '不是', '没有', '一下', '觉得', '感觉',
  '其实', '还是', '然后', '因为', '所以', '如果', '但是', '现在', '已经', '比较',
  '一个', '这样', '怎么', '为什么', '自己', '我们', '你们', '他们', '哈哈', '好的',
  '嗯嗯', '是的', '知道', '应该', '可能', '或者', '而且', '不过', '虽然', '的话',
  '有点', '一点', '真的', '好像', '刚才', '时候', '东西', '事情', '问题', '不会',
  '不能', '不要', '不想', '需要', '一样', '一直', '一起', '出来', '起来', '回来',
  '今天', '明天', '昨天', '这么', '那么', '还有', '也是', '都是', '只是', '是不是'
]);

function extractPreviewTerms(texts, k = 5) {
  const freq = new Map();
  for (const t of texts) {
    const segs = t.match(/[\u4e00-\u9fff]{2,}/g) || [];
    for (const s of segs) {
      for (let i = 0; i < s.length - 1; i++) {
        const bg = s.slice(i, i + 2);
        if (!STOP_BG.has(bg)) freq.set(bg, (freq.get(bg) || 0) + 1);
      }
    }
    const en = t.toLowerCase().match(/[a-z][a-z0-9_.-]{2,}/g) || [];
    for (const w of en) freq.set(w, (freq.get(w) || 0) + 1);
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, k)
    .map(([w]) => w);
}

// -------------------- 在线会话段话题聚类 --------------------
function clusterSegmentsOnline(segments, vectors, thetaHit, eta) {
  const topics = [];
  const sequence = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const vec = vectors[i];

    let bestIdx = -1;
    let bestSim = -1;
    for (let t = 0; t < topics.length; t++) {
      const sim = cosineDense(vec, topics[t].centroid);
      if (sim > bestSim) {
        bestSim = sim;
        bestIdx = t;
      }
    }

    if (bestIdx >= 0 && bestSim >= thetaHit) {
      const topic = topics[bestIdx];
      topic.centroid = updateDenseCentroid(topic.centroid, vec, eta);
      topic.hits.push({ segNo: seg.segNo, ts: seg.startTs, turnCount: seg.turnCount });
      topic.texts.push(seg.text);
      sequence.push({
        segNo: seg.segNo,
        ts: seg.startTs,
        topicId: topic.id,
        isNew: false,
        sim: bestSim
      });
    } else {
      const id = `topic_${topics.length + 1}`;
      topics.push({
        id,
        centroid: Float32Array.from(vec),
        hits: [{ segNo: seg.segNo, ts: seg.startTs, turnCount: seg.turnCount }],
        texts: [seg.text]
      });
      sequence.push({
        segNo: seg.segNo,
        ts: seg.startTs,
        topicId: id,
        isNew: true,
        sim: bestSim
      });
    }
  }
  return { topics, sequence };
}

// -------------------- Zipf 幂律拟合 --------------------
function fitZipf(counts) {
  const sorted = [...counts].sort((a, b) => b - a).filter((c) => c > 0);
  const n = sorted.length;
  if (n < 3) return { slope: 0, r2: 0 };

  const xs = sorted.map((_, i) => Math.log(i + 1));
  const ys = sorted.map((c) => Math.log(c));
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;

  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  const slope = sxx > 0 ? -sxy / sxx : 0;
  const r2 = sxx > 0 && syy > 0 ? (sxy * sxy) / (sxx * syy) : 0;
  return { slope, r2 };
}

// -------------------- 四种工作集策略模拟 --------------------
function computeActR(hits, curStep, curTs, d, gamma, dMax) {
  let sum = 0;
  for (const h of hits) {
    const deltaSteps = Math.max(0, curStep - h.step);
    const deltaDays = Math.max(0, (curTs - h.ts) / (86400 * 1000));
    const effAge = deltaSteps + gamma * Math.min(deltaDays, dMax) + 1;
    sum += h.weight * Math.pow(effAge, -d);
  }
  return sum > 0 ? Math.log(sum) : -Infinity;
}

function simulatePolicy(sequence, policy, K, opts = {}) {
  const {
    warmup = Math.min(30, Math.floor(sequence.length * 0.15)),
    hysteresis = HYSTERESIS_H,
    d = DECAY_D,
    gamma = GAMMA_DAYS,
    dMax = D_MAX
  } = opts;

  const working = new Set();
  const seen = new Set();
  const lastStep = new Map();
  const freq = new Map();
  const hitsMap = new Map();
  const belowK = new Map();
  const evictedAt = new Map();

  let seed = 42 + K * 131;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  let evalTotal = 0;
  let evalRepeatTotal = 0;
  let hitsAll = 0;
  let hitsRepeat = 0;
  let totalEvictions = 0;
  let churnEvents = 0;
  let coldRevives = 0;

  for (let step = 0; step < sequence.length; step++) {
    const ev = sequence[step];
    const id = ev.topicId;
    const isRepeat = seen.has(id);
    const inWorking = working.has(id);

    if (step >= warmup) {
      evalTotal++;
      if (inWorking) hitsAll++;
      if (isRepeat) {
        evalRepeatTotal++;
        if (inWorking) {
          hitsRepeat++;
        } else {
          coldRevives++;
          const evStep = evictedAt.get(id);
          if (evStep !== undefined && step - evStep <= 5) {
            churnEvents++;
          }
        }
      }
    }

    seen.add(id);
    lastStep.set(id, step);
    freq.set(id, (freq.get(id) || 0) + 1);
    if (!hitsMap.has(id)) hitsMap.set(id, []);
    hitsMap.get(id).push({ step, ts: ev.ts, weight: 1.0 });

    if (policy === 'actr' && isRepeat && !inWorking) {
      hitsMap.get(id).push({ step, ts: ev.ts, weight: 0.5 });
    }

    if (policy === 'random') {
      working.add(id);
      if (working.size > K) {
        const arr = [...working];
        const victim = arr[Math.floor(rand() * arr.length)];
        working.delete(victim);
        evictedAt.set(victim, step);
        if (step >= warmup) totalEvictions++;
      }
    } else if (policy === 'lru') {
      working.add(id);
      if (working.size > K) {
        let oldestId = null, oldestStep = Infinity;
        for (const w of working) {
          const ls = lastStep.get(w) ?? -1;
          if (ls < oldestStep) { oldestStep = ls; oldestId = w; }
        }
        working.delete(oldestId);
        evictedAt.set(oldestId, step);
        if (step >= warmup) totalEvictions++;
      }
    } else if (policy === 'lfu') {
      working.add(id);
      if (working.size > K) {
        let minId = null, minF = Infinity, minStep = Infinity;
        for (const w of working) {
          const f = freq.get(w) || 0;
          const ls = lastStep.get(w) ?? -1;
          if (f < minF || (f === minF && ls < minStep)) {
            minF = f; minStep = ls; minId = w;
          }
        }
        working.delete(minId);
        evictedAt.set(minId, step);
        if (step >= warmup) totalEvictions++;
      }
    } else if (policy === 'actr') {
      const scored = [];
      for (const tid of seen) {
        const score = computeActR(hitsMap.get(tid), step, ev.ts, d, gamma, dMax);
        scored.push({ tid, score });
      }
      scored.sort((a, b) => b.score - a.score);
      const topKSet = new Set(scored.slice(0, K).map((x) => x.tid));

      for (const tid of topKSet) {
        working.add(tid);
        belowK.set(tid, 0);
      }

      if (step >= warmup) {
        for (const tid of [...working]) {
          if (!topKSet.has(tid)) {
            const c = (belowK.get(tid) || 0) + 1;
            belowK.set(tid, c);
            if (c >= hysteresis) {
              working.delete(tid);
              belowK.set(tid, 0);
              evictedAt.set(tid, step);
              totalEvictions++;
            }
          }
        }
      }
    }
  }

  return {
    K,
    evalTotal,
    evalRepeatTotal,
    hitRateAll: evalTotal > 0 ? hitsAll / evalTotal : 0,
    hitRateRepeat: evalRepeatTotal > 0 ? hitsRepeat / evalRepeatTotal : 0,
    totalEvictions,
    churnEvents,
    churnRate: totalEvictions > 0 ? churnEvents / totalEvictions : 0,
    coldRevives,
    reviveRate: evalRepeatTotal > 0 ? coldRevives / evalRepeatTotal : 0
  };
}

function computeGapStats(turns) {
  const buckets = [
    { label: '< 10 分钟', maxMs: 10 * 60 * 1000, count: 0 },
    { label: '10 分钟 ~ 2 小时', maxMs: 2 * 3600 * 1000, count: 0 },
    { label: '2 ~ 12 小时', maxMs: 12 * 3600 * 1000, count: 0 },
    { label: '12 小时 ~ 3 天', maxMs: 3 * 86400 * 1000, count: 0 },
    { label: '3 ~ 14 天', maxMs: 14 * 86400 * 1000, count: 0 },
    { label: '> 14 天', maxMs: Infinity, count: 0 }
  ];
  for (let i = 1; i < turns.length; i++) {
    const gap = Math.max(0, turns[i].ts - turns[i - 1].endTs);
    for (const b of buckets) {
      if (gap < b.maxMs) { b.count++; break; }
    }
  }
  return buckets;
}

// -------------------- 主流程 --------------------
async function main() {
  console.log(`[TideMem P0-v2] Reading export from: ${EXPORT_DIR}`);
  const { chatTitle, filesCount, messages } = parseChatExport(EXPORT_DIR);

  const senderCounts = new Map();
  for (const m of messages) {
    senderCounts.set(m.sender, (senderCounts.get(m.sender) || 0) + 1);
  }
  const senders = [...senderCounts.entries()].sort((a, b) => b[1] - a[1]);
  const userSender = getArg(
    '--user',
    (senders.find(([name]) => name !== chatTitle) || senders[0])[0]
  );

  const userTurns = buildUserTurns(messages, userSender);
  const segments = buildSessionSegments(userTurns, SEG_GAP_MIN, SEG_MAX_TURNS, SEG_MAX_CHARS);

  const firstDate = new Date(messages[0].ts).toISOString().slice(0, 10);
  const lastDate = new Date(messages[messages.length - 1].ts).toISOString().slice(0, 10);
  const spanDays = ((messages[messages.length - 1].ts - messages[0].ts) / (86400 * 1000)).toFixed(1);
  const gapStats = computeGapStats(userTurns);

  const env = loadEnvFile(ENV_FILE);
  const { model: embModel, vectors } = await fetchEmbeddingsWithCache(segments, env);

  // Sweep 3 semantic thresholds on cached embeddings
  const thetas = [0.60, 0.66, 0.72, 0.78];
  const sweepResults = [];
  const Ks = [4, 8, 12, 16, 20, 24, 32];
  const policies = ['random', 'lru', 'lfu', 'actr'];

  for (const theta of thetas) {
    const { topics, sequence } = clusterSegmentsOnline(segments, vectors, theta, ETA);
    const sorted = [...topics].sort((a, b) => b.hits.length - a.hits.length);
    const cov = (n) => sorted.slice(0, n).reduce((s, t) => s + t.hits.length, 0) / Math.max(1, sequence.length);
    const zipf = fitZipf(sorted.map((t) => t.hits.length));
    const grid = {};
    for (const p of policies) {
      grid[p] = Ks.map((K) => simulatePolicy(sequence, p, K));
    }
    const actrH1 = simulatePolicy(sequence, 'actr', 16, { hysteresis: 1 });
    sweepResults.push({
      theta,
      topicsCount: topics.length,
      repeatTopicsCount: sorted.filter((t) => t.hits.length >= 2).length,
      cov5: cov(5),
      cov10: cov(10),
      cov20: cov(20),
      zipf,
      sortedTopics: sorted,
      grid,
      actrH1
    });
  }

  // Pick the threshold closest to sweet spot (around 40~120 topics, default 0.66)
  const primary = sweepResults.find((r) => r.theta === 0.66) || sweepResults[1];
  const pct = (x) => `${(x * 100).toFixed(1)}%`;

  const lines = [];
  lines.push('# TideMem（潮汐记忆）P0-v2 离线回放实测报告（会话段 + 语义向量版）');
  lines.push('');
  lines.push(`- **数据源**：\`${EXPORT_DIR}\`（${filesCount} 个 HTML 文件，对象：${chatTitle}）`);
  lines.push(`- **时间跨度**：${firstDate} ～ ${lastDate}（共 ${spanDays} 天）`);
  lines.push(`- **修复后消息总量**：${messages.length} 条（${senders.map(([k, v]) => `${k}: ${v}`).join('，')}）`);
  lines.push(`- **纯用户轮次**：${userTurns.length} 轮 → 按 ${SEG_GAP_MIN} 分钟间隔合并为 **${segments.length} 个连续会话段**（仅用用户原话投票）`);
  lines.push(`- **语义向量模型**：\`${embModel}\`（已缓存至 \`reports/p0-embeddings-cache.json\`）`);
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 1. 阈值扫描：话题粒度与幂律分布验证');
  lines.push('');
  lines.push('| 相似度阈值 `θ_hit` | 话题总数 | 复现话题数 (≥2次) | Zipf 斜率 s | Zipf 拟合 R² | Top-10 覆盖 | Top-20 覆盖 | K=16 复现命中率 (ACT-R) |');
  lines.push('| :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |');
  for (const r of sweepResults) {
    const k16 = r.grid.actr.find((x) => x.K === 16);
    const mark = r.theta === primary.theta ? ' ⭐' : '';
    lines.push(`| \`${r.theta.toFixed(2)}\`${mark} | ${r.topicsCount} | ${r.repeatTopicsCount} | ${r.zipf.slope.toFixed(3)} | **${r.zipf.r2.toFixed(3)}** | ${pct(r.cov10)} | **${pct(r.cov20)}** | **${pct(k16.hitRateRepeat)}** |`);
  }
  lines.push('');
  lines.push(`---`);
  lines.push('');
  lines.push(`## 2. 主观察点详情（\`θ_hit = ${primary.theta.toFixed(2)}\`）`);
  lines.push('');
  lines.push('### Top-15 高频话题预览');
  lines.push('');
  lines.push('| 排名 | 话题 ID | 会话段数 | 占比 | 高频特征词 | 示例片段 |');
  lines.push('| :-: | :--- | :-: | :-: | :--- | :--- |');
  primary.sortedTopics.slice(0, 15).forEach((t, idx) => {
    const share = pct(t.hits.length / segments.length);
    const kws = extractPreviewTerms(t.texts, 5).join(' / ');
    const sample = t.texts[0].replace(/\s+/g, ' ').replace(/\|/g, '｜').slice(0, 46);
    lines.push(`| ${idx + 1} | \`${t.id}\` | ${t.hits.length} | ${share} | ${kws} | ${sample} |`);
  });
  lines.push('');
  lines.push('### 四种工作集策略命中率对比 H(K)');
  lines.push('');
  lines.push('> 口径：**复现命中率**（括号内为含首次新话题的总体命中率）');
  lines.push('');
  lines.push('| K | Random | LRU | LFU | **ACT-R (TideMem)** | ACT-R 抖动率 | ACT-R 冷区找回率 |');
  lines.push('| :-: | :-: | :-: | :-: | :-: | :-: | :-: |');
  for (let i = 0; i < Ks.length; i++) {
    const K = Ks[i];
    const fmt = (r) => `${pct(r.hitRateRepeat)} (${pct(r.hitRateAll)})`;
    const ar = primary.grid.actr[i];
    lines.push(`| **${K}** | ${fmt(primary.grid.random[i])} | ${fmt(primary.grid.lru[i])} | ${fmt(primary.grid.lfu[i])} | **${fmt(ar)}** | ${pct(ar.churnRate)} | ${pct(ar.reviveRate)} |`);
  }
  lines.push('');
  const k16H8 = primary.grid.actr.find((x) => x.K === 16);
  lines.push(`- **滞回防抖动对比（K = 16）**：\`H = 1\` 挤出 ${primary.actrH1.totalEvictions} 次（抖动率 **${pct(primary.actrH1.churnRate)}**） vs \`H = ${HYSTERESIS_H}\` 挤出 ${k16H8.totalEvictions} 次（抖动率 **${pct(k16H8.churnRate)}**）`);
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 3. 真实对话间隔分布（修复发送者后）');
  lines.push('');
  lines.push('| 间隔分档 | 次数 | 占比 |');
  lines.push('| :--- | :-: | :-: |');
  const totalGaps = Math.max(1, userTurns.length - 1);
  for (const b of gapStats) {
    lines.push(`| ${b.label} | ${b.count} | ${pct(b.count / totalGaps)} |`);
  }
  lines.push('');

  const reportPath = path.join(PROJECT_ROOT, 'reports', 'p0-replay-report.md');
  fs.writeFileSync(reportPath, lines.join('\n'), 'utf8');
  console.log(`[TideMem P0-v2] Report saved to ${reportPath}`);
  console.log(`  Senders: ${senders.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  console.log(`  User turns: ${userTurns.length} -> ${segments.length} session segments`);
  for (const r of sweepResults) {
    const k16 = r.grid.actr.find((x) => x.K === 16);
    console.log(`  theta=${r.theta.toFixed(2)}: topics=${r.topicsCount}, Zipf R2=${r.zipf.r2.toFixed(3)}, Top20=${pct(r.cov20)}, K16 ACT-R=${pct(k16.hitRateRepeat)}`);
  }
}

main().catch((err) => {
  console.error('[TideMem P0-v2] Error:', err.message);
  process.exit(1);
});
