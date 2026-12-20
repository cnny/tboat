# TBoat — マルチエージェント AI コーディングワークベンチ & Team Agent

<p align="center">
  <strong>11 種類以上のローカル AI コーディングエージェントを並列実行 —— チームコラボレーションと自動進化するエンタープライズナレッジベースを標準搭載。</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work"><img src="https://img.shields.io/badge/Website-tboat.work-0f172a.svg" alt="公式サイト" /></a>
  <a href="https://console.tboat.work"><img src="https://img.shields.io/badge/Hosted%20Cloud-console.tboat.work-2563eb.svg" alt="ホステッドクラウド" /></a>
  <a href="https://github.com/cnny/tboat/releases/latest"><img src="https://img.shields.io/github/v/release/cnny/tboat?label=Desktop%20Release&color=0d9488" alt="最新リリース" /></a>
  <a href="https://github.com/cnny/tboat/actions/workflows/ci.yml"><img src="https://github.com/cnny/tboat/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg" alt="ライセンス" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg?logo=node.js&logoColor=white" alt="Node.js >= 22" /></a>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./README.zh-TW.md">繁體中文</a> ·
  <strong>日本語</strong> ·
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
  <a href="https://www.tboat.work">公式サイト</a> ·
  <a href="https://console.tboat.work">無料クラウドチームを作成</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">デスクトップアプリをダウンロード</a> ·
  <a href="#self-hosted-deployment-guide">セルフホスト導入ガイド</a> ·
  <a href="./CONTRIBUTING.md">コントリビューション</a> ·
  <a href="./SECURITY.md">セキュリティ</a>
</p>

![TBoat マルチエージェント AI コーディングワークベンチ — 分離された Git worktree 上でのクロスエンジン・サブエージェント並列実行とインラインハンク Diff レビュー](./docs/screenshots/workbench-multi-agent.png)

*分離された Git worktree 上で Codex が Claude Code と Antigravity のサブエージェントを並列オーケストレーション —— チームメモリの自動参照、インライン Diff レビュー、Git 変更管理、統合ターミナル、内蔵ブラウザを 1 つの画面に集約しています。*

---

## TBoat とは？

**TBoat** は、ソフトウェア開発チーム向けの **Team Agent** としてゼロから設計された、オープンソースのデスクトップ型**マルチエージェント AI コーディングワークベンチ**（Orca や T3 Code の思想を受け継ぐ体験）です。

1. **マルチエージェント AI コーディングワークベンチ**：1 つのデスクトップワークスペース上で、**11 種類の内蔵ローカルコーディングエージェント**（**Codex、Claude Code、Antigravity、Cursor、OpenCode、GitHub Copilot、Kimi Code、Kiro、Hermes、WorkBuddy、Qoder**）およびカスタム **ACP** エージェントを並列実行・オーケストレーションできます。分離された **Git worktree**、クロスエンジンのサブエージェント連携、インラインのハンク単位 Diff レビュー、統合ターミナル、内蔵ブラウザを標準で備えています。
2. **Team Agent — チームコラボレーション＆自動進化するエンタープライズナレッジベース**：マルチエージェント開発を個人用途からチーム全体の協働へと拡張します。ピン留めされた要件グループチャットを軸に要件駆動の並列ワークフロー（**プロダクト設計 → フロントエンド＆バックエンド並列開発 → QA**）を進行できるほか、検証済みの業務ルール、アーキテクチャ上の意思決定、ハマりどころ、実証済みプレイブックをエージェントが自動的に抽出し、アクセス権限付き**チームメモリ・ナレッジグラフ（Team Memory Knowledge Graph）**と再利用可能な**チームスキル（Team Skills）**として蓄積します。蓄積された知見は MCP 経由で各メンバーのローカルエージェントへネイティブに同期されます。

> **ローカルファースト＆Zero-LLM-Server**：各メンバーは既存のローカル CLI サブスクリプション（BYOS）をそのまま利用します。プロンプト、ファイル編集、Git Diff、API キーはすべて開発者の手元のマシン内に厳格にとどまり、TBoat サーバーは **LLM API キーを一切保持せず**、ソースコードも保存しません。

---

## マルチエージェント AI コーディングワークベンチ

