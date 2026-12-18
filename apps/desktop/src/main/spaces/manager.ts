import { createHash, randomBytes } from 'node:crypto'
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  writeFile
} from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_AGY_APP_DATA_DIR } from '@tboat/connector'
import { getServerStorageKey } from '../../shared/enterprise-urls.js'
import type { SpaceKind, TboatSpaceState } from '../../shared/types.js'

export const PERSONAL_SPACE_KEY = 'personal'
const SPACE_STATE_FILENAME = 'space-state.json'
const LEGACY_MIGRATION_MARKER = '.migrated-v2'

type RuntimeAccounts = {
  employeeId: string | null
  codex: string | null
  antigravity: string | null
}

function accountDirectory(id: string | null): string {
  return id ? createHash('sha256').update(id).digest('hex').slice(0, 24) : 'signed-out'
}

export interface SpacePaths {
  spaceKey: string
  kind: SpaceKind
  rootDir: string
  sharedRootDir: string
  projectsFile: string
  sessionsDir: string
  requirementNotesDir: string
  attachmentsDir: string
  scratchDir: string
  skillsDir: string
  agentRuntimeDir: string
  hasCodexIdentity: boolean
  codexHomeDir: string
  sharedCodexHomeDir: string
  agyGeminiDir: string
  sharedAgyGeminiDir: string
  agyAppDataDirName: string
}

interface PersistedSpaceState {
  preferredKind: SpaceKind
  dismissedMigrationSpaces: string[]
}

export interface EnterpriseSpaceContext {
  authenticated: boolean
  employeeId?: string | null
  serverUrl: string | null
  teamId: string | null
  teamName: string | null
  autoSwitchToEnterprise?: boolean
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '')
  return (cleaned || 'default').slice(0, 64)
}

export function buildEnterpriseSpaceKey(serverUrl: string, teamId: string, employeeId?: string | null): string {
  const normalizedServer = getServerStorageKey(serverUrl)
  const serverHash = createHash('sha256').update(normalizedServer).digest('hex').slice(0, 12)
  const team = sanitizeSegment(`${serverHash}_${sanitizeSegment(teamId)}`)
  return `enterprise/${team}${employeeId ? '/members/' + accountDirectory(employeeId) : ''}`
}

export function isEnterpriseSpaceKey(spaceKey: string | null | undefined): boolean {
  return typeof spaceKey === 'string' && spaceKey.startsWith('enterprise/') && spaceKey.length > 'enterprise/'.length
}

export function normalizeSpaceKey(spaceKey: string | null | undefined): string {
  if (!spaceKey || spaceKey === PERSONAL_SPACE_KEY) return PERSONAL_SPACE_KEY
  if (isEnterpriseSpaceKey(spaceKey)) {
    const [, team, group, member] = spaceKey.split('/')
    const suffix = group === 'members' && /^[a-f0-9]{24}$/.test(member ?? '') ? `/members/${member}` : ''
    return `enterprise/${sanitizeSegment(team ?? '')}${suffix}`
  }
  return PERSONAL_SPACE_KEY
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath)
    return true
  } catch {
    return false
  }
}

async function moveOrCopyEntry(src: string, dest: string): Promise<void> {
  if (await pathExists(dest)) return
  await mkdir(path.dirname(dest), { recursive: true })
  try {
    await rename(src, dest)
  } catch {
    const st = await stat(src).catch(() => null)
    if (!st) return
    if (st.isDirectory()) {
      await mkdir(dest, { recursive: true })
      const entries = await readdir(src, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        await moveOrCopyEntry(path.join(src, entry.name), path.join(dest, entry.name))
      }
    } else if (st.isFile()) {
      await copyFile(src, dest).catch(() => undefined)
    }
  }
}

export class SpaceManager {
  private readonly userDataPath: string
  private readonly workspacesRoot: string
  private readonly stateFilePath: string
  private initialized = false
  private initPromise: Promise<void> | null = null

  private preferredKind: SpaceKind = 'personal'
  private activeKind: SpaceKind = 'personal'
  private dismissedMigrationSpaces = new Set<string>()

  private enterpriseAvailable = false
  private enterpriseSpaceKey: string | null = null
  private enterpriseLabel: string | null = null
  private enterpriseServerUrl: string | null = null
  private enterpriseTeamId: string | null = null

  private readonly listeners = new Set<() => void>()

