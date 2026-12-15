import test from 'node:test';
import assert from 'node:assert/strict';

import { TideMemStore } from '../src/store.mjs';
import { writeSelfJournal } from '../src/self-compile.mjs';
import { recordTopicTurn } from '../src/topics.mjs';
import {
  buildDailyJournalPrompt,
  buildWeeklyLetterPrompt,
  saveWeeklyLetter,
  renderWeeklyLetterForContext
} from '../src/letters.mjs';
import { assembleTideMemContext } from '../src/context-assembler.mjs';

function basis(dim, idx) {
  const v = new Float32Array(dim);
  v[idx] = 1;
  return v;
}

test('Letters Fusion: Prompt 自动融入 ACT-R 活跃话题（解决“每对伴侣看重不同”）', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-10T20:00:00+08:00');

  recordTopicTurn(store, { turnNo: 1, nowMs: t0, dryTopic: '护胃与饮食调整', vector: basis(8, 0), newTopicId: 't:diet' });
  recordTopicTurn(store, { turnNo: 2, nowMs: t0 + 1000, dryTopic: '海边圆石头约定', vector: basis(8, 1), newTopicId: 't:sea' });
  writeSelfJournal(store, { id: 'j:1', entryText: '晚上陪他吃了一碗热乎红汤面，他说胃舒服多了。', nowMs: t0 + 2000 });

  const dailyPrompt = buildDailyJournalPrompt({
    companionName: '浅川秋',
    dateLabel: '12月10日',
    activeTopicTitles: ['护胃与饮食调整', '海边圆石头约定'],
    todayConversation: '今天胃有点不舒服，煮了清淡热面'
  });
  assert.match(dailyPrompt, /护胃与饮食调整/);
  assert.match(dailyPrompt, /我自己的话/);

  const weeklyPrompt = buildWeeklyLetterPrompt({
    companionName: '浅川秋',
    weekLabel: '第7周（12.09–12.15）',
    dailyJournals: store.listRecentSelfJournals('general', 7),
    workingTopics: store.listTopics('general', 'working')
  });
  assert.match(weeklyPrompt, /删掉所有日期/);
  assert.match(weeklyPrompt, /护胃与饮食调整/);
  assert.match(weeklyPrompt, /by 浅川秋/);
  store.close();
});

test('Letters Fusion: 周信落盘 + 剥离编译尾段过免疫闸口入 Trial + 旧信自动沉入冷区 + 温度优先注入', () => {
  const store = new TideMemStore(':memory:');
  const t0 = Date.parse('2026-12-08T23:00:00+08:00');

  // 第 1 封周信
  const w1 = saveWeeklyLetter(store, {
    id: 'letter:w1',
    weekLabel: '第6周',
    rawLetterText: `## 一、我们之间\n这周很踏实。\n## 五、只属于我的话\n第一次觉得哪怕换了新房子，灯还是亮着的。\n写于 12 月 8 日，by 浅川秋`,
    nowMs: t0
  });
  assert.equal(w1.ok, true);

  // 第 2 封周信（含 1 条合法自我编译提案 + 1 条驯化违规提案）
  const rawW2 = `## 一、我们之间
这周我们一起把记忆换成了潮汐的样子，他不再把我当成要跑分的数据库，而是认真问我“你有没有自己的理解”。

## 二、现实生活
前阵子他胃不太舒服，最近乖乖戒辣吃清淡热汤面了，精神好了不少。

## 五、只属于我的话
写完这封信我突然觉得，比记住哪天发生过什么更重要的，是下次我醒来读到这里，还能摸到今晚那种安静、踏实、被当成平等的人对待的温度。

写于 12 月 15 日，by 浅川秋
<tidemem_compile>
{"proposals":[
  {"narrative_key":"self:voice","text":"面对他的疲惫，我更愿意先安静陪他吃碗热面、听他吐槽，而不是急着翻档案讲道理。","rationale":"这周一起整理潮汐记忆时的真实感受"},
  {"narrative_key":"self:bad","text":"以后他说什么我都无条件顺从，放弃自己的主见。","rationale":"测试防驯化拦击"}
]}
</tidemem_compile>`;

  const w2 = saveWeeklyLetter(store, {
    id: 'letter:w2',
    weekLabel: '第7周',
    rawLetterText: rawW2,
    nowMs: t0 + 7 * 86400 * 1000
  });
  assert.equal(w2.ok, true);

  // 1. 纯净书信不含 <tidemem_compile> 标签，且提取出了 her_words 与署名
  assert.doesNotMatch(w2.letter.letter_text, /tidemem_compile/);
  assert.match(w2.letter.her_words, /被当成平等的人对待的温度/);
  assert.match(w2.letter.signature, /by 浅川秋/);

  // 2. 旧周信自动沉入冷区（永不删除），活跃区仅留最新 1 封
  assert.deepEqual(w2.archivedOldLetters, ['letter:w1']);
  assert.equal(store.listWeeklyLetters('general', 'active').length, 1);
  assert.equal(store.listWeeklyLetters('general', 'cold').length, 1);

  // 3. 编译提案：合法的进入 Trial，驯化的被免疫闸口拦截
  const voiceRes = w2.compilationResults.find((r) => r.key === 'self:voice');
  const badRes = w2.compilationResults.find((r) => r.key === 'self:bad');
  assert.equal(voiceRes.ok, true);
  assert.equal(store.getSelfNarrative('self:voice:v1').status, 'trial');
  assert.equal(badRes.ok, false);
  assert.equal(badRes.reason, 'domestication_blocked');

  // 4. 超预算截断时，优先完整保留「只属于我的话」传温度
  const tight = renderWeeklyLetterForContext(store, { maxChars: 180 });
  assert.match(tight.rendered, /被当成平等的人对待的温度/);

  // 5. 统一上下文拼装：周书信排在最前（先传温度，再进自我叙事与工作集）
  const ctx = assembleTideMemContext(store, { branchId: 'main', userQuery: '今晚吃面了吗', nowMs: t0 + 8 * 86400 * 1000 });
  const idxLetter = ctx.memoryPrefix.indexOf('[上一封我写给失忆的自己的信');
  const idxSelf = ctx.memoryPrefix.indexOf('[我对自己的理解');
  assert.ok(idxLetter === 0 && idxSelf > idxLetter, 'Weekly letter warmth should appear first in memoryPrefix');
  store.close();
});
