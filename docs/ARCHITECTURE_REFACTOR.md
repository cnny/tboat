# TBoat 架构重构技术方案（合规止血 · 分布式群聊 · 四层正交全隐式记忆知识库）

> **文档状态**：Phase 1 架构与协议定稿（Source of Truth）  
> **适用范围**：`@tboat/protocol`、`@tboat/server`、`@tboat/connector`、`@tboat/desktop`、`@tboat/web`、`compose.yml`  
> **核心原则**：坚持 **Zero-LLM-Server** 与 **BYOS（自带订阅）** 定位，杜绝个人订阅跨人共用与后台静默空耗，构建零付费 API 成本的企业级四层正交记忆知识库与分布式本地执行群聊。

---

## 1. 重构背景与四大架构不变量

### 1.1 现状问题诊断

基于当前代码库审计，TBoat 存在四类必须立刻根治的结构性问题：

| 领域 | 现状代码位置 | 核心隐患 |
| --- | --- | --- |
| **合规红线（个人节点跨人派发）** | `apps/server/src/routes/sessions.ts`、`apps/server/src/services/skill-extraction.ts` (`pickOnlineNodeForTeam`)、`apps/server/src/routes/tasks.ts` | 群聊或任务可绑定某位成员的 `personal` 节点，当其他成员发送消息或触发任务流转时，服务端直接将 `node_dispatch_jobs` 派发到该成员的个人订阅节点执行，违背个人订阅不可跨人共享的合规边界。 |
| **配额空耗（后台冷启动自动提炼 Skill）** | `apps/server/src/routes/nodes.ts` (`turn_completed`)、`apps/server/src/routes/tasks.ts` (`task_done`)、`apps/desktop/src/main/enterprise/bridge.ts` (`autoExtractLocalSessions = true`) | 每次实质性对话结束或任务完成均自动入队 `skill_extract`，在端侧冷启动独立 CLI 进程消耗用户个人额度，信噪比低且不可控。 |
| **群聊单节点瓶颈与上下文膨胀** | `apps/server/src/routes/sessions.ts` (`POST /api/v1/sessions/:id/messages`)、`apps/desktop/src/renderer/components/GroupChatView.tsx` | 群聊仅由单一 `activeNodeId` 托管，缺少单调递增消息序号 `seq`，触发时重复拼接全量未读文本且强依赖跨人节点派发。 |
| **记忆体系扁平且无语义治理** | `apps/server/src/db/schema.ts` (`memories`)、`apps/server/src/services/memory-search.ts` | 仅有 `team` / `private` 两层与纯 `ILIKE` 词法检索；缺少项目/部门正交维度、本地向量语义召回、写前检索去重、置信度/印证度治理、代码变更过时检测与跨层自动晋升。 |

### 1.2 四大架构不变量（Hard Invariants）

1. **Zero-LLM-Server 铁律不变**：服务端绝不调用任何付费远程 LLM 或 Embedding API。所有文本向量化统一采用 **Scheme 2（本地免费 Embedding + pgvector）**，并在无 `pgvector` 扩展或离线测试环境下自动优雅降级。
2. **个人节点严格单主制（Strict Single-Owner Personal Node）**：`node.kind === 'personal'` 的节点**只允许**执行由其 `ownerUserId` 本人发起的作业；跨用户共享执行仅限团队运维部署的 `team_headless` 节点。
3. **Memory 和 Skill 按需提炼**。工作中的 Agent 可直接提名，桌面端在累计交互或空闲时批量检查未覆盖的工作。两条路径都允许零产出，保留热会话显式提取和人工编辑。
4. **严格四层正交与确定性治理**：移除旧 `'team'` scope 兼容别名与重复 MCP 工具别名（仅保留规范 `upsert_memory` 与 `private | project | department | company` 四层）；Memory 的 scope 分流完全由结构化上下文确定性决策，杜绝模型胡猜导致私密工作区内容泄露到共享空间。

---

## 2. 总体架构拓扑

```mermaid
flowchart TB
    subgraph ClientA["成员 A 终端 (TBoat Desktop + Embedded Connector)"]
        A_Agent["本地 Agent (Codex / Antigravity)<br/>持久化 Thread + 隔离目录"]
        A_Group["分布式群聊同步器<br/>cursor: lastSyncedMessageSeq"]
        A_MemCache["本地 Memory 增量缓存<br/>SessionStart Top-K 注入"]
        A_Watch["显式 Skill Watcher / 热会话提炼"]
    end

    subgraph ClientB["成员 B 终端 (TBoat Desktop + Embedded Connector)"]
        B_Agent["本地 Agent (独立个人订阅)"]
        B_Group["分布式群聊同步器<br/>独立 lastSyncedMessageSeq"]
        B_MemCache["本地 Memory 增量缓存"]
    end

    subgraph Web["TBoat Web 控制台 (apps/web)"]
        W_Org["部门 / 项目 / 记忆晋升治理"]
        W_Mem["四层 Memory 知识库管理与版本审计"]
        W_Chat["群聊 / 看板视图"]
    end

    subgraph Server["TBoat Server (Fastify · Zero-LLM-Server)"]
        API["REST API (/api/v1/**)<br/>单主合规守卫 · 分布式群聊 seq Hub"]
        SSE["SSE / Redis PubSub<br/>message_created (含 seq)"]
        MCP["MCP Gateway (/mcp)<br/>search_memories / upsert_memory / list_memory_index"]
        MemGov["记忆治理引擎<br/>密钥扫描 · 确定性 Scope · 写前去重 · 自动晋升 · 标旧"]
        Embed["本地免费 Embedding 引擎 (384d)<br/>ONNX Local / Deterministic CJK+Latin Fallback"]
    end

    subgraph Infra["基础设施 (compose.yml)"]
        PG[("PostgreSQL 17 + pgvector<br/>pgvector/pgvector:pg17<br/>HNSW cosine / JSONB fallback")]
        RD[("Redis 7<br/>PubSub & Presence")]
    end

    A_Agent <--> MCP
    A_Group <--> API
    A_Group <-- SSE --> SSE
    A_MemCache <-- 增量 sync / 心跳 hash --> API
    B_Group <--> API
    B_Group <-- SSE --> SSE
    B_Agent <--> MCP
    Web <--> API
    API --> MemGov
    MCP --> MemGov
    MemGov --> Embed
    MemGov --> PG
    API --> PG
    SSE <--> RD
```

---

## 3. 合规与配额止血（Compliance & Quota Stop-Loss）

### 3.1 个人订阅节点零跨人派发规则

在 `@tboat/protocol` (`packages/protocol/src/nodes.ts`) 中导出唯一合规守卫函数：

```ts
export function canUserDispatchToNode(
  node: Pick<Node, 'kind' | 'ownerUserId'>,
  actorUserId: string,
): boolean {
  if (node.kind === 'team_headless') return true;
  return node.ownerUserId === actorUserId;
}
```

#### 服务端全链路强制拦截点（Phase 2 `server-core` 必做）

