/**
 * 回填脚本：给现有回放 DB 的 topics 补 founding_seq / founding_text，
 * 给 topic_hits 补 emotion_score（用该 hit 对应的 user 消息文本评分）。
 *
 * founding 回填原理：topics.title 就是建话题时的 dryTopic 前 40 字（截断），
 * 而 topic_hits 里 source='user' 且 turn_no 等于话题创建时刻的第一条 hit，
 * 其对应消息文本就是 founding 原话的完整版。因此：
 *   - founding_seq = 该话题最早一条 user hit 的 turn_no
 *   - founding_text = 该 turn 对应的完整 user 消息文本（截 200 字）
 *
 * emotion_score 回填：topic_hits 每行本身不存消息文本，但 (topic_id, turn_no)
 * 可映射到 user 消息 → 对该消息文本跑 scoreEmotion。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { TideMemStore } = await import('../src/store.mjs');
const { scoreEmotion } = await import('../src/topics.mjs');

const DB_PATH = path.resolve(ROOT, 'data/replay-1797490423938.db');

// user 消息序号 → 文本
const lines = fs.readFileSync(path.resolve(ROOT, 'data/benchmark-import/chat_history.jsonl'), 'utf8')
  .trim().split('\n').map(JSON.parse);
const userMsgs = lines.filter(r => r.role === 'user');
const turnText = new Map(userMsgs.map((r, i) => [i + 1, r.content]));

const store = new TideMemStore(DB_PATH);
const db = store.db;

// ---- 1. founding 回填 ----
const topics = db.prepare("SELECT id, title, founding_seq FROM topics WHERE founding_seq IS NULL").all();
console.log(`待回填 founding 的话题: ${topics.length}`);

const updFound = db.prepare('UPDATE topics SET founding_seq = ?, founding_text = ? WHERE id = ?');
// 每个话题最早一条 user hit 的 turn_no
const firstHitStmt = db.prepare(
  "SELECT turn_no FROM topic_hits WHERE topic_id = ? AND source = 'user' ORDER BY turn_no ASC LIMIT 1"
);

let filled = 0, fallback = 0;
for (const t of topics) {
  const firstHit = firstHitStmt.get(t.id);
  if (firstHit) {
    const text = turnText.get(firstHit.turn_no) || t.title;
    updFound.run(firstHit.turn_no, String(text).slice(0, 200), t.id);
    filled++;
  } else {
    // 没有 user hit 的话题（例如 link-only），用 title 兜底
    updFound.run(0, t.title, t.id);
    fallback++;
  }
}
console.log(`founding 回填完成：命中首条 hit ${filled}，title 兜底 ${fallback}`);

// ---- 2. emotion_score 回填 ----
const hits = db.prepare("SELECT topic_id, turn_no, source, emotion_score FROM topic_hits WHERE emotion_score IS NULL OR emotion_score = 0").all();
console.log(`待评分 hits: ${hits.length}`);

const updEmo = db.prepare('UPDATE topic_hits SET emotion_score = ? WHERE topic_id = ? AND turn_no = ? AND source = ?');
let emoFilled = 0;
const dist = { 0: 0, 0.5: 0, 1: 0 };
for (const h of hits) {
  const text = turnText.get(h.turn_no);
  if (!text) continue;
  const emo = scoreEmotion(text);
  dist[emo]++;
  updEmo.run(emo, h.topic_id, h.turn_no, h.source);
  emoFilled++;
}
console.log(`emotion_score 回填完成：${emoFilled} 条，分布:`, JSON.stringify(dist));

// ---- 3. 验证 ----
const sample = db.prepare("SELECT id, founding_seq, substr(founding_text,1,30) ft FROM topics WHERE founding_seq > 0 LIMIT 5").all();
console.log('founding 样例:');
for (const s of sample) console.log(' ', s.founding_seq, s.ft);

const emoAgg = db.prepare('SELECT emotion_score, COUNT(*) c FROM topic_hits GROUP BY emotion_score').all();
console.log('emotion_score 全库分布:', JSON.stringify(emoAgg));

store.close();
