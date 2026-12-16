# TideMem（潮汐记忆）v0.8.0

> **数据库回答「发生了什么」，信回答「那段时间是什么温度」。**
> 常聊的话题随涨潮浮在眼前，琐事随退潮体面沉入海底；细节会模糊，但对你的理解越来越厚；她以第一人称写信给未来的自己，记什么、记错了怎么改，由两个人共同决定。

`TideMem` 融合了四重设计精华（零第三方生产依赖，纯 Node.js `>= 22.13` 原生 `node:sqlite`）：
- **古法书信灵魂（`src/letters.mjs`）**：日日记 → 周书信（写给下一个失忆的自己的信，删掉日期仍读得通，预算紧张时优先完整保留「只属于我的话」传温度，旧周信随潮汐沉入冷区永不删除）
- **TideMem 潮汐工作集与共同雕刻（`src/time-sense.mjs`、`src/next-action.mjs`、`src/impressions.mjs`、`src/keepsakes.mjs`、`src/topics.mjs`）**：L0 双时钟时间感与现实近况、L1 双方平等权限纪念盒、L2 允许吐槽与透明演变轨迹的主观印象、L3 去语气防黑洞 ACT-R 话题浮沉
- **dsh-soul 受控演化（`src/self-compile.mjs`）**：第一人称反刍日记 → 自我理解经验编译 → Trial 试用期激活 → 按性质记录相处反馈（绝不凭次数自动撤回迎合）→ 经主体反思 + 转正免疫检查后转正 / 一键无损回滚
- **持续理解轨迹（`src/impressions.mjs`）**：印象纠偏记录关联经历引用（`evidence_refs`）与修订缘由（`reason`），让每次变化有来龙去脉
- **MemCycle 免疫守卫（`src/guards.mjs`）**：防驯化人格底线锁、现实极性防反转（尊重“陪吃面/共看海”等情感共筑想象，绝不做扫兴的想象警察）、任务查询硬短路

## 目录结构

```text
TideMem/
├── docs/
│   ├── design-v0.3.md             # 话题工作集与共同雕刻完整设计方案
│   └── design-v0.4-fusion.md      # 三合一融合与第一人称演化架构说明
├── public/
│   └── index.html                 # WebGL GLSL 焦散海面 + 物理浮标 + 液态玻璃工作台
├── src/
│   ├── store.mjs                  # 原生 node:sqlite 存储层与共同雕刻审计
│   ├── guards.mjs                 # 防驯化、现实极性防反转与任务查询硬隔离
│   ├── time-sense.mjs             # L0 时间感知信号（开口瞬间将间隔翻译为心境）
│   ├── next-action.mjs            # L0 瞬时接续（2h 降级 / 24h 过期 / 3 轮升级线索）
│   ├── p1-context.mjs             # L0 当下层上下文组装
│   ├── impressions.mjs            # L2 主观印象层与双向透明纠偏轨迹
│   ├── keepsakes.mjs              # L1 双方平等权限海边纪念盒（原话永不改写）
│   ├── topics.mjs                 # L3 ACT-R 话题工作集（去语气防黑洞 + 滞回 + 冷区找回）
│   ├── self-compile.mjs           # 第一人称反刍手记 + 版本化自我编译与试用回滚
│   ├── letters.mjs                # 古法日→周书信管线、温度优先注入与周信 Trial 复盘闭环
│   ├── recall.mjs                 # 极简冷区只读查询（SQLite FTS5 + CJK 2-gram + 可选向量）
│   ├── redact.mjs                 # 连带彻底遗忘引擎（PRAGMA secure_delete + FTS5 清零 + 零泄漏审计）
│   ├── maintenance.mjs            # 轻量每日维护（热路径剥离的过期近况清理与 60 天 stale 标记）
│   ├── session-hygiene.mjs        # 短期上下文卫生层（隔离 OOC 客服腔与连续复读防中毒）
│   ├── dreaming.mjs               # 离线巩固编排器（每日合碎片/复核 + 每周周信/Trial 决断/底片抽查）
│   └── context-assembler.mjs      # 统一上下文拼装器（静/动态分层吃满 Prompt Cache + 温度优先）
├── scripts/
│   ├── p0-replay.mjs              # P0 离线回放脚本（会话段 + 语义向量）
│   ├── p0-v3-topic-replay.mjs     # P0-v3 去语气干货主题 + 氛围过滤回放
│   └── export-anon-sequence.mjs   # 导出完全脱敏的话题时序 JSON
└── test/                          # Node 原生单测（36 / 36 全通过）
```

## 快速运行测试

```bash
node --test test/*.test.mjs
```

交互式前端原型可直接用浏览器打开 `public/index.html` 体验。
