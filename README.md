# TBoat — Multi-Agent AI Coding Workbench & Team Agent

<p align="center">
  <strong>Run 11+ local AI coding agents in parallel — with built-in team collaboration and an auto-evolving enterprise knowledge base.</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work"><img src="https://img.shields.io/badge/Website-tboat.work-0f172a.svg" alt="Website" /></a>
  <a href="https://console.tboat.work"><img src="https://img.shields.io/badge/Hosted%20Cloud-console.tboat.work-2563eb.svg" alt="Hosted Cloud" /></a>
  <a href="https://github.com/cnny/tboat/releases/latest"><img src="https://img.shields.io/github/v/release/cnny/tboat?label=Desktop%20Release&color=0d9488" alt="Latest Release" /></a>
  <a href="https://github.com/cnny/tboat/actions/workflows/ci.yml"><img src="https://github.com/cnny/tboat/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg" alt="License" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg?logo=node.js&logoColor=white" alt="Node.js >= 22" /></a>
</p>

<p align="center">
  <strong>English</strong> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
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
  <a href="https://www.tboat.work">Official Website</a> ·
  <a href="https://console.tboat.work">Create Free Cloud Team</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">Download Desktop App</a> ·
  <a href="#self-hosted-deployment-guide">Self-Hosted Deployment</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a> ·
  <a href="./SECURITY.md">Security</a>
</p>

![TBoat Multi-Agent AI Coding Workbench — parallel cross-engine subagents in isolated Git worktrees with inline hunk diff review](./docs/screenshots/workbench-multi-agent.png)

*Codex coordinating parallel Claude Code and Antigravity subagents in an isolated Git worktree — with recalled Team Memory, inline diff review, Git changes, terminal, and built-in browser.*

---

## What Is TBoat?

**TBoat** is an open-source desktop **Multi-Agent AI Coding Workbench** (in the spirit of Orca and T3 Code) built from the ground up as a **Team Agent** for software teams:

1. **Multi-Agent AI Coding Workbench**: One desktop workspace to run and orchestrate **11 built-in local coding agents** (**Codex, Claude Code, Antigravity, Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**) plus custom **ACP** agents — with isolated **Git worktrees**, parallel cross-engine subagents, inline hunk diff review, an integrated terminal, and a built-in browser.
2. **Team Agent — Team Collaboration & Auto-Evolving Enterprise Knowledge Base**: Takes multi-agent coding beyond solo development. Teams coordinate requirement-driven parallel workflows (**Product → Frontend & Backend in parallel → QA**) in a pinned Requirement Group Chat, while agents automatically distill verified business rules, architecture decisions, pitfalls, and tested playbooks into a scoped **Team Memory Knowledge Graph** and reusable **Team Skills** synced natively to every teammate's coding agents via MCP.

> **Local-First & Zero-LLM-Server**: Every teammate uses their own existing local CLI subscriptions (BYOS). Prompts, file edits, git diffs, and API keys stay strictly on each developer's machine — the TBoat server holds **zero LLM API keys** and never stores your source code.

---

## Multi-Agent AI Coding Workbench

Use one focused desktop workbench instead of juggling scattered CLI tabs and isolated chat windows:

- **11 Built-In Coding Agents + Custom ACP**: Connect **Codex, Claude Code, Antigravity (`agy`), Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**, or add any custom agent via **ACP** (Agent Client Protocol). Choose an agent and model per thread, or switch agents mid-conversation with automatic context handoff.
- **Cross-Engine Subagents & Isolated Git Worktrees**: Run multiple coding agents in parallel inside separate **Git worktrees** — for example, have Codex coordinate Claude Code and Antigravity for parallel implementation, or ask a second agent for a read-only code review in the same stage.
- **Built-In Diff Review, Terminal & Browser**: Inspect edits line by line with **inline hunk Git diff review** (stage or discard individual hunks), run tests in the integrated terminal, preview local apps in the built-in browser (send DOM elements straight into chat), link multiple repositories to one task, and schedule recurring agent checks.

