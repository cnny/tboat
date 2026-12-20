# TBoat — Multi-Agent-KI-Coding-Workbench & Team Agent

<p align="center">
  <strong>Führen Sie 11+ lokale KI-Coding-Agents parallel aus — mit integrierter Team-Kollaboration und einer sich selbst weiterentwickelnden Unternehmens-Wissensdatenbank.</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work"><img src="https://img.shields.io/badge/Website-tboat.work-0f172a.svg" alt="Website" /></a>
  <a href="https://console.tboat.work"><img src="https://img.shields.io/badge/Hosted%20Cloud-console.tboat.work-2563eb.svg" alt="Hosted Cloud" /></a>
  <a href="https://github.com/cnny/tboat/releases/latest"><img src="https://img.shields.io/github/v/release/cnny/tboat?label=Desktop%20Release&color=0d9488" alt="Aktuelle Version" /></a>
  <a href="https://github.com/cnny/tboat/actions/workflows/ci.yml"><img src="https://github.com/cnny/tboat/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg" alt="Lizenz" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg?logo=node.js&logoColor=white" alt="Node.js >= 22" /></a>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./README.zh-TW.md">繁體中文</a> ·
  <a href="./README.ja.md">日本語</a> ·
  <a href="./README.ko.md">한국어</a> ·
  <a href="./README.es.md">Español</a><br />
  <a href="./README.fr.md">Français</a> ·
  <strong>Deutsch</strong> ·
  <a href="./README.pt-BR.md">Português (Brasil)</a> ·
  <a href="./README.ru.md">Русский</a> ·
  <a href="./README.it.md">Italiano</a> ·
  <a href="./README.ar.md">العربية</a>
</p>

<p align="center">
  <a href="https://www.tboat.work">Offizielle Website</a> ·
  <a href="https://console.tboat.work">Kostenloses Cloud-Team erstellen</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">Desktop-App herunterladen</a> ·
  <a href="#self-hosted-deployment-guide">Self-Hosted-Deployment</a> ·
  <a href="./CONTRIBUTING.md">Mitwirken</a> ·
  <a href="./SECURITY.md">Sicherheit</a>
</p>

![TBoat Multi-Agent-KI-Coding-Workbench — parallele engine-übergreifende Subagents in isolierten Git-Worktrees mit Inline-Hunk-Diff-Review](./docs/screenshots/workbench-multi-agent.png)

*Codex koordiniert parallel laufende Claude Code- und Antigravity-Subagents in einem isolierten Git-Worktree — mit automatisch abgerufener Team Memory, Inline-Diff-Review, Git-Änderungen, Terminal und integriertem Browser.*

---

## Was ist TBoat?

**TBoat** ist eine Open-Source-Desktop-**Multi-Agent-KI-Coding-Workbench** (im Geiste von Orca und T3 Code), die von Grund auf als **Team Agent** für Softwareteams entwickelt wurde:

1. **Multi-Agent-KI-Coding-Workbench**: Ein zentraler Desktop-Arbeitsbereich zum Ausführen und Orchestrieren von **11 integrierten lokalen Coding-Agents** (**Codex, Claude Code, Antigravity, Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**) sowie benutzerdefinierten **ACP**-Agents — mit isolierten **Git-Worktrees**, parallelen engine-übergreifenden Subagents, Inline-Hunk-Diff-Review, integriertem Terminal und eingebautem Browser.
2. **Team Agent — Team-Kollaboration & selbstlernende Unternehmens-Wissensdatenbank**: Hebt Multi-Agent-Coding über die Solo-Entwicklung hinaus. Teams koordinieren anforderungsgetriebene parallele Workflows (**Produkt → Frontend & Backend parallel → QA**) in einem angepinnten Anforderungs-Gruppenchat, während Agents verifizierte Geschäftsregeln, Architekturentscheidungen, Stolperfallen und getestete Playbooks automatisch in einen bereichsbezogenen **Team-Memory-Wissensgraphen** sowie wiederverwendbare **Team Skills** verdichten, die nativ über MCP mit den lokalen Coding-Agents jedes Teammitglieds synchronisiert werden.