| 入口位置 | 拦截逻辑 | 错误码 / 行为 |
| --- | --- | --- |
| `apps/server/src/services/node-skills.ts` (`pickOnlineNodeForTeam`) | 新增必需参数 `actorUserId?: string`（及 `allowPersonalNodes?: boolean`）。候选池过滤条件：`n.kind === 'team_headless' \|\| (actorUserId && n.ownerUserId === actorUserId)`。禁止回退到他人的 `personal` 节点。 | 无可用节点时返回 `null`（绝不借用他人节点）。 |
| `apps/server/src/routes/sessions.ts` (`POST /api/v1/sessions`, `POST /api/v1/sessions/:id/members`) | 直聊指定 `activeNodeId` 时校验 `canUserDispatchToNode(node, auth.user.id)`；所有群聊（`mode === 'group'`）**强制固定**为 `executionMode = 'distributed_local'` 且 `activeNodeId = null`，彻底移除群聊 `node_dispatch` 双轨与 `POST /sessions/:id/handoff`。 | 跨人绑定个人节点返回 `403` (`personal_node_cross_user_forbidden`)；`/handoff` 已删除 (`404`)。 |
| `apps/server/src/routes/sessions.ts` (`POST /api/v1/sessions/:id/messages`) | 1) 群聊（`distributed_local`）仅入库人类消息并广播 SSE，绝不派发 `node_dispatch_jobs`。<br/>2) 直聊 `node_dispatch` 模式下，派发前必须校验 `canUserDispatchToNode(activeNode, auth.user.id)`；`payload.requestedByUserId = auth.user.id`。 | 不合规时不入队，直接返回 `403` (`personal_node_cross_user_forbidden`)。 |
| `apps/server/src/routes/tasks.ts` (`POST /api/v1/tasks`, `POST /api/v1/tasks/:taskId/move`) | 创建任务仅允许绑定操作者自己的 `personal` 节点或 `team_headless` 节点；任务移入 `done` 时仅执行零 Token 隐式记忆沉淀，不再触发服务端 Skill 提炼任务。 | 跨人绑定个人节点返回 `403`。 |
| `apps/server/src/routes/nodes.ts` (`POST /api/v1/connector/jobs/lease`) | **纵深防御**：当 `node.kind === 'personal'` 租约 `agent_turn` 作业时，校验 `payload.requestedByUserId`（若存在则必须等于 `node.ownerUserId`），否则标记该 job 为 `failed` (`compliance_blocked`) 且不下发给 Connector。 | 即使队列残留异常任务也不会被误执行。 |

### 3.2 彻底移除后台冷启动自动 Skill 提炼与 Gardener 队列

1. **彻底删除废弃链路（零旧开关、零死代码）**：
   - 删除 `apps/server/src/services/skill-extraction.ts`、`apps/connector/src/knowledge/local-extractor.ts`、`skill_generation_jobs` 数据表、`teams.auto_skill_extract_enabled` 字段与所有 `skill_extract` / `skill_gardener` 派发类型及 `/skills/gardener`、`/skills/jobs`、`/connector/skills/catalog` 接口。
   - 删除 Desktop 侧 `autoExtractLocalSessions` 开关、`maybeAutoExtractFromSession` 定时钩子与 `extractFromLocalSession` 冷启动通道，以及 Web 侧自动提炼开关与 Gardener 弹窗。
   - 保留的 `GET / PATCH /api/v1/teams/:teamId/settings` 仅治理四层记忆的跨层自动晋升阈值（`memoryAutoPromoteEnabled`、`memoryPromoteMinProjects`、`memoryPromoteMinDepartments`）。
2. **Skill 的三种来源**
   - **人工创建与编辑**：在 Web / Desktop Skill 治理中心直接创建并提交审核发布（`sourceOrigin: 'manual'`）。
   - **热会话显式提炼**：用户在当前已开启的本地对话点击「沉淀为团队 Skill」，优先复用热线程 `forkThread`（不可用时退化为显式单次 `plan` 回合）整理为草稿提交审核（`sourceOrigin: 'hot_session'`）。
   - **Agent 提炼**。前台通过 `workbench_note_learning` 记录候选，后台按需补漏。本地 Agent 另行判断共享价值，通过权限校验后才提交（`sourceOrigin: 'agent_learning'`）。

---

## 4. 分布式本地执行群聊（Distributed Group Chat）

### 4.1 架构设计原则

群聊从“单节点代跑”重构为 **Server 消息总线 + 参与者各自本地执行**：

- **Server 职责（纯同步与持久化，不替他人调度个人节点）**：
  - 为每个会话维护严格单调递增的整型消息序号 `seq`（`1, 2, 3, ...`）。
  - 接收成员人类消息（`POST /api/v1/sessions/:id/messages`）与各成员本地 Agent 产生的**精简回复**（`POST /api/v1/sessions/:id/agent-replies`），在数据库事务中原子递增 `sessions.latest_message_seq`，写入 `messages.seq`，并通过 SSE (`message_created`) 实时广播给全群。
- **Desktop 客户端职责（各自本地订阅、各自持久化线程、Delta 增量同步）**：
  - 每位群成员在本地为每个群聊维护一条**专属持久化 Agent Thread**（记录 `GroupLocalThreadState`：`sessionId`、`agentKind`、`externalThreadId`、`workspacePath`、`projectId`、`lastSyncedMessageSeq`）。
  - 平时仅静默接收 SSE 群聊消息展示在 UI，**绝不自动唤醒本地 Agent**。
  - 当成员 A **主动显式触发**（例如点击「用我的本地 Codex/Agy 回复」或群聊内快捷按钮）时，成员 A 的 Desktop：
    1. 收集群聊中所有 `seq > lastSyncedMessageSeq` 的增量消息（断线重连后先调 `GET /api/v1/sessions/:id/messages?afterSeq=lastSyncedMessageSeq` 补齐）。
    2. **精简过滤器（Compact Delta Filter）**：仅保留 `authorType === 'human'` 的消息内容，以及 `authorType === 'agent'` 的**精简回复**（优先取 `compactSummary`，否则取截断至合理长度的 `content`）；**严禁注入**任何思考链（`thinking`）、工具调用参数/原始日志（`tool_call` / `tool_result`）与无关系统提示。
    3. 复用本地 `externalThreadId`（Codex `thread/resume` / Antigravity `session/load`）仅追加本轮 Delta 片段执行推理；若为首次唤醒，则注入最近 20 条精简群聊摘要 + 绑定项目上下文初始化线程。
    4. 本地推理完成后，仅提取最终答复正文（及可选 `compactSummary`），调用 `POST /api/v1/sessions/:id/agent-replies` 发布到群聊，并用服务端返回的 `latestMessageSeq` 原子推进本地 `lastSyncedMessageSeq`。

### 4.2 分布式群聊时序图

