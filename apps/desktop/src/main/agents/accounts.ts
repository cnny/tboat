import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { prepareIsolatedCodexHome, syncBackRefreshedCodexAuth } from '@tboat/connector'
import { AGENT_KINDS, agentName } from '@tboat/protocol'
import { AGENT_BINARIES, hasManagedAccounts, isDedicatedProvider, LOCAL_CLI_ACCOUNT_ID, type CliAccountProvider } from '../../shared/agents.js'
import { cliAccountEnv, probeCliAccount } from './cli-accounts.js'
import { CLI_LOGIN_ARGS, cliLoginCommand } from './external-agents.js'
import type {
  AgentKind,
  AddAgentAccountInput,
  AgentAccountAuthKind,
  AgentAccountItem,
  AgentAccountLoginStartResult,
  AgentAccountMutationResult,
  AgentAccountQuotaPreview,
  AgentAccountsState,
  AgentProvider,
  AppSettings,
  CancelAgentAccountLoginInput,
  LogoutAgentAccountInput,
  FinishAgentAccountLoginInput,
  ListAgentAccountsOptions,
  ProviderAccountsSnapshot,
  ReauthenticateAgentAccountInput,
  RefreshInactiveAccountQuotasInput,
  RemoveAgentAccountInput,
  RenameAgentAccountInput,
  SelectAgentAccountInput,
} from '../../shared/types.js'
import { tMain } from '../i18n.js'
import type { LazyTerminalManager } from '../terminal/pty-manager.js'
import {
  createAgyNativeCredentialBackend,
  fetchGoogleUserInfo,
  parseAgyCredential,
  type AgyIdentity,
  type AgyNativeCredentialBackend,
  type ParsedAgyCredential,
  type SecretSealer
} from './agy-credentials.js'
import { expandHomePath, shellQuoteArg } from './providers.js'
import {
  CODEX_WHAM_USAGE_URL,
  decodeJwtPayload,
  isJwtExpired,
  parseCodexWhamUsagePayload,
  readCodexAuthCredentials
} from './quota.js'

const MAX_DISPLAY_NAME_LENGTH = 120
const INACTIVE_QUOTA_CACHE_TTL_MS = 90_000
const INACTIVE_QUOTA_HTTP_TIMEOUT_MS = 10_000

interface PersistedCodexAccount {
  id: string
  email: string | null
  displayName: string | null
  planType: string | null
  workspaceLabel: string | null
  providerAccountId: string | null
  providerUserId: string | null
  authKind: AgentAccountAuthKind
  managedHomePath: string
  createdAt: number
  updatedAt: number
  lastAuthenticatedAt: number | null
}

interface PersistedCodexStore {
  version: 1
  activeAccountId: string | null
  accounts: PersistedCodexAccount[]
}

interface PersistedAgyVaultAccount {
  id: string
  email: string | null
  subject: string | null
  displayName: string | null
  authMethod: string
  sealedCredentials: string
  createdAt: number
  updatedAt: number
}

interface PersistedAgyVault {
  version: 1
  selectedAccountId: string | null
  accounts: PersistedAgyVaultAccount[]
}

interface CliAccount {
  id: string
  directoryId: string
  displayName: string | null
  email: string | null
  providerAccountId: string | null
  label: string
  createdAt: number
  updatedAt: number
  lastAuthenticatedAt: number
}

interface CliStore {
  activeAccountId: string | null
  accounts: CliAccount[]
}

interface PendingLoginSession {
  loginSessionId: string
  provider: AgentProvider
  kind: 'add' | 'reauthenticate'
  accountId: string | null
  displayName: string | null
  targetHomePath: string | null
  stagingHomePath: string | null
  ptyId: string | null
  startedAt: number
}

export interface ParsedCodexIdentity {
  hasAuth: boolean
  authKind: AgentAccountAuthKind
  email: string | null
  planType: string | null
  workspaceLabel: string | null
  providerAccountId: string | null
  providerUserId?: string | null
  needsSignIn: boolean
}

export interface AgentAccountManagerOptions {
  userDataPath: string
  getSettings: () => AppSettings
  resolveDetectedBinary?: (kind: AgentProvider) => string | null
  getSpaceCodexHomeDirs?: (accountId: string | null) => string[]
  getSpaceAgyTokenPaths?: (accountId?: string) => string[]
  terminalManager?: LazyTerminalManager
  sealer: SecretSealer
  agyBackend?: AgyNativeCredentialBackend
  fetchImpl?: typeof fetch
  homeDir?: string
  platform?: NodeJS.Platform
  now?: () => number
  onAccountSwitched?: (provider: AgentProvider) => void | Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function normalizeDisplayName(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
    throw new Error(`Account name can be at most ${MAX_DISPLAY_NAME_LENGTH} characters.`)
  }
  return trimmed
}

function formatPlanType(raw: string | null): string | null {
  if (!raw) return null
  const lower = raw.trim().toLowerCase()
  if (!lower) return null
  switch (lower) {
    case 'plus':
      return 'Plus'
    case 'pro':
      return 'Pro'
    case 'prolite':
    case 'pro_lite':
      return 'Pro Lite'
    case 'team':
      return 'Team'
    case 'enterprise':
      return 'Enterprise'
    case 'free':
      return 'Free'
    case 'edu':
      return 'Edu'
    default:
      return raw.trim()
  }
}

function conflictsWithCodexAccount(account: PersistedCodexAccount, identity: ParsedCodexIdentity): boolean {
  // A ChatGPT workspace can be shared. Compare the user ID as well when supplied.
  return Boolean(
    (account.providerAccountId && identity.providerAccountId && account.providerAccountId !== identity.providerAccountId) ||
    (account.providerUserId && identity.providerUserId && account.providerUserId !== identity.providerUserId)
  )
}

export function parseCodexAuthIdentityFromJson(raw: unknown): ParsedCodexIdentity {
  if (!isRecord(raw) || Object.keys(raw).length === 0) {
    return {
      hasAuth: false,
      authKind: 'unknown',
      email: null,
      planType: null,
      workspaceLabel: null,
      providerAccountId: null,
      needsSignIn: true
    }
  }

  const tokens = isRecord(raw.tokens) ? raw.tokens : null
  const accessToken =
    asNonEmptyString(tokens?.access_token) ??
    asNonEmptyString(tokens?.accessToken) ??
    asNonEmptyString(raw.access_token)
  const idToken =
    asNonEmptyString(tokens?.id_token) ??
    asNonEmptyString(tokens?.idToken) ??
    asNonEmptyString(raw.id_token)
  const refreshToken =
    asNonEmptyString(tokens?.refresh_token) ??
    asNonEmptyString(tokens?.refreshToken) ??
    asNonEmptyString(raw.refresh_token)
  const apiKey =
    asNonEmptyString(raw.OPENAI_API_KEY) ??
    asNonEmptyString(raw.openai_api_key) ??
    asNonEmptyString(raw.apiKey)
  const authMode = (asNonEmptyString(raw.auth_mode) ?? asNonEmptyString(raw.authMode) ?? '').toLowerCase()

  if (authMode === 'apikey' || authMode === 'api_key' || (!accessToken && apiKey)) {
    return {
      hasAuth: Boolean(apiKey),
      authKind: 'api-key',
      email: null,
      planType: 'API Key',
      workspaceLabel: null,
      providerAccountId: null,
      needsSignIn: !apiKey
    }
  }

  if (accessToken || idToken || refreshToken) {
    const idPayload = idToken ? decodeJwtPayload(idToken) : null
    const accessPayload = accessToken ? decodeJwtPayload(accessToken) : null

    const idProfile = isRecord(idPayload?.['https://api.openai.com/profile'])
      ? (idPayload['https://api.openai.com/profile'] as Record<string, unknown>)
      : null
    const accessProfile = isRecord(accessPayload?.['https://api.openai.com/profile'])
      ? (accessPayload['https://api.openai.com/profile'] as Record<string, unknown>)
      : null
    const idAuth = isRecord(idPayload?.['https://api.openai.com/auth'])
      ? (idPayload['https://api.openai.com/auth'] as Record<string, unknown>)
      : null
    const accessAuth = isRecord(accessPayload?.['https://api.openai.com/auth'])
      ? (accessPayload['https://api.openai.com/auth'] as Record<string, unknown>)
      : null

    const email =
      asNonEmptyString(raw.email) ??
      asNonEmptyString(idPayload?.email) ??
      asNonEmptyString(idProfile?.email) ??
      asNonEmptyString(accessPayload?.email) ??
      asNonEmptyString(accessProfile?.email)

    const providerAccountId =
      asNonEmptyString(tokens?.account_id) ??
      asNonEmptyString(tokens?.accountId) ??
      asNonEmptyString(raw.account_id) ??
      asNonEmptyString(idAuth?.chatgpt_account_id) ??
      asNonEmptyString(accessAuth?.chatgpt_account_id)
    const providerUserId =
      asNonEmptyString(idAuth?.chatgpt_user_id) ?? asNonEmptyString(idAuth?.user_id) ??
      asNonEmptyString(accessAuth?.chatgpt_user_id) ?? asNonEmptyString(accessAuth?.user_id)

    const rawPlan =
      asNonEmptyString(idAuth?.chatgpt_plan_type) ??
      asNonEmptyString(accessAuth?.chatgpt_plan_type)
    const planType = formatPlanType(rawPlan)

    let workspaceLabel: string | null =
      asNonEmptyString(idAuth?.organization_name) ??
      asNonEmptyString(accessAuth?.organization_name) ??
      asNonEmptyString(idAuth?.org_title) ??
      asNonEmptyString(accessAuth?.org_title)

    if (!workspaceLabel && Array.isArray(idAuth?.organizations) && idAuth.organizations.length > 0) {
      const orgs = idAuth.organizations.filter(isRecord)
      const matchedOrg =
        (providerAccountId
          ? orgs.find((o) => asNonEmptyString(o.id) === providerAccountId)
          : null) ?? orgs.find((o) => o.is_default === true)
      const title = matchedOrg ? asNonEmptyString(matchedOrg.title) : null
      if (title && title.toLowerCase() !== 'personal') {
        workspaceLabel = title
      }
    }

    const hasUsableTokens = Boolean(accessToken && (idToken || refreshToken || email))
    return {
      hasAuth: hasUsableTokens,
      authKind: 'oauth',
      email,
      planType,
      workspaceLabel,
      providerAccountId,
      providerUserId,
      needsSignIn: !hasUsableTokens
    }
  }

  return {
    hasAuth: false,
    authKind: 'unknown',
    email: null,
    planType: null,
    workspaceLabel: null,
    providerAccountId: null,
    needsSignIn: true
  }
}

