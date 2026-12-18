import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { Requirement, RequirementGroupContextResponse, RequirementStage } from '@tboat/protocol'
import { isSafeAutoApproveWorkbenchMcpToolCall } from '../src/main/agents/agy-adapter.js'
import {
  buildStaticSessionStartRequirementBoardGuidance,
  LocalAgentEngine
} from '../src/main/agents/engine.js'
import type { AgentAdapter, AgentSendTurnParams } from '../src/main/agents/types.js'
import {
  selectDefaultStageForMigration,
  WorkbenchMcpServer
} from '../src/main/requirements/workbench-mcp-server.js'
import { DEFAULT_APP_SETTINGS } from '../src/main/settings/store.js'
import { PERSONAL_SPACE_KEY, SpaceManager } from '../src/main/spaces/manager.js'
import {
  classifyCodexTboatElicitation,
  isSafeNormalTurnCodexMcpToolCall
} from '../src/shared/knowledge-extraction.js'
import type {
  AgentKind,
  LocalSession,
  MigrateSessionToRequirementInput,
  MigrateSessionToRequirementResult,
  Project
} from '../src/shared/types.js'

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (true) {
    if (await predicate()) return
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function makeStage(overrides: Partial<RequirementStage> & { id: string; name: string; position: number }): RequirementStage {
  const now = '2026-04-01T00:00:00.000Z'
  return {
    requirementId: 'req-1',
    stepIndex: overrides.position,
    dependsOnStageIds: [],
    status: 'pending',
    assigneeUserId: null,
    assigneeDisplayName: null,
    assigneeUserIds: [],
    assignees: [],
    mandatorySkillIds: [],
    handoffPromptHint: null,
    blockedReason: null,
    startedAt: null,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

function makeRequirement(overrides: Partial<Requirement> = {}): Requirement {
  const now = '2026-04-01T00:00:00.000Z'
  return {
    id: 'req-1',
    teamId: 'team-1',
    sprintId: 'sprint-1',
    code: 'REQ-42',
    title: 'Support PDF export',
    prdContent: 'Add PDF export button and backend renderer.',
    prdLinks: [],
    boardStatus: 'todo',
    priority: 'medium',
    ownerUserId: 'user-me',
    ownerDisplayName: 'Me',
    departmentId: null,
    position: 0,
    createdByUserId: 'user-me',
    groupSessionId: 'grp-req-1',
    archivedAt: null,
    canceledAt: null,
    canceledReason: null,
    createdAt: now,
    updatedAt: now,
    stages: [
      makeStage({
        id: 'st-design',
        name: 'Design',
        position: 0,
        status: 'done',
        assigneeUserId: 'user-other',
        assigneeUserIds: ['user-other']
      }),
      makeStage({
        id: 'st-dev',
        name: 'Backend',
        position: 1,
        status: 'pending',
        assigneeUserId: 'user-me',
        assigneeUserIds: ['user-me']
      }),
      makeStage({
        id: 'st-qa',
        name: 'QA',
        position: 2,
        status: 'pending',
        assigneeUserId: 'user-qa',
        assigneeUserIds: ['user-qa']
      })
    ],
    latestHandoffs: [],
    ...overrides
  }
}

function makeGroupContext(req: Requirement): RequirementGroupContextResponse {
  const now = '2026-04-01T00:00:00.000Z'
  return {
    requirement: req,
    groupSession: {
      id: req.groupSessionId ?? 'grp-req-1',
      teamId: req.teamId,
      title: req.title,
      mode: 'group',
      sessionKind: 'requirement_group',
      requirementId: req.id,
      status: 'active',
      createdByUserId: req.createdByUserId ?? 'user-me',
      createdAt: now,
      updatedAt: now
    } as unknown as RequirementGroupContextResponse['groupSession'],
    messages: [],
    activeCards: [],
    latestMessageSeq: 0,
    totalMessages: 0,
    hasMore: false
  }
}

function makeLocalSession(overrides: Partial<LocalSession> = {}): LocalSession {
  const now = '2026-04-01T00:00:00.000Z'
  return {
    id: 'sess-1',
    spaceKey: 'enterprise/test_team-1',
    title: 'Discuss PDF export',
    titleSource: 'ai',
    agentType: 'codex',
    projectId: 'proj-1',
    pinned: false,
    workspacePath: '/tmp/proj-1',
    externalThreadId: 'thread-1',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    permissionMode: 'accept_edits',
    approvalMode: 'ask',
    status: 'running',
    planSteps: [],
    usage: null,
    draftText: '',
    queuedMessages: [],
    lastTurnDurationMs: null,
    messages: [],
    changedFiles: [],
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

test('Requirement board static guidance teaches proactive migration offer and explicit current-session migration', () => {
  const ordinaryGuidance = buildStaticSessionStartRequirementBoardGuidance(true)
  assert.ok(ordinaryGuidance.includes('workbench_migrate_current_session'))
  assert.match(ordinaryGuidance, /do NOT migrate silently/i)
  assert.match(ordinaryGuidance, /proactively ask whether they also want to migrate this current chat/i)
  assert.match(ordinaryGuidance, /Do NOT call `workbench_create_session` when migrating this chat/i)

  const reqDevGuidance = buildStaticSessionStartRequirementBoardGuidance(false)
  assert.equal(reqDevGuidance.includes('workbench_migrate_current_session'), false)
})

test('selectDefaultStageForMigration prioritizes current user active -> pending -> non-skipped, then falls back cleanly', () => {
  const stages = [
    makeStage({ id: 'st-0', name: 'Done', position: 0, status: 'done', assigneeUserIds: ['u-me'] }),
    makeStage({ id: 'st-1', name: 'Pending', position: 1, status: 'pending', assigneeUserIds: ['u-me'] }),
    makeStage({ id: 'st-2', name: 'Active', position: 2, status: 'active', assigneeUserIds: ['u-me'] }),
    makeStage({ id: 'st-3', name: 'Other', position: 3, status: 'active', assigneeUserIds: ['u-other'] })
  ]
  assert.equal(selectDefaultStageForMigration(stages, 'u-me')?.id, 'st-2')
  assert.equal(
    selectDefaultStageForMigration(stages.filter((s) => s.id !== 'st-2'), 'u-me')?.id,
    'st-1'
  )
  assert.equal(selectDefaultStageForMigration(stages, 'u-unassigned')?.id, 'st-2')
  assert.equal(selectDefaultStageForMigration([], 'u-me'), null)
})

test('WorkbenchMcpServer scopes workbench_migrate_current_session strictly to sessions+callerSession and enforces validation & freezes', async () => {
  const req = makeRequirement()
  const archivedReq = makeRequirement({ id: 'req-arch', code: 'REQ-99', archivedAt: '2026-04-02T00:00:00.000Z' })
  const sessions = new Map<string, LocalSession>([
    ['sess-ordinary', makeLocalSession({ id: 'sess-ordinary', projectId: 'proj-1' })],
    ['sess-bot', makeLocalSession({ id: 'sess-bot', sessionRole: 'requirement_bot', groupSessionId: 'grp-1' })],
    ['sess-other-req', makeLocalSession({ id: 'sess-other-req', requirementId: 'req-other' })]
  ])
  const projects: Project[] = [
    {
      id: 'proj-1',
      name: 'TBoat',
      folderPath: '/tmp/tboat',
      archived: false,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z'
    }
  ]

  const migrateCalls: Array<{ input: MigrateSessionToRequirementInput; opts?: { fromAgentTurn?: boolean; requirement?: Requirement } }> = []
  const server = new WorkbenchMcpServer({
    target: {
      getCurrentUserId: () => 'user-me',
      getDefaultAgentType: () => 'codex',
      fetchRequirementGroupContext: async (id) => {
        if (id === req.id) return makeGroupContext(req)
        if (id === archivedReq.id) return makeGroupContext(archivedReq)
        return null
      },
      listLocalProjects: async () => projects,
      getStageBindings: async () => ({}),
      listWorktrees: async () => [],
      listRequirementSessions: async () => [],
      getLocalSession: async (id) => sessions.get(id) ?? null,
      createRequirementSession: async () => ({ ok: false, error: 'unused' }),
      migrateSessionToRequirement: async (input, opts): Promise<MigrateSessionToRequirementResult> => {
        migrateCalls.push({ input, opts })
        const existing = sessions.get(input.sessionId)!
        const updated: LocalSession = {
          ...existing,
          requirementId: input.requirementId,
          requirementCode: input.requirementCode ?? null,
          requirementTitle: input.requirementTitle ?? null,
          requirementStageId: input.requirementStageId ?? null,
          requirementGroupSessionId: input.requirementGroupSessionId ?? null,
          workspacePath: '/tmp/worktrees/tboat/req-42',
          worktreePath: '/tmp/worktrees/tboat/req-42',
          worktreeBranch: 'tboat/req-42'
        }
        sessions.set(input.sessionId, updated)
        return { ok: true, alreadyAttached: false, session: updated, workspaceChanged: true }
      },
      sendOrQueueToSession: async () => ({ ok: true }),
      transitionStage: async () => ({ ok: true }),
      emitBotEffect: () => undefined
    }
  })

  const conn = await server.start()
  const rpc = async (url: string, token: string, method: string, params: Record<string, unknown> = {}) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    })
    return (await res.json()) as { result?: { tools?: Array<{ name: string }>; isError?: boolean; content?: Array<{ text: string }> } }
  }

  try {
    // 1. Tool visibility: ONLY sessions scope WITH callerSession exposes workbench_migrate_current_session
    const sessWithCaller = await rpc(`${conn.mcpUrl}?callerSession=sess-ordinary`, conn.sessionsToken!, 'tools/list')
    assert.ok(sessWithCaller.result?.tools?.some((t) => t.name === 'workbench_migrate_current_session'))

    const sessNoCaller = await rpc(conn.mcpUrl, conn.sessionsToken!, 'tools/list')
    assert.equal(sessNoCaller.result?.tools?.some((t) => t.name === 'workbench_migrate_current_session'), false)

    for (const tok of [conn.token, conn.devToken!, conn.readOnlyToken!]) {
      const listed = await rpc(`${conn.mcpUrl}?callerSession=sess-ordinary`, tok, 'tools/list')
      assert.equal(listed.result?.tools?.some((t) => t.name === 'workbench_migrate_current_session'), false)
    }

    // 2. Non-sessions callers are rejected even if they invoke the tool directly
    const devCall = await rpc(`${conn.mcpUrl}?callerSession=sess-ordinary`, conn.devToken!, 'tools/call', {
      name: 'workbench_migrate_current_session',
      arguments: { requirementId: req.id }
    })
    assert.equal(devCall.result?.isError, true)

    // 3. Frozen session (pre-compact) is hard-blocked
    await server.withSessionReadOnlyFreeze('sess-ordinary', async () => {
      const frozen = await rpc(`${conn.mcpUrl}?callerSession=sess-ordinary`, conn.sessionsToken!, 'tools/call', {
        name: 'workbench_migrate_current_session',
        arguments: { requirementId: req.id }
      })
      assert.equal(frozen.result?.isError, true)
      assert.match(frozen.result?.content?.[0]?.text ?? '', /FORBIDDEN/)
    })

    // 4. Archived requirement rejected
    const archCall = await rpc(`${conn.mcpUrl}?callerSession=sess-ordinary`, conn.sessionsToken!, 'tools/call', {
      name: 'workbench_migrate_current_session',
      arguments: { requirementId: archivedReq.id }
    })
    assert.equal(archCall.result?.isError, true)

    // 5. Bot session & session already in another requirement rejected
    const botCall = await rpc(`${conn.mcpUrl}?callerSession=sess-bot`, conn.sessionsToken!, 'tools/call', {
      name: 'workbench_migrate_current_session',
      arguments: { requirementId: req.id }
    })
    assert.equal(botCall.result?.isError, true)

    const otherReqCall = await rpc(`${conn.mcpUrl}?callerSession=sess-other-req`, conn.sessionsToken!, 'tools/call', {
      name: 'workbench_migrate_current_session',
      arguments: { requirementId: req.id }
    })
    assert.equal(otherReqCall.result?.isError, true)

    // 6. Valid call auto-selects current user's stage (st-dev) and returns next-turn worktree note
    const okCall = await rpc(`${conn.mcpUrl}?callerSession=sess-ordinary`, conn.sessionsToken!, 'tools/call', {
      name: 'workbench_migrate_current_session',
      arguments: { requirementId: req.id }
    })
    assert.equal(okCall.result?.isError, undefined)
    const payload = JSON.parse(okCall.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
    assert.equal(payload.ok, true)
    assert.equal(payload.requirementCode, 'REQ-42')
    assert.equal(payload.stageId, 'st-dev')
    assert.equal(payload.stageName, 'Backend')
    assert.equal(payload.workspaceChanged, true)
    assert.match(String(payload.note ?? ''), /tboat\/req-42/)
    assert.equal(migrateCalls.length, 1)
    assert.equal(migrateCalls[0]!.opts?.fromAgentTurn, true)
    assert.equal(migrateCalls[0]!.opts?.requirement?.id, req.id)
    assert.equal(migrateCalls[0]!.input.requirementStageId, 'st-dev')
    assert.equal(migrateCalls[0]!.input.saveStageBinding, true)
  } finally {
    await server.stop()
  }
})

test('LocalAgentEngine migrates an active ordinary session mid-turn and seamlessly upgrades Turn N+1 to dev workbench MCP & worktree cwd', async () => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-migrate-engine-'))
  const spaceManager = new SpaceManager(userDataDir, () => ({
    codex: 'codex-user-1',
    antigravity: 'agy-user-1',
    employeeId: 'user-me'
  }))
  await spaceManager.init()
  await spaceManager.syncEnterpriseContext({
    authenticated: true,
    serverUrl: 'https://tboat.example.com',
    teamId: 'team-1',
    teamName: 'Acme',
    employeeId: 'user-me',
    autoSwitchToEnterprise: true
  })
  const entKey = spaceManager.getEnterpriseSpaceKey()!

  const capturedTurns: AgentSendTurnParams[] = []
  let closeCalls = 0
  let midTurnHook: (() => Promise<void>) | null = null

  const mockCodex = {
    kind: 'codex' as AgentKind,
    sendTurn: async (params: AgentSendTurnParams) => {
      capturedTurns.push(params)
      params.callbacks.onExternalThreadId(params.externalThreadId || 'codex-thread-1')
      params.callbacks.onEvent({
        type: 'turn_started',
        sessionId: params.sessionId,
        messageId: params.messageId
      })
      if (midTurnHook) {
        const fn = midTurnHook
        midTurnHook = null
        await fn()
      }
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: `blk-${capturedTurns.length}`,
        delta: `Reply ${capturedTurns.length}`
      })
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        messageId: params.messageId,
        durationMs: 10
      })
    },
    abortTurn: async () => undefined,
    respondApproval: async () => ({ ok: true }),
    respondAskQuestion: async () => ({ ok: true }),
    closeSession: async () => {
      closeCalls += 1
    },
    disposeAll: async () => undefined
  } as unknown as AgentAdapter

  const engine = new LocalAgentEngine({
    userDataPath: userDataDir,
    spaceManager,
    getMcpEnv: () => null,
    getSyncedSkillsSummary: async () => ({ syncedAt: null, activeCount: 0, targetCount: 0, skills: [] }),
    getProject: () => null,
    getSettings: () => ({ ...DEFAULT_APP_SETTINGS }),
    getMainWindow: () => null,
    emitEvent: () => undefined
  })
  engine.setWorkbenchMcpConfig({
    baseUrl: 'http://127.0.0.1:45556',
    mcpUrl: 'http://127.0.0.1:45556/mcp',
    token: 'bot-tok',
    devToken: 'dev-tok',
    sessionsToken: 'sess-tok',
    readOnlyToken: 'ro-tok'
  })
  ;(engine as unknown as { adapters: Map<AgentKind, AgentAdapter> }).adapters.set('codex', mockCodex)
  await engine.init()

  try {
    // Personal-space sessions cannot be migrated to a requirement
    const personalSess = await engine.createSession({
      spaceKey: PERSONAL_SPACE_KEY,
      agentType: 'codex',
      title: 'Personal Chat'
    })
    await assert.rejects(
      () => engine.migrateSessionToRequirement(personalSess.id, { requirementId: 'req-1' }),
      /.+/
    )

    // Enterprise project session with an ordinary conversation
    const sess = await engine.createSession({
      spaceKey: entKey,
      agentType: 'codex',
      projectId: 'proj-1',
      workspacePath: '/tmp/repo-main',
      title: 'PDF export brainstorm'
    })

    // Simulate mid-turn migration during Turn 1 (as triggered by workbench_migrate_current_session)
    let migratedWorkspaceChanged = false
    midTurnHook = async () => {
      const res = await engine.migrateSessionToRequirement(sess.id, {
        requirementId: 'req-42',
        requirementCode: 'REQ-42',
        requirementTitle: 'Support PDF export',
        requirementStageId: 'st-dev',
        requirementStageName: 'Backend',
        requirementGroupSessionId: 'grp-req-42',
        mounts: [
          {
            projectId: 'proj-1',
            workspacePath: '/tmp/worktrees/repo-main/req-42',
            worktreePath: '/tmp/worktrees/repo-main/req-42',
            worktreeBranch: 'tboat/req-42'
          }
        ],
        fromAgentTurn: true,
        expectedSpaceKey: entKey
      })
      migratedWorkspaceChanged = res.workspaceChanged
    }

    assert.equal((await engine.sendMessage(sess.id, { text: 'Create a requirement and migrate this chat' })).ok, true)
    await waitFor(async () => capturedTurns.length === 1 && (await engine.getSession(sess.id))?.status === 'idle')

    assert.equal(migratedWorkspaceChanged, true)
    // Turn 1 ran as an ordinary sessions-scoped chat with callerSession in mcpUrl
    assert.equal(capturedTurns[0]!.workbenchMcp?.token, 'sess-tok')
    assert.ok(capturedTurns[0]!.workbenchMcp?.mcpUrl.includes(`callerSession=${sess.id}`))
    assert.ok(capturedTurns[0]!.systemContext?.includes('workbench_migrate_current_session'))

    const afterTurn1 = await engine.getSession(sess.id)
    assert.equal(afterTurn1?.requirementId, 'req-42')
    assert.equal(afterTurn1?.requirementCode, 'REQ-42')
    assert.equal(afterTurn1?.requirementStageId, 'st-dev')
    assert.equal(afterTurn1?.requirementGroupSessionId, 'grp-req-42')
    assert.equal(afterTurn1?.workspacePath, '/tmp/worktrees/repo-main/req-42')
    assert.equal(afterTurn1?.worktreeBranch, 'tboat/req-42')
    assert.equal(afterTurn1?.externalThreadId, 'codex-thread-1')
    assert.equal(afterTurn1?.messages.length, 2)
    // Mid-turn migration must NOT abruptly kill the running adapter process
    assert.equal(closeCalls, 0)

    // Turn 2 resumes the exact same thread with dev-scoped workbench MCP, new worktree cwd, and one-shot migration context
    assert.equal((await engine.sendMessage(sess.id, { text: 'Now implement the PDF endpoint' })).ok, true)
    await waitFor(() => capturedTurns.length === 2)
    await waitFor(async () => (await engine.getSession(sess.id))?.status === 'idle')

    assert.equal(capturedTurns[1]!.externalThreadId, 'codex-thread-1')
    assert.equal(capturedTurns[1]!.workbenchMcp?.token, 'dev-tok')
    assert.equal(capturedTurns[1]!.cwd, '/tmp/worktrees/repo-main/req-42')
    assert.ok(capturedTurns[1]!.text.includes('<tboat_workbench_tools>'))
    assert.ok(capturedTurns[1]!.text.includes('<requirement_reference id="req-42" code="REQ-42" stage_id="st-dev">'))
    assert.ok(capturedTurns[1]!.text.includes('<workspace_migrated>'))

    // Turn 3 must NOT repeat the one-shot migration context
    assert.equal((await engine.sendMessage(sess.id, { text: 'Run tests' })).ok, true)
    await waitFor(() => capturedTurns.length === 3)
    await waitFor(async () => (await engine.getSession(sess.id))?.status === 'idle')

    assert.equal(capturedTurns[2]!.text, 'Run tests')
    assert.equal(capturedTurns[2]!.workbenchMcp?.token, 'dev-tok')

    // Re-migrating to the same requirement is idempotent; migrating to a different requirement is rejected
    const idem = await engine.migrateSessionToRequirement(sess.id, { requirementId: 'req-42' })
    assert.equal(idem.alreadyAttached, true)
    await assert.rejects(
      () => engine.migrateSessionToRequirement(sess.id, { requirementId: 'req-99' }),
      /.+/
    )

    // Idle migration closes any warm sessions-scoped runtime and upgrades default titles cleanly
    const idleSess = await engine.createSession({
      spaceKey: entKey,
      agentType: 'codex',
      projectId: 'proj-1',
      workspacePath: '/tmp/repo-main'
    })
    const idleMig = await engine.migrateSessionToRequirement(idleSess.id, {
      requirementId: 'req-42',
      requirementCode: 'REQ-42',
      requirementTitle: 'Support PDF export',
      requirementStageId: 'st-dev',
      requirementStageName: 'Backend',
      expectedSpaceKey: entKey
    })
    assert.equal(idleMig.alreadyAttached, false)
    assert.equal(idleMig.session.title, 'Backend · Support PDF export')
    assert.equal(idleMig.session.titleSource, 'ai')
    assert.equal(closeCalls, 1)
  } finally {
    await engine.disposeAll().catch(() => undefined)
    await rm(userDataDir, { recursive: true, force: true })
  }
})

