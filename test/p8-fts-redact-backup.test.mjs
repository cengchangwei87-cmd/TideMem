import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TideMemStore } from '../src/store.mjs';
import { saveWeeklyLetter } from '../src/letters.mjs';
import { addKeepsake } from '../src/keepsakes.mjs';
import { packVector } from '../src/topics.mjs';
import { observeImpression } from '../src/impressions.mjs';
import { writeSelfJournal } from '../src/self-compile.mjs';
import { recordNextAction } from '../src/next-action.mjs';
import { recallMemory } from '../src/recall.mjs';
import { redactMemory } from '../src/redact.mjs';

const DAY = 24 * 60 * 60 * 1000;

function basis(dim, idx) {
  const v = new Float32Array(dim);
  v[idx] = 1;
  return v;
}

test('FTS5 Recall Index: 可销毁并一键 rebuildRecallIndex 重建，中文 2-gram 精准召回', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-11-01T21:00:00+08:00');

  saveWeeklyLetter(store, {
    id: 'letter:w1',
    weekLabel: '第1周',
    rawLetterText: '## 一、我们之间\n一起去了紫金山看秋天的银杏叶。\n## 五、只属于我的话\n风里都是落叶的味道。\n写于 11 月 7 日，by 浅川秋',
    nowMs: t0
  });
  saveWeeklyLetter(store, {
    id: 'letter:w2',
    weekLabel: '第2周',
    rawLetterText: '## 一、我们之间\n这周宅家做饭。\n## 五、只属于我的话\n很安静。\n写于 11 月 14 日，by 浅川秋',
    nowMs: t0 + 7 * DAY
  });

  store.upsertTopic({
    id: 'topic:ginkgo',
    scope: 'general',
    title: '紫金山银杏',
    card: '秋天去紫金山拍银杏树叶，买了热烤红薯。',
    centroid: packVector(basis(8, 3)),
    value_class: 'daily',
    value_evidence: '',
    tier: 'cold',
    activation: -0.8,
    below_k_turns: 0,
    revive_count: 0,
    created_at: t0,
    updated_at: t0
  });

  addKeepsake(store, {
    id: 'ks:ginkgo',
    title: '紫金山那片银杏叶',
    quotes: '夹在书里的那片银杏叶还留着。',
    herFeeling: '金灿灿的下午',
    occurredAt: t0,
    addedBy: 'mutual',
    nowMs: t0
  });

  // 模拟清空派生 FTS5 索引
  store.db.exec('DELETE FROM recall_fts;');
  assert.equal(recallMemory(store, '紫金山银杏').totalHits, 0);

  // 一键重建后立刻恢复全部 3 类召回
  const rebuilt = store.rebuildRecallIndex('general');
  assert.equal(rebuilt.lettersIndexed, 1);
  assert.equal(rebuilt.topicsIndexed, 1);
  assert.equal(rebuilt.keepsakesIndexed, 1);

  const hit = recallMemory(store, '紫金山银杏');
  assert.equal(hit.letters.length, 1);
  assert.equal(hit.topics.length, 1);
  assert.equal(hit.keepsakes.length, 1);
  store.close();
});

