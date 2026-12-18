import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { cp, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { buildAugmentedEnv } from '@tboat/connector'
import type {
  ProjectWorktreeSetup,
  StageProjectBinding,
  WorktreeCleanupResult,
  WorktreeDiffOptions,
  WorktreeDiffResult,
  WorktreeEnsureInput,
  WorktreeInfo,
  WorktreeStatusInfo
} from '../../shared/types.js'

export interface SpaceScopedStageProjectBinding extends StageProjectBinding {
  spaceKey?: string | null
}

export interface StageProjectSuggestion {
  stageId: string
  requirementId: string
  spaceKey?: string | null
  recommendedProjectId: string | null
  recommendedProjectName?: string | null
  candidateProjectIds: string[]
  confidence: 'medium' | 'low'
  reason: string
  noLocalRepoReason?: string | null
  fallbackReason?: string | null
  source: 'heuristic' | 'fast_model'
  updatedAt: string
}

const execFileAsync = promisify(execFile)

const MAX_DIFF_CHARS = 60_000
const MAX_UNTRACKED_PREVIEW_BYTES = 16 * 1024
const MAX_UNTRACKED_TOTAL_CHARS = 12_000

const NOISE_LOCKFILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'gemfile.lock',
  'poetry.lock',
  'composer.lock',
  'podfile.lock',
  'go.sum'
])

const NOISE_DIRS = new Set([
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'coverage',
  'node_modules',
  'vendor',
  '.turbo'
])

const NOISE_FILE_SUFFIXES = [
  '.min.js',
  '.min.css',
  '.map',
  '.snap',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.ico',
  '.pdf',
  '.ttf',
  '.eot',
  '.zip'
]

const NOISE_FILE_PATTERNS = [/\.woff[^/]*$/i, /\.tar[^/]*$/i]

const GIT_NOISE_EXCLUDE_PATHSPECS: string[] = [
  ':(exclude)package-lock.json',
  ':(glob,exclude)**/package-lock.json',
  ':(exclude)yarn.lock',
  ':(glob,exclude)**/yarn.lock',
  ':(exclude)pnpm-lock.yaml',
  ':(glob,exclude)**/pnpm-lock.yaml',
  ':(exclude)bun.lock',
  ':(glob,exclude)**/bun.lock',
  ':(exclude)bun.lockb',
  ':(glob,exclude)**/bun.lockb',
  ':(exclude)Cargo.lock',
  ':(glob,exclude)**/Cargo.lock',
  ':(exclude)Gemfile.lock',
  ':(glob,exclude)**/Gemfile.lock',
  ':(exclude)poetry.lock',
  ':(glob,exclude)**/poetry.lock',
  ':(exclude)composer.lock',
  ':(glob,exclude)**/composer.lock',
  ':(exclude)Podfile.lock',
  ':(glob,exclude)**/Podfile.lock',
  ':(exclude)go.sum',
  ':(glob,exclude)**/go.sum',
  ':(exclude)dist/',
  ':(glob,exclude)**/dist/**',
  ':(exclude)build/',
  ':(glob,exclude)**/build/**',
  ':(exclude)out/',
  ':(glob,exclude)**/out/**',
  ':(exclude).next/',
  ':(glob,exclude)**/.next/**',
  ':(exclude).nuxt/',
  ':(glob,exclude)**/.nuxt/**',
  ':(exclude)coverage/',
  ':(glob,exclude)**/coverage/**',
  ':(exclude)node_modules/',
  ':(glob,exclude)**/node_modules/**',
  ':(exclude)vendor/',
  ':(glob,exclude)**/vendor/**',
  ':(exclude).turbo/',
  ':(glob,exclude)**/.turbo/**',
  ':(glob,exclude)**/*.min.js',
  ':(glob,exclude)**/*.min.css',
  ':(glob,exclude)**/*.map',
  ':(glob,exclude)**/*.snap',
  ':(glob,exclude)**/*.svg',
  ':(glob,exclude)**/*.png',
  ':(glob,exclude)**/*.jpg',
  ':(glob,exclude)**/*.jpeg',
  ':(glob,exclude)**/*.webp',
  ':(glob,exclude)**/*.gif',
  ':(glob,exclude)**/*.ico',
  ':(glob,exclude)**/*.pdf',
  ':(glob,exclude)**/*.woff*',
  ':(glob,exclude)**/*.ttf',
  ':(glob,exclude)**/*.eot',
  ':(glob,exclude)**/*.zip',
  ':(glob,exclude)**/*.tar*'
]

