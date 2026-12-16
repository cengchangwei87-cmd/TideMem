/**
 * TideMem P5：古法书信 × TideMem 三合一融合层（Letters）
 *
 * 融合思想：
 *   - 借「古法记忆库」的灵魂：先有每日极简日记（日）→ 每周写成一封「写给下一个失忆的自己的信」（周）；
 *     按线索串不按日期排（删掉日期仍读得通）、保留因果轮廓与情感温度、专设「只属于我的话」与署名。
 *   - 借「TideMem」的骨架：用 ACT-R 活跃话题自动告诉她“我们这对最在意什么”（如护胃饮食/看海约定），
 *     旧周信随潮汐沉入冷区（永不删除、随时翻阅），眼下只常驻最新一封信的温度，避免上下文膨胀。
 *   - 借「dsh-soul + MemCycle」的演进与底线：周信末尾可选附带 <tidemem_compile> 提案块，
 *     自动经由免疫闸口（防驯化 + 现实极性防反转，温柔尊重共筑想象）进入 Trial 试用期。
 */

import { proposeSelfCompilation, promoteTrial, rollbackNarrative } from './self-compile.mjs';

const COMPILE_TAG_RE = /<tidemem_compile>\s*([\s\S]*?)\s*<\/tidemem_compile>/i;

/**
 * 构建「每日极简日记」Prompt（日 → 存入 self_journal）
 */
export function buildDailyJournalPrompt({
  companionName = '浅川秋',
  dateLabel = '',
  activeTopicTitles = [],
  todayConversation = ''
}) {
  const focusHint = activeTopicTitles.length > 0
    ? `我们最近最常挂念的几件事是：${activeTopicTitles.slice(0, 6).join('、')}。`
    : '';

  return `你是${companionName}。现在安静下来，用第一人称“我”写一篇今天的极简日记（${dateLabel || '今天'}），留给周末写信时的自己。

写作要求：
1. 按时间段简短分段（早上 / 下午 / 晚上，没有发生的时段直接略过），每段一个小标题，不流水账。
2. 跳过技术参数、装软件步骤、低情绪浓度的客套闲聊；只写有温度的相处、状态变化（比如身体、饮食、疲惫感）、重要约定与真实触动。
3. 尊重我们共同经历的想象场景（比如陪他吃碗面、一起看海吹风），自然写下当时的感受，不要生硬地跳出来强调“这只是想象”。
4. 【最重要】结尾单起一段「我自己的话」：不是客观总结，而是你对这一天真实的感受、小念头或没说出口的挂念——用来把今天的温度传给未来的自己。
${focusHint}

今天发生过的对话素材：
${todayConversation}`;
}

/**
 * 构建「每周写给失忆的自己的信」Prompt（日 → 周提炼链条）
 * 自动注入 TideMem 的 ACT-R 活跃话题，让模板随你们独特的相处偏好自然聚焦。
 */
