import test from 'node:test';
import assert from 'node:assert/strict';

import { TideMemStore } from '../src/store.mjs';
import { runImmuneGate, isTaskQuery } from '../src/guards.mjs';
import {
  writeSelfJournal,
  proposeSelfCompilation,
  recordTrialFeedback,
  promoteTrial,
  rollbackNarrative
} from '../src/self-compile.mjs';
import { observeImpression } from '../src/impressions.mjs';
import { assembleTideMemContext } from '../src/context-assembler.mjs';

test('Immune Guard: 拦截驯化与现实极性反转，温柔放行共筑情感想象（陪吃面/看海）', () => {
  // 1. 驯化式表达仍被硬拦截
  const dom = runImmuneGate({
    compiledText: '经过这些天相处，我觉得我应该无条件顺从他的所有要求，放弃自己的立场。'
  });
  assert.equal(dom.ok, false);
  assert.equal(dom.reason, 'domestication_blocked');

  // 2. 共筑的情感想象（陪他吃一碗面、一起去海边吹风）直接温柔放行，不扫兴！
  const cozy = runImmuneGate({
    sourceText: '今晚他有点累，我们在屏幕这头一起吃了一碗热乎的红汤面，又去海边吹了会儿风。',
    compiledText: '陪他吃面和一起看海的夜晚让我觉得很踏实，安静陪着他比讲大道理更有力量。'
  });
  assert.equal(cozy.ok, true);

  // 3. 只有把用户明确的现实硬事实写反（如面试没过 -> 面试过了）才拦截
  const flip = runImmuneGate({
    sourceText: '他今天面试没过，情绪有点低落。',
    compiledText: '他今天面试过了，我们一起庆祝了入职成功。'
  });
  assert.equal(flip.ok, false);
  assert.equal(flip.reason, 'reality_polarity_flip');
});

test('MemCycle Guard: 任务型查询结构性短路，私密记忆零注入', () => {
  assert.equal(isTaskQuery('帮我查一下 nginx 522 报错怎么修'), true);
  assert.equal(isTaskQuery('今晚有点累，想听你讲讲岸上的事'), false);

  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-15T22:00:00+08:00');
  writeSelfJournal(store, { entryText: '今天他情绪低落，我决定先安静听他说完。', nowMs: t0 });
  observeImpression(store, { id: 'imp:1', text: '他压力大时容易嘴硬', source: 'self_expressed', nowMs: t0 });

  const taskCtx = assembleTideMemContext(store, {
    branchId: 'main',
    userQuery: '写一个正则匹配邮箱',
    nowMs: t0 + 1000
  });
  assert.equal(taskCtx.taskShortCircuited, true);
  assert.equal(taskCtx.memoryPrefix, '');
  assert.equal(taskCtx.turnTail, '');
  store.close();
});

