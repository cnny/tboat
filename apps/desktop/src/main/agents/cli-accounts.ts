import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildAugmentedEnv } from '@tboat/connector'
import type { CliAccountProvider } from '../../shared/agents.js'
import { ACP_ARGS } from './external-agents.js'
import { readCopilot } from './external-quota.js'
import { JsonRpcStdioClient } from './jsonrpc-stdio.js'
import { asString, isRecord } from './quota.js'

const exec = promisify(execFile)
const timeout = 20_000

// A managed account must not pick up a token from the user's login shell.
// The unmodified environment remains available through the local CLI option.
const inheritedAuth = {
  antigravity: ['GEMINI_API_KEY', 'AGY_ADC_AUTH'],
  claude: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  hermes: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'NOUS_API_KEY', 'GEMINI_API_KEY'],
  workbuddy: ['CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_API_KEY'],
  qoder: ['QODER_PERSONAL_ACCESS_TOKEN'],
  cursor: ['CURSOR_API_KEY'],
  opencode: ['OPENCODE_AUTH_CONTENT', 'OPENCODE_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'],
  copilot: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
  kimi: ['KIMI_API_KEY', 'KIMI_MODEL_API_KEY', 'KIMI_MODEL_NAME', 'KIMI_MODEL_BASE_URL'],
  kiro: ['KIRO_API_KEY']
}

export function cliAccountEnv(
  provider: CliAccountProvider | 'antigravity', home: string, base: Record<string, string>
): Record<string, string> {
  const env: Record<string, string> = {
    ...base, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache')
  }
  if (process.platform === 'win32') {
    env.APPDATA = path.join(home, 'AppData', 'Roaming')
    env.LOCALAPPDATA = path.join(home, 'AppData', 'Local')
  }
  if (provider === 'hermes' || provider === 'opencode') {
    for (const key of Object.keys({ ...process.env, ...base })) {
      if (key.endsWith('_API_KEY')) env[key] = ''
    }
  }
  for (const key of inheritedAuth[provider]) {
    if (env[key] || process.env[key]) env[key] = ''
  }
  switch (provider) {
    case 'antigravity':
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true'
      env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
      break
    case 'claude': env.CLAUDE_CONFIG_DIR = path.join(home, '.claude'); break
    case 'hermes': env.HERMES_HOME = path.join(home, '.hermes'); break
    case 'workbuddy':
      env.CODEBUDDY_CONFIG_DIR = env.WORKBUDDY_CONFIG_DIR = path.join(home, '.codebuddy')
      break
    case 'qoder': env.QODER_CONFIG_DIR = path.join(home, '.qoder'); break
    case 'cursor':
      // The macOS default credential store is shared across CLI homes.
      env.AGENT_CLI_CREDENTIAL_STORE = 'file'
      env.CURSOR_CONFIG_DIR = env.CURSOR_DATA_DIR = path.join(home, '.cursor')
      break
    case 'opencode': env.OPENCODE_CONFIG_DIR = path.join(home, '.config', 'opencode'); break
    case 'copilot': env.COPILOT_HOME = path.join(home, '.copilot'); break
    case 'kimi': env.KIMI_CODE_HOME = path.join(home, '.kimi-code'); break
    case 'kiro':
      env.KIRO_HOME = path.join(home, '.kiro')
      env.KIRO_DATA_DIR = path.join(home, '.kiro', 'data')
      env.KIRO_RUNTIME_DIR = path.join(home, '.kiro', 'run')
      break
  }
  return env
}

interface CliIdentity {
  id?: string | null
  email?: string | null
  name?: string | null
}

// Only the CLI can confirm that it can read the staged login. A zero exit
// status, a provider name or a previously signed-in default is insufficient.
export async function probeCliAccount(
  provider: CliAccountProvider, command: string, extraEnv: Record<string, string>, local = false
): Promise<CliIdentity | null> {
  const env = buildAugmentedEnv(extraEnv)
  const cwd = extraEnv.HOME
  const json = async (args: string[]): Promise<unknown> => {
    const { stdout } = await exec(command, args, { env, cwd, timeout, windowsHide: true })
    return JSON.parse(stdout)
  }
  try {
    switch (provider) {
      case 'claude': {
        const status = await json(['--cli', 'auth', 'status', '--json'])
        if (!isRecord(status) || status.loggedIn !== true) return null
        const email = asString(status.email)
        return { id: email?.toLowerCase(), email }
      }
      case 'qoder': {
        const status = await json(['status', '-o', 'json'])
        return isRecord(status) && status.logged_in === true ? { email: asString(status.email) } : null
      }
      case 'cursor': {
        const status = await json(['--disable-auto-update', 'status', '--format', 'json'])
        if (!isRecord(status) || status.isAuthenticated !== true) return null
        const user = isRecord(status.userInfo) ? status.userInfo : {}
        return { id: asString(user.userId), email: asString(user.email) }
      }
      case 'kiro': {
        const status = await json(['whoami', '--format', 'json'])
        if (!isRecord(status) || !status.account) return null
        return isRecord(status.account) ? { email: asString(status.account.email) } : {}
      }
      case 'copilot': {
        const status = await readCopilot(command, env, 'auth.getStatus')
        if (!isRecord(status) || status.isAuthenticated !== true) return null
        const login = asString(status.login)
        return { id: login, name: login }
      }
      case 'opencode': {
        const providers = await json(['auth', 'list', '--format', 'json', '--standalone'])
        const connected = Array.isArray(providers) && providers.find(row => isRecord(row) &&
          Array.isArray(row.connections) && row.connections.some(c => isRecord(c) && (local || c.type !== 'env')))
        return connected ? { name: asString(connected.id) } : null
      }
      case 'workbuddy':
      case 'kimi':
      case 'hermes': {
        const client = new JsonRpcStdioClient({
          command, args: ACP_ARGS[provider], env, cwd, onNotification: () => {}
        })
        try {
          const init = await client.request<{ authMethods?: { id: string }[] }>(
            'initialize', { protocolVersion: 1, clientCapabilities: {} }, timeout)
          if (provider === 'kimi') {
            await client.request('authenticate', { methodId: 'login' }, timeout)
            return {}
          }
          if (provider === 'hermes') {
            const backend = init.authMethods?.[0]?.id
            return backend ? { name: backend } : null
          }
          const result = await client.request<{ userInfo?: Record<string, unknown> }>('_codebuddy.ai/getUserInfo', {}, timeout)
          const user = result.userInfo
          if (!user?.userId) return null
          return { id: String(user.userId), name: asString(user.userNickname) || asString(user.userName) }
        } finally {
          await client.dispose()
        }
      }
    }
  } catch {
    // Never forward command output, authentication URLs or credentials to the renderer.
    return null
  }
}
