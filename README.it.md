# TBoat — Workbench di Coding AI Multi-Agente e Team Agent

<p align="center">
  <strong>Esegui oltre 11 agenti locali di coding AI in parallelo — con collaborazione di team integrata e una knowledge base aziendale auto-evolutiva.</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work"><img src="https://img.shields.io/badge/Website-tboat.work-0f172a.svg" alt="Sito Ufficiale" /></a>
  <a href="https://console.tboat.work"><img src="https://img.shields.io/badge/Hosted%20Cloud-console.tboat.work-2563eb.svg" alt="Cloud Gestito" /></a>
  <a href="https://github.com/cnny/tboat/releases/latest"><img src="https://img.shields.io/github/v/release/cnny/tboat?label=Desktop%20Release&color=0d9488" alt="Ultima Release Desktop" /></a>
  <a href="https://github.com/cnny/tboat/actions/workflows/ci.yml"><img src="https://github.com/cnny/tboat/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg" alt="Licenza" /></a>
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
  <a href="./README.de.md">Deutsch</a> ·
  <a href="./README.pt-BR.md">Português (Brasil)</a> ·
  <a href="./README.ru.md">Русский</a> ·
  <strong>Italiano</strong> ·
  <a href="./README.ar.md">العربية</a>
</p>

<p align="center">
  <a href="https://www.tboat.work">Sito Ufficiale</a> ·
  <a href="https://console.tboat.work">Crea un Team Cloud Gratuito</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">Scarica l'App Desktop</a> ·
  <a href="#self-hosted-deployment-guide">Deployment Self-Hosted</a> ·
  <a href="./CONTRIBUTING.md">Contribuire</a> ·
  <a href="./SECURITY.md">Sicurezza</a>
</p>

![TBoat Multi-Agent AI Coding Workbench — subagent cross-engine in parallelo su Git worktree isolati con diff review inline per hunk](./docs/screenshots/workbench-multi-agent.png)

*Codex coordina subagent paralleli di Claude Code e Antigravity in un Git worktree isolato — con recupero della Memoria di Team, diff review inline, modifiche Git, terminale e browser integrato.*

---

## Cos'è TBoat?

**TBoat** è un **Workbench desktop open-source di Coding AI Multi-Agente** (nello spirito di Orca e T3 Code), progettato fin dalle fondamenta come **Team Agent** per team di sviluppo software:

1. **Workbench di Coding AI Multi-Agente**: Un unico spazio di lavoro desktop per eseguire e orchestrare **11 agenti locali di coding integrati** (**Codex, Claude Code, Antigravity, Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**) più agenti **ACP** personalizzati — con **Git worktree** isolati, subagent cross-engine in parallelo, diff review inline per hunk, terminale integrato e browser integrato.
2. **Team Agent — Collaborazione di Team e Knowledge Base Aziendale Auto-Evolutiva**: Porta il coding multi-agente oltre lo sviluppo individuale. I team coordinano flussi di lavoro paralleli guidati dai requisiti (**Prodotto → Frontend e Backend in parallelo → QA**) in una Chat di Gruppo dedicata e fissata per ogni requisito, mentre gli agenti distillano automaticamente regole di business verificate, decisioni architetturali, insidie ricorrenti e playbook collaudati in un **Knowledge Graph della Memoria di Team** con permessi granulari e **Team Skills** riutilizzabili, sincronizzati nativamente con gli agenti locali di ogni collega tramite MCP.

> **Local-First e Zero-LLM-Server**: Ogni membro del team usa i propri abbonamenti CLI locali esistenti (BYOS). Prompt, modifiche ai file, diff Git e chiavi API restano strettamente sulla macchina di ciascuno sviluppatore — il server TBoat conserva **zero chiavi API LLM** e non memorizza mai il tuo codice sorgente.

---

## Workbench di Coding AI Multi-Agente

Lavora in un unico workbench desktop focalizzato invece di destreggiarti tra schede di terminale sparse e finestre di chat isolate:

- **11 Agenti di Coding Integrati + ACP Personalizzato**: Collega **Codex, Claude Code, Antigravity (`agy`), Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**, oppure aggiungi qualsiasi agente personalizzato via **ACP** (Agent Client Protocol). Scegli agente e modello per singolo thread o cambia agente nel mezzo della conversazione con passaggio automatico del contesto.
- **Subagent Cross-Engine e Git Worktree Isolati**: Esegui più agenti di coding in parallelo all'interno di **Git worktree** separati — ad esempio facendo coordinare a Codex l'implementazione parallela di Claude Code e Antigravity, oppure chiedendo a un secondo agente una code review in sola lettura nella stessa fase.
- **Diff Review, Terminale e Browser Integrati**: Ispeziona le modifiche riga per riga con la **diff review Git inline per hunk** (esegui stage o scarta singoli hunk), lancia i test nel terminale integrato, visualizza le app locali nel browser integrato (inviando elementi DOM direttamente in chat), collega più repository a una singola attività e pianifica controlli ricorrenti degli agenti.

![Provider Multi-Agente di TBoat — 11 agenti locali di coding integrati più integrazione ACP personalizzata](./docs/screenshots/multi-agent-providers.png)

*Porta i tuoi agenti locali di coding e i tuoi abbonamenti — gestisci tutti gli 11 provider integrati, agenti ACP personalizzati, quote di utilizzo in tempo reale e account multipli in un unico posto.*

---

## Team Agent: Collaborazione Ingegneristica in Parallelo

La maggior parte degli strumenti di coding AI si ferma al laptop del singolo sviluppatore. TBoat connette gli agenti locali del tuo team attorno a requisiti di ingegneria condivisi senza centralizzare codice sorgente né chiavi dei modelli:

- **Workflow Paralleli Guidati dai Requisiti**: Suddividi un requisito in fasi parallele (**Product Design → Frontend e Backend in parallelo → QA e Approvazione**) con pianificazione degli sprint, priorità, scadenze e visibilità live sulla board per sapere chi sta sviluppando e chi è in attesa.
- **Chat di Gruppo Fissata per Requisito e `@TBoat Assistant`**: Ogni requisito dispone di una chat di gruppo persistente (`distributed_local`) in cui il team e `@TBoat Assistant` si allineano su ambito, nomi dei campi API e criteri di accettazione mentre gli sviluppatori implementano localmente nelle proprie sessioni di fase.
- **Handoff Interattivi tra Fasi e Avvisi di Modifica Contratto**: Gli agenti mantengono aggiornate le note di fase e preparano handoff strutturati per il QA. Quando cambia un contratto API o un criterio di accettazione, TBoat notifica solo le fasi impattate e traccia le conferme direttamente in chat.
- **Triage AI Locale Privato**: Chiedi al tuo agente locale che impatto ha sul tuo codice il messaggio di un collega o una modifica ai requisiti — solo tu vedi l'analisi prima di decidere come rispondere.

![Collaborazione di Team in TBoat — Pipeline di requisiti con fasi parallele, Chat di Gruppo fissata per requisito e scheda interattiva di handoff tra fasi](./docs/screenshots/team-requirements-chat.png)

*Un requisito sviluppato in parallelo — Prodotto, Frontend, Backend e QA monitorano le fasi lungo la pipeline di sprint collaborando con `@TBoat Assistant` e gli handoff interattivi nella chat di gruppo fissata.*

---

## Knowledge Base Aziendale Auto-Evolutiva

Trasforma il lavoro ingegneristico quotidiano in intelligenza di team duratura che si accumula automaticamente tra sprint e colleghi.

### Knowledge Graph della Memoria di Team

- **Distillato Automaticamente dal Lavoro Reale**: Mentre il team implementa funzionalità, risolve problemi di integrazione e supera il QA, gli agenti catturano e aggiornano automaticamente regole di business verificate, decisioni architetturali e criticità nella memoria condivisa — con cronologia completa delle versioni, provenienza dei contributi, segnalazione di conflitti e blocco/ripristino da parte degli amministratori.
- **Permessi su 4 Livelli di Visibilità**: La memoria **Personale** resta strettamente sul tuo dispositivo; i livelli **Progetto**, **Dipartimento** e **Azienda** sono condivisi in base ai permessi di accesso di ciascun membro, così gli agenti recuperano solo ciò che quell'utente è autorizzato a vedere.
- **Ricerca Ibrida Bilingue e Secret Scanner**: Recupero ibrido deterministico bilingue (CJK + Latino) a 384 dimensioni (`pgvector`) integrato con uno scanner automatico dei segreti che blocca le credenziali sensibili prima che entrino nella memoria condivisa.

