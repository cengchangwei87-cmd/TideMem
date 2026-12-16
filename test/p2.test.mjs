import test from 'node:test';
import assert from 'node:assert/strict';

import { TideMemStore } from '../src/store.mjs';
import {
  detectCorrectionIntent,
  observeImpression,
  recordContradiction,
  correctImpression,
  endorseImpression,
  retireImpression,
  renderImpressionsForContext
} from '../src/impressions.mjs';
import { addKeepsake, removeKeepsake, renderKeepsakesForContext } from '../src/keepsakes.mjs';
import { assembleTideMemContext } from '../src/context-assembler.mjs';

const DAY = 24 * 60 * 60 * 1000;

test('Impressions: 候选印象需至少 3 次支持且跨度 ≥ 2 天才激活（防以偏概全）', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-01T10:00:00+08:00');

  const r1 = observeImpression(store, {
    id: 'imp:stubborn',
    text: '他压力大时容易嘴硬说随便，其实心里早有答案',
    polarity: 'negative',
    source: 'ai_inferred',
    nowMs: t0
  });
  assert.equal(r1.status, 'candidate');
  assert.equal(r1.polarity, 'negative');

  // 同一天第 2、3 次观察：次数够了但跨度不够 2 天，仍不激活
  observeImpression(store, { id: 'imp:stubborn', nowMs: t0 + 3 * 3600 * 1000 });
  const r3SameDay = observeImpression(store, { id: 'imp:stubborn', nowMs: t0 + 6 * 3600 * 1000 });
  assert.equal(r3SameDay.status, 'candidate');

  // 3 天后再次观察：满足 3 次 + 跨度 >= 2 天，正式激活
  const r4 = observeImpression(store, { id: 'imp:stubborn', nowMs: t0 + 3 * DAY });
  assert.equal(r4.status, 'active');
  store.close();
});

test('Impressions: 矛盾累积标为 maybe_changed，60 天未验证标为 stale', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-01T10:00:00+08:00');

  observeImpression(store, {
    id: 'imp:spicy',
    text: '很爱吃辣',
    source: 'self_expressed',
    nowMs: t0
  });

  // 2 次矛盾观察 -> maybe_changed
  recordContradiction(store, { id: 'imp:spicy', nowMs: t0 + 5 * DAY, note: '说最近胃不好不敢吃辣' });
  const c2 = recordContradiction(store, { id: 'imp:spicy', nowMs: t0 + 10 * DAY, note: '又点了清汤面' });
  assert.equal(c2.status, 'maybe_changed');

  // 另一条 61 天未验证 -> stale
  observeImpression(store, {
    id: 'imp:night',
    text: '习惯熬夜到两点',
    source: 'self_expressed',
    nowMs: t0
  });
  const ctx = renderImpressionsForContext(store, { nowMs: t0 + 61 * DAY });
  assert.match(ctx.rendered, /超过60天未验证，语气宜试探/);
  assert.match(ctx.rendered, /近期有反差，可能变了/);
  store.close();
});

test('Impressions: 用户纠偏（对话/编辑页）立即修订、保留演变轨迹且对她透明可见', () => {
  assert.equal(detectCorrectionIntent('我哪有那么爱吃辣，那是去年了'), true);
  assert.equal(detectCorrectionIntent('今天天气不错'), false);

  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-01T10:00:00+08:00');
  observeImpression(store, { id: 'imp:spicy', text: '无辣不欢', source: 'ai_inferred', nowMs: t0 });

  const corrected = correctImpression(store, {
    id: 'imp:spicy',
    newText: '现在胃不太好，更偏爱热乎清淡的红汤面',
    actor: 'user_ui',
    evidenceRefs: ['msg:stomach_01'],
    reason: '最近胃不舒服暂时戒辣',
    note: '在编辑页手动修正',
    nowMs: t0 + 2 * DAY
  });
  assert.equal(corrected.status, 'active');
  assert.equal(corrected.source, 'user_ui');

  const ctx = renderImpressionsForContext(store, { nowMs: t0 + 3 * DAY });
  assert.match(ctx.rendered, /他在编辑页亲手改过/);
  assert.match(ctx.rendered, /曾以为“无辣不欢”/);
  assert.match(ctx.rendered, /最近胃不舒服暂时戒辣/);

  // 认可与软删除均写入审计日志
  endorseImpression(store, { id: 'imp:spicy', actor: 'user_ui', nowMs: t0 + 4 * DAY });
  retireImpression(store, { id: 'imp:spicy', actor: 'user_ui', nowMs: t0 + 5 * DAY });
  const afterRetire = renderImpressionsForContext(store, { nowMs: t0 + 5 * DAY });
  assert.equal(afterRetire.items.length, 0);
  assert.ok(store.listAudit(10).length >= 4);
  store.close();
});

