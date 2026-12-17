/**
 * TideMem 极简冷区只读查询（Recall · SQLite FTS5 + CJK Bigram 引擎）
 *
 * 定位：平时不触发（日常聊天靠常驻周信 + 印象 + 工作集秒回），
 * 仅在用户主动翻旧账（如“你还记得去年冬天……”）时按需调用。
 *
 * 架构借鉴 meru-mind：
 *  - 利用 Node 22+ 内置 node:sqlite FTS5 + 中文 2-gram 派生索引做 O(log N) 候选召回
 *  - 严格只读，不修改激活值、不复活冷区、不写审计
 *  - 查询范围：冷区周信（tier='cold'）+ 冷区话题（tier='cold'，可选叠加向量相似度）+ 纪念盒（原话不改写）
 */

import { tokenizeForFts } from './store.mjs';
import { cosineSimilarity, normalizeVector, unpackVector } from './topics.mjs';

const SPLIT_RE = /[\s,，。！？?!、；;：:"'“”‘’()（）[\]【】《》\-_/]+/;
const CJK_RE = /[\u4e00-\u9fff]{2,}/g;

// 中文高频虚词/代词/助词：单独出现不构成记忆信号，过滤后避免“今天吃什么”这类
// 日常短语把冷区旧话题硬塞进 dynamicContext。
const STOPWORDS = new Set([
  '我们', '你们', '他们', '她们', '自己', '什么', '怎么', '为什么', '这个', '那个',
  '现在', '今天', '明天', '昨天', '然后', '但是', '所以', '可以', '觉得', '知道',
  '一下', '有点', '还是', '就是', '已经', '可能', '应该', '不会', '没有', '一下',
  '你好', '谢谢', '好吧', '好的', '随便', '再说', '等等', '之类', '好像', '反正',
  '今天吃什么', '在吗', '干嘛', '怎么说', '什么意思', '你呢', '我呢', '再说吧'
]);

function extractQueryFeatures(query) {
  const clean = String(query || '').trim().toLowerCase();
  if (!clean) return { clean: '', tokens: [], bigrams: [], ftsQuery: '', signalTokens: [] };

  const tokensAll = [...new Set(
    clean.split(SPLIT_RE).map((t) => t.trim()).filter((t) => t.length >= 2)
  )];
  // 剔除停用词后的“信号词元”——全部是虚词时 signalTokens 为空，后续召回应放弃
  const tokens = tokensAll.filter((t) => !STOPWORDS.has(t));

  const bigramSet = new Set();
  const cjkRuns = clean.match(CJK_RE) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      bigramSet.add(run.slice(i, i + 2));
    }
  }

  // 构建安全的 FTS5 OR 查询串（转义双引号，最多取 24 个去重词元）
  const ftsTerms = [...new Set(tokenizeForFts(clean).split(/\s+/).filter(Boolean))].slice(0, 24);
  const ftsQuery = ftsTerms
    .map((t) => `"${t.replace(/"/g, '""')}"`)
    .join(' OR ');

  return { clean, tokens, bigrams: [...bigramSet], ftsQuery, signalTokens: tokens };
}