![TBoat Multi-Agent Providers — 11 built-in local coding agents plus custom ACP integration](./docs/screenshots/multi-agent-providers.png)

*Bring your own local coding agents and subscriptions — manage all 11 built-in providers, custom ACP agents, live usage quotas, and multiple accounts in one place.*

---

## Team Agent: Parallel Engineering Collaboration

Most AI coding tools stop at a single developer's laptop. TBoat connects your team's local agents around shared engineering requirements without centralizing code or model keys:

- **Requirement-Driven Parallel Workflows**: Break a requirement into parallel stages (**Product Design → Frontend & Backend in parallel → QA & Sign-off**) with sprint planning, priorities, due dates, and live board visibility into who is building and who is waiting.
- **Pinned Requirement Group Chat & `@TBoat Assistant`**: Every requirement owns a persistent group chat (`distributed_local`) where teammates and `@TBoat Assistant` align on scope, API field names, and acceptance criteria while developers implement locally in their own stage sessions.
- **Interactive Cross-Stage Handoffs & Contract-Change Alerts**: Agents keep stage notes current and draft structured handoffs for QA. When an API contract or acceptance criterion changes, TBoat notifies only the affected stages and tracks confirmations directly in chat.
- **Private Local AI Triage**: Ask your local agent how a teammate's message or requirement change affects your codebase — only you see its analysis before deciding how to respond.

![TBoat Team Collaboration — Requirement pipeline with parallel stages, pinned Requirement Group Chat, and interactive stage handoff card](./docs/screenshots/team-requirements-chat.png)

*One requirement, built in parallel — Product, Frontend, Backend, and QA track stages across a sprint pipeline while collaborating with `@TBoat Assistant` and cross-stage handoffs in the pinned group chat.*

---

## Auto-Evolving Enterprise Knowledge Base

Turn day-to-day engineering work into durable team intelligence that automatically compounds across sprints and teammates.

### Team Memory Knowledge Graph

- **Automatically Distilled from Real Work**: As teammates implement features, resolve integration issues, and pass QA, agents automatically capture and revise verified business rules, architecture decisions, and pitfalls into shared memory — with full version history, contributor provenance, dispute flagging, and admin lock/restore.
- **4-Layer Scoped Permissions**: **Personal** memory stays strictly on your device; **Project**, **Department**, and **Company** layers are shared according to each member's access scope so agents only retrieve what that teammate is allowed to see.
- **Bilingual Hybrid Search & Secret Scanner**: Built-in deterministic bilingual (CJK + Latin) 384d hybrid retrieval (`pgvector`) with an automatic secret scanner that blocks sensitive credentials before they enter shared memory.

![TBoat Enterprise Knowledge Base — Interactive Team Memory Knowledge Graph scoped across Company, Department, and Project layers](./docs/screenshots/enterprise-knowledge-graph.png)

*Explore and govern your organization's live Team Memory Knowledge Graph across Company, Department, and Project layers with domain tags, related clusters, and full version provenance.*

### Reusable Team Skills (MCP Progressive Disclosure)

- **From Tested Steps to Published Playbooks**: Agents turn repeatable regression checks, release checklists, and verified workflows into versioned, cryptographically signed **Skill Bundles** governed by your team's review and publishing policy.
- **Drift-Aware & Natively Synced via MCP**: Skills link back to the Team Memories they depend on — alerting your team to review a Skill whenever an underlying rule changes or expires — and are delivered on demand to every teammate's local coding agents over Streamable HTTP **`/mcp`** (Progressive Disclosure).

![TBoat Team Skills Library — Agent-distilled reusable Team Skills with target engines, usage tracking, and linked Team Memories](./docs/screenshots/team-skills-library.png)

*Approve once, reuse everywhere — agent-distilled Team Skills track usage outcomes, link back to Team Memories, package inspectable signed bundles, and sync natively via MCP.*

