import {
  deriveMyRequirementPerspective,
  deriveRequirementFlowSummary,
  deriveRequirementStatus,
  deriveStageActions,
  findDefaultContractChangeTargets,
  findDefaultHandoffTarget,
  getContractChangeTargetCandidates,
  getHandoffTargetCandidates,
  getPendingChangesForUser,
  getStageAssigneeIds,
  isPendingChangeNotification,
  isStageAssignedToUser,
  orderStages,
  resolveHandoffKind,
  resolveStageTransition,
  type DerivedRequirementStatus,
  type MyRequirementPerspective,
  type MyRequirementTaskStatus,
  type Requirement,
  type RequirementFlowPhase,
  type RequirementFlowSummary,
  type RequirementStage,
  type RequirementStageInput,
  type RequirementStageStatus,
  type RequirementTemplate,
  type RequirementTemplateStageDefInput,
  type StageActionSet,
  type StageUiAction
} from '@tboat/protocol'

export {
  deriveMyRequirementPerspective,
  deriveRequirementFlowSummary,
  deriveStageActions,
  findDefaultContractChangeTargets,
  findDefaultHandoffTarget,
  getContractChangeTargetCandidates,
  getHandoffTargetCandidates,
  getPendingChangesForUser,
  getStageAssigneeIds,
  isPendingChangeNotification,
  isStageAssignedToUser,
  orderStages,
  resolveHandoffKind,
  resolveStageTransition,
  type MyRequirementPerspective,
  type MyRequirementTaskStatus,
  type RequirementFlowPhase,
  type RequirementFlowSummary,
  type StageActionSet,
  type StageUiAction
}

export interface EditablePipelineStage {
  localKey: string
  /** Stable across reordering, including stages that have no server ID yet. */
  dependsOnKeys: string[]
  id?: string
  name: string
  status: RequirementStageStatus
  assigneeUserId: string
  assigneeUserIds: string[]
  assigneeFromOwner?: boolean
  mandatorySkillIds: string[]
  handoffPromptHint: string | null
}

export type RequirementFlowTranslationKey =
  | 'req.flow.notStarted'
  | 'req.flow.stageActive'
  | 'req.flow.stageBlocked'
  | 'req.flow.doneWaitingNext'
  | 'req.flow.allDone'
  | 'req.flow.canceled'
  | 'req.boardStatus.review'
  | 'req.myStatus.taskAlert'
  | 'req.myStatus.changeAlert'

let stageKeySeq = 0

export function makeStageLocalKey(prefix = 'st'): string {
  stageKeySeq += 1
  return `${prefix}-${Date.now()}-${stageKeySeq}`
}

export function formatStepNo(num: number): string {
  return String(num).padStart(2, '0')
}

export function orderTemplateStages<T extends { stepIndex?: number | null }>(
  stages: ReadonlyArray<T>
): T[] {
  if (stages.length === 0) return []
  return stages
    .map((stage, originalIndex) => ({
      stage,
      order:
        typeof stage.stepIndex === 'number' && Number.isFinite(stage.stepIndex)
          ? stage.stepIndex
          : originalIndex,
      originalIndex
    }))
    .sort((a, b) => a.order - b.order || a.originalIndex - b.originalIndex)
    .map((entry) => entry.stage)
}

export function getRequirementDerivedStatus(
  req: Pick<Requirement, 'stages'> & Partial<Pick<Requirement, 'canceledAt' | 'latestHandoffs'>>
): DerivedRequirementStatus {
  return deriveRequirementStatus(req.stages, {
    canceled: Boolean(req.canceledAt),
    handoffs: req.latestHandoffs
  })
}