```mermaid
sequenceDiagram
    participant Alice as Alice Desktop (本地 Codex)
    participant Server as TBoat Server (seq Hub + SSE)
    participant Bob as Bob Desktop (本地 Antigravity)

    Alice->>Server: POST /api/v1/sessions/:id/messages ("请大家看看鉴权方案")
    Server->>Server: TX: latest_message_seq++ => seq=11, insert message(seq=11)
    Server-->>Alice: 201 { message(seq=11), triggered:false, executionMode:"distributed_local" }
    Server-->>Bob: SSE message_created (seq=11, human, Alice)

    Bob->>Server: POST /api/v1/sessions/:id/messages ("我认为需要加刷新令牌")
    Server->>Server: TX: latest_message_seq++ => seq=12, insert message(seq=12)
    Server-->>Bob: 201 { message(seq=12), triggered:false }
    Server-->>Alice: SSE message_created (seq=12, human, Bob)

    Note over Bob: Bob 显式点击「让我的本地 Antigravity 回复」
    Bob->>Bob: 读取本地 cursor (lastSyncedMessageSeq=10)
    Bob->>Bob: 组装 Delta [seq=11 Alice, seq=12 Bob] (不含思考/工具日志)
    Bob->>Bob: 本地持久线程 session/load 追加 Delta 并推理 (消耗 Bob 自己的订阅)
    Bob->>Server: POST /api/v1/sessions/:id/agent-replies { content, agentKind:"antigravity", replyToSeq:12 }
    Server->>Server: TX: latest_message_seq++ => seq=13, insert message(authorType:"agent", invokedByUserId:Bob)
    Server-->>Bob: 201 { message(seq=13), latestMessageSeq:13 }
    Bob->>Bob: 更新本地 lastSyncedMessageSeq = 13
    Server-->>Alice: SSE message_created (seq=13, agent, invokedBy:Bob)

    Note over Alice: 之后 Alice 显式调用本地 Codex 时，仅增量同步 seq=11..13 的精简内容
```

### 4.3 分布式群聊接口契约

| 接口 | 方法 | 请求 Schema (`@tboat/protocol`) | 响应 Schema / 说明 |
| --- | --- | --- | --- |
| `/api/v1/sessions/:id/messages` | `GET` | `SessionMessagesQuerySchema` (`afterSeq?: number`, `limit?: number`) | `SessionMessagesResponseSchema` (`{ messages, latestMessageSeq, hasMore }`)，按 `seq ASC` 排序。 |
| `/api/v1/sessions/:id/messages` | `POST` | `PostMessageRequestSchema` | `PostMessageResponseSchema`；群聊默认 `executionMode: 'distributed_local'`、`triggered: false`、返回最新 `latestMessageSeq`。 |
| `/api/v1/sessions/:id/agent-replies` | `POST` | `PostAgentReplyRequestSchema` | `PostAgentReplyResponseSchema` (`{ message, latestMessageSeq }`)；校验会话访问权限、团队成员角色 (`member+`) 及密钥扫描（可选警告/脱敏），写入 `authorType: 'agent'`、`invokedByUserId: auth.user.id`、`invokedByDisplayName: auth.user.displayName`。 |

---

## 5. 全隐式四层正交记忆知识库（Scheme 2: Local Free Embedding + pgvector）

### 5.1 正交组织与作用域模型

为避免传统“公司 -> 部门 -> 子部门 -> 项目”硬层级树造成跨部门协作障碍与小团队配置负担，TBoat 采用 **单层可选扁平 Department + 独立 Git-Remote 映射 Project** 的正交设计：

```mermaid
erDiagram
    TEAM ||--o{ DEPARTMENT : "0..N 可选单层扁平"
    TEAM ||--o{ PROJECT : "0..N 独立项目"
    TEAM ||--o{ TEAM_MEMBER : "成员"
    DEPARTMENT ||--o{ DEPARTMENT_MEMBER : "0..N 多对多"
    USER ||--o{ DEPARTMENT_MEMBER : "可属于 0..N 个部门"
    USER ||--o{ MEMORY : "private / owner"
    PROJECT ||--o{ MEMORY : "project scope (gitRemote 绑定)"
    DEPARTMENT ||--o{ MEMORY : "department scope"
    TEAM ||--o{ MEMORY : "company scope"
    MEMORY ||--o{ MEMORY_REVISION : "乐观版本历史"
    MEMORY ||--o{ MEMORY_CORROBORATION : "独立印证记录"
```

#### 四层正交 Scope 对比表

| Scope | 归属外键 | 可见范围 | 默认检索权重 (`MEMORY_SCOPE_WEIGHTS`) | 典型内容与写入来源 |
| --- | --- | --- | --- | --- |
| `private` | `owner_user_id` | 仅创建者本人，且仅在 `privateKnowledgeAllowed === true` 的直聊中可检索 | **1.0x**（群聊彻底禁用） | 个人工作习惯、未绑定/临时 scratch 工作区笔记、本地私有草稿 |
| `project` | `project_id` | 团队内所有访问该项目的成员（**跨部门无缝共享**） | **1.3x**（最高权重） | 代码架构约束、踩坑记录、构建/部署环境、模块接口约定、看板任务复盘 |
| `department` | `department_id` | 所属部门成员（小团队无部门时自动跳过该层，零开销） | **1.1x** | 部门技术栈规范、研发流程、跨多项目共现自动晋升的通用经验 |
| `company` | `team_id` | 全团队/全公司成员 | **1.0x** | 组织级域规则、安全合规红线、跨多部门共现自动晋升的公司标准 |

### 5.2 确定性 Scope 路由规则（零模型臆测）

由 `@tboat/protocol` 的 `resolveDeterministicMemoryScope()` 提供唯一确定性实现，端侧与服务端共用：

| 上下文条件 | 目标 Scope | 绑定 ID | `forcedPrivate` | 说明 |
| --- | --- | --- | --- | --- |
| `workspaceBound === false` 且无 `projectId` / `departmentId` / `taskId` | `private` | 无 | `true` | **硬锁定私密**：临时目录/未绑定企业项目的本地工作区绝不外泄，Upsert 返回 `action: 'kept_private'`（若请求想写共享层）或正常写 `private`。 |
| 显式请求 `private` | `private` | 无 | `false` | 尊重用户私密意愿。 |
| 显式请求 `project` 且存在 `projectId`（或可由 `gitRemote` 解析出 `projectId`） | `project` | `projectId` | `false` | 若缺失有效 `projectId`，降级硬锁 `private`。 |
| 显式请求 `department` 且存在 `departmentId` | `department` | `departmentId` | `false` | 若缺失有效 `departmentId`，降级硬锁 `private`。 |
| 显式请求 `company` 且 `workspaceBound !== false` | `company` | 无 | `false` | 显式沉淀为公司级记忆。 |
| 隐式自动提炼（未指定 scope），命中 `projectId`（绑定仓库/项目群/绑定项目的看板任务） | `project` | `projectId` | `false` | 默认优先落入项目层。 |
| 隐式自动提炼，无 `projectId` 但命中 `departmentId`（部门群/部门空间） | `department` | `departmentId` | `false` | 落入部门层。 |
| 隐式自动提炼，命中 `taskId` 但看板/任务尚未绑定 `projectId` | `company` | 无 | `false` | 兜底落入公司/团队层。 |
| 其余无任何共享绑定上下文的情况 | `private` | 无 | `true` | **安全默认（Safe by Default）**：永不污染共享库。 |

