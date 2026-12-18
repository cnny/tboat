# TBoat 需求驱动协同架构与产品设计文档（极简定稿版）

> **文档状态**：产品与架构定稿（Source of Truth）  
> **适用范围**：`@tboat/protocol`、`@tboat/server`、`@tboat/desktop`（唯一客户端，旧 `@tboat/web` 已彻底下线移除）、`@tboat/connector`  
> **设计基线**：
> - 架构不变量遵循 [ARCHITECTURE_REFACTOR.md](./ARCHITECTURE_REFACTOR.md)（**Zero-LLM-Server**、**个人节点严格单主制**、**全隐式四层正交记忆**）
> - 视觉风格遵循 [DESIGN.md](../packages/design-system/DESIGN.md)（**Architectural Workbench v2**：95% 纯平 + `1px` 细线、暖纸白/曜石黑无彩色克制、大面积留白）

---

## 1. 产品定位与三大核心真相

### 1.1 旧固定五阶段看板彻底下线 & 零企业项目字段

1. 旧的固定 5 阶段看板（`boards` / `board_stages` / `tasks` / `task_transitions`）已**彻底删除**，团队初始化自动创建默认活跃迭代（如「当前迭代」），全面切换至迭代驱动的需求协同体系。
2. **需求管理与流程模板不含企业项目字段**：由于每位开发者本机仓库命名与挂载目录各不相同，`Requirement`、`RequirementStage`、`RequirementTemplate`、流水线列表与新建需求表单中一律不包含企业项目选择器或项目筛选器；本地仓库绑定与隔离 Git Worktree 由 Desktop 端侧按本机项目画像自动匹配管理。

### 1.2 核心真相一：「我的个人任务状态」与「需求整体流转状态」彻底分离

以典型流程 `01 后端 -> 02 前端 -> 03 测试` 为例，同一时刻必须严格区分**双视角状态**（由 `@tboat/protocol` 纯函数 `deriveMyRequirementPerspective` 与 `deriveRequirementFlowSummary` 统一派生）：

1. **新建需求后（尚未任何人开工）**：
   - 所有未显式指定状态的阶段一律初始化为 `'pending'`（**绝不在创建需求时自动将第 0 阶段强行激活为 `'active'`**）。
   - 对被指派「后端」的我：个人状态 = **`todo`（待开始）**；需求整体状态 = `boardStatus: 'todo'`，流转摘要 = **`后端未开始`**。
2. **我开始处理「后端」时**（点击「开始处理」或在需求会话向 AI 发送首条消息自动触发 `POST /stages/:stageId/start`）：
   - 「后端」变为 `'active'` -> 我的个人状态 = **`in_progress`（进行中）**；需求整体流转摘要 = **`后端进行中`**（`boardStatus: 'in_progress'`）。
3. **我完成「后端」并交接给「前端」时**（`POST /stages/:stageId/handoff`，`handoffKind: 'stage_complete'`）：
   - 「后端」变为 `'done'` -> 我的个人状态 = **`done`（已完成）**（自动归入侧栏 `我的需求` 底部可折叠「已完成」分组）。
   - **关键约束**：上游完成交接**绝不强行把下游 `'pending'` 的「前端」篡改为 `'active'`**！「前端」保持 `'pending'` 并收到 `handoff_received` 通知；对前端负责人而言个人状态为 **`todo`（待开始 · 上游已交接）**，需求整体流转摘要为 **`后端已完成 · 前端待开始`**，直到前端真正开工才变为 `'active'`。
4. **侧栏 `我的需求` 纯粹以我为中心**：
   - `isRequirementMine` 与 `deriveMyRequirementPerspective` 严格只筛选指派给当前用户的阶段（仅当无任何阶段时回退 `ownerUserId` / `createdByUserId`），绝不在个人任务行中混入与我无关的阶段或“等待他人”干扰信息。

### 1.3 核心真相二：并行是运行时自然涌现的事实，而非人工维护模式

