import assert from 'node:assert/strict'
import test from 'node:test'
import {
  deriveMyRequirementPerspective,
  findDefaultCompletionTarget,
  findDefaultCompletionTargets,
  findDefaultReworkTarget,
  getCompletionTargetCandidates,
  getPendingActionableForStage,
  getReworkTargetCandidates,
  getSelfContinuation,
  type RequirementNotification,
  type RequirementStage,
  type RequirementTemplate,
  type StageHandoff
} from '@tboat/protocol'
import { t } from '../src/renderer/i18n/index.js'
import {
  appendEditableStage,
  createEditableStage,
  deriveStageActions,
  editableStagesFromRequirement,
  editableStagesFromTemplate,
  findDefaultContractChangeTargets,
  findDefaultHandoffTarget,
  formatRequirementFlowText,
  formatStepNo,
  getContractChangeTargetCandidates,
  getHandoffTargetCandidates,
  getPendingChangesForUser,
  getRequirementDerivedStatus,
  isPendingChangeNotification,
  moveEditableStage,
  orderStages,
  orderTemplateStages,
  removeEditableStage,
  toRequirementStageInputs,
  toTemplateStageDefs
} from '../src/renderer/lib/requirement-pipeline.js'

function makeStage(
  partial: Partial<RequirementStage> & { id: string; name: string; position: number }
): RequirementStage {
  return {
    id: partial.id,
    requirementId: partial.requirementId ?? 'req-1',
    teamId: partial.teamId ?? 'team-1',
    name: partial.name,
    position: partial.position,
    stepIndex: partial.stepIndex ?? partial.position,
    status: partial.status ?? 'pending',
    assigneeUserId: partial.assigneeUserId ?? null,
    assigneeDisplayName: partial.assigneeDisplayName ?? null,
    ...(partial.dependsOnStageIds ? { dependsOnStageIds: partial.dependsOnStageIds } : {}),
    mandatorySkillIds: partial.mandatorySkillIds ?? [],
    handoffPromptHint: partial.handoffPromptHint ?? null,
    createdAt: partial.createdAt ?? '2026-01-01T00:00:00.000Z',
    updatedAt: partial.updatedAt ?? '2026-01-01T00:00:00.000Z'
  }
}