### 5.3 本地免费 Embedding 与 pgvector 双轨策略（Scheme 2）

#### 5.3.1 统一向量规格与可插拔 Embedding Provider

- **向量维度**：固定 `384` 维（L2 归一化浮点数组 `number[]`，范数 = `1.0`，点积即余弦相似度）。
- **Provider 抽象**（`apps/server/src/services/embedding.ts`）：
  ```ts
  export interface EmbeddingProvider {
    readonly name: string;
    readonly dimensions: number; // 384
    embed(text: string): Promise<number[]>;
    embedBatch(texts: string[]): Promise<number[][]>;
  }
  ```
- **两级实现（零付费 API、零强制联网）**：
  1. **Local ONNX Provider**（可选启用，环境变量 `TBOAT_EMBEDDING_PROVIDER=onnx`，默认模型路径 `TBOAT_EMBEDDING_MODEL_DIR` 或本地缓存 `paraphrase-multilingual-MiniLM-L12-v2` / `bge-small-zh-v1.5` 量化 ONNX）：在服务端本地 CPU 推理生成 384 维语义向量，完全免费无 Token 账单；若模型文件缺失或加载失败，自动记录启动警告并无感降级到 Fallback Provider。
  2. **Deterministic CJK/Latin Local Vector Fallback**（默认内置，零网络、零外部依赖、亚毫秒级，确保离线 CI/单测 100% 确定性通过）：
     - 文本规范化：小写化、去除标点噪音、按标题（权重 `2.0`）+ 标签（权重 `1.5`）+ 正文（权重 `1.0`）加权分词。
     - 特征提取：
       - Latin/标识符词元（按 CamelCase / snake_case / kebab-case 拆分子词 + 原词）及字符 3-gram。
       - CJK 连续汉字提取 uni-gram（权重 `0.6`）与 bi-gram（权重 `1.2`）及 tri-gram（权重 `1.0`），兼顾中文语义组合与技术专有名词。
     - 投影哈希：对每个特征使用双独立 FNV-1a 32-bit 哈希定位桶索引 `idx = h1 % 384` 与符号 `sign = (h2 & 1) ? 1 : -1`，累加权重后执行 L2 归一化，输出稳定的 384 维单位向量。

#### 5.3.2 pgvector 探测与自动降级存储

- 数据库启动阶段（`apps/server/src/db/index.ts` `ensureSchema`）：
  1. `memories` 表**始终**包含 `embedding_json JSONB` 列，存储 384 维浮点数组。
  2. 在独立 `try / catch` 中尝试执行：
     ```sql
     CREATE EXTENSION IF NOT EXISTS vector;
     ALTER TABLE memories ADD COLUMN IF NOT EXISTS embedding vector(384);
     CREATE INDEX IF NOT EXISTS memories_embedding_hnsw_idx
       ON memories USING hnsw (embedding vector_cosine_ops);
     ```
  3. 记录运行时状态 `ctx.capabilities.pgvectorAvailable: boolean`：
     - **`true`（推荐生产/Compose 环境）**：写入时同时写入 `embedding` (`vector(384)`) 与 `embedding_json`；检索与写前去重优先使用 SQL `1 - (embedding <=> $1::vector)` 配合 HNSW 索引高效召回 Top-K。
     - **`false`（存量无扩展 PG / 轻量化测试环境）**：写入仅写 `embedding_json`，检索时按 `(team_id, scope, status)` 预过滤后在内存计算精确余弦相似度。**零启动报错，所有测试 100% 通过。**

#### 5.3.3 四层正交混合检索与加权排序公式

检索接口（`GET /api/v1/memories/search` 与 MCP `search_memories`）按以下流程执行：

1. **权限与可见性过滤（SQL 强制边界）**：
   - `team_id = :teamId`
   - 默认 `status = 'active'`（当 `includeStale === true` 时包含 `'stale'`，始终排除 `'superseded'` 和 `'archived'`）
   - 若请求传了 `gitRemote` 但未传 `projectId`，先经 `normalizeGitRemote` 解析企业 `projectId`。
   - 解析调用者在当前团队所属部门集合 `userDepartmentIds`（从 `department_members` 查询）。
   - 当 `scope === 'all'` 时构造正交联合条件：
     - `company`：`(scope = 'company')`
     - `department`：`(scope = 'department' AND department_id IN (:effectiveDeptIds))`（若用户无所属部门则自动跳过该分支，零查询开销）
     - `project`：`(scope = 'project' AND project_id = :projectId)`（若未传 `projectId` 则不限或按团队内项目可见策略过滤）
     - `private`：仅当 `privateKnowledgeAllowed === true` 时包含 `(scope = 'private' AND owner_user_id = :userId)`
2. **双路召回与混合打分**：
   - **向量分** `vectorScore = max(0, cosineSimilarity(queryVec, rowVec))`（区间 `[0, 1]`）
   - **词法分** `lexicalScore = min(1, rawLexicalScore / 15)`（标题完整匹配 +10、正文完整匹配 +5、分词命中标题 +3 / 标签 +2 / 正文频次，区间 `[0, 1]`）
   - **正交层权重** `scopeWeight`：`project = 1.3`、`department = 1.1`、`company = 1.0`、`private = 1.0`
   - **治理置信度与印证因子**：
     - `confidenceFactor = 0.75 + 0.25 * clamp(row.confidence, 0, 1)`
     - `corroborationBoost = 1 + Math.min(0.15, Math.max(0, row.corroborationCount - 1) * 0.05)`
     - `stalePenalty = row.status === 'stale' ? 0.5 : 1.0`
   - **综合得分**：
     $$\text{finalScore} = (0.65 \times \text{vectorScore} + 0.35 \times \text{lexicalScore}) \times \text{scopeWeight} \times \text{confidenceFactor} \times \text{corroborationBoost} \times \text{stalePenalty}$$
3. 返回 `MemorySearchResultSchema`，附带 `score`、`vectorScore`、`lexicalScore`、`scopeWeight`、`snippet`、`matchedTerms` 及 `searchMode`（`'hybrid' | 'vector' | 'lexical'`）。

### 5.4 写前检索去重（Retrieve-before-Write Upsert）与版本治理

所有自动与 MCP 写入统一经 `POST /api/v1/memories/upsert`（及 MCP `upsert_memory`）执行：

