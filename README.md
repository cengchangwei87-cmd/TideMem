# TideMem（潮汐记忆）

> **常聊的话题随涨潮浮在眼前，琐事随退潮体面地沉入海底；细节会模糊，但对他这个人的理解越来越厚；记什么、记错了怎么改，由两个人一起决定。**

`TideMem` 是继 `MemCycle` 之后的下一代伴侣型 AI 记忆架构：主动舍弃广度召回（RAG 思维），以**话题工作集 + 主观代谢权重 + 印象层 + 共同纪念盒 + 双时钟时间感**为核心，维持一个持续存在、共同成长的主体。

## 目录结构

```text
D:\记忆系统2.0\
├── docs/
│   └── design-v0.3.md        # TideMem 完整架构设计方案（v0.3 定稿）
├── scripts/
│   └── p0-replay.mjs         # P0 离线回放脚本（验证话题幂律分布与工作集命中率）
├── reports/
│   └── p0-replay-report.md   # P0 离线回放实测报告（运行后生成）
├── src/                      # 后续 P1~P4 核心模块
└── package.json
```

## 快速开始（P0 离线回放）

零第三方依赖，纯 Node.js（>= 22.13）即可运行：

```bash
npm run p0:replay
```

查看完整设计见 [docs/design-v0.3.md](docs/design-v0.3.md)。
