# TBoat — 开源 Zero-LLM-Server 团队 AI 研发工作台

<p align="center">
  <strong>让团队的本地 AI Coding Agent 并肩开发 —— 源码不上传、模型密钥不托管、经验沉淀进团队知识库。</strong>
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
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work">官方网站</a> ·
  <a href="https://console.tboat.work">免费创建云端团队</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">下载客户端</a> ·
  <a href="#企业自托管部署步骤docker-一键部署">自托管部署指南</a> ·
  <a href="./CONTRIBUTING.md">参与贡献</a> ·
  <a href="./SECURITY.md">安全策略</a>
</p>

---

## 产品介绍

**TBoat** 是一款开源的 **Zero-LLM-Server（服务端零大模型）** 与 **BYOS（自带订阅）** 团队 AI 研发协同工作台，同时适用于个人开发者与多人研发团队。

当下研发团队普遍使用本地 Coding Agent（如 **Codex、Claude Code、Antigravity (`agy`)、Cursor、OpenCode、GitHub Copilot、Kimi Code、Kiro、Hermes、WorkBuddy、Qoder** 及 **ACP** 协议 Agent），但每个人的对话、约定和排错经验都散落在各自电脑里；而如果把公司源码和模型 API Key 集中托到云端，又会带来合规、成本和安全风险。

**TBoat 的核心设计：**
- **Zero-LLM-Server & 严格本机执行**：所有大模型推理、源码读写、Git Diff、终端命令和浏览器调试均**严格在员工自己的电脑上执行**，使用员工本人订阅；服务端**不保存任何 LLM API Key**，不托管业务源码。
- **需求驱动的多人并行协同**：每条需求自动绑定专属 **需求群聊（唯一真相源）** 与多阶段并行看板（产品设计 → 前后端并行开发 → 测试验收），支持多阶段并行交接、面向指定成员的交互式协作卡片与仅被 `@` 成员可见的本地 AI 预检。
- **团队共享记忆 & 签名 Skill 体系**：把项目规范、踩坑记录和回归测试步骤沉淀为带版本审计的**四层正交团队知识库**（服务端内置确定性中英双语 384 维混合检索 + 敏感信息扫描器）与非对称加密签名的 **Skill Bundle**，本地 Agent 通过 Streamable HTTP **`/mcp`** 渐进式按需检索。
- **服务端断网离线可用**：当企业服务器临时宕机或网络中断时，TBoat Desktop 自动切换本地离线模式——摘除不可达的企业 MCP 节点，**绝不强制登出、绝不清空本地工作区与凭证**，保障本地 AI 写代码零阻断，服务端恢复后自动回连。
- **能力驱动多版本兼容**：桌面端始终可统一升级至最新版，并按当前所连服务端 `/api/v1/server-info` 声明的细粒度 `capabilities` 动态开关功能——旧版自托管服务端也能第一时间享受全部纯前端新特性。

---

## 使用方式对比：官方云端 vs 开源自托管

两种方式共用同一套开源核心引擎与同一个 **TBoat Desktop** 客户端，源码与模型调用均留在员工本机：