function scoreTextMatch(haystack, features) {
  const text = String(haystack || '').toLowerCase();
  if (!text || !features.clean) return 0;

  let score = 0;
  if (features.clean.length >= 2 && text.includes(features.clean)) {
    score += 5;
  }

  // 使用过滤了停用词的信号词元打分（原 tokens 含停用词，会误放行"今天吃什么"这类）
  for (const tok of features.signalTokens) {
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
 * 极简冷区只读查询（SQLite FTS5 CJK Bigram 候选召回 + 精排 + 可选向量加分）
 */
export function recallMemory(store, query, {
  scope = 'general',
  vector = null,
  maxLetters = 2,
  maxTopics = 3,
  maxKeepsakes = 3,
  maxArchives = 3,
  maxChars = 1600,
  minVectorSim = 0.55,
  // 精排最低文本分：低于此值的结果不放行（防止虚词短句触发无关回忆）
  minTextScore = 1.0
} = {}) {
  const features = extractQueryFeatures(query);
  const normVec = vector && vector.length > 0 ? normalizeVector(vector) : null;

  // 信号词元为空（全是停用词）且没有向量 → 不触发 recall，避免"今天吃什么"这类日常噪声
  if (features.signalTokens.length === 0 && !normVec) {    return {
      query: features.clean,
      letters: [],
      topics: [],
      keepsakes: [],
      archives: [],
      totalHits: 0,
      rendered: ''
    };
  }

  if (!features.clean && !normVec) {
    return {
      query: '',
      letters: [],
      topics: [],
      keepsakes: [],
      archives: [],
      totalHits: 0,
      rendered: ''
    };
  }

  // 1. 通过派生 FTS5 索引做 O(log N) 候选召回
  const ftsHits = features.ftsQuery ? store.searchRecallFts(scope, features.ftsQuery, 40) : [];
  const letterMap = new Map();
  const topicMap = new Map();
  const keepsakeMap = new Map();
  const archiveMap = new Map();

  for (const hit of ftsHits) {
    const bm25Bonus = Math.max(0.2, 2.0 / (1 + Math.abs(Number(hit.rank) || 0)));
    if (hit.kind === 'weekly_letter') {
      const row = store.getWeeklyLetter(hit.target_id);
      if (row && row.tier === 'cold' && row.scope === scope) {
        letterMap.set(row.id, { row, bm25Bonus });
      }
    } else if (hit.kind === 'topic') {
      const row = store.getTopic(hit.target_id);
      if (row && row.tier === 'cold' && row.scope === scope) {
        topicMap.set(row.id, { row, bm25Bonus });
      }
    } else if (hit.kind === 'keepsake') {
      const row = store.getKeepsake(hit.target_id);
      if (row && row.scope === scope) {
        keepsakeMap.set(row.id, { row, bm25Bonus });
      }
    } else if (hit.kind === 'quote_archive') {
      const row = store.getQuoteArchive(hit.target_id);
      if (row && row.scope === scope) {
        archiveMap.set(row.id, { row, bm25Bonus });
      }
    }
  }

  // 若外部传入了向量，把冷区话题纳入向量召回候选
  if (normVec) {
    for (const row of store.listTopics(scope, 'cold')) {
      if (!topicMap.has(row.id)) {
        topicMap.set(row.id, { row, bm25Bonus: 0 });
      }
    }
  }

  // 2. 精排冷区周信
  const letters = [...letterMap.values()]
    .map(({ row: letter, bm25Bonus }) => {
      const score =
        bm25Bonus +
        scoreTextMatch(letter.week_label, features) * 1.2 +
        scoreTextMatch(letter.letter_text, features) +
        scoreTextMatch(letter.her_words, features) * 1.3;
      return {
        letter,
        score,
        snippet: buildSnippet(letter.letter_text, features, 220)
      };
    })
    .filter((x) => x.score >= minTextScore)
    .sort((a, b) => b.score - a.score || b.letter.created_at - a.letter.created_at)
    .slice(0, maxLetters);

  // 3. 精排冷区话题（FTS5 BM25 + 文本覆盖 + 可选向量相似度）
  const topics = [...topicMap.values()]
    .map(({ row: topic, bm25Bonus }) => {
      let score =
        bm25Bonus +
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
    .filter((x) => x.score >= minTextScore)
    .sort((a, b) => b.score - a.score || b.topic.updated_at - a.topic.updated_at)
    .slice(0, maxTopics);

  // 4. 精排纪念盒（原话完整保留）
  const keepsakes = [...keepsakeMap.values()]
    .map(({ row: keepsake, bm25Bonus }) => {
      const score =
        bm25Bonus +
        scoreTextMatch(keepsake.title, features) * 1.5 +
        scoreTextMatch(keepsake.quotes, features) * 1.3 +
        scoreTextMatch(keepsake.her_feeling, features);
      return { keepsake, score };
    })
    .filter((x) => x.score >= minTextScore)
    .sort((a, b) => b.score - a.score || b.keepsake.occurred_at - a.keepsake.occurred_at)
    .slice(0, maxKeepsakes);

  // 5. 精排历史原话精华档案
  const archives = [...archiveMap.values()]
    .map(({ row: archive, bm25Bonus }) => {
      const score =
        bm25Bonus +
        scoreTextMatch(archive.title, features) * 1.5 +
        scoreTextMatch(archive.quotes, features) * 1.3 +
        scoreTextMatch(archive.her_feeling, features);
      return { archive, score };
    })
    .filter((x) => x.score >= minTextScore)
    .sort((a, b) => b.score - a.score || b.archive.occurred_at - a.archive.occurred_at)
    .slice(0, maxArchives);

  const totalHits = letters.length + topics.length + keepsakes.length + archives.length;
  if (totalHits === 0) {
    return {
      query: features.clean,
      letters: [],
      topics: [],
      keepsakes: [],
      archives: [],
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
  for (const { archive } of archives) {
    const feeling = archive.her_feeling ? `｜感受：${archive.her_feeling}` : '';
    pushLine(`- [历史精华·${archive.title}] “${archive.quotes}”${feeling}`);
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
    archives,
    totalHits,
    rendered: lines.length > 0 ? `[按需翻找的旧回忆 · 只读]\n${lines.join('\n')}` : ''
  };
}
