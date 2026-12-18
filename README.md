# TBoat — Open-Source Zero-LLM-Server AI Engineering Workbench

[![License: AGPL-3.0 / Apache-2.0](https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg)](./LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg?logo=node.js&logoColor=white)](./package.json)
[![Website](https://img.shields.io/badge/Website-tboat.work-0f172a.svg)](https://www.tboat.work)
[![Hosted Cloud](https://img.shields.io/badge/Hosted%20Cloud-console.tboat.work-2563eb.svg)](https://console.tboat.work)
[![Architecture](https://img.shields.io/badge/Architecture-Zero--LLM--Server%20%C2%B7%20BYOS-0d9488.svg)](#core-design-principles)

[Website](https://www.tboat.work) · [Hosted Cloud Console](https://console.tboat.work) · [Self-Hosted Docker](#self-hosted-docker-quickstart-one-command-production-stack) · [Desktop Releases](#desktop-app-downloads-macos-windows-linux) · [Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md) · [CLA](./CLA.md) · [Changelog](./CHANGELOG.md) · [License](./LICENSE)

**TBoat** is an open-source, **Zero-LLM-Server** and **BYOS (Bring Your Own Subscription)** collaborative workbench for solo developers and engineering teams using local AI coding CLIs (`Codex`, `Antigravity (agy)`, and extensible local agents).

Instead of hosting shared LLM API keys in the cloud or scattering context across chat windows, TBoat keeps **every AI invocation strictly on the owner's own local machine** while giving every requirement a **pinned Group Chat single source of truth**, **emergent parallel multi-stage workflows**, **interactive per-recipient workflow cards**, and **Zero-LLM progressive-disclosure MCP context retrieval**.

---

## Core Design Principles

1. **Zero-LLM-Server (BYOS)**: The control plane (`apps/server`) holds **zero LLM API keys** and never proxies prompts to third-party model APIs. All embeddings (`384d` bilingual CJK+Latin hashing) and hybrid lexical/semantic retrieval run deterministically in-process.
2. **Strict Single-Owner Personal Node**: Every user's local Desktop (`apps/desktop`) runs an embedded personal connector (`@tboat/connector`) bound exclusively to that user's own CLI subscription (`codex` / `agy`) and local git repositories / isolated worktrees.
3. **Group Chat as Single Source of Truth**: Every requirement automatically owns a mandatory, pinned `requirement_group` chat (`distributed_local`, monotonic `seq`) that syncs requirement members, persists every status transition chronologically, pushes rich interactive workflow cards, and hosts `@TBoat 助手` (`@bot`) executed on the invoking user's local agent.
4. **Progressive Disclosure MCP**: Rather than stuffing massive chat histories into every prompt, local coding sessions query `/mcp` (`get_requirement_context`, `search_requirement_group`, `read_requirement_group_window`) to pull compact summaries first and fetch exact message windows on demand.
5. **Solo-Ready, Team-Scalable**: Ships with 3 editable starter templates (`Full-Stack Feature`, `Bugfix Flow`, `Solo Quick Task`), supports multi-assignee stages, solo self-handoffs (`selfHandoff: true`), and open-source friendly default permissions (`strictStageOwnership: false` with `"on behalf of"` audit trail, toggleable to strict `403` enforcement per team).

---

## Architecture Overview

```mermaid
flowchart LR
  subgraph LocalA["Developer A Machine (Single-Owner Personal Node)"]
    DesktopA["TBoat Desktop Workbench"]
    ConnA["Embedded Connector + Local CLI (Codex / agy)"]
    RepoA["Local Git Repo + Worktrees"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["Developer B Machine (Single-Owner Personal Node)"]
    DesktopB["TBoat Desktop Workbench"]
    ConnB["Embedded Connector + Local CLI (Codex / agy)"]
    RepoB["Local Git Repo + Worktrees"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["TBoat Control Plane (Zero-LLM-Server)"]
    API["Fastify 5 REST + SSE + WebSocket"]
    MCP["Streamable HTTP /mcp (Progressive Disclosure)"]
    Search["Deterministic 384d Hybrid Search + Secret Scanner"]
    PG[("PostgreSQL 17 (Requirements, Group Chat seq, Cards, Memories)")]
    Redis[("Redis Pub/Sub (Live Events)")]
    API <--> PG
    API <--> Redis
    MCP <--> PG
    MCP <--> Search
  end

  DesktopA <-->|"REST / SSE / WS (Own Account Only)"| API
  ConnA <-->|"Scoped MCP Token"| MCP
  DesktopB <-->|"REST / SSE / WS (Own Account Only)"| API
  ConnB <-->|"Scoped MCP Token"| MCP
```

---

## Requirement Workflow Lifecycle

Every stage follows a single shared state machine (`packages/protocol/src/requirement-flow.ts`) with **5 stage states** (`pending`, `active`, `blocked`, `done`, `skipped`), **emergent parallelism** (multiple stages active simultaneously), **multi-target parallel handoffs**, **per-recipient workflow cards**, and **private AI triage** visible only to `@mentioned` recipients.

```mermaid
flowchart TD
  StartNode["Requirement Created (All Stages: pending -> boardStatus: todo)"]
  Pending["pending (Not Started)"]
  Active["active (In Progress)"]
  Blocked["blocked (blockedReason Recorded)"]
  Done["done (Handoff Submitted)"]
  Skipped["skipped (Bypassed)"]

  StartNode --> Pending
  Pending -->|"start"| Active
  Pending -->|"block (+reason)"| Blocked
  Pending -->|"skip"| Skipped
  Skipped -->|"restore"| Pending

  Active -->|"block (+reason)"| Blocked
  Blocked -->|"unblock / start"| Active
  Active -->|"skip"| Skipped
  Blocked -->|"skip"| Skipped

  Active -->|"complete (stage_complete -> 1..N target stages)"| Done
  Blocked -->|"complete"| Done
  Done -->|"reopen / apply_change"| Active

  Done --> Card["Group Chat Workflow Card (@all Target Assignees, incl. Solo Self-Handoff)"]
  Active -.->|"dispatch (task_dispatch / rework / contract_change)"| Card

  Card --> Triage["Mentioned User Desktop: Private Local AI Triage (Only Visible to Mentioned User)"]
  Triage -->|"apply / ignore / resolve (per recipientStatuses)"| Agg["Aggregate Card Status: pending -> in_progress (1/N) -> resolved / ignored (N/N)"]

  CancelNode["Requirement Canceled (POST /cancel -> boardStatus: canceled)"]
  ReopenReq["Requirement Reopened (POST /reopen -> Re-derived Status)"]
  CancelNode --> ReopenReq
```

---

## Get Started: Hosted Cloud vs. Self-Hosted

Choose the deployment model that fits your team—both run the exact same **Zero-LLM-Server (BYOS)** core engine where source code and LLM inference never leave your machine:

| Option | Best For | Getting Started |
| --- | --- | --- |
| **TBoat Hosted Cloud** | Teams who want instant HTTPS workspaces with zero server maintenance | Sign up & launch a workspace at **[console.tboat.work](https://console.tboat.work)** (overview at **[www.tboat.work](https://www.tboat.work)**) |
| **Self-Hosted Docker (OSS)** | Enterprises & solo builders running on their own VPC, NAS, or intranet | Deploy with one command using [`compose.selfhosted.yml`](./compose.selfhosted.yml) below |
| **TBoat Desktop App** | Connecting your local `codex` / `agy` CLI & Git repos to either Cloud or Self-Hosted | Download installers from **GitHub Releases** (see below) |

---

## Desktop App Downloads (macOS, Windows, Linux)

Pre-built **TBoat Desktop** installers are published automatically on every tagged release (`v*.*.*`) via GitHub Actions (`.github/workflows/release.yml`):

- **macOS (Apple Silicon `arm64`)**: `TBoat-<version>-mac-arm64.dmg` (or `.zip`)
- **Windows (`x64`)**: `TBoat-<version>-win-x64.exe` (NSIS installer)
- **Linux (`x64`)**: `TBoat-<version>-linux-x64.AppImage`

Open the **Releases** tab of this repository (or visit [www.tboat.work](https://www.tboat.work)) to download the latest installer along with `SHA256SUMS.txt` and `manifest.json`.

Verify your downloaded installer before running:

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

> **Static Release Update Check (Zero Telemetry)**: TBoat checks `https://updates.tboat.work/manifest.json` via a pure static `GET` request with zero user, team, or company identifiers. For air-gapped environments, disable update checks with `TBOAT_UPDATE_CHECK_ENABLED=false`.

---

## Self-Hosted Docker Quickstart (One-Command Production Stack)

Deploy the complete single-company TBoat control plane (`tboat-server` + Admin SPA + PostgreSQL 17 with `pgvector` + Redis 7) using Docker Compose:

```bash
# 1. Copy the production environment template and replace all placeholder secrets
cp .env.selfhosted.example .env.selfhosted
# Generate strong random secrets (e.g. `openssl rand -hex 32`) for:
#   COOKIE_SECRET (>= 32 chars), POSTGRES_PASSWORD, REDIS_PASSWORD
# Set PUBLIC_SERVER_URL to your external URL (e.g. https://tboat.your-company.com)

# 2. Build and start the self-hosted stack
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build

# 3. Inspect startup logs to obtain the one-time first-admin setupToken
docker compose -f compose.selfhosted.yml logs -f tboat-server
```

1. Open `${PUBLIC_SERVER_URL}/admin/#/setup` in your browser and complete initial administrator & company setup with the printed one-time `setupToken` (valid for 24 hours by default).
   - Need a new token before initialization completes? Run:
     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```
   - For automated headless deployments, you may alternatively set `TBOAT_INITIAL_ADMIN_EMAIL` and `TBOAT_INITIAL_ADMIN_PASSWORD` in `.env.selfhosted` on a fresh database.
2. When terminating TLS behind Nginx, Caddy, or Traefik on the same host, set `TBOAT_BIND_HOST=127.0.0.1`, `TRUST_PROXY=1` (or your proxy CIDR), and `PUBLIC_SERVER_URL=https://tboat.your-company.com` (secure cookies are automatically enabled for `https://`).
3. Verify server health at `GET /api/v1/health` (the container ships with a built-in healthcheck against `/api/v1/health`, runs as the non-root `node` user, and serves the pre-built Admin SPA at `/admin/`).

---

## Local Development Quickstart (Solo & Team)

### Prerequisites
- Node.js `>= 22`
- Docker (for PostgreSQL 17 + Redis)
- At least one local CLI installed & signed in (`codex` or `agy`)

### 1. Start PostgreSQL + Redis & Build

`compose.yml` is dedicated to local development backing services (`postgres` + `redis`):

```bash
cp .env.example .env
npm run db:up
npm install
npm run build
```

Default local services:
- PostgreSQL: `postgres://tboat:tboat@127.0.0.1:5432/tboat`
- Redis: `redis://127.0.0.1:6379`

### 2. Launch Control Plane & Desktop Workbench

```bash
# Terminal 1: Start Zero-LLM control plane (default http://localhost:3100)
npm run dev:server

# Terminal 2: Launch Electron Desktop workbench (auto-connects embedded local connector)
npm run start:desktop
```

Open [TBoat Admin](http://localhost:3100/admin/) in a browser with an owner or administrator account. Only the team owner can view team-wide Token reports. For independent web development, run `npm run dev:admin` and open [localhost:5175/admin/](http://localhost:5175/admin/). Set `TBOAT_SERVER_URL` to change the development API proxy target.

### 3. Start Shipping in 30 Seconds
- **Solo mode**: Sign up (auto-creates your team, active sprint, and 3 editable starter templates including **Solo Quick Task**). Create a requirement, assign stages to yourself, start coding in a worktree session, and complete stages with full self-handoff cards (`@self`) and private AI triage.
- **Team mode**: Invite teammates in **TBoat Admin → 员工与角色**, optionally toggle **Strict Stage Ownership** in **团队设置**, assign 1 or multiple owners per stage (`assigneeUserIds`), and collaborate via the pinned requirement group chat and per-recipient workflow cards.

### 4. (Optional) Standalone Headless / Remote CLI Connector

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

---

## Open-Core 2-Repo Architecture

TBoat follows a clean **Open-Core 2-Repository** model so the open-source edition and hosted multi-tenant cloud share the exact same core engine without code forks:

- **Public Open-Source Repository (`TBoat` / `tboat`, this repository)**: Pure open-source repository containing 100% of the single-company Zero-LLM-Server control plane (`@tboat/server`), shared protocol contracts (`@tboat/protocol`), design system (`@tboat/design-system`), Admin SPA (`@tboat/admin`), Electron Desktop workbench (`@tboat/desktop`), and local edge connector (`@tboat/connector`). `@tboat/server` exports neutral Open-Core extension points (`TenantResolver`, `QuotaGuard`, `PublicBaseUrlResolver`, `CookieScopeResolver`, `OriginPolicy`, `TenantDbRunner`) with zero-config single-company defaults.
- **Private Managed Cloud Repository (sibling `tboat-cloud`, maintained separately)**: Lives outside this repository in a standalone private sibling repository (`../tboat-cloud`) that consumes `@tboat/server` and `@tboat/protocol` strictly as one-way downstream dependencies to assemble the multi-tenant hosted SaaS wrapper (wildcard subdomain & custom-domain routing, PostgreSQL Row-Level Security enforcement, tenant self-service console, plan quotas, and operator controls).

Dependency direction is strictly **one-way**:

```text
../tboat-cloud (separate private repo)  --->  @tboat/server & @tboat/protocol (this OSS repo)
apps/ & packages/                       -/->  tboat-cloud (forbidden & CI-enforced)
```

Run `npm run check:oss` at any time to verify this repository stays 100% pure OSS (zero private `cloud/` directory, zero reverse references in `apps/` or `packages/`, complete Option A license metadata, and valid self-hosted Docker/Compose artifacts). See `docs/DEPLOYMENT_AND_TENANCY_DESIGN.md` for the complete architecture reference.

---

## Monorepo Layout

- `packages/protocol` (`@tboat/protocol`): Shared Zod schemas, state machine (`requirement-flow.ts`), multi-assignee helpers, and TypeScript contracts.
- `packages/design-system` (`@tboat/design-system`): Architectural Workbench v2 visual tokens & guidelines (`DESIGN.md`).
- `apps/server` (`@tboat/server`): Fastify 5 + Drizzle ORM + PostgreSQL 17 + Redis control plane, WebSocket/SSE fan-out, and `/mcp` Streamable HTTP Gateway.
- `apps/connector` (`@tboat/connector`): Local personal-node daemon bridging `codex` and `agy` CLIs, skill sync, and scoped MCP execution.
- `apps/desktop` (`@tboat/desktop`): Cross-platform Electron workbench with embedded connector, automatic repo/worktree management, group chat, and private mention triage.
- `apps/admin` (`@tboat/admin`): Independent browser console for team management, workflow governance and usage reporting. Build with `npm run build:admin`. The server serves its output at `/admin/`.
- `Dockerfile`, `compose.selfhosted.yml`, `.env.selfhosted.example`: Production single-company self-hosted Docker deployment stack.
- `compose.yml`: Local development backing services (`postgres` + `redis` via `npm run db:up`).

---

## Development & Verification

```bash
npm run check:oss
npm run build
npm run typecheck
npm run test --workspace=@tboat/protocol
npm test
```

---

## Community, Governance & Security

- **Website & Docs**: [https://www.tboat.work](https://www.tboat.work)
- **Hosted Cloud Console**: [https://console.tboat.work](https://console.tboat.work)
- **Contributing Guide**: [CONTRIBUTING.md](./CONTRIBUTING.md)
- **Contributor License Agreement (CLA)**: [CLA.md](./CLA.md)
- **Security Policy & Responsible Disclosure**: [SECURITY.md](./SECURITY.md) (`security@tboat.work`)
- **Code of Conduct**: [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) (`conduct@tboat.work`)
- **Release History**: [CHANGELOG.md](./CHANGELOG.md)

---

## License

TBoat uses **Option A per-package open-source licensing** (see [LICENSE](./LICENSE), [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0), and [LICENSE-APACHE](./LICENSE-APACHE)):

| Package / Directory | Package Name | License (SPDX) | Scope |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | Shared Zod schemas, URL normalization, workflow state machine, and TypeScript contracts |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | Design tokens, typography, skins, surfaces, and iconography |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | Local edge connector CLI/daemon for `codex` and `agy` |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Self-hosted Zero-LLM control plane, REST/WS/SSE APIs, and `/mcp` gateway |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | Browser-based Admin SPA served at `/admin/` |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | Cross-platform Electron workbench with embedded personal connector |

Self-hosting TBoat for individuals, teams, and enterprises is free under these open-source licenses. If you modify AGPL-3.0-licensed components (such as `apps/server` or `apps/admin`) and make them available to users over a network, you must provide the corresponding source code under `AGPL-3.0-only`. Any separate proprietary hosted cloud wrapper is licensed independently outside the open-source distribution.