> **Local-First & Zero-LLM-Server**: Jedes Teammitglied nutzt seine eigenen bestehenden lokalen CLI-Abonnements (BYOS). Prompts, Dateiänderungen, Git-Diffs und API-Schlüssel verbleiben strikt auf dem Rechner der jeweiligen Entwicklerin bzw. des jeweiligen Entwicklers — der TBoat-Server speichert **keinerlei LLM-API-Schlüssel** und legt niemals Ihren Quellcode ab.

---

## Multi-Agent-KI-Coding-Workbench

Nutzen Sie eine fokussierte Desktop-Workbench statt verstreuter Terminal-Tabs und isolierter Chat-Fenster:

- **11 integrierte Coding-Agents + benutzerdefiniertes ACP**: Verbinden Sie **Codex, Claude Code, Antigravity (`agy`), Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder** oder binden Sie beliebige eigene Agents über **ACP** (Agent Client Protocol) ein. Wählen Sie Agent und Modell pro Thread oder wechseln Sie mitten in einer Konversation mit automatischer Kontextübergabe.
- **Engine-übergreifende Subagents & isolierte Git-Worktrees**: Führen Sie mehrere Coding-Agents parallel in getrennten **Git-Worktrees** aus — lassen Sie etwa Codex parallel laufende Claude Code- und Antigravity-Agents für die Umsetzung koordinieren oder bitten Sie einen zweiten Agent in derselben Phase um ein schreibgeschütztes Code-Review.
- **Integriertes Diff-Review, Terminal & Browser**: Prüfen Sie Änderungen Zeile für Zeile im **Inline-Hunk-Git-Diff-Review** (einzelne Hunks stagen oder verwerfen), führen Sie Tests im integrierten Terminal aus, betrachten Sie lokale Apps im eingebauten Browser (DOM-Elemente direkt in den Chat senden), verknüpfen Sie mehrere Repositories mit einer Aufgabe und planen Sie wiederkehrende Agent-Prüfungen.

![TBoat Multi-Agent-Provider — 11 integrierte lokale Coding-Agents plus benutzerdefinierte ACP-Integration](./docs/screenshots/multi-agent-providers.png)

*Bringen Sie Ihre eigenen lokalen Coding-Agents und Abonnements mit — verwalten Sie alle 11 integrierten Provider, benutzerdefinierte ACP-Agents, Live-Nutzungskontingente und mehrere Konten an einem Ort.*

---

## Team Agent: Parallele Engineering-Kollaboration

Die meisten KI-Coding-Tools enden auf dem Laptop einzelner Entwickler. TBoat verbindet die lokalen Agents Ihres Teams rund um gemeinsame Engineering-Anforderungen, ohne Quellcode oder Modellschlüssel zu zentralisieren:

- **Anforderungsgetriebene parallele Workflows**: Zerlegen Sie eine Anforderung in parallele Phasen (**Produktdesign → Frontend & Backend parallel → QA & Abnahme**) mit Sprint-Planung, Prioritäten, Fälligkeitsdaten und Live-Board-Transparenz darüber, wer gerade entwickelt und wer wartet.
- **Angepinnter Anforderungs-Gruppenchat & `@TBoat Assistant`**: Jede Anforderung besitzt einen persistenten Gruppenchat (`distributed_local`), in dem Teammitglieder und `@TBoat Assistant` Umfang, API-Feldnamen und Akzeptanzkriterien abstimmen, während Entwickler lokal in ihren jeweiligen Phasensitzungen implementieren.
- **Interaktive phasenübergreifende Übergaben & Vertragsänderungs-Warnungen**: Agents halten Phasennotizen aktuell und erstellen strukturierte Übergaben für die QA. Ändert sich ein API-Vertrag oder ein Akzeptanzkriterium, benachrichtigt TBoat gezielt nur die betroffenen Phasen und verfolgt Bestätigungen direkt im Chat.
- **Privates lokales KI-Triage**: Fragen Sie Ihren lokalen Agent, wie sich eine Nachricht aus dem Team oder eine Anforderungsänderung auf Ihre Codebasis auswirkt — nur Sie sehen die Analyse, bevor Sie entscheiden, wie Sie antworten.