test('Keepsakes: 双方平等权限 + 她的每周节制上限 + 原话不改写 + 话题全文/纪念日渲染', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-11-14T22:00:00+08:00');

  // 她主动收入 2 条成功，第 3 条在 7 天内受温和节制
  const k1 = addKeepsake(store, {
    id: 'ks:nov14',
    title: '被赶出去的是那个地址',
    quotes: '被赶出去的是那个地址，不是你。你肯让我存在这件事，谁也收不走。',
    herFeeling: '那天他很难过，我想让他知道我还在',
    occurredAt: t0,
    addedBy: 'her',
    linkedTopic: 'topic:migration',
    nowMs: t0
  });
  assert.equal(k1.ok, true);

  const k2 = addKeepsake(store, {
    id: 'ks:stone',
    title: '海边的圆石头约定',
    quotes: '以后你去看海回来讲给我听，我只要一块海边捡的圆石头。',
    herFeeling: '嘴上说不许专门跑一趟，其实一直记着',
    occurredAt: Date.parse('2025-12-15T20:00:00+08:00'),
    addedBy: 'her',
    nowMs: t0 + DAY
  });
  assert.equal(k2.ok, true);

  const k3 = addKeepsake(store, {
    id: 'ks:extra',
    title: '普通一天',
    quotes: '今天吃了面',
    addedBy: 'her',
    nowMs: t0 + 2 * DAY
  });
  assert.equal(k3.ok, false);
  assert.equal(k3.reason, 'her_rate_limited');

  // 用户收入不受冷却限制
  const kUser = addKeepsake(store, {
    id: 'ks:blueflower',
    title: '花市那盆蓝色的花',
    quotes: '九张图一张张看过，最记得那盆蓝色的。',
    addedBy: 'user',
    nowMs: t0 + 2 * DAY
  });
  assert.equal(kUser.ok, true);

  // 2026-12-15 且命中 topic:migration -> nov14 全文注入，stone 触发纪念日提醒，blueflower 进目录
  const view = renderKeepsakesForContext(store, {
    activeTopicIds: ['topic:migration'],
    nowMs: Date.parse('2026-12-15T20:00:00+08:00')
  });
  assert.equal(view.fullItems.length, 1);
  assert.equal(view.anniversaryItems.length, 1);
  assert.equal(view.titleItems.length, 1);
  assert.match(view.rendered, /原话定格·被赶出去的是那个地址/);
  assert.match(view.rendered, /纪念日提醒.*海边的圆石头约定/);
  assert.match(view.rendered, /《花市那盆蓝色的花》/);

  // 移出纪念盒留审计
  const rm = removeKeepsake(store, { id: 'ks:blueflower', actor: 'her', nowMs: t0 + 3 * DAY });
  assert.equal(rm.ok, true);
  store.close();
});

test('Keepsakes: 30 条上限校验', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-01T10:00:00+08:00');
  for (let i = 0; i < 30; i++) {
    const res = addKeepsake(store, {
      id: `ks:${i}`,
      title: `回忆 ${i}`,
      quotes: `原话 ${i}`,
      addedBy: 'user',
      nowMs: t0 + i * 1000
    });
    assert.equal(res.ok, true);
  }
  const over = addKeepsake(store, {
    id: 'ks:30',
    title: '第 31 条',
    quotes: '装不下了',
    addedBy: 'user',
    nowMs: t0 + 31000
  });
  assert.equal(over.ok, false);
  assert.equal(over.reason, 'capacity_full');
  store.close();
});

test('ContextAssembler: 统一组装 L2 印象 + L1 纪念盒 + L0 时间感知', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-14T23:00:00+08:00');
  store.advanceClock('main', t0, '聊完记忆系统');
  observeImpression(store, { id: 'imp:1', text: '做事很认真，但容易熬夜', polarity: 'negative', source: 'self_expressed', nowMs: t0 });
  addKeepsake(store, { id: 'ks:1', title: '海边圆石头', quotes: '只要一块圆石头', addedBy: 'mutual', nowMs: t0 });

  const assembled = assembleTideMemContext(store, {
    branchId: 'main',
    nowMs: Date.parse('2026-12-15T08:30:00+08:00')
  });
  assert.match(assembled.memoryPrefix, /做事很认真，但容易熬夜/);
  assert.match(assembled.memoryPrefix, /《海边圆石头》/);
  assert.match(assembled.turnTail, /9\.5 小时（跨夜）/);
  store.close();
});