- **彻底消灭手动并行维护负担**：移除所有 `+ 并行` 按钮、嵌套并行步骤组外框以及 `stepIndex` 汇合门禁锁（Barrier Gate）。创建与编辑流程时只需维护干净扁平的有序阶段列表（`01 后端 -> 02 前端 -> 03 测试`）。
- **任意阶段随时起跑 / 重开**：任何阶段的负责人可在任意时刻启动自己的 `'pending'` 阶段（即使上游阶段仍在 `'pending'` 或 `'active'`），也可随时通过 `POST /stages/:stageId/reopen`（兼容：`/start`）将已 `'done'` 的阶段重新开启为 `'active'`（`'skipped'` 阶段需先 `restore`，直接 start 返回 `409`）。
- **自然涌现并行态**：当「后端」处于 `'active'` 时「前端」提前开工，两个阶段同时为 `'active'`，需求流转摘要自然呈现为 **`后端进行中 · 前端进行中`**。

### 1.4 核心真相三：跨阶段任务分发 / 打回返工 / 契约变更闭环（`POST /stages/:stageId/dispatch`）

将所有非结束型的跨阶段协同统一收敛为 **任务分发（`task_dispatch`，默认高频）**、**打回返工（`rework`）** 与 **契约变更（`contract_change`）** 三种语义，共享同一个持久化与回传闭环：

1. **批量按阶段分发（支持一次给多个阶段分别写不同任务，如测试提 Bug 分别派给前后端修）**：
   - `POST /api/v1/requirements/:id/stages/:stageId/dispatch` 接受 `kind: 'task_dispatch' | 'rework' | 'contract_change'` 与 `items: [{ toStageId, markdownContent }]`。
   - 在单事务内为每个目标阶段写入独立 `stage_handoffs` 记录与 `actionStatus = 'pending'` 通知（`task_dispatched` / `stage_rework` / `contract_change`），源阶段状态保留（`pending → active`，`active`/`done` 不变），不强行篡改目标阶段状态。
2. **延续单一 Worktree 与主会话（铁律）**：
   - 接收方在工作台顶部横幅点击「交给 AI 处理」（`POST /notifications/:id/action { action: 'apply' }`）时，服务端原子激活目标阶段并重开已完结需求，Desktop **严格复用该需求已有的同一个 Git Worktree 与主会话**，绝不因打回、分发任务、重开或切换阶段而新建 Worktree 或额外会话。
3. **实时闭环追踪与自动回传（`dispatchStatus` + Reply-Back）**：
   - 服务端从 `stage_handoffs` + `requirement_notifications` + 后续 `stage_complete` 实时派生 `dispatchStatus: 'pending' | 'in_progress' | 'resolved' | 'ignored'`，在 Inspector「协作分发追踪」中实时展示每个被分发阶段的修复进度。
   - 被分发方修完点击「完成并交接」时，默认目标自动指回任务/打回发起阶段（如 `03 测试`），提交后发起方收到 `handoff_received`，对应分发记录自动变为 `resolved`。
4. **防遗漏与悬挂自动结案**：
   - `/requirements/sync` 始终返回 `read_at IS NULL OR action_status = 'pending'` 的记录；`read-all` 不清除 `pending`；当目标阶段被从流水线删除时，指向它的 `pending` 通知同事务自动结案为 `ignored`。

### 1.5 单一阶段状态机（`@tboat/protocol` · `requirement-flow.ts`）

所有阶段状态变更只能由语义命令触发，Server 执行与客户端按钮可用性共用同一张迁移表 `resolveStageTransition(command, status)`，支持 **5 种阶段状态**（`pending | active | blocked | done | skipped`）与 **5 种需求派生状态**（`todo | in_progress | blocked | done | canceled`）：

| 命令 | 允许的迁移 | 入口 |
| :--- | :--- | :--- |
| `start` | pending/blocked→active（active 幂等；done→active 兼容重开） | `POST /stages/:id/start`、首条 AI 消息 |
| `reopen` | done→active | `POST /stages/:id/reopen`（UI 需二次确认） |
| `block` | pending/active→blocked（可附 `reason` 写入 `blocked_reason`） | `POST /stages/:id/block`、`POST /stages/:id/transition` |
| `unblock` | blocked→active（自动清空 `blocked_reason`） | `POST /stages/:id/unblock`、`POST /stages/:id/transition` |
| `complete` | pending/active/blocked→done（done 再次提交 = 新版本；自动清空 `blocked_reason`） | `POST /stages/:id/handoff` `stage_complete` |
| `push_change` | pending→active，active/blocked/done 不变 | `POST /stages/:id/handoff` `contract_change` |
| `apply_change` | pending/blocked/done→active | `POST /notifications/:id/action` / 卡片 `apply` |
| `skip` | pending/active/blocked→skipped | `POST /stages/:id/skip` |
| `restore` | skipped→pending | `POST /stages/:id/restore` |