---

## Local-First & Zero-LLM-Server Security

TBoat's collaboration and knowledge layer is engineered to stay strictly out of your source code and LLM billing path:

| Principle | How TBoat Works |
|---|---|
| **Zero-LLM-Server & BYOS** | Every LLM prompt, file edit, git diff, terminal command, and browser preview runs **strictly on the developer's own machine** under their existing CLI subscription. The TBoat server stores **zero LLM API keys** and never receives your source repository. |
| **Offline-Resilient Desktop** | If your server goes down or your laptop goes offline, TBoat Desktop degrades cleanly to local mode — omitting unreachable enterprise MCP endpoints without logging you out or clearing local workspaces, then reconnecting automatically. |
| **Capability-Driven Compatibility** | Desktop clients always upgrade freely and dynamically gate server-dependent features via `/api/v1/server-info` capabilities, so older self-hosted servers benefit immediately from client-side improvements. |
| **Zero-Telemetry Update Hygiene** | Optional static `GET https://updates.tboat.work/manifest.json` checks send zero telemetry. Disable update checks in **Settings → System** or set `TBOAT_UPDATE_CHECK_ENABLED=false` for air-gapped intranets (and `TBOAT_CLOUD_BASE_DOMAIN=""` for white-label builds). |

---

## Two Ways to Run TBoat

Both options run the exact same open-source core engine and connect with the same **TBoat Desktop** app:

| Deployment Model | Best For | Entry Point |
|---|---|---|
| **TBoat Hosted Cloud** | Teams that want an instant HTTPS workspace (`https://<company>.tboat.work`) with zero ops | Create a team at **[console.tboat.work](https://console.tboat.work)** · Learn more at **[www.tboat.work](https://www.tboat.work)** |
| **Self-Hosted Open-Source (Docker)** | Enterprises & solo builders hosting inside their own VPC, NAS, or intranet | Pull `ghcr.io/cnny/tboat-server:latest` or deploy [`compose.selfhosted.yml`](./compose.selfhosted.yml) |

---

## Desktop App Installation

Download the latest pre-built **TBoat Desktop** installer for macOS, Windows, or Linux from **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)** (also linked on **[www.tboat.work](https://www.tboat.work)**):

| Platform | Artifact | Installation Steps |
|---|---|---|
| **macOS (Apple Silicon `arm64`)** | `TBoat-<version>-mac-arm64.dmg` (or `.zip`) | Open the `.dmg`, drag **TBoat.app** into **Applications**, and launch.<br>*(Note: while releases are unsigned, if macOS Gatekeeper warns on first launch, run `xattr -cr /Applications/TBoat.app` or Right-Click → Open once.)* |
| **Windows (`x64`)** | `TBoat-<version>-win-x64.exe` | Run the NSIS installer and follow the setup wizard. |
| **Linux (`x64`)** | `TBoat-<version>-x86_64.AppImage` *(v0.1.1: `*-linux-x86_64.AppImage`)* | Run `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage`. |

### Connecting TBoat Desktop After Launch

Open **TBoat Desktop** → click **Connect Workspace** and choose one of two built-in tabs:
1. **TBoat Cloud (`*.tboat.work`)**:
   - Already have a cloud workspace? Enter your short **Company Code** (e.g. `acme` → `https://acme.tboat.work`) and sign in.
   - New team? Click **Create Cloud Workspace** to open **[console.tboat.work](https://console.tboat.work)**; once provisioned, click **Open in TBoat Desktop** (`tboat://connect?...`) to jump straight back with your workspace and owner email pre-filled.
2. **Self-Hosted**:
   - Enter your self-hosted server URL (e.g. `https://tboat.your-company.com` or `http://10.0.0.5:3100`), then sign in, register (subject to your admin's approval/invite policy), or initialize the first admin.

<details>
<summary><strong>Verify Release Checksums (Optional)</strong></summary>

Every release ships with `SHA256SUMS.txt`:

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

</details>

---

## Self-Hosted Deployment Guide

Deploy the complete single-company TBoat control plane (`@tboat/server` + pre-built Admin SPA + PostgreSQL 17 with `pgvector` + Redis 7) in minutes.

### Prerequisites
- Linux / macOS host with **Docker Engine 24+** & **Docker Compose v2**
- Minimum **2 vCPU / 4 GiB RAM / 20+ GiB SSD** (no GPU needed — Zero-LLM-Server)

### Step 1 — Clone & Configure Environment

```bash
git clone https://github.com/cnny/tboat.git
cd tboat
cp .env.selfhosted.example .env.selfhosted
```

Edit `.env.selfhosted` and replace all placeholder secrets:

```bash
# Generate strong random secrets (use URL-safe hex for DB/Redis passwords)
openssl rand -hex 32   # -> COOKIE_SECRET (>= 32 chars required in production)
openssl rand -hex 16   # -> POSTGRES_PASSWORD
openssl rand -hex 16   # -> REDIS_PASSWORD
```

Key settings in `.env.selfhosted`:
- `PUBLIC_SERVER_URL`: External URL users & Desktop clients will reach (e.g. `https://tboat.your-company.com`; subpath reverse proxies like `https://intranet.corp.com/tboat` are also supported).
- `TRUST_PROXY`: Set to `1` when behind Nginx / Caddy / Traefik on the same host (never set unbounded `true` on public internet).
- `TBOAT_BIND_HOST`: Set to `127.0.0.1` when terminating TLS via a reverse proxy on the same machine, or `0.0.0.0` for LAN direct access.
- `TBOAT_UPDATE_CHECK_ENABLED`: Set to `false` in air-gapped intranets.

### Step 2 — Launch the Stack

**Option A — Build & Start with `compose.selfhosted.yml` (Recommended):**

```bash
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

**Option B — Use the Pre-Built Multi-Arch GHCR Image (`linux/amd64` & `linux/arm64`):**

```bash
# Override the image in .env.selfhosted or pull directly:
docker pull ghcr.io/cnny/tboat-server:latest
TBOAT_SERVER_IMAGE=ghcr.io/cnny/tboat-server:latest \
  docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --no-build
```

### Step 3 — Complete First-Admin Initialization

1. Inspect startup logs to retrieve the one-time **24-hour `setupToken`** (protected against concurrent takeover):
   ```bash
   docker compose -f compose.selfhosted.yml logs -f tboat-server
   ```
2. Open `${PUBLIC_SERVER_URL}/admin/#/setup` in your browser, enter the `setupToken`, company name, and first Owner administrator account.
   - If the token expires before setup completes, generate a fresh one:
     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```
   - For automated headless provisioning on a fresh database, you can alternatively set `TBOAT_INITIAL_ADMIN_EMAIL` and `TBOAT_INITIAL_ADMIN_PASSWORD` in `.env.selfhosted`.
3. Verify health:
   ```bash
   curl -fsS http://127.0.0.1:3100/api/v1/health
   ```

<details>
<summary><strong>Step 4 — Reverse Proxy & HTTPS (Caddy / Nginx Example)</strong></summary>

Make sure response buffering is disabled so SSE (`/api/v1/sessions/:id/stream`) and Streamable HTTP (`/mcp`) stream immediately:

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

</details>

<details>
<summary><strong>Step 5 — Upgrading & Backing Up Self-Hosted Deployments</strong></summary>

Schema migrations run idempotently on startup (`ensureSchema`), supporting direct upgrades across minor versions:

```bash
# 1. Always back up PostgreSQL before upgrading
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. Pull latest release & restart
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</details>

---

## Architecture Overview

```mermaid
flowchart LR
  subgraph LocalA["Developer A Machine (Single-Owner Personal Node)"]
    DesktopA["TBoat Desktop Workbench"]
    ConnA["Embedded Connector + Local CLI (Codex / Claude / agy / ...)"]
    RepoA["Local Git Repo + Worktrees"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["Developer B Machine (Single-Owner Personal Node)"]
    DesktopB["TBoat Desktop Workbench"]
    ConnB["Embedded Connector + Local CLI"]
    RepoB["Local Git Repo + Worktrees"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["TBoat Control Plane (Zero-LLM-Server)"]
    API["Fastify 5 REST + SSE + WebSocket + Admin SPA"]
    MCP["Streamable HTTP /mcp (Progressive Disclosure)"]
    Search["Deterministic 384d Hybrid Search + Secret Scanner"]
    PG[("PostgreSQL 17 + pgvector")]
    Redis[("Redis 7 (Pub/Sub + Presence)")]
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

## Local Development Quickstart

### Prerequisites
- Node.js `>= 22`
- Docker (for local PostgreSQL 17 + Redis 7 via `compose.yml`)
- At least one local coding CLI installed & signed in (e.g. `codex`, `claude`, `agy`)

```bash
# 1. Start backing databases & build all workspaces
cp .env.example .env
npm run db:up
npm install
npm run build

# 2. Terminal 1 — Start control plane (http://localhost:3100, Admin at /admin/)
npm run dev:server

# 3. Terminal 2 — Start Electron Desktop workbench
npm run start:desktop
```

<details>
<summary><strong>Optional: Standalone Headless / Remote CLI Connector & Verification Commands</strong></summary>

#### Standalone Headless / Remote CLI Connector

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

#### Verification Commands

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

</details>

---

## Monorepo Layout & Open-Core Model

TBoat uses a strict **one-way Open-Core 2-Repo** architecture:
- **This Public OSS Repo (`cnny/tboat`)**: 100% open-source single-company server (`@tboat/server`), Desktop app (`@tboat/desktop`), Admin SPA (`@tboat/admin`), CLI Connector (`@tboat/connector`), protocol (`@tboat/protocol`), and design system (`@tboat/design-system`).
- **Separate Private Cloud Wrapper (`tboat-cloud`)**: Consumes `@tboat/server` and `@tboat/protocol` strictly downstream via neutral Open-Core extension hooks (`TenantResolver`, `QuotaGuard`, `PublicBaseUrlResolver`, `CookieScopeResolver`, `OriginPolicy`, `TenantDbRunner`) to operate the hosted multi-tenant cloud at [www.tboat.work](https://www.tboat.work).

| Directory | Package | License (SPDX) | Responsibility |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | Zod schemas, URL normalization, capability feature gating, update manifest, workflow state machine |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | Design tokens, skins, typography, surfaces, iconography |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | Local personal-node daemon & CLI bridging local coding agents & MCP |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Zero-LLM-Server control plane, REST/WS/SSE APIs, `/mcp` gateway, Open-Core library exports |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | Team governance, member approval/invites, skill review & usage Admin SPA (`/admin/`) |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | Cross-platform Electron workbench with offline resilience & embedded connector |

---

## Community, Governance & License

- **Official Website**: [https://www.tboat.work](https://www.tboat.work)
- **Hosted Cloud Console**: [https://console.tboat.work](https://console.tboat.work)
- **GitHub Releases**: [https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **Contributing**: [CONTRIBUTING.md](./CONTRIBUTING.md) · **CLA**: [CLA.md](./CLA.md)
- **Security Policy**: [SECURITY.md](./SECURITY.md) (`security@tboat.work`)
- **Code of Conduct**: [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **Changelog**: [CHANGELOG.md](./CHANGELOG.md)
- **Licenses**: [LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

Self-hosting TBoat for individuals, teams, and enterprises is free under these open-source licenses. If you modify `AGPL-3.0-only` components and make them available over a network, you must provide corresponding source code under `AGPL-3.0-only`.