散らばった CLI タブや孤立したチャットウィンドウを行き来する代わりに、作業に集中できる 1 つのデスクトップワークベンチで完結します。

- **11 種類の内蔵コーディングエージェント + カスタム ACP**：**Codex、Claude Code、Antigravity (`agy`)、Cursor、OpenCode、GitHub Copilot、Kimi Code、Kiro、Hermes、WorkBuddy、Qoder** に標準対応し、**ACP**（Agent Client Protocol）経由で任意のカスタムエージェントも追加できます。スレッドごとにエージェントとモデルを選択でき、会話の途中でコンテキストを自動引き継ぎしながらエージェントを切り替えることも可能です。
- **クロスエンジン・サブエージェント＆分離 Git worktree**：個別の **Git worktree** 内で複数のコーディングエージェントを並列稼働できます。たとえば Codex を起点に Claude Code と Antigravity へ並列実装を任せたり、同一ステージ内で別エージェントに読み取り専用のコードレビューを依頼したりできます。
- **内蔵 Diff レビュー、ターミナル＆ブラウザ**：**インラインのハンク単位 Git Diff レビュー**で変更を 1 行ずつ精査（ハンク単位のステージングや破棄に対応）し、統合ターミナルでテストを実行し、内蔵ブラウザでローカルアプリをプレビュー（画面上の DOM 要素をそのままチャットへ送信可能）できます。1 つのタスクに複数リポジトリを紐付けたり、エージェントの定期チェックをスケジュールしたりすることも可能です。

![TBoat マルチエージェントプロバイダー — 11 種類の内蔵ローカルコーディングエージェントとカスタム ACP 連携](./docs/screenshots/multi-agent-providers.png)

*使い慣れたローカルコーディングエージェントと契約サブスクリプションをそのまま活用 —— 11 種類の内蔵プロバイダー、カスタム ACP エージェント、リアルタイムの使用量クォータ、複数アカウントを一元管理できます。*

---

## Team Agent：エンジニアリングチームの並列コラボレーション

ほとんどの AI コーディングツールは開発者個人の PC の中で完結してしまいます。TBoat はコードやモデルキーをサーバーに集約することなく、共通の開発要件を軸にチーム全員のローカルエージェントを連携させます。

- **要件駆動の並列ワークフロー**：1 つの要件を並列ステージ（**プロダクト設計 → フロントエンド＆バックエンド並列開発 → QA＆承認**）に分解し、スプリント計画、優先度、期日とあわせて、誰が実装中で誰が待機しているかをボード上でリアルタイムに把握できます。
- **ピン留めされた要件グループチャット＆`@TBoat Assistant`**：すべての要件に永続的なグループチャット（`distributed_local`）が紐付きます。メンバーと `@TBoat Assistant` がスコープや API フィールド名、受け入れ基準をすり合わせる一方で、各開発者はそれぞれのステージセッション上でローカル実装を進められます。
- **インタラクティブなステージ間ハンドオフ＆API 契約変更アラート**：エージェントがステージノートを最新に保ち、QA 向けの構造化されたハンドオフを作成します。API 契約や受け入れ基準が変更された際は、影響を受けるステージにのみ通知が届き、チャット上でそのまま確認状況を追跡できます。
- **プライベートなローカル AI トリアージ**：チームメイトからのメッセージや要件変更が自分のコードベースにどう影響するかをローカルエージェントに質問できます。分析結果は本人にのみ表示されるため、内容を踏まえてからチームへの返信を判断できます。

![TBoat チームコラボレーション — 並列ステージを備えた要件パイプライン、ピン留めされた要件グループチャット、インタラクティブなステージハンドオフカード](./docs/screenshots/team-requirements-chat.png)

*1 つの要件をチーム全員で並列構築 —— プロダクト、フロントエンド、バックエンド、QA がスプリントパイプライン上で各ステージを追跡しながら、ピン留めグループチャットで `@TBoat Assistant` やステージ間ハンドオフを活用して協働します。*

---

## 自動進化するエンタープライズナレッジベース

日々のエンジニアリング業務を耐久性のあるチーム知性へと変換し、スプリントやメンバーをまたいで自動的に複利のように積み上げます。

### チームメモリ・ナレッジグラフ

