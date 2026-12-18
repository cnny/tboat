# Changelog

All notable changes to **TBoat** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-12-18

### Fixed

- **Desktop Multi-Tenant Compatibility Check**: Recognize `multi_tenant` capability on TBoat Cloud (`mode: "multi_tenant"`) servers in `evaluateServerCompatibility()` instead of requiring `single_company_bootstrap`, eliminating false-positive "older protocol (v2)" warning banners when connecting to `*.tboat.work` workspaces.

### Added

- **Move Requirements Between Sprints**: Added sprint reassignment controls in the desktop Requirement Board and Sidebar alongside matching `tboat-board` / `tboat-workbench` MCP tool guidance and 12-locale i18n updates.

## [0.1.0] - 2026-12-18

Initial open-source release of **TBoat**, the Zero-LLM-Server, BYOS (Bring Your Own Subscription) collaborative engineering workbench.

### Added

- **Core Monorepo Packages (Option A Licensing)**:
  - `@tboat/protocol` (`Apache-2.0`): Shared Zod contracts, requirement workflow state machine (`requirement-flow.ts`), URL normalization, multi-file Skill Bundle canonical hashing/validation, capability discovery, and update manifest schemas (`UpdateManifestSchema`).
  - `@tboat/design-system` (`Apache-2.0`): Architectural Workbench v2 visual tokens, multi-skin themes, typography scale, surfaces, prose, and motion rules.
  - `@tboat/connector` (`Apache-2.0`): Single-owner local edge connector CLI/daemon bridging `codex` and `agy` subscriptions, incremental Skill Bundle sync, and scoped MCP execution.
  - `@tboat/server` (`AGPL-3.0-only`): Zero-LLM-Server Fastify 5 + PostgreSQL 17 (`pgvector`) + Redis 7 control plane with REST/SSE/WebSocket fan-out, Streamable HTTP `/mcp` progressive-disclosure gateway, fail-closed PostgreSQL Row-Level Security (RLS) support, and neutral Open-Core extension points.
  - `@tboat/admin` (`AGPL-3.0-only`): Browser-based Admin SPA served at `/admin/` for initial server setup, team/member governance, workflow templates, Skill Bundle review, and usage reporting.
  - `@tboat/desktop` (`AGPL-3.0-only`): Cross-platform Electron workbench with embedded personal connector, isolated Git worktree sessions, pinned requirement group chat, interactive workflow cards, and private local AI mention triage.
- **Requirement-Driven Collaboration & Knowledge Governance**:
  - Emergent parallel multi-stage workflow engine with starter templates (`Full-Stack Feature`, `Bugfix Flow`, `Solo Quick Task`), multi-assignee stages, and solo self-handoffs.
  - Deterministic `384d` bilingual (CJK + Latin) hybrid search and built-in **L0 Secret Scanner** (`scanKnowledgeSecrets`) with strict script-mode protection.
  - Multi-file **Skill Bundles** ("Version = File Bundle") with tenant-scoped content-addressed blob deduplication, embedded sub-skills, cross-skill `requires` dependency validation/cycle detection, Docs-Only filtering policies, and **Ed25519 manifest signing**.
- **Self-Hosted Production Stack & Open-Core Hygiene**:
  - Multi-stage non-root `Dockerfile`, `compose.selfhosted.yml`, `.env.selfhosted.example`, and one-time `setupToken` first-admin bootstrap with `reset-setup-token` CLI.
  - Opt-out zero-telemetry static update check (`https://updates.tboat.work/manifest.json`, disableable via `TBOAT_UPDATE_CHECK_ENABLED=false`).
  - Automated Open-Core boundary and Option A license verifier (`npm run check:oss`).
- **Community Governance & Automation**:
  - `CONTRIBUTING.md`, `CLA.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, GitHub Issue/PR templates, CI workflow (`.github/workflows/ci.yml`), and multi-platform Release workflow (`.github/workflows/release.yml`).