export function isNoiseDiffPath(relPath: string): boolean {
  const normalized = relPath
    .trim()
    .replace(/^"+|"+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
  if (!normalized) return false

  const isDirEntry = normalized.endsWith('/')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0) return false

  const dirSegments = isDirEntry ? segments : segments.slice(0, -1)
  for (const seg of dirSegments) {
    if (NOISE_DIRS.has(seg.toLowerCase())) return true
  }
  if (isDirEntry) return false

  const base = segments[segments.length - 1]!.toLowerCase()
  if (NOISE_LOCKFILES.has(base)) return true
  for (const suffix of NOISE_FILE_SUFFIXES) {
    if (base.endsWith(suffix)) return true
  }
  for (const pattern of NOISE_FILE_PATTERNS) {
    if (pattern.test(base)) return true
  }
  return false
}

function parseStatusPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const arrowIdx = trimmed.indexOf(' -> ')
  const target = arrowIdx >= 0 ? trimmed.slice(arrowIdx + 4).trim() : trimmed
  return target.replace(/^"+|"+$/g, '')
}

interface PersistedWorktreeEntry {
  key: string
  requirementId: string
  requirementCode: string
  projectId: string
  projectFolderPath: string
  worktreePath: string
  branch: string
  baseBranch: string | null
  createdAt: string
  updatedAt: string
}

interface WorktreeManagerOptions {
  userDataPath: string
  worktreesRoot?: string
}

function slugifySegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return cleaned || fallback
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath)
    return true
  } catch {
    return false
  }
}

export async function runGit(
  cwd: string,
  args: string[],
  timeout = 20_000,
  options?: { input?: string | Buffer; index?: string }
): Promise<{ stdout: string; stderr: string }> {
  const env = buildAugmentedEnv()
  if (options?.index) env.GIT_INDEX_FILE = options.index
  const result = execFileAsync('git', args, {
    cwd,
    env,
    timeout,
    maxBuffer: 16 * 1024 * 1024
  })
  if (options?.input !== undefined) {
    const stdin = result.child.stdin
    stdin?.on('error', () => { /* Git's exit status and stderr report the error. */ })
    stdin?.end(options.input)
  }
  return result
}

async function tryGit(
  cwd: string,
  args: string[],
  timeout = 10_000
): Promise<string | null> {
  try {
    const { stdout } = await runGit(cwd, args, timeout)
    return stdout.trim()
  } catch {
    return null
  }
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tmp = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  )
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  await rename(tmp, filePath)
}

export class WorktreeManager {
  private readonly stateDir: string
  private readonly worktreesRoot: string
  private readonly registryFile: string
  private readonly bindingsFile: string
  private readonly suggestionsFile: string

  private initialized = false
  private registry = new Map<string, PersistedWorktreeEntry>()
  private stageBindings: Record<string, SpaceScopedStageProjectBinding> = {}
  private stageSuggestions: Record<string, StageProjectSuggestion> = {}
  private readonly pendingEnsure = new Map<string, Promise<WorktreeInfo>>()

  constructor(options: WorktreeManagerOptions | string) {
    if (typeof options === 'string') {
      this.stateDir = path.resolve(options)
      this.worktreesRoot = path.join(os.homedir(), '.tboat', 'worktrees')
    } else {
      this.stateDir = path.resolve(options.userDataPath)
      this.worktreesRoot = options.worktreesRoot
        ? path.resolve(options.worktreesRoot)
        : path.join(os.homedir(), '.tboat', 'worktrees')
    }
    this.registryFile = path.join(this.stateDir, 'worktree-registry.json')
    this.bindingsFile = path.join(this.stateDir, 'stage-project-bindings.json')
    this.suggestionsFile = path.join(this.stateDir, 'stage-project-suggestions.json')
  }

  public getWorktreesRoot(): string {
    return this.worktreesRoot
  }

