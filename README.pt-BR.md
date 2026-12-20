# TBoat — Workbench de Programação com IA Multiagente e Team Agent

<p align="center">
  <strong>Execute mais de 11 agentes locais de programação com IA em paralelo — com colaboração em equipe integrada e uma base de conhecimento corporativa autoevolutiva.</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work"><img src="https://img.shields.io/badge/Website-tboat.work-0f172a.svg" alt="Site Oficial" /></a>
  <a href="https://console.tboat.work"><img src="https://img.shields.io/badge/Hosted%20Cloud-console.tboat.work-2563eb.svg" alt="Cloud Hospedada" /></a>
  <a href="https://github.com/cnny/tboat/releases/latest"><img src="https://img.shields.io/github/v/release/cnny/tboat?label=Desktop%20Release&color=0d9488" alt="Última Versão Desktop" /></a>
  <a href="https://github.com/cnny/tboat/actions/workflows/ci.yml"><img src="https://github.com/cnny/tboat/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg" alt="Licença" /></a>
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
  <strong>Português (Brasil)</strong> ·
  <a href="./README.ru.md">Русский</a> ·
  <a href="./README.it.md">Italiano</a> ·
  <a href="./README.ar.md">العربية</a>
</p>

<p align="center">
  <a href="https://www.tboat.work">Site Oficial</a> ·
  <a href="https://console.tboat.work">Criar Equipe Gratuita na Cloud</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">Baixar App Desktop</a> ·
  <a href="#self-hosted-deployment-guide">Deploy Self-Hosted</a> ·
  <a href="./CONTRIBUTING.md">Contribuir</a> ·
  <a href="./SECURITY.md">Segurança</a>
</p>

![TBoat Multi-Agent AI Coding Workbench — subagentes cross-engine em paralelo em Git worktrees isolados com revisão inline de diff por hunk](./docs/screenshots/workbench-multi-agent.png)

*Codex coordenando subagentes paralelos do Claude Code e do Antigravity em um Git worktree isolado — com recuperação de Memória da Equipe, revisão inline de diffs, alterações do Git, terminal e navegador integrados.*

---

## O que é o TBoat?

O **TBoat** é um **Workbench de Programação com IA Multiagente** desktop e open-source (na mesma linha do Orca e do T3 Code), projetado desde a base como um **Team Agent** para equipes de engenharia de software:

1. **Workbench de Programação com IA Multiagente**: Um único ambiente desktop para executar e orquestrar **11 agentes locais de programação integrados** (**Codex, Claude Code, Antigravity, Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**), além de agentes **ACP** personalizados — com **Git worktrees** isolados, subagentes cross-engine em paralelo, revisão inline de diff por hunk, terminal integrado e navegador embutido.
2. **Team Agent — Colaboração em Equipe e Base de Conhecimento Corporativa Autoevolutiva**: Leva a programação multiagente muito além do desenvolvimento solo. As equipes coordenam fluxos paralelos orientados a requisitos (**Produto → Frontend e Backend em paralelo → QA**) em um Chat de Grupo de Requisito fixado, enquanto os agentes destilam automaticamente regras de negócio validadas, decisões de arquitetura, armadilhas e playbooks testados em um **Grafo de Conhecimento de Memória da Equipe** com escopo de permissões e **Team Skills** reutilizáveis, sincronizados nativamente com os agentes de código de cada integrante via MCP.

> **Local-First e Zero-LLM-Server**: Cada pessoa da equipe usa suas próprias assinaturas locais de CLI (BYOS). Prompts, edições de arquivos, diffs do Git e chaves de API permanecem estritamente na máquina de cada desenvolvedor — o servidor do TBoat armazena **zero chaves de API de LLM** e nunca guarda seu código-fonte.

---

## Workbench de Programação com IA Multiagente

Trabalhe em um único workbench desktop focado em vez de alternar entre abas de terminal espalhadas e janelas de chat isoladas:

- **11 Agentes de Programação Integrados + ACP Personalizado**: Conecte **Codex, Claude Code, Antigravity (`agy`), Cursor, OpenCode, GitHub Copilot, Kimi Code, Kiro, Hermes, WorkBuddy, Qoder**, ou adicione qualquer agente customizado via **ACP** (Agent Client Protocol). Escolha um agente e modelo por thread, ou troque de agente no meio da conversa com handoff automático de contexto.
- **Subagentes Cross-Engine e Git Worktrees Isolados**: Execute múltiplos agentes de código em paralelo dentro de **Git worktrees** separados — por exemplo, coloque o Codex para coordenar o Claude Code e o Antigravity em implementações paralelas, ou peça a um segundo agente um code review somente leitura na mesma etapa.
- **Revisão de Diff, Terminal e Navegador Integrados**: Inspecione alterações linha por linha com **revisão inline de diff do Git por hunk** (faça stage ou descarte hunks individuais), rode testes no terminal integrado, visualize aplicações locais no navegador embutido (enviando elementos do DOM direto para o chat), vincule múltiplos repositórios a uma única tarefa e agende verificações recorrentes por agentes.

![Provedores Multiagente do TBoat — 11 agentes locais de programação integrados mais integração personalizada via ACP](./docs/screenshots/multi-agent-providers.png)

*Traga seus próprios agentes locais de programação e assinaturas — gerencie todos os 11 provedores integrados, agentes ACP personalizados, cotas de uso em tempo real e múltiplas contas em um só lugar.*

---

## Team Agent: Colaboração de Engenharia em Paralelo

A maioria das ferramentas de programação com IA para no notebook de um único desenvolvedor. O TBoat conecta os agentes locais da sua equipe em torno de requisitos de engenharia compartilhados, sem centralizar código-fonte nem chaves de modelos:

- **Fluxos Paralelos Orientados a Requisitos**: Divida um requisito em etapas paralelas (**Design de Produto → Frontend e Backend em paralelo → QA e Aprovação**) com planejamento de sprints, prioridades, prazos e visibilidade em tempo real no quadro sobre quem está desenvolvendo e quem está aguardando.
- **Chat de Grupo de Requisito Fixado e `@TBoat Assistant`**: Cada requisito possui um chat de grupo persistente (`distributed_local`) onde a equipe e o `@TBoat Assistant` alinham escopo, nomes de campos de API e critérios de aceite, enquanto cada dev implementa localmente em sua própria sessão de etapa.
- **Handoffs Interativos entre Etapas e Alertas de Mudança de Contrato**: Os agentes mantêm as notas de etapa atualizadas e redigem handoffs estruturados para o QA. Quando um contrato de API ou critério de aceite muda, o TBoat notifica apenas as etapas impactadas e acompanha as confirmações diretamente no chat.
- **Triagem Privada com IA Local**: Pergunte ao seu agente local como a mensagem de um colega ou uma mudança de requisito afeta a sua base de código — apenas você vê a análise antes de decidir como responder.

![Colaboração em Equipe no TBoat — Pipeline de requisitos com etapas paralelas, Chat de Grupo de Requisito fixado e cartão interativo de handoff entre etapas](./docs/screenshots/team-requirements-chat.png)

*Um requisito construído em paralelo — Produto, Frontend, Backend e QA acompanham suas etapas ao longo de um pipeline de sprint enquanto colaboram com o `@TBoat Assistant` e handoffs entre etapas no chat de grupo fixado.*

---

## Base de Conhecimento Corporativa Autoevolutiva

Transforme o trabalho diário de engenharia em inteligência coletiva duradoura que se acumula automaticamente ao longo das sprints e entre membros da equipe.

### Grafo de Conhecimento de Memória da Equipe

