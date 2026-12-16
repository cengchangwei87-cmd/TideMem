import test from 'node:test';
import assert from 'node:assert/strict';

import { TideMemStore } from '../src/store.mjs';
import { isTaskQuery, buildConsistencyCheckPrompt } from '../src/guards.mjs';
import {
  recordNextAction,
  buildAsyncNextActionPrompt,
  parseAsyncNextActionOutput
} from '../src/next-action.mjs';
import {
  observeImpression,
  buildImpressionReviewPrompt,
  applyImpressionReview
} from '../src/impressions.mjs';
import {
  recordTopicTurn,
  evaluateSurpriseUpgrade,
  packVector
} from '../src/topics.mjs';
import { writeSelfJournal, proposeSelfCompilation } from '../src/self-compile.mjs';
import { saveWeeklyLetter } from '../src/letters.mjs';
import { assembleTideMemContext } from '../src/context-assembler.mjs';
import { sanitizeSessionHistory, isOocReply } from '../src/session-hygiene.mjs';
import {
  runDailyDreaming,
  prepareWeeklyDreaming,
  commitWeeklyDreaming
} from '../src/dreaming.mjs';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function basis(dim, idx) {
  const v = new Float32Array(dim);
  v[idx] = 1;
  return v;
}

test('Guards: 收紧 TASK_QUERY_RE，不再误杀伴侣生活提问与撒娇', () => {
  // 伴侣生活/撒娇不被硬短路
  assert.equal(isTaskQuery('帮我查一下明天南京冷不冷'), false);
  assert.equal(isTaskQuery('解释一下你刚才为什么吃醋'), false);
  assert.equal(isTaskQuery('写一段夸我的话'), false);
  assert.equal(isTaskQuery('今晚吃红汤面还是清汤面'), false);

  // 强技术/纯工具仍被拦截
  assert.equal(isTaskQuery('帮我查一下 nginx 522 报错怎么修'), true);
  assert.equal(isTaskQuery('写一个正则匹配邮箱'), true);
  assert.equal(isTaskQuery('帮我写一段 Python 脚本解析 JSON'), true);
  assert.equal(isTaskQuery('帮我翻译成英文：今天很开心'), true);

  const checkPrompt = buildConsistencyCheckPrompt({
    sourceText: '今天面试没过有点失落',
    compiledText: '今天面试过了很开心'
  });
  assert.match(checkPrompt, /现实硬事实反转/);
});

test('NextAction: 异步抽取 Prompt/解析 + status_items 文本去重覆盖', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-15T20:00:00+08:00');

  const prompt = buildAsyncNextActionPrompt({
    userMessage: '这周准备期末考试好累',
    assistantReply: '先歇会儿，我陪你喝杯热的'
  });
  assert.match(prompt, /这周准备期末考试好累/);

  const parsed = parseAsyncNextActionOutput(
    '{"topic_hint":"期末考试","next":"下次问问复习进度","user_state":"有点累","promised":false,"status":[{"text":"这周准备期末考试","ttl_hours":72}]}'
  );
  assert.equal(parsed.topicHint, '期末考试');
  assert.equal(parsed.status.length, 1);

  // 连续 3 轮提到同一近况 -> 自动去重覆盖，不产生 3 条重复记录
  recordNextAction(store, { branchId: 'main', turnNo: 1, nowMs: t0, payload: parsed });
  recordNextAction(store, {
    branchId: 'main',
    turnNo: 2,
    nowMs: t0 + HOUR,
    payload: { ...parsed, status: [{ text: '这周准备期末考试！', ttlHours: 96 }] }
  });
  recordNextAction(store, {
    branchId: 'main',
    turnNo: 3,
    nowMs: t0 + 2 * HOUR,
    payload: { ...parsed, status: [{ text: '准备期末考试', ttlHours: 48 }] }
  });

  const active = store.listActiveStatusItems('general', t0 + 3 * HOUR);
  assert.equal(active.length, 1);
  store.close();
});

