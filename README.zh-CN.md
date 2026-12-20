# TBoat — 开源多代理 AI 编程工作台与 Team Agent

<p align="center">
  <strong>在一个桌面工作台并行驱动 11+ 本地 AI Coding Agent —— 更内置研发团队并行协作与自动构建的企业知识库。</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work"><img src="https://img.shields.io/badge/官网-tboat.work-0f172a.svg" alt="Official Website" /></a>
  <a href="https://console.tboat.work"><img src="https://img.shields.io/badge/官方云端-console.tboat.work-2563eb.svg" alt="Hosted Cloud" /></a>
  <a href="https://github.com/cnny/tboat/releases/latest"><img src="https://img.shields.io/github/v/release/cnny/tboat?label=客户端下载&color=0d9488" alt="Latest Release" /></a>
  <a href="https://github.com/cnny/tboat/actions/workflows/ci.yml"><img src="https://github.com/cnny/tboat/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg" alt="License" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg?logo=node.js&logoColor=white" alt="Node.js >= 22" /></a>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="./README.zh-TW.md">繁體中文</a> ·
  <a href="./README.ja.md">日本語</a> ·
  <a href="./README.ko.md">한국어</a> ·
  <a href="./README.es.md">Español</a><br />
  <a href="./README.fr.md">Français</a> ·
  <a href="./README.de.md">Deutsch</a> ·
  <a href="./README.pt-BR.md">Português (Brasil)</a> ·
  <a href="./README.ru.md">Русский</a> ·
  <a href="./README.it.md">Italiano</a> ·
  <a href="./README.ar.md">العربية</a>
</p>

<p align="center">
  <a href="https://www.tboat.work">官方网站</a> ·
  <a href="https://console.tboat.work">免费创建云端团队</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">下载客户端</a> ·
  <a href="#企业自托管部署指南">自托管部署指南</a> ·
  <a href="./CONTRIBUTING.md">参与贡献</a> ·
  <a href="./SECURITY.md">安全策略</a>
</p>

![TBoat 多代理 AI 编程工作台 — 独立 Git Worktree 隔离的跨引擎 Subagent 并行开发与右侧行内 Diff 审查](./docs/screenshots/workbench-multi-agent.png)

*在一个工作台里并肩编排 Codex、Claude Code、Antigravity 等 11+ 本地 Coding Agent：跨引擎 Subagent 在独立 Git Worktree 中并行开发与复核，自动召回团队记忆，右侧就地审阅 Git 变更、AI 起草提交并创建 PR。*

---

## TBoat 是什么？

**TBoat** 是一款开源桌面端**多代理（Multi-Agent）AI 编程工作台**（类似 **Orca**、**T3 Code** 的多代理编排体验），并从底层为研发团队打造成完整的 **Team Agent** 协同平台：

1. **多代理 AI 编程工作台**：在一个统一的桌面工作台里并行驱动并编排 **11 种主流本地 Coding Agent**（**Codex、Claude Code、Antigravity、Cursor、OpenCode、GitHub Copilot、Kimi Code、Kiro、Hermes、WorkBuddy、Qoder**）及自定义 **ACP** 代理——原生支持独立 **Git Worktree** 隔离、跨引擎 Subagent 协同、行内代码块级 Diff 审查、内置终端与页面预览浏览器。
2. **专为研发团队打造的 Team Agent（团队协作 + 自动构建企业知识库）**：把多代理 AI 编程从“单人效率工具”升级为“团队协同系统”。团队围绕同一条需求并行拆分阶段（**产品设计 → 前后端并行开发 → 测试验收**），在置顶需求群聊中同频对齐；与此同时，Agent 在日常开发、联调与验收中自动将经过验证的业务规则、架构决策、踩坑经验与测试流程沉淀为**带版本溯源的企业共享记忆图谱**与**可复用团队 Skills**，通过 MCP 原生按需注入每位成员的本地 Agent。

> **本地优先 & Zero-LLM-Server**：每位成员沿用自己的本地 CLI 订阅（BYOS）。所有模型调用、代码修改、Git Diff 与 API Key 均严格留在开发者本机，TBoat 服务端**不保存任何 LLM API Key**，也**不托管业务源码**。

---

## 多代理 AI 编程工作台

告别散落一桌的终端标签页与孤立聊天窗，在一个专注的桌面工作台里调度所有本地 Coding Agent 并就地验证改动：

