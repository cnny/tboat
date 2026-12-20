# TBoat — Entorno de programación IA multiagente y Team Agent

<p align="center">
  <strong>Ejecuta más de 11 agentes locales de programación IA en paralelo — con colaboración en equipo integrada y una base de conocimiento empresarial que evoluciona automáticamente.</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work"><img src="https://img.shields.io/badge/Website-tboat.work-0f172a.svg" alt="Sitio web" /></a>
  <a href="https://console.tboat.work"><img src="https://img.shields.io/badge/Hosted%20Cloud-console.tboat.work-2563eb.svg" alt="Nube gestionada" /></a>
  <a href="https://github.com/cnny/tboat/releases/latest"><img src="https://img.shields.io/github/v/release/cnny/tboat?label=Desktop%20Release&color=0d9488" alt="Última versión" /></a>
  <a href="https://github.com/cnny/tboat/actions/workflows/ci.yml"><img src="https://github.com/cnny/tboat/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg" alt="Licencia" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg?logo=node.js&logoColor=white" alt="Node.js >= 22" /></a>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./README.zh-TW.md">繁體中文</a> ·
  <a href="./README.ja.md">日本語</a> ·
  <a href="./README.ko.md">한국어</a> ·
  <strong>Español</strong><br />
  <a href="./README.fr.md">Français</a> ·
  <a href="./README.de.md">Deutsch</a> ·
  <a href="./README.pt-BR.md">Português (Brasil)</a> ·
  <a href="./README.ru.md">Русский</a> ·
  <a href="./README.it.md">Italiano</a> ·
  <a href="./README.ar.md">العربية</a>
</p>

<p align="center">
  <a href="https://www.tboat.work">Sitio web oficial</a> ·
  <a href="https://console.tboat.work">Crear equipo gratuito en la nube</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">Descargar app de escritorio</a> ·
  <a href="#self-hosted-deployment-guide">Despliegue autoalojado</a> ·
  <a href="./CONTRIBUTING.md">Contribuir</a> ·
  <a href="./SECURITY.md">Seguridad</a>
</p>

![Entorno de programación IA multiagente de TBoat — subagentes paralelos entre motores en Git worktrees aislados con revisión de diffs en línea por bloque](./docs/screenshots/workbench-multi-agent.png)

*Codex coordinando en paralelo subagentes de Claude Code y Antigravity dentro de un Git worktree aislado — con memoria de equipo recuperada automáticamente, revisión de diffs en línea, cambios de Git, terminal y navegador integrado.*

---

## ¿Qué es TBoat?

**TBoat** es un **entorno de programación IA multiagente** de escritorio y código abierto (en la línea de Orca y T3 Code), diseñado desde cero como un **Team Agent** para equipos de software:

1. **Entorno de programación IA multiagente**: Un único espacio de trabajo de escritorio para ejecutar y orquestar **11 agentes locales de programación integrados** (**Codex, Claude Code, Antigravity, Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**) además de agentes **ACP** personalizados — con **Git worktrees** aislados, subagentes paralelos entre distintos motores, revisión de diffs en línea por bloque (hunk), terminal integrada y navegador incorporado.
2. **Team Agent — Colaboración en equipo y base de conocimiento empresarial autoevolutiva**: Lleva la programación multiagente más allá del desarrollo individual. Los equipos coordinan flujos de trabajo paralelos guiados por requisitos (**Producto → Frontend y Backend en paralelo → QA**) en un chat grupal de requisitos fijado, mientras los agentes destilan automáticamente reglas de negocio verificadas, decisiones de arquitectura, problemas recurrentes y guías probadas en un **grafo de conocimiento de Team Memory** con permisos por niveles y en **Team Skills** reutilizables sincronizadas de forma nativa con los agentes locales de cada compañero mediante MCP.

> **Local-First y Zero-LLM-Server**: Cada miembro del equipo utiliza sus propias suscripciones locales de CLI (BYOS). Los prompts, las ediciones de archivos, los diffs de Git y las claves de API permanecen estrictamente en la máquina de cada desarrollador — el servidor de TBoat guarda **cero claves de API de LLM** y nunca almacena tu código fuente.

