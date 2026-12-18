import { boundProjectIds } from '../../shared/requirement-projects.js'
import { getUsageGitRemote } from '@tboat/connector'
import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { CollectRequirementGitRefsResult, Project, StageProjectBinding, WorktreeInfo } from '../../shared/types.js'

const execFileAsync = promisify(execFile)

const GIT_TIMEOUT_MS = 3_000
const MAX_CANDIDATE_REPOS = 5
const MAX_CHANGED_FILES = 40

interface GitExecOptions {
  cwd: string
}

async function runGitReadOnly(args: string[], opts: GitExecOptions): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: opts.cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
      windowsHide: true
    })
    return typeof stdout === 'string' ? stdout : String(stdout ?? '')
  } catch {
    return null
  }
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return trimmed
}

function parsePorcelainChangedFiles(stdout: string): string[] {
  const seen = new Set<string>()
  const files: string[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue
    let entry = rawLine.slice(3).trim()
    if (!entry) continue
    const renameIdx = entry.indexOf(' -> ')
    if (renameIdx >= 0) {
      entry = entry.slice(renameIdx + 4).trim()
    }
    const clean = unquoteGitPath(entry)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    files.push(clean)
    if (files.length >= MAX_CHANGED_FILES) break
  }
  return files
}

function parseNameOnlyFiles(stdout: string): string[] {
  const seen = new Set<string>()
  const files: string[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const clean = unquoteGitPath(rawLine)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    files.push(clean)
    if (files.length >= MAX_CHANGED_FILES) break
  }
  return files
}

async function inspectGitRepoDir(
  dir: string
): Promise<CollectRequirementGitRefsResult['gitRefs'][number] | null> {
  try {
    await access(dir)
  } catch {
    return null
  }

  const branchOut = await runGitReadOnly(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir })
  if (branchOut === null) return null
  let branch = branchOut.trim()
  const shaOut = await runGitReadOnly(['rev-parse', 'HEAD'], { cwd: dir })
  const commitSha = shaOut?.trim() || null

  if (!branch || branch === 'HEAD') {
    if (commitSha) {
      branch = `detached@${commitSha.slice(0, 7)}`
    } else {
      return null
    }
  }

  const statusOut = await runGitReadOnly(['status', '--porcelain'], { cwd: dir })
  let changedFiles = statusOut ? parsePorcelainChangedFiles(statusOut) : []

  if (changedFiles.length === 0 && commitSha) {
    const diffOut = await runGitReadOnly(['diff', '--name-only', 'HEAD~1', 'HEAD'], { cwd: dir })
    if (diffOut !== null) {
      changedFiles = parseNameOnlyFiles(diffOut)
    } else {
      // Initial commit without HEAD~1: list files introduced in the root commit
      const rootOut = await runGitReadOnly(
        ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', 'HEAD'],
        { cwd: dir }
      )
      if (rootOut !== null) {
        changedFiles = parseNameOnlyFiles(rootOut)
      }
    }
  }

  const gitRemote = await getUsageGitRemote(dir)
  return {
    branch,
    ...(gitRemote ? { gitRemote } : {}),
    ...(commitSha ? { commitSha } : {}),
    changedFiles: changedFiles.slice(0, MAX_CHANGED_FILES)
  }
}

export interface CollectRequirementGitRefsDeps {
  requirementId: string
  stageId?: string | null
  projectId?: string | null
  worktreeManager?: {
    listWorktrees: () => Promise<WorktreeInfo[]>
    getStageBindings: () => Promise<Record<string, StageProjectBinding>>
  } | null
  projectStore?: {
    get?: (id: string) => Promise<Project | null>
    list: () => Promise<Project[]>
  } | null
  extraCandidatePaths?: string[]
}

/**
 * Safe, zero-LLM local Git/worktree metadata collector for requirement workflow cards.
 * Never throws on non-git directories, missing directories, or missing `git` binary.
 */
