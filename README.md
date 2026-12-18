# TBoat — Open-Source Zero-LLM-Server AI Engineering Workbench

<p align="center">
  <strong>Let your team's local AI coding agents build side by side — without uploading source code or sharing LLM API keys.</strong>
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
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://www.tboat.work">Official Website</a> ·
  <a href="https://console.tboat.work">Create Free Cloud Team</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">Download Desktop App</a> ·
  <a href="#self-hosted-deployment-guide">Self-Hosted Deployment</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a> ·
  <a href="./SECURITY.md">Security</a>
</p>

---

## What Is TBoat?

**TBoat** is an open-source, **Zero-LLM-Server** and **BYOS (Bring Your Own Subscription)** AI engineering workbench built for solo developers and engineering teams.

Modern teams use local coding agents like **Codex, Claude Code, Antigravity (`agy`), Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**, and **ACP**-compatible agents—but each developer's context stays trapped in isolated local windows. Centralizing LLM keys in the cloud creates compliance, cost, and source-code leakage risks.

**TBoat solves both problems at once:**
- **Zero-LLM-Server & Strict Local Execution**: Every LLM prompt, file edit, git diff, terminal command, and browser preview runs **strictly on the developer's own machine** under their own CLI subscription. The TBoat server holds **zero LLM API keys** and never receives your source repository.
- **Requirement-Driven Parallel Collaboration**: Every requirement automatically owns a pinned **Requirement Group Chat** (`distributed_local`), a multi-stage parallel workflow board (Product → Frontend / Backend in parallel → QA), interactive per-recipient handoff cards, and private local AI triage.
- **Shared Team Memory & Signed Skill Bundles**: Turn verified engineering decisions and recurring test/release playbooks into versioned **4-layer team memory** (deterministic bilingual CJK + Latin 384d hybrid search + secret scanner) and cryptographically signed **Skill Bundles**, retrieved on demand via Streamable HTTP **`/mcp`** (Progressive Disclosure).
- **Offline-Resilient Desktop**: If your enterprise server goes down or your laptop loses connectivity, TBoat Desktop degrades cleanly to local mode—omitting unreachable enterprise MCP endpoints without logging you out or wiping local workspaces, so local AI coding never stops.
- **Capability-Driven Multi-Version Compatibility**: Desktop clients always upgrade freely to the latest version and dynamically gate server-dependent features using `/api/v1/server-info` capabilities—letting older self-hosted servers keep getting pure-client improvements immediately.

---

## Two Ways to Run TBoat

Both options run the exact same **Zero-LLM-Server** core engine and connect with the same open-source **TBoat Desktop** app:

| Deployment Model | Best For | Entry Point |
|---|---|---|
| **TBoat Hosted Cloud** | Teams that want an instant HTTPS workspace (`https://<company>.tboat.work`) with zero ops | Create a team at **[console.tboat.work](https://console.tboat.work)** · Learn more at **[www.tboat.work](https://www.tboat.work)** |
| **Self-Hosted Open-Source (Docker)** | Enterprises & solo builders hosting inside their own VPC, NAS, or intranet | Pull `ghcr.io/cnny/tboat-server:latest` or deploy [`compose.selfhosted.yml`](./compose.selfhosted.yml) |

---

## Desktop App Installation (macOS, Windows, Linux)

Download the latest pre-built **TBoat Desktop** installer from **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)** (also linked on **[www.tboat.work](https://www.tboat.work)**):

| Platform | Artifact | Installation Steps |
|---|---|---|
| **macOS (Apple Silicon `arm64`)** | `TBoat-<version>-mac-arm64.dmg` (or `.zip`) | Open the `.dmg`, drag **TBoat.app** into **Applications**, and launch.<br>*(Note: while releases are unsigned, if macOS Gatekeeper warns on first launch, run `xattr -cr /Applications/TBoat.app` or Right-Click → Open once.)* |
| **Windows (`x64`)** | `TBoat-<version>-win-x64.exe` | Run the NSIS installer and follow the setup wizard. |
| **Linux (`x64`)** | `TBoat-<version>-linux-x64.AppImage` | Run `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage`. |

### Verify Checksums (Optional)

Every release ships with `SHA256SUMS.txt`:

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

### Connecting TBoat Desktop After Launch

Open **TBoat Desktop** → click **Connect Workspace** and choose one of two built-in tabs:
1. **TBoat Cloud (`*.tboat.work`)**:
   - Already have a cloud workspace? Enter your short **Company Code** (e.g. `acme` → `https://acme.tboat.work`) and sign in.
   - New team? Click **Create Cloud Workspace** to open **[console.tboat.work](https://console.tboat.work)**; once provisioned, click **Open in TBoat Desktop** (`tboat://connect?...`) to jump straight back with your workspace and owner email pre-filled.
2. **Self-Hosted**:
   - Enter your self-hosted server URL (e.g. `https://tboat.your-company.com` or `http://10.0.0.5:3100`), then sign in, register (subject to your admin's approval/invite policy), or initialize the first admin.

> **Offline & Update Hygiene**: TBoat Desktop checks `https://updates.tboat.work/manifest.json` via a pure static `GET` request with zero telemetry. You can disable update checks in **Settings → System** (or set `TBOAT_UPDATE_CHECK_ENABLED=false` on self-hosted servers). White-label OSS builds can also hide the Cloud tab entirely by setting `TBOAT_CLOUD_BASE_DOMAIN=""`.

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
- `PUBLIC_SERVER_URL`: External URL users & Desktop clients will reach (e.g. `https://tboat.your-company.com`, subpath reverse proxies like `https://intranet.corp.com/tboat` are also supported).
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

### Step 4 — Reverse Proxy & HTTPS (Caddy / Nginx Example)

Make sure response buffering is disabled so SSE (`/api/v1/sessions/:id/stream`) and Streamable HTTP (`/mcp`) stream immediately:

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

### Step 5 — Upgrading & Backing Up Self-Hosted Deployments

Schema migrations run idempotently on startup (`ensureSchema`), supporting direct upgrades across minor versions:

```bash
# 1. Always back up PostgreSQL before upgrading
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. Pull latest release & restart
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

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

### Optional: Standalone Headless / Remote CLI Connector

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

### Verification Commands

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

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
