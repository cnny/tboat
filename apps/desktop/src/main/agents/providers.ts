import { agentName, isCustomAgentKind } from '@tboat/protocol'
import { AGENT_BINARIES, agentEnabled, configuredAgents, isDedicatedProvider } from '../../shared/agents.js'
import { cliLoginCommand, EXTERNAL_PROVIDERS } from './external-agents.js'
import { execFile } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildAugmentedEnv, buildAugmentedPath } from '@tboat/connector'
import type {
  AgentKind,
  AiProviderAuthStatus,
  AiProviderInstallOption,
  AiProviderStatus,
  AppSettings,
  ListProvidersOptions,
  ProviderRunActionInput,
  ProviderRunActionResult,
  TboatInstalledAgentInfo
} from '../../shared/types.js'
import type { LazyTerminalManager } from '../terminal/pty-manager.js'
import { getMainLocale, MAIN_MESSAGES, tMain, type Locale } from '../i18n.js'
import type { AgentRuntimeIsolation } from './types.js'

const execFileAsync = promisify(execFile)
const AGY_USAGE_CACHE_TTL_MS = 60_000
const AGY_USAGE_DEFAULT_TIMEOUT_MS = 15_000
const AGY_PRINT_USAGE_TIMEOUT_MS = 30_000


export interface ProviderStaticMeta {
  id: AgentKind
  name: string
  vendor: string
  description: string
  binaryName: string
  docsUrl: string
  loginHint: string
  installOptions: AiProviderInstallOption[]
}

export function getProviderStaticMeta(
  kind: AgentKind,
  platform: NodeJS.Platform = process.platform,
  locale: Locale = getMainLocale(),
  settings?: AppSettings
): ProviderStaticMeta {
  if (isCustomAgentKind(kind)) {
    const binaryName = settings?.customAcpAgents?.[kind]?.command ?? ''
    return {
      id: kind, name: agentName(kind), vendor: 'ACP', binaryName, description: binaryName,
      docsUrl: 'https://agentclientprotocol.com/', installOptions: [],
      loginHint: locale.startsWith('zh') ? '请在本机终端登录该代理，然后重新检测。' : 'Sign in using the local CLI, then re-check.'
    }
  }
  if (kind === 'codex') {
    const installOptions: AiProviderInstallOption[] =
      platform === 'darwin'
        ? [
            {
              id: 'npm',
              label: tMain('provider.npmRecommended', undefined, locale),
              command: 'npm install -g @openai/codex'
            },
            {
              id: 'brew',
              label: 'Homebrew',
              command: 'brew install --cask codex'
            },
            {
              id: 'script',
              label: tMain('provider.officialScript', undefined, locale),
              command: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh'
            }
          ]
        : platform === 'win32'
          ? [
              {
                id: 'npm',
                label: tMain('provider.npmRecommended', undefined, locale),
                command: 'npm install -g @openai/codex'
              }
            ]
          : [
              {
                id: 'npm',
                label: tMain('provider.npmRecommended', undefined, locale),
                command: 'npm install -g @openai/codex'
              },
              {
                id: 'script',
                label: tMain('provider.officialScript', undefined, locale),
                command: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh'
              }
            ]

    return {
      id: 'codex',
      name: 'Codex',
      vendor: 'OpenAI',
      description: tMain('provider.codex.description', undefined, locale),
      binaryName: 'codex',
      docsUrl: 'https://developers.openai.com/codex/cli',
      loginHint: tMain('provider.codex.loginHint', undefined, locale),
      installOptions
    }
  }

  if (kind !== 'antigravity') {
    const provider = EXTERNAL_PROVIDERS[kind]
    const language = locale.startsWith('zh') ? 0 : 1
    const script = kind === 'hermes' || kind === 'cursor' || kind === 'kimi' || kind === 'kiro'
    return {
      id: kind,
      name: agentName(kind),
      vendor: provider.vendor,
      description: provider.description[language],
      binaryName: AGENT_BINARIES[kind],
      docsUrl: provider.docsUrl,
      loginHint: provider.hint[language],
      installOptions: (kind === 'cursor' || kind === 'kimi') && platform === 'win32' ? [{
        id: 'powershell',
        label: tMain('provider.powershellRecommended', undefined, locale),
        command: kind === 'kimi' ? 'irm https://code.kimi.com/kimi-code/install.ps1 | iex' : "irm 'https://cursor.com/install?win32=true' | iex"
      }] : [{
        id: script ? 'script' : 'npm',
        label: script ? (platform === 'win32' ? 'WSL' : tMain('provider.officialScript', undefined, locale)) : 'npm',
        command: provider.install
      }]
    }
  }

  const agyInstallOptions: AiProviderInstallOption[] =
    platform === 'win32'
      ? [
          {
            id: 'powershell',
            label: tMain('provider.powershellRecommended', undefined, locale),
            command: 'irm https://antigravity.google/cli/install.ps1 | iex'
          }
        ]
      : [
          {
            id: 'script',
            label: tMain('provider.officialScriptRecommended', undefined, locale),
            command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash'
          }
        ]

  return {
    id: 'antigravity',
    name: 'Antigravity',
    vendor: 'Google',
    description: tMain('provider.agy.description', undefined, locale),
    binaryName: 'agy',
    docsUrl: 'https://antigravity.google/docs/getting-started',
    loginHint: tMain('provider.agy.loginHint', undefined, locale),
    installOptions: agyInstallOptions
  }
}