export async function collectRequirementGitRefs(
  params: CollectRequirementGitRefsDeps
): Promise<CollectRequirementGitRefsResult> {
  const candidates: Array<{
    dir: string
    source: string
    projectId: string | null
    isWorktree: boolean
  }> = []
  const seenDirs = new Set<string>()
  const pushCandidate = (
    rawPath: string | null | undefined,
    source: string,
    projectId: string | null = null,
    isWorktree = false
  ): void => {
    if (!rawPath || !rawPath.trim()) return
    const resolved = path.resolve(rawPath.trim())
    if (seenDirs.has(resolved)) return
    seenDirs.add(resolved)
    candidates.push({ dir: resolved, source, projectId, isWorktree })
  }

  try {
    const [worktrees, stageBindings, projects] = await Promise.all([
      params.worktreeManager?.listWorktrees().catch(() => [] as WorktreeInfo[]) ?? Promise.resolve([] as WorktreeInfo[]),
      params.worktreeManager?.getStageBindings().catch(() => ({} as Record<string, StageProjectBinding>)) ??
        Promise.resolve({} as Record<string, StageProjectBinding>),
      params.projectStore?.list().catch(() => [] as Project[]) ?? Promise.resolve([] as Project[])
    ])

    const projectsById = new Map(projects.map((p) => [p.id, p]))
    const projectIdByFolder = new Map<string, string>()
    for (const p of projects) {
      if (p.folderPath?.trim()) {
        projectIdByFolder.set(path.resolve(p.folderPath.trim()), p.id)
      }
    }
    const reqWorktrees = worktrees.filter((wt) => wt.requirementId === params.requirementId)

    // 1. Prioritize stage-bound project's worktree (falling back to project folder only if worktree fails)
    const stageBinding = params.stageId ? stageBindings[params.stageId] : undefined
    for (const stageBoundProjectId of boundProjectIds(stageBinding)) {
      const matchedWt = reqWorktrees.find((wt) => wt.projectId === stageBoundProjectId)
      if (matchedWt) {
        pushCandidate(matchedWt.worktreePath, 'stage_worktree', stageBoundProjectId, true)
      }
      const proj = projectsById.get(stageBoundProjectId)
      if (proj && !proj.archived) {
        pushCandidate(proj.folderPath, 'stage_binding', stageBoundProjectId, false)
      }
    }

    // 2. Explicit projectId (prefer requirement worktree for that project first, then repo folder fallback)
    if (params.projectId) {
      const matchedWt = reqWorktrees.find((wt) => wt.projectId === params.projectId)
      if (matchedWt) {
        pushCandidate(matchedWt.worktreePath, 'project_worktree', params.projectId, true)
      }
      const proj =
        projectsById.get(params.projectId) ??
        (params.projectStore?.get
          ? await params.projectStore.get(params.projectId).catch(() => null)
          : null)
      if (proj && !proj.archived) {
        pushCandidate(proj.folderPath, 'project', proj.id, false)
      }
    }

    // 3. Remaining active worktrees for this requirement
    for (const wt of reqWorktrees) {
      pushCandidate(wt.worktreePath, 'requirement_worktree', wt.projectId, true)
    }

    // 4. Other stage bindings under this requirement (base repo fallback when no worktree exists for that project)
    for (const binding of Object.values(stageBindings)) {
      if (binding.requirementId !== params.requirementId || !binding.localProjectId) continue
      for (const id of boundProjectIds(binding)) {
        const proj = projectsById.get(id)
        if (proj && !proj.archived) pushCandidate(proj.folderPath, 'requirement_binding', proj.id, false)
      }
    }

    // 5. Caller-provided extra paths (e.g., dev session workspacePath)
    for (const extra of params.extraCandidatePaths ?? []) {
      const resolved = extra?.trim() ? path.resolve(extra.trim()) : null
      const matchedProjId = resolved ? (projectIdByFolder.get(resolved) ?? null) : null
      pushCandidate(extra, 'workspace', matchedProjId, false)
    }

    const gitRefs: CollectRequirementGitRefsResult['gitRefs'] = []
    const coveredProjectIds = new Set<string>()
    let primarySource: string | null = null
    let inspectedCount = 0

    for (const candidate of candidates) {
      if (gitRefs.length >= MAX_CANDIDATE_REPOS || inspectedCount >= MAX_CANDIDATE_REPOS * 2) {
        break
      }
      // Deduplicate per projectId: once a valid gitRef has been collected from an active worktree
      // (or higher-priority path) for this project, skip its base repo folder so `main` is never duplicated.
      if (candidate.projectId && coveredProjectIds.has(candidate.projectId)) {
        continue
      }
      inspectedCount += 1
      const ref = await inspectGitRepoDir(candidate.dir)
      if (!ref) continue
      if (candidate.projectId) {
        coveredProjectIds.add(candidate.projectId)
      }
      if (!primarySource) primarySource = candidate.source
      gitRefs.push(ref)
    }

    return {
      ok: true,
      gitRefs,
      source: primarySource
    }
  } catch {
    return {
      ok: true,
      gitRefs: [],
      source: null
    }
  }
}