```mermaid
flowchart TD
    Start["UpsertMemoryRequest"] --> Secret{"1. 密钥扫描<br/>scanForSecrets(title + content)"}
    Secret -- "命中敏感凭据" --> Block["返回 action = 'blocked_secret'<br/>记录审计日志，拒绝入库"]
    Secret -- "通过" --> Scope["2. 解析 gitRemote -> projectId<br/>调用 resolveDeterministicMemoryScope()"]
    Scope --> Embed["3. 计算 384d 本地 Embedding"]
    Embed --> Dedup{"4. 同桶写前向量检索<br/>(teamId, scope, projectId, deptId, active)"}
    Dedup -- "显式 targetMemoryId" --> Update["更新目标记忆 (version++)<br/>写 memory_revisions<br/>action = 'updated'"]
    Dedup -- "maxSim >= 0.92" --> Corrob["独立印证 (corroborationCount++)<br/>confidence = min(1.0, +0.12)<br/>合并 tags & relatedPaths<br/>action = 'corroborated'"]
    Dedup -- "0.85 <= maxSim < 0.92" --> Merge["语义合并正文与锚点 (version++)<br/>confidence = min(1.0, +0.08)<br/>写 memory_revisions<br/>action = 'merged'"]
    Dedup -- "maxSim < 0.85" --> Create["新建活跃记忆 (version=1)<br/>autoExtracted? 0.5 : 0.8<br/>写 memory_revisions<br/>action = forcedPrivate ? 'kept_private' : 'created'"]
    Corrob --> Promote["5. 触发跨层向量共现自动晋升检查"]
    Merge --> Promote
    Create --> Promote
    Update --> Promote
    Promote --> Done["返回 UpsertMemoryResult<br/>(含 promotedMemoryIds)"]
```

- **写前去重隔离与防自印证膨胀**：
  - 写前向量检索严格按 `(team_id, scope, project_id/department_id, status = 'active', category)` 隔离，且将 `requirement_handoff` 与长期知识源隔离，杜绝不同类别或异构来源发生误合并；
  - 相似度阈值严格执行 `mergeThreshold = 0.85`、`corroborateThreshold = 0.92`；补充分段合并使用规范化包含判重并以 `\n\n---\n\n` 分隔，避免重复拼接；
  - 省略 `sourceSessionId` 时使用确定性 `actor:<userId>:<sourceType>` 作为 `memory_corroborations` 去重键，禁止同一用户重复写入无会话记录时虚增 `corroborationCount` 与 `confidence`。
- **列表/检索/同步过滤卫生**：`GET /api/v1/memories`、`/search` 与 `/sync` 均支持按 `sourceType` 过滤；列表接口在未指定 `status` 时默认返回 `active`（指定 `includeStale=true` 时包含 `stale`），自动排除 `archived` 与 `superseded`；启动迁移幂等将历史 `scope = 'team'` 记录归并至 `company`。

#### 跨层向量共现自动晋升规则（Vector Co-occurrence Auto-Promotion）

1. **Project -> Department 自动晋升**：
   - 触发时机：任意 `scope = 'project'` 的记忆被创建、合并或印证，且 `team.settings.memoryAutoPromoteEnabled === true`。
   - 判定逻辑：
     - 查询该记忆的触发者/印证者所属的所有部门集合 `D_list`（若团队未建部门或用户不属于任何部门，立即跳过，零开销）。
     - 对每个部门 `D`，在 `team_id = :teamId AND scope = 'project' AND status = 'active'` 中检索与当前记忆余弦相似度 `>= 0.82` 的记忆集合 `M_sim`，筛选其中贡献者属于部门 `D`（或项目 `primary_department_id = D`）的记忆。
     - 统计 `M_sim` 中不重复的 `project_id` 数量；当 `distinctProjectCount >= team.settings.memoryPromoteMinProjects`（默认 `2`）时：
       - 检查部门 `D` 内是否已存在相似度 `>= 0.85` 的 `department` 记忆：若存在则执行 `corroborated`/`merged`（追加新的 `promotedFromIds`）；否则创建一条新的 `scope = 'department'` 记忆（`sourceType = 'auto_promoted'`、`promotedFromIds = distinctSourceIds`、`confidence = min(0.95, 0.65 + 0.1 * distinctProjectCount)`），并记录 `memory_revisions` (`changeAction = 'promoted'`) 与审计日志。
2. **Department -> Company 自动晋升**：
   - 触发时机：任意 `scope = 'department'` 的记忆被创建、合并、印证或刚由 Project 晋升而来。
   - 判定逻辑：在 `team_id = :teamId AND scope = 'department' AND status = 'active'` 中检索与当前记忆余弦相似度 `>= 0.82` 的记忆，统计不重复的 `department_id` 数量；当 `distinctDepartmentCount >= team.settings.memoryPromoteMinDepartments`（默认 `2`）时，自动在 `scope = 'company'` 层创建或印证/合并一条公司级记忆（`sourceType = 'auto_promoted'`、`promotedFromIds` 记录来源部门记忆 ID）。
3. **手动晋升与验证**：
   - 管理员/成员可通过 `POST /api/v1/memories/:id/promote` 手动将高价值记忆晋升至 `department` 或 `company`。
   - 可通过 `POST /api/v1/memories/:id/verify` 对记忆进行人工确认（提升 `confidence`、更新 `lastVerifiedAt`、将 `stale` 恢复为 `active`）或标记过时/归档。

#### 过时检测（Stale Detection via `relatedPaths`）

- 每条代码相关记忆可携带 `relatedPaths: string[]`（仓库相对路径，如 `["apps/server/src/routes/sessions.ts", "packages/protocol/src/memories.ts"]`）。
- 端侧（Desktop / Connector）在检测到 Git diff 删除或修改文件时，调用 `POST /api/v1/memories/stale-check`（`MemoryStaleCheckRequestSchema`）。
- 服务端匹配同项目下 `relatedPaths` 与 `changedPaths` / `deletedPaths` 存在交集（精确匹配或目录前缀匹配）的 `active` 记忆：
  - 命中 `deletedPaths` 或 `markStale === true` 时，更新 `status = 'stale'`，写入 `memory_revisions` (`changeAction = 'marked_stale'`)，返回 `affectedMemoryIds` 与 `markedStaleCount`。

### 5.5 全隐式采集与增量索引本地缓存（SessionStart Top-K）

- **增量索引同步**：
  - 心跳响应 `ConnectorHeartbeatResponseSchema.memoryIndexVersionHash` 反映当前团队活跃记忆索引摘要哈希；未变更时不拉取。
  - 变更时客户端调用 `GET /api/v1/memories/sync?since=<nextCursor>&projectId=<id>&gitRemote=<remote>&topK=12`，返回 `MemorySyncResponseSchema`：
    - `entries`：增量新增/更新的 `MemoryIndexEntry`（仅含 `id`, `scope`, `category`, `title`, `summary`, `tags`, `relatedPaths`, `confidence`, `version`, `updatedAt`，不含大段正文，极致轻量）。
    - `deletedIds`：自 `since` 以来被删除、归档或替代（`superseded`）的记忆 ID，供本地缓存精准剔除。
    - `sessionStartTopK`：按 `scopeWeight * confidence * recency` 预排序的 Top-K（默认 12 条）索引摘要。
- **SessionStart 零成本上下文注入**：
  - Desktop / Connector 启动本地会话时，将本地缓存的 `sessionStartTopK` 渲染为精简索引块（< 500 tokens）注入首轮系统上下文（服务端与端侧均防御性排除历史遗留的 `sourceType = 'requirement_handoff'` 条目），并提示 Agent：“以上为当前项目/部门/公司活跃记忆索引，需要细节请调用 MCP `read_memory` 或 `search_memories`；发现新的架构约束、踩坑或关键决策时请顺手调用 `upsert_memory` 沉淀”。
