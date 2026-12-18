# 结构化信息库 · 学习笔记与设计方案

> 用途：把本插件的「知识图谱」替换为「结构化信息库」的**学习笔记 + 实现蓝本**。
> 依据：GitHub 上主流 Agent 长期记忆/知识库方案的调研（2026-12-03）。
> 约束（用户已定）：
> - **存放沿用原知识图谱**：插件数据目录 `$DSH_HOME/context-manager/`，不写用户工作区。
> - **不做定期整理/去重/合并**：后续由「做梦机制」统一解决，本笔记不涉及。
> - 信息库由我们自己实现，参考下列资源的设计，不引入外部重型依赖（向量库/embedding）。

---

## 一、调研：四种主流范式

### 1. Memory Bank（固定分节 Markdown 文件）
来源：codekit `templates/skills/memory-bank/SKILL.md`、claude-memory-bank-cli、RooFlow Memory Bank（1.2k star）。

结构（固定 6 个核心文件，层层依赖）：
```
memory-bank/
├── projectbrief.md   # 项目是什么/核心需求/范围（基础，source of truth）
├── productContext.md # 为什么存在/解决什么问题/体验目标
├── activeContext.md  # 当前在做什么/最近变化/下一步/阻塞（最常更新）
├── systemPatterns.md # 架构/设计模式/组件关系
├── techContext.md    # 技术栈/约束/依赖
└── progress.md       # 已完成/进行中/计划/已知问题
```
规则：会话开始**按序读全部**；工作中持续更新 activeContext/progress；文件要**可扫读、最新、准确、能据此续作**。

可借鉴：**固定分节**（每类信息一个明确去处）、**activeContext**（当前状态是一等公民）、**progress**（已完成/进行中）。

### 2. 结构化笔记知识库（Markdown + YAML frontmatter + observations + relations）
来源：Basic Memory 笔记规范（skillhub）、Knowns（.knowns/，Markdown+frontmatter）、Memory Graph。

每篇笔记 = 一个实体：
```markdown
---
title: API Design Decisions      # 实体名（图节点，唯一标识）
tags: [api, architecture]         # 检索/过滤
type: note                        # 类型（可自定义 schema）
permalink: api-design-decisions   # 稳定地址（memory://…）
---
（正文：背景、动机、推理、取舍——完整叙述，不是要点堆砌）

## Observations                 # 事实原子（每条一个事实）
- [decision] Use REST over GraphQL for simplicity #api
- [risk] Rate limiting needed for public endpoints
- [decision] @effective:2026-06-10 缓存层用 Redis

## Relations                    # 有向边（结构化关系）
- depends_on [[Authentication System]]
- replaces [[Old Auth Design]]
```
关键设计：
- **`[category]` 自由分类**：事实带语义类别（decision/risk/requirement/technique/status…）。
- **`[[wiki-link]]` 自动建边**：实体间关系是自然写出的，不是事后补的。
- **时间限定 `@effective/@valid/@occurred/@due`**：事实有**有效期**；事实变化时**关闭旧区间、开新区间**，而不是删除——历史仍可查。
- **memory:// URL + context 遍历**：按 permalink 寻址，沿关系扩展。
- **写前先搜索去重、增量编辑**：避免重复实体。

可借鉴：**frontmatter 元数据**（title/type/permalink）、**事实原子带类别**、**时间限定**、**稳定地址**。

### 3. 枢纽 + 文档树（hub → docs）
来源：repo-brain（AGENTS.md 枢纽 + docs/ 树）、llm-knowledge-base（wiki/_index.md + _review.md 间隔重复）。

规则：**先读 hub/index**（每个条目一行，永远最新），**再按需读具体文档**。索引本身就是信息库的"目录页"。

可借鉴：**索引是独立的一等公民**（不是搜索的副产品），**每条一行、始终最新**，是省 token 的关键。

### 4. 重型记忆（向量 + 图，mem0 / Graphiti / mnem）
需要 embedding 与向量库，检索强但重、难审计。**不采用**（项目事实量级小、需要可读可审计）。

---

## 二、设计原则（从调研提炼）

1. **信息库 = 页面 + 分节 + 索引**，不是"无边界的图"。模型使用路径是：`index（看全貌）→ digest（看某页分节）→ read（读整页）→ search（兜底）→ evidence（取原文）`。
2. **每个事实有明确去处**（页面 × 分节），而不是散落在节点里。
3. **元数据显式化**：标题、类型、来源、置信度、时间、状态。
4. **时间限定是一等字段**：`validFrom/validTo`，为后续做梦机制（过期/取代/合并）铺路。
5. **索引轻量且常新**：`index` 只给目录（每页一行 + 计数 + 更新时间），不展开内容。
6. **不推翻现有数据**：现有 facts 就是"事实原子"，信息库是它们的**组织方式与访问接口**。

---

## 三、本插件的信息库设计

### 3.1 数据模型

```
项目（project，沿用现有 project.key）
└── 信息库（knowledge base）
    ├── index：项目级枢纽（概述 + 页面目录 + 统计）
    └── pages[]：页面（一个项目/模块/主题一个页面）
        ├── id：稳定 slug（由 scopePath 派生）
        ├── title：页面标题（scopePath 最后一段，可被 AI 命名）
        ├── scopePath：项目层级路径，如 ["context-manager","host","scan"]
        ├── summary：一句话概述（可选）
        ├── updatedAt
        └── sections：固定分节（每节是条目列表）
            ├── requirements 需求与目标
            ├── constraints  约束与规则
            ├── structure    项目结构
            ├── decisions    关键决策
            ├── results      交付结果
            ├── interfaces   接口契约
            ├── conventions  约定与规范
            └── active       当前状态/进行中（新增）
                └── entries[]：条目
                    ├── id：稳定哈希（text+scope+section+source）
                    ├── text：事实陈述
                    ├── confidence：high/medium/low
                    ├── status：active/superseded/archived
                    ├── validFrom / validTo：时间限定（新增，可空）
                    ├── source：{sessionId, turn, cardId, at}
                    └── updatedAt
```

