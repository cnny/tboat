# Contributing to TBoat

Thank you for your interest in contributing to **TBoat**! We welcome bug reports, documentation improvements, tests, and code contributions from individuals and teams worldwide.

Before submitting a pull request, please review our [Code of Conduct](./CODE_OF_CONDUCT.md), [Security Policy](./SECURITY.md), and [Contributor License Agreement (CLA)](./CLA.md).

---

## 1. Architecture & Licensing Model (Option A)

TBoat is a **Zero-LLM-Server**, **BYOS (Bring Your Own Subscription)** collaborative engineering workbench following a strict **Open-Core 2-Repository** model:

- This public repository (`TBoat`) is **100% pure open source**. It must NEVER contain a private `cloud/` directory or any reverse imports/references to private cloud code inside `apps/` or `packages/`.
- Per-package licensing (**Option A** — see [LICENSE](./LICENSE)):

| Package / Directory | Package Name | License (SPDX) |
| --- | --- | --- |
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** |

All root deployment manifests, Dockerfiles, scripts, and documentation are licensed under `AGPL-3.0-only` unless explicitly stated otherwise.

---

## 2. Development Prerequisites

- **Node.js**: `>= 22.0.0` (matches `"engines.node"` in `package.json`)
- **Docker** (with Docker Compose v2): required for local PostgreSQL 17 (`pgvector/pgvector:pg17`) and Redis 7 (`redis:7-alpine`) backing services
- **Local AI Coding CLI** *(optional, for end-to-end Desktop / Connector sessions)*: `codex` or `agy` signed in under your personal subscription

---

## 3. Local Setup & Verification Commands

### Bootstrap Backing Services & Dependencies

```bash
# 1. Copy local development environment template
cp .env.example .env

# 2. Start PostgreSQL 17 (pgvector) and Redis 7
npm run db:up

# 3. Install dependencies and build all workspaces
npm install
npm run build
```

### Run Development Processes

```bash
# Control plane (default http://localhost:3100, serves Admin SPA at /admin/)
npm run dev:server

# Admin SPA standalone Vite dev server (default http://localhost:5175/admin/)
npm run dev:admin

# Electron Desktop workbench with embedded personal connector
npm run start:desktop
```

### Verification & Test Suite

Run these checks locally before opening or updating a pull request:

```bash
# 1. Verify Open-Core purity, Option A license metadata, and Docker artifacts
npm run check:oss

# 2. Build all workspaces (generates workspace .d.ts declarations)
npm run build

# 3. Typecheck every workspace (protocol, server, connector, desktop, admin)
npm run typecheck

# 4. Run unit and integration test suites
npm run test --workspace=@tboat/protocol
npm run test:connector
npm run test:desktop
npm run test:server

# Or run the combined root test script (server + connector + desktop)
npm test
```

> **Note**: `npm run test:server` requires PostgreSQL (`pgvector/pgvector:pg17`) and Redis (`redis:7-alpine`) running locally via `npm run db:up` (default `DATABASE_URL=postgres://tboat:tboat@127.0.0.1:5432/tboat` and `REDIS_URL=redis://127.0.0.1:6379`).

---

## 4. Coding Conventions & Invariants

1. **Zero-LLM-Server Invariant**: NEVER add LLM provider SDKs, shared API keys, or prompt-proxying endpoints to `apps/server` or `apps/admin`. All model execution runs exclusively on the user's own local machine through `@tboat/connector` / `@tboat/desktop`.
2. **Open-Core Boundary Hygiene**: Keep `apps/` and `packages/` strictly self-contained and pure OSS. Always pass `npm run check:oss`.
3. **Shared Contracts First**: Put shared Zod schemas, workflow state machines, URL normalization, Skill Bundle utilities, and TypeScript types in `packages/protocol` (`@tboat/protocol`) using strict ESM (`"type": "module"`, `.js` extensions on relative imports).
4. **Design System Discipline**: UI changes in `apps/desktop` and `apps/admin` should consume semantic tokens from `packages/design-system` (`@tboat/design-system`) rather than hardcoding raw colors or pixel overrides.
5. **Security & Privacy Hygiene**:
   - Preserve fail-closed PostgreSQL Row-Level Security (RLS) on all tenant-scoped tables.
   - Never commit `.env`, `.env.local`, `.env.selfhosted`, personal machine paths, real credentials, or API tokens.
   - Ensure new Skill Bundle / team memory ingress paths run through the built-in L0 secret scanner.

---

## 5. Pull Request Workflow

1. **Fork & Branch**: Fork the repository and create a focused branch from `main` (e.g., `fix/skill-bundle-hash` or `feat/connector-retry`).
2. **Keep Changes Scoped**: Keep each PR focused on a single logical change; include unit/integration tests and update docs or `CHANGELOG.md` (`[Unreleased]`) where relevant.
3. **Run Local Checks**: Verify `npm run check:oss`, `npm run build`, `npm run typecheck`, and `npm test` all pass cleanly.
4. **Open a Pull Request**: Fill out `.github/PULL_REQUEST_TEMPLATE.md` with clear context and verification details.
5. **Sign the CLA**: Complete the automated CLA check on your PR (see below).
6. **CI & Review**: Ensure all GitHub Actions CI jobs (`lint-build-unit`, `server-integration`, `docker-oss`) pass and address review feedback.

---

## 6. Contributor License Agreement (CLA)

All contributors must sign the [TBoat Contributor License Agreement](./CLA.md) before a pull request can be merged. Signing is handled automatically via **CLA Assistant** directly on your first GitHub pull request.

### Why does TBoat require a CLA?

TBoat uses **Option A licensing** (`AGPL-3.0-only` for `apps/server`, `apps/admin`, and `apps/desktop`, and `Apache-2.0` for `packages/protocol`, `packages/design-system`, and `apps/connector`) within an **Open-Core** model:

- The open-source repository remains freely available for self-hosting and modification under `AGPL-3.0-only` and `Apache-2.0`.
- TBoat maintainers also operate a separate commercial hosted cloud offering (`tboat.work`) and may offer commercial enterprise licenses built on the shared core engine.
- Under `AGPL-3.0-only`, incorporating external contributions into both the open-source distribution and a commercially licensed / hosted edition requires an explicit copyright and patent license grant from contributors.

The CLA **does not transfer your copyright**—you retain full ownership of your code and are free to reuse your contributions anywhere else. It simply grants the TBoat project the necessary rights to distribute your contribution across both the open-source and hosted/commercial distributions while protecting all users with a clear patent grant.

---

## 7. Getting Help

- **Bugs & Feature Requests**: Use the structured [GitHub Issue Templates](./.github/ISSUE_TEMPLATE).
- **Security Vulnerabilities**: Follow [SECURITY.md](./SECURITY.md) (`security@tboat.work` or GitHub Private Vulnerability Reporting).
- **Community Conduct**: Follow [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) (`conduct@tboat.work`).