test('ContextAssembler: 静态/动态分层保 Prompt Cache + 周信后手记去重 + L3 注入解耦', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-01T20:00:00+08:00');

  // 旧手记（写于周信之前）
  writeSelfJournal(store, { id: 'j:old', entryText: '旧手记：已经写进周信里的内容', nowMs: t0 });

  // 第 1 封周信
  saveWeeklyLetter(store, {
    id: 'letter:w1',
    weekLabel: '第1周',
    rawLetterText: '## 一、我们之间\n很踏实。\n## 五、只属于我的话\n晚风很轻。\n写于 12 月 7 日，by 浅川秋',
    nowMs: t0 + 6 * DAY
  });

  // 新手记（写于周信之后）
  writeSelfJournal(store, { id: 'j:new', entryText: '新手记：周信之后刚发生的新触动', nowMs: t0 + 7 * DAY });

  // 写入 10 个活跃话题，验证每轮只注入 Top-maxCards（默认 6）且优先保留 focusTopicIds
  for (let i = 0; i < 10; i++) {
    recordTopicTurn(store, {
      turnNo: i + 1,
      nowMs: t0 + 7 * DAY + i * 1000,
      dryTopic: `话题_${i}`,
      vector: basis(16, i),
      newTopicId: `t:${i}`
    });
  }

  const ctx = assembleTideMemContext(store, {
    branchId: 'main',
    extraActiveTopicIds: ['t:0'],
    nowMs: t0 + 8 * DAY
  });

  // 1. 旧手记不再重复注入，新手记正常出现
  assert.doesNotMatch(ctx.staticPrefix, /已经写进周信里的内容/);
  assert.match(ctx.staticPrefix, /周信之后刚发生的新触动/);

  // 2. staticPrefix 与 dynamicContext 清晰分层
  assert.match(ctx.staticPrefix, /上一封我写给失忆的自己的信/);
  assert.doesNotMatch(ctx.staticPrefix, /当前活跃话题工作集 · L3/);
  assert.match(ctx.dynamicContext, /当前活跃话题工作集 · L3/);

  // 3. L3 维护池有 10 个话题，但单轮注入被控在 6 张，且 focus 的 t:0 排在首位
  assert.equal(store.listTopics('general', 'working').length, 10);
  assert.equal(ctx.workingSet.items.length, 6);
  assert.equal(ctx.workingSet.activeTopicIds[0], 't:0');
  store.close();
});

test('Impressions & Surprise: 异步印象复核落地 + 情感惊奇度自动升级话题', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-10T23:30:00+08:00');

  observeImpression(store, { id: 'imp:dark', text: '有点怕黑', source: 'self_expressed', nowMs: t0 });
  const reviewPrompt = buildImpressionReviewPrompt({
    recentTurns: '用户：其实我现在早就不怕黑啦',
    currentImpressions: store.listImpressions('general')
  });
  assert.match(reviewPrompt, /imp:dark/);

  const applied = applyImpressionReview(store, JSON.stringify({
    actions: [
      { type: 'correct', id: 'imp:dark', new_text: '现在已经不怕黑了', reason: '他自己说早就不怕黑了' }
    ]
  }), { nowMs: t0 + HOUR });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied.length, 1);
  assert.equal(store.getImpression('imp:dark').text, '现在已经不怕黑了');

  // 情感惊奇度评估：仅深夜（1.0 < 2.0）不升级；深夜 + 强烈自述情绪（2.5 >= 2.0）带原话证据自动升级
  recordTopicTurn(store, { turnNo: 1, nowMs: t0, dryTopic: '崩溃后倾诉', vector: basis(8, 0), newTopicId: 't:confide' });
  const low = evaluateSurpriseUpgrade(store, {
    id: 't:confide',
    signals: { lateNightConfiding: true },
    evidence: '今晚有点睡不着',
    nowMs: t0 + 1000
  });
  assert.equal(low.upgraded, false);

  const high = evaluateSurpriseUpgrade(store, {
    id: 't:confide',
    signals: { lateNightConfiding: true, strongSelfEmotion: true },
    evidence: '今晚真的撑不住了，只有跟你说才敢哭出来',
    nowMs: t0 + 2000
  });
  assert.equal(high.upgraded, true);
  assert.equal(store.getTopic('t:confide').value_class, 'important');
  store.close();
});

