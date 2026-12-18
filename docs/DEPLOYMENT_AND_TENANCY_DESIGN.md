# TBoat 单企业开源版 & 多租户云端 SaaS 架构与落地设计文档

> **文档状态**：实施定稿（Phase 0 / 实施契约锁定版）  
> **适用范围**：`@tboat/protocol`、`@tboat/server`、`@tboat/desktop`、`@tboat/connector`、`@tboat/admin`、`cloud/`  
> **核心前提**：TBoat 严格遵循 **Zero-LLM-Server（BYOS）** 原则（`Fastify 5 + PostgreSQL 17/pgvector + Redis 7`），所有模型推理与代码执行均在员工本机节点完成，服务端仅承载协同控制面、需求群聊、知识记忆索引与 Streamable HTTP `/mcp` 网关。

---

## 目录

1. [总体架构决策与 Open-Core 边界](#1-总体架构决策与-open-core-边界)
2. [域名与 URL 拓扑设计（泛子域默认 + 路径前缀兼容）](#2-域名与-url-拓扑设计泛子域默认--路径前缀兼容)
3. [协议兼容与版本协商策略](#3-协议兼容与版本协商策略)
4. [Phase 1：开源单企业模式与安全入驻体系](#4-phase-1开源单企业模式与安全入驻体系)
5. [Phase 2：Open-Core 扩展点与多租户底座改造](#5-phase-2open-core-扩展点与多租户底座改造)
6. [Phase 3：私有云 SaaS 装配壳（`cloud/`）与生产部署](#6-phase-3私有云-saas-装配壳cloud与生产部署)
7. [锁定契约总表（错误码 / 环境变量 / 接口 / 文件归属）](#7-锁定契约总表错误码--环境变量--接口--文件归属)
8. [安全验收清单（Security Checklist）](#8-安全验收清单security-checklist)
9. [开源仓库拆分与许可证指南](#9-开源仓库拆分与许可证指南)

---

## 1. 总体架构决策与 Open-Core 边界

### 1.1 核心战略结论

TBoat 采用标准的 **Open-Core（开放核心）** 架构：

- **公有开源版（`tboat`）**：开源全部客户端（Desktop、Connector、Admin SPA）、协议包（`@tboat/protocol`）、设计系统（`@tboat/design-system`）以及**完整的单企业服务端核心（`@tboat/server`）**。任何企业自部署后，访问该地址的用户默认同属一家公司。
- **私有托管云（`tboat-cloud`，仓库开发期隔离在 `cloud/` 目录）**：**不开源**。不包含分叉后的业务代码，而是将开源 `@tboat/server` 的 `buildServer(options)` 作为引擎依赖，在外部注入多租户解析、套餐配额、企业自助开通、运营停复服、计费与企业 SSO 等商业控制面能力。

### 1.2 Open-Core 职责拓扑

```mermaid
flowchart TB
  subgraph Clients["统一开源客户端（一份代码同时连自托管与云端）"]
    Desktop["TBoat Desktop (Electron)"]
    Connector["TBoat Connector (CLI/Daemon)"]
    Admin["TBoat Admin SPA (Browser)"]
  end

  subgraph OSS["Public OSS: tboat (Apache-2.0 + AGPL-3.0/ELv2)"]
    Proto["@tboat/protocol (Schema + URL规范化 + 协议版本)"]
    ServerCore["@tboat/server buildServer(options)"]
    OssHooks["OSS 默认插件: SingleCompanyTenantResolver + NoopQuotaGuard"]
    ServerCore --> OssHooks
  end

  subgraph Cloud["Private Cloud: cloud/ -> tboat-cloud (闭源商业壳)"]
    Edge["Caddy / CDN 泛域名网关 (*.baseDomain)"]
    ControlPlane["Cloud Control Plane (/cloud/v1/tenants, Operator API)"]
    CloudHooks["Cloud 商业插件: HostTenantResolver + CloudQuotaGuard + PG RLS"]
    Billing["计费/配额表 (cloud_tenant_plans)"]
    Edge --> CloudHooks
    Edge --> ControlPlane
    CloudHooks --> ServerCore
    ControlPlane --> Billing
  end

  subgraph Infra["共享底座 (Zero-LLM-Server)"]
    PG[("PostgreSQL 17 + pgvector (34表 + RLS)")]
    Redis[("Redis 7 (Pub/Sub + Presence + 限流)")]
  end

  Desktop -->|"https://tboat.acme.com 或 https://acme.tboat.app"| Edge
  Desktop -->|"自托管直连"| ServerCore
  Connector -->|"Bearer / Scoped MCP Token"| Edge
  Admin -->|"Host-Only Cookie"| Edge
  ServerCore --> PG
  ServerCore --> Redis
```

### 1.3 为什么选择「逻辑多租户 + PG RLS」作为云端默认托管模式

由于 TBoat 是 **Zero-LLM-Server**，服务端不运行大模型推理，每家公司的常驻计算成本极低（CRUD + WS/SSE + 确定性 384d 哈希向量）：

| 维度 | 逻辑多租户 Open-Core（默认推荐） | 每公司独立容器 + DB（企业专享档） | 每公司独立 PG Schema（不推荐） |
|---|---|---|---|
| **密度与成本** | 单台 4C8G 主机可承接数百~千家中小企业 | 每容器约 150MB RAM + PG 连接池 `max:15` + `sql.listen` 长连接，空闲成本极高 | 超过 ~300 Schema 后 HNSW 索引与 PG catalog 内存严重膨胀 |
| **开通耗时** | `< 100ms`（事务写库 + 种子模板） | `5s ~ 30s`（编排容器 + `ensureSchema`） | `1s ~ 3s` |
| **隔离保障** | 应用层租户硬钉死 + **PG RLS 纵深防御** | 进程/DB 物理硬隔离 | **TBoat 高危缺陷**：`pg_notify('tboat_knowledge', ...)` 为库级全局通道，非 schema 隔离，且 `postgres.js` 连接池切换 `search_path` 易污染 |
| **适用阶段** | **MVP → 规模化公有云（Phase 3 落地）** | 未来高客单价大客户独立集群档（同一网关路由） | 明确弃用 |

---

## 2. 域名与 URL 拓扑设计（泛子域默认 + 路径前缀兼容）

### 2.1 用户确认的云端默认方案：泛子域名 `https://{companyCode}.{baseDomain}`

云端默认采用 **泛子域名模式**（例如 `https://acme.tboat.app`、`https://beta.tboat.app`），并严格隔离平台控制台与营销站点：

| 主机名 | 用途 | Cookie 策略 |
|---|---|---|
| `www.{baseDomain}` / `{baseDomain}` | 营销官网与文档（与业务租户完全不同源） | 禁止设置 `Domain=.{baseDomain}` 的泛域 Cookie |
| `console.{baseDomain}` | 云端自助注册公司 / 计费控制台 / 运营 API（`/cloud/v1/*`） | 独立控制台会话，不与租户互通 |
| `{companyCode}.{baseDomain}` | 企业专属 TBoat 服务地址（API `/api/v1/*`、MCP `/mcp*`、Admin `/admin/`） | **Host-Only Cookie**（不设 `Domain` 属性，`__Host-tboat_session`，`Path=/`） |

**泛子域名相比路径前缀的决定性优势**：
1. **浏览器内核级同源隔离**：`acme.tboat.app` 与 `beta.tboat.app` 属于不同 Origin，Cookie、`localStorage`、IndexedDB、CORS、CSRF `Origin` 校验以及 XSS 爆炸半径天然硬隔离。
2. **与开源自托管 100% 路径同构**：无论自托管（`https://tboat.company.com`）还是云端（`https://acme.tboat.app`），API 均在 `/api/v1/*`、Admin 均在 `/admin/`、MCP 均在 `/mcp`，彻底消灭路径剥离类 Bug。
3. **未来无缝支持企业自定义域名（CNAME）**：大客户绑定 `ai.acme.com` 时，Host 路由模式天然零改造兼容。
4. **自动化泛域名 TLS**：单一泛解析 `*.{baseDomain}` + Caddy ACME DNS-01 自动签发与续期泛域名证书。

### 2.2 可选路径前缀兼容（`https://app.{baseDomain}/{companyCode}` 或反代子路径）

为了保证开源自托管挂在企业内网反代子路径（如 `https://intranet.corp.com/tboat`）或云端在特殊合规场景切换路径模式时同样可用，**所有客户端、Admin SPA 与核心服务端均须保持路径前缀透明兼容**：

- **客户端（Desktop / Connector）**：禁止使用 `new URL('/api/...', origin)` 或 `new URL('/admin/', origin)` 丢弃路径前缀；统一基于规范化后的 `canonicalUrl` 拼接子路径。
- **Admin SPA (`apps/admin`)**：
  - `apps/admin/vite.config.ts` 使用 `base: './'`（相对静态资源路径，适配 `/admin/` 与 `/{prefix}/admin/`）。
  - `apps/admin/src/api.ts` 运行时从 `window.location.pathname` 提取前缀：`const apiBase = window.location.pathname.replace(/\/admin(?:\/.*)?$/, '') + '/api/v1'`。
  - `localStorage` 键增加基于 `apiBase` 的作用域前缀（避免同源多路径配置互相覆盖）。
- **路径模式额外安全硬化（若启用 `CLOUD_TENANT_ROUTING_MODE=path`）**：
  - 租户必须使用独立业务主机名 `app.{baseDomain}/{companyCode}`（严禁与官网同域名）。
  - Cookie 名称改为 `tboat_session_${companyCode}`（HTTPS 下可用 `__Host-tboat_${companyCode}`），`Path` 必须带**尾斜杠** `/${companyCode}/`（防止 `/ac` 前缀误匹配 `/acme`）。
  - 所有浏览器写请求附加校验 Header `X-TBoat-Tenant: {companyCode}`，弥补浏览器 `Origin` 不含 Path 的缺陷。

### 2.3 `companyCode` 命名规范与保留字表（锁定）

- **正则**：`^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$`（3~32 位小写字母、数字、连字符，首尾必须为字母或数字，禁止连续 `--` 建议由业务层拒绝 `code.includes('--')` 以规避 punycode `xn--` 冲突）。
- **不可变性**：`teams.company_code` 创建后默认不可由普通租户修改（避免客户端已绑定地址与书签失效）。
- **全局保留字（不可注册为 `companyCode`）**：
  ```ts
  export const RESERVED_COMPANY_CODES = new Set([
    'www', 'api', 'app', 'admin', 'mcp', 'auth', 'login', 'logout', 'setup',
    'console', 'cloud', 'billing', 'pay', 'status', 'health', 'metrics',
    'docs', 'help', 'support', 'blog', 'mail', 'smtp', 'imap', 'ftp',
    'static', 'assets', 'cdn', 'files', 'media', 'ws', 'wss', 'sse',
    'tboat', 'system', 'root', 'internal', 'operator', 'public', 'private',
    'well-known', 'test', 'staging', 'dev', 'prod', 'demo', 'sandbox',
  ]);
  ```

---

## 3. 协议兼容与版本协商策略

由于开源自托管服务端与 Desktop/Connector 客户端会独立升级，必须从 Phase 1 建立长期稳定的版本兼容机制：

### 3.1 版本号与能力协商

1. **服务端声明（`GET /api/v1/server-info`）**：
   - `serverVersion`：来自 `apps/server/package.json` 的 SemVer（当前 `"0.1.0"`）。
   - `protocolVersion`：单调递增整型（定义于 `packages/protocol/src/server-info.ts`：`export const CURRENT_PROTOCOL_VERSION = 2`；未提供 `/api/v1/server-info` 的历史服务端视作 `protocolVersion = 1`）。
   - `minClientVersion`：服务端要求的最低客户端 SemVer（默认 `"0.1.0"`，支持环境变量 `TBOAT_MIN_CLIENT_VERSION` 覆盖）。
   - `capabilities`：显式特性开关数组，客户端**按能力探测而非硬编码版本号**：
     ```ts
     export const ServerCapabilitySchema = z.enum([
       'server_info',
       'single_company_bootstrap',
       'member_approval',
       'invite_links',
       'tenant_pinning',
       'multi_tenant',
     ]);
     ```
2. **客户端声明（请求头）**：
   - Desktop 与 Connector 在 API 请求中附带 `X-TBoat-Protocol-Version: 2` 与 `X-TBoat-Client-Version: <version>`。
   - 服务端在响应头中可选返回 `X-TBoat-Protocol-Version: 2`。

### 3.2 Expand-and-Contract（扩展-收缩）兼容守则

- **允许（非破坏性变更）**：新增响应字段、新增可选请求字段、新增 `capabilities` 枚举值、新增路由。客户端使用 Zod 解析时，对 `server-info` 等演进型契约兼容未知字段/未知能力项（`z.string()` 降级忽略未知 capability）。
- **禁止直接破坏**：重命名/删除仍在服役的字段、收紧已有必填语义而未做旧版兜底。必须先双写/双读至少 2 个次版本，再提升 `minClientVersion` 并收缩旧字段。
- **客户端降级与升级提示规则**：
  - 若 `GET {baseUrl}/api/v1/server-info` 返回 `404`：视作旧版 `protocolVersion = 1` 自托管服务，Desktop 退回经典邮箱+密码登录/注册流程并提示服务端版本较旧。
  - 若 `compareSemver(clientVersion, serverInfo.minClientVersion) < 0`：Desktop 阻断连接并明确引导用户升级客户端，给出服务端要求版本。

---

## 4. Phase 1：开源单企业模式与安全入驻体系

### 4.1 统一服务地址规范化（`@tboat/protocol`）

新建 `packages/protocol/src/server-url.ts` 并从 `packages/protocol/src/index.ts` 导出，Desktop（`bridge.ts`、`EnterpriseModal.tsx`、`spaces/manager.ts`）与 Connector（`cli.ts`、`api-client.ts`、`daemon/config.ts`）全部统一调用：

```ts
export interface NormalizedServerUrl {
  /** 规范化后的无尾斜杠基础地址，如 https://tboat.acme.com 或 https://app.tboat.app/acme */
  baseUrl: string;
  /** 仅 scheme + host[:port] */
  origin: string;
  /** 路径前缀，根目录时为空字符串 ""，子路径时为 "/acme"（无尾斜杠） */
  basePath: string;
  /** 用于本地磁盘目录/缓存/Skill 同步隔离的小写稳定键 */
  storageKey: string;
}

export function normalizeServerBaseUrl(raw: string): NormalizedServerUrl;
export function buildServerEndpoint(baseUrl: string, subPath: string): string;
export function isValidCompanyCode(code: string): boolean;
export function isReservedCompanyCode(code: string): boolean;
```

**锁定规范化规则**：
1. 去除首尾空白；若无协议头，仅对 `localhost`、`127.0.0.1`、`[::1]`、`*.local` 补 `http://`，其余一律补 **`https://`**。
2. 剥离 `?query`、`#hash` 及尾随 `/`。
3. 剥离用户误粘贴的已知端点后缀（按顺序循环剥离，不区分大小写）：
   - `/admin(?:/.*)?$`
   - `/mcp(?:/(?:memory|skill|board))?$`
   - `/api(?:/v1(?:/.*)?)?$`
4. 规范化协议与主机名为小写；路径前缀（若有）去除多余 `/`；`storageKey` 统一使用 `baseUrl.toLowerCase()`，彻底修复当前 `SpaceManager` 小写化而缓存/Skill 同步区分大小写的漂移 Bug。
5. Desktop/Connector 完成 `GET /api/v1/server-info` 握手后，持久化服务端返回的 `canonicalUrl` 作为最终 `serverUrl`。

### 4.2 服务端配置与启动安全（`apps/server/src/config.ts` & `app.ts`）

扩展 `ServerConfig`：

```ts
export type DeploymentMode = 'single_company' | 'multi_tenant';

export interface ServerConfig {
  nodeEnv: string;
  host: string;
  port: number;
  deploymentMode: DeploymentMode;          // 新增：默认 'single_company'
  publicServerUrl: string;
  trustProxy: boolean | string | number;   // 新增：默认 false，env TRUST_PROXY
  databaseUrl: string;
  redisUrl: string | null;
  cookieSecret: string;
  cookieName: string;                      // 默认 'tboat_session'
  cookieSecure: boolean;                   // 新增：COOKIE_SECURE 显式优先，否则 publicServerUrl.startsWith('https://')
  sessionTtlDays: number;
  nodeOfflineThresholdMs: number;
  minClientVersion: string;                // 新增：默认 '0.1.0'
  setupTokenTtlHours: number;              // 新增：默认 24
  initialAdminEmail: string | null;        // 新增：TBOAT_INITIAL_ADMIN_EMAIL
  initialAdminPassword: string | null;     // 新增：TBOAT_INITIAL_ADMIN_PASSWORD
  initialAdminName: string | null;         // 新增：TBOAT_INITIAL_ADMIN_NAME
  initialCompanyName: string | null;       // 新增：TBOAT_COMPANY_NAME
  initialCompanyCode: string | null;       // 新增：TBOAT_COMPANY_CODE
}
```

**启动期强制安全守卫**：
1. **生产弱密钥 Fail-Fast**：当 `nodeEnv === 'production'` 且（`cookieSecret === 'tboat-dev-cookie-secret-change-me'` 或 `cookieSecret.length < 32`）时，`buildServer()` 立即抛出致命错误拒绝启动（防止任意伪造 HMAC `tbm_*` Scoped MCP Token）。
2. **`trustProxy` 生效**：`Fastify({ logger, bodyLimit, trustProxy: config.trustProxy })`，确保反代 HTTPS 下 `req.protocol` 与 `req.host` 准确。
3. **局域网 HTTP Cookie 修复**：`cookieSecure` 不再硬编码 `nodeEnv === 'production'`，改为显式 `COOKIE_SECURE` 或 `publicServerUrl.startsWith('https://')`。
4. **CSRF `Origin` 校验扩展**：`app.ts` 的 `onRequest` Origin 检查覆盖 `/api/*` **与 `/mcp*`**（当请求携带 Cookie Auth 或访问 `/api/v1/auth/*` 且方法非 `GET/HEAD/OPTIONS` 时强制校验 Origin）；同时在 `/api/v1/ws/notifications` WebSocket 握手使用 Cookie 鉴权时校验 `req.headers.origin`。
5. **Auth 接口限流**：对 `POST /api/v1/auth/login`、`POST /api/v1/auth/register`、`POST /api/v1/auth/setup` 增加滑动窗口限流（默认每 IP 每 15 分钟：login 30 次、register 10 次、setup 10 次；超限返回 `429 { error: 'rate_limited', message }` + `Retry-After`；`NODE_ENV === 'test'` 可通过配置禁用或放宽）。

### 4.3 首次管理员（Owner）安全初始化流程

```mermaid
sequenceDiagram
  autonumber
  actor Ops as "部署者 (运维/管理员)"
  participant Server as "TBoat OSS Server (single_company)"
  participant DB as "PostgreSQL (server_state)"
  participant Client as "Desktop / Admin Setup UI"

  Ops->>Server: 启动服务 (空数据库)
  Server->>DB: ensureSchema() + 检查 server_state / 存量 teams
  alt 存量旧库已有 teams
    Server->>DB: 幂等回填 server_state(default_team_id = 最早team, setup_completed_at = NOW)
  else 配置了 TBOAT_INITIAL_ADMIN_EMAIL + PASSWORD
    Server->>DB: pg_advisory_xact_lock -> 原子建公司 + Active Owner + 标记 initialized
  else 标准冷启动
    Server->>DB: 生成 256-bit setupToken, 仅存 sha256(setupToken) + 24h TTL
    Server-->>Ops: stdout 打印一次性初始化链接 & Setup Token (绝不经 HTTP 暴露)
  end

  Ops->>Client: 输入企业地址 (如 https://tboat.acme.com)
  Client->>Server: GET /api/v1/server-info
  Server-->>Client: 200 { mode: "single_company", initialized: false, ... }
  Client->>Ops: 展示「首次管理员初始化」表单 (Setup Token / 公司名 / 真实姓名 / 邮箱 / 密码)
  Ops->>Client: 提交初始化表单
  Client->>Server: POST /api/v1/auth/setup
  Server->>DB: BEGIN + pg_advisory_xact_lock(7281901)
  Server->>DB: 常量时间校验 sha256(setupToken) & 未过期 & 未初始化
  Server->>DB: 创建唯一 Team + Owner(active) + 默认 Sprint/Templates + 更新 server_state + 清空 setup_token_hash
  DB-->>Server: COMMIT
  Server-->>Client: 201 { user, teams: [team], activeTeamId: team.id, token } + Set-Cookie
```

**CLI 重置令牌命令**：提供 `npm run server:reset-setup-token --workspace=@tboat/server`（对应 `apps/server/src/cli/reset-setup-token.ts`），仅在 `setup_completed_at IS NULL` 时轮换新的 256-bit `setupToken`（刷新 24h 有效期）并打印到终端。

### 4.4 员工入驻、实名校验与审批状态机

```mermaid
stateDiagram-v2
  [*] --> invited: "管理员生成邀请链接/码 (team_invites)"
  [*] --> pending: "员工自助注册 (policy=approval_required)"
  [*] --> active: "员工自助注册 (policy=open) 或 邀请码免审"
  invited --> active: "凭有效邀请码注册 (require_approval=false)"
  invited --> pending: "凭邀请码注册 (require_approval=true)"
  pending --> active: "管理员审批通过 (POST /approve)"
  pending --> rejected: "管理员拒绝 (POST /reject)"
  rejected --> active: "管理员重新批准或重邀"
  active --> disabled: "管理员停用 (POST /disable) -> 原子吊销 Session/Node/WS"
  disabled --> active: "管理员重新启用 (POST /enable)"
  active --> [*]: "管理员移除 (DELETE /members/:userId) -> 原子吊销 Session/Node/WS"
```

**策略矩阵（存储于 `teams.settings.registrationPolicy`，OSS 默认 `'approval_required'`）**：

| `registrationPolicy` | 自助注册行为 | 邀请码注册行为 |
|---|---|---|
| `approval_required`（**默认**） | 校验 `displayName`（trim 后 2~60 字）+ 邮箱域白名单（若开启 `enforceEmailDomainForRegistration`）→ 创建 `users` + `team_members(status='pending')`，**不签发会话/Cookie**，返回 `202 { status: 'pending_approval', ... }` | 凭有效 `inviteCode` 注册：若邀请 `requireApproval=false` 直接 `active` 并签发会话（`201`）；否则 `pending`（`202`） |
| `invite_only` | 无 `inviteCode` 直接返回 `403 invite_required` | 校验 `team_invites`（未吊销、未过期、`used_count < max_uses`、若锁邮箱则匹配邮箱）→ 原子 `used_count + 1` → 成为 `active`（或按邀请设置 `pending`） |
| `open` | 校验实名与可选邮箱域白名单 → 直接成为 `active` 成员（`role: 'member'`）并签发会话（`201`） | 同上（可授予邀请指定角色） |
| `disabled` | 拒绝自助注册（`403 registration_disabled`）；仅管理员后台直邀或有效 `inviteCode` 可入驻（注：若 `policy='disabled'` 且无邀请码返回 `403 registration_disabled`） | 允许凭有效 `inviteCode` 注册（或由管理员后台添加） |

**安全细节锁定**：
- **防未鉴权状态枚举**：`POST /api/v1/auth/login` 必须**先校验密码**（用户不存在或密码错误统一返回 `401 invalid_credentials`）；密码通过后再检查 `user.status` 与当前公司 `team_members.status`：
  - `pending` → `403 membership_pending`（`details: { status: 'pending', companyName, email, displayName }`，不发 token/cookie）
  - `rejected` → `403 membership_rejected`
  - `disabled` → `403 account_disabled`
- **禁止仅靠未验证邮箱域名自动放行**：`enforceEmailDomainForRegistration: true` 仅用于**前置拦截非企业域名垃圾申请**（拒绝返回 `403 email_domain_not_allowed`），在引入 SMTP 邮件验证或企业 SSO 前，不得替代审批或邀请码作为自动转 `active` 的依据。
- **离职/停用原子吊销**：`POST /api/v1/teams/:teamId/members/:userId/disable` 与 `DELETE /api/v1/teams/:teamId/members/:userId` 必须在同一事务中执行：
  1. 更新 `team_members.status = 'disabled'`（或删除行）+ 清理部门/会话成员关系；
  2. 删除 `auth_sessions` 中该用户在该租户的全部会话；
  3. 删除/吊销 `nodes` 中该用户在该租户的全部个人节点（或置 `status = 'offline'` 并轮换失效 `token_hash`，建议直接删除或设 `revoked_at` 并在 `requireNodeAuth` 拒绝）；
  4. 通过 `ctx.pubsub.publishUserNotification` 广播 `session_revoked` 事件，触发 WS 连接立即以 `4403` 断开。
- **单企业模式硬约束（`deploymentMode === 'single_company'`）**：
  - `POST /api/v1/teams` 固定返回 `403 { error: 'single_company_mode' }`。
  - `POST /api/v1/auth/register` 忽略请求体中的 `teamName`，永不新建团队；若服务未初始化，返回 `409 { error: 'server_not_initialized' }` 引导走 `/api/v1/auth/setup`。
  - `POST /api/v1/auth/active-team` 若目标 `teamId !== defaultTeamId`，返回 `403 tenant_mismatch`。

### 4.5 Phase 1 数据库 Schema 变更（SQL & Drizzle）

所有变更均为**幂等 DDL**，写入 `apps/server/src/db/index.ts` 的 `SCHEMA_STATEMENTS` 并同步更新 `apps/server/src/db/schema.ts`：

```sql
-- 1. 单行服务初始化状态表（单企业 OSS 模式核心）
CREATE TABLE IF NOT EXISTS server_state (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  default_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
  setup_token_hash TEXT,
  setup_token_expires_at TIMESTAMPTZ,
  setup_completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. teams 扩展：不可变 company_code 与租户状态（提前就位，Phase 1/2 共用）
ALTER TABLE teams ADD COLUMN IF NOT EXISTS company_code TEXT;
ALTER TABLE teams ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
UPDATE teams SET company_code = slug WHERE company_code IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS teams_company_code_uidx
  ON teams(company_code) WHERE company_code IS NOT NULL;

-- 3. users 扩展：状态与邮箱验证时间戳（tenant_team_id 在 Phase 2 统一迁移，也可在 Phase 1 预留列）
ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;

-- 4. team_members 扩展：入驻状态机与审批审计字段
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS join_note TEXT;
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS invited_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE team_members ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS team_members_team_status_idx ON team_members(team_id, status);

-- 5. team_invites 邀请链接/邀请码表
CREATE TABLE IF NOT EXISTS team_invites (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  code_preview TEXT NOT NULL,
  email TEXT,
  role TEXT NOT NULL DEFAULT 'member',
  require_approval BOOLEAN NOT NULL DEFAULT FALSE,
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS team_invites_team_idx ON team_invites(team_id, created_at DESC);

-- 6. nodes 吊销时间戳（支持原子停用而不丢失历史审计关联）
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
```

### 4.6 Phase 1 HTTP API 契约（锁定）

#### (1) `GET /api/v1/server-info`（无需鉴权）
- **响应 `200 OK`**（`ServerInfoResponseSchema`）：
  ```json
  {
    "canonicalUrl": "https://tboat.acme.com",
    "mode": "single_company",
    "initialized": true,
    "companyName": "Acme Corp",
    "company": {
      "id": "team_xxx",
      "name": "Acme Corp",
      "companyCode": "acme"
    },
    "serverVersion": "0.1.0",
    "protocolVersion": 2,
    "minClientVersion": "0.1.0",
    "capabilities": [
      "server_info",
      "single_company_bootstrap",
      "member_approval",
      "invite_links",
      "tenant_pinning"
    ],
    "endpoints": {
      "api": "https://tboat.acme.com/api/v1",
      "admin": "https://tboat.acme.com/admin/",
      "mcp": "https://tboat.acme.com/mcp"
    },
    "registration": {
      "policy": "approval_required",
      "requireInviteCode": false,
      "allowedEmailDomains": ["acme.com"],
      "enforceEmailDomainForRegistration": false
    }
  }
  ```
  *未初始化时：`initialized: false`, `companyName: null`, `company: null`, `registration.policy: "approval_required"`。*

#### (2) `POST /api/v1/auth/setup`（首次管理员初始化，仅单企业未初始化时可用）
- **请求**（`SetupFirstAdminRequestSchema`）：
  ```ts
  {
    setupToken: string;        // trim, min 16
    companyName: string;       // trim, min 2, max 100
    companyCode?: string;      // 可选，默认从 companyName slugify
    displayName: string;       // trim, min 2, max 60（管理员真实姓名）
    email: string;             // email
    password: string;          // min 6, max 128
  }
  ```
- **响应**：
  - `201 Created`：`{ user, teams: [team], activeTeamId: team.id, token }` + `Set-Cookie`
  - `403 invalid_setup_token` | `410 setup_token_expired` | `409 already_initialized` | `403 setup_not_allowed`（多租户模式禁止调用）

#### (3) `POST /api/v1/auth/register`（员工注册）
- **请求**（`RegisterRequestSchema` 升级）：
  ```ts
  {
    email: string;             // email
    password: string;          // min 6, max 128
    displayName: string;       // z.string().trim().min(2).max(60) — 必填真实姓名
    joinNote?: string;         // z.string().trim().max(200).optional() — 部门/工号等核验备注
    inviteCode?: string;       // z.string().trim().min(1).max(128).optional()
    teamName?: string;         // 已废弃，single_company / multi_tenant 下忽略
  }
  ```
- **响应**：
  - **直接激活（`open` 或有效免审邀请码）**：`201 Created` `{ status: 'active', user, teams, activeTeamId, token }` + `Set-Cookie`
  - **待管理员审批（`approval_required` 默认）**：`202 Accepted` `{ status: 'pending_approval', companyName, user: { id, email, displayName }, teams: [], activeTeamId: null, token: null }`（**不设 Cookie，不创建 `auth_sessions`**）
  - **错误码**：`409 server_not_initialized` | `409 email_exists` | `403 registration_disabled` | `403 invite_required` | `403 invalid_invite_code` | `410 invite_expired` | `403 email_domain_not_allowed` | `429 rate_limited`

#### (4) `POST /api/v1/auth/login`
- **成功**：`200 OK` `{ user, teams, activeTeamId, token }` + `Set-Cookie`
- **拒绝**：`401 invalid_credentials` | `403 membership_pending` | `403 membership_rejected` | `403 account_disabled` | `403 tenant_suspended` | `429 rate_limited`

#### (5) 成员审批、启停与邀请管理接口（均需 `admin` 或 `owner` 权限）

| 方法与路径 | 请求体 / 查询参数 | 响应与行为 |
|---|---|---|
| `GET /api/v1/teams/:teamId/members` | `?status=active\|pending\|rejected\|disabled\|all`（默认 `active`） | `200 { members: TeamMember[] }`（含 `status`, `joinNote`, `reviewedAt`, `reviewedByUserId`） |
| `POST /api/v1/teams/:teamId/members/:userId/approve` | `{ role?: 'admin'\|'member'\|'viewer', departmentIds?: string[] }` | `200 { member }`；检查配额钩子 `quotaGuard.assertAllowed('member.activate')`；写审计日志 `team.member_approved` |
| `POST /api/v1/teams/:teamId/members/:userId/reject` | `{ reason?: string }` | `200 { member }`；置 `status='rejected'`；写审计日志 `team.member_rejected` |
| `POST /api/v1/teams/:teamId/members/:userId/disable` | `{ reason?: string }` | `200 { member }`；**原子吊销** `auth_sessions`、`nodes`（`revoked_at`）并断开 WS；写审计日志 `team.member_disabled` |
| `POST /api/v1/teams/:teamId/members/:userId/enable` | `{}` | `200 { member }`；检查配额钩子；置 `status='active'`；写审计日志 `team.member_enabled` |
| `GET /api/v1/teams/:teamId/invites` | — | `200 { invites: TeamInvite[] }`（不含明文 token，仅 `codePreview`, `email`, `role`, `usedCount`, `maxUses`, `expiresAt`, `revokedAt`） |
| `POST /api/v1/teams/:teamId/invites` | `{ email?, role?: 'admin'\|'member'\|'viewer', maxUses?: number (1..100, 默认1), expiresInHours?: number (1..720, 默认72), requireApproval?: boolean }` | `201 { invite, inviteCode, inviteUrl }`（明文 `inviteCode` 与 `inviteUrl` 仅创建时返回一次） |
| `DELETE /api/v1/teams/:teamId/invites/:inviteId` | — | `200 { ok: true }`；置 `revoked_at = NOW()` |

*注：保留原有 `POST /api/v1/teams/:teamId/members` 兼容旧管理脚本，若未传 `password` 时在响应中返回一次性 `generatedPassword`（仅创建新用户时返回一次），并引导 Admin UI 优先使用邀请码/邀请链接流程。*

### 4.7 客户端与 Admin SPA 改造规格（Phase 1）

1. **Desktop（`apps/desktop`）**：
   - `EnterpriseModal.tsx`：
     - 取消预填 `'http://localhost:3100'`，改为引导占位符 `https://tboat.company.com` / `https://acme.tboat.app`。
     - **两步式连接**：Step 1 输入企业地址 → 调用 `GET {baseUrl}/api/v1/server-info` → 校验版本并展示已确认的**企业名称**与注册策略；Step 2 根据 `initialized` 与 `registration.policy` 动态渲染「首次管理员初始化」/「登录」/「实名注册（带姓名必填、可选备注/邀请码）」。
     - 删除 `displayName.trim() || email.split('@')[0]` 的静默降级（`EnterpriseModal.tsx:164`），前端强制校验 `displayName.trim().length >= 2`。
     - 显式处理 `pending_approval` 状态：展示*「已提交加入 {companyName} 的申请，等待管理员审核」*、展示已填姓名/邮箱、提供**「刷新审核状态」**与「切换账号/退出」按钮，绝不误报注册成功或渲染空白弹窗。
     - `openAdmin()` 使用 `serverInfo.endpoints.admin`（降级 `buildServerEndpoint(serverUrl, '/admin/')`），彻底移除 `new URL('/admin/', origin)`。
   - `bridge.ts` & `spaces/manager.ts`：全量接入 `normalizeServerBaseUrl`，使用服务端返回的 `canonicalUrl` 与统一小写 `storageKey`。
2. **Connector CLI（`apps/connector`）**：
   - `cli.ts`、`api-client.ts`、`daemon/config.ts` 接入 `normalizeServerBaseUrl` 与 `buildServerEndpoint`，支持路径前缀 URL 与统一小写存储键。
3. **Admin SPA（`apps/admin`）**：
   - `vite.config.ts`：`base: './'`；`src/api.ts`：动态计算 `apiBase`；`src/i18n.ts`：按 `apiBase` 命名空间化 `localStorage`。
   - `main.tsx`：启动先请求 `GET {apiBase}/server-info`，若 `!initialized` 直接展示 `#/setup` 首次初始化表单（支持从 URL hash `#/setup?token=...` 自动回填 `setupToken`）。
   - `Organization.tsx`：新增「待审批申请」Tab（展示姓名、邮箱、申请备注、一键批准并分配角色/部门、拒绝）、新增「邀请链接/邀请码」生成与吊销面板、在成员行增加「停用/启用」操作、在团队设置增加 `registrationPolicy` 与 `enforceEmailDomainForRegistration` 开关。

---

## 5. Phase 2：Open-Core 扩展点与多租户底座改造

Phase 2 在 **不引入任何闭源商业代码** 的前提下，把 `@tboat/server` 升级为可插拔的 Open-Core 引擎，使 OSS 与 Cloud 100% 复用同一套领域代码。

### 5.1 核心扩展点接口（`apps/server/src/lib/extensions.ts`）

```ts
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ServerConfig } from '../config.js';
import type { DbTransaction } from '../db/index.js';
import type { ServerContext } from './context.js';

export interface ResolvedTenant {
  teamId: string | null;
  companyCode: string | null;
  /** 路径前缀，根目录/子域名模式为 ""，路径模式为 "/acme" */
  basePath: string;
  /** 本次请求的完整外部服务基地址（无尾斜杠），如 "https://acme.tboat.app" */
  publicBaseUrl: string;
  status: 'active' | 'suspended' | 'uninitialized';
}

export interface TenantResolver {
  resolve(req: FastifyRequest, ctx: ServerContext): Promise<ResolvedTenant | null>;
}

export type QuotaAction = 'member.activate' | 'node.register' | 'team.access';

export interface QuotaGuard {
  assertAllowed(
    ctx: ServerContext,
    tenant: ResolvedTenant,
    action: QuotaAction,
    meta?: Record<string, unknown>,
  ): Promise<void>;
}

export interface PublicBaseUrlResolver {
  resolveBaseUrl(
    req: FastifyRequest,
    tenant: ResolvedTenant | null,
    config: ServerConfig,
  ): string;
}

export interface ResolvedCookieOptions {
  name: string;
  path: string;
  httpOnly: true;
  sameSite: 'lax' | 'strict';
  secure: boolean;
  /** 明确禁止设置 domain，保证 Host-Only Cookie */
  domain?: undefined;
}

export interface CookieScopeResolver {
  resolveCookieOptions(
    req: FastifyRequest,
    tenant: ResolvedTenant | null,
    config: ServerConfig,
  ): ResolvedCookieOptions;
}

export interface OriginPolicy {
  isAllowedOrigin(
    origin: string,
    req: FastifyRequest,
    tenant: ResolvedTenant | null,
    config: ServerConfig,
  ): boolean;
}

export interface TenantDbRunner {
  runInTenantTx<T>(
    teamId: string,
    fn: (tx: DbTransaction) => Promise<T>,
  ): Promise<T>;
}
```

扩展 `BuildServerOptions`（`apps/server/src/app.ts`）：

```ts
export interface BuildServerOptions {
  config?: Partial<ServerConfig>;
  dbHandle?: DbHandle;
  ensureDbSchema?: boolean;
  logger?: boolean;
  adminDistDir?: string;
  /** 免于租户解析与租户 RLS 包装的路由前缀（保持 OSS 中立，零硬编码云路径） */
  tenantExemptPrefixes?: string[];
  // Open-Core 中立扩展点（OSS 全部提供零配置默认实现）
  extensions?: Partial<ServerExtensions>;
  tenantResolver?: TenantResolver;
  quotaGuard?: QuotaGuard;
  publicBaseUrlResolver?: PublicBaseUrlResolver;
  cookieScopeResolver?: CookieScopeResolver;
  originPolicy?: OriginPolicy;
  tenantDbRunner?: TenantDbRunner;
  createTenantDbRunner?: (rawDb: Database) => TenantDbRunner;
  extraRoutes?: (app: FastifyInstance, ctx: ServerContext) => Promise<void> | void;
}
```

**Fastify Request 挂载**：通过模块声明给 `FastifyRequest` 增加 `tenant: ResolvedTenant | null`，在早期 `onRequest` 钩子中统一解析并缓存：
- 对 `/api/v1/health` 与 `tenantExemptPrefixes`（Cloud 传入 `['/cloud/']`）允许 `tenant === null`，并统一附带 `Cache-Control: no-store`。
- 若 `TenantResolver.resolve` 返回 `null`（未知子域/未知 companyCode），所有租户路由（含 `/api/*`、`/mcp*`、`/admin*`、`/`）统一返回 `404 { error: 'tenant_not_found' }`。
- 若 `tenant.status === 'suspended'`，**所有 `/api/*`（含 `GET /api/v1/server-info`，杜绝泄露 `companyName`/`allowedEmailDomains`）与 `/mcp*`** 统一返回 `403 { error: 'tenant_suspended' }`；仅允许静态 Admin SPA 壳渲染停服提示页。
- 路由体验：`GET /admin` 自动 `301` 跳转 `/admin/`，`GET /` 自动 `302` 跳转 `/admin/`。

### 5.2 数据库多租户就绪与 PG RLS 纵深防御

#### (1) 租户级账号隔离与会话钉死（`users` & `auth_sessions`）

为了彻底消除云端跨公司邮箱撞车与账号存在性枚举风险，采用 **租户内独立账号模型**：

```sql
-- 1. auth_sessions 绑定租户
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS tenant_team_id TEXT REFERENCES teams(id) ON DELETE CASCADE;
UPDATE auth_sessions s
   SET tenant_team_id = COALESCE(
     s.active_team_id,
     (SELECT tm.team_id FROM team_members tm WHERE tm.user_id = s.user_id ORDER BY tm.created_at ASC LIMIT 1)
   )
 WHERE s.tenant_team_id IS NULL;
CREATE INDEX IF NOT EXISTS auth_sessions_tenant_user_idx ON auth_sessions(tenant_team_id, user_id);

-- 2. users 绑定 tenant_team_id，将全局 UNIQUE(email) 演进为租户内唯一 UNIQUE(tenant_team_id, email)
ALTER TABLE users ADD COLUMN IF NOT EXISTS tenant_team_id TEXT REFERENCES teams(id) ON DELETE CASCADE;
UPDATE users u
   SET tenant_team_id = COALESCE(
     (SELECT default_team_id FROM server_state WHERE id = 1),
     (SELECT tm.team_id FROM team_members tm WHERE tm.user_id = u.id ORDER BY tm.created_at ASC LIMIT 1)
   )
 WHERE u.tenant_team_id IS NULL;

-- 幂等移除旧全局 email 唯一约束并建立租户内唯一索引
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_key;
DROP INDEX IF EXISTS users_email_unique;
CREATE UNIQUE INDEX IF NOT EXISTS users_tenant_email_uidx
  ON users(tenant_team_id, email) WHERE tenant_team_id IS NOT NULL;
```

#### (2) 为剩余 8 张子表回填 `team_id`（实现全库 34 表租户覆盖）

目前已有 23 张业务表含 `team_id`，Phase 2 为剩余 8 张子表幂等补齐 `team_id` 列、索引与写入逻辑：

| 子表 | 回填关联父表与外键 | 幂等回填 SQL |
|---|---|---|
| `session_members` | `sessions(id)` via `session_id` | `UPDATE session_members t SET team_id = p.team_id FROM sessions p WHERE t.session_id = p.id AND t.team_id IS NULL` |
| `session_membership_intervals` | `sessions(id)` via `session_id` | `UPDATE session_membership_intervals t SET team_id = p.team_id FROM sessions p WHERE t.session_id = p.id AND t.team_id IS NULL` |
| `messages` | `sessions(id)` via `session_id` | `UPDATE messages t SET team_id = p.team_id FROM sessions p WHERE t.session_id = p.id AND t.team_id IS NULL` |
| `run_events` | `sessions(id)` via `session_id` | `UPDATE run_events t SET team_id = p.team_id FROM sessions p WHERE t.session_id = p.id AND t.team_id IS NULL` |
| `run_approvals` | `sessions(id)` via `session_id` | `UPDATE run_approvals t SET team_id = p.team_id FROM sessions p WHERE t.session_id = p.id AND t.team_id IS NULL` |
| `skill_versions` | `skills(id)` via `skill_id` | `UPDATE skill_versions t SET team_id = p.team_id FROM skills p WHERE t.skill_id = p.id AND t.team_id IS NULL` |
| `skill_usages` | `skill_versions(id)` via `skill_version_id` | `UPDATE skill_usages t SET team_id = p.team_id FROM skill_versions p WHERE t.skill_version_id = p.id AND t.team_id IS NULL` |
| `memory_evidence` | `memories(id)` via `memory_id` | `UPDATE memory_evidence t SET team_id = p.team_id FROM memories p WHERE t.memory_id = p.id AND t.team_id IS NULL` |

> **PG RLS 纵深防御运行时 Wiring（`apps/server/src/db/rls.ts` + `tenant-context.ts` + `app.ts`）**：
> - 通过 `ensureRlsRuntimeRole(sql, 'tboat_app')` 幂等创建非超级用户运行时角色 `tboat_app`（`NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`）。
> - `ensureTenantRlsPolicies(sql)` 在单一 `pg_advisory_xact_lock` 事务内原子应用全部 35 张租户表（以及 Cloud 对 `cloud_tenant_plans` / `cloud_tenant_domains`）的 **Fail-Closed 策略**：`ENABLE ROW LEVEL SECURITY`（不设 `FORCE`，表所有者/迁移/控制面正常通行）+ `USING (${col} = nullif(current_setting('app.current_team_id', true), ''))`（`tboat_app` 在未设置 `app.current_team_id` 时一律返回 0 行并拒绝写入）。
> - `ctx.db` 与 `ctx.sql` 经 `AsyncLocalStorage` 透明代理（`createTenantAwareDbProxy` / `createTenantAwareSqlProxy`，嵌套事务自动转 PG `SAVEPOINT`），配合 `app.ts` `onRoute` 钩子、`mcp-gateway` 与 SSE/WS 鉴权路径自动进入 `createRlsTenantDbRunner(rawDb, { role: 'tboat_app' })`，确保线上每一条租户请求真正运行在 `SET LOCAL ROLE tboat_app` + `set_config('app.current_team_id', teamId, true)` 之下。

### 5.3 六大鉴权与实时链路租户硬钉死（Hard Tenant Pinning）

所有鉴权入口必须接收 `req`（或 `req.tenant`），并强制执行 `tenantId` 一致性断言：

1. **`authenticateUserToken` (`lib/auth.ts`)**：
   - 校验 `user.status === 'active'`。
   - 若 `req.tenant?.teamId` 存在：强制校验 `session.tenantTeamId === req.tenant.teamId`（不匹配返回 `401 unauthorized`），且只返回当前租户中 `status === 'active'` 的 `teams` 成员记录。
2. **`resolveTeamContext` (`lib/auth.ts`)**：
   - 若 `req.tenant?.teamId` 存在：忽略或校验 `requestedTeamId` 与 `req.headers['x-team-id']`；一旦显式传入了不等于 `req.tenant.teamId` 的 `teamId`，直接抛 `403 tenant_mismatch`。
3. **`requireNodeAuth` (`lib/auth.ts`)**：
   - 拒绝 `node.revokedAt !== null`。
   - 若 `req.tenant?.teamId` 存在：校验 `node.teamId === req.tenant.teamId`（不匹配抛 `403 tenant_mismatch`）。
   - 实时查询 `users.status === 'active'`、`teams.status === 'active'`、`team_members.status === 'active'`（杜绝离职员工节点继续调用 heartbeat / jobs/lease / usage）。
4. **`resolveMcpAuth` & `resolveMcpActorContext` (`lib/auth.ts`, `mcp-gateway/index.ts`)**：
   - Scoped `tbm_*` Token、Node `tbn_*` Token、User `tbs_*` Token 三条分支全部校验 `resolved.teamId === req.tenant.teamId`。
5. **WebSocket `/api/v1/ws/notifications` (`routes/notifications.ts`)**：
   - `activeTeamId` 强制锁定为 `req.tenant.teamId`；拒绝任何 `msg.teamId !== req.tenant.teamId` 的 `subscribe` 客户端帧；支持订阅 `session_revoked` 立即断开被停用成员的连接。
6. **动态 URL 生成替换静态 `publicServerUrl`**：
   - `routes/nodes.ts:185`（CLI `--server`）、`routes/nodes.ts:381,494`（`mcpGatewayUrl` / `mcpUrl`）、`routes/sessions.ts:1218`（`mcpGatewayUrl`）、`routes/sessions.ts:2032`（SSE Origin）、`app.ts:87,102`（CORS / CSRF）全部改为调用 `ctx.resolvePublicBaseUrl(req)` 与 `ctx.originPolicy.isAllowedOrigin(...)`。

### 5.4 多副本水平扩展改造（Redis Presence）

`apps/server/src/lib/pubsub.ts` 中的 `sessionPresence` 当前为进程内 `Map`（`pubsub.ts:23`）：
- 当 `redisReady === true` 时，`trackPresenceJoin(teamId, sessionId, userId)` / `trackPresenceLeave(...)` 改用 Redis Hash `tboat:presence:${teamId}:${sessionId}`（字段 `${instanceId}:${userId}`，附带心跳 TTL 防止节点异常宕机残留），汇总当前在线去重 `userId[]` 后经 Redis Pub/Sub 广播。
- 当 `redisReady === false`（OSS 无 Redis 单机模式）时，无缝降级到原有进程内 `Map`。
- `PubSub` 通道前缀按需兼容或保留 `teamId` 校验，确保多副本下在线人数与实时推送完全一致。

---

## 6. Phase 3：私有云 SaaS 装配壳（`cloud/`）与生产部署

### 6.1 目录隔离结构

```text
cloud/
├── package.json                          # @tboat/cloud (private: true, 依赖 @tboat/server, @tboat/protocol)
├── tsconfig.json
├── src/
│   ├── index.ts                          # Cloud 进程入口：装配 buildServer(...) + Cloud Hooks + Control Plane
│   ├── config.ts                         # CLOUD_* 环境变量解析与校验
│   ├── db/
│   │   ├── cloud-schema.ts               # cloud_tenant_plans, cloud_tenant_domains (云端专有表)
│   │   └── cloud-rls.sql.ts              # 幂等初始化云端表 + PG RLS 策略
│   ├── resolvers/
│   │   ├── host-tenant-resolver.ts       # *.baseDomain (及可选 path 模式) -> companyCode -> teamId (带 LRU/TTL 缓存)
│   │   ├── cloud-url-cookie.ts           # CloudPublicBaseUrlResolver + CloudCookieScopeResolver + CloudOriginPolicy
│   ├── extensions/
│   │   ├── host-tenant-resolver.ts       # 泛子域 / 自定义域名解析 + 有界 LRU 缓存 + Redis 跨副本失效
│   │   ├── cloud-quota-guard.ts          # 成员数 / 节点数 / 停服状态事务级配额守卫
│   │   └── cloud-url-cookie.ts           # 动态 URL + Host-Only __Host- Cookie + 严格 Origin 策略
│   └── routes/
│       └── control-plane.ts              # 自助建司 API + 运营 Operator API
├── scripts/
│   └── check-oss-boundary.mjs            # OSS/Cloud 反向引用与 /cloud/ 字面量边界守卫
├── deploy/
│   ├── Dockerfile                        # 多阶段 Node 22 生产镜像 (设置 ADMIN_DIST_DIR)
│   ├── Dockerfile.caddy                  # 带 Cloudflare DNS-01 模块的 xcaddy 镜像
│   ├── Caddyfile                         # 泛域名 TLS + trusted_proxies + SSE/MCP flush_interval -1
│   ├── compose.cloud.yml                 # 生产编排：Caddy + TBoat Cloud + PG17(init-rls.sql) + Redis 7
│   ├── postgres/init-rls.sql             # 初始化非超级用户 NOBYPASSRLS 角色 tboat_app
│   └── www/index.html                    # 隔离的营销落地页
└── test/
    └── cloud-multitenant.test.ts         # 多租户隔离、配额、停复服、实时 HTTP RLS 端到端测试
```

**边界守卫脚本**：`cloud/scripts/check-oss-boundary.mjs`（通过 `npm --prefix cloud run check:boundary` 执行并纳入 CI）：
- 扫描 `apps/` 与 `packages/` 下全部 `.ts/.tsx/.js/.json` 文件及根 `package.json`，若存在任何对 `cloud/`、`@tboat/cloud`、`'/cloud/...'` 路径字面量、`cloud_tenant_plans`、`cloud_tenant_domains`、`CLOUD_OPERATOR_*` 的引用，立即以非零退出码失败。

### 6.2 云端专属数据表（`cloud/src/db/schema.ts`）

```sql
CREATE TABLE IF NOT EXISTS cloud_tenant_plans (
  team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  plan_code TEXT NOT NULL DEFAULT 'free',          -- free | pro | enterprise
  max_members INTEGER NOT NULL DEFAULT 10,         -- 活跃成员上限（含 owner/admin/member/viewer）
  max_nodes INTEGER NOT NULL DEFAULT 20,           -- 未吊销节点上限
  status TEXT NOT NULL DEFAULT 'active',           -- active | suspended
  trial_ends_at TIMESTAMPTZ,
  billing_customer_id TEXT,
  suspended_reason TEXT,
  suspended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cloud_tenant_domains (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  domain TEXT NOT NULL UNIQUE,                     -- 企业自定义 CNAME 域名，如 ai.acme.com
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

### 6.3 云端控制面 HTTP API 契约（锁定）

> **主机隔离约束**：以下 `/cloud/v1/*` 路由仅在 `console.{CLOUD_BASE_DOMAIN}` 响应；在 `{companyCode}.{CLOUD_BASE_DOMAIN}` 租户子域下请求 `/cloud/v1/*` 一律返回 `404`。

#### (1) 公开自助开户路由
- **`GET /cloud/v1/tenants/check-code?code=acme`**（带限流）
  - 响应 `200 OK`：`{ code: "acme", available: boolean, reason?: "invalid_format" | "reserved" | "taken" }`
- **`POST /cloud/v1/tenants`**（创建公司并初始化 Owner，带限流与 2 参数咨询锁）
  - 请求：
    ```ts
    {
      companyCode: string;       // 通过 isValidCompanyCode & 非保留字
      companyName: string;       // trim 2..100
      ownerDisplayName: string;  // trim 2..60
      ownerEmail: string;        // email
      ownerPassword: string;     // min 6..128
      planCode?: 'free' | 'pro' | 'enterprise'; // 公开开户默认锁定 'free'
    }
    ```
  - 事务内 **Team-First** 原子创建：先建 `teams`（`company_code`, `status='active'`）→ 直接带 `tenant_team_id = team.id` 建 Owner `users`（彻底杜绝与遗留 `NULL` 邮箱撞车）→ `team_members(role='owner', status='active')` → 默认 Sprint/Templates → `cloud_tenant_plans` → 审计日志 → 经 Redis `tboat:cloud:tenant-invalidate` 跨副本清缓存。
  - 响应 `201 Created`：
    ```json
    {
      "tenant": {
        "teamId": "team_xxx",
        "companyCode": "acme",
        "companyName": "Acme Corp",
        "status": "active",
        "url": "https://acme.tboat.app",
        "adminUrl": "https://acme.tboat.app/admin/",
        "mcpUrl": "https://acme.tboat.app/mcp",
        "planCode": "free",
        "maxMembers": 10,
        "maxNodes": 20
      },
      "urls": {
        "baseUrl": "https://acme.tboat.app",
        "adminUrl": "https://acme.tboat.app/admin/",
        "mcpUrl": "https://acme.tboat.app/mcp"
      },
      "owner": {
        "id": "usr_xxx",
        "email": "boss@acme.com",
        "displayName": "张三"
      }
    }
    ```
  - 错误码：`400 invalid_company_code` | `409 company_code_taken` | `429 rate_limited`

#### (2) 平台运营路由（`Authorization: Bearer ${CLOUD_OPERATOR_SECRET}`，常量时间校验 + 失败限流）
- **`GET /cloud/v1/operator/tenants?limit=50&offset=0&status=active|suspended`** → `200 { tenants: [...] }`（`suspended` 同时匹配 `teams.status` 与 `cloud_tenant_plans.status`）
- **`POST /cloud/v1/operator/tenants/:companyCode/suspend`**（`{ reason?: string }`）→ 事务内停服 `teams` + `cloud_tenant_plans`、清除全部 `auth_sessions`、吊销全部 `nodes`、Redis 跨副本失效缓存并广播 `session_revoked` 断开活跃 WS/SSE → `200 { ok: true, status: 'suspended', revokedSessions, revokedNodes }`
- **`POST /cloud/v1/operator/tenants/:companyCode/resume`** → 事务内恢复 `active`、清空停服原因、跨副本失效缓存 → `200 { ok: true, status: 'active' }`
- **`PATCH /cloud/v1/operator/tenants/:companyCode/plan`**（`{ planCode?, maxMembers?, maxNodes? }`）→ 事务 + 咨询锁原子更新 `cloud_tenant_plans` + 审计日志 + 跨副本失效缓存 → `200 { companyCode, teamId, plan }`

### 6.4 租户解析与配额执行时序

```mermaid
sequenceDiagram
  autonumber
  participant Client as "Desktop / Browser"
  participant Caddy as "Caddy (*.tboat.app)"
  participant Cloud as "TBoat Cloud (@tboat/cloud + @tboat/server)"
  participant PG as "PostgreSQL 17 (tboat_app + RLS)"

  Client->>Caddy: HTTPS https://acme.tboat.app/api/v1/teams/:id/members/:uid/approve
  Caddy->>Cloud: HTTP + Host: acme.tboat.app + X-Forwarded-Proto: https
  Cloud->>Cloud: HostTenantResolver 解析 acme -> { teamId: team_acme, status: active }
  Cloud->>Cloud: CookieScopeResolver / OriginPolicy 校验 Host-Only Cookie 与同源 Origin
  Cloud->>PG: BEGIN; SET LOCAL ROLE tboat_app; set_config('app.current_team_id', 'team_acme', true)
  Cloud->>PG: authenticateUserToken + resolveTeamContext (校验 tenant_team_id === team_acme)
  Cloud->>PG: pg_advisory_xact_lock + CloudQuotaGuard 校验 activeMembers < plan.maxMembers
  alt 超出成员数配额
    Cloud-->>Client: 402 { error: "plan_quota_exceeded", details: { resource: "members", limit: 10, current: 10 } }
  else 配额充足
    Cloud->>PG: UPDATE team_members SET status='active' ... + COMMIT
    Cloud-->>Client: 200 { member }
  end
```

### 6.5 生产网关要点（`cloud/deploy/Caddyfile`）

- 泛域名站点 `*.{$CLOUD_BASE_DOMAIN}` 使用 ACME DNS-01 插件（如 Cloudflare / Aliyun DNS）自动管理泛域名证书。
- 反代至 TBoat Cloud 上游时：
  - `flush_interval -1`（保障 SSE `/api/v1/sessions/:id/stream` 与 Streamable HTTP `/mcp` 零缓冲流式输出）。
  - 透传 `Host`、`X-Forwarded-For`、`X-Forwarded-Proto`。
  - 控制台站点 `console.{$CLOUD_BASE_DOMAIN}` 独立路由至同一后端（后端按 `Host` 严格区分控制台与租户流量）。

---

## 7. 锁定契约总表（错误码 / 环境变量 / 接口 / 文件归属）

### 7.1 锁定业务错误码总表

| HTTP 状态 | `error` 错误码 | 触发场景 |
|---|---|---|
| `400` | `invalid_company_code` | `companyCode` 不符合正则或命中保留字 |
| `401` | `unauthorized` | 未登录、Session 过期、或 Session 不属于当前租户 |
| `401` | `invalid_credentials` | 邮箱不存在或密码错误（登录统一错误码，防枚举） |
| `401` | `node_unauthorized` | 节点 Token 无效、已吊销、或所属用户已非活跃成员 |
| `402` | `plan_quota_exceeded` | 超出租户套餐成员数（`members`）或节点数（`nodes`）上限 |
| `403` | `single_company_mode` | 单企业 OSS 模式下调用 `POST /api/v1/teams` |
| `403` | `setup_not_allowed` | 多租户模式下调用单企业 `/api/v1/auth/setup` |
| `403` | `invalid_setup_token` | 首次初始化 `setupToken` 不匹配 |
| `403` | `registration_disabled` | 当前公司关闭了自助注册 |
| `403` | `invite_required` | `invite_only` 模式下注册未提供邀请码 |
| `403` | `invalid_invite_code` | 邀请码不存在、已吊销、已达使用次数上限、或邮箱不匹配 |
| `403` | `email_domain_not_allowed` | 开启邮箱域校验时，注册邮箱不在允许域名列表内 |
| `403` | `membership_pending` | 密码正确，但成员申请仍在待审批状态 |
| `403` | `membership_rejected` | 密码正确，但成员申请已被管理员拒绝 |
| `403` | `account_disabled` | 账号或成员已被管理员停用 |
| `403` | `tenant_mismatch` | 请求的 `teamId` / `x-team-id` / Token 租户与当前访问的公司地址不匹配 |
| `403` | `tenant_suspended` | 云端租户已被平台停服 |
| `403` | `invalid_origin` | 浏览器 Cookie 鉴权写请求或 WS 握手 Origin 校验失败 |
| `404` | `tenant_not_found` | 云端未知的 `companyCode` / 域名 |
| `409` | `already_initialized` | 单企业服务端已完成初始化后再次调用 `/api/v1/auth/setup` |
| `409` | `server_not_initialized` | 单企业服务端未完成首管初始化前尝试普通员工注册 |
| `409` | `company_code_taken` | 云端开户时 `companyCode` 已被占用 |
| `410` | `setup_token_expired` | 一次性 `setupToken` 超过 24h 有效期 |
| `410` | `invite_expired` | 邀请码/邀请链接已过期 |
| `429` | `rate_limited` | 触发认证或开户限流 |

### 7.2 环境变量契约总表

| 环境变量 | 归属 | 默认值 | 说明 |
|---|---|---|---|
| `TBOAT_DEPLOYMENT_MODE` | OSS Core | `single_company` | `single_company` \| `multi_tenant` |
| `PUBLIC_SERVER_URL` | OSS Core | `http://localhost:3100` | 单企业外部访问基地址（支持子路径） |
| `TRUST_PROXY` | OSS Core / Cloud | OSS `false` / Cloud `1` | Fastify `trustProxy`（建议生产显式设为代理跳数 `1` 或受信任 CIDR，禁止公网设无限 `true`） |
| `ADMIN_DIST_DIR` | OSS Core | 自动推导 | 预构建 Admin SPA 静态资源目录（独立打包 `tboat-cloud` 时显式指定） |
| `COOKIE_SECRET` | OSS Core | dev 默认值 | **生产模式必改且长度 `>= 32`**，否则启动报错 |
| `COOKIE_SECURE` | OSS Core | 按 `https://` 自动推导 | 显式 `true`/`false` 覆盖自动推导 |
| `TBOAT_MIN_CLIENT_VERSION` | OSS Core | `0.1.0` | 最低兼容客户端 SemVer |
| `TBOAT_SETUP_TOKEN_TTL_HOURS` | OSS Core | `24` | 一次性初始化令牌有效期（小时） |
| `TBOAT_INITIAL_ADMIN_EMAIL` | OSS Core | 空 | 可选无交互预置首管邮箱（与密码配对生效） |
| `TBOAT_INITIAL_ADMIN_PASSWORD` | OSS Core | 空 | 可选无交互预置首管密码 |
| `TBOAT_INITIAL_ADMIN_NAME` | OSS Core | `Admin` | 可选无交互预置首管姓名 |
| `TBOAT_COMPANY_NAME` | OSS Core | `Default Team` | 可选无交互预置公司名称 |
| `TBOAT_COMPANY_CODE` | OSS Core | 从公司名生成 | 可选无交互预置公司码 |
| `CLOUD_BASE_DOMAIN` | Cloud Only | 必填 | 云端根域名，如 `tboat.app` |
| `CLOUD_CONSOLE_HOST` | Cloud Only | `console.${CLOUD_BASE_DOMAIN}` | 云端控制面主机名 |
| `CLOUD_TENANT_ROUTING_MODE` | Cloud Only | `subdomain` | `subdomain`（默认）\| `path` |
| `CLOUD_OPERATOR_SECRET` | Cloud Only | 必填（`>= 32` 字） | 运营停复服与配额接口 Bearer 密钥（兼容 `CLOUD_OPERATOR_API_KEY` 别名） |
| `CLOUD_ENABLE_RLS` | Cloud Only | `true` | 是否通过 `createRlsTenantDbRunner` + `AsyncLocalStorage` 启用全链路 Fail-Closed PG RLS |
| `CLOUD_RLS_ROLE` | Cloud Only | `tboat_app` | PG 非超级用户 `NOBYPASSRLS` 运行时角色名 |
| `CLOUD_DEFAULT_MAX_MEMBERS` | Cloud Only | `10` | 免费版默认活跃成员上限（兼容 `CLOUD_DEFAULT_MAX_SEATS` 别名） |
| `CLOUD_DEFAULT_MAX_NODES` | Cloud Only | `20` | 免费版默认活跃节点上限 |

### 7.3 Phase 1 / 2 / 3 实施文件归属矩阵（防并行冲突）

| 阶段 / Worker 职责 | 独占负责文件 | 禁止触碰范围 |
|---|---|---|
| **Phase 1A：协议包 (`protocol`)** | `packages/protocol/src/server-url.ts`、`packages/protocol/src/server-info.ts`、`packages/protocol/src/auth.ts`、`packages/protocol/src/index.ts`、对应单测 | `apps/*`、`cloud/*` |
| **Phase 1B：服务端单企业 & 安全硬化 (`server-phase1`)** | `apps/server/src/config.ts`、`apps/server/src/db/schema.ts`、`apps/server/src/db/index.ts`、`apps/server/src/lib/auth.ts`、`apps/server/src/lib/rate-limit.ts`、`apps/server/src/lib/i18n.ts`、`apps/server/src/services/bootstrap.ts`、`apps/server/src/services/server-setup.ts`、`apps/server/src/routes/auth.ts`、`apps/server/src/routes/teams.ts`、`apps/server/src/routes/server-info.ts`、`apps/server/src/cli/reset-setup-token.ts`、`apps/server/src/app.ts`、对应测试 | `apps/desktop/*`、`apps/admin/*`、`apps/connector/*`、`cloud/*` |
| **Phase 1C：客户端 & Admin 适配 (`client-admin-phase1`)** | `apps/admin/vite.config.ts`、`apps/admin/src/api.ts`、`apps/admin/src/i18n.ts`、`apps/admin/src/main.tsx`、`apps/admin/src/Organization.tsx`、`apps/desktop/src/main/enterprise/bridge.ts`、`apps/desktop/src/main/spaces/manager.ts`、`apps/desktop/src/renderer/components/EnterpriseModal.tsx`、`apps/desktop/src/renderer/components/Sidebar.tsx`、`apps/connector/src/cli.ts`、`apps/connector/src/api-client.ts`、`apps/connector/src/daemon/config.ts`、对应测试 | `apps/server/*`、`cloud/*` |
| **Phase 2：Open-Core 扩展点 & 多租户底座 (`server-phase2`)** | `apps/server/src/lib/extensions.ts`、`apps/server/src/lib/context.ts`、`apps/server/src/db/rls.ts`、`apps/server/src/lib/pubsub.ts`、`apps/server/src/routes/nodes.ts`、`apps/server/src/routes/sessions.ts`、`apps/server/src/routes/notifications.ts`、`apps/server/src/mcp-gateway/index.ts`（及 `app.ts` / `db/index.ts` / `db/schema.ts` / `lib/auth.ts` 在 Phase 1 合并后的增量扩展）、多租户就绪单测 | `cloud/*` |
| **Phase 3：私有云壳与部署 (`cloud-phase3`)** | `cloud/**`（含 `cloud/scripts/check-oss-boundary.mjs` 与 `cloud/deploy/**`） | 不得编辑 `apps/`、`packages/` 或根 `package.json` |

---

## 8. 安全验收清单（Security Checklist）

- [ ] **首管防抢注**：空库并发调用 `POST /api/v1/auth/setup` 或 `POST /api/v1/auth/register`，无有效 `setupToken` 一律失败；有效令牌下 `pg_advisory_xact_lock` 仅允许一次成功，二次调用返回 `409 already_initialized`。
- [ ] **密钥与 Cookie 安全**：`NODE_ENV=production` 使用默认或过短 `COOKIE_SECRET` 必须拒绝启动；云端泛子域 Cookie 绝不含 `Domain` 属性（Host-Only）；路径模式下 Cookie `Path` 必须带尾斜杠。
- [ ] **实名与入驻门禁**：空白字符姓名（`"   "`）在协议层被拒；默认 `approval_required` 下新注册成员 `status='pending'`，无法获取任何 `teams`/MCP/Node/WS 权限；错误密码不得暴露 `pending` 状态。
- [ ] **离职/停用即时生效**：停用或移除成员后，其已有 `tbs_*` Session、`tbn_*` Node Heartbeat/Jobs/Usage、`tbm_*` Scoped MCP Token 与活跃 WS 连接全部立即失效（`401`/`403`/`4403`）。
- [ ] **跨租户零越权**：持有公司 A 任意类型凭证（Cookie / Bearer / Node Token / Scoped MCP Token / WS 帧 / `x-team-id` Header）访问公司 B 域名或路径，全部被拒（`401`/`403`）；在 PG `tboat_app` 角色下即使直接执行无 `WHERE` 查询亦被 RLS 隔离。
- [ ] **CSRF 全覆盖**：使用 Cookie 鉴权调用 `/api/*`、`/mcp*` 写接口及 WS 握手时，非法 `Origin` 一律 `403 invalid_origin`。
- [ ] **OSS / Cloud 边界纯净**：`npm --prefix cloud run check:boundary` 通过（零 `cloud/` 与 `'/cloud/'` 反向引用），OSS 仓库删除 `cloud/` 目录后 `npm run build && npm run typecheck && npm test` 100% 通过。

---

## 9. 开源仓库拆分与许可证指南

### 9.1 推荐许可证组合

当前仓库根目录尚未添加 `LICENSE` 文件（`package.json:4` 仅标注 `"private": true`）。为兼顾开发者生态采用与防范第三方照搬服务端开竞品托管云，推荐以下两种方案之一：

| 方案 | 许可证分配 | 优势 | 权衡 |
|---|---|---|---|
| **方案 A（推荐：真 OSI 开源 + 防 SaaS 搭便车）** | `packages/protocol`、`apps/connector` 采用 **Apache-2.0**；`apps/server`、`apps/admin`、`apps/desktop` 采用 **AGPL-3.0** + 贡献者 **CLA** | 符合 OSI 开源标准，社区信任度高；企业内部免费自部署零风险；竞品修改后对外托管 SaaS 必须开源改造；版权方（+CLA）可合法闭源运营 `tboat-cloud` | 需维护简单 CLA（如 CLA Assistant） |
| **方案 B（最强反竞品托管）** | `packages/protocol`、`apps/connector` 采用 **Apache-2.0**；`apps/server` 采用 **ELv2** 或 **BSL-1.1**（如 3 年后转为 Apache-2.0） | 条款直接明文禁止第三方提供竞争性托管 SaaS 服务 | 非严格 OSI 开源，极客社区观感略弱于 AGPL-3.0 |

### 9.2 从当前仓库平滑拆分为 `tboat`（公有）与 `tboat-cloud`（私有）

开发期将 `cloud/` 隔离在根目录并受 `cloud/scripts/check-oss-boundary.mjs` 保护；正式对外开源时按以下三步无损拆分：

1. **导出纯净公有仓库 `tboat`**：
   - 使用 `git filter-repo --invert-paths --path cloud/`（或在首次开源时将移除 `cloud/` 后的整洁快照推送至公开仓库 `tboat`），确认公开仓库无 `cloud/` 历史与商业配置。
   - 在 `tboat` 中发布版本化 Tag（如 `v0.2.0`），对外提供 `@tboat/server` 与 `@tboat/protocol` 的构建产物（GitHub Packages / npm / Git Tag 依赖）。
2. **建立私有仓库 `tboat-cloud`**：
   - 将 `cloud/` 独立为私有仓库 `tboat-cloud`，在 `package.json` 中固定依赖对应版本（或通过 Git Submodule 引用 `tboat` 的 Release Tag）。
   - `tboat-cloud` 仅维护控制面、计费、配额、企业 SSO、生产 Caddy/K8s 部署脚本与多租户端到端测试。
3. **长期协作流**：
   - 95% 日常功能、安全补丁与性能优化直接合入开源 `tboat`；
   - `tboat-cloud` 仅通过升级 `@tboat/server` 版本号 + 跑通 `multi-tenant.e2e.test.ts` 即可零冲突上线，彻底杜绝「开源版与云端版代码分叉」的维护灾难。
