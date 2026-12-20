# TBoat — Atelier de développement IA multi-agents et Team Agent

<p align="center">
  <strong>Exécutez plus de 11 agents de développement IA locaux en parallèle — avec collaboration d'équipe intégrée et base de connaissances d'entreprise auto-évolutive.</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work"><img src="https://img.shields.io/badge/Website-tboat.work-0f172a.svg" alt="Site officiel" /></a>
  <a href="https://console.tboat.work"><img src="https://img.shields.io/badge/Hosted%20Cloud-console.tboat.work-2563eb.svg" alt="Cloud hébergé" /></a>
  <a href="https://github.com/cnny/tboat/releases/latest"><img src="https://img.shields.io/github/v/release/cnny/tboat?label=Desktop%20Release&color=0d9488" alt="Dernière version" /></a>
  <a href="https://github.com/cnny/tboat/actions/workflows/ci.yml"><img src="https://github.com/cnny/tboat/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg" alt="Licence" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg?logo=node.js&logoColor=white" alt="Node.js >= 22" /></a>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./README.zh-TW.md">繁體中文</a> ·
  <a href="./README.ja.md">日本語</a> ·
  <a href="./README.ko.md">한국어</a> ·
  <a href="./README.es.md">Español</a><br />
  <strong>Français</strong> ·
  <a href="./README.de.md">Deutsch</a> ·
  <a href="./README.pt-BR.md">Português (Brasil)</a> ·
  <a href="./README.ru.md">Русский</a> ·
  <a href="./README.it.md">Italiano</a> ·
  <a href="./README.ar.md">العربية</a>
</p>

<p align="center">
  <a href="https://www.tboat.work">Site officiel</a> ·
  <a href="https://console.tboat.work">Créer une équipe Cloud gratuite</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">Télécharger l'application desktop</a> ·
  <a href="#self-hosted-deployment-guide">Déploiement auto-hébergé</a> ·
  <a href="./CONTRIBUTING.md">Contribuer</a> ·
  <a href="./SECURITY.md">Sécurité</a>
</p>

![Atelier de développement IA multi-agents TBoat — sous-agents parallèles multi-moteurs dans des Git worktrees isolés avec revue de diff en ligne par bloc](./docs/screenshots/workbench-multi-agent.png)

*Codex coordonnant en parallèle des sous-agents Claude Code et Antigravity dans un Git worktree isolé — avec rappel automatique de la Team Memory, revue de diff en ligne, modifications Git, terminal et navigateur intégré.*

---

## Qu'est-ce que TBoat ?

**TBoat** est un **atelier de développement IA multi-agents** desktop open source (dans l'esprit d'Orca et de T3 Code), conçu dès le départ comme un **Team Agent** pour les équipes d'ingénierie logicielle :

1. **Atelier de développement IA multi-agents** : Un seul espace de travail desktop pour exécuter et orchestrer **11 agents de développement locaux intégrés** (**Codex, Claude Code, Antigravity, Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**) ainsi que des agents **ACP** personnalisés — avec des **Git worktrees** isolés, des sous-agents parallèles multi-moteurs, une revue de diff en ligne par bloc (hunk), un terminal intégré et un navigateur embarqué.
2. **Team Agent — Collaboration d'équipe et base de connaissances d'entreprise auto-évolutive** : Fait passer le développement multi-agents au-delà du travail individuel. Les équipes coordonnent des workflows parallèles pilotés par les exigences (**Produit → Frontend et Backend en parallèle → QA**) dans un salon de discussion épinglé par exigence, tandis que les agents synthétisent automatiquement les règles métier vérifiées, les décisions d'architecture, les pièges rencontrés et les playbooks éprouvés dans un **graphe de connaissances Team Memory** cloisonné par portée et dans des **Team Skills** réutilisables, synchronisées nativement avec les agents locaux de chaque équipier via MCP.

> **Local-First et Zero-LLM-Server** : Chaque membre utilise ses propres abonnements CLI locaux existants (BYOS). Les prompts, les modifications de fichiers, les diffs Git et les clés API restent strictement sur le poste de chaque développeur — le serveur TBoat ne détient **aucune clé API LLM** et ne stocke jamais votre code source.

