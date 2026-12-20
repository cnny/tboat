# TBoat — 멀티 에이전트 AI 코딩 워크벤치 & Team Agent

<p align="center">
  <strong>11개 이상의 로컬 AI 코딩 에이전트를 병렬로 실행하세요 — 내장 팀 협업과 자동 진화하는 엔터프라이즈 지식 베이스까지 하나로.</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work"><img src="https://img.shields.io/badge/Website-tboat.work-0f172a.svg" alt="공식 웹사이트" /></a>
  <a href="https://console.tboat.work"><img src="https://img.shields.io/badge/Hosted%20Cloud-console.tboat.work-2563eb.svg" alt="호스티드 클라우드" /></a>
  <a href="https://github.com/cnny/tboat/releases/latest"><img src="https://img.shields.io/github/v/release/cnny/tboat?label=Desktop%20Release&color=0d9488" alt="최신 릴리스" /></a>
  <a href="https://github.com/cnny/tboat/actions/workflows/ci.yml"><img src="https://github.com/cnny/tboat/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg" alt="라이선스" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg?logo=node.js&logoColor=white" alt="Node.js >= 22" /></a>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./README.zh-TW.md">繁體中文</a> ·
  <a href="./README.ja.md">日本語</a> ·
  <strong>한국어</strong> ·
  <a href="./README.es.md">Español</a><br />
  <a href="./README.fr.md">Français</a> ·
  <a href="./README.de.md">Deutsch</a> ·
  <a href="./README.pt-BR.md">Português (Brasil)</a> ·
  <a href="./README.ru.md">Русский</a> ·
  <a href="./README.it.md">Italiano</a> ·
  <a href="./README.ar.md">العربية</a>
</p>

<p align="center">
  <a href="https://www.tboat.work">공식 웹사이트</a> ·
  <a href="https://console.tboat.work">무료 클라우드 팀 만들기</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">데스크톱 앱 다운로드</a> ·
  <a href="#self-hosted-deployment-guide">셀프 호스팅 배포 가이드</a> ·
  <a href="./CONTRIBUTING.md">기여하기</a> ·
  <a href="./SECURITY.md">보안</a>
</p>

![TBoat 멀티 에이전트 AI 코딩 워크벤치 — 격리된 Git 워크트리에서 병렬로 실행되는 크로스 엔진 서브에이전트와 인라인 헝크 Diff 리뷰](./docs/screenshots/workbench-multi-agent.png)

*격리된 Git 워크트리에서 Codex가 Claude Code와 Antigravity 서브에이전트를 병렬로 오케스트레이션하는 화면 — 자동 호출된 팀 메모리, 인라인 Diff 리뷰, Git 변경 내역, 통합 터미널, 내장 브라우저를 한곳에서 제공합니다.*

---

## TBoat이란 무엇인가요?

**TBoat**은 소프트웨어 개발 팀을 위한 **Team Agent**로 처음부터 설계된 오픈소스 데스크톱 **멀티 에이전트 AI 코딩 워크벤치**(Orca 및 T3 Code의 철학을 계승)입니다.

1. **멀티 에이전트 AI 코딩 워크벤치**: 하나의 데스크톱 워크스페이스에서 **11개의 내장 로컬 코딩 에이전트**(**Codex, Claude Code, Antigravity, Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**)와 커스텀 **ACP** 에이전트를 병렬로 실행하고 오케스트레이션합니다. 격리된 **Git 워크트리(Git worktree)**, 크로스 엔진 서브에이전트, 인라인 헝크(hunk) 단위 Diff 리뷰, 통합 터미널, 내장 브라우저를 기본 제공합니다.
2. **Team Agent — 팀 협업 및 자동 진화하는 엔터프라이즈 지식 베이스**: 멀티 에이전트 코딩을 개인 생산성 도구를 넘어 팀 단위 협업으로 확장합니다. 팀은 고정된 요구사항 그룹 채팅에서 요구사항 중심의 병렬 워크플로(**기획(Product) → 프론트엔드 & 백엔드 병렬 개발 → QA**)를 조율하고, 에이전트는 검증된 비즈니스 규칙, 아키텍처 결정, 주의사항(pitfalls), 검증된 플레이북을 자동으로 정제하여 권한이 분리된 **팀 메모리 지식 그래프(Team Memory Knowledge Graph)**와 재사용 가능한 **팀 스킬(Team Skills)**로 축적합니다. 이 지식은 MCP를 통해 모든 팀원의 로컬 코딩 에이전트에 네이티브하게 동기화됩니다.

