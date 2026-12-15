import test from 'node:test';
import assert from 'node:assert/strict';

import { TideMemStore } from '../src/store.mjs';
import {
  recordTopicTurn,
  upgradeTopicValue,
  updateTopicCard,
  mergeTopics,
  renderWorkingSetForContext
} from '../src/topics.mjs';
import { addKeepsake } from '../src/keepsakes.mjs';
import { assembleTideMemContext } from '../src/context-assembler.mjs';

const DAY = 24 * 60 * 60 * 1000;

// 构造正交基向量，便于确定性测试相似度与排序
function basis(dim, idx) {
  const v = new Float32Array(dim);
  v[idx] = 1;
  return v;
}

test('Topics: 纯亲密氛围（atmosphereOnly）不进 L3 工作集，防黑洞', () => {
  const store = new TideMemStore(':memory:');
  const res = recordTopicTurn(store, {
    turnNo: 1,
    dryTopic: '抱抱贴贴',
    vector: basis(8, 0),
    atmosphereOnly: true
  });
  assert.equal(res.skipped, true);
  assert.equal(store.listTopics('general').length, 0);
  store.close();
});

test('Topics: 滞回防抖动（H=2）+ 自动冷区找回 + 0.5 纠错加权', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-01T10:00:00+08:00');
  const cfg = { K: 2, H: 2, warmupTurns: 0 };

  // 轮 1~2：建 A、B 两个话题
  recordTopicTurn(store, { turnNo: 1, nowMs: t0, dryTopic: '修bug', vector: basis(8, 0), newTopicId: 't:bug', config: cfg });
  recordTopicTurn(store, { turnNo: 2, nowMs: t0 + 1000, dryTopic: '下班做饭', vector: basis(8, 1), newTopicId: 't:cook', config: cfg });

  // 轮 3：新建 C，A 首次排在 K=2 外 -> 滞回计数 = 1，暂不挤出
  const r3 = recordTopicTurn(store, { turnNo: 3, nowMs: t0 + 2000, dryTopic: '南京爬山', vector: basis(8, 2), newTopicId: 't:hike', config: cfg });
  assert.equal(r3.evicted.length, 0);
  assert.equal(store.getTopic('t:bug').tier, 'working');
  assert.equal(store.getTopic('t:bug').below_k_turns, 1);

  // 轮 4：再命中 C，A 连续第 2 轮排在 K 外（>= H=2）-> 降为 cold
  const r4 = recordTopicTurn(store, { turnNo: 4, nowMs: t0 + 3000, dryTopic: '南京爬山', vector: basis(8, 2), config: cfg });
  assert.equal(r4.evicted.length, 1);
  assert.equal(r4.evicted[0].id, 't:bug');
  assert.equal(store.getTopic('t:bug').tier, 'cold');

  // 轮 5：用户重新聊起“修bug” -> 无需确认直接冷区找回，revive_count = 1，带 revive 纠错加权
  const r5 = recordTopicTurn(store, { turnNo: 5, nowMs: t0 + 4000, dryTopic: '修bug', vector: basis(8, 0), config: cfg });
  assert.equal(r5.revived.length, 1);
  assert.equal(r5.revived[0].id, 't:bug');
  assert.equal(store.getTopic('t:bug').tier, 'working');
  assert.equal(store.getTopic('t:bug').revive_count, 1);
  const bugHits = store.listTopicHits('t:bug');
  assert.ok(bugHits.some((h) => h.source === 'revive' && h.weight === 0.5));
  store.close();
});

test('Topics: 价值升级守卫（必须带用户原话）+ 重要话题衰减更慢', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-01T10:00:00+08:00');
  const cfg = { K: 16, H: 8, warmupTurns: 50 };

  recordTopicTurn(store, { turnNo: 1, nowMs: t0, dryTopic: '日常吃面', vector: basis(8, 0), newTopicId: 't:daily', config: cfg });
  recordTopicTurn(store, { turnNo: 1, nowMs: t0, dryTopic: '看海约定', vector: basis(8, 1), newTopicId: 't:promise', config: cfg });

  // 无原话证据拒绝升级
  const bad = upgradeTopicValue(store, { id: 't:promise', evidence: '' });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'missing_evidence');

  // 带原话证据升级成功
  const ok = upgradeTopicValue(store, { id: 't:promise', evidence: '以后看海回来给你带一块圆石头', nowMs: t0 + 1000 });
  assert.equal(ok.ok, true);

  // 20 天后推进一轮无关话题，检查激活值：重要话题（d=0.3）衰减显著慢于日常话题（d=0.5）
  recordTopicTurn(store, { turnNo: 30, nowMs: t0 + 20 * DAY, dryTopic: '天气', vector: basis(8, 2), newTopicId: 't:weather', config: cfg });
  const actDaily = store.getTopic('t:daily').activation;
  const actPromise = store.getTopic('t:promise').activation;
  assert.ok(actPromise > actDaily, `expected important (${actPromise}) > daily (${actDaily})`);
  store.close();
});

test('Topics: 合并误拆话题保留全部命中历史 + 卡片改写', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-01T10:00:00+08:00');
  recordTopicTurn(store, { turnNo: 1, nowMs: t0, dryTopic: '胃不好', vector: basis(8, 0), newTopicId: 't:stomach1' });
  recordTopicTurn(store, { turnNo: 2, nowMs: t0 + 1000, dryTopic: '不吃辣护胃', vector: basis(8, 1), newTopicId: 't:stomach2' });

  const merged = mergeTopics(store, {
    targetId: 't:stomach1',
    sourceId: 't:stomach2',
    mergedCard: '最近胃不太舒服，暂时戒辣改吃清淡热面',
    nowMs: t0 + 2000
  });
  assert.equal(merged.ok, true);
  assert.equal(store.getTopic('t:stomach2'), null);
  assert.equal(store.listTopicHits('t:stomach1').length, 2);

  const updated = updateTopicCard(store, { id: 't:stomach1', title: '护胃与饮食调整', card: '胃好转中，偏好清淡热汤面' });
  assert.equal(updated.title, '护胃与饮食调整');
  store.close();
});

test('ContextAssembler: L3 活跃话题自动联动唤醒 L1 纪念盒原话全文', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-15T10:00:00+08:00');

  recordTopicTurn(store, {
    turnNo: 1,
    nowMs: t0,
    dryTopic: '看海与圆石头',
    vector: basis(8, 0),
    newTopicId: 't:sea',
    initialCard: '聊到放假想去海边透透气'
  });
  addKeepsake(store, {
    id: 'ks:sea',
    title: '海边的圆石头',
    quotes: '我只要一块海边捡的圆石头，不许专门跑一趟。',
    herFeeling: '一直记在心里',
    occurredAt: Date.parse('2026-10-28T20:00:00+08:00'),
    addedBy: 'mutual',
    linkedTopic: 't:sea',
    nowMs: t0
  });

  const assembled = assembleTideMemContext(store, { branchId: 'main', nowMs: t0 + 5000 });
  assert.match(assembled.memoryPrefix, /当前活跃话题工作集 · L3/);
  assert.match(assembled.memoryPrefix, /看海与圆石头/);
  assert.match(assembled.memoryPrefix, /原话定格·海边的圆石头/);
  assert.equal(renderWorkingSetForContext(store).activeTopicIds[0], 't:sea');
  store.close();
});
