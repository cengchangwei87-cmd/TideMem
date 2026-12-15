import test from 'node:test';
import assert from 'node:assert/strict';

import { TideMemStore } from '../src/store.mjs';
import { buildTimeSenseSignal, describeTimeOfDay } from '../src/time-sense.mjs';
import {
  extractNextActionFromReply,
  recordNextAction,
  renderNextActionForContext
} from '../src/next-action.mjs';
import { buildL0ContextBlock } from '../src/p1-context.mjs';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

test('TimeSense: <10 分钟连续对话不注入时间信号', () => {
  const t0 = Date.parse('2026-12-15T20:00:00+08:00');
  const sig = buildTimeSenseSignal({ lastUserAtMs: t0, nowMs: t0 + 3 * MIN });
  assert.equal(sig.shouldInject, false);
  assert.equal(sig.tier, 'continuous');
  assert.equal(sig.rendered, '');
});

test('TimeSense: 9 小时跨夜清晨触发 overnight 信号', () => {
  const t0 = Date.parse('2026-12-14T23:10:00+08:00');
  const t1 = Date.parse('2026-12-15T08:10:00+08:00');
  const sig = buildTimeSenseSignal({
    lastUserAtMs: t0,
    nowMs: t1,
    lastSummary: '他说去复习了'
  });
  assert.equal(sig.shouldInject, true);
  assert.equal(sig.tier, 'overnight');
  assert.equal(sig.crossedNight, true);
  assert.match(sig.rendered, /9 小时（跨夜）/);
  assert.match(sig.rendered, /清晨/);
  assert.match(sig.rendered, /他说去复习了/);
});

test('TimeSense: 15 天长间隔触发 reunion 久别重逢', () => {
  const t0 = Date.parse('2026-12-01T12:00:00+08:00');
  const t1 = t0 + 15 * DAY;
  const sig = buildTimeSenseSignal({ lastUserAtMs: t0, nowMs: t1 });
  assert.equal(sig.shouldInject, true);
  assert.equal(sig.tier, 'reunion');
  assert.match(sig.rendered, /久别重逢/);
});

test('TimeSense: 时段划分准确', () => {
  assert.equal(describeTimeOfDay(6), '清晨');
  assert.equal(describeTimeOfDay(15), '下午');
  assert.equal(describeTimeOfDay(23), '深夜');
  assert.equal(describeTimeOfDay(3), '凌晨');
});

test('NextAction: 正确解析并剥离主模型尾段，用户不可见隐藏块', () => {
  const raw = `好呀，考完试记得跟我说一声。\n<tidemem_next>\n{"topic_hint":"期末考试","next":"等他复习完问问考得怎么样","user_state":"有点累","promised":true,"status":[{"text":"这周准备期末考试","ttl_hours":96}]}\n</tidemem_next>`;
  const { visibleReply, payload } = extractNextActionFromReply(raw);
  assert.equal(visibleReply, '好呀，考完试记得跟我说一声。');
  assert.equal(payload.topicHint, '期末考试');
  assert.equal(payload.promised, true);
  assert.equal(payload.status.length, 1);
  assert.equal(payload.status[0].ttlHours, 96);
});

test('NextAction: 连续 3 轮同一话题自动建议升级为开放线程', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-15T10:00:00+08:00');

  const r1 = recordNextAction(store, {
    branchId: 'b1',
    turnNo: 1,
    nowMs: t0,
    payload: { topicHint: '修bug', text: '正在排查 522', userState: '', promised: false, status: [] }
  });
  assert.equal(r1.shouldPromoteToThread, false);
  assert.equal(r1.repeatCount, 1);

  const r2 = recordNextAction(store, {
    branchId: 'b1',
    turnNo: 2,
    nowMs: t0 + 5 * MIN,
    payload: { topicHint: '修bug', text: '准备看 nginx 端口', userState: '', promised: false, status: [] }
  });
  assert.equal(r2.shouldPromoteToThread, false);
  assert.equal(r2.repeatCount, 2);

  const r3 = recordNextAction(store, {
    branchId: 'b1',
    turnNo: 3,
    nowMs: t0 + 10 * MIN,
    payload: { topicHint: '修bug', text: '还没修完，继续跟进', userState: '', promised: false, status: [] }
  });
  assert.equal(r3.shouldPromoteToThread, true);
  assert.equal(r3.repeatCount, 3);
  store.close();
});

test('NextAction: 2 小时降级、24 小时过期', () => {
  const t0 = Date.parse('2026-12-15T10:00:00+08:00');
  const rec = { text: '刚聊到红汤爆鱼面', user_state: '饿了', written_at: t0 };

  const fresh = renderNextActionForContext(rec, t0 + 30 * MIN);
  assert.equal(fresh.status, 'fresh');
  assert.match(fresh.rendered, /\[当前接续\]/);

  const degraded = renderNextActionForContext(rec, t0 + 5 * HOUR);
  assert.equal(degraded.status, 'degraded');
  assert.match(degraded.rendered, /\[上次聊到\]/);

  const expired = renderNextActionForContext(rec, t0 + 25 * HOUR);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.rendered, '');
});

test('L0 Context + StatusItems: 现实近况过点即自动失效，不刻舟求剑', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-15T22:00:00+08:00');
  store.advanceClock('b1', t0, '准备睡觉');
  recordNextAction(store, {
    branchId: 'b1',
    turnNo: 1,
    nowMs: t0,
    payload: {
      topicHint: '期末',
      text: '明天早上要复习',
      userState: '困了',
      promised: false,
      status: [{ text: '明天上午考高数', ttlHours: 14 }]
    }
  });

  // 10 小时后（次日 08:00）：时间感知 + 有效近况 + 降级 next_action 均在
  const morning = buildL0ContextBlock(store, { branchId: 'b1', nowMs: t0 + 10 * HOUR });
  assert.equal(morning.timeSignal.tier, 'overnight');
  assert.equal(morning.activeStatuses.length, 1);
  assert.equal(morning.nextActionStatus, 'degraded');
  assert.match(morning.rendered, /明天上午考高数/);

  // 26 小时后：近况已过 14h 自动清除，next_action 过 24h 自动失效
  const nextDay = buildL0ContextBlock(store, { branchId: 'b1', nowMs: t0 + 26 * HOUR });
  assert.equal(nextDay.activeStatuses.length, 0);
  assert.equal(nextDay.nextActionStatus, 'expired');
  assert.doesNotMatch(nextDay.rendered, /明天上午考高数/);
  store.close();
});