**与现有 KG 的映射**（关键：数据层复用，不重写存储）：

| 信息库 | 现有 KG |
|---|---|
| entry（条目） | `fact`（statement → text） |
| section（分节） | `fact.kind`（7 类长期 + `active`/`error`/`tool` 临时；`pending` 仅兼容旧数据） |
| page（页面） | `fact.scopePath` 分组（同一路径的事实归为一页） |
| page.title | scopePath 最后一段（可 AI 命名） |
| relations | 相关页由 `kbReadPage` 的同父/子页面派生（原 `edges` 已删除） |
| validFrom/validTo | 新增字段（extract 可填） |
| index | 新增：由 pages 派生的目录视图 |

### 3.2 工具（模型可见接口）

替换现有 4 个 KG 工具为 5 个信息库工具：

| 工具 | 作用 | 输出量级 |
|---|---|---|
| `knowledge_index` | 项目信息库目录：概述 + 每页一行（title/scope/各节计数/更新时间） | ~200 tokens |
| `knowledge_digest(scope)` | 某页面的结构化分节摘要（分节 + 条目，不含证据原文） | 中 |
| `knowledge_read(noteId)` | 读完整页面（全部条目 + 元数据 + 相关页链接） | 大（有界） |
| `knowledge_search(query)` | 关键词检索条目（兜底，返回所属页面/分节） | 中 |
| `knowledge_evidence(ids)` | 取条目的原文证据摘录（有界） | 有界 |

**移除 `knowledge_neighbors`**：图遍历不再是主路径；`knowledge_digest` 的分节视图 + `scope` 层级已覆盖"看相关"。

### 3.3 抽取（extract.js）

初版设计：仍由 AI 每轮抽取项目级事实，输出**信息库条目**（v18 起输出通道化为 `{facts,temp,state,remove}`，见第五节）：
- `page`（scopePath + title）
- `section`（7 类长期 + 临时观察）
- `text`、`confidence`
- `validFrom/validTo`（模型可标注"自 X 起生效/已被 Y 取代"）
- `source`（turn/cardId）

prompt 增加"当前状态"类：进行中、下一步、未完成的决策。

### 3.4 归档与系统提示

- `autoArchive` 机制不变（覆盖证明仍按 turn），但 marker 文案从「已归档为知识图谱」改为「已归档为结构化信息库」。
- 系统提示 `KNOWLEDGE_GRAPH_GUIDE` → `KNOWLEDGE_BASE_GUIDE`：教模型走 `index → digest → read → search → evidence` 路径。

### 3.5 不做什么

- 不做定期整理/去重/合并/supersede 自动判定（留给做梦机制）。
- 不写用户工作区。
- 不引入向量库/embedding。

---

## 四、实现步骤（蓝本）

1. `lib/kb.js`：信息库核心——pages/index/digest/read/search 纯函数视图。
2. `lib/kb-tools.js`：5 个模型工具。
3. `lib/extract.js`：输出补 `validFrom/validTo` + `active` 分节。
4. `lib/actions.js`：`kgSearch/kgScope/kgEvidence` → `kbIndex/kbDigest/kbRead/kbSearch/kbEvidence`；`kgIndexPending` 写条目（底层仍是 facts）。
5. `lib/impl.js`：装配 kb 工具 + 新系统提示。
6. `lib/kg-archive.js`：marker 文案改为信息库。
7. 测试：kb 核心 + 工具 + 迁移 + verification 适配。
8. 热重载验证 + 工具实测。

> 迁移策略：读取旧 `kg`（facts/turns），把 facts 按 scopePath+kind 归入 pages，保留 turns 覆盖证明；旧 `edges/scopes` 字段读取时忽略。不丢历史数据。

---

## 五、v18：方案 A —— 状态卡独立 + 临时条目显式生命周期（2026-12-18）

- **状态卡**不再作为 facts 条目：存 `kg.current[sessionId]`，每会话一张、覆盖写、完整字段（currentTask/pending/lastError/artifacts），
  记录来源轮次、来源通道（ai/repair/fallback）与校验结果；不经过 `mergeFacts`/prune，不做 80 字压缩。
  信息库提供独立页 `__current__`（当前状态（本会话）），在目录中置顶并带 `【当前】` 标签。
- **临时观察**复用 facts，但显式带 `temporary / ownerSessionId / lastSeenTurn`；kind 收窄为 active/error/tool，
  待办归状态卡管理（旧 `pending` kind 仅兼容读取与清理）。所有 remove/TTL/摘要只作用于本会话 owner。
- **删除可验证**：物理删除前写入有界 `kg.lifecycle` 墓碑；`knowledge_evidence` 通过墓碑回指 turn/cardId，
  并补齐工具调用/结果摘录；删除后清理 `turns[*].factIds`。原文日志仍完整保留。
- **抽取通道化**：输出 `{facts, temp, state, remove}`；状态卡仅由含最新轮的批次产出，校验结构 + 来源轮次；
  修复携带缺失字段与原卡且 `retries=0`；兜底卡显式记录 source/fallback，不再伪装正常卡。
- **发现与视图**：归档 marker、静态说明、工具描述给出恒定指针 `knowledge_read("__current__")`；不注入状态内容。
  临时/当前标签与更新时间可见；索引缓存提示明确可能落后于刚写入的条目。