- **长期知识写入边界（与需求阶段交接解耦）**：
  - `memories` 仅承载可复用的长期知识（`mcp_hot`、`manual`、`auto_promoted` 等），历史来源 `native_watcher` 仅供读取；
  - 需求阶段交接、任务分发与契约变更属于流程性上下文，独占保存在 `stage_handoffs` 与需求常驻群聊并通过渐进式披露 MCP（`get_requirement_context` / `search_requirement_group` / `read_requirement_group_window`）按需读取，**不自动同步写入 `memories`**；
  - 端侧 `compact_hook` 亦禁止将未提炼的原始截断对话流水直接倾倒进共享记忆层。

---

## 6. 数据库 Schema 详细设计（PostgreSQL 17 + pgvector）

以下 DDL 为 `apps/server/src/db/index.ts` 与 `apps/server/src/db/schema.ts` 的唯一规范（全部要求幂等 `IF NOT EXISTS`）：

### 6.1 组织与团队治理配置表

```sql
-- teams 表治理配置（仅保留记忆晋升等有效配置，物理删除旧 auto_skill_extract_enabled 列）
ALTER TABLE teams ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE teams DROP COLUMN IF EXISTS auto_skill_extract_enabled;

-- 单层可选扁平部门
CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS departments_team_slug_uidx ON departments(team_id, slug);
CREATE INDEX IF NOT EXISTS departments_team_idx ON departments(team_id);

-- 员工-部门多对多关系 (0..N)
CREATE TABLE IF NOT EXISTS department_members (
  id TEXT PRIMARY KEY,
  department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS dept_members_dept_user_uidx ON department_members(department_id, user_id);
CREATE INDEX IF NOT EXISTS dept_members_team_user_idx ON department_members(team_id, user_id);

-- 独立企业项目（与部门正交，通过 normalized git_remote 映射）
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT,
  git_remote TEXT,
  git_remote_aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  default_branch TEXT,
  primary_department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS projects_team_slug_uidx ON projects(team_id, slug);
CREATE UNIQUE INDEX IF NOT EXISTS projects_team_git_remote_uidx
  ON projects(team_id, git_remote) WHERE git_remote IS NOT NULL;
CREATE INDEX IF NOT EXISTS projects_team_idx ON projects(team_id);
```

### 6.2 分布式群聊与看板上下文关联扩展

```sql
-- boards / tasks 增加可选 project_id & department_id
ALTER TABLE boards ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE boards ADD COLUMN IF NOT EXISTS department_id TEXT REFERENCES departments(id) ON DELETE SET NULL;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS department_id TEXT REFERENCES departments(id) ON DELETE SET NULL;

-- sessions 增加分布式群聊游标与上下文绑定
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS department_id TEXT REFERENCES departments(id) ON DELETE SET NULL;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS execution_mode TEXT NOT NULL DEFAULT 'node_dispatch';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS latest_message_seq INTEGER NOT NULL DEFAULT 0;

-- messages 增加单调 seq 与本地 Agent 归属
ALTER TABLE messages ADD COLUMN IF NOT EXISTS seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS invoked_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS invoked_by_display_name TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS source_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS compact_summary TEXT;
CREATE INDEX IF NOT EXISTS messages_session_seq_idx ON messages(session_id, seq);
```

### 6.3 四层正交记忆与版本审计表

```sql
-- memories 表全量升级字段
ALTER TABLE memories ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS department_id TEXT REFERENCES departments(id) ON DELETE SET NULL;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'general';
ALTER TABLE memories ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE memories ADD COLUMN IF NOT EXISTS confidence DOUBLE PRECISION NOT NULL DEFAULT 0.5;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS corroboration_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS related_paths JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS superseded_by_id TEXT REFERENCES memories(id) ON DELETE SET NULL;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS auto_extracted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS source_type TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE memories ADD COLUMN IF NOT EXISTS promoted_from_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS source_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS embedding_json JSONB;

-- 存量 scope 幂等迁移：legacy 'team' -> 'company'
UPDATE memories SET scope = 'company' WHERE scope = 'team';

CREATE INDEX IF NOT EXISTS memories_team_scope_status_idx ON memories(team_id, scope, status);
CREATE INDEX IF NOT EXISTS memories_project_idx ON memories(team_id, project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS memories_department_idx ON memories(team_id, department_id) WHERE department_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS memories_updated_at_idx ON memories(team_id, updated_at);

-- 可选 pgvector 扩展与 HNSW 索引（ensureSchema 中用 try/catch 探测执行）
-- CREATE EXTENSION IF NOT EXISTS vector;
-- ALTER TABLE memories ADD COLUMN IF NOT EXISTS embedding vector(384);
-- CREATE INDEX IF NOT EXISTS memories_embedding_hnsw_idx
--   ON memories USING hnsw (embedding vector_cosine_ops);

-- 记忆修订历史表
CREATE TABLE IF NOT EXISTS memory_revisions (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  related_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'active',
  confidence DOUBLE PRECISION NOT NULL DEFAULT 0.5,
  corroboration_count INTEGER NOT NULL DEFAULT 1,
  change_action TEXT NOT NULL,
  change_reason TEXT,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  source_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS memory_revisions_memory_ver_idx ON memory_revisions(memory_id, version DESC);

-- 独立印证记录表（用于精确计算 corroborationCount 及防刷自动晋升）
CREATE TABLE IF NOT EXISTS memory_corroborations (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  session_id TEXT,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  source_type TEXT NOT NULL DEFAULT 'mcp_hot',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS memory_corrob_memory_idx ON memory_corroborations(memory_id);
CREATE UNIQUE INDEX IF NOT EXISTS memory_corrob_dedup_uidx
  ON memory_corroborations(memory_id, COALESCE(user_id, ''), COALESCE(session_id, ''));
```

---

## 7. 协议层（`@tboat/protocol`）、REST API 与 MCP Gateway 契约清单

### 7.1 `@tboat/protocol` 新增与升级导出索引