export function formatRequirementFlowText(
  stages: ReadonlyArray<RequirementStage>,
  t: (key: RequirementFlowTranslationKey, params?: Record<string, string | number>) => string,
  options?: { emptyFallback?: string; canceled?: boolean; handoffs?: Requirement['latestHandoffs'] }
): string {
  const summary = deriveRequirementFlowSummary(stages, options)
  switch (summary.phase) {
    case 'canceled':
      return t('req.flow.canceled')
    case 'empty':
      return options?.emptyFallback ?? ''
    case 'not_started':
      return summary.nextPendingStage
        ? t('req.flow.notStarted', { stage: summary.nextPendingStage.name })
        : (options?.emptyFallback ?? '')
    case 'active':
      if (summary.activeStages.length === 0) {
        if (options?.handoffs?.some((h) => h.dispatchStatus === 'awaiting_review')) {
          return t('req.boardStatus.review')
        }
        const hasOpenChanges = options?.handoffs?.some(
          (h) => h.handoffKind === 'contract_change' && (h.dispatchStatus === 'pending' || h.dispatchStatus === 'in_progress')
        )
        return t(hasOpenChanges ? 'req.myStatus.changeAlert' : 'req.myStatus.taskAlert')
      }
      return summary.activeStages
        .map((s) => t('req.flow.stageActive', { stage: s.name }))
        .join(' · ')
    case 'blocked':
      return summary.blockedStages
        .map((s) => t('req.flow.stageBlocked', { stage: s.name }))
        .join(' · ')
    case 'handed_off':
      if (summary.lastCompletedStage && summary.nextPendingStage) {
        return t('req.flow.doneWaitingNext', {
          doneStage: summary.lastCompletedStage.name,
          nextStage: summary.nextPendingStage.name
        })
      }
      if (summary.nextPendingStage) {
        return t('req.flow.notStarted', { stage: summary.nextPendingStage.name })
      }
      return t('req.flow.allDone')
    case 'done':
      return t('req.flow.allDone')
  }
}