- **Destilado Automaticamente do Trabalho Real**: À medida que a equipe implementa funcionalidades, resolve problemas de integração e aprova entregas em QA, os agentes capturam e revisam automaticamente regras de negócio validadas, decisões arquiteturais e armadilhas conhecidas na memória compartilhada — com histórico completo de versões, proveniência de contribuidores, sinalização de divergências e bloqueio/restauração por administradores.
- **Permissões em 4 Camadas de Escopo**: A memória **Pessoal** permanece estritamente no seu dispositivo; as camadas de **Projeto**, **Departamento** e **Empresa** são compartilhadas conforme o escopo de acesso de cada integrante, garantindo que os agentes recuperem apenas o que aquela pessoa tem permissão para ver.
- **Busca Híbrida Bilíngue e Scanner de Segredos**: Recuperação híbrida determinística bilíngue (CJK + Latino) em 384 dimensões (`pgvector`) integrada com um scanner automático de segredos que bloqueia credenciais sensíveis antes que entrem na memória compartilhada.

![Base de Conhecimento Corporativa do TBoat — Grafo de Conhecimento interativo da Memória da Equipe com escopos de Empresa, Departamento e Projeto](./docs/screenshots/enterprise-knowledge-graph.png)

*Explore e governe o Grafo de Conhecimento vivo da Memória da Equipe da sua organização nas camadas de Empresa, Departamento e Projeto, com tags de domínio, clusters relacionados e proveniência completa de versões.*

### Team Skills Reutilizáveis (MCP Progressive Disclosure)

- **De Passos Testados a Playbooks Publicados**: Os agentes transformam verificações de regressão recorrentes, checklists de release e fluxos validados em **Skill Bundles** versionados e assinados criptograficamente, regidos pela política de revisão e publicação da sua equipe.
- **Sensíveis a Desvios (Drift-Aware) e Sincronizados Nativamente via MCP**: Os Skills mantêm vínculo direto com as Memórias da Equipe das quais dependem — alertando o time para revisar um Skill sempre que uma regra subjacente muda ou expira — e são entregues sob demanda aos agentes locais de cada integrante via Streamable HTTP **`/mcp`** (Progressive Disclosure).

![Biblioteca de Team Skills do TBoat — Team Skills reutilizáveis destilados por agentes com engines alvo, rastreamento de uso e Memórias da Equipe vinculadas](./docs/screenshots/team-skills-library.png)

*Aprove uma vez, reutilize em todo lugar — Team Skills destilados por agentes acompanham resultados de uso, vinculam-se às Memórias da Equipe, empacotam bundles assinados inspecionáveis e sincronizam nativamente via MCP.*

---

## Segurança Local-First e Zero-LLM-Server

A camada de colaboração e conhecimento do TBoat foi projetada para ficar estritamente fora do caminho do seu código-fonte e do faturamento de LLMs:

| Princípio | Como o TBoat Funciona |
|---|---|
| **Zero-LLM-Server e BYOS** | Cada prompt de LLM, edição de arquivo, diff do Git, comando de terminal e pré-visualização no navegador roda **estritamente na máquina do próprio desenvolvedor**, sob sua assinatura de CLI existente. O servidor do TBoat armazena **zero chaves de API de LLM** e nunca recebe seu repositório de código-fonte. |
| **Desktop Resiliente Offline** | Se o servidor cair ou seu notebook ficar sem internet, o TBoat Desktop faz fallback limpo para o modo local — omitindo endpoints MCP corporativos inacessíveis sem desconectar sua sessão nem limpar workspaces locais, e reconectando automaticamente depois. |
| **Compatibilidade Orientada a Capacidades** | Os clientes Desktop podem sempre atualizar livremente e habilitar dinamicamente recursos dependentes do servidor por meio das capacidades em `/api/v1/server-info`, permitindo que servidores self-hosted mais antigos se beneficiem imediatamente das melhorias do cliente. |
| **Atualizações com Zero Telemetria** | Verificações estáticas opcionais em `GET https://updates.tboat.work/manifest.json` enviam zero telemetria. Desative as verificações de atualização em **Configurações → Sistema** ou defina `TBOAT_UPDATE_CHECK_ENABLED=false` em intranets air-gapped (e `TBOAT_CLOUD_BASE_DOMAIN=""` para builds white-label). |

---

## Duas Formas de Executar o TBoat

Ambas as opções executam exatamente o mesmo motor open-source e se conectam ao mesmo aplicativo **TBoat Desktop**:

| Modelo de Deploy | Ideal Para | Ponto de Entrada |
|---|---|---|
| **TBoat Hosted Cloud** | Equipes que querem um workspace HTTPS imediato (`https://<company>.tboat.work`) sem esforço operacional | Crie uma equipe em **[console.tboat.work](https://console.tboat.work)** · Saiba mais em **[www.tboat.work](https://www.tboat.work)** |
| **Self-Hosted Open-Source (Docker)** | Empresas e devs independentes hospedando em sua própria VPC, NAS ou intranet | Baixe `ghcr.io/cnny/tboat-server:latest` ou faça deploy com [`compose.selfhosted.yml`](./compose.selfhosted.yml) |

---

## Instalação do App Desktop

Baixe o instalador pré-compilado mais recente do **TBoat Desktop** para macOS, Windows ou Linux em **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)** (também disponível em **[www.tboat.work](https://www.tboat.work)**):

| Plataforma | Artefato | Passos de Instalação |
|---|---|---|
| **macOS (Apple Silicon `arm64`)** | `TBoat-<version>-mac-arm64.dmg` (ou `.zip`) | Abra o `.dmg`, arraste **TBoat.app** para **Applications** e execute.<br>*(Observação: enquanto os releases não são assinados, se o Gatekeeper do macOS exibir um aviso na primeira abertura, execute `xattr -cr /Applications/TBoat.app` ou clique com o botão direito → Abrir uma vez.)* |
| **Windows (`x64`)** | `TBoat-<version>-win-x64.exe` | Execute o instalador NSIS e siga o assistente de instalação. |
| **Linux (`x64`)** | `TBoat-<version>-x86_64.AppImage` *(v0.1.1: `*-linux-x86_64.AppImage`)* | Execute `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage`. |

### Conectando o TBoat Desktop Após a Abertura

Abra o **TBoat Desktop** → clique em **Connect Workspace** e escolha uma das duas abas integradas:
1. **TBoat Cloud (`*.tboat.work`)**:
   - Já possui um workspace na nuvem? Informe seu **Company Code** curto (ex.: `acme` → `https://acme.tboat.work`) e faça login.
   - Nova equipe? Clique em **Create Cloud Workspace** para abrir **[console.tboat.work](https://console.tboat.work)**; assim que o ambiente for provisionado, clique em **Open in TBoat Desktop** (`tboat://connect?...`) para voltar direto ao app com o workspace e o e-mail do proprietário já preenchidos.
2. **Self-Hosted**:
   - Informe a URL do seu servidor self-hosted (ex.: `https://tboat.your-company.com` ou `http://10.0.0.5:3100`), depois faça login, cadastre-se (sujeito à política de aprovação/convite do administrador) ou inicialize o primeiro administrador.

<details>
<summary><strong>Verificar Checksums do Release (Opcional)</strong></summary>

Todo release inclui o arquivo `SHA256SUMS.txt`:

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

</details>

---

<a id="self-hosted-deployment-guide"></a>

## Guia de Deploy Self-Hosted

Faça deploy do plano de controle completo do TBoat para uma única empresa (`@tboat/server` + Admin SPA pré-compilado + PostgreSQL 17 com `pgvector` + Redis 7) em poucos minutos.

### Pré-requisitos
- Host Linux / macOS com **Docker Engine 24+** e **Docker Compose v2**
- Mínimo de **2 vCPU / 4 GiB RAM / 20+ GiB SSD** (não requer GPU — Zero-LLM-Server)

### Passo 1 — Clonar e Configurar o Ambiente

```bash
git clone https://github.com/cnny/tboat.git
cd tboat
cp .env.selfhosted.example .env.selfhosted
```

Edite `.env.selfhosted` e substitua todos os segredos de exemplo:

```bash
# Gere segredos aleatórios fortes (use hex seguro para URL nas senhas do DB/Redis)
openssl rand -hex 32   # -> COOKIE_SECRET (>= 32 caracteres obrigatórios em produção)
openssl rand -hex 16   # -> POSTGRES_PASSWORD
openssl rand -hex 16   # -> REDIS_PASSWORD
```

Configurações principais em `.env.selfhosted`:
- `PUBLIC_SERVER_URL`: URL externa que usuários e clientes Desktop acessarão (ex.: `https://tboat.your-company.com`; proxies reversos em subcaminho como `https://intranet.corp.com/tboat` também são suportados).
- `TRUST_PROXY`: Defina como `1` ao operar atrás de Nginx / Caddy / Traefik no mesmo host (nunca defina `true` irrestrito na internet pública).
- `TBOAT_BIND_HOST`: Defina como `127.0.0.1` quando a terminação TLS ocorrer via reverse proxy na mesma máquina, ou `0.0.0.0` para acesso direto na LAN.
- `TBOAT_UPDATE_CHECK_ENABLED`: Defina como `false` em intranets air-gapped.

### Passo 2 — Subir a Stack

**Opção A — Compilar e Iniciar com `compose.selfhosted.yml` (Recomendado):**

```bash
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

**Opção B — Usar a Imagem Multi-Arch Pré-Compilada do GHCR (`linux/amd64` e `linux/arm64`):**

```bash
# Sobrescreva a imagem em .env.selfhosted ou faça pull diretamente:
docker pull ghcr.io/cnny/tboat-server:latest
TBOAT_SERVER_IMAGE=ghcr.io/cnny/tboat-server:latest \
  docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --no-build
```

### Passo 3 — Concluir a Inicialização do Primeiro Administrador

1. Inspecione os logs de inicialização para obter o **`setupToken` de uso único válido por 24 horas** (protegido contra tomada concorrente):
   ```bash
   docker compose -f compose.selfhosted.yml logs -f tboat-server
   ```
2. Abra `${PUBLIC_SERVER_URL}/admin/#/setup` no navegador, informe o `setupToken`, o nome da empresa e a primeira conta de administrador Owner.
   - Se o token expirar antes da conclusão do setup, gere um novo:
     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```
   - Para provisionamento automatizado sem interface (headless) em um banco de dados novo, você também pode definir `TBOAT_INITIAL_ADMIN_EMAIL` e `TBOAT_INITIAL_ADMIN_PASSWORD` em `.env.selfhosted`.
3. Verifique a saúde do serviço:
   ```bash
   curl -fsS http://127.0.0.1:3100/api/v1/health
   ```

<details>
<summary><strong>Passo 4 — Proxy Reverso e HTTPS (Exemplo com Caddy / Nginx)</strong></summary>

Certifique-se de desativar o buffering de resposta para que SSE (`/api/v1/sessions/:id/stream`) e Streamable HTTP (`/mcp`) façam streaming imediatamente:

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

</details>

<details>
<summary><strong>Passo 5 — Atualização e Backup de Instâncias Self-Hosted</strong></summary>

As migrações de esquema rodam de forma idempotente na inicialização (`ensureSchema`), permitindo atualizações diretas entre versões menores:

```bash
# 1. Sempre faça backup do PostgreSQL antes de atualizar
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. Baixe a versão mais recente e reinicie
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</details>

---

## Visão Geral da Arquitetura

```mermaid
flowchart LR
  subgraph LocalA["Máquina do Dev A (Nó Pessoal de Dono Único)"]
    DesktopA["TBoat Desktop Workbench"]
    ConnA["Conector Embutido + CLI Local (Codex / Claude / agy / ...)"]
    RepoA["Repositório Git Local + Worktrees"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["Máquina do Dev B (Nó Pessoal de Dono Único)"]
    DesktopB["TBoat Desktop Workbench"]
    ConnB["Conector Embutido + CLI Local"]
    RepoB["Repositório Git Local + Worktrees"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["Plano de Controle TBoat (Zero-LLM-Server)"]
    API["Fastify 5 REST + SSE + WebSocket + Admin SPA"]
    MCP["Streamable HTTP /mcp (Progressive Disclosure)"]
    Search["Busca Híbrida Determinística 384d + Scanner de Segredos"]
    PG[("PostgreSQL 17 + pgvector")]
    Redis[("Redis 7 (Pub/Sub + Presença)")]
    API <--> PG
    API <--> Redis
    MCP <--> PG
    MCP <--> Search
  end

  DesktopA <-->|"REST / SSE / WS (Somente Própria Conta)"| API
  ConnA <-->|"Token MCP com Escopo"| MCP
  DesktopB <-->|"REST / SSE / WS (Somente Própria Conta)"| API
  ConnB <-->|"Token MCP com Escopo"| MCP
```

---

## Início Rápido para Desenvolvimento Local

### Pré-requisitos
- Node.js `>= 22`
- Docker (para PostgreSQL 17 + Redis 7 locais via `compose.yml`)
- Pelo menos uma CLI local de programação instalada e autenticada (ex.: `codex`, `claude`, `agy`)

```bash
# 1. Inicie os bancos de dados de apoio e compile todos os workspaces
cp .env.example .env
npm run db:up
npm install
npm run build

# 2. Terminal 1 — Inicie o plano de controle (http://localhost:3100, Admin em /admin/)
npm run dev:server

# 3. Terminal 2 — Inicie o workbench Desktop em Electron
npm run start:desktop
```

<details>
<summary><strong>Opcional: Conector CLI Headless / Remoto Standalone e Comandos de Verificação</strong></summary>

#### Conector CLI Headless / Remoto Standalone

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

#### Comandos de Verificação

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

</details>

---

## Estrutura do Monorepo e Modelo Open-Core

O TBoat adota uma arquitetura estrita de **Open-Core unidirecional em 2 repositórios**:
- **Este Repositório Público OSS (`cnny/tboat`)**: Servidor single-company 100% open-source (`@tboat/server`), app Desktop (`@tboat/desktop`), Admin SPA (`@tboat/admin`), CLI Connector (`@tboat/connector`), protocolo (`@tboat/protocol`) e design system (`@tboat/design-system`).
- **Wrapper Privado de Nuvem Separado (`tboat-cloud`)**: Consome `@tboat/server` e `@tboat/protocol` estritamente downstream por meio de hooks neutros de extensão Open-Core (`TenantResolver`, `QuotaGuard`, `PublicBaseUrlResolver`, `CookieScopeResolver`, `OriginPolicy`, `TenantDbRunner`) para operar a nuvem multi-tenant hospedada em [www.tboat.work](https://www.tboat.work).

| Diretório | Pacote | Licença (SPDX) | Responsabilidade |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | Schemas Zod, normalização de URL, feature gating por capacidades, manifesto de atualização e máquina de estados de fluxo |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | Tokens de design, temas, tipografia, superfícies e iconografia |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | Daemon local de nó pessoal e CLI que faz a ponte entre agentes locais de código e MCP |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | Plano de controle Zero-LLM-Server, APIs REST/WS/SSE, gateway `/mcp` e exports de biblioteca Open-Core |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | Governança de equipe, aprovação/convite de membros, revisão de skills e Admin SPA de uso (`/admin/`) |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | Workbench multiplataforma em Electron com resiliência offline e conector embutido |

---

## Comunidade, Governança e Licença

- **Site Oficial**: [https://www.tboat.work](https://www.tboat.work)
- **Console da Cloud Hospedada**: [https://console.tboat.work](https://console.tboat.work)
- **GitHub Releases**: [https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **Contribuir**: [CONTRIBUTING.md](./CONTRIBUTING.md) · **CLA**: [CLA.md](./CLA.md)
- **Política de Segurança**: [SECURITY.md](./SECURITY.md) (`security@tboat.work`)
- **Código de Conduta**: [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **Changelog**: [CHANGELOG.md](./CHANGELOG.md)
- **Licenças**: [LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

Hospedar o TBoat por conta própria (self-hosting) para pessoas físicas, equipes e empresas é gratuito sob estas licenças open-source. Se você modificar componentes licenciados sob `AGPL-3.0-only` e disponibilizá-los pela rede, deverá fornecer o código-fonte correspondente sob `AGPL-3.0-only`.
