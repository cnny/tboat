import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  buildAugmentedPath,
  ConnectorDaemon,
  cleanupManagedSkillsForSpace,
  detectInstalledAgents,
  type ConnectorStatusSnapshot,
  type SyncedSkillsSummary
} from '@tboat/connector'
import {
  CURRENT_PROTOCOL_VERSION,
  MEMORY_SCOPE_WEIGHTS,
  ServerInfoResponseSchema,
  SkillSigningKeysResponseSchema,
  SkillSigningPublicKeySchema,
  buildServerEndpoint,
  evaluateAllFeatures,
  hasMinimumRole,
  isAgentKind,
  isScriptBundleFile,
  normalizeBundleFilePath,
  normalizeGitRemote,
  normalizeMemoryScope,
  normalizeServerBaseUrl,
  usageGitRemote,
  validateSigningKeyRotation,
  type EnterpriseConnectionState,
  type KnowledgeCatalog,
  type MemoryClassification,
  type BotActionPayload,
  type CreateSessionRequest,
  type DispatchStageTasksRequestInput,
  type DispatchStageTasksResponse,
  type MarkAllNotificationsReadResponse,
  type MarkNotificationReadResponse,
  type MessageMentionTarget,
  type NotificationListResponse,
  type PostAgentReplyRequest,
  type PostAgentReplyResponse,
  type PostMessageRequest,
  type PostMessageResponse,
  type PromoteSessionToRequirementRequestInput,
  type PromoteSessionToRequirementResponse,
  type Requirement,
  type RequirementGroupContextResponse,
  type RequirementStageStatus,
  type RequirementSyncResponse,
  type ResolveGroupCardActionRequestInput,
  type ResolveGroupCardActionResponse,
  type SearchRequirementGroupResponse,
  type ServerInfoResponse,
  type Session,
  type SessionMember,
  type SkillDependencySpec,
  type SkillSigningPublicKey,
  type SkillSubSkillInfo,
  type StartRequirementStageResponse,
  type SubmitStageHandoffRequestInput,
  type SubmitStageHandoffResponse
} from '@tboat/protocol'
import {
  adoptCanonicalServerUrl,
  evaluateServerCompatibility,
  getServerStorageKey,
  resolveSafeServerEndpoint
} from '../../shared/enterprise-urls.js'
import { getMainLocale, tMain } from '../i18n.js'
import { buildEnterpriseSpaceKey, SpaceManager, type SpacePaths } from '../spaces/manager.js'
import { EnterpriseNotificationClient, type SyncReason } from './notifications.js'
import type {
  AgentKind,
  EnterpriseNotificationEvent,
  EnterpriseNotificationStatus,
  LocalSession,
  RequirementStageTransitionCommand,
  TboatAuthActionResult,
  TboatAuthState,
  TboatAutoMemoryAuditEntry,
  TboatConnectorStatus,
  TboatDepartment,
  TboatEnterpriseProject,
  TboatInstalledAgentInfo,
  TboatLoginInput,
  TboatMcpEnv,
  TboatMembershipNotice,
  TboatMemoryCategory,
  TboatMemoryIndexEntry,
  TboatMemoryItem,
  TboatMemoryListFilter,
  TboatMemoryRevision,
  TboatMemoryScope,
  TboatMemorySearchInput,
  TboatMemorySearchResult,
  TboatMemoryStatus,
  TboatRegisterInput,
  TboatRequestInput,
  TboatRequestResult,
  TboatResolveProjectResult,
  TboatRole,
  TboatServerInfoResult,
  TboatSessionEventPayload,
  TboatSetupFirstAdminInput,
  TboatSkillBundleDiffResponse,
  TboatSkillVersionFileContentResponse,
  TboatSkillVersionFilesResponse,
  TboatSyncedSkillItem,
  TboatSyncedSkillsSummary,
  TboatSyncSkillsResult,
  TboatTeamSummary,
  TboatUpsertMemoryInput,
  TboatUpsertMemoryResult,
  TboatUser,
  TboatWorkspaceEntry
} from '../../shared/types.js'
import type { PersonalKnowledgeStore } from '../personal/store.js'

const execFileAsync = promisify(execFile)

function resolveDesktopClientVersion(): string {
  try {
    const req = createRequire(import.meta.url)
    const pkg = req('../../../package.json') as { version?: unknown }
    if (typeof pkg?.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim()
    }
  } catch {
    // Fallback when bundled
  }
  return '0.1.0'
}

export const DESKTOP_CLIENT_VERSION = resolveDesktopClientVersion()
const DEFAULT_SERVER_URL = ''

interface EnterpriseConfig {
  serverUrl: string
  token: string | null
  activeTeamId: string | null
  activeTeamName?: string | null
  cachedUser?: TboatUser | null
  cachedTeams?: TboatTeamSummary[]
  cachedServerInfo?: ServerInfoResponse | null
  cachedServerInfoByServer?: Record<string, ServerInfoResponse>
  pinnedSkillSigningKeysByServer?: Record<string, SkillSigningPublicKey[]>
  pendingMembership?: TboatMembershipNotice | null
  machineId: string
  /** Legacy flat workspaces kept for backwards compatibility; per-space map takes precedence */
  workspaces: TboatWorkspaceEntry[]
  workspacesBySpace: Record<string, TboatWorkspaceEntry[]>
}

export interface EnterpriseBridgeOptions {
  /** Exponential backoff schedule (ms) used when auto-reconnecting from `'offline'` state. */
  reconnectBackoffMs?: readonly number[]
  /** Bounded timeout (ms) for startup/discovery/reconnect/pre-turn enterprise probes. */
  requestTimeoutMs?: number
}

interface AuthMeResponse {
  user: TboatUser
  teams: TboatTeamSummary[]
  activeTeamId?: string | null
}

interface AuthLoginResponse extends AuthMeResponse {
  token: string
}

interface AuthRegisterPendingResponse {
  status: 'pending_approval'
  companyName?: string | null
  user?: {
    id: string
    email: string
    displayName: string
  }
  teams?: TboatTeamSummary[]
  activeTeamId?: null
  token?: null
}

type AuthRegisterResponse =
  | (AuthLoginResponse & { status?: 'active' })
  | AuthRegisterPendingResponse

interface AutoConnectResponse {
  node: { id: string; name: string; workspaces?: TboatWorkspaceEntry[] }
  nodeToken: string
  mcpGatewayUrl: string
  teamId: string
  skillSigningPublicKeys?: SkillSigningPublicKey[]
  skillSigningKeys?: SkillSigningPublicKey[]
}

type ConnectorDaemonOptionsWithBundles = ConstructorParameters<typeof ConnectorDaemon>[0] & {
  signingKeys?: SkillSigningPublicKey[]
  onSigningKeysUpdated?: (keys: SkillSigningPublicKey[]) => void | Promise<void>
  config: ConstructorParameters<typeof ConnectorDaemon>[0]['config'] & {
    skillSigningKeys?: SkillSigningPublicKey[]
  }
}

type DaemonWithSigningKeys = ConnectorDaemon & {
  getSigningKeys?: () => SkillSigningPublicKey[]
  setSigningKeys?: (keys: SkillSigningPublicKey[]) => void
}

interface ManagedSkillMetadataOnDisk {
  bundleHash?: string | null
  fileCount?: number
  totalSize?: number
  containsScripts?: boolean
  scriptCount?: number
  subSkills?: SkillSubSkillInfo[]
  requires?: SkillDependencySpec[]
  docsOnly?: boolean
  effectiveDocsOnly?: boolean
  dependencyTargetAgents?: AgentKind[]
  managedFiles?: Array<{
    path: string
    sha256: string
    diskSha256?: string
    size: number
    mode?: 420 | 493
    isExecutable?: boolean
    isScript?: boolean
  }>
}

export function sanitizeSkillSigningKeys(raw: unknown): SkillSigningPublicKey[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: SkillSigningPublicKey[] = []
  for (const item of raw) {
    const parsed = SkillSigningPublicKeySchema.safeParse(item)
    if (!parsed.success) continue
    if (seen.has(parsed.data.keyId)) continue
    seen.add(parsed.data.keyId)
    result.push(parsed.data)
  }
  return result
}

export function encodeSkillBundleFilePath(rawPath: string): string {
  const normalized = normalizeBundleFilePath(rawPath)
  if (!normalized.ok) {
    throw new Error(normalized.message)
  }
  return normalized.path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

async function readManagedSkillMetadataFromDisk(
  skillDir: string
): Promise<ManagedSkillMetadataOnDisk | null> {
  try {
    const raw = await readFile(path.join(skillDir, '.tboat-managed.json'), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as ManagedSkillMetadataOnDisk
  } catch {
    return null
  }
}

function sanitizeSubSkills(raw: unknown): SkillSubSkillInfo[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: SkillSubSkillInfo[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec.path !== 'string' || typeof rec.slug !== 'string' || typeof rec.name !== 'string') {
      continue
    }
    out.push({
      path: rec.path,
      slug: rec.slug,
      name: rec.name,
      ...(typeof rec.description === 'string' ? { description: rec.description } : {})
    })
  }
  return out
}

function sanitizeRequires(raw: unknown): SkillDependencySpec[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: SkillDependencySpec[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec.slug !== 'string' || typeof rec.raw !== 'string') continue
    out.push({
      slug: rec.slug,
      raw: rec.raw,
      ...(typeof rec.constraint === 'string' ? { constraint: rec.constraint } : {})
    })
  }
  return out
}

export async function enrichSyncedSkillsSummary(
  raw: SyncedSkillsSummary & { docsOnly?: boolean }
): Promise<TboatSyncedSkillsSummary> {
  const enrichedSkills: TboatSyncedSkillItem[] = await Promise.all(
    raw.skills.map(async (item) => {
      const ext = item as SyncedSkillsSummary['skills'][number] & Partial<TboatSyncedSkillItem>
      const skillDir = ext.skillDir?.trim() || path.dirname(item.skillPath)
      const needsDiskFallback =
        ext.bundleHash === undefined ||
        ext.fileCount === undefined ||
        ext.containsScripts === undefined ||
        ext.subSkills === undefined ||
        ext.requires === undefined ||
        ext.effectiveDocsOnly === undefined ||
        ext.dependencyTargetAgents === undefined

      const diskMeta = needsDiskFallback ? await readManagedSkillMetadataFromDisk(skillDir) : null
      const managedFiles = Array.isArray(diskMeta?.managedFiles) ? diskMeta.managedFiles : null

      const fileCount =
        typeof ext.fileCount === 'number' && ext.fileCount > 0
          ? ext.fileCount
          : typeof diskMeta?.fileCount === 'number' && diskMeta.fileCount > 0
            ? diskMeta.fileCount
            : managedFiles && managedFiles.length > 0
              ? managedFiles.length
              : 1

      const totalSize =
        typeof ext.totalSize === 'number' && ext.totalSize >= 0
          ? ext.totalSize
          : typeof diskMeta?.totalSize === 'number' && diskMeta.totalSize >= 0
            ? diskMeta.totalSize
            : managedFiles
              ? managedFiles.reduce((sum, f) => sum + (typeof f.size === 'number' && f.size >= 0 ? f.size : 0), 0)
              : undefined

      const derivedScriptCount =
        typeof ext.scriptCount === 'number' && ext.scriptCount >= 0
          ? ext.scriptCount
          : typeof diskMeta?.scriptCount === 'number' && diskMeta.scriptCount >= 0
            ? diskMeta.scriptCount
            : managedFiles
              ? managedFiles.filter((f) =>
                  typeof f.isScript === 'boolean'
                    ? f.isScript
                    : isScriptBundleFile({
                        path: f.path,
                        mode: f.mode ?? 420,
                        isExecutable: Boolean(f.isExecutable)
                      })
                ).length
              : 0

      const containsScripts =
        typeof ext.containsScripts === 'boolean'
          ? ext.containsScripts
          : typeof diskMeta?.containsScripts === 'boolean'
            ? diskMeta.containsScripts
            : derivedScriptCount > 0

      const effectiveDocsOnly =
        typeof ext.effectiveDocsOnly === 'boolean'
          ? ext.effectiveDocsOnly
          : typeof diskMeta?.effectiveDocsOnly === 'boolean'
            ? diskMeta.effectiveDocsOnly
            : typeof diskMeta?.docsOnly === 'boolean'
              ? diskMeta.docsOnly
              : Boolean(raw.docsOnly)

      const subSkills = sanitizeSubSkills(ext.subSkills) ?? sanitizeSubSkills(diskMeta?.subSkills) ?? []
      const requires = sanitizeRequires(ext.requires) ?? sanitizeRequires(diskMeta?.requires) ?? []
      const bundleHash =
        typeof ext.bundleHash === 'string'
          ? ext.bundleHash
          : ext.bundleHash === null
            ? null
            : typeof diskMeta?.bundleHash === 'string'
              ? diskMeta.bundleHash
              : null
      const rawDepTargets = Array.isArray(ext.dependencyTargetAgents)
        ? ext.dependencyTargetAgents
        : Array.isArray(diskMeta?.dependencyTargetAgents)
          ? diskMeta.dependencyTargetAgents
          : undefined
      const dependencyTargetAgents = rawDepTargets
        ? Array.from(new Set(rawDepTargets.filter((k): k is AgentKind => isAgentKind(k))))
        : undefined

      return {
        ...item,
        skillDir,
        bundleHash,
        fileCount,
        ...(totalSize !== undefined ? { totalSize } : {}),
        containsScripts,
        scriptCount: containsScripts ? Math.max(derivedScriptCount, 1) : 0,
        subSkills,
        requires,
        effectiveDocsOnly,
        ...(dependencyTargetAgents && dependencyTargetAgents.length > 0
          ? { dependencyTargetAgents }
          : {})
      }
    })
  )

  const activeSkills = enrichedSkills.filter((s) => s.status === 'active')
  const bundleCount = activeSkills.filter((s) => (s.fileCount ?? 1) > 1).length
  const scriptSkillCount = activeSkills.filter((s) => s.containsScripts === true).length
  const docsOnlyCount = activeSkills.filter((s) => s.effectiveDocsOnly === true).length
  const docsOnly =
    typeof raw.docsOnly === 'boolean'
      ? raw.docsOnly
      : activeSkills.length > 0 && docsOnlyCount === activeSkills.length

  return {
    primarySkillsDir: raw.primarySkillsDir,
    totalCount: raw.totalCount,
    activeCount: raw.activeCount,
    mandatoryCount: raw.mandatoryCount,
    disabledCount: raw.disabledCount,
    docsOnly,
    bundleCount,
    scriptSkillCount,
    docsOnlyCount,
    lastSyncAt: raw.lastSyncAt,
    skills: enrichedSkills
  }
}

export interface EnterpriseBridgeCallbacks {
  agyUseFileTokenStorage?: () => boolean
  onAuthStateChange: (state: TboatAuthState) => void
  onConnectorStatusChange: (status: TboatConnectorStatus) => void
  onSkillsChanged?: (spaceKey: string) => void
  onMemoryIndexChanged?: (spaceKey: string) => void
  onKnowledgeDetached?: (spaceKey: string) => void
  onSessionEvent: (payload: TboatSessionEventPayload) => void
  onNotificationEvent?: (event: EnterpriseNotificationEvent) => void
  onEnterpriseDisconnected?: (previousEnterpriseSpaceKey: string | null) => void
  personalStore?: PersonalKnowledgeStore
  canFlushAgySkills?: (spaceKey: string) => boolean
  onAgySkillsDeferred?: (spaceKey: string) => void
}

interface PersistedMemoryIndexCache {
  teamId: string | null
  indexHash: string | null
  nextCursor: string | null
  lastSyncAt: string | null
  entriesById: Record<string, TboatMemoryIndexEntry>
  sessionStartTopK: TboatMemoryIndexEntry[]
}

interface MemorySyncResult {
  ok: boolean
  count: number
  lastSyncAt: string | null
  error?: string
}

function emptyMemoryIndex(teamId: string | null): PersistedMemoryIndexCache {
  return { teamId, indexHash: null, nextCursor: null, lastSyncAt: null, entriesById: {}, sessionStartTopK: [] }
}

interface CachedProjectResolution {
  project: TboatEnterpriseProject | null
  normalizedGitRemote: string
  resolvedAt: number
}

export interface GitRepoInfoSync {
  repoRoot: string | null
  gitRemote: string | null
}

function normalizeRealPathSync(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function parseOriginRemoteFromGitConfig(configText: string): string | null {
  let inOriginSection = false
  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      inOriginSection = /^\[remote\s+"origin"\]$/i.test(line)
      continue
    }
    if (inOriginSection) {
      const m = /^url\s*=\s*(.+)$/i.exec(line)
      // Validate the raw origin before normalization can turn a local path into a repository ID.
      if (m?.[1]) return usageGitRemote(m[1])
    }
  }
  return null
}

/**
 * Synchronously resolves a workspace or linked git worktree path (e.g. `~/.tboat/worktrees/...`)
 * to its main repository root and normalized `origin` remote without spawning git processes.
 */
export function resolveGitRepoInfoSync(workspacePath: string): GitRepoInfoSync {
  const trimmed = workspacePath?.trim()
  if (!trimmed) return { repoRoot: null, gitRemote: null }

  let dir = path.resolve(trimmed)
  let commonGitDir: string | null = null
  let repoRoot: string | null = null

  for (let depth = 0; depth < 24; depth += 1) {
    const dotGit = path.join(dir, '.git')
    try {
      const st = statSync(dotGit)
      if (st.isDirectory()) {
        commonGitDir = dotGit
        repoRoot = dir
        break
      }
      if (st.isFile()) {
        const content = readFileSync(dotGit, 'utf8')
        const match = /^gitdir:\s*(.+)$/im.exec(content)
        if (match?.[1]) {
          const gitDir = path.resolve(dir, match[1].trim())
          let resolvedCommon = gitDir
          try {
            const commonRel = readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()
            if (commonRel) {
              resolvedCommon = path.resolve(gitDir, commonRel)
            }
          } catch {
            const parent = path.dirname(gitDir)
            if (path.basename(parent) === 'worktrees') {
              resolvedCommon = path.dirname(parent)
            }
          }
          commonGitDir = resolvedCommon
          repoRoot =
            path.basename(resolvedCommon) === '.git' ? path.dirname(resolvedCommon) : dir
          break
        }
      }
    } catch {
      // Not at this level; walk up
    }
    const parentDir = path.dirname(dir)
    if (parentDir === dir) break
    dir = parentDir
  }

  let gitRemote: string | null = null
  if (commonGitDir) {
    try {
      const cfg = readFileSync(path.join(commonGitDir, 'config'), 'utf8')
      gitRemote = parseOriginRemoteFromGitConfig(cfg)
    } catch {
      // Optional config
    }
  }

  return {
    repoRoot: repoRoot ? normalizeRealPathSync(repoRoot) : null,
    gitRemote
  }
}

export interface ChildGitRepoInfoSync {
  name: string
  gitRemote: string
  repoRoot: string
}

/**
 * When a user opens a parent folder containing multiple Git repositories (e.g. `~/wwwroot`),
 * synchronously scans 1-level child directories for Git repositories with valid `origin` remotes.
 */
export function scanChildGitReposSync(
  workspacePath: string,
  limit = 16
): ChildGitRepoInfoSync[] {
  const trimmed = workspacePath?.trim()
  if (!trimmed) return []
  const resolved = normalizeRealPathSync(trimmed)
  // Already inside a Git repository: primary workspace handles itself.
  if (resolveGitRepoInfoSync(resolved).repoRoot) return []

  let entries
  try {
    entries = readdirSync(resolved, { withFileTypes: true })
  } catch {
    return []
  }

  const seenRemotes = new Set<string>()
  const repos: ChildGitRepoInfoSync[] = []
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of sorted) {
    if (repos.length >= limit) break
    if (!entry.name || entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const childPath = path.join(resolved, entry.name)
    if (!entry.isDirectory()) {
      if (!entry.isSymbolicLink()) continue
      try {
        if (!statSync(childPath).isDirectory()) continue
      } catch {
        continue
      }
    }
    // Check direct child `.git` presence so non-git folders don't walk upward.
    try {
      statSync(path.join(childPath, '.git'))
    } catch {
      continue
    }
    const info = resolveGitRepoInfoSync(childPath)
    if (!info.repoRoot || !info.gitRemote || seenRemotes.has(info.gitRemote)) continue
    seenRemotes.add(info.gitRemote)
    repos.push({
      name: entry.name,
      gitRemote: info.gitRemote,
      repoRoot: info.repoRoot
    })
  }
  return repos
}

const MEMORY_INDEX_SYNC_INTERVAL_MS = 180_000
const PROJECT_RESOLVE_TTL_MS = 300_000
const MAX_AUTO_MEMORY_AUDIT_ENTRIES = 50
const DEFAULT_ENTERPRISE_FETCH_TIMEOUT_MS = 10_000
const SHORT_ENTERPRISE_FETCH_TIMEOUT_MS = 4_000
const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [10_000, 30_000, 60_000]

export function isServerOutageStatus(status: number): boolean {
  return (
    status === 0 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    (status >= 520 && status <= 524)
  )
}

export function isNetworkError(err: unknown): boolean {
  if (!err) return false
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError' || err.name === 'TypeError') {
      return true
    }
    const code =
      (err as { code?: unknown; cause?: { code?: unknown } }).code ??
      (err as { cause?: { code?: unknown } }).cause?.code
    if (
      typeof code === 'string' &&
      /^(ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT)$/i.test(
        code
      )
    ) {
      return true
    }
    if (
      /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH|fetch failed|network|aborted|timed?\s*out/i.test(
        err.message
      )
    ) {
      return true
    }
  }
  return false
}

export function isOutageErrorMessage(message: string | null | undefined): boolean {
  if (!message) return false
  return /\b(502|503|504|520|521|522|523|524)\b|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH|fetch failed|timed?\s*out|unreachable|bad gateway|service unavailable|gateway timeout/i.test(
    message
  )
}

export function isServerOutageResult(res: { ok: boolean; status: number }): boolean {
  return !res.ok && isServerOutageStatus(res.status)
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error(tMain('enterprise.serverUrlEmpty'))
  try {
    return normalizeServerBaseUrl(trimmed).baseUrl
  } catch (err) {
    const msg = err instanceof Error ? err.message : ''
    if (/Unsupported server URL protocol/i.test(msg)) {
      throw new Error(tMain('enterprise.serverUrlScheme'))
    }
    throw new Error(tMain('enterprise.serverUrlInvalid'))
  }
}

function extractApiErrorCode(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined
  const code = (data as Record<string, unknown>).error
  return typeof code === 'string' && code.trim() ? code.trim() : undefined
}

function extractApiErrorDetails(data: unknown): Record<string, unknown> | null {
  if (!data || typeof data !== 'object') return null
  const details = (data as Record<string, unknown>).details
  return details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>)
    : null
}