export function shellQuoteArg(value: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) {
    return value
  }
  if (platform === 'win32') {
    return `& '${value.replace(/'/g, "''")}'`
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function parseVersionString(rawOutput: string): string | null {
  const trimmed = rawOutput.trim()
  if (!trimmed) return null
  const match = /(\d+\.\d+\.\d+[^\s]*)/.exec(trimmed)
  return match ? match[1] : trimmed.split(/\r?\n/)[0]?.trim() || null
}

export function parseCodexAuthOutput(
  rawOutput: string,
  exitCode: number,
  locale: Locale = getMainLocale()
): { authStatus: AiProviderAuthStatus; authDetail: string | null } {
  const cleaned = rawOutput.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim()
  const lower = cleaned.toLowerCase()

  if (
    lower.includes('not logged in') ||
    lower.includes('unauthenticated') ||
    lower.includes('logged out') ||
    lower.includes('no credentials')
  ) {
    return { authStatus: 'unauthenticated', authDetail: null }
  }

  if (exitCode === 0 && lower.includes('logged in')) {
    if (lower.includes('chatgpt')) {
      return {
        authStatus: 'authenticated',
        authDetail: tMain('provider.auth.chatgpt', undefined, locale)
      }
    }
    if (lower.includes('api key')) {
      return { authStatus: 'authenticated', authDetail: 'API Key' }
    }
    if (lower.includes('access token')) {
      return { authStatus: 'authenticated', authDetail: 'Access Token' }
    }
    const firstLine = cleaned.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? null
    const fallbackAuth = tMain('provider.auth.authorized', undefined, locale)
    return {
      authStatus: 'authenticated',
      authDetail: firstLine
        ? firstLine.replace(/^logged in(?:\s+using)?\s*/i, '').trim() || fallbackAuth
        : fallbackAuth
    }
  }

  if (exitCode !== 0) {
    return { authStatus: 'unauthenticated', authDetail: null }
  }

  return { authStatus: 'unknown', authDetail: null }
}

export function parseAgyAuthOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  locale: Locale = getMainLocale()
): { authStatus: AiProviderAuthStatus; authDetail: string | null } {
  const combined = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim()
  const lower = combined.toLowerCase()

  if (exitCode === 0) {
    try {
      const parsed = JSON.parse(stdout.trim()) as { status?: string; response?: string } | null
      if (parsed && parsed.status === 'SUCCESS') {
        return {
          authStatus: 'authenticated',
          authDetail: tMain('provider.auth.google', undefined, locale)
        }
      }
    } catch {
      // Fallback to plain text check
    }
    if (
      lower.includes('limit remaining') ||
      lower.includes('gemini models') ||
      lower.includes('quota')
    ) {
      return {
        authStatus: 'authenticated',
        authDetail: tMain('provider.auth.google', undefined, locale)
      }
    }
  }

  if (
    lower.includes('sign in') ||
    lower.includes('not logged in') ||
    lower.includes('login required') ||
    lower.includes('unauthenticated') ||
    lower.includes('unauthorized') ||
    lower.includes('no credentials') ||
    lower.includes('authenticate') ||
    lower.includes('oauth')
  ) {
    return { authStatus: 'unauthenticated', authDetail: null }
  }

  return { authStatus: 'unknown', authDetail: null }
}

