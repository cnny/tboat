# TBoat — Мультиагентная ИИ-среда разработки и Team Agent

<p align="center">
  <strong>Запускайте 11+ локальных ИИ-агентов разработки параллельно — со встроенной командной коллаборацией и саморазвивающейся корпоративной базой знаний.</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work"><img src="https://img.shields.io/badge/Website-tboat.work-0f172a.svg" alt="Официальный сайт" /></a>
  <a href="https://console.tboat.work"><img src="https://img.shields.io/badge/Hosted%20Cloud-console.tboat.work-2563eb.svg" alt="Облачная версия" /></a>
  <a href="https://github.com/cnny/tboat/releases/latest"><img src="https://img.shields.io/github/v/release/cnny/tboat?label=Desktop%20Release&color=0d9488" alt="Последний релиз Desktop" /></a>
  <a href="https://github.com/cnny/tboat/actions/workflows/ci.yml"><img src="https://github.com/cnny/tboat/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg" alt="Лицензия" /></a>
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
  <strong>Русский</strong> ·
  <a href="./README.it.md">Italiano</a> ·
  <a href="./README.ar.md">العربية</a>
</p>

<p align="center">
  <a href="https://www.tboat.work">Официальный сайт</a> ·
  <a href="https://console.tboat.work">Создать облачную команду бесплатно</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">Скачать Desktop-приложение</a> ·
  <a href="#self-hosted-deployment-guide">Self-Hosted развёртывание</a> ·
  <a href="./CONTRIBUTING.md">Участие в разработке</a> ·
  <a href="./SECURITY.md">Безопасность</a>
</p>

![TBoat Multi-Agent AI Coding Workbench — параллельные кросс-движковые субагенты в изолированных Git worktree со встроенным построчным diff-ревью по ханкам](./docs/screenshots/workbench-multi-agent.png)

*Codex координирует параллельных субагентов Claude Code и Antigravity в изолированном Git worktree — с подтянутой командной памятью, встроенным diff-ревью, изменениями Git, терминалом и встроенным браузером.*

---

## Что такое TBoat?

**TBoat** — это open-source десктопный **мультиагентный ИИ-воркбенч для разработки** (в духе Orca и T3 Code), изначально спроектированный как **Team Agent** для инженерных команд:

1. **Мультиагентный ИИ-воркбенч для разработки**: Единое десктопное рабочее пространство для запуска и оркестрации **11 встроенных локальных coding-агентов** (**Codex, Claude Code, Antigravity, Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**) и кастомных **ACP**-агентов — с изолированными **Git worktree**, параллельными кросс-движковыми субагентами, встроенным diff-ревью по ханкам (inline hunk diff), интегрированным терминалом и встроенным браузером.
2. **Team Agent — командная коллаборация и саморазвивающаяся корпоративная база знаний**: Выводит мультиагентную разработку за рамки одиночного ноутбука. Команды выстраивают параллельные пайплайны вокруг требований (**Продукт → Frontend и Backend параллельно → QA**) в закреплённом групповом чате требования, а агенты автоматически извлекают проверенные бизнес-правила, архитектурные решения, типовые грабли и отлаженные плейбуки в граф знаний **Командной памяти (Team Memory Knowledge Graph)** с разграничением прав доступа и переиспользуемые **Team Skills**, которые нативно синхронизируются с локальными агентами каждого разработчика по MCP.

> **Local-First и Zero-LLM-Server**: Каждый участник команды использует собственные локальные CLI-подписки (BYOS). Промпты, правки файлов, Git-диффы и API-ключи строго остаются на машине разработчика — сервер TBoat хранит **ноль API-ключей LLM** и никогда не получает ваш исходный код.

---

## Мультиагентный ИИ-воркбенч для разработки

Работайте в одном сфокусированном десктопном воркбенче вместо жонглирования десятками вкладок терминала и разрозненных чатов:

- **11 встроенных coding-агентов + кастомный ACP**: Подключайте **Codex, Claude Code, Antigravity (`agy`), Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder** или добавляйте любого кастомного агента через **ACP** (Agent Client Protocol). Выбирайте агента и модель отдельно для каждого треда или переключайте агента прямо посреди диалога с автоматической передачей контекста.
- **Кросс-движковые субагенты и изолированные Git worktree**: Запускайте несколько coding-агентов параллельно в отдельных **Git worktree** — например, поручите Codex координировать Claude Code и Antigravity для параллельной реализации или привлеките второго агента для read-only код-ревью на том же этапе.
- **Встроенный diff-ревью, терминал и браузер**: Просматривайте изменения построчно через **встроенный Git diff-ревью по ханкам** (индексируйте или откатывайте отдельные ханки), гоняйте тесты в интегрированном терминале, открывайте локальные приложения во встроенном браузере (с отправкой DOM-элементов напрямую в чат), привязывайте несколько репозиториев к одной задаче и настраивайте регулярные проверки по расписанию.

![Провайдеры мультиагентов TBoat — 11 встроенных локальных coding-агентов плюс интеграция кастомных агентов по ACP](./docs/screenshots/multi-agent-providers.png)

*Подключайте собственные локальные coding-агенты и подписки — управляйте всеми 11 встроенными провайдерами, кастомными ACP-агентами, квотами в реальном времени и несколькими аккаунтами из одного интерфейса.*

---

## Team Agent: параллельная командная разработка

Большинство ИИ-инструментов для кодинга заканчиваются на ноутбуке одного разработчика. TBoat связывает локальных агентов команды вокруг общих инженерных требований, не централизуя исходный код и ключи моделей:

- **Параллельные процессы от требования**: Декомпозируйте требование на параллельные этапы (**Продуктовый дизайн → Frontend и Backend параллельно → QA и приёмка**) с планированием спринтов, приоритетами, дедлайнами и наглядной доской — в любой момент видно, кто сейчас пилит задачу, а кто ждёт смежников.
- **Закреплённый групповой чат требования и `@TBoat Assistant`**: У каждого требования есть собственный постоянный групповой чат (`distributed_local`), где команда и `@TBoat Assistant` согласуют скоуп, названия полей API и критерии приёмки, пока разработчики пишут код локально в своих сессиях этапов.
- **Интерактивные хэндоффы между этапами и алерты об изменении контрактов**: Агенты поддерживают заметки по этапам в актуальном состоянии и готовят структурированные хэндоффы для QA. Когда меняется API-контракт или критерий приёмки, TBoat уведомляет только затронутые этапы и отслеживает подтверждения прямо в чате.
- **Приватный локальный ИИ-триаж**: Спросите своего локального агента, как сообщение коллеги или изменение требования повлияет на вашу кодовую базу — анализ видите только вы, прежде чем решить, что ответить в общий чат.

![Командная коллаборация TBoat — пайплайн требований с параллельными этапами, закреплённым групповым чатом требования и интерактивной карточкой передачи этапа](./docs/screenshots/team-requirements-chat.png)

*Одно требование, реализуемое параллельно — продукт, frontend, backend и QA ведут этапы в рамках спринтового пайплайна, взаимодействуя с `@TBoat Assistant` и передавая этапы через интерактивные карточки в закреплённом чате.*

---

## Саморазвивающаяся корпоративная база знаний

Превращайте повседневную инженерную работу в устойчивый коллективный опыт, который автоматически накапливается от спринта к спринту и между участниками команды.

### Граф знаний командной памяти (Team Memory Knowledge Graph)

- **Автоматическая дистилляция из реальной работы**: По мере того как команда реализует фичи, чинит проблемы интеграции и проходит QA, агенты автоматически фиксируют и обновляют проверенные бизнес-правила, архитектурные решения и подводные камни в общей памяти — с полной историей версий, авторством, пометкой спорных фактов и блокировкой/восстановлением администратором.
- **4-уровневая модель разграничения доступа**: **Личная (Personal)** память хранится строго на вашем устройстве; слои **Проекта (Project)**, **Департамента (Department)** и **Компании (Company)** доступны в соответствии с правами каждого участника — агенты извлекают только то, к чему у конкретного сотрудника есть доступ.
- **Двуязычный гибридный поиск и сканер секретов**: Встроенный детерминированный двуязычный (CJK + латиница) гибридный поиск по векторам размерности 384 (`pgvector`) в связке с автоматическим сканером секретов, который перехватывает чувствительные учётные данные до попадания в общую память.