> **로컬 퍼스트 & Zero-LLM-Server**: 모든 팀원은 기존에 사용 중인 본인의 로컬 CLI 구독(BYOS)을 그대로 사용합니다. 프롬프트, 파일 수정, Git Diff, API 키는 전적으로 각 개발자의 로컬 머신에만 머무릅니다. TBoat 서버는 **LLM API 키를 전혀 보관하지 않으며** 소스 코드도 절대 저장하지 않습니다.

---

## 멀티 에이전트 AI 코딩 워크벤치

흩어진 CLI 탭과 고립된 채팅 창을 오가는 대신, 집중할 수 있는 하나의 데스크톱 워크벤치를 사용해 보세요.

- **11개 내장 코딩 에이전트 + 커스텀 ACP**: **Codex, Claude Code, Antigravity (`agy`), Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**를 기본 연결할 수 있으며, **ACP**(Agent Client Protocol)를 통해 어떤 커스텀 에이전트든 추가할 수 있습니다. 스레드마다 에이전트와 모델을 자유롭게 선택하고, 대화 도중에도 자동 컨텍스트 핸드오프로 에이전트를 전환할 수 있습니다.
- **크로스 엔진 서브에이전트 & 격리된 Git 워크트리**: 분리된 **Git 워크트리**에서 여러 코딩 에이전트를 병렬로 실행합니다. 예를 들어 Codex가 Claude Code와 Antigravity를 조율해 기능을 병렬 구현하게 하거나, 같은 단계에서 다른 에이전트에게 읽기 전용 코드 리뷰를 요청할 수 있습니다.
- **내장 Diff 리뷰, 터미널 및 브라우저**: **인라인 헝크 단위 Git Diff 리뷰**로 변경 사항을 한 줄씩 검토(개별 헝크 스테이징 또는 되돌리기)하고, 통합 터미널에서 테스트를 실행하며, 내장 브라우저에서 로컬 앱을 미리 봅니다(페이지 DOM 요소를 채팅으로 바로 전송 가능). 하나의 작업에 여러 저장소를 연결하고 주기적인 에이전트 점검을 예약할 수도 있습니다.

![TBoat 멀티 에이전트 프로바이더 — 11개의 내장 로컬 코딩 에이전트 및 커스텀 ACP 연동](./docs/screenshots/multi-agent-providers.png)

*이미 보유한 로컬 코딩 에이전트와 구독을 그대로 활용하세요 — 11개 내장 프로바이더, 커스텀 ACP 에이전트, 실시간 사용량 쿼터, 다중 계정을 한곳에서 관리할 수 있습니다.*

---

## Team Agent: 병렬 엔지니어링 협업

대부분의 AI 코딩 도구는 개발자 한 명의 노트북 안에서 멈춥니다. TBoat은 코드나 모델 키를 중앙에 집중시키지 않으면서도, 팀 전체의 로컬 에이전트를 공통 엔지니어링 요구사항 중심으로 연결합니다.