  public async init(): Promise<void> {
    if (this.initialized) return
    await mkdir(this.stateDir, { recursive: true })

    try {
      const raw = await readFile(this.registryFile, 'utf8')
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object' && typeof item.key === 'string') {
            this.registry.set(item.key, item as PersistedWorktreeEntry)
          }
        }
      }
    } catch {
      // No existing registry yet
    }

    try {
      const raw = await readFile(this.bindingsFile, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.stageBindings = parsed as Record<string, SpaceScopedStageProjectBinding>
      }
    } catch {
      this.stageBindings = {}
    }

    try {
      const raw = await readFile(this.suggestionsFile, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.stageSuggestions = parsed as Record<string, StageProjectSuggestion>
      }
    } catch {
      this.stageSuggestions = {}
    }

    this.initialized = true
  }

  private matchesSpaceKey(entrySpaceKey: string | null | undefined, requestedSpaceKey?: string | null): boolean {
    const requested = requestedSpaceKey?.trim()
    if (!requested) return true
    const entry = entrySpaceKey?.trim()
    // Backward-compatible: legacy records without spaceKey remain visible until overwritten.
    if (!entry) return true
    return entry === requested
  }

  public async getStageBindings(spaceKey?: string | null): Promise<Record<string, SpaceScopedStageProjectBinding>> {
    await this.init()
    const normalizedSpace = spaceKey?.trim() || null
    if (!normalizedSpace) {
      return structuredClone(this.stageBindings)
    }
    const filtered: Record<string, SpaceScopedStageProjectBinding> = {}
    for (const [stageId, binding] of Object.entries(this.stageBindings)) {
      if (this.matchesSpaceKey(binding.spaceKey, normalizedSpace)) {
        filtered[stageId] = structuredClone(binding)
      }
    }
    return filtered
  }

  public async setStageBinding(
    requirementStageId: string,
    requirementId: string,
    localProjectId: string | null,
    meta?: {
      source?: 'manual' | 'auto' | 'agent'
      matchConfidence?: 'high' | 'medium' | 'low'
      matchReason?: string | null
      additionalProjectIds?: string[]
      expectedBinding?: StageProjectBinding | null
      spaceKey?: string | null
    }
  ): Promise<Record<string, SpaceScopedStageProjectBinding>> {
    await this.init()
    const stageId = requirementStageId.trim()
    const normalizedSpace = meta?.spaceKey?.trim() || null
    if (!stageId) return this.getStageBindings(normalizedSpace)

    const current = this.stageBindings[stageId]
    if (meta?.expectedBinding !== undefined && (current?.updatedAt !== meta.expectedBinding?.updatedAt ||
        current?.localProjectId !== meta.expectedBinding?.localProjectId || current?.source !== meta.expectedBinding?.source)) {
      return this.getStageBindings(normalizedSpace)
    }
    const source = meta?.source ?? 'manual'
    const normalizedProjectId =
      localProjectId === null ? null : localProjectId.trim() || null

    this.stageBindings[stageId] = {
      requirementStageId: stageId,
      requirementId,
      localProjectId: normalizedProjectId,
      ...(normalizedProjectId && meta?.additionalProjectIds?.length
        ? { additionalProjectIds: meta.additionalProjectIds } : {}),
      ...(normalizedSpace ? { spaceKey: normalizedSpace } : {}),
      source,
      matchConfidence: source === 'auto' ? meta?.matchConfidence : undefined,
      matchReason: source === 'auto' ? (meta?.matchReason ?? null) : null,
      updatedAt: new Date().toISOString()
    }

    await atomicWriteJson(this.bindingsFile, this.stageBindings)
    if (this.stageSuggestions[stageId]) {
      delete this.stageSuggestions[stageId]
      await atomicWriteJson(this.suggestionsFile, this.stageSuggestions)
    }
    return this.getStageBindings(normalizedSpace)
  }

  public async getStageSuggestions(spaceKey?: string | null): Promise<Record<string, StageProjectSuggestion>> {
    await this.init()
    const normalizedSpace = spaceKey?.trim() || null
    const out: Record<string, StageProjectSuggestion> = {}
    for (const [stageId, suggestion] of Object.entries(this.stageSuggestions)) {
      if (!this.matchesSpaceKey(suggestion.spaceKey, normalizedSpace)) continue
      const existingBinding = this.stageBindings[stageId]
      if (
        existingBinding &&
        existingBinding.requirementId === suggestion.requirementId &&
        this.matchesSpaceKey(existingBinding.spaceKey, normalizedSpace)
      ) {
        continue
      }
      out[stageId] = structuredClone(suggestion)
    }
    return out
  }

  public async getStageSuggestion(
    requirementStageId: string,
    spaceKey?: string | null
  ): Promise<StageProjectSuggestion | null> {
    const stageId = requirementStageId.trim()
    if (!stageId) return null
    const all = await this.getStageSuggestions(spaceKey)
    return all[stageId] ?? null
  }

  public async setStageSuggestion(
    input: Omit<StageProjectSuggestion, 'updatedAt'> & { updatedAt?: string }
  ): Promise<Record<string, StageProjectSuggestion>> {
    await this.init()
    const stageId = input.stageId.trim()
    const normalizedSpace = input.spaceKey?.trim() || null
    if (!stageId) return this.getStageSuggestions(normalizedSpace)

    const existingBinding = this.stageBindings[stageId]
    if (
      existingBinding &&
      existingBinding.requirementId === input.requirementId &&
      existingBinding.source !== 'auto' &&
      this.matchesSpaceKey(existingBinding.spaceKey, normalizedSpace)
    ) {
      return this.getStageSuggestions(normalizedSpace)
    }

    const candidateProjectIds = Array.from(
      new Set(
        (input.candidateProjectIds ?? [])
          .map((id) => id.trim())
          .filter(Boolean)
      )
    )
    const normalizedRecommendedId = input.recommendedProjectId?.trim() || null

    this.stageSuggestions[stageId] = {
      stageId,
      requirementId: input.requirementId,
      ...(normalizedSpace ? { spaceKey: normalizedSpace } : {}),
      recommendedProjectId: normalizedRecommendedId,
      ...(input.recommendedProjectName !== undefined
        ? { recommendedProjectName: input.recommendedProjectName }
        : {}),
      candidateProjectIds,
      confidence: input.confidence === 'medium' ? 'medium' : 'low',
      reason: input.reason.trim() || '未找到明确的项目匹配',
      ...(input.noLocalRepoReason ? { noLocalRepoReason: input.noLocalRepoReason.trim() } : {}),
      ...(input.fallbackReason ? { fallbackReason: input.fallbackReason.trim() } : {}),
      source: input.source,
      updatedAt: input.updatedAt ?? new Date().toISOString()
    }

    await atomicWriteJson(this.suggestionsFile, this.stageSuggestions)
    return this.getStageSuggestions(normalizedSpace)
  }

  public async clearStageSuggestion(
    requirementStageId: string,
    spaceKey?: string | null
  ): Promise<Record<string, StageProjectSuggestion>> {
    await this.init()
    const stageId = requirementStageId.trim()
    if (stageId && this.stageSuggestions[stageId]) {
      delete this.stageSuggestions[stageId]
      await atomicWriteJson(this.suggestionsFile, this.stageSuggestions)
    }
    return this.getStageSuggestions(spaceKey)
  }

  public async listWorktrees(): Promise<WorktreeInfo[]> {
    await this.init()
    const out: WorktreeInfo[] = []
    for (const entry of this.registry.values()) {
      const exists = await pathExists(entry.worktreePath)
      if (!exists) continue
      out.push({
        requirementId: entry.requirementId,
        requirementCode: entry.requirementCode,
        projectId: entry.projectId,
        projectFolderPath: entry.projectFolderPath,
        worktreePath: entry.worktreePath,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        isGitWorktree: true,
        created: false,
        copiedFiles: [],
        setupRan: false
      })
    }
    return out
  }

  public async ensureWorktree(input: WorktreeEnsureInput): Promise<WorktreeInfo> {
    await this.init()
    const key = `${input.requirementId}::${input.projectId}`
    const existingPromise = this.pendingEnsure.get(key)
    if (existingPromise) return existingPromise

    const promise = this.ensureWorktreeInternal(key, input).finally(() => {
      this.pendingEnsure.delete(key)
    })
    this.pendingEnsure.set(key, promise)
    return promise
  }

  private async ensureWorktreeInternal(
    key: string,
    input: WorktreeEnsureInput
  ): Promise<WorktreeInfo> {
    const projectFolderPath = path.resolve(input.projectFolderPath.trim())
    const reqSlug = slugifySegment(input.requirementCode, `req-${input.requirementId.slice(0, 8)}`)
    const branch = `tboat/${reqSlug}`

    // Verify source folder is a git repository with at least one commit
    const gitTopLevel = await tryGit(projectFolderPath, ['rev-parse', '--show-toplevel'])
    if (!gitTopLevel) {
      return {
        requirementId: input.requirementId,
        requirementCode: input.requirementCode,
        projectId: input.projectId,
        projectFolderPath,
        worktreePath: projectFolderPath,
        branch: '',
        baseBranch: null,
        isGitWorktree: false,
        created: false,
        copiedFiles: [],
        setupRan: false
      }
    }

    const repoRoot = path.resolve(gitTopLevel)
    const headCommit = await tryGit(repoRoot, ['rev-parse', '--verify', 'HEAD'])
    if (!headCommit) {
      return {
        requirementId: input.requirementId,
        requirementCode: input.requirementCode,
        projectId: input.projectId,
        projectFolderPath: repoRoot,
        worktreePath: repoRoot,
        branch: '',
        baseBranch: null,
        isGitWorktree: false,
        created: false,
        copiedFiles: [],
        setupRan: false
      }
    }

    const detectedBaseBranch =
      (input.baseBranch?.trim() &&
      (await tryGit(repoRoot, ['rev-parse', '--verify', input.baseBranch.trim()]))
        ? input.baseBranch.trim()
        : null) ||
      (await tryGit(repoRoot, ['symbolic-ref', '--short', 'HEAD'])) ||
      (await this.detectDefaultBranch(repoRoot)) ||
      'HEAD'

    // Resolve deterministic worktree path: ~/.tboat/worktrees/<projectSlug>/<reqSlug>
    let projectSlug = slugifySegment(
      input.projectName?.trim() || path.basename(repoRoot),
      'project'
    )
    let worktreePath = path.join(this.worktreesRoot, projectSlug, reqSlug)

    // Guard against slug collision across two distinct local repos
    if (await pathExists(worktreePath)) {
      const existingCommon = await tryGit(worktreePath, ['rev-parse', '--git-common-dir'])
      const repoCommon = await tryGit(repoRoot, ['rev-parse', '--git-common-dir'])
      const resolvedExisting = existingCommon
        ? path.resolve(worktreePath, existingCommon)
        : null
      const resolvedRepo = repoCommon ? path.resolve(repoRoot, repoCommon) : null
      if (resolvedExisting && resolvedRepo && resolvedExisting !== resolvedRepo) {
        const shortHash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 6)
        projectSlug = `${projectSlug}-${shortHash}`
        worktreePath = path.join(this.worktreesRoot, projectSlug, reqSlug)
      }
    }

    // Check if already created & valid
    if (await pathExists(worktreePath)) {
      const inside = await tryGit(worktreePath, ['rev-parse', '--is-inside-work-tree'])
      if (inside === 'true') {
        const activeBranch =
          (await tryGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])) || branch
        await this.upsertRegistryEntry(key, {
          requirementId: input.requirementId,
          requirementCode: input.requirementCode,
          projectId: input.projectId,
          projectFolderPath: repoRoot,
          worktreePath,
          branch: activeBranch,
          baseBranch: detectedBaseBranch
        })
        return {
          requirementId: input.requirementId,
          requirementCode: input.requirementCode,
          projectId: input.projectId,
          projectFolderPath: repoRoot,
          worktreePath,
          branch: activeBranch,
          baseBranch: detectedBaseBranch,
          isGitWorktree: true,
          created: false,
          copiedFiles: [],
          setupRan: false
        }
      }
    }

    // Prune stale worktrees safely before adding
    await tryGit(repoRoot, ['worktree', 'prune'])

    // Check if the target branch is already checked out in an existing worktree of this repo
    const existingBranchWorktree = await this.findWorktreeForBranch(repoRoot, branch)
    if (existingBranchWorktree && (await pathExists(existingBranchWorktree))) {
      await this.upsertRegistryEntry(key, {
        requirementId: input.requirementId,
        requirementCode: input.requirementCode,
        projectId: input.projectId,
        projectFolderPath: repoRoot,
        worktreePath: existingBranchWorktree,
        branch,
        baseBranch: detectedBaseBranch
      })
      return {
        requirementId: input.requirementId,
        requirementCode: input.requirementCode,
        projectId: input.projectId,
        projectFolderPath: repoRoot,
        worktreePath: existingBranchWorktree,
        branch,
        baseBranch: detectedBaseBranch,
        isGitWorktree: true,
        created: false,
        copiedFiles: [],
        setupRan: false
      }
    }

    await mkdir(path.dirname(worktreePath), { recursive: true })

    const branchExists = Boolean(
      await tryGit(repoRoot, ['show-ref', '--verify', `refs/heads/${branch}`])
    )
    if (branchExists) {
      await runGit(repoRoot, ['worktree', 'add', worktreePath, branch], 30_000)
    } else {
      await runGit(
        repoRoot,
        ['worktree', 'add', '-b', branch, worktreePath, detectedBaseBranch],
        30_000
      )
    }

    // Apply project worktreeSetup: copyFiles & setupCommand
    const { copiedFiles, setupRan, setupError } = await this.applyWorktreeSetup(
      repoRoot,
      worktreePath,
      input.worktreeSetup
    )

    await this.upsertRegistryEntry(key, {
      requirementId: input.requirementId,
      requirementCode: input.requirementCode,
      projectId: input.projectId,
      projectFolderPath: repoRoot,
      worktreePath,
      branch,
      baseBranch: detectedBaseBranch
    })

    return {
      requirementId: input.requirementId,
      requirementCode: input.requirementCode,
      projectId: input.projectId,
      projectFolderPath: repoRoot,
      worktreePath,
      branch,
      baseBranch: detectedBaseBranch,
      isGitWorktree: true,
      created: true,
      copiedFiles,
      setupRan,
      setupError
    }
  }

  private async applyWorktreeSetup(
    repoRoot: string,
    worktreePath: string,
    setup?: ProjectWorktreeSetup | null
  ): Promise<{ copiedFiles: string[]; setupRan: boolean; setupError?: string | null }> {
    const copiedFiles: string[] = []
    const filesToCopy = Array.isArray(setup?.copyFiles)
      ? setup.copyFiles
      : ['.env', '.env.local']

    for (const rawRel of filesToCopy) {
      const trimmed = rawRel.trim()
      if (!trimmed) continue
      const normalizedRel = path.normalize(trimmed)
      if (path.isAbsolute(normalizedRel) || normalizedRel.startsWith('..')) {
        continue
      }
      const src = path.resolve(repoRoot, normalizedRel)
      const dest = path.resolve(worktreePath, normalizedRel)
      // Strict containment check
      if (!src.startsWith(repoRoot + path.sep) && src !== repoRoot) continue
      if (!dest.startsWith(worktreePath + path.sep) && dest !== worktreePath) continue
      if (!(await pathExists(src))) continue
      if (await pathExists(dest)) continue
      try {
        await mkdir(path.dirname(dest), { recursive: true })
        await cp(src, dest, { recursive: true, force: false })
        copiedFiles.push(trimmed)
      } catch {
        // Ignore individual copy errors so worktree creation remains non-blocking
      }
    }

    let setupRan = false
    let setupError: string | null = null
    if (setup?.setupCommand?.trim()) {
      const cmd = setup.setupCommand.trim()
      const env = buildAugmentedEnv()
      try {
        if (process.platform === 'win32') {
          await execFileAsync('cmd.exe', ['/c', cmd], {
            cwd: worktreePath,
            env,
            timeout: 120_000,
            maxBuffer: 8 * 1024 * 1024
          })
        } else {
          const shell = process.env.SHELL?.trim() || '/bin/sh'
          await execFileAsync(shell, ['-lc', cmd], {
            cwd: worktreePath,
            env,
            timeout: 120_000,
            maxBuffer: 8 * 1024 * 1024
          })
        }
        setupRan = true
      } catch (err) {
        setupRan = true
        const stderr = (err as { stderr?: string })?.stderr?.trim()
        setupError = stderr || (err instanceof Error ? err.message : String(err))
      }
    }

    return { copiedFiles, setupRan, setupError }
  }

  public async getWorktreeStatus(worktreePath: string): Promise<WorktreeStatusInfo> {
    const resolved = path.resolve(worktreePath)
    if (!(await pathExists(resolved))) {
      return {
        exists: false,
        isGitWorktree: false,
        worktreePath: resolved,
        branch: null,
        dirtyCount: 0,
        stagedCount: 0,
        untrackedCount: 0
      }
    }
    const inside = await tryGit(resolved, ['rev-parse', '--is-inside-work-tree'])
    if (inside !== 'true') {
      return {
        exists: true,
        isGitWorktree: false,
        worktreePath: resolved,
        branch: null,
        dirtyCount: 0,
        stagedCount: 0,
        untrackedCount: 0
      }
    }
    const branch = await tryGit(resolved, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const statusRaw = (await tryGit(resolved, ['status', '--porcelain=v1'])) ?? ''
    let dirtyCount = 0
    let stagedCount = 0
    let untrackedCount = 0
    for (const line of statusRaw.split('\n')) {
      if (!line || line.length < 2) continue
      const x = line[0]!
      const y = line[1]!
      if (x === '?' && y === '?') {
        untrackedCount++
        dirtyCount++
      } else {
        if (x !== ' ') stagedCount++
        if (y !== ' ' || x !== ' ') dirtyCount++
      }
    }
    return {
      exists: true,
      isGitWorktree: true,
      worktreePath: resolved,
      branch,
      dirtyCount,
      stagedCount,
      untrackedCount
    }
  }

  public async getWorktreeDiff(
    worktreePath: string,
    baseBranch?: string | null,
    options?: WorktreeDiffOptions
  ): Promise<WorktreeDiffResult> {
    await this.init()
    const resolved = path.resolve(worktreePath)
    if (!(await pathExists(resolved))) {
      return {
        ok: false,
        worktreePath: resolved,
        branch: null,
        baseBranch: baseBranch ?? null,
        commitSha: null,
        changedFiles: [],
        diffText: '',
        statsSummary: '',
        truncated: false,
        recentCommits: [],
        filteredNoiseCount: 0,
        error: 'Worktree path does not exist'
      }
    }

    const inside = await tryGit(resolved, ['rev-parse', '--is-inside-work-tree'])
    if (inside !== 'true') {
      return {
        ok: false,
        worktreePath: resolved,
        branch: null,
        baseBranch: baseBranch ?? null,
        commitSha: null,
        changedFiles: [],
        diffText: '',
        statsSummary: '',
        truncated: false,
        recentCommits: [],
        filteredNoiseCount: 0,
        error: 'Directory is not a Git repository'
      }
    }

    const excludeNoise = options?.excludeNoise !== false
    const statsOnly = Boolean(options?.statsOnly)
    const maxDiffChars =
      typeof options?.maxDiffChars === 'number' &&
      Number.isFinite(options.maxDiffChars) &&
      options.maxDiffChars > 0
        ? Math.floor(options.maxDiffChars)
        : MAX_DIFF_CHARS

    const branch = await tryGit(resolved, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const commitSha = await tryGit(resolved, ['rev-parse', '--short', 'HEAD'])

    const regEntry = Array.from(this.registry.values()).find(
      (e) => path.resolve(e.worktreePath) === resolved
    )
    const candidateBase =
      baseBranch?.trim() ||
      regEntry?.baseBranch ||
      (await this.detectDefaultBranch(resolved)) ||
      'HEAD'

    let mergeBase: string | null = null
    if (candidateBase && candidateBase !== 'HEAD') {
      mergeBase = await tryGit(resolved, ['merge-base', 'HEAD', candidateBase])
    }
    const diffBase = mergeBase || 'HEAD'

    const [nameOnlyRaw, statusRaw, logRaw] = await Promise.all([
      tryGit(resolved, ['-c', 'core.quotepath=false', 'diff', '--name-only', diffBase]),
      tryGit(resolved, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1']),
      tryGit(resolved, ['log', '--oneline', '-n', '15', `${diffBase}..HEAD`])
    ])

    const recentCommits = (logRaw ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)

    const allTrackedSet = new Set<string>()
    for (const line of (nameOnlyRaw ?? '').split('\n')) {
      const f = line.trim().replace(/^"+|"+$/g, '')
      if (f) allTrackedSet.add(f)
    }

    const allChangedSet = new Set<string>(allTrackedSet)
    const allUntrackedFiles: string[] = []
    for (const line of (statusRaw ?? '').split('\n')) {
      if (!line || line.length < 4) continue
      const code = line.slice(0, 2)
      const rel = parseStatusPath(line.slice(3))
      if (!rel) continue
      allChangedSet.add(rel)
      if (code === '??') allUntrackedFiles.push(rel)
    }

    const allTrackedFiles = Array.from(allTrackedSet)
    const changedFiles = excludeNoise
      ? Array.from(allChangedSet).filter((f) => !isNoiseDiffPath(f))
      : Array.from(allChangedSet)
    const filteredNoiseCount = excludeNoise ? allChangedSet.size - changedFiles.length : 0
    const meaningfulTrackedFiles = excludeNoise
      ? allTrackedFiles.filter((f) => !isNoiseDiffPath(f))
      : allTrackedFiles
    const meaningfulUntrackedFiles = excludeNoise
      ? allUntrackedFiles.filter((f) => !isNoiseDiffPath(f))
      : allUntrackedFiles

    const buildDiffPathspecArgs = (): string[] => {
      if (!excludeNoise || meaningfulTrackedFiles.length === allTrackedFiles.length) {
        return []
      }
      if (meaningfulTrackedFiles.length <= 200) {
        return ['--', ...meaningfulTrackedFiles]
      }
      return ['--', '.', ...GIT_NOISE_EXCLUDE_PATHSPECS]
    }

    const pathspecArgs = buildDiffPathspecArgs()

    if (statsOnly) {
      const statRaw =
        meaningfulTrackedFiles.length > 0
          ? await tryGit(resolved, ['diff', '--stat', diffBase, ...pathspecArgs])
          : ''
      return {
        ok: true,
        worktreePath: resolved,
        branch,
        baseBranch: candidateBase,
        commitSha,
        changedFiles,
        diffText: '',
        statsSummary: statRaw ?? '',
        truncated: false,
        recentCommits,
        filteredNoiseCount
      }
    }

    const [statRaw, diffRaw] =
      meaningfulTrackedFiles.length > 0
        ? await Promise.all([
            tryGit(resolved, ['diff', '--stat', diffBase, ...pathspecArgs]),
            tryGit(resolved, ['diff', diffBase, ...pathspecArgs], 20_000)
          ])
        : ['', '']

    let truncated = false
    let combinedDiff = diffRaw ?? ''
    if (meaningfulUntrackedFiles.length > 0) {
      let untrackedBudget = Math.min(MAX_UNTRACKED_TOTAL_CHARS, Math.floor(maxDiffChars / 3))
      const parts: string[] = []
      for (const rel of meaningfulUntrackedFiles.slice(0, 20)) {
        if (untrackedBudget <= 0) {
          truncated = true
          break
        }
        const abs = path.resolve(resolved, rel)
        if (!abs.startsWith(resolved + path.sep)) continue
        try {
          const st = await stat(abs)
          if (!st.isFile() || st.size > MAX_UNTRACKED_PREVIEW_BYTES) {
            parts.push(`\n--- /dev/null\n+++ b/${rel}\n[new file, ${st.size} bytes]`)
            continue
          }
          const buf = await readFile(abs)
          if (buf.includes(0)) {
            parts.push(`\n--- /dev/null\n+++ b/${rel}\n[new binary file, ${st.size} bytes]`)
            continue
          }
          const rawText = buf.toString('utf8')
          const text = rawText.slice(0, untrackedBudget)
          if (rawText.length > untrackedBudget) {
            truncated = true
          }
          untrackedBudget -= text.length
          const addedLines = text
            .split('\n')
            .map((l) => `+${l}`)
            .join('\n')
          parts.push(`\ndiff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n${addedLines}`)
        } catch {
          // ignore unreadable untracked file
        }
      }
      if (meaningfulUntrackedFiles.length > 20) {
        truncated = true
      }
      if (parts.length > 0) {
        combinedDiff = combinedDiff ? `${combinedDiff}\n${parts.join('\n')}` : parts.join('\n')
      }
    }

    if (combinedDiff.length > maxDiffChars) {
      combinedDiff = `${combinedDiff.slice(0, maxDiffChars)}\n\n... [diff truncated at ${maxDiffChars} chars]`
      truncated = true
    }

    return {
      ok: true,
      worktreePath: resolved,
      branch,
      baseBranch: candidateBase,
      commitSha,
      changedFiles,
      diffText: combinedDiff,
      statsSummary: statRaw ?? '',
      truncated,
      recentCommits,
      filteredNoiseCount
    }
  }

  public async cleanupWorktree(
    worktreePath: string,
    options?: { force?: boolean }
  ): Promise<WorktreeCleanupResult> {
    await this.init()
    const resolved = path.resolve(worktreePath)
    if (!(await pathExists(resolved))) {
      await this.removeRegistryByPath(resolved)
      return { ok: true, removed: true }
    }

    const statusRaw = (await tryGit(resolved, ['status', '--porcelain=v1'])) ?? ''
    const dirtyFiles = statusRaw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.slice(3).trim() || line)

    if (dirtyFiles.length > 0 && !options?.force) {
      return {
        ok: false,
        removed: false,
        blockedDirty: true,
        dirtyCount: dirtyFiles.length,
        dirtyFiles: dirtyFiles.slice(0, 20),
        error: `Worktree has ${dirtyFiles.length} uncommitted change(s); commit or pass force to remove.`
      }
    }

    const regEntry = Array.from(this.registry.values()).find(
      (e) => path.resolve(e.worktreePath) === resolved
    )
    let repoDir = regEntry?.projectFolderPath ?? null
    if (!repoDir) {
      const commonDir = await tryGit(resolved, ['rev-parse', '--git-common-dir'])
      if (commonDir) {
        const resolvedCommon = path.resolve(resolved, commonDir)
        repoDir = path.basename(resolvedCommon) === '.git' ? path.dirname(resolvedCommon) : resolvedCommon
      }
    }
    if (!repoDir) {
      return {
        ok: false,
        removed: false,
        error: 'Unable to determine parent Git repository for worktree'
      }
    }

    try {
      const args = ['worktree', 'remove']
      if (options?.force) args.push('--force')
      args.push(resolved)
      await runGit(repoDir, args, 20_000)
      await this.removeRegistryByPath(resolved)
      return { ok: true, removed: true }
    } catch (err) {
      const stderr = (err as { stderr?: string })?.stderr?.trim()
      return {
        ok: false,
        removed: false,
        error: stderr || (err instanceof Error ? err.message : String(err))
      }
    }
  }

  private async detectDefaultBranch(repoDir: string): Promise<string | null> {
    const originHead = await tryGit(repoDir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
    if (originHead) return originHead.replace(/^origin\//, '')
    for (const candidate of ['main', 'master']) {
      if (await tryGit(repoDir, ['show-ref', '--verify', `refs/heads/${candidate}`])) {
        return candidate
      }
    }
    return null
  }

  private async findWorktreeForBranch(repoDir: string, branch: string): Promise<string | null> {
    const out = await tryGit(repoDir, ['worktree', 'list', '--porcelain'])
    if (!out) return null
    let currentPath: string | null = null
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) {
        currentPath = path.resolve(line.slice('worktree '.length).trim())
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim()
        if (ref === `refs/heads/${branch}` && currentPath) {
          return currentPath
        }
      } else if (!line.trim()) {
        currentPath = null
      }
    }
    return null
  }

  private async upsertRegistryEntry(
    key: string,
    data: Omit<PersistedWorktreeEntry, 'key' | 'createdAt' | 'updatedAt'>
  ): Promise<void> {
    const now = new Date().toISOString()
    const existing = this.registry.get(key)
    this.registry.set(key, {
      key,
      ...data,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    })
    await atomicWriteJson(this.registryFile, Array.from(this.registry.values()))
  }

  private async removeRegistryByPath(resolvedPath: string): Promise<void> {
    let changed = false
    for (const [k, v] of this.registry.entries()) {
      if (path.resolve(v.worktreePath) === resolvedPath) {
        this.registry.delete(k)
        changed = true
      }
    }
    if (changed) {
      await atomicWriteJson(this.registryFile, Array.from(this.registry.values()))
    }
  }
}
