#!/usr/bin/env node
/**
 * 导出 P0-v3 聚类后的完全脱敏时序数据
 * 仅含相对时间戳 ts（从 0 开始，单位 ms）与匿名 topicId（t1, t2, ...）
 * 不包含任何原始聊天文本、话题名称、发送者或绝对日期。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const EXPORT_DIR = 'C:\\Users\\35536\\Desktop\\记忆系统\\ChatExport_2026-12-12';
const TOPICS_CACHE = path.join(PROJECT_ROOT, 'reports', 'p0-v3-topics-cache.json');
const EMB_CACHE = path.join(PROJECT_ROOT, 'reports', 'p0-v3-topic-emb-cache.json');
const OUT_DIR = 'D:\\浅川秋归档';

const SEG_GAP_MIN = 15;
const SEG_MAX_TURNS = 12;
const SEG_MAX_CHARS = 1200;
const BURST_WINDOW_MS = 90 * 1000;
const ETA = 0.1;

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

function parseSegments() {
  const files = fs
    .readdirSync(EXPORT_DIR)
    .filter((f) => /^messages\d*\.html$/i.test(f))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] || 1) - Number(b.match(/\d+/)?.[0] || 1))
    .map((f) => path.join(EXPORT_DIR, f));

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

  const counts = new Map();
  for (const m of messages) counts.set(m.sender, (counts.get(m.sender) || 0) + 1);
  const userSender = [...counts.entries()].sort((a, b) => b[1] - a[1]).find(([n]) => n !== chatTitle)[0];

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

function cosine(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
}

function updateCentroid(c, v) {
  const next = new Float32Array(c.length);
  let n2 = 0;
  for (let i = 0; i < c.length; i++) {
    const x = (1 - ETA) * c[i] + ETA * v[i];
    next[i] = x;
    n2 += x * x;
  }
  const n = Math.sqrt(n2) || 1;
  for (let i = 0; i < next.length; i++) next[i] /= n;
  return next;
}

function exportForTheta(items, embCache, theta, outFile) {
  const topics = [];
  const rawSeq = [];

  for (const item of items) {
    const vec = Float32Array.from(embCache[item.topic]);
    let bestIdx = -1, bestSim = -1;
    for (let i = 0; i < topics.length; i++) {
      const s = cosine(vec, topics[i].centroid);
      if (s > bestSim) { bestSim = s; bestIdx = i; }
    }
    if (bestIdx >= 0 && bestSim >= theta) {
      topics[bestIdx].centroid = updateCentroid(topics[bestIdx].centroid, vec);
      rawSeq.push({ topicId: topics[bestIdx].id, ts: item.startTs });
    } else {
      const id = `t${topics.length + 1}`;
      topics.push({ id, centroid: vec });
      rawSeq.push({ topicId: id, ts: item.startTs });
    }
  }

  // Convert absolute timestamps to relative ms starting at 0
  const baseTs = rawSeq.length ? rawSeq[0].ts : 0;
  const anon = rawSeq.map((ev) => ({
    topicId: ev.topicId,
    ts: Math.max(0, ev.ts - baseTs)
  }));

  fs.writeFileSync(outFile, JSON.stringify(anon, null, 2), 'utf8');
  console.log(`Exported ${outFile}: ${anon.length} events, ${topics.length} unique topics, span=${((anon[anon.length - 1]?.ts || 0) / 86400000).toFixed(1)}d`);
  return anon;
}

const segments = parseSegments();
const topicMap = JSON.parse(fs.readFileSync(TOPICS_CACHE, 'utf8'));
const embCache = JSON.parse(fs.readFileSync(EMB_CACHE, 'utf8'));
const topicalItems = segments
  .map((s) => ({ ...s, ...topicMap[String(s.segNo)] }))
  .filter((s) => s.topic && !s.atmosphere_only && embCache[s.topic]);

const seq65 = exportForTheta(topicalItems, embCache, 0.65, path.join(OUT_DIR, 'tidemem-p0v3-sequence-theta065.json'));
const seq72 = exportForTheta(topicalItems, embCache, 0.72, path.join(OUT_DIR, 'tidemem-p0v3-sequence-theta072.json'));
console.log('Preview (theta=0.65, first 8):', JSON.stringify(seq65.slice(0, 8)));