- **需求派生状态规则**（`deriveRequirementStatus(stages, { canceled })`）：
  1. `canceledAt != null` → `'canceled'`；
  2. 过滤 `skipped` 后无剩余阶段：若原本有阶段（全部跳过）→ `'done'`，若 0 个阶段 → `'todo'`；
  3. 全部非跳过阶段均为 `'done'` → `'done'`；
  4. 存在 `'blocked'` 且无任何 `'active'` → `'blocked'`；
  5. 全部非跳过阶段均为 `'pending'` → `'todo'`；
  6. 其余情况 → `'in_progress'`。
- **需求取消、重开与归档**：支持 `POST /api/v1/requirements/:id/cancel`（记录 `canceled_at` / `canceled_reason`）、`POST /api/v1/requirements/:id/reopen`（清空取消/归档标记并重算 `board_status`）以及 `PATCH /api/v1/requirements/:id { archived?: boolean }`（默认列表排除已归档，支持 `?includeArchived=true`）。
- **开源友好权限模型（`teams.strict_stage_ownership`）**：
  - 默认 `strictStageOwnership = false`：非阶段负责人/需求负责人/创建者/管理员的团队成员执行流转、交接或分发时允许放行，并在群聊时间线自动标注 `（代 XXX 操作）` / `(on behalf of XXX)` 及写入 `actedOnBehalfOf` 审计元数据；
  - 团队管理员可通过 `PATCH /api/v1/teams/:teamId/settings { strictStageOwnership: true }` 开启严格归属校验，非授权成员操作返回 `403 stage_ownership_required`。
- 非法迁移统一返回 `409`（`stage_cannot_start` / `stage_cannot_reopen` / `stage_cannot_block` / `stage_cannot_unblock` / `stage_cannot_complete` / `stage_cannot_skip` / `stage_cannot_restore` / `stage_cannot_push_change`）。
- 客户端一律用 `deriveStageActions(stage, userId)` 决定展示哪些按钮（`blocked` 态主按钮为 `unblock`，`active` 态提供 `block`）。
- 交接目标：`getHandoffTargetCandidates`（仅下游未完成阶段，目标只收通知、不自动开启）；变更目标：`getContractChangeTargetCandidates`（任意其他未跳过阶段）。
- 待处理变更唯一判定：`getPendingChangesForUser(notifications, requirementId, userId)`；多负责人归属统一通过 `isStageAssignedToUser(stage, userId)` / `getStageAssigneeIds(stage)` 判定。

### 1.6 服务端一致性保证

- 每个流转命令（`services/requirement-workflow.ts`）在**单一 PostgreSQL 事务**内执行：`SELECT … FOR UPDATE` 锁需求行 → 状态机校验 → 写阶段 / 交接 / 通知 / 审计 → 重算 `board_status`；WebSocket 推送与团队事件在**提交后**发出（`services/workflow-tx.ts`）。
- 交接版本号在行锁下计算，无并发竞争；需求编号 `REQ-n` 使用事务级 advisory lock 分配。
- 阶段交接与任务分发记录严格沉淀在 `stage_handoffs` 与需求常驻群聊（`workflow_card`）中，通过渐进式披露 MCP（`get_requirement_context` / `search_requirement_group` / `read_requirement_group_window`）按需读取，**不再**自动写入团队 `memories` 记忆库（`sync_memory_id` 保留为可空兼容字段，恒为 `null`），避免临时流程交接污染长期知识库。

### 1.7 需求必带群聊、默认协作助手、交互流转卡与会话配置（Workflow v2 重构）