![Корпоративная база знаний TBoat — интерактивный граф знаний командной памяти с разделением по слоям компании, департамента и проекта](./docs/screenshots/enterprise-knowledge-graph.png)

*Изучайте и модерируйте живой граф знаний командной памяти вашей организации на уровнях компании, департамента и проекта — с доменными тегами, связанными кластерами и полной историей версий.*

### Переиспользуемые Team Skills (MCP Progressive Disclosure)

- **От проверенных шагов к опубликованным плейбукам**: Агенты превращают повторяемые регрессионные проверки, релизные чек-листы и отлаженные сценарии в версионированные, криптографически подписанные **Skill Bundles**, управляемые политикой ревью и публикации вашей команды.
- **Отслеживание дрейфа (Drift-Aware) и нативная синхронизация через MCP**: Навыки связаны с записями Командной памяти, от которых они зависят — если базовое правило меняется или устаревает, команда получает сигнал перепроверить Skill — и доставляются по запросу локальным агентам каждого разработчика по Streamable HTTP **`/mcp`** (Progressive Disclosure).

![Библиотека Team Skills в TBoat — переиспользуемые навыки команды, дистиллированные агентами, с целевыми движками, статистикой использования и связанными записями командной памяти](./docs/screenshots/team-skills-library.png)

*Утвердите один раз, используйте везде — Team Skills, собранные агентами, отслеживают результаты применения, ссылаются на записи Командной памяти, упаковываются в проверяемые подписанные бандлы и нативно синхронизируются по MCP.*

---

## Безопасность: Local-First и Zero-LLM-Server

Слой коллаборации и базы знаний TBoat спроектирован так, чтобы принципиально оставаться вне контура исходного кода и биллинга LLM:

| Принцип | Как работает TBoat |
|---|---|
| **Zero-LLM-Server и BYOS** | Каждый промпт к LLM, правка файла, Git-дифф, команда в терминале и превью в браузере выполняются **строго на машине самого разработчика** под его существующей CLI-подпиской. Сервер TBoat хранит **ноль API-ключей LLM** и никогда не получает ваш репозиторий исходного кода. |
| **Устойчивый к офлайну Desktop** | Если сервер недоступен или ноутбук остался без сети, TBoat Desktop корректно переходит в локальный режим — отключая недоступные корпоративные MCP-эндпоинты без разлогинивания и потери локальных воркспейсов, а затем автоматически восстанавливает соединение. |
| **Совместимость через матрицу возможностей** | Desktop-клиенты всегда могут свободно обновляться и динамически включают серверные функции на основе возможностей из `/api/v1/server-info`, благодаря чему старые self-hosted серверы сразу получают преимущества клиентских улучшений. |
| **Обновления без телеметрии** | Опциональная статическая проверка `GET https://updates.tboat.work/manifest.json` не отправляет никакой телеметрии. Проверку обновлений можно отключить в **Настройки → Система** или через `TBOAT_UPDATE_CHECK_ENABLED=false` для изолированных сетей (air-gapped), а `TBOAT_CLOUD_BASE_DOMAIN=""` используется для white-label сборок. |

---

## Два способа запустить TBoat

Оба варианта используют один и тот же open-source движок и подключаются к одному и тому же приложению **TBoat Desktop**:

| Модель развёртывания | Кому подходит | Точка входа |
|---|---|---|
| **TBoat Hosted Cloud** | Командам, которым нужно готовое HTTPS-пространство (`https://<company>.tboat.work`) без затрат на эксплуатацию | Создайте команду в **[console.tboat.work](https://console.tboat.work)** · Подробнее на **[www.tboat.work](https://www.tboat.work)** |
| **Self-Hosted Open-Source (Docker)** | Компаниям и независимым разработчикам, разворачивающим сервис в собственном VPC, на NAS или во внутренней сети | Скачайте `ghcr.io/cnny/tboat-server:latest` или разверните [`compose.selfhosted.yml`](./compose.selfhosted.yml) |

---

## Установка Desktop-приложения

Скачайте актуальный готовый установщик **TBoat Desktop** для macOS, Windows или Linux со страницы **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)** (ссылки также доступны на **[www.tboat.work](https://www.tboat.work)**):

| Платформа | Артефакт | Шаги установки |
|---|---|---|
| **macOS (Apple Silicon `arm64`)** | `TBoat-<version>-mac-arm64.dmg` (или `.zip`) | Откройте `.dmg`, перетащите **TBoat.app** в **Applications** и запустите.<br>*(Примечание: пока релизы не подписаны, если macOS Gatekeeper покажет предупреждение при первом запуске, выполните `xattr -cr /Applications/TBoat.app` или один раз откройте приложение через ПКМ → «Открыть».)* |
| **Windows (`x64`)** | `TBoat-<version>-win-x64.exe` | Запустите NSIS-установщик и следуйте инструкциям мастера установки. |
| **Linux (`x64`)** | `TBoat-<version>-x86_64.AppImage` *(v0.1.1: `*-linux-x86_64.AppImage`)* | Выполните `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage`. |

### Подключение TBoat Desktop после запуска

Откройте **TBoat Desktop** → нажмите **Connect Workspace** и выберите одну из двух встроенных вкладок:
1. **TBoat Cloud (`*.tboat.work`)**:
   - Уже есть облачный воркспейс? Введите короткий **Company Code** (например, `acme` → `https://acme.tboat.work`) и войдите в аккаунт.
   - Новая команда? Нажмите **Create Cloud Workspace**, чтобы открыть **[console.tboat.work](https://console.tboat.work)**; после создания пространства нажмите **Open in TBoat Desktop** (`tboat://connect?...`), чтобы сразу вернуться в приложение с предзаполненным адресом воркспейса и e-mail владельца.
2. **Self-Hosted**:
   - Введите URL вашего self-hosted сервера (например, `https://tboat.your-company.com` или `http://10.0.0.5:3100`), затем войдите, зарегистрируйтесь (в соответствии с политикой одобрения/инвайтов администратора) или инициализируйте первого администратора.

<details>
<summary><strong>Проверка контрольных сумм релиза (опционально)</strong></summary>

Каждый релиз сопровождается файлом `SHA256SUMS.txt`:

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

</details>

---

<a id="self-hosted-deployment-guide"></a>

## Руководство по Self-Hosted развёртыванию

Разверните полную плоскость управления TBoat для одной компании (`@tboat/server` + предсобранная Admin SPA + PostgreSQL 17 с `pgvector` + Redis 7) за несколько минут.

### Требования
- Хост с Linux / macOS, **Docker Engine 24+** и **Docker Compose v2**
- Минимум **2 vCPU / 4 GiB RAM / 20+ GiB SSD** (GPU не требуется — Zero-LLM-Server)

### Шаг 1 — Клонирование и настройка окружения

```bash
git clone https://github.com/cnny/tboat.git
cd tboat
cp .env.selfhosted.example .env.selfhosted
```

Отредактируйте `.env.selfhosted` и замените все секреты-заглушки:

```bash
# Сгенерируйте криптостойкие случайные секреты (используйте URL-safe hex для паролей БД/Redis)
openssl rand -hex 32   # -> COOKIE_SECRET (в production обязательно >= 32 символов)
openssl rand -hex 16   # -> POSTGRES_PASSWORD
openssl rand -hex 16   # -> REDIS_PASSWORD
```

Ключевые параметры в `.env.selfhosted`:
- `PUBLIC_SERVER_URL`: Внешний URL, по которому подключаются пользователи и Desktop-клиенты (например, `https://tboat.your-company.com`; также поддерживаются обратные прокси с префиксом пути вроде `https://intranet.corp.com/tboat`).
- `TRUST_PROXY`: Установите `1`, если сервер стоит за Nginx / Caddy / Traefik на том же хосте (никогда не ставьте неограниченное `true` при публикации в интернет).
- `TBOAT_BIND_HOST`: Установите `127.0.0.1`, если TLS терминируется обратным прокси на той же машине, или `0.0.0.0` для прямого доступа по локальной сети.
- `TBOAT_UPDATE_CHECK_ENABLED`: Установите `false` в изолированных контурах (air-gapped).

### Шаг 2 — Запуск стека

**Вариант A — Сборка и запуск через `compose.selfhosted.yml` (рекомендуется):**

```bash
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

**Вариант B — Использование готового мультиархитектурного образа GHCR (`linux/amd64` и `linux/arm64`):**

```bash
# Переопределите образ в .env.selfhosted или скачайте напрямую:
docker pull ghcr.io/cnny/tboat-server:latest
TBOAT_SERVER_IMAGE=ghcr.io/cnny/tboat-server:latest \
  docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --no-build
```

### Шаг 3 — Первичная инициализация администратора

1. Откройте логи запуска, чтобы получить одноразовый **`setupToken` со сроком действия 24 часа** (защищён от конкурентного перехвата):
   ```bash
   docker compose -f compose.selfhosted.yml logs -f tboat-server
   ```
2. Перейдите в браузере по адресу `${PUBLIC_SERVER_URL}/admin/#/setup`, введите `setupToken`, название компании и данные первого администратора (Owner).
   - Если срок действия токена истёк до завершения настройки, сгенерируйте новый:
     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```
   - Для автоматического headless-развёртывания на чистой базе данных можно альтернативно задать `TBOAT_INITIAL_ADMIN_EMAIL` и `TBOAT_INITIAL_ADMIN_PASSWORD` в `.env.selfhosted`.
3. Проверьте работоспособность:
   ```bash
   curl -fsS http://127.0.0.1:3100/api/v1/health
   ```

<details>
<summary><strong>Шаг 4 — Обратный прокси и HTTPS (пример для Caddy / Nginx)</strong></summary>

Убедитесь, что буферизация ответов отключена, чтобы SSE (`/api/v1/sessions/:id/stream`) и Streamable HTTP (`/mcp`) передавали поток без задержек:

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

</details>

<details>
<summary><strong>Шаг 5 — Обновление и резервное копирование Self-Hosted инсталляции</strong></summary>

Миграции схемы БД выполняются идемпотентно при старте (`ensureSchema`), поддерживая прямое обновление между минорными версиями:

```bash
# 1. Всегда делайте резервную копию PostgreSQL перед обновлением
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. Получите последний релиз и перезапустите контейнеры
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</details>

---

## Обзор архитектуры

```mermaid
flowchart LR
  subgraph LocalA["Машина разработчика A (Персональный узел одного владельца)"]
    DesktopA["TBoat Desktop Workbench"]
    ConnA["Встроенный коннектор + локальный CLI (Codex / Claude / agy / ...)"]
    RepoA["Локальный Git-репозиторий + Worktrees"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["Машина разработчика B (Персональный узел одного владельца)"]
    DesktopB["TBoat Desktop Workbench"]
    ConnB["Встроенный коннектор + локальный CLI"]
    RepoB["Локальный Git-репозиторий + Worktrees"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["Плоскость управления TBoat (Zero-LLM-Server)"]
    API["Fastify 5 REST + SSE + WebSocket + Admin SPA"]
    MCP["Streamable HTTP /mcp (Progressive Disclosure)"]
    Search["Детерминированный 384d гибридный поиск + сканер секретов"]
    PG[("PostgreSQL 17 + pgvector")]
    Redis[("Redis 7 (Pub/Sub + Presence)")]
    API <--> PG
    API <--> Redis
    MCP <--> PG
    MCP <--> Search
  end

  DesktopA <-->|"REST / SSE / WS (только собственный аккаунт)"| API
  ConnA <-->|"Scoped MCP-токен"| MCP
  DesktopB <-->|"REST / SSE / WS (только собственный аккаунт)"| API
  ConnB <-->|"Scoped MCP-токен"| MCP
```

---

## Быстрый старт для локальной разработки

### Требования
- Node.js `>= 22`
- Docker (для локальных PostgreSQL 17 + Redis 7 через `compose.yml`)
- Минимум один установленный и авторизованный локальный coding CLI (например, `codex`, `claude`, `agy`)

```bash
# 1. Запустите базы данных и соберите все пакеты монорепозитория
cp .env.example .env
npm run db:up
npm install
npm run build

# 2. Терминал 1 — Запустите плоскость управления (http://localhost:3100, админка на /admin/)
npm run dev:server

# 3. Терминал 2 — Запустите Electron Desktop-воркбенч
npm run start:desktop
```

<details>
<summary><strong>Опционально: автономный Headless / удалённый CLI-коннектор и команды проверки</strong></summary>

#### Автономный Headless / удалённый CLI-коннектор

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

#### Команды проверки

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

</details>

---

## Структура монорепозитория и модель Open-Core

TBoat использует строгую **однонаправленную двухрепозиторную архитектуру Open-Core**:
- **Этот публичный OSS-репозиторий (`cnny/tboat`)**: 100% open-source сервер для одной компании (`@tboat/server`), Desktop-приложение (`@tboat/desktop`), Admin SPA (`@tboat/admin`), CLI-коннектор (`@tboat/connector`), протокол (`@tboat/protocol`) и дизайн-система (`@tboat/design-system`).
- **Отдельная приватная облачная обёртка (`tboat-cloud`)**: Потребляет `@tboat/server` и `@tboat/protocol` строго downstream через нейтральные Open-Core точки расширения (`TenantResolver`, `QuotaGuard`, `PublicBaseUrlResolver`, `CookieScopeResolver`, `OriginPolicy`, `TenantDbRunner`) для работы мультитенантного облака [www.tboat.work](https://www.tboat.work).

| Каталог | Пакет | Лицензия (SPDX) | Зона ответственности |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | Zod-схемы, нормализация URL, feature gating по возможностям, манифест обновлений, конечный автомат рабочих процессов |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | Дизайн-токены, темы оформления, типографика, поверхности, иконография |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | Локальный демон персонального узла и CLI, связывающий локальных coding-агентов и MCP |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Плоскость управления Zero-LLM-Server, REST/WS/SSE API, шлюз `/mcp`, экспорты Open-Core библиотеки |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | Администрирование команды, подтверждение и приглашение участников, модерация навыков и аналитика использования Admin SPA (`/admin/`) |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | Кроссплатформенный Electron-воркбенч с устойчивостью к офлайну и встроенным коннектором |

---

## Сообщество, управление и лицензия

- **Официальный сайт**: [https://www.tboat.work](https://www.tboat.work)
- **Облачная консоль**: [https://console.tboat.work](https://console.tboat.work)
- **GitHub Releases**: [https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **Участие в разработке**: [CONTRIBUTING.md](./CONTRIBUTING.md) · **CLA**: [CLA.md](./CLA.md)
- **Политика безопасности**: [SECURITY.md](./SECURITY.md) (`security@tboat.work`)
- **Кодекс поведения**: [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **История изменений**: [CHANGELOG.md](./CHANGELOG.md)
- **Лицензии**: [LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

Самостоятельный хостинг (self-hosting) TBoat для индивидуальных разработчиков, команд и предприятий бесплатен на условиях указанных open-source лицензий. Если вы модифицируете компоненты под лицензией `AGPL-3.0-only` и предоставляете доступ к ним по сети, вы обязаны предоставить соответствующий исходный код под лицензией `AGPL-3.0-only`.