---

## Entorno de programación IA multiagente

Trabaja desde un único entorno de escritorio enfocado en lugar de alternar entre pestañas dispersas de terminal y ventanas de chat aisladas:

- **11 agentes de programación integrados + ACP personalizado**: Conecta **Codex, Claude Code, Antigravity (`agy`), Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**, o añade cualquier agente personalizado mediante **ACP** (Agent Client Protocol). Elige agente y modelo por hilo, o cambia de agente a mitad de conversación con transferencia automática de contexto.
- **Subagentes entre motores y Git worktrees aislados**: Ejecuta varios agentes de programación en paralelo dentro de **Git worktrees** independientes — por ejemplo, haz que Codex coordine a Claude Code y Antigravity para implementar en paralelo, o pide a un segundo agente una revisión de código de solo lectura en la misma etapa.
- **Revisión de diffs, terminal y navegador integrados**: Inspecciona cada edición línea por línea con **revisión de diffs de Git en línea por bloque** (prepara o descarta hunks individuales), ejecuta pruebas en la terminal integrada, previsualiza aplicaciones locales en el navegador incorporado (enviando elementos del DOM directamente al chat), vincula múltiples repositorios a una sola tarea y programa comprobaciones periódicas con agentes.

![Proveedores multiagente de TBoat — 11 agentes locales de programación integrados más integración personalizada vía ACP](./docs/screenshots/multi-agent-providers.png)

*Trae tus propios agentes locales de programación y suscripciones — gestiona los 11 proveedores integrados, agentes ACP personalizados, cuotas de uso en tiempo real y múltiples cuentas desde un mismo lugar.*

---

## Team Agent: colaboración de ingeniería en paralelo

La mayoría de las herramientas de programación con IA se quedan en el portátil de un solo desarrollador. TBoat conecta los agentes locales de todo tu equipo en torno a requisitos de ingeniería compartidos sin centralizar código ni claves de modelos:

- **Flujos de trabajo paralelos guiados por requisitos**: Divide un requisito en etapas paralelas (**Diseño de producto → Frontend y Backend en paralelo → QA y aprobación**) con planificación de sprints, prioridades, fechas límite y visibilidad en tiempo real sobre quién está construyendo y quién está esperando.
- **Chat grupal fijado por requisito y `@TBoat Assistant`**: Cada requisito cuenta con un chat grupal persistente (`distributed_local`) donde el equipo y `@TBoat Assistant` alinean alcance, nombres de campos de API y criterios de aceptación mientras los desarrolladores implementan en local desde sus sesiones de etapa.
- **Traspasos interactivos entre etapas y alertas de cambios de contrato**: Los agentes mantienen al día las notas de cada etapa y redactan traspasos estructurados para QA. Cuando cambia un contrato de API o un criterio de aceptación, TBoat notifica solo a las etapas afectadas y hace seguimiento de las confirmaciones directamente en el chat.
- **Triaje privado con IA local**: Pregunta a tu agente local cómo afecta el mensaje de un compañero o un cambio de requisito a tu base de código — solo tú ves su análisis antes de decidir cómo responder.

![Colaboración en equipo de TBoat — Pipeline de requisitos con etapas paralelas, chat grupal de requisito fijado y tarjeta interactiva de traspaso entre etapas](./docs/screenshots/team-requirements-chat.png)

*Un requisito construido en paralelo — Producto, Frontend, Backend y QA siguen sus etapas a lo largo de un pipeline de sprint mientras colaboran con `@TBoat Assistant` y traspasos entre etapas en el chat grupal fijado.*

---

## Base de conocimiento empresarial autoevolutiva

Convierte el trabajo diario de ingeniería en inteligencia duradera de equipo que se acumula automáticamente entre sprints y compañeros.

### Grafo de conocimiento de Team Memory