1. **需求必带常驻群聊（`session_kind = 'requirement_group'`, `pinned = true`）**：
   - 每个需求在创建、会话升级、引导初始化或历史懒回填时自动创建并绑定唯一群聊会话（`requirements.group_session_id` + 部分唯一索引 `sessions_req_group_uidx`），固定运行在 `mode = 'group'`、`execution_mode = 'distributed_local'`、`active_node_id = null`、`private_knowledge_allowed = false`，不可归档或解除关联（`409 requirement_group_protected`）。
   - **成员自动同步（增量非破坏式）**：创建需求、变更负责人或调整阶段负责人时自动将 `{ creator, owner, ...stageAssignees }` 同步入群（保留手动邀请与历史参与者，禁止移除当前创建人/负责人/阶段负责人 `409 requirement_member_locked`）；删除需求时同事务清理绑定群聊。
   - **默认协作助手（`@TBoat 助手` / `@bot`）**：严格遵循 **Zero-LLM-Server** 与 **个人节点严格单主制**——由发起 `@bot` 的用户本机 Agent 执行推理与会话操作，完成后通过 `POST /api/v1/sessions/:id/agent-replies`（`messageKind = 'bot_reply'`、`botAction` 审计载荷、强制密钥扫描 `422`）写回群聊，并标注 `invokedByUserId`；机器人回复永不反向触发 `@bot` 或私密分析循环。
2. **全量状态流转持久化（`message_kind = 'status_transition'`）**：
   - 阶段 `start` / `reopen` / `block` / `unblock` / `skip` / `restore` / `PATCH /status`、需求 `cancel` / `reopen`、PRD 更新、阶段结构调整及卡片结案均在同一 PostgreSQL 事务中以单调递增 `seq` 持久化为结构化 `transition_payload` 消息（幂等空操作不重复写消息），供助手与各开发会话按 `afterSeq` 顺序增量读取。
3. **跨阶段交互流转卡、并行交接、多负责人扇出与按接收人独立结案（`message_kind = 'workflow_card'`）**：
   - **多负责人阶段（`assignee_user_ids`）**：每个阶段支持 1..N 名负责人（`assignee_user_id` 恒等于 `assignee_user_ids[0]` 保持 100% 向后兼容）；所有负责人自动同步进入需求群聊，并在状态变更、交接与任务分发时全量扇出通知与 `@mention`。
   - **并行多目标完成交接 & 单人自交接闭环**：`stage_complete` 支持 `toStageIds` 一次交接给多个下游阶段（每个目标阶段独立写 `stage_handoffs` 并在群聊聚合为一张带 `toStageIds`/`toStageNames` 的流转卡，同时兼容返回 `handoff` + `handoffs`）；当目标负责人即本人时不再跳过，保留 `@self` 卡片与 `payload.selfHandoff = true` 通知，保证单人多阶段闭环完整。
   - **按接收人独立结案（`recipientStatuses`）**：每张多目标流转卡在 `card_payload` 中维护 `recipientStatuses`（按 `userId` 记录 `pending | in_progress | resolved | ignored`）、`resolvedCount` 与 `totalRecipients`；某一位接收人执行 `apply` / `ignore` / `resolve` 仅更新其本人的通知与状态，待所有接收人均达终态后卡片整体自动收敛为 `resolved`（或全忽略时 `ignored`），时间线附带 `(resolvedCount/totalRecipients)` 进度。
4. **渐进式披露混合检索与窗口读取（Progressive Disclosure）**：
   - `GET /api/v1/requirements/:id/group/search` 与 MCP `search_requirement_group` 提供基于本地 384d 向量 + 词法加权的零 LLM 群聊混合检索（仅返回紧凑摘要与 `seq` 命中列表）；
   - `GET /api/v1/requirements/:id/group-context` 支持 `afterSeq`、`beforeSeq`、`aroundSeq` + `window`、`messageIds`、`compact` 与 `includeContextMarkdown`，配合 MCP `read_requirement_group_window` 实现按需精确拉取上下文。
5. **内置可编辑起步模板（每团队仅初始化一次）**：
   - 团队创建时或首次请求 `GET /api/v1/teams/:teamId/requirement-templates`（`teams.default_templates_seeded = false` 且模板数为 0）时自动幂等写入 3 套按语言本地化的可编辑起步模板（`全栈功能迭代` / `Full-Stack Feature`、`缺陷排查修复` / `Bugfix Flow`、`单人快速任务` / `Solo Quick Task`），并置 `default_templates_seeded = true`——用户日后若全部删除不会再次强行回写。