- **原生接入 11 种 Coding Agent + 自定义 ACP**：内置支持 **Codex、Claude Code、Antigravity (`agy`)、Cursor、OpenCode、GitHub Copilot、Kimi Code、Kiro、Hermes、WorkBuddy、Qoder**，并可通过 **ACP**（Agent Client Protocol）接入自研或内部代理。按会话自由选择 Agent 与模型，同一任务中途切换引擎时自动携带近期对话摘要无缝续聊。
- **跨引擎 Subagent 与独立 Git Worktree 隔离**：在彼此隔离的 **Git Worktree** 中并行运行多个不同引擎的 Agent——例如由 Codex 主导实现核心逻辑，同时调度 Claude Code 与 Antigravity 并行开发子模块，或请另一种引擎只读复核当前改动，结果汇总回当前阶段由你审查。
- **改完代码，就地验证**：右侧原生集成**文件浏览**、**行内代码块级 Diff 审查**（支持按代码块暂存或撤销）、**项目终端**与**内置浏览器预览**（可直接点选页面 DOM 元素发给 Agent 修改）；同时支持**多仓库关联到同一需求**以及**定时巡检任务**。

![TBoat 多代理接入管理 — 原生支持 11 种主流本地 Coding Agent 与自定义 ACP 代理](./docs/screenshots/multi-agent-providers.png)

*沿用你熟悉的本地 Agent 与个人订阅：在一处统一管理 11 种主流本地 Coding Agent 与自定义 ACP 代理，实时查看各引擎用量配额与多账号切换。*

---

## Team Agent：研发团队并行协作

大多数 AI 编程工具止步于单个开发者的电脑。TBoat 在不集中托管源码和模型密钥的前提下，把整支研发团队的本地 Agent 围绕真实需求连接起来：

- **需求驱动的多阶段并行流水线**：围绕同一条需求拆分并行阶段（**产品设计 → 前端开发 & 后端开发并行 → 测试验收**），在需求池管理优先级、迭代排期与截止日期，看板上谁在做、谁在等、哪里阻塞一目了然。
- **需求常驻群聊与 `@TBoat 助手`**：每条需求自动绑定专属置顶群聊（唯一真相源）。在群里 `@TBoat 助手` 即可结合需求上下文与聊天记录梳理前后端分工、补齐验收条件；前后端在各自阶段会话里操作本地项目，同时在群里快速对齐字段与契约。
- **跨阶段交互式交接卡与接口契约变更精准通知**：Agent 随进展维护阶段笔记并起草结构化交接说明，多方联调通过后提交交接卡给测试验收，发现问题可退回指定阶段复验。接口或验收条件临时调整时，精准通知受影响阶段并在群内追踪处理状态。
- **仅本人可见的本地 AI 预检**：收到同事的协作卡片或需求变更通知后，可先唤起本机 Agent 结合本地源码分析影响面——**预检结论仅本人可见**，确认后再由你决定如何回复团队。

![TBoat 团队协同 — 需求并行流水线、常驻需求群聊与跨阶段交互式交接卡](./docs/screenshots/team-requirements-chat.png)

*一条需求，多人并肩推进：在迭代流水线中并行拆分前后端与测试阶段，右侧常驻需求群聊与 `@TBoat 助手` 实时对齐接口字段、召回团队规范并完成阶段交接。*

---

## 自动构建企业知识库

把每天开发、联调与验收中验证过的经验自动沉淀下来，让团队的工程认知随迭代持续复利，不再随聊天记录和人员流动流失。

### 企业共享记忆图谱

- **从真实研发中自动沉淀与修订**：需求联调通过或测试验收完成后，Agent 自动提炼并修订经过验证的业务规则、架构决策与踩坑经验——保留每一版的贡献人与修改依据，支持成员标记争议、管理员锁定核心规则或一键回退版本。
- **四层正交权限作用域**：**个人记忆**严格保存在本机，绝不自动上传；**项目、部门、公司**三层团队知识按组织边界治理，Agent 仅按每位成员的权限范围检索可用记忆。
- **确定性双语混合检索与防泄密扫描**：服务端内置确定性中英双语 **384 维混合检索**（`pgvector`）与**敏感信息扫描器**，在记忆写入共享库前自动拦截密钥与敏感凭证。

![TBoat 企业知识库 — 按公司、部门、项目分层治理的可视化企业共享记忆图谱](./docs/screenshots/enterprise-knowledge-graph.png)

*可视化浏览与治理企业共享记忆知识图谱：按公司、部门与项目集群直观检索业务规则与架构决策，右侧面板按标签与业务域快速定位每一条可追溯记忆。*

### 可复用团队技能库（MCP 渐进式按需注入）