![Knowledge Base Aziendale di TBoat — Knowledge Graph interattivo della Memoria di Team suddiviso nei livelli Azienda, Dipartimento e Progetto](./docs/screenshots/enterprise-knowledge-graph.png)

*Esplora e governa il Knowledge Graph vivo della Memoria di Team della tua organizzazione tra i livelli Azienda, Dipartimento e Progetto, con tag di dominio, cluster correlati e tracciabilità completa delle versioni.*

### Team Skills Riutilizzabili (MCP Progressive Disclosure)

- **Da Passaggi Collaudati a Playbook Pubblicati**: Gli agenti trasformano controlli di regressione ripetibili, checklist di rilascio e workflow verificati in **Skill Bundles** versionati e firmati crittograficamente, regolati dalla policy di revisione e pubblicazione del team.
- **Consapevoli del Drift (Drift-Aware) e Sincronizzati Nativamente via MCP**: Le Skill si collegano alle Memorie di Team da cui dipendono — avvisando il team di rivedere una Skill ogni volta che una regola sottostante cambia o scade — e vengono distribuite on demand agli agenti di coding locali di ogni collega tramite Streamable HTTP **`/mcp`** (Progressive Disclosure).

![Libreria Team Skills di TBoat — Team Skills riutilizzabili distillate dagli agenti con engine di destinazione, tracciamento dell'utilizzo e Memorie di Team collegate](./docs/screenshots/team-skills-library.png)

*Approva una volta, riutilizza ovunque — le Team Skills distillate dagli agenti tracciano i risultati di utilizzo, si collegano alle Memorie di Team, impacchettano bundle firmati ispezionabili e si sincronizzano nativamente via MCP.*

---

## Sicurezza Local-First e Zero-LLM-Server

Il livello di collaborazione e conoscenza di TBoat è progettato per rimanere rigorosamente al di fuori del tuo codice sorgente e della fatturazione LLM:

| Principio | Come Funziona TBoat |
|---|---|
| **Zero-LLM-Server e BYOS** | Ogni prompt LLM, modifica ai file, diff Git, comando nel terminale e anteprima nel browser gira **strettamente sulla macchina dello sviluppatore** tramite il suo abbonamento CLI esistente. Il server TBoat memorizza **zero chiavi API LLM** e non riceve mai il tuo repository sorgente. |
| **Desktop Resiliente Offline** | Se il server non è raggiungibile o il laptop va offline, TBoat Desktop passa in modo pulito alla modalità locale — omettendo gli endpoint MCP aziendali non raggiungibili senza disconnetterti né cancellare i workspace locali, per poi riconnettersi automaticamente. |
| **Compatibilità Guidata dalle Capacità** | I client Desktop possono sempre aggiornarsi liberamente e attivare dinamicamente le funzionalità lato server tramite le capacità esposte da `/api/v1/server-info`, consentendo anche ai server self-hosted meno recenti di beneficiare subito dei miglioramenti del client. |
| **Aggiornamenti Zero-Telemetria** | Il controllo statico opzionale `GET https://updates.tboat.work/manifest.json` invia zero telemetria. Disattiva il controllo aggiornamenti in **Impostazioni → Sistema** o imposta `TBOAT_UPDATE_CHECK_ENABLED=false` nelle intranet air-gapped (e `TBOAT_CLOUD_BASE_DOMAIN=""` per build white-label). |

---

## Due Modi per Eseguire TBoat

Entrambe le opzioni utilizzano esattamente lo stesso motore open-source e si collegano alla stessa app **TBoat Desktop**:

| Modello di Deployment | Ideale Per | Punto di Accesso |
|---|---|---|
| **TBoat Hosted Cloud** | Team che desiderano un workspace HTTPS pronto all'uso (`https://<company>.tboat.work`) senza gestione operativa | Crea un team su **[console.tboat.work](https://console.tboat.work)** · Scopri di più su **[www.tboat.work](https://www.tboat.work)** |
| **Self-Hosted Open-Source (Docker)** | Aziende e sviluppatori indipendenti che ospitano l'infrastruttura nella propria VPC, NAS o intranet | Scarica `ghcr.io/cnny/tboat-server:latest` o esegui il deploy con [`compose.selfhosted.yml`](./compose.selfhosted.yml) |

---

## Installazione dell'App Desktop

Scarica l'ultimo installer precompilato di **TBoat Desktop** per macOS, Windows o Linux da **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)** (disponibile anche su **[www.tboat.work](https://www.tboat.work)**):

| Piattaforma | Artefatto | Passaggi di Installazione |
|---|---|---|
| **macOS (Apple Silicon `arm64`)** | `TBoat-<version>-mac-arm64.dmg` (o `.zip`) | Apri il `.dmg`, trascina **TBoat.app** in **Applicazioni** e avviala.<br>*(Nota: finché le release non sono firmate, se macOS Gatekeeper mostra un avviso al primo avvio, esegui `xattr -cr /Applications/TBoat.app` oppure fai clic destro → Apri una volta.)* |
| **Windows (`x64`)** | `TBoat-<version>-win-x64.exe` | Esegui l'installer NSIS e segui la procedura guidata. |
| **Linux (`x64`)** | `TBoat-<version>-x86_64.AppImage` *(v0.1.1: `*-linux-x86_64.AppImage`)* | Esegui `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage`. |

### Connettere TBoat Desktop Dopo l'Avvio

Apri **TBoat Desktop** → clicca su **Connect Workspace** e scegli una delle due schede integrate:
1. **TBoat Cloud (`*.tboat.work`)**:
   - Hai già un workspace cloud? Inserisci il tuo **Company Code** breve (es. `acme` → `https://acme.tboat.work`) ed effettua l'accesso.
   - Nuovo team? Clicca su **Create Cloud Workspace** per aprire **[console.tboat.work](https://console.tboat.work)**; una volta completato il provisioning, clicca su **Open in TBoat Desktop** (`tboat://connect?...`) per tornare subito all'app con workspace ed email del proprietario già precompilati.
2. **Self-Hosted**:
   - Inserisci l'URL del tuo server self-hosted (es. `https://tboat.your-company.com` oppure `http://10.0.0.5:3100`), poi accedi, registrati (secondo la policy di approvazione/invito del tuo admin) o inizializza il primo amministratore.

<details>
<summary><strong>Verifica dei Checksum della Release (Opzionale)</strong></summary>

Ogni release include il file `SHA256SUMS.txt`:

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

</details>

---

<a id="self-hosted-deployment-guide"></a>

## Guida al Deployment Self-Hosted

Distribuisci in pochi minuti il control plane completo di TBoat per singola azienda (`@tboat/server` + Admin SPA precompilata + PostgreSQL 17 con `pgvector` + Redis 7).

### Prerequisiti
- Host Linux / macOS con **Docker Engine 24+** e **Docker Compose v2**
- Minimo **2 vCPU / 4 GiB RAM / 20+ GiB SSD** (nessuna GPU richiesta — Zero-LLM-Server)

### Passo 1 — Clona il Repository e Configura l'Ambiente

```bash
git clone https://github.com/cnny/tboat.git
cd tboat
cp .env.selfhosted.example .env.selfhosted
```

Modifica `.env.selfhosted` e sostituisci tutti i segreti segnaposto:

```bash
# Genera segreti casuali robusti (usa hex sicuro per URL per le password di DB/Redis)
openssl rand -hex 32   # -> COOKIE_SECRET (>= 32 caratteri obbligatori in produzione)
openssl rand -hex 16   # -> POSTGRES_PASSWORD
openssl rand -hex 16   # -> REDIS_PASSWORD
```

Impostazioni chiave in `.env.selfhosted`:
- `PUBLIC_SERVER_URL`: URL esterno raggiungibile da utenti e client Desktop (es. `https://tboat.your-company.com`; sono supportati anche reverse proxy su sottopercorso come `https://intranet.corp.com/tboat`).
- `TRUST_PROXY`: Imposta `1` dietro Nginx / Caddy / Traefik sullo stesso host (non impostare mai un `true` illimitato su internet pubblico).
- `TBOAT_BIND_HOST`: Imposta `127.0.0.1` quando la terminazione TLS avviene via reverse proxy sulla stessa macchina, oppure `0.0.0.0` per accesso diretto in LAN.
- `TBOAT_UPDATE_CHECK_ENABLED`: Imposta `false` nelle intranet air-gapped.

### Passo 2 — Avvia lo Stack

**Opzione A — Build e Avvio con `compose.selfhosted.yml` (Consigliato):**

```bash
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

**Opzione B — Usa l'Immagine Multi-Arch Precompilata su GHCR (`linux/amd64` e `linux/arm64`):**

```bash
# Sovrascrivi l'immagine in .env.selfhosted o esegui il pull direttamente:
docker pull ghcr.io/cnny/tboat-server:latest
TBOAT_SERVER_IMAGE=ghcr.io/cnny/tboat-server:latest \
  docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --no-build
```

### Passo 3 — Completa l'Inizializzazione del Primo Amministratore

1. Controlla i log di avvio per recuperare il **`setupToken` monouso valido 24 ore** (protetto contro takeover concorrenti):
   ```bash
   docker compose -f compose.selfhosted.yml logs -f tboat-server
   ```
2. Apri `${PUBLIC_SERVER_URL}/admin/#/setup` nel browser, inserisci il `setupToken`, il nome dell'azienda e il primo account amministratore Owner.
   - Se il token scade prima di completare il setup, generane uno nuovo:
     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```
   - Per il provisioning automatizzato headless su un database nuovo, puoi in alternativa impostare `TBOAT_INITIAL_ADMIN_EMAIL` e `TBOAT_INITIAL_ADMIN_PASSWORD` in `.env.selfhosted`.
3. Verifica lo stato di salute:
   ```bash
   curl -fsS http://127.0.0.1:3100/api/v1/health
   ```

<details>
<summary><strong>Passo 4 — Reverse Proxy e HTTPS (Esempio Caddy / Nginx)</strong></summary>

Assicurati che il buffering delle risposte sia disabilitato affinché SSE (`/api/v1/sessions/:id/stream`) e Streamable HTTP (`/mcp`) trasmettano in streaming immediatamente:

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

</details>

<details>
<summary><strong>Passo 5 — Aggiornamento e Backup delle Installazioni Self-Hosted</strong></summary>

Le migrazioni dello schema vengono eseguite in modo idempotente all'avvio (`ensureSchema`), supportando aggiornamenti diretti tra versioni minor:

```bash
# 1. Esegui sempre un backup di PostgreSQL prima dell'aggiornamento
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. Scarica l'ultima release e riavvia
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</details>

---

## Panoramica dell'Architettura

```mermaid
flowchart LR
  subgraph LocalA["Macchina Sviluppatore A (Nodo Personale a Singolo Proprietario)"]
    DesktopA["TBoat Desktop Workbench"]
    ConnA["Connettore Integrato + CLI Locale (Codex / Claude / agy / ...)"]
    RepoA["Repo Git Locale + Worktrees"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["Macchina Sviluppatore B (Nodo Personale a Singolo Proprietario)"]
    DesktopB["TBoat Desktop Workbench"]
    ConnB["Connettore Integrato + CLI Locale"]
    RepoB["Repo Git Locale + Worktrees"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["Control Plane TBoat (Zero-LLM-Server)"]
    API["Fastify 5 REST + SSE + WebSocket + Admin SPA"]
    MCP["Streamable HTTP /mcp (Progressive Disclosure)"]
    Search["Ricerca Ibrida Deterministica 384d + Secret Scanner"]
    PG[("PostgreSQL 17 + pgvector")]
    Redis[("Redis 7 (Pub/Sub + Presenza)")]
    API <--> PG
    API <--> Redis
    MCP <--> PG
    MCP <--> Search
  end

  DesktopA <-->|"REST / SSE / WS (Solo Proprio Account)"| API
  ConnA <-->|"Token MCP con Scope"| MCP
  DesktopB <-->|"REST / SSE / WS (Solo Proprio Account)"| API
  ConnB <-->|"Token MCP con Scope"| MCP
```

---

## Guida Rapida allo Sviluppo Locale

### Prerequisiti
- Node.js `>= 22`
- Docker (per PostgreSQL 17 + Redis 7 locali tramite `compose.yml`)
- Almeno una CLI di coding locale installata e autenticata (es. `codex`, `claude`, `agy`)

```bash
# 1. Avvia i database di supporto e compila tutti i workspace
cp .env.example .env
npm run db:up
npm install
npm run build

# 2. Terminale 1 — Avvia il control plane (http://localhost:3100, Admin su /admin/)
npm run dev:server

# 3. Terminale 2 — Avvia il workbench Electron Desktop
npm run start:desktop
```

<details>
<summary><strong>Opzionale: Connettore CLI Headless / Remoto Standalone e Comandi di Verifica</strong></summary>

#### Connettore CLI Headless / Remoto Standalone

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

#### Comandi di Verifica

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

</details>

---

## Struttura del Monorepo e Modello Open-Core

TBoat adotta una rigorosa architettura **Open-Core unidirezionale a 2 repository**:
- **Questo Repository Pubblico OSS (`cnny/tboat`)**: Server single-company 100% open-source (`@tboat/server`), app Desktop (`@tboat/desktop`), Admin SPA (`@tboat/admin`), CLI Connector (`@tboat/connector`), protocollo (`@tboat/protocol`) e design system (`@tboat/design-system`).
- **Wrapper Cloud Privato Separato (`tboat-cloud`)**: Consuma `@tboat/server` e `@tboat/protocol` strettamente a valle tramite hook neutrali di estensione Open-Core (`TenantResolver`, `QuotaGuard`, `PublicBaseUrlResolver`, `CookieScopeResolver`, `OriginPolicy`, `TenantDbRunner`) per gestire il cloud multi-tenant ospitato su [www.tboat.work](https://www.tboat.work).

| Directory | Pacchetto | Licenza (SPDX) | Responsabilità |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | Schemi Zod, normalizzazione URL, feature gating basato su capacità, manifest di aggiornamento, macchina a stati dei workflow |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | Design token, temi, tipografia, superfici, iconografia |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | Demone locale per nodo personale e CLI che collega agenti di coding locali e MCP |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Control plane Zero-LLM-Server, API REST/WS/SSE, gateway `/mcp`, export della libreria Open-Core |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | Governance del team, approvazione/inviti dei membri, revisione delle skill e Admin SPA di utilizzo (`/admin/`) |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | Workbench Electron multipiattaforma con resilienza offline e connettore integrato |

---

## Community, Governance e Licenza

- **Sito Ufficiale**: [https://www.tboat.work](https://www.tboat.work)
- **Console Cloud Gestito**: [https://console.tboat.work](https://console.tboat.work)
- **GitHub Releases**: [https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **Contribuire**: [CONTRIBUTING.md](./CONTRIBUTING.md) · **CLA**: [CLA.md](./CLA.md)
- **Policy di Sicurezza**: [SECURITY.md](./SECURITY.md) (`security@tboat.work`)
- **Codice di Condotta**: [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **Changelog**: [CHANGELOG.md](./CHANGELOG.md)
- **Licenze**: [LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

L'hosting autonomo (self-hosting) di TBoat per individui, team e aziende è gratuito secondo queste licenze open-source. Se modifichi componenti sotto licenza `AGPL-3.0-only` e li rendi disponibili in rete, devi fornire il codice sorgente corrispondente sotto licenza `AGPL-3.0-only`.