  constructor(
    userDataPath: string,
    private readonly runtimeAccounts?: () => RuntimeAccounts
  ) {
    this.userDataPath = path.resolve(userDataPath)
    this.workspacesRoot = path.join(this.userDataPath, 'workspaces')
    this.stateFilePath = path.join(this.workspacesRoot, SPACE_STATE_FILENAME)
  }

  public getUserDataPath(): string {
    return this.userDataPath
  }

  public getWorkspacesRoot(): string {
    return this.workspacesRoot
  }

  public async init(): Promise<void> {
    if (this.initialized) return
    if (!this.initPromise) {
      this.initPromise = this.doInit()
    }
    return this.initPromise
  }

  private async doInit(): Promise<void> {
    await mkdir(this.workspacesRoot, { recursive: true })
    await this.ensureSpaceDirs(PERSONAL_SPACE_KEY)
    await this.migrateLegacyFlatData()
    await this.loadState()
    this.initialized = true
  }

  /**
   * One-time migration for pre-isolation ~/.tboat-desktop flat files into
   * ~/.tboat-desktop/workspaces/personal/ so existing local user data is preserved
   * safely in Personal space and never silently uploaded to Enterprise.
   */
  private async migrateLegacyFlatData(): Promise<void> {
    const markerPath = path.join(this.workspacesRoot, LEGACY_MIGRATION_MARKER)
    if (await pathExists(markerPath)) return

    const personal = this.getPaths(PERSONAL_SPACE_KEY)

    try {
      const legacyProjects = path.join(this.userDataPath, 'projects.json')
      if (await pathExists(legacyProjects)) {
        await moveOrCopyEntry(legacyProjects, personal.projectsFile)
      }

      const legacySessionsDir = path.join(this.userDataPath, 'sessions')
      if (await pathExists(legacySessionsDir)) {
        const files = await readdir(legacySessionsDir).catch(() => [])
        for (const file of files) {
          if (!file.endsWith('.json') || file.startsWith('.')) continue
          await moveOrCopyEntry(
            path.join(legacySessionsDir, file),
            path.join(personal.sessionsDir, file)
          )
        }
      }

      const legacyAttachmentsDir = path.join(this.userDataPath, 'attachments')
      if (await pathExists(legacyAttachmentsDir)) {
        const files = await readdir(legacyAttachmentsDir).catch(() => [])
        for (const file of files) {
          if (file.startsWith('.')) continue
          await moveOrCopyEntry(
            path.join(legacyAttachmentsDir, file),
            path.join(personal.attachmentsDir, file)
          )
        }
      }

      const legacyScratchDir = path.join(this.userDataPath, 'scratch')
      if (await pathExists(legacyScratchDir)) {
        const entries = await readdir(legacyScratchDir).catch(() => [])
        for (const entry of entries) {
          await moveOrCopyEntry(
            path.join(legacyScratchDir, entry),
            path.join(personal.scratchDir, entry)
          )
        }
      }

      await writeFile(
        markerPath,
        `${JSON.stringify({ migratedAt: new Date().toISOString(), version: 2 }, null, 2)}\n`,
        'utf8'
      )
    } catch {
      // Non-fatal: keep booting even if legacy files are partially locked
    }
  }

