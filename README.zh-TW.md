# TBoat — 多代理 AI 程式開發工作台與 Team Agent

<p align="center">
  <strong>在單一桌面工作台並行驅動 11+ 本地 AI Coding Agent —— 內建研發團隊協作流程與自動演進的企業知識庫。</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work"><img src="https://img.shields.io/badge/Website-tboat.work-0f172a.svg" alt="官方網站" /></a>
  <a href="https://console.tboat.work"><img src="https://img.shields.io/badge/Hosted%20Cloud-console.tboat.work-2563eb.svg" alt="官方託管雲" /></a>
  <a href="https://github.com/cnny/tboat/releases/latest"><img src="https://img.shields.io/github/v/release/cnny/tboat?label=Desktop%20Release&color=0d9488" alt="最新版本下載" /></a>
  <a href="https://github.com/cnny/tboat/actions/workflows/ci.yml"><img src="https://github.com/cnny/tboat/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg" alt="授權條款" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg?logo=node.js&logoColor=white" alt="Node.js >= 22" /></a>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <strong>繁體中文</strong> ·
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
  <a href="https://www.tboat.work">官方網站</a> ·
  <a href="https://console.tboat.work">免費建立雲端團隊</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">下載桌面端</a> ·
  <a href="#self-hosted-deployment-guide">地端自架部署指南</a> ·
  <a href="./CONTRIBUTING.md">參與貢獻</a> ·
  <a href="./SECURITY.md">資安政策</a>
</p>

![TBoat 多代理 AI 程式開發工作台 — 在獨立 Git Worktree 中並行執行跨引擎 Subagent，搭配行內區塊級 Diff 審查](./docs/screenshots/workbench-multi-agent.png)

*由 Codex 在獨立 Git Worktree 中協同 Claude Code 與 Antigravity Subagent 並行開發 —— 整合團隊記憶自動召回、行內 Diff 審查、Git 變更管理、內建終端機與預覽瀏覽器。*

---

## 什麼是 TBoat？

**TBoat** 是一款開源桌面端**多代理（Multi-Agent）AI 程式開發工作台**（設計理念呼應 Orca 與 T3 Code），並從底層為軟體研發團隊打造為完整的 **Team Agent** 協作平台：

1. **多代理 AI 程式開發工作台**：在單一桌面工作空間中並行運作與編排 **11 種內建本地 Coding Agent**（**Codex、Claude Code、Antigravity、Cursor、OpenCode、GitHub Copilot、Kimi Code、Kiro、Hermes、WorkBuddy、Qoder**）以及自訂 **ACP** 代理 —— 原生具備獨立 **Git Worktree** 隔離、跨引擎 Subagent 協作、行內區塊級（hunk）Diff 審查、整合式終端機與內建瀏覽器。
2. **Team Agent — 團隊協作與自動演進的企業知識庫**：讓多代理 AI 開發超越個人效率工具。團隊在置頂的需求群組聊天室中推進以需求為核心的並行工作流（**產品設計 → 前端與後端並行開發 → QA 驗收**）；同時，Agent 會將經過實戰驗證的商業規則、架構決策、避坑經驗與測試作業流程，自動提煉並沉澱為具備權限分層的**團隊記憶知識圖譜（Team Memory Knowledge Graph）**與可複用的**團隊技能（Team Skills）**，再透過 MCP 原生同步至每位成員的本地 Coding Agent。

> **地端優先（Local-First）與 Zero-LLM-Server**：每位成員皆沿用自己既有的本地 CLI 訂閱（BYOS）。所有提示詞、檔案修改、Git Diff 與 API 金鑰都嚴格保留在開發者本機 —— TBoat 伺服器**不儲存任何 LLM API 金鑰**，也絕不託管您的原始碼。

---

## 多代理 AI 程式開發工作台

以單一專注的桌面工作台取代零散的 CLI 分頁與孤立聊天視窗：