---

## Atelier de développement IA multi-agents

Profitez d'un atelier desktop unifié plutôt que de jongler entre des onglets de terminal éparpillés et des fenêtres de discussion isolées :

- **11 agents de développement intégrés + ACP personnalisé** : Connectez **Codex, Claude Code, Antigravity (`agy`), Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**, ou ajoutez n'importe quel agent personnalisé via **ACP** (Agent Client Protocol). Choisissez un agent et un modèle par fil, ou basculez d'agent en cours de conversation avec reprise automatique du contexte.
- **Sous-agents multi-moteurs et Git worktrees isolés** : Exécutez plusieurs agents de développement en parallèle dans des **Git worktrees** distincts — par exemple, confiez à Codex la coordination de Claude Code et d'Antigravity pour une implémentation parallèle, ou demandez à un second agent une revue de code en lecture seule sur la même étape.
- **Revue de diff, terminal et navigateur intégrés** : Examinez chaque changement ligne par ligne grâce à la **revue de diff Git en ligne par bloc** (indexez ou annulez chaque hunk individuellement), lancez vos tests dans le terminal intégré, prévisualisez vos applications locales dans le navigateur embarqué (en envoyant des éléments DOM directement dans le chat), associez plusieurs dépôts à une même tâche et planifiez des vérifications récurrentes par agent.

![Fournisseurs multi-agents TBoat — 11 agents de développement locaux intégrés et intégration ACP personnalisée](./docs/screenshots/multi-agent-providers.png)

*Apportez vos propres agents de développement locaux et abonnements — gérez les 11 fournisseurs intégrés, les agents ACP personnalisés, les quotas d'utilisation en temps réel et plusieurs comptes au même endroit.*

---

## Team Agent : collaboration d'ingénierie en parallèle

La plupart des outils de développement IA s'arrêtent à l'ordinateur d'un seul développeur. TBoat relie les agents locaux de votre équipe autour d'exigences d'ingénierie partagées sans centraliser ni le code source ni les clés de modèles :

- **Workflows parallèles pilotés par les exigences** : Découpez une exigence en étapes parallèles (**Conception Produit → Frontend et Backend en parallèle → QA et validation**) avec planification de sprint, priorités, échéances et visibilité en temps réel sur qui développe et qui attend.
- **Chat de groupe épinglé par exigence et `@TBoat Assistant`** : Chaque exigence dispose d'un salon de groupe persistant (`distributed_local`) où les coéquipiers et `@TBoat Assistant` s'alignent sur le périmètre, les noms de champs API et les critères d'acceptation pendant que les développeurs implémentent localement dans leurs sessions d'étape.
- **Passations interactives entre étapes et alertes de changement de contrat** : Les agents tiennent à jour les notes d'étape et rédigent des passations structurées pour la QA. Lorsqu'un contrat d'API ou un critère d'acceptation évolue, TBoat notifie uniquement les étapes concernées et suit les confirmations directement dans le salon.
- **Triage IA local et privé** : Demandez à votre agent local quel est l'impact du message d'un collègue ou d'une évolution d'exigence sur votre base de code — vous êtes seul à voir son analyse avant de décider de votre réponse.

![Collaboration d'équipe TBoat — Pipeline d'exigences avec étapes parallèles, salon de groupe épinglé et carte de passation interactive entre étapes](./docs/screenshots/team-requirements-chat.png)

*Une exigence construite en parallèle — Produit, Frontend, Backend et QA suivent l'avancement des étapes sur un pipeline de sprint tout en collaborant avec `@TBoat Assistant` et des passations inter-étapes dans le salon de groupe épinglé.*

---

## Base de connaissances d'entreprise auto-évolutive

Transformez le travail d'ingénierie quotidien en capital de connaissances durable qui s'enrichit automatiquement au fil des sprints et des contributions de l'équipe.

### Graphe de connaissances Team Memory

