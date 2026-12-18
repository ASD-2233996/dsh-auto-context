# dsh-auto-context（上下文管理）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.19%20%7C%7C%20%3E%3D24-brightgreen)](package.json)
[![DSH](https://img.shields.io/badge/dsh-0.2.x%20%7C%200.3.x-8A2BE2)](https://github.com/deepseek-ai/deepseek-harness)
[![npm](https://img.shields.io/npm/v/@asd2233996%2Fdsh-auto-context?label=npm)](https://www.npmjs.com/package/@asd2233996/dsh-auto-context)
[![CI](https://github.com/ASD-2233996/dsh-auto-context/actions/workflows/ci.yml/badge.svg)](https://github.com/ASD-2233996/dsh-auto-context/actions/workflows/ci.yml)

**中文** | [English](README.en.md)

DeepSeek Harness 的正式（持久化）插件：**完全自动、交给 AI 的上下文精简，没有界面。**

对话页面保持宿主原生的**「对话」「轨迹」两个 tab，不新增任何页面、按钮或开关。**
插件在后台把「即将发给云端的历史」切成粗粒度的阶段卡，由 AI 判定每张卡的重要度，
自动精简掉过时内容——**会话记录与人类可见的对话完整保留**。模型可以用 `context_recall`
按需取回被精简的原文，也可以用 5 个 `knowledge_*` 工具检索结构化信息库里的项目级持久事实、
临时观察条目和本会话状态卡。

> **context-manager：装上就忘的上下文管理。零界面、零操作、零打扰——自动精简、自动归档、自动提炼信息库，让上下文占用一直保持在低位。**

## 产品简介

dsh-auto-context 插件，做自动的上下文管理，插件自动把历史切成阶段卡，由 AI 判定重要度并精简过时内容，同时把更早的轮次提炼成「项目 → 页面 → 分节 → 条目」的结构化信息库；原始会话完整保留，模型可用 context_recall 取回原文、用 5 个 knowledge_* 工具检索信息库，从而在单对话跑完整轮工程的同时把上下文占用压低许多，避免了频繁更换对话以及重复交代信息（或者说自己动手去写一个工作区级别的文档。）MIT 协议，npm 一键安装。

传统的解决方案是采用一个工作区级别的文档来进行交接，每一个对话都会修改这个文档。

在这个插件中，只有当前轮和最近一轮的信息得到保留，再往前的信息则会由智能体自动化地抽取事实并存入信息库。

判断轮次、抽取事实、信息库设计等具体细节都交给了 AI。如果你使用的是性能较差的模型的话，可能需要在这方面进行更多的规范；但如果 AI 性能较好的话，可以只保留一个大致结构，而不必去给太多的约束。

信息库作为一个工具而交给了 agent。

这个插件是完全自动化的，装完插件之后不需要有任何操作就可以启用。

> ## 设计哲学（2026-12-02 用户定稿 · 常驻上下文）
>
> 考虑到 AI 模型的极大进步，**用户不应该介入上下文管理，而是完全自动化**；
> 而且这个自动化要**交给 AI**，而不是写死规则与阈值——哪怕现在效果不好，
> 随着基模迅速进步，未来效果也会足够好。**越好的 AI 给的约束越少，而越应该只指明明确的方向。**
>
> 我们要做的是：**用户只要装上这个插件，就会发现他们的上下文占用一直都不高。**
>
> 这段话同时写进了：
> 1. 宿主注入给模型的 `systemPrompt` 常驻上下文（`lib/impl.js` 的 `AUTONOMY_PHILOSOPHY`）；
> 2. 本 README 顶部（后续开发的常驻方向标）；
> 3. 本插件「无界面、零操作」的形态本身（没有 tab、按钮或面板）。

## 安装

**要求**

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) `>=0.2.0 <0.4.0`（1.17.0 在 `0.3.0-rc.2` 上实测；上一版在 `0.2.1-rc.2` 上实测）
- Node.js `^22.19.0 || >=24.0.0`

**从 npm 一键安装（推荐）**

```bash
dsh plugin --profile web add @asd2233996/dsh-auto-context
```

**从 GitHub 安装（源码 / 最新）**

```bash
dsh plugin --profile web add github:ASD-2233996/dsh-auto-context
```

**从本地目录安装（开发调试）**

```bash
git clone https://github.com/ASD-2233996/dsh-auto-context.git
dsh plugin --profile web add ./dsh-auto-context
```

安装或升级完成后**重启一次 dsh**：本插件是 bundle 插件（`dsh.bundle.patch`），组合层在启动时装配，重启后才生效。

**验证安装**

```bash
# 应看到 - id: context-manager 和紧随其后的 name: '@asd2233996/dsh-auto-context'
dsh --profile web --dump-config | grep -n -A1 "id: context-manager"
```

或查看 profile 的 `package.json`：`dsh.profile.bundles` 中出现 `@asd2233996/dsh-auto-context`。
正常启动日志里不应出现 `entry did not activate` 警告。
重启后对话页面仍然只有宿主原生的「对话」「轨迹」两个 tab——插件没有界面，不需要任何操作，自动开始工作。

> 插件本体没有构建步骤，`lib/` 就是可直接运行的产物；也可以把它当作普通 cordis 插件，在 profile 的 `cordis.patch.yml` 中手动挂载 `- id: context-manager` + `name: '@asd2233996/dsh-auto-context'` 行。

## 特性

- **零界面、零操作**：不新增 tab / 按钮 / 面板 / HTTP 接口，装上即生效；
- **每轮结束自动评估**：`turn/end` 后 2.5s 防抖执行一次自动精简评估（用已有分析，零 LLM 调用）；
- **AI 判定重要度**：important / keep / noisy 三档，重要的自动进常驻区，当前轮永远受保护；
- **自动精简**：按重要度从低到高、从大卡开始丢弃，surface 用一行占位替换，**原始会话完整保留**；
- **结构化信息库（长期记忆）**：旧轮次折叠为归档 marker，并把项目级持久事实提炼进
  「项目 → 页面 → 分节 → 条目」的信息库，模型按需检索；
- **当前状态卡 + 临时观察条目**：每轮抽取产生本会话状态卡
  （`currentTask / pending / lastError / artifacts`，独立存储、覆盖写），工具只记录调用与结果摘要；
  临时条目按会话隔离，可由 AI 删除或按保留轮数兜底回收，删除前写墓碑以便取回原文；
  状态卡与临时条目都不注入每轮上下文，只在模型按需查询时出现；
- **随时可恢复**：`context_recall` 按卡片 id 取回被精简的完整原文；
- **失败静默（fail-open）**：任何后台失败只记日志，绝不阻塞对话、绝不打扰用户。

## 触发条件（用户零介入）

| # | 触发条件 | 行为 | 成本 |
|---|---|---|---|
| ① | **每轮结束**（`turn/end`，2.5s 防抖） | 执行一次自动精简评估：用已有分析把「可丢 + 非常驻 + 非当前轮」的卡按重要度压回目标内；低于目标则只记录检查时间 | 零 LLM |
| ② | **占用超过 `autoPruneTargetPercent`**（默认 40%） | 立即触发 AI 分析，分析完成后自动精简到目标以内 | 一次分类调用（有哈希缓存，只分析新卡） |
| ②' | **空闲超过 `autoPruneIdleAfterMs`**（默认 5 分钟） | 用户停手后把占用进一步压到 `autoPruneIdleTargetPercent`（默认 25%）——停得越久占用越低 | 零 LLM（用已有分析） |
| ③ | 累计用量越过 `autoScanAfterTokens`（默认 1000 万） | 兜底触发一次 AI 分析（兼容旧语义） | 同上 |

> 注意：① 与 ② 是**组合关系**——轮末先用已有分析做一次零成本评估：
> 占用超过 `autoPruneTargetPercent`（默认 40%）时才按重要度丢卡；
> 低于目标时不会为了「把已经很低的占用再压低」而误删有价值的历史。
> 触发条件 ①/②/②' 均有测试覆盖（见「测试」）。

## 自动流程

1. **自动跟踪**：任何会话在第一次 `turn/end` 时自动 `tracked`（无需用户打开任何面板）。
2. **AI 判定**：扫描时模型给每张阶段卡打 importance（important / keep / noisy）与种类；
   AI 判为重要的分组自动进入常驻区（`autoPins`），当前轮卡片受保护。
3. **自动精简**：`pruneToTarget(target)` 把可丢卡按 tokens 从大到小丢弃（surface 占位替换，
   原始会话事件完整保留），直到占用回到目标。
4. **每轮自动归档（KG）**：事实抽取成功后，把最近一轮之外的旧轮次折叠为信息库入口 marker
   （`kgAutoArchive`，默认开），这是「每轮结束」时占用大幅下降的主要来源。
5. **丢卡后补抽信息库**：自动精简触发丢卡后，会再补一次 KG 抽取
   （`triggerKgBackfill` → `scheduleKgExtract` → AI 抽取 → 写信息库 + 自动归档）。关键在于
   **KG 抽取的数据源是原始会话事件而不是 surface 卡片**，所以被精简轮次的信息仍可被 AI
   提炼为持久事实入库；`context_recall` 也能随时取回被精简卡片的原文。
6. **记录状态**：每次自动精简写入 `state.autoPrune`（时间 / 节省 tokens / 卡片数 / 前后占比 /
   失败原因），供诊断与测试使用（无界面展示）。

失败语义：常驻/当前轮保护导致压不到目标时只记录 `autoPrune.error` 并写 warning 日志，
**绝不打扰用户、也不影响对话**（fail-open）。

## 配置（`cordis.patch.yml` 行 config，全部有安全默认值）

| 键 | 默认 | 说明 |
|---|---|---|
| `autoPrune` | `true` | 后台自动精简总开关 |
| `autoPruneTargetPercent` | `40` | **活跃水位**（对话进行中，每轮结束评估时压到这个值，10~95） |
| `autoPruneIdleTargetPercent` | `25` | **空闲水位**（用户停 `autoPruneIdleAfterMs` 无对话后压到这个值，5~95） |
| `autoPruneIdleAfterMs` | `300000` | 空闲精简触发前等待（毫秒，默认 5 分钟；0 关闭） |
| `autoScanAfterTokens` | `10_000_000` | 兜底 AI 分析阈值（触发条件 ③） |
| `autoScanOnOpen` | `true` | 兼容保留（无界面后没有调用入口，实际不再生效） |
| `protectLastTurn` | `true` | 保护当前轮卡片不被精简 |
| `maxPinned` / `autoPinMax` | `100` / `5` | 常驻区与 AI 自动固定上限 |
| `kgEnabled` / `kgAutoExtract` / `kgAutoArchive` | 均 `true` | 信息库长期记忆与每轮自动归档 |
| `kgTempKeepTurns` | `8` | 临时条目超过 N 轮未更新则兜底删除（AI 可更早判定移除） |

在 profile 的 `cordis.patch.yml` 中覆盖，例如：

```yaml
- id: context-manager
  name: '@asd2233996/dsh-auto-context'
  config:
    autoPruneTargetPercent: 30
    autoPruneIdleTargetPercent: 20
```

## 结构化信息库（替代原知识图谱）

设计蓝本：[`docs/structured-kb-notes.md`](docs/structured-kb-notes.md)（调研 Memory Bank /
Basic Memory / repo-brain 等 GitHub 方案后的学习笔记 + 实现设计）。
产品介绍：[`docs/product-introduction.md`](docs/product-introduction.md)。
1.17.0 的修改缘由：[`docs/why-1.17.0.md`](docs/why-1.17.0.md)（先说明遇到的问题，再说明为何选择状态卡与临时信息库方案）。

信息库把 AI 提炼的项目级持久事实组织为**「项目 → 页面（模块/主题）→ 分节 → 条目」**：

- 页面 = `scopePath`（如 `context-manager/host`），标题取路径最后一段。
- 分节固定 8 类：需求与目标 / 约束与规则 / 项目结构 / 关键决策 / 交付结果 / 接口契约 /
  约定与规范 / **当前状态**。
- 条目带 `confidence / status / validFrom / source`（`validFrom` 为后续「做梦机制」的时间限定铺路）。
- 存放沿用原 KG 位置：`$DSH_HOME/context-manager/kg/graphs/<projectKey>.json`（不写用户工作区）。

### 模型工具（不向用户展示，供 AI 使用）

访问路径：`index（目录）→ digest（某页分节）→ read（整页）→ search（兜底）→ evidence（原文）`。

| 工具 | 作用 |
|---|---|
| `knowledge_index` | 信息库目录：每页一行（标题/分节计数/更新时间），当前会话状态卡置顶 |
| `knowledge_digest(scope)` | 某页的结构化分节摘要 |
| `knowledge_read(id)` | 读完整页面（全部条目 + 相关页）；`knowledge_read("__current__")` 读当前会话状态卡 |
| `knowledge_search(query)` | 关键词检索条目（兜底，带页面/分节归属） |
| `knowledge_evidence(ids)` | 取条目的原文证据摘录（有界）；已删除的临时条目可通过墓碑回指原文 |
| `context_recall` | 按卡片 id 取回被精简的原文（有界） |

实现：`lib/kb.js`（纯函数视图层，输入现有 kg 输出信息库视图）+ `lib/kb-tools.js`（5 个工具）。

### 临时信息库与状态卡（v18 · 方案 A）

- **长期事实**仍只存项目级事实（需求/约束/结构/决策/结果/接口/约定），保持原 merge/prune 语义。
- **状态卡独立存储**在项目图的 `kg.current[sessionId]`，每会话一张，覆盖写，**不经过 `mergeFacts`、不占 facts、不按 80 字压缩**：
  完整保存 `currentTask / pending / lastError / artifacts`，以及来源轮次、来源（ai/repair/fallback）、校验结果与更新时间。
  通过 `knowledge_read("__current__")` 读取「当前状态（本会话）」独立页。
- **临时观察条目**仍复用 facts 以便检索，但显式带 `temporary / ownerSessionId / lastSeenTurn` 字段；
  kind 只取 `active / error / tool`（`pending` 由状态卡管理，`pending` kind 仅为旧数据兼容保留）。
- **会话隔离**：`summarizeTempEntries`、AI `remove`、TTL 都只处理本会话 owner 的条目；同项目多会话互不影响。
- **物理删除 + 墓碑**：AI 可在后续轮次输出 `remove`；超过 `kgTempKeepTurns`（默认 8）轮未再观察的条目按 `lastSeenTurn` 兜底删除；
  删除前写入有界 `kg.lifecycle` 墓碑（id/statement/owner/source/reason），`knowledge_evidence` 对已删 id 可用墓碑回指原文；
  删除后同步清理 `turns[*].factIds` 悬挂引用。原始会话日志始终不变。
- **抽取契约通道化**：一次请求输出 `{facts, temp, state, remove}`；只有包含最新轮的批次才产出状态卡；
  校验状态卡结构与来源轮次，不合格时携带缺失字段与原卡做一次 `stateOnly` 补抽（`retries=0`），仍失败才生成确定性兜底卡。
- **视图**：信息库当前状态独立页置顶；临时条目带 `【临时】`，当前状态带 `【当前】` 标签；搜索不因临时条目压过长期事实。
- **发现**：静态说明与归档 marker 给出恒定指针（`knowledge_read("__current__")`），不注入状态内容；`knowledge_index` 缓存提示明确可能落后。
- **不注入**：状态卡与临时条目仍不进入主 Agent 的每轮上下文。
原 `lib/kg-tools.js`、`knowledge_neighbors`（图遍历）与图谱的 `edges/scopes` 字段已移除；
旧数据文件里的 `edges/scopes` 字段读取时忽略。

## 插件结构

```
dsh-auto-context/
├── lib/
│   ├── index.js        # 插件入口 shim：name / inject / 动态加载 impl
│   ├── impl.js         # Host 装配：注册模型工具、注入静态 systemPrompt、监听 turn/end
│   ├── segments.js     # surface → 卡片模型（纯计算）
│   ├── groups.js       # 步骤单元 → 阶段卡（确定性切分）
│   ├── actions.js      # 精简事务、扫描调度、自动精简、recall/信息库查询
│   ├── store.js        # 每会话派生缓存（AI 结果 / 自动精简状态 / 开关）落盘
│   ├── scan.js         # 一次性 AI 分类、短标题、简介
│   ├── recall.js       # context_recall 模型工具
│   ├── graph.js        # 信息库数据核心：facts 归一化 / 合并 / 序列化
│   ├── extract.js      # AI 事实抽取（通道化输出）
│   ├── kg-store.js     # 项目级 KG 持久化（含 current/lifecycle）
│   ├── state-card.js   # 每会话状态卡归一化/校验/兜底（纯函数）
│   ├── temp-memory.js  # 临时条目会话归属/TTL/墓碑辅助（纯函数）
│   ├── memory-kinds.js # 临时条目与当前状态分节 kind 清单
│   ├── kg-archive.js   # 旧轮次折叠为归档 marker（纯函数）
│   ├── kb.js           # 结构化信息库视图（纯函数）
│   └── kb-tools.js     # 5 个 knowledge_* 模型工具
├── tests/              # node --test 测试（含 Host 装配与端到端验证）
├── docs/               # 设计笔记与产品介绍
├── locale/             # 插件列表展示文案（无界面后只用于标题/描述）
└── cordis.patch.yml    # 插件挂载与行配置
```

`lib/client.js`（浏览器半）与 `lib/api.js`（HTTP 接口层）已删除；`package.json` 也不再声明
`dsh.client`，插件不再注册任何 WebRoute。

## 数据与存储（无 HTTP 接口、无浏览器半）

- 数据目录：`$DSH_HOME/context-manager/`
  - `sessions/<sha256(sessionId) 前 32 位>.json`：每会话派生缓存（AI 结果、自动精简状态、开关），原子写 + `.bak`；
  - `context-manager.log`：追加式操作审计（只记动作与 id，不记对话正文）；
  - `kg/graphs/<projectKey>.json`：项目级信息库数据（含 `.bak` 与 `.corrupt-<ts>` 隔离文件）。
- **没有任何 HTTP 接口**：插件不调用 `ctx.webServer`，不注册路由；不对用户暴露页面或操作入口。
- 对外只通过宿主服务：注册模型工具（`context_recall` + 5 个 `knowledge_*`）、注入两段静态
  `systemPrompt`（设计哲学 + 信息库使用说明）、监听 `session/event` 的 `turn/end` 做后台自动化。
- **不写用户工作区、不新增网络请求**；原始会话日志与人类可见的对话完整保留。

## 测试

```bash
npm install
npm test
```

- 共 **220** 个用例，覆盖扫描/精简/归档/信息库/工具/宿主装配全链路；
- `tests/verification.test.mjs`：宿主行为全量验证（含自动精简/空闲精简/每轮自动精简等端到端用例）；
- `tests/impl.test.mjs`：Host 半装配（动态加载、模型工具注册、`turn/end` 自动分析）；
- `tests/kg-archive.test.mjs` / `tests/kg-archive-actions.test.mjs`：归档纯函数与 `manualArchive` 端到端；
- 其余按模块拆分：`groups` / `scan` / `extract` / `graph` / `kg-store` /
  `kb` / `kb-tools` / `memory` / `memory-integration` 等单测；
- 5 个旧 Host 集成测试文件已迁移到当前 DSH 的 `SessionStore` / `SessionData` API；
- 界面测试（`tests/client.test.mjs`）已随界面一起删除；生产不再注册任何 HTTP 路由，
  测试中也不保留路由模拟器（原 `tests/support/api-handler.mjs` 已删除）。

测试会动态 import 宿主包（`@deepseek-ai/*`）。仓库已在 `devDependencies` 中固定了对应版本，
因此 `npm install` 后可直接运行，不要求本机预先装好 DSH。

## 兼容性

| 依赖 | 版本 |
|---|---|
| DeepSeek Harness | `>=0.2.0 <0.4.0`（`engines.dsh`；1.17.0 在 `0.3.0-rc.2` 上实测） |
| Node.js | `^22.19.0 || >=24.0.0` |

插件只依赖宿主公开的 `tools` / `sessions` / `tokenMeter` / `sessionProjections` / `llm` /
`systemPrompt` 服务，不依赖任何第三方运行时依赖。

## 贡献

欢迎 Issue / PR。提交前请确保：

1. `npm install && npm test` 全绿（220 个用例）；
2. 不新增 HTTP 接口 / 浏览器半 / 网络请求；
3. 不把任何用户数据写入工作区或提交进仓库。

## 许可证

[MIT](LICENSE) © 2026 ASD-2233996