function normalizeWorkspaces(entries: Array<string | TboatWorkspaceEntry>): TboatWorkspaceEntry[] {
  const seen = new Set<string>()
  const result: TboatWorkspaceEntry[] = []
  for (const item of entries) {
    const rawPath = typeof item === 'string' ? item : item?.path
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue
    const resolved = path.resolve(rawPath.trim())
    if (seen.has(resolved)) continue
    seen.add(resolved)
    const name =
      typeof item !== 'string' && item.name?.trim()
        ? item.name.trim()
        : path.basename(resolved) || resolved
    result.push({
      path: resolved,
      name,
      gitBranch: typeof item === 'string' ? null : (item.gitBranch ?? null),
      gitRemote: typeof item === 'string' ? null : (item.gitRemote ?? null),
      projectId: typeof item === 'string' ? null : (item.projectId ?? null),
      hasAgentsMd: typeof item === 'string' ? false : Boolean(item.hasAgentsMd)
    })
  }
  return result
}

async function serverFetch<T = unknown>(
  serverUrl: string,
  token: string | null,
  input: TboatRequestInput,
  activeTeamId?: string | null,
  signal?: AbortSignal,
  timeoutMs: number = DEFAULT_ENTERPRISE_FETCH_TIMEOUT_MS
): Promise<TboatRequestResult<T>> {
  const rawPath = input.path.trim()
  if (!serverUrl.trim()) {
    return { ok: false, status: 0, data: null, error: tMain('enterprise.serverUrlEmpty') }
  }
  if (/^https?:\/\//i.test(rawPath)) {
    return { ok: false, status: 0, data: null, error: tMain('enterprise.relativePathOnly') }
  }
  const rel = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  const url = buildServerEndpoint(serverUrl, rel)

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Accept-Language': getMainLocale(),
    'X-TBoat-Protocol-Version': String(CURRENT_PROTOCOL_VERSION),
    'X-TBoat-Client-Version': DESKTOP_CLIENT_VERSION
  }
  if (token) headers.Authorization = `Bearer ${token}`
  if (token && activeTeamId) headers['x-team-id'] = activeTeamId

  let timeoutController: AbortController | null = null
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null
  let onExternalAbort: (() => void) | null = null
  let effectiveSignal = signal

  if (timeoutMs > 0) {
    timeoutController = new AbortController()
    if (signal) {
      if (signal.aborted) {
        timeoutController.abort(signal.reason)
      } else {
        onExternalAbort = () => timeoutController?.abort(signal.reason)
        signal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }
    timeoutHandle = setTimeout(() => {
      timeoutController?.abort(new Error('Request timed out'))
    }, timeoutMs)
    timeoutHandle.unref?.()
    effectiveSignal = timeoutController.signal
  }

  const init: RequestInit = { method: input.method, headers, signal: effectiveSignal }
  if (input.body !== undefined && input.method !== 'GET' && input.method !== 'DELETE') {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(input.body)
  }

  try {
    const res = await fetch(url, init)
    const ct = res.headers.get('content-type') ?? ''
    let parsed: unknown = null
    if (ct.includes('application/json')) {
      parsed = await res.json().catch(() => null)
    } else {
      const text = await res.text().catch(() => '')
      if (text) {
        try {
          parsed = JSON.parse(text)
        } catch {
          parsed = text
        }
      }
    }

    if (!res.ok) {
      const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
      const error =
        (typeof obj?.message === 'string' && obj.message) ||
        (typeof obj?.error === 'string' && obj.error) ||
        `HTTP ${res.status} ${res.statusText}`
      return { ok: false, status: res.status, data: (parsed as T | null) ?? null, error }
    }
    return { ok: true, status: res.status, data: (parsed as T | null) ?? null }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
    if (signal && onExternalAbort) {
      signal.removeEventListener('abort', onExternalAbort)
    }
  }
}

export class EnterpriseSseClient {
  private readonly controllers = new Map<string, AbortController>()
  private readonly onEvent: (payload: TboatSessionEventPayload) => void
  private readonly fetchFn: typeof fetch
  private readonly baseRetryMs: number

  constructor(
    onEvent: (payload: TboatSessionEventPayload) => void,
    options?: { fetchFn?: typeof fetch; baseRetryMs?: number }
  ) {
    this.onEvent = onEvent
    this.fetchFn = options?.fetchFn ?? fetch
    this.baseRetryMs = options?.baseRetryMs ?? 1000
  }

  public subscribe(
    sessionId: string,
    serverUrl: string,
    token: string | null,
    teamId?: string | null
  ): { ok: boolean; error?: string } {
    const cleanId = sessionId.trim()
    if (!cleanId) return { ok: false, error: tMain('enterprise.missingSessionId') }
    if (!token) return { ok: false, error: tMain('enterprise.signInRequired') }
    this.unsubscribe(cleanId)

    const controller = new AbortController()
    this.controllers.set(cleanId, controller)
    void this.loop(
      cleanId,
      serverUrl.trim().replace(/\/+$/, ''),
      token,
      teamId?.trim() || null,
      controller
    )
    return { ok: true }
  }

  public unsubscribe(sessionId: string): { ok: boolean } {
    const cleanId = sessionId.trim()
    const ctrl = this.controllers.get(cleanId)
    if (ctrl) {
      this.controllers.delete(cleanId)
      ctrl.abort()
    }
    return { ok: true }
  }

  public closeAll(): void {
    for (const ctrl of this.controllers.values()) ctrl.abort()
    this.controllers.clear()
  }