- **11 種內建 Coding Agent + 自訂 ACP**：原生支援 **Codex、Claude Code、Antigravity (`agy`)、Cursor、OpenCode、GitHub Copilot、Kimi Code、Kiro、Hermes、WorkBuddy、Qoder**，並可透過 **ACP**（Agent Client Protocol）接入任何自訂代理。可依對話串自由指定 Agent 與模型，或在任務中途切換引擎並自動交接上下文。
- **跨引擎 Subagent 與獨立 Git Worktree 隔離**：在彼此隔離的 **Git Worktree** 中並行執行多個 Coding Agent —— 例如讓 Codex 協調 Claude Code 與 Antigravity 同步實作不同模組，或請第二個引擎在同一階段執行唯讀的程式碼審查。
- **內建 Diff 審查、終端機與瀏覽器**：透過**行內區塊級 Git Diff 審查**逐行檢視異動（支援以單一區塊為單位暫存或捨棄）、在整合式終端機執行測試、於內建瀏覽器預覽地端應用程式（可直接選取頁面 DOM 元素送入對話），並支援將多個儲存庫關聯至同一任務及設定排程巡檢。

![TBoat 多代理供應商管理 — 內建 11 種本地 Coding Agent 與自訂 ACP 整合](./docs/screenshots/multi-agent-providers.png)

*沿用你熟悉的本地 Coding Agent 與個人訂閱 —— 在同一處管理 11 種內建代理、自訂 ACP 代理、即時用量配額與多帳號切換。*

---

## Team Agent：研發團隊並行協作

多數 AI 程式開發工具僅止於單一開發者的筆電。TBoat 在不集中託管程式碼與模型金鑰的前提下，將整支團隊的本地 Agent 圍繞共同的工程需求串聯起來：

- **需求驅動的並行工作流**：將需求拆解為並行階段（**產品設計 → 前端與後端並行開發 → QA 與簽核驗收**），搭配 Sprint 排程、優先權與截止日期管理，在看板上一目了然誰正在實作、誰在等待接續。
- **置頂需求群組聊天室與 `@TBoat Assistant`**：每條需求都擁有專屬的常駐群組聊天室（`distributed_local`），成員與 `@TBoat Assistant` 可在群組內對齊需求範圍、API 欄位命名與驗收條件，開發者則在各自的階段工作階段中於本機專案進行實作。
- **跨階段互動式交接與契約變更通知**：Agent 會隨時維護階段筆記，並為 QA 起草結構化的交接說明。當 API 契約或驗收條件發生異動時，TBoat 只會精準通知受影響的階段，並直接在聊天室中追蹤確認狀態。
- **僅本人可見的本機 AI 預檢（Triage）**：在決定如何回覆團隊之前，可先請本機 Agent 分析同事的訊息或需求異動對自身程式碼庫的影響 —— 分析結果僅您本人可見。

![TBoat 團隊協作 — 含並行階段的需求流水線、置頂需求群組聊天室與互動式階段交接卡](./docs/screenshots/team-requirements-chat.png)

*一條需求，多人並行推進 —— 產品、前端、後端與 QA 在 Sprint 流水線中同步追蹤各階段進度，並於置頂群組聊天室中透過 `@TBoat Assistant` 與跨階段交接卡即時協作。*

---

## 自動演進的企業知識庫

將日常研發工作自然沉澱為持久的團隊智慧，讓工程知識跨 Sprint、跨成員持續複利累積。

### 團隊記憶知識圖譜

- **從真實工作中自動提煉與修訂**：隨著成員完成功能開發、排解串接問題並通過 QA 驗收，Agent 會自動擷取並更新經過驗證的商業規則、架構決策與避坑經驗至共享記憶 —— 完整保留版本歷史、貢獻者來源溯源、爭議標記，以及管理員鎖定與版本還原能力。
- **4 層權限作用域控管**：**個人（Personal）**記憶嚴格保留於本機裝置；**專案（Project）**、**部門（Department）**與**公司（Company）**三層則依成員存取權限分層共享，確保 Agent 只會檢索該成員有權查閱的資訊。
- **雙語混合檢索與機敏資訊掃描器**：內建確定性雙語（CJK + 拉丁語系）384 維混合檢索（`pgvector`）與自動機敏資訊掃描器，在資料寫入共享記憶前主動攔截 API 金鑰與敏感憑證。