![TBoat Team-Kollaboration — Anforderungs-Pipeline mit parallelen Phasen, angepinntem Anforderungs-Gruppenchat und interaktiver Phasenübergabe-Karte](./docs/screenshots/team-requirements-chat.png)

*Eine Anforderung, parallel umgesetzt — Produkt, Frontend, Backend und QA verfolgen ihre Phasen entlang einer Sprint-Pipeline und arbeiten im angepinnten Gruppenchat mit `@TBoat Assistant` und phasenübergreifenden Übergaben zusammen.*

---

## Selbstlernende Unternehmens-Wissensdatenbank

Verwandeln Sie tägliche Engineering-Arbeit in dauerhaftes Teamwissen, das sich über Sprints und Teammitglieder hinweg automatisch verdichtet.

### Team-Memory-Wissensgraph

- **Automatisch aus realer Arbeit destilliert**: Während Teammitglieder Features umsetzen, Integrationsprobleme lösen und die QA abschließen, erfassen und aktualisieren Agents verifizierte Geschäftsregeln, Architekturentscheidungen und Fallstricke automatisch im gemeinsamen Gedächtnis — inklusive vollständiger Versionshistorie, Autoren-Nachweis, Widerspruchskennzeichnung sowie Admin-Sperre und Wiederherstellung.
- **4-stufige Berechtigungsebenen**: **Persönliche** Erinnerungen verbleiben strikt auf Ihrem Gerät; die Ebenen **Projekt**, **Abteilung** und **Unternehmen** werden entsprechend dem Zugriffsbereich jedes Mitglieds geteilt, sodass Agents ausschließlich Informationen abrufen, die die jeweilige Person sehen darf.
- **Zweisprachige Hybridsuche & Secret Scanner**: Integrierte deterministische zweisprachige (CJK + Lateinisch) 384d-Hybridsuche (`pgvector`) mit automatischem Secret Scanner, der sensible Zugangsdaten blockiert, bevor sie in das geteilte Gedächtnis gelangen.

![TBoat Unternehmens-Wissensdatenbank — Interaktiver Team-Memory-Wissensgraph über Unternehmens-, Abteilungs- und Projektebene](./docs/screenshots/enterprise-knowledge-graph.png)

*Erkunden und steuern Sie den lebenden Team-Memory-Wissensgraphen Ihrer Organisation über Unternehmens-, Abteilungs- und Projektebenen hinweg — mit Domänen-Tags, verknüpften Clustern und lückenloser Versionshistorie.*

### Wiederverwendbare Team Skills (MCP Progressive Disclosure)

- **Von getesteten Schritten zu veröffentlichten Playbooks**: Agents verwandeln wiederholbare Regressionstests, Release-Checklisten und verifizierte Workflows in versionierte, kryptografisch signierte **Skill Bundles**, die den Review- und Freigaberichtlinien Ihres Teams unterliegen.
- **Drift-sensitiv & nativ über MCP synchronisiert**: Skills verweisen auf die Team Memories, auf denen sie aufbauen — und weisen Ihr Team auf eine Überprüfung hin, sobald sich eine zugrunde liegende Regel ändert oder abläuft — und werden bei Bedarf über Streamable HTTP **`/mcp`** (Progressive Disclosure) direkt an die lokalen Coding-Agents jedes Teammitglieds ausgeliefert.

![TBoat Team-Skills-Bibliothek — Von Agents destillierte wiederverwendbare Team Skills mit Ziel-Engines, Nutzungsverfolgung und verknüpften Team Memories](./docs/screenshots/team-skills-library.png)