- **요구사항 기반 병렬 워크플로**: 하나의 요구사항을 병렬 단계(**제품 설계 → 프론트엔드 & 백엔드 병렬 개발 → QA 및 최종 승인**)로 나누고, 스프린트 계획, 우선순위, 마감일과 함께 누가 구현 중이고 누가 대기 중인지 보드에서 실시간으로 파악합니다.
- **고정된 요구사항 그룹 채팅 및 `@TBoat Assistant`**: 모든 요구사항에는 영구적인 그룹 채팅(`distributed_local`)이 제공됩니다. 팀원들과 `@TBoat Assistant`가 범위, API 필드명, 인수 조건을 조율하는 동안 개발자는 각자의 단계 세션에서 로컬 환경에 직접 구현합니다.
- **인터랙티브 단계 간 핸드오프 & 계약 변경 알림**: 에이전트가 단계별 노트를 최신 상태로 유지하고 QA를 위한 구조화된 핸드오프 초안을 작성합니다. API 계약이나 인수 조건이 변경되면 영향을 받는 단계에만 알림을 보내고 채팅에서 바로 확인 상태를 추적합니다.
- **프라이빗 로컬 AI 트리아지**: 동료의 메시지나 요구사항 변경이 내 코드베이스에 어떤 영향을 미치는지 로컬 에이전트에게 먼저 물어보세요. 분석 결과는 본인에게만 보이므로 내용을 검토한 뒤 팀에 어떻게 답변할지 결정할 수 있습니다.

![TBoat 팀 협업 — 병렬 단계를 갖춘 요구사항 파이프라인, 고정된 요구사항 그룹 채팅, 인터랙티브 단계 핸드오프 카드](./docs/screenshots/team-requirements-chat.png)

*하나의 요구사항을 병렬로 완성합니다 — 기획, 프론트엔드, 백엔드, QA가 스프린트 파이프라인에서 단계를 추적하며 고정 그룹 채팅의 `@TBoat Assistant` 및 단계 간 핸드오프 카드로 협업합니다.*

---

## 자동 진화하는 엔터프라이즈 지식 베이스

매일의 엔지니어링 작업을 스프린트와 팀원을 거쳐 복리처럼 축적되는 지속 가능한 팀 지식으로 전환합니다.

### 팀 메모리 지식 그래프

- **실제 업무에서 자동으로 정제 및 갱신**: 팀원들이 기능을 구현하고 연동 이슈를 해결하며 QA를 통과할 때마다, 에이전트가 검증된 비즈니스 규칙, 아키텍처 결정, 실수 사례를 자동으로 포착하고 개정해 공유 메모리에 반영합니다. 전체 버전 이력, 기여자 출처 추적, 이의 제기 표시, 관리자의 잠금/복원 기능을 제공합니다.
- **4계층 스코프 권한 제어**: **개인(Personal)** 메모리는 철저히 사용자 기기에만 보관됩니다. **프로젝트(Project)**, **부서(Department)**, **전사(Company)** 계층은 각 구성원의 접근 권한 범위에 따라 공유되므로, 에이전트는 해당 팀원이 열람할 수 있는 지식만 검색합니다.
- **이중 언어 하이브리드 검색 및 시크릿 스캐너**: 결정론적 이중 언어(CJK + 라틴 문자) 384차원 하이브리드 검색(`pgvector`)과 자동 시크릿 스캐너를 내장해, 민감한 자격 증명이 공유 메모리에 유입되기 전에 차단합니다.

![TBoat 엔터프라이즈 지식 베이스 — 전사, 부서, 프로젝트 계층으로 범위가 지정된 인터랙티브 팀 메모리 지식 그래프](./docs/screenshots/enterprise-knowledge-graph.png)

*전사, 부서, 프로젝트 계층 전반에 걸쳐 실시간으로 축적되는 팀 메모리 지식 그래프를 탐색하고 관리하세요. 도메인 태그, 연관 클러스터, 전체 버전 이력을 한눈에 확인할 수 있습니다.*

### 재사용 가능한 팀 스킬(MCP 점진적 공개)

- **검증된 절차를 공식 플레이북으로**: 에이전트가 반복적인 회귀 테스트, 릴리스 체크리스트, 검증된 워크플로를 버전 관리와 암호화 서명이 적용된 **Skill Bundle**로 전환하고, 팀의 리뷰 및 배포 정책에 따라 관리합니다.
- **드리프트 감지 & MCP 네이티브 동기화**: 스킬은 의존하는 팀 메모리에 연결되어 있어 기반 규칙이 변경되거나 만료되면 팀에 리뷰 알림을 보냅니다. 모든 스킬은 Streamable HTTP **`/mcp`**(Progressive Disclosure)를 통해 각 팀원의 로컬 코딩 에이전트에 필요 시 온디맨드로 전달됩니다.