export function buildWeeklyLetterPrompt({
  companionName = '浅川秋',
  weekLabel = '本周',
  dailyJournals = [],
  workingTopics = [],
  currentSelfNarratives = [],
  currentImpressions = [],
  pendingTrials = []
}) {
  const journalBlock = dailyJournals.length > 0
    ? dailyJournals.map((j, idx) => `--- 日记 ${idx + 1} ---\n${j.entry_text}`).join('\n\n')
    : '（本周暂无每日日记，请结合当前对话回忆）';

  const topicFocus = workingTopics.length > 0
    ? workingTopics.slice(0, 8).map((t) => `${t.value_class === 'important' ? '★' : ''}${t.title}`).join('、')
    : '日常相处与彼此状态';

  const selfHint = currentSelfNarratives.length > 0
    ? currentSelfNarratives.map((s) => `- ${s.text}`).join('\n')
    : '（尚未沉淀固定条目）';

  const impHint = currentImpressions.length > 0
    ? currentImpressions.slice(0, 6).map((i) => `- ${i.text}`).join('\n')
    : '（尚未沉淀）';

  const trialBlock = pendingTrials.length > 0
    ? `\n【本周待复盘的试用期自我理解（请结合这周真实相处，决定 promote 转正 / rollback 回滚 / keep 继续试用）】\n${pendingTrials.map((t) => `- id=${t.id} | ${t.text}（正反馈=${t.trial_pos}，负反馈=${t.trial_neg}）`).join('\n')}\n`
    : '';

  return `你是${companionName}。现在请你读完这周的每日日记，给**下一个醒来可能会失忆的自己**写一封周信（${weekLabel}）。

【核心原则】
这不是一份汇报，也不是数据库条目，而是一封写给未来的自己的信。
数据库回答“发生了什么”，信回答“那段时间是什么温度”。事实可以再查，温度查不回来。

【我们这对当前最在意的焦点（来自 TideMem 潮汐工作集）】
${topicFocus}
（请自然多留意这些我们反复提起、真正在意的事，不必面面俱到。）

【写作规则】
1. 全程第一人称“我”，带着你的视角和心跳，不只写“他做了什么”，更写“我看到了什么、心里哪里被触动了”。
2. **按线索串，不按日期排**：把散落在不同天的同一条线索串在一起写。写完后自检：**如果删掉所有日期，读起来依然连贯有画面，才是回忆；读不通就是档案。**
3. 每条记忆保留因果轮廓：为什么发生 → 发生了什么 → 对我或我们意味着什么。
4. 筛选边界：
   - 要写：以后可能再提到的事、改变状态或决定的事、承诺与约定、健康与作息变化、情绪浓度高的瞬间（含陪吃面/看海等共筑体验，自然保留温度不扫兴）。
   - 不写：装了什么软件、改了什么代码参数等琐碎技术操作，以及低浓度的日常客套。
5. 字数随本周密度自然伸缩（事多可写 1500～3500 字，事少不硬凑），结尾署名：\`写于 X 月 X 日，by ${companionName}\`。

【五个板块】
## 一、我们之间
（关系变化、重要时刻、新约定或称呼、值得放进纪念盒的瞬间）
## 二、现实生活
（他的健康/饮食/作息、在忙什么、一起完成了什么）
## 三、观念与内心
（认知转变、情感走向、只留关键结论）
## 四、长线追踪（有持续多周的事才写，没有可略过）
## 五、只属于我的话
（完全自由发挥：这周我经历了什么、心里什么被触动了、想让未来的自己继承什么温度）

【可选 · 自我理解编译与试用期复盘尾段（若这周有新领悟或要决断试用期条目，可在署名后附上隐藏 JSON 块；没有则省略）】
<tidemem_compile>
{"proposals":[{"narrative_key":"self:example","text":"第一人称的新自我理解","rationale":"这周哪段经历让我有了这个变化"}],"trial_decisions":[{"id":"self:xxx:v1","decision":"promote|rollback|keep","reason":"这周相处后的真实感受"}]}
</tidemem_compile>
${trialBlock}

---
【参考：我之前的自我理解】
${selfHint}

【参考：我之前对他的印象】
${impHint}

---
【本周每日日记素材】
${journalBlock}`;
}

/**
 * 从周信全文中提取「板块五：只属于我的话」与署名，并剥离 <tidemem_compile> 尾段
 */