6. **新建会话配置持久化**：
   - `sessions` 表与 `POST/PATCH /api/v1/sessions` 持久化新建会话弹窗选择的 `model_id` / `reasoning_effort`；需求开发会话 `tab_order` 仅在 `session_kind = 'standard'` 内递增，与常驻群聊标签隔离。

---

## 2. 双一级视图与端侧协同机制

### 2.1 双一级视图信息架构：管理归流水线列表，执行归工作台

```text
最左 40px Activity Rail：
  [💬] 工作台（专注干活）
       ├─ 侧栏上方「▾ 项目 [+]」（永远置顶，本机目录直聊，需要时一键升级为需求）
       └─ 侧栏下方「▾ 我的需求」
            ├─ 待处理区：仅展示指派给我的未完成需求 + 有待处理契约变更（hasPendingChange）的需求（置顶琥珀提醒）
            │    每行副标题仅展示「我的个人状态」（待开始 / 待开始 · 上游已交接 / 进行中 / 契约变更待处理）
            └─ 可折叠「已完成 (N)」：我负责阶段已全部完成且无待处理变更的需求
  [📋] 需求管理（Linear 风格迭代需求流水线列表）
       ├─ 顶部切换/管理迭代周期 + 视角切换 + 成员筛选 +「模板」管理 +「+ 新建需求」
       ├─ 纯净暖纸白流水线列表：展示扁平阶段链（○ 后端 → ● 前端 → ○ 测试，多活跃阶段同亮绿点）+ 整体流转摘要 +「我的」状态胶囊
       └─ 右侧「需求预设抽屉」：编辑 PRD、扁平有序编排阶段与负责人、存为模板、「进入工作台 →」
  [✨] Skills   [🧠] 记忆   [👥] 群聊
```

### 2.2 极简 40px 顶栏（唯一动作区 + 多阶段切换）、对话区接棒卡与纯只读 Inspector

1. **职责彻底分离**：
   - **需求管理抽屉**：只管规划（编辑 PRD、编排阶段、套模板、查看各阶段产出与分发进度），彻底移除每行执行按钮，右上角唯一出口 `进入工作台 →`。
   - **工作台 40px 顶栏 = 唯一阶段操作区**：
     - 同一成员负责多个阶段时，左侧展示 **我的阶段切换器**（显示 `1/N` 及其他阶段待处理角标），一键切换聚焦阶段且共用同一 Worktree 与主会话；
     - 右侧最多 2 个核心按钮 + `⋯` 收纳菜单：待开始显示 `接棒开始`/`开始处理`，进行中显示 `完成并交接`（或 `修完回传 · <发起阶段>`）+ `分发任务` + `⋯ (打回上游 / 契约变更 / 跳过)`，已完成显示 `已完成` + `分发任务` + `⋯ (打回上游 / 契约变更 / 重开)`。
2. **对话区接棒开干卡**：空会话进入需求时直接呈现上游交接/PRD 摘要 + 一键 `接棒并让 AI 开始处理`。
3. **顶部协作任务横幅**：统一承载 `协作任务` / `打回返工` / `契约变更`，支持多条切换，点击 `交给 AI 处理` 严格延续当前主会话与同一个 Worktree。
4. **右侧 Inspector（纯只读参考 + 实时分发追踪）**：移除重复的动作卡片与重复横幅，只展示紧凑流程时间轴（我负责多阶段时可点选切换聚焦）、**协作分发追踪**（实时展示待处理/处理中/已回传/已忽略）、PRD、上游交接引用与本机 Worktree 信息。

### 2.3 端侧热会话 AI 总结、交接与记忆库解耦及自动 Worktree