- **Destilado automáticamente del trabajo real**: A medida que los compañeros implementan funcionalidades, resuelven problemas de integración y superan QA, los agentes capturan y actualizan automáticamente reglas de negocio verificadas, decisiones de arquitectura y advertencias técnicas en la memoria compartida — con historial completo de versiones, trazabilidad de autores, marcado de discrepancias y bloqueo o restauración por administradores.
- **Permisos segmentados en 4 niveles**: La memoria **Personal** permanece estrictamente en tu dispositivo; las capas de **Proyecto**, **Departamento** y **Empresa** se comparten según el alcance de acceso de cada miembro, de modo que los agentes solo recuperan aquello que esa persona está autorizada a ver.
- **Búsqueda híbrida bilingüe y escáner de secretos**: Recuperación híbrida determinista bilingüe (CJK + alfabeto latino) de 384 dimensiones integrada (`pgvector`) junto con un escáner automático de secretos que bloquea credenciales sensibles antes de que entren en la memoria compartida.

![Base de conocimiento empresarial de TBoat — Grafo interactivo de Team Memory segmentado en capas de Empresa, Departamento y Proyecto](./docs/screenshots/enterprise-knowledge-graph.png)

*Explora y gobierna el grafo de conocimiento vivo de Team Memory de tu organización a través de las capas de Empresa, Departamento y Proyecto, con etiquetas de dominio, clústeres relacionados y trazabilidad completa de versiones.*

### Team Skills reutilizables (divulgación progresiva vía MCP)

- **De pasos probados a guías publicadas**: Los agentes convierten comprobaciones repetibles de regresión, listas de verificación de lanzamientos y flujos de trabajo verificados en **Skill Bundles** versionados y firmados criptográficamente, regidos por la política de revisión y publicación de tu equipo.
- **Detección de desfase y sincronización nativa mediante MCP**: Las Skills se vinculan a las Team Memories de las que dependen — alertando al equipo para revisar una Skill cada vez que una regla subyacente cambia o caduca — y se entregan bajo demanda a los agentes locales de cada compañero sobre Streamable HTTP **`/mcp`** (divulgación progresiva).

![Biblioteca de Team Skills de TBoat — Team Skills reutilizables destiladas por agentes con motores objetivo, seguimiento de uso y Team Memories vinculadas](./docs/screenshots/team-skills-library.png)

*Aprueba una vez, reutiliza en todas partes — las Team Skills destiladas por agentes registran resultados de uso, enlazan con sus Team Memories, empaquetan artefactos firmados inspeccionables y se sincronizan de forma nativa mediante MCP.*

---

## Seguridad Local-First y Zero-LLM-Server

La capa de colaboración y conocimiento de TBoat está diseñada para mantenerse estrictamente fuera de tu código fuente y de tu facturación de LLM:

| Principio | Cómo funciona TBoat |
|---|---|
| **Zero-LLM-Server y BYOS** | Cada prompt de LLM, edición de archivo, diff de Git, comando de terminal y vista previa del navegador se ejecuta **estrictamente en la propia máquina del desarrollador** bajo su suscripción CLI existente. El servidor de TBoat almacena **cero claves de API de LLM** y nunca recibe tu repositorio de código fuente. |
| **Escritorio resistente sin conexión** | Si tu servidor cae o tu portátil queda sin conexión, TBoat Desktop pasa limpiamente a modo local — omitiendo los endpoints MCP empresariales inalcanzables sin cerrar sesión ni borrar espacios de trabajo locales, y reconectando automáticamente cuando vuelve el servicio. |
| **Compatibilidad basada en capacidades** | Los clientes de escritorio siempre se actualizan libremente y habilitan de forma dinámica las funciones dependientes del servidor mediante las capacidades de `/api/v1/server-info`, de modo que los servidores autoalojados más antiguos se benefician de inmediato de las mejoras del cliente. |
| **Actualizaciones sin telemetría** | Las comprobaciones estáticas opcionales `GET https://updates.tboat.work/manifest.json` envían cero telemetría. Desactiva la búsqueda de actualizaciones en **Settings → System** o configura `TBOAT_UPDATE_CHECK_ENABLED=false` en intranets aisladas (y `TBOAT_CLOUD_BASE_DOMAIN=""` para compilaciones de marca blanca). |

---

## Dos formas de ejecutar TBoat

Ambas opciones ejecutan exactamente el mismo motor central de código abierto y se conectan con la misma aplicación **TBoat Desktop**:

| Modelo de despliegue | Ideal para | Punto de entrada |
|---|---|---|
| **TBoat Hosted Cloud** | Equipos que desean un espacio HTTPS instantáneo (`https://<company>.tboat.work`) sin carga operativa | Crea un equipo en **[console.tboat.work](https://console.tboat.work)** · Más información en **[www.tboat.work](https://www.tboat.work)** |
| **Autoalojado de código abierto (Docker)** | Empresas y desarrolladores independientes que alojan en su propia VPC, NAS o intranet | Descarga `ghcr.io/cnny/tboat-server:latest` o despliega [`compose.selfhosted.yml`](./compose.selfhosted.yml) |

---

## Instalación de la aplicación de escritorio

Descarga el instalador precompilado más reciente de **TBoat Desktop** para macOS, Windows o Linux desde **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)** (también enlazado en **[www.tboat.work](https://www.tboat.work)**):

| Plataforma | Artefacto | Pasos de instalación |
|---|---|---|
| **macOS (Apple Silicon `arm64`)** | `TBoat-<version>-mac-arm64.dmg` (o `.zip`) | Abre el archivo `.dmg`, arrastra **TBoat.app** a **Aplicaciones** e inícialo.<br>*(Nota: mientras las versiones no estén firmadas, si macOS Gatekeeper muestra una advertencia en el primer inicio, ejecuta `xattr -cr /Applications/TBoat.app` o haz clic derecho → Abrir una vez.)* |
| **Windows (`x64`)** | `TBoat-<version>-win-x64.exe` | Ejecuta el instalador NSIS y sigue el asistente de configuración. |
| **Linux (`x64`)** | `TBoat-<version>-x86_64.AppImage` *(v0.1.1: `*-linux-x86_64.AppImage`)* | Ejecuta `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage`. |

### Conectar TBoat Desktop tras iniciar

Abre **TBoat Desktop** → haz clic en **Connect Workspace** y elige una de las dos pestañas integradas:
1. **TBoat Cloud (`*.tboat.work`)**:
   - ¿Ya tienes un espacio de trabajo en la nube? Introduce tu **Company Code** corto (p. ej. `acme` → `https://acme.tboat.work`) e inicia sesión.
   - ¿Equipo nuevo? Haz clic en **Create Cloud Workspace** para abrir **[console.tboat.work](https://console.tboat.work)**; una vez aprovisionado, haz clic en **Open in TBoat Desktop** (`tboat://connect?...`) para volver directamente con tu espacio de trabajo y correo de propietario prerrellenados.
2. **Self-Hosted**:
   - Introduce la URL de tu servidor autoalojado (p. ej. `https://tboat.your-company.com` o `http://10.0.0.5:3100`) y luego inicia sesión, regístrate (según la política de aprobación o invitación de tu administrador) o inicializa el primer administrador.

<details>
<summary><strong>Verificar sumas de comprobación de la versión (opcional)</strong></summary>

Cada versión incluye el archivo `SHA256SUMS.txt`:

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

</details>

---

<a id="self-hosted-deployment-guide"></a>
## Guía de despliegue autoalojado

Despliega en minutos el plano de control completo de TBoat para una sola empresa (`@tboat/server` + Admin SPA precompilada + PostgreSQL 17 con `pgvector` + Redis 7).

### Requisitos previos
- Servidor Linux / macOS con **Docker Engine 24+** y **Docker Compose v2**
- Mínimo **2 vCPU / 4 GiB RAM / 20+ GiB SSD** (no requiere GPU — Zero-LLM-Server)

### Paso 1 — Clonar y configurar el entorno

```bash
git clone https://github.com/cnny/tboat.git
cd tboat
cp .env.selfhosted.example .env.selfhosted
```

Edita `.env.selfhosted` y reemplaza todos los secretos de ejemplo:

```bash
# Genera secretos aleatorios robustos (usa hexadecimal seguro para URL en contraseñas de BD/Redis)
openssl rand -hex 32   # -> COOKIE_SECRET (se exigen >= 32 caracteres en producción)
openssl rand -hex 16   # -> POSTGRES_PASSWORD
openssl rand -hex 16   # -> REDIS_PASSWORD
```

Ajustes clave en `.env.selfhosted`:
- `PUBLIC_SERVER_URL`: URL externa a la que se conectarán los usuarios y clientes Desktop (p. ej. `https://tboat.your-company.com`; también se admiten proxies inversos en subruta como `https://intranet.corp.com/tboat`).
- `TRUST_PROXY`: Configúralo en `1` cuando operes detrás de Nginx / Caddy / Traefik en el mismo host (nunca configures un `true` sin límite en internet público).
- `TBOAT_BIND_HOST`: Configúralo en `127.0.0.1` al terminar TLS con un proxy inverso en la misma máquina, o en `0.0.0.0` para acceso directo en red local (LAN).
- `TBOAT_UPDATE_CHECK_ENABLED`: Configúralo en `false` en intranets aisladas sin salida a internet.

### Paso 2 — Iniciar la pila de servicios

**Opción A — Compilar e iniciar con `compose.selfhosted.yml` (recomendado):**

```bash
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

**Opción B — Usar la imagen multiarquitectura precompilada en GHCR (`linux/amd64` y `linux/arm64`):**

```bash
# Sobrescribe la imagen en .env.selfhosted o descárgala directamente:
docker pull ghcr.io/cnny/tboat-server:latest
TBOAT_SERVER_IMAGE=ghcr.io/cnny/tboat-server:latest \
  docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --no-build
```

### Paso 3 — Completar la inicialización del primer administrador

1. Revisa los registros de arranque para obtener el **`setupToken` de un solo uso válido por 24 horas** (protegido frente a toma de control concurrente):
   ```bash
   docker compose -f compose.selfhosted.yml logs -f tboat-server
   ```
2. Abre `${PUBLIC_SERVER_URL}/admin/#/setup` en tu navegador e introduce el `setupToken`, el nombre de la empresa y la primera cuenta de administrador Owner.
   - Si el token caduca antes de completar la configuración, genera uno nuevo:
     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```
   - Para aprovisionamiento automatizado sin intervención sobre una base de datos nueva, también puedes definir `TBOAT_INITIAL_ADMIN_EMAIL` y `TBOAT_INITIAL_ADMIN_PASSWORD` en `.env.selfhosted`.
3. Verifica el estado de salud:
   ```bash
   curl -fsS http://127.0.0.1:3100/api/v1/health
   ```

<details>
<summary><strong>Paso 4 — Proxy inverso y HTTPS (ejemplo con Caddy / Nginx)</strong></summary>

Asegúrate de desactivar el almacenamiento en búfer de respuestas para que SSE (`/api/v1/sessions/:id/stream`) y Streamable HTTP (`/mcp`) transmitan de inmediato:

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

</details>

<details>
<summary><strong>Paso 5 — Actualización y copias de seguridad en despliegues autoalojados</strong></summary>

Las migraciones de esquema se ejecutan de forma idempotente al arrancar (`ensureSchema`), permitiendo actualizaciones directas entre versiones menores:

```bash
# 1. Haz siempre una copia de seguridad de PostgreSQL antes de actualizar
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. Descarga la última versión y reinicia
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</details>

---

## Resumen de arquitectura

```mermaid
flowchart LR
  subgraph LocalA["Máquina del desarrollador A (nodo personal de un solo propietario)"]
    DesktopA["Entorno TBoat Desktop"]
    ConnA["Connector integrado + CLI local (Codex / Claude / agy / ...)"]
    RepoA["Repo Git local + Worktrees"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["Máquina del desarrollador B (nodo personal de un solo propietario)"]
    DesktopB["Entorno TBoat Desktop"]
    ConnB["Connector integrado + CLI local"]
    RepoB["Repo Git local + Worktrees"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["Plano de control de TBoat (Zero-LLM-Server)"]
    API["Fastify 5 REST + SSE + WebSocket + Admin SPA"]
    MCP["Streamable HTTP /mcp (divulgación progresiva)"]
    Search["Búsqueda híbrida determinista 384d + escáner de secretos"]
    PG[("PostgreSQL 17 + pgvector")]
    Redis[("Redis 7 (Pub/Sub + Presencia)")]
    API <--> PG
    API <--> Redis
    MCP <--> PG
    MCP <--> Search
  end

  DesktopA <-->|"REST / SSE / WS (solo cuenta propia)"| API
  ConnA <-->|"Token MCP con alcance limitado"| MCP
  DesktopB <-->|"REST / SSE / WS (solo cuenta propia)"| API
  ConnB <-->|"Token MCP con alcance limitado"| MCP
```

---

## Inicio rápido para desarrollo local

### Requisitos previos
- Node.js `>= 22`
- Docker (para PostgreSQL 17 + Redis 7 locales mediante `compose.yml`)
- Al menos una CLI local de programación instalada y con sesión iniciada (p. ej. `codex`, `claude`, `agy`)

```bash
# 1. Inicia las bases de datos de respaldo y compila todos los espacios de trabajo
cp .env.example .env
npm run db:up
npm install
npm run build

# 2. Terminal 1 — Inicia el plano de control (http://localhost:3100, Admin en /admin/)
npm run dev:server

# 3. Terminal 2 — Inicia el entorno de escritorio Electron
npm run start:desktop
```

<details>
<summary><strong>Opcional: conector CLI independiente sin interfaz / remoto y comandos de verificación</strong></summary>

#### Conector CLI independiente sin interfaz / remoto

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

#### Comandos de verificación

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

</details>

---

## Estructura del monorrepositorio y modelo Open-Core

TBoat utiliza una arquitectura estricta **Open-Core unidireccional de 2 repositorios**:
- **Este repositorio público OSS (`cnny/tboat`)**: Servidor para una sola empresa 100% código abierto (`@tboat/server`), aplicación de escritorio (`@tboat/desktop`), Admin SPA (`@tboat/admin`), conector CLI (`@tboat/connector`), protocolo (`@tboat/protocol`) y sistema de diseño (`@tboat/design-system`).
- **Envoltorio privado en la nube independiente (`tboat-cloud`)**: Consume `@tboat/server` y `@tboat/protocol` estrictamente aguas abajo mediante hooks de extensión Open-Core neutrales (`TenantResolver`, `QuotaGuard`, `PublicBaseUrlResolver`, `CookieScopeResolver`, `OriginPolicy`, `TenantDbRunner`) para operar la nube multiinquilino gestionada en [www.tboat.work](https://www.tboat.work).

| Directorio | Paquete | Licencia (SPDX) | Responsabilidad |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | Esquemas Zod, normalización de URL, habilitación de funciones por capacidades, manifiesto de actualizaciones y máquina de estados de flujo de trabajo |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | Tokens de diseño, temas, tipografía, superficies e iconografía |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | Demonio de nodo personal local y CLI que conecta los agentes locales de programación con MCP |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Plano de control Zero-LLM-Server, APIs REST/WS/SSE, pasarela `/mcp` y exportaciones de biblioteca Open-Core |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | Admin SPA (`/admin/`) para gobernanza de equipo, aprobación/invitación de miembros, revisión de Skills y métricas de uso |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | Entorno de escritorio Electron multiplataforma con resistencia sin conexión y conector integrado |

---

## Comunidad, gobernanza y licencia

- **Sitio web oficial**: [https://www.tboat.work](https://www.tboat.work)
- **Consola de la nube gestionada**: [https://console.tboat.work](https://console.tboat.work)
- **Versiones en GitHub**: [https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **Contribuir**: [CONTRIBUTING.md](./CONTRIBUTING.md) · **CLA**: [CLA.md](./CLA.md)
- **Política de seguridad**: [SECURITY.md](./SECURITY.md) (`security@tboat.work`)
- **Código de conducta**: [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **Registro de cambios**: [CHANGELOG.md](./CHANGELOG.md)
- **Licencias**: [LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

El autoalojamiento de TBoat para usuarios individuales, equipos y empresas es gratuito bajo estas licencias de código abierto. Si modificas componentes con licencia `AGPL-3.0-only` y los pones a disposición a través de una red, debes proporcionar el código fuente correspondiente bajo `AGPL-3.0-only`.