test('createEditableStage, appendEditableStage, and editableStagesFromTemplate maintain flat pending stages without stepIndex', () => {
  const first = createEditableStage({ name: '后端', assigneeUserId: 'u1' })
  assert.equal(first.status, 'pending')

  let rows = [first]
  rows = appendEditableStage(rows, { name: '前端', defaultAssigneeUserId: 'u2' })
  rows = appendEditableStage(rows, { name: '测试', defaultAssigneeUserId: 'u3' })

  assert.deepEqual(
    rows.map((r) => ({ name: r.name, status: r.status })),
    [
      { name: '后端', status: 'pending' },
      { name: '前端', status: 'pending' },
      { name: '测试', status: 'pending' }
    ]
  )

  // New stages (no id) send status: 'pending' and omit stepIndex
  const inputs = toRequirementStageInputs(rows)
  assert.deepEqual(
    inputs.map((i) => ({
      name: i.name,
      position: i.position,
      status: i.status,
      hasStepIndex: 'stepIndex' in i
    })),
    [
      { name: '后端', position: 0, status: 'pending', hasStepIndex: false },
      { name: '前端', position: 1, status: 'pending', hasStepIndex: false },
      { name: '测试', position: 2, status: 'pending', hasStepIndex: false }
    ]
  )

  const defs = toTemplateStageDefs(rows)
  assert.deepEqual(
    defs.map((d) => ({ name: d.name, stepIndex: d.stepIndex })),
    [
      { name: '后端', stepIndex: 0 },
      { name: '前端', stepIndex: 1 },
      { name: '测试', stepIndex: 2 }
    ]
  )

  const fakeTpl: RequirementTemplate = {
    id: 'tpl-1',
    teamId: 'team-1',
    name: 'Full-stack',
    description: null,
    stages: defs.map((d) => ({
      name: d.name,
      stepIndex: d.stepIndex ?? 0,
      assigneeUserId: d.assigneeUserId ?? null,
      mandatorySkillIds: d.mandatorySkillIds ?? [],
      handoffPromptHint: d.handoffPromptHint ?? null
    })),
    createdByUserId: 'u1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
  const hydrated = editableStagesFromTemplate(fakeTpl)
  assert.deepEqual(
    hydrated.map((h) => ({ name: h.name, status: h.status })),
    [
      { name: '后端', status: 'pending' },
      { name: '前端', status: 'pending' },
      { name: '测试', status: 'pending' }
    ]
  )
})

test('toRequirementStageInputs omits status for existing stages and sends pending for newly added stages', () => {
  const existing = editableStagesFromRequirement({
    id: 'req-1',
    teamId: 'team-1',
    sprintId: null,
    code: 'REQ-1',
    title: 'Checkout flow',
    prdContent: '',
    prdLinks: [],
    boardStatus: 'in_progress',
    priority: 'medium',
    ownerUserId: 'u1',
    ownerDisplayName: 'Alice',
    departmentId: null,
    groupSessionId: null,
    position: 0,
    stages: [
      makeStage({ id: 's2', name: '前端', position: 1, status: 'active', assigneeUserId: 'u2' }),
      makeStage({ id: 's1', name: '后端', position: 0, status: 'done', assigneeUserId: 'u1' })
    ],
    latestHandoffs: [],
    createdByUserId: 'u1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  })

  assert.deepEqual(
    existing.map((r) => ({ id: r.id, name: r.name, status: r.status })),
    [
      { id: 's1', name: '后端', status: 'done' },
      { id: 's2', name: '前端', status: 'active' }
    ]
  )

  const withAdded = appendEditableStage(existing, { name: '验收', defaultAssigneeUserId: 'u3' })
  const payload = toRequirementStageInputs(withAdded)
  assert.equal(payload.length, 3)
  assert.equal(payload[0]!.id, 's1')
  assert.equal(payload[0]!.status, 'done')
  assert.equal('stepIndex' in payload[0]!, false)
  assert.equal(payload[1]!.id, 's2')
  assert.equal(payload[1]!.status, 'active')
  assert.equal(payload[2]!.id, undefined)
  assert.equal(payload[2]!.status, 'pending')
  assert.equal(payload[2]!.position, 2)
})

test('moveEditableStage and removeEditableStage maintain clean sequential stage order', () => {
  let rows = [createEditableStage({ name: '后端', assigneeUserId: 'u1' })]
  rows = appendEditableStage(rows, { name: '前端', defaultAssigneeUserId: 'u2' })
  rows = appendEditableStage(rows, { name: '测试', defaultAssigneeUserId: 'u3' })

  // Boundary move up on first row is a safe no-op
  assert.deepEqual(
    moveEditableStage(rows, rows[0]!.localKey, -1).map((r) => r.name),
    ['后端', '前端', '测试']
  )

  // Move '前端' up ahead of '后端'
  const reordered = moveEditableStage(rows, rows[1]!.localKey, -1)
  assert.deepEqual(
    toRequirementStageInputs(reordered).map((i) => ({
      name: i.name,
      position: i.position
    })),
    [
      { name: '前端', position: 0 },
      { name: '后端', position: 1 },
      { name: '测试', position: 2 }
    ]
  )

  // Remove middle stage -> remaining stages compact cleanly to 0, 1
  const afterRemove = removeEditableStage(reordered, reordered[1]!.localKey)
  assert.deepEqual(
    toRequirementStageInputs(afterRemove).map((i) => ({
      name: i.name,
      position: i.position
    })),
    [
      { name: '前端', position: 0 },
      { name: '测试', position: 1 }
    ]
  )

  assert.equal(formatStepNo(1), '01')
  assert.equal(formatStepNo(12), '12')
})

test('formatRequirementFlowText formats every phase from deriveRequirementFlowSummary consistently', () => {
  const tZh = (key: Parameters<typeof t>[0], params?: Record<string, string | number>) =>
    t(key, params, 'zh-CN')
  const tEn = (key: Parameters<typeof t>[0], params?: Record<string, string | number>) =>
    t(key, params, 'en')

  // 0 non-skipped stages -> empty string or optional fallback
  assert.equal(formatRequirementFlowText([], tZh), '')
  assert.equal(formatRequirementFlowText([], tZh, { emptyFallback: '待开始' }), '待开始')
  assert.equal(
    formatRequirementFlowText([makeStage({ id: 's1', name: '跳过', position: 0, status: 'skipped' })], tZh),
    ''
  )

  // Newly created requirement: all pending -> 后端未开始
  const allPending = [
    makeStage({ id: 's1', name: '后端', position: 0, status: 'pending' }),
    makeStage({ id: 's2', name: '前端', position: 1, status: 'pending' }),
    makeStage({ id: 's3', name: '测试', position: 2, status: 'pending' })
  ]
  assert.equal(formatRequirementFlowText(allPending, tZh), '后端未开始')
  assert.equal(
    formatRequirementFlowText(
      [
        makeStage({ id: 's1', name: 'Backend', position: 0, status: 'pending' }),
        makeStage({ id: 's2', name: 'Frontend', position: 1, status: 'pending' })
      ],
      tEn
    ),
    'Backend not started'
  )

  // Single active stage -> 后端进行中
  assert.equal(
    formatRequirementFlowText(
      [
        makeStage({ id: 's1', name: '后端', position: 0, status: 'active' }),
        makeStage({ id: 's2', name: '前端', position: 1, status: 'pending' }),
        makeStage({ id: 's3', name: '测试', position: 2, status: 'pending' })
      ],
      tZh
    ),
    '后端进行中'
  )

  // Emergent parallel active stages -> 后端进行中 · 前端进行中
  assert.equal(
    formatRequirementFlowText(
      [
        makeStage({ id: 's2', name: '前端', position: 1, status: 'active' }),
        makeStage({ id: 's1', name: '后端', position: 0, status: 'active' }),
        makeStage({ id: 's3', name: '测试', position: 2, status: 'pending' })
      ],
      tZh
    ),
    '后端进行中 · 前端进行中'
  )
  assert.equal(
    formatRequirementFlowText(
      [
        makeStage({ id: 's1', name: 'Backend', position: 0, status: 'active' }),
        makeStage({ id: 's2', name: 'Frontend', position: 1, status: 'active' })
      ],
      tEn
    ),
    'Backend in progress · Frontend in progress'
  )

  // Upstream done, downstream not started yet -> 后端已完成 · 前端待开始
  assert.equal(
    formatRequirementFlowText(
      [
        makeStage({ id: 's1', name: '后端', position: 0, status: 'done' }),
        makeStage({ id: 's2', name: '前端', position: 1, status: 'pending' }),
        makeStage({ id: 's3', name: '测试', position: 2, status: 'pending' })
      ],
      tZh
    ),
    '后端已完成 · 前端待开始'
  )

  // All non-skipped done -> 全部已完成
  assert.equal(
    formatRequirementFlowText(
      [
        makeStage({ id: 's1', name: '后端', position: 0, status: 'done' }),
        makeStage({ id: 's2', name: '前端', position: 1, status: 'done' }),
        makeStage({ id: 's3', name: '测试', position: 2, status: 'skipped' })
      ],
      tZh
    ),
    '全部已完成'
  )
  assert.equal(
    formatRequirementFlowText(
      [
        makeStage({ id: 's1', name: 'Backend', position: 0, status: 'done' }),
        makeStage({ id: 's2', name: 'Frontend', position: 1, status: 'done' })
      ],
      tEn
    ),
    'All stages completed'
  )
})

test('protocol flow integration: orderStages, derived status, stage actions, handoff targets, and pending changes', () => {
  const stages = [
    makeStage({ id: 's2', name: '测试', position: 2, status: 'pending', assigneeUserId: 'u3' }),
    makeStage({ id: 's0', name: '后端', position: 0, status: 'done', assigneeUserId: 'u1' }),
    makeStage({ id: 's1', name: '前端', position: 1, status: 'active', assigneeUserId: 'u2' }),
    makeStage({ id: 's3', name: '跳过项', position: 3, status: 'skipped', assigneeUserId: 'u4' })
  ]

  assert.deepEqual(
    orderStages(stages).map((s) => s.name),
    ['后端', '前端', '测试', '跳过项']
  )
  assert.deepEqual(
    orderTemplateStages([
      { name: 'QA', stepIndex: 2 },
      { name: 'BE', stepIndex: 0 },
      { name: 'FE', stepIndex: 1 }
    ]).map((s) => s.name),
    ['BE', 'FE', 'QA']
  )

  // Derived status always delegates purely to deriveRequirementStatus (empty stages -> todo)
  assert.equal(getRequirementDerivedStatus({ stages: [] }), 'todo')
  assert.equal(
    getRequirementDerivedStatus({
      stages: [makeStage({ id: 'a', name: 'A', position: 0, status: 'pending' })]
    }),
    'todo'
  )
  assert.equal(getRequirementDerivedStatus({ stages }), 'in_progress')
  assert.equal(
    getRequirementDerivedStatus({
      stages: [
        makeStage({ id: 'a', name: 'A', position: 0, status: 'done' }),
        makeStage({ id: 'b', name: 'B', position: 1, status: 'skipped' })
      ]
    }),
    'done'
  )

  // deriveStageActions drives button visibility consistently
  const feActions = deriveStageActions(stages[2]!, 'u2')
  assert.equal(feActions.isMine, true)
  assert.equal(feActions.primary, 'complete')
  assert.deepEqual(feActions.secondary, ['block', 'dispatch', 'rework', 'push_change', 'skip'])

  const skippedActions = deriveStageActions(stages[3]!, 'u1')
  assert.equal(skippedActions.isMine, false)
  assert.equal(skippedActions.primary, 'restore')
  assert.deepEqual(skippedActions.secondary, [])

  // Handoff targets: downstream open stages only (excludes upstream done & skipped)
  assert.deepEqual(
    getHandoffTargetCandidates(stages, 's1').map((s) => s.id),
    ['s2']
  )
  assert.equal(findDefaultHandoffTarget(stages, 's1')?.id, 's2')
  assert.equal(findDefaultHandoffTarget(stages, 's2'), null)

  // Contract change targets: any other non-skipped stage
  assert.deepEqual(
    getContractChangeTargetCandidates(stages, 's1').map((s) => s.id),
    ['s0', 's2']
  )
  assert.deepEqual(
    findDefaultContractChangeTargets(stages, 's1').map((s) => s.id),
    ['s2']
  )

  // Pending change notifications canonical detection & newest-first ordering
  const notifs: RequirementNotification[] = [
    {
      id: 'n-old',
      teamId: 'team-1',
      recipientUserId: 'u2',
      requirementId: 'req-1',
      stageId: 's1',
      kind: 'contract_change',
      title: 'Old change',
      body: '',
      payload: {},
      actionStatus: 'pending',
      createdAt: '2026-01-01T01:00:00.000Z'
    },
    {
      id: 'n-new',
      teamId: 'team-1',
      recipientUserId: 'u2',
      requirementId: 'req-1',
      stageId: 's1',
      kind: 'contract_change',
      title: 'New change',
      body: '',
      payload: {},
      actionStatus: 'pending',
      createdAt: '2026-01-01T02:00:00.000Z'
    },
    {
      id: 'n-ignored',
      teamId: 'team-1',
      recipientUserId: 'u2',
      requirementId: 'req-1',
      stageId: 's1',
      kind: 'contract_change',
      title: 'Ignored change',
      body: '',
      payload: {},
      actionStatus: 'ignored',
      createdAt: '2026-01-01T03:00:00.000Z'
    }
  ]
  assert.equal(isPendingChangeNotification(notifs[0]!), true)
  assert.equal(isPendingChangeNotification(notifs[2]!), false)
  assert.deepEqual(
    getPendingChangesForUser(notifs, 'req-1', 'u2').map((n) => n.id),
    ['n-new', 'n-old']
  )
})

test('closed-loop dispatch, rework targets, reply-back completion targeting, and per-stage pending alerts', () => {
  const stages: RequirementStage[] = [
    makeStage({ id: 'be', name: '后端', position: 0, status: 'active', assigneeUserId: 'u-full' }),
    makeStage({ id: 'fe', name: '前端', position: 1, status: 'done', assigneeUserId: 'u-full' }),
    makeStage({ id: 'qa', name: '测试', position: 2, status: 'active', assigneeUserId: 'u-qa' })
  ]

  assert.deepEqual(
    getReworkTargetCandidates(stages, 'qa').map((s) => s.id),
    ['be', 'fe']
  )
  assert.equal(findDefaultReworkTarget(stages, 'qa')?.id, 'fe')

  const dispatches: StageHandoff[] = [
    {
      id: 'h-bug-1',
      requirementId: 'req-1',
      teamId: 'team-1',
      fromStageId: 'qa',
      toStageId: 'be',
      version: 1,
      handoffKind: 'task_dispatch',
      dispatchStatus: 'in_progress',
      syncOnly: true,
      markdownContent: 'Fix total count',
      gitRefs: [],
      confirmedByUserId: 'u-qa',
      createdAt: '2026-01-01T05:00:00.000Z'
    }
  ]
  const completion = getCompletionTargetCandidates(stages, 'be', dispatches)
  assert.equal(completion.replyBackStageId, 'qa')
  assert.equal(findDefaultCompletionTarget(stages, 'be', dispatches)?.id, 'qa')

  const stageNotifs: RequirementNotification[] = [
    {
      id: 'n-be-task',
      teamId: 'team-1',
      recipientUserId: 'u-full',
      requirementId: 'req-1',
      stageId: 'be',
      kind: 'task_dispatched',
      title: 'Fix backend bug',
      body: '',
      payload: {},
      actionStatus: 'pending',
      createdAt: '2026-01-01T05:00:00.000Z'
    },
    {
      id: 'n-fe-rework',
      teamId: 'team-1',
      recipientUserId: 'u-full',
      requirementId: 'req-1',
      stageId: 'fe',
      kind: 'stage_rework',
      title: 'Rework frontend decimal',
      body: '',
      payload: {},
      actionStatus: 'pending',
      createdAt: '2026-01-01T06:00:00.000Z'
    }
  ]
  assert.deepEqual(
    getPendingActionableForStage(stageNotifs, 'req-1', 'be', 'u-full').map((n) => n.id),
    ['n-be-task']
  )
  assert.deepEqual(
    getPendingActionableForStage(stageNotifs, 'req-1', 'fe', 'u-full').map((n) => n.id),
    ['n-fe-rework']
  )
})

test('upstream dependsOnStageIds are non-blocking routing hints: downstream stages can always start, complete, unblock, reopen, and receive handoffs', () => {
  const design = makeStage({ id: 's-design', name: '方案设计', position: 0, status: 'pending', assigneeUserId: 'u-pm' })
  const backend = makeStage({
    id: 's-be',
    name: '后端开发',
    position: 1,
    status: 'pending',
    assigneeUserId: 'u-be',
    dependsOnStageIds: ['s-design']
  })
  const frontend = makeStage({
    id: 's-fe',
    name: '前端开发',
    position: 2,
    status: 'active',
    assigneeUserId: 'u-fe',
    dependsOnStageIds: ['s-design']
  })
  const qa = makeStage({
    id: 's-qa',
    name: '联调测试',
    position: 3,
    status: 'pending',
    assigneeUserId: 'u-qa',
    dependsOnStageIds: ['s-be', 's-fe']
  })
  const stages = [design, backend, frontend, qa]

  // Pending downstream stage with unfinished upstream dependencies MUST still allow start
  const beActions = deriveStageActions(backend, 'u-be', stages)
  assert.equal(beActions.can.start, true)
  assert.equal(beActions.primary, 'start')

  // Active downstream stage with unfinished upstream dependencies MUST still allow complete
  const feActions = deriveStageActions(frontend, 'u-fe', stages)
  assert.equal(feActions.can.complete, true)
  assert.equal(feActions.primary, 'complete')

  // Blocked & Done downstream stages with unfinished upstream dependencies MUST still allow unblock & reopen
  const blockedQa = { ...qa, status: 'blocked' as const }
  assert.equal(deriveStageActions(blockedQa, 'u-qa', [design, backend, frontend, blockedQa]).can.unblock, true)
  const doneQa = { ...qa, status: 'done' as const }
  assert.equal(deriveStageActions(doneQa, 'u-qa', [design, backend, frontend, doneQa]).can.reopen, true)

  // Default completion targets still use dependsOnStageIds for parallel fan-out routing
  assert.deepEqual(
    findDefaultCompletionTargets(stages, 's-design').map((s) => s.id),
    ['s-be', 's-fe']
  )
  assert.deepEqual(
    findDefaultCompletionTargets(stages, 's-fe').map((s) => s.id),
    ['s-qa']
  )

  // Receiving a handoff from one upstream stage surfaces hasUpstreamHandoff even while another upstream stage is still unfinished
  const partialUpstreamHandoff: StageHandoff = {
    id: 'h-fe-done',
    requirementId: 'req-1',
    teamId: 'team-1',
    fromStageId: 's-fe',
    toStageId: 's-qa',
    toStageIds: ['s-qa'],
    version: 1,
    handoffKind: 'stage_complete',
    syncOnly: false,
    markdownContent: 'Frontend ready for early testing',
    gitRefs: [],
    confirmedByUserId: 'u-fe',
    createdAt: '2026-01-01T05:00:00.000Z'
  }
  const qaPerspective = deriveMyRequirementPerspective(
    { id: 'req-1', stages: [design, backend, { ...frontend, status: 'done' }, qa], latestHandoffs: [partialUpstreamHandoff] },
    'u-qa'
  )
  assert.equal(qaPerspective.hasUpstreamHandoff, true)

  // Solo owner who starts Build before Plan finishes can still self-continue to Ship
  const soloStages = [
    makeStage({ id: 'plan', name: '规划', position: 0, status: 'pending', assigneeUserId: 'u-solo' }),
    makeStage({ id: 'build', name: '开发', position: 1, status: 'active', assigneeUserId: 'u-solo', dependsOnStageIds: ['plan'] }),
    makeStage({ id: 'ship', name: '发布', position: 2, status: 'pending', assigneeUserId: 'u-solo', dependsOnStageIds: ['build'] })
  ]
  assert.equal(
    getSelfContinuation({ stages: soloStages, latestHandoffs: [] }, 'build', 'u-solo')?.id,
    'ship'
  )
})