1. **端侧生成交接 / 契约变更摘要（Zero-LLM-Server）**：由本机 Desktop 采集当前 Worktree `git diff`（`{ branch, commitSha, changedFiles }`）与会话上下文，按 `stage_complete` 或 `contract_change` 模式在本地节点生成纯净 Markdown 摘要（剥离工具调用前的过程旁白）。
2. **交接与团队记忆库彻底解耦**：提交阶段交接、任务分发或契约变更时仅执行确定性密钥扫描（`422` 拦截泄露），记录独占保存在 `stage_handoffs` 与需求常驻群聊流转卡中，通过渐进式披露 MCP 按需召回，**不自动写入** `memories`（`syncToMemory` 默认 `false` 且服务端不再写入，防止流程性交接与跨阶段合并污染四层长期知识库）。如需将高价值架构决策或踩坑经验沉淀为长期记忆，由成员在「记忆知识库」手动记录或由 Agent 主动调用 MCP `upsert_memory`。
3. **端侧自动匹配本机项目与静默建 Worktree**：基于 `ProjectStore` 技术栈指纹与 PRD/交接文档文件路径实证自动绑定本地仓库并创建 `~/.tboat/worktrees/<projectSlug>/<reqCode>`，始终尊重用户手动改选。

---

## 3. PostgreSQL 17 幂等数据模型

在 [schema.ts](../apps/server/src/db/schema.ts) 与 [db/index.ts](../apps/server/src/db/index.ts) 中幂等建表与增量加列，确保新库与存量库零报错启动：

```sql
-- 1. 迭代周期
CREATE TABLE IF NOT EXISTS sprints (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  goal TEXT,
  status TEXT NOT NULL DEFAULT 'active',          -- planned | active | completed
  start_date TEXT,
  end_date TEXT,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. 需求实体（不含企业项目字段，board_status 严格由阶段状态与取消标记派生）
CREATE TABLE IF NOT EXISTS requirements (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  sprint_id TEXT REFERENCES sprints(id) ON DELETE SET NULL,
  code TEXT NOT NULL,                             -- 团队内递增：REQ-1, REQ-2...
  title TEXT NOT NULL,
  prd_content TEXT NOT NULL DEFAULT '',
  prd_links JSONB NOT NULL DEFAULT '[]'::jsonb,
  board_status TEXT NOT NULL DEFAULT 'todo',      -- 派生状态：todo | in_progress | blocked | done | canceled
  priority TEXT NOT NULL DEFAULT 'medium',
  owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
  group_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  canceled_at TIMESTAMPTZ,
  canceled_reason TEXT,
  archived_at TIMESTAMPTZ,
  position INTEGER NOT NULL DEFAULT 0,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. 需求有序阶段（默认 status = 'pending'，支持多阶段同时 'active' 与多负责人 assignee_user_ids）
CREATE TABLE IF NOT EXISTS requirement_stages (
  id TEXT PRIMARY KEY,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  step_index INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',         -- pending | active | blocked | done | skipped
  blocked_reason TEXT,
  assignee_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  assignee_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  mandatory_skill_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  handoff_prompt_hint TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3.5 团队流程模板（新团队仅首次自动注入 3 套可编辑起步模板，受 teams.default_templates_seeded 门控）
ALTER TABLE teams ADD COLUMN IF NOT EXISTS strict_stage_ownership BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE teams ADD COLUMN IF NOT EXISTS default_templates_seeded BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS requirement_templates (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  stages JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. 阶段完成交接与契约变更记录
CREATE TABLE IF NOT EXISTS stage_handoffs (
  id TEXT PRIMARY KEY,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  from_stage_id TEXT NOT NULL REFERENCES requirement_stages(id) ON DELETE CASCADE,
  to_stage_id TEXT REFERENCES requirement_stages(id) ON DELETE SET NULL,
  version INTEGER NOT NULL DEFAULT 1,
  handoff_kind TEXT NOT NULL DEFAULT 'stage_complete', -- stage_complete | contract_change
  sync_only BOOLEAN NOT NULL DEFAULT FALSE,
  markdown_content TEXT NOT NULL,
  git_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  generated_by_agent_kind TEXT,
  confirmed_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sync_memory_id TEXT REFERENCES memories(id) ON DELETE SET NULL, -- deprecated: handoffs no longer auto-sync to memories (always NULL)
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE stage_handoffs ADD COLUMN IF NOT EXISTS handoff_kind TEXT NOT NULL DEFAULT 'stage_complete';

-- 5. 需求通知与待处理契约变更动作表
CREATE TABLE IF NOT EXISTS requirement_notifications (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  requirement_id TEXT REFERENCES requirements(id) ON DELETE CASCADE,
  stage_id TEXT REFERENCES requirement_stages(id) ON DELETE SET NULL,
  handoff_id TEXT REFERENCES stage_handoffs(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,                             -- stage_assigned | stage_activated | handoff_received | handoff_synced | contract_change | requirement_updated
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  action_status TEXT NOT NULL DEFAULT 'none',     -- none | pending | applied | ignored
  acted_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE requirement_notifications ADD COLUMN IF NOT EXISTS action_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE requirement_notifications ADD COLUMN IF NOT EXISTS acted_at TIMESTAMPTZ;

-- 6. 需求群聊与结构化消息扩展（sessions & messages 幂等增量列）
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS session_kind TEXT NOT NULL DEFAULT 'standard';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model_id TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS reasoning_effort TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS sessions_req_group_uidx
  ON sessions(requirement_id) WHERE session_kind = 'requirement_group' AND requirement_id IS NOT NULL;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS message_kind TEXT NOT NULL DEFAULT 'chat';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS mentioned_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS mention_targets JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS transition_payload JSONB;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS card_payload JSONB;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS bot_action JSONB;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS messages_session_kind_seq_idx ON messages(session_id, message_kind, seq);
CREATE INDEX IF NOT EXISTS messages_card_handoff_idx ON messages((card_payload->>'handoffId')) WHERE card_payload IS NOT NULL;
```