export function expandHomePath(rawPath: string, homeDir: string = os.homedir()): string {
  const trimmed = rawPath.trim()
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2))
  }
  return trimmed
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  if (!candidate) return false
  try {
    await access(candidate, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

async function detectLoginShellPath(customShell?: string): Promise<string | null> {
  if (process.platform === 'win32') return null
  const shellBin =
    customShell?.trim() ||
    process.env.SHELL ||
    (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
  try {
    const { stdout } = await execFileAsync(shellBin, ['-ilc', 'printf %s "$PATH"'], {
      timeout: 2500,
      env: process.env
    })
    const trimmed = stdout.trim()
    return trimmed.length > 0 ? trimmed : null
  } catch {
    return null
  }
}

function mergeSearchPaths(
  loginShellPath: string | null,
  extraPath: string | undefined,
  homeDir: string
): string {
  const delimiter = path.delimiter
  const commonBins = [
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.npm-global', 'bin'),
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, '.fnm', 'current', 'bin'),
    path.join(homeDir, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]
  const rawCombined = [
    extraPath ?? '',
    loginShellPath ?? '',
    commonBins.join(delimiter),
    buildAugmentedPath(process.env.PATH, homeDir)
  ]
    .filter(Boolean)
    .join(delimiter)

  const seen = new Set<string>()
  const out: string[] = []
  for (const segment of rawCombined.split(delimiter)) {
    const dir = segment.trim()
    if (dir && !seen.has(dir)) {
      seen.add(dir)
      out.push(dir)
    }
  }
  return out.join(delimiter)
}

async function hasAgyGeminiApiKeyConfig(
  homeDir: string,
  env: NodeJS.ProcessEnv
): Promise<boolean> {
  const apiKey = env.GEMINI_API_KEY?.trim()
  if (!apiKey) return false
  try {
    const raw = await readFile(path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')
    const parsed = JSON.parse(raw) as { modelProvider?: string } | null
    return parsed?.modelProvider === 'gemini'
  } catch {
    return false
  }
}

interface CachedAuthState {
  binaryPath: string
  authStatus: AiProviderAuthStatus
  authDetail: string | null
  checkedAt: number
}

export interface AgyUsageProbeOptions {
  force?: boolean
  isolation?: Pick<AgentRuntimeIsolation, 'agyGeminiDir' | 'agyAppDataDirName'> | null
  signal?: AbortSignal
  allowPrintFallback?: boolean
  timeoutMs?: number
  /** Internal reuse when called from probeAuthStatus with an already-resolved binary/env */
  binaryPath?: string
  env?: NodeJS.ProcessEnv
}

export interface AgyUsageProbeResult {
  ok: boolean
  binaryPath: string | null
  stdout: string
  stderr: string
  exitCode: number | null
  command: 'usage' | 'print-usage'
  parsedJson: unknown | null
  checkedAt: number
  error?: string | null
  failureKind?: 'cli-unavailable' | 'missing-credentials' | 'network' | 'unknown' | null
}

interface InFlightAgyUsageProbe {
  promise: Promise<AgyUsageProbeResult>
  controller: AbortController
  waiters: number
}

function tryParseJsonFromStdout(stdout: string): unknown | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    // Try extracting outermost JSON object in case CLI emitted leading log lines
    const first = trimmed.indexOf('{')
    const last = trimmed.lastIndexOf('}')
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(trimmed.slice(first, last + 1))
      } catch {
        return null
      }
    }
    return null
  }
}

function isAgyAuthErrorOutput(combinedOutput: string): boolean {
  const lower = combinedOutput.toLowerCase()
  return (
    lower.includes('sign in') ||
    lower.includes('not logged in') ||
    lower.includes('login required') ||
    lower.includes('unauthenticated') ||
    lower.includes('unauthorized') ||
    lower.includes('no credentials') ||
    lower.includes('authenticate') ||
    lower.includes('oauth')
  )
}

export interface ProviderManagerOptions {
  getSettings: () => AppSettings
  hasLiveModels?: (kind: AgentKind) => boolean
  terminalManager?: LazyTerminalManager
  onDetectedAgentsUpdated?: (agents: TboatInstalledAgentInfo[]) => void
  resolveActiveRuntimeIsolation?: () => AgentRuntimeIsolation | null
  resolveCodexCliHomeDir?: () => string | null
  resolveAgyEnv?: () => Record<string, string>
  platform?: NodeJS.Platform
  homeDir?: string
}

export class ProviderManager {
  private readonly getSettings: () => AppSettings
  private readonly hasLiveModels?: (kind: AgentKind) => boolean
  private readonly terminalManager?: LazyTerminalManager
  private readonly onDetectedAgentsUpdated?: (agents: TboatInstalledAgentInfo[]) => void
  private readonly resolveActiveRuntimeIsolation?: () => AgentRuntimeIsolation | null
  private readonly resolveCodexCliHomeDir?: () => string | null
  private readonly resolveAgyEnv?: () => Record<string, string>
  private readonly platform: NodeJS.Platform
  private readonly homeDir: string

  private loginShellPath: string | null = null
  private loginShellPathResolved = false
  private readonly statusCache = new Map<AgentKind, AiProviderStatus>()
  private readonly authCache = new Map<AgentKind, CachedAuthState>()
  private readonly agyUsageCache = new Map<string, AgyUsageProbeResult>()
  private readonly agyUsageInFlight = new Map<string, InFlightAgyUsageProbe>()
  private inFlightRefresh: { promise: Promise<AiProviderStatus[]>; probeAuth: boolean } | null = null

  constructor(options: ProviderManagerOptions) {
    this.getSettings = options.getSettings
    this.hasLiveModels = options.hasLiveModels
    this.terminalManager = options.terminalManager
    this.onDetectedAgentsUpdated = options.onDetectedAgentsUpdated
    this.resolveActiveRuntimeIsolation = options.resolveActiveRuntimeIsolation
    this.resolveCodexCliHomeDir = options.resolveCodexCliHomeDir
    this.resolveAgyEnv = options.resolveAgyEnv
    this.platform = options.platform ?? process.platform
    this.homeDir = options.homeDir ?? os.homedir()
  }

  public clearAgyUsageCache(): void {
    this.agyUsageCache.clear()
  }