  private waitWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const t = setTimeout(resolve, delayMs)
      t.unref?.()
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t)
          resolve()
        },
        { once: true }
      )
    })
  }

  private async loop(
    sessionId: string,
    serverUrl: string,
    token: string,
    teamId: string | null,
    controller: AbortController
  ): Promise<void> {
    let attempt = 0
    let hasConnectedOnce = false
    const url = buildServerEndpoint(serverUrl, `/api/v1/sessions/${encodeURIComponent(sessionId)}/events`)

    while (!controller.signal.aborted && this.controllers.get(sessionId) === controller) {
      const headers: Record<string, string> = {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${token}`,
        'Cache-Control': 'no-cache',
        'X-TBoat-Protocol-Version': String(CURRENT_PROTOCOL_VERSION),
        'X-TBoat-Client-Version': DESKTOP_CLIENT_VERSION
      }
      if (teamId) headers['x-team-id'] = teamId

      try {
        const res = await this.fetchFn(url, {
          method: 'GET',
          headers,
          signal: controller.signal
        })
        if (!res.ok) {
          if (res.status === 401 || res.status === 403 || res.status === 404) {
            console.warn(`[TBoat][SSE] Terminating session ${sessionId} stream on HTTP ${res.status}`)
            this.onEvent({
              sessionId,
              event: { kind: 'sse_error', status: res.status, terminal: true }
            })
            break
          }
          throw new Error(`SSE HTTP ${res.status}`)
        }
        if (!res.body) throw new Error('Empty SSE stream')
        if (hasConnectedOnce) {
          this.onEvent({ sessionId, event: { kind: 'sse_reconnected' } })
        }
        hasConnectedOnce = true
        const openedAt = Date.now()
        await this.consume(sessionId, res.body, controller.signal)
        if (controller.signal.aborted || this.controllers.get(sessionId) !== controller) break
        // Clean server EOF: apply backoff so rapid disconnects cannot spin at 0ms.
        attempt = Date.now() - openedAt > 15_000 ? 1 : attempt + 1
        const eofDelayMs = Math.min(5000, attempt * this.baseRetryMs)
        await this.waitWithAbort(eofDelayMs, controller.signal)
      } catch {
        if (controller.signal.aborted) break
        attempt++
        const delayMs = Math.min(5000, attempt * this.baseRetryMs)
        await this.waitWithAbort(delayMs, controller.signal)
      }
    }
    if (this.controllers.get(sessionId) === controller) {
      this.controllers.delete(sessionId)
    }
  }

  private async consume(
    sessionId: string,
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal
  ): Promise<void> {
    const reader = body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buf = ''
    let eventName = 'message'
    let dataLines: string[] = []

    const flush = () => {
      if (dataLines.length === 0) {
        eventName = 'message'
        return
      }
      const raw = dataLines.join('\n')
      const name = eventName
      eventName = 'message'
      dataLines = []

      let parsed: unknown = raw
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = raw
      }
      const event =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? { ...(parsed as Record<string, unknown>), sseEvent: name }
          : { type: name, data: parsed }
      this.onEvent({ sessionId, event })
    }

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() ?? ''
        for (const line of lines) {
          if (line === '') flush()
          else if (line.startsWith(':')) continue
          else if (line.startsWith('event:')) eventName = line.slice(6).trim() || 'message'
          else if (line.startsWith('data:')) {
            const val = line.slice(5)
            dataLines.push(val.startsWith(' ') ? val.slice(1) : val)
          }
        }
      }
      flush()
    } finally {
      reader.releaseLock()
    }
  }
}

export class EnterpriseBridge {
  private readonly userDataPath: string
  private readonly configPath: string
  private memoryDirectory: string | null = null
  private readonly spaceManager: SpaceManager
  private readonly callbacks: EnterpriseBridgeCallbacks
  private readonly sse: EnterpriseSseClient
  private readonly notificationClient: EnterpriseNotificationClient

  private config: EnterpriseConfig = {
    serverUrl: DEFAULT_SERVER_URL,
    token: null,
    activeTeamId: null,
    activeTeamName: null,
    machineId: '',
    workspaces: [],
    workspacesBySpace: {}
  }

  private user: TboatUser | null = null
  private teams: TboatTeamSummary[] = []
  private detectedAgents: TboatInstalledAgentInfo[] = []
  private daemon: ConnectorDaemon | null = null
  private memorySyncTimer: NodeJS.Timeout | null = null
  private agyIdleFlushTimer: NodeJS.Timeout | null = null
  private readonly deferredAgyFlushSpaceKeys = new Set<string>()
  private readonly allowedEmailDomainsByTeam = new Map<string, string[]>()
  private readonly inMemorySigningKeysByServer = new Map<string, SkillSigningPublicKey[]>()
  private memorySpaceKey: string | null = null
  // Never persist this grant. A restored cursor is useful for incremental sync,
  // but its local entries may no longer be visible to this login.
  private memoryIndexAuthorized = false
  private appliedMemoryIndexHash: string | null = null
  private memoryIndexCache = emptyMemoryIndex(null)
  private memorySync: { projectId: string | null; work: Promise<MemorySyncResult> } | null = null
  private recentAutoMemories: TboatAutoMemoryAuditEntry[] = []
  private readonly projectResolutionCache = new Map<string, CachedProjectResolution>()
  private readonly projectByRemoteCache = new Map<string, string>()
  private readonly gitRepoInfoCache = new Map<string, { info: GitRepoInfoSync; resolvedAt: number }>()
  private readonly childGitReposCache = new Map<string, { repos: ChildGitRepoInfoSync[]; resolvedAt: number }>()
  private unsubStatus: (() => void) | null = null
  private mcpEnv: TboatMcpEnv | null = null
  private mcpGatewayUrl: string | null = null
  private connecting = false
  private lastError: string | null = null
  private connectionState: EnterpriseConnectionState = 'unconfigured'
  private lastOnlineAt: string | null = null
  private offlineReason: string | null = null
  private offlineEpoch = 0
  private offlineSinceMs = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private retryConnectionPromise: Promise<TboatAuthState> | null = null
  private retryConnectionIsBackground = false
  private lastFocusRetryMs = 0
  private readonly reconnectBackoffMs: readonly number[]
  private readonly requestTimeoutMs: number
  private initialized = false
  private initPromise: Promise<void> | null = null
  private diskConfigLoaded = false
  private diskSpaceRestorePromise: Promise<void> | null = null
  private lifecycleChain: Promise<void> = Promise.resolve()
  private authRecheckPromise: Promise<void> | null = null
  private sessionRevokeInFlight: Promise<void> | null = null
  private disposed = false
  private readonly backgroundTasks = new Set<Promise<unknown>>()

  private trackBackground(work: Promise<unknown>): void {
    const tracked = work.catch(() => undefined).finally(() => {
      this.backgroundTasks.delete(tracked)
    })
    this.backgroundTasks.add(tracked)
  }

  constructor(
    userDataPath: string,
    callbacks: EnterpriseBridgeCallbacks,
    spaceManager?: SpaceManager,
    options?: EnterpriseBridgeOptions
  ) {
    this.userDataPath = userDataPath
    this.configPath = path.join(userDataPath, 'tboat-enterprise.json')
    this.spaceManager = spaceManager ?? new SpaceManager(userDataPath)
    this.callbacks = callbacks
    this.reconnectBackoffMs =
      options?.reconnectBackoffMs && options.reconnectBackoffMs.length > 0
        ? options.reconnectBackoffMs
        : DEFAULT_RECONNECT_BACKOFF_MS
    this.requestTimeoutMs =
      typeof options?.requestTimeoutMs === 'number' && options.requestTimeoutMs > 0
        ? options.requestTimeoutMs
        : SHORT_ENTERPRISE_FETCH_TIMEOUT_MS
    this.sse = new EnterpriseSseClient((payload) => this.callbacks.onSessionEvent(payload))
    this.notificationClient = new EnterpriseNotificationClient({
      getLocale: () => getMainLocale(),
      clientVersion: DESKTOP_CLIENT_VERSION,
      requestTimeoutMs: this.requestTimeoutMs,
      onKnowledgeChanged: (teamId, resource, urgent) => {
        if (teamId !== this.config.activeTeamId || !this.ownsMemoryIndex(this.memorySpaceKey)) return
        this.callbacks.onNotificationEvent?.({ kind: 'knowledge_changed', teamId, resource })
        if (resource !== 'skill') void this.syncMemoriesNow(null, true).catch(() => undefined)
        if (resource !== 'memory') {
          void this.daemon
            ?.syncSkillsNow({ afterCurrent: true, urgentAgyFlush: Boolean(urgent) })
            .catch(() => undefined)
        }
      },
      onSessionRevoked: (teamId, reason) => {
        if (!this.config.token || teamId !== this.config.activeTeamId) return
        void this.handleSessionRevoked(reason, { showDisabledNotice: true })
      },
      onAuthFailure: (teamId, _code, reason) => {
        if (!this.config.token || (teamId && teamId !== this.config.activeTeamId)) return
        void this.verifySessionStillActive(reason)
      },
      onServerOutage: (reason) => {
        if (!this.config.token || !this.user || !this.config.activeTeamId) return
        this.markOffline(reason)
      },
      onServerRecovered: () => {
        if (this.connectionState === 'offline' && this.config.token && this.config.serverUrl) {
          this.trackBackground(this.runRetryConnection(true))
        }
      },
      onEvent: (event) => {
        this.callbacks.onNotificationEvent?.(event)
      }
    })
  }

  private clearInMemoryEnterpriseCaches(): void {
    this.allowedEmailDomainsByTeam.clear()
    this.projectResolutionCache.clear()
    this.projectByRemoteCache.clear()
    this.childGitReposCache.clear()
  }

  private getCurrentEnterpriseSpaceKey(): string | null {
    if (!this.config.activeTeamId || !this.config.serverUrl) return null
    return buildEnterpriseSpaceKey(this.config.serverUrl, this.config.activeTeamId, this.user?.id)
  }

  private getTeamWorkspaceKey(): string | null {
    if (!this.config.activeTeamId || !this.config.serverUrl) return null
    return buildEnterpriseSpaceKey(this.config.serverUrl, this.config.activeTeamId)
  }

  private getActiveWorkspaces(): TboatWorkspaceEntry[] {
    const key = this.getTeamWorkspaceKey()
    if (!key) return []
    const scoped = this.config.workspacesBySpace[key]
    if (Array.isArray(scoped)) {
      return scoped.map((w) => ({ ...w }))
    }
    if (
      Object.keys(this.config.workspacesBySpace).length === 0 &&
      this.config.workspaces.length > 0
    ) {
      return this.config.workspaces.map((w) => ({ ...w }))
    }
    return []
  }

  private migrateLegacyFlatWorkspacesOnce(targetKey: string | null): void {
    if (this.config.workspaces.length === 0) return
    if (targetKey && Object.keys(this.config.workspacesBySpace).length === 0) {
      this.config.workspacesBySpace[targetKey] = normalizeWorkspaces(this.config.workspaces)
    }
    this.config.workspaces = []
  }

  private setActiveWorkspaces(entries: Array<string | TboatWorkspaceEntry>): void {
    const prevByPath = new Map(
      this.getActiveWorkspaces().map((w) => [normalizeRealPathSync(w.path), w])
    )
    const normalized = normalizeWorkspaces(entries).map((ws) => {
      const prev = prevByPath.get(normalizeRealPathSync(ws.path))
      return {
        ...ws,
        gitRemote: ws.gitRemote ?? prev?.gitRemote ?? null,
        projectId: ws.projectId ?? prev?.projectId ?? null
      }
    })
    const key = this.getTeamWorkspaceKey()
    if (key) {
      this.config.workspacesBySpace[key] = normalized
    }
    this.config.workspaces = []
    const teamId = this.config.activeTeamId
    if (teamId) {
      for (const ws of normalized) {
        if (ws.projectId && ws.gitRemote) {
          const remote = normalizeGitRemote(ws.gitRemote)
          if (remote) this.projectByRemoteCache.set(`${teamId}:${remote}`, ws.projectId)
        }
      }
    }
  }

  private async syncSpaceManagerContext(autoSwitchToEnterprise = false): Promise<void> {
    const activeTeam = this.teams.find((t) => t.id === this.config.activeTeamId) ?? null
    const authenticated = Boolean(this.config.token && this.user && this.config.activeTeamId)
    const switched = await this.switchMemoryAccount()
    const key = this.memorySpaceKey
    await this.spaceManager.syncEnterpriseContext({
      authenticated,
      employeeId: this.user?.id ?? null,
      serverUrl: authenticated ? this.config.serverUrl : null,
      teamId: authenticated ? this.config.activeTeamId : null,
      teamName: activeTeam?.name ?? this.config.activeTeamName ?? null,
      autoSwitchToEnterprise
    })
    if (switched && key && this.ownsMemoryIndex(key)) this.callbacks.onMemoryIndexChanged?.(key)
  }

  /**
   * Fast, disk-only startup restoration (~1ms, ZERO network calls, ZERO CLI probing).
   * Binds the saved Enterprise space context onto `SpaceManager` before `ProjectStore`,
   * `LocalAgentEngine`, `WorktreeManager`, and the renderer window initialize so users
   * whose saved `preferredKind` is `'enterprise'` never observe Personal projects on boot.
   * Subsequent `doInit()` still verifies `/api/v1/auth/me` and clears context on 401/403.
   */
  public async restoreSavedSpaceContextFromDisk(): Promise<void> {
    if (!this.diskSpaceRestorePromise) {
      this.diskSpaceRestorePromise = (async () => {
        await this.spaceManager.init()
        if (!this.diskConfigLoaded) {
          this.config = await this.loadConfig()
          this.diskConfigLoaded = true
        }
        if (this.config.token && this.config.serverUrl && this.config.activeTeamId) {
          await this.spaceManager.syncEnterpriseContext({
            authenticated: true,
            employeeId: null,
            serverUrl: this.config.serverUrl,
            teamId: this.config.activeTeamId,
            teamName: this.config.activeTeamName ?? null,
            autoSwitchToEnterprise: false
          })
        }
      })()
    }
    await this.diskSpaceRestorePromise
  }

  public getDetectedAgentsSync(): TboatInstalledAgentInfo[] {
    return this.detectedAgents.map((a) => ({ ...a }))
  }

  public updateDetectedAgents(agents: TboatInstalledAgentInfo[]): void {
    this.detectedAgents = agents.map((a) => ({ ...a }))
    this.callbacks.onConnectorStatusChange(this.getConnectorStatusSnapshot())
  }

  public getConnectionStateSync(): EnterpriseConnectionState {
    return this.connectionState
  }

  public reportServerOutage(reason?: string | null): void {
    if (this.disposed || !this.config.token || !this.user || !this.config.activeTeamId) return
    this.markOffline(reason)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private scheduleReconnect(): void {
    if (
      this.disposed ||
      this.reconnectTimer ||
      !this.config.token ||
      !this.config.serverUrl ||
      this.connectionState !== 'offline'
    ) {
      return
    }
    const idx = Math.min(this.reconnectAttempt, this.reconnectBackoffMs.length - 1)
    const delayMs = this.reconnectBackoffMs[idx] ?? 60_000
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.disposed || this.connectionState !== 'offline' || !this.config.token) return
      this.trackBackground(this.runRetryConnection(true))
    }, delayMs)
    this.reconnectTimer.unref?.()
  }

  private markOffline(reason?: string | null): void {
    if (this.disposed || !this.config.token || !this.config.serverUrl) return
    const nextReason = reason?.trim() || this.offlineReason || 'Enterprise server unreachable'
    const changed = this.connectionState !== 'offline' || this.offlineReason !== nextReason
    this.offlineReason = nextReason
    this.offlineEpoch += 1
    this.offlineSinceMs = Date.now()
    if (this.connectionState !== 'offline') {
      this.connectionState = 'offline'
      this.reconnectAttempt = 0
    }
    if (changed) {
      this.callbacks.onAuthStateChange(this.getAuthStateSnapshot())
      this.callbacks.onConnectorStatusChange(this.getConnectorStatusSnapshot())
    }
    this.scheduleReconnect()
  }

  private markOnline(): void {
    if (this.disposed || !this.config.token || !this.user || !this.config.activeTeamId) return
    const wasOffline = this.connectionState !== 'online'
    this.connectionState = 'online'
    this.lastOnlineAt = new Date().toISOString()
    this.offlineReason = null
    this.reconnectAttempt = 0
    this.clearReconnectTimer()
    if (wasOffline) {
      this.callbacks.onAuthStateChange(this.getAuthStateSnapshot())
      this.callbacks.onConnectorStatusChange(this.getConnectorStatusSnapshot())
    }
  }

  public getMcpEnvSync(): TboatMcpEnv | null {
    // Critical offline resilience rule: when enterprise server is unreachable, omit remote
    // enterprise MCP so local coding agents (Codex/Claude/AGY) never hang or fail on dead endpoints.
    if (this.connectionState !== 'online') return null
    const live = this.daemon?.getMcpEnv()
    if (live) {
      this.mcpEnv = live
      return { ...live }
    }
    return this.mcpEnv ? { ...this.mcpEnv } : null
  }

  public async ensureInitialized(): Promise<void> {
    if (this.initialized) return
    if (!this.initPromise) {
      this.initPromise = this.doInit()
    }
    await this.initPromise
  }

  private async doInit(): Promise<void> {
    process.env.PATH = buildAugmentedPath(process.env.PATH, os.homedir())
    await this.spaceManager.init()
    if (!this.diskConfigLoaded) {
      this.config = await this.loadConfig()
      this.diskConfigLoaded = true
    }
    this.detectedAgents = await detectInstalledAgents().catch(() => [])
    this.initialized = true

    if (this.config.token) {
      const res = await serverFetch<AuthMeResponse>(
        this.config.serverUrl,
        this.config.token,
        {
          method: 'GET',
          path: '/api/v1/auth/me'
        },
        this.config.activeTeamId,
        undefined,
        this.requestTimeoutMs
      )
      if (res.ok && res.data?.user) {
        this.user = res.data.user
        this.config.cachedUser = res.data.user
        this.teams = Array.isArray(res.data.teams) ? res.data.teams : []
        this.config.cachedTeams = this.teams.map((t) => ({ ...t }))
        this.ensureValidActiveTeam(res.data.activeTeamId)
        this.migrateLegacyFlatWorkspacesOnce(this.getTeamWorkspaceKey())
        this.connectionState = 'online'
        this.lastOnlineAt = new Date().toISOString()
        this.offlineReason = null
        this.reconnectAttempt = 0
        this.clearReconnectTimer()
        await this.saveConfig().catch(() => undefined)
        await this.syncSpaceManagerContext(false)
        this.callbacks.onAuthStateChange(this.getAuthStateSnapshot())
        this.notificationClient.configure({
          serverUrl: this.config.serverUrl,
          token: this.config.token,
          teamId: this.config.activeTeamId,
          reason: 'startup'
        })
        this.trackBackground(this.migrateLegacyServerPrivateMemories())
        this.trackBackground(this.refreshTeamSettingsCache())
        this.trackBackground(this.refreshCachedServerInfo())
        this.trackBackground(this.autoConnectAndStartDaemon())
      } else if (res.status === 401 || res.status === 403) {
        const prevKey = this.getCurrentEnterpriseSpaceKey()
        const prevWorkspaces = this.getActiveWorkspaces()
        const prevUser = this.config.cachedUser ?? this.user
        const prevTeamName =
          this.config.activeTeamName ?? this.config.cachedServerInfo?.companyName ?? null
        const errorCode = extractApiErrorCode(res.data)
        this.clearReconnectTimer()
        this.connectionState = 'auth_revoked'
        this.offlineReason = null
        this.config.token = null
        this.config.activeTeamId = null
        this.config.activeTeamName = null
        this.config.cachedUser = null
        this.config.cachedTeams = []
        this.config.cachedServerInfo = null
        if (
          prevUser &&
          this.config.serverUrl &&
          res.status === 403 &&
          (errorCode === 'account_disabled' ||
            errorCode === 'membership_rejected' ||
            errorCode === 'membership_pending')
        ) {
          this.config.pendingMembership = {
            status:
              errorCode === 'membership_pending'
                ? 'pending'
                : errorCode === 'membership_rejected'
                  ? 'rejected'
                  : 'disabled',
            serverUrl: this.config.serverUrl,
            companyName: prevTeamName,
            email: prevUser.email,
            displayName: prevUser.displayName,
            message: res.error || null
          }
        }
        this.user = null
        this.teams = []
        this.clearInMemoryEnterpriseCaches()
        if (prevWorkspaces.length > 0) {
          await cleanupManagedSkillsForSpace({
            targetDirs: [],
            workspacePaths: prevWorkspaces.map((w) => w.path)
          }).catch(() => undefined)
        }
        await this.saveConfig().catch(() => undefined)
        await this.syncSpaceManagerContext(false)
        if (prevKey) {
          this.callbacks.onEnterpriseDisconnected?.(prevKey)
        }
        this.callbacks.onAuthStateChange(this.getAuthStateSnapshot())
      } else {
        // Outage / transient startup failure: NEVER wipe auth token, cached serverInfo, or local workspace files!
        this.connectionState = 'offline'
        this.offlineReason = res.error || 'Enterprise server unreachable'
        this.reconnectAttempt = 0
        if (this.config.cachedUser && this.config.activeTeamId) {
          this.user = this.config.cachedUser
          this.teams =
            Array.isArray(this.config.cachedTeams) && this.config.cachedTeams.length > 0
              ? this.config.cachedTeams.map((t) => ({ ...t }))
              : [
                  {
                    id: this.config.activeTeamId,
                    name:
                      this.config.activeTeamName ??
                      this.config.cachedServerInfo?.companyName ??
                      'Enterprise',
                    slug: this.config.cachedServerInfo?.company?.companyCode ?? 'enterprise',
                    role: 'member'
                  }
                ]
          await this.syncSpaceManagerContext(false)
          this.callbacks.onAuthStateChange(this.getAuthStateSnapshot())
          this.notificationClient.configure({
            serverUrl: this.config.serverUrl,
            token: this.config.token,
            teamId: this.config.activeTeamId,
            reason: 'startup'
          })
        } else {
          this.callbacks.onAuthStateChange(this.getAuthStateSnapshot())
        }
        this.scheduleReconnect()
      }
    } else {
      this.connectionState = this.config.pendingMembership?.status === 'disabled' ? 'auth_revoked' : 'unconfigured'
    }
  }

  private defaultServerUrl(): string {
    const envUrl = process.env.TBOAT_SERVER_URL?.trim()
    if (envUrl) {
      try {
        return normalizeServerUrl(envUrl)
      } catch {
        return DEFAULT_SERVER_URL
      }
    }
    return DEFAULT_SERVER_URL
  }

  private async loadConfig(): Promise<EnterpriseConfig> {
    try {
      const raw = await readFile(this.configPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<EnterpriseConfig> | null
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Invalid config')
      }
      let serverUrl = this.defaultServerUrl()
      if (!process.env.TBOAT_SERVER_URL?.trim() && typeof parsed.serverUrl === 'string' && parsed.serverUrl.trim()) {
        try {
          serverUrl = normalizeServerUrl(parsed.serverUrl)
        } catch {
          // keep default
        }
      }
      let cachedServerInfo: ServerInfoResponse | null = null
      if (parsed.cachedServerInfo && typeof parsed.cachedServerInfo === 'object') {
        const validInfo = ServerInfoResponseSchema.safeParse(parsed.cachedServerInfo)
        if (validInfo.success) {
          cachedServerInfo = validInfo.data
        }
      }
      const cachedServerInfoByServer: Record<string, ServerInfoResponse> = {}
      if (parsed.cachedServerInfoByServer && typeof parsed.cachedServerInfoByServer === 'object') {
        for (const [k, rawInfo] of Object.entries(parsed.cachedServerInfoByServer)) {
          const validInfo = ServerInfoResponseSchema.safeParse(rawInfo)
          if (validInfo.success) {
            cachedServerInfoByServer[k] = validInfo.data
          }
        }
      }
      const parsedToken =
        typeof parsed.token === 'string' && parsed.token.trim() ? parsed.token.trim() : null
      if (!cachedServerInfo && parsedToken && serverUrl) {
        const storageKey = getServerStorageKey(serverUrl)
        if (storageKey && cachedServerInfoByServer[storageKey]) {
          cachedServerInfo = cachedServerInfoByServer[storageKey]
        }
      }
      const cachedTeams: TboatTeamSummary[] = Array.isArray(parsed.cachedTeams)
        ? parsed.cachedTeams.filter(
            (t): t is TboatTeamSummary =>
              Boolean(t && typeof t === 'object' && typeof t.id === 'string' && typeof t.name === 'string')
          )
        : []
      let pendingMembership: TboatMembershipNotice | null = null
      if (
        parsed.pendingMembership &&
        typeof parsed.pendingMembership === 'object' &&
        (parsed.pendingMembership.status === 'pending' ||
          parsed.pendingMembership.status === 'rejected' ||
          parsed.pendingMembership.status === 'disabled') &&
        typeof parsed.pendingMembership.email === 'string' &&
        typeof parsed.pendingMembership.serverUrl === 'string'
      ) {
        pendingMembership = {
          status: parsed.pendingMembership.status,
          serverUrl: parsed.pendingMembership.serverUrl,
          companyName:
            typeof parsed.pendingMembership.companyName === 'string'
              ? parsed.pendingMembership.companyName
              : null,
          email: parsed.pendingMembership.email,
          displayName:
            typeof parsed.pendingMembership.displayName === 'string'
              ? parsed.pendingMembership.displayName
              : null,
          message:
            typeof parsed.pendingMembership.message === 'string'
              ? parsed.pendingMembership.message
              : null
        }
      }
      const pinnedSkillSigningKeysByServer: Record<string, SkillSigningPublicKey[]> = {}
      if (
        parsed.pinnedSkillSigningKeysByServer &&
        typeof parsed.pinnedSkillSigningKeysByServer === 'object'
      ) {
        for (const [k, rawKeys] of Object.entries(parsed.pinnedSkillSigningKeysByServer)) {
          const validKeys = sanitizeSkillSigningKeys(rawKeys)
          if (validKeys.length > 0) {
            pinnedSkillSigningKeysByServer[k] = validKeys
          }
        }
      }
      if (cachedServerInfo?.skillSigningKeys?.length && serverUrl) {
        const storageKey = getServerStorageKey(serverUrl)
        const infoKeys = sanitizeSkillSigningKeys(cachedServerInfo.skillSigningKeys)
        if (storageKey && infoKeys.length > 0 && !pinnedSkillSigningKeysByServer[storageKey]) {
          const check = validateSigningKeyRotation([], infoKeys)
          if (check.ok) {
            pinnedSkillSigningKeysByServer[storageKey] = check.keys
          }
        }
      }
      const workspacesBySpace: Record<string, TboatWorkspaceEntry[]> = {}
      if (parsed.workspacesBySpace && typeof parsed.workspacesBySpace === 'object') {
        for (const [k, list] of Object.entries(parsed.workspacesBySpace)) {
          if (Array.isArray(list)) {
            workspacesBySpace[k] = normalizeWorkspaces(list)
          }
        }
      }
      const activeTeamId =
        typeof parsed.activeTeamId === 'string' && parsed.activeTeamId.trim()
          ? parsed.activeTeamId.trim()
          : null
      let legacyWorkspaces = Array.isArray(parsed.workspaces)
        ? normalizeWorkspaces(parsed.workspaces)
        : []
      if (Object.keys(workspacesBySpace).length > 0) {
        // Already using per-space map: drop flat legacy list to prevent cross-company leakage.
        legacyWorkspaces = []
      } else if (legacyWorkspaces.length > 0 && serverUrl && activeTeamId) {
        workspacesBySpace[buildEnterpriseSpaceKey(serverUrl, activeTeamId)] = legacyWorkspaces
        legacyWorkspaces = []
      }
      const cfg: EnterpriseConfig = {
        serverUrl,
        token: parsedToken,
        activeTeamId,
        activeTeamName:
          typeof parsed.activeTeamName === 'string' && parsed.activeTeamName.trim()
            ? parsed.activeTeamName.trim()
            : null,
        cachedUser:
          parsed.cachedUser && typeof parsed.cachedUser === 'object' && typeof parsed.cachedUser.id === 'string'
            ? parsed.cachedUser
            : null,
        cachedTeams,
        cachedServerInfo,
        cachedServerInfoByServer,
        pinnedSkillSigningKeysByServer,
        pendingMembership,
        machineId:
          typeof parsed.machineId === 'string' && parsed.machineId.trim()
            ? parsed.machineId.trim()
            : randomUUID(),
        workspaces: legacyWorkspaces,
        workspacesBySpace
      }
      return cfg
    } catch {
      const fresh: EnterpriseConfig = {
        serverUrl: this.defaultServerUrl(),
        token: null,
        activeTeamId: null,
        activeTeamName: null,
        cachedTeams: [],
        cachedServerInfo: null,
        cachedServerInfoByServer: {},
        pinnedSkillSigningKeysByServer: {},
        pendingMembership: null,
        machineId: randomUUID(),
        workspaces: [],
        workspacesBySpace: {}
      }
      this.config = fresh
      await this.saveConfig().catch(() => undefined)
      return fresh
    }
  }

  private async saveConfig(): Promise<void> {
    if (this.disposed) return
    await mkdir(path.dirname(this.configPath), { recursive: true })
    if (this.disposed) return
    const tmp = path.join(
      path.dirname(this.configPath),
      `.tboat-enterprise.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
    )
    await writeFile(tmp, `${JSON.stringify(this.config, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    if (this.disposed) {
      await rm(tmp, { force: true }).catch(() => undefined)
      return
    }
    await chmod(tmp, 0o600).catch(() => undefined)
    await rename(tmp, this.configPath)
  }

  private ensureValidActiveTeam(preferred?: string | null): void {
    const byId = new Map(this.teams.map((t) => [t.id, t]))
    if (this.config.activeTeamId && byId.has(this.config.activeTeamId)) {
      this.config.activeTeamName = byId.get(this.config.activeTeamId)?.name ?? null
      return
    }
    if (preferred && byId.has(preferred)) {
      this.config.activeTeamId = preferred
      this.config.activeTeamName = byId.get(preferred)?.name ?? null
      return
    }
    const first = this.teams[0] ?? null
    this.config.activeTeamId = first?.id ?? null
    this.config.activeTeamName = first?.name ?? null
  }

  private getActiveRole(): TboatRole | null {
    if (!this.config.activeTeamId) return null
    return this.teams.find((t) => t.id === this.config.activeTeamId)?.role ?? null
  }

  public getCurrentUserIdSync(): string | null {
    return this.user?.id ?? null
  }

  public getAuthStateSnapshot(error: string | null = null): TboatAuthState {
    const authenticated = Boolean(this.config.token && this.user)
    const connectionState: EnterpriseConnectionState = authenticated
      ? this.connectionState === 'offline'
        ? 'offline'
        : 'online'
      : this.connectionState === 'auth_revoked'
        ? 'auth_revoked'
        : this.config.token && this.connectionState === 'offline'
          ? 'offline'
          : 'unconfigured'
    const serverInfo = this.config.cachedServerInfo ?? null
    return {
      authenticated,
      connectionState,
      serverUrl: this.config.serverUrl,
      serverInfo,
      features: evaluateAllFeatures({
        serverInfo,
        connectionState
      }),
      lastOnlineAt: this.lastOnlineAt,
      offlineReason: connectionState === 'offline' ? this.offlineReason : null,
      pendingMembership: authenticated ? null : (this.config.pendingMembership ?? null),
      user: this.user ? { ...this.user } : null,
      teams: this.teams.map((t) => ({ ...t })),
      activeTeamId: this.config.activeTeamId,
      activeRole: this.getActiveRole(),
      machineId: this.config.machineId,
      workspaces: this.getActiveWorkspaces(),
      error
    }
  }

  public getConnectorStatusSnapshot(): TboatConnectorStatus {
    const memoryIndexCount = Object.keys(this.memoryIndexCache.entriesById).length
    const lastMemorySyncAt = this.memoryIndexCache.lastSyncAt
    const isOffline = this.connectionState === 'offline'

    if (this.daemon) {
      const snap: ConnectorStatusSnapshot = this.daemon.getStatusSnapshot()
      return {
        ...snap,
        connected: isOffline ? false : snap.connected,
        connecting: this.connecting,
        mcpGatewayUrl: isOffline ? null : (this.mcpGatewayUrl ?? this.mcpEnv?.TBOAT_MCP_URL ?? null),
        lastError: isOffline ? (this.offlineReason ?? snap.lastError) : snap.lastError,
        detectedAgents:
          snap.detectedAgents.length > 0
            ? snap.detectedAgents.map((a) => ({ ...a }))
            : this.detectedAgents.map((a) => ({ ...a })),
        memoryIndexCount,
        lastMemorySyncAt
      }
    }

    return {
      running: false,
      connected: false,
      connecting: this.connecting,
      nodeId: '',
      nodeName: os.hostname(),
      serverUrl: this.config.serverUrl,
      mcpGatewayUrl: isOffline ? null : this.mcpGatewayUrl,
      detectedAgents: this.detectedAgents.map((a) => ({ ...a })),
      workspaces: this.getActiveWorkspaces(),
      syncedSkillCount: 0,
      lastHeartbeatAt: null,
      lastSyncAt: null,
      lastError: isOffline ? (this.offlineReason ?? this.lastError) : this.lastError,
      activeJobCount: 0,
      memoryIndexCount,
      lastMemorySyncAt
    }
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lifecycleChain.then(fn, fn)
    this.lifecycleChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private stopAgyIdleFlushTimer(clearSpaces = true): void {
    if (this.agyIdleFlushTimer) {
      clearInterval(this.agyIdleFlushTimer)
      this.agyIdleFlushTimer = null
    }
    if (clearSpaces) {
      this.deferredAgyFlushSpaceKeys.clear()
    }
  }

  public getAllowedEmailDomainsSync(spaceKey?: string | null): string[] {
    if (spaceKey && spaceKey !== this.getCurrentEnterpriseSpaceKey()) return []
    const teamId = this.config.activeTeamId
    if (!teamId) return []
    return this.allowedEmailDomainsByTeam.get(teamId) ?? []
  }

  private async refreshTeamSettingsCache(): Promise<void> {
    const teamId = this.config.activeTeamId
    if (!teamId || !this.config.token || !this.config.serverUrl) return
    const res = await serverFetch<{ settings?: { allowedEmailDomains?: string[] }; allowedEmailDomains?: string[] }>(
      this.config.serverUrl,
      this.config.token,
      { method: 'GET', path: `/api/v1/teams/${encodeURIComponent(teamId)}/settings` },
      teamId,
      undefined,
      this.requestTimeoutMs
    ).catch(() => null)
    if (!res?.ok || !res.data) return
    const raw = res.data.settings?.allowedEmailDomains ?? res.data.allowedEmailDomains
    if (Array.isArray(raw)) {
      this.allowedEmailDomainsByTeam.set(
        teamId,
        raw.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
      )
    }
  }

  public scheduleDeferredAgySkillFlush(spaceKey?: string | null): void {
    const resolvedSpace = spaceKey ?? this.getCurrentEnterpriseSpaceKey()
    if (!resolvedSpace) return
    this.deferredAgyFlushSpaceKeys.add(resolvedSpace)
    this.callbacks.onAgySkillsDeferred?.(resolvedSpace)
    if (this.agyIdleFlushTimer) return
    this.agyIdleFlushTimer = setInterval(() => {
      void this.flushDeferredAgySkillsNow().catch(() => undefined)
    }, 30_000)
    this.agyIdleFlushTimer.unref?.()
  }

  public async flushDeferredAgySkillsNow(options?: {
    force?: boolean
    spaceKey?: string
  }): Promise<boolean> {
    const force = Boolean(options?.force)
    const currentEnterpriseSpace = this.getCurrentEnterpriseSpaceKey()
    const targetSpaces = new Set<string>()
    if (options?.spaceKey) {
      targetSpaces.add(options.spaceKey)
    } else {
      for (const s of this.deferredAgyFlushSpaceKeys) targetSpaces.add(s)
      for (const s of this.callbacks.personalStore?.getDeferredAgySpaces() ?? []) targetSpaces.add(s)
      if (currentEnterpriseSpace && this.daemon?.getStatusSnapshot().hasDeferredAgySkills) {
        targetSpaces.add(currentEnterpriseSpace)
      }
    }

    if (targetSpaces.size === 0) {
      this.stopAgyIdleFlushTimer()
      return false
    }

    let flushed = false
    for (const spaceKey of targetSpaces) {
      if (!force && this.callbacks.canFlushAgySkills && !this.callbacks.canFlushAgySkills(spaceKey)) {
        continue
      }
      if (this.daemon && currentEnterpriseSpace && spaceKey === currentEnterpriseSpace) {
        const res = await this.daemon.flushDeferredAgySkillsNow({ force }).catch(() => null)
        if (res) flushed = true
      }
      if (this.callbacks.personalStore) {
        const pFlushed = await this.callbacks.personalStore
          .flushDeferredAgyMirrors({ forceFlushAgy: force, spaceKey })
          .catch(() => false)
        if (pFlushed) flushed = true
      }
      const spaceStillDeferred =
        (currentEnterpriseSpace === spaceKey &&
          Boolean(this.daemon?.getStatusSnapshot().hasDeferredAgySkills)) ||
        Boolean(this.callbacks.personalStore?.hasDeferredAgyMirror(spaceKey))
      if (!spaceStillDeferred) {
        this.deferredAgyFlushSpaceKeys.delete(spaceKey)
      }
    }

    const anyStillDeferred =
      this.deferredAgyFlushSpaceKeys.size > 0 ||
      Boolean(this.daemon?.getStatusSnapshot().hasDeferredAgySkills) ||
      Boolean(this.callbacks.personalStore?.hasDeferredAgyMirror())
    if (!anyStillDeferred) {
      this.stopAgyIdleFlushTimer()
    }
    return flushed
  }

  private async stopDaemonUnlocked(clearWorkspaceRules = false): Promise<void> {
    this.stopMemorySubsystems()
    // Remove ONLY enterprise spaces from deferred AGY flush set; keep `'personal'` timer alive
    // if Personal Space still has deferred AGY skill mirrors waiting for the 5-min idle window!
    for (const key of Array.from(this.deferredAgyFlushSpaceKeys)) {
      if (key !== 'personal') {
        this.deferredAgyFlushSpaceKeys.delete(key)
      }
    }
    if (
      this.deferredAgyFlushSpaceKeys.size === 0 &&
      !this.callbacks.personalStore?.hasDeferredAgyMirror()
    ) {
      this.stopAgyIdleFlushTimer()
    }
    if (clearWorkspaceRules) this.detachKnowledge()
    const d = this.daemon
    const u1 = this.unsubStatus
    this.daemon = null
    this.unsubStatus = null
    this.mcpEnv = null
    this.mcpGatewayUrl = null
    try {
      u1?.()
    } catch {
      // ignore
    }
    if (d) {
      await d.stop().catch(() => undefined)
      if (clearWorkspaceRules) {
        await cleanupManagedSkillsForSpace({
          targetDirs: [],
          workspacePaths: d.getStatusSnapshot().workspaces.map((workspace) => workspace.path)
        }).catch(() => undefined)
      }
    }
  }

  private connectorRuntime(paths: SpacePaths) {
    return {
      codexHomeDir: paths.codexHomeDir,
      sharedCodexHomeDir: paths.sharedCodexHomeDir,
      sharedAgyGeminiDir: paths.sharedAgyGeminiDir,
      codexAccountsDir: path.join(this.userDataPath, 'agent-accounts', 'codex'),
      agyUseFileTokenStorage: this.callbacks.agyUseFileTokenStorage?.(),
      agyGeminiDir: paths.agyGeminiDir,
      agyAppDataDirName: paths.agyAppDataDirName
    }
  }

  public async onAgentAccountChanged(): Promise<void> {
    const daemon = this.daemon
    const spaceKey = this.getCurrentEnterpriseSpaceKey()
    this.appliedMemoryIndexHash = null
    if (spaceKey && this.ownsMemoryIndex(spaceKey)) {
      this.callbacks.onKnowledgeDetached?.(spaceKey)
      this.callbacks.onMemoryIndexChanged?.(spaceKey)
    }
    // Account initialization can precede the enterprise connection.
    if (!daemon || !spaceKey) return
    const paths = this.spaceManager.getPaths(spaceKey)
    void this.syncMemoriesNow(null, true).catch(() => undefined)
    // Let the first capability probe for this account see its synchronized files.
    await daemon.updateAgentRuntime(this.connectorRuntime(paths))
    if (daemon === this.daemon) this.callbacks.onConnectorStatusChange(this.getConnectorStatusSnapshot())
  }

  public async autoConnectAndStartDaemon(): Promise<TboatConnectorStatus> {
    return this.runSerialized(async () => {
      if (this.disposed) return this.getConnectorStatusSnapshot()
      await this.ensureInitialized()
      if (this.disposed) return this.getConnectorStatusSnapshot()
      const role = this.getActiveRole()
      if (!this.config.token || !this.user || !this.config.activeTeamId) {
        await this.stopDaemonUnlocked()
        this.lastError = null
        const s = this.getConnectorStatusSnapshot()
        this.callbacks.onConnectorStatusChange(s)
        return s
      }
      if (role === 'viewer') {
        await this.stopDaemonUnlocked()
        this.lastError = tMain('enterprise.viewerNoNode')
        const s = this.getConnectorStatusSnapshot()
        this.callbacks.onConnectorStatusChange(s)
        return s
      }

      this.connecting = true
      this.lastError = null
      this.callbacks.onConnectorStatusChange(this.getConnectorStatusSnapshot())

      try {
        await this.stopDaemonUnlocked()
        if (this.detectedAgents.length === 0) {
          this.detectedAgents = await detectInstalledAgents().catch(() => [])
        }
        const enterpriseSpaceKey = buildEnterpriseSpaceKey(
          this.config.serverUrl,
          this.config.activeTeamId,
          this.user.id
        )
        await this.spaceManager.ensureSpaceDirs(enterpriseSpaceKey)
        const activeWorkspaces = this.getActiveWorkspaces()
        const hostname = os.hostname()
        const autoRes = await serverFetch<AutoConnectResponse>(
          this.config.serverUrl,
          this.config.token,
          {
            method: 'POST',
            path: `/api/v1/teams/${encodeURIComponent(this.config.activeTeamId)}/nodes/auto-connect`,
            body: {
              machineId: this.config.machineId,
              name: hostname,
              hostname,
              platform: process.platform,
              connectorVersion: '0.1.0',
              workspaces: activeWorkspaces,
              installedAgents: this.detectedAgents
            }
          },
          this.config.activeTeamId,
          undefined,
          this.requestTimeoutMs
        )
        if (!autoRes.ok || !autoRes.data?.node || !autoRes.data.nodeToken) {
          if (isServerOutageResult(autoRes)) {
            this.markOffline(autoRes.error)
          } else if (autoRes.status === 401 || autoRes.status === 403) {
            void this.verifySessionStillActive(autoRes.error)
          }
          throw new Error(autoRes.error || tMain('enterprise.autoConnectFailed'))
        }

        if (this.disposed) {
          this.connecting = false
          return this.getConnectorStatusSnapshot()
        }
        const { node, nodeToken, mcpGatewayUrl } = autoRes.data
        // A provider switch may have happened while auto-connect was in flight.
        const enterprisePaths = this.spaceManager.getPaths(enterpriseSpaceKey)
        const safeMcpUrl = resolveSafeServerEndpoint(
          this.config.serverUrl,
          mcpGatewayUrl || this.config.cachedServerInfo?.endpoints?.mcp,
          '/mcp'
        ).replace(/\/+$/, '')

        const pinResult = this.pinSkillSigningKeys(
          this.config.serverUrl,
          autoRes.data.skillSigningPublicKeys ?? autoRes.data.skillSigningKeys,
          { persist: true }
        )
        let pinnedSigningKeys = pinResult.keys
        if (pinnedSigningKeys.length === 0) {
          pinnedSigningKeys = await this.refreshSkillSigningKeys(nodeToken).catch(() => [])
        } else if (pinResult.updated) {
          await this.saveConfig().catch(() => undefined)
        }

        if (this.disposed) {
          this.connecting = false
          return this.getConnectorStatusSnapshot()
        }

        const daemonServerUrl = this.config.serverUrl
        const daemonOptions: ConnectorDaemonOptionsWithBundles = {
          getAppliedMemoryIndexHash: (): string | null =>
            daemon === this.daemon && this.memoryIndexAuthorized && this.ownsMemoryIndex(enterpriseSpaceKey)
              ? this.appliedMemoryIndexHash : null,
          onMemoryIndexVersionChanged: (hash) => {
            // A push may already be installing this revision. Compare its result
            // before asking for another incremental pull.
            const reconcile = () => {
              if (daemon !== this.daemon || !this.ownsMemoryIndex(enterpriseSpaceKey) ||
                  hash === this.memoryIndexCache.indexHash) return
              void this.syncMemoriesNow().catch(() => undefined)
            }
            if (this.memorySync) void this.memorySync.work.then(reconcile, reconcile)
            else reconcile()
          },
          canFlushAgySkills: () =>
            this.callbacks.canFlushAgySkills ? this.callbacks.canFlushAgySkills(enterpriseSpaceKey) : true,
          onAgySkillsDeferred: () => {
            if (daemon !== this.daemon) return
            this.scheduleDeferredAgySkillFlush(enterpriseSpaceKey)
          },
          onAuthRejected: (_status, reason) => {
            if (daemon !== this.daemon) return
            void this.verifySessionStillActive(reason)
          },
          ...(pinnedSigningKeys.length > 0 ? { signingKeys: pinnedSigningKeys } : {}),
          onSigningKeysUpdated: async (keys: SkillSigningPublicKey[]) => {
            if (this.disposed || daemon !== this.daemon) return
            const res = this.pinSkillSigningKeys(daemonServerUrl, keys, { persist: true })
            if (res.updated) {
              await this.saveConfig().catch(() => undefined)
            }
          },
          config: {
            serverUrl: daemonServerUrl,
            teamId: this.config.activeTeamId,
            nodeId: node.id,
            nodeToken,
            nodeName: node.name || hostname,
            mode: 'personal',
            mcpUrl: safeMcpUrl,
            workspaces: activeWorkspaces,
            skillsDir: enterprisePaths.skillsDir,
            ...(pinnedSigningKeys.length > 0 ? { skillSigningKeys: pinnedSigningKeys } : {})
          },
          ...this.connectorRuntime(enterprisePaths)
        }
        const daemon = new ConnectorDaemon(daemonOptions)

        this.daemon = daemon
        this.mcpGatewayUrl = safeMcpUrl
        this.mcpEnv = daemon.getMcpEnv() ?? {
          TBOAT_MCP_URL: this.mcpGatewayUrl,
          TBOAT_MCP_TOKEN: nodeToken
        }

        const unsubscribeSkills = daemon.onSkillsChanged(() => {
          if (daemon !== this.daemon) return
          this.callbacks.onSkillsChanged?.(enterpriseSpaceKey)
        })
        let prevDaemonState = daemon.getStatusSnapshot().connectionState
        let prevDaemonHeartbeatAt = daemon.getStatusSnapshot().lastHeartbeatAt
        const unsubscribeStatus = daemon.onStatusChange((snap) => {
          if (daemon !== this.daemon) return
          const transitionedOnline =
            snap.connected && snap.connectionState === 'online' && prevDaemonState !== 'online'
          const freshHeartbeatAfterOffline = Boolean(
            snap.connected &&
              snap.connectionState === 'online' &&
              snap.lastHeartbeatAt &&
              snap.lastHeartbeatAt !== prevDaemonHeartbeatAt &&
              Date.parse(snap.lastHeartbeatAt) > this.offlineSinceMs
          )
          prevDaemonState = snap.connectionState
          prevDaemonHeartbeatAt = snap.lastHeartbeatAt

          if (snap.detectedAgents.length > 0) {
            this.detectedAgents = snap.detectedAgents.map((a) => ({ ...a }))
          }
          if (snap.workspaces) {
            this.setActiveWorkspaces(snap.workspaces)
          }
          this.lastError = snap.lastError
          if (snap.connectionState === 'auth_revoked') {
            // Auth rejection is handled via onAuthRejected -> verifySessionStillActive; never mark online.
          } else if (
            !snap.connected &&
            snap.lastError &&
            (snap.connectionState === 'offline' || isOutageErrorMessage(snap.lastError))
          ) {
            this.markOffline(snap.lastError)
          } else if (
            this.connectionState === 'offline' &&
            (transitionedOnline || freshHeartbeatAfterOffline)
          ) {
            // Confirm server recovery via fresh /auth/me before re-attaching enterprise MCP
            this.trackBackground(this.runRetryConnection(true))
          }
          this.callbacks.onConnectorStatusChange(this.getConnectorStatusSnapshot())
        })

        this.unsubStatus = () => {
          unsubscribeSkills()
          unsubscribeStatus()
        }
        const epochBeforeStart = this.offlineEpoch
        await daemon.start()
        if (this.disposed || daemon !== this.daemon) {
          if (this.disposed) await this.stopDaemonUnlocked()
          this.connecting = false
          return this.getConnectorStatusSnapshot()
        }
        const liveMcp = daemon.getMcpEnv()
        if (liveMcp) this.mcpEnv = liveMcp
        this.startMemorySubsystems(activeWorkspaces)
        this.connecting = false
        const daemonSnap = daemon.getStatusSnapshot()
        if (daemonSnap.connectionState === 'auth_revoked') {
          this.lastError = daemonSnap.lastError
        } else if (
          !daemonSnap.connected ||
          daemonSnap.connectionState === 'offline' ||
          this.connectionState === 'offline' ||
          this.offlineEpoch !== epochBeforeStart
        ) {
          this.lastError = daemonSnap.lastError ?? this.offlineReason
          this.markOffline(this.lastError)
        } else if (daemonSnap.connected && daemonSnap.connectionState === 'online') {
          this.lastError = null
          this.markOnline()
        }
        const finalSnap = this.getConnectorStatusSnapshot()
        this.callbacks.onConnectorStatusChange(finalSnap)
        return finalSnap
      } catch (err) {
        this.connecting = false
        this.lastError = err instanceof Error ? err.message : String(err)
        const snap = this.getConnectorStatusSnapshot()
        this.callbacks.onConnectorStatusChange(snap)
        return snap
      }
    })
  }

  public async getState(): Promise<TboatAuthState> {
    await this.ensureInitialized()
    return this.getAuthStateSnapshot()
  }

  public getPinnedSkillSigningKeys(serverUrl?: string | null): SkillSigningPublicKey[] {
    const targetUrl = serverUrl ?? this.config.serverUrl
    const storageKey = getServerStorageKey(targetUrl)
    if (!storageKey) return []
    const persisted = this.config.pinnedSkillSigningKeysByServer?.[storageKey]
    if (Array.isArray(persisted) && persisted.length > 0) {
      return persisted.map((k) => ({ ...k }))
    }
    const inMem = this.inMemorySigningKeysByServer.get(storageKey)
    if (inMem && inMem.length > 0) {
      return inMem.map((k) => ({ ...k }))
    }
    if (
      storageKey === getServerStorageKey(this.config.serverUrl) &&
      this.config.cachedServerInfo?.skillSigningKeys?.length
    ) {
      return sanitizeSkillSigningKeys(this.config.cachedServerInfo.skillSigningKeys)
    }
    return []
  }

  private pinSkillSigningKeys(
    serverUrl: string | null | undefined,
    rawKeys: unknown,
    options?: { persist?: boolean }
  ): { updated: boolean; keys: SkillSigningPublicKey[] } {
    const storageKey = getServerStorageKey(serverUrl)
    if (!storageKey) return { updated: false, keys: [] }
    const existingPinned = this.getPinnedSkillSigningKeys(serverUrl)
    const validKeys = sanitizeSkillSigningKeys(rawKeys)
    if (validKeys.length === 0) {
      return { updated: false, keys: existingPinned }
    }
    const rotation = validateSigningKeyRotation(existingPinned, validKeys)
    if (!rotation.ok) {
      return { updated: false, keys: existingPinned }
    }
    const nextKeys = rotation.keys
    this.inMemorySigningKeysByServer.set(storageKey, nextKeys)
    if (options?.persist) {
      if (!this.config.pinnedSkillSigningKeysByServer) {
        this.config.pinnedSkillSigningKeysByServer = {}
      }
      this.config.pinnedSkillSigningKeysByServer[storageKey] = nextKeys
    }
    if (
      this.daemon &&
      storageKey === getServerStorageKey(this.config.serverUrl)
    ) {
      const extDaemon = this.daemon as DaemonWithSigningKeys
      extDaemon.setSigningKeys?.(nextKeys)
    }
    return { updated: true, keys: nextKeys.map((k) => ({ ...k })) }
  }

  public async refreshSkillSigningKeys(nodeToken?: string | null): Promise<SkillSigningPublicKey[]> {
    await this.ensureInitialized()
    if (this.disposed) return []
    const serverUrl = this.config.serverUrl
    if (!serverUrl.trim()) return []

    const bearer = nodeToken?.trim() || this.mcpEnv?.TBOAT_MCP_TOKEN?.trim() || null
    if (bearer) {
      const keysRes = await serverFetch<unknown>(
        serverUrl,
        bearer,
        {
          method: 'GET',
          path: '/api/v1/connector/skills/signing-keys'
        },
        this.config.activeTeamId,
        undefined,
        this.requestTimeoutMs
      )
      if (!this.disposed && keysRes.ok) {
        const parsed = SkillSigningKeysResponseSchema.safeParse(keysRes.data)
        if (parsed.success && parsed.data.keys.length > 0) {
          const pinResult = this.pinSkillSigningKeys(serverUrl, parsed.data.keys, { persist: true })
          if (pinResult.updated) {
            await this.saveConfig().catch(() => undefined)
          }
          return pinResult.keys
        }
      }
    }

    await this.refreshCachedServerInfo(serverUrl)
    return this.getPinnedSkillSigningKeys(serverUrl)
  }

  private async refreshCachedServerInfo(targetUrl?: string): Promise<ServerInfoResponse | null> {
    if (this.disposed) return null
    const url = targetUrl ?? this.config.serverUrl
    if (!url.trim()) return null
    const res = await serverFetch<unknown>(
      url,
      null,
      {
        method: 'GET',
        path: '/api/v1/server-info'
      },
      null,
      undefined,
      this.requestTimeoutMs
    )
    if (this.disposed || !res.ok) return null
    const parsed = ServerInfoResponseSchema.safeParse(res.data)
    if (!parsed.success || this.disposed) return null
    const canonical = adoptCanonicalServerUrl(url, parsed.data.canonicalUrl)
    const isSameServer = getServerStorageKey(canonical) === getServerStorageKey(this.config.serverUrl)
    let safeServerInfo = parsed.data
    if (parsed.data.skillSigningKeys?.length) {
      const pinResult = this.pinSkillSigningKeys(canonical, parsed.data.skillSigningKeys, {
        persist: isSameServer
      })
      if (!pinResult.updated && pinResult.keys.length > 0) {
        safeServerInfo = { ...parsed.data, skillSigningKeys: pinResult.keys }
      }
    }
    if (!this.disposed && isSameServer) {
      this.config.serverUrl = canonical
      this.config.cachedServerInfo = safeServerInfo
      const storageKey = getServerStorageKey(canonical)
      if (storageKey) {
        if (!this.config.cachedServerInfoByServer) {
          this.config.cachedServerInfoByServer = {}
        }
        this.config.cachedServerInfoByServer[storageKey] = safeServerInfo
      }
      await this.saveConfig().catch(() => undefined)
      if (!this.disposed) {
        this.callbacks.onAuthStateChange(this.getAuthStateSnapshot())
      }
    }
    return safeServerInfo
  }

  private async probeLegacyTboatHealth(baseUrl: string): Promise<boolean> {
    const res = await serverFetch<unknown>(
      baseUrl,
      null,
      {
        method: 'GET',
        path: '/api/v1/health'
      },
      null,
      undefined,
      this.requestTimeoutMs
    )
    if (!res.ok || !res.data || typeof res.data !== 'object') return false
    const rec = res.data as Record<string, unknown>
    return rec.ok === true && rec.service === 'tboat-server'
  }

  private async verifySessionStillActive(hintReason?: string): Promise<void> {
    if (this.disposed || !this.config.token || !this.config.serverUrl) return
    if (this.authRecheckPromise) return this.authRecheckPromise

    const tokenAtCheck = this.config.token
    const serverAtCheck = this.config.serverUrl
    const activeTeamAtCheck = this.config.activeTeamId

    const work = (async () => {
      const res = await serverFetch<AuthMeResponse>(
        serverAtCheck,
        tokenAtCheck,
        {
          method: 'GET',
          path: '/api/v1/auth/me'
        },
        activeTeamAtCheck,
        undefined,
        this.requestTimeoutMs
      )
      // Abort if disposed or user already signed out / switched session while recheck was in flight
      if (this.disposed || this.config.token !== tokenAtCheck) return

      if (res.status === 401 || res.status === 403) {
        const errorCode = extractApiErrorCode(res.data)
        const showDisabledNotice =
          errorCode === 'account_disabled' ||
          res.status === 403 ||
          /revoked|disabled/i.test(hintReason ?? '')
        await this.handleSessionRevoked(res.error || hintReason, { showDisabledNotice })
        return
      }

      if (isServerOutageResult(res)) {
        // Outage during recheck: transition to offline, NEVER wipe credentials or revoke!
        this.markOffline(res.error)
        return
      }

      if (res.ok && res.data?.user && activeTeamAtCheck) {
        const teams = Array.isArray(res.data.teams) ? res.data.teams : []
        const stillInTeam = teams.some((t) => t.id === activeTeamAtCheck)
        if (!stillInTeam) {
          await this.handleSessionRevoked(hintReason, { showDisabledNotice: true })
        }
      }
    })().finally(() => {
      if (this.authRecheckPromise === work) {
        this.authRecheckPromise = null
      }
    })

    this.authRecheckPromise = work
    return work
  }

  public async retryConnection(): Promise<TboatAuthState> {
    return this.runRetryConnection(false)
  }

  private async runRetryConnection(background: boolean): Promise<TboatAuthState> {
    await this.ensureInitialized()
    if (this.disposed || !this.config.token || !this.config.serverUrl) {
      return this.getAuthStateSnapshot()
    }
    while (this.retryConnectionPromise) {
      if (background || !this.retryConnectionIsBackground) {
        return this.retryConnectionPromise
      }
      // Explicit manual retry must not inherit a stale background probe failure
      // that started before connectivity recovered.
      const prev = await this.retryConnectionPromise
      if (
        this.disposed ||
        !this.config.token ||
        !this.config.serverUrl ||
        prev.connectionState !== 'offline'
      ) {
        return prev
      }
    }

    const tokenAtRetry = this.config.token
    const serverAtRetry = this.config.serverUrl

    const work = (async (): Promise<TboatAuthState> => {
      this.clearReconnectTimer()
      const res = await serverFetch<AuthMeResponse>(
        serverAtRetry,
        tokenAtRetry,
        {
          method: 'GET',
          path: '/api/v1/auth/me'
        },
        this.config.activeTeamId,
        undefined,
        this.requestTimeoutMs
      )
      if (this.disposed || this.config.token !== tokenAtRetry) {
        return this.getAuthStateSnapshot()
      }

      if (res.status === 401 || res.status === 403) {
        const errorCode = extractApiErrorCode(res.data)
        const showDisabledNotice = errorCode === 'account_disabled' || res.status === 403
        await this.handleSessionRevoked(res.error, { showDisabledNotice })
        return this.getAuthStateSnapshot()
      }

      if (!res.ok || !res.data?.user) {
        this.markOffline(res.error)
        return this.getAuthStateSnapshot()
      }

      this.user = res.data.user
      this.config.cachedUser = res.data.user
      this.teams = Array.isArray(res.data.teams) ? res.data.teams : []
      this.config.cachedTeams = this.teams.map((t) => ({ ...t }))
      this.ensureValidActiveTeam(res.data.activeTeamId)
      this.connectionState = 'online'
      this.lastOnlineAt = new Date().toISOString()
      this.offlineReason = null
      this.reconnectAttempt = 0
      this.clearReconnectTimer()
      await this.saveConfig().catch(() => undefined)
      await this.syncSpaceManagerContext(false)
      await this.refreshCachedServerInfo(this.config.serverUrl).catch(() => null)
      const state = this.getAuthStateSnapshot()
      this.callbacks.onAuthStateChange(state)
      this.callbacks.onConnectorStatusChange(this.getConnectorStatusSnapshot())
      this.notificationClient.configure({
        serverUrl: this.config.serverUrl,
        token: this.config.token,
        teamId: this.config.activeTeamId,
        reason: 'manual'
      })
      if (!this.daemon || !this.daemon.getStatusSnapshot().connected) {
        this.trackBackground(this.autoConnectAndStartDaemon())
      }
      return state
    })().finally(() => {
      if (this.retryConnectionPromise === work) {
        this.retryConnectionPromise = null
        this.retryConnectionIsBackground = false
      }
    })

    this.retryConnectionPromise = work
    this.retryConnectionIsBackground = background
    return work
  }

  private async handleSessionRevoked(
    reason?: string,
    options: { showDisabledNotice?: boolean } = {}
  ): Promise<void> {
    if (this.sessionRevokeInFlight) return this.sessionRevokeInFlight
    const work = (async () => {
      const prevKey = this.getCurrentEnterpriseSpaceKey()
      const prevWorkspaces = this.getActiveWorkspaces()
      const prevUser = this.user ?? this.config.cachedUser ?? null
      const prevTeamName =
        this.teams.find((t) => t.id === this.config.activeTeamId)?.name ??
        this.config.activeTeamName ??
        this.config.cachedServerInfo?.companyName ??
        null
      const hadDaemon = Boolean(this.daemon)
      this.clearReconnectTimer()
      this.connectionState = 'auth_revoked'
      this.offlineReason = null
      this.sse.closeAll()
      this.notificationClient.disconnect()
      await this.runSerialized(() => this.stopDaemonUnlocked(true))
      if (!hadDaemon && prevWorkspaces.length > 0) {
        await cleanupManagedSkillsForSpace({
          targetDirs: [],
          workspacePaths: prevWorkspaces.map((w) => w.path)
        }).catch(() => undefined)
      }
      this.config.token = null
      this.config.activeTeamId = null
      this.config.activeTeamName = null
      this.config.cachedUser = null
      this.config.cachedTeams = []
      this.config.cachedServerInfo = null
      if (options.showDisabledNotice !== false && prevUser && this.config.serverUrl) {
        this.config.pendingMembership = {
          status: 'disabled',
          serverUrl: this.config.serverUrl,
          companyName: prevTeamName,
          email: prevUser.email,
          displayName: prevUser.displayName,
          message: reason?.trim() || null
        }
      }
      this.user = null
      this.teams = []
      this.lastError = null
      this.clearInMemoryEnterpriseCaches()
      await this.saveConfig().catch(() => undefined)
      await this.syncSpaceManagerContext(false)
      if (prevKey) {
        this.callbacks.onEnterpriseDisconnected?.(prevKey)
      }
      this.callbacks.onAuthStateChange(this.getAuthStateSnapshot())
      this.callbacks.onConnectorStatusChange(this.getConnectorStatusSnapshot())
    })().finally(() => {
      if (this.sessionRevokeInFlight === work) {
        this.sessionRevokeInFlight = null
      }
    })
    this.sessionRevokeInFlight = work
    return work
  }

  public async fetchServerInfo(rawUrl: string): Promise<TboatServerInfoResult> {
    await this.ensureInitialized()
    let normalizedUrl: string
    try {
      normalizedUrl = normalizeServerUrl(rawUrl)
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : tMain('enterprise.serverUrlInvalid'),
        errorCode: 'invalid_server_url'
      }
    }

    const res = await serverFetch<unknown>(
      normalizedUrl,
      null,
      {
        method: 'GET',
        path: '/api/v1/server-info'
      },
      null,
      undefined,
      this.requestTimeoutMs
    )
    const errorCode = extractApiErrorCode(res.data)

    if (res.status === 403 && errorCode === 'tenant_suspended') {
      return {
        ok: false,
        error: res.error || tMain('enterprise.tenantSuspended'),
        errorCode: 'tenant_suspended'
      }
    }

    if (res.status === 404 && errorCode !== 'tenant_not_found') {
      // Only accept legacy v1 fallback when /api/v1/health confirms service === 'tboat-server'
      if (await this.probeLegacyTboatHealth(normalizedUrl)) {
        return {
          ok: true,
          canonicalUrl: normalizedUrl,
          legacy: true,
          serverInfo: null,
          compatibility: evaluateServerCompatibility(DESKTOP_CLIENT_VERSION, null)
        }
      }
      return {
        ok: false,
        error: tMain('enterprise.notTboatServer'),
        errorCode: 'not_tboat_server'
      }
    }

    if (!res.ok) {
      return {
        ok: false,
        error: res.error || tMain('enterprise.serverUrlInvalid'),
        errorCode
      }
    }

    const parsed = ServerInfoResponseSchema.safeParse(res.data)
    if (!parsed.success) {
      if (await this.probeLegacyTboatHealth(normalizedUrl)) {
        return {
          ok: true,
          canonicalUrl: normalizedUrl,
          legacy: true,
          serverInfo: null,
          compatibility: evaluateServerCompatibility(DESKTOP_CLIENT_VERSION, null)
        }
      }
      return {
        ok: false,
        error: tMain('enterprise.notTboatServer'),
        errorCode: 'not_tboat_server'
      }
    }

    if ((parsed.data as Record<string, unknown>).status === 'suspended') {
      return {
        ok: false,
        error: tMain('enterprise.tenantSuspended'),
        errorCode: 'tenant_suspended'
      }
    }

    const canonicalUrl = adoptCanonicalServerUrl(normalizedUrl, parsed.data.canonicalUrl)
    const compatibility = evaluateServerCompatibility(DESKTOP_CLIENT_VERSION, parsed.data)

    const isSignedInSameServer =
      Boolean(this.config.token) &&
      getServerStorageKey(canonicalUrl) === getServerStorageKey(this.config.serverUrl)
    let safeServerInfo = parsed.data
    if (parsed.data.skillSigningKeys?.length) {
      const pinResult = this.pinSkillSigningKeys(canonicalUrl, parsed.data.skillSigningKeys, {
        persist: isSignedInSameServer
      })
      if (!pinResult.updated && pinResult.keys.length > 0) {
        safeServerInfo = { ...parsed.data, skillSigningKeys: pinResult.keys }
      }
    }

    // Defer persisting serverUrl until auth/setup/pending actually submits;
    // only refresh cachedServerInfo when already signed in to this server.
    if (isSignedInSameServer) {
      this.config.cachedServerInfo = safeServerInfo
      const storageKey = getServerStorageKey(canonicalUrl)
      if (storageKey) {
        if (!this.config.cachedServerInfoByServer) {
          this.config.cachedServerInfoByServer = {}
        }
        this.config.cachedServerInfoByServer[storageKey] = safeServerInfo
      }
      await this.saveConfig().catch(() => undefined)
    }

    return {
      ok: true,
      canonicalUrl,
      legacy: false,
      serverInfo: safeServerInfo,
      compatibility
    }
  }

  public async clearPendingMembership(): Promise<TboatAuthState> {
    await this.ensureInitialized()
    this.config.pendingMembership = null
    await this.saveConfig().catch(() => undefined)
    const state = this.getAuthStateSnapshot()
    this.callbacks.onAuthStateChange(state)
    return state
  }

  public async setServerUrl(rawUrl: string): Promise<TboatAuthState> {
    await this.ensureInitialized()
    const normalized = normalizeServerUrl(rawUrl)
    const changed = getServerStorageKey(normalized) !== getServerStorageKey(this.config.serverUrl)
    const prevKey = this.getCurrentEnterpriseSpaceKey()
    this.config.serverUrl = normalized
    if (changed) {
      this.clearReconnectTimer()
      this.connectionState = 'unconfigured'
      this.lastOnlineAt = null
      this.offlineReason = null
      this.sse.closeAll()
      this.notificationClient.disconnect()
      await this.runSerialized(() => this.stopDaemonUnlocked(true))
      this.config.token = null
      this.config.activeTeamId = null
      this.config.activeTeamName = null
      this.config.cachedUser = null
      this.config.cachedTeams = []
      this.config.cachedServerInfo = null
      this.config.pendingMembership = null
      this.user = null
      this.teams = []
      this.lastError = null
      this.clearInMemoryEnterpriseCaches()
      await this.syncSpaceManagerContext(false)
      this.callbacks.onEnterpriseDisconnected?.(prevKey)
    }
    await this.saveConfig()
    const state = this.getAuthStateSnapshot()
    this.callbacks.onAuthStateChange(state)
    this.callbacks.onConnectorStatusChange(this.getConnectorStatusSnapshot())
    return state
  }

  private async applyLogin(serverUrl: string, data: AuthLoginResponse): Promise<TboatAuthActionResult> {
    const previous = this.getCurrentEnterpriseSpaceKey()
    const teamId = data.activeTeamId ?? data.teams?.[0]?.id
    if (previous && (!teamId || previous !== buildEnterpriseSpaceKey(serverUrl, teamId, data.user.id))) {
      this.sse.closeAll()
      this.notificationClient.disconnect()
      await this.runSerialized(() => this.stopDaemonUnlocked(true))
      this.clearInMemoryEnterpriseCaches()
      this.callbacks.onEnterpriseDisconnected?.(previous)
    } else if (previous && this.config.token !== data.token) {
      this.sse.closeAll()
      this.notificationClient.disconnect()
      this.detachKnowledge()
    }
    if (getServerStorageKey(serverUrl) !== getServerStorageKey(this.config.serverUrl)) {
      this.config.cachedServerInfo = null
      this.clearInMemoryEnterpriseCaches()
    }
    this.config.serverUrl = serverUrl
    this.config.token = data.token
    this.config.pendingMembership = null
    this.user = data.user
    this.config.cachedUser = data.user
    const preLoginKeys = this.getPinnedSkillSigningKeys(serverUrl)
    if (preLoginKeys.length > 0) {
      this.pinSkillSigningKeys(serverUrl, preLoginKeys, { persist: true })
    }
    this.teams = Array.isArray(data.teams) ? data.teams : []
    this.config.cachedTeams = this.teams.map((t) => ({ ...t }))
    this.config.activeTeamId = data.activeTeamId ?? this.teams[0]?.id ?? null
    this.ensureValidActiveTeam(data.activeTeamId)
    this.migrateLegacyFlatWorkspacesOnce(this.getTeamWorkspaceKey())
    this.clearReconnectTimer()
    this.connectionState = 'online'
    this.lastOnlineAt = new Date().toISOString()
    this.offlineReason = null
    this.reconnectAttempt = 0
    await this.saveConfig()
    await this.syncSpaceManagerContext(true)

    const state = this.getAuthStateSnapshot()
    this.callbacks.onAuthStateChange(state)
    this.notificationClient.configure({
      serverUrl: this.config.serverUrl,
      token: this.config.token,
      teamId: this.config.activeTeamId,
      reason: 'login'
    })
    this.trackBackground(this.migrateLegacyServerPrivateMemories())
    this.trackBackground(this.refreshTeamSettingsCache())
    this.trackBackground(this.refreshCachedServerInfo(serverUrl))
    this.trackBackground(this.autoConnectAndStartDaemon())
    return { ok: true, status: 'active', state }
  }

  public async setupFirstAdmin(input: TboatSetupFirstAdminInput): Promise<TboatAuthActionResult> {
    await this.ensureInitialized()
    let serverUrl = this.config.serverUrl
    try {
      if (input.serverUrl?.trim()) serverUrl = normalizeServerUrl(input.serverUrl)
      else serverUrl = normalizeServerUrl(serverUrl)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      return { ok: false, state: this.getAuthStateSnapshot(error), error, errorCode: 'invalid_server_url' }
    }

    const displayName = input.displayName.trim()
    const companyName = input.companyName.trim()
    const setupToken = input.setupToken.trim()
    if (displayName.length < 2) {
      const error = tMain('enterprise.registerFailed')
      return { ok: false, state: this.getAuthStateSnapshot(error), error, errorCode: 'invalid_display_name' }
    }

    const res = await serverFetch<AuthLoginResponse>(serverUrl, null, {
      method: 'POST',
      path: '/api/v1/auth/setup',
      body: {
        setupToken,
        companyName,
        ...(input.companyCode?.trim() ? { companyCode: input.companyCode.trim() } : {}),
        displayName,
        email: input.email.trim(),
        password: input.password
      }
    })
    if (!res.ok || !res.data?.token || !res.data.user) {
      const errorCode = extractApiErrorCode(res.data)
      const error = res.error || tMain('enterprise.registerFailed')
      return { ok: false, state: this.getAuthStateSnapshot(error), error, errorCode }
    }

    return this.applyLogin(serverUrl, res.data)
  }

  public async login(input: TboatLoginInput): Promise<TboatAuthActionResult> {
    await this.ensureInitialized()
    let serverUrl = this.config.serverUrl
    try {
      if (input.serverUrl?.trim()) serverUrl = normalizeServerUrl(input.serverUrl)
      else serverUrl = normalizeServerUrl(serverUrl)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      return { ok: false, state: this.getAuthStateSnapshot(error), error, errorCode: 'invalid_server_url' }
    }

    const res = await serverFetch<AuthLoginResponse>(serverUrl, null, {
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: input.email.trim(), password: input.password }
    })
    if (!res.ok || !res.data?.token || !res.data.user) {
      const errorCode = extractApiErrorCode(res.data)
      const error = res.error || tMain('enterprise.loginFailed')

      if (
        res.status === 403 &&
        (errorCode === 'membership_pending' ||
          errorCode === 'membership_rejected' ||
          errorCode === 'account_disabled')
      ) {
        const details = extractApiErrorDetails(res.data)
        const noticeStatus: TboatMembershipNotice['status'] =
          errorCode === 'membership_pending'
            ? 'pending'
            : errorCode === 'membership_rejected'
              ? 'rejected'
              : 'disabled'
        const pendingMembership: TboatMembershipNotice = {
          status: noticeStatus,
          serverUrl,
          companyName:
            (typeof details?.companyName === 'string' && details.companyName.trim()) ||
            this.config.cachedServerInfo?.companyName ||
            null,
          email:
            (typeof details?.email === 'string' && details.email.trim()) ||
            input.email.trim(),
          displayName:
            typeof details?.displayName === 'string' && details.displayName.trim()
              ? details.displayName.trim()
              : null,
          message: error
        }
        this.config.serverUrl = serverUrl
        this.config.pendingMembership = pendingMembership
        await this.saveConfig().catch(() => undefined)
        const state = this.getAuthStateSnapshot(error)
        this.callbacks.onAuthStateChange(state)
        return {
          ok: false,
          status: errorCode,
          errorCode,
          error,
          pendingMembership,
          state
        }
      }

      return { ok: false, state: this.getAuthStateSnapshot(error), error, errorCode }
    }

    return this.applyLogin(serverUrl, res.data)
  }

  public async register(input: TboatRegisterInput): Promise<TboatAuthActionResult> {
    await this.ensureInitialized()
    let serverUrl = this.config.serverUrl
    try {
      if (input.serverUrl?.trim()) serverUrl = normalizeServerUrl(input.serverUrl)
      else serverUrl = normalizeServerUrl(serverUrl)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      return { ok: false, state: this.getAuthStateSnapshot(error), error, errorCode: 'invalid_server_url' }
    }

    const displayName = input.displayName.trim()
    if (displayName.length < 2) {
      const error = tMain('enterprise.registerFailed')
      return { ok: false, state: this.getAuthStateSnapshot(error), error, errorCode: 'invalid_display_name' }
    }
    const joinNote = input.joinNote?.trim() || undefined
    const inviteCode = input.inviteCode?.trim() || undefined

    const res = await serverFetch<AuthRegisterResponse>(serverUrl, null, {
      method: 'POST',
      path: '/api/v1/auth/register',
      body: {
        email: input.email.trim(),
        password: input.password,
        displayName,
        ...(joinNote ? { joinNote } : {}),
        ...(inviteCode ? { inviteCode } : {})
      }
    })

    if (
      res.ok &&
      (res.status === 202 ||
        (res.data &&
          'status' in res.data &&
          res.data.status === 'pending_approval'))
    ) {
      const pendingBody = (res.data ?? {}) as AuthRegisterPendingResponse
      const pendingMembership: TboatMembershipNotice = {
        status: 'pending',
        serverUrl,
        companyName:
          pendingBody.companyName ??
          this.config.cachedServerInfo?.companyName ??
          null,
        email: pendingBody.user?.email ?? input.email.trim(),
        displayName: pendingBody.user?.displayName ?? displayName,
        message: null
      }
      this.config.serverUrl = serverUrl
      this.config.pendingMembership = pendingMembership
      await this.saveConfig().catch(() => undefined)
      const state = this.getAuthStateSnapshot()
      this.callbacks.onAuthStateChange(state)
      return {
        ok: true,
        status: 'pending_approval',
        pendingMembership,
        state
      }
    }

    const activeData = res.data as AuthLoginResponse | null
    if (!res.ok || !activeData?.token || !activeData.user) {
      const errorCode = extractApiErrorCode(res.data)
      const error = res.error || tMain('enterprise.registerFailed')
      return { ok: false, state: this.getAuthStateSnapshot(error), error, errorCode }
    }

    return this.applyLogin(serverUrl, activeData)
  }

  public async logout(): Promise<TboatAuthState> {
    await this.ensureInitialized()
    const oldToken = this.config.token
    const prevKey = this.getCurrentEnterpriseSpaceKey()
    this.clearReconnectTimer()
    this.connectionState = 'unconfigured'
    this.lastOnlineAt = null
    this.offlineReason = null
    this.sse.closeAll()
    this.notificationClient.disconnect()
    await this.runSerialized(() => this.stopDaemonUnlocked(true))
    if (oldToken && this.config.serverUrl) {
      await serverFetch(
        this.config.serverUrl,
        oldToken,
        {
          method: 'POST',
          path: '/api/v1/auth/logout'
        },
        this.config.activeTeamId,
        undefined,
        this.requestTimeoutMs
      ).catch(() => undefined)
    }
    this.config.token = null
    this.config.activeTeamId = null
    this.config.activeTeamName = null
    this.config.cachedUser = null
    this.config.cachedTeams = []
    this.config.cachedServerInfo = null
    this.config.pendingMembership = null
    this.user = null
    this.teams = []
    this.lastError = null
    this.clearInMemoryEnterpriseCaches()
    await this.saveConfig()
    await this.syncSpaceManagerContext(false)
    this.callbacks.onEnterpriseDisconnected?.(prevKey)
    const state = this.getAuthStateSnapshot()
    this.callbacks.onAuthStateChange(state)
    this.callbacks.onConnectorStatusChange(this.getConnectorStatusSnapshot())
    return state
  }

  public async switchTeam(teamId: string): Promise<TboatAuthState> {
    await this.ensureInitialized()
    if (this.teams.some((t) => t.id === teamId) && this.config.activeTeamId !== teamId) {
      const prevKey = this.getCurrentEnterpriseSpaceKey()
      this.sse.closeAll()
      this.notificationClient.disconnect()
      await this.runSerialized(() => this.stopDaemonUnlocked(true))
      if (this.config.token) {
        await serverFetch(
          this.config.serverUrl,
          this.config.token,
          {
            method: 'POST',
            path: '/api/v1/auth/active-team',
            body: { teamId }
          },
          teamId
        ).catch(() => undefined)
      }
      this.config.activeTeamId = teamId
      this.config.activeTeamName = this.teams.find((t) => t.id === teamId)?.name ?? null
      await this.saveConfig()
      await this.syncSpaceManagerContext(true)
      this.callbacks.onEnterpriseDisconnected?.(prevKey)
      this.callbacks.onAuthStateChange(this.getAuthStateSnapshot())
      this.notificationClient.configure({
        serverUrl: this.config.serverUrl,
        token: this.config.token,
        teamId: this.config.activeTeamId,
        reason: 'switch_team'
      })
      void this.autoConnectAndStartDaemon()
    }
    return this.getAuthStateSnapshot()
  }

  public async request<T = unknown>(
    input: TboatRequestInput,
    signal?: AbortSignal,
    isCurrent?: () => boolean
  ): Promise<TboatRequestResult<T>> {
    await this.ensureInitialized()
    if (isCurrent && !isCurrent()) throw new Error('Enterprise context changed')
    const tokenAtCall = this.config.token
    const epochAtCall = this.offlineEpoch
    const res = await serverFetch<T>(
      this.config.serverUrl,
      tokenAtCall,
      input,
      this.config.activeTeamId,
      signal
    )
    if (
      !res.ok &&
      tokenAtCall &&
      (res.status === 401 || res.status === 403) &&
      !input.path.trim().startsWith('/api/v1/auth/')
    ) {
      void this.verifySessionStillActive(res.error)
    } else if (
      isServerOutageResult(res) &&
      tokenAtCall &&
      this.config.token === tokenAtCall &&
      this.user
    ) {
      this.markOffline(res.error)
    } else if (
      res.ok &&
      tokenAtCall &&
      this.config.token === tokenAtCall &&
      this.connectionState === 'offline' &&
      epochAtCall === this.offlineEpoch
    ) {
      this.markOnline()
      this.trackBackground(this.refreshCachedServerInfo())
      if (!this.daemon || !this.daemon.getStatusSnapshot().connected) {
        this.trackBackground(this.autoConnectAndStartDaemon())
      }
    }
    return res
  }

  public async syncSkillsNow(options?: { forceFlushAgy?: boolean }): Promise<TboatSyncSkillsResult> {
    await this.ensureInitialized()
    const forceFlushAgy = options?.forceFlushAgy ?? true
    if (this.connectionState === 'offline') {
      await this.callbacks.personalStore?.syncSkillMirrors({ forceFlushAgy }).catch(() => undefined)
      return {
        ok: false,
        status: this.getConnectorStatusSnapshot(),
        summary: await this.getSyncedSkillsSummary().catch(() => null),
        error: this.offlineReason || 'Enterprise server offline'
      }
    }
    if (!this.daemon) {
      await this.callbacks.personalStore?.syncSkillMirrors({ forceFlushAgy }).catch(() => undefined)
      return {
        ok: false,
        status: this.getConnectorStatusSnapshot(),
        summary: null,
        error: tMain('enterprise.signInBeforeSync')
      }
    }
    try {
      let timer: ReturnType<typeof setTimeout> | null = null
      try {
        await Promise.race([
          this.daemon.syncSkillsNow({ forceFlushAgy }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Skill sync timed out')), this.requestTimeoutMs)
            timer.unref?.()
          })
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
      await this.callbacks.personalStore?.syncSkillMirrors({ forceFlushAgy }).catch(() => undefined)
      if (
        forceFlushAgy &&
        !this.daemon.getStatusSnapshot().hasDeferredAgySkills &&
        !this.callbacks.personalStore?.hasDeferredAgyMirror()
      ) {
        this.stopAgyIdleFlushTimer()
      }
      const summary = await this.getSyncedSkillsSummary()
      const status = this.getConnectorStatusSnapshot()
      this.callbacks.onConnectorStatusChange(status)
      return { ok: true, status, summary }
    } catch (err) {
      await this.callbacks.personalStore?.syncSkillMirrors({ forceFlushAgy }).catch(() => undefined)
      const message = err instanceof Error ? err.message : String(err)
      if (isNetworkError(err) || isOutageErrorMessage(message)) {
        this.markOffline(message)
      }
      return {
        ok: false,
        status: this.getConnectorStatusSnapshot(),
        summary: await this.getSyncedSkillsSummary().catch(() => null),
        error: message
      }
    }
  }

  public async getSyncedSkillsSummary(): Promise<TboatSyncedSkillsSummary> {
    await this.ensureInitialized()
    if (this.daemon) {
      const raw = (await this.daemon.getSyncedSkillsSummary()) as SyncedSkillsSummary & {
        docsOnly?: boolean
      }
      return enrichSyncedSkillsSummary(raw)
    }
    const enterpriseKey = this.getCurrentEnterpriseSpaceKey()
    const fallbackSkillsDir = enterpriseKey
      ? this.spaceManager.getPaths(enterpriseKey).skillsDir
      : this.spaceManager.getPaths().skillsDir
    return {
      primarySkillsDir: fallbackSkillsDir,
      totalCount: 0,
      activeCount: 0,
      mandatoryCount: 0,
      disabledCount: 0,
      docsOnly: false,
      bundleCount: 0,
      scriptSkillCount: 0,
      docsOnlyCount: 0,
      lastSyncAt: null,
      skills: []
    }
  }

  public async getSkillVersionFiles(
    skillId: string,
    version: number,
    options?: { teamId?: string; manage?: boolean }
  ): Promise<TboatRequestResult<TboatSkillVersionFilesResponse>> {
    await this.ensureInitialized()
    const cleanId = skillId.trim()
    const ver = Math.floor(version)
    if (!cleanId || !Number.isFinite(ver) || ver < 1) {
      return { ok: false, status: 400, data: null, error: 'Invalid skillId or version' }
    }
    const resolvedTeamId = options?.teamId?.trim() || this.config.activeTeamId
    const params = new URLSearchParams()
    if (resolvedTeamId) params.set('teamId', resolvedTeamId)
    if (options?.manage) params.set('manage', '1')
    const query = params.toString()
    return this.request<TboatSkillVersionFilesResponse>({
      method: 'GET',
      path: `/api/v1/skills/${encodeURIComponent(cleanId)}/versions/${encodeURIComponent(String(ver))}/files${query ? `?${query}` : ''}`
    })
  }

  public async getSkillVersionFileContent(
    skillId: string,
    version: number,
    filePath: string,
    options?: { teamId?: string; manage?: boolean }
  ): Promise<TboatRequestResult<TboatSkillVersionFileContentResponse>> {
    await this.ensureInitialized()
    const cleanId = skillId.trim()
    const ver = Math.floor(version)
    if (!cleanId || !Number.isFinite(ver) || ver < 1) {
      return { ok: false, status: 400, data: null, error: 'Invalid skillId or version' }
    }
    let encodedPath: string
    try {
      encodedPath = encodeSkillBundleFilePath(filePath)
    } catch (err) {
      return {
        ok: false,
        status: 400,
        data: null,
        error: err instanceof Error ? err.message : 'Invalid bundle file path'
      }
    }
    const resolvedTeamId = options?.teamId?.trim() || this.config.activeTeamId
    const params = new URLSearchParams()
    if (resolvedTeamId) params.set('teamId', resolvedTeamId)
    if (options?.manage) params.set('manage', '1')
    const query = params.toString()
    return this.request<TboatSkillVersionFileContentResponse>({
      method: 'GET',
      path: `/api/v1/skills/${encodeURIComponent(cleanId)}/versions/${encodeURIComponent(String(ver))}/files/${encodedPath}${query ? `?${query}` : ''}`
    })
  }

  public async getSkillDiff(
    skillId: string,
    options?: { from?: number; to?: number; teamId?: string; manage?: boolean }
  ): Promise<TboatRequestResult<TboatSkillBundleDiffResponse>> {
    await this.ensureInitialized()
    const cleanId = skillId.trim()
    if (!cleanId) {
      return { ok: false, status: 400, data: null, error: 'Invalid skillId' }
    }
    const resolvedTeamId = options?.teamId?.trim() || this.config.activeTeamId
    const params = new URLSearchParams()
    if (resolvedTeamId) params.set('teamId', resolvedTeamId)
    if (options?.from !== undefined && Number.isFinite(options.from) && options.from >= 0) {
      params.set('from', String(Math.floor(options.from)))
    }
    if (options?.to !== undefined && Number.isFinite(options.to) && options.to >= 1) {
      params.set('to', String(Math.floor(options.to)))
    }
    if (options?.manage) params.set('manage', '1')
    const query = params.toString()
    return this.request<TboatSkillBundleDiffResponse>({
      method: 'GET',
      path: `/api/v1/skills/${encodeURIComponent(cleanId)}/diff${query ? `?${query}` : ''}`
    })
  }

  public async updateConnectorWorkspaces(
    workspaces: Array<string | TboatWorkspaceEntry>
  ): Promise<TboatConnectorStatus> {
    await this.ensureInitialized()
    const normalized = normalizeWorkspaces(workspaces)
    const enriched = await this.enrichWorkspacesWithProjects(normalized)
    this.setActiveWorkspaces(enriched)
    await this.saveConfig()
    if (this.daemon) {
      await this.daemon.updateWorkspaces(this.getActiveWorkspaces()).catch(() => undefined)
    }
    const status = this.getConnectorStatusSnapshot()
    this.callbacks.onAuthStateChange(this.getAuthStateSnapshot())
    this.callbacks.onConnectorStatusChange(status)
    return status
  }

  public async addConnectorWorkspacePaths(folderPaths: string[]): Promise<string[]> {
    await this.ensureInitialized()
    const valid = folderPaths.map((p) => p.trim()).filter(Boolean)
    if (valid.length === 0) return []
    const existing = this.getActiveWorkspaces()
    const existingSet = new Set(existing.map((w) => path.resolve(w.path)))
    const added: string[] = []
    for (const raw of valid) {
      const resolved = path.resolve(raw)
      if (!existingSet.has(resolved)) {
        existingSet.add(resolved)
        added.push(resolved)
      }
    }
    if (added.length > 0) {
      await this.updateConnectorWorkspaces([...existing, ...added])
    }
    return added
  }

  public subscribeSession(sessionId: string): { ok: boolean; error?: string } {
    return this.sse.subscribe(
      sessionId,
      this.config.serverUrl,
      this.config.token,
      this.config.activeTeamId
    )
  }

  public unsubscribeSession(sessionId: string): { ok: boolean } {
    return this.sse.unsubscribe(sessionId)
  }

  public async addSessionMembers(
    sessionId: string,
    userIds: string[]
  ): Promise<{ session: Session; members: SessionMember[] }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      throw new Error(tMain('enterprise.signInRequired'))
    }
    const cleanSessionId = sessionId.trim()
    if (!cleanSessionId) {
      throw new Error(tMain('enterprise.missingSessionId'))
    }
    const cleanUserIds = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)))
    const res = await serverFetch<{
      session?: Session
      members?: SessionMember[]
      error?: string
      message?: string
    }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/sessions/${encodeURIComponent(cleanSessionId)}/members`,
        body: { userIds: cleanUserIds }
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data?.session) {
      const errCode = typeof res.data?.error === 'string' ? res.data.error : undefined
      const baseMsg = res.error || res.data?.message || `HTTP ${res.status}`
      const fullMsg = errCode && !baseMsg.includes(errCode) ? `${errCode}: ${baseMsg}` : baseMsg
      throw new Error(fullMsg)
    }
    return {
      session: res.data.session,
      members: res.data.members ?? res.data.session.members ?? []
    }
  }

  public async removeSessionMember(
    sessionId: string,
    userId: string
  ): Promise<{ session: Session; members: SessionMember[] }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      throw new Error(tMain('enterprise.signInRequired'))
    }
    const cleanSessionId = sessionId.trim()
    const cleanUserId = userId.trim()
    if (!cleanSessionId || !cleanUserId) {
      throw new Error(tMain('enterprise.missingSessionId'))
    }
    const res = await serverFetch<{
      session?: Session
      members?: SessionMember[]
      error?: string
      message?: string
    }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'DELETE',
        path: `/api/v1/sessions/${encodeURIComponent(cleanSessionId)}/members/${encodeURIComponent(cleanUserId)}`
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data?.session) {
      const errCode = typeof res.data?.error === 'string' ? res.data.error : undefined
      const baseMsg = res.error || res.data?.message || `HTTP ${res.status}`
      const fullMsg = errCode && !baseMsg.includes(errCode) ? `${errCode}: ${baseMsg}` : baseMsg
      throw new Error(fullMsg)
    }
    return {
      session: res.data.session,
      members: res.data.members ?? res.data.session.members ?? []
    }
  }

  // ─── Workspace Git Remote -> Project Auto-Resolution ─────────────────────────

  public async detectWorkspaceGitRemote(workspacePath: string): Promise<string | null> {
    const trimmed = workspacePath?.trim()
    if (!trimmed) return null
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', path.resolve(trimmed), 'remote', 'get-url', 'origin'],
        { timeout: 3000, maxBuffer: 64 * 1024 }
      )
      const normalized = normalizeGitRemote(stdout.trim())
      return normalized || null
    } catch {
      return null
    }
  }

  private getGitRepoInfoCachedSync(resolvedPath: string): GitRepoInfoSync {
    const cached = this.gitRepoInfoCache.get(resolvedPath)
    if (cached && Date.now() - cached.resolvedAt < PROJECT_RESOLVE_TTL_MS) {
      return cached.info
    }
    const info = resolveGitRepoInfoSync(resolvedPath)
    if (this.gitRepoInfoCache.size > 256) {
      this.gitRepoInfoCache.clear()
    }
    this.gitRepoInfoCache.set(resolvedPath, { info, resolvedAt: Date.now() })
    return info
  }

  public getCachedWorkspaceGitRemoteSync(workspacePath?: string | null): string | null {
    const trimmed = workspacePath?.trim()
    if (!this.config.activeTeamId || !trimmed) return null
    return this.getGitRepoInfoCachedSync(normalizeRealPathSync(trimmed)).gitRemote
  }

  public getCachedWorkspaceRepoNameSync(workspacePath?: string | null): string | null {
    const trimmed = workspacePath?.trim()
    if (!trimmed) return null
    const info = this.getGitRepoInfoCachedSync(normalizeRealPathSync(trimmed))
    if (info.repoRoot) return path.basename(info.repoRoot)
    if (info.gitRemote) {
      const leaf = info.gitRemote.split('/').filter(Boolean).at(-1)
      if (leaf) return leaf
    }
    return null
  }

  public getCachedChildGitReposSync(workspacePath?: string | null): ChildGitRepoInfoSync[] {
    const trimmed = workspacePath?.trim()
    if (!this.config.activeTeamId || !trimmed) return []
    const realPath = normalizeRealPathSync(trimmed)
    const cached = this.childGitReposCache.get(realPath)
    if (cached && Date.now() - cached.resolvedAt < PROJECT_RESOLVE_TTL_MS) {
      return cached.repos
    }
    const repos = scanChildGitReposSync(realPath)
    if (this.childGitReposCache.size > 128) {
      this.childGitReposCache.clear()
    }
    this.childGitReposCache.set(realPath, { repos, resolvedAt: Date.now() })
    return repos
  }

  public rememberResolvedProjects(
    resolvedProjects: Array<{ id: string; gitRemote?: string | null }>
  ): void {
    const teamId = this.config.activeTeamId
    if (!teamId || !Array.isArray(resolvedProjects)) return
    for (const proj of resolvedProjects) {
      if (!proj?.id || !proj.gitRemote) continue
      const remote = normalizeGitRemote(proj.gitRemote)
      if (remote) {
        this.projectByRemoteCache.set(`${teamId}:${remote}`, proj.id)
      }
    }
  }

  public getCachedWorkspaceProjectIdSync(workspacePath?: string | null): string | null {
    const teamId = this.config.activeTeamId
    const trimmed = workspacePath?.trim()
    if (!teamId || !trimmed) return null
    const resolved = path.resolve(trimmed)
    const realResolved = normalizeRealPathSync(resolved)

    // 1. Direct path hit in resolution cache or activeWorkspaces
    const direct =
      this.projectResolutionCache.get(`${teamId}:${resolved}`) ??
      this.projectResolutionCache.get(`${teamId}:${realResolved}`)
    if (direct?.project?.id) return direct.project.id

    const activeWorkspaces = this.getActiveWorkspaces()
    for (const ws of activeWorkspaces) {
      if (!ws.projectId) continue
      const wsReal = normalizeRealPathSync(ws.path)
      if (
        path.resolve(ws.path) === resolved ||
        wsReal === realResolved ||
        realResolved.startsWith(`${wsReal}${path.sep}`)
      ) {
        return ws.projectId
      }
    }

    // 2. Linked git worktree (e.g. ~/.tboat/worktrees/<project>/<req>) or nested repo lookup
    const repoInfo = this.getGitRepoInfoCachedSync(realResolved)
    if (repoInfo.repoRoot) {
      const rootCached = this.projectResolutionCache.get(`${teamId}:${repoInfo.repoRoot}`)
      if (rootCached?.project?.id) return rootCached.project.id
      for (const [cacheKey, entry] of this.projectResolutionCache.entries()) {
        if (!cacheKey.startsWith(`${teamId}:`) || !entry.project?.id) continue
        const cachedPath = cacheKey.slice(teamId.length + 1)
        if (normalizeRealPathSync(cachedPath) === repoInfo.repoRoot) {
          return entry.project.id
        }
      }
      for (const ws of activeWorkspaces) {
        if (ws.projectId && normalizeRealPathSync(ws.path) === repoInfo.repoRoot) {
          return ws.projectId
        }
      }
    }

    if (repoInfo.gitRemote) {
      const byRemote = this.projectByRemoteCache.get(`${teamId}:${repoInfo.gitRemote}`)
      if (byRemote) return byRemote
      for (const [cacheKey, entry] of this.projectResolutionCache.entries()) {
        if (
          cacheKey.startsWith(`${teamId}:`) &&
          entry.project?.id &&
          entry.normalizedGitRemote === repoInfo.gitRemote
        ) {
          this.projectByRemoteCache.set(`${teamId}:${repoInfo.gitRemote}`, entry.project.id)
          return entry.project.id
        }
      }
      for (const ws of activeWorkspaces) {
        if (ws.projectId && ws.gitRemote && normalizeGitRemote(ws.gitRemote) === repoInfo.gitRemote) {
          this.projectByRemoteCache.set(`${teamId}:${repoInfo.gitRemote}`, ws.projectId)
          return ws.projectId
        }
      }
    }

    return null
  }

  public async resolveWorkspaceProject(
    workspacePath: string,
    options?: { forceRefresh?: boolean; registerIfMissing?: boolean; isCurrent?: () => boolean }
  ): Promise<TboatResolveProjectResult> {
    await this.ensureInitialized()
    const trimmed = workspacePath?.trim()
    if (!trimmed) {
      return { ok: false, project: null, normalizedGitRemote: '', created: false, error: 'Missing workspacePath' }
    }
    const resolvedPath = path.resolve(trimmed)
    const teamId = this.config.activeTeamId
    if (!this.config.token || !teamId) {
      const normalizedGitRemote = (await this.detectWorkspaceGitRemote(resolvedPath)) ?? ''
      return {
        ok: false,
        project: null,
        normalizedGitRemote,
        created: false,
        error: tMain('enterprise.signInRequired')
      }
    }

    const cacheKey = `${teamId}:${resolvedPath}`
    const cached = this.projectResolutionCache.get(cacheKey)
    if (
      !options?.forceRefresh &&
      cached &&
      Date.now() - cached.resolvedAt < PROJECT_RESOLVE_TTL_MS
    ) {
      return {
        ok: true,
        project: cached.project,
        normalizedGitRemote: cached.normalizedGitRemote,
        created: false
      }
    }

    const normalizedGitRemote = await this.detectWorkspaceGitRemote(resolvedPath)
    if (options?.isCurrent && !options.isCurrent()) throw new Error('Project context changed')
    if (!normalizedGitRemote) {
      this.projectResolutionCache.set(cacheKey, {
        project: null,
        normalizedGitRemote: '',
        resolvedAt: Date.now()
      })
      return { ok: true, project: null, normalizedGitRemote: '', created: false }
    }

    const workspaceName = this.getCachedWorkspaceRepoNameSync(resolvedPath) || undefined
    const res = await serverFetch<{
      project: TboatEnterpriseProject | null
      normalizedGitRemote: string
      created?: boolean
    }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/teams/${encodeURIComponent(teamId)}/projects/resolve`,
        body: {
          gitRemote: normalizedGitRemote,
          ...(workspaceName ? { workspaceName } : {}),
          autoCreate: options?.registerIfMissing === true
        }
      },
      teamId,
      undefined,
      this.requestTimeoutMs
    )

    if (!res.ok || !res.data) {
      if (isServerOutageResult(res)) {
        this.markOffline(res.error)
      }
      return {
        ok: false,
        project: cached?.project ?? null,
        normalizedGitRemote,
        created: false,
        error: res.error || 'Failed to resolve enterprise project'
      }
    }

    const project = res.data.project ?? null
    const finalRemote = res.data.normalizedGitRemote || normalizedGitRemote
    const cacheEntry: CachedProjectResolution = {
      project,
      normalizedGitRemote: finalRemote,
      resolvedAt: Date.now()
    }
    this.projectResolutionCache.set(cacheKey, cacheEntry)
    const realPath = normalizeRealPathSync(resolvedPath)
    if (realPath !== resolvedPath) {
      this.projectResolutionCache.set(`${teamId}:${realPath}`, cacheEntry)
    }
    if (project?.id && finalRemote) {
      this.projectByRemoteCache.set(`${teamId}:${finalRemote}`, project.id)
    }

    return {
      ok: true,
      project,
      normalizedGitRemote: res.data.normalizedGitRemote || normalizedGitRemote,
      created: Boolean(res.data.created)
    }
  }

  private async enrichWorkspacesWithProjects(
    workspaces: TboatWorkspaceEntry[]
  ): Promise<TboatWorkspaceEntry[]> {
    const out: TboatWorkspaceEntry[] = []
    for (const ws of workspaces) {
      let gitRemote = ws.gitRemote ?? null
      let projectId = ws.projectId ?? null
      if (!gitRemote) {
        gitRemote = await this.detectWorkspaceGitRemote(ws.path)
      }
      const role = this.getActiveRole()
      const canAutoRegister = Boolean(role && hasMinimumRole(role, 'member'))
      if (gitRemote && !projectId && this.config.token && this.config.activeTeamId) {
        const resolved = await this.resolveWorkspaceProject(ws.path, {
          registerIfMissing: canAutoRegister
        }).catch(() => null)
        if (resolved?.ok && resolved.project) {
          projectId = resolved.project.id
        }
      }
      out.push({
        ...ws,
        gitRemote,
        projectId
      })
    }
    return out
  }

  // ─── Memory index and capture history ────────────────────────────────

  private ownsMemoryIndex(spaceKey: string | null): boolean {
    return !!spaceKey && !!this.config.token && !!this.user &&
      spaceKey === this.memorySpaceKey && spaceKey === this.getCurrentEnterpriseSpaceKey() &&
      this.memoryIndexCache.teamId === this.config.activeTeamId &&
      this.spaceManager.isCurrentEnterpriseSpace(spaceKey)
  }

  public getKnowledgeEntries(spaceKey: string): TboatMemoryIndexEntry[] {
    if (!this.ownsMemoryIndex(spaceKey)) return []
    const entries = Object.values(this.memoryIndexCache.entriesById)
    if (!this.memoryIndexAuthorized && entries.length === 0) return []
    return entries.map(entry => ({ ...entry }))
  }

  /**
   * One-time automatic migration: exports any legacy server `scope='private'` memories
   * via `POST /api/v1/memories/export-private`, stores them strictly locally under
   * `<userData>/personal/`, and records completion so it runs at most once per account.
   */
  public async migrateLegacyServerPrivateMemories(): Promise<{
    migrated: boolean
    importedCount: number
    importedSkillCount?: number
  }> {
    const store = this.callbacks.personalStore
    if (!store || !this.config.token || !this.user || !this.config.activeTeamId) {
      return { migrated: false, importedCount: 0, importedSkillCount: 0 }
    }
    const accountKey = createHash('sha256')
      .update(
        JSON.stringify([
          getServerStorageKey(this.config.serverUrl),
          this.config.activeTeamId,
          this.user.id
        ])
      )
      .digest('hex')
      .slice(0, 24)
    if (await store.isLegacyServerPrivateMigrated(accountKey)) {
      return { migrated: false, importedCount: 0, importedSkillCount: 0 }
    }
    const res = await serverFetch<{
      memories?: Array<{
        id?: string
        title: string
        content: string
        tags?: string[]
        createdAt?: string
        updatedAt?: string
      }>
      items?: Array<{
        id?: string
        title: string
        content: string
        tags?: string[]
        createdAt?: string
        updatedAt?: string
      }>
      skills?: Array<{
        slug?: string
        name?: string
        description?: string
        content?: string | null
        draftContent?: string | null
        latestContent?: string | null
      }>
    }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: '/api/v1/memories/export-private',
        body: { teamId: this.config.activeTeamId, purge: false }
      },
      this.config.activeTeamId
    )
    if (!res.ok) {
      return { migrated: false, importedCount: 0, importedSkillCount: 0 }
    }
    const rows = Array.isArray(res.data?.memories)
      ? res.data!.memories
      : Array.isArray(res.data?.items)
        ? res.data!.items
        : []
    const skillRows = Array.isArray(res.data?.skills) ? res.data!.skills : []
    const importedCount = await store.importLegacyPrivateMemories(rows)
    let importedSkillCount = 0
    if (skillRows.length > 0) {
      const existingSlugs = new Set((await store.listSkills()).map((s) => s.slug.toLowerCase()))
      for (const s of skillRows) {
        const slug = typeof s.slug === 'string' ? s.slug.trim() : ''
        const rawSkillContent =
          (typeof s.content === 'string' && s.content.trim()) ||
          (typeof s.draftContent === 'string' && s.draftContent.trim()) ||
          (typeof s.latestContent === 'string' && s.latestContent.trim()) ||
          ''
        if (!slug || !rawSkillContent || existingSlugs.has(slug.toLowerCase())) continue
        try {
          await store.upsertSkill({
            slug,
            name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : slug,
            description: typeof s.description === 'string' ? s.description.trim() : '',
            content: rawSkillContent
          })
          existingSlugs.add(slug.toLowerCase())
          importedSkillCount += 1
        } catch {
          // Best effort per legacy skill row
        }
      }
    }
    if (rows.length > 0 || skillRows.length > 0) {
      let purgeRes: { ok: boolean } | null = null
      try {
        purgeRes = await serverFetch(
          this.config.serverUrl,
          this.config.token,
          {
            method: 'POST',
            path: '/api/v1/memories/export-private',
            body: { teamId: this.config.activeTeamId, purge: true }
          },
          this.config.activeTeamId
        )
      } catch {
        purgeRes = null
      }
      // ONLY mark migrated when server purge actually succeeded so failed purges retry on next sign-in!
      if (!purgeRes?.ok) {
        return { migrated: false, importedCount, importedSkillCount }
      }
    }
    await store.markLegacyServerPrivateMigrated(accountKey, importedCount + importedSkillCount)
    return { migrated: true, importedCount, importedSkillCount }
  }

  private detachKnowledge(): void {
    const previous = this.memorySpaceKey
    this.memoryIndexAuthorized = false
    this.appliedMemoryIndexHash = null
    this.memorySpaceKey = null
    this.memoryDirectory = null
    this.memorySync = null
    this.memoryIndexCache = emptyMemoryIndex(null)
    this.recentAutoMemories = []
    if (previous) this.callbacks.onKnowledgeDetached?.(previous)
  }

  private async switchMemoryAccount(): Promise<boolean> {
    const { serverUrl, activeTeamId, token } = this.config
    const key = token && activeTeamId && this.user
      ? createHash('sha256')
          .update(JSON.stringify([getServerStorageKey(serverUrl), activeTeamId, this.user.id]))
          .digest('hex')
      : null
    const directory = key ? path.join(this.userDataPath, 'memories', key) : null
    if (directory === this.memoryDirectory) return false
    this.detachKnowledge()
    if (!directory) return false
    this.memoryDirectory = directory
    this.memorySpaceKey = this.getCurrentEnterpriseSpaceKey()
    this.memoryIndexCache = emptyMemoryIndex(activeTeamId)
    const cache = this.memoryIndexCache
    await Promise.all([this.loadMemoryIndexCache(directory, cache), this.loadAutoMemoryAudit(directory)])
    return cache === this.memoryIndexCache
  }

  private async loadMemoryIndexCache(directory: string, cache: PersistedMemoryIndexCache): Promise<void> {
    try {
      const raw = await readFile(path.join(directory, 'memory-index.json'), 'utf8')
      if (directory !== this.memoryDirectory || cache !== this.memoryIndexCache) return
      const parsed = JSON.parse(raw) as Partial<PersistedMemoryIndexCache> | null
      if (!parsed || parsed.teamId !== cache.teamId) return
      Object.assign(cache, {
        indexHash: typeof parsed.indexHash === 'string' ? parsed.indexHash : null,
        nextCursor: typeof parsed.nextCursor === 'string' ? parsed.nextCursor : null,
        lastSyncAt: typeof parsed.lastSyncAt === 'string' ? parsed.lastSyncAt : null,
        entriesById:
          parsed.entriesById && typeof parsed.entriesById === 'object'
            ? (parsed.entriesById as Record<string, TboatMemoryIndexEntry>)
            : {},
        sessionStartTopK: Array.isArray(parsed.sessionStartTopK) ? parsed.sessionStartTopK : []
      })
    } catch {
      // Fresh cache
    }
  }

  private async saveMemoryIndexCache(): Promise<boolean> {
    const directory = this.memoryDirectory
    if (!directory) return false
    const cache = this.memoryIndexCache
    const file = path.join(directory, 'memory-index.json')
    const data = JSON.stringify(cache)
    try {
      await mkdir(directory, { recursive: true })
      const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
      await writeFile(tmp, data, { mode: 0o600 })
      if (cache !== this.memoryIndexCache || directory !== this.memoryDirectory) {
        await rm(tmp, { force: true })
        return false
      }
      await rename(tmp, file)
      return true
    } catch {
      // The in-memory index is usable, but no installation can be acknowledged.
      return false
    }
  }

  private async loadAutoMemoryAudit(directory: string): Promise<void> {
    try {
      const raw = await readFile(path.join(directory, 'auto-memories-audit.json'), 'utf8')
      if (directory !== this.memoryDirectory) return
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) {
        this.recentAutoMemories = (parsed as TboatAutoMemoryAuditEntry[]).slice(
          0,
          MAX_AUTO_MEMORY_AUDIT_ENTRIES
        )
      }
    } catch {
      // Fresh audit feed
    }
  }

  private async saveAutoMemoryAudit(): Promise<void> {
    const directory = this.memoryDirectory
    if (!directory) return
    const file = path.join(directory, 'auto-memories-audit.json')
    const data = JSON.stringify(this.recentAutoMemories)
    try {
      await mkdir(directory, { recursive: true })
      const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
      await writeFile(tmp, data, { mode: 0o600 })
      await rename(tmp, file)
    } catch {
      // Non-fatal
    }
  }

  private stopMemorySubsystems(): void {
    if (this.memorySyncTimer) {
      clearInterval(this.memorySyncTimer)
      this.memorySyncTimer = null
    }
  }

  private startMemorySubsystems(workspaces: TboatWorkspaceEntry[]): void {
    this.stopMemorySubsystems()
    if (!this.config.token || !this.config.activeTeamId) return

    // Resolve bound workspace projects in background (non-blocking)
    void this.enrichWorkspacesWithProjects(workspaces)
      .then((enriched) => {
        this.setActiveWorkspaces(enriched)
        return this.saveConfig()
      })
      .catch(() => undefined)

    // Initial compact memory index sync
    void this.syncMemoriesNow().catch(() => undefined)

    // Periodic memory index refresh
    this.memorySyncTimer = setInterval(() => {
      if (!this.config.token || !this.config.activeTeamId) return
      void this.syncMemoriesNow().catch(() => undefined)
    }, MEMORY_INDEX_SYNC_INTERVAL_MS)
    this.memorySyncTimer.unref?.()
  }

  /** Local index for browsing. It is never used as authorization for task recall. */
  public getSessionStartMemoriesSync(options: {
    workspacePath?: string | null
    projectId?: string | null
    departmentId?: string | null
    includePrivate?: boolean
    limit?: number
  }): TboatMemoryIndexEntry[] {
    if (!this.config.token || !this.config.activeTeamId || this.memoryIndexCache.teamId !== this.config.activeTeamId) return []
    if (this.memorySpaceKey && !this.ownsMemoryIndex(this.memorySpaceKey)) return []

    const includePrivate = options.includePrivate ?? true
    const limit = Math.max(1, Math.min(20, options.limit ?? 10))
    const resolvedProjectId =
      options.projectId?.trim() ||
      this.getCachedWorkspaceProjectIdSync(options.workspacePath) ||
      null
    const targetDepartmentId = options.departmentId?.trim() || null

    const allEntries = Object.values(this.memoryIndexCache.entriesById)
    const sourcePool =
      allEntries.length > 0 ? allEntries : this.memoryIndexCache.sessionStartTopK

    const now = Date.now()
    const eligible = sourcePool.filter((entry) => {
      if (entry.status !== 'active') return false
      if (entry.sourceType === 'requirement_handoff') return false
      if (entry.validFrom) {
        const fromMs = Date.parse(entry.validFrom)
        if (Number.isFinite(fromMs) && fromMs > now) return false
      }
      if (entry.validUntil) {
        const untilMs = Date.parse(entry.validUntil)
        if (Number.isFinite(untilMs) && untilMs <= now) return false
      }
      if (!includePrivate && (entry.scope === 'private' || entry.scope === 'department' || entry.audienceSessionId)) {
        return false
      }
      if (entry.scope === 'project') {
        if (!resolvedProjectId) return false
        return entry.projectId === resolvedProjectId
      }
      if (entry.scope === 'department' && targetDepartmentId) {
        return entry.departmentId === targetDepartmentId
      }
      return true
    })

    const scored = eligible
      .map((entry) => {
        const scopeWeight = MEMORY_SCOPE_WEIGHTS[entry.scope] ?? 1.0
        const confidence = Number.isFinite(entry.confidence) ? entry.confidence : 0.5
        const corrobBoost = 1 + Math.min(0.15, Math.max(0, (entry.corroborationCount || 1) - 1) * 0.05)
        return {
          entry,
          rank: scopeWeight * (0.5 + confidence) * corrobBoost
        }
      })
      .sort((a, b) => {
        if (b.rank !== a.rank) return b.rank - a.rank
        return b.entry.updatedAt.localeCompare(a.entry.updatedAt)
      })

    return scored.slice(0, limit).map((s) => ({ ...s.entry }))
  }

  public async syncMemoriesNow(projectId?: string | null, afterCurrent = false): Promise<MemorySyncResult> {
    await this.ensureInitialized()
    const cache = this.memoryIndexCache
    const spaceKey = this.memorySpaceKey
    const { token, activeTeamId: teamId } = this.config
    const project = projectId?.trim() || null
    const current = () => token === this.config.token && teamId === this.config.activeTeamId &&
      cache === this.memoryIndexCache && cache.teamId === teamId &&
      (!spaceKey || this.ownsMemoryIndex(spaceKey))
    const expired = { ok: false, count: 0, lastSyncAt: null, error: tMain('enterprise.signInRequired') }
    if (!token || !teamId || !current()) return expired

    // All queries update the same employee index. A push during a request needs
    // one newer snapshot; ordinary duplicate reads can share the current one.
    while (this.memorySync) {
      const pending = this.memorySync
      if (!afterCurrent && pending.projectId === project) return pending.work
      await pending.work.catch(() => undefined)
      if (!current()) return expired
      afterCurrent = false
    }
    const work = this.pullMemoryIndex(teamId, spaceKey, project, cache, current)
    this.memorySync = { projectId: project, work }
    try {
      return await work
    } finally {
      if (this.memorySync?.work === work) this.memorySync = null
    }
  }

  private async pullMemoryIndex(
    teamId: string,
    spaceKey: string | null,
    projectId: string | null,
    cache: PersistedMemoryIndexCache,
    current: () => boolean
  ): Promise<MemorySyncResult> {
    const isProjectFiltered = !!projectId
    const params = new URLSearchParams()
    params.set('teamId', teamId)
    if (!isProjectFiltered && cache.nextCursor) params.set('since', cache.nextCursor)
    if (projectId) params.set('projectId', projectId)
    params.set('includePrivate', 'true')
    params.set('topK', '12')
    params.set('limit', '200')

    type Page = {
      teamId: string
      serverTime: string
      nextCursor: string
      indexHash: string
      entries: TboatMemoryIndexEntry[]
      visibleIds?: string[]
      deletedIds?: string[]
      sessionStartTopK?: TboatMemoryIndexEntry[]
      hasMore?: boolean
    }
    const { serverUrl, token } = this.config
    const entries: TboatMemoryIndexEntry[] = []
    let first: Page | undefined
    for (;;) {
      if (entries.length) params.set('offset', String(entries.length))
      const res: TboatRequestResult<Page> = await serverFetch<Page>(
        serverUrl, token,
        { method: 'GET', path: `/api/v1/memories/sync?${params.toString()}` },
        teamId,
        undefined,
        this.requestTimeoutMs
      )
      const page: Page | null = res.data
      if (!current()) return { ok: false, count: 0, lastSyncAt: null, error: tMain('enterprise.signInRequired') }
      if (!res.ok || !page || page.teamId !== teamId || (page.hasMore && !page.entries.length)) {
        if (res.status === 401 || res.status === 403) {
          this.memoryIndexAuthorized = false
          this.appliedMemoryIndexHash = null
          Object.assign(cache, emptyMemoryIndex(teamId))
          if (spaceKey) this.callbacks.onKnowledgeDetached?.(spaceKey)
          await this.saveMemoryIndexCache()
        } else if (isServerOutageResult(res)) {
          this.markOffline(res.error)
        }
        return {
          ok: false,
          count: Object.keys(cache.entriesById).length,
          lastSyncAt: cache.lastSyncAt,
          error: res.error || 'Failed to sync memory index'
        }
      }
      if (first && first.indexHash !== page.indexHash) {
        return { ok: false, count: Object.keys(cache.entriesById).length, lastSyncAt: cache.lastSyncAt,
          error: 'Memory index changed during pagination' }
      }
      first ??= page
      entries.push(...page.entries)
      if (!page.hasMore) break
    }

    let changed = !this.memoryIndexAuthorized
    const visible = first.visibleIds ? new Set(first.visibleIds) : null
    if (visible) {
      for (const [id, entry] of Object.entries(cache.entriesById)) {
        if (isProjectFiltered && entry.scope === 'project' && entry.projectId !== projectId) continue
        if (!visible.has(id)) {
          delete cache.entriesById[id]
          changed = true
        }
      }
    }
    for (const id of first.deletedIds ?? []) {
      if (cache.entriesById[id]) changed = true
      delete cache.entriesById[id]
    }
    for (const entry of entries) {
      if (visible && !visible.has(entry.id)) continue
      const normalized = { ...entry, scope: normalizeMemoryScope(entry.scope, 'company') }
      const previous = cache.entriesById[entry.id]
      if (!previous || previous.updatedAt !== entry.updatedAt || previous.version !== entry.version ||
          previous.status !== entry.status || previous.summary !== entry.summary ||
          previous.shortSummary !== entry.shortSummary) changed = true
      cache.entriesById[entry.id] = normalized
    }
    // Commit the first page's watermark only after all pages have been applied.
    // Project-only syncs must not advance the cursor for other projects.
    if (!isProjectFiltered) {
      this.memoryIndexAuthorized = true
      cache.indexHash = first.indexHash
      cache.nextCursor = first.nextCursor
      cache.lastSyncAt = first.serverTime
      cache.sessionStartTopK = (first.sessionStartTopK ?? []).filter(entry => !visible || visible.has(entry.id))
      for (const entry of cache.sessionStartTopK) {
        const previous = cache.entriesById[entry.id]
        // A new serializer may deliver a complete edition for an unchanged
        // version. A newer page must still win over the first page's snapshot.
        if (!previous || (previous.version === entry.version && previous.updatedAt === entry.updatedAt &&
          (previous.summary !== entry.summary || previous.shortSummary !== entry.shortSummary))) {
          cache.entriesById[entry.id] = entry
          changed = true
        }
      }
    } else {
      cache.sessionStartTopK = cache.sessionStartTopK.filter(({ id }) => !!cache.entriesById[id])
    }

    const persisted = await this.saveMemoryIndexCache()
    if (!current()) return { ok: false, count: 0, lastSyncAt: null, error: tMain('enterprise.signInRequired') }
    // A single-project response also contains the full index digest. Only a
    // complete, authorized and persisted employee index can acknowledge it.
    if (!isProjectFiltered) {
      this.appliedMemoryIndexHash = persisted && visible && first.visibleIds?.every(id => !!cache.entriesById[id])
        ? first.indexHash : null
    }
    if (changed && spaceKey && this.memoryIndexAuthorized) this.callbacks.onMemoryIndexChanged?.(spaceKey)
    this.callbacks.onConnectorStatusChange(this.getConnectorStatusSnapshot())

    return {
      ok: true,
      count: Object.keys(this.memoryIndexCache.entriesById).length,
      lastSyncAt: this.memoryIndexCache.lastSyncAt
    }
  }

  // ─── Departments & Enterprise Projects ───────────────────────────────────────

  public async getKnowledgeCatalog(signal?: AbortSignal): Promise<KnowledgeCatalog> {
    await this.ensureInitialized()
    const { activeTeamId: teamId, token, serverUrl } = this.config
    if (!token || !teamId) throw new Error(tMain('enterprise.signInRequired'))
    const res = await serverFetch<KnowledgeCatalog>(serverUrl, token,
      { method: 'GET', path: '/api/v1/knowledge/catalog?teamId=' + encodeURIComponent(teamId) }, teamId, signal)
    if (!res.ok || !res.data || token !== this.config.token || teamId !== this.config.activeTeamId) {
      throw new Error(res.error || tMain('enterprise.signInRequired'))
    }
    return res.data
  }

  public async listDepartments(): Promise<{
    ok: boolean
    departments: TboatDepartment[]
    error?: string
  }> {
    await this.ensureInitialized()
    const teamId = this.config.activeTeamId
    if (!this.config.token || !teamId) {
      return { ok: false, departments: [], error: tMain('enterprise.signInRequired') }
    }
    const res = await serverFetch<{ departments: TboatDepartment[] }>(
      this.config.serverUrl,
      this.config.token,
      { method: 'GET', path: `/api/v1/teams/${encodeURIComponent(teamId)}/departments` },
      teamId
    )
    if (!res.ok) return { ok: false, departments: [], error: res.error }
    return { ok: true, departments: res.data?.departments ?? [] }
  }

  public async listProjects(): Promise<{
    ok: boolean
    projects: TboatEnterpriseProject[]
    error?: string
  }> {
    await this.ensureInitialized()
    const teamId = this.config.activeTeamId
    if (!this.config.token || !teamId) {
      return { ok: false, projects: [], error: tMain('enterprise.signInRequired') }
    }
    const res = await serverFetch<{ projects: TboatEnterpriseProject[] }>(
      this.config.serverUrl,
      this.config.token,
      { method: 'GET', path: `/api/v1/teams/${encodeURIComponent(teamId)}/projects` },
      teamId
    )
    if (!res.ok) return { ok: false, projects: [], error: res.error }
    return { ok: true, projects: res.data?.projects ?? [] }
  }

  // ─── Personal notes and shared memories ──────────────────────────────────────

  public async listMemories(
    filter: TboatMemoryListFilter = {}
  ): Promise<{ ok: boolean; memories: TboatMemoryItem[]; error?: string }> {
    await this.ensureInitialized()
    const teamId = this.config.activeTeamId
    if (!this.config.token || !teamId) {
      return { ok: false, memories: [], error: tMain('enterprise.signInRequired') }
    }
    const params = new URLSearchParams()
    params.set('teamId', teamId)
    if (filter.scope && filter.scope !== 'all') params.set('scope', filter.scope)
    if (filter.sharedOnly) params.set('sharedOnly', 'true')
    if (filter.projectId) params.set('projectId', filter.projectId)
    if (filter.departmentId) params.set('departmentId', filter.departmentId)
    if (filter.domain) params.set('domain', filter.domain)
    if (filter.category) params.set('category', filter.category)
    if (filter.status) params.set('status', filter.status)
    if (filter.sourceType) params.set('sourceType', filter.sourceType)
    if (typeof filter.includeStale === 'boolean') {
      params.set('includeStale', String(filter.includeStale))
    }
    if (typeof filter.limit === 'number') params.set('limit', String(filter.limit))
    if (typeof filter.offset === 'number') params.set('offset', String(filter.offset))

    const res = await serverFetch<{ memories: TboatMemoryItem[] }>(
      this.config.serverUrl,
      this.config.token,
      { method: 'GET', path: `/api/v1/memories?${params.toString()}` },
      teamId
    )
    if (!res.ok) return { ok: false, memories: [], error: res.error }
    const memories = (res.data?.memories ?? []).map((m) => ({
      ...m,
      scope: normalizeMemoryScope(m.scope, 'company')
    }))
    return { ok: true, memories }
  }

  public async searchMemories(
    input: TboatMemorySearchInput
  ): Promise<{ ok: boolean; result?: TboatMemorySearchResult; error?: string }> {
    await this.ensureInitialized()
    const teamId = this.config.activeTeamId
    if (!this.config.token || !teamId) {
      return { ok: false, error: tMain('enterprise.signInRequired') }
    }
    const params = new URLSearchParams()
    params.set('q', input.q)
    params.set('teamId', teamId)
    if (input.scope) params.set('scope', input.scope)
    if (input.sharedOnly) params.set('sharedOnly', 'true')
    if (input.projectId) params.set('projectId', input.projectId)
    if (input.gitRemote) params.set('gitRemote', input.gitRemote)
    if (input.departmentId) params.set('departmentId', input.departmentId)
    if (input.domain) params.set('domain', input.domain)
    if (input.asOf) params.set('asOf', input.asOf)
    if (input.category) params.set('category', input.category)
    if (input.sourceType) params.set('sourceType', input.sourceType)
    if (typeof input.includeStale === 'boolean') {
      params.set('includeStale', String(input.includeStale))
    }
    if (typeof input.limit === 'number') params.set('limit', String(input.limit))

    const res = await serverFetch<TboatMemorySearchResult>(
      this.config.serverUrl,
      this.config.token,
      { method: 'GET', path: `/api/v1/memories/search?${params.toString()}` },
      teamId
    )
    if (!res.ok || !res.data) return { ok: false, error: res.error }
    return {
      ok: true,
      result: {
        ...res.data,
        hits: (res.data.hits ?? []).map((h) => ({
          ...h,
          memory: {
            ...h.memory,
            scope: normalizeMemoryScope(h.memory.scope, 'company')
          }
        }))
      }
    }
  }

  public async upsertMemory(input: TboatUpsertMemoryInput): Promise<TboatUpsertMemoryResult> {
    await this.ensureInitialized()
    const teamId = this.config.activeTeamId
    if (!this.config.token || !teamId) {
      return { ok: false, error: tMain('enterprise.signInRequired') }
    }
    const statusSnap = this.getConnectorStatusSnapshot()
    const res = await serverFetch<{
      evidenceId?: string | null
      action: TboatUpsertMemoryResult['action']
      memory: TboatMemoryItem | null
      matchedMemoryId?: string | null
      similarity?: number | null
      promotedMemoryIds?: string[]
      reason?: string | null
    }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/memories/upsert?teamId=${encodeURIComponent(teamId)}`,
        body: {
          ...input,
          sourceNodeId: statusSnap.nodeId || undefined
        }
      },
      teamId
    )

    if (!res.ok || !res.data) {
      return { ok: false, error: res.error || 'Failed to upsert memory' }
    }

    if (res.data.memory) {
      void this.syncMemoriesNow().catch(() => undefined)
    }

    return {
      ok: true,
      action: res.data.action,
      evidenceId: res.data.evidenceId ?? null,
      memory: res.data.memory
        ? { ...res.data.memory, scope: normalizeMemoryScope(res.data.memory.scope, 'company') }
        : null,
      matchedMemoryId: res.data.matchedMemoryId ?? null,
      similarity: res.data.similarity ?? null,
      promotedMemoryIds: res.data.promotedMemoryIds ?? [],
      reason: res.data.reason ?? null
    }
  }

  public async getMemory(id: string): Promise<{ ok: boolean; memory?: TboatMemoryItem; error?: string }> {
    await this.ensureInitialized()
    if (!this.config.token) return { ok: false, error: tMain('enterprise.signInRequired') }
    const res = await serverFetch<{ memory: TboatMemoryItem }>(
      this.config.serverUrl,
      this.config.token,
      { method: 'GET', path: `/api/v1/memories/${encodeURIComponent(id)}` },
      this.config.activeTeamId
    )
    return res.ok ? { ok: true, memory: res.data?.memory } : { ok: false, error: res.error }
  }

  public async updateMemory(
    id: string,
    patch: MemoryClassification & {
      expectedVersion?: number
      title?: string
      summary?: string
      content?: string
      tags?: string[]
      relatedPaths?: string[]
      scope?: TboatMemoryScope
      projectId?: string | null
      departmentId?: string | null
      category?: TboatMemoryCategory
      status?: TboatMemoryStatus
      locked?: boolean
      clearConflict?: boolean
      changeReason?: string
    }
  ): Promise<{ ok: boolean; memory?: TboatMemoryItem; error?: string }> {
    await this.ensureInitialized()
    if (!this.config.token) return { ok: false, error: tMain('enterprise.signInRequired') }
    const res = await serverFetch<{ memory: TboatMemoryItem }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'PATCH',
        path: `/api/v1/memories/${encodeURIComponent(id)}`,
        body: patch
      },
      this.config.activeTeamId
    )
    if (!res.ok) return { ok: false, error: res.error }
    void this.syncMemoriesNow().catch(() => undefined)
    return {
      ok: true,
      memory: res.data?.memory
        ? { ...res.data.memory, scope: normalizeMemoryScope(res.data.memory.scope, 'company') }
        : undefined
    }
  }

  public async verifyMemory(
    id: string,
    input: { status?: 'active' | 'stale' | 'archived'; confidenceDelta?: number; reason?: string } = {}
  ): Promise<{ ok: boolean; memory?: TboatMemoryItem; error?: string }> {
    await this.ensureInitialized()
    if (!this.config.token) return { ok: false, error: tMain('enterprise.signInRequired') }
    const res = await serverFetch<{ memory: TboatMemoryItem }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/memories/${encodeURIComponent(id)}/verify`,
        body: input
      },
      this.config.activeTeamId
    )
    if (!res.ok) return { ok: false, error: res.error }
    void this.syncMemoriesNow().catch(() => undefined)
    return {
      ok: true,
      memory: res.data?.memory
        ? { ...res.data.memory, scope: normalizeMemoryScope(res.data.memory.scope, 'company') }
        : undefined
    }
  }

  public async rollbackMemory(
    id: string,
    input: { targetVersion?: number; reason?: string } = {}
  ): Promise<{ ok: boolean; memory?: TboatMemoryItem; error?: string }> {
    await this.ensureInitialized()
    if (!this.config.token) return { ok: false, error: tMain('enterprise.signInRequired') }
    const res = await serverFetch<{ memory: TboatMemoryItem }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/memories/${encodeURIComponent(id)}/rollback`,
        body: input
      },
      this.config.activeTeamId
    )
    if (!res.ok) return { ok: false, error: res.error }
    void this.syncMemoriesNow().catch(() => undefined)
    return {
      ok: true,
      memory: res.data?.memory
        ? { ...res.data.memory, scope: normalizeMemoryScope(res.data.memory.scope, 'company') }
        : undefined
    }
  }

  public async withdrawTeamSkillDraft(
    skillId: string,
    version: number
  ): Promise<{ ok: boolean; withdrawn?: boolean; error?: string }> {
    await this.ensureInitialized()
    if (!this.config.token) return { ok: false, error: tMain('enterprise.signInRequired') }
    const normalizedId = typeof skillId === 'string' ? skillId.trim() : ''
    const normalizedVersion = Number.isFinite(version) ? Math.floor(version) : 0
    if (!normalizedId || normalizedVersion < 1) {
      return { ok: false, error: 'Invalid skillId or draft version' }
    }
    const res = await serverFetch<{ ok?: boolean; withdrawn?: boolean }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/skills/${encodeURIComponent(normalizedId)}/drafts/${encodeURIComponent(String(normalizedVersion))}/withdraw`,
        body: {}
      },
      this.config.activeTeamId
    )
    if (!res.ok) return { ok: false, error: res.error }
    return {
      ok: true,
      withdrawn: res.data?.withdrawn ?? true
    }
  }

  public async deleteMemory(id: string): Promise<{ ok: boolean; error?: string }> {
    await this.ensureInitialized()
    if (!this.config.token) return { ok: false, error: tMain('enterprise.signInRequired') }
    const cache = this.memoryIndexCache
    const key = this.memorySpaceKey
    const res = await serverFetch<{ ok: boolean }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'DELETE',
        path: `/api/v1/memories/${encodeURIComponent(id)}`
      },
      this.config.activeTeamId
    )
    if (!res.ok) return { ok: false, error: res.error }
    if (!key || cache !== this.memoryIndexCache || !this.ownsMemoryIndex(key)) return { ok: true }
    delete cache.entriesById[id]
    cache.sessionStartTopK = cache.sessionStartTopK.filter((m) => m.id !== id)
    if (this.memoryIndexAuthorized) this.callbacks.onMemoryIndexChanged?.(key)
    if (this.memorySync) void this.syncMemoriesNow(null, true).catch(() => undefined)
    await this.saveMemoryIndexCache()
    return { ok: true }
  }

  public async getMemoryRevisions(
    id: string
  ): Promise<{ ok: boolean; revisions: TboatMemoryRevision[]; error?: string }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, revisions: [], error: tMain('enterprise.signInRequired') }
    }
    const res = await serverFetch<{ memoryId: string; revisions: TboatMemoryRevision[] }>(
      this.config.serverUrl,
      this.config.token,
      { method: 'GET', path: `/api/v1/memories/${encodeURIComponent(id)}/revisions` },
      this.config.activeTeamId
    )
    if (!res.ok) return { ok: false, revisions: [], error: res.error }
    return { ok: true, revisions: res.data?.revisions ?? [] }
  }

  public async getRecentAutoMemories(): Promise<TboatAutoMemoryAuditEntry[]> {
    await this.ensureInitialized()
    return this.recentAutoMemories.map((e) => ({ ...e }))
  }

  public async withdrawAutoMemory(
    auditId: string,
    action: 'delete' | 'make_private'
  ): Promise<{ ok: boolean; error?: string }> {
    await this.ensureInitialized()
    const target = this.recentAutoMemories.find((e) => e.id === auditId)
    if (!target) return { ok: false, error: 'Memory capture not found' }
    if (!target.memoryId) {
      this.recentAutoMemories = this.recentAutoMemories.filter((entry) => entry.id !== target.id)
      await this.saveAutoMemoryAudit()
      return { ok: true }
    }
    if (!target.evidenceId) return { ok: false, error: 'No source evidence for this capture' }
    if (!this.config.token) return { ok: false, error: tMain('enterprise.signInRequired') }

    if (action === 'make_private' && this.callbacks.personalStore) {
      const detail = await this.getMemory(target.memoryId).catch(() => ({ ok: false as const, memory: undefined }))
      const title = detail.memory?.title || target.title || 'Personal Memory'
      const content = detail.memory?.content || target.title || ''
      if (content.trim()) {
        await this.callbacks.personalStore.addMemory({
          title,
          ...(detail.memory?.summary ? { summary: detail.memory.summary } : {}),
          content,
          tags: detail.memory?.tags ?? []
        })
      }
    }

    const res = await serverFetch(
      this.config.serverUrl, this.config.token,
      {
        method: 'POST',
        path: `/api/v1/memories/${encodeURIComponent(target.memoryId)}/withdraw`,
        body: { evidenceId: target.evidenceId, action: 'delete' }
      },
      this.config.activeTeamId
    )
    if (!res.ok) return { ok: false, error: res.error }
    if (action === 'delete') {
      target.withdrawn = true
    } else {
      target.scope = 'private'
      target.projectId = null
      target.privatized = true
    }
    await this.saveAutoMemoryAudit()
    void this.syncMemoriesNow().catch(() => undefined)
    return { ok: true }
  }

  // ─── Requirement Group Chat Server Sync Helpers ──────────────────────────────

  public async postGroupAgentReply(
    sessionId: string,
    payload: {
      content: string
      agentKind: AgentKind
      modelId?: string | null
      externalThreadId?: string | null
      replyToMessageId?: string | null
      replyToSeq?: number | null
      lastSyncedMessageSeq?: number
      compactSummary?: string | null
      toolCallCount?: number
      messageKind?: 'chat' | 'bot_reply'
      authorDisplayName?: string
      mentionedUserIds?: string[]
      mentionTargets?: MessageMentionTarget[]
      botAction?: BotActionPayload | null
    }
  ): Promise<{
    ok: boolean
    message?: unknown
    latestMessageSeq?: number
    error?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, error: tMain('enterprise.signInRequired') }
    }
    const statusSnap = this.getConnectorStatusSnapshot()
    const res = await serverFetch<{
      message: unknown
      latestMessageSeq: number
    }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/agent-replies`,
        body: {
          content: payload.content,
          agentKind: payload.agentKind,
          modelId: payload.modelId ?? null,
          nodeId: statusSnap.nodeId || null,
          externalThreadId: payload.externalThreadId ?? null,
          replyToMessageId: payload.replyToMessageId ?? null,
          replyToSeq: payload.replyToSeq ?? null,
          lastSyncedMessageSeq: payload.lastSyncedMessageSeq,
          compactSummary: payload.compactSummary ?? null,
          toolCallCount: payload.toolCallCount ?? 0,
          ...(payload.messageKind ? { messageKind: payload.messageKind } : {}),
          ...(payload.authorDisplayName ? { authorDisplayName: payload.authorDisplayName } : {}),
          ...(payload.mentionedUserIds ? { mentionedUserIds: payload.mentionedUserIds } : {}),
          ...(payload.mentionTargets ? { mentionTargets: payload.mentionTargets } : {}),
          ...(payload.botAction !== undefined ? { botAction: payload.botAction } : {})
        }
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      return { ok: false, error: res.error || 'Failed to publish local agent reply' }
    }
    return {
      ok: true,
      message: res.data.message,
      latestMessageSeq: res.data.latestMessageSeq
    }
  }

  public async postSessionMessage(
    sessionId: string,
    payload: PostMessageRequest
  ): Promise<{
    ok: boolean
    status?: number
    data?: PostMessageResponse
    error?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const res = await serverFetch<PostMessageResponse>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
        body: payload
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      return { ok: false, status: res.status, error: res.error || 'Failed to post session message' }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async postAgentReply(
    sessionId: string,
    payload: PostAgentReplyRequest
  ): Promise<{
    ok: boolean
    status?: number
    data?: PostAgentReplyResponse
    error?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const statusSnap = this.getConnectorStatusSnapshot()
    const res = await serverFetch<PostAgentReplyResponse>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/agent-replies`,
        body: {
          ...payload,
          nodeId: payload.nodeId || statusSnap.nodeId || null
        }
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      return { ok: false, status: res.status, error: res.error || 'Failed to publish agent reply' }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async getRequirementGroupContext(
    requirementId: string,
    options?: {
      afterSeq?: number
      beforeSeq?: number
      aroundSeq?: number
      window?: number
      messageIds?: string[]
      limit?: number
      compact?: boolean
      includeContextMarkdown?: boolean
    }
  ): Promise<{
    ok: boolean
    status?: number
    data?: RequirementGroupContextResponse
    error?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const qs = new URLSearchParams()
    if (typeof options?.afterSeq === 'number' && options.afterSeq > 0) {
      qs.set('afterSeq', String(Math.floor(options.afterSeq)))
    }
    if (typeof options?.beforeSeq === 'number' && options.beforeSeq > 0) {
      qs.set('beforeSeq', String(Math.floor(options.beforeSeq)))
    }
    if (typeof options?.aroundSeq === 'number' && options.aroundSeq > 0) {
      qs.set('aroundSeq', String(Math.floor(options.aroundSeq)))
    }
    if (typeof options?.window === 'number' && options.window >= 1) {
      qs.set('window', String(Math.min(20, Math.floor(options.window))))
    }
    if (Array.isArray(options?.messageIds) && options.messageIds.length > 0) {
      const cleaned = options.messageIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter(Boolean)
        .slice(0, 20)
      if (cleaned.length > 0) {
        qs.set('messageIds', cleaned.join(','))
      }
    }
    if (typeof options?.limit === 'number' && options.limit > 0) {
      qs.set('limit', String(Math.min(500, Math.floor(options.limit))))
    }
    if (typeof options?.compact === 'boolean') {
      qs.set('compact', options.compact ? 'true' : 'false')
    }
    if (typeof options?.includeContextMarkdown === 'boolean') {
      qs.set('includeContextMarkdown', options.includeContextMarkdown ? 'true' : 'false')
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    const res = await serverFetch<RequirementGroupContextResponse>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'GET',
        path: `/api/v1/requirements/${encodeURIComponent(requirementId)}/group-context${suffix}`
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      return {
        ok: false,
        status: res.status,
        error: res.error || 'Failed to load requirement group context'
      }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async searchRequirementGroup(
    requirementId: string,
    query?: {
      q?: string
      kinds?: string[]
      cardKinds?: string[]
      author?: string
      limit?: number
    }
  ): Promise<SearchRequirementGroupResponse | null> {
    await this.ensureInitialized()
    if (!this.config.token) return null
    const qs = new URLSearchParams()
    if (typeof query?.q === 'string' && query.q.trim()) {
      qs.set('q', query.q.trim().slice(0, 400))
    }
    if (Array.isArray(query?.kinds) && query.kinds.length > 0) {
      const cleaned = query.kinds.map((k) => k.trim()).filter(Boolean)
      if (cleaned.length > 0) qs.set('kinds', cleaned.join(','))
    }
    if (Array.isArray(query?.cardKinds) && query.cardKinds.length > 0) {
      const cleaned = query.cardKinds.map((k) => k.trim()).filter(Boolean)
      if (cleaned.length > 0) qs.set('cardKinds', cleaned.join(','))
    }
    if (typeof query?.author === 'string' && query.author.trim()) {
      qs.set('author', query.author.trim().slice(0, 120))
    }
    if (typeof query?.limit === 'number' && query.limit >= 1) {
      qs.set('limit', String(Math.min(20, Math.floor(query.limit))))
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    const res = await serverFetch<SearchRequirementGroupResponse>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'GET',
        path: `/api/v1/requirements/${encodeURIComponent(requirementId)}/group/search${suffix}`
      },
      this.config.activeTeamId
    )
    return res.ok && res.data ? res.data : null
  }

  public async resolveGroupCardAction(
    requirementId: string,
    messageId: string,
    payload: ResolveGroupCardActionRequestInput
  ): Promise<{
    ok: boolean
    status?: number
    data?: ResolveGroupCardActionResponse
    error?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const res = await serverFetch<ResolveGroupCardActionResponse>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/requirements/${encodeURIComponent(requirementId)}/group/cards/${encodeURIComponent(messageId)}/action`,
        body: payload
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      return {
        ok: false,
        status: res.status,
        error: res.error || 'Failed to resolve group card action'
      }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async createServerSession(
    payload: Partial<CreateSessionRequest>
  ): Promise<{ ok: boolean; session?: Session; error?: string }> {
    await this.ensureInitialized()
    if (!this.config.token || !this.config.activeTeamId) {
      return { ok: false, error: tMain('enterprise.signInRequired') }
    }
    const res = await serverFetch<{ session: Session }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: '/api/v1/sessions',
        body: {
          ...payload,
          teamId: payload.teamId ?? this.config.activeTeamId
        }
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data?.session) {
      return { ok: false, error: res.error || 'Failed to create server session' }
    }
    return { ok: true, session: res.data.session }
  }

  // ─── Requirements Sync & Dual-Channel Notifications ──────────────────────────

  public handleWindowFocus(): void {
    if (this.connectionState === 'offline' && this.config.token && this.config.serverUrl) {
      const now = Date.now()
      if (now - this.lastFocusRetryMs >= 5_000) {
        this.lastFocusRetryMs = now
        this.trackBackground(this.runRetryConnection(true))
      }
      return
    }
    this.notificationClient.handleWindowFocus()
  }

  public async syncRequirements(options?: {
    sprintId?: string
    since?: string
    includeArchived?: boolean
    reason?: SyncReason
  }): Promise<{ ok: boolean; data?: RequirementSyncResponse; error?: string }> {
    await this.ensureInitialized()
    // Caller-initiated sync returns data directly; skip redundant sync_completed IPC broadcast.
    return this.notificationClient.syncRequirements({ ...options, emitEvent: false })
  }

  public async listRequirements(options?: {
    teamId?: string
    sprintId?: string
    boardStatus?: string
    assigneeUserId?: string
    mine?: boolean
    search?: string
    includeArchived?: boolean
  }): Promise<{
    ok: boolean
    status?: number
    data?: { requirements: Requirement[] }
    error?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const targetTeamId = options?.teamId || this.config.activeTeamId
    if (!targetTeamId) {
      return { ok: false, status: 400, error: 'No active team selected' }
    }
    const qs = new URLSearchParams()
    if (options?.sprintId) qs.set('sprintId', options.sprintId)
    if (options?.boardStatus) qs.set('boardStatus', options.boardStatus)
    if (options?.assigneeUserId) qs.set('assigneeUserId', options.assigneeUserId)
    if (options?.mine) qs.set('mine', 'true')
    if (options?.search) qs.set('search', options.search)
    if (options?.includeArchived) qs.set('includeArchived', 'true')
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    const res = await serverFetch<{ requirements: Requirement[] }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'GET',
        path: `/api/v1/teams/${encodeURIComponent(targetTeamId)}/requirements${suffix}`
      },
      targetTeamId
    )
    if (!res.ok || !res.data) {
      return { ok: false, status: res.status, error: res.error || `HTTP ${res.status}` }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async updateRequirement(
    requirementId: string,
    patch: Record<string, unknown> & { archived?: boolean }
  ): Promise<{
    ok: boolean
    status?: number
    data?: { requirement: Requirement }
    error?: string
    errorCode?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const res = await serverFetch<{ requirement: Requirement }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'PATCH',
        path: `/api/v1/requirements/${encodeURIComponent(requirementId)}`,
        body: patch
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      const errObj = res.data as { error?: string; message?: string } | undefined
      return {
        ok: false,
        status: res.status,
        error: res.error || errObj?.message || `HTTP ${res.status}`,
        errorCode: errObj?.error
      }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async getNotifications(options?: {
    unreadOnly?: boolean
    since?: string
    limit?: number
  }): Promise<{ ok: boolean; data?: NotificationListResponse; error?: string }> {
    await this.ensureInitialized()
    // Caller-initiated fetch returns data directly; skip redundant notifications_updated IPC broadcast.
    return this.notificationClient.fetchNotifications({ ...options, emitEvent: false })
  }

  public async transitionRequirementStage(
    requirementId: string,
    stageId: string,
    command: RequirementStageTransitionCommand,
    reason?: string
  ): Promise<{
    ok: boolean
    status?: number
    data?: StartRequirementStageResponse
    error?: string
    errorCode?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const trimmedReason = typeof reason === 'string' && reason.trim() ? reason.trim() : undefined
    const res = await serverFetch<StartRequirementStageResponse>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/requirements/${encodeURIComponent(requirementId)}/stages/${encodeURIComponent(stageId)}/transition`,
        body: {
          command,
          ...(trimmedReason ? { reason: trimmedReason } : {})
        }
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      const errObj = res.data as { error?: string; message?: string } | undefined
      return {
        ok: false,
        status: res.status,
        error: res.error || errObj?.message || `Failed to ${command} stage`,
        errorCode: errObj?.error
      }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async blockRequirementStage(requirementId: string, stageId: string, reason?: string) {
    return this.transitionRequirementStage(requirementId, stageId, 'block', reason)
  }

  public async unblockRequirementStage(requirementId: string, stageId: string) {
    return this.transitionRequirementStage(requirementId, stageId, 'unblock')
  }

  public async cancelRequirement(
    requirementId: string,
    reason?: string
  ): Promise<{
    ok: boolean
    status?: number
    data?: { requirement: Requirement }
    error?: string
    errorCode?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const trimmedReason = typeof reason === 'string' && reason.trim() ? reason.trim() : undefined
    const res = await serverFetch<{ requirement: Requirement }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/requirements/${encodeURIComponent(requirementId)}/cancel`,
        body: trimmedReason ? { reason: trimmedReason } : {}
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      const errObj = res.data as { error?: string; message?: string } | undefined
      return {
        ok: false,
        status: res.status,
        error: res.error || errObj?.message || 'Failed to cancel requirement',
        errorCode: errObj?.error
      }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async reopenRequirement(
    requirementId: string
  ): Promise<{
    ok: boolean
    status?: number
    data?: { requirement: Requirement }
    error?: string
    errorCode?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const res = await serverFetch<{ requirement: Requirement }>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/requirements/${encodeURIComponent(requirementId)}/reopen`,
        body: {}
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      const errObj = res.data as { error?: string; message?: string } | undefined
      return {
        ok: false,
        status: res.status,
        error: res.error || errObj?.message || 'Failed to reopen requirement',
        errorCode: errObj?.error
      }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async startRequirementStage(requirementId: string, stageId: string) {
    return this.transitionRequirementStage(requirementId, stageId, 'start')
  }

  public async reopenRequirementStage(requirementId: string, stageId: string) {
    return this.transitionRequirementStage(requirementId, stageId, 'reopen')
  }

  public async skipRequirementStage(requirementId: string, stageId: string) {
    return this.transitionRequirementStage(requirementId, stageId, 'skip')
  }

  public async restoreRequirementStage(requirementId: string, stageId: string) {
    return this.transitionRequirementStage(requirementId, stageId, 'restore')
  }

  public async setRequirementStageStatus(
    requirementId: string,
    stageId: string,
    status: RequirementStageStatus
  ): Promise<{
    ok: boolean
    status?: number
    data?: StartRequirementStageResponse
    error?: string
    errorCode?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const res = await serverFetch<StartRequirementStageResponse>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'PATCH',
        path: `/api/v1/requirements/${encodeURIComponent(requirementId)}/stages/${encodeURIComponent(stageId)}/status`,
        body: { status }
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      const errObj = res.data as { error?: string; message?: string } | undefined
      return {
        ok: false,
        status: res.status,
        error: res.error || errObj?.message || `Failed to set stage status to ${status}`,
        errorCode: errObj?.error
      }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async submitStageHandoff(
    requirementId: string,
    stageId: string,
    payload: SubmitStageHandoffRequestInput
  ): Promise<{
    ok: boolean
    status?: number
    data?: SubmitStageHandoffResponse
    error?: string
    errorCode?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const res = await serverFetch<SubmitStageHandoffResponse>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/requirements/${encodeURIComponent(requirementId)}/stages/${encodeURIComponent(stageId)}/handoff`,
        body: {
          ...payload,
          syncToMemory: false
        }
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      const errObj = res.data as { error?: string; message?: string } | undefined
      return {
        ok: false,
        status: res.status,
        error: res.error || errObj?.message || `HTTP ${res.status}`,
        errorCode: errObj?.error
      }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async dispatchStageTasks(
    requirementId: string,
    stageId: string,
    payload: DispatchStageTasksRequestInput
  ): Promise<{
    ok: boolean
    status?: number
    data?: DispatchStageTasksResponse
    error?: string
    errorCode?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const res = await serverFetch<DispatchStageTasksResponse>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/requirements/${encodeURIComponent(requirementId)}/stages/${encodeURIComponent(stageId)}/dispatch`,
        body: {
          ...payload,
          syncToMemory: false
        }
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      const errObj = res.data as { error?: string; message?: string } | undefined
      return {
        ok: false,
        status: res.status,
        error: res.error || errObj?.message || `HTTP ${res.status}`,
        errorCode: errObj?.error
      }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async promoteSessionToRequirement(
    serverSessionId: string,
    payload: PromoteSessionToRequirementRequestInput
  ): Promise<{
    ok: boolean
    status?: number
    data?: PromoteSessionToRequirementResponse
    error?: string
  }> {
    await this.ensureInitialized()
    if (!this.config.token) {
      return { ok: false, status: 401, error: tMain('enterprise.signInRequired') }
    }
    const res = await serverFetch<PromoteSessionToRequirementResponse>(
      this.config.serverUrl,
      this.config.token,
      {
        method: 'POST',
        path: `/api/v1/sessions/${encodeURIComponent(serverSessionId)}/promote-to-requirement`,
        body: payload
      },
      this.config.activeTeamId
    )
    if (!res.ok || !res.data) {
      return {
        ok: false,
        status: res.status,
        error: res.error || 'Failed to promote session to requirement'
      }
    }
    return { ok: true, status: res.status, data: res.data }
  }

  public async markNotificationRead(
    id: string
  ): Promise<{ ok: boolean; data?: MarkNotificationReadResponse; error?: string }> {
    await this.ensureInitialized()
    return this.notificationClient.markRead(id)
  }

  public async markAllNotificationsRead(): Promise<{
    ok: boolean
    data?: MarkAllNotificationsReadResponse
    error?: string
  }> {
    await this.ensureInitialized()
    return this.notificationClient.markAllRead()
  }

  public beginBotReply(replyToMessageId: string): () => void {
    return this.notificationClient.beginBotReply(replyToMessageId)
  }

  public async getNotificationStatus(): Promise<EnterpriseNotificationStatus> {
    await this.ensureInitialized()
    return this.notificationClient.getStatus()
  }

  public async reconnectNotifications(): Promise<EnterpriseNotificationStatus> {
    await this.ensureInitialized()
    return this.notificationClient.reconnect()
  }

  public async shutdown(): Promise<void> {
    this.disposed = true
    this.clearReconnectTimer()
    this.stopMemorySubsystems()
    this.stopAgyIdleFlushTimer()
    this.detachKnowledge()
    this.sse.closeAll()
    this.notificationClient.dispose()

    let timeout: NodeJS.Timeout | null = null
    try {
      await Promise.race([
        Promise.allSettled([
          this.runSerialized(() => this.stopDaemonUnlocked()),
          this.authRecheckPromise ?? Promise.resolve(),
          this.sessionRevokeInFlight ?? Promise.resolve(),
          this.retryConnectionPromise ?? Promise.resolve(),
          ...Array.from(this.backgroundTasks)
        ]),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, 4000)
          timeout.unref?.()
        })
      ])
    } finally {
      if (timeout) clearTimeout(timeout)
    }
  }
}