---

## 4. REST API、WebSocket 与共享协议契约

### 4.1 REST API（`/api/v1`）

| 路径 | 方法 | 说明 |
| :--- | :--- | :--- |
| `/api/v1/teams/:teamId/sprints` | `GET / POST` | 列出或新建迭代周期 |
| `/api/v1/sprints/:id` | `PATCH / DELETE` | 更新或删除迭代周期 |
| `/api/v1/teams/:teamId/settings` | `GET / PATCH` | 读取或更新团队设置（含 `strictStageOwnership`；`GET` 面向所有成员，`PATCH` 仅 admin/owner） |
| `/api/v1/teams/:teamId/requirement-templates` | `GET / POST` | 列出（首次按语言懒注入 3 套可编辑起步模板，删除后不再回写）或新建团队流程模板（支持多负责人 `assigneeUserIds`） |
| `/api/v1/requirement-templates/:id` | `PATCH / DELETE` | 更新或删除团队流程模板 |
| `/api/v1/teams/:teamId/requirements` | `GET / POST` | 筛选（默认排除已归档，支持 `includeArchived`、`assigneeUserId` 多负责人筛选）或新建需求 |
| `/api/v1/teams/:teamId/requirements/sync` | `GET` | 返回迭代、全量/增量需求（默认排除已归档，支持 `includeArchived`）、按多负责人过滤的 `myRequirements` 与未结案通知 |
| `/api/v1/requirements/:id` | `GET / PATCH / DELETE` | 读取、更新（含 `archived?: boolean`）或删除需求 |
| `/api/v1/requirements/:id/cancel` | `POST` | 取消需求（`{ reason? }`），设置 `canceledAt` / `boardStatus = 'canceled'` 并在群聊记录流转 |
| `/api/v1/requirements/:id/reopen` | `POST` | 重新开启已取消或已归档需求，清空 `canceledAt`/`canceledReason`/`archivedAt` 并重算 `boardStatus` |
| `/api/v1/requirements/:id/stages` | `PUT` | 整体增删改排序阶段结构（支持 `assigneeUserIds` 多负责人）并同步群成员与通知；删除阶段自动结案其待处理变更 |
| `/api/v1/requirements/:id/stages/:stageId/context` | `GET` | 拉取 PRD + 上游交接与契约变更记录 + 阶段强制 Skills + 该需求标准开发会话（`sessionKind='standard'`）+ 群聊元数据与最近消息 |
| `/api/v1/requirements/:id/group-context` | `GET` | 懒确保并拉取需求群聊上下文（支持 `afterSeq` / `beforeSeq` / `aroundSeq`+`window` / `messageIds` / `limit` / `compact` / `includeContextMarkdown`） |
| `/api/v1/requirements/:id/group/search` | `GET` | 零 LLM 混合检索（384d 语义 + 词法 + `kinds`/`cardKinds`/`author` 过滤）返回紧凑命中摘要与 `seq` |
| `/api/v1/requirements/:id/group/cards/:messageId/action` | `POST` | 在需求群聊中对交互卡片执行 `apply` / `ignore` / `resolve`，按接收人维护 `recipientStatuses` / `resolvedCount` / `totalRecipients` 并推送实时更新 |
| `/api/v1/requirements/:id/stages/:stageId/{start,reopen,block,unblock,skip,restore}` | `POST` | 执行语义流转命令（可选 `{ reason }`），遵守 `strictStageOwnership`（未开启时写入代操作审计标注），重算 `boardStatus` 并广播实时事件 |
| `/api/v1/requirements/:id/stages/:stageId/transition` | `POST` | 统一阶段流转入口（`{ command, reason? }`） |
| `/api/v1/requirements/:id/stages/:stageId/handoff` | `POST` | `stage_complete` 支持 `toStageIds` 多目标并行交接与单人自交接（`selfHandoff: true`），返回 `handoff` + `handoffs` 并推送聚合交互卡片 |
| `/api/v1/requirements/:id/stages/:stageId/dispatch` | `POST` | 批量按阶段分发协作任务（`task_dispatch`）、打回返工（`rework`）或契约变更（`contract_change`），向目标阶段所有 `assigneeUserIds` 扇出卡片与通知 |
| `/api/v1/sessions/:id/promote-to-requirement` | `POST` | 将项目直聊升级为需求（`currentStageStatus: 'done'` → 阶段 1 完成并交接；`'active'` → 阶段 1 继续进行并向阶段 2 推送变更；`syncOnly` 为兼容别名） |
| `/api/v1/notifications` | `GET` | 异步拉取通知列表（支持 `teamId`、`unreadOnly`、`since`、`limit`） |
| `/api/v1/notifications/:id/read` | `POST` | 标记单条通知已读并返回最新 `unreadCount` |
| `/api/v1/notifications/read-all` | `POST` | 将未读通知标记 `read_at = NOW()`，同时保留 `action_status = 'pending'` 直至显式 `apply` / `ignore` |
| `/api/v1/notifications/:id/action` | `POST` | 处理契约变更通知：`apply` / `ignore` 同步更新对应群聊卡片的 `recipientStatuses` 并在 `apply` 时自动激活目标阶段 |