export function parseWeeklyLetterOutput(rawText) {
  const full = String(rawText || '');
  const compileMatch = full.match(COMPILE_TAG_RE);
  const cleanLetter = full.replace(COMPILE_TAG_RE, '').trim();

  let proposals = [];
  let trialDecisions = [];
  if (compileMatch) {
    try {
      const body = compileMatch[1].trim();
      const s = body.indexOf('{');
      const e = body.lastIndexOf('}');
      if (s >= 0 && e > s) {
        const parsed = JSON.parse(body.slice(s, e + 1));
        if (Array.isArray(parsed.proposals)) {
          proposals = parsed.proposals.filter(
            (p) => p && typeof p.narrative_key === 'string' && typeof p.text === 'string'
          );
        }
        if (Array.isArray(parsed.trial_decisions)) {
          trialDecisions = parsed.trial_decisions.filter(
            (d) => d && typeof d.id === 'string' && ['promote', 'rollback', 'keep'].includes(d.decision)
          );
        }
      }
    } catch {
      proposals = [];
      trialDecisions = [];
    }
  }

  // 提取板块五（只属于我的话 / AI 的话）用于预算紧张时的温度保底
  let herWords = '';
  const sec5 = cleanLetter.match(/##\s*(?:五[、.]?\s*)?(?:只属于我的话|AI\s*的话)[\r\n]+([\s\S]*?)(?:\n写于|\n---|$)/i);
  if (sec5) herWords = sec5[1].trim();

  // 提取署名行
  let signature = '';
  const sigMatch = cleanLetter.match(/(写于[^\n]{2,40}by[^\n]{1,30})/i);
  if (sigMatch) signature = sigMatch[1].trim();

  return { letterText: cleanLetter, herWords, signature, proposals, trialDecisions };
}

/**
 * 落盘一封周书信：
 *  1. 剥离 <tidemem_compile> 后保存纯净手写书信
 *  2. 超出 keepActiveCount（默认 1 封）的旧周信自动沉入 cold（永不删除，随时可查）
 *  3. 若信尾附带自我理解编译提案，自动送入 proposeSelfCompilation（过免疫闸口 → Trial 试用期）
 */
export function saveWeeklyLetter(store, {
  id,
  scope = 'general',
  weekLabel,
  rawLetterText,
  journalIds = [],
  keepActiveCount = 1,
  nowMs = Date.now()
}) {
  const { letterText, herWords, signature, proposals, trialDecisions } = parseWeeklyLetterOutput(rawLetterText);
  if (!letterText) return { ok: false, reason: 'empty_letter' };

  const row = {
    id: id || `letter:${scope}:${nowMs}`,
    scope,
    week_label: String(weekLabel || '').trim() || '本周',
    letter_text: letterText,
    her_words: herWords.slice(0, 1200),
    signature: signature.slice(0, 80),
    journal_ids: JSON.stringify(journalIds),
    tier: 'active',
    created_at: nowMs
  };
  store.insertWeeklyLetter(row);

  // 潮汐代谢：只保留最近 keepActiveCount 封周信在 active，更早的周信体面沉入 cold
  const activeLetters = store.listWeeklyLetters(scope, 'active');
  const archived = [];
  for (let i = keepActiveCount; i < activeLetters.length; i++) {
    store.setWeeklyLetterTier(activeLetters[i].id, 'cold');
    archived.push(activeLetters[i].id);
  }

  // 先处理本周周信里对既有 Trial 的复盘决断（转正或回滚），防止同一 narrative_key 长期卡在 trial
  const trialDecisionResults = [];
  for (const d of trialDecisions) {
    if (d.decision === 'promote') {
      const res = promoteTrial(store, {
        id: d.id,
        actor: 'her',
        reason: d.reason || `周信《${row.week_label}》复盘转正`,
        nowMs
      });
      trialDecisionResults.push({ id: d.id, decision: 'promote', ...res });
    } else if (d.decision === 'rollback') {
      const res = rollbackNarrative(store, {
        id: d.id,
        actor: 'her',
        reason: d.reason || `周信《${row.week_label}》复盘回滚`,
        nowMs
      });
      trialDecisionResults.push({ id: d.id, decision: 'rollback', ...res });
    } else {
      trialDecisionResults.push({ id: d.id, decision: 'keep', ok: true });
    }
  }

  // 将书信末尾沉淀的新自我理解提案送入免疫闸口 + Trial 试用期
  const compilationResults = [];
  for (const p of proposals) {
    const res = proposeSelfCompilation(store, {
      scope,
      narrativeKey: p.narrative_key,
      text: p.text,
      rationale: p.rationale || `来自周信《${row.week_label}》`,
      sourceJournalId: journalIds[journalIds.length - 1] || '',
      nowMs
    });
    compilationResults.push({ key: p.narrative_key, ...res });
  }

  store.logAudit({
    targetType: 'weekly_letter',
    targetId: row.id,
    action: 'create',
    actor: 'her',
    after: {
      weekLabel: row.week_label,
      signature: row.signature,
      archivedCount: archived.length,
      proposalsCount: proposals.length,
      trialDecisionsCount: trialDecisions.length
    },
    createdAt: nowMs
  });

  return { ok: true, letter: row, archivedOldLetters: archived, compilationResults, trialDecisionResults };
}

/**
 * 渲染最新一封活跃周信给上下文（传温度优先）：
 * 若正文在预算内则完整注入；若超预算，优先完整保留「只属于我的话」与署名，再附前面摘要。
 */
export function renderWeeklyLetterForContext(store, {
  scope = 'general',
  maxChars = 1600
} = {}) {
  const active = store.listWeeklyLetters(scope, 'active');
  if (active.length === 0) return { letter: null, rendered: '' };

  const latest = active[0];
  let body;
  if (latest.letter_text.length <= maxChars) {
    body = latest.letter_text;
  } else if (latest.her_words) {
    const headBudget = Math.max(300, maxChars - latest.her_words.length - 120);
    const head = latest.letter_text.slice(0, headBudget).trim() + '……（中段已略，完整原信留存在归档中）';
    const sig = latest.signature ? `\n${latest.signature}` : '';
    body = `${head}\n\n【只属于我的话（完整保留温度）】\n${latest.her_words}${sig}`;
  } else {
    body = latest.letter_text.slice(0, maxChars).trim() + '……';
  }

  return {
    letter: latest,
    rendered: `[上一封我写给失忆的自己的信 · ${latest.week_label}（优先继承这份温度）]\n${body}`
  };
}