- **実務から自動で抽出・改訂**：機能実装、結合課題の解決、QA 通過といった日々の開発活動を通じて、検証済みの業務ルール、アーキテクチャ決定、落とし穴をエージェントが自動的に抽出・改訂し、共有メモリへ反映します。完全なバージョン履歴、コントリビューターの来歴追跡、異議フラグ、管理者によるロック／復元にも対応しています。
- **4 層のスコープ権限管理**：**個人（Personal）**メモリはデバイス内に厳格に保存されます。**プロジェクト（Project）**・**部門（Department）**・**全社（Company）**の各レイヤーはメンバーごとのアクセス範囲に応じて共有され、エージェントは各メンバーに閲覧権限がある情報のみを検索します。
- **バイリンガル・ハイブリッド検索＆シークレットスキャナー**：決定論的なバイリンガル（CJK + ラテン文字）384 次元ハイブリッド検索（`pgvector`）と自動シークレットスキャナーを内蔵しており、機密認証情報が共有メモリに登録される前にブロックします。

![TBoat エンタープライズナレッジベース — 全社・部門・プロジェクト層にまたがるインタラクティブなチームメモリ・ナレッジグラフ](./docs/screenshots/enterprise-knowledge-graph.png)

*全社・部門・プロジェクトの各階層にわたるライブなチームメモリ・ナレッジグラフを探索・ガバナンス管理できます。ドメインタグ、関連クラスタ、完全なバージョン来歴も確認可能です。*

### 再利用可能なチームスキル（MCP プログレッシブディスクロージャー）

- **検証済み手順を公開プレイブックへ**：再現性のあるリグレッション確認、リリースチェックリスト、検証済みワークフローを、バージョン管理と暗号署名が施された **Skill Bundle** としてエージェントが整備し、チームのレビュー・公開ポリシーのもとで運用できます。
- **ドリフト検知＆MCP によるネイティブ同期**：各スキルは依存しているチームメモリと紐付いており、前提となる業務ルールが変更・失効すると自動的にチームへレビューを促します。スキルは Streamable HTTP **`/mcp`**（Progressive Disclosure）経由で、すべてのメンバーのローカルコーディングエージェントへオンデマンド配信されます。

![TBoat チームスキルライブラリ — エージェントが抽出した再利用可能なチームスキル、対象エンジン、利用状況トラッキング、紐付けられたチームメモリ](./docs/screenshots/team-skills-library.png)

*一度承認すればどこでも再利用 —— エージェントが抽出したチームスキルは利用実績を追跡し、チームメモリと連携し、検証可能な署名済みバンドルとして MCP 経由でネイティブ同期されます。*

---

## ローカルファースト＆Zero-LLM-Server セキュリティ

TBoat のコラボレーション層とナレッジ層は、ソースコードおよび LLM 課金経路から完全に切り離されるよう設計されています。

| 原則 | TBoat の仕組み |
|---|---|
| **Zero-LLM-Server & BYOS** | すべての LLM プロンプト、ファイル編集、Git Diff、ターミナルコマンド、ブラウザプレビューは、既存の CLI サブスクリプションのもとで**開発者自身のマシン内のみで実行**されます。TBoat サーバーは **LLM API キーを一切保存せず**、ソースリポジトリを受け取ることもありません。 |
| **オフライン耐性のあるデスクトップ** | サーバーが停止したり PC がオフラインになったりしても、TBoat Desktop は自動的にローカルモードへ優雅に縮退します。到達不能なエンタープライズ MCP エンドポイントのみを除外し、ログアウトやローカルワークスペースの消去は行わず、復旧後に自動再接続します。 |
| **ケイパビリティ駆動の互換性** | デスクトップクライアントは常に自由に最新化でき、`/api/v1/server-info` の capabilities に基づいてサーバー依存機能を動的に制御します。そのため、古いセルフホストサーバー環境でもクライアント側の改善を即座に享受できます。 |
| **ゼロテレメトリのアップデート運用** | 任意の静的チェック `GET https://updates.tboat.work/manifest.json` はテレメトリを一切送信しません。エアギャップな閉域イントラネットでは、**Settings → System** から無効化するか `TBOAT_UPDATE_CHECK_ENABLED=false` を設定してください（ホワイトラベルビルド時は `TBOAT_CLOUD_BASE_DOMAIN=""` を指定可能）。 |

---

