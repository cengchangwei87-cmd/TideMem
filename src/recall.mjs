/**
 * TideMem 极简冷区只读查询（Recall）
 *
 * 定位：平时不触发（日常聊天靠常驻周信 + 印象 + 工作集秒回），
 * 仅在用户主动翻旧账（如“你还记得去年冬天……”）时按需调用。
 *
 * 查询范围（严格只读，不修改激活值、不复活冷区、不写审计）：
 *  1. 冷区周信（weekly_letters where tier = 'cold'）
 *  2. 冷区话题（topics where tier = 'cold'，可选叠加向量相似度）
 *  3. 纪念盒（keepsakes，命中后完整保留原话）
 */

import { cosineSimilarity, normalizeVector, unpackVector } from './topics.mjs';

const SPLIT_RE = /[\s,，。！？?!、；;：:"'“”‘’()（）[\]【】《》\-_/]+/;
const CJK_RE = /[\u4e00-\u9fff]{2,}/g;

function extractQueryFeatures(query) {
  const clean = String(query || '').trim().toLowerCase();
  if (!clean) return { clean: '', tokens: [], bigrams: [] };

  const tokens = [...new Set(
    clean.split(SPLIT_RE).map((t) => t.trim()).filter((t) => t.length >= 2)
  )];

  const bigramSet = new Set();
  const cjkRuns = clean.match(CJK_RE) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      bigramSet.add(run.slice(i, i + 2));
    }
  }

  return { clean, tokens, bigrams: [...bigramSet] };
}

function scoreTextMatch(haystack, features) {
  const text = String(haystack || '').toLowerCase();
  if (!text || !features.clean) return 0;

  let score = 0;
  if (features.clean.length >= 2 && text.includes(features.clean)) {
    score += 5;
  }

  for (const tok of features.tokens) {
    if (text.includes(tok)) score += 2;
  }

  if (features.bigrams.length > 0) {
    let matchedBigrams = 0;
    for (const bg of features.bigrams) {
      if (text.includes(bg)) matchedBigrams += 1;
    }
    if (matchedBigrams > 0) {
      score += Math.min(3, (matchedBigrams / features.bigrams.length) * 3);
    }
  }

  return score;
}

function buildSnippet(text, features, maxLen = 220) {
  const raw = String(text || '').trim();
  if (raw.length <= maxLen) return raw;

  const lower = raw.toLowerCase();
  let hitIdx = -1;
  for (const needle of [features.clean, ...features.tokens, ...features.bigrams]) {
    if (!needle) continue;
    const idx = lower.indexOf(needle);
    if (idx >= 0) {
      hitIdx = idx;
      break;
    }
  }

  if (hitIdx < 0) return `${raw.slice(0, maxLen).trim()}……`;

  const start = Math.max(0, hitIdx - Math.floor(maxLen / 3));
  const end = Math.min(raw.length, start + maxLen);
  const prefix = start > 0 ? '……' : '';
  const suffix = end < raw.length ? '……' : '';
  return `${prefix}${raw.slice(start, end).trim()}${suffix}`;
}

/**
 * 极简冷区只读查询（冷区周信 + 冷区话题 + 纪念盒）
 */
export function recallMemory(store, query, {
  scope = 'general',
  vector = null,
  maxLetters = 2,
  maxTopics = 3,
  maxKeepsakes = 3,
  maxChars = 1600,
  minVectorSim = 0.55
} = {}) {
  const features = extractQueryFeatures(query);
  const normVec = vector && vector.length > 0 ? normalizeVector(vector) : null;

  if (!features.clean && !normVec) {
    return {
      query: '',
      letters: [],
      topics: [],
      keepsakes: [],
      totalHits: 0,
      rendered: ''
    };
  }

  // 1. 查冷区周信
  const coldLetters = store.listWeeklyLetters(scope, 'cold');
  const letters = coldLetters
    .map((letter) => {
      const score =
        scoreTextMatch(letter.week_label, features) * 1.2 +
        scoreTextMatch(letter.letter_text, features) +
        scoreTextMatch(letter.her_words, features) * 1.3;
      return {
        letter,
        score,
        snippet: buildSnippet(letter.letter_text, features, 220)
      };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.letter.created_at - a.letter.created_at)
    .slice(0, maxLetters);

  // 2. 查冷区话题（文本匹配 + 可选向量相似度）
  const coldTopics = store.listTopics(scope, 'cold');
  const topics = coldTopics
    .map((topic) => {
      let score =
        scoreTextMatch(topic.title, features) * 1.5 +
        scoreTextMatch(topic.card, features) +
        scoreTextMatch(topic.value_evidence, features);
      let sim = 0;
      if (normVec && topic.centroid && topic.centroid.byteLength > 0) {
        sim = cosineSimilarity(normVec, unpackVector(topic.centroid));
        if (sim >= minVectorSim) score += sim * 4;
      }
      return { topic, score, sim };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.topic.updated_at - a.topic.updated_at)
    .slice(0, maxTopics);

  // 3. 查纪念盒（原话完整保留）
  const allKeepsakes = store.listKeepsakes(scope);
  const keepsakes = allKeepsakes
    .map((keepsake) => {
      const score =
        scoreTextMatch(keepsake.title, features) * 1.5 +
        scoreTextMatch(keepsake.quotes, features) * 1.3 +
        scoreTextMatch(keepsake.her_feeling, features);
      return { keepsake, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.keepsake.occurred_at - a.keepsake.occurred_at)
    .slice(0, maxKeepsakes);

  const totalHits = letters.length + topics.length + keepsakes.length;
  if (totalHits === 0) {
    return {
      query: features.clean,
      letters: [],
      topics: [],
      keepsakes: [],
      totalHits: 0,
      rendered: ''
    };
  }

  // 按预算拼装只读回忆片段（优先纪念盒原话 -> 冷区周信温度 -> 冷区话题）
  const lines = [];
  let usedChars = 0;

  const pushLine = (line) => {
    if (lines.length > 0 && usedChars + line.length > maxChars) return false;
    lines.push(line);
    usedChars += line.length;
    return true;
  };

  for (const { keepsake } of keepsakes) {
    const feeling = keepsake.her_feeling ? `｜感受：${keepsake.her_feeling}` : '';
    pushLine(`- [纪念盒·${keepsake.title}] “${keepsake.quotes}”${feeling}`);
  }
  for (const { letter, snippet } of letters) {
    const herPart = letter.her_words ? `｜当时的话：${letter.her_words.slice(0, 120)}` : '';
    pushLine(`- [旧周信·${letter.week_label}] ${snippet}${herPart}`);
  }
  for (const { topic } of topics) {
    const badge = topic.value_class === 'important' ? '★' : '';
    pushLine(`- [冷区话题·${badge}${topic.title}] ${topic.card}`);
  }

  return {
    query: features.clean,
    letters,
    topics,
    keepsakes,
    totalHits,
    rendered: lines.length > 0 ? `[按需翻找的旧回忆 · 只读]\n${lines.join('\n')}` : ''
  };
}
