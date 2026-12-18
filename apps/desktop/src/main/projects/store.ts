import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildAugmentedEnv } from '@tboat/connector'
import type {
  CreateProjectInput,
  Project,
  ProjectGitInfo,
  ProjectWorktreeSetup,
  SpaceTransferMode,
  UpdateProjectPatch
} from '../../shared/types.js'
import { tMain } from '../i18n.js'
import { normalizeSpaceKey, PERSONAL_SPACE_KEY, SpaceManager } from '../spaces/manager.js'

const execFileAsync = promisify(execFile)

async function isGitDirectory(dirPath: string): Promise<boolean> {
  try {
    await stat(path.join(dirPath, '.git'))
    return true
  } catch {
    return false
  }
}

function normalizeWorktreeSetup(
  raw: ProjectWorktreeSetup | null | undefined
): ProjectWorktreeSetup | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const copyFiles = Array.isArray(raw.copyFiles)
    ? Array.from(
        new Set(
          raw.copyFiles
            .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
            .filter(Boolean)
        )
      )
    : []
  const setupCommand =
    typeof raw.setupCommand === 'string' && raw.setupCommand.trim()
      ? raw.setupCommand.trim()
      : null
  if (copyFiles.length === 0 && !setupCommand) return undefined
  return { copyFiles, setupCommand }
}

export class ProjectStore {
  private readonly spaceManager: SpaceManager
  private readonly projectsBySpace = new Map<string, Project[]>()
  private readonly loadedSpaces = new Set<string>()

  constructor(spaceManagerOrUserDataPath: SpaceManager | string) {
    this.spaceManager =
      typeof spaceManagerOrUserDataPath === 'string'
        ? new SpaceManager(spaceManagerOrUserDataPath)
        : spaceManagerOrUserDataPath
    this.spaceManager.onChange(() => {
      // Team projects share a file, but their in-memory space keys identify the
      // signed-in employee. Never reuse another employee's stale project list.
      for (const key of this.loadedSpaces) {
        if (key === PERSONAL_SPACE_KEY || key === this.spaceManager.getEnterpriseSpaceKey()) continue
        this.loadedSpaces.delete(key)
        this.projectsBySpace.delete(key)
      }
    })
  }

  public async init(): Promise<void> {
    await this.spaceManager.init()
    await this.ensureSpaceLoaded(PERSONAL_SPACE_KEY)
    const active = this.spaceManager.getActiveSpaceKey()
    if (active !== PERSONAL_SPACE_KEY) {
      await this.ensureSpaceLoaded(active)
    }
  }