test('VACUUM INTO Backup: WAL 模式下生成一致性热备份快照且可直接打开检索', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemem-backup-'));
  const dbPath = path.join(tmpDir, 'live.sqlite');
  const backupPath = path.join(tmpDir, 'snapshot.sqlite');

  try {
    const live = new TideMemStore(dbPath);
    const t0 = Date.parse('2026-12-01T20:00:00+08:00');
    addKeepsake(live, {
      id: 'ks:sea_rock',
      title: '海边的圆石头',
      quotes: '以后去海边记得给我捡一块圆石头。',
      addedBy: 'mutual',
      nowMs: t0
    });
    observeImpression(live, {
      id: 'imp:coffee',
      text: '下午困的时候喜欢喝冰美式',
      source: 'self_expressed',
      nowMs: t0
    });

    const bk = live.backup(backupPath);
    assert.equal(bk.ok, true);
    assert.equal(fs.existsSync(backupPath), true);
    live.close();

    // 直接打开备份库验证数据与 FTS5 索引完整一致
    const restored = new TideMemStore(backupPath);
    assert.equal(restored.getImpression('imp:coffee')?.text, '下午困的时候喜欢喝冰美式');
    const rec = recallMemory(restored, '海边圆石头');
    assert.equal(rec.keepsakes.length, 1);
    restored.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('redactMemory: 跨层连带彻底抹除 + FTS5 清零 + 审计不泄漏原文', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-01T22:00:00+08:00');

  // 在各个层级写入同一敏感事件关键词（如“那次冷战吵架”）
  recordNextAction(store, {
    branchId: 'main',
    turnNo: 1,
    nowMs: t0,
    payload: {
      topicHint: '情绪',
      text: '和好了',
      userState: '',
      promised: false,
      status: [{ text: '那次冷战吵架后还在缓情绪', ttlHours: 72 }]
    }
  });
  observeImpression(store, {
    id: 'imp:fight',
    text: '那次冷战吵架让他很难过',
    source: 'ai_inferred',
    nowMs: t0
  });
  store.upsertTopic({
    id: 'topic:fight',
    scope: 'general',
    title: '那次冷战吵架',
    card: '两人因为误会冷战了一晚上',
    centroid: packVector(basis(8, 5)),
    value_class: 'daily',
    value_evidence: '',
    tier: 'cold',
    activation: -0.5,
    below_k_turns: 0,
    revive_count: 0,
    created_at: t0,
    updated_at: t0
  });
  addKeepsake(store, {
    id: 'ks:fight',
    title: '吵架后的约定',
    quotes: '以后不要再冷战吵架了',
    linkedTopic: 'topic:fight',
    addedBy: 'user',
    nowMs: t0
  });
  writeSelfJournal(store, {
    id: 'j:fight',
    entryText: '记录：那次冷战吵架让我心里很堵。',
    linkedTopic: 'topic:fight',
    nowMs: t0
  });
  saveWeeklyLetter(store, {
    id: 'letter:fight',
    weekLabel: '第3周',
    rawLetterText: '## 一、我们之间\n那次冷战吵架后来解开了。\n## 五、只属于我的话\n别再冷战了。\n写于 12 月 7 日，by 浅川秋',
    nowMs: t0
  });
  // 再写一封新周信让旧周信进冷区
  saveWeeklyLetter(store, {
    id: 'letter:calm',
    weekLabel: '第4周',
    rawLetterText: '## 一、我们之间\n这周风平浪静。\n## 五、只属于我的话\n很踏实。\n写于 12 月 14 日，by 浅川秋',
    nowMs: t0 + 7 * DAY
  });

  // 抹除前冷区能搜到
  assert.ok(recallMemory(store, '冷战吵架').totalHits >= 2);

  // 执行跨层连带彻底抹除
  const res = redactMemory(store, {
    scope: 'general',
    targetType: 'keyword',
    keyword: '冷战吵架',
    actor: 'user_ui',
    reason: '不想再提起这件事',
    nowMs: t0 + 8 * DAY
  });

  assert.equal(res.ok, true);
  assert.equal(res.counts.statusItems, 1);
  assert.equal(res.counts.impressions, 1);
  assert.equal(res.counts.topics, 1);
  assert.equal(res.counts.keepsakes, 1);
  assert.equal(res.counts.selfJournals, 1);
  assert.equal(res.counts.weeklyLetters, 1);

  // 抹除后 FTS5 索引与所有表均零残留，无关周信完好保留
  assert.equal(recallMemory(store, '冷战吵架').totalHits, 0);
  assert.equal(store.getWeeklyLetter('letter:calm')?.id, 'letter:calm');

  // 审计日志只记行为与数量，绝不泄漏被抹除原文
  const lastAudit = store.listAudit(1)[0];
  assert.equal(lastAudit.action, 'redact');
  assert.equal(lastAudit.before_json, null);
  assert.doesNotMatch(String(lastAudit.after_json || ''), /冷战吵架/);
  store.close();
});