![TBoat 팀 스킬 라이브러리 — 에이전트가 정제한 재사용 가능한 팀 스킬, 대상 엔진, 사용량 추적, 연결된 팀 메모리](./docs/screenshots/team-skills-library.png)

*한 번 승인하고 어디서나 재사용하세요 — 에이전트가 정제한 팀 스킬은 사용 결과를 추적하고 팀 메모리에 연결되며, 검증 가능한 서명 번들로 패키징되어 MCP로 네이티브 동기화됩니다.*

---

## 로컬 퍼스트 & Zero-LLM-Server 보안

TBoat의 협업 및 지식 계층은 소스 코드와 LLM 과금 경로에서 엄격하게 분리되도록 설계되었습니다.

| 원칙 | TBoat 작동 방식 |
|---|---|
| **Zero-LLM-Server & BYOS** | 모든 LLM 프롬프트, 파일 편집, Git Diff, 터미널 명령, 브라우저 미리보기는 기존 CLI 구독 하에 **전적으로 개발자 본인의 머신에서만 실행**됩니다. TBoat 서버는 **LLM API 키를 전혀 저장하지 않으며** 소스 저장소를 전달받지 않습니다. |
| **오프라인 복원력을 갖춘 데스크톱** | 서버가 다운되거나 노트북이 오프라인이 되어도 TBoat Desktop은 로컬 모드로 매끄럽게 전환됩니다. 연결할 수 없는 엔터프라이즈 MCP 엔드포인트만 제외하고 로그아웃이나 로컬 워크스페이스 초기화 없이 작업을 이어가며, 복구 시 자동으로 다시 연결됩니다. |
| **기능(Capability) 기반 호환성** | 데스크톱 클라이언트는 언제든 자유롭게 최신 버전으로 업그레이드할 수 있으며, `/api/v1/server-info`가 제공하는 capabilities에 따라 서버 의존 기능을 동적으로 제어합니다. 따라서 구버전 셀프 호스팅 서버에서도 클라이언트 개선 사항을 즉시 누릴 수 있습니다. |
| **제로 텔레메트리 업데이트 관리** | 선택적인 정적 요청 `GET https://updates.tboat.work/manifest.json`은 어떠한 텔레메트리도 전송하지 않습니다. 폐쇄망(에어갭 인트라넷)에서는 **Settings → System**에서 업데이트 확인을 끄거나 `TBOAT_UPDATE_CHECK_ENABLED=false`를 설정할 수 있습니다(화이트라벨 빌드 시 `TBOAT_CLOUD_BASE_DOMAIN=""` 설정 가능). |

---

## TBoat 실행 방식 선택

두 가지 옵션 모두 동일한 오픈소스 코어 엔진을 실행하며, 같은 **TBoat Desktop** 앱으로 연결합니다.

