#!/usr/bin/env node
/**
 * TideMem P0-v3 离线回放脚本（去语气干货主题 + 纯亲密氛围过滤版）
 *
 * 解决 P0-v2 发现的「亲密语气黑洞效应」：
 *   1. 批量调用小模型（qwen4-35b-a3b）为 406 个会话段剥离称呼/撒娇语气：
 *      - 纯亲密互动/贴贴/问候 → 标记 atmosphere_only = true（归入 L2 印象层，不占 L3 工作集）
 *      - 有具体事件/生活/技术/情感议题 → 抽取 4~12 字干货主题短语（如“修bug排查”“下班做饭”“AI雪景生图”）
 *   2. 仅对干货主题短语做 text-embedding-v3 语义聚类（结果全部本地缓存）
 *   3. 扫描多组 θ_hit，对比 Zipf 幂律分布与 Random / LRU / LFU / ACT-R 命中率曲线
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const EXPORT_DIR = 'C:\\Users\\35536\\Desktop\\记忆系统\\ChatExport_2026-12-12';
const ENV_FILE = 'C:\\Users\\35536\\Desktop\\记忆系统\\preference-memory\\.env';
const SEG_GAP_MIN = 15;
const SEG_MAX_TURNS = 12;
const SEG_MAX_CHARS = 1200;
const BURST_WINDOW_MS = 90 * 1000;
const ETA = 0.1;
const DECAY_D = 0.5;
const GAMMA_DAYS = 2.0;
const D_MAX = 30;
const HYSTERESIS_H = 8;

function loadEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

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

function parseChatExport(dir) {
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^messages\d*\.html$/i.test(f))
    .sort((a, b) => (Number(a.match(/\d+/)?.[0] || 1)) - (Number(b.match(/\d+/)?.[0] || 1)))
    .map((f) => path.join(dir, f));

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
      const textMatch = block.match(/<div class="text(?:\s+[^"]*)?"[^>]*>([\s\S]*?)<\/div>/);
      if (!joined && fromMatch) currentSender = decodeHtml(fromMatch[1]);
      if (!dateMatch || !textMatch || !currentSender) continue;
      const ts = parseTelegramDate(dateMatch[1]);
      const text = decodeHtml(textMatch[1]);
      if (!ts || !text) continue;
      messages.push({ id: idMatch ? Number(idMatch[1]) : messages.length, ts, sender: currentSender, text });
    }
  }
  messages.sort((a, b) => a.ts - b.ts || a.id - b.id);
  return { chatTitle, messages };
}

function buildUserSegments(messages, userSender) {
  const turns = [];
  let cur = null;
  for (const msg of messages) {
    if (msg.sender !== userSender) {
      if (cur) { turns.push(cur); cur = null; }
      continue;
    }
    if (/^\/[a-z0-9_]+(\s|$)/i.test(msg.text)) continue;
    if (cur && msg.ts - cur.endTs <= BURST_WINDOW_MS) {
      cur.texts.push(msg.text);
      cur.endTs = msg.ts;
    } else {
      if (cur) turns.push(cur);
      cur = { startTs: msg.ts, endTs: msg.ts, texts: [msg.text] };
    }
  }
  if (cur) turns.push(cur);
  const userTurns = turns.map((t, i) => ({ turnNo: i + 1, ts: t.startTs, endTs: t.endTs, text: t.texts.join('\n') }));

  const gapMs = SEG_GAP_MIN * 60 * 1000;
  const segments = [];
  let seg = null;
  for (const turn of userTurns) {
    const ok = seg && turn.ts - seg.endTs <= gapMs && seg.turnCount < SEG_MAX_TURNS && seg.text.length + turn.text.length + 1 <= SEG_MAX_CHARS;
    if (ok) {
      seg.text += '\n' + turn.text;
      seg.endTs = turn.endTs;
      seg.turnCount++;
    } else {
      if (seg) segments.push(seg);
      seg = { segNo: segments.length + 1, startTs: turn.ts, endTs: turn.endTs, turnCount: 1, text: turn.text };
    }
  }
  if (seg) segments.push(seg);
  return segments.filter((s) => s.text.replace(/\s+/g, '').length >= 6);
}

// -------------------- 批量抽取去语气干货主题 --------------------
const EXTRACT_SYSTEM = `你是对话主题提炼器。给你若干段伴侣聊天中用户的发言，请为每一段判断：
1. 如果整段只是纯亲密互动、撒娇、抱抱亲亲、晚安早安、或“在吗/试试/哈哈”等没有具体事件或生活议题的寒暄，标记 "atmosphere_only": true, "topic": ""。
2. 否则标记 "atmosphere_only": false，并抽出一个 4~12 字的客观干货主题短语（彻底去掉“老婆/宝宝/小可爱”等称呼和撒娇语气），例如：“修bug与记忆系统”“下班做饭吃面”“爬山出行”“AI生图与照片”“医院与工作疲惫”“看视频与音乐”“看海与房间约定”。尽量使用简明、可复用的主题名。

只输出 JSON 数组，不要解释，不要 markdown 代码块：
[{"seg":1,"atmosphere_only":false,"topic":"..."}]`;

async function extractDryTopicsWithCache(segments, env) {
  const cachePath = path.join(PROJECT_ROOT, 'reports', 'p0-v3-topics-cache.json');
  const baseUrl = (env.MEMORY_MODEL_BASE_URL || '').replace(/\/+$/, '');
  const apiKey = (env.MEMORY_MODEL_API_KEY || '').trim();
  const model = env.MEMORY_MODEL_ID || 'qwen4-35b-a3b';

  let cache = {};
  if (fs.existsSync(cachePath)) {
    try { cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch { cache = {}; }
  }

  const missing = segments.filter((s) => !cache[String(s.segNo)]);
  if (missing.length > 0) {
    console.log(`[TideMem P0-v3] Extracting dry topics for ${missing.length} segments via ${model}...`);
    const batches = [];
    for (let i = 0; i < missing.length; i += 10) {
      batches.push(missing.slice(i, i + 10));
    }

    let doneCount = 0;
    const concurrency = 5;
    let cursor = 0;

    async function worker() {
      while (cursor < batches.length) {
        const batch = batches[cursor++];
        const userPrompt = batch
          .map((s) => `[seg ${s.segNo}] ${s.text.replace(/\s+/g, ' ').slice(0, 260)}`)
          .join('\n');

        try {
          const res = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${apiKey}`
            },
            body: JSON.stringify({
              model,
              temperature: 0.1,
              enable_thinking: false,
              messages: [
                { role: 'system', content: EXTRACT_SYSTEM },
                { role: 'user', content: userPrompt }
              ]
            }),
            signal: AbortSignal.timeout(45000)
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const json = await res.json();
          const raw = json.choices?.[0]?.message?.content || '';
          const start = raw.indexOf('[');
          const end = raw.lastIndexOf(']');
          if (start >= 0 && end > start) {
            const arr = JSON.parse(raw.slice(start, end + 1));
            for (const item of arr) {
              if (item && item.seg != null) {
                cache[String(item.seg)] = {
                  atmosphere_only: Boolean(item.atmosphere_only),
                  topic: typeof item.topic === 'string' ? item.topic.trim().slice(0, 30) : ''
                };
              }
            }
          }
        } catch (err) {
          console.error(`  Batch failed (${batch[0].segNo}..${batch[batch.length - 1].segNo}): ${err.message}`);
        }
        doneCount += batch.length;
        if (doneCount % 50 === 0 || doneCount >= missing.length) {
          fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2), 'utf8');
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2), 'utf8');
    console.log(`[TideMem P0-v3] Topic extraction cached (${Object.keys(cache).length}/${segments.length}).`);
  } else {
    console.log(`[TideMem P0-v3] Loaded all ${segments.length} dry topics from cache.`);
  }

  return cache;
}

async function fetchTopicEmbeddings(uniqueTopics, env) {
  const cachePath = path.join(PROJECT_ROOT, 'reports', 'p0-v3-topic-emb-cache.json');
  const model = env.MEMORY_EMBEDDING_MODEL || 'text-embedding-v3';
  const baseUrl = (env.MEMORY_MODEL_BASE_URL || '').replace(/\/+$/, '');
  const apiKey = (env.MEMORY_MODEL_API_KEY || '').trim();

  let cache = {};
  if (fs.existsSync(cachePath)) {
    try { cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch { cache = {}; }
  }

  const missing = uniqueTopics.filter((t) => !cache[t]);
  if (missing.length > 0) {
    console.log(`[TideMem P0-v3] Fetching ${missing.length} dry-topic embeddings via ${model}...`);
    for (let i = 0; i < missing.length; i += 10) {
      const batch = missing.slice(i, i + 10);
      const res = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, input: batch }),
        signal: AbortSignal.timeout(20000)
      });
      if (!res.ok) throw new Error(`Embedding HTTP ${res.status}`);
      const json = await res.json();
      const data = (json.data || []).sort((a, b) => a.index - b.index);
      for (let j = 0; j < batch.length; j++) {
        const vec = data[j].embedding;
        let norm = 0;
        for (let k = 0; k < vec.length; k++) norm += vec[k] * vec[k];
        norm = Math.sqrt(norm) || 1;
        cache[batch[j]] = vec.map((v) => Math.round((v / norm) * 1e5) / 1e5);
      }
    }
    fs.writeFileSync(cachePath, JSON.stringify(cache), 'utf8');
  }
  return { model, cache };
}

function cosineDense(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function updateCentroid(centroid, vec, eta) {
  const next = new Float32Array(centroid.length);
  let n2 = 0;
  for (let i = 0; i < centroid.length; i++) {
    const v = (1 - eta) * centroid[i] + eta * vec[i];
    next[i] = v;
    n2 += v * v;
  }
  const n = Math.sqrt(n2) || 1;
  for (let i = 0; i < next.length; i++) next[i] /= n;
  return next;
}

function clusterItems(items, embCache, theta) {
  const topics = [];
  const sequence = [];
  for (const item of items) {
    const vec = Float32Array.from(embCache[item.topic]);
    let bestIdx = -1, bestSim = -1;
    for (let t = 0; t < topics.length; t++) {
      const sim = cosineDense(vec, topics[t].centroid);
      if (sim > bestSim) { bestSim = sim; bestIdx = t; }
    }
    if (bestIdx >= 0 && bestSim >= theta) {
      const tp = topics[bestIdx];
      tp.centroid = updateCentroid(tp.centroid, vec, ETA);
      tp.hits.push({ segNo: item.segNo, ts: item.startTs });
      tp.phrases.set(item.topic, (tp.phrases.get(item.topic) || 0) + 1);
      sequence.push({ segNo: item.segNo, ts: item.startTs, topicId: tp.id, isNew: false });
    } else {
      const id = `topic_${topics.length + 1}`;
      const phrases = new Map([[item.topic, 1]]);
      topics.push({ id, centroid: vec, hits: [{ segNo: item.segNo, ts: item.startTs }], phrases });
      sequence.push({ segNo: item.segNo, ts: item.startTs, topicId: id, isNew: true });
    }
  }
  return { topics, sequence };
}

function fitZipf(counts) {
  const sorted = [...counts].sort((a, b) => b - a).filter((c) => c > 0);
  const n = sorted.length;
  if (n < 3) return { slope: 0, r2: 0 };
  const xs = sorted.map((_, i) => Math.log(i + 1));
  const ys = sorted.map((c) => Math.log(c));
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  return { slope: sxx > 0 ? -sxy / sxx : 0, r2: sxx > 0 && syy > 0 ? (sxy * sxy) / (sxx * syy) : 0 };
}

function computeActR(hits, curStep, curTs) {
  let sum = 0;
  for (const h of hits) {
    const ds = Math.max(0, curStep - h.step);
    const dd = Math.max(0, (curTs - h.ts) / (86400 * 1000));
    sum += h.weight * Math.pow(ds + GAMMA_DAYS * Math.min(dd, D_MAX) + 1, -DECAY_D);
  }
  return sum > 0 ? Math.log(sum) : -Infinity;
}

function simulatePolicy(sequence, policy, K, hysteresis = HYSTERESIS_H) {
  const warmup = Math.min(25, Math.floor(sequence.length * 0.15));
  const working = new Set(), seen = new Set();
  const lastStep = new Map(), freq = new Map(), hitsMap = new Map(), belowK = new Map(), evictedAt = new Map();
  let seed = 42 + K * 131;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };

  let evalTotal = 0, evalRepeat = 0, hitsAll = 0, hitsRepeat = 0, totalEvictions = 0, churn = 0, revives = 0;
  for (let step = 0; step < sequence.length; step++) {
    const ev = sequence[step], id = ev.topicId;
    const isRepeat = seen.has(id), inWorking = working.has(id);
    if (step >= warmup) {
      evalTotal++;
      if (inWorking) hitsAll++;
      if (isRepeat) {
        evalRepeat++;
        if (inWorking) hitsRepeat++;
        else {
          revives++;
          if (evictedAt.has(id) && step - evictedAt.get(id) <= 5) churn++;
        }
      }
    }
    seen.add(id);
    lastStep.set(id, step);
    freq.set(id, (freq.get(id) || 0) + 1);
    if (!hitsMap.has(id)) hitsMap.set(id, []);
    hitsMap.get(id).push({ step, ts: ev.ts, weight: 1.0 });
    if (policy === 'actr' && isRepeat && !inWorking) hitsMap.get(id).push({ step, ts: ev.ts, weight: 0.5 });

    if (policy === 'random') {
      working.add(id);
      if (working.size > K) {
        const arr = [...working], v = arr[Math.floor(rand() * arr.length)];
        working.delete(v); evictedAt.set(v, step); if (step >= warmup) totalEvictions++;
      }
    } else if (policy === 'lru') {
      working.add(id);
      if (working.size > K) {
        let oldId = null, oldS = Infinity;
        for (const w of working) { const ls = lastStep.get(w) ?? -1; if (ls < oldS) { oldS = ls; oldId = w; } }
        working.delete(oldId); evictedAt.set(oldId, step); if (step >= warmup) totalEvictions++;
      }
    } else if (policy === 'lfu') {
      working.add(id);
      if (working.size > K) {
        let minId = null, minF = Infinity, minS = Infinity;
        for (const w of working) {
          const f = freq.get(w) || 0, ls = lastStep.get(w) ?? -1;
          if (f < minF || (f === minF && ls < minS)) { minF = f; minS = ls; minId = w; }
        }
        working.delete(minId); evictedAt.set(minId, step); if (step >= warmup) totalEvictions++;
      }
    } else if (policy === 'actr') {
      const scored = [...seen].map((tid) => ({ tid, score: computeActR(hitsMap.get(tid), step, ev.ts) }));
      scored.sort((a, b) => b.score - a.score);
      const topK = new Set(scored.slice(0, K).map((x) => x.tid));
      for (const tid of topK) { working.add(tid); belowK.set(tid, 0); }
      if (step >= warmup) {
        for (const tid of [...working]) {
          if (!topK.has(tid)) {
            const c = (belowK.get(tid) || 0) + 1;
            belowK.set(tid, c);
            if (c >= hysteresis) { working.delete(tid); belowK.set(tid, 0); evictedAt.set(tid, step); totalEvictions++; }
          }
        }
      }
    }
  }
  return {
    K,
    hitRateAll: evalTotal ? hitsAll / evalTotal : 0,
    hitRateRepeat: evalRepeat ? hitsRepeat / evalRepeat : 0,
    churnRate: totalEvictions ? churn / totalEvictions : 0,
    reviveRate: evalRepeat ? revives / evalRepeat : 0,
    totalEvictions
  };
}

async function main() {
  const env = loadEnvFile(ENV_FILE);
  const { chatTitle, messages } = parseChatExport(EXPORT_DIR);
  const counts = new Map();
  for (const m of messages) counts.set(m.sender, (counts.get(m.sender) || 0) + 1);
  const userSender = [...counts.entries()].sort((a, b) => b[1] - a[1]).find(([n]) => n !== chatTitle)[0];
  const segments = buildUserSegments(messages, userSender);

  const topicMap = await extractDryTopicsWithCache(segments, env);
  const atmosphereCount = segments.filter((s) => topicMap[String(s.segNo)]?.atmosphere_only).length;
  const topicalItems = segments
    .map((s) => ({ ...s, ...topicMap[String(s.segNo)] }))
    .filter((s) => s.topic && !s.atmosphere_only);

  const uniqueTopics = [...new Set(topicalItems.map((x) => x.topic))];
  const { model: embModel, cache: embCache } = await fetchTopicEmbeddings(uniqueTopics, env);

  const thetas = [0.65, 0.72, 0.78, 0.84];
  const Ks = [4, 8, 12, 16, 20, 24];
  const policies = ['random', 'lru', 'lfu', 'actr'];
  const sweeps = [];

  for (const theta of thetas) {
    const { topics, sequence } = clusterItems(topicalItems, embCache, theta);
    const sorted = [...topics].sort((a, b) => b.hits.length - a.hits.length);
    const cov = (n) => sorted.slice(0, n).reduce((s, t) => s + t.hits.length, 0) / Math.max(1, sequence.length);
    const zipf = fitZipf(sorted.map((t) => t.hits.length));
    const grid = {};
    for (const p of policies) grid[p] = Ks.map((K) => simulatePolicy(sequence, p, K));
    sweeps.push({ theta, topicsCount: topics.length, repeatTopics: sorted.filter((t) => t.hits.length >= 2).length, cov10: cov(10), cov20: cov(20), zipf, sorted, grid });
  }

  const primary = sweeps.find((s) => s.theta === 0.72) || sweeps[1];
  const pct = (x) => `${(x * 100).toFixed(1)}%`;

  const lines = [];
  lines.push('# TideMem（潮汐记忆）P0-v3 离线回放实测报告（去语气主题 + 氛围过滤版）');
  lines.push('');
  lines.push(`- **总会话段**：${segments.length} 段`);
  lines.push(`- **纯亲密氛围段（归入 L2 印象层，不占 L3 工作集）**：**${atmosphereCount} 段（${pct(atmosphereCount / segments.length)}）**`);
  lines.push(`- **有具体主题的会话段（进入 L3 工作集验证）**：**${topicalItems.length} 段（${pct(topicalItems.length / segments.length)}）**，共抽取出 ${uniqueTopics.length} 个干货主题短语`);
  lines.push(`- **向量模型**：\`${embModel}\``);
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 1. 阈值扫描：去黑洞后的真实话题分布');
  lines.push('');
  lines.push('| 相似度阈值 `θ_hit` | 话题总数 | 复现话题数 (≥2次) | Zipf 斜率 s | Zipf 拟合 R² | Top-10 覆盖 | Top-20 覆盖 | K=16 复现命中率 (ACT-R) |');
  lines.push('| :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |');
  for (const r of sweeps) {
    const k16 = r.grid.actr.find((x) => x.K === 16);
    const mark = r.theta === primary.theta ? ' ⭐' : '';
    lines.push(`| \`${r.theta.toFixed(2)}\`${mark} | ${r.topicsCount} | ${r.repeatTopics} | ${r.zipf.slope.toFixed(3)} | **${r.zipf.r2.toFixed(3)}** | ${pct(r.cov10)} | **${pct(r.cov20)}** | **${pct(k16.hitRateRepeat)}** |`);
  }
  lines.push('');
  lines.push(`---`);
  lines.push('');
  lines.push(`## 2. 主观察点详情（\`θ_hit = ${primary.theta.toFixed(2)}\`）`);
  lines.push('');
  lines.push('### Top-15 真实生活话题预览');
  lines.push('');
  lines.push('| 排名 | 话题 ID | 命中段数 | 占比 | 代表主题短语（按频次） |');
  lines.push('| :-: | :--- | :-: | :-: | :--- |');
  primary.sorted.slice(0, 15).forEach((t, i) => {
    const topPhrases = [...t.phrases.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([p, c]) => `${p}(${c})`).join(' / ');
    lines.push(`| ${i + 1} | \`${t.id}\` | ${t.hits.length} | ${pct(t.hits.length / topicalItems.length)} | ${topPhrases} |`);
  });
  lines.push('');
  lines.push('### 四种工作集策略命中率对比 H(K)');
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

  const outPath = path.join(PROJECT_ROOT, 'reports', 'p0-v3-report.md');
  fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
  console.log(`[TideMem P0-v3] Saved report to ${outPath}`);
  console.log(`  Atmosphere-only: ${atmosphereCount}/${segments.length} (${pct(atmosphereCount / segments.length)}), Topical: ${topicalItems.length}`);
  for (const r of sweeps) {
    const k16 = r.grid.actr.find((x) => x.K === 16);
    console.log(`  theta=${r.theta.toFixed(2)}: topics=${r.topicsCount}, Zipf R2=${r.zipf.r2.toFixed(3)}, Top20=${pct(r.cov20)}, K16 ACT-R=${pct(k16.hitRateRepeat)}`);
  }
}

main().catch((err) => {
  console.error('[TideMem P0-v3] Error:', err.message);
  process.exit(1);
});
