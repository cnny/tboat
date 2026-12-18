# Security Policy

Security is foundational to TBoat's **Zero-LLM-Server** and **BYOS (Bring Your Own Subscription)** architecture. We appreciate responsible vulnerability disclosures from security researchers, operators, and community members.

---

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | :white_check_mark: Supported |
| `< 0.1.0` | :x: Unsupported |

---

## Reporting a Vulnerability

**Please do NOT report security vulnerabilities via public GitHub Issues, Discussions, or Pull Requests.**

Report vulnerabilities privately through either of these channels:

1. **GitHub Private Vulnerability Reporting (Preferred)**: Use the **Security -> Advisories -> Report a vulnerability** button in this repository.
2. **Email**: Send an encrypted or detailed report to **security@tboat.work**.

### What to Include

- Affected component (`@tboat/server`, `@tboat/desktop`, `@tboat/connector`, `@tboat/admin`, `@tboat/protocol`, or Docker/Compose deployment) and version/commit SHA.
- Clear reproduction steps, proof of concept, or failing test case.
- Potential impact (e.g., cross-tenant data access, authentication bypass, arbitrary code execution via Skill Bundles, secret leakage).
- Any suggested remediation or mitigation, if known.

### Response Timeline

- **Acknowledgement**: Within **48 hours** of receipt.
- **Initial Triage & Severity Assessment**: Within **5 business days**.
- **Coordinated Disclosure**: We will work with you to validate a fix, prepare a security release and advisory (with credit to you unless you prefer anonymity), and set a responsible public disclosure date.

---

## Zero-LLM-Server / BYOS Threat Model Summary

TBoat is explicitly architected to minimize server-side blast radius:

1. **Zero LLM Keys & Zero Prompt Proxy on the Server**:
   - The control plane (`apps/server`) holds **zero LLM API keys** and never proxies source code or prompts to third-party LLM APIs.
   - Embeddings (`384d` bilingual CJK+Latin hashing) and hybrid lexical/semantic retrieval execute deterministically in-process without external model calls.
2. **Strict Single-Owner Personal Node Boundary**:
   - Each developer's Desktop workbench (`apps/desktop`) and embedded connector (`@tboat/connector`) run strictly under that individual user's local OS account and personal CLI subscription (`codex` / `agy`).
   - Personal nodes and subscriptions are never shared across users.
3. **Authentication, Session & Tenant Isolation**:
   - In production (`NODE_ENV=production`), `apps/server` refuses to start with the default or a short (`< 32` characters) `COOKIE_SECRET`.
   - Session cookies are `HttpOnly`, host-scoped, and automatically enable `Secure` when `PUBLIC_SERVER_URL` uses `https://`.
   - First-admin bootstrap uses an expiring one-time `setupToken` guarded by a PostgreSQL advisory lock (`pg_advisory_xact_lock`) to prevent first-admin takeover races.
   - Deactivating or removing a member immediately invalidates active sessions (`tbs_*`), node tokens (`tbn_*`), scoped MCP tokens (`tbm_*`), and WebSocket connections.
   - All tenant-scoped PostgreSQL tables support fail-closed Row-Level Security (RLS) scoped by `app.current_team_id`.
4. **Skill Bundle Integrity & Script Governance**:
   - Multi-file Skill Bundles support deterministic SHA-256 `bundleHash` verification, **Ed25519 manifest signing** and client-side verification, executable/script detection, and per-team/department/node **Docs-Only** filtering policies.
5. **Opt-Out Static Release Update Check (Zero Telemetry)**:
   - Update checks perform a pure static `GET` request to `https://updates.tboat.work/manifest.json` with zero user, team, or company telemetry identifiers, and can be disabled entirely via `TBOAT_UPDATE_CHECK_ENABLED=false` for air-gapped deployments.

---

## Built-In Secret Scanning & Operational Hygiene

### L0 Secret Scanner (`scanKnowledgeSecrets`)

TBoat includes a built-in deterministic **L0 Secret Scanner** covering shared team knowledge, memories, and multi-file Skill Bundles:

- Scans for API keys, cloud credentials, bearer tokens, private key blocks, database connection strings with credentials, prompt-injection patterns, and Trojan Source hidden Unicode characters.
- For Skill Bundle scripts and structured code files (`.sh`, `.py`, `.ts`, `.json`, `.yaml`, etc.), TBoat enforces strict script-mode scanning with zero Markdown exemptions and rejects unsafe submissions with `422 secret_scan_failed` including exact file path and line diagnostics.

### Operator & Contributor Checklist

- **Self-Hosted Operators**:
  - Always replace placeholder values for `COOKIE_SECRET` (`>= 32` chars, e.g. `openssl rand -hex 32`), `POSTGRES_PASSWORD`, and `REDIS_PASSWORD` in `.env.selfhosted` before deploying.
  - Terminate TLS behind a trusted reverse proxy (Caddy, Nginx, Traefik), bind the server container to `127.0.0.1` (`TBOAT_BIND_HOST=127.0.0.1`), and configure an explicit `TRUST_PROXY` hop count or CIDR (never unbounded `true` on the public internet).
  - Never expose PostgreSQL or Redis directly to the public internet.
- **Contributors**:
  - Never commit `.env`, `.env.local`, `.env.selfhosted`, private keys, signing certificates, or real tokens into git history or issue reports.
  - Redact secrets and tokens from logs and screenshots before attaching them to bug reports.