  private async loadState(): Promise<void> {
    try {
      const raw = await readFile(this.stateFilePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedSpaceState> | null
      if (parsed && typeof parsed === 'object') {
        if (parsed.preferredKind === 'personal' || parsed.preferredKind === 'enterprise') {
          this.preferredKind = parsed.preferredKind
        }
        if (Array.isArray(parsed.dismissedMigrationSpaces)) {
          this.dismissedMigrationSpaces = new Set(
            parsed.dismissedMigrationSpaces.filter((s): s is string => typeof s === 'string' && s.length > 0)
          )
        }
      }
    } catch {
      this.preferredKind = 'personal'
      this.dismissedMigrationSpaces = new Set()
    }
    this.activeKind =
      this.preferredKind === 'enterprise' && this.enterpriseAvailable ? 'enterprise' : 'personal'
  }

  private async saveState(): Promise<void> {
    await mkdir(this.workspacesRoot, { recursive: true })
    const payload: PersistedSpaceState = {
      preferredKind: this.preferredKind,
      dismissedMigrationSpaces: Array.from(this.dismissedMigrationSpaces)
    }
    const tmp = path.join(
      this.workspacesRoot,
      `.${SPACE_STATE_FILENAME}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
    )
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await rename(tmp, this.stateFilePath)
  }

  public getPaths(
    spaceKey: string = this.getActiveSpaceKey(), codexAccountId?: string | null, agyAccountId?: string
  ): SpacePaths {
    const normalized = normalizeSpaceKey(spaceKey)
    const isEnterprise = isEnterpriseSpaceKey(normalized)
    const [, team, , employee] = normalized.split('/')
    const sharedRootDir = isEnterprise
      ? path.join(this.workspacesRoot, 'enterprise', team!)
      : path.join(this.workspacesRoot, 'personal')
    const accounts = this.runtimeAccounts?.()
    const codexId = codexAccountId === undefined ? accounts?.codex ?? null : codexAccountId
    // The team owns the project list. Each employee's provider accounts own
    // their own native state. Never derive directory names from display names.
    // Capture ownership in the key. A delayed save must still go to its original
    // employee after another login. Old team-only sessions have no known owner.
    const member = isEnterprise ? employee ?? 'signed-out' : ''
    const rootDir = isEnterprise ? path.join(sharedRootDir, 'members', member) : sharedRootDir
    const agentRuntimeDir = path.join(sharedRootDir, 'agent-runtime', member)
    const codexRoot = path.join(agentRuntimeDir, 'codex-accounts', accountDirectory(codexId))
    const agyRoot = path.join(agentRuntimeDir, 'antigravity-accounts', accountDirectory(agyAccountId ?? accounts?.antigravity ?? null))
    return {
      spaceKey: normalized,
      kind: isEnterprise ? 'enterprise' : 'personal',
      rootDir,
      sharedRootDir,
      projectsFile: path.join(sharedRootDir, 'projects.json'),
      sessionsDir: path.join(rootDir, 'sessions'),
      requirementNotesDir: path.join(rootDir, 'requirement-notes'),
      attachmentsDir: path.join(rootDir, 'attachments'),
      scratchDir: path.join(rootDir, 'scratch'),
      skillsDir: path.join(sharedRootDir, 'skills', member),
      agentRuntimeDir,
      hasCodexIdentity: Boolean(codexId && (!isEnterprise || (employee && employee === accountDirectory(accounts?.employeeId ?? null)))),
      codexHomeDir: path.join(codexRoot, 'home'),
      sharedCodexHomeDir: path.join(codexRoot, 'shared-home'),
      agyGeminiDir: path.join(agyRoot, 'gemini'),
      sharedAgyGeminiDir: path.join(agyRoot, 'shared-gemini'),
      agyAppDataDirName: DEFAULT_AGY_APP_DATA_DIR
    }
  }

  public async ensureSpaceDirs(spaceKey: string): Promise<SpacePaths> {
    const paths = this.getPaths(spaceKey)
    await Promise.all([
      mkdir(paths.rootDir, { recursive: true }),
      mkdir(paths.sessionsDir, { recursive: true }),
      mkdir(paths.requirementNotesDir, { recursive: true }),
      mkdir(paths.attachmentsDir, { recursive: true }),
      mkdir(paths.scratchDir, { recursive: true }),
      mkdir(paths.skillsDir, { recursive: true }),
      mkdir(path.join(paths.codexHomeDir, 'skills'), { recursive: true }),
      mkdir(path.join(paths.agyGeminiDir, 'config', 'skills'), { recursive: true })
    ])
    return paths
  }

  public getActiveKind(): SpaceKind {
    if (this.activeKind === 'enterprise' && this.enterpriseAvailable && this.enterpriseSpaceKey) {
      return 'enterprise'
    }
    return 'personal'
  }

  public getActiveSpaceKey(): string {
    if (this.getActiveKind() === 'enterprise' && this.enterpriseSpaceKey) {
      return this.enterpriseSpaceKey
    }
    return PERSONAL_SPACE_KEY
  }

  public getEnterpriseSpaceKey(): string | null {
    return this.enterpriseAvailable ? this.enterpriseSpaceKey : null
  }

  public isEnterpriseAvailable(): boolean {
    return Boolean(this.enterpriseAvailable && this.enterpriseSpaceKey)
  }

  public isCurrentEnterpriseSpace(spaceKey: string | null | undefined): boolean {
    if (!this.enterpriseAvailable || !this.enterpriseSpaceKey || !spaceKey ||
        normalizeSpaceKey(spaceKey) !== this.enterpriseSpaceKey) return false
    // Restoring a saved team lets the project list load before /auth/me. User
    // data stays unavailable until we know which employee owns this login.
    if (!this.runtimeAccounts) return true
    const employeeId = this.runtimeAccounts().employeeId
    return Boolean(employeeId && this.enterpriseSpaceKey.endsWith('/members/' + accountDirectory(employeeId)))
  }

  public async syncEnterpriseContext(ctx: EnterpriseSpaceContext): Promise<{
    changed: boolean
    previousEnterpriseSpaceKey: string | null
  }> {
    await this.init()
    const prevActiveKey = this.getActiveSpaceKey()
    const prevEnterpriseKey = this.enterpriseSpaceKey

    if (ctx.authenticated && ctx.serverUrl && ctx.teamId) {
      const employeeId = ctx.employeeId === undefined ? this.runtimeAccounts?.().employeeId : ctx.employeeId
      const nextEnterpriseKey = buildEnterpriseSpaceKey(ctx.serverUrl, ctx.teamId, employeeId)
      await this.ensureSpaceDirs(nextEnterpriseKey)
      this.enterpriseAvailable = true
      this.enterpriseSpaceKey = nextEnterpriseKey
      this.enterpriseLabel = ctx.teamName?.trim() || null
      this.enterpriseServerUrl = ctx.serverUrl
      this.enterpriseTeamId = ctx.teamId

      if (ctx.autoSwitchToEnterprise || this.preferredKind === 'enterprise') {
        this.activeKind = 'enterprise'
        if (ctx.autoSwitchToEnterprise) {
          this.preferredKind = 'enterprise'
          await this.saveState().catch(() => undefined)
        }
      }
    } else {
      this.enterpriseAvailable = false
      this.enterpriseSpaceKey = null
      this.enterpriseLabel = null
      this.enterpriseServerUrl = null
      this.enterpriseTeamId = null
      this.activeKind = 'personal'
    }

    const changed =
      prevActiveKey !== this.getActiveSpaceKey() || prevEnterpriseKey !== this.enterpriseSpaceKey
    if (changed) {
      this.emitChange()
    }
    return { changed, previousEnterpriseSpaceKey: prevEnterpriseKey }
  }

  public async switchSpace(kind: SpaceKind): Promise<boolean> {
    await this.init()
    if (kind === 'enterprise' && (!this.enterpriseAvailable || !this.enterpriseSpaceKey)) {
      return false
    }
    const prev = this.getActiveKind()
    this.activeKind = kind
    this.preferredKind = kind
    await this.saveState().catch(() => undefined)
    if (prev !== kind) {
      this.emitChange()
      return true
    }
    return false
  }

  public async markMigrationPromptHandled(enterpriseSpaceKey?: string | null): Promise<void> {
    await this.init()
    const targetKey = enterpriseSpaceKey || this.enterpriseSpaceKey
    if (!targetKey) return
    if (!this.dismissedMigrationSpaces.has(targetKey)) {
      this.dismissedMigrationSpaces.add(targetKey)
      await this.saveState().catch(() => undefined)
      this.emitChange()
    }
  }

  public getStateSnapshot(counts: {
    personalProjectCount: number
    personalSessionCount: number
  }): TboatSpaceState {
    const activeKey = this.getActiveSpaceKey()
    const paths = this.getPaths(activeKey)
    const hasPersonalData = counts.personalProjectCount > 0 || counts.personalSessionCount > 0
    const needsMigrationPrompt = Boolean(
      this.enterpriseAvailable &&
        this.enterpriseSpaceKey &&
        this.isCurrentEnterpriseSpace(this.enterpriseSpaceKey) &&
        hasPersonalData &&
        !this.dismissedMigrationSpaces.has(this.enterpriseSpaceKey)
    )
    return {
      activeKind: this.getActiveKind(),
      activeSpaceKey: activeKey,
      workspaceRoot: paths.sharedRootDir,
      codexHomeDir: paths.codexHomeDir,
      agyGeminiDir: paths.agyGeminiDir,
      skillsDir: paths.skillsDir,
      enterpriseAvailable: this.enterpriseAvailable,
      enterpriseSpaceKey: this.enterpriseSpaceKey,
      enterpriseLabel: this.enterpriseLabel,
      enterpriseServerUrl: this.enterpriseServerUrl,
      enterpriseTeamId: this.enterpriseTeamId,
      needsMigrationPrompt,
      personalProjectCount: counts.personalProjectCount,
      personalSessionCount: counts.personalSessionCount
    }
  }

  public onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // ignore listener errors
      }
    }
  }
}