export async function readCodexIdentityFromAuthFile(authFilePath: string): Promise<ParsedCodexIdentity> {
  try {
    const raw = await readFile(authFilePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    return parseCodexAuthIdentityFromJson(parsed)
  } catch {
    return {
      hasAuth: false,
      authKind: 'unknown',
      email: null,
      planType: null,
      workspaceLabel: null,
      providerAccountId: null,
      needsSignIn: true
    }
  }
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`)
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await chmod(tmp, 0o600).catch(() => undefined)
  await rename(tmp, filePath)
}

async function pathIsFile(targetPath: string): Promise<boolean> {
  try {
    const st = await stat(targetPath)
    return st.isFile()
  } catch {
    return false
  }
}

function buildAccountLabels(params: {
  displayName: string | null
  email: string | null
  workspaceLabel?: string | null
  planType?: string | null
  fallback: string
}): { label: string; secondaryLabel: string | null } {
  const name = params.displayName?.trim() || null
  const email = params.email?.trim() || null
  const label = name || email || params.fallback
  const details: string[] = []
  if (name && email && name.toLowerCase() !== email.toLowerCase()) {
    details.push(email)
  }
  if (params.workspaceLabel?.trim()) {
    details.push(params.workspaceLabel.trim())
  }
  if (params.planType?.trim() && params.planType.trim() !== label) {
    details.push(params.planType.trim())
  }
  return {
    label,
    secondaryLabel: details.length > 0 ? details.join(' · ') : null
  }
}

export class AgentAccountManager {
  private readonly userDataPath: string
  private readonly accountsRootDir: string
  private readonly codexHomesRootDir: string
  private readonly codexStorePath: string
  private readonly agyVaultPath: string

  private readonly getSettings: () => AppSettings
  private readonly resolveDetectedBinary?: (kind: AgentProvider) => string | null
  private readonly getSpaceCodexHomeDirs?: (accountId: string | null) => string[]
  private readonly getSpaceAgyTokenPaths?: (accountId?: string) => string[]
  private readonly terminalManager?: LazyTerminalManager
  private readonly sealer: SecretSealer
  private readonly agyBackend: AgyNativeCredentialBackend
  private readonly fetchImpl: typeof fetch
  private readonly homeDir: string
  private readonly platform: NodeJS.Platform
  private readonly now: () => number
  private readonly onAccountSwitched?: (provider: AgentProvider) => void | Promise<void>

  private initialized = false
  private initPromise: Promise<void> | null = null

  private systemCodex: ParsedCodexIdentity = parseCodexAuthIdentityFromJson(null)
  private codexStore: PersistedCodexStore = {
    version: 1,
    activeAccountId: null,
    accounts: []
  }

  private agyVault: PersistedAgyVault = {
    version: 1,
    selectedAccountId: null,
    accounts: []
  }

  private agyAccountGeneration = 0
  private lastKnownNativeAgy: ParsedAgyCredential | null = null
  private lastNativeAgyProbedAt = 0
  private lastNativeAgyError: string | null = null

  private readonly pendingLogins = new Map<AgentProvider, PendingLoginSession>()
  private readonly mutationTails: Partial<Record<AgentProvider, Promise<void>>> = {}
  private readonly cliStores = new Map<CliAccountProvider, CliStore>()
  private readonly localCliAccounts = new Map<CliAccountProvider, { hasAuth: boolean; email: string | null }>()
  private readonly quotaPreviewCache = new Map<
    string,
    { preview: AgentAccountQuotaPreview; fetchedAt: number }
  >()
  private readonly listeners = new Set<(state: AgentAccountsState) => void>()

  constructor(options: AgentAccountManagerOptions) {
    this.userDataPath = path.resolve(options.userDataPath)
    this.accountsRootDir = path.join(this.userDataPath, 'agent-accounts')
    this.codexHomesRootDir = path.join(this.accountsRootDir, 'codex')
    this.codexStorePath = path.join(this.accountsRootDir, 'codex-accounts.json')
    this.agyVaultPath = path.join(this.accountsRootDir, 'antigravity-vault.json')

    this.getSettings = options.getSettings
    this.resolveDetectedBinary = options.resolveDetectedBinary
    this.getSpaceCodexHomeDirs = options.getSpaceCodexHomeDirs
    this.getSpaceAgyTokenPaths = options.getSpaceAgyTokenPaths
    this.terminalManager = options.terminalManager
    this.sealer = options.sealer
    this.homeDir = options.homeDir ?? os.homedir()
    this.platform = options.platform ?? process.platform
    this.now = options.now ?? (() => Date.now())
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.onAccountSwitched = options.onAccountSwitched
    this.agyBackend =
      options.agyBackend ??
      createAgyNativeCredentialBackend({
        homeDir: this.homeDir,
        platform: this.platform
      })
  }

  public async init(): Promise<void> {
    if (this.initialized) return
    if (!this.initPromise) {
      this.initPromise = this.doInit()
    }
    return this.initPromise
  }

  private async doInit(): Promise<void> {
    await mkdir(this.codexHomesRootDir, { recursive: true, mode: 0o700 })
    await Promise.all([
      this.loadCodexStore(), this.loadAgyVault(),
      ...AGENT_KINDS.map(async provider => {
        if (isDedicatedProvider(provider)) return
        const raw = await readFile(this.cliStorePath(provider), 'utf8').catch(err => {
          if (err.code === 'ENOENT') return null
          throw err
        })
        const store: CliStore = raw ? JSON.parse(raw) : { activeAccountId: null, accounts: [] }
        for (const account of store.accounts) this.cliHome(provider, account.directoryId)
        this.cliStores.set(provider, store)
      })
    ])
    this.systemCodex = await readCodexIdentityFromAuthFile(path.join(this.homeDir, '.codex', 'auth.json'))
    if (existsSync(this.nativeAgyTokenPath)) await this.reconcileNativeAgy()
    await this.syncSpaceAccounts()
    this.initialized = true
  }

  public subscribe(cb: (state: AgentAccountsState) => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  private emitState(state: AgentAccountsState): void {
    if (this.listeners.size === 0) return
    for (const cb of this.listeners) {
      try {
        cb(state)
      } catch {
        // ignore subscriber errors
      }
    }
  }

  private serialize<T>(provider: AgentProvider, work: () => Promise<T>): Promise<T> {
    if (!hasManagedAccounts(provider)) throw new Error(tMain('accounts.error.notFound'))
    const prev = this.mutationTails[provider] ?? Promise.resolve()
    const run = async () => {
      if (provider !== 'antigravity') return work()
      // A probe, login or save can all change the native identity. Notify once
      // for the final account, even when reconciliation ran inside a switch.
      const previous = this.getActiveAgyAccountKeySync()
      try {
        return await work()
      } finally {
        if (previous !== this.getActiveAgyAccountKeySync()) {
          if (!this.agyVault.selectedAccountId) await this.syncAgySpaceHomes()
          await Promise.resolve(this.onAccountSwitched?.('antigravity')).catch(() => undefined)
        }
      }
    }
    const next = prev.then(run, run)
    this.mutationTails[provider] = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  // ─── Runtime Accessors (used by Adapters, Providers, Quota, Spaces) ───────

  public getActiveCodexAccountIdSync(): string | null {
    const id = this.codexStore.activeAccountId
    if (!id) return null
    return this.codexStore.accounts.some((a) => a.id === id) ? id : null
  }

  public getActiveCodexAuthSourcePathSync(): string | null {
    const home = this.getActiveCodexCliHomeDirSync()
    return home ? path.join(home, 'auth.json') : null
  }

  public getActiveCodexCliHomeDirSync(): string | null {
    if (!this.codexStore.activeAccountId) return path.join(this.homeDir, '.codex')
    return this.codexStore.accounts.find((a) => a.id === this.codexStore.activeAccountId)?.managedHomePath ?? null
  }

  /**
   * Stable fingerprint key included in CodexAppServerAdapter runtime fingerprints so
   * switching accounts causes warm sessions to respawn cleanly on their next turn.
   */
  public getActiveCodexAccountKeySync(): string {
    const activeId = this.getActiveCodexAccountIdSync()
    return activeId ? `managed:${activeId}` : 'system'
  }

  /** Storage identity must survive token refreshes, process restarts and account switches. */
  public getActiveAgyAccountIdSync(): string | null {
    if (this.agyVault.selectedAccountId) return this.agyVault.selectedAccountId
    const identity = this.lastKnownNativeAgy?.identity
    const subject = identity?.subject || this.lastKnownNativeAgy?.hintEmail
    if (!subject) return null
    const digest = createHash('sha256').update(JSON.stringify([identity?.issuer, subject])).digest('hex')
    return `native-${digest}`
  }

  /** Reauthentication may require a new process even when the storage identity is unchanged. */
  public getActiveAgyAccountKeySync(): string {
    return `${this.getActiveAgyAccountIdSync() ?? 'native'}#${this.agyAccountGeneration}`
  }

  public getActiveAccountIdSync(provider: AgentProvider): string | null {
    if (provider === 'codex') {
      const selected = this.getActiveCodexAccountIdSync()
      if (selected || !this.systemCodex.hasAuth) return selected
      const { providerAccountId, providerUserId, email } = this.systemCodex
      const key = JSON.stringify([providerAccountId, providerUserId || email])
      return 'native-' + createHash('sha256').update(key).digest('hex')
    }
    if (provider === 'antigravity') return this.getActiveAgyAccountIdSync()
    return this.cliStores.get(provider)?.activeAccountId ?? null
  }

  public getAgentEnv(kind: AgentKind): Record<string, string> {
    const base = this.getSettings().agentExtraEnv
    if (kind === 'antigravity' && this.useAgyFileStorage()) {
      return { ...base, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true', GEMINI_API_KEY: '', AGY_ADC_AUTH: '' }
    }
    if (!hasManagedAccounts(kind) || isDedicatedProvider(kind)) return base
    const store = this.cliStores.get(kind)
    if (!store?.activeAccountId) return base
    const account = store.accounts.find(a => a.id === store.activeAccountId)
    if (!account) throw new Error(tMain('accounts.error.notFound'))
    return cliAccountEnv(kind, this.cliHome(kind, account.directoryId), base)
  }

  public getActiveAccountLabelSync(provider: AgentProvider): string | null {
    if (!isDedicatedProvider(provider)) {
      const store = this.cliStores.get(provider)
      const account = store?.accounts.find(a => a.id === store.activeAccountId)
      return account?.displayName || account?.email || account?.label || this.localCliAccounts.get(provider)?.email || null
    }
    if (provider === 'codex') {
      const activeId = this.getActiveCodexAccountIdSync()
      if (!activeId) return this.systemCodex.email
      const acc = this.codexStore.accounts.find((a) => a.id === activeId)
      if (!acc) return null
      return acc.displayName?.trim() || acc.email?.trim() || null
    }
    const activeId = this.agyVault.selectedAccountId
    if (!activeId) return this.lastKnownNativeAgy?.identity?.email ?? this.lastKnownNativeAgy?.hintEmail ?? null
    const acc = this.agyVault.accounts.find((a) => a.id === activeId)
    if (!acc) return null
    return acc.displayName?.trim() || acc.email?.trim() || null
  }

  // ─── Persistence ──────────────────────────────────────────────────────────

  private assertManagedCodexHomePath(targetHomePath: string): string {
    const resolvedRoot = path.resolve(this.codexHomesRootDir)
    const resolvedTarget = path.resolve(targetHomePath)
    const rel = path.relative(resolvedRoot, resolvedTarget)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Refusing to access Codex account directory outside TBoat managed root.')
    }
    return resolvedTarget
  }

  private async loadCodexStore(): Promise<void> {
    try {
      const raw = await readFile(this.codexStorePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedCodexStore> | null
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.accounts)) {
        const accounts: PersistedCodexAccount[] = []
        for (const item of parsed.accounts) {
          if (!isRecord(item)) continue
          const id = asNonEmptyString(item.id)
          const managedHomePath = asNonEmptyString(item.managedHomePath)
          if (!id || !managedHomePath) continue
          try {
            const safePath = this.assertManagedCodexHomePath(managedHomePath)
            accounts.push({
              id,
              email: asNonEmptyString(item.email),
              displayName: asNonEmptyString(item.displayName),
              planType: asNonEmptyString(item.planType),
              workspaceLabel: asNonEmptyString(item.workspaceLabel),
              providerAccountId: asNonEmptyString(item.providerAccountId),
              providerUserId: asNonEmptyString(item.providerUserId),
              authKind:
                item.authKind === 'oauth' || item.authKind === 'api-key' ? item.authKind : 'unknown',
              managedHomePath: safePath,
              createdAt: typeof item.createdAt === 'number' ? item.createdAt : this.now(),
              updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : this.now(),
              lastAuthenticatedAt:
                typeof item.lastAuthenticatedAt === 'number' ? item.lastAuthenticatedAt : null
            })
          } catch {
            // Skip invalid/outside paths
          }
        }
        const activeId = asNonEmptyString(parsed.activeAccountId)
        this.codexStore = {
          version: 1,
          activeAccountId: activeId && accounts.some((a) => a.id === activeId) ? activeId : null,
          accounts
        }
        return
      }
    } catch {
      // Fresh store
    }
    this.codexStore = { version: 1, activeAccountId: null, accounts: [] }
  }

  private async saveCodexStore(): Promise<void> {
    await atomicWriteJson(this.codexStorePath, this.codexStore)
  }

  private async loadAgyVault(): Promise<void> {
    try {
      const raw = await readFile(this.agyVaultPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedAgyVault> | null
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.accounts)) {
        const accounts: PersistedAgyVaultAccount[] = []
        for (const item of parsed.accounts) {
          if (!isRecord(item)) continue
          const id = asNonEmptyString(item.id)
          const sealedCredentials = asNonEmptyString(item.sealedCredentials)
          if (!id || !sealedCredentials) continue
          accounts.push({
            id,
            email: asNonEmptyString(item.email),
            subject: asNonEmptyString(item.subject),
            displayName: asNonEmptyString(item.displayName),
            authMethod: typeof item.authMethod === 'string' ? item.authMethod : '',
            sealedCredentials,
            createdAt: typeof item.createdAt === 'number' ? item.createdAt : this.now(),
            updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : this.now()
          })
        }
        const selectedId = asNonEmptyString(parsed.selectedAccountId)
        this.agyVault = {
          version: 1,
          selectedAccountId:
            selectedId && accounts.some((a) => a.id === selectedId) ? selectedId : null,
          accounts
        }
        return
      }
    } catch {
      // Fresh vault
    }
    this.agyVault = { version: 1, selectedAccountId: null, accounts: [] }
  }

  private async saveAgyVault(): Promise<void> {
    await atomicWriteJson(this.agyVaultPath, this.agyVault)
  }

  private sealAgyCredentials(contents: string): string {
    if (!this.sealer.isAvailable()) {
      throw new Error('OS secure encryption storage is unavailable; cannot save Antigravity credentials safely.')
    }
    return this.sealer.encrypt(contents)
  }

  private unsealAgyCredentials(sealed: string): ParsedAgyCredential {
    if (!this.sealer.isAvailable()) {
      throw new Error('OS secure encryption storage is unavailable; cannot decrypt saved Antigravity credentials.')
    }
    const raw = this.sealer.decrypt(sealed)
    return parseAgyCredential(raw)
  }

  // ─── Space Home Syncing (Codex) ───────────────────────────────────────────

  public async syncSpaceAccounts(): Promise<void> {
    await Promise.all([this.syncCodexSpaceHomes({ forceSync: false }), this.syncAgySpaceHomes()])
  }

  public async syncCodexSpaceHomes(options: { forceSync: boolean }): Promise<void> {
    await this.syncCodexSpaceAuth(
      this.getActiveAccountIdSync('codex'),
      this.getActiveCodexAuthSourcePathSync(),
      options.forceSync
    )
  }

  private async syncCodexSpaceAuth(
    accountId: string | null,
    sourceAuthFilePath: string | null,
    forceSync: boolean
  ): Promise<void> {
    const spaceDirs = this.getSpaceCodexHomeDirs?.(accountId) ?? []
    await Promise.all(
      spaceDirs.map((dir) =>
        prepareIsolatedCodexHome(dir, this.homeDir, {
          sourceAuthFilePath,
          forceSync
        })
      )
    )
  }

  private async writeBackRefreshedCodexAuthBeforeSwitch(
    previousAccountId: string | null
  ): Promise<void> {
    const previous = this.codexStore.accounts.find((a) => a.id === previousAccountId)
    if (!previous) return
    const spaceDirs = this.getSpaceCodexHomeDirs?.(previous.id) ?? []
    const prevSource = path.join(previous.managedHomePath, 'auth.json')

    for (const dir of spaceDirs) {
      const refreshed = path.join(dir, 'auth.json')
      const file = await lstat(refreshed).catch(() => null)
      if (!file?.isFile()) continue
      const identity = await readCodexIdentityFromAuthFile(refreshed)
      if (conflictsWithCodexAccount(previous, identity)) continue
      await syncBackRefreshedCodexAuth(dir, prevSource).catch(() => undefined)
    }
  }

  // ─── Binary Resolution Helper ─────────────────────────────────────────────

  private resolveBinary(kind: AgentProvider): string {
    const settings = this.getSettings()
    const rawOverride = settings.agentBinaryOverrides?.[kind]?.trim()
    const detected = this.resolveDetectedBinary?.(kind) ?? null
    return (rawOverride ? expandHomePath(rawOverride, this.homeDir) : null) || detected || AGENT_BINARIES[kind]
  }

  // ─── Antigravity Matching & Reconciliation ────────────────────────────────

  private matchesAgyAccount(
    vaultAccount: PersistedAgyVaultAccount,
    nativeCred: ParsedAgyCredential
  ): boolean {
    if (nativeCred.identity?.subject && vaultAccount.subject) {
      return (
        vaultAccount.subject === nativeCred.identity.subject &&
        vaultAccount.authMethod === nativeCred.authMethod
      )
    }
    try {
      const stored = this.unsealAgyCredentials(vaultAccount.sealedCredentials)
      if (nativeCred.refreshToken && stored.refreshToken) {
        return (
          nativeCred.refreshToken === stored.refreshToken &&
          vaultAccount.authMethod === nativeCred.authMethod
        )
      }
      if (nativeCred.accessToken && stored.accessToken === nativeCred.accessToken) {
        return true
      }
    } catch {
      // ignore unseal error during match
    }
    const nativeEmail = nativeCred.identity?.email ?? nativeCred.hintEmail
    if (nativeEmail && vaultAccount.email) {
      return (
        nativeEmail.toLowerCase() === vaultAccount.email.toLowerCase() &&
        vaultAccount.authMethod === nativeCred.authMethod
      )
    }
    return false
  }

  private async resolveAgyIdentity(
    cred: ParsedAgyCredential,
    options?: { allowNetworkLookup?: boolean }
  ): Promise<AgyIdentity | null> {
    if (cred.identity) return cred.identity
    if (!options?.allowNetworkLookup) return null
    if (cred.accessTokenExpiresAt !== null && cred.accessTokenExpiresAt <= this.now()) {
      return null
    }
    try {
      return await fetchGoogleUserInfo(cred.accessToken, this.fetchImpl)
    } catch {
      return null
    }
  }

  private get nativeAgyTokenPath(): string {
    return path.join(this.homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  }

  public useAgyFileStorage(): boolean {
    return Boolean(this.agyVault.selectedAccountId || existsSync(this.nativeAgyTokenPath))
  }

  // agy resolves its token relative to --gemini-dir/--app-data-dir, even when
  // HOME is set. Keep the native CLI untouched and provision only this account's spaces.
  public async syncAgySpaceHomes(replace = false): Promise<void> {
    const paths = this.getSpaceAgyTokenPaths?.() ?? []
    if (!paths.length || !this.useAgyFileStorage()) return
    const selected = this.agyVault.accounts.find(a => a.id === this.agyVault.selectedAccountId)
    const source = selected ? this.unsealAgyCredentials(selected.sealedCredentials)
      : this.lastKnownNativeAgy
    if (!source) return
    for (const file of paths) {
      const existing = await lstat(file).catch(() => null)
      if (existing?.isFile() && !replace) {
        if (selected || existing.mtimeMs >= (await stat(this.nativeAgyTokenPath)).mtimeMs) continue
      }
      await atomicWriteJson(file, JSON.parse(source.contents))
    }
  }

  private async saveRefreshedAgyToken(): Promise<void> {
    const selected = this.agyVault.accounts.find(a => a.id === this.agyVault.selectedAccountId)
    if (!selected) return
    const paths = this.getSpaceAgyTokenPaths?.() ?? []
    let newest = selected.updatedAt
    for (const file of paths) {
      const info = await lstat(file).catch(() => null)
      if (!info?.isFile() || info.mtimeMs <= newest) continue
      const current = parseAgyCredential(await readFile(file, 'utf8'))
      if (!this.matchesAgyAccount(selected, current)) continue
      newest = info.mtimeMs
      selected.sealedCredentials = this.sealAgyCredentials(current.contents)
      selected.updatedAt = newest
    }
  }

  private async reconcileNativeAgy(options?: {
    allowNetworkIdentity?: boolean
  }): Promise<{ current: ParsedAgyCredential | null; error: string | null }> {
    try {
      let current = existsSync(this.nativeAgyTokenPath)
        ? parseAgyCredential(await readFile(this.nativeAgyTokenPath, 'utf8'))
        : await this.agyBackend.read()
      this.lastNativeAgyProbedAt = this.now()
      this.lastNativeAgyError = null

      if (current && !current.identity && options?.allowNetworkIdentity) {
        const lookedUp = await this.resolveAgyIdentity(current, { allowNetworkLookup: true })
        if (lookedUp) {
          current = {
            ...current,
            identity: lookedUp,
            hintEmail: lookedUp.email ?? current.hintEmail
          }
        }
      }

      this.lastKnownNativeAgy = current

      return { current, error: null }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.lastNativeAgyError = msg
      return { current: this.lastKnownNativeAgy, error: msg }
    }
  }

  private async saveNativeAgyIntoVault(
    current: ParsedAgyCredential,
    displayName?: string | null
  ): Promise<{ account: PersistedAgyVaultAccount; created: boolean }> {
    let resolved = current
    if (!resolved.identity) {
      const identity = await this.resolveAgyIdentity(resolved, { allowNetworkLookup: true })
      if (identity) {
        resolved = {
          ...resolved,
          identity,
          hintEmail: identity.email ?? resolved.hintEmail
        }
      }
    }

    const email = resolved.identity?.email ?? resolved.hintEmail ?? null
    const subject = resolved.identity?.subject ?? null
    const now = this.now()
    const sealed = this.sealAgyCredentials(resolved.contents)
    const normalizedName = normalizeDisplayName(displayName)

    const existing = this.agyVault.accounts.find((a) => this.matchesAgyAccount(a, resolved))
    if (existing) {
      existing.email = email ?? existing.email
      existing.subject = subject ?? existing.subject
      existing.authMethod = resolved.authMethod
      existing.sealedCredentials = sealed
      if (normalizedName !== null) {
        existing.displayName = normalizedName
      }
      existing.updatedAt = now
      this.agyVault.selectedAccountId = existing.id
      await this.saveAgyVault()
      return { account: existing, created: false }
    }

    const created: PersistedAgyVaultAccount = {
      id: randomUUID(),
      email,
      subject,
      displayName: normalizedName,
      authMethod: resolved.authMethod,
      sealedCredentials: sealed,
      createdAt: now,
      updatedAt: now
    }
    this.agyVault.accounts.push(created)
    this.agyVault.selectedAccountId = created.id
    await this.saveAgyVault()
    return { account: created, created: true }
  }

  public hasPendingLogin(provider: AgentProvider): boolean {
    return this.pendingLogins.has(provider)
  }

  // ─── Snapshots ────────────────────────────────────────────────────────────

  private async buildCodexSnapshot(): Promise<ProviderAccountsSnapshot> {
    const now = this.now()
    const activeId = this.getActiveCodexAccountIdSync()
    this.systemCodex = await readCodexIdentityFromAuthFile(path.join(this.homeDir, '.codex', 'auth.json'))
    let storeDirty = false
    const items: AgentAccountItem[] = []
    for (const acc of this.codexStore.accounts) {
      const authPath = path.join(acc.managedHomePath, 'auth.json')
      const live = await readCodexIdentityFromAuthFile(authPath)
      const conflict = conflictsWithCodexAccount(acc, live)
      if (live.hasAuth && !conflict) {
        if (live.email && live.email !== acc.email) {
          acc.email = live.email
          storeDirty = true
        }
        if (live.planType && live.planType !== acc.planType) {
          acc.planType = live.planType
          storeDirty = true
        }
        if (live.workspaceLabel !== acc.workspaceLabel && live.workspaceLabel) {
          acc.workspaceLabel = live.workspaceLabel
          storeDirty = true
        }
        if (live.providerAccountId && live.providerAccountId !== acc.providerAccountId) {
          acc.providerAccountId = live.providerAccountId
          storeDirty = true
        }
        if (live.providerUserId && !acc.providerUserId) {
          acc.providerUserId = live.providerUserId
          storeDirty = true
        }
        if (live.authKind !== 'unknown' && live.authKind !== acc.authKind) {
          acc.authKind = live.authKind
          storeDirty = true
        }
      }

      const { label, secondaryLabel } = buildAccountLabels({
        displayName: acc.displayName,
        email: acc.email,
        workspaceLabel: acc.workspaceLabel,
        planType: acc.planType,
        fallback: tMain('accounts.codex.unnamed')
      })

      items.push({
        id: acc.id,
        provider: 'codex',
        email: acc.email,
        displayName: acc.displayName,
        label,
        secondaryLabel,
        planType: acc.planType,
        workspaceLabel: acc.workspaceLabel,
        providerAccountId: acc.providerAccountId,
        authKind: live.hasAuth && !conflict ? live.authKind : acc.authKind,
        active: activeId === acc.id,
        needsSignIn: live.needsSignIn || conflict,
        createdAt: acc.createdAt,
        updatedAt: acc.updatedAt,
        lastAuthenticatedAt: acc.lastAuthenticatedAt,
        quota: this.quotaPreviewCache.get(`codex:${acc.id}`)?.preview ?? null
      })
    }

    if (storeDirty) {
      await this.saveCodexStore().catch(() => undefined)
    }

    items.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1
      return b.updatedAt - a.updatedAt
    })

    const pending = this.pendingLogins.get('codex')
    return {
      provider: 'codex',
      supported: true,
      unsupportedReason: null,
      accounts: items,
      activeAccountId: activeId,
      systemDefault: {
        hasAuth: this.systemCodex.hasAuth, email: this.systemCodex.email, active: activeId === null,
        quota: this.quotaPreviewCache.get('codex:system')?.preview ?? null
      },
      unsavedNativeAccount: null,
      pendingLogin: pending
        ? {
            loginSessionId: pending.loginSessionId,
            kind: pending.kind,
            accountId: pending.accountId,
            startedAt: pending.startedAt
          }
        : null,
      updatedAt: now
    }
  }

  private async buildAgySnapshot(options?: { probeNative?: boolean }): Promise<ProviderAccountsSnapshot> {
    const now = this.now()
    let nativeCred = this.lastKnownNativeAgy
    let unsupportedReason: string | null = null

    if (options?.probeNative) {
      const reconciled = await this.reconcileNativeAgy({ allowNetworkIdentity: false })
      nativeCred = reconciled.current
      if (reconciled.error) {
        unsupportedReason = reconciled.error
      }
    } else if (this.lastNativeAgyError) {
      unsupportedReason = this.lastNativeAgyError
    }

    const effectiveActiveId = this.agyVault.selectedAccountId

    const items: AgentAccountItem[] = this.agyVault.accounts.map((acc) => {
      const { label, secondaryLabel } = buildAccountLabels({
        displayName: acc.displayName,
        email: acc.email,
        fallback: acc.subject || tMain('accounts.agy.savedGoogle')
      })
      return {
        id: acc.id,
        provider: 'antigravity',
        email: acc.email,
        displayName: acc.displayName,
        label,
        secondaryLabel,
        planType: null,
        workspaceLabel: null,
        providerAccountId: acc.subject,
        authKind: 'oauth',
        active: effectiveActiveId === acc.id,
        needsSignIn: false,
        createdAt: acc.createdAt,
        updatedAt: acc.updatedAt,
        lastAuthenticatedAt: acc.updatedAt,
        quota: null
      }
    })

    items.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1
      return b.updatedAt - a.updatedAt
    })

    const pending = this.pendingLogins.get('antigravity')
    return {
      provider: 'antigravity',
      supported: this.sealer.isAvailable(),
      unsupportedReason:
        !this.sealer.isAvailable()
          ? tMain('accounts.agy.sealerUnavailable')
          : unsupportedReason,
      accounts: items,
      activeAccountId: effectiveActiveId,
      systemDefault: {
        active: effectiveActiveId === null, hasAuth: Boolean(nativeCred),
        email: nativeCred?.identity?.email ?? nativeCred?.hintEmail ?? null
      },
      unsavedNativeAccount: nativeCred && !this.agyVault.accounts.some(a => this.matchesAgyAccount(a, nativeCred)) ? {
        email: nativeCred.identity?.email ?? nativeCred.hintEmail ?? null,
        subject: nativeCred.identity?.subject ?? null,
        authMethod: nativeCred.authMethod,
        label: nativeCred.identity?.email || nativeCred.hintEmail || tMain('accounts.codex.systemDefault')
      } : null,
      pendingLogin: pending
        ? {
            loginSessionId: pending.loginSessionId,
            kind: pending.kind,
            accountId: pending.accountId,
            startedAt: pending.startedAt
          }
        : null,
      updatedAt: now
    }
  }

  private async buildFullState(options?: { probeAgyNative?: boolean }): Promise<AgentAccountsState> {
    const [codex, antigravity] = await Promise.all([
      this.buildCodexSnapshot(),
      this.buildAgySnapshot({ probeNative: options?.probeAgyNative })
    ])
    const providers = { codex, antigravity } as AgentAccountsState['providers']
    for (const [provider, store] of this.cliStores) {
      const local = this.localCliAccounts.get(provider)
      const pending = this.pendingLogins.get(provider)
      providers[provider] = {
        provider, supported: true, unsupportedReason: null, activeAccountId: store.activeAccountId,
        systemDefault: local ? { ...local, active: !store.activeAccountId } : undefined,
        accounts: store.accounts.map(account => ({
          id: account.id, provider, email: account.email, displayName: account.displayName,
          ...buildAccountLabels({ ...account, fallback: account.label }),
          planType: null, workspaceLabel: null, providerAccountId: account.providerAccountId,
          authKind: 'unknown', active: store.activeAccountId === account.id, needsSignIn: false,
          createdAt: account.createdAt, updatedAt: account.updatedAt, lastAuthenticatedAt: account.lastAuthenticatedAt
        })),
        pendingLogin: pending ? {
          loginSessionId: pending.loginSessionId, kind: pending.kind, accountId: pending.accountId, startedAt: pending.startedAt
        } : null,
        unsavedNativeAccount: null, updatedAt: this.now()
      }
    }
    return {
      providers,
      updatedAt: this.now()
    }
  }

  // ─── Public API Methods ───────────────────────────────────────────────────

  public async listAccounts(options: ListAgentAccountsOptions = {}): Promise<AgentAccountsState> {
    await this.init()
    if (options.probeNative) {
      // The active catalog describes a managed account. Check the original CLI
      // separately before offering a switch back to the local default.
      await Promise.all([...this.cliStores].map(async ([provider, store]) => {
        if (store.activeAccountId && (!options.provider || provider === options.provider)) {
          await this.readLocalCliAccount(provider)
        }
      }))
    }
    const probeAgyNative =
      Boolean(options.probeNative) &&
      (!options.provider || options.provider === 'antigravity')
    return probeAgyNative
      ? this.serialize('antigravity', () => this.buildFullState({ probeAgyNative: true }))
      : this.buildFullState()
  }

  public async selectAccount(input: SelectAgentAccountInput): Promise<AgentAccountMutationResult> {
    await this.init()
    return this.serialize(input.provider, async () => {
      try {
        const nextId = input.accountId === LOCAL_CLI_ACCOUNT_ID ? null : input.accountId
        if (input.provider === 'codex') return await this.selectCodexAccount(nextId)
        if (input.provider === 'antigravity') return await this.selectAgyAccount(nextId)
        const store = this.cliStores.get(input.provider)!
        if (nextId === null) {
          const native = await this.readLocalCliAccount(input.provider)
          if (!native) throw new Error(tMain('accounts.error.incomplete', { name: agentName(input.provider) }))
        } else {
          const target = this.cliTarget(input.provider, nextId)
          await this.verifyCliAccount(input.provider, target.directoryId, target)
        }
        return await this.saveCliAccounts(input.provider, { ...store, activeAccountId: nextId })
      } catch (err) {
        const state = await this.buildFullState({ probeAgyNative: false })
        return {
          ok: false,
          state,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })
  }

  private async selectCodexAccount(accountId: string | null): Promise<AgentAccountMutationResult> {
    const prevId = this.getActiveCodexAccountIdSync()
    const target = this.codexStore.accounts.find(a => a.id === accountId)
    if (accountId !== null && !target) throw new Error(tMain('accounts.error.notFound'))
    const live = await readCodexIdentityFromAuthFile(path.join(target?.managedHomePath ?? path.join(this.homeDir, '.codex'), 'auth.json'))
    if (!target) this.systemCodex = live
    if (live.needsSignIn || (target && conflictsWithCodexAccount(target, live))) {
      throw new Error(tMain(target ? 'accounts.codex.needsSignIn' : 'accounts.codex.systemNotSignedIn'))
    }
    const targetLabel = target?.displayName || live.email || target?.email ||
      tMain(target ? 'accounts.codex.unnamed' : 'accounts.codex.systemDefault')

    const changed = prevId !== accountId
    if (changed) {
      await this.writeBackRefreshedCodexAuthBeforeSwitch(prevId)
      this.codexStore.activeAccountId = accountId
      await this.saveCodexStore()
      await this.syncCodexSpaceHomes({ forceSync: true })
      await Promise.resolve(this.onAccountSwitched?.('codex')).catch(() => undefined)
    }

    const state = await this.buildFullState({ probeAgyNative: false })
    this.emitState(state)
    return {
      ok: true,
      state,
      accountId,
      accountLabel: targetLabel,
      switched: changed
    }
  }

  private async selectAgyAccount(accountId: string | null): Promise<AgentAccountMutationResult> {
    const target = this.agyVault.accounts.find(a => a.id === accountId)
    if (accountId !== null && !target) throw new Error(tMain('accounts.error.notFound'))
    if (target) this.unsealAgyCredentials(target.sealedCredentials)
    else {
      const { current, error } = await this.reconcileNativeAgy()
      if (error || !current) throw new Error(error || tMain('accounts.agy.notSignedIn'))
    }
    const previous = this.agyVault.selectedAccountId
    if (previous !== accountId) {
      await this.saveRefreshedAgyToken()
      this.agyVault.selectedAccountId = accountId
      try {
        await this.syncAgySpaceHomes(true)
        await this.saveAgyVault()
      } catch (err) {
        this.agyVault.selectedAccountId = previous
        throw err
      }
      this.agyAccountGeneration++
    }
    const state = await this.buildFullState()
    this.emitState(state)
    return { ok: true, state, accountId, accountLabel: this.getActiveAccountLabelSync('antigravity'), switched: previous !== accountId }
  }

  public async addAccount(input: AddAgentAccountInput): Promise<AgentAccountLoginStartResult> {
    await this.init()
    const mode = input.mode ?? 'login'
    return this.serialize(input.provider, async () => {
      try {
        if (input.provider === 'codex') {
          if (mode === 'save-current') {
            return await this.saveCurrentCodexSystemAccount(input.displayName)
          }
          return await this.startCodexLogin({
            kind: 'add',
            accountId: null,
            displayName: input.displayName ?? null,
            cols: input.cols,
            rows: input.rows
          })
        }
        if (input.provider !== 'antigravity') {
          if (mode === 'save-current') throw new Error(tMain('provider.action.unsupported', { action: mode }))
          return await this.startCliLogin(input.provider, input, null)
        }
        if (mode === 'save-current') {
          return await this.saveCurrentAgyAccount(input.displayName)
        }
        return await this.startCliLogin(input.provider, input, null)
      } catch (err) {
        const state = await this.buildFullState({ probeAgyNative: false })
        return {
          ok: false,
          mode,
          state,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })
  }

  public async reauthenticateAccount(
    input: ReauthenticateAgentAccountInput
  ): Promise<AgentAccountLoginStartResult> {
    await this.init()
    return this.serialize(input.provider, async () => {
      try {
        if (input.provider === 'codex') {
          if (input.accountId === LOCAL_CLI_ACCOUNT_ID) {
            return await this.startCodexLogin({
              kind: 'reauthenticate', accountId: LOCAL_CLI_ACCOUNT_ID, displayName: null, cols: input.cols, rows: input.rows
            })
          }
          const target = this.codexStore.accounts.find((a) => a.id === input.accountId)
          if (!target) throw new Error(tMain('accounts.error.notFound'))
          return await this.startCodexLogin({
            kind: 'reauthenticate',
            accountId: target.id,
            displayName: target.displayName,
            cols: input.cols,
            rows: input.rows
          })
        }
        if (input.provider === 'antigravity') {
          if (input.accountId !== LOCAL_CLI_ACCOUNT_ID && !this.agyVault.accounts.some(a => a.id === input.accountId)) throw new Error(tMain('accounts.error.notFound'))
        } else if (input.accountId !== LOCAL_CLI_ACCOUNT_ID) {
          this.cliTarget(input.provider, input.accountId)
        }
        return await this.startCliLogin(input.provider, input, input.accountId)
      } catch (err) {
        const state = await this.buildFullState({ probeAgyNative: false })
        return {
          ok: false,
          mode: 'login',
          state,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })
  }

  private async saveCurrentCodexSystemAccount(
    displayName?: string | null
  ): Promise<AgentAccountLoginStartResult> {
    // An explicit import creates a separate profile without cloning the OAuth refresh token.
    const sysAuthPath = path.join(this.homeDir, '.codex', 'auth.json')
    const raw: unknown = await readFile(sysAuthPath, 'utf8').then((s) => JSON.parse(s)).catch(() => null)
    const identity = parseCodexAuthIdentityFromJson(raw)
    if (!identity.hasAuth || !isRecord(raw)) {
      throw new Error(tMain('accounts.codex.systemNotSignedIn'))
    }

    const now = this.now()
    let account = this.findMatchingCodexAccount(identity)
    if (!account) {
      const id = randomUUID()
      const managedHomePath = this.assertManagedCodexHomePath(path.join(this.codexHomesRootDir, id, 'home'))
      await mkdir(managedHomePath, { recursive: true, mode: 0o700 })
      if (identity.authKind === 'api-key') {
        const key = asNonEmptyString(raw.OPENAI_API_KEY) ?? asNonEmptyString(raw.openai_api_key) ?? asNonEmptyString(raw.apiKey)
        await atomicWriteJson(path.join(managedHomePath, 'auth.json'), { OPENAI_API_KEY: key })
      }
      account = {
        id,
        email: identity.email,
        displayName: normalizeDisplayName(displayName),
        planType: identity.planType,
        workspaceLabel: identity.workspaceLabel,
        providerAccountId: identity.providerAccountId,
        providerUserId: identity.providerUserId ?? null,
        authKind: identity.authKind,
        managedHomePath,
        createdAt: now,
        updatedAt: now,
        lastAuthenticatedAt: identity.authKind === 'api-key' ? now : null
      }
      this.codexStore.accounts.push(account)
      await this.saveCodexStore()
    }

    const managed = await readCodexIdentityFromAuthFile(path.join(account.managedHomePath, 'auth.json'))
    const state = managed.hasAuth
      ? (await this.selectCodexAccount(account.id)).state
      : await this.buildFullState({ probeAgyNative: false })
    if (!managed.hasAuth) this.emitState(state)
    return {
      ok: true,
      mode: 'save-current',
      state,
      accountId: account.id,
      accountLabel: account.displayName || account.email || tMain('accounts.codex.unnamed')
    }
  }

  private async saveCurrentAgyAccount(
    displayName?: string | null
  ): Promise<AgentAccountLoginStartResult> {
    const { current, error } = await this.reconcileNativeAgy({ allowNetworkIdentity: true })
    if (error) {
      throw new Error(error)
    }
    if (!current) {
      throw new Error(tMain('accounts.agy.notSignedIn'))
    }
    const { account } = await this.saveNativeAgyIntoVault(current, displayName)
    await this.syncAgySpaceHomes(true)
    const state = await this.buildFullState({ probeAgyNative: false })
    this.emitState(state)
    return {
      ok: true,
      mode: 'save-current',
      state,
      accountId: account.id,
      accountLabel: account.displayName || account.email || account.subject || tMain('accounts.agy.savedGoogle')
    }
  }

  private async cleanupPendingLogin(provider: AgentProvider, killPty = true): Promise<void> {
    const prev = this.pendingLogins.get(provider)
    if (!prev) return
    this.pendingLogins.delete(provider)
    if (killPty && prev.ptyId) {
      await this.terminalManager?.kill(prev.ptyId, true)
    }
    if (prev.stagingHomePath) {
      try {
        const safe = provider === 'codex' ? this.assertManagedCodexHomePath(prev.stagingHomePath)
          : this.cliHome(provider, prev.loginSessionId)
        await rm(safe, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
    if (!prev.stagingHomePath && prev.provider === 'codex' && prev.targetHomePath) {
      // Remove orphan managed home if it wasn't registered in codexStore
      const registered = this.codexStore.accounts.some(
        (a) => path.resolve(a.managedHomePath) === path.resolve(prev.targetHomePath!)
      )
      if (!registered) {
        try {
          const safe = this.assertManagedCodexHomePath(path.dirname(prev.targetHomePath))
          await rm(safe, { recursive: true, force: true })
        } catch {
          // ignore
        }
      }
    }
  }

  private async startCodexLogin(params: {
    kind: 'add' | 'reauthenticate'
    accountId: string | null
    displayName: string | null
    cols?: number
    rows?: number
  }): Promise<AgentAccountLoginStartResult> {
    if (!this.terminalManager) {
      throw new Error(tMain('provider.action.terminalNotReady'))
    }
    await this.cleanupPendingLogin('codex', true)

    const loginSessionId = randomUUID()
    let targetHomePath: string
    let stagingHomePath: string | null = null
    let loginCodexHome: string

    if (params.kind === 'reauthenticate' && params.accountId && params.accountId !== LOCAL_CLI_ACCOUNT_ID) {
      const existing = this.codexStore.accounts.find((a) => a.id === params.accountId)
      if (!existing) throw new Error(tMain('accounts.error.notFound'))
      targetHomePath = this.assertManagedCodexHomePath(existing.managedHomePath)
      stagingHomePath = this.assertManagedCodexHomePath(
        path.join(path.dirname(targetHomePath), `reauth-staging-${loginSessionId.slice(0, 8)}`)
      )
      await mkdir(stagingHomePath, { recursive: true, mode: 0o700 })
      loginCodexHome = stagingHomePath
    } else {
      const accountId = randomUUID()
      targetHomePath = this.assertManagedCodexHomePath(
        path.join(this.codexHomesRootDir, accountId, 'home')
      )
      await mkdir(targetHomePath, { recursive: true, mode: 0o700 })
      loginCodexHome = targetHomePath
      params = { ...params, accountId }
    }

    const file = this.resolveBinary('codex')
    const quotedBin = shellQuoteArg(file, this.platform)
    const command = `${quotedBin} login`
    const created = await this.terminalManager.create(
      {
        cwd: this.homeDir,
        cols: params.cols ?? 92,
        rows: params.rows ?? 16,
        command,
        extraEnv: this.getSettings().agentExtraEnv
      },
      loginCodexHome,
      { file, args: CLI_LOGIN_ARGS.codex }
    )

    if (!created.ok || !created.ptyId) {
      if (stagingHomePath) {
        await rm(stagingHomePath, { recursive: true, force: true }).catch(() => undefined)
      } else {
        await rm(path.dirname(targetHomePath), { recursive: true, force: true }).catch(() => undefined)
      }
      throw new Error(created.error || tMain('provider.action.terminalLaunchFailed'))
    }

    this.pendingLogins.set('codex', {
      loginSessionId,
      provider: 'codex',
      kind: params.kind,
      accountId: params.accountId,
      displayName: normalizeDisplayName(params.displayName),
      targetHomePath,
      stagingHomePath,
      ptyId: created.ptyId,
      startedAt: this.now()
    })

    const title =
      params.kind === 'reauthenticate'
        ? tMain('accounts.action.reauthTitle', { name: 'Codex' })
        : tMain('accounts.action.addTitle', { name: 'Codex' })
    const state = await this.buildFullState({ probeAgyNative: false })
    this.emitState(state)
    return {
      ok: true,
      mode: 'login',
      state,
      loginSessionId,
      ptyId: created.ptyId,
      command,
      title
    }
  }

  private cliStorePath(provider: CliAccountProvider): string {
    return path.join(this.accountsRootDir, provider, 'accounts.json')
  }

  private cliHome(provider: Exclude<AgentProvider, 'codex'>, directoryId: string): string {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(directoryId)) {
      throw new Error(tMain('accounts.error.notFound'))
    }
    return path.join(this.accountsRootDir, provider, directoryId)
  }

  private cliTarget(provider: CliAccountProvider, accountId: string): CliAccount {
    const target = this.cliStores.get(provider)?.accounts.find(a => a.id === accountId)
    if (!target) throw new Error(tMain('accounts.error.notFound'))
    return target
  }

  private async readLocalCliAccount(provider: CliAccountProvider) {
    const identity = await probeCliAccount(provider, this.resolveBinary(provider),
      { HOME: this.homeDir, ...this.getSettings().agentExtraEnv }, true)
    this.localCliAccounts.set(provider, { hasAuth: Boolean(identity), email: identity?.email ?? null })
    return identity
  }

  private async saveCliAccounts(provider: CliAccountProvider, next: CliStore): Promise<AgentAccountMutationResult> {
    const previous = this.cliStores.get(provider)!
    const activeDir = (store: CliStore) => store.accounts.find(a => a.id === store.activeAccountId)?.directoryId
    const switched = activeDir(previous) !== activeDir(next)
    if (!previous.activeAccountId && next.activeAccountId) await this.readLocalCliAccount(provider)
    await atomicWriteJson(this.cliStorePath(provider), next)
    this.cliStores.set(provider, next)
    if (switched) await Promise.resolve(this.onAccountSwitched?.(provider)).catch(() => undefined)
    const state = await this.buildFullState()
    this.emitState(state)
    return {
      ok: true, switched, state, accountId: next.activeAccountId, accountLabel: this.getActiveAccountLabelSync(provider)
    }
  }

  private async verifyCliAccount(provider: CliAccountProvider, directoryId: string, target?: CliAccount) {
    const env = cliAccountEnv(provider, this.cliHome(provider, directoryId), this.getSettings().agentExtraEnv)
    const identity = await probeCliAccount(provider, this.resolveBinary(provider), env)
    if (!identity) throw new Error(tMain('accounts.error.incomplete', { name: agentName(provider) }))
    const id = identity.id || identity.email?.toLowerCase() || null
    if (target?.providerAccountId && id && target.providerAccountId !== id) {
      throw new Error(tMain('accounts.error.different'))
    }
    return { ...identity, id }
  }

  private async startCliLogin(
    provider: Exclude<AgentProvider, 'codex'>, input: AddAgentAccountInput | ReauthenticateAgentAccountInput,
    accountId: string | null
  ): Promise<AgentAccountLoginStartResult> {
    if (!this.terminalManager) throw new Error(tMain('provider.action.terminalNotReady'))
    const displayName = normalizeDisplayName('displayName' in input ? input.displayName : null)
    await this.cleanupPendingLogin(provider)
    if (provider === 'antigravity' && !this.sealer.isAvailable()) {
      throw new Error(tMain('accounts.agy.sealerUnavailable'))
    }

    const loginSessionId = randomUUID()
    const home = this.cliHome(provider, loginSessionId)
    const file = this.resolveBinary(provider)
    const command = cliLoginCommand(provider, shellQuoteArg(file, this.platform))
    const extraEnv = cliAccountEnv(provider, home, this.getSettings().agentExtraEnv)
    await mkdir(home, { recursive: true, mode: 0o700 })
    try {
      if (provider === 'kimi') {
        // Keep the configured Kimi region, never the previous login.
        const source = accountId && accountId !== LOCAL_CLI_ACCOUNT_ID
          ? path.join(this.cliHome(provider, this.cliTarget(provider, accountId).directoryId), '.kimi-code')
          : this.getAgentEnv(provider).KIMI_CODE_HOME || process.env.KIMI_CODE_HOME || path.join(this.homeDir, '.kimi-code')
        await mkdir(extraEnv.KIMI_CODE_HOME, { recursive: true, mode: 0o700 })
        await copyFile(path.join(source, 'region'), path.join(extraEnv.KIMI_CODE_HOME, 'region')).catch(err => {
          if (err.code !== 'ENOENT') throw err
        })
      }
      const created = await this.terminalManager.create({
        cwd: home, cols: input.cols ?? 92, rows: input.rows ?? 16, command, extraEnv
      }, undefined, { file, args: CLI_LOGIN_ARGS[provider] })
      if (!created.ok || !created.ptyId) throw new Error(created.error || tMain('provider.action.terminalLaunchFailed'))
      const kind = accountId ? 'reauthenticate' : 'add'
      this.pendingLogins.set(provider, {
        loginSessionId, provider, kind, accountId, displayName, targetHomePath: null,
        stagingHomePath: home, ptyId: created.ptyId, startedAt: this.now()
      })
      const state = await this.buildFullState()
      this.emitState(state)
      return {
        ok: true, mode: 'login', state, loginSessionId, ptyId: created.ptyId, command,
        title: tMain(accountId ? 'accounts.action.reauthTitle' : 'accounts.action.addTitle', { name: agentName(provider) })
      }
    } catch (err) {
      await this.cleanupPendingLogin(provider)
      await rm(home, { recursive: true, force: true })
      throw err
    }
  }

  private async finishCliLogin(provider: CliAccountProvider, pending: PendingLoginSession): Promise<AgentAccountMutationResult> {
    const store = this.cliStores.get(provider)!
    const target = pending.accountId && pending.accountId !== LOCAL_CLI_ACCOUNT_ID
      ? this.cliTarget(provider, pending.accountId) : undefined
    const identity = await this.verifyCliAccount(provider, pending.loginSessionId, target)
    const now = this.now()
    const id = target?.id ?? randomUUID()
    const name = identity.name || agentName(provider)
    let number = 1
    while (store.accounts.some(a => a.label === name + ' ' + number)) number++
    const account: CliAccount = {
      id, directoryId: pending.loginSessionId, displayName: target?.displayName ?? pending.displayName,
      providerAccountId: identity.id ?? target?.providerAccountId ?? null,
      email: identity.email ?? target?.email ?? null, label: target?.label ?? (name + ' ' + number),
      createdAt: target?.createdAt ?? now, updatedAt: now, lastAuthenticatedAt: now
    }
    if (pending.ptyId) await this.terminalManager?.kill(pending.ptyId, true)
    this.pendingLogins.delete(provider)
    const accounts = target ? store.accounts.map(a => a === target ? account : a) : [...store.accounts, account]
    try {
      return await this.saveCliAccounts(provider, { accounts, activeAccountId: id })
    } finally {
      // Only retire an old TBoat profile after the replacement is durably selected.
      const committed = this.cliStores.get(provider)?.accounts.includes(account)
      const retired = committed ? target : account
      if (retired) await rm(this.cliHome(provider, retired.directoryId), { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private findMatchingCodexAccount(identity: ParsedCodexIdentity): PersistedCodexAccount | undefined {
    if (identity.providerAccountId) {
      const byId = this.codexStore.accounts.find(
        (a) => a.providerAccountId === identity.providerAccountId && !conflictsWithCodexAccount(a, identity)
      )
      if (byId) return byId
    }
    if (identity.email) {
      const emailLower = identity.email.toLowerCase()
      return this.codexStore.accounts.find(
        (a) => a.email?.toLowerCase() === emailLower && !a.providerAccountId && !conflictsWithCodexAccount(a, identity)
      )
    }
    return undefined
  }

  public async finishLogin(input: FinishAgentAccountLoginInput): Promise<AgentAccountMutationResult> {
    await this.init()
    return this.serialize(input.provider, async () => {
      try {
        const pending = this.pendingLogins.get(input.provider)
        if (!pending || pending.loginSessionId !== input.loginSessionId) {
          throw new Error(tMain('accounts.error.noPendingLogin'))
        }

        if (input.provider === 'codex') {
          return await this.finishCodexLogin(pending)
        }
        if (input.provider === 'antigravity') return await this.finishAgyLogin(pending)
        return await this.finishCliLogin(input.provider, pending)
      } catch (err) {
        // Interactive CLIs may still be authorizing when Done is clicked.
        // Keep this session until success or an explicit cancel.
        const state = await this.buildFullState({ probeAgyNative: false })
        this.emitState(state)
        return {
          ok: false,
          state,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })
  }

  private async finishCodexLogin(pending: PendingLoginSession): Promise<AgentAccountMutationResult> {
    const loginHome = pending.stagingHomePath ?? pending.targetHomePath
    if (!loginHome) throw new Error(tMain('accounts.error.noPendingLogin'))

    const authFilePath = path.join(loginHome, 'auth.json')
    const identity = await readCodexIdentityFromAuthFile(authFilePath)
    if (!identity.hasAuth) {
      throw new Error(tMain('accounts.codex.loginNoCredentials'))
    }

    const now = this.now()
    const prevActiveId = this.getActiveCodexAccountIdSync()

    if (pending.ptyId) await this.terminalManager?.kill(pending.ptyId, true)
    if (pending.stagingHomePath && pending.kind === 'reauthenticate' && pending.accountId) {
      const existing = this.codexStore.accounts.find((a) => a.id === pending.accountId)
      if (!existing) throw new Error(tMain('accounts.error.notFound'))
      if (conflictsWithCodexAccount(existing, identity)) {
        throw new Error(tMain('accounts.error.different'))
      }
      const destAuth = path.join(existing.managedHomePath, 'auth.json')
      await mkdir(existing.managedHomePath, { recursive: true, mode: 0o700 })
      const tmpDest = `${destAuth}.tmp.${process.pid}`
      await copyFile(authFilePath, tmpDest)
      await chmod(tmpDest, 0o600).catch(() => undefined)
      await rename(tmpDest, destAuth)

      existing.email = identity.email ?? existing.email
      existing.planType = identity.planType ?? existing.planType
      existing.workspaceLabel = identity.workspaceLabel ?? existing.workspaceLabel
      existing.providerAccountId = identity.providerAccountId ?? existing.providerAccountId
      existing.providerUserId = identity.providerUserId ?? existing.providerUserId
      existing.authKind = identity.authKind
      existing.updatedAt = now
      existing.lastAuthenticatedAt = now

      if (pending.stagingHomePath) {
        await rm(pending.stagingHomePath, { recursive: true, force: true }).catch(() => undefined)
      }
      this.pendingLogins.delete('codex')
      this.quotaPreviewCache.delete(`codex:${existing.id}`)
      if (!prevActiveId && !this.systemCodex.hasAuth) this.codexStore.activeAccountId = existing.id
      await this.saveCodexStore()

      if (this.codexStore.activeAccountId === existing.id) {
        await this.syncCodexSpaceHomes({ forceSync: true })
        await Promise.resolve(this.onAccountSwitched?.('codex')).catch(() => undefined)
      }

      const state = await this.buildFullState({ probeAgyNative: false })
      this.emitState(state)
      return {
        ok: true,
        state,
        accountId: existing.id,
        accountLabel: existing.displayName || existing.email || tMain('accounts.codex.unnamed'),
        switched: !prevActiveId
      }
    }

    // Add flow: check deduplication first
    const duplicate = this.findMatchingCodexAccount(identity)
    let savedAccount: PersistedCodexAccount
    if (duplicate) {
      const destAuth = path.join(duplicate.managedHomePath, 'auth.json')
      await mkdir(duplicate.managedHomePath, { recursive: true, mode: 0o700 })
      await copyFile(authFilePath, destAuth)
      await chmod(destAuth, 0o600).catch(() => undefined)
      duplicate.email = identity.email ?? duplicate.email
      duplicate.planType = identity.planType ?? duplicate.planType
      duplicate.workspaceLabel = identity.workspaceLabel ?? duplicate.workspaceLabel
      duplicate.providerAccountId = identity.providerAccountId ?? duplicate.providerAccountId
      duplicate.providerUserId = identity.providerUserId ?? duplicate.providerUserId
      duplicate.authKind = identity.authKind
      if (pending.displayName) duplicate.displayName = pending.displayName
      duplicate.updatedAt = now
      duplicate.lastAuthenticatedAt = now
      savedAccount = duplicate
      // Remove temporary directory we created for the new UUID
      if (pending.targetHomePath && path.resolve(pending.targetHomePath) !== path.resolve(duplicate.managedHomePath)) {
        await rm(path.dirname(pending.targetHomePath), { recursive: true, force: true }).catch(() => undefined)
      }
    } else {
      const accountId = pending.accountId ?? randomUUID()
      const managedHomePath = this.assertManagedCodexHomePath(pending.targetHomePath!)
      await chmod(authFilePath, 0o600).catch(() => undefined)
      savedAccount = {
        id: accountId,
        email: identity.email,
        displayName: pending.displayName,
        planType: identity.planType,
        workspaceLabel: identity.workspaceLabel,
        providerAccountId: identity.providerAccountId,
        providerUserId: identity.providerUserId ?? null,
        authKind: identity.authKind,
        managedHomePath,
        createdAt: now,
        updatedAt: now,
        lastAuthenticatedAt: now
      }
      this.codexStore.accounts.push(savedAccount)
    }

    this.pendingLogins.delete('codex')
    if (prevActiveId !== savedAccount.id) {
      await this.writeBackRefreshedCodexAuthBeforeSwitch(prevActiveId)
    }
    this.codexStore.activeAccountId = savedAccount.id
    this.quotaPreviewCache.delete(`codex:${savedAccount.id}`)
    await this.saveCodexStore()
    await this.syncCodexSpaceHomes({ forceSync: true })
    await Promise.resolve(this.onAccountSwitched?.('codex')).catch(() => undefined)

    const state = await this.buildFullState({ probeAgyNative: false })
    this.emitState(state)
    return {
      ok: true,
      state,
      accountId: savedAccount.id,
      accountLabel: savedAccount.displayName || savedAccount.email || tMain('accounts.codex.unnamed'),
      switched: true
    }
  }

  private async finishAgyLogin(pending: PendingLoginSession): Promise<AgentAccountMutationResult> {
    const staged = createAgyNativeCredentialBackend({
      homeDir: this.cliHome('antigravity', pending.loginSessionId),
      env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' }
    })
    const credential = await staged.read()
    if (!credential) throw new Error(tMain('accounts.error.incomplete', { name: 'Antigravity' }))
    const current = { ...credential, identity: await this.resolveAgyIdentity(credential, { allowNetworkLookup: true }) }
    if (pending.accountId && pending.accountId !== LOCAL_CLI_ACCOUNT_ID) {
      const target = this.agyVault.accounts.find(a => a.id === pending.accountId)
      if (!target || !this.matchesAgyAccount(target, current)) throw new Error(tMain('accounts.error.different'))
    }
    await this.saveRefreshedAgyToken()
    const { account } = await this.saveNativeAgyIntoVault(current, pending.displayName)
    await this.syncAgySpaceHomes(true)
    await this.cleanupPendingLogin('antigravity')
    this.agyAccountGeneration += 1

    const state = await this.buildFullState({ probeAgyNative: false })
    this.emitState(state)
    return {
      ok: true,
      state,
      accountId: account.id,
      accountLabel:
        account.displayName || account.email || account.subject || tMain('accounts.agy.savedGoogle'),
      switched: true
    }
  }

  public async cancelLogin(input: CancelAgentAccountLoginInput): Promise<AgentAccountMutationResult> {
    await this.init()
    return this.serialize(input.provider, async () => {
      const pending = this.pendingLogins.get(input.provider)
      if (pending && (!input.loginSessionId || pending.loginSessionId === input.loginSessionId)) {
        await this.cleanupPendingLogin(input.provider, true)
      }
      const state = await this.buildFullState({ probeAgyNative: false })
      this.emitState(state)
      return { ok: true, state }
    })
  }

  public async renameAccount(input: RenameAgentAccountInput): Promise<AgentAccountMutationResult> {
    await this.init()
    return this.serialize(input.provider, async () => {
      try {
        const normalized = normalizeDisplayName(input.displayName)
        if (!isDedicatedProvider(input.provider)) {
          const target = this.cliTarget(input.provider, input.accountId)
          const store = this.cliStores.get(input.provider)!
          const accounts = store.accounts.map(a => a === target ? { ...a, displayName: normalized, updatedAt: this.now() } : a)
          return await this.saveCliAccounts(input.provider, { ...store, accounts })
        }
        if (input.provider === 'codex') {
          const target = this.codexStore.accounts.find((a) => a.id === input.accountId)
          if (!target) throw new Error(tMain('accounts.error.notFound'))
          target.displayName = normalized
          target.updatedAt = this.now()
          await this.saveCodexStore()
        } else {
          const target = this.agyVault.accounts.find((a) => a.id === input.accountId)
          if (!target) throw new Error(tMain('accounts.error.notFound'))
          target.displayName = normalized
          target.updatedAt = this.now()
          await this.saveAgyVault()
        }
        const state = await this.buildFullState({ probeAgyNative: false })
        this.emitState(state)
        return { ok: true, state, accountId: input.accountId }
      } catch (err) {
        const state = await this.buildFullState({ probeAgyNative: false })
        return {
          ok: false,
          state,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })
  }

  public async logoutAccount(input: LogoutAgentAccountInput): Promise<AgentAccountMutationResult> {
    await this.init()
    return this.serialize('codex', async () => {
      try {
        const active = this.getActiveCodexAccountIdSync()
        const authPath = this.getActiveCodexAuthSourcePathSync()
        if (input.provider !== 'codex' || !active || input.accountId !== active || !authPath) {
          throw new Error(tMain('accounts.error.notFound'))
        }
        // Forget only the local credential. Keep the profile for reauthorization.
        await this.syncCodexSpaceAuth(active, null, true)
        await rm(authPath, { force: true })
        this.codexStore.activeAccountId = null
        this.quotaPreviewCache.delete(`codex:${active}`)
        await this.saveCodexStore()
        await this.syncCodexSpaceHomes({ forceSync: false })
        await this.onAccountSwitched?.('codex')
        const state = await this.buildFullState({ probeAgyNative: false })
        this.emitState(state)
        return { ok: true, state, accountId: null, switched: true }
      } catch (err) {
        const state = await this.buildFullState({ probeAgyNative: false })
        return { ok: false, state, error: err instanceof Error ? err.message : String(err) }
      }
    })
  }

  public async removeAccount(input: RemoveAgentAccountInput): Promise<AgentAccountMutationResult> {
    await this.init()
    return this.serialize(input.provider, async () => {
      try {
        if (input.provider === 'codex') {
          const target = this.codexStore.accounts.find((a) => a.id === input.accountId)
          if (!target) throw new Error(tMain('accounts.error.notFound'))
          const wasActive = this.codexStore.activeAccountId === target.id
          await this.syncCodexSpaceAuth(target.id, null, true)
          const managedHome = this.assertManagedCodexHomePath(target.managedHomePath)
          await rm(path.join(managedHome, 'auth.json'), { force: true })
          this.codexStore.accounts = this.codexStore.accounts.filter((a) => a.id !== target.id)
          if (wasActive) {
            this.codexStore.activeAccountId = null
          }
          await this.saveCodexStore()
          this.quotaPreviewCache.delete(`codex:${target.id}`)

          // Only retire empty login directories. Never remove stored conversations.
          await rmdir(managedHome).catch(() => undefined)
          await rmdir(this.assertManagedCodexHomePath(path.dirname(managedHome))).catch(() => undefined)

          if (wasActive) {
            await this.syncCodexSpaceHomes({ forceSync: false })
            await Promise.resolve(this.onAccountSwitched?.('codex')).catch(() => undefined)
          }
          const state = await this.buildFullState({ probeAgyNative: false })
          this.emitState(state)
          return { ok: true, state, accountId: null, switched: wasActive }
        }

        if (input.provider !== 'antigravity') {
          const target = this.cliTarget(input.provider, input.accountId)
          const store = this.cliStores.get(input.provider)!
          const result = await this.saveCliAccounts(input.provider, {
            accounts: store.accounts.filter(a => a !== target),
            activeAccountId: store.activeAccountId === target.id ? null : store.activeAccountId
          })
          await rm(this.cliHome(input.provider, target.directoryId), { recursive: true, force: true })
          return result
        }

        // Keep an active profile until the user switches away from it.
        const target = this.agyVault.accounts.find((a) => a.id === input.accountId)
        if (!target) throw new Error(tMain('accounts.error.notFound'))
        if (this.agyVault.selectedAccountId === target.id) {
          throw new Error(tMain('accounts.agy.cannotRemoveActive'))
        }
        for (const file of this.getSpaceAgyTokenPaths?.(target.id) ?? []) {
          await rm(file, { force: true })
        }
        this.agyVault.accounts = this.agyVault.accounts.filter((a) => a.id !== target.id)
        await this.saveAgyVault()
        const state = await this.buildFullState({ probeAgyNative: false })
        this.emitState(state)
        return { ok: true, state, accountId: target.id, switched: false }
      } catch (err) {
        const state = await this.buildFullState({ probeAgyNative: false })
        return {
          ok: false,
          state,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })
  }

  /**
   * Fetches lightweight WHAM usage previews for managed Codex accounts
   * so users can compare remaining quota across accounts directly in the switcher before switching.
   */
  public async refreshInactiveQuotas(
    input: RefreshInactiveAccountQuotasInput = {}
  ): Promise<AgentAccountsState> {
    await this.init()
    if (input.provider && input.provider !== 'codex') {
      return this.buildFullState({ probeAgyNative: false })
    }

    const targets = this.codexStore.accounts.map((acc) => ({
      cacheKey: `codex:${acc.id}`,
      authDir: acc.managedHomePath
    }))

    if (this.systemCodex.hasAuth && (input.force || this.getActiveCodexAccountIdSync())) {
      targets.push({ cacheKey: 'codex:system', authDir: path.join(this.homeDir, '.codex') })
    }
    const now = this.now()
    const due = targets.filter((t) => {
      if (input.force) return true
      const cached = this.quotaPreviewCache.get(t.cacheKey)
      return !cached || now - cached.fetchedAt >= INACTIVE_QUOTA_CACHE_TTL_MS
    })

    // Concurrency limit = 2
    const queue = [...due]
    const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
      while (queue.length > 0) {
        const next = queue.shift()
        if (!next) break
        const preview = await this.fetchCodexQuotaPreviewForDir(next.authDir)
        if (preview) {
          this.quotaPreviewCache.set(next.cacheKey, {
            preview,
            fetchedAt: this.now()
          })
        }
      }
    })
    await Promise.allSettled(workers)

    const state = await this.buildFullState({ probeAgyNative: false })
    this.emitState(state)
    return state
  }

  private async fetchCodexQuotaPreviewForDir(
    codexHomeDir: string
  ): Promise<AgentAccountQuotaPreview | null> {
    const now = this.now()
    const authFilePath = path.join(codexHomeDir, 'auth.json')
    if (!(await pathIsFile(authFilePath))) {
      return null
    }
    const creds = await readCodexAuthCredentials({ codexHomeDir })
    if (creds.authType === 'apiKey') {
      return {
        status: 'unavailable',
        planType: 'API Key',
        updatedAt: now
      }
    }
    if (!creds.accessToken) {
      return null
    }
    if (isJwtExpired(creds.accessToken, now)) {
      return {
        status: 'error',
        updatedAt: now,
        error: 'Token expired'
      }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), INACTIVE_QUOTA_HTTP_TIMEOUT_MS)
    timer.unref?.()

    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${creds.accessToken}`,
        'User-Agent': 'codex-cli',
        'OpenAI-Beta': 'codex-1',
        originator: 'Codex Desktop',
        Accept: 'application/json'
      }
      if (creds.accountId) {
        headers['ChatGPT-Account-Id'] = creds.accountId
      }
      const res = await this.fetchImpl(CODEX_WHAM_USAGE_URL, {
        method: 'GET',
        headers,
        signal: controller.signal
      })
      if (!res.ok) {
        return {
          status: 'error',
          updatedAt: this.now(),
          error: `HTTP ${res.status}`
        }
      }
      const json = (await res.json()) as unknown
      const snap = parseCodexWhamUsagePayload(json, {
        now: this.now(),
        accountLabel: creds.accountLabel
      })
      return {
        status: snap.status,
        sessionUsedPercent: snap.session?.usedPercent ?? null,
        sessionWindowMinutes: snap.session?.windowMinutes ?? null,
        sessionResetsAt: snap.session?.resetsAt ?? null,
        weeklyUsedPercent: snap.weekly?.usedPercent ?? null,
        weeklyWindowMinutes: snap.weekly?.windowMinutes ?? null,
        weeklyResetsAt: snap.weekly?.resetsAt ?? null,
        planType: snap.planType ?? null,
        updatedAt: snap.updatedAt ?? this.now(),
        error: snap.error ?? null
      }
    } catch {
      return {
        status: 'error',
        updatedAt: this.now(),
        error: 'Request failed'
      }
    } finally {
      clearTimeout(timer)
    }
  }

  public async dispose(): Promise<void> {
    await Promise.allSettled([...this.pendingLogins.keys()].map(provider => this.cleanupPendingLogin(provider)))
    this.listeners.clear()
  }
}