- **Synthétisé automatiquement depuis le travail réel** : À mesure que l'équipe implémente des fonctionnalités, résout des problèmes d'intégration et valide la QA, les agents capturent et révisent automatiquement les règles métier vérifiées, les décisions d'architecture et les points de vigilance dans la mémoire partagée — avec historique complet des versions, traçabilité des contributeurs, signalement des divergences et verrouillage ou restauration par l'administrateur.
- **Permissions cloisonnées sur 4 niveaux** : La mémoire **Personnelle** reste strictement sur votre appareil ; les couches **Projet**, **Département** et **Entreprise** sont partagées selon le périmètre d'accès de chaque membre afin que les agents ne récupèrent que ce que ce collaborateur est autorisé à consulter.
- **Recherche hybride bilingue et détecteur de secrets** : Recherche hybride déterministe bilingue (CJK + latin) en 384 dimensions intégrée (`pgvector`), accompagnée d'un scanner automatique de secrets qui bloque les identifiants sensibles avant qu'ils n'intègrent la mémoire partagée.

![Base de connaissances d'entreprise TBoat — Graphe interactif Team Memory structuré en couches Entreprise, Département et Projet](./docs/screenshots/enterprise-knowledge-graph.png)

*Explorez et gouvernez le graphe de connaissances Team Memory vivant de votre organisation à travers les couches Entreprise, Département et Projet, avec balises de domaine, grappes associées et historique complet des versions.*

### Team Skills réutilisables (divulgation progressive via MCP)

- **Des procédures éprouvées aux playbooks publiés** : Les agents transforment les vérifications de non-régression répétables, les checklists de mise en production et les workflows validés en **Skill Bundles** versionnés et signés cryptographiquement, encadrés par la politique de revue et de publication de votre équipe.
- **Sensibles aux dérives et synchronisées nativement via MCP** : Les Skills référencent les Team Memories dont elles dépendent — alertant votre équipe pour réviser une Skill dès qu'une règle sous-jacente évolue ou expire — et sont livrées à la demande aux agents locaux de chaque équipier via Streamable HTTP **`/mcp`** (divulgation progressive).

![Bibliothèque Team Skills de TBoat — Team Skills réutilisables distillées par les agents avec moteurs cibles, suivi d'utilisation et Team Memories liées](./docs/screenshots/team-skills-library.png)

*Validez une fois, réutilisez partout — les Team Skills synthétisées par les agents suivent leurs résultats d'utilisation, restent reliées aux Team Memories, empaquètent des bundles signés inspectables et se synchronisent nativement via MCP.*

---

## Sécurité Local-First et Zero-LLM-Server

La couche de collaboration et de connaissances de TBoat est conçue pour rester strictement en dehors de votre code source et de votre flux de facturation LLM :

| Principe | Fonctionnement de TBoat |
|---|---|
| **Zero-LLM-Server et BYOS** | Chaque prompt LLM, édition de fichier, diff Git, commande de terminal et aperçu navigateur s'exécute **strictement sur la machine du développeur** avec son abonnement CLI existant. Le serveur TBoat stocke **zéro clé API LLM** et ne reçoit jamais votre dépôt de code source. |
| **Client desktop résilient hors ligne** | En cas d'indisponibilité du serveur ou de perte de connexion sur votre ordinateur portable, TBoat Desktop bascule proprement en mode local — en omettant les points de terminaison MCP d'entreprise injoignables sans vous déconnecter ni effacer vos espaces locaux, puis se reconnecte automatiquement. |
| **Compatibilité pilotée par les capacités** | Les clients desktop se mettent toujours à jour librement et activent dynamiquement les fonctionnalités dépendantes du serveur via les capacités exposées par `/api/v1/server-info`, permettant aux serveurs auto-hébergés plus anciens de profiter immédiatement des améliorations côté client. |
| **Mises à jour sans télémétrie** | Les vérifications statiques optionnelles `GET https://updates.tboat.work/manifest.json` n'envoient aucune télémétrie. Désactivez les vérifications de mise à jour dans **Settings → System** ou définissez `TBOAT_UPDATE_CHECK_ENABLED=false` sur les intranets isolés (et `TBOAT_CLOUD_BASE_DOMAIN=""` pour les builds en marque blanche). |

---

## Deux façons d'exécuter TBoat

Les deux options reposent sur exactement le même moteur open source et se connectent avec la même application **TBoat Desktop** :

| Modèle de déploiement | Idéal pour | Point d'entrée |
|---|---|---|
| **TBoat Hosted Cloud** | Les équipes souhaitant un espace HTTPS immédiat (`https://<company>.tboat.work`) sans gestion d'infrastructure | Créez une équipe sur **[console.tboat.work](https://console.tboat.work)** · En savoir plus sur **[www.tboat.work](https://www.tboat.work)** |
| **Auto-hébergé Open Source (Docker)** | Les entreprises et développeurs indépendants hébergeant dans leur propre VPC, NAS ou intranet | Téléchargez `ghcr.io/cnny/tboat-server:latest` ou déployez [`compose.selfhosted.yml`](./compose.selfhosted.yml) |

---

## Installation de l'application desktop

Téléchargez le dernier installateur précompilé de **TBoat Desktop** pour macOS, Windows ou Linux depuis **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)** (également accessible depuis **[www.tboat.work](https://www.tboat.work)**) :

| Plateforme | Artefact | Étapes d'installation |
|---|---|---|
| **macOS (Apple Silicon `arm64`)** | `TBoat-<version>-mac-arm64.dmg` (ou `.zip`) | Ouvrez le `.dmg`, glissez **TBoat.app** dans **Applications**, puis lancez l'application.<br>*(Remarque : tant que les releases ne sont pas signées, si macOS Gatekeeper affiche un avertissement au premier lancement, exécutez `xattr -cr /Applications/TBoat.app` ou faites Clic droit → Ouvrir une fois.)* |
| **Windows (`x64`)** | `TBoat-<version>-win-x64.exe` | Lancez l'installateur NSIS et suivez l'assistant d'installation. |
| **Linux (`x64`)** | `TBoat-<version>-x86_64.AppImage` *(v0.1.1 : `*-linux-x86_64.AppImage`)* | Exécutez `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage`. |

### Connecter TBoat Desktop après le lancement

Ouvrez **TBoat Desktop** → cliquez sur **Connect Workspace** et sélectionnez l'un des deux onglets intégrés :
1. **TBoat Cloud (`*.tboat.work`)** :
   - Vous avez déjà un espace Cloud ? Saisissez votre **Company Code** court (ex. `acme` → `https://acme.tboat.work`) puis connectez-vous.
   - Nouvelle équipe ? Cliquez sur **Create Cloud Workspace** pour ouvrir **[console.tboat.work](https://console.tboat.work)** ; une fois l'espace provisionné, cliquez sur **Open in TBoat Desktop** (`tboat://connect?...`) pour revenir directement avec votre espace de travail et l'e-mail propriétaire préremplis.
2. **Self-Hosted** :
   - Saisissez l'URL de votre serveur auto-hébergé (ex. `https://tboat.your-company.com` ou `http://10.0.0.5:3100`), puis connectez-vous, inscrivez-vous (selon la politique d'approbation/invitation de votre administrateur) ou initialisez le premier administrateur.

<details>
<summary><strong>Vérifier les sommes de contrôle de la release (optionnel)</strong></summary>

Chaque release est livrée avec `SHA256SUMS.txt` :

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

</details>

---

<a id="self-hosted-deployment-guide"></a>
## Guide de déploiement auto-hébergé

Déployez en quelques minutes le plan de contrôle complet TBoat mono-entreprise (`@tboat/server` + Admin SPA précompilée + PostgreSQL 17 avec `pgvector` + Redis 7).

### Prérequis
- Hôte Linux / macOS avec **Docker Engine 24+** et **Docker Compose v2**
- Minimum **2 vCPU / 4 GiB RAM / 20+ GiB SSD** (aucun GPU requis — Zero-LLM-Server)

### Étape 1 — Cloner et configurer l'environnement

```bash
git clone https://github.com/cnny/tboat.git
cd tboat
cp .env.selfhosted.example .env.selfhosted
```

Modifiez `.env.selfhosted` et remplacez tous les secrets d'exemple :

```bash
# Générer des secrets aléatoires robustes (utiliser de l'hexadécimal sûr pour URL pour les mots de passe DB/Redis)
openssl rand -hex 32   # -> COOKIE_SECRET (>= 32 caractères requis en production)
openssl rand -hex 16   # -> POSTGRES_PASSWORD
openssl rand -hex 16   # -> REDIS_PASSWORD
```

Paramètres clés dans `.env.selfhosted` :
- `PUBLIC_SERVER_URL` : URL externe utilisée par les utilisateurs et les clients Desktop (ex. `https://tboat.your-company.com` ; les reverse proxies sur sous-chemin comme `https://intranet.corp.com/tboat` sont également pris en charge).
- `TRUST_PROXY` : Définir à `1` derrière Nginx / Caddy / Traefik sur le même hôte (ne jamais définir `true` sans limite sur Internet public).
- `TBOAT_BIND_HOST` : Définir à `127.0.0.1` lorsque TLS est terminé par un reverse proxy sur la même machine, ou `0.0.0.0` pour un accès direct en réseau local (LAN).
- `TBOAT_UPDATE_CHECK_ENABLED` : Définir à `false` dans les intranets cloisonnés (air-gapped).

### Étape 2 — Démarrer la pile

**Option A — Construire et démarrer avec `compose.selfhosted.yml` (recommandé) :**

```bash
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

**Option B — Utiliser l'image multi-architecture préconstruite sur GHCR (`linux/amd64` et `linux/arm64`) :**

```bash
# Remplacer l'image dans .env.selfhosted ou la télécharger directement :
docker pull ghcr.io/cnny/tboat-server:latest
TBOAT_SERVER_IMAGE=ghcr.io/cnny/tboat-server:latest \
  docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --no-build
```

### Étape 3 — Finaliser l'initialisation du premier administrateur

1. Consultez les journaux de démarrage pour récupérer le **`setupToken` à usage unique valable 24 heures** (protégé contre toute prise de contrôle concurrente) :
   ```bash
   docker compose -f compose.selfhosted.yml logs -f tboat-server
   ```
2. Ouvrez `${PUBLIC_SERVER_URL}/admin/#/setup` dans votre navigateur, puis renseignez le `setupToken`, le nom de votre entreprise et le premier compte administrateur Owner.
   - Si le jeton expire avant la fin de la configuration, générez-en un nouveau :
     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```
   - Pour un provisionnement automatisé sans interface sur une base de données vierge, vous pouvez également définir `TBOAT_INITIAL_ADMIN_EMAIL` et `TBOAT_INITIAL_ADMIN_PASSWORD` dans `.env.selfhosted`.
3. Vérifiez l'état de santé du serveur :
   ```bash
   curl -fsS http://127.0.0.1:3100/api/v1/health
   ```

<details>
<summary><strong>Étape 4 — Reverse proxy et HTTPS (exemple Caddy / Nginx)</strong></summary>

Assurez-vous que la mise en mémoire tampon des réponses est désactivée afin que SSE (`/api/v1/sessions/:id/stream`) et Streamable HTTP (`/mcp`) diffusent les événements immédiatement :

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

</details>

<details>
<summary><strong>Étape 5 — Mise à jour et sauvegarde des déploiements auto-hébergés</strong></summary>

Les migrations de schéma s'exécutent de manière idempotente au démarrage (`ensureSchema`), prenant en charge les mises à jour directes entre versions mineures :

```bash
# 1. Sauvegardez toujours PostgreSQL avant toute mise à jour
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. Récupérez la dernière version et redémarrez
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</details>

---

## Vue d'ensemble de l'architecture

```mermaid
flowchart LR
  subgraph LocalA["Poste du développeur A (nœud personnel mono-propriétaire)"]
    DesktopA["Atelier TBoat Desktop"]
    ConnA["Connector embarqué + CLI locale (Codex / Claude / agy / ...)"]
    RepoA["Dépôt Git local + Worktrees"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["Poste du développeur B (nœud personnel mono-propriétaire)"]
    DesktopB["Atelier TBoat Desktop"]
    ConnB["Connector embarqué + CLI locale"]
    RepoB["Dépôt Git local + Worktrees"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["Plan de contrôle TBoat (Zero-LLM-Server)"]
    API["Fastify 5 REST + SSE + WebSocket + Admin SPA"]
    MCP["Streamable HTTP /mcp (divulgation progressive)"]
    Search["Recherche hybride déterministe 384d + scanner de secrets"]
    PG[("PostgreSQL 17 + pgvector")]
    Redis[("Redis 7 (Pub/Sub + Présence)")]
    API <--> PG
    API <--> Redis
    MCP <--> PG
    MCP <--> Search
  end

  DesktopA <-->|"REST / SSE / WS (compte personnel uniquement)"| API
  ConnA <-->|"Jeton MCP à portée limitée"| MCP
  DesktopB <-->|"REST / SSE / WS (compte personnel uniquement)"| API
  ConnB <-->|"Jeton MCP à portée limitée"| MCP
```

---

## Démarrage rapide pour le développement local

### Prérequis
- Node.js `>= 22`
- Docker (pour PostgreSQL 17 + Redis 7 en local via `compose.yml`)
- Au moins une CLI de développement locale installée et connectée (ex. `codex`, `claude`, `agy`)

```bash
# 1. Démarrer les bases de données et compiler tous les workspaces
cp .env.example .env
npm run db:up
npm install
npm run build

# 2. Terminal 1 — Démarrer le plan de contrôle (http://localhost:3100, Admin sur /admin/)
npm run dev:server

# 3. Terminal 2 — Démarrer l'atelier Electron Desktop
npm run start:desktop
```

<details>
<summary><strong>Optionnel : connecteur CLI autonome headless / distant et commandes de vérification</strong></summary>

#### Connecteur CLI autonome headless / distant

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

#### Commandes de vérification

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

</details>

---

## Structure du monorepo et modèle Open-Core

TBoat suit une architecture stricte **Open-Core unidirectionnelle en 2 dépôts** :
- **Ce dépôt public OSS (`cnny/tboat`)** : Serveur mono-entreprise 100 % open source (`@tboat/server`), application desktop (`@tboat/desktop`), Admin SPA (`@tboat/admin`), connecteur CLI (`@tboat/connector`), protocole (`@tboat/protocol`) et design system (`@tboat/design-system`).
- **Wrapper Cloud privé distinct (`tboat-cloud`)** : Consomme `@tboat/server` et `@tboat/protocol` strictement en aval via des hooks d'extension Open-Core neutres (`TenantResolver`, `QuotaGuard`, `PublicBaseUrlResolver`, `CookieScopeResolver`, `OriginPolicy`, `TenantDbRunner`) pour exploiter le cloud multi-tenant hébergé sur [www.tboat.work](https://www.tboat.work).

| Répertoire | Paquet | Licence (SPDX) | Responsabilité |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | Schémas Zod, normalisation d'URL, activation de fonctionnalités par capacités, manifeste de mise à jour et machine à états de workflow |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | Tokens de design, thèmes, typographie, surfaces et iconographie |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | Démon de nœud personnel local et CLI reliant les agents de développement locaux et MCP |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Plan de contrôle Zero-LLM-Server, API REST/WS/SSE, passerelle `/mcp` et exports de bibliothèque Open-Core |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | Admin SPA (`/admin/`) pour la gouvernance d'équipe, l'approbation/invitation de membres, la revue de Skills et le suivi d'utilisation |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | Atelier Electron multiplateforme avec résilience hors ligne et connecteur embarqué |

---

## Communauté, gouvernance et licence

- **Site officiel** : [https://www.tboat.work](https://www.tboat.work)
- **Console Cloud hébergée** : [https://console.tboat.work](https://console.tboat.work)
- **Releases GitHub** : [https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **Contribuer** : [CONTRIBUTING.md](./CONTRIBUTING.md) · **CLA** : [CLA.md](./CLA.md)
- **Politique de sécurité** : [SECURITY.md](./SECURITY.md) (`security@tboat.work`)
- **Code de conduite** : [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **Journal des modifications** : [CHANGELOG.md](./CHANGELOG.md)
- **Licences** : [LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

L'auto-hébergement de TBoat est gratuit pour les particuliers, les équipes et les entreprises selon ces licences open source. Si vous modifiez des composants sous licence `AGPL-3.0-only` et les rendez accessibles via un réseau, vous devez fournir le code source correspondant sous licence `AGPL-3.0-only`.