| 部署模式 | 适用场景 | 入口 |
|---|---|---|
| **TBoat Cloud 官方云** | 希望零运维、1 分钟拿到专属 HTTPS 空间（`https://<企业代号>.tboat.work`） | 前往 **[console.tboat.work](https://console.tboat.work)** 免费开通 · 官网 **[www.tboat.work](https://www.tboat.work)** |
| **开源自托管（Docker）** | 企业内网 / 自有 VPC / NAS 单企业独立部署 | 直接拉取 `ghcr.io/cnny/tboat-server:latest` 或运行 [`compose.selfhosted.yml`](./compose.selfhosted.yml) |

---

## 客户端安装步骤（macOS / Windows / Linux）

前往 **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)**（或从官网 **[www.tboat.work](https://www.tboat.work)** 点击「下载客户端」）获取对应平台安装包：

| 平台 | 安装包文件 | 安装步骤 |
|---|---|---|
| **macOS（Apple Silicon `arm64`）** | `TBoat-<version>-mac-arm64.dmg`（或 `.zip`） | 打开 `.dmg` 将 **TBoat.app** 拖入 **应用程序（Applications）** 后启动。<br>*(说明：若当前版本尚未经过 Apple 公证，首次打开遇系统拦截可在终端执行 `xattr -cr /Applications/TBoat.app` 或右键「打开」放行一次。)* |
| **Windows（`x64`）** | `TBoat-<version>-win-x64.exe` | 双击运行 NSIS 安装程序按向导完成安装。 |
| **Linux（`x64`）** | `TBoat-<version>-linux-x64.AppImage` | 执行 `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage`。 |

### 校验安装包完整性（可选）

每个 Release 均附带 `SHA256SUMS.txt`：

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

### 首次启动连接团队

打开 **TBoat Desktop** → 点击连接企业空间，提供两种入口自由切换：
1. **☁️ 官方云端（`*.tboat.work`）**：
   - 已有云端团队：直接输入**企业代号**（如 `acme`，自动拼接 `https://acme.tboat.work`）即可登录或申请加入。
   - 还没有团队：点击「**免费创建云端团队**」跳转 **[console.tboat.work](https://console.tboat.work)**，开通完成后点击「**在 TBoat Desktop 中打开**」（`tboat://connect?...`）一键唤起客户端并自动回填地址与邮箱。
2. **🏢 自建服务（Self-Hosted）**：
   - 输入企业自部署地址（如 `https://tboat.your-company.com` 或内网 `http://10.0.0.5:3100`），按提示登录、提交入驻申请或完成首次管理员初始化。

> **零隐私静态更新检测**：客户端与自托管服务端通过纯静态 `GET https://updates.tboat.work/manifest.json` 检查新版，**不上报任何公司、账号或项目信息**。内网离线环境可在客户端 **设置 → 系统** 关闭更新检测，或在服务端配置 `TBOAT_UPDATE_CHECK_ENABLED=false`；第三方白标编译设置 `TBOAT_CLOUD_BASE_DOMAIN=""` 即可自动隐藏云端入口。

---

## 企业自托管部署步骤（Docker 一键部署）

单企业开源版包含完整的 `@tboat/server` 控制面、预构建管理后台 `/admin/`、PostgreSQL 17（`pgvector`）与 Redis 7。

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

### 第 4 步：反向代理配置 HTTPS（Caddy 示例）

务必关闭响应缓冲，确保 SSE 实时事件流与 Streamable HTTP `/mcp` 零延迟推送：

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

### 第 5 步：日常升级与数据备份

数据库表结构支持幂等自动迁移（`ensureSchema`），可跨版本平滑升级：

```bash
# 1. 升级前务必先备份 PostgreSQL
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. 拉取最新代码并重建重启
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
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

### 可选：独立无头 CLI Connector（远程开发机接入）

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

### 常用校验命令

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

---

## 仓库结构与 Open-Core 许可证

TBoat 采用单向依赖的 **Open-Core 2 仓架构**：本公开仓库 `cnny/tboat` 包含 100% 完整的单企业开源服务端与全部客户端，对外通过中立扩展点（`TenantResolver`、`QuotaGuard`、`TenantDbRunner` 等）解耦；多租户公共云 [www.tboat.work](https://www.tboat.work) 的商业包装层独立维护在私有仓库中，确保开源版与云端版共享同一核心引擎零分叉。

| 目录 | 包名 | 许可证 (SPDX) | 职责 |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | 共享 Zod 契约、URL 规范化、能力门控矩阵、更新清单、需求状态机 |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | 设计令牌、皮肤主题、排版与图标体系 |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | 本地个人节点守护进程与 CLI，桥接本地 Agent 与 `/mcp` |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Zero-LLM-Server 控制面、REST/WS/SSE 接口与 `/mcp` 网关 |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | 企业治理、成员审批/邀请、Skill 审核与用量统计后台（`/admin/`） |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | 跨平台 Electron 桌面工作台（内置 Connector 与离线模式） |

---

## 社区、安全与相关链接

- **官方网站**：[https://www.tboat.work](https://www.tboat.work)
- **官方云端控制台**：[https://console.tboat.work](https://console.tboat.work)
- **客户端下载（GitHub Releases）**：[https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **贡献指南**：[CONTRIBUTING.md](./CONTRIBUTING.md) · **贡献者许可协议（CLA）**：[CLA.md](./CLA.md)
- **安全漏洞披露**：[SECURITY.md](./SECURITY.md)（`security@tboat.work`）
- **行为准则**：[CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **更新日志**：[CHANGELOG.md](./CHANGELOG.md)
- **许可证全文**：[LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

个人、团队及企业内部免费自托管使用完全不受限制；若修改 `AGPL-3.0-only` 组件并对外提供网络服务，需按 `AGPL-3.0-only` 条款公开对应修改源码。