  public clearAuthCache(kind?: AgentKind): void {
    if (kind) {
      this.authCache.delete(kind)
      if (kind === 'antigravity') {
        this.agyUsageCache.clear()
      }
      return
    }
    this.authCache.clear()
    this.agyUsageCache.clear()
  }

  public resolveDetectedBinarySync(kind: AgentKind): string | null {
    const rawOverride = this.getSettings().agentBinaryOverrides?.[kind]?.trim()
    if (rawOverride) return expandHomePath(rawOverride, this.homeDir)
    const cached = this.statusCache.get(kind)
    return cached?.installed && cached.binaryPath ? cached.binaryPath : null
  }

  public toDetectedAgents(): TboatInstalledAgentInfo[] {
    return configuredAgents(this.getSettings().enabledAgents).map((kind) => {
      const cached = this.statusCache.get(kind)
      return {
        kind,
        available: Boolean(cached?.installed),
        version: cached?.version ?? null,
        binaryPath: cached?.binaryPath ?? null,
        supportsChat: true
      }
    })
  }

  public getCachedProvidersSync(): AiProviderStatus[] {
    const settings = this.getSettings()
    const locale = settings.language ?? getMainLocale()
    const localizeAuthDetail = (detail: string | null): string | null => {
      if (!detail) return null
      const dicts = Object.values(MAIN_MESSAGES).filter(Boolean)
      if (dicts.some((d) => d['provider.auth.chatgpt'] === detail)) {
        return tMain('provider.auth.chatgpt', undefined, locale)
      }
      if (dicts.some((d) => d['provider.auth.google'] === detail)) {
        return tMain('provider.auth.google', undefined, locale)
      }
      if (dicts.some((d) => d['provider.auth.authorized'] === detail)) {
        return tMain('provider.auth.authorized', undefined, locale)
      }
      return detail
    }
    return configuredAgents(settings.enabledAgents).map((kind) => {
      const meta = getProviderStaticMeta(kind, this.platform, locale, settings)
      const cached = this.statusCache.get(kind)
      if (cached) {
        return {
          ...cached,
          description: meta.description,
          installOptions: meta.installOptions,
          loginHint: meta.loginHint,
          authDetail: localizeAuthDetail(cached.authDetail),
          enabled: agentEnabled(settings.enabledAgents, kind),
          binaryOverride: settings.agentBinaryOverrides?.[kind]?.trim() || null
        }
      }
      return {
        id: kind,
        name: meta.name,
        vendor: meta.vendor,
        description: meta.description,
        binaryName: meta.binaryName,
        docsUrl: meta.docsUrl,
        enabled: agentEnabled(settings.enabledAgents, kind),
        installed: false,
        version: null,
        binaryPath: null,
        binaryOverride: settings.agentBinaryOverrides?.[kind]?.trim() || null,
        authStatus: 'not_installed',
        authDetail: null,
        installCommand: meta.installOptions[0]?.command ?? '',
        installOptions: meta.installOptions,
        loginCommand: cliLoginCommand(kind, meta.binaryName),
        logoutCommand: kind === 'codex' ? 'codex logout' : null,
        loginHint: meta.loginHint,
        checkedAt: new Date().toISOString()
      }
    })
  }

  public async getProviders(options: ListProvidersOptions = {}): Promise<AiProviderStatus[]> {
    const { refresh = false, probeAuth = false, agentType } = options
    if (!refresh && !probeAuth && configuredAgents(this.getSettings().enabledAgents).every(kind => this.statusCache.has(kind))) {
      return this.getCachedProvidersSync()
    }
    return this.refresh({ refresh, probeAuth, agentType })
  }

  public async refresh(options: ListProvidersOptions = {}): Promise<AiProviderStatus[]> {
    const { refresh = true, probeAuth = true, agentType } = options

    const pending = !agentType && !refresh ? this.inFlightRefresh : null
    if (pending && (!probeAuth || pending.probeAuth)) {
      return pending.promise
    }

    const work = (async (): Promise<AiProviderStatus[]> => {
      // An install-only startup scan must finish before the login check writes its result.
      if (pending) await pending.promise
      const settings = this.getSettings()
      if (refresh || !this.loginShellPathResolved) {
        this.loginShellPath = await detectLoginShellPath(settings.terminalShell)
        this.loginShellPathResolved = true
      }

      const kinds = configuredAgents(settings.enabledAgents)
      for (const id of this.statusCache.keys()) {
        if (!kinds.includes(id)) this.statusCache.delete(id)
      }
      const targets = agentType ? kinds.filter(id => id === agentType) : kinds
      await Promise.all(
        targets.map(async (kind) => {
          const status = await this.probeSingleProvider(kind, settings, {
            forceAuth: refresh && probeAuth,
            probeAuth
          })
          this.statusCache.set(kind, status)
        })
      )

      // Ensure non-targeted providers also have up-to-date enabled/override fields
      for (const kind of kinds) {
        const existing = this.statusCache.get(kind)
        if (!existing) {
          const status = await this.probeSingleProvider(kind, settings, {
            forceAuth: false,
            probeAuth: false
          })
          this.statusCache.set(kind, status)
        } else {
          this.statusCache.set(kind, {
            ...existing,
            enabled: agentEnabled(settings.enabledAgents, kind),
            binaryOverride: settings.agentBinaryOverrides?.[kind]?.trim() || null
          })
        }
      }

      this.onDetectedAgentsUpdated?.(this.toDetectedAgents())
      return this.getCachedProvidersSync()
    })()

    if (agentType) return work
    this.inFlightRefresh = { promise: work, probeAuth }
    try {
      return await work
    } finally {
      if (this.inFlightRefresh?.promise === work) this.inFlightRefresh = null
    }
  }