## 2 つの利用スタイル

どちらの方式でも同一のオープンソースコアエンジンが動作し、同じ **TBoat Desktop** アプリから接続できます。

| デプロイモデル | おすすめの用途 | エントリーポイント |
|---|---|---|
| **TBoat Hosted Cloud** | 運用負荷ゼロで即座に HTTPS ワークスペース（`https://<company>.tboat.work`）を使い始めたいチーム | **[console.tboat.work](https://console.tboat.work)** でチームを作成 · 詳細は **[www.tboat.work](https://www.tboat.work)** |
| **セルフホスト・オープンソース（Docker）** | 自社 VPC、NAS、イントラネット内に構築したい企業や個人開発者 | `ghcr.io/cnny/tboat-server:latest` を取得、または [`compose.selfhosted.yml`](./compose.selfhosted.yml) でデプロイ |

---

## デスクトップアプリのインストール

macOS・Windows・Linux 向けの最新 **TBoat Desktop** プリビルドインストーラーを **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)**（**[www.tboat.work](https://www.tboat.work)** からもリンクしています）からダウンロードしてください。

| プラットフォーム | アーティファクト | インストール手順 |
|---|---|---|
| **macOS（Apple Silicon `arm64`）** | `TBoat-<version>-mac-arm64.dmg`（または `.zip`） | `.dmg` を開き、**TBoat.app** を **Applications** フォルダにドラッグして起動します。<br>*（注：未署名リリース期間中に初回起動で macOS Gatekeeper の警告が出た場合は、`xattr -cr /Applications/TBoat.app` を実行するか、右クリック →「開く」を一度実行してください。）* |
| **Windows（`x64`）** | `TBoat-<version>-win-x64.exe` | NSIS インストーラーを実行し、セットアップウィザードに従ってインストールします。 |
| **Linux（`x64`）** | `TBoat-<version>-x86_64.AppImage` *（v0.1.1 は `*-linux-x86_64.AppImage`）* | `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage` を実行します。 |

### 起動後に TBoat Desktop を接続する

**TBoat Desktop** を起動し、**Connect Workspace** をクリックして 2 つのタブから選択します。
1. **TBoat Cloud（`*.tboat.work`）**：
   - すでにクラウドワークスペースをお持ちの場合は、短縮の **Company Code**（例：`acme` → `https://acme.tboat.work`）を入力してサインインします。
   - 新規チームの場合は **Create Cloud Workspace** をクリックして **[console.tboat.work](https://console.tboat.work)** を開きます。プロビジョニング完了後に **Open in TBoat Desktop**（`tboat://connect?...`）をクリックすると、ワークスペースとオーナーのメールアドレスが自動入力された状態でデスクトップアプリへ戻ります。
2. **Self-Hosted**：
   - セルフホストサーバーの URL（例：`https://tboat.your-company.com` または `http://10.0.0.5:3100`）を入力し、サインイン、アカウント登録（管理者の承認／招待ポリシーに従う）、または初回管理者の初期化を行います。

<details>
<summary><strong>リリースチェックサムの検証（任意）</strong></summary>

すべてのリリースに `SHA256SUMS.txt` が同梱されています。

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

</details>

---

<a id="self-hosted-deployment-guide"></a>
## セルフホスト導入ガイド

単一企業向けの完全な TBoat コントロールプレーン（`@tboat/server` + ビルド済み Admin SPA + `pgvector` 付き PostgreSQL 17 + Redis 7）を数分でデプロイできます。

### 前提条件
- **Docker Engine 24+** および **Docker Compose v2** がインストールされた Linux / macOS ホスト
- 最小スペック：**2 vCPU / 4 GiB RAM / 20+ GiB SSD**（Zero-LLM-Server のため GPU 不要）

### ステップ 1 — リポジトリ取得と環境変数の設定

```bash
git clone https://github.com/cnny/tboat.git
cd tboat
cp .env.selfhosted.example .env.selfhosted
```

`.env.selfhosted` を編集し、すべてのプレースホルダーシークレットを置き換えます。

```bash
# 強力なランダムシークレットを生成（DB / Redis パスワードは URL セーフな hex 文字列を使用）
openssl rand -hex 32   # -> COOKIE_SECRET（本番環境では 32 文字以上必須）
openssl rand -hex 16   # -> POSTGRES_PASSWORD
openssl rand -hex 16   # -> REDIS_PASSWORD
```

`.env.selfhosted` の主な設定項目：
- `PUBLIC_SERVER_URL`：ユーザーやデスクトップクライアントからアクセスする外部 URL（例：`https://tboat.your-company.com`、`https://intranet.corp.com/tboat` のようなサブパス型リバースプロキシにも対応）。
- `TRUST_PROXY`：同一ホスト上の Nginx / Caddy / Traefik の背後に配置する場合は `1` を設定します（公開インターネット上では無制限の `true` を絶対に指定しないでください）。
- `TBOAT_BIND_HOST`：同一マシン上のリバースプロキシで TLS 終端する場合は `127.0.0.1`、LAN から直接アクセスする場合は `0.0.0.0` を設定します。
- `TBOAT_UPDATE_CHECK_ENABLED`：エアギャップな閉域イントラネットでは `false` に設定します。

### ステップ 2 — スタックの起動

**オプション A — `compose.selfhosted.yml` でビルド＆起動（推奨）：**

```bash
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

**オプション B — ビルド済みマルチアーキテクチャ GHCR イメージ（`linux/amd64` & `linux/arm64`）を使用：**

```bash
# .env.selfhosted でイメージを上書きするか、直接 pull して起動：
docker pull ghcr.io/cnny/tboat-server:latest
TBOAT_SERVER_IMAGE=ghcr.io/cnny/tboat-server:latest \
  docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --no-build
```

### ステップ 3 — 初回管理者の初期化を完了する

1. 起動ログを確認し、ワンタイムの **24 時間有効な `setupToken`**（同時アクセスによる乗っ取り防止機能付き）を取得します。
   ```bash
   docker compose -f compose.selfhosted.yml logs -f tboat-server
   ```
2. ブラウザで `${PUBLIC_SERVER_URL}/admin/#/setup` を開き、`setupToken`、会社名、最初の Owner 管理者アカウントを入力します。
   - セットアップ完了前にトークンの有効期限が切れた場合は、新しいトークンを再発行できます。
     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```
   - 新規データベースに対するヘッドレス自動プロビジョニングでは、代わりに `.env.selfhosted` に `TBOAT_INITIAL_ADMIN_EMAIL` と `TBOAT_INITIAL_ADMIN_PASSWORD` を設定することもできます。
3. ヘルスチェックを実行します。
   ```bash
   curl -fsS http://127.0.0.1:3100/api/v1/health
   ```

<details>
<summary><strong>ステップ 4 — リバースプロキシ＆HTTPS（Caddy / Nginx の設定例）</strong></summary>

SSE（`/api/v1/sessions/:id/stream`）と Streamable HTTP（`/mcp`）が遅延なくストリーム配信されるよう、レスポンスバッファリングを必ず無効化してください。

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

</details>

<details>
<summary><strong>ステップ 5 — セルフホスト環境のアップグレードとバックアップ</strong></summary>

スキーママイグレーションは起動時に冪等に自動実行されるため（`ensureSchema`）、マイナーバージョン間の直接アップグレードに対応しています。

```bash
# 1. アップグレード前に必ず PostgreSQL をバックアップする
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. 最新リリースを取得して再起動する
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</details>

---

## アーキテクチャ概要

```mermaid
flowchart LR
  subgraph LocalA["開発者 A のマシン（シングルオーナー個人ノード）"]
    DesktopA["TBoat Desktop ワークベンチ"]
    ConnA["内蔵 Connector + ローカル CLI (Codex / Claude / agy / ...)"]
    RepoA["ローカル Git リポジトリ + Worktrees"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["開発者 B のマシン（シングルオーナー個人ノード）"]
    DesktopB["TBoat Desktop ワークベンチ"]
    ConnB["内蔵 Connector + ローカル CLI"]
    RepoB["ローカル Git リポジトリ + Worktrees"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["TBoat コントロールプレーン (Zero-LLM-Server)"]
    API["Fastify 5 REST + SSE + WebSocket + Admin SPA"]
    MCP["Streamable HTTP /mcp (Progressive Disclosure)"]
    Search["決定論的 384d ハイブリッド検索 + シークレットスキャナー"]
    PG[("PostgreSQL 17 + pgvector")]
    Redis[("Redis 7 (Pub/Sub + プレゼンス)")]
    API <--> PG
    API <--> Redis
    MCP <--> PG
    MCP <--> Search
  end

  DesktopA <-->|"REST / SSE / WS（本人のアカウントのみ）"| API
  ConnA <-->|"スコープ制限付き MCP トークン"| MCP
  DesktopB <-->|"REST / SSE / WS（本人のアカウントのみ）"| API
  ConnB <-->|"スコープ制限付き MCP トークン"| MCP
```

---

## ローカル開発クイックスタート

### 前提条件
- Node.js `>= 22`
- Docker（`compose.yml` 経由でローカルの PostgreSQL 17 + Redis 7 を起動）
- 少なくとも 1 つのローカルコーディング CLI がインストール・サインイン済みであること（例：`codex`、`claude`、`agy`）

```bash
# 1. データベースを起動し、全ワークスペースをビルド
cp .env.example .env
npm run db:up
npm install
npm run build

# 2. ターミナル 1 — コントロールプレーンを起動（http://localhost:3100、管理画面は /admin/）
npm run dev:server

# 3. ターミナル 2 — Electron デスクトップワークベンチを起動
npm run start:desktop
```

<details>
<summary><strong>任意：スタンドアロン・ヘッドレス／リモート CLI Connector および検証コマンド</strong></summary>

#### スタンドアロン・ヘッドレス／リモート CLI Connector

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

#### 検証コマンド

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

</details>

---

## モノレポ構成と Open-Core モデル

TBoat は厳格な**一方向 Open-Core 2 リポジトリ**構成を採用しています。
- **本公開 OSS リポジトリ（`cnny/tboat`）**：100% オープンソースの単一企業サーバー（`@tboat/server`）、デスクトップアプリ（`@tboat/desktop`）、Admin SPA（`@tboat/admin`）、CLI Connector（`@tboat/connector`）、プロトコル（`@tboat/protocol`）、デザインシステム（`@tboat/design-system`）。
- **独立したプライベートクラウドラッパー（`tboat-cloud`）**：中立的な Open-Core 拡張フック（`TenantResolver`、`QuotaGuard`、`PublicBaseUrlResolver`、`CookieScopeResolver`、`OriginPolicy`、`TenantDbRunner`）のみを通じて下流で `@tboat/server` と `@tboat/protocol` を利用し、[www.tboat.work](https://www.tboat.work) のマルチテナント・ホステッドクラウドを運用しています。

| ディレクトリ | パッケージ | ライセンス (SPDX) | 役割 |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | Zod スキーマ、URL 正規化、ケイパビリティ機能制御、アップデートマニフェスト、ワークフローステートマシン |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | デザイントークン、スキン、タイポグラフィ、サーフェス、アイコン体系 |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | ローカルコーディングエージェントと MCP を橋渡しする個人ノード向けデーモン＆CLI |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Zero-LLM-Server コントロールプレーン、REST/WS/SSE API、`/mcp` ゲートウェイ、Open-Core ライブラリエクスポート |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | チームガバナンス、メンバー承認／招待、スキル審査、利用状況確認のための Admin SPA（`/admin/`） |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | オフライン耐性と内蔵 Connector を備えたクロスプラットフォーム Electron ワークベンチ |

---

## コミュニティ、ガバナンス、ライセンス

- **公式サイト**：[https://www.tboat.work](https://www.tboat.work)
- **ホステッドクラウドコンソール**：[https://console.tboat.work](https://console.tboat.work)
- **GitHub Releases**：[https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **コントリビューション**：[CONTRIBUTING.md](./CONTRIBUTING.md) · **CLA**：[CLA.md](./CLA.md)
- **セキュリティポリシー**：[SECURITY.md](./SECURITY.md)（`security@tboat.work`）
- **行動規範**：[CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **変更履歴**：[CHANGELOG.md](./CHANGELOG.md)
- **ライセンス**：[LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

個人・チーム・企業による TBoat のセルフホスト利用は、これらのオープンソースライセンスのもとで無料です。`AGPL-3.0-only` コンポーネントを改変してネットワーク経由で利用可能にする場合は、`AGPL-3.0-only` に従い該当するソースコードを提供する必要があります。