![TBoat 企業知識庫 — 橫跨公司、部門與專案層級的互動式團隊記憶知識圖譜](./docs/screenshots/enterprise-knowledge-graph.png)

*在公司、部門與專案層級間視覺化瀏覽與治理即時演進的團隊記憶知識圖譜，支援領域標籤、關聯群集檢索與完整版本溯源。*

### 可複用團隊技能（MCP 漸進式揭露）

- **從驗證步驟沉澱為標準作業手冊**：Agent 可將可重複執行的回歸檢查、發布清單與驗證過的作業流程，封裝為具備版本控制與加密簽章的 **Skill Bundle**，並納入團隊的審查與發布政策治理。
- **感知規則漂移並透過 MCP 原生同步**：每項 Skill 都會關聯其相依的團隊記憶 —— 一旦底層商業規則異動或過期，系統會主動提醒團隊檢視更新；所有技能皆透過 Streamable HTTP **`/mcp`**（漸進式揭露，Progressive Disclosure）隨需提供給每位成員的本地 Coding Agent。

![TBoat 團隊技能庫 — 由 Agent 提煉的可複用團隊技能，包含適用引擎、使用追蹤與關聯團隊記憶](./docs/screenshots/team-skills-library.png)

*一次審核，全員複用 —— 由 Agent 提煉的團隊技能完整追蹤使用成效、連結對應的團隊記憶、封裝可檢視的簽章 Bundle，並透過 MCP 原生同步。*

---

## 地端優先與 Zero-LLM-Server 安全架構

TBoat 的團隊協作與知識庫層在架構上嚴格獨立於您的原始碼與 LLM 計費路徑之外：

| 設計原則 | 運作機制 |
|---|---|
| **Zero-LLM-Server 與 BYOS** | 所有 LLM 提示詞、檔案編輯、Git Diff、終端機指令與瀏覽器預覽，皆**嚴格在開發者本機執行**並沿用既有的 CLI 訂閱。TBoat 伺服器**不儲存任何 LLM API 金鑰**，也絕不接收您的原始碼儲存庫。 |
| **具備離線韌性的桌面端** | 當伺服器暫時中斷或筆電離線時，TBoat Desktop 會平順降級為本機模式 —— 自動忽略無法連線的企業 MCP 端點，不會強制登出或清除本機工作空間，待網路恢復後自動重新連線。 |
| **能力驅動（Capability-Driven）版本相容** | 桌面端可隨時自由升級至最新版本，並透過 `/api/v1/server-info` 回報的能力清單動態控管相依伺服器的功能，讓舊版地端自架伺服器也能立即受惠於用戶端改進。 |
| **零遙測更新檢查機制** | 選用的靜態 `GET https://updates.tboat.work/manifest.json` 版本檢查絕不傳送任何遙測資料。於實體隔離（air-gapped）內部網路環境中，可在**設定 → 系統**關閉更新檢查，或設定 `TBOAT_UPDATE_CHECK_ENABLED=false`（白牌客製編譯可設 `TBOAT_CLOUD_BASE_DOMAIN=""`）。 |

---

## 兩種部署與使用方式

兩種方案皆運作完全相同的開源核心引擎，並連線至同一套 **TBoat Desktop** 桌面端應用程式：