| 배포 모델 | 적합한 대상 | 시작 경로 |
|---|---|---|
| **TBoat Hosted Cloud** | 별도 운영 없이 즉시 HTTPS 워크스페이스(`https://<company>.tboat.work`)를 사용하고 싶은 팀 | **[console.tboat.work](https://console.tboat.work)**에서 팀 생성 · 자세한 내용: **[www.tboat.work](https://www.tboat.work)** |
| **셀프 호스팅 오픈소스(Docker)** | 자체 VPC, NAS 또는 사내 인트라넷에 직접 호스팅하려는 기업 및 개인 개발자 | `ghcr.io/cnny/tboat-server:latest` 풀(pull) 또는 [`compose.selfhosted.yml`](./compose.selfhosted.yml)로 배포 |

---

## 데스크톱 앱 설치

**[GitHub Releases](https://github.com/cnny/tboat/releases/latest)**(**[www.tboat.work](https://www.tboat.work)**에서도 링크 제공)에서 macOS, Windows, Linux용 최신 **TBoat Desktop** 사전 빌드 설치 파일을 다운로드하세요.

| 플랫폼 | 배포 파일 | 설치 방법 |
|---|---|---|
| **macOS (Apple Silicon `arm64`)** | `TBoat-<version>-mac-arm64.dmg` (또는 `.zip`) | `.dmg` 파일을 열고 **TBoat.app**을 **Applications** 폴더로 드래그한 뒤 실행합니다.<br>*(참고: 릴리스가 미서명 상태인 동안 첫 실행 시 macOS Gatekeeper 경고가 나타나면 `xattr -cr /Applications/TBoat.app`을 실행하거나 우클릭 → 열기를 한 번 선택해 주세요.)* |
| **Windows (`x64`)** | `TBoat-<version>-win-x64.exe` | NSIS 설치 프로그램을 실행하고 설치 마법사를 따릅니다. |
| **Linux (`x64`)** | `TBoat-<version>-x86_64.AppImage` *(v0.1.1: `*-linux-x86_64.AppImage`)* | `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage`를 실행합니다. |

### 실행 후 TBoat Desktop 연결하기

**TBoat Desktop**을 열고 **Connect Workspace**를 클릭한 뒤 두 가지 기본 탭 중 하나를 선택합니다.
1. **TBoat Cloud (`*.tboat.work`)**:
   - 이미 클라우드 워크스페이스가 있다면 짧은 **Company Code**(예: `acme` → `https://acme.tboat.work`)를 입력하고 로그인합니다.
   - 새 팀이라면 **Create Cloud Workspace**를 클릭해 **[console.tboat.work](https://console.tboat.work)**을 엽니다. 생성이 완료되면 **Open in TBoat Desktop**(`tboat://connect?...`)을 클릭해 워크스페이스 주소와 소유자 이메일이 자동 입력된 상태로 앱으로 바로 돌아올 수 있습니다.
2. **Self-Hosted**:
   - 셀프 호스팅 서버 URL(예: `https://tboat.your-company.com` 또는 `http://10.0.0.5:3100`)을 입력한 뒤 로그인하거나, 회원가입(관리자의 승인/초대 정책 적용) 또는 최초 관리자 초기화를 진행합니다.

<details>
<summary><strong>릴리스 체크섬 검증(선택 사항)</strong></summary>

모든 릴리스에는 `SHA256SUMS.txt` 파일이 함께 제공됩니다.

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

</details>

---

<a id="self-hosted-deployment-guide"></a>
## 셀프 호스팅 배포 가이드

단일 기업용 전체 TBoat 컨트롤 플레인(`@tboat/server` + 사전 빌드된 Admin SPA + `pgvector`가 포함된 PostgreSQL 17 + Redis 7)을 몇 분 만에 배포할 수 있습니다.

### 사전 요구 사항
- **Docker Engine 24+** 및 **Docker Compose v2**가 설치된 Linux / macOS 호스트
- 최소 사양: **2 vCPU / 4 GiB RAM / 20+ GiB SSD** (Zero-LLM-Server 구조이므로 GPU 불필요)

### 1단계 — 저장소 복제 및 환경 설정

```bash
git clone https://github.com/cnny/tboat.git
cd tboat
cp .env.selfhosted.example .env.selfhosted
```

`.env.selfhosted` 파일을 열고 모든 플레이스홀더 시크릿을 교체합니다.

```bash
# 강력한 무작위 시크릿 생성 (DB/Redis 비밀번호는 URL 안전한 hex 문자열 사용)
openssl rand -hex 32   # -> COOKIE_SECRET (프로덕션 환경에서는 32자 이상 필수)
openssl rand -hex 16   # -> POSTGRES_PASSWORD
openssl rand -hex 16   # -> REDIS_PASSWORD
```

`.env.selfhosted` 주요 설정 항목:
- `PUBLIC_SERVER_URL`: 사용자 및 데스크톱 클라이언트가 접속할 외부 URL(예: `https://tboat.your-company.com`; `https://intranet.corp.com/tboat` 같은 하위 경로 리버스 프록시도 지원).
- `TRUST_PROXY`: 동일 호스트의 Nginx / Caddy / Traefik 뒤에 배치할 경우 `1`로 설정합니다(공개 인터넷 환경에서는 절대 제한 없는 `true`로 설정하지 마세요).
- `TBOAT_BIND_HOST`: 동일 머신의 리버스 프록시에서 TLS를 종료하는 경우 `127.0.0.1`, LAN 직접 접속을 허용하는 경우 `0.0.0.0`으로 설정합니다.
- `TBOAT_UPDATE_CHECK_ENABLED`: 폐쇄망(에어갭 인트라넷)에서는 `false`로 설정합니다.

### 2단계 — 스택 실행

**옵션 A — `compose.selfhosted.yml`로 빌드 및 시작(권장):**

```bash
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

**옵션 B — 사전 빌드된 멀티 아키텍처 GHCR 이미지(`linux/amd64` & `linux/arm64`) 사용:**

```bash
# .env.selfhosted에서 이미지를 덮어쓰거나 직접 풀(pull)하여 실행:
docker pull ghcr.io/cnny/tboat-server:latest
TBOAT_SERVER_IMAGE=ghcr.io/cnny/tboat-server:latest \
  docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --no-build
```

### 3단계 — 최초 관리자 초기화 완료

1. 시작 로그를 확인해 일회용 **24시간 유효 `setupToken`**(동시 탈취 방지 적용)을 가져옵니다.
   ```bash
   docker compose -f compose.selfhosted.yml logs -f tboat-server
   ```
2. 브라우저에서 `${PUBLIC_SERVER_URL}/admin/#/setup`을 열고 `setupToken`, 회사 이름, 최초 Owner 관리자 계정을 입력합니다.
   - 설정 완료 전에 토큰이 만료되었다면 새 토큰을 생성할 수 있습니다.
     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```
   - 새 데이터베이스에서 자동화된 헤드리스 프로비저닝을 진행할 경우, `.env.selfhosted`에 `TBOAT_INITIAL_ADMIN_EMAIL`과 `TBOAT_INITIAL_ADMIN_PASSWORD`를 대신 설정할 수도 있습니다.
3. 헬스 체크로 상태를 확인합니다.
   ```bash
   curl -fsS http://127.0.0.1:3100/api/v1/health
   ```

<details>
<summary><strong>4단계 — 리버스 프록시 & HTTPS (Caddy / Nginx 예시)</strong></summary>

SSE(`/api/v1/sessions/:id/stream`)와 Streamable HTTP(`/mcp`)가 지연 없이 스트리밍되도록 응답 버퍼링(response buffering)을 반드시 비활성화하세요.

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

</details>

<details>
<summary><strong>5단계 — 셀프 호스팅 업그레이드 및 백업</strong></summary>

스키마 마이그레이션은 시작 시 멱등적으로 자동 실행되므로(`ensureSchema`) 마이너 버전 간 직접 업그레이드를 지원합니다.

```bash
# 1. 업그레이드 전 반드시 PostgreSQL 백업 수행
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. 최신 릴리스 풀(pull) 및 재시작
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</details>

---

## 아키텍처 개요

```mermaid
flowchart LR
  subgraph LocalA["개발자 A 머신 (단일 소유자 개인 노드)"]
    DesktopA["TBoat Desktop 워크벤치"]
    ConnA["내장 Connector + 로컬 CLI (Codex / Claude / agy / ...)"]
    RepoA["로컬 Git 저장소 + 워크트리"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["개발자 B 머신 (단일 소유자 개인 노드)"]
    DesktopB["TBoat Desktop 워크벤치"]
    ConnB["내장 Connector + 로컬 CLI"]
    RepoB["로컬 Git 저장소 + 워크트리"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["TBoat 컨트롤 플레인 (Zero-LLM-Server)"]
    API["Fastify 5 REST + SSE + WebSocket + Admin SPA"]
    MCP["Streamable HTTP /mcp (Progressive Disclosure)"]
    Search["결정론적 384d 하이브리드 검색 + 시크릿 스캐너"]
    PG[("PostgreSQL 17 + pgvector")]
    Redis[("Redis 7 (Pub/Sub + 접속 상태)")]
    API <--> PG
    API <--> Redis
    MCP <--> PG
    MCP <--> Search
  end

  DesktopA <-->|"REST / SSE / WS (본인 계정 전용)"| API
  ConnA <-->|"스코프 제한 MCP 토큰"| MCP
  DesktopB <-->|"REST / SSE / WS (본인 계정 전용)"| API
  ConnB <-->|"스코프 제한 MCP 토큰"| MCP
```

---

## 로컬 개발 빠른 시작

### 사전 요구 사항
- Node.js `>= 22`
- Docker (`compose.yml`을 통한 로컬 PostgreSQL 17 + Redis 7 실행)
- 로컬 코딩 CLI 1개 이상 설치 및 로그인 완료 (예: `codex`, `claude`, `agy`)

```bash
# 1. 백엔드 데이터베이스 시작 및 전체 워크스페이스 빌드
cp .env.example .env
npm run db:up
npm install
npm run build

# 2. 터미널 1 — 컨트롤 플레인 시작 (http://localhost:3100, 관리자 페이지 /admin/)
npm run dev:server

# 3. 터미널 2 — Electron 데스크톱 워크벤치 시작
npm run start:desktop
```

<details>
<summary><strong>선택 사항: 독립형 헤드리스 / 원격 CLI Connector 및 검증 명령</strong></summary>

#### 독립형 헤드리스 / 원격 CLI Connector

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

#### 검증 명령

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

</details>

---

## 모노레포 구조 및 Open-Core 모델

TBoat은 엄격한 **단방향 Open-Core 2-Repo** 아키텍처를 따릅니다.
- **본 공개 OSS 저장소(`cnny/tboat`)**: 100% 오픈소스 단일 기업 서버(`@tboat/server`), 데스크톱 앱(`@tboat/desktop`), Admin SPA(`@tboat/admin`), CLI Connector(`@tboat/connector`), 프로토콜(`@tboat/protocol`), 디자인 시스템(`@tboat/design-system`).
- **별도 프라이빗 클라우드 래퍼(`tboat-cloud`)**: 중립적인 Open-Core 확장 훅(`TenantResolver`, `QuotaGuard`, `PublicBaseUrlResolver`, `CookieScopeResolver`, `OriginPolicy`, `TenantDbRunner`)을 통해서만 다운스트림에서 `@tboat/server`와 `@tboat/protocol`을 소비하며, [www.tboat.work](https://www.tboat.work)의 멀티 테넌트 호스티드 클라우드를 운영합니다.

| 디렉터리 | 패키지 | 라이선스 (SPDX) | 역할 |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | Zod 스키마, URL 정규화, 기능(Capability) 게이팅, 업데이트 매니페스트, 워크플로 상태 머신 |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | 디자인 토큰, 스킨, 타이포그래피, 서피스, 아이콘 시스템 |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | 로컬 코딩 에이전트와 MCP를 연결하는 로컬 개인 노드 데몬 및 CLI |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Zero-LLM-Server 컨트롤 플레인, REST/WS/SSE API, `/mcp` 게이트웨이, Open-Core 라이브러리 익스포트 |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | 팀 거버넌스, 구성원 승인/초대, 스킬 리뷰 및 사용량 관리를 위한 Admin SPA (`/admin/`) |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | 오프라인 복원력과 내장 Connector를 갖춘 크로스 플랫폼 Electron 워크벤치 |

---

## 커뮤니티, 거버넌스 및 라이선스

- **공식 웹사이트**: [https://www.tboat.work](https://www.tboat.work)
- **호스티드 클라우드 콘솔**: [https://console.tboat.work](https://console.tboat.work)
- **GitHub Releases**: [https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **기여 가이드**: [CONTRIBUTING.md](./CONTRIBUTING.md) · **CLA**: [CLA.md](./CLA.md)
- **보안 정책**: [SECURITY.md](./SECURITY.md) (`security@tboat.work`)
- **행동 강령**: [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **변경 이력**: [CHANGELOG.md](./CHANGELOG.md)
- **라이선스**: [LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

개인, 팀 및 기업은 이러한 오픈소스 라이선스 하에 TBoat을 무료로 셀프 호스팅할 수 있습니다. `AGPL-3.0-only` 컴포넌트를 수정하여 네트워크를 통해 제공하는 경우, `AGPL-3.0-only`에 따라 해당 수정 소스 코드를 제공해야 합니다.