### 4.2 WebSocket 实时事件与 `@tboat/protocol` 派生纯函数

- **WebSocket `WsRequirementUpdateAction`**：`created` | `updated` | `deleted` | `stages_updated` | `stage_started` | `stage_blocked` | `stage_unblocked` | `stage_skipped` | `stage_restored` | `handoff_submitted` | `handoff_synced`（遗留） | `contract_change_pushed` | `contract_change_applied` | `task_dispatched` | `stage_rework` | `card_resolved` | `requirement_canceled` | `requirement_reopened`。
- **WebSocket `WsNotificationEvent` 新增 `requirement_group_message`**：按群成员精准推送 `{ teamId, requirementId, requirementCode, groupSessionId, message, mentionedMe, isUpdate }`；**SSE `SessionSseEvent` 新增 `message_updated`** 用于卡片状态原地刷新。
- **共享派生函数（`@tboat/protocol`）**：
  - `deriveRequirementStatus(stages, { canceled? })` -> `'todo' | 'in_progress' | 'blocked' | 'done' | 'canceled'`
  - `deriveRequirementFlowSummary(stages, { canceled? })` -> `{ status, phase, activeStages, blockedStages, completedStages, lastCompletedStage, nextPendingStage }`
  - `deriveMyRequirementPerspective(requirement, userId, notifications)` -> `{ isAssignedToMe, myStages, primaryStage, myStatus, hasPendingChange, pendingChangeNotifications, hasUpstreamHandoff }`
  - `requirement-flow.ts`：`orderStages`、`getStageAssigneeIds`、`isStageAssignedToUser`、`resolveStageTransition`、`deriveStageActions`、`getHandoffTargetCandidates` / `findDefaultHandoffTarget`、`getContractChangeTargetCandidates` / `findDefaultContractChangeTargets`、`isPendingChangeNotification` / `getPendingChangesForUser`、`resolveHandoffKind`
