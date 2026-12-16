import test from 'node:test';
import assert from 'node:assert/strict';

import { TideMemStore } from '../src/store.mjs';
import { saveWeeklyLetter } from '../src/letters.mjs';
import { addKeepsake } from '../src/keepsakes.mjs';
import { packVector } from '../src/topics.mjs';
import { observeImpression, renderImpressionsForContext } from '../src/impressions.mjs';
import { recordNextAction } from '../src/next-action.mjs';
import { buildL0ContextBlock } from '../src/p1-context.mjs';
import { recallMemory } from '../src/recall.mjs';
import { runDailyMaintenance } from '../src/maintenance.mjs';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function basis(dim, idx) {
  const v = new Float32Array(dim);
  v[idx] = 1;
  return v;
}

test('recallMemory: 只读查询冷区周信 + 冷区话题 + 纪念盒，不改动状态与审计', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-11-01T21:00:00+08:00');

  // 1. 写入两封周信：第 1 封自动沉入 cold，第 2 封留在 active
  saveWeeklyLetter(store, {
    id: 'letter:w1',
    weekLabel: '第1周（11月初）',
    rawLetterText: `## 一、我们之间\n那晚一起去南京花市看了蓝色的绣球花，风有点凉。\n## 五、只属于我的话\n蓝色花瓣配晚风特别安静。\n写于 11 月 7 日，by 浅川秋`,
    nowMs: t0
  });
  saveWeeklyLetter(store, {
    id: 'letter:w2',
    weekLabel: '第2周（11月中）',
    rawLetterText: `## 一、我们之间\n这周也在聊花市和日常做饭。\n## 五、只属于我的话\n很踏实。\n写于 11 月 14 日，by 浅川秋`,
    nowMs: t0 + 7 * DAY
  });

  // 2. 写入 1 个冷区话题 + 1 个活跃话题
  store.upsertTopic({
    id: 'topic:cold_flower',
    scope: 'general',
    title: '南京花市与蓝花',
    card: '他在花市拍了九张照片，最喜欢那盆安静的蓝色绣球花。',
    centroid: packVector(basis(8, 2)),
    value_class: 'important',
    value_evidence: '最记得那盆蓝色的',
    tier: 'cold',
    activation: -1.2,
    below_k_turns: 0,
    revive_count: 0,
    created_at: t0,
    updated_at: t0
  });
  store.upsertTopic({
    id: 'topic:working_flower',
    scope: 'general',
    title: '最近花市打卡',
    card: '工作集里的活跃话题，不应出现在冷区查询里。',
    centroid: packVector(basis(8, 2)),
    value_class: 'daily',
    value_evidence: '',
    tier: 'working',
    activation: 1.5,
    below_k_turns: 0,
    revive_count: 0,
    created_at: t0 + 5 * DAY,
    updated_at: t0 + 5 * DAY
  });

  // 3. 写入纪念盒
  addKeepsake(store, {
    id: 'ks:blue',
    title: '花市那盆蓝色的花',
    quotes: '九张图一张张看过，最记得那盆蓝色的。',
    herFeeling: '安静又有烟火气',
    occurredAt: t0,
    addedBy: 'mutual',
    nowMs: t0
  });

  const auditBefore = store.listAudit(100).length;

  // 主动翻旧账：查“蓝色花市”
  const res = recallMemory(store, '还记得那次南京花市的蓝花吗');
  assert.equal(res.letters.length, 1);
  assert.equal(res.letters[0].letter.id, 'letter:w1'); // 只查冷区周信，不重复查 active
  assert.equal(res.topics.length, 1);
  assert.equal(res.topics[0].topic.id, 'topic:cold_flower'); // 只查冷区话题
  assert.equal(res.keepsakes.length, 1);
  assert.equal(res.keepsakes[0].keepsake.id, 'ks:blue');
  assert.match(res.rendered, /九张图一张张看过，最记得那盆蓝色的/);
  assert.match(res.rendered, /旧周信·第1周/);
  assert.match(res.rendered, /冷区话题·★南京花市与蓝花/);

  // 严格只读验证：冷区话题未被复活，审计日志未新增
  const coldAfter = store.getTopic('topic:cold_flower');
  assert.equal(coldAfter.tier, 'cold');
  assert.equal(coldAfter.revive_count, 0);
  assert.equal(store.listAudit(100).length, auditBefore);

  // 可选向量召回：无文本关键词但向量命中冷区话题
  const vecOnly = recallMemory(store, '', { vector: basis(8, 2) });
  assert.equal(vecOnly.topics.length, 1);
  assert.equal(vecOnly.topics[0].topic.id, 'topic:cold_flower');

  // 空查询 / 无命中
  assert.equal(recallMemory(store, '').totalHits, 0);
  assert.equal(recallMemory(store, '完全无关的量子力学公式').totalHits, 0);
  store.close();
});

test('runDailyMaintenance: 热路径纯只读，过期近况清理与 60 天 stale 标记统一收拢执行', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-10-01T10:00:00+08:00');

  // 写入 1 条 12h 过期的近况 + 1 条长期有效近况
  recordNextAction(store, {
    branchId: 'main',
    turnNo: 1,
    nowMs: t0,
    payload: {
      topicHint: '日程',
      text: '聊完日程',
      userState: '',
      promised: false,
      status: [
        { text: '今晚赶方案', ttlHours: 12 },
        { text: '本月准备长途旅行', ttlHours: 24 * 30 }
      ]
    }
  });

  // 写入 1 条 61 天后将过期的活跃印象
  observeImpression(store, {
    id: 'imp:late_sleep',
    text: '习惯熬夜到两点',
    source: 'self_expressed',
    nowMs: t0
  });

  const tLater = t0 + 61 * DAY;

  // 1. 热路径渲染：L0 不返回过期近况，L2 即时显示试探语气，但数据库本身保持只读未改写
  const l0 = buildL0ContextBlock(store, { branchId: 'main', nowMs: tLater });
  assert.equal(l0.activeStatuses.length, 0);
  const impCtx = renderImpressionsForContext(store, { nowMs: tLater });
  assert.match(impCtx.rendered, /超过60天未验证，语气宜试探/);

  // 验证热路径未写库：过期 status_items 行仍在表里，impression 状态仍为 active
  const rawStatusCountBefore = store.db.prepare('SELECT COUNT(*) AS c FROM status_items').get().c;
  assert.equal(rawStatusCountBefore, 2);
  assert.equal(store.getImpression('imp:late_sleep').status, 'active');

  // 2. 执行每日维护：统一清理过期近况 + 持久化标记 stale
  const report = runDailyMaintenance(store, { scope: 'general', nowMs: tLater });
  assert.equal(report.prunedStatusCount, 2);
  assert.equal(report.markedStaleCount, 1);

  const rawStatusCountAfter = store.db.prepare('SELECT COUNT(*) AS c FROM status_items').get().c;
  assert.equal(rawStatusCountAfter, 0);
  assert.equal(store.getImpression('imp:late_sleep').status, 'stale');

  store.close();
});