  private async ensureSpaceLoaded(spaceKey: string): Promise<Project[]> {
    const normalized = normalizeSpaceKey(spaceKey)
    if (this.loadedSpaces.has(normalized)) {
      return this.projectsBySpace.get(normalized) ?? []
    }
    await this.spaceManager.init()
    const filePath = this.spaceManager.getPaths(normalized).projectsFile
    let list: Project[] = []
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        list = parsed
          .filter((p): p is Project => Boolean(p && typeof p === 'object' && typeof p.id === 'string'))
          .map((p) => ({ ...p, spaceKey: normalized }))
      }
    } catch {
      list = []
    }
    this.projectsBySpace.set(normalized, list)
    this.loadedSpaces.add(normalized)
    return list
  }

  public async list(spaceKey?: string): Promise<Project[]> {
    await this.spaceManager.init()
    const targetSpace = normalizeSpaceKey(spaceKey ?? this.spaceManager.getActiveSpaceKey())
    const list = await this.ensureSpaceLoaded(targetSpace)
    return list
      .slice()
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
        return b.updatedAt.localeCompare(a.updatedAt)
      })
      .map((p) => ({ ...p }))
  }

  public async get(id: string): Promise<Project | null> {
    await this.init()
    return this.getSync(id)
  }

  public getSync(id: string | null | undefined, spaceKey = this.spaceManager.getActiveSpaceKey()): Project | null {
    if (!id) return null
    const project = this.projectsBySpace.get(normalizeSpaceKey(spaceKey))?.find(p => p.id === id)
    return project ? { ...project } : null
  }

  public listSync(spaceKey?: string): Project[] {
    const targetSpace = normalizeSpaceKey(spaceKey ?? this.spaceManager.getActiveSpaceKey())
    return (this.projectsBySpace.get(targetSpace) ?? []).map((p) => ({ ...p }))
  }

  public async create(input: CreateProjectInput): Promise<Project> {
    await this.spaceManager.init()
    const targetSpace = normalizeSpaceKey(input.spaceKey ?? this.spaceManager.getActiveSpaceKey())
    const list = await this.ensureSpaceLoaded(targetSpace)
    const now = new Date().toISOString()
    const folderPath = input.folderPath?.trim() ? path.resolve(input.folderPath.trim()) : null
    const name =
      input.name?.trim() || (folderPath ? path.basename(folderPath) : tMain('project.untitled'))

    const project: Project = {
      id: randomUUID(),
      spaceKey: targetSpace,
      name,
      folderPath,
      icon: input.icon?.trim() || 'folder',
      color: input.color?.trim() || '#2563EB',
      instructions: input.instructions ?? '',
      worktreeSetup: normalizeWorktreeSetup(input.worktreeSetup),
      defaultAgentType: input.defaultAgentType,
      defaultModelId: input.defaultModelId ?? null,
      defaultReasoningEffort: input.defaultReasoningEffort ?? null,
      defaultPermissionMode: input.defaultPermissionMode,
      pinned: Boolean(input.pinned),
      archived: false,
      createdAt: now,
      updatedAt: now
    }
    list.push(project)
    this.projectsBySpace.set(targetSpace, list)
    await this.persistSpace(targetSpace)
    return { ...project }
  }

  public async update(id: string, patch: UpdateProjectPatch): Promise<Project | null> {
    await this.spaceManager.init()
    const spaceKey = this.spaceManager.getActiveSpaceKey()
    const list = await this.ensureSpaceLoaded(spaceKey)
    const target = list.find((p) => p.id === id)
    if (!target) return null

    if (typeof patch.name === 'string' && patch.name.trim()) target.name = patch.name.trim()
    if (patch.folderPath !== undefined) {
      target.folderPath = patch.folderPath?.trim() ? path.resolve(patch.folderPath.trim()) : null
    }
    if (typeof patch.icon === 'string' && patch.icon.trim()) target.icon = patch.icon.trim()
    if (typeof patch.color === 'string' && patch.color.trim()) target.color = patch.color.trim()
    if (typeof patch.instructions === 'string') target.instructions = patch.instructions
    if (patch.worktreeSetup !== undefined) {
      target.worktreeSetup = normalizeWorktreeSetup(patch.worktreeSetup)
    }
    if (patch.defaultAgentType !== undefined) target.defaultAgentType = patch.defaultAgentType
    if (patch.defaultModelId !== undefined) target.defaultModelId = patch.defaultModelId
    if (patch.defaultReasoningEffort !== undefined) {
      target.defaultReasoningEffort = patch.defaultReasoningEffort
    }
    if (patch.defaultPermissionMode !== undefined) {
      target.defaultPermissionMode = patch.defaultPermissionMode
    }
    if (typeof patch.pinned === 'boolean') target.pinned = patch.pinned
    if (typeof patch.archived === 'boolean') target.archived = patch.archived
    target.updatedAt = new Date().toISOString()

    await this.persistSpace(spaceKey)
    return { ...target }
  }

  public async delete(id: string): Promise<{ ok: boolean }> {
    await this.spaceManager.init()
    const spaceKey = this.spaceManager.getActiveSpaceKey()
    const list = await this.ensureSpaceLoaded(spaceKey)
    const filtered = list.filter((p) => p.id !== id)
    if (filtered.length === list.length) return { ok: false }
    this.projectsBySpace.set(spaceKey, filtered)
    await this.persistSpace(spaceKey)
    return { ok: true }
  }

  public async transferProject(
    id: string,
    targetSpaceKey: string,
    mode: SpaceTransferMode = 'move'
  ): Promise<{
    project: Project
    sourceSpaceKey: string
    targetSpaceKey: string
  } | null> {
    await this.init()
    const normalizedTarget = normalizeSpaceKey(targetSpaceKey)
    if (normalizedTarget !== this.spaceManager.getEnterpriseSpaceKey()) return null
    const sourceSpaceKey = PERSONAL_SPACE_KEY
    const sourceProject = this.getSync(id, sourceSpaceKey)
    if (!sourceProject) return null

    const targetList = await this.ensureSpaceLoaded(normalizedTarget)
    const now = new Date().toISOString()
    const transferred: Project = {
      ...sourceProject,
      id: mode === 'copy' ? randomUUID() : sourceProject.id,
      spaceKey: normalizedTarget,
      updatedAt: now
    }
    targetList.push(transferred)
    this.projectsBySpace.set(normalizedTarget, targetList)
    await this.persistSpace(normalizedTarget)

    if (mode === 'move') {
      const remaining = (this.projectsBySpace.get(sourceSpaceKey) ?? []).filter((p) => p.id !== id)
      this.projectsBySpace.set(sourceSpaceKey, remaining)
      await this.persistSpace(sourceSpaceKey)
    }

    return {
      project: { ...transferred },
      sourceSpaceKey,
      targetSpaceKey: normalizedTarget
    }
  }

  public async getGitInfo(folderPath: string | null): Promise<ProjectGitInfo> {
    if (!folderPath?.trim()) {
      return { isGitRepo: false, branch: null, dirtyCount: 0, stagedCount: 0 }
    }
    const resolved = path.resolve(folderPath.trim())
    if (!(await isGitDirectory(resolved))) {
      return { isGitRepo: false, branch: null, dirtyCount: 0, stagedCount: 0 }
    }

    const env = buildAugmentedEnv()
    try {
      const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '--branch'], {
        cwd: resolved,
        env,
        timeout: 4000,
        maxBuffer: 2 * 1024 * 1024
      })
      const lines = stdout.split('\n')
      let branch: string | null = null
      let ahead: number | undefined
      let behind: number | undefined
      let dirtyCount = 0
      let stagedCount = 0

      for (const line of lines) {
        if (!line) continue
        if (line.startsWith('## ')) {
          const header = line.slice(3).trim()
          const branchPart = header.split('...')[0]?.replace(/^No commits yet on /, '').trim()
          if (branchPart && branchPart !== 'HEAD (no branch)') {
            branch = branchPart
          }
          const aheadMatch = header.match(/ahead (\d+)/)
          const behindMatch = header.match(/behind (\d+)/)
          if (aheadMatch) ahead = Number(aheadMatch[1])
          if (behindMatch) behind = Number(behindMatch[1])
          continue
        }
        if (line.length >= 2) {
          const x = line[0]!
          const y = line[1]!
          if (x !== ' ' && x !== '?') stagedCount++
          if (y !== ' ' || x === '?') dirtyCount++
        }
      }

      if (!branch) {
        try {
          const { stdout: revOut } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
            cwd: resolved,
            env,
            timeout: 2500
          })
          branch = revOut.trim() || null
        } catch {
          branch = null
        }
      }

      return { isGitRepo: true, branch, ahead, behind, dirtyCount, stagedCount }
    } catch {
      return { isGitRepo: true, branch: null, dirtyCount: 0, stagedCount: 0 }
    }
  }

  private async persistSpace(spaceKey: string): Promise<void> {
    const normalized = normalizeSpaceKey(spaceKey)
    const filePath = this.spaceManager.getPaths(normalized).projectsFile
    const list = this.projectsBySpace.get(normalized) ?? []
    await mkdir(path.dirname(filePath), { recursive: true })
    const tmp = path.join(
      path.dirname(filePath),
      `.projects.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
    )
    await writeFile(tmp, `${JSON.stringify(list, null, 2)}\n`, 'utf8')
    await rename(tmp, filePath)
  }
}
