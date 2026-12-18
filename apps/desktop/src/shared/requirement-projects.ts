import type { LocalSession, ProjectMount, StageProjectBinding } from './types.js'

type SessionProjects = Pick<LocalSession, 'projectId' | 'workspacePath' | 'worktreePath' | 'worktreeBranch' | 'additionalProjects'>

export function projectMounts(session: SessionProjects): ProjectMount[] {
  const { projectId, workspacePath, worktreePath, worktreeBranch, additionalProjects } = session
  return projectId ? [
    { projectId, workspacePath, worktreePath: worktreePath ?? null, worktreeBranch: worktreeBranch ?? null },
    ...additionalProjects ?? []
  ] : []
}

export function mountedSessionFields([primary, ...additionalProjects]: ProjectMount[]): SessionProjects {
  return {
    projectId: primary?.projectId ?? null,
    workspacePath: primary?.workspacePath ?? null,
    worktreePath: primary?.worktreePath ?? null,
    worktreeBranch: primary?.worktreeBranch ?? null,
    additionalProjects
  }
}

export function boundProjectIds(binding?: StageProjectBinding | null): string[] {
  return binding?.localProjectId ? [binding.localProjectId, ...binding.additionalProjectIds ?? []] : []
}

export function matchesStageProjects(session: SessionProjects, binding?: StageProjectBinding): boolean {
  if (!binding) return true
  const ids = boundProjectIds(binding)
  const mounts = projectMounts(session)
  return ids.length === mounts.length && mounts.every((m, index) => m.projectId === ids[index])
}