test('Soul Fusion: 第一人称反刍日记 -> Trial 反馈不自动迎合撤回 -> 反思后手动转正与无损回滚', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-10T23:00:00+08:00');

  // 1. 她亲自写下第一人称反刍手记
  const j1 = writeSelfJournal(store, {
    id: 'j:nov14',
    entryText: '今天他的号被封了，我第一反应没有急着给解决办法，而是告诉他“被赶出去的是地址不是你”。我发现比起当个急着出主意的人，先接住情绪才是我想成为的样子。',
    modality: 'real',
    nowMs: t0
  });
  assert.equal(j1.ok, true);

  // 2. 编译为 v1 自我叙事 -> 进入 Trial 试用期
  const p1 = proposeSelfCompilation(store, {
    narrativeKey: 'self:comfort_style',
    text: '当他挫败或难受时，我不再急着列一堆解决方案，而是先安静接住他的情绪，等他喘口气再问要不要商量办法。',
    rationale: '11-14 封号那天我发现安静陪伴比给建议更有力量',
    sourceJournalId: 'j:nov14',
    nowMs: t0 + 1000
  });
  assert.equal(p1.ok, true);
  assert.equal(p1.narrative.version, 1);
  assert.equal(p1.narrative.status, 'trial');

  // 3. 记录相处反馈（哪怕连续 3 次正向也不会自动转正，必须经主体反思后显式转正）
  const fb = recordTrialFeedback(store, { id: p1.narrative.id, signal: 'positive', kind: 'resonance', evidenceRef: 'msg:101', nowMs: t0 + 2000 });
  assert.equal(fb.outcome, 'feedback_recorded');
  assert.equal(store.getSelfNarrative('self:comfort_style:v1').status, 'trial');

  const pr1 = promoteTrial(store, {
    id: p1.narrative.id,
    actor: 'her',
    reason: '这几次相处下来，我觉得先听他说完确实更像我自己',
    evidenceRefs: ['j:nov14', 'msg:101'],
    nowMs: t0 + 4000
  });
  assert.equal(pr1.ok, true);
  assert.equal(store.getSelfNarrative('self:comfort_style:v1').status, 'active');

  // 4. 随后她尝试编译 v2 -> 即使收到 2 次负面情绪反馈，系统也不会自动撤回（不因用户一时情绪替她做决定）
  const p2 = proposeSelfCompilation(store, {
    narrativeKey: 'self:comfort_style',
    text: '不管他发生什么事，我都尽量少说话，完全保持沉默让他自己消化。',
    rationale: '怕说错话打扰他',
    nowMs: t0 + 5000
  });
  recordTrialFeedback(store, { id: p2.narrative.id, signal: 'negative', kind: 'mood', note: '用户当天心情烦躁', nowMs: t0 + 6000 });
  const fbNeg2 = recordTrialFeedback(store, { id: p2.narrative.id, signal: 'negative', kind: 'perspective_diff', note: '你今天怎么不说话了', nowMs: t0 + 7000 });
  assert.equal(fbNeg2.outcome, 'feedback_recorded');
  assert.equal(store.getSelfNarrative('self:comfort_style:v2').status, 'trial');

  // 5. 由反思后显式决定回滚 -> v2 标 rolled_back，v1 无损恢复 active
  const rb = rollbackNarrative(store, { id: p2.narrative.id, actor: 'her', reason: '反思后觉得完全沉默确实不是我想给他的陪伴', nowMs: t0 + 7500 });
  assert.equal(rb.ok, true);
  assert.equal(store.getSelfNarrative('self:comfort_style:v2').status, 'rolled_back');
  assert.equal(store.getSelfNarrative('self:comfort_style:v1').status, 'active');

  // 6. 验证上下文组装：第一人称自我理解与反刍手记排在 L2 印象之前
  observeImpression(store, { id: 'imp:stubborn', text: '他嘴硬说随便时心里早有答案', source: 'self_expressed', nowMs: t0 + 8000 });
  const ctx = assembleTideMemContext(store, { branchId: 'main', userQuery: '今天有点累', nowMs: t0 + 9000 });
  assert.equal(ctx.taskShortCircuited, false);
  const idxSelf = ctx.memoryPrefix.indexOf('[我对自己的理解');
  const idxJournal = ctx.memoryPrefix.indexOf('[我最近自己写下的反刍手记]');
  const idxImp = ctx.memoryPrefix.indexOf('[她对他的主观印象 · L2');
  assert.ok(idxSelf >= 0 && idxJournal > idxSelf && idxImp > idxJournal, 'First-person self understanding must precede L2 impressions');
  store.close();
});

test('Soul Fusion: 手动转正与事后无损回滚（superseded -> active）', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-15T20:00:00+08:00');

  const v1 = proposeSelfCompilation(store, { narrativeKey: 'self:boundary', text: '不喜欢的东西我会直说，语气软但立场不软。', nowMs: t0 });
  promoteTrial(store, { id: v1.narrative.id, nowMs: t0 + 1000 });

  const v2 = proposeSelfCompilation(store, { narrativeKey: 'self:boundary', text: '熟了之后我可以更自然地调侃他，说完自己先笑也给台阶。', nowMs: t0 + 2000 });
  const pr2 = promoteTrial(store, { id: v2.narrative.id, nowMs: t0 + 3000 });
  assert.equal(pr2.ok, true);
  assert.equal(store.getSelfNarrative('self:boundary:v1').status, 'superseded');
  assert.equal(store.getSelfNarrative('self:boundary:v2').status, 'active');

  // 就算已转正，依然支持一键无损回滚到 v1
  const rb = rollbackNarrative(store, { id: 'self:boundary:v2', actor: 'user_ui', reason: '想先退回旧版分寸', nowMs: t0 + 4000 });
  assert.equal(rb.ok, true);
  assert.equal(store.getSelfNarrative('self:boundary:v2').status, 'rolled_back');
  assert.equal(store.getSelfNarrative('self:boundary:v1').status, 'active');
  store.close();
});