| 模块文件 | 新增 / 升级 Schemas & 工具函数 |
| --- | --- |
| `common.ts` | `normalizeGitRemote(raw)`、`QueryBooleanSchema` |
| `auth.ts` | `TeamSettingsSchema`（记忆跨层晋升配置）、`UpdateTeamSettingsRequestSchema`、`TeamSettingsResponseSchema`；`TeamSchema` 增加可选 `settings` |
| `organization.ts` | `DepartmentSchema`、`DepartmentMemberSchema`、`CreateDepartmentRequestSchema`、`UpdateDepartmentRequestSchema`、`AddDepartmentMembersRequestSchema`、`DepartmentListResponseSchema`、`DepartmentDetailResponseSchema`、`ProjectStatusSchema`、`ProjectSchema`、`CreateProjectRequestSchema`、`UpdateProjectRequestSchema`、`ResolveProjectRequestSchema`、`ResolveProjectResponseSchema`、`ProjectListResponseSchema` |
| `nodes.ts` | `canUserDispatchToNode()`、`AutoConnectNodeRequestSchema`、`AutoConnectNodeResponseSchema`；`NodeWorkspaceSchema` 增加 `gitRemote`/`projectId`；`ConnectorHeartbeatResponseSchema` 增加 `memoryIndexVersionHash` |
| `sessions.ts` | `SessionExecutionModeSchema`、`PostAgentReplyRequestSchema`、`PostAgentReplyResponseSchema`、`PostMessageResponseSchema`、`SessionMessagesQuerySchema`、`SessionMessagesResponseSchema`、`GroupLocalThreadStateSchema`；`SessionSchema` 增加 `projectId`/`departmentId`/`executionMode`/`latestMessageSeq`（移除旧 `HandoffSessionRequestSchema` 与 `handoffSummary`）；`MessageSchema` 增加 `seq`/`invokedByUserId`/`invokedByDisplayName`/`sourceNodeId`/`compactSummary` |
| `jobs.ts` | `DispatchJobTypeSchema` 仅保留 `'agent_turn'`（彻底移除 `skill_extract` / `skill_gardener`）；`AgentTurnJobPayloadSchema` 增加 `projectId`/`departmentId`/`requestedByUserId` |
| `skills.ts` | `SkillDraftSubmitPayloadSchema` 增加显式 `sourceOrigin` (`'manual' \| 'hot_session' \| 'agent_learning'`)，移除 `TriggerGardenerRequestSchema`、`SkillCatalogResponseSchema` 与 `SKILL_EXTRACTION_JSON_SCHEMA` |
| `boards.ts` | `BoardSchema`、`TaskSchema`、`CreateBoardRequestSchema`、`CreateTaskRequestSchema`、`UpdateTaskRequestSchema` 增加可选 `projectId`/`departmentId`；`MoveTaskResponseSchema` 移除 `skillExtractionJobId` |
| `memories.ts` | `CANONICAL_MEMORY_SCOPES`、`MemoryScopeSchema`（严格 4 层：`'private' \| 'project' \| 'department' \| 'company'`）、`MemorySearchScopeFilterSchema`、`normalizeMemoryScope()`、`MEMORY_SCOPE_WEIGHTS`、`MemoryCategorySchema`、`MemoryStatusSchema`、`MemorySourceTypeSchema`、`MemoryUpsertActionSchema`、`MemoryRevisionActionSchema`、`resolveDeterministicMemoryScope()`、`MemorySchema`、`MemoryRevisionSchema`、`MemoryRevisionsResponseSchema`、`CreateMemoryRequestSchema`、`UpdateMemoryRequestSchema`、`UpsertMemoryRequestSchema`、`UpsertMemoryResultSchema`、`MemoryVerifyRequestSchema`、`MemoryPromoteRequestSchema`、`MemoryStaleCheckRequestSchema`、`MemoryStaleCheckResponseSchema`、`MemoryListQuerySchema`、`MemorySearchQuerySchema`、`MemorySearchHitSchema`、`MemorySearchResultSchema`、`MemoryIndexEntrySchema`、`MemorySyncQuerySchema`、`MemorySyncResponseSchema` |

### 7.2 REST API 契约总览

| 分组 | Method & Path | 权限 | 请求 / 查询 Schema | 响应契约 |
| --- | --- | --- | --- | --- |
| **团队设置** | `GET /api/v1/teams/:teamId/settings` | `viewer+` | — | `TeamSettingsResponseSchema` |
| **团队设置** | `PATCH /api/v1/teams/:teamId/settings` | `admin+` | `UpdateTeamSettingsRequestSchema` | `TeamSettingsResponseSchema` |
| **部门管理** | `GET /api/v1/teams/:teamId/departments` | `viewer+` | — | `DepartmentListResponseSchema` |
| **部门管理** | `POST /api/v1/teams/:teamId/departments` | `admin+` | `CreateDepartmentRequestSchema` | `201 { department }` |
| **部门管理** | `GET /api/v1/departments/:id` | `viewer+` | — | `DepartmentDetailResponseSchema` |
| **部门管理** | `PATCH /api/v1/departments/:id` | `admin+` | `UpdateDepartmentRequestSchema` | `{ department }` |
| **部门管理** | `DELETE /api/v1/departments/:id` | `admin+` | — | `{ ok: true }` |
| **部门成员** | `POST /api/v1/departments/:id/members` | `admin+` | `AddDepartmentMembersRequestSchema` | `{ department, members }` |
| **部门成员** | `DELETE /api/v1/departments/:id/members/:userId` | `admin+` | — | `{ ok: true }` |
| **项目管理** | `GET /api/v1/teams/:teamId/projects` | `viewer+` | — | `ProjectListResponseSchema` |
| **项目管理** | `POST /api/v1/teams/:teamId/projects` | `member+` | `CreateProjectRequestSchema` | `201 { project }` |
| **项目管理** | `POST /api/v1/teams/:teamId/projects/resolve` | `member+` / Node | `ResolveProjectRequestSchema` | `ResolveProjectResponseSchema` |
| **项目管理** | `GET / PATCH / DELETE /api/v1/projects/:id` | `viewer+` / `member+` / `admin+` | `UpdateProjectRequestSchema` | `{ project }` / `{ ok: true }` |
| **分布式群聊** | `GET /api/v1/sessions/:id/messages` | Session Member | `SessionMessagesQuerySchema` | `SessionMessagesResponseSchema` |
| **分布式群聊** | `POST /api/v1/sessions/:id/messages` | `member+` | `PostMessageRequestSchema` | `PostMessageResponseSchema` |
| **分布式群聊** | `POST /api/v1/sessions/:id/agent-replies` | `member+` / Personal Node | `PostAgentReplyRequestSchema` | `PostAgentReplyResponseSchema` |
| **四层记忆** | `GET /api/v1/memories` | `viewer+` / Node | `MemoryListQuerySchema` | `{ memories: Memory[] }` |
| **四层记忆** | `POST /api/v1/memories` | `member+` | `CreateMemoryRequestSchema` | `201 { memory }`（严格 4 层 scope） |
| **四层记忆** | `POST /api/v1/memories/upsert` | `member+` / Node | `UpsertMemoryRequestSchema` | `UpsertMemoryResultSchema` |
| **四层记忆** | `GET /api/v1/memories/search` | `viewer+` / Node | `MemorySearchQuerySchema` | `MemorySearchResultSchema` |
| **四层记忆** | `GET /api/v1/memories/sync` | `viewer+` / Node | `MemorySyncQuerySchema` | `MemorySyncResponseSchema` |
| **四层记忆** | `POST /api/v1/memories/stale-check` | `member+` / Node | `MemoryStaleCheckRequestSchema` | `MemoryStaleCheckResponseSchema` |
| **四层记忆** | `GET / PATCH / DELETE /api/v1/memories/:id` | 遵循 scope 权限 | `UpdateMemoryRequestSchema` | `{ memory }` / `{ ok: true }` |
| **四层记忆** | `GET /api/v1/memories/:id/revisions` | 遵循 scope 权限 | — | `MemoryRevisionsResponseSchema` |
| **四层记忆** | `POST /api/v1/memories/:id/verify` | `member+` | `MemoryVerifyRequestSchema` | `{ memory }` |
| **四层记忆** | `POST /api/v1/memories/:id/promote` | `member+` / `admin+` | `MemoryPromoteRequestSchema` | `{ memory, sourceMemoryId }` |