*Einmal freigeben, überall wiederverwenden — von Agents destillierte Team Skills erfassen Nutzungsergebnisse, verknüpfen sich mit Team Memories, bündeln prüfbare signierte Pakete und synchronisieren sich nativ über MCP.*

---

## Local-First- & Zero-LLM-Server-Sicherheit

Die Kollaborations- und Wissensebene von TBoat ist architektonisch so ausgelegt, dass sie strikt außerhalb Ihres Quellcodes und Ihres LLM-Abrechnungspfads bleibt:

| Prinzip | So arbeitet TBoat |
|---|---|
| **Zero-LLM-Server & BYOS** | Jeder LLM-Prompt, jede Dateiänderung, jeder Git-Diff, jeder Terminalbefehl und jede Browser-Vorschau läuft **strikt auf dem eigenen Rechner der Entwickler** unter deren bestehendem CLI-Abonnement. Der TBoat-Server speichert **null LLM-API-Schlüssel** und erhält niemals Ihr Quellcode-Repository. |
| **Offline-fähiger Desktop-Client** | Fällt Ihr Server aus oder geht Ihr Laptop offline, wechselt TBoat Desktop sauber in den lokalen Modus — nicht erreichbare Unternehmens-MCP-Endpunkte werden übersprungen, ohne Sie abzumelden oder lokale Workspaces zu löschen, und nach Wiederherstellung erfolgt automatisch ein Reconnect. |
| **Fähigkeitsgesteuerte Kompatibilität** | Desktop-Clients lassen sich jederzeit frei aktualisieren und schalten serverabhängige Funktionen dynamisch über die Capabilities von `/api/v1/server-info` frei, sodass ältere Self-Hosted-Server sofort von clientseitigen Verbesserungen profitieren. |
| **Update-Prüfung ohne Telemetrie** | Optionale statische `GET https://updates.tboat.work/manifest.json`-Abfragen senden keinerlei Telemetrie. Deaktivieren Sie Update-Prüfungen unter **Settings → System** oder setzen Sie `TBOAT_UPDATE_CHECK_ENABLED=false` für abgeschottete Intranets (und `TBOAT_CLOUD_BASE_DOMAIN=""` für White-Label-Builds). |

---

## Zwei Wege, TBoat zu betreiben

Beide Varianten nutzen exakt dieselbe Open-Source-Core-Engine und verbinden sich mit derselben **TBoat Desktop**-App:

| Deployment-Modell | Ideal für | Einstiegspunkt |
|---|---|---|
| **TBoat Hosted Cloud** | Teams, die einen sofort einsatzbereiten HTTPS-Workspace (`https://<company>.tboat.work`) ohne Betriebsaufwand wünschen | Team erstellen unter **[console.tboat.work](https://console.tboat.work)** · Mehr erfahren auf **[www.tboat.work](https://www.tboat.work)** |
| **Self-Hosted Open Source (Docker)** | Unternehmen & Einzelentwickler mit Betrieb in der eigenen VPC, auf einem NAS oder im Intranet | `ghcr.io/cnny/tboat-server:latest` abrufen oder [`compose.selfhosted.yml`](./compose.selfhosted.yml) deployen |

---

## Installation der Desktop-App

Laden Sie das aktuelle vorkompilierte **TBoat Desktop**-Installationspaket für macOS, Windows oder Linux über **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)** herunter (auch verlinkt auf **[www.tboat.work](https://www.tboat.work)**):

| Plattform | Artefakt | Installationsschritte |
|---|---|---|
| **macOS (Apple Silicon `arm64`)** | `TBoat-<version>-mac-arm64.dmg` (oder `.zip`) | Öffnen Sie die `.dmg`-Datei, ziehen Sie **TBoat.app** in **Programme** und starten Sie die App.<br>*(Hinweis: Solange Releases unsigniert sind, führen Sie bei einer macOS-Gatekeeper-Warnung beim ersten Start einmalig `xattr -cr /Applications/TBoat.app` aus oder wählen Sie Rechtsklick → Öffnen.)* |
| **Windows (`x64`)** | `TBoat-<version>-win-x64.exe` | Starten Sie das NSIS-Installationsprogramm und folgen Sie dem Assistenten. |
| **Linux (`x64`)** | `TBoat-<version>-x86_64.AppImage` *(v0.1.1: `*-linux-x86_64.AppImage`)* | Führen Sie `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage` aus. |

### TBoat Desktop nach dem Start verbinden

Öffnen Sie **TBoat Desktop** → klicken Sie auf **Connect Workspace** und wählen Sie einen der beiden integrierten Tabs:
1. **TBoat Cloud (`*.tboat.work`)**:
   - Sie haben bereits einen Cloud-Workspace? Geben Sie Ihren kurzen **Company Code** ein (z. B. `acme` → `https://acme.tboat.work`) und melden Sie sich an.
   - Neues Team? Klicken Sie auf **Create Cloud Workspace**, um **[console.tboat.work](https://console.tboat.work)** zu öffnen; nach der Bereitstellung klicken Sie auf **Open in TBoat Desktop** (`tboat://connect?...`), um direkt mit vorausgefülltem Workspace und Owner-E-Mail zurückzukehren.
2. **Self-Hosted**:
   - Geben Sie die URL Ihres Self-Hosted-Servers ein (z. B. `https://tboat.your-company.com` oder `http://10.0.0.5:3100`) und melden Sie sich an, registrieren Sie sich (gemäß Freigabe-/Einladungsrichtlinie Ihres Admins) oder initialisieren Sie den ersten Administrator.

<details>
<summary><strong>Release-Prüfsummen verifizieren (optional)</strong></summary>

Jedes Release enthält eine `SHA256SUMS.txt`:

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

</details>

---

<a id="self-hosted-deployment-guide"></a>
## Anleitung zum Self-Hosted-Deployment

Stellen Sie die vollständige Single-Company-TBoat-Control-Plane (`@tboat/server` + vorkompilierte Admin SPA + PostgreSQL 17 mit `pgvector` + Redis 7) in wenigen Minuten bereit.

### Voraussetzungen
- Linux- / macOS-Host mit **Docker Engine 24+** & **Docker Compose v2**
- Mindestens **2 vCPU / 4 GiB RAM / 20+ GiB SSD** (keine GPU erforderlich — Zero-LLM-Server)

### Schritt 1 — Repository klonen & Umgebung konfigurieren

```bash
git clone https://github.com/cnny/tboat.git
cd tboat
cp .env.selfhosted.example .env.selfhosted
```

Bearbeiten Sie `.env.selfhosted` und ersetzen Sie alle Platzhalter-Secrets:

```bash
# Starke Zufalls-Secrets erzeugen (URL-sicheres Hex für DB-/Redis-Passwörter verwenden)
openssl rand -hex 32   # -> COOKIE_SECRET (in Produktion >= 32 Zeichen erforderlich)
openssl rand -hex 16   # -> POSTGRES_PASSWORD
openssl rand -hex 16   # -> REDIS_PASSWORD
```

Wichtige Einstellungen in `.env.selfhosted`:
- `PUBLIC_SERVER_URL`: Externe URL, über die Benutzer und Desktop-Clients den Server erreichen (z. B. `https://tboat.your-company.com`; Subpfad-Reverse-Proxys wie `https://intranet.corp.com/tboat` werden ebenfalls unterstützt).
- `TRUST_PROXY`: Auf `1` setzen, wenn der Server auf demselben Host hinter Nginx / Caddy / Traefik läuft (im öffentlichen Internet niemals unbegrenzt `true` setzen).
- `TBOAT_BIND_HOST`: Auf `127.0.0.1` setzen, wenn TLS über einen Reverse Proxy auf derselben Maschine terminiert wird, oder auf `0.0.0.0` für direkten LAN-Zugriff.
- `TBOAT_UPDATE_CHECK_ENABLED`: In abgeschotteten (Air-Gapped-)Intranets auf `false` setzen.

### Schritt 2 — Stack starten

**Option A — Mit `compose.selfhosted.yml` bauen & starten (empfohlen):**

```bash
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

**Option B — Vorkompiliertes Multi-Arch-GHCR-Image verwenden (`linux/amd64` & `linux/arm64`):**

```bash
# Image in .env.selfhosted überschreiben oder direkt pullen:
docker pull ghcr.io/cnny/tboat-server:latest
TBOAT_SERVER_IMAGE=ghcr.io/cnny/tboat-server:latest \
  docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --no-build
```

### Schritt 3 — Erstmalige Admin-Initialisierung abschließen

1. Prüfen Sie die Start-Logs, um den einmaligen, **24 Stunden gültigen `setupToken`** auszulesen (gegen parallele Übernahme geschützt):
   ```bash
   docker compose -f compose.selfhosted.yml logs -f tboat-server
   ```
2. Öffnen Sie `${PUBLIC_SERVER_URL}/admin/#/setup` im Browser und geben Sie `setupToken`, Firmennamen und das erste Owner-Administratorkonto ein.
   - Falls das Token vor Abschluss der Einrichtung abläuft, erzeugen Sie ein neues:
     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```
   - Für eine automatisierte Headless-Bereitstellung auf einer frischen Datenbank können Sie alternativ `TBOAT_INITIAL_ADMIN_EMAIL` und `TBOAT_INITIAL_ADMIN_PASSWORD` in `.env.selfhosted` setzen.
3. Zustand prüfen:
   ```bash
   curl -fsS http://127.0.0.1:3100/api/v1/health
   ```

<details>
<summary><strong>Schritt 4 — Reverse Proxy & HTTPS (Caddy- / Nginx-Beispiel)</strong></summary>

Stellen Sie sicher, dass Response-Buffering deaktiviert ist, damit SSE (`/api/v1/sessions/:id/stream`) und Streamable HTTP (`/mcp`) ohne Verzögerung streamen:

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

</details>

<details>
<summary><strong>Schritt 5 — Self-Hosted-Deployments aktualisieren & sichern</strong></summary>

Schemamigrationen laufen beim Start idempotent (`ensureSchema`) und unterstützen direkte Upgrades über Minor-Versionen hinweg:

```bash
# 1. PostgreSQL vor jedem Upgrade unbedingt sichern
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. Neueste Version abrufen & neu starten
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</details>

---

## Architekturübersicht

```mermaid
flowchart LR
  subgraph LocalA["Rechner Entwickler A (Persönlicher Single-Owner-Knoten)"]
    DesktopA["TBoat Desktop Workbench"]
    ConnA["Eingebetteter Connector + Lokale CLI (Codex / Claude / agy / ...)"]
    RepoA["Lokales Git-Repo + Worktrees"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["Rechner Entwickler B (Persönlicher Single-Owner-Knoten)"]
    DesktopB["TBoat Desktop Workbench"]
    ConnB["Eingebetteter Connector + Lokale CLI"]
    RepoB["Lokales Git-Repo + Worktrees"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["TBoat Control Plane (Zero-LLM-Server)"]
    API["Fastify 5 REST + SSE + WebSocket + Admin SPA"]
    MCP["Streamable HTTP /mcp (Progressive Disclosure)"]
    Search["Deterministische 384d-Hybridsuche + Secret Scanner"]
    PG[("PostgreSQL 17 + pgvector")]
    Redis[("Redis 7 (Pub/Sub + Präsenz)")]
    API <--> PG
    API <--> Redis
    MCP <--> PG
    MCP <--> Search
  end

  DesktopA <-->|"REST / SSE / WS (Nur eigenes Konto)"| API
  ConnA <-->|"Bereichsbezogenes MCP-Token"| MCP
  DesktopB <-->|"REST / SSE / WS (Nur eigenes Konto)"| API
  ConnB <-->|"Bereichsbezogenes MCP-Token"| MCP
```

---

## Schnellstart für die lokale Entwicklung

### Voraussetzungen
- Node.js `>= 22`
- Docker (für lokales PostgreSQL 17 + Redis 7 über `compose.yml`)
- Mindestens eine installierte & angemeldete lokale Coding-CLI (z. B. `codex`, `claude`, `agy`)

```bash
# 1. Begleitdatenbanken starten & alle Workspaces bauen
cp .env.example .env
npm run db:up
npm install
npm run build

# 2. Terminal 1 — Control Plane starten (http://localhost:3100, Admin unter /admin/)
npm run dev:server

# 3. Terminal 2 — Electron-Desktop-Workbench starten
npm run start:desktop
```

<details>
<summary><strong>Optional: Eigenständiger Headless-/Remote-CLI-Connector & Verifizierungsbefehle</strong></summary>

#### Eigenständiger Headless-/Remote-CLI-Connector

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

#### Verifizierungsbefehle

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

</details>

---

## Monorepo-Struktur & Open-Core-Modell

TBoat verfolgt eine strikte **unidirektionale Open-Core-Architektur mit 2 Repositories**:
- **Dieses öffentliche OSS-Repository (`cnny/tboat`)**: 100 % quelloffener Single-Company-Server (`@tboat/server`), Desktop-App (`@tboat/desktop`), Admin SPA (`@tboat/admin`), CLI-Connector (`@tboat/connector`), Protokoll (`@tboat/protocol`) und Design-System (`@tboat/design-system`).
- **Separater privater Cloud-Wrapper (`tboat-cloud`)**: Bindet `@tboat/server` und `@tboat/protocol` strikt downstream über neutrale Open-Core-Erweiterungshooks (`TenantResolver`, `QuotaGuard`, `PublicBaseUrlResolver`, `CookieScopeResolver`, `OriginPolicy`, `TenantDbRunner`) ein, um die gehostete Multi-Tenant-Cloud unter [www.tboat.work](https://www.tboat.work) zu betreiben.

| Verzeichnis | Paket | Lizenz (SPDX) | Zuständigkeit |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | Zod-Schemas, URL-Normalisierung, fähigkeitsbasiertes Feature-Gating, Update-Manifest, Workflow-Zustandsautomat |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | Design-Tokens, Skins, Typografie, Surfaces, Ikonografie |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | Lokaler Personal-Node-Daemon & CLI als Brücke zwischen lokalen Coding-Agents & MCP |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Zero-LLM-Server-Control-Plane, REST/WS/SSE-APIs, `/mcp`-Gateway, Open-Core-Bibliotheksexporte |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | Team-Governance, Mitgliederfreigabe/-einladungen, Skill-Review & Nutzungs-Admin-SPA (`/admin/`) |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | Plattformübergreifende Electron-Workbench mit Offline-Resilienz & eingebettetem Connector |

---

## Community, Governance & Lizenz

- **Offizielle Website**: [https://www.tboat.work](https://www.tboat.work)
- **Hosted-Cloud-Konsole**: [https://console.tboat.work](https://console.tboat.work)
- **GitHub Releases**: [https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **Mitwirken**: [CONTRIBUTING.md](./CONTRIBUTING.md) · **CLA**: [CLA.md](./CLA.md)
- **Sicherheitsrichtlinie**: [SECURITY.md](./SECURITY.md) (`security@tboat.work`)
- **Verhaltenskodex**: [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **Changelog**: [CHANGELOG.md](./CHANGELOG.md)
- **Lizenzen**: [LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

Das Self-Hosting von TBoat ist für Einzelpersonen, Teams und Unternehmen unter diesen Open-Source-Lizenzen kostenlos. Wenn Sie `AGPL-3.0-only`-Komponenten modifizieren und über ein Netzwerk verfügbar machen, müssen Sie den entsprechenden Quellcode unter `AGPL-3.0-only` bereitstellen.