function normalizeEditableAssigneeIds(
  assigneeUserIds?: ReadonlyArray<string> | null,
  assigneeUserId?: string | null
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of assigneeUserIds ?? []) {
    if (typeof id === 'string' && id.trim().length > 0 && !seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  if (typeof assigneeUserId === 'string' && assigneeUserId.trim().length > 0 && !seen.has(assigneeUserId)) {
    seen.add(assigneeUserId)
    out.push(assigneeUserId)
  }
  return out
}

export function createEditableStage(
  opts?: Partial<Omit<EditablePipelineStage, 'localKey'>>
): EditablePipelineStage {
  const ids = normalizeEditableAssigneeIds(opts?.assigneeUserIds, opts?.assigneeUserId)
  return {
    localKey: makeStageLocalKey('st'),
    dependsOnKeys: opts?.dependsOnKeys ? [...opts.dependsOnKeys] : [],
    id: opts?.id,
    name: opts?.name ?? '',
    status: opts?.status ?? 'pending',
    assigneeUserId: ids[0] ?? '',
    assigneeUserIds: ids,
    ...(opts?.assigneeFromOwner && { assigneeFromOwner: true }),
    mandatorySkillIds: opts?.mandatorySkillIds ? [...opts.mandatorySkillIds] : [],
    handoffPromptHint: opts?.handoffPromptHint ?? null
  }
}

export function appendEditableStage(
  rows: ReadonlyArray<EditablePipelineStage>,
  opts?: {
    defaultStatus?: RequirementStageStatus
    defaultAssigneeUserId?: string
    name?: string
  }
): EditablePipelineStage[] {
  const added = createEditableStage({
    name: opts?.name ?? '',
    status: opts?.defaultStatus ?? 'pending',
    assigneeUserId: opts?.defaultAssigneeUserId ?? ''
  })
  return [...rows, added]
}

export function canMoveEditableStage(
  rows: ReadonlyArray<EditablePipelineStage>,
  index: number,
  direction: -1 | 1
): boolean {
  const left = rows[Math.min(index, index + direction)]
  const right = rows[Math.max(index, index + direction)]
  return Boolean(left && right && !right.dependsOnKeys.includes(left.localKey))
}

export function moveEditableStage(
  rows: ReadonlyArray<EditablePipelineStage>,
  localKey: string,
  direction: -1 | 1
): EditablePipelineStage[] {
  const idx = rows.findIndex((r) => r.localKey === localKey)
  const targetIdx = idx + direction
  if (!canMoveEditableStage(rows, idx, direction)) {
    return [...rows]
  }
  const next = [...rows]
  const [moved] = next.splice(idx, 1)
  if (!moved) return [...rows]
  next.splice(targetIdx, 0, moved)
  return next
}

export function removeEditableStage(
  rows: ReadonlyArray<EditablePipelineStage>,
  localKey: string
): EditablePipelineStage[] {
  if (rows.length <= 1 || rows.some((r) => r.dependsOnKeys.includes(localKey))) return [...rows]
  return rows.filter((r) => r.localKey !== localKey)
}

function dependencyPositions(row: EditablePipelineStage, rows: EditablePipelineStage[]): number[] {
  return rows.flatMap((stage, index) => row.dependsOnKeys.includes(stage.localKey) ? [index] : [])
}

/** Structural edits never replay progress from a local draft. */
export function toRequirementStageInputs(
  rows: ReadonlyArray<EditablePipelineStage>,
  mode: 'create' | 'edit' = 'create'
): RequirementStageInput[] {
  const filtered = rows.filter((r) => r.id || r.name.trim().length > 0)
  return filtered.map((r, idx) => {
    const ids = normalizeEditableAssigneeIds(r.assigneeUserIds, r.assigneeUserId)
    return {
      ...(r.id ? { id: r.id } : {}),
      name: r.name.trim(),
      position: idx,
      dependsOnPositions: dependencyPositions(r, filtered),
      ...(mode === 'create' || !r.id ? { status: r.status } : {}),
      assigneeUserId: ids[0] ?? null,
      assigneeUserIds: ids,
      mandatorySkillIds: r.mandatorySkillIds,
      handoffPromptHint: r.handoffPromptHint
    }
  })
}

export function toTemplateStageDefs(
  rows: ReadonlyArray<EditablePipelineStage>
): RequirementTemplateStageDefInput[] {
  const filtered = rows.filter((r) => r.name.trim().length > 0)
  return filtered.map((r, idx) => {
    const ids = r.assigneeFromOwner ? [] : normalizeEditableAssigneeIds(r.assigneeUserIds, r.assigneeUserId)
    return {
      name: r.name.trim(),
      stepIndex: idx,
      dependsOnPositions: dependencyPositions(r, filtered),
      assigneeUserId: ids[0] ?? null,
      assigneeUserIds: ids,
      ...(r.assigneeFromOwner && { assigneeFromOwner: true }),
      mandatorySkillIds: r.mandatorySkillIds,
      handoffPromptHint: r.handoffPromptHint
    }
  })
}

export function editableStagesFromTemplate(
  template: RequirementTemplate,
  fallbackFirstStepAssigneeId = ''
): EditablePipelineStage[] {
  const ordered = orderTemplateStages(template.stages)
  const result: EditablePipelineStage[] = ordered.map((s, idx) => {
    const rawIds = normalizeEditableAssigneeIds(s.assigneeUserIds, s.assigneeUserId)
    const ids =
      rawIds.length > 0
        ? rawIds
        : (s.assigneeFromOwner || idx === 0) && fallbackFirstStepAssigneeId
          ? [fallbackFirstStepAssigneeId]
          : []
    return createEditableStage({
      name: s.name,
      status: 'pending',
      assigneeUserId: ids[0] ?? '',
      assigneeUserIds: ids,
      assigneeFromOwner: !rawIds.length && s.assigneeFromOwner,
      mandatorySkillIds: s.mandatorySkillIds ?? [],
      handoffPromptHint: s.handoffPromptHint ?? null
    })
  })
  for (const [index, stage] of ordered.entries()) {
    result[index].dependsOnKeys = (stage.dependsOnPositions ?? [])
      .filter((position) => position < index)
      .map((position) => result[position].localKey)
  }
  return result.length > 0
    ? result
    : [createEditableStage({ status: 'pending', assigneeUserId: fallbackFirstStepAssigneeId })]
}

export function editableStagesFromRequirement(req: Requirement): EditablePipelineStage[] {
  const ordered = orderStages(req.stages)
  return ordered.map((s) => {
    const ids = getStageAssigneeIds(s)
    return {
      localKey: s.id,
      dependsOnKeys: [...(s.dependsOnStageIds ?? [])],
      id: s.id,
      name: s.name,
      status: s.status,
      assigneeUserId: ids[0] ?? '',
      assigneeUserIds: ids,
      mandatorySkillIds: s.mandatorySkillIds || [],
      handoffPromptHint: s.handoffPromptHint ?? null
    }
  })
}