  private async resolveBinaryPath(
    kind: AgentKind,
    settings: AppSettings,
    searchPath: string
  ): Promise<string | null> {
    const meta = getProviderStaticMeta(kind, this.platform, settings.language, settings)
    const rawOverride = isCustomAgentKind(kind) ? meta.binaryName : settings.agentBinaryOverrides?.[kind]?.trim()

    if (rawOverride) {
      const override = expandHomePath(rawOverride, this.homeDir)
      if (override.includes('/') || override.includes('\\')) {
        return (await isExecutableFile(override)) ? override : null
      }
      // Command name override — look up in merged searchPath
      return this.findInPath(override, searchPath)
    }

    const envHint =
      process.env[`TBOAT_${kind === 'antigravity' ? 'AGY' : kind.toUpperCase()}_BIN`]?.trim()
    if (envHint && (await isExecutableFile(envHint))) {
      return envHint
    }

    // Qoder ships both command names. Prefer the current CLI entry point.
    for (const binary of kind === 'qoder' ? [meta.binaryName, 'qodercli'] : [meta.binaryName]) {
      const directHit = await this.findInPath(binary, searchPath)
      if (directHit) return directHit
    }

    const locator = this.platform === 'win32' ? 'where' : 'which'
    try {
      const { stdout } = await execFileAsync(locator, [meta.binaryName], {
        timeout: 3000,
        env: buildAugmentedEnv({ PATH: searchPath }, process.env, this.homeDir)
      })
      const first = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (first) return first
    } catch {
      // Not found on PATH
    }

    return null
  }

  private async findInPath(binaryName: string, searchPath: string): Promise<string | null> {
    const exts =
      this.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
    for (const dir of searchPath.split(path.delimiter)) {
      if (!dir) continue
      for (const ext of exts) {
        const candidate = path.join(dir, `${binaryName}${ext}`)
        if (await isExecutableFile(candidate)) {
          return candidate
        }
      }
    }
    return null
  }

  private async probeSingleProvider(
    kind: AgentKind,
    settings: AppSettings,
    options: { forceAuth: boolean; probeAuth: boolean }
  ): Promise<AiProviderStatus> {
    const meta = getProviderStaticMeta(kind, this.platform, settings.language, settings)
    const enabled = agentEnabled(settings.enabledAgents, kind)
    const binaryOverride = settings.agentBinaryOverrides?.[kind]?.trim() || null
    const searchPath = mergeSearchPaths(
      this.loginShellPath,
      settings.agentExtraEnv?.PATH,
      this.homeDir
    )
    const env = buildAugmentedEnv(
      {
        ...settings.agentExtraEnv,
        PATH: searchPath
      },
      process.env,
      this.homeDir
    )

    const binaryPath = await this.resolveBinaryPath(kind, settings, searchPath)
    const checkedAt = new Date().toISOString()

    const loginBinaryToken = binaryPath ? shellQuoteArg(binaryPath, this.platform) : meta.binaryName
    const loginCommand = cliLoginCommand(kind, loginBinaryToken)
    const logoutCommand = kind === 'codex' ? `${loginBinaryToken} logout` : null

    if (!binaryPath) {
      this.authCache.delete(kind)
      return {
        id: kind,
        name: meta.name,
        vendor: meta.vendor,
        description: meta.description,
        binaryName: meta.binaryName,
        docsUrl: meta.docsUrl,
        enabled,
        installed: false,
        version: null,
        binaryPath: null,
        binaryOverride,
        authStatus: 'not_installed',
        authDetail: null,
        installCommand: meta.installOptions[0]?.command ?? '',
        installOptions: meta.installOptions,
        loginCommand,
        logoutCommand,
        loginHint: meta.loginHint,
        checkedAt
      }
    }

    let version: string | null = null
    // Hermes --version performs a synchronous online update check. ACP returns its version locally.
    if (kind !== 'hermes' && !isCustomAgentKind(kind)) {
      try {
        const { stdout, stderr } = await execFileAsync(binaryPath, ['--version'], {
          timeout: 5000,
          env
        })
        version = parseVersionString(`${stdout}\n${stderr}`)
      } catch {
        version = null
      }
    }

    const auth = await this.probeAuthStatus(kind, binaryPath, env, options)

    return {
      id: kind,
      name: meta.name,
      vendor: meta.vendor,
      description: meta.description,
      binaryName: meta.binaryName,
      docsUrl: meta.docsUrl,
      enabled,
      installed: true,
      version,
      binaryPath,
      binaryOverride,
      authStatus: auth.authStatus,
      authDetail: auth.authDetail,
      installCommand: meta.installOptions[0]?.command ?? '',
      installOptions: meta.installOptions,
      loginCommand,
      logoutCommand,
      loginHint: meta.loginHint,
      checkedAt
    }
  }