- **把验证过的做法沉淀为团队标准**：Agent 自动将可复用的回归检查、发版清单与排错流程提炼为 Skill 草稿，经团队策略审核后发布为**非对称加密签名的 Skill Bundle**。
- **记忆变更感知与 MCP 原生按需注入**：每条 Skill 均关联其所依赖的团队记忆——底层业务规则修改或失效时自动提示团队核对修订；所有已发布的记忆与 Skills 通过 Streamable HTTP **`/mcp`** 渐进式按需注入每位成员的本地 Coding Agent，精准复用而不撑爆上下文。

![TBoat 团队技能库 — Agent 自动提炼的可复用团队 Skills、适用引擎、复用统计与关联团队记忆](./docs/screenshots/team-skills-library.png)

*一次验证，全员复用：查看团队 Skills 的复用次数、关联团队记忆、签名 Bundle 文件结构与脚本安全提示，经审核发布后自动通过 MCP 同步至全员本地 Coding Agent。*

---

## 本地执行与 Zero-LLM-Server 安全架构

TBoat 的团队协作与知识库层在架构上与业务源码、大模型计费路径彻底解耦：

| 设计原则 | 实现机制 |
|---|---|
| **Zero-LLM-Server 与自带订阅（BYOS）** | 所有大模型推理、源码读写、Git Diff、终端命令与浏览器调试均**严格在员工本机执行**，直接使用员工现有的本地 CLI 订阅。TBoat 服务端**不保存任何 LLM API Key**，也**不托管业务源码**。 |
| **服务端断网离线可用** | 企业服务器临时宕机或网络中断时，TBoat Desktop 自动降级为本地离线模式——摘除不可达的企业 MCP 节点，**绝不强制登出、绝不清空本地工作区与凭证**，本地 AI 写代码零阻断，恢复后自动回连。 |
| **能力驱动的多版本兼容** | 桌面端始终可自由升级至最新版本，启动时按服务端 `/api/v1/server-info` 声明的细粒度 `capabilities` 动态适配功能开关，旧版自托管服务端也能第一时间享受纯客户端改进。 |
| **零隐私遥测更新检测** | 客户端与自托管服务端仅通过纯静态 `GET https://updates.tboat.work/manifest.json` 检查新版，**不上报任何公司、账号或项目信息**。内网环境可在 **设置 → 系统** 关闭或配置 `TBOAT_UPDATE_CHECK_ENABLED=false`（白标编译设 `TBOAT_CLOUD_BASE_DOMAIN=""` 即可隐藏云端入口）。 |

---

## 使用方式对比：官方云端 vs 开源自托管

两种方式共用同一套开源核心引擎与同一个 **TBoat Desktop** 客户端，源码与模型调用始终留在员工本机：