| 部署模式 | 適用對象 | 入口 |
|---|---|---|
| **TBoat 官方託管雲** | 希望零維運、立即取得專屬 HTTPS 工作空間（`https://<company>.tboat.work`）的團隊 | 前往 **[console.tboat.work](https://console.tboat.work)** 建立團隊 · 詳情請見 **[www.tboat.work](https://www.tboat.work)** |
| **開源地端自架（Docker）** | 偏好於自有 VPC、NAS 或內部網路自建部署的企業與個人開發者 | 拉取 `ghcr.io/cnny/tboat-server:latest` 或使用 [`compose.selfhosted.yml`](./compose.selfhosted.yml) 部署 |

---

## 桌面端應用程式安裝

前往 **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)**（亦可從 **[www.tboat.work](https://www.tboat.work)** 進入）下載對應 macOS、Windows 或 Linux 的最新 **TBoat Desktop** 預編譯安裝檔：

| 平台 | 安裝檔 | 安裝步驟 |
|---|---|---|
| **macOS（Apple Silicon `arm64`）** | `TBoat-<version>-mac-arm64.dmg`（或 `.zip`） | 開啟 `.dmg`，將 **TBoat.app** 拖曳至 **應用程式（Applications）** 資料夾後啟動。<br>*（註：在版本尚未進行簽章公證期間，若首次開啟時觸發 macOS Gatekeeper 警告，請執行 `xattr -cr /Applications/TBoat.app` 或對應用程式按右鍵 → 選擇「開啟」一次即可。）* |
| **Windows（`x64`）** | `TBoat-<version>-win-x64.exe` | 執行 NSIS 安裝程式並依照安裝精靈完成設定。 |
| **Linux（`x64`）** | `TBoat-<version>-x86_64.AppImage` *（v0.1.1 檔名為 `*-linux-x86_64.AppImage`）* | 執行 `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage`。 |

### 啟動後連線至工作空間

開啟 **TBoat Desktop** → 點擊 **Connect Workspace（連線工作空間）**，於內建的兩個分頁中擇一連線：
1. **TBoat Cloud（`*.tboat.work`）**：
   - 已有雲端工作空間？輸入您的**公司代碼（Company Code）**（例如輸入 `acme` → 自動對應 `https://acme.tboat.work`）後登入即可。
   - 尚未建立團隊？點擊 **Create Cloud Workspace** 開啟 **[console.tboat.work](https://console.tboat.work)**；佈建完成後點擊 **Open in TBoat Desktop**（`tboat://connect?...`），即可直接跳回桌面端並自動預填工作空間位址與擁有者信箱。
2. **Self-Hosted（地端自架）**：
   - 輸入您的自架伺服器網址（例如 `https://tboat.your-company.com` 或 `http://10.0.0.5:3100`），接著依管理員設定登入、申請註冊（受審核／邀請機制控管）或初始化首位管理員。

<details>
<summary><strong>驗證發行檔校驗碼（選用）</strong></summary>

每個發行版本均隨附 `SHA256SUMS.txt`：

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

</details>

---

<a id="self-hosted-deployment-guide"></a>
## 地端自架部署指南

幾分鐘內即可部署完整的單一公司 TBoat 控制平面（`@tboat/server` + 預編譯管理後台 Admin SPA + 含 `pgvector` 的 PostgreSQL 17 + Redis 7）。

### 環境需求
- 安裝 **Docker Engine 24+** 與 **Docker Compose v2** 的 Linux / macOS 主機
- 最低規格：**2 vCPU / 4 GiB RAM / 20+ GiB SSD**（無需 GPU —— Zero-LLM-Server 架構）

### 步驟 1 — 複製儲存庫與設定環境變數

```bash
git clone https://github.com/cnny/tboat.git
cd tboat
cp .env.selfhosted.example .env.selfhosted
```

編輯 `.env.selfhosted`，將所有預設佔位金鑰替換為隨機強金鑰：

```bash
# 產生隨機強金鑰（資料庫與 Redis 密碼請使用 URL 安全的十六進位字串）
openssl rand -hex 32   # -> COOKIE_SECRET（正式環境強制 >= 32 字元）
openssl rand -hex 16   # -> POSTGRES_PASSWORD
openssl rand -hex 16   # -> REDIS_PASSWORD
```

`.env.selfhosted` 核心設定項目：
- `PUBLIC_SERVER_URL`：使用者與桌面端連線的對外網址（例如 `https://tboat.your-company.com`；亦支援子路徑反向代理，如 `https://intranet.corp.com/tboat`）。
- `TRUST_PROXY`：若同主機前方有 Nginx / Caddy / Traefik 反向代理請設為 `1`（切勿在公開網際網路環境設為無限制的 `true`）。
- `TBOAT_BIND_HOST`：若由同機反向代理終止 TLS，請設為 `127.0.0.1`；若需區域網路直連，則設為 `0.0.0.0`。
- `TBOAT_UPDATE_CHECK_ENABLED`：在實體隔離內部網路中請設為 `false`。

### 步驟 2 — 啟動服務堆疊

**方式 A — 使用 `compose.selfhosted.yml` 建置並啟動（建議）：**

```bash
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

**方式 B — 使用預編譯的多架構 GHCR 映像檔（`linux/amd64` 與 `linux/arm64`）：**

```bash
# 在 .env.selfhosted 中覆寫映像檔位址，或直接拉取啟動：
docker pull ghcr.io/cnny/tboat-server:latest
TBOAT_SERVER_IMAGE=ghcr.io/cnny/tboat-server:latest \
  docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --no-build
```

### 步驟 3 — 完成首位管理員初始化

1. 檢視啟動日誌以取得一次性 **24 小時有效的 `setupToken`**（具備防併發搶佔保護）：
   ```bash
   docker compose -f compose.selfhosted.yml logs -f tboat-server
   ```
2. 在瀏覽器開啟 `${PUBLIC_SERVER_URL}/admin/#/setup`，輸入 `setupToken`、公司名稱與首位 Owner 管理員帳號。
   - 若在完成設定前權杖已過期，可重新產生一組：
     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```
   - 若需在全新資料庫上進行無人值守自動化佈建，也可改在 `.env.selfhosted` 中預先設定 `TBOAT_INITIAL_ADMIN_EMAIL` 與 `TBOAT_INITIAL_ADMIN_PASSWORD`。
3. 驗證服務健康狀態：
   ```bash
   curl -fsS http://127.0.0.1:3100/api/v1/health
   ```

<details>
<summary><strong>步驟 4 — 反向代理與 HTTPS（Caddy / Nginx 範例）</strong></summary>

請務必停用回應緩衝（response buffering），以確保 SSE（`/api/v1/sessions/:id/stream`）與 Streamable HTTP（`/mcp`）能即時串流推送：

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

</details>

<details>
<summary><strong>步驟 5 — 地端自架環境升級與備份</strong></summary>

資料庫結構遷移會在啟動時以冪等方式自動執行（`ensureSchema`），支援跨次版本直接升級：

```bash
# 1. 升級前務必先備份 PostgreSQL
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. 拉取最新版本並重新建置啟動
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</details>

---

## 系統架構總覽

```mermaid
flowchart LR
  subgraph LocalA["開發者 A 本機（單人專屬地端節點）"]
    DesktopA["TBoat Desktop 工作台"]
    ConnA["內嵌 Connector + 本地 CLI (Codex / Claude / agy / ...)"]
    RepoA["本地 Git 儲存庫 + 獨立 Worktrees"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["開發者 B 本機（單人專屬地端節點）"]
    DesktopB["TBoat Desktop 工作台"]
    ConnB["內嵌 Connector + 本地 CLI"]
    RepoB["本地 Git 儲存庫 + 獨立 Worktrees"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["TBoat 控制平面（Zero-LLM-Server）"]
    API["Fastify 5 REST + SSE + WebSocket + Admin SPA"]
    MCP["Streamable HTTP /mcp（漸進式揭露）"]
    Search["確定性 384 維混合檢索 + 機敏掃描器"]
    PG[("PostgreSQL 17 + pgvector")]
    Redis[("Redis 7 (Pub/Sub + 上線狀態)")]
    API <--> PG
    API <--> Redis
    MCP <--> PG
    MCP <--> Search
  end

  DesktopA <-->|"REST / SSE / WS（僅限本人帳號）"| API
  ConnA <-->|"權限受限 MCP Token"| MCP
  DesktopB <-->|"REST / SSE / WS（僅限本人帳號）"| API
  ConnB <-->|"權限受限 MCP Token"| MCP
```

---

## 本地開發快速開始

### 環境需求
- Node.js `>= 22`
- Docker（透過 `compose.yml` 啟動本地開發用 PostgreSQL 17 + Redis 7）
- 至少安裝並登入一個本地 Coding CLI（例如 `codex`、`claude`、`agy`）

```bash
# 1. 啟動後端資料庫並建置所有工作區套件
cp .env.example .env
npm run db:up
npm install
npm run build

# 2. 終端機 1 — 啟動控制平面（http://localhost:3100，管理後台位於 /admin/）
npm run dev:server

# 3. 終端機 2 — 啟動 Electron 桌面端工作台
npm run start:desktop
```

<details>
<summary><strong>選用：獨立無頭／遠端 CLI Connector 與驗證指令</strong></summary>

#### 獨立無頭／遠端 CLI Connector

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

#### 驗證指令

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

</details>

---

## Monorepo 結構與 Open-Core 模式

TBoat 採用嚴格的**單向依賴 Open-Core 雙儲存庫**架構：
- **本公開開源儲存庫（`cnny/tboat`）**：100% 開源的單一公司伺服器（`@tboat/server`）、桌面端應用程式（`@tboat/desktop`）、管理後台 SPA（`@tboat/admin`）、CLI Connector（`@tboat/connector`）、協定層（`@tboat/protocol`）與設計系統（`@tboat/design-system`）。
- **獨立私有雲端封裝儲存庫（`tboat-cloud`）**：僅於下游透過中立的 Open-Core 擴充掛鉤（`TenantResolver`、`QuotaGuard`、`PublicBaseUrlResolver`、`CookieScopeResolver`、`OriginPolicy`、`TenantDbRunner`）引用 `@tboat/server` 與 `@tboat/protocol`，以運作 [www.tboat.work](https://www.tboat.work) 上的多租戶託管雲。

| 目錄 | 套件名稱 | 授權條款 (SPDX) | 職責 |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | Zod 結構定義、URL 正規化、能力功能門控、更新清單、工作流狀態機 |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | 設計權杖（Design tokens）、外觀主題、字體排版、介面層級與圖示系統 |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | 本機個人節點常駐程式與 CLI，負責橋接本地 Coding Agent 與 MCP |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Zero-LLM-Server 控制平面、REST/WS/SSE API、`/mcp` 閘道器與 Open-Core 函式庫匯出 |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | 團隊治理、成員審核／邀請、技能審查與用量統計管理後台 SPA（`/admin/`） |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | 具備離線韌性與內嵌 Connector 的跨平台 Electron 桌面端工作台 |

---

## 社群、治理與授權條款

- **官方網站**：[https://www.tboat.work](https://www.tboat.work)
- **託管雲控制台**：[https://console.tboat.work](https://console.tboat.work)
- **GitHub Releases**：[https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **貢獻指南**：[CONTRIBUTING.md](./CONTRIBUTING.md) · **貢獻者授權協議（CLA）**：[CLA.md](./CLA.md)
- **資安政策**：[SECURITY.md](./SECURITY.md)（`security@tboat.work`）
- **行為準則**：[CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **變更日誌**：[CHANGELOG.md](./CHANGELOG.md)
- **授權條款**：[LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

個人、團隊與企業皆可依上述開源授權條款免費自架使用 TBoat。若您修改了 `AGPL-3.0-only` 元件並透過網路對外提供服務，則須依 `AGPL-3.0-only` 條款提供對應的原始碼。