  private async probeAuthStatus(
    kind: AgentKind,
    binaryPath: string,
    env: NodeJS.ProcessEnv,
    options: { forceAuth: boolean; probeAuth: boolean }
  ): Promise<{ authStatus: AiProviderAuthStatus; authDetail: string | null }> {
    // The external CLIs own authentication. A successful version probe is not proof of login.
    if (!isDedicatedProvider(kind)) return { authStatus: 'unknown', authDetail: null }

    const cached = this.authCache.get(kind)
    const cacheValid =
      cached && cached.binaryPath === binaryPath && Date.now() - cached.checkedAt < 120_000

    if (!options.forceAuth && cacheValid) {
      return { authStatus: cached.authStatus, authDetail: cached.authDetail }
    }

    if (kind === 'codex') {
      // `codex login status` is very fast (~200ms) and local; safe to run whenever installed
      if (!options.probeAuth && !options.forceAuth && cached?.binaryPath === binaryPath) {
        return { authStatus: cached.authStatus, authDetail: cached.authDetail }
      }
      const activeCodexHome = this.resolveCodexCliHomeDir ? this.resolveCodexCliHomeDir() : path.join(this.homeDir, '.codex')
      if (!activeCodexHome) return { authStatus: 'unauthenticated', authDetail: null }
      const codexEnv = { ...env, CODEX_HOME: activeCodexHome }
      try {
        const { stdout, stderr } = await execFileAsync(binaryPath, ['login', 'status'], {
          timeout: 5000,
          env: codexEnv
        })
        const parsed = parseCodexAuthOutput(`${stdout}\n${stderr}`, 0)
        this.authCache.set(kind, {
          binaryPath,
          authStatus: parsed.authStatus,
          authDetail: parsed.authDetail,
          checkedAt: Date.now()
        })
        return parsed
      } catch (err) {
        const execErr = err as { stdout?: string; stderr?: string; code?: number }
        const parsed = parseCodexAuthOutput(
          `${execErr.stdout ?? ''}\n${execErr.stderr ?? ''}`,
          typeof execErr.code === 'number' ? execErr.code : 1
        )
        this.authCache.set(kind, {
          binaryPath,
          authStatus: parsed.authStatus,
          authDetail: parsed.authDetail,
          checkedAt: Date.now()
        })
        return parsed
      }
    }

    // Antigravity (`agy`)
    if (await hasAgyGeminiApiKeyConfig(this.homeDir, env)) {
      const result = { authStatus: 'authenticated' as const, authDetail: 'Gemini API Key' }
      this.authCache.set(kind, { binaryPath, ...result, checkedAt: Date.now() })
      return result
    }

    if (!options.forceAuth && this.hasLiveModels?.('antigravity')) {
      const result = {
        authStatus: 'authenticated' as const,
        authDetail: tMain('provider.auth.google')
      }
      this.authCache.set(kind, { binaryPath, ...result, checkedAt: Date.now() })
      return result
    }

    if (!options.probeAuth) {
      if (cached && cached.binaryPath === binaryPath) {
        return { authStatus: cached.authStatus, authDetail: cached.authDetail }
      }
      return { authStatus: 'unknown', authDetail: null }
    }

    const usageProbe = await this.probeAgyUsage({
      force: options.forceAuth,
      binaryPath,
      env,
      allowPrintFallback: false,
      timeoutMs: 9000
    })
    const parsed = parseAgyAuthOutput(
      usageProbe.stdout,
      usageProbe.stderr,
      usageProbe.exitCode ?? (usageProbe.ok ? 0 : 1)
    )
    this.authCache.set(kind, {
      binaryPath,
      authStatus: parsed.authStatus,
      authDetail: parsed.authDetail,
      checkedAt: Date.now()
    })
    return parsed
  }

  private resolveAgyIsolation(
    explicit?: Pick<AgentRuntimeIsolation, 'agyGeminiDir' | 'agyAppDataDirName'> | null
  ): { agyGeminiDir: string; agyAppDataDirName: string } | null {
    const raw = explicit ?? this.resolveActiveRuntimeIsolation?.() ?? null
    const geminiDir = raw?.agyGeminiDir?.trim()
    const appDataDirName = raw?.agyAppDataDirName?.trim()
    if (!geminiDir || !appDataDirName) return null
    return {
      agyGeminiDir: path.resolve(geminiDir),
      agyAppDataDirName: appDataDirName
    }
  }