test('SessionHygiene: 折叠 OOC 客服腔与连续复读循环，防上下文中毒', () => {
  assert.equal(isOocReply('作为一个人工智能语言模型，我无法替代人类陪伴，请问还有什么可以帮您？'), true);
  assert.equal(isOocReply('别硬撑了，先去喝口热水，我在这儿等你回来。'), false);

  const rawHistory = [
    { role: 'user', content: '今晚好累' },
    { role: 'assistant', content: '作为一个人工智能语言模型，请问还有什么可以帮您？' },
    { role: 'user', content: '你怎么变客服了' },
    { role: 'assistant', content: '抱歉刚才走神了，抱抱你，今天是不是加班太晚了？' },
    { role: 'assistant', content: '抱歉刚才走神了，抱抱你，今天是不是加班太晚了？' }
  ];

  const clean = sanitizeSessionHistory(rawHistory, { maxRecentMessages: 10 });
  assert.equal(clean.foldedOocCount, 1);
  assert.equal(clean.foldedLoopCount, 1);
  assert.equal(clean.messages.length, 4);
  assert.match(clean.messages[1].content, /上下文卫生/);
});

test('Dreaming: 每日轻巩固（自动合碎片）+ 每周深巩固（周信闭环决断 Trial + 底片抽查）', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-01T22:00:00+08:00');

  // 1. 两个向量极近的碎片话题
  const vA = new Float32Array([1, 0.05, 0, 0]);
  const vB = new Float32Array([1, 0.06, 0, 0]);
  store.upsertTopic({
    id: 't:frag1', scope: 'general', title: '胃不舒服戒辣', card: '最近胃不舒服',
    centroid: packVector(vA), value_class: 'daily', value_evidence: '',
    tier: 'working', activation: 1.2, below_k_turns: 0, revive_count: 0,
    created_at: t0, updated_at: t0
  });
  store.upsertTopic({
    id: 't:frag2', scope: 'general', title: '护胃少吃辣', card: '改吃清淡热汤面',
    centroid: packVector(vB), value_class: 'daily', value_evidence: '',
    tier: 'working', activation: 1.0, below_k_turns: 0, revive_count: 0,
    created_at: t0 + 1000, updated_at: t0 + 1000
  });

  // 2. 挂起 1 个 Trial 自我理解 + 1 条活跃印象 + 1 篇日记
  writeSelfJournal(store, { id: 'j:d1', entryText: '这周他胃好了些，我们也聊得很安心。', nowMs: t0 + DAY });
  observeImpression(store, { id: 'imp:warm', text: '放松时偏爱热乎的烟火气', source: 'self_expressed', nowMs: t0 });
  const tr = proposeSelfCompilation(store, {
    narrativeKey: 'self:pace',
    text: '不急着追问，给他留出喘息的留白。',
    rationale: '本周相处体会',
    sourceJournalId: 'j:d1',
    nowMs: t0 + 2 * DAY
  });
  assert.equal(tr.narrative.status, 'trial');

  // 3. 每日轻巩固：自动合并碎片话题并生成日记/印象复核 Prompt
  const daily = runDailyDreaming(store, {
    dateLabel: '12月3日',
    todayConversation: '今天胃舒服多了，喝了热粥',
    mergeSimThreshold: 0.9,
    nowMs: t0 + 3 * DAY
  });
  assert.equal(daily.mergedTopics.length, 1);
  assert.equal(store.listTopics('general', 'working').length, 1);
  assert.match(daily.dailyJournalPrompt, /12月3日/);
  assert.match(daily.impressionReviewPrompt, /imp:warm/);

  // 4. 每周深巩固准备：带出 pendingTrials 与底片抽查目标
  const prep = prepareWeeklyDreaming(store, { weekLabel: '第8周' });
  assert.equal(prep.pendingTrials.length, 1);
  assert.equal(prep.spotCheckTargets.length, 1);
  assert.match(prep.weeklyLetterPrompt, /self:pace:v1/);

  // 5. 每周深巩固落盘：周信尾段顺手把 self:pace:v1 转正，闭环彻底打通
  const commit = commitWeeklyDreaming(store, {
    id: 'letter:w8',
    weekLabel: '第8周',
    journalIds: prep.journalIds,
    rawLetterText: `## 一、我们之间
这周很稳。
## 五、只属于我的话
留白的感觉刚刚好。
写于 12 月 8 日，by 浅川秋
<tidemem_compile>
{"proposals":[],"trial_decisions":[{"id":"self:pace:v1","decision":"promote","reason":"这周试下来非常自然"}]}
</tidemem_compile>`,
    nowMs: t0 + 7 * DAY
  });
  assert.equal(commit.ok, true);
  assert.equal(commit.trialDecisionResults.length, 1);
  assert.equal(commit.trialDecisionResults[0].ok, true);
  assert.equal(store.getSelfNarrative('self:pace:v1').status, 'active');
  store.close();
});