| 部署模式 | 适用场景 | 入口 |
|---|---|---|
| **TBoat Cloud 官方云** | 希望零运维、1 分钟拿到专属 HTTPS 空间（`https://<企业代号>.tboat.work`） | 前往 **[console.tboat.work](https://console.tboat.work)** 免费开通 · 官网 **[www.tboat.work](https://www.tboat.work)** |
| **开源自托管（Docker）** | 企业内网 / 自有 VPC / NAS 单企业独立部署 | 直接拉取 `ghcr.io/cnny/tboat-server:latest` 或运行 [`compose.selfhosted.yml`](./compose.selfhosted.yml) |

---

## 客户端下载与安装

前往 **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)**（或从官网 **[www.tboat.work](https://www.tboat.work)** 点击「下载客户端」）获取 macOS / Windows / Linux 对应安装包：

| 平台 | 安装包文件 | 安装步骤 |
|---|---|---|
| **macOS（Apple Silicon `arm64`）** | `TBoat-<version>-mac-arm64.dmg`（或 `.zip`） | 打开 `.dmg` 将 **TBoat.app** 拖入 **应用程序（Applications）** 后启动。<br>*(说明：若当前版本尚未经过 Apple 公证，首次打开遇系统拦截可在终端执行 `xattr -cr /Applications/TBoat.app` 或右键「打开」放行一次。)* |
| **Windows（`x64`）** | `TBoat-<version>-win-x64.exe` | 双击运行 NSIS 安装程序按向导完成安装。 |
| **Linux（`x64`）** | `TBoat-<version>-x86_64.AppImage` *（v0.1.1 为 `*-linux-x86_64.AppImage`）* | 执行 `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage`。 |

### 首次启动连接团队

打开 **TBoat Desktop** → 点击**连接企业空间**，提供两种入口自由切换：
1. **官方云端（`*.tboat.work`）**：
   - 已有云端团队：直接输入**企业代号**（如 `acme`，自动拼接 `https://acme.tboat.work`）即可登录或申请加入。
   - 还没有团队：点击「**免费创建云端团队**」跳转 **[console.tboat.work](https://console.tboat.work)**，开通完成后点击「**在 TBoat Desktop 中打开**」（`tboat://connect?...`）一键唤起客户端并自动回填地址与邮箱。
2. **自建服务（Self-Hosted）**：
   - 输入企业自部署地址（如 `https://tboat.your-company.com` 或内网 `http://10.0.0.5:3100`），按提示登录、提交入驻申请或完成首次管理员初始化。

<details>
<summary><strong>校验安装包完整性（可选）</strong></summary>

每个 Release 均附带 `SHA256SUMS.txt`：

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

</details>

---

## 企业自托管部署指南

单企业开源版包含完整的 `@tboat/server` 控制面、预构建管理后台 `/admin/`、PostgreSQL 17（`pgvector`）与 Redis 7，数分钟即可通过 Docker 一键启动。

### 环境要求
- Linux / macOS 服务器，已安装 **Docker Engine 24+** 与 **Docker Compose v2**
- 推荐最低配置：**2 vCPU / 4 GiB 内存 / 20+ GiB SSD**（服务端不跑大模型，无需 GPU）

### 第 1 步：获取配置模板并填写强密钥

```bash
git clone https://github.com/cnny/tboat.git
cd tboat
cp .env.selfhosted.example .env.selfhosted
```

生成随机强密钥填入 `.env.selfhosted`（数据库和 Redis 密码请使用纯字母数字/十六进制，避免 URL 特殊字符）：

```bash
openssl rand -hex 32   # 填入 COOKIE_SECRET（生产环境强制 >= 32 位）
openssl rand -hex 16   # 填入 POSTGRES_PASSWORD
openssl rand -hex 16   # 填入 REDIS_PASSWORD
```

重点配置项说明：
- `PUBLIC_SERVER_URL`：外部访问基地址（如 `https://tboat.your-company.com`，也支持内网反代子路径如 `https://intranet.corp.com/tboat`）。
- `TRUST_PROXY`：前面有 Nginx / Caddy / Traefik 反向代理时设为 `1`（切勿在公网设为无界 `true`）。
- `TBOAT_BIND_HOST`：同机走反代建议设为 `127.0.0.1`，内网直连可设为 `0.0.0.0`。
- `TBOAT_UPDATE_CHECK_ENABLED`：纯离线内网环境设为 `false`。

### 第 2 步：启动自托管服务

**方式 A — 从源码本地构建并启动（推荐）：**

```bash
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

**方式 B — 直接拉取官方预构建多架构镜像（支持 `linux/amd64` 与 `linux/arm64`）：**

```bash
docker pull ghcr.io/cnny/tboat-server:latest
TBOAT_SERVER_IMAGE=ghcr.io/cnny/tboat-server:latest \
  docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --no-build
```

### 第 3 步：首次管理员安全初始化

1. 查看服务端启动日志，获取一次性 **24 小时有效的 `setupToken`**（内置防并发抢注锁）：
   ```bash
   docker compose -f compose.selfhosted.yml logs -f tboat-server
   ```
2. 浏览器访问 `${PUBLIC_SERVER_URL}/admin/#/setup`，输入 `setupToken`、企业名称与首位 Owner 管理员账号完成初始化。
   - 若令牌过期尚未完成初始化，可重新生成：
     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```
   - 自动化无人值守部署也可在空库首次启动前通过 `.env.selfhosted` 的 `TBOAT_INITIAL_ADMIN_EMAIL` 与 `TBOAT_INITIAL_ADMIN_PASSWORD` 预置首管。
3. 验证服务健康状态：
   ```bash
   curl -fsS http://127.0.0.1:3100/api/v1/health
   ```

<details>
<summary><strong>第 4 步：反向代理配置 HTTPS（Caddy / Nginx 示例）</strong></summary>

务必关闭响应缓冲，确保 SSE 实时事件流（`/api/v1/sessions/:id/stream`）与 Streamable HTTP `/mcp` 零延迟推送：

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

</details>

<details>
<summary><strong>第 5 步：日常升级与数据备份</strong></summary>

数据库表结构支持幂等自动迁移（`ensureSchema`），可跨版本平滑升级：

```bash
# 1. 升级前务必先备份 PostgreSQL
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. 拉取最新代码并重建重启
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</details>

---

## 系统架构图

```mermaid
flowchart LR
  subgraph LocalA["开发者 A 本机（单人本地执行节点）"]
    DesktopA["TBoat Desktop 工作台"]
    ConnA["内置 Connector + 本地 CLI (Codex / Claude Code / agy / ...)"]
    RepoA["本地 Git 仓库 + 独立 Worktrees"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["开发者 B 本机（单人本地执行节点）"]
    DesktopB["TBoat Desktop 工作台"]
    ConnB["内置 Connector + 本地 CLI"]
    RepoB["本地 Git 仓库 + 独立 Worktrees"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["TBoat 控制面（Zero-LLM-Server）"]
    API["Fastify 5 REST + SSE + WebSocket + Admin 后台"]
    MCP["Streamable HTTP /mcp（渐进式按需检索）"]
    Search["确定性 384 维双语混合检索 + 防泄密扫描"]
    PG[("PostgreSQL 17 + pgvector")]
    Redis[("Redis 7 (Pub/Sub + 在线状态)")]
    API <--> PG
    API <--> Redis
    MCP <--> PG
    MCP <--> Search
  end

  DesktopA <-->|"REST / SSE / WS（仅限本人账号）"| API
  ConnA <-->|"作用域受限 MCP Token"| MCP
  DesktopB <-->|"REST / SSE / WS（仅限本人账号）"| API
  ConnB <-->|"作用域受限 MCP Token"| MCP
```

---

## 本地源码开发与调试

### 前置依赖
- Node.js `>= 22`
- Docker（通过 `compose.yml` 一键拉起本地开发用 PostgreSQL 17 + Redis 7）
- 本机已安装并登录至少一个本地 Coding CLI（如 `codex`、`claude`、`agy`）

```bash
# 1. 启动开发数据库并编译全部工作区
cp .env.example .env
npm run db:up
npm install
npm run build

# 2. 终端 1：启动服务端（默认 http://localhost:3100，管理后台 /admin/）
npm run dev:server

# 3. 终端 2：启动 Electron 桌面端
npm run start:desktop
```

<details>
<summary><strong>可选：独立无头 CLI Connector 与常用校验命令</strong></summary>

#### 独立无头 CLI Connector（远程开发机接入）

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

#### 常用校验命令

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

</details>

---

## 仓库结构与 Open-Core 许可证

TBoat 采用严格的单向依赖 **Open-Core 2 仓架构**：
- **本公开开源仓库（`cnny/tboat`）**：100% 开源的单企业服务端（`@tboat/server`）、桌面工作台（`@tboat/desktop`）、管理后台（`@tboat/admin`）、CLI Connector（`@tboat/connector`）、协议层（`@tboat/protocol`）与设计系统（`@tboat/design-system`）。
- **独立私有云包装仓库（`tboat-cloud`）**：仅作为下游通过中立 Open-Core 扩展点（`TenantResolver`、`QuotaGuard`、`PublicBaseUrlResolver`、`CookieScopeResolver`、`OriginPolicy`、`TenantDbRunner`）消费 `@tboat/server` 与 `@tboat/protocol`，运行 [www.tboat.work](https://www.tboat.work) 多租户托管云，确保开源版与云端版共享同一核心引擎零分叉。

| 目录 | 包名 | 许可证 (SPDX) | 职责 |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | 共享 Zod 契约、URL 规范化、能力门控矩阵、更新清单、需求状态机 |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | 设计令牌、皮肤主题、排版与图标体系 |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | 本地个人节点守护进程与 CLI，桥接本地 Agent 与 `/mcp` |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Zero-LLM-Server 控制面、REST/WS/SSE 接口、`/mcp` 网关与 Open-Core 库导出 |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | 企业治理、成员审批/邀请、Skill 审核与用量统计后台（`/admin/`） |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | 跨平台 Electron 桌面工作台（多代理编排、内置 Connector 与离线模式） |

---

## 社区、治理与开源协议

- **官方网站**：[https://www.tboat.work](https://www.tboat.work)
- **官方云端控制台**：[https://console.tboat.work](https://console.tboat.work)
- **客户端下载（GitHub Releases）**：[https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **贡献指南**：[CONTRIBUTING.md](./CONTRIBUTING.md) · **贡献者许可协议（CLA）**：[CLA.md](./CLA.md)
- **安全漏洞披露**：[SECURITY.md](./SECURITY.md)（`security@tboat.work`）
- **行为准则**：[CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **更新日志**：[CHANGELOG.md](./CHANGELOG.md)
- **许可证全文**：[LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

个人、团队及企业内部免费自托管使用完全不受限制；若修改 `AGPL-3.0-only` 组件并对外提供网络服务，需按 `AGPL-3.0-only` 条款公开对应修改源码。
