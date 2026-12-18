import { isCustomAgentKind, type BuiltinAgentKind } from '@tboat/protocol'
import type { AgentKind, DedicatedProvider, AppSettings } from '../../shared/types.js'

export const ACP_ARGS = {
  antigravity: ['acp'],
  claude: [],
  hermes: ['acp'],
  workbuddy: ['--acp'],
  qoder: ['--acp'],
  cursor: ['--disable-auto-update', 'acp'],
  opencode: ['acp', '--standalone'],
  copilot: ['--acp', '--stdio'],
  kimi: ['acp'],
  kiro: ['acp']
} satisfies Record<Exclude<BuiltinAgentKind, 'codex'>, string[]>

export function acpArguments(kind: Exclude<AgentKind, 'codex'>, settings?: AppSettings): string[] {
  if (!isCustomAgentKind(kind)) return [...ACP_ARGS[kind]]
  const agent = settings?.customAcpAgents?.[kind]
  if (!agent) throw new Error(`Missing ACP configuration: ${kind}`)
  return [...agent.args]
}

export const EXTERNAL_PROVIDERS = {
  claude: {
    vendor: 'Anthropic',
    docsUrl: 'https://github.com/agentclientprotocol/claude-agent-acp',
    install: 'npm install -g @agentclientprotocol/claude-agent-acp',
    description: ['通过 Claude Agent ACP 连接 Claude Code，需 Node.js 22 或更高版本。', 'Connect to Claude Code via Claude Agent ACP. Requires Node.js 22 or later.'],
    hint: ['在终端中按照 Claude Code 提示登录。', 'Follow the Claude Code sign-in instructions in the terminal.']
  },
  hermes: {
    vendor: 'Nous Research',
    docsUrl: 'https://github.com/NousResearch/hermes-agent',
    install: 'curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh | bash',
    description: ['使用本机 Hermes Agent 配置的模型和工具。', 'Use the models and tools configured in your local Hermes Agent.'],
    hint: ['在 Hermes 向导中选择服务商和模型，完成授权。', 'Select a provider and model in the Hermes setup wizard.']
  },
  workbuddy: {
    vendor: 'Tencent',
    docsUrl: 'https://www.workbuddy.ai/docs/cli/README',
    install: 'npm install -g @tencent-ai/codebuddy-code',
    description: ['通过腾讯 CodeBuddy Code 命令行工具连接 WorkBuddy Code。', 'Connect to WorkBuddy Code through Tencent’s CodeBuddy Code CLI.'],
    hint: ['在终端确认当前隔离目录，选择登录方式。授权后点击「完成并保存」。', 'Confirm the isolated folder, choose a sign-in method, then click Done & Save.']
  },
  qoder: {
    vendor: 'Qoder',
    docsUrl: 'https://docs.qoder.com/cli/acp',
    install: 'npm install -g @qoder-ai/qodercli',
    description: ['使用本机 Qoder CLI 的账号和模型。', 'Use your local Qoder CLI account and models.'],
    hint: ['按照 Qoder CLI 的提示在浏览器中登录。', 'Follow the Qoder CLI instructions to sign in with your browser.']
  },
  cursor: {
    vendor: 'Anysphere',
    docsUrl: 'https://cursor.com/blog/cli',
    install: 'curl -fsSL https://cursor.com/install | bash',
    description: ['通过 Cursor Agent CLI 使用本机登录的 Cursor 账号和模型。', 'Use your local Cursor account and models through Cursor Agent CLI.'],
    hint: ['在浏览器中完成 Cursor 登录。', 'Sign in to Cursor in your browser.']
  },
  opencode: {
    vendor: 'Anomaly',
    docsUrl: 'https://opencode.ai/docs/cli/acp/',
    install: 'npm install -g @opencode/cli',
    description: ['使用 OpenCode 2 已连接的服务商和模型。', 'Use models from providers connected to OpenCode 2.'],
    hint: ['选择模型服务商并完成授权。', 'Choose a provider and sign in.']
  },
  copilot: {
    vendor: 'GitHub',
    docsUrl: 'https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server',
    install: 'npm install -g @github/copilot',
    description: ['使用 GitHub Copilot CLI 和账号可用的模型。', 'Use the models available to your account in GitHub Copilot CLI.'],
    hint: ['按照终端提示，在浏览器中授权 GitHub Copilot。', 'Follow the terminal instructions to authorize GitHub Copilot in your browser.']
  },
  kimi: {
    vendor: 'Moonshot AI',
    docsUrl: 'https://www.kimi.com/code/docs/kimi-code-cli/reference/kimi-acp',
    install: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
    description: ['通过 Kimi Code CLI 使用本机账号、模型和工具。', 'Use your local Kimi Code CLI account, models and tools.'],
    hint: ['在浏览器中选择 Kimi 账号并授权，完成后自动保存到 TBoat。', 'Choose a Kimi account in the browser. TBoat saves it after authorization.']
  },
  kiro: {
    vendor: 'AWS',
    docsUrl: 'https://kiro.dev/docs/cli/acp/',
    install: 'curl -fsSL https://cli.kiro.dev/install | bash',
    description: ['连接 Kiro CLI，使用当前账号已授权的模型。', 'Connect to Kiro CLI using the models authorized for your account.'],
    hint: ['选择 Kiro 登录方式并按提示授权。', 'Choose a Kiro sign-in method and complete authorization.']
  }
} satisfies Record<Exclude<BuiltinAgentKind, DedicatedProvider>, {
  vendor: string
  docsUrl: string
  install: string
  description: [string, string]
  hint: [string, string]
}>

export const CLI_LOGIN_ARGS = {
  codex: ['login'],
  antigravity: [],
  claude: ['--cli', 'auth', 'login'],
  hermes: ['setup', 'model'],
  workbuddy: [],
  qoder: ['login'],
  cursor: ['--disable-auto-update', 'login'],
  opencode: ['auth', 'login', '--standalone'],
  copilot: ['login', '--device-code'],
  kimi: ['login'],
  kiro: ['login', '--use-device-flow']
} satisfies Record<BuiltinAgentKind, string[]>

export function cliLoginCommand(kind: AgentKind, binary: string): string {
  return isCustomAgentKind(kind) ? '' : [binary, ...CLI_LOGIN_ARGS[kind]].join(' ')
}