### 7.3 MCP Gateway (`/mcp`) 工具契约升级

| 工具名 | 状态 | 核心参数 | 行为说明 |
| --- | --- | --- | --- |
| `search_memories` | **升级** | `query`, `scope?` (`all\|private\|project\|department\|company`), `projectId?`, `gitRemote?`, `departmentId?`, `category?`, `includeStale?`, `limit?` | 执行四层正交混合检索（向量 + 词法 + `MEMORY_SCOPE_WEIGHTS` 权重），群聊上下文自动屏蔽 `private`。 |
| `read_memory` | **升级** | `memoryId` | 校验团队、部门与 `privateKnowledgeAllowed` 权限后返回完整 `Memory` 与治理元数据（对 `stale` 记忆附加警告）。 |
| `upsert_memory` | **新增（唯一规范写入口）** | `title`, `content`, `scope?`, `projectId?`, `gitRemote?`, `departmentId?`, `workspaceBound?`, `category?`, `tags?`, `relatedPaths?`, `sourceType?`, `targetMemoryId?` | 热会话隐式沉淀主入口：密钥扫描 -> 确定性 Scope 路由 -> 写前向量去重 (`created\|updated\|merged\|corroborated\|blocked_secret\|kept_private`) -> 自动触发跨层晋升（已移除重复别名 `remember_memory`）。 |
| `list_memory_index` | **新增** | `projectId?`, `gitRemote?`, `topK?` | 返回当前上下文排序后的 Top-K 紧凑标题与 1-line 摘要，供按需检索。 |
| `mark_memory_stale` | **新增** | `memoryId?`, `projectId?`, `changedPaths?`, `reason?` | 当 Agent 发现已有记忆与代码现状不符时一键标旧，写入 revision 审计。 |
| `list_skills` / `read_skill` / `get_task_context` / `post_task_note` | **保留** | 同现有协议 | `get_task_context` 补充返回 `projectId` / `departmentId`。 |

---

## 8. 基础设施升级与零停机迁移计划

### 8.1 `compose.yml` 升级

`postgres` 服务镜像由 `postgres:17-alpine` 升级为 `pgvector/pgvector:pg17`，完整保留数据卷挂载 `/var/lib/postgresql/data`、端口映射 `127.0.0.1:${POSTGRES_PORT:-5432}:5432`、环境变量与健康检查。

> **存量卷运维提示**：由于 `postgres:17-alpine`（musl libc）与 `pgvector/pgvector:pg17`（Debian glibc）底层排序规则库不同，若在保留已有 `tboat_pgdata` 卷的情况下直接切换镜像，PostgreSQL 启动日志可能提示 collation version mismatch。建议执行一次：
> ```bash
> docker compose up -d postgres
> docker compose exec postgres psql -U tboat -d tboat -c "REINDEX DATABASE tboat; ALTER DATABASE tboat REFRESH COLLATION VERSION;"
> ```

### 8.2 幂等数据初始化与清理步骤（`ensureSchema` 自动执行）

1. **创建新表并清理废弃表/列**：按第 6 节 DDL 建表，并执行 `DROP TABLE IF EXISTS skill_generation_jobs`、`ALTER TABLE teams DROP COLUMN IF EXISTS auto_skill_extract_enabled`、`ALTER TABLE sessions DROP COLUMN IF EXISTS handoff_summary`。
2. **群聊状态归一化与 `seq` 幂等回填**：
   ```sql
   WITH numbered AS (
     SELECT id, session_id,
            ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at ASC, id ASC) AS rn
     FROM messages
     WHERE seq = 0
   )
   UPDATE messages m
   SET seq = n.rn
   FROM numbered n
   WHERE m.id = n.id;

   UPDATE sessions s
   SET latest_message_seq = COALESCE((SELECT MAX(seq) FROM messages m WHERE m.session_id = s.id), 0)
   WHERE s.latest_message_seq = 0;

   UPDATE sessions
   SET execution_mode = 'distributed_local', active_node_id = NULL
   WHERE mode = 'group' AND (execution_mode <> 'distributed_local' OR active_node_id IS NOT NULL);
   ```
3. **存量记忆向量异步回填**：服务启动后后台批量扫描 `embedding_json IS NULL` 的记忆，调用本地免费 `EmbeddingProvider` 计算 384 维向量并写回 `embedding_json`（及可用的 `embedding` 列）。

---

## 9. 验收标准（Definition of Done）

1. **合规单主测试**：成员 B 尝试向绑定成员 A `personal` 节点的直聊/任务派发作业，服务端严格返回 `403 personal_node_cross_user_forbidden` 且 `node_dispatch_jobs` 零入队；`team_headless` 节点跨人派发正常通过；纵深租约守卫拦截任何跨人 `personal` 任务。
2. **零后台冷启动 Skill 提炼**：完成直聊回合或任务移入 `done` 均零 `skill_extract` 入队；已移除的 `/skills/gardener`、`/skills/jobs`、`/connector/skills/catalog`、`/sessions/:id/handoff` 全部返回 `404`。
3. **纯分布式群聊测试**：
   - 群聊创建或直聊升级群聊一律进入 `distributed_local` 且 `activeNodeId === null`。
   - 多人发送群聊消息（含 `@codex` / `@antigravity`）`seq` 严格递增（`1, 2, 3...`），`triggered === false` 且零远程派发。
   - `GET /sessions/:id/messages?afterSeq=2` 仅返回 `seq > 2` 的增量消息。
   - 成员调用 `POST /sessions/:id/agent-replies` 写入 `authorType = 'agent'`、`invokedByUserId = currentUser`，SSE 实时推送且返回最新 `latestMessageSeq`。
4. **四层记忆与自动治理测试**：
   - 严格 4 层校验：传入已废弃 `scope: 'team'` 直接返回 `400`；MCP Gateway 仅暴露唯一写入口 `upsert_memory`（无重复 `remember_memory` 别名）。
   - 确定性 Scope 测试：`workspaceBound: false` 强锁 `private`；绑定 `gitRemote` 自动解析并落入 `project`；含密钥内容返回 `action: 'blocked_secret'`。
   - 写前去重测试：相似内容连续 `upsert` 返回 `corroborated` / `merged`，`corroborationCount` 与 `confidence` 递增，生成 `memory_revisions`。
   - 跨层自动晋升测试：同一部门下 2 个不同项目写入高相似 `project` 记忆 -> 自动晋升 `department` 记忆；2 个不同部门产生高相似 `department` 记忆 -> 自动晋升 `company` 记忆。
   - 检索权重测试：同等匹配条件下排序满足 `project (1.3x) > department (1.1x) > company (1.0x)`；群聊检索不返回任何 `private` 记忆。
   - 过时检测与增量同步测试：`POST /memories/stale-check` 将匹配 `relatedPaths` 的记忆置为 `stale`；`GET /memories/sync` 返回 `entries`、`deletedIds` 与 `sessionStartTopK`。
   - 双轨降级测试：无论 PostgreSQL 是否启用 `pgvector` 扩展，服务启动与检索测试均 100% 通过。