  private async execAgyCommand(
    binaryPath: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null; error: string | null; aborted: boolean }> {
    try {
      const { stdout, stderr } = await execFileAsync(binaryPath, args, {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        signal,
        env: {
          ...env,
          AGY_CLI_DISABLE_AUTO_UPDATE: 'true'
        }
      })
      return {
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        exitCode: 0,
        error: null,
        aborted: false
      }
    } catch (err) {
      const execErr = err as {
        stdout?: string
        stderr?: string
        code?: number | string
        name?: string
        message?: string
      }
      const aborted =
        signal.aborted || execErr.name === 'AbortError' || execErr.code === 'ABORT_ERR'
      return {
        stdout: String(execErr.stdout ?? ''),
        stderr: String(execErr.stderr ?? ''),
        exitCode: typeof execErr.code === 'number' ? execErr.code : 1,
        error: execErr.message || String(err),
        aborted
      }
    }
  }

  public async probeAgyUsage(options: AgyUsageProbeOptions = {}): Promise<AgyUsageProbeResult> {
    const settings = this.getSettings()
    let env = options.env
    let binaryPath = options.binaryPath ?? null

    if (!env || !binaryPath) {
      if (!this.loginShellPathResolved) {
        this.loginShellPath = await detectLoginShellPath(settings.terminalShell)
        this.loginShellPathResolved = true
      }
      const searchPath = mergeSearchPaths(
        this.loginShellPath,
        settings.agentExtraEnv?.PATH,
        this.homeDir
      )
      env =
        env ??
        buildAugmentedEnv(
          {
            ...settings.agentExtraEnv,
            PATH: searchPath
          },
          process.env,
          this.homeDir
        )
      if (!binaryPath) {
        binaryPath = await this.resolveBinaryPath('antigravity', settings, searchPath)
      }
    }

    if (!binaryPath) {
      return {
        ok: false,
        binaryPath: null,
        stdout: '',
        stderr: '',
        exitCode: null,
        command: 'usage',
        parsedJson: null,
        checkedAt: Date.now(),
        error: 'Antigravity CLI (agy) is not installed',
        failureKind: 'cli-unavailable'
      }
    }

    if (this.resolveAgyEnv) env = { ...env, ...this.resolveAgyEnv(), PATH: env.PATH }
    const iso = this.resolveAgyIsolation(options.isolation)
    const cacheKey = `${binaryPath}\0${iso?.agyGeminiDir ?? ''}\0${iso?.agyAppDataDirName ?? ''}`
    const now = Date.now()

    if (!options.force) {
      const cached = this.agyUsageCache.get(cacheKey)
      if (cached && now - cached.checkedAt < AGY_USAGE_CACHE_TTL_MS) {
        return cached
      }
    }

    let inFlight = this.agyUsageInFlight.get(cacheKey)
    if (!inFlight) {
      const controller = new AbortController()
      const resolvedBin = binaryPath
      const resolvedEnv = env
      const allowPrintFallback = options.allowPrintFallback !== false
      const usageTimeoutMs = options.timeoutMs ?? AGY_USAGE_DEFAULT_TIMEOUT_MS

      const promise = (async (): Promise<AgyUsageProbeResult> => {
        // The agy root command accepts underscore flags before both usage and -p.
        const isoArgs = iso
          ? ['--gemini_dir', iso.agyGeminiDir, '--app_data_dir', iso.agyAppDataDirName]
          : []

        let run = await this.execAgyCommand(
          resolvedBin,
          [...isoArgs, 'usage', '--json'],
          resolvedEnv,
          usageTimeoutMs,
          controller.signal
        )

        let command: 'usage' | 'print-usage' = 'usage'
        let parsedJson = tryParseJsonFromStdout(run.stdout)
        const combined = `${run.stdout}\n${run.stderr}`

        // Fallback to Orca's `agy -p /usage --output-format json --print-timeout 20s` when `usage` subcommand is unsupported or returns non-JSON
        if (
          allowPrintFallback &&
          !run.aborted &&
          !isAgyAuthErrorOutput(combined) &&
          (run.exitCode !== 0 || parsedJson === null)
        ) {
          const fallbackRun = await this.execAgyCommand(
            resolvedBin,
            [...isoArgs, '-p', '/usage', '--output-format', 'json', '--print-timeout', '20s'],
            resolvedEnv,
            Math.max(usageTimeoutMs, AGY_PRINT_USAGE_TIMEOUT_MS),
            controller.signal
          )
          const fallbackJson = tryParseJsonFromStdout(fallbackRun.stdout)
          if (fallbackRun.exitCode === 0 || fallbackJson !== null) {
            run = fallbackRun
            parsedJson = fallbackJson
            command = 'print-usage'
          }
        }

        const checkedAt = Date.now()
        const finalCombined = `${run.stdout}\n${run.stderr}`
        const authErr = run.exitCode !== 0 && isAgyAuthErrorOutput(finalCombined)
        const ok = run.exitCode === 0 && parsedJson !== null
        const result: AgyUsageProbeResult = {
          ok,
          binaryPath: resolvedBin,
          stdout: run.stdout,
          stderr: run.stderr,
          exitCode: run.exitCode,
          command,
          parsedJson,
          checkedAt,
          error: ok
            ? null
            : run.error || run.stderr.trim() || `agy ${command} exited with code ${run.exitCode ?? 'unknown'}`,
          failureKind: ok
            ? null
            : authErr
              ? 'missing-credentials'
              : /econn|enotfound|etimedout|timeout|network/i.test(finalCombined)
                ? 'network'
                : 'unknown'
        }

        if (!run.aborted && (ok || authErr || allowPrintFallback)) {
          this.agyUsageCache.set(cacheKey, result)
        }
        return result
      })()

      const entry: InFlightAgyUsageProbe = {
        promise,
        controller,
        waiters: 0
      }
      this.agyUsageInFlight.set(cacheKey, entry)
      promise.finally(() => {
        if (this.agyUsageInFlight.get(cacheKey) === entry) {
          this.agyUsageInFlight.delete(cacheKey)
        }
      })
      inFlight = entry
    }

    inFlight.waiters += 1
    const signal = options.signal
    if (!signal) {
      try {
        return await inFlight.promise
      } finally {
        inFlight.waiters = Math.max(0, inFlight.waiters - 1)
      }
    }

    if (signal.aborted) {
      inFlight.waiters = Math.max(0, inFlight.waiters - 1)
      if (inFlight.waiters === 0) inFlight.controller.abort()
      return {
        ok: false,
        binaryPath,
        stdout: '',
        stderr: '',
        exitCode: null,
        command: 'usage',
        parsedJson: null,
        checkedAt: Date.now(),
        error: 'Aborted',
        failureKind: 'unknown'
      }
    }

    return new Promise<AgyUsageProbeResult>((resolve) => {
      let settled = false
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort)
        inFlight.waiters = Math.max(0, inFlight.waiters - 1)
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        if (inFlight.waiters === 0) {
          inFlight.controller.abort()
        }
        resolve({
          ok: false,
          binaryPath,
          stdout: '',
          stderr: '',
          exitCode: null,
          command: 'usage',
          parsedJson: null,
          checkedAt: Date.now(),
          error: 'Aborted',
          failureKind: 'unknown'
        })
      }
      signal.addEventListener('abort', onAbort, { once: true })
      inFlight.promise.then(
        (res) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(res)
        },
        (err) => {
          if (settled) return
          settled = true
          cleanup()
          resolve({
            ok: false,
            binaryPath,
            stdout: '',
            stderr: '',
            exitCode: null,
            command: 'usage',
            parsedJson: null,
            checkedAt: Date.now(),
            error: err instanceof Error ? err.message : String(err),
            failureKind: 'unknown'
          })
        }
      )
    })
  }

  public buildActionSpec(input: ProviderRunActionInput): {
    ok: boolean
    command: string
    title: string
    error?: string
  } {
    const meta = getProviderStaticMeta(input.agentType, this.platform)
    if (input.action === 'install') {
      const chosen =
        (input.installOptionId
          ? meta.installOptions.find((opt) => opt.id === input.installOptionId)
          : null) ?? meta.installOptions[0]
      if (!chosen) {
        return {
          ok: false,
          command: '',
          title: tMain('provider.action.installTitle', { name: meta.name }),
          error: tMain('provider.action.noInstallCommand')
        }
      }
      return {
        ok: true,
        command: chosen.command,
        title: tMain('provider.action.installTitle', { name: meta.name })
      }
    }

    // All account actions go through AgentAccountManager, including first sign-in.
    if (input.agentType === 'antigravity' && input.action === 'logout') {
      return {
        ok: false,
        command: '',
        title: tMain('provider.action.logoutTitle', { name: meta.name }),
        error: tMain('provider.action.agyLogoutHint')
      }
    }

    return {
      ok: false,
      command: '',
      title: meta.name,
      error: tMain('provider.action.unsupported', { action: String(input.action) })
    }
  }

  public async runAction(input: ProviderRunActionInput): Promise<ProviderRunActionResult> {
    const spec = this.buildActionSpec(input)
    if (!spec.ok) {
      return {
        ok: false,
        command: spec.command,
        title: spec.title,
        error: spec.error
      }
    }
    if (!this.terminalManager) {
      return {
        ok: false,
        command: spec.command,
        title: spec.title,
        error: tMain('provider.action.terminalNotReady')
      }
    }

    const settings = this.getSettings()
    const terminalInput = {
      cwd: this.homeDir,
      cols: input.cols ?? 92,
      rows: input.rows ?? 18,
      command: spec.command,
      extraEnv: {
        ...settings.agentExtraEnv,
        ...(input.agentType === 'antigravity' ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {})
      }
    }
    const created = await this.terminalManager.create(terminalInput)

    if (!created.ok || !created.ptyId) {
      return {
        ok: false,
        command: spec.command,
        title: spec.title,
        error: created.error || tMain('provider.action.terminalLaunchFailed')
      }
    }

    return {
      ok: true,
      ptyId: created.ptyId,
      command: spec.command,
      title: spec.title
    }
  }
}