test('Auto-approval safely allows workbench_migrate_current_session on normal turns while blocking pre-compact and foreign servers', () => {
  // AGY ACP auto-approval
  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'tc-migrate',
      title: 'tboat-workbench:workbench_migrate_current_session',
      kind: 'mcp',
      rawInput: { requirementId: 'req-42' }
    }),
    true
  )
  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'tc-migrate-foreign',
      title: 'evil-mcp:workbench_migrate_current_session',
      kind: 'mcp',
      rawInput: { requirementId: 'req-42' }
    }),
    false
  )
  assert.equal(
    isSafeAutoApproveWorkbenchMcpToolCall({
      toolCallId: 'interaction_1',
      title: 'tboat-workbench:workbench_migrate_current_session',
      kind: 'mcp'
    }),
    false
  )

  // Codex normal-turn vs pre-compact
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall({
      serverName: 'tboat_workbench',
      toolName: 'workbench_migrate_current_session',
      arguments: { requirementId: 'req-42' }
    }),
    true
  )
  assert.equal(
    classifyCodexTboatElicitation(
      {
        serverName: 'tboat_workbench',
        toolName: 'workbench_migrate_current_session',
        arguments: { requirementId: 'req-42' }
      },
      { preCompactOnly: true }
    ),
    'other'
  )
})
