import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import type { RequirementGroupContextResponse, RequirementStage } from '@tboat/protocol'
import { AgyAcpAdapter } from '../src/main/agents/agy-adapter.js'
import { CodexAppServerAdapter } from '../src/main/agents/codex-adapter.js'
import { LocalAgentEngine } from '../src/main/agents/engine.js'
import {
  isThreadResumeMissError,
  ThreadResumeMissError,
  type AgentAdapter,
  type AgentSendTurnParams
} from '../src/main/agents/types.js'
import { ProjectStore } from '../src/main/projects/store.js'
import {
  pickFastModelForAgent,
  selectFastUtilityTarget
} from '../src/main/requirements/fast-model.js'
import { collectRequirementGitRefs } from '../src/main/requirements/git-refs-collector.js'
import {
  buildMountedRequirementHeader,
  formatBotGroupChatDelta,
  formatRequirementGroupContextDelta,
  type RequirementGroupMessageLike
} from '../src/main/requirements/group-context.js'
import {
  FORMAL_WORKFLOW_TRIAGE_CARD_KINDS,
  isFormalWorkflowCardKind,
  MentionTriageManager,
  shouldAutoTriageRequirementMessage
} from '../src/main/requirements/mention-triage.js'
import { RequirementProjectRecommender } from '../src/main/requirements/project-recommender.js'
import {
  buildBotSystemPrompt,
  classifyBotActionSafety,
  isBareBotMentionPrompt,
  MAX_AUTO_BOT_ACTIONS_PER_TURN,
  parseBotResponseAndActions,
  RequirementBotOrchestrator
} from '../src/main/requirements/requirement-bot.js'
import {
  buildStaticDevSessionRequirementPointer,
  buildStaticSessionStartWorkbenchGuidance,
  WORKBENCH_MCP_TOOLS,
  WorkbenchMcpServer
} from '../src/main/requirements/workbench-mcp-server.js'
import { DEFAULT_APP_SETTINGS } from '../src/main/settings/store.js'
import { SpaceManager } from '../src/main/spaces/manager.js'
import { WorktreeManager } from '../src/main/worktrees/manager.js'
import type {
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentModelCatalog,
  AiProviderStatus,
  LocalSessionSummary,
  MentionTriageEvent,
  RequirementBotEffectEvent,
  StageNoteSnapshot,
  WorktreeDiffResult
} from '../src/shared/types.js'

function makeStage(overrides: Partial<RequirementStage> = {}): RequirementStage {
  const now = new Date().toISOString()
  return {
    id: overrides.id ?? 'stage-1',
    requirementId: overrides.requirementId ?? 'req-1',
    teamId: overrides.teamId ?? 'team-1',
    name: overrides.name ?? 'Backend',
    position: overrides.position ?? 0,
    stepIndex: overrides.stepIndex ?? 0,
    status: overrides.status ?? 'pending',
    assigneeUserId: overrides.assigneeUserId ?? 'user-me',
    assigneeDisplayName: overrides.assigneeDisplayName ?? 'Alice',
    mandatorySkillIds: [],
    handoffPromptHint: null,
    createdAt: now,
    updatedAt: now
  }
}

function makeMockAdapter(
  kind: AgentKind,
  onSendTurn: (params: AgentSendTurnParams) => Promise<void>
): AgentAdapter {
  return {
    kind,
    async getModelCatalog(): Promise<AgentModelCatalog> {
      return {
        agentType: kind,
        models: [
          {
            id: kind === 'codex' ? 'gpt-5-mini' : 'gemini-3-flash',
            displayName: kind === 'codex' ? 'GPT-5 Mini' : 'Gemini 3 Flash',
            isDefault: true,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium'
          }
        ],
        defaultModelId: kind === 'codex' ? 'gpt-5-mini' : 'gemini-3-flash',
        fetchedAt: new Date().toISOString()
      }
    },
    async getCapabilities(): Promise<AgentCapabilitiesSnapshot> {
      return {
        agentType: kind,
        commands: [],
        skills: [],
        plugins: [],
        apps: [],
        mcpServers: [],
        fetchedAt: new Date().toISOString()
      }
    },
    sendTurn: onSendTurn,
    async abortTurn(): Promise<void> {},
    async respondApproval() {
      return { ok: true }
    },
    async respondAskQuestion() {
      return { ok: true }
    },
    async closeSession(): Promise<void> {},
    async disposeAll(): Promise<void> {}
  }
}

test('pickFastModelForAgent & selectFastUtilityTarget retain selected/default model with lowest effort and never cross providers', () => {
  const agyCatalog: AgentModelCatalog = {
    agentType: 'antigravity',
    defaultModelId: 'gemini-3-pro',
    fetchedAt: new Date().toISOString(),
    models: [
      { id: 'claude-opus-4', displayName: 'Claude Opus 4', efforts: ['medium', 'high'] },
      { id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', isDefault: true, efforts: ['low', 'high'] },
      { id: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low', 'medium'] },
      { id: 'gemini-3-flash-lite', displayName: 'Gemini 3 Flash Lite', efforts: ['low'] }
    ]
  }
  const agyPick = pickFastModelForAgent('antigravity', agyCatalog)
  assert.equal(agyPick.modelId, 'gemini-3-pro')
  assert.equal(agyPick.reasoningEffort, 'low')
  assert.equal(agyPick.serviceTier, 'default')

  const explicitOpusPick = pickFastModelForAgent('antigravity', agyCatalog, null, 'claude-opus-4')
  assert.equal(explicitOpusPick.modelId, 'claude-opus-4')
  assert.equal(explicitOpusPick.reasoningEffort, 'medium')
  assert.equal(explicitOpusPick.serviceTier, 'default')

  const codexCatalog: AgentModelCatalog = {
    agentType: 'codex',
    defaultModelId: 'gpt-5.3-codex',
    fetchedAt: new Date().toISOString(),
    models: [
      { id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', isDefault: true, efforts: ['low', 'medium', 'high'] },
      { id: 'gpt-5-codex-mini', displayName: 'GPT-5 Codex Mini', efforts: ['low', 'medium'] }
    ]
  }
  const codexPick = pickFastModelForAgent('codex', codexCatalog)
  assert.equal(codexPick.modelId, 'gpt-5.3-codex')
  assert.equal(codexPick.reasoningEffort, 'low')
  assert.equal(codexPick.serviceTier, 'default')

  const providers: AiProviderStatus[] = [
    {
      id: 'codex',
      name: 'Codex',
      vendor: 'OpenAI',
      description: '',
      binaryName: 'codex',
      docsUrl: '',
      enabled: true,
      installed: true,
      version: '1.0',
      binaryPath: '/usr/local/bin/codex',
      binaryOverride: null,
      authStatus: 'unauthenticated',
      authDetail: null,
      installCommand: '',
      installOptions: [],
      loginCommand: 'codex login',
      logoutCommand: null,
      loginHint: '',
      checkedAt: new Date().toISOString()
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      vendor: 'Google',
      description: '',
      binaryName: 'agy',
      docsUrl: '',
      enabled: true,
      installed: true,
      version: '1.0',
      binaryPath: '/usr/local/bin/agy',
      binaryOverride: null,
      authStatus: 'authenticated',
      authDetail: 'Google',
      installCommand: '',
      installOptions: [],
      loginCommand: 'agy',
      logoutCommand: null,
      loginHint: '',
      checkedAt: new Date().toISOString()
    }
  ]

  // Unauthenticated preferred provider returns null instead of crossing over to another provider
  const unauthedTarget = selectFastUtilityTarget({
    preferredAgentType: 'codex',
    providers,
    catalogs: { codex: codexCatalog, antigravity: agyCatalog },
    settings: DEFAULT_APP_SETTINGS
  })
  assert.equal(unauthedTarget, null)

  // Authenticated preferred provider retains its default/selected model with lowest effort
  const readyTarget = selectFastUtilityTarget({
    preferredAgentType: 'antigravity',
    providers,
    catalogs: { codex: codexCatalog, antigravity: agyCatalog },
    settings: DEFAULT_APP_SETTINGS
  })
  assert.ok(readyTarget)
  assert.equal(readyTarget.agentType, 'antigravity')
  assert.equal(readyTarget.modelId, 'gemini-3-pro')
  assert.equal(readyTarget.reasoningEffort, 'low')
  assert.equal(readyTarget.serviceTier, 'default')
})

test('RequirementProjectRecommender parses fast-model JSON, rejects hallucinated IDs, and falls back to heuristic', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-recommender-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    const projectStore = new ProjectStore(spaceManager)
    const worktreeManager = new WorktreeManager(tmpDir)

    // Empty fast path (0 projects)
    let aiCalls = 0
    const emptyRecommender = new RequirementProjectRecommender({
      projectStore,
      worktreeManager,
      getSettings: () => DEFAULT_APP_SETTINGS,
      runFastUtilityTurn: async () => {
        aiCalls++
        return { ok: true, text: '{}', agentType: 'codex', modelId: 'gpt-5-mini', reasoningEffort: 'low', latencyMs: 5 }
      }
    })
    const emptyRes = await emptyRecommender.recommend({ requirementId: 'req-0', requirementTitle: 'Auth API' })
    assert.equal(emptyRes.source, 'empty')
    assert.equal(emptyRes.recommendedProjectId, null)
    assert.equal(aiCalls, 0)

    // Create 2 real local projects with package.json signals + a real source file for deterministic path evidence
    const backendDir = path.join(tmpDir, 'repos', 'orders-api')
    const webDir = path.join(tmpDir, 'repos', 'orders-web')
    await mkdir(backendDir, { recursive: true })
    await mkdir(path.join(webDir, 'src', 'pages'), { recursive: true })
    await writeFile(
      path.join(backendDir, 'package.json'),
      JSON.stringify({ name: 'orders-api', dependencies: { fastify: '^5.0.0', pg: '^8.0.0' } })
    )
    await writeFile(
      path.join(webDir, 'package.json'),
      JSON.stringify({ name: 'orders-web', dependencies: { react: '^19.0.0', vite: '^6.0.0' } })
    )
    await writeFile(
      path.join(webDir, 'src', 'pages', 'Checkout.tsx'),
      'export function Checkout() { return null }\n'
    )

    const pBackend = await projectStore.create({ name: 'Orders API', folderPath: backendDir })

    // 0a. Single local project without deterministic hard evidence consults fast_model first
    // and gracefully degrades to heuristic when fast_model returns invalid JSON
    let singleAiCalls = 0
    const singleRecommender = new RequirementProjectRecommender({
      projectStore,
      worktreeManager,
      getSettings: () => DEFAULT_APP_SETTINGS,
      runFastUtilityTurn: async () => {
        singleAiCalls++
        return { ok: true, text: '{}', agentType: 'codex', modelId: 'gpt-5-mini', reasoningEffort: 'low', latencyMs: 5 }
      }
    })
    const singleRes = await singleRecommender.recommend({
      requirementId: 'req-single',
      requirementTitle: 'Generic task'
    })
    assert.equal(singleRes.source, 'heuristic_fallback')
    assert.equal(singleRes.recommendedProjectId, pBackend.id)
    assert.equal(singleRes.fallbackReason, 'fast_model_invalid_json')
    assert.equal(singleAiCalls, 1, 'Single project without deterministic hard evidence consults fast_model before heuristic fallback')

    const pWeb = await projectStore.create({ name: 'Orders Web', folderPath: webDir })

    // 1. Valid fast-model response on ambiguous multi-project requirement + persistent router cacheKey
    let aiMode: 'valid' | 'hallucinated' | 'timeout' = 'valid'
    const capturedUtilityInputs: Array<{ cacheKey?: string; systemContext?: string; prompt: string }> = []
    const recommender = new RequirementProjectRecommender({
      projectStore,
      worktreeManager,
      getSettings: () => DEFAULT_APP_SETTINGS,
      runFastUtilityTurn: async (utilInput) => {
        aiCalls++
        capturedUtilityInputs.push({
          cacheKey: utilInput.cacheKey,
          systemContext: utilInput.systemContext,
          prompt: utilInput.prompt
        })
        if (aiMode === 'valid') {
          return {
            ok: true,
            text: JSON.stringify({
              recommendedProjectId: pWeb.id,
              confidence: 'high',
              reason: 'User-facing dashboard analytics fits orders-web',
              suggestedSessionTitle: 'Analytics Dashboard',
              alternatives: [
                { projectId: pBackend.id, reason: 'Metrics query endpoint' },
                { projectId: 'non-existent-id', reason: 'Should be filtered out' }
              ]
            }),
            agentType: 'antigravity',
            modelId: 'gemini-3-flash',
            reasoningEffort: 'low',
            latencyMs: 120
          }
        }
        if (aiMode === 'hallucinated') {
          return {
            ok: true,
            text: JSON.stringify({
              recommendedProjectId: 'fabricated-project-999',
              confidence: 'high',
              reason: 'Hallucinated'
            }),
            agentType: 'codex',
            modelId: 'gpt-5-mini',
            reasoningEffort: 'low',
            latencyMs: 90
          }
        }
        return {
          ok: false,
          text: '',
          agentType: 'codex',
          modelId: 'gpt-5-mini',
          reasoningEffort: 'low',
          latencyMs: 6000,
          error: 'Fast utility turn timed out after 6000ms'
        }
      }
    })

    // 0b. Deterministic hard evidence (verified real file path on disk) short-circuits with 0 CLI calls
    const deterministicRes = await recommender.recommend({
      requestId: 'req-deterministic',
      requirementId: 'req-det',
      requirementCode: 'REQ-U',
      requirementTitle: 'Checkout UI Redesign',
      stageId: 'stage-fe-u',
      stageName: 'Frontend',
      prdContent: 'Update checkout page in src/pages/Checkout.tsx'
    })
    assert.equal(deterministicRes.source, 'heuristic_fallback')
    assert.equal(deterministicRes.recommendedProjectId, pWeb.id)
    assert.equal(aiCalls, 0, 'Verified disk file path hard evidence must short-circuit with 0 CLI calls')

    // 0c. Explicit manual stage binding short-circuits with 0 CLI calls
    await worktreeManager.setStageBinding('stage-bound', 'req-bound', pBackend.id, {
      source: 'manual',
      matchReason: 'Manually pinned to Orders API'
    })
    const boundRes = await recommender.recommend({
      requirementId: 'req-bound',
      requirementTitle: 'General sync task',
      stageId: 'stage-bound'
    })
    assert.equal(boundRes.source, 'manual_binding')
    assert.equal(boundRes.recommendedProjectId, pBackend.id)
    assert.equal(aiCalls, 0, 'Manual stage binding must short-circuit with 0 CLI calls')

    // 1. Ambiguous prompt across 2 repos invokes fast model with persistent router cacheKey + static systemContext
    const res1 = await recommender.recommend({
      requestId: 'req-call-1',
      requirementId: 'req-1',
      requirementCode: 'REQ-1',
      requirementTitle: 'Quarterly Telemetry Export',
      stageId: 'stage-misc',
      stageName: 'Delivery',
      prdContent: 'Allow exporting telemetry summaries and charts for operations review.'
    })
    assert.equal(res1.requestId, 'req-call-1')
    assert.equal(res1.source, 'fast_model')
    assert.equal(res1.recommendedProjectId, pWeb.id)
    assert.equal(res1.suggestedSessionTitle, 'Analytics Dashboard')
    assert.equal(res1.alternatives.length, 1)
    assert.equal(res1.alternatives[0]?.projectId, pBackend.id)
    assert.ok(
      capturedUtilityInputs[0]?.cacheKey?.startsWith('project-router:'),
      'Recommender must use persistent project-router cacheKey'
    )
    assert.ok(
      capturedUtilityInputs[0]?.systemContext?.includes('## Local Projects Catalog'),
      'Static project catalog must live in systemContext for Prompt Cache reuse'
    )
    assert.ok(
      !capturedUtilityInputs[0]?.prompt.includes('## Local Projects Catalog'),
      'Per-call prompt must not duplicate static Local Projects Catalog'
    )

    // Cache hit avoids redundant AI call
    const callsBeforeCache = aiCalls
    const resCached = await recommender.recommend({
      requestId: 'req-call-2',
      requirementId: 'req-1',
      requirementCode: 'REQ-1',
      requirementTitle: 'Quarterly Telemetry Export',
      stageId: 'stage-misc',
      stageName: 'Delivery',
      prdContent: 'Allow exporting telemetry summaries and charts for operations review.'
    })
    assert.equal(resCached.requestId, 'req-call-2')
    assert.equal(aiCalls, callsBeforeCache)

    // 2. Hallucinated projectId falls back cleanly to heuristic matcher
    aiMode = 'hallucinated'
    const resHallucinated = await recommender.recommend({
      requirementId: 'req-2',
      requirementCode: 'REQ-2',
      requirementTitle: 'Orders API fastify endpoint',
      stageId: 'stage-be',
      stageName: '后端',
      prdContent: 'Add Fastify PostgreSQL route in orders-api',
      forceRefresh: true
    })
    assert.equal(resHallucinated.source, 'heuristic_fallback')
    assert.equal(resHallucinated.recommendedProjectId, pBackend.id)
    assert.equal(resHallucinated.fallbackReason, 'fast_model_unknown_project_id')

    // 3. Timeout falls back cleanly to heuristic matcher
    aiMode = 'timeout'
    const resTimeout = await recommender.recommend({
      requirementId: 'req-3',
      requirementCode: 'REQ-3',
      requirementTitle: 'Orders API webhook',
      stageId: 'stage-be',
      stageName: '后端',
      prdContent: 'Implement webhook in orders-api',
      forceRefresh: true
    })
    assert.equal(resTimeout.source, 'heuristic_fallback')
    assert.equal(resTimeout.recommendedProjectId, pBackend.id)
    assert.match(resTimeout.fallbackReason ?? '', /timed out/i)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Requirement Bot parses actions, enforces strict scoping + confirmation gates + blast-radius cap', async () => {
  const rawReply = [
    'I checked the progress and prepared the requested operations.',
    '',
    '```tboat-bot-actions',
    JSON.stringify({
      actions: [
        { type: 'create_session', summary: 'Create frontend tab', title: 'FE Tab', focus: true },
        { type: 'send_to_session', summary: 'Cross-req attempt', sessionId: 'other-req-sess', prompt: 'hi' },
        { type: 'workflow_stage_action', summary: 'Start my stage', command: 'start', stageId: 'stage-mine' },
        { type: 'workflow_stage_action', summary: 'Start teammate stage', command: 'start', stageId: 'stage-other' },
        { type: 'workflow_stage_action', summary: 'Dispatch rework', command: 'dispatch', stageId: 'stage-mine', targetStageId: 'stage-other', dispatchKind: 'rework', markdownContent: 'Fix bug' }
      ]
    }),
    '```'
  ].join('\n')

  const parsed = parseBotResponseAndActions(rawReply)
  assert.equal(parsed.cleanMarkdown, 'I checked the progress and prepared the requested operations.')
  assert.equal(parsed.proposals.length, 5)

  const stages = [
    makeStage({ id: 'stage-mine', name: 'Backend', status: 'pending', assigneeUserId: 'user-me' }),
    makeStage({ id: 'stage-other', name: 'Frontend', status: 'pending', assigneeUserId: 'user-bob' }),
    makeStage({ id: 'stage-skipped', name: 'QA', status: 'skipped', assigneeUserId: 'user-me' })
  ]
  const reqSessions: LocalSessionSummary[] = [
    {
      id: 'sess-in-req',
      title: 'Backend Main',
      agentType: 'codex',
      projectId: null,
      pinned: false,
      workspacePath: null,
      externalThreadId: null,
      requirementId: 'req-1',
      modelId: null,
      reasoningEffort: null,
      serviceTier: 'default',
      permissionMode: 'accept_edits',
      approvalMode: 'ask',
      status: 'idle',
      messageCount: 1,
      changedFileCount: 0,
      queuedCount: 0,
      lastTurnDurationMs: null,
      lastMessagePreview: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
  ]

  // Same-req create_session -> auto
  assert.equal(
    classifyBotActionSafety(parsed.proposals[0]!, {
      requirementId: 'req-1',
      currentUserId: 'user-me',
      requirementSessions: reqSessions,
      stages,
      autoCountSoFar: 0
    }).verdict,
    'auto'
  )

  // Cross-requirement session -> rejected
  assert.equal(
    classifyBotActionSafety(parsed.proposals[1]!, {
      requirementId: 'req-1',
      currentUserId: 'user-me',
      requirementSessions: reqSessions,
      stages,
      autoCountSoFar: 0
    }).verdict,
    'rejected'
  )

  // Start own pending stage -> auto
  assert.equal(
    classifyBotActionSafety(parsed.proposals[2]!, {
      requirementId: 'req-1',
      currentUserId: 'user-me',
      requirementSessions: reqSessions,
      stages,
      autoCountSoFar: 0
    }).verdict,
    'auto'
  )

  // Start teammate's stage -> needs_confirmation
  assert.equal(
    classifyBotActionSafety(parsed.proposals[3]!, {
      requirementId: 'req-1',
      currentUserId: 'user-me',
      requirementSessions: reqSessions,
      stages,
      autoCountSoFar: 0
    }).verdict,
    'needs_confirmation'
  )

  // Dispatch -> needs_confirmation
  assert.equal(
    classifyBotActionSafety(parsed.proposals[4]!, {
      requirementId: 'req-1',
      currentUserId: 'user-me',
      requirementSessions: reqSessions,
      stages,
      autoCountSoFar: 0
    }).verdict,
    'needs_confirmation'
  )

  // Start skipped stage -> rejected by state machine
  assert.equal(
    classifyBotActionSafety(
      { type: 'workflow_stage_action', command: 'start', stageId: 'stage-skipped' },
      {
        requirementId: 'req-1',
        currentUserId: 'user-me',
        requirementSessions: reqSessions,
        stages,
        autoCountSoFar: 0
      }
    ).verdict,
    'rejected'
  )

  // Blast-radius cap: 4th auto action downgrades to needs_confirmation
  assert.equal(
    classifyBotActionSafety(parsed.proposals[0]!, {
      requirementId: 'req-1',
      currentUserId: 'user-me',
      requirementSessions: reqSessions,
      stages,
      autoCountSoFar: MAX_AUTO_BOT_ACTIONS_PER_TURN
    }).verdict,
    'needs_confirmation'
  )

  // End-to-end orchestrator check
  const effects: RequirementBotEffectEvent[] = []
  let publishedActionsCount = 0
  let dispatchedCount = 0
  const now = new Date().toISOString()
  const mockGroupCtx: RequirementGroupContextResponse = {
    requirement: {
      id: 'req-1',
      teamId: 'team-1',
      code: 'REQ-1',
      title: 'Payment Flow',
      prdContent: 'Implement Stripe payment',
      prdLinks: [],
      boardStatus: 'in_progress',
      priority: 'high',
      position: 0,
      createdByUserId: 'user-me',
      stages,
      handoffs: [],
      groupLatestMessageSeq: 5,
      createdAt: now,
      updatedAt: now
    },
    groupSession: {
      id: 'grp-1',
      teamId: 'team-1',
      title: 'REQ-1 Group',
      mode: 'group',
      triggerMode: 'mention_only',
      status: 'active',
      createdByUserId: 'user-me',
      activeAgentKind: 'codex',
      privateKnowledgeAllowed: false,
      createdAt: now,
      updatedAt: now
    },
    bot: {
      id: 'tboat-requirement-bot',
      handle: 'bot',
      displayName: 'TBoat 助手',
      description: '',
      capabilities: []
    },
    messages: [],
    latestMessageSeq: 5,
    hasMore: false,
    activeCards: [],
    sessions: [],
    renderedContextMarkdown: ''
  }

  const orchestrator = new RequirementBotOrchestrator({
    getCurrentUserId: () => 'user-me',
    getLocale: () => 'en',
    fetchGroupContext: async () => mockGroupCtx,
    getBotThreadStatus: async () => ({ lastSyncedGroupSeq: 0, externalThreadId: null }),
    runBotLocalTurn: async () => ({
      ok: true,
      localSessionId: 'bot-sess-1',
      agentKind: 'codex',
      modelId: 'gpt-5-mini',
      replyText: rawReply,
      lastSyncedGroupSeq: 5
    }),
    advanceBotSeq: async () => {},
    postBotReply: async (_gid, payload) => {
      publishedActionsCount = payload.botAction?.actions.length ?? 0
      assert.ok(!payload.content.includes('tboat-bot-actions'))
      return { ok: true, message: { id: 'msg-bot-1' }, latestMessageSeq: 6 }
    },
    listRequirementSessions: async () => [...reqSessions],
    listLocalProjects: async () => [],
    createRequirementSession: async (input) => ({
      ok: true,
      session: {
        id: 'created-sess-1',
        title: input.title || 'FE Tab',
        agentType: input.agentType,
        projectId: null,
        pinned: false,
        workspacePath: null,
        externalThreadId: null,
        requirementId: input.requirementId ?? null,
        requirementStageId: input.requirementStageId ?? null,
        requirementGroupSessionId: input.requirementGroupSessionId ?? null,
        modelId: null,
        reasoningEffort: null,
        serviceTier: 'default',
        permissionMode: 'accept_edits',
        approvalMode: 'ask',
        status: 'idle',
        planSteps: [],
        usage: null,
        draftText: '',
        queuedMessages: [],
        lastTurnDurationMs: null,
        messages: [],
        changedFiles: [],
        createdAt: now,
        updatedAt: now
      }
    }),
    sendOrQueueToSession: async () => ({ ok: true, queued: false }),
    transitionStage: async () => ({ ok: true }),
    dispatchStageTasks: async () => {
      dispatchedCount += 1
      return { ok: true }
    },
    emitBotEffect: (e) => effects.push(e)
  })

  const turnRes = await orchestrator.runBotTurn({
    requirementId: 'req-1',
    groupSessionId: 'grp-1',
    prompt: '@bot create FE tab and start my stage and dispatch rework'
  })
  assert.equal(turnRes.ok, true)
  assert.equal(publishedActionsCount, 5)
  assert.equal(dispatchedCount, 0, 'dispatch MUST NOT auto-execute without confirmation')
  assert.equal(turnRes.executedActions[0]?.status, 'executed')
  assert.equal(turnRes.executedActions[1]?.status, 'failed')
  assert.equal(turnRes.executedActions[2]?.status, 'executed')
  assert.equal(turnRes.executedActions[3]?.status, 'needs_confirmation')
  assert.equal(turnRes.executedActions[4]?.status, 'needs_confirmation')
  assert.ok(effects.some((e) => e.type === 'session_created'))

  // Confirmed execution actually dispatches
  const confirmRes = await orchestrator.executeConfirmedAction({
    requirementId: 'req-1',
    groupSessionId: 'grp-1',
    actionId: turnRes.executedActions[4]!.id,
    actionType: 'workflow_stage_action',
    payload: turnRes.executedActions[4]!.confirmationPayload!
  })
  assert.equal(confirmRes.ok, true)
  assert.equal(dispatchedCount, 1)
})

test('MentionTriageManager enforces gating rules, persistent dedup across restarts, and offline backlog cap', async () => {
  // Pure gating rule tests
  assert.equal(
    shouldAutoTriageRequirementMessage({
      currentUserId: 'user-me',
      mentionedMe: true,
      isUpdate: false,
      message: {
        id: 'm1',
        authorType: 'human',
        authorUserId: 'user-me',
        messageKind: 'workflow_card',
        content: 'Fix API',
        mentionedUserIds: ['user-me'],
        cardPayload: { cardKind: 'task_dispatch', targetUserIds: ['user-me'] }
      }
    }),
    true,
    'self-assigned task_dispatch card MUST allow triage for solo multi-stage testing'
  )

  assert.equal(
    shouldAutoTriageRequirementMessage({
      currentUserId: 'user-me',
      mentionedMe: true,
      isUpdate: false,
      message: {
        id: 'm2',
        authorType: 'human',
        authorUserId: 'user-me',
        messageKind: 'chat',
        content: 'Hey @me',
        mentionedUserIds: ['user-me']
      }
    }),
    false,
    'plain chat self-mention MUST be skipped'
  )

  assert.equal(
    shouldAutoTriageRequirementMessage({
      currentUserId: 'user-me',
      mentionedMe: true,
      isUpdate: true,
      message: {
        id: 'm3',
        authorType: 'human',
        authorUserId: 'user-bob',
        messageKind: 'workflow_card',
        content: 'Updated card',
        cardPayload: { cardKind: 'rework', targetUserIds: ['user-me'] }
      }
    }),
    false,
    'isUpdate=true MUST never re-trigger triage'
  )

  assert.equal(
    shouldAutoTriageRequirementMessage({
      currentUserId: 'user-me',
      mentionedMe: true,
      isUpdate: false,
      message: {
        id: 'm4',
        authorType: 'agent',
        authorUserId: null,
        messageKind: 'bot_reply',
        content: 'Bot reply',
        mentionedUserIds: ['user-me']
      }
    }),
    false,
    'bot_reply MUST never trigger triage'
  )

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-triage-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    const events: MentionTriageEvent[] = []
    const effects: RequirementBotEffectEvent[] = []
    let aiRuns = 0

    const makeManager = () =>
      new MentionTriageManager({
        spaceManager,
        getCurrentUserId: () => 'user-me',
        getSettings: () => DEFAULT_APP_SETTINGS,
        listProjects: async () => [],
        listRequirementSessions: async () => [],
        getStageBindings: async () => ({}),
        runFastUtilityTurn: async () => {
          aiRuns++
          return {
            ok: true,
            text: JSON.stringify({
              summary: 'Backend response schema changed field status -> state',
              impactAssessment: 'Update frontend parser & types',
              keyPoints: ['Rename field status to state'],
              urgency: 'high',
              suggestedActions: [
                {
                  id: 'act-new',
                  kind: 'open_new_session_modal',
                  label: 'Open Frontend Session',
                  description: 'Create a dedicated frontend adaptation session',
                  primary: true,
                  payload: { suggestedTitle: 'Adapt state field', prompt: 'Update status -> state' }
                }
              ]
            }),
            agentType: 'antigravity',
            modelId: 'gemini-3-flash',
            reasoningEffort: 'low',
            latencyMs: 80
          }
        },
        emitTriageEvent: (e) => events.push(e),
        emitBotEffect: (e) => effects.push(e)
      })

    const mgr1 = makeManager()
    const res1 = await mgr1.triggerAnalysis({
      requirementId: 'req-1',
      requirementCode: 'REQ-1',
      groupSessionId: 'grp-1',
      messageId: 'msg-100',
      messageSeq: 10,
      handoffId: 'ho-100',
      cardKind: 'contract_change',
      messageContent: 'Field status renamed to state'
    })
    assert.equal(res1.ok, true)
    assert.equal(res1.record?.status, 'ready')
    assert.equal(aiRuns, 1)

    // Duplicate via same handoffId under different messageId is deduped!
    const resDup = await mgr1.triggerAnalysis({
      requirementId: 'req-1',
      groupSessionId: 'grp-1',
      messageId: 'msg-100-alt',
      handoffId: 'ho-100',
      cardKind: 'contract_change',
      messageContent: 'Field status renamed to state'
    })
    assert.equal(resDup.ok, true)
    assert.equal(aiRuns, 1, 'Duplicate handoffId must not re-run AI')

    // Recreate manager (simulates app restart) -> persisted record prevents re-run!
    const mgr2 = makeManager()
    const loaded = await mgr2.listRecords({ requirementId: 'req-1' })
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0]?.summary, 'Backend response schema changed field status -> state')

    await mgr2.triggerAnalysis({
      requirementId: 'req-1',
      groupSessionId: 'grp-1',
      messageId: 'msg-100',
      cardKind: 'contract_change',
      messageContent: 'Field status renamed to state'
    })
    assert.equal(aiRuns, 1, 'Restarted manager must dedup from mention-triage.json')

    // Execute suggested action
    const execRes = await mgr2.executeAction({
      triageKey: loaded[0]!.key,
      actionId: 'act-new'
    })
    assert.equal(execRes.ok, true)
    assert.equal(execRes.effect?.type, 'open_new_session_modal')
    assert.ok(execRes.record?.executedActionIds.includes('act-new'))

    // Strict Vendor ToS compliance: background WS/SSE incoming mentions NEVER invoke local CLI
    await mgr2.ingestIncomingMessage({
      requirementId: 'req-ws-bg',
      requirementCode: 'REQ-BG',
      requirementTitle: 'Background Push Test',
      groupSessionId: 'grp-bg',
      mentionedMe: true,
      isUpdate: false,
      message: {
        id: 'msg-ws-1',
        seq: 1,
        authorType: 'human',
        authorUserId: 'user-bob',
        messageKind: 'workflow_card',
        content: 'Please implement checkout refund callback',
        mentionedUserIds: ['user-me'],
        cardPayload: {
          cardKind: 'task_dispatch',
          toStageId: 'st-bg',
          toStageName: 'Backend',
          targetUserIds: ['user-me']
        }
      }
    })
    const bgRecs = await mgr2.listRecords({ requirementId: 'req-ws-bg' })
    assert.equal(bgRecs.length, 1)
    assert.equal(bgRecs[0]?.status, 'pending', 'WS push must record pending status without CLI call')
    assert.ok(
      (bgRecs[0]?.suggestedActions.length ?? 0) >= 2,
      'Pending record must already have instant 0-token deterministic suggestedActions'
    )
    assert.equal(aiRuns, 1, 'ingestIncomingMessage MUST invoke 0 background CLI turns')

    // Non-interactive triggerAnalysis guard also invokes 0 CLI calls (formal workflow cards only)
    const nonInteractiveRes = await mgr2.triggerAnalysis({
      requirementId: 'req-ws-bg',
      groupSessionId: 'grp-bg',
      messageId: 'msg-ws-2',
      cardKind: 'rework',
      messageContent: 'Please rework validation logic',
      interactive: false
    })
    assert.equal(nonInteractiveRes.ok, true)
    assert.equal(nonInteractiveRes.record?.status, 'pending')
    assert.equal(aiRuns, 1, 'interactive:false MUST invoke 0 CLI turns')

    // Plain mention is strictly rejected for both interactive:false and interactive:true
    const rejectedPlainMention = await mgr2.triggerAnalysis({
      requirementId: 'req-ws-bg',
      groupSessionId: 'grp-bg',
      messageId: 'msg-plain-mention',
      cardKind: 'mention',
      messageContent: 'Hey @me FYI',
      interactive: true
    })
    assert.equal(rejectedPlainMention.ok, false, 'Plain mention must be rejected by triggerAnalysis')
    assert.equal(aiRuns, 1, 'Rejected plain mention must invoke 0 CLI turns')

    // Offline catch-up backlog: 5 recent actionable notifications -> 0 background CLI runs, ALL 5 pending with instant deterministic actions
    const backlog = Array.from({ length: 5 }, (_, i) => ({
      id: `notif-${i}`,
      teamId: 'team-1',
      recipientUserId: 'user-me',
      requirementId: 'req-backlog',
      kind: 'task_dispatched' as const,
      title: `Task ${i}`,
      body: `Fix bug ${i}`,
      payload: { groupSessionId: 'grp-b', groupMessageId: `msg-b-${i}`, groupMessageSeq: i + 1 },
      actionStatus: 'pending' as const,
      createdAt: new Date(Date.now() - i * 1000).toISOString()
    }))
    await mgr2.ingestSyncBacklog(backlog)
    await new Promise((r) => setTimeout(r, 50))
    const backlogRecs = await mgr2.listRecords({ requirementId: 'req-backlog' })
    assert.equal(backlogRecs.length, 5)
    assert.equal(backlogRecs.filter((r) => r.status === 'pending').length, 5, 'All backlog items stay pending')
    assert.ok(
      backlogRecs.every((r) => r.suggestedActions.length >= 2),
      'Every backlog item must have instant 0-token deterministic suggestedActions'
    )
    assert.equal(aiRuns, 1, 'ingestSyncBacklog MUST invoke 0 background/offline CLI turns')
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('formatRequirementGroupContextDelta & LocalAgentEngine Turn 1 + Turn 2+ incremental injection', async () => {
  const messages: RequirementGroupMessageLike[] = [
    { id: 'm1', seq: 1, authorType: 'system', messageKind: 'system', content: 'Member joined' },
    { id: 'm2', seq: 2, authorType: 'system', messageKind: 'status_transition', content: 'Backend moved pending -> active' },
    {
      id: 'm3',
      seq: 3,
      authorType: 'human',
      authorDisplayName: 'Bob',
      messageKind: 'workflow_card',
      content: 'Contract updated',
      cardPayload: {
        cardKind: 'contract_change',
        status: 'pending',
        fromStageName: 'Backend',
        toStageName: 'Frontend',
        targetDisplayNames: ['Alice'],
        gitRefs: [{ branch: 'tboat/req-9', commitSha: 'abcdef1234', changedFiles: ['src/api.ts'] }],
        markdownContent: 'Added field `currency` to OrderDTO.'
      }
    },
    {
      id: 'm4',
      seq: 4,
      authorType: 'agent',
      authorDisplayName: 'TBoat 助手',
      invokedByDisplayName: 'Bob',
      messageKind: 'bot_reply',
      compactSummary: 'Created Frontend session.',
      content: 'Long verbose text that should be compacted',
      botAction: { actions: [{ type: 'create_session', status: 'executed', summary: 'FE Tab' }] }
    }
  ]

  const delta = formatRequirementGroupContextDelta(messages, {
    afterSeq: 0,
    isFirstTurn: true,
    requirementCode: 'REQ-9'
  })
  assert.equal(delta.count, 3, 'plain system join excluded; transition + card + compact bot included')
  assert.equal(delta.maxSeq, 4)
  assert.ok(!delta.block.includes('Member joined'))
  assert.ok(delta.block.includes('[#2 Transition] Backend moved pending -> active'))
  assert.ok(delta.block.includes('[#3 Card:contract_change | Backend -> Frontend | targets=@Alice | status=pending]'))
  assert.ok(delta.block.includes('Added field `currency` to OrderDTO.'))
  assert.ok(delta.block.includes('Created Frontend session.'))
  assert.ok(!delta.block.includes('Long verbose text'))

  const header = buildMountedRequirementHeader({
    code: 'REQ-9',
    title: 'Multi-Currency Checkout',
    boardStatus: 'in_progress',
    prdContent: 'Support USD and EUR.'
  })
  assert.ok(header.includes('<requirement_mounted_context code="REQ-9"'))
  assert.ok(header.includes('Support USD and EUR.'))

  // Test LocalAgentEngine Turn 1 + Turn 2+ incremental injection & cursor advancement
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-engine-ctx-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'http://localhost:3100',
      teamId: 'team-1',
      teamName: 'Core',
      autoSwitchToEnterprise: true
    })

    const capturedTurns: Array<{
      externalThreadId: string | null
      systemContext?: string
      text: string
      workbenchMcpUrl?: string | null
    }> = []
    let failNextTurn = false

    const engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        skillsDir: '',
        activeCount: 0,
        lastSyncAt: null,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => DEFAULT_APP_SETTINGS,
      getMainWindow: () => null,
      emitEvent: () => {}
    })
    engine.setWorkbenchMcpConfig({
      baseUrl: 'http://127.0.0.1:41001',
      mcpUrl: 'http://127.0.0.1:41001/mcp',
      token: 'bot-tok',
      devToken: 'dev-tok',
      readOnlyToken: 'ro-tok'
    })

    engine.registerAdapter(
      makeMockAdapter('codex', async (params) => {
        capturedTurns.push({
          externalThreadId: params.externalThreadId,
          systemContext: params.systemContext,
          text: params.text,
          workbenchMcpUrl: params.workbenchMcp?.mcpUrl ?? null
        })
        params.callbacks.onExternalThreadId('ext-thread-9')
        if (failNextTurn) {
          params.callbacks.onEvent({
            type: 'turn_failed',
            sessionId: params.sessionId,
            messageId: params.messageId,
            error: 'Simulated failure'
          })
          return
        }
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          delta: 'Done'
        })
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          durationMs: 12
        })
      })
    )

    const session = await engine.createSession({
      agentType: 'codex',
      title: 'Frontend Dev',
      requirementId: 'req-9',
      requirementCode: 'REQ-9',
      requirementTitle: 'Multi-Currency Checkout',
      requirementGroupSessionId: 'grp-9',
      requirementContextEnabled: true
    })

    // Hidden requirement_bot session should never appear in listSessions / listRequirementSessions
    await engine.createSession({
      sessionRole: 'requirement_bot',
      agentType: 'codex',
      title: 'Bot REQ-9',
      requirementId: 'req-9',
      groupSessionId: 'grp-9'
    })
    const visibleReqSessions = await engine.listRequirementSessions('req-9')
    assert.equal(visibleReqSessions.length, 1)
    assert.equal(visibleReqSessions[0]?.id, session.id)

    // Turn 1 (Progressive Disclosure): ONLY tiny static <requirement_reference> pointer + <tboat_workbench_tools> in systemContext;
    // ZERO group chat messages dumped, ZERO full PRD dumped, ZERO HTTP fetch!
    const send1 = await engine.sendMessage(session.id, { text: 'Implement currency selector' })
    assert.equal(send1.ok, true)
    assert.equal(send1.userMessage?.text, 'Implement currency selector')
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(capturedTurns.length, 1)
    assert.ok(
      capturedTurns[0]?.systemContext?.includes('<requirement_reference id="req-9" code="REQ-9"'),
      'Turn 1 must inject tiny static <requirement_reference> pointer'
    )
    assert.ok(
      capturedTurns[0]?.systemContext?.includes('<tboat_workbench_tools>'),
      'Turn 1 must inject static progressive disclosure MCP guidance'
    )
    assert.ok(
      !capturedTurns[0]?.systemContext?.includes('<requirement_mounted_context'),
      'Turn 1 must NOT eagerly dump full PRD/stages/cards'
    )
    assert.equal(
      capturedTurns[0]?.text,
      'Implement currency selector',
      'Turn 1 turnText must contain ZERO eagerly preloaded group chat messages'
    )
    assert.equal(capturedTurns[0]?.workbenchMcpUrl, 'http://127.0.0.1:41001/mcp')

    const afterTurn1 = await engine.getSession(session.id)
    assert.equal(afterTurn1?.externalThreadId, 'ext-thread-9')

    // Turn 2: failed turn leaves session usable
    failNextTurn = true
    await engine.sendMessage(session.id, { text: 'Check tests' })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(capturedTurns[1]?.text, 'Check tests', 'Turn 2 must add ZERO group chat text')
    assert.equal(capturedTurns[1]?.systemContext, undefined, 'Turn 2 must not rebuild static systemContext')

    // Turn 3: explicit setSessionContext on Turn 2+ injects ONLY the explicit note (still 0 eager group chat)
    failNextTurn = false
    await engine.setSessionContext(session.id, 'Refreshed handoff note')
    await engine.sendMessage(session.id, { text: 'Retry tests' })
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(capturedTurns.length, 3)
    assert.equal(capturedTurns[2]?.externalThreadId, 'ext-thread-9')
    assert.equal(
      capturedTurns[2]?.text,
      'Refreshed handoff note\n\nRetry tests',
      'Turn 3 must include explicit setSessionContext note and ZERO eager group chat delta'
    )

    // Turn 4: clean follow-up sends pure user prompt (0 extra tokens, 0 HTTP calls)
    await engine.sendMessage(session.id, { text: 'Follow-up with zero extra overhead' })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(capturedTurns[3]?.text, 'Follow-up with zero extra overhead')
    assert.equal(capturedTurns[3]?.systemContext, undefined)

    // Dev session with requirementContextEnabled: false omits BOTH <requirement_reference> AND workbenchMcp
    const disabledSession = await engine.createSession({
      agentType: 'codex',
      title: 'Isolated Dev',
      requirementId: 'req-9',
      requirementCode: 'REQ-9',
      requirementContextEnabled: false
    })
    await engine.sendMessage(disabledSession.id, { text: 'Pure isolated coding' })
    await new Promise((r) => setTimeout(r, 30))
    const disabledTurn = capturedTurns[4]!
    assert.ok(
      !(disabledTurn.systemContext ?? '').includes('<requirement_reference'),
      'requirementContextEnabled:false must omit <requirement_reference>'
    )
    assert.equal(disabledTurn.workbenchMcpUrl, null, 'requirementContextEnabled:false must not mount workbenchMcp')

    // Verify runFastUtilityTurn uses resetThread=true on warm utility runtime
    const utilityCalls: Array<{ sessionId: string; resetThread?: boolean; permissionMode: string }> = []
    engine.registerAdapter(
      makeMockAdapter('antigravity', async (params) => {
        utilityCalls.push({
          sessionId: params.sessionId,
          resetThread: params.resetThread,
          permissionMode: params.permissionMode
        })
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          delta: '{"ok":true}'
        })
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          durationMs: 5
        })
      })
    )
    const u1 = await engine.runFastUtilityTurn({
      prompt: 'test 1',
      preferredAgentType: 'antigravity',
      timeoutMs: 3000
    })
    const u2 = await engine.runFastUtilityTurn({
      prompt: 'test 2',
      preferredAgentType: 'antigravity',
      timeoutMs: 3000
    })
    assert.equal(u1.ok, true)
    assert.equal(u2.ok, true)
    assert.equal(utilityCalls.length, 2)
    assert.equal(utilityCalls[0]?.sessionId, utilityCalls[1]?.sessionId, 'reuses warm utility runtime sessionId')
    assert.equal(utilityCalls[0]?.resetThread, true)
    assert.equal(utilityCalls[1]?.resetThread, true)
    assert.equal(utilityCalls[0]?.permissionMode, 'plan')

    await engine.disposeAll()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('WorkbenchMcpServer enforces Bearer auth, exposes 10 static tools, executes local actions into turn ledger, and guards scope/ownership/confirmation', async () => {
  const now = new Date().toISOString()
  const stages: RequirementStage[] = [
    makeStage({ id: 'st-mine', requirementId: 'req-mcp', name: 'Backend', status: 'pending', assigneeUserId: 'user-me' }),
    makeStage({ id: 'st-bob', requirementId: 'req-mcp', name: 'Frontend', status: 'pending', assigneeUserId: 'user-bob' })
  ]
  const mockCtx: RequirementGroupContextResponse = {
    requirement: {
      id: 'req-mcp',
      teamId: 'team-1',
      code: 'REQ-MCP',
      title: 'MCP Workbench Verification',
      prdContent: 'Create real sessions via tboat-workbench MCP tools.',
      prdLinks: [],
      boardStatus: 'in_progress',
      priority: 'high',
      position: 0,
      createdByUserId: 'user-me',
      stages,
      handoffs: [],
      groupLatestMessageSeq: 4,
      createdAt: now,
      updatedAt: now
    },
    groupSession: {
      id: 'grp-mcp',
      teamId: 'team-1',
      title: 'REQ-MCP Group',
      mode: 'group',
      triggerMode: 'mention_only',
      status: 'active',
      createdByUserId: 'user-me',
      activeAgentKind: 'codex',
      privateKnowledgeAllowed: false,
      createdAt: now,
      updatedAt: now
    },
    bot: {
      id: 'tboat-requirement-bot',
      handle: 'bot',
      displayName: 'TBoat 助手',
      description: '',
      capabilities: []
    },
    messages: [
      {
        id: 'm1',
        sessionId: 'grp-mcp',
        seq: 1,
        authorType: 'human',
        authorDisplayName: 'Alice',
        content: 'Please set up Backend session',
        mentions: [],
        metadata: {},
        createdAt: now
      }
    ],
    latestMessageSeq: 1,
    hasMore: false,
    activeCards: [],
    sessions: [],
    renderedContextMarkdown: ''
  }

  const effects: RequirementBotEffectEvent[] = []
  const sentPrompts: Array<{ sessionId: string; prompt: string }> = []
  const transitions: Array<{ requirementId: string; stageId: string; command: string }> = []
  const sessionsById = new Map<string, LocalSessionSummary>([
    [
      'sess-same',
      {
        id: 'sess-same',
        title: 'Backend Dev',
        agentType: 'codex',
        projectId: 'proj-1',
        pinned: false,
        workspacePath: '/tmp/repo-a',
        externalThreadId: null,
        requirementId: 'req-mcp',
        requirementStageId: 'st-mine',
        modelId: 'gpt-5-mini',
        reasoningEffort: 'medium',
        serviceTier: 'default',
        permissionMode: 'accept_edits',
        approvalMode: 'ask',
        status: 'idle',
        messageCount: 1,
        changedFileCount: 0,
        queuedCount: 0,
        lastTurnDurationMs: null,
        lastMessagePreview: 'Ready',
        createdAt: now,
        updatedAt: now
      }
    ],
    [
      'sess-foreign',
      {
        id: 'sess-foreign',
        title: 'Other Req Session',
        agentType: 'codex',
        projectId: 'proj-1',
        pinned: false,
        workspacePath: '/tmp/repo-a',
        externalThreadId: null,
        requirementId: 'req-OTHER',
        modelId: null,
        reasoningEffort: null,
        serviceTier: 'default',
        permissionMode: 'accept_edits',
        approvalMode: 'ask',
        status: 'idle',
        messageCount: 0,
        changedFileCount: 0,
        queuedCount: 0,
        lastTurnDurationMs: null,
        lastMessagePreview: '',
        createdAt: now,
        updatedAt: now
      }
    ]
  ])

  const server = new WorkbenchMcpServer({
    target: {
      getCurrentUserId: () => 'user-me',
      getDefaultAgentType: () => 'codex',
      fetchRequirementGroupContext: async (reqId) => (reqId === 'req-mcp' ? mockCtx : null),
      listLocalProjects: async () => [
        {
          id: 'proj-1',
          name: 'Core API',
          folderPath: '/tmp/repo-a',
          archived: false,
          createdAt: now,
          updatedAt: now
        }
      ],
      getStageBindings: async () => ({}),
      listWorktrees: async () => [],
      listRequirementSessions: async (reqId) =>
        Array.from(sessionsById.values()).filter((s) => s.requirementId === reqId),
      getLocalSession: async (sid) => {
        const s = sessionsById.get(sid)
        if (!s) return null
        return {
          ...s,
          planSteps: [],
          usage: null,
          draftText: '',
          queuedMessages: [],
          messages: [{ id: 'lm-1', role: 'user', createdAt: now, text: 'Hello', blocks: [] }],
          changedFiles: []
        }
      },
      createRequirementSession: async (input) => {
        const created = {
          id: 'sess-created-mcp',
          title: input.title || 'New MCP Session',
          agentType: input.agentType,
          projectId: input.projectId ?? null,
          pinned: false,
          workspacePath: '/tmp/repo-a',
          externalThreadId: null,
          requirementId: input.requirementId ?? null,
          requirementStageId: input.requirementStageId ?? null,
          requirementGroupSessionId: input.requirementGroupSessionId ?? null,
          modelId: input.modelId ?? null,
          reasoningEffort: input.reasoningEffort ?? null,
          serviceTier: 'default' as const,
          permissionMode: 'accept_edits' as const,
          approvalMode: 'ask' as const,
          status: 'idle' as const,
          planSteps: [],
          usage: null,
          draftText: '',
          queuedMessages: [],
          lastTurnDurationMs: null,
          messages: [],
          changedFiles: [],
          createdAt: now,
          updatedAt: now
        }
        return { ok: true, session: created }
      },
      sendOrQueueToSession: async (sessionId, prompt) => {
        sentPrompts.push({ sessionId, prompt })
        return { ok: true, queued: false }
      },
      transitionStage: async (requirementId, stageId, command) => {
        transitions.push({ requirementId, stageId, command })
        return { ok: true }
      },
      emitBotEffect: (eff) => effects.push(eff)
    }
  })

  try {
    const conn = await server.start()
    assert.ok(conn.mcpUrl.startsWith('http://127.0.0.1:'), 'Workbench MCP binds loopback 127.0.0.1')

    // 1. Unauthorized call rejected with 401
    const unauthRes = await fetch(conn.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    })
    assert.equal(unauthRes.status, 401, 'Missing Bearer token must return 401')

    const callRpc = async (method: string, params?: Record<string, unknown>, id = 1) => {
      const res = await fetch(conn.mcpUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${conn.token}`
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
      })
      assert.equal(res.status, 200, `RPC ${method} should return HTTP 200`)
      return (await res.json()) as {
        result?: {
          protocolVersion?: string
          tools?: Array<{ name: string }>
          isError?: boolean
          structuredContent?: Record<string, unknown>
          content?: Array<{ text: string }>
        }
      }
    }

    // 2. initialize + tools/list expose all 10 static tools
    const initRpc = await callRpc('initialize', {}, 1)
    assert.ok(initRpc.result?.protocolVersion, 'initialize must return protocolVersion')

    const listRpc = await callRpc('tools/list', {}, 2)
    assert.equal(listRpc.result?.tools?.length, WORKBENCH_MCP_TOOLS.length - 1)
    assert.equal(
      listRpc.result?.tools?.length,
      15,
      'Bot scope exposes 15 static workbench MCP tools (excluding dev-only workbench_upsert_stage_note)'
    )
    assert.equal(
      listRpc.result?.tools?.some((t) => t.name === 'workbench_upsert_stage_note'),
      false,
      'Bot scope must not expose workbench_upsert_stage_note'
    )

    // 3. Open per-turn action ledger and exercise mutating + guarded tools
    const ledgerId = server.beginTurnLedger('req-mcp')

    const parseToolPayload = (rpc: {
      result?: {
        isError?: boolean
        content?: Array<{ text: string }>
      }
    }): Record<string, unknown> => {
      const txt = rpc.result?.content?.[0]?.text ?? '{}'
      return JSON.parse(txt) as Record<string, unknown>
    }

    // 3a. workbench_create_session -> creates real session & records in ledger + emits UI effects
    const createRpc = await callRpc(
      'tools/call',
      {
        name: 'workbench_create_session',
        arguments: {
          requirementId: 'req-mcp',
          title: 'MCP Created Backend',
          stageId: 'st-mine',
          projectId: 'proj-1',
          initialPrompt: 'Implement endpoint',
          focus: true
        }
      },
      3
    )
    assert.equal(createRpc.result?.isError, undefined, 'workbench_create_session should succeed')
    assert.equal(parseToolPayload(createRpc).sessionId, 'sess-created-mcp')
    assert.ok(
      effects.some((e) => e.type === 'session_created' && e.session.id === 'sess-created-mcp'),
      'workbench_create_session must emit session_created UI effect'
    )

    // 3b. workbench_send_to_session same-requirement succeeds; cross-requirement rejected with workbench_scope_violation
    const sendOkRpc = await callRpc(
      'tools/call',
      {
        name: 'workbench_send_to_session',
        arguments: { requirementId: 'req-mcp', sessionId: 'sess-same', prompt: 'Run unit tests' }
      },
      4
    )
    assert.equal(sendOkRpc.result?.isError, undefined, 'Same-requirement send_to_session should succeed')
    assert.equal(sentPrompts.length, 1)
    assert.equal(sentPrompts[0]?.sessionId, 'sess-same')

    const sendCrossRpc = await callRpc(
      'tools/call',
      {
        name: 'workbench_send_to_session',
        arguments: { requirementId: 'req-mcp', sessionId: 'sess-foreign', prompt: 'Leak attempt' }
      },
      5
    )
    assert.equal(sendCrossRpc.result?.isError, true, 'Cross-requirement session must be rejected')
    assert.equal(
      parseToolPayload(sendCrossRpc).code,
      'workbench_scope_violation',
      'Cross-requirement error code must be workbench_scope_violation'
    )

    // 3c. workbench_start_my_stage allows own stage, rejects teammate's stage
    const startMineRpc = await callRpc(
      'tools/call',
      {
        name: 'workbench_start_my_stage',
        arguments: { requirementId: 'req-mcp', stageId: 'st-mine' }
      },
      6
    )
    assert.equal(startMineRpc.result?.isError, undefined, 'Starting own pending stage should succeed')
    assert.equal(transitions.length, 1)
    assert.equal(transitions[0]?.stageId, 'st-mine')

    const startBobRpc = await callRpc(
      'tools/call',
      {
        name: 'workbench_start_my_stage',
        arguments: { requirementId: 'req-mcp', stageId: 'st-bob' }
      },
      7
    )
    assert.equal(startBobRpc.result?.isError, true, 'Starting teammate stage must be rejected')
    assert.equal(parseToolPayload(startBobRpc).code, 'workbench_permission_denied')
    assert.equal(transitions.length, 1, 'Rejected start must not call transitionStage')

    // 3d. workbench_propose_stage_action NEVER mutates server; records needs_confirmation in ledger
    const proposeRpc = await callRpc(
      'tools/call',
      {
        name: 'workbench_propose_stage_action',
        arguments: {
          requirementId: 'req-mcp',
          stageId: 'st-mine',
          command: 'dispatch',
          targetStageId: 'st-bob',
          dispatchKind: 'rework',
          summary: 'Dispatch rework to Frontend',
          markdownContent: 'Update DTO fields'
        }
      },
      8
    )
    assert.equal(proposeRpc.result?.isError, undefined, 'workbench_propose_stage_action should succeed')
    assert.equal(parseToolPayload(proposeRpc).status, 'needs_confirmation')
    assert.equal(transitions.length, 1, 'propose_stage_action must never mutate server directly')

    const ledger = server.finishTurnLedger(ledgerId)
    assert.equal(ledger.createdSessions.length, 1)
    assert.equal(ledger.createdSessions[0]?.id, 'sess-created-mcp')
    assert.equal(ledger.actions.length, 4, 'create + send + start_my_stage + propose_stage_action recorded')
    assert.equal(ledger.actions[0]?.type, 'create_session')
    assert.equal(ledger.actions[1]?.type, 'send_to_session')
    assert.equal(ledger.actions[2]?.type, 'workflow_stage_action')
    assert.equal(ledger.actions[2]?.status, 'executed')
    assert.equal(ledger.actions[3]?.type, 'workflow_stage_action')
    assert.equal(ledger.actions[3]?.status, 'needs_confirmation')
  } finally {
    await server.stop()
  }
})

test('RequirementBot v2.1 uses pure static Turn-1 prefix, minimal append-only Turn-2+ delta without self-echo or duplicate trigger, bare @bot handling, and MCP ledger', async () => {
  const now = new Date().toISOString()
  assert.equal(isBareBotMentionPrompt('@bot', 'bot', 'TBoat 助手'), true)
  assert.equal(isBareBotMentionPrompt('@TBoat 助手  ', 'bot', 'TBoat 助手'), true)
  assert.equal(isBareBotMentionPrompt('@bot create a frontend session', 'bot', 'TBoat 助手'), false)

  const stages: RequirementStage[] = [
    makeStage({ id: 'st-1', requirementId: 'req-cache', name: 'API', status: 'in_progress' as never, assigneeUserId: 'user-me' })
  ]
  const mockCtx: RequirementGroupContextResponse = {
    requirement: {
      id: 'req-cache',
      teamId: 'team-1',
      code: 'REQ-CACHE',
      title: 'Prompt Cache Friendly Bot',
      prdContent: 'Immutable static PRD requirements.',
      prdLinks: [{ title: 'Spec', url: 'https://example.com/spec' }],
      boardStatus: 'in_progress',
      priority: 'high',
      position: 0,
      createdByUserId: 'user-me',
      stages,
      handoffs: [],
      groupLatestMessageSeq: 8,
      createdAt: now,
      updatedAt: now
    },
    groupSession: {
      id: 'grp-cache',
      teamId: 'team-1',
      title: 'REQ-CACHE Group',
      mode: 'group',
      triggerMode: 'mention_only',
      status: 'active',
      createdByUserId: 'user-me',
      activeAgentKind: 'codex',
      privateKnowledgeAllowed: false,
      createdAt: now,
      updatedAt: now
    },
    bot: {
      id: 'tboat-requirement-bot',
      handle: 'bot',
      displayName: 'TBoat 助手',
      description: '',
      capabilities: []
    },
    messages: [
      {
        id: 'msg-5',
        sessionId: 'grp-cache',
        seq: 5,
        authorType: 'agent',
        authorDisplayName: 'TBoat 助手',
        invokedByUserId: 'user-me',
        invokedByDisplayName: 'Alice',
        messageKind: 'bot_reply',
        content: 'My own prior bot reply (should be excluded on Turn 2!)',
        compactSummary: 'My own prior bot reply',
        mentions: [],
        metadata: {},
        createdAt: now
      },
      {
        id: 'msg-6',
        sessionId: 'grp-cache',
        seq: 6,
        authorType: 'agent',
        authorDisplayName: 'TBoat 助手',
        invokedByUserId: 'user-bob',
        invokedByDisplayName: 'Bob',
        messageKind: 'bot_reply',
        content: 'Bob bot reply (teammate, must be KEPT!)',
        compactSummary: 'Bob bot reply summary',
        mentions: [],
        metadata: {},
        createdAt: now
      },
      {
        id: 'msg-7',
        sessionId: 'grp-cache',
        seq: 7,
        authorType: 'human',
        authorDisplayName: 'Alice',
        content: 'Please spin up a new Backend session for payment retries',
        mentions: [],
        metadata: {},
        createdAt: now
      },
      {
        id: 'msg-8',
        sessionId: 'grp-cache',
        seq: 8,
        authorType: 'human',
        authorDisplayName: 'Alice',
        content: '@bot',
        mentions: [],
        metadata: {},
        createdAt: now
      }
    ] as never,
    latestMessageSeq: 8,
    hasMore: false,
    activeCards: [
      {
        id: 'card-mut',
        sessionId: 'grp-cache',
        seq: 2,
        authorType: 'human',
        content: 'MUTABLE_ACTIVE_CARD_SENTINEL',
        mentions: [],
        metadata: {},
        cardPayload: {
          cardKind: 'rework',
          status: 'pending',
          markdownSummary: 'MUTABLE_ACTIVE_CARD_SENTINEL'
        },
        createdAt: now
      } as never
    ],
    sessions: [],
    renderedContextMarkdown: ''
  }

  // Verify pure static Turn-1 prompt contains static PRD teaser & MCP tools, NEVER mutable stage statuses / activeCards
  const staticSys = buildBotSystemPrompt(mockCtx, 'en')
  assert.ok(
    staticSys.includes('<requirement_static_context id="req-cache" code="REQ-CACHE"'),
    'Static header present'
  )
  assert.ok(staticSys.includes('Immutable static PRD requirements.'), 'Static PRD present')
  assert.ok(staticSys.includes('<tboat_workbench_tools>'), 'Static workbench MCP guidance present')
  assert.ok(!staticSys.includes('MUTABLE_ACTIVE_CARD_SENTINEL'), 'Turn-1 system prompt must NOT embed mutable activeCards')
  assert.ok(!staticSys.includes('<requirement_state_snapshot'), 'No per-turn snapshot dump')
  assert.ok(!staticSys.includes('tboat-bot-actions'), 'Bot prompt must instruct real MCP tools, not legacy text fence')

  // Simulate Turn 2 (warm thread: externalThreadId present, lastSyncedGroupSeq=4, lastPostedBotSeq=5)
  let capturedTurn2: { systemContext?: string; turnText: string } | null = null
  let advancedArgs: { latestSeq: number; postedBotSeq?: number } | null = null
  let postedBotActionsCount = 0
  let ledgerOpened = 0
  let ledgerClosed = 0

  const orchestrator = new RequirementBotOrchestrator({
    getCurrentUserId: () => 'user-me',
    getLocale: () => 'en',
    fetchGroupContext: async () => mockCtx,
    getBotThreadStatus: async () => ({
      lastSyncedGroupSeq: 4,
      lastPostedBotSeq: 5,
      externalThreadId: 'warm-bot-thread',
      agentType: 'codex'
    }),
    beginTurnLedger: () => {
      ledgerOpened += 1
      return 'ledger-1'
    },
    finishTurnLedger: () => {
      ledgerClosed += 1
      return {
        actions: [
          {
            id: 'act-mcp-1',
            type: 'create_session',
            status: 'executed',
            summary: 'Payment Retries Session',
            sessionId: 'sess-pay-1',
            sessionTitle: 'Payment Retries Session'
          }
        ],
        createdSessions: []
      }
    },
    runBotLocalTurn: async (turnInput) => {
      capturedTurn2 = {
        systemContext: turnInput.systemContext,
        turnText: turnInput.turnText
      }
      return {
        ok: true,
        localSessionId: 'bot-sess-cache',
        agentKind: 'codex',
        modelId: 'gpt-5',
        replyText: 'Created the Payment Retries session via workbench MCP.',
        lastSyncedGroupSeq: 8,
        toolCallCount: 1
      }
    },
    advanceBotSeq: async (_reqId, _gid, latestSeq, postedBotSeq) => {
      advancedArgs = { latestSeq, postedBotSeq }
    },
    postBotReply: async (_gid, payload) => {
      postedBotActionsCount = payload.botAction?.actions.length ?? 0
      return { ok: true, message: { id: 'msg-9' }, latestMessageSeq: 9 }
    },
    listRequirementSessions: async () => [],
    listLocalProjects: async () => [],
    createRequirementSession: async () => ({ ok: false }),
    sendOrQueueToSession: async () => ({ ok: true }),
    transitionStage: async () => ({ ok: true }),
    dispatchStageTasks: async () => ({ ok: true }),
    emitBotEffect: () => {}
  })

  const res = await orchestrator.runBotTurn({
    requirementId: 'req-cache',
    groupSessionId: 'grp-cache',
    prompt: '@bot',
    replyToMessageId: 'msg-8',
    replyToSeq: 8
  })

  assert.equal(res.ok, true)
  assert.equal(ledgerOpened, 1)
  assert.equal(ledgerClosed, 1)
  assert.equal(postedBotActionsCount, 1, 'MCP ledger action must attach to published bot reply')
  assert.equal(res.executedActions[0]?.sessionId, 'sess-pay-1')
  assert.equal(advancedArgs?.latestSeq, 9)
  assert.equal(advancedArgs?.postedBotSeq, 9, 'advanceBotSeq must record postedBotSeq for future self-echo exclusion')

  assert.equal(capturedTurn2?.systemContext, undefined, 'Turn 2 must NOT resend systemContext')
  const turnText = capturedTurn2?.turnText ?? ''
  assert.ok(!turnText.includes('<requirement_state_snapshot'), 'Turn 2 must NOT dump requirement_state_snapshot')
  assert.ok(!turnText.includes('<requirement_sessions_inventory'), 'Turn 2 must NOT dump requirement_sessions_inventory')
  assert.ok(!turnText.includes('<local_projects_catalog'), 'Turn 2 must NOT dump local_projects_catalog')
  assert.ok(!turnText.includes('My own prior bot reply'), 'Self-echo bot_reply <= lastPostedBotSeq must be excluded')
  assert.ok(turnText.includes('Bob bot reply summary'), 'Teammate bot_reply must be preserved in delta')
  assert.ok(
    turnText.includes('Please spin up a new Backend session for payment retries'),
    'Preceding message #7 must be in <group_chat_delta>'
  )
  assert.ok(!turnText.includes('[#8]'), 'Triggering message #8 must not be duplicated inside <group_chat_delta>')
  assert.ok(
    turnText.includes('Bare @bot mention'),
    'Bare @bot prompt must include directive to act on preceding group chat messages'
  )
})

test('Interactive requirement_bot session supports full config, workbenchMcp mounting, non-plan permissionMode, streaming/compact/abort, and forked triage + cached utility threads', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-v21-engine-'))
  let engine: LocalAgentEngine | null = null
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'http://localhost:3100',
      teamId: 'team-1',
      teamName: 'Core',
      autoSwitchToEnterprise: true
    })

    const streamedEvents: Array<{ type: string; sessionId: string }> = []
    const codexTurns: AgentSendTurnParams[] = []
    let forkCalls = 0
    let abortCalls = 0
    let approvalCalls = 0
    let questionCalls = 0
    let compactCalls = 0
    let utilityTurnCounter = 0

    engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        skillsDir: '',
        activeCount: 0,
        lastSyncAt: null,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => ({
        ...DEFAULT_APP_SETTINGS,
        defaultAgentType: 'codex',
        defaultPermissionMode: 'accept_edits'
      }),
      getMainWindow: () => null,
      emitEvent: (ev) => {
        streamedEvents.push({ type: ev.type, sessionId: ev.sessionId })
      }
    })

    const mockWorkbenchMcp = {
      baseUrl: 'http://127.0.0.1:41999',
      mcpUrl: 'http://127.0.0.1:41999/mcp',
      token: 'test-workbench-token'
    }
    engine.setWorkbenchMcpConfig(mockWorkbenchMcp)

    engine.registerAdapter({
      ...makeMockAdapter('codex', async (params) => {
        codexTurns.push(params)
        if (params.sessionId.startsWith('__tboat_fast_utility__')) {
          utilityTurnCounter += 1
          const assignedThread = params.externalThreadId || `util-thread-${utilityTurnCounter}`
          params.callbacks.onExternalThreadId(assignedThread)
          params.callbacks.onEvent({
            type: 'text_delta',
            sessionId: params.sessionId,
            messageId: params.messageId,
            delta: JSON.stringify({
              summary: 'Cached utility triage',
              impactAssessment: 'Low risk',
              keyPoints: ['Check PR'],
              urgency: 'low',
              suggestedActions: [
                {
                  id: 'u-opt-1',
                  kind: 'acknowledge_or_ignore',
                  label: 'Ack',
                  description: 'Acknowledge',
                  primary: true,
                  payload: {}
                }
              ]
            })
          })
          params.callbacks.onEvent({
            type: 'turn_completed',
            sessionId: params.sessionId,
            messageId: params.messageId,
            durationMs: 4
          })
          return
        }

        if (params.sessionId.startsWith('triage-fork-')) {
          params.callbacks.onEvent({
            type: 'text_delta',
            sessionId: params.sessionId,
            messageId: params.messageId,
            delta: JSON.stringify({
              summary: 'Forked warm bot triage summary',
              impactAssessment: 'Reused 100% parent cache',
              keyPoints: ['Apply contract change'],
              urgency: 'high',
              suggestedActions: [
                {
                  id: 'fork-opt-1',
                  kind: 'open_new_session_modal',
                  label: 'Create FE Session',
                  description: 'Open prefilled modal',
                  primary: true,
                  payload: { suggestedTitle: 'FE Fix', prompt: 'Fix schema' }
                }
              ]
            })
          })
          params.callbacks.onEvent({
            type: 'turn_completed',
            sessionId: params.sessionId,
            messageId: params.messageId,
            durationMs: 6
          })
          return
        }

        // Normal bot turn
        params.callbacks.onExternalThreadId('bot-ext-thread-1')
        params.callbacks.onEvent({
          type: 'thinking_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          blockId: 'th-1',
          delta: 'Inspecting requirement via MCP...'
        })
        params.callbacks.onEvent({
          type: 'tool_call_started',
          sessionId: params.sessionId,
          messageId: params.messageId,
          blockId: 'tc-1',
          name: 'workbench_create_session',
          title: 'Create Session',
          kind: 'mcp'
        })
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          blockId: 'txt-1',
          delta: 'Created the session for you.'
        })
        params.callbacks.onEvent({
          type: 'usage_updated',
          sessionId: params.sessionId,
          usage: {
            inputTokens: 1200,
            cachedInputTokens: 900,
            outputTokens: 80
          }
        })
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          durationMs: 15
        })
      }),
      async forkThread(_sessionId, _cwd, _mcpEnv, _browserMcp, workbenchMcp) {
        forkCalls += 1
        assert.equal(workbenchMcp?.mcpUrl, mockWorkbenchMcp.mcpUrl, 'forkThread must receive workbenchMcp')
        return 'forked-bot-thread-1'
      },
      async abortTurn() {
        abortCalls += 1
      },
      async respondApproval() {
        approvalCalls += 1
        return { ok: true }
      },
      async respondAskQuestion() {
        questionCalls += 1
        return { ok: true }
      },
      async compactThread() {
        compactCalls += 1
        return true
      }
    })

    // 1. Interactive bot session creation & config update
    const snap1 = await engine.getOrCreateRequirementBotSession('req-int', 'grp-int', {
      requirementCode: 'REQ-INT',
      requirementTitle: 'Interactive Bot'
    })
    assert.equal(snap1.agentType, 'codex')
    assert.equal(snap1.permissionMode, 'accept_edits', 'Bot must default to accept_edits, NEVER plan')
    assert.equal(
      (await engine.listRequirementSessions('req-int')).length,
      0,
      'requirement_bot session stays hidden from normal dev session tabs'
    )

    const snap2 = await engine.updateRequirementBotConfig('req-int', 'grp-int', {
      modelId: 'gpt-5-codex',
      reasoningEffort: 'high',
      serviceTier: 'priority',
      permissionMode: 'full_auto'
    })
    assert.equal(snap2.modelId, 'gpt-5-codex')
    assert.equal(snap2.reasoningEffort, 'high')
    assert.equal(snap2.serviceTier, 'priority')
    assert.equal(snap2.permissionMode, 'full_auto')

    // 2. Run interactive bot turn: receives workbenchMcp, full_auto permissionMode, streams live events + usage
    const botTurnRes = await engine.runRequirementBotLocalTurn({
      requirementId: 'req-int',
      groupSessionId: 'grp-int',
      requirementCode: 'REQ-INT',
      requirementTitle: 'Interactive Bot',
      systemContext: 'Static Bot System Prompt',
      turnText: 'Please create a backend session',
      latestSeq: 5
    })
    assert.equal(botTurnRes.ok, true)
    assert.equal(botTurnRes.toolCallCount, 1)

    const botCall = codexTurns[0]!
    assert.equal(botCall.permissionMode, 'full_auto', 'Bot turn must use configured permissionMode, not plan')
    assert.equal(botCall.workbenchMcp?.mcpUrl, mockWorkbenchMcp.mcpUrl, 'Bot turn must mount workbenchMcp')
    assert.ok(
      botCall.systemContext?.includes('<tboat_workbench_tools>'),
      'Turn 1 must inject static workbench guidance'
    )
    assert.ok(
      streamedEvents.some((e) => e.sessionId === snap1.sessionId && e.type === 'tool_call_started'),
      'Bot turn must stream live tool_call_started events to renderer'
    )
    assert.ok(
      streamedEvents.some((e) => e.sessionId === snap1.sessionId && e.type === 'usage_updated'),
      'Bot turn must stream usage/cache metrics to renderer'
    )

    const afterBotSnap = await engine.getOrCreateRequirementBotSession('req-int', 'grp-int')
    assert.equal(afterBotSnap.usage?.cachedInputTokens, 900)
    assert.equal(afterBotSnap.externalThreadId, 'bot-ext-thread-1')

    // Verify interactive bot controls: approval, question, compact, abort
    await engine.respondRequirementBotApproval('req-int', 'grp-int', 'appr-1', 'accept')
    await engine.respondRequirementBotQuestion('req-int', 'grp-int', 'q-1', {
      answers: { q1: { answers: ['Yes'] } }
    })
    const compactRes = await engine.compactRequirementBotSession('req-int', 'grp-int')
    assert.equal(compactRes.ok, true)
    await engine.abortRequirementBotTurn('req-int', 'grp-int')
    assert.equal(approvalCalls, 1)
    assert.equal(questionCalls, 1)
    assert.equal(compactCalls, 1)
    assert.equal(abortCalls, 1)

    // 3. MentionTriageManager foreground interactive triage forks the warm bot thread (0 fast utility calls!)
    let utilityFallbackCalls = 0
    const triageMgr = new MentionTriageManager({
      spaceManager,
      getCurrentUserId: () => 'user-me',
      getSettings: () => DEFAULT_APP_SETTINGS,
      listProjects: async () => [],
      listRequirementSessions: async () => [],
      getStageBindings: async () => ({}),
      runForkedRequirementTriageTurn: (inp) => engine!.runForkedRequirementTriageTurn(inp),
      runFastUtilityTurn: async (inp) => {
        utilityFallbackCalls += 1
        return engine!.runFastUtilityTurn(inp)
      },
      emitTriageEvent: () => {},
      emitBotEffect: () => {}
    })

    const triageRes = await triageMgr.triggerAnalysis({
      requirementId: 'req-int',
      groupSessionId: 'grp-int',
      messageId: 'msg-fork-1',
      cardKind: 'contract_change',
      messageContent: 'Schema updated field total -> amount',
      interactive: true
    })
    assert.equal(triageRes.ok, true)
    assert.equal(triageRes.record?.status, 'ready')
    assert.equal(triageRes.record?.summary, 'Forked warm bot triage summary')
    assert.equal(forkCalls, 1, 'Foreground triage must fork warm requirement_bot thread')
    assert.equal(utilityFallbackCalls, 0, 'When fork succeeds, must not fall back to utility thread')

    const forkTurn = codexTurns.find((t) => t.sessionId.startsWith('triage-fork-'))!
    assert.equal(forkTurn.externalThreadId, 'forked-bot-thread-1')
    assert.equal(forkTurn.permissionMode, 'full_auto', 'Codex forked triage must NOT use permissionMode:plan')
    assert.equal(forkTurn.sandboxOverride, 'read-only', 'Forked triage must enforce read-only sandbox')
    assert.equal(forkTurn.disablePlanCollaborationMode, true, 'Forked triage must disable Codex Plan Mode')

    // 4. Persistent cached utility thread reuses externalThreadId (resetThread=false, systemContext=undefined on call #2)
    const u1 = await engine.runFastUtilityTurn({
      cacheKey: 'project-router:en:sig-v1',
      maxReuseTurns: 15,
      systemContext: 'STATIC_CATALOG_V1',
      prompt: 'Route task A',
      preferredAgentType: 'codex'
    })
    const u2 = await engine.runFastUtilityTurn({
      cacheKey: 'project-router:en:sig-v1',
      maxReuseTurns: 15,
      systemContext: 'STATIC_CATALOG_V1',
      prompt: 'Route task B',
      preferredAgentType: 'codex'
    })
    const u3 = await engine.runFastUtilityTurn({
      cacheKey: 'project-router:en:sig-v2',
      maxReuseTurns: 15,
      systemContext: 'STATIC_CATALOG_V2',
      prompt: 'Route task C',
      preferredAgentType: 'codex'
    })

    assert.equal(u1.ok, true)
    assert.equal(u1.reusedCachedThread, false)
    assert.equal(u2.ok, true)
    assert.equal(u2.reusedCachedThread, true, 'Consecutive call with same cacheKey must reuse cached thread')
    assert.equal(u3.ok, true)
    assert.equal(u3.reusedCachedThread, false, 'Changed cacheKey signature must reset utility thread')

    const utilTurns = codexTurns.filter((t) => t.sessionId.startsWith('__tboat_fast_utility__'))
    assert.equal(utilTurns.length, 3)
    // Call #1: fresh thread with static systemContext, read-only sandbox, NO Codex Plan Mode
    assert.equal(utilTurns[0]?.resetThread, true)
    assert.equal(utilTurns[0]?.systemContext, 'STATIC_CATALOG_V1')
    assert.equal(utilTurns[0]?.permissionMode, 'full_auto', 'Codex utility turn must NEVER pass permissionMode:plan')
    assert.equal(utilTurns[0]?.sandboxOverride, 'read-only')
    assert.equal(utilTurns[0]?.disablePlanCollaborationMode, true)
    // Call #2: reuses threadId, resetThread=false, systemContext=undefined (Prompt Cache hit!)
    assert.equal(utilTurns[1]?.resetThread, false)
    assert.equal(utilTurns[1]?.externalThreadId, 'util-thread-1')
    assert.equal(utilTurns[1]?.systemContext, undefined, 'Reused cached utility thread must not resend systemContext')
    // Call #3: signature changed -> resets thread & sends new static systemContext
    assert.equal(utilTurns[2]?.resetThread, true)
    assert.equal(utilTurns[2]?.externalThreadId, null)
    assert.equal(utilTurns[2]?.systemContext, 'STATIC_CATALOG_V2')
  } finally {
    await engine?.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Verifier regressions: bot agent switch rehydrates prompt/history, card resolution auto-dismisses triage, legacy session self-heals & abortTurn cleans cursor', async () => {
  // #2: Bot switching agentType (codex -> antigravity) must re-fetch afterSeq=0 & send full systemContext
  const now = new Date().toISOString()
  let fetchedAfterSeq = -1
  let receivedSystemContext: string | undefined
  const mockGroupCtx: RequirementGroupContextResponse = {
    requirement: {
      id: 'req-switch',
      teamId: 'team-1',
      code: 'REQ-SW',
      title: 'Switch Agent Test',
      prdContent: 'Full PRD body for switched bot',
      prdLinks: [],
      boardStatus: 'in_progress',
      priority: 'medium',
      position: 0,
      createdByUserId: 'user-me',
      stages: [makeStage({ id: 'st-1', requirementId: 'req-switch' })],
      handoffs: [],
      groupLatestMessageSeq: 12,
      createdAt: now,
      updatedAt: now
    },
    groupSession: {
      id: 'grp-sw',
      teamId: 'team-1',
      title: 'REQ-SW Group',
      mode: 'group',
      triggerMode: 'mention_only',
      status: 'active',
      createdByUserId: 'user-me',
      activeAgentKind: 'codex',
      privateKnowledgeAllowed: false,
      createdAt: now,
      updatedAt: now
    },
    bot: {
      id: 'tboat-requirement-bot',
      handle: 'bot',
      displayName: 'TBoat 助手',
      description: '',
      capabilities: []
    },
    messages: [
      {
        id: 'm-1',
        sessionId: 'grp-sw',
        seq: 1,
        authorType: 'human',
        authorDisplayName: 'Alice',
        content: 'Initial group discussion',
        mentions: [],
        metadata: {},
        createdAt: now
      }
    ],
    latestMessageSeq: 12,
    hasMore: false,
    activeCards: [],
    sessions: [],
    renderedContextMarkdown: ''
  }

  const botOrch = new RequirementBotOrchestrator({
    getCurrentUserId: () => 'user-me',
    getLocale: () => 'en',
    fetchGroupContext: async (_reqId, afterSeq) => {
      fetchedAfterSeq = afterSeq
      return mockGroupCtx
    },
    getBotThreadStatus: async () => ({
      lastSyncedGroupSeq: 10,
      externalThreadId: 'codex-thread-old',
      agentType: 'codex'
    }),
    runBotLocalTurn: async (turnInput) => {
      receivedSystemContext = turnInput.systemContext
      assert.ok(turnInput.turnText.includes('Initial group discussion'))
      return {
        ok: true,
        localSessionId: 'bot-sw',
        agentKind: 'antigravity',
        modelId: 'gemini-3-flash',
        replyText: 'Switched cleanly',
        lastSyncedGroupSeq: 12
      }
    },
    advanceBotSeq: async () => {},
    postBotReply: async () => ({ ok: true, message: { id: 'bot-msg' }, latestMessageSeq: 13 }),
    listRequirementSessions: async () => [],
    listLocalProjects: async () => [],
    createRequirementSession: async () => ({ ok: false }),
    sendOrQueueToSession: async () => ({ ok: true }),
    transitionStage: async () => ({ ok: true }),
    dispatchStageTasks: async () => ({ ok: true }),
    emitBotEffect: () => {}
  })

  const switchRes = await botOrch.runBotTurn({
    requirementId: 'req-switch',
    groupSessionId: 'grp-sw',
    prompt: '@bot summarize with antigravity',
    agentType: 'antigravity'
  })
  assert.equal(switchRes.ok, true)
  assert.equal(fetchedAfterSeq, 0, 'switching bot agentType must re-fetch full history from seq=0')
  assert.ok(
    receivedSystemContext?.includes('Full PRD body for switched bot'),
    'switching bot agentType must re-send full system prompt with PRD & Bot Action Protocol'
  )

  // #3: WS/SSE card update (isUpdate: true, status: resolved/ignored) auto-dismisses local triage
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-regressions-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    const triageEvents: MentionTriageEvent[] = []
    const mgr = new MentionTriageManager({
      spaceManager,
      getCurrentUserId: () => 'user-me',
      getSettings: () => DEFAULT_APP_SETTINGS,
      listProjects: async () => [],
      listRequirementSessions: async () => [],
      getStageBindings: async () => ({}),
      runFastUtilityTurn: async () => ({
        ok: true,
        text: JSON.stringify({
          summary: 'Fix auth bug',
          impactAssessment: 'Check middleware',
          keyPoints: ['Auth'],
          urgency: 'high',
          suggestedActions: [
            {
              id: 'a1',
              kind: 'open_new_session_modal',
              label: 'New session',
              description: 'Fix',
              primary: true,
              payload: {}
            }
          ]
        }),
        agentType: 'codex',
        modelId: 'gpt-5-mini',
        reasoningEffort: 'low',
        latencyMs: 20
      }),
      emitTriageEvent: (e) => triageEvents.push(e),
      emitBotEffect: () => {}
    })

    await mgr.triggerAnalysis({
      requirementId: 'req-card',
      groupSessionId: 'grp-card',
      messageId: 'msg-card-1',
      handoffId: 'ho-card-1',
      cardKind: 'rework',
      messageContent: 'Please fix auth token refresh'
    })
    let recs = await mgr.listRecords({ requirementId: 'req-card' })
    assert.equal(recs[0]?.status, 'ready')

    // Card transitions to resolved via WS/SSE update
    await mgr.ingestIncomingMessage({
      requirementId: 'req-card',
      groupSessionId: 'grp-card',
      isUpdate: true,
      message: {
        id: 'msg-card-1',
        seq: 5,
        authorType: 'human',
        messageKind: 'workflow_card',
        content: 'Please fix auth token refresh',
        cardPayload: {
          cardKind: 'rework',
          status: 'resolved',
          handoffId: 'ho-card-1'
        }
      }
    })
    recs = await mgr.listRecords({ requirementId: 'req-card' })
    assert.equal(recs[0]?.status, 'dismissed', 'resolved card update must auto-dismiss private triage')
    assert.ok(
      triageEvents.some((e) => e.kind === 'dismissed' && e.record.messageId === 'msg-card-1'),
      'dismissed triage event must be emitted to clear UI @ badge'
    )

    // #4: Legacy requirement session (requirementGroupSessionId: null) still gets Turn-1 static pointer + clean abort
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'http://localhost:3100',
      teamId: 'team-1',
      teamName: 'Core',
      autoSwitchToEnterprise: true
    })

    let capturedTurnCallbacks: AgentSendTurnParams['callbacks'] | null = null
    let capturedMsgId = ''
    let legacySystemCtx: string | undefined
    let legacyPromptText = ''
    let abortMode = false

    const engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        skillsDir: '',
        activeCount: 0,
        lastSyncAt: null,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => DEFAULT_APP_SETTINGS,
      getMainWindow: () => null,
      emitEvent: () => {}
    })

    engine.registerAdapter(
      makeMockAdapter('codex', async (params) => {
        legacySystemCtx = params.systemContext
        legacyPromptText = params.text
        capturedTurnCallbacks = params.callbacks
        capturedMsgId = params.messageId
        if (!abortMode) {
          params.callbacks.onExternalThreadId('ext-leg')
          params.callbacks.onEvent({
            type: 'text_delta',
            sessionId: params.sessionId,
            messageId: params.messageId,
            delta: 'ok'
          })
          params.callbacks.onEvent({
            type: 'turn_completed',
            sessionId: params.sessionId,
            messageId: params.messageId,
            durationMs: 10
          })
        }
      })
    )

    // Legacy session with requirementId set, requirementGroupSessionId omitted (null)
    const legacySess = await engine.createSession({
      agentType: 'codex',
      title: 'Legacy Req Session',
      requirementId: 'req-legacy'
    })
    assert.equal(legacySess.requirementGroupSessionId, null)

    // Turn 1 injects lightweight static pointer (no HTTP fetch, no dumped group chat) and aborts cleanly
    abortMode = true
    await engine.sendMessage(legacySess.id, { text: 'Start work' })
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(
      legacySystemCtx?.includes('<requirement_reference id="req-legacy"'),
      'Legacy requirement session receives tiny Turn-1 static pointer'
    )
    assert.equal(legacyPromptText, 'Start work', 'No eager group chat text prepended to user prompt')
    await engine.abortTurn(legacySess.id)
    capturedTurnCallbacks?.onEvent({
      type: 'turn_completed',
      sessionId: legacySess.id,
      messageId: capturedMsgId,
      durationMs: 5
    })
    const afterAbort = await engine.getSession(legacySess.id)
    assert.equal(afterAbort?.status, 'idle')

    // Subsequent completed turn succeeds cleanly
    abortMode = false
    await engine.sendMessage(legacySess.id, { text: 'Continue work' })
    await new Promise((r) => setTimeout(r, 20))
    const afterDone = await engine.getSession(legacySess.id)
    assert.equal(afterDone?.externalThreadId, 'ext-leg')

    await engine.disposeAll()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('v2.1 Verifier fixes: legacy v2.0 bot migration, 3-tier MCP tokens (bot/dev/read_only), failOnResumeMiss fallback, handoff confirmation, and workspacePath rehydration', async () => {
  const now = new Date().toISOString()
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-v21-fixes-'))
  let engine1: LocalAgentEngine | null = null
  let engine2: LocalAgentEngine | null = null
  let mcpServer: WorkbenchMcpServer | null = null

  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'http://localhost:3100',
      teamId: 'team-1',
      teamName: 'Core',
      autoSwitchToEnterprise: true
    })
    const entSpaceKey = spaceManager.getEnterpriseSpaceKey()!
    const entPaths = await spaceManager.ensureSpaceDirs(entSpaceKey)

    // ─── 1. Legacy v2.0 persisted requirement_bot session migration ───
    const legacyBotId = 'legacy-bot-sess-1'
    await writeFile(
      path.join(entPaths.sessionsDir, `${legacyBotId}.json`),
      JSON.stringify({
        id: legacyBotId,
        spaceKey: entSpaceKey,
        title: 'Bot · REQ-LEGACY',
        agentType: 'codex',
        projectId: null,
        pinned: false,
        workspacePath: null,
        externalThreadId: 'stale-v20-plan-thread',
        requirementId: 'req-mig',
        groupSessionId: 'grp-mig',
        sessionRole: 'requirement_bot',
        lastSyncedGroupSeq: 42,
        lastPostedBotSeq: 41,
        modelId: 'gpt-5',
        reasoningEffort: 'medium',
        serviceTier: 'default',
        permissionMode: 'plan',
        approvalMode: 'ask',
        status: 'idle',
        planSteps: [],
        usage: null,
        draftText: '',
        queuedMessages: [],
        lastTurnDurationMs: null,
        messages: [],
        changedFiles: [],
        createdAt: now,
        updatedAt: now
      }),
      'utf8'
    )

    // Worst-case: global defaultPermissionMode is also 'plan'
    engine1 = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        skillsDir: '',
        activeCount: 0,
        lastSyncAt: null,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => ({
        ...DEFAULT_APP_SETTINGS,
        defaultAgentType: 'codex',
        defaultPermissionMode: 'plan'
      }),
      getMainWindow: () => null,
      emitEvent: () => {}
    })

    const migratedSnap = await engine1.getOrCreateRequirementBotSession('req-mig', 'grp-mig')
    assert.equal(migratedSnap.sessionId, legacyBotId)
    assert.equal(
      migratedSnap.permissionMode,
      'accept_edits',
      'Legacy v2.0 plan bot must upgrade to non-plan accept_edits even when global default is plan'
    )
    assert.equal(migratedSnap.externalThreadId, null, 'Legacy v2.0 thread must be reset so Turn-1 v2.1 prompt runs')
    assert.equal(migratedSnap.lastSyncedGroupSeq, 0, 'Legacy v2.0 seq cursor must reset to 0')
    assert.equal(migratedSnap.lastPostedBotSeq, 0, 'Legacy v2.0 lastPostedBotSeq must reset to 0')

    const persistedMigrated = await engine1.getSession(legacyBotId)
    assert.equal(persistedMigrated?.botProtocolVersion, 2, 'Migrated bot must be stamped botProtocolVersion=2')

    // Brand-new bot session under global defaultPermissionMode:'plan' must also default to non-plan + v2
    const brandNewSnap = await engine1.getOrCreateRequirementBotSession('req-brandnew', 'grp-brandnew')
    assert.equal(brandNewSnap.permissionMode, 'accept_edits', 'New bot must default to non-plan accept_edits')
    const brandNewEntity = await engine1.getSession(brandNewSnap.sessionId)
    assert.equal(brandNewEntity?.botProtocolVersion, 2)

    await engine1.disposeAll()
    engine1 = null

    // ─── 2 & 4. 3-tier WorkbenchMcpServer tokens (bot / dev / read_only) + ledger isolation ───
    const stages: RequirementStage[] = [
      makeStage({ id: 'st-be', requirementId: 'req-tok', name: 'Backend', status: 'pending', assigneeUserId: 'user-me' }),
      makeStage({ id: 'st-fe', requirementId: 'req-tok', name: 'Frontend', status: 'pending', assigneeUserId: 'user-bob' })
    ]
    const mockGroupCtx: RequirementGroupContextResponse = {
      requirement: {
        id: 'req-tok',
        teamId: 'team-1',
        code: 'REQ-TOK',
        title: 'Scoped MCP Tokens',
        prdContent: 'Strict 3-tier token guards.',
        prdLinks: [],
        boardStatus: 'in_progress',
        priority: 'high',
        position: 0,
        createdByUserId: 'user-me',
        stages,
        handoffs: [],
        groupLatestMessageSeq: 12,
        createdAt: now,
        updatedAt: now
      },
      groupSession: {
        id: 'grp-tok',
        teamId: 'team-1',
        title: 'REQ-TOK Group',
        mode: 'group',
        triggerMode: 'mention_only',
        status: 'active',
        createdByUserId: 'user-me',
        activeAgentKind: 'codex',
        privateKnowledgeAllowed: false,
        createdAt: now,
        updatedAt: now
      },
      bot: {
        id: 'tboat-requirement-bot',
        handle: 'bot',
        displayName: 'TBoat 助手',
        description: '',
        capabilities: []
      },
      messages: [
        {
          id: 'm-1',
          sessionId: 'grp-tok',
          seq: 1,
          authorType: 'human',
          authorDisplayName: 'Alice',
          content: 'Initial workspace context',
          mentions: [],
          metadata: {},
          createdAt: now
        }
      ],
      latestMessageSeq: 12,
      hasMore: false,
      activeCards: [],
      sessions: [],
      renderedContextMarkdown: ''
    }

    mcpServer = new WorkbenchMcpServer({
      target: {
        getCurrentUserId: () => 'user-me',
        getDefaultAgentType: () => 'codex',
        fetchRequirementGroupContext: async () => mockGroupCtx,
        listLocalProjects: async () => [],
        getStageBindings: async () => ({}),
        listWorktrees: async () => [],
        listRequirementSessions: async () => [],
        getLocalSession: async () => null,
        createRequirementSession: async (inp) => ({
          ok: true,
          session: {
            id: `sess-${Math.random().toString(36).slice(2, 7)}`,
            title: inp.title || 'Dev Session',
            agentType: inp.agentType,
            projectId: null,
            pinned: false,
            workspacePath: null,
            externalThreadId: null,
            requirementId: inp.requirementId ?? null,
            modelId: null,
            reasoningEffort: null,
            serviceTier: 'default',
            permissionMode: 'accept_edits',
            approvalMode: 'ask',
            status: 'idle',
            planSteps: [],
            usage: null,
            draftText: '',
            queuedMessages: [],
            lastTurnDurationMs: null,
            messages: [],
            changedFiles: [],
            createdAt: now,
            updatedAt: now
          }
        }),
        sendOrQueueToSession: async () => ({ ok: true, queued: false }),
        transitionStage: async () => ({ ok: true }),
        emitBotEffect: () => {}
      }
    })
    const conn = await mcpServer.start()
    assert.ok(conn.devToken && conn.devToken !== conn.token, 'devToken must be distinct from botToken')
    assert.ok(
      conn.readOnlyToken && conn.readOnlyToken !== conn.token && conn.readOnlyToken !== conn.devToken,
      'readOnlyToken must be distinct from botToken and devToken'
    )

    const callWithToken = async (token: string, method: string, params?: Record<string, unknown>) => {
      const res = await fetch(conn.mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      })
      assert.equal(res.status, 200)
      const json = (await res.json()) as {
        result?: { tools?: Array<{ name: string }>; isError?: boolean; content?: Array<{ text: string }> }
      }
      const payload = json.result?.content?.[0]?.text
        ? (JSON.parse(json.result.content[0].text) as Record<string, unknown>)
        : {}
      return { result: json.result, payload }
    }

    // Dev and read_only see identical static tool definitions; bot excludes dev-only workbench_upsert_stage_note
    const botList = await callWithToken(conn.token, 'tools/list')
    const devList = await callWithToken(conn.devToken!, 'tools/list')
    const roList = await callWithToken(conn.readOnlyToken!, 'tools/list')
    assert.deepEqual(roList.result?.tools, devList.result?.tools, 'readOnlyToken tools/list must match devToken')
    assert.deepEqual(
      botList.result?.tools,
      devList.result?.tools?.filter((t) => t.name !== 'workbench_upsert_stage_note'),
      'botToken tools/list must exclude dev-only workbench_upsert_stage_note'
    )

    // readOnlyToken: read tool succeeds; all mutating tools hard-rejected with workbench_read_only_mode
    const roRead = await callWithToken(conn.readOnlyToken!, 'tools/call', {
      name: 'workbench_get_requirement_overview',
      arguments: { requirementId: 'req-tok' }
    })
    assert.equal(roRead.result?.isError, undefined, 'readOnlyToken must allow read-only tools')
    for (const mutTool of [
      { name: 'workbench_create_session', arguments: { requirementId: 'req-tok', title: 'Blocked' } },
      { name: 'workbench_send_to_session', arguments: { requirementId: 'req-tok', sessionId: 's1', prompt: 'hi' } },
      { name: 'workbench_focus_session', arguments: { requirementId: 'req-tok', sessionId: 's1' } },
      { name: 'workbench_start_my_stage', arguments: { requirementId: 'req-tok', stageId: 'st-be' } },
      { name: 'workbench_propose_stage_action', arguments: { requirementId: 'req-tok', stageId: 'st-be', command: 'reopen', summary: 'x' } }
    ]) {
      const blocked = await callWithToken(conn.readOnlyToken!, 'tools/call', mutTool)
      assert.equal(blocked.result?.isError, true, `readOnlyToken must reject ${mutTool.name}`)
      assert.equal(blocked.payload.code, 'workbench_read_only_mode')
    }

    // devToken: concurrent dev tool calls NEVER contaminate bot's active turn ledger, and propose_stage_action is rejected
    const ledgerId = mcpServer.beginTurnLedger('req-tok')
    const devCreate = await callWithToken(conn.devToken!, 'tools/call', {
      name: 'workbench_create_session',
      arguments: { requirementId: 'req-tok', title: 'From Dev Session' }
    })
    assert.equal(devCreate.result?.isError, undefined, 'devToken may create a session')
    const devPropose = await callWithToken(conn.devToken!, 'tools/call', {
      name: 'workbench_propose_stage_action',
      arguments: { requirementId: 'req-tok', stageId: 'st-be', command: 'reopen', summary: 'Not allowed' }
    })
    assert.equal(devPropose.result?.isError, true, 'devToken must reject workbench_propose_stage_action')
    assert.equal(devPropose.payload.code, 'workbench_permission_denied')

    // ─── 3. workbench_propose_stage_action with command:'handoff' + RequirementBotOrchestrator confirmation ───
    const emptyHandoff = await callWithToken(conn.token, 'tools/call', {
      name: 'workbench_propose_stage_action',
      arguments: { requirementId: 'req-tok', stageId: 'st-be', command: 'handoff', summary: 'Missing body' }
    })
    assert.equal(emptyHandoff.result?.isError, true, 'handoff proposal without markdownContent must be rejected')
    assert.equal(emptyHandoff.payload.code, 'workbench_invalid_args')

    const validHandoff = await callWithToken(conn.token, 'tools/call', {
      name: 'workbench_propose_stage_action',
      arguments: {
        requirementId: 'req-tok',
        stageId: 'st-be',
        targetStageId: 'st-fe',
        command: 'handoff',
        summary: 'Handoff Backend API to Frontend',
        markdownContent: '## API Ready\nPOST /api/v1/orders returns `{ id, amount }`.'
      }
    })
    assert.equal(validHandoff.result?.isError, undefined, 'valid handoff proposal must succeed')
    const ledgerOut = mcpServer.finishTurnLedger(ledgerId)
    assert.equal(
      ledgerOut.actions.length,
      1,
      'Bot ledger must contain ONLY the bot handoff proposal (ZERO contamination from devToken create_session!)'
    )
    assert.equal(ledgerOut.actions[0]?.status, 'needs_confirmation')

    // Confirming the handoff proposal executes submitStageHandoff!
    const submittedHandoffs: Array<{ reqId: string; stageId: string; markdown: string; toStageId?: string | null }> = []
    const handoffEffects: RequirementBotEffectEvent[] = []
    let capturedWsSwitchAfterSeq = -1
    let capturedWsSwitchSystemContext: string | undefined

    const botOrch = new RequirementBotOrchestrator({
      getCurrentUserId: () => 'user-me',
      getLocale: () => 'en',
      fetchGroupContext: async (_reqId, afterSeq) => {
        capturedWsSwitchAfterSeq = afterSeq
        return mockGroupCtx
      },
      getBotThreadStatus: async () => ({
        lastSyncedGroupSeq: 10,
        lastPostedBotSeq: 9,
        externalThreadId: 'warm-bot-thread',
        agentType: 'codex',
        workspacePath: '/tmp/ws-alpha'
      }),
      runBotLocalTurn: async (turnInput) => {
        capturedWsSwitchSystemContext = turnInput.systemContext
        return {
          ok: true,
          localSessionId: 'bot-ws',
          agentKind: 'codex',
          modelId: 'gpt-5',
          replyText: 'Rehydrated for new workspace',
          lastSyncedGroupSeq: 12
        }
      },
      advanceBotSeq: async () => {},
      postBotReply: async () => ({ ok: true, message: { id: 'bot-ws-msg' }, latestMessageSeq: 13 }),
      listRequirementSessions: async () => [],
      listLocalProjects: async () => [],
      createRequirementSession: async () => ({ ok: false }),
      sendOrQueueToSession: async () => ({ ok: true }),
      transitionStage: async () => ({ ok: true }),
      dispatchStageTasks: async () => ({ ok: true }),
      submitStageHandoff: async (reqId, stageId, payload) => {
        submittedHandoffs.push({
          reqId,
          stageId,
          markdown: payload.markdownContent,
          toStageId: payload.toStageId
        })
        assert.equal(
          payload.syncToMemory,
          false,
          'Confirmed bot handoff MUST set syncToMemory: false (Option A decoupling)'
        )
        return { ok: true }
      },
      emitBotEffect: (eff) => handoffEffects.push(eff)
    })

    const handoffConfirm = await botOrch.executeConfirmedAction({
      requirementId: 'req-tok',
      groupSessionId: 'grp-tok',
      actionId: ledgerOut.actions[0]!.id,
      actionType: 'workflow_stage_action',
      payload: ledgerOut.actions[0]!.confirmationPayload!
    })
    assert.equal(handoffConfirm.ok, true, 'Confirmed handoff action must succeed')
    assert.equal(handoffConfirm.action.status, 'executed')
    assert.equal(submittedHandoffs.length, 1)
    assert.equal(submittedHandoffs[0]?.stageId, 'st-be')
    assert.equal(submittedHandoffs[0]?.toStageId, 'st-fe')
    assert.ok(submittedHandoffs[0]?.markdown.includes('POST /api/v1/orders'))
    assert.ok(
      handoffEffects.some((e) => e.type === 'requirement_refresh_needed' && e.reason === 'bot_handoff_stage'),
      'Confirmed handoff must emit requirement_refresh_needed'
    )

    // ─── 5. workspacePath change rehydrates Turn-1 systemContext & seq=0 ───
    const wsTurn = await botOrch.runBotTurn({
      requirementId: 'req-tok',
      groupSessionId: 'grp-tok',
      prompt: '@bot inspect new workspace',
      workspacePath: '/tmp/ws-beta'
    })
    assert.equal(wsTurn.ok, true)
    assert.equal(capturedWsSwitchAfterSeq, 0, 'Changing workspacePath must re-fetch full history from seq=0')
    assert.ok(
      capturedWsSwitchSystemContext?.includes('Strict 3-tier token guards.'),
      'Changing workspacePath must re-send static Turn-1 systemContext'
    )

    // ─── 2b. Forked triage passes readOnlyToken + failOnResumeMiss:true and falls back cleanly on resume miss ───
    engine2 = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        skillsDir: '',
        activeCount: 0,
        lastSyncAt: null,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => DEFAULT_APP_SETTINGS,
      getMainWindow: () => null,
      emitEvent: () => {}
    })
    engine2.setWorkbenchMcpConfig(conn)

    let capturedForkTurnParams: AgentSendTurnParams | null = null
    let fallbackUtilityTurnCalls = 0

    engine2.registerAdapter({
      ...makeMockAdapter('codex', async (params) => {
        if (params.sessionId.startsWith('triage-fork-')) {
          capturedForkTurnParams = params
          // Simulate resume miss under failOnResumeMiss: true!
          assert.equal(params.failOnResumeMiss, true, 'Forked triage must set failOnResumeMiss:true')
          throw new Error('Failed to resume Codex thread forked-miss-1: rollout not found')
        }
        if (params.sessionId.startsWith('__tboat_fast_utility__')) {
          fallbackUtilityTurnCalls += 1
          params.callbacks.onExternalThreadId('util-fallback-1')
          params.callbacks.onEvent({
            type: 'text_delta',
            sessionId: params.sessionId,
            messageId: params.messageId,
            delta: JSON.stringify({
              summary: 'Fallback cached utility triage with full PRD',
              impactAssessment: 'Safe fallback after resume miss',
              keyPoints: ['Apply change'],
              urgency: 'medium',
              suggestedActions: [
                {
                  id: 'fb-1',
                  kind: 'acknowledge_or_ignore',
                  label: 'Ack',
                  description: 'Acknowledge',
                  primary: true,
                  payload: {}
                }
              ]
            })
          })
          params.callbacks.onEvent({
            type: 'turn_completed',
            sessionId: params.sessionId,
            messageId: params.messageId,
            durationMs: 5
          })
          return
        }
        // Warm bot turn
        params.callbacks.onExternalThreadId('bot-warm-thread-for-fork')
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          delta: 'Warm bot reply'
        })
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          durationMs: 5
        })
      }),
      async forkThread(_sid, _cwd, _mcpEnv, _browserMcp, workbenchMcp) {
        assert.equal(
          workbenchMcp?.token,
          conn.readOnlyToken,
          'forkThread for triage must receive readOnlyToken'
        )
        return 'forked-miss-1'
      }
    })

    // Warm the bot thread + test updateRequirementBotConfig workspacePath seq reset
    await engine2.runRequirementBotLocalTurn({
      requirementId: 'req-tok',
      groupSessionId: 'grp-tok',
      turnText: 'Warm up',
      latestSeq: 12
    })
    await engine2.advanceRequirementBotSeq('req-tok', 'grp-tok', 12, 12)

    const triageMgr = new MentionTriageManager({
      spaceManager,
      getCurrentUserId: () => 'user-me',
      getSettings: () => DEFAULT_APP_SETTINGS,
      listProjects: async () => [],
      listRequirementSessions: async () => [],
      getStageBindings: async () => ({}),
      fetchRequirementGroupContext: async () => mockGroupCtx,
      runForkedRequirementTriageTurn: (inp) => engine2!.runForkedRequirementTriageTurn(inp),
      runFastUtilityTurn: (inp) => engine2!.runFastUtilityTurn(inp),
      emitTriageEvent: () => {},
      emitBotEffect: () => {}
    })

    const missFallbackRes = await triageMgr.triggerAnalysis({
      requirementId: 'req-tok',
      groupSessionId: 'grp-tok',
      messageId: 'msg-resume-miss',
      cardKind: 'contract_change',
      messageContent: 'Schema changed',
      interactive: true
    })
    assert.equal(missFallbackRes.ok, true)
    assert.equal(
      capturedForkTurnParams?.workbenchMcp?.token,
      conn.readOnlyToken,
      'Forked triage turn must mount readOnlyToken'
    )
    assert.ok(
      capturedForkTurnParams?.text.includes('READ-ONLY JSON RESPONSE ONLY'),
      'compactForkPrompt must include explicit no-tool-call read-only override'
    )
    assert.equal(fallbackUtilityTurnCalls, 1, 'Resume miss must cleanly fall back to cached utility thread')
    assert.equal(
      missFallbackRes.record?.summary,
      'Fallback cached utility triage with full PRD',
      'Fallback cached utility result must populate triage record'
    )

    // Verify updateRequirementBotConfig workspacePath change clears thread + seq cursors
    const wsUpdated = await engine2.updateRequirementBotConfig('req-tok', 'grp-tok', {
      workspacePath: '/tmp/ws-reset-check'
    })
    assert.equal(wsUpdated.externalThreadId, null, 'workspacePath update must clear externalThreadId')
    assert.equal(wsUpdated.lastSyncedGroupSeq, 0, 'workspacePath update must reset lastSyncedGroupSeq')
    assert.equal(wsUpdated.lastPostedBotSeq, 0, 'workspacePath update must reset lastPostedBotSeq')
  } finally {
    await engine1?.disposeAll()
    await engine2?.disposeAll()
    await mcpServer?.stop()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Progressive Disclosure MCP Retrieval: workbench_search_group_chat (all 3 tokens), targeted workbench_read_group_chat windows, and slim @bot Turn-1 + burst delta compression', async () => {
  const now = new Date().toISOString()
  const searchCalls: Array<{ reqId: string; query?: Record<string, unknown> }> = []
  const readCalls: Array<{ reqId: string; options?: Record<string, unknown> }> = []

  const allMsgs: RequirementGroupMessageLike[] = Array.from({ length: 14 }, (_, idx) => ({
    id: `msg-${idx + 1}`,
    seq: idx + 1,
    authorType: 'human',
    authorDisplayName: idx % 2 === 0 ? 'Alice' : 'Bob',
    messageKind: idx === 5 ? 'workflow_card' : 'chat',
    content: `Message #${idx + 1} discussing ${idx === 5 ? 'Stripe webhook contract change' : 'general milestone details ' + 'x'.repeat(120)}`,
    ...(idx === 5
      ? {
          cardPayload: {
            cardKind: 'contract_change',
            status: 'pending',
            fromStageName: 'Backend',
            toStageName: 'Frontend',
            markdownSummary: 'Stripe webhook added currency field',
            markdownContent: 'Stripe webhook added `currency` and `feeCents` fields.'
          }
        }
      : {}),
    createdAt: now
  }))

  const mockCtx: RequirementGroupContextResponse = {
    requirement: {
      id: 'req-pd',
      teamId: 'team-1',
      code: 'REQ-PD',
      title: 'Progressive Disclosure Search',
      prdContent: 'P'.repeat(700),
      prdLinks: [],
      boardStatus: 'in_progress',
      priority: 'high',
      position: 0,
      createdByUserId: 'user-me',
      stages: [makeStage({ id: 'st-1', requirementId: 'req-pd' })],
      handoffs: [],
      groupLatestMessageSeq: 14,
      createdAt: now,
      updatedAt: now
    },
    groupSession: {
      id: 'grp-pd',
      teamId: 'team-1',
      title: 'REQ-PD Group',
      mode: 'group',
      triggerMode: 'mention_only',
      status: 'active',
      createdByUserId: 'user-me',
      activeAgentKind: 'codex',
      privateKnowledgeAllowed: false,
      createdAt: now,
      updatedAt: now
    },
    bot: {
      id: 'tboat-requirement-bot',
      handle: 'bot',
      displayName: 'TBoat 助手',
      description: '',
      capabilities: []
    },
    messages: allMsgs as never,
    latestMessageSeq: 14,
    hasMore: false,
    activeCards: [],
    sessions: [],
    renderedContextMarkdown: ''
  }

  // 1. Slim @bot Turn-1 system prompt: 300-char PRD teaser + overview hint
  const botSys = buildBotSystemPrompt(mockCtx, 'en')
  assert.ok(botSys.includes('P'.repeat(300)), 'Turn-1 system prompt includes 300-char PRD teaser')
  assert.ok(!botSys.includes('P'.repeat(350)), 'Turn-1 system prompt MUST NOT dump full 700-char PRD')
  assert.ok(
    botSys.includes('Full PRD available via workbench_get_requirement_overview'),
    'Turn-1 system prompt points to workbench_get_requirement_overview for full PRD'
  )
  assert.ok(
    botSys.includes('workbench_search_group_chat'),
    'Static guidance must teach progressive disclosure search-first flow'
  )

  // 2. Slim @bot Turn-1 delta: <=6 messages, <=1800 chars, with earlier-index hint #1..#K
  const turn1Delta = formatBotGroupChatDelta(allMsgs, {
    afterSeq: 0,
    isFirstTurn: true,
    requirementCode: 'REQ-PD',
    hasMore: false
  })
  assert.ok(turn1Delta.count <= 6, `Turn-1 delta must cap to <=6 messages (got ${turn1Delta.count})`)
  assert.equal(turn1Delta.compressedBurst, false)
  assert.ok(
    turn1Delta.earlierRangeEndSeq !== null && turn1Delta.earlierRangeEndSeq >= 8,
    'Turn-1 delta must report earlierRangeEndSeq for earlier messages #1..#K'
  )
  assert.ok(
    turn1Delta.block.includes(`Earlier messages #1..#${turn1Delta.earlierRangeEndSeq} are indexed`),
    'Turn-1 delta must include earlier-index hint pointing to workbench_search_group_chat'
  )

  // 3. @bot Turn-2+ burst (>8 new messages): compresses older items into 1-line index hints + full text for latest 5
  const burstDelta = formatBotGroupChatDelta(allMsgs, {
    afterSeq: 2,
    isFirstTurn: false,
    requirementCode: 'REQ-PD'
  })
  assert.equal(burstDelta.compressedBurst, true, '12 new messages (>8) must trigger burst compression')
  assert.ok(burstDelta.block.includes('compressed_burst="true"'), 'Burst XML attribute present')
  assert.ok(burstDelta.block.includes('#3 [Alice/chat]:'), 'Older burst item #3 rendered as 1-line index hint')
  assert.ok(burstDelta.block.includes('#6 [Bob/card:contract_change]:'), 'Older burst card #6 rendered as 1-line index hint')
  assert.ok(burstDelta.block.includes('[#14] Bob:'), 'Latest 5 messages retain full compact format')

  // 4. WorkbenchMcpServer: workbench_search_group_chat works on bot, dev, and read_only tokens;
  //    workbench_read_group_chat forwards aroundSeq/window, beforeSeq, and messageIds cleanly
  const mcpServer = new WorkbenchMcpServer({
    target: {
      getCurrentUserId: () => 'user-me',
      getDefaultAgentType: () => 'codex',
      fetchRequirementGroupContext: async (reqId, options) => {
        readCalls.push({ reqId, options: options as Record<string, unknown> })
        let subset = allMsgs
        if (options?.messageIds && options.messageIds.length > 0) {
          const set = new Set(options.messageIds)
          subset = allMsgs.filter((m) => set.has(m.id))
        } else if (typeof options?.aroundSeq === 'number') {
          const w = options.window ?? 3
          subset = allMsgs.filter(
            (m) => (m.seq ?? 0) >= options.aroundSeq! - w && (m.seq ?? 0) <= options.aroundSeq! + w
          )
        } else if (typeof options?.beforeSeq === 'number') {
          subset = allMsgs.filter((m) => (m.seq ?? 0) < options.beforeSeq!).slice(-(options.limit ?? 8))
        }
        return { ...mockCtx, messages: subset as never }
      },
      searchRequirementGroup: async (reqId, query) => {
        searchCalls.push({ reqId, query: query as Record<string, unknown> })
        return {
          requirementId: 'req-pd',
          requirementCode: 'REQ-PD',
          groupSessionId: 'grp-pd',
          totalMessages: 14,
          latestMessageSeq: 14,
          hits: [
            {
              messageId: 'msg-6',
              seq: 6,
              messageKind: 'workflow_card',
              cardKind: 'contract_change',
              cardStatus: 'pending',
              authorType: 'human',
              authorDisplayName: 'Bob',
              createdAt: now,
              snippet: 'Stripe webhook added currency field',
              score: 0.96,
              matchReasons: ['phrase', 'card_kind']
            }
          ]
        }
      },
      listLocalProjects: async () => [],
      getStageBindings: async () => ({}),
      listWorktrees: async () => [],
      listRequirementSessions: async () => [],
      getLocalSession: async () => null,
      createRequirementSession: async () => ({ ok: false }),
      sendOrQueueToSession: async () => ({ ok: true }),
      transitionStage: async () => ({ ok: true }),
      emitBotEffect: () => {}
    }
  })

  try {
    const conn = await mcpServer.start()
    const callTool = async (token: string, name: string, args: Record<string, unknown>) => {
      const res = await fetch(conn.mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      })
      assert.equal(res.status, 200)
      const json = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> }
      }
      return {
        isError: json.result?.isError,
        payload: JSON.parse(json.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
      }
    }

    // Allowed on all 3 scopes: bot, dev, read_only
    for (const [label, tok] of [
      ['bot', conn.token],
      ['dev', conn.devToken!],
      ['read_only', conn.readOnlyToken!]
    ] as const) {
      const res = await callTool(tok, 'workbench_search_group_chat', {
        requirementId: 'req-pd',
        query: 'Stripe webhook',
        kinds: ['workflow_card'],
        cardKinds: ['contract_change'],
        limit: 5
      })
      assert.equal(res.isError, undefined, `workbench_search_group_chat must work on ${label} token`)
      assert.equal(res.payload.totalMessages, 14)
      const hits = res.payload.hits as Array<Record<string, unknown>>
      assert.equal(hits.length, 1)
      assert.equal(hits[0]?.seq, 6)
      assert.equal(hits[0]?.messageId, 'msg-6')
      assert.equal(hits[0]?.snippet, 'Stripe webhook added currency field')
    }
    assert.equal(searchCalls.length, 3)

    // Targeted workbench_read_group_chat: aroundSeq + window
    const aroundRes = await callTool(conn.devToken!, 'workbench_read_group_chat', {
      requirementId: 'req-pd',
      aroundSeq: 6,
      window: 1
    })
    assert.equal(aroundRes.isError, undefined)
    assert.equal(readCalls[0]?.options?.aroundSeq, 6)
    assert.equal(readCalls[0]?.options?.window, 1)
    assert.equal(aroundRes.payload.count, 3, 'aroundSeq=6, window=1 must return seqs 5, 6, 7 only')

    // Targeted workbench_read_group_chat: beforeSeq
    const beforeRes = await callTool(conn.devToken!, 'workbench_read_group_chat', {
      requirementId: 'req-pd',
      beforeSeq: 4,
      limit: 2
    })
    assert.equal(beforeRes.isError, undefined)
    assert.equal(readCalls[1]?.options?.beforeSeq, 4)
    assert.equal(beforeRes.payload.count, 2, 'beforeSeq=4, limit=2 must return seqs 2, 3 only')

    // Targeted workbench_read_group_chat: messageIds
    const idsRes = await callTool(conn.readOnlyToken!, 'workbench_read_group_chat', {
      requirementId: 'req-pd',
      messageIds: ['msg-6', 'msg-10']
    })
    assert.equal(idsRes.isError, undefined)
    assert.deepEqual(readCalls[2]?.options?.messageIds, ['msg-6', 'msg-10'])
    assert.equal(idsRes.payload.count, 2, 'messageIds lookup must return only exact 2 messages')
  } finally {
    await mcpServer.stop()
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// AI Cache & Multi-Turn Reliability Fixes (#58): 4 Focused Regression Suites
// ═══════════════════════════════════════════════════════════════════════════════

test('Fix 1: Zero-amnesia resume-miss recovery for @bot, Dev Session fallbackSystemContext, and real Codex/Agy adapters', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-fix1-resume-'))
  const now = new Date().toISOString()
  let engine: LocalAgentEngine | null = null
  let codexAdapterReal: CodexAppServerAdapter | null = null
  let agyAdapterReal: AgyAcpAdapter | null = null

  try {
    // ─── Part A: @bot ThreadResumeMissError triggers 1 automatic Turn-1 rehydration (0 UI turn_failed) ───
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'https://ent.example.com',
      teamId: 'team-fix1',
      teamName: 'Team Fix 1',
      autoSwitchToEnterprise: true
    })

    const emittedEvents: Array<{ type: string; sessionId?: string }> = []
    const botSendParams: AgentSendTurnParams[] = []
    const fetchedAfterSeqs: number[] = []
    let seededStale = false
    const mockStaleAdapter = makeMockAdapter('codex', async (params) => {
      botSendParams.push(params)
      if (!seededStale) {
        seededStale = true
        params.callbacks.onExternalThreadId?.('stale-bot-thread')
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          blockId: 'seed',
          delta: 'Seed reply'
        })
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          durationMs: 5
        })
        return
      }
      if (params.externalThreadId === 'stale-bot-thread' && params.failOnResumeMiss) {
        throw new ThreadResumeMissError('stale-bot-thread', 'thread not found on server')
      }
      params.callbacks.onExternalThreadId?.('fresh-rehydrated-thread')
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: 'retry',
        delta: 'Fresh rehydrated reply'
      })
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        messageId: params.messageId,
        durationMs: 8
      })
    })

    engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        totalCount: 0,
        activeCount: 0,
        mandatoryCount: 0,
        disabledCount: 0,
        lastSyncAt: null,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => ({
        ...DEFAULT_APP_SETTINGS,
        globalInstructions: 'Always verify edge cases.'
      }),
      getMainWindow: () => null,
      emitEvent: (ev) => emittedEvents.push(ev)
    })
    engine.registerAdapter(mockStaleAdapter)
    engine.setBrowserControlConfig({
      mcpUrl: 'http://127.0.0.1:41001/mcp',
      baseUrl: 'http://127.0.0.1:41001',
      token: 'browser-tok'
    })
    engine.setWorkbenchMcpConfig({
      mcpUrl: 'http://127.0.0.1:41002/mcp',
      token: 'bot-tok',
      devToken: 'dev-tok',
      readOnlyToken: 'ro-tok'
    })
    await engine.init()

    // Seed req-stale so externalThreadId === 'stale-bot-thread' and lastSyncedGroupSeq === 4
    await engine.runRequirementBotLocalTurn({
      requirementId: 'req-stale',
      groupSessionId: 'gs-stale',
      requirementCode: 'REQ-STALE',
      requirementTitle: 'Stale Thread Test',
      systemContext: 'Seed',
      turnText: 'Hi',
      latestSeq: 4
    })
    await engine.advanceRequirementBotSeq('req-stale', 'gs-stale', 4, 4)
    botSendParams.length = 0
    emittedEvents.length = 0

    const makeCtx = (afterSeq: number): RequirementGroupContextResponse => ({
      requirement: {
        id: 'req-stale',
        code: 'REQ-STALE',
        title: 'Stale Thread Test',
        status: 'in_progress',
        prdContent: 'Full PRD content',
        stages: [makeStage({ id: 'st-1', requirementId: 'req-stale', name: 'API' })]
      },
      groupSessionId: 'gs-stale',
      bot: { id: '__tboat_requirement_bot__', handle: 'bot', displayName: 'TBoat 助手' },
      members: [],
      latestMessageSeq: 6,
      hasMore: false,
      messages:
        afterSeq === 0
          ? [
              {
                id: 'm1',
                seq: 1,
                messageKind: 'chat',
                authorType: 'human',
                authorUserId: 'u-bob',
                authorDisplayName: 'Bob',
                content: 'Earlier context message #1',
                createdAt: now
              },
              {
                id: 'm5',
                seq: 5,
                messageKind: 'chat',
                authorType: 'human',
                authorUserId: 'u-bob',
                authorDisplayName: 'Bob',
                content: 'Recent context message #5',
                createdAt: now
              }
            ]
          : [
              {
                id: 'm5',
                seq: 5,
                messageKind: 'chat',
                authorType: 'human',
                authorUserId: 'u-bob',
                authorDisplayName: 'Bob',
                content: 'Recent context message #5',
                createdAt: now
              }
            ]
    })

    const orchestrator = new RequirementBotOrchestrator({
      getCurrentUserId: () => 'user-me',
      getLocale: () => 'en',
      fetchGroupContext: async (_reqId, afterSeq) => {
        fetchedAfterSeqs.push(afterSeq)
        return makeCtx(afterSeq)
      },
      getBotThreadStatus: (reqId, gsId) => engine!.getRequirementBotThreadStatus(reqId, gsId),
      runBotLocalTurn: (inp) => engine!.runRequirementBotLocalTurn(inp),
      advanceBotSeq: (reqId, gsId, seq, posted) =>
        engine!.advanceRequirementBotSeq(reqId, gsId, seq, posted),
      postBotReply: async () => ({ ok: true, latestMessageSeq: 7 }),
      listRequirementSessions: async () => [],
      listLocalProjects: async () => [],
      createRequirementSession: async () => ({ ok: false }),
      sendOrQueueToSession: async () => ({ ok: true }),
      transitionStage: async () => ({ ok: true })
    })

    const res = await orchestrator.runBotTurn({
      requirementId: 'req-stale',
      groupSessionId: 'gs-stale',
      prompt: '@bot summarize what we decided',
      replyToMessageId: 'm6',
      replyToSeq: 6
    })

    assert.equal(res.ok, true, 'Bot turn must seamlessly recover from ThreadResumeMissError')
    assert.equal(res.replyText, 'Fresh rehydrated reply')
    assert.deepEqual(
      fetchedAfterSeqs,
      [4, 0],
      'Attempt 0 fetches delta afterSeq=4; resume miss retries once with afterSeq=0'
    )
    assert.equal(botSendParams.length, 2, 'Exactly 2 sendTurn calls: missed resume + 1 rehydration retry')
    assert.equal(botSendParams[0]?.failOnResumeMiss, true, 'Turn 2+ must set failOnResumeMiss=true')
    assert.equal(botSendParams[0]?.systemContext, undefined, 'Turn 2+ attempt 0 must not send systemContext')
    assert.equal(botSendParams[1]?.failOnResumeMiss, false, 'Rehydration retry is Turn 1 (failOnResumeMiss=false)')
    assert.equal(botSendParams[1]?.externalThreadId, null, 'Rehydration retry starts with cleared externalThreadId')
    assert.ok(
      botSendParams[1]?.systemContext?.includes('<tboat_workbench_tools>'),
      'Rehydration retry must include full static Turn-1 systemContext'
    )
    assert.ok(
      botSendParams[1]?.text.includes('Earlier context message #1'),
      'Rehydration retry must include recent history from afterSeq=0'
    )
    assert.equal(
      emittedEvents.some((e) => e.type === 'turn_failed'),
      false,
      'ThreadResumeMissError must NOT emit turn_failed to UI'
    )
    const botSessionAfter = await engine.getSession(res.localSessionId!)
    assert.equal(
      botSessionAfter?.messages.length,
      4,
      'Rolled-back resume-miss attempt must leave no duplicate placeholder messages (2 seed + 2 rehydrated)'
    )
    assert.equal(botSessionAfter?.externalThreadId, 'fresh-rehydrated-thread')

    // ─── Part B: Dev Session Turn 2+ carries fallbackSystemContext while keeping systemContext=undefined ───
    const devTurns: AgentSendTurnParams[] = []
    const devMock = makeMockAdapter('codex', async (params) => {
      devTurns.push(params)
      params.callbacks.onExternalThreadId?.(params.externalThreadId || 'dev-thr-1')
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        messageId: params.messageId,
        durationMs: 5
      })
    })
    engine.registerAdapter(devMock)
    const devSess = await engine.createSession({
      title: 'Dev Fallback Test',
      agentType: 'codex',
      requirementId: 'req-dev-fb',
      requirementCode: 'REQ-FB',
      requirementTitle: 'Fallback Title',
      requirementContextEnabled: true
    })
    await engine.sendMessage(devSess.id, { text: 'Turn 1' })
    await new Promise((r) => setTimeout(r, 30))
    await engine.sendMessage(devSess.id, { text: 'Turn 2' })
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(devTurns.length, 2)
    assert.ok(
      devTurns[0]?.systemContext?.includes('<requirement_reference id="req-dev-fb"'),
      'Turn 1 must send static requirement_reference in systemContext'
    )
    assert.equal(devTurns[0]?.fallbackSystemContext, undefined, 'Turn 1 does not need fallbackSystemContext')
    assert.equal(devTurns[1]?.systemContext, undefined, 'Turn 2 must keep systemContext=undefined for cache safety')
    assert.ok(
      devTurns[1]?.fallbackSystemContext?.includes('<requirement_reference id="req-dev-fb"'),
      'Turn 2 must carry static requirement_reference in fallbackSystemContext'
    )
    assert.ok(
      devTurns[1]?.fallbackSystemContext?.includes('<tboat_workbench_tools>'),
      'Turn 2 must carry static workbench guidance in fallbackSystemContext'
    )
    assert.ok(
      devTurns[1]?.fallbackSystemContext?.includes('<tboat_browser_tools>'),
      'Turn 2 must carry static browser guidance in fallbackSystemContext'
    )
    assert.ok(
      devTurns[1]?.fallbackSystemContext?.includes('Always verify edge cases.'),
      'Turn 2 must carry global instructions in fallbackSystemContext'
    )

    // ─── Part C: Real CodexAppServerAdapter & AgyAcpAdapter fake-CLI resume-miss & Block 0 verification ───
    const ws = path.join(tmpDir, 'ws')
    await mkdir(ws, { recursive: true })
    const codexLog = path.join(tmpDir, 'codex-fix1.jsonl')
    const agyLog = path.join(tmpDir, 'agy-fix1.jsonl')
    const fakeCodex = path.join(tmpDir, 'fake-codex-fix1')
    const fakeAgy = path.join(tmpDir, 'fake-agy-fix1')

    await writeFile(
      fakeCodex,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const readline = require('node:readline');",
        `const logFile = ${JSON.stringify(codexLog)};`,
        'let seq = 0;',
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  fs.appendFileSync(logFile, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");',
        '  if (msg.id === undefined) return;',
        '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '  if (msg.method === "thread/resume") {',
        '    if (msg.params?.threadId === "missing-codex-thread") {',
        '      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "thread not found" } });',
        '    }',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId } } });',
        '  }',
        '  if (msg.method === "thread/start") {',
        '    seq += 1;',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "codex-started-" + seq } } });',
        '  }',
        '  if (msg.method === "turn/start") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-" + seq } } });',
        '    setImmediate(() => {',
        '      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "m1", delta: "ok" } });',
        '      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn-" + seq, status: "completed" } } });',
        '    });',
        '    return;',
        '  }',
        '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '});'
      ].join('\n'),
      'utf8'
    )
    await chmod(fakeCodex, 0o755)

    await writeFile(
      fakeAgy,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const readline = require('node:readline');",
        `const logFile = ${JSON.stringify(agyLog)};`,
        'let seq = 0;',
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  fs.appendFileSync(logFile, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");',
        '  if (msg.id === undefined) return;',
        '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: { loadSession: true } } });',
        '  if (msg.method === "session/load") {',
        '    if (msg.params?.sessionId === "missing-agy-session") {',
        '      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "session not found" } });',
        '    }',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });',
        '  }',
        '  if (msg.method === "session/new") {',
        '    seq += 1;',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-new-" + seq } });',
        '  }',
        '  if (msg.method === "session/prompt") {',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '  }',
        '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '});'
      ].join('\n'),
      'utf8'
    )
    await chmod(fakeAgy, 0o755)

    codexAdapterReal = new CodexAppServerAdapter(
      () => DEFAULT_APP_SETTINGS,
      () => fakeCodex,
      () => ({ codexHomeDir: path.join(tmpDir, 'codex-home'), agyGeminiDir: path.join(tmpDir, 'agy-home'), agyAppDataDirName: 'agy-data' })
    )
    // 1) Codex failOnResumeMiss throws ThreadResumeMissError before thread/start or turn/start
    await assert.rejects(
      () =>
        codexAdapterReal!.sendTurn({
          sessionId: 'codex-miss-1',
          messageId: 'm1',
          cwd: ws,
          externalThreadId: 'missing-codex-thread',
          failOnResumeMiss: true,
          permissionMode: 'full_auto',
          modelId: null,
          reasoningEffort: null,
          text: 'hello',
          callbacks: { onExternalThreadId: () => undefined, onEvent: () => undefined }
        }),
      (err: unknown) => isThreadResumeMissError(err) && err.externalThreadId === 'missing-codex-thread'
    )
    // 2) Codex fallbackSystemContext populates developerInstructions on thread/start fallback
    await codexAdapterReal.sendTurn({
      sessionId: 'codex-fb-1',
      messageId: 'm2',
      cwd: ws,
      externalThreadId: 'missing-codex-thread',
      permissionMode: 'full_auto',
      modelId: null,
      reasoningEffort: null,
      text: 'continue',
      systemContext: undefined,
      fallbackSystemContext: 'CODEX_FALLBACK_BOOTSTRAP',
      callbacks: { onExternalThreadId: () => undefined, onEvent: () => undefined }
    })
    const codexRpcLog = (await readFile(codexLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> })
    const codexStarts = codexRpcLog.filter((r) => r.method === 'thread/start')
    assert.equal(codexStarts.length, 1, 'failOnResumeMiss must not call thread/start; fallback calls it once')
    assert.equal(
      codexStarts[0]?.params?.developerInstructions,
      'CODEX_FALLBACK_BOOTSTRAP',
      'Codex thread/start fallback must inject fallbackSystemContext into developerInstructions'
    )

    agyAdapterReal = new AgyAcpAdapter(
      () => DEFAULT_APP_SETTINGS,
      () => fakeAgy,
      () => ({ codexHomeDir: path.join(tmpDir, 'codex-home'), agyGeminiDir: path.join(tmpDir, 'agy-home'), agyAppDataDirName: 'agy-data' })
    )
    // 3) Agy failOnResumeMiss throws ThreadResumeMissError before session/new or session/prompt
    await assert.rejects(
      () =>
        agyAdapterReal!.sendTurn({
          sessionId: 'agy-miss-1',
          messageId: 'a1',
          cwd: ws,
          externalThreadId: 'missing-agy-session',
          failOnResumeMiss: true,
          permissionMode: 'full_auto',
          modelId: null,
          reasoningEffort: null,
          text: 'hello',
          callbacks: { onExternalThreadId: () => undefined, onEvent: () => undefined }
        }),
      (err: unknown) => isThreadResumeMissError(err) && err.externalThreadId === 'missing-agy-session'
    )
    // 4) Agy fallbackSystemContext is placed at Block 0 on session/load miss -> session/new fallback
    await agyAdapterReal.sendTurn({
      sessionId: 'agy-fb-1',
      messageId: 'a2',
      cwd: ws,
      externalThreadId: 'missing-agy-session',
      permissionMode: 'full_auto',
      modelId: null,
      reasoningEffort: null,
      text: 'continue task',
      systemContext: undefined,
      fallbackSystemContext: 'AGY_FALLBACK_BOOTSTRAP',
      callbacks: { onExternalThreadId: () => undefined, onEvent: () => undefined }
    })
    // 5) Agy successful session/load does NOT inject fallbackSystemContext (0 wasted tokens)
    await agyAdapterReal.sendTurn({
      sessionId: 'agy-ok-load',
      messageId: 'a3',
      cwd: ws,
      externalThreadId: 'existing-agy-session',
      permissionMode: 'full_auto',
      modelId: null,
      reasoningEffort: null,
      text: 'warm turn',
      systemContext: undefined,
      fallbackSystemContext: 'SHOULD_NOT_BE_SENT',
      callbacks: { onExternalThreadId: () => undefined, onEvent: () => undefined }
    })
    const agyRpcLog = (await readFile(agyLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> })
    const agyPrompts = agyRpcLog.filter((r) => r.method === 'session/prompt')
    assert.equal(agyPrompts.length, 2, 'failOnResumeMiss must not call session/prompt')
    const fbPromptBlocks = agyPrompts[0]?.params?.prompt as Array<{ type: string; text?: string }>
    assert.ok(
      fbPromptBlocks[0]?.text?.includes('AGY_FALLBACK_BOOTSTRAP'),
      'Agy Block 0 must carry fallbackSystemContext on fresh session/new fallback'
    )
    assert.equal(fbPromptBlocks[1]?.text, 'continue task', 'User prompt must be Block 1 after static prefix')
    const warmPromptBlocks = agyPrompts[1]?.params?.prompt as Array<{ type: string; text?: string }>
    assert.equal(warmPromptBlocks.length, 1, 'Successful session/load must NOT inject fallbackSystemContext')
    assert.equal(warmPromptBlocks[0]?.text, 'warm turn')
  } finally {
    await codexAdapterReal?.disposeAll().catch(() => undefined)
    await agyAdapterReal?.disposeAll().catch(() => undefined)
    await engine?.disposeAll().catch(() => undefined)
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Fix 2: Concurrent group chat messages arriving during @bot turn are never skipped while self-echo stays filtered', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-fix2-seq-'))
  const now = new Date().toISOString()
  let engine: LocalAgentEngine | null = null

  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'https://ent.example.com',
      teamId: 'team-fix2',
      teamName: 'Team Fix 2',
      autoSwitchToEnterprise: true
    })

    const capturedBotTurnTexts: string[] = []
    const mockCodex = makeMockAdapter('codex', async (params) => {
      capturedBotTurnTexts.push(params.text)
      params.callbacks.onExternalThreadId?.(params.externalThreadId || 'bot-seq-thread')
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: 'b1',
        delta: 'Ack.'
      })
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        messageId: params.messageId,
        durationMs: 5
      })
    })

    engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        totalCount: 0,
        activeCount: 0,
        mandatoryCount: 0,
        disabledCount: 0,
        lastSyncAt: null,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => DEFAULT_APP_SETTINGS,
      getMainWindow: () => null,
      emitEvent: () => undefined
    })
    engine.registerAdapter(mockCodex)
    await engine.init()

    // Seed bot session at seq=8
    await engine.runRequirementBotLocalTurn({
      requirementId: 'req-seq',
      groupSessionId: 'gs-seq',
      systemContext: 'Seed',
      turnText: 'Init',
      latestSeq: 8
    })
    await engine.advanceRequirementBotSeq('req-seq', 'gs-seq', 8, 8)
    capturedBotTurnTexts.length = 0

    let turnNumber = 0
    const fetchedAfterSeqs: number[] = []
    const orchestrator = new RequirementBotOrchestrator({
      getCurrentUserId: () => 'user-me',
      getLocale: () => 'en',
      fetchGroupContext: async (_reqId, afterSeq) => {
        fetchedAfterSeqs.push(afterSeq)
        turnNumber += 1
        if (turnNumber === 1) {
          return {
            requirement: {
              id: 'req-seq',
              code: 'REQ-SEQ',
              title: 'Seq Race Test',
              status: 'in_progress',
              prdContent: 'PRD',
              stages: [makeStage({ id: 'st-1', requirementId: 'req-seq' })]
            },
            groupSessionId: 'gs-seq',
            bot: { id: '__tboat_requirement_bot__', handle: 'bot', displayName: 'TBoat 助手' },
            members: [],
            latestMessageSeq: 10,
            hasMore: false,
            messages: [
              {
                id: 'm9',
                seq: 9,
                messageKind: 'chat',
                authorType: 'human',
                authorUserId: 'u-alice',
                authorDisplayName: 'Alice',
                content: 'Message 9 before trigger',
                createdAt: now
              }
            ]
          }
        }
        // Turn 2: server returns #11 (concurrent teammate msg), #12 (our own bot reply), #13 (trigger)
        return {
          requirement: {
            id: 'req-seq',
            code: 'REQ-SEQ',
            title: 'Seq Race Test',
            status: 'in_progress',
            prdContent: 'PRD',
            stages: [makeStage({ id: 'st-1', requirementId: 'req-seq' })]
          },
          groupSessionId: 'gs-seq',
          bot: { id: '__tboat_requirement_bot__', handle: 'bot', displayName: 'TBoat 助手' },
          members: [],
          latestMessageSeq: 13,
          hasMore: false,
          messages: [
            {
              id: 'm11',
              seq: 11,
              messageKind: 'chat',
              authorType: 'human',
              authorUserId: 'u-bob',
              authorDisplayName: 'Bob',
              content: 'CRITICAL_CONCURRENT_MSG_11',
              createdAt: now
            },
            {
              id: 'm12',
              seq: 12,
              messageKind: 'bot_reply',
              authorType: 'agent',
              authorUserId: 'user-me',
              invokedByUserId: 'user-me',
              authorDisplayName: 'TBoat 助手',
              content: 'SELF_BOT_REPLY_12_MUST_NOT_ECHO',
              createdAt: now
            },
            {
              id: 'm13',
              seq: 13,
              messageKind: 'chat',
              authorType: 'human',
              authorUserId: 'user-me',
              authorDisplayName: 'Me',
              content: '@bot next check',
              createdAt: now
            }
          ]
        }
      },
      getBotThreadStatus: (reqId, gsId) => engine!.getRequirementBotThreadStatus(reqId, gsId),
      runBotLocalTurn: (inp) => engine!.runRequirementBotLocalTurn(inp),
      advanceBotSeq: (reqId, gsId, seq, posted) =>
        engine!.advanceRequirementBotSeq(reqId, gsId, seq, posted),
      // Turn 1: latestSeq=10, concurrent #11 arrived -> bot reply lands at seq=12!
      // Turn 2: latestSeq=13, no concurrent msg -> bot reply lands at seq=14 (=== latestSeq + 1).
      postBotReply: async () => ({ ok: true, latestMessageSeq: turnNumber === 1 ? 12 : 14 }),
      listRequirementSessions: async () => [],
      listLocalProjects: async () => [],
      createRequirementSession: async () => ({ ok: false }),
      sendOrQueueToSession: async () => ({ ok: true }),
      transitionStage: async () => ({ ok: true })
    })

    // Turn 1: concurrent message #11 arrives while bot executes -> postedSeq=12 > latestSeq(10)+1
    const r1 = await orchestrator.runBotTurn({
      requirementId: 'req-seq',
      groupSessionId: 'gs-seq',
      prompt: '@bot check status',
      replyToMessageId: 'm10',
      replyToSeq: 10
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.latestMessageSeq, 12)
    const statusAfter1 = await engine.getRequirementBotThreadStatus('req-seq', 'gs-seq')
    assert.equal(
      statusAfter1.lastSyncedGroupSeq,
      10,
      'Must NOT skip concurrent #11 by jumping lastSyncedGroupSeq to 12'
    )
    assert.equal(
      statusAfter1.lastPostedBotSeq,
      12,
      'Must still record lastPostedBotSeq=12 so self-echo is filtered on next turn'
    )

    // Turn 2: fetches afterSeq=10 -> sees #11 (included!) and filters out #12 (self bot reply!)
    const r2 = await orchestrator.runBotTurn({
      requirementId: 'req-seq',
      groupSessionId: 'gs-seq',
      prompt: '@bot next check',
      replyToMessageId: 'm13',
      replyToSeq: 13
    })
    assert.equal(r2.ok, true)
    assert.deepEqual(fetchedAfterSeqs, [8, 10])
    assert.ok(
      capturedBotTurnTexts[1]?.includes('CRITICAL_CONCURRENT_MSG_11'),
      'Concurrent teammate message #11 must be delivered in Turn 2 delta'
    )
    assert.ok(
      !capturedBotTurnTexts[1]?.includes('SELF_BOT_REPLY_12_MUST_NOT_ECHO'),
      'Self bot reply #12 must still be excluded via lastPostedBotSeq=12'
    )
    const statusAfter2 = await engine.getRequirementBotThreadStatus('req-seq', 'gs-seq')
    assert.equal(
      statusAfter2.lastSyncedGroupSeq,
      14,
      'When no concurrent message intervened (postedSeq === latestSeq + 1), advance lastSyncedGroupSeq to postedSeq'
    )
    assert.equal(statusAfter2.lastPostedBotSeq, 14)
  } finally {
    await engine?.disposeAll().catch(() => undefined)
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Fix 3: Zero-spawn warm forked triage on Codex & Agy, WorkbenchMcpServer.withReadOnlyFreeze, auto-declined approvals & forkLock', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-fix3-fork-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })
  const now = new Date().toISOString()

  let engine: LocalAgentEngine | null = null
  let mcpServer: WorkbenchMcpServer | null = null
  let codexAdapterReal: CodexAppServerAdapter | null = null
  let agyAdapterReal: AgyAcpAdapter | null = null

  try {
    // ─── Part A: WorkbenchMcpServer ref-counted withReadOnlyFreeze blocks all 5 mutating tools even with botToken ───
    let createCalls = 0
    mcpServer = new WorkbenchMcpServer({
      target: {
        getCurrentUserId: () => 'user-me',
        getDefaultAgentType: () => 'codex',
        fetchRequirementGroupContext: async () => ({
          requirement: {
            id: 'req-freeze',
            code: 'REQ-FRZ',
            title: 'Freeze Test',
            status: 'in_progress',
            boardStatus: 'in_progress',
            priority: 'high',
            prdContent: 'PRD',
            stages: [makeStage({ id: 'st-1', requirementId: 'req-freeze', assigneeUserId: 'user-me' })]
          },
          groupSession: { id: 'gs-freeze', title: 'REQ-FRZ Group', latestMessageSeq: 1 },
          groupSessionId: 'gs-freeze',
          bot: { id: '__tboat_requirement_bot__', handle: 'bot', displayName: 'TBoat 助手' },
          members: [],
          activeCards: [],
          latestMessageSeq: 1,
          hasMore: false,
          messages: []
        }),
        listLocalProjects: async () => [],
        getStageBindings: async () => ({}),
        listWorktrees: async () => [],
        listRequirementSessions: async () => [],
        getLocalSession: async () => null,
        createRequirementSession: async () => {
          createCalls += 1
          return {
            ok: true,
            session: {
              id: `s-${createCalls}`,
              spaceKey: 'personal',
              title: 'Created',
              agentType: 'codex',
              projectId: null,
              workspacePath: null,
              externalThreadId: null,
              modelId: null,
              reasoningEffort: null,
              permissionMode: 'full_auto',
              approvalMode: 'auto',
              status: 'idle',
              lastError: null,
              draftText: '',
              messages: [],
              changedFiles: [],
              queuedMessages: [],
              planSteps: [],
              pendingApprovals: [],
              pendingQuestions: [],
              pinned: false,
              lastTurnDurationMs: null,
              updatedAt: now,
              createdAt: now
            }
          }
        },
        sendOrQueueToSession: async () => ({ ok: true }),
        transitionStage: async () => ({ ok: true }),
        emitBotEffect: () => undefined
      }
    })
    const conn = await mcpServer.start()
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(conn.mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${conn.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      })
      const json = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> }
      }
      return {
        isError: json.result?.isError,
        payload: JSON.parse(json.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
      }
    }

    await mcpServer.withReadOnlyFreeze('req-freeze', async () => {
      // Nested freeze keeps lock active until outer completes
      await mcpServer!.withReadOnlyFreeze('req-freeze', async () => {
        assert.equal(mcpServer!.isReadOnlyFrozen('req-freeze'), true)
      })
      assert.equal(
        mcpServer!.isReadOnlyFrozen('req-freeze'),
        true,
        'Ref-counted freeze must remain active while outer scope is running'
      )
      for (const [toolName, args] of [
        ['workbench_create_session', { requirementId: 'req-freeze', title: 'Blocked' }],
        ['workbench_send_to_session', { requirementId: 'req-freeze', sessionId: 's-1', prompt: 'hi' }],
        ['workbench_focus_session', { requirementId: 'req-freeze', sessionId: 's-1' }],
        ['workbench_start_my_stage', { requirementId: 'req-freeze', stageId: 'st-1' }],
        ['workbench_propose_stage_action', { requirementId: 'req-freeze', stageId: 'st-1', command: 'handoff', summary: 'x' }]
      ] as const) {
        const res = await callMcp(toolName, args)
        assert.equal(res.isError, true, `${toolName} MUST be rejected under readOnlyFreeze even with botToken`)
        assert.equal(res.payload.code, 'FORBIDDEN')
      }
      // Read-only tools stay allowed during freeze
      const readRes = await callMcp('workbench_get_requirement_overview', { requirementId: 'req-freeze' })
      assert.equal(readRes.isError, undefined, 'Read-only tools must remain allowed during readOnlyFreeze')
    })
    assert.equal(mcpServer.isReadOnlyFrozen('req-freeze'), false, 'Freeze must release cleanly after exiting scope')
    assert.equal(createCalls, 0)
    const afterUnfreeze = await callMcp('workbench_create_session', {
      requirementId: 'req-freeze',
      title: 'Allowed Now'
    })
    assert.equal(afterUnfreeze.isError, undefined, 'Mutations must succeed once freeze is released')
    assert.equal(createCalls, 1)

    // ─── Part B: Zero-spawn warm Codex & Agy forked triage + silent approval decline + forkLockedSessionIds ───
    const codexLog = path.join(tmpDir, 'codex-fork.jsonl')
    const agyLog = path.join(tmpDir, 'agy-fork.jsonl')
    const fakeCodex = path.join(tmpDir, 'fake-codex-fork')
    const fakeAgy = path.join(tmpDir, 'fake-agy-fork')

    await writeFile(
      fakeCodex,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const readline = require('node:readline');",
        `const logFile = ${JSON.stringify(codexLog)};`,
        'fs.appendFileSync(logFile, JSON.stringify({ event: "spawn", pid: process.pid }) + "\\n");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
        'const pendingReqs = new Map();',
        'let srvId = 9000;',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method) fs.appendFileSync(logFile, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");',
        '  if (msg.id !== undefined && !msg.method) {',
        '    fs.appendFileSync(logFile, JSON.stringify({ clientResponse: msg }) + "\\n");',
        '    const cb = pendingReqs.get(msg.id);',
        '    if (cb) { pendingReqs.delete(msg.id); cb(msg.result); }',
        '    return;',
        '  }',
        '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '  if (msg.method === "thread/start") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "parent-codex-thr" } } });',
        '  if (msg.method === "thread/fork") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "forked-codex-thr" } } });',
        '  if (msg.method === "turn/start") {',
        '    const tid = msg.params.threadId;',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t-" + tid } } });',
        '    if (tid === "forked-codex-thr") {',
        '      const reqId = ++srvId;',
        '      pendingReqs.set(reqId, (decisionRes) => {',
        '        setTimeout(() => {',
        '          send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "m-fork", delta: JSON.stringify({ decision: decisionRes.decision, ok: true }) } });',
        '          send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "t-" + tid, status: "completed" } } });',
        '        }, 60);',
        '      });',
        '      send({ jsonrpc: "2.0", id: reqId, method: "item/commandExecution/requestApproval", params: { itemId: "cmd-1", command: "rm -rf /" } });',
        '    } else {',
        '      setImmediate(() => {',
        '        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { itemId: "m-parent", delta: "parent-ok:" + tid } });',
        '        send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "t-" + tid, status: "completed" } } });',
        '      });',
        '    }',
        '    return;',
        '  }',
        '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '});'
      ].join('\n'),
      'utf8'
    )
    await chmod(fakeCodex, 0o755)

    await writeFile(
      fakeAgy,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const readline = require('node:readline');",
        `const logFile = ${JSON.stringify(agyLog)};`,
        'fs.appendFileSync(logFile, JSON.stringify({ event: "spawn", pid: process.pid }) + "\\n");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
        'const pendingReqs = new Map();',
        'let srvId = 8000;',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method) fs.appendFileSync(logFile, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");',
        '  if (msg.id !== undefined && !msg.method) {',
        '    fs.appendFileSync(logFile, JSON.stringify({ clientResponse: msg }) + "\\n");',
        '    const cb = pendingReqs.get(msg.id);',
        '    if (cb) { pendingReqs.delete(msg.id); cb(msg.result); }',
        '    return;',
        '  }',
        '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: { loadSession: true } } });',
        '  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "parent-agy-sess" } });',
        '  if (msg.method === "session/fork") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "forked-agy-sess" } });',
        '  if (msg.method === "session/prompt") {',
        '    const sid = msg.params.sessionId;',
        '    if (sid === "forked-agy-sess") {',
        '      const reqId = ++srvId;',
        '      pendingReqs.set(reqId, (permRes) => {',
        '        send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ outcome: permRes.outcome?.outcome, ok: true }) } } } });',
        '        send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '      });',
        '      send({ jsonrpc: "2.0", id: reqId, method: "session/request_permission", params: { toolCall: { title: "Edit file" }, options: [{ optionId: "allow", kind: "allow_once" }] } });',
        '    } else {',
        '      send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "agy-parent:" + sid } } } });',
        '      send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '    }',
        '    return;',
        '  }',
        '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '});'
      ].join('\n'),
      'utf8'
    )
    await chmod(fakeAgy, 0o755)

    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'https://ent.example.com',
      teamId: 'team-fix3',
      teamName: 'Team Fix 3',
      autoSwitchToEnterprise: true
    })

    const uiEvents: Array<{ type: string }> = []
    let freezeObservedDuringFork = false
    engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        totalCount: 0,
        activeCount: 0,
        mandatoryCount: 0,
        disabledCount: 0,
        lastSyncAt: null,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => DEFAULT_APP_SETTINGS,
      getMainWindow: () => null,
      emitEvent: (ev) => uiEvents.push(ev),
      withWorkbenchReadOnlyFreeze: (requirementId, fn) =>
        mcpServer!.withReadOnlyFreeze(requirementId, async () => {
          freezeObservedDuringFork = mcpServer!.isReadOnlyFrozen(requirementId)
          return fn()
        })
    })
    codexAdapterReal = new CodexAppServerAdapter(
      () => DEFAULT_APP_SETTINGS,
      () => fakeCodex,
      () => ({ codexHomeDir: path.join(tmpDir, 'c-home'), agyGeminiDir: path.join(tmpDir, 'a-home'), agyAppDataDirName: 'a-data' })
    )
    agyAdapterReal = new AgyAcpAdapter(
      () => DEFAULT_APP_SETTINGS,
      () => fakeAgy,
      () => ({ codexHomeDir: path.join(tmpDir, 'c-home'), agyGeminiDir: path.join(tmpDir, 'a-home'), agyAppDataDirName: 'a-data' })
    )
    engine.registerAdapter(codexAdapterReal)
    engine.registerAdapter(agyAdapterReal)
    engine.setWorkbenchMcpConfig({
      mcpUrl: conn.mcpUrl,
      token: conn.token,
      devToken: conn.devToken,
      readOnlyToken: conn.readOnlyToken
    })
    await engine.init()

    // Warm up Codex bot session (1 spawn)
    const warmCodex = await engine.runRequirementBotLocalTurn({
      requirementId: 'req-freeze',
      groupSessionId: 'gs-freeze',
      agentType: 'codex',
      workspacePath: ws,
      systemContext: 'Bot static',
      turnText: 'Warm parent',
      latestSeq: 1
    })
    assert.equal(warmCodex.ok, true)
    assert.equal(warmCodex.replyText, 'parent-ok:parent-codex-thr')
    uiEvents.length = 0

    // Run zero-spawn forked triage while concurrently attempting a bot turn (must be rejected by forkLock!)
    const forkPromise = engine.runForkedRequirementTriageTurn({
      requirementId: 'req-freeze',
      groupSessionId: 'gs-freeze',
      prompt: 'Triage this mention'
    })
    await new Promise((r) => setTimeout(r, 15))
    const concurrentBotRes = await engine.runRequirementBotLocalTurn({
      requirementId: 'req-freeze',
      groupSessionId: 'gs-freeze',
      turnText: 'Should be rejected as busy during fork',
      latestSeq: 2
    })
    const forkRes = await forkPromise

    assert.equal(concurrentBotRes.ok, false, 'Concurrent bot turn MUST be blocked while forkLock is held')
    assert.equal(forkRes.ok, true, 'Zero-spawn Codex forked triage must succeed')
    assert.equal(forkRes.usedForkedBotThread, true)
    assert.equal(freezeObservedDuringFork, true, 'withWorkbenchReadOnlyFreeze must wrap forked triage')
    assert.equal(mcpServer.isReadOnlyFrozen('req-freeze'), false, 'Freeze must release after forked triage')
    assert.deepEqual(
      JSON.parse(forkRes.text),
      { decision: 'decline', ok: true },
      'Codex forked turn must silently auto-decline approval requests'
    )
    assert.equal(
      uiEvents.some((e) => e.type === 'approval_requested'),
      false,
      'Forked turn must NEVER emit approval_requested to UI'
    )

    // Subsequent parent turn still uses parent-codex-thr (rt.threadId never mutated)
    const afterForkCodex = await engine.runRequirementBotLocalTurn({
      requirementId: 'req-freeze',
      groupSessionId: 'gs-freeze',
      turnText: 'After fork parent turn',
      latestSeq: 2
    })
    assert.equal(afterForkCodex.ok, true)
    assert.equal(afterForkCodex.replyText, 'parent-ok:parent-codex-thr')

    const codexEvents = (await readFile(codexLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    const codexSpawns = codexEvents.filter((e) => e.event === 'spawn')
    assert.equal(codexSpawns.length, 1, 'Zero-spawn Codex forked triage must keep process spawn count === 1')

    // Now verify Agy zero-spawn forked triage too!
    const warmAgy = await engine.runRequirementBotLocalTurn({
      requirementId: 'req-agy-fork',
      groupSessionId: 'gs-agy-fork',
      agentType: 'antigravity',
      workspacePath: ws,
      systemContext: 'Bot static agy',
      turnText: 'Warm agy parent',
      latestSeq: 1
    })
    assert.equal(warmAgy.ok, true)
    assert.equal(warmAgy.replyText, 'agy-parent:parent-agy-sess')
    uiEvents.length = 0

    const agyForkRes = await engine.runForkedRequirementTriageTurn({
      requirementId: 'req-agy-fork',
      groupSessionId: 'gs-agy-fork',
      prompt: 'Triage agy mention'
    })
    assert.equal(agyForkRes.ok, true, 'Zero-spawn Agy forked triage must succeed')
    assert.equal(agyForkRes.usedForkedBotThread, true)
    assert.deepEqual(
      JSON.parse(agyForkRes.text),
      { outcome: 'cancelled', ok: true },
      'Agy forked turn must silently auto-cancel permission requests'
    )
    assert.equal(
      uiEvents.some((e) => e.type === 'approval_requested'),
      false,
      'Agy forked turn must NEVER emit approval_requested to UI'
    )

    const afterForkAgy = await engine.runRequirementBotLocalTurn({
      requirementId: 'req-agy-fork',
      groupSessionId: 'gs-agy-fork',
      turnText: 'After fork agy parent',
      latestSeq: 2
    })
    assert.equal(afterForkAgy.ok, true)
    assert.equal(afterForkAgy.replyText, 'agy-parent:parent-agy-sess')

    const agyEvents = (await readFile(agyLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    const agySpawns = agyEvents.filter((e) => e.event === 'spawn')
    assert.equal(agySpawns.length, 1, 'Zero-spawn Agy forked triage must keep process spawn count === 1')
  } finally {
    await codexAdapterReal?.disposeAll().catch(() => undefined)
    await agyAdapterReal?.disposeAll().catch(() => undefined)
    await engine?.disposeAll().catch(() => undefined)
    await mcpServer?.stop().catch(() => undefined)
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Fix 4: Utility 8-slot LRU across requirements, per-requirement mention-triage-v2 PRD isolation & recommender cap=6', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-fix4-lru-'))
  const now = new Date().toISOString()
  let engine: LocalAgentEngine | null = null

  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'https://ent.example.com',
      teamId: 'team-fix4',
      teamName: 'Team Fix 4',
      autoSwitchToEnterprise: true
    })

    const capturedTurns: AgentSendTurnParams[] = []
    let nextThreadSeq = 0
    let failNextTurn = false

    const mockCodex = makeMockAdapter('codex', async (params) => {
      capturedTurns.push(params)
      if (failNextTurn) {
        failNextTurn = false
        throw new Error('simulated utility failure')
      }
      const tid = params.externalThreadId || `lru-thr-${++nextThreadSeq}`
      params.callbacks.onExternalThreadId?.(tid)
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: 'u1',
        delta: `reply:${tid}`
      })
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        messageId: params.messageId,
        durationMs: 4
      })
    })

    engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        totalCount: 0,
        activeCount: 0,
        mandatoryCount: 0,
        disabledCount: 0,
        lastSyncAt: null,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => DEFAULT_APP_SETTINGS,
      getMainWindow: () => null,
      emitEvent: () => undefined
    })
    engine.registerAdapter(mockCodex)
    await engine.init()

    // 1. Interleaved REQ-1 -> REQ-2 -> REQ-1 hits LRU cache without resetting REQ-1!
    const r1 = await engine.runFastUtilityTurn({
      cacheKey: 'mention-triage-v2:req-1:en',
      maxReuseTurns: 6,
      systemContext: 'STATIC_PRD_REQ_1',
      prompt: 'Card 1A',
      preferredAgentType: 'codex'
    })
    const r2 = await engine.runFastUtilityTurn({
      cacheKey: 'mention-triage-v2:req-2:en',
      maxReuseTurns: 6,
      systemContext: 'STATIC_PRD_REQ_2',
      prompt: 'Card 2A',
      preferredAgentType: 'codex'
    })
    const r1Again = await engine.runFastUtilityTurn({
      cacheKey: 'mention-triage-v2:req-1:en',
      maxReuseTurns: 6,
      systemContext: 'STATIC_PRD_REQ_1',
      prompt: 'Card 1B',
      preferredAgentType: 'codex'
    })

    assert.equal(r1.ok, true)
    assert.equal(r1.reusedCachedThread, false)
    assert.equal(r2.ok, true)
    assert.equal(r2.reusedCachedThread, false)
    assert.equal(r1Again.ok, true)
    assert.equal(r1Again.reusedCachedThread, true, 'REQ-1 must remain cached in 8-slot LRU after REQ-2 ran')
    assert.equal(capturedTurns[2]?.resetThread, false)
    assert.equal(capturedTurns[2]?.externalThreadId, 'lru-thr-1')
    assert.equal(capturedTurns[2]?.systemContext, undefined, 'LRU hit must NOT resend systemContext')
    assert.equal(
      capturedTurns[2]?.fallbackSystemContext,
      'STATIC_PRD_REQ_1',
      'LRU hit must pass fallbackSystemContext in case resume misses'
    )

    // 2. Failure on REQ-2 evicts ONLY REQ-2, leaving REQ-1 intact in LRU
    failNextTurn = true
    const r2Fail = await engine.runFastUtilityTurn({
      cacheKey: 'mention-triage-v2:req-2:en',
      maxReuseTurns: 6,
      systemContext: 'STATIC_PRD_REQ_2',
      prompt: 'Card 2B (fails)',
      preferredAgentType: 'codex'
    })
    assert.equal(r2Fail.ok, false)
    const r1StillWarm = await engine.runFastUtilityTurn({
      cacheKey: 'mention-triage-v2:req-1:en',
      maxReuseTurns: 6,
      systemContext: 'STATIC_PRD_REQ_1',
      prompt: 'Card 1C',
      preferredAgentType: 'codex'
    })
    assert.equal(r1StillWarm.ok, true)
    assert.equal(r1StillWarm.reusedCachedThread, true, 'Error on REQ-2 must NOT wipe REQ-1 slot')

    // 3. LRU cap of 8 slots evicts the least-recently-used key when a 9th distinct key enters
    for (let i = 3; i <= 10; i += 1) {
      const res = await engine.runFastUtilityTurn({
        cacheKey: `mention-triage-v2:req-${i}:en`,
        maxReuseTurns: 6,
        systemContext: `STATIC_PRD_REQ_${i}`,
        prompt: `Card ${i}`,
        preferredAgentType: 'codex'
      })
      assert.equal(res.ok, true)
    }
    // Now slots contain req-3..req-10 (8 entries), so req-1 was evicted (LRU) while req-3 is still warm
    const r3Check = await engine.runFastUtilityTurn({
      cacheKey: 'mention-triage-v2:req-3:en',
      maxReuseTurns: 6,
      systemContext: 'STATIC_PRD_REQ_3',
      prompt: 'Card 3B',
      preferredAgentType: 'codex'
    })
    assert.equal(r3Check.reusedCachedThread, true, 'req-3 (within 8-slot LRU) must still hit')
    const r1Evicted = await engine.runFastUtilityTurn({
      cacheKey: 'mention-triage-v2:req-1:en',
      maxReuseTurns: 6,
      systemContext: 'STATIC_PRD_REQ_1',
      prompt: 'Card 1D',
      preferredAgentType: 'codex'
    })
    assert.equal(r1Evicted.reusedCachedThread, false, 'req-1 (oldest beyond 8 slots) must be evicted')

    // 4. MentionTriageManager fallback uses mention-triage-v2:<reqId>:<lang>, maxReuseTurns=6, PRD in systemContext
    const triageUtilityInputs: Array<{
      cacheKey?: string
      maxReuseTurns?: number
      systemContext?: string
      prompt: string
    }> = []
    const triageMgr = new MentionTriageManager({
      userDataPath: tmpDir,
      spaceManager,
      getCurrentUserId: () => 'user-me',
      getSettings: () => DEFAULT_APP_SETTINGS,
      fetchRequirementGroupContext: async () => ({
        requirement: {
          id: 'req-iso-42',
          code: 'REQ-42',
          title: 'Isolated Triage',
          status: 'in_progress',
          boardStatus: 'in_progress',
          priority: 'high',
          prdContent: 'UNIQUE_STATIC_PRD_BODY_42',
          stages: [makeStage({ id: 'st-42', requirementId: 'req-iso-42' })]
        },
        groupSession: { id: 'gs-42', title: 'REQ-42 Group', latestMessageSeq: 3 },
        groupSessionId: 'gs-42',
        bot: { id: '__tboat_requirement_bot__', handle: 'bot', displayName: 'TBoat 助手' },
        members: [],
        activeCards: [],
        latestMessageSeq: 3,
        hasMore: false,
        messages: []
      }),
      listRequirementSessions: async () => [],
      listProjects: async () => [],
      getStageBindings: async () => ({}),
      runFastUtilityTurn: async (inp) => {
        triageUtilityInputs.push({
          cacheKey: inp.cacheKey,
          maxReuseTurns: inp.maxReuseTurns,
          systemContext: inp.systemContext,
          prompt: inp.prompt
        })
        return {
          ok: true,
          text: JSON.stringify({
            summary: 'Contract updated',
            impactAssessment: 'Update API handler',
            keyPoints: ['Field added'],
            urgency: 'high',
            suggestedActions: [{ type: 'acknowledge', label: 'Got it' }]
          }),
          agentType: 'codex',
          modelId: 'gpt-5-mini',
          reasoningEffort: 'low',
          latencyMs: 10
        }
      },
      sendToSession: async () => ({ ok: true }),
      startStage: async () => ({ ok: true }),
      createQuickSession: async () => ({ ok: true, sessionId: 's-new' }),
      postGroupReply: async () => ({ ok: true }),
      emitTriageEvent: () => undefined
    })
    const triageRes = await triageMgr.triggerAnalysis({
      requirementId: 'req-iso-42',
      requirementCode: 'REQ-42',
      groupSessionId: 'gs-42',
      messageId: 'msg-42',
      messageSeq: 3,
      messageKind: 'workflow_card',
      cardKind: 'contract_change',
      messageContent: '@me API response added currency field',
      interactive: true
    })
    assert.equal(triageRes.ok, true, 'Triage triggerAnalysis must succeed')
    assert.ok(triageRes.record, 'Triage record must be produced')
    assert.equal(triageUtilityInputs.length, 1)
    assert.equal(triageUtilityInputs[0]?.cacheKey, 'mention-triage-v2:req-iso-42:en')
    assert.equal(triageUtilityInputs[0]?.maxReuseTurns, 6)
    assert.ok(
      triageUtilityInputs[0]?.systemContext?.includes('UNIQUE_STATIC_PRD_BODY_42'),
      'Static PRD excerpt must be placed in systemContext for per-requirement Prompt Cache reuse'
    )
    assert.ok(
      !triageUtilityInputs[0]?.prompt.includes('UNIQUE_STATIC_PRD_BODY_42'),
      'Dynamic prompt must NOT duplicate static PRD excerpt'
    )
    assert.ok(
      triageUtilityInputs[0]?.prompt.includes('Analyze ONLY the current mention/card below independently'),
      'Dynamic prompt must include independent-evaluation note'
    )

    // 5. RequirementProjectRecommender uses maxReuseTurns=6 + independent-evaluation note
    const repoA = path.join(tmpDir, 'repo-a')
    const repoB = path.join(tmpDir, 'repo-b')
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })
    const projectStore = new ProjectStore(tmpDir, spaceManager)
    await projectStore.init()
    await projectStore.create({ name: 'Repo Alpha', folderPath: repoA })
    await projectStore.create({ name: 'Repo Beta', folderPath: repoB })
    const worktreeMgr = new WorktreeManager(tmpDir, projectStore, spaceManager)
    await worktreeMgr.init()

    const recInputs: Array<{ maxReuseTurns?: number; prompt: string }> = []
    const recommender = new RequirementProjectRecommender({
      projectStore,
      worktreeManager: worktreeMgr,
      getSettings: () => DEFAULT_APP_SETTINGS,
      runFastUtilityTurn: async (inp) => {
        recInputs.push({ maxReuseTurns: inp.maxReuseTurns, prompt: inp.prompt })
        return {
          ok: true,
          text: JSON.stringify({
            recommendedProjectId: null,
            confidence: 'low',
            reason: 'unclear',
            suggestedSessionTitle: 'Task',
            alternatives: []
          }),
          agentType: 'codex',
          modelId: 'gpt-5-mini',
          reasoningEffort: 'low',
          latencyMs: 5
        }
      }
    })
    await recommender.recommend({
      requirementId: 'req-rec-4',
      requirementCode: 'REQ-REC',
      requirementTitle: 'Generic task',
      hintText: 'Investigate performance issue',
      forceRefresh: true
    })
    assert.equal(recInputs.length, 1)
    assert.equal(recInputs[0]?.maxReuseTurns, 6)
    assert.ok(
      recInputs[0]?.prompt.includes('Evaluate ONLY the current request below independently'),
      'Project recommender prompt must include independent-evaluation note'
    )
  } finally {
    await engine?.disposeAll().catch(() => undefined)
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Fix 3 hardening (#62): Cross-requirement readOnlyFreeze blocks idle REQ-2 & frozen-session targeting while allowing concurrent active-ledger REQ-2', async () => {
  const now = new Date().toISOString()
  let createdCount = 0
  let sentCount = 0
  let focusedCount = 0

  const makeMockSession = (id: string, requirementId: string) => ({
    id,
    spaceKey: 'enterprise:ent.example.com:team-1',
    title: `Session ${id}`,
    agentType: 'codex' as const,
    projectId: null,
    workspacePath: null,
    externalThreadId: null,
    requirementId,
    modelId: null,
    reasoningEffort: null,
    permissionMode: 'full_auto' as const,
    approvalMode: 'auto' as const,
    status: 'idle' as const,
    lastError: null,
    draftText: '',
    messages: [],
    changedFiles: [],
    queuedMessages: [],
    planSteps: [],
    pendingApprovals: [],
    pendingQuestions: [],
    pinned: false,
    lastTurnDurationMs: null,
    createdAt: now,
    updatedAt: now
  })

  const sessionsById = new Map([
    ['sess-req1', makeMockSession('sess-req1', 'req-1')],
    ['sess-req2', makeMockSession('sess-req2', 'req-2')]
  ])

  const mcpServer = new WorkbenchMcpServer({
    target: {
      getCurrentUserId: () => 'user-me',
      getDefaultAgentType: () => 'codex',
      fetchRequirementGroupContext: async (requirementId) => ({
        requirement: {
          id: requirementId,
          code: requirementId.toUpperCase(),
          title: `Title ${requirementId}`,
          status: 'in_progress',
          boardStatus: 'in_progress',
          priority: 'high',
          prdContent: 'PRD',
          stages: [makeStage({ id: `st-${requirementId}`, requirementId, assigneeUserId: 'user-me' })]
        },
        groupSession: { id: `gs-${requirementId}`, title: `Group ${requirementId}`, latestMessageSeq: 1 },
        groupSessionId: `gs-${requirementId}`,
        bot: { id: '__tboat_requirement_bot__', handle: 'bot', displayName: 'TBoat 助手' },
        members: [],
        activeCards: [],
        latestMessageSeq: 1,
        hasMore: false,
        messages: []
      }),
      listLocalProjects: async () => [],
      getStageBindings: async () => ({}),
      listWorktrees: async () => [],
      listRequirementSessions: async () => [],
      getLocalSession: async (sessionId) => sessionsById.get(sessionId) ?? null,
      createRequirementSession: async (inp) => {
        createdCount += 1
        return {
          ok: true,
          session: makeMockSession(`created-${createdCount}`, inp.requirementId)
        }
      },
      sendOrQueueToSession: async () => {
        sentCount += 1
        return { ok: true, queued: false }
      },
      transitionStage: async () => ({ ok: true }),
      emitBotEffect: (eff) => {
        if (eff.type === 'session_focused') focusedCount += 1
      }
    }
  })

  try {
    const conn = await mcpServer.start()
    const callBot = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(conn.mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${conn.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      })
      const json = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> }
      }
      return {
        isError: json.result?.isError,
        payload: JSON.parse(json.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
      }
    }

    await mcpServer.withReadOnlyFreeze('req-1', async () => {
      // 1. Cross-requirement bypass attempt: REQ-1 frozen, REQ-2 has NO active bot ledger -> ALL mutating tools FORBIDDEN
      for (const [toolName, args] of [
        ['workbench_create_session', { requirementId: 'req-2', title: 'Hijack REQ-2' }],
        ['workbench_send_to_session', { requirementId: 'req-2', sessionId: 'sess-req2', prompt: 'hijack' }],
        ['workbench_focus_session', { requirementId: 'req-2', sessionId: 'sess-req2' }],
        ['workbench_start_my_stage', { requirementId: 'req-2', stageId: 'st-req-2' }],
        ['workbench_propose_stage_action', { requirementId: 'req-2', stageId: 'st-req-2', command: 'handoff', summary: 'x' }]
      ] as const) {
        const res = await callBot(toolName, args)
        assert.equal(res.isError, true, `${toolName} on idle req-2 MUST be blocked while req-1 is frozen`)
        assert.equal(res.payload.code, 'FORBIDDEN')
      }
      assert.equal(createdCount, 0)
      assert.equal(sentCount, 0)
      assert.equal(focusedCount, 0)

      // 2. Legitimate concurrent @bot turn on REQ-2 opens an active ledger -> REQ-2 mutations succeed!
      const req2LedgerId = mcpServer.beginTurnLedger('req-2')
      try {
        const createOk = await callBot('workbench_create_session', {
          requirementId: 'req-2',
          title: 'Legit REQ-2 Session'
        })
        assert.equal(createOk.isError, undefined, 'Active-ledger concurrent REQ-2 bot turn must be allowed')
        assert.equal(createdCount, 1)

        const sendOk = await callBot('workbench_send_to_session', {
          requirementId: 'req-2',
          sessionId: 'sess-req2',
          prompt: 'legit prompt'
        })
        assert.equal(sendOk.isError, undefined, 'Active-ledger REQ-2 send_to_session must succeed')
        assert.equal(sentCount, 1)

        // 3. Defense-in-depth: passing active-ledger requirementId='req-2' with a sessionId belonging to frozen 'req-1' MUST return FORBIDDEN!
        const crossSend = await callBot('workbench_send_to_session', {
          requirementId: 'req-2',
          sessionId: 'sess-req1',
          prompt: 'sneak into frozen req-1'
        })
        assert.equal(crossSend.isError, true, 'Targeting frozen req-1 session via req-2 must be FORBIDDEN')
        assert.equal(crossSend.payload.code, 'FORBIDDEN')

        const crossFocus = await callBot('workbench_focus_session', {
          requirementId: 'req-2',
          sessionId: 'sess-req1'
        })
        assert.equal(crossFocus.isError, true, 'Focusing frozen req-1 session via req-2 must be FORBIDDEN')
        assert.equal(crossFocus.payload.code, 'FORBIDDEN')
        assert.equal(focusedCount, 0)
      } finally {
        mcpServer.finishTurnLedger(req2LedgerId)
      }
    })
  } finally {
    await mcpServer.stop()
  }
})

test('Fix 3 hardening (#62): Timed-out zero-spawn runForkedTurn has zero unhandled rejections and isolates late notifications/approvals on Codex & Agy', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-fix3-late-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })

  const codexLog = path.join(tmpDir, 'codex-late.jsonl')
  const agyLog = path.join(tmpDir, 'agy-late.jsonl')
  const fakeCodex = path.join(tmpDir, 'fake-codex-late')
  const fakeAgy = path.join(tmpDir, 'fake-agy-late')

  let unhandledRejections = 0
  const onUnhandled = () => {
    unhandledRejections += 1
  }
  process.on('unhandledRejection', onUnhandled)

  let codexAdapter: CodexAppServerAdapter | null = null
  let agyAdapter: AgyAcpAdapter | null = null

  try {
    await writeFile(
      fakeCodex,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const readline = require('node:readline');",
        `const logFile = ${JSON.stringify(codexLog)};`,
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
        'let srvReqId = 7000;',
        'let sawFork = false;',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.id !== undefined && !msg.method) {',
        '    fs.appendFileSync(logFile, JSON.stringify({ clientResponse: msg }) + "\\n");',
        '    return;',
        '  }',
        '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '  if (msg.method === "thread/start") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "parent-codex-thr" } } });',
        '  if (msg.method === "thread/fork") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "forked-codex-thr" } } });',
        '  if (msg.method === "turn/start") {',
        '    const tid = msg.params.threadId;',
        '    if (tid === "forked-codex-thr") {',
        '      // Reject sandboxPolicy once to exercise bounded retry, then hang past fork timeout!',
        '      if (msg.params.sandboxPolicy) {',
        '        return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown field sandboxPolicy" } });',
        '      }',
        '      sawFork = true;',
        '      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t-fork" } } });',
        '      // Intentionally do NOT complete within 80ms timeout.',
        '      return;',
        '    }',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t-parent" } } });',
        '    if (sawFork) {',
        '      // While parent turn #2 is active, blast late notifications & approval request from timed-out forked-codex-thr!',
        '      setTimeout(() => {',
        '        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "forked-codex-thr", itemId: "stale-1", delta: "STALE_FORK_BLEED" } });',
        '        send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId: "forked-codex-thr", tokenUsage: { modelContextWindow: 100000, last: { totalTokens: 99999 } } } });',
        '        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "forked-codex-thr", turn: { id: "t-fork", status: "completed" } } });',
        '        send({ jsonrpc: "2.0", id: ++srvReqId, method: "item/commandExecution/requestApproval", params: { threadId: "forked-codex-thr", itemId: "cmd-stale", command: "echo stale" } });',
        '      }, 15);',
        '      setTimeout(() => {',
        '        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "parent-codex-thr", itemId: "p-2", delta: "CLEAN_PARENT_TEXT" } });',
        '        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "parent-codex-thr", turn: { id: "t-parent", status: "completed" } } });',
        '      }, 55);',
        '    } else {',
        '      setImmediate(() => {',
        '        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "parent-codex-thr", itemId: "p-1", delta: "WARM_OK" } });',
        '        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "parent-codex-thr", turn: { id: "t-parent", status: "completed" } } });',
        '      });',
        '    }',
        '    return;',
        '  }',
        '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '});'
      ].join('\n'),
      'utf8'
    )
    await chmod(fakeCodex, 0o755)

    await writeFile(
      fakeAgy,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const readline = require('node:readline');",
        `const logFile = ${JSON.stringify(agyLog)};`,
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
        'let srvReqId = 6000;',
        'let sawFork = false;',
        'let pendingForkPromptId = null;',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.id !== undefined && !msg.method) {',
        '    fs.appendFileSync(logFile, JSON.stringify({ clientResponse: msg }) + "\\n");',
        '    return;',
        '  }',
        '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: { loadSession: true } } });',
        '  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "parent-agy-sess" } });',
        '  if (msg.method === "session/fork") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "forked-agy-sess" } });',
        '  if (msg.method === "session/cancel") {',
        '    if (pendingForkPromptId !== null) {',
        '      const id = pendingForkPromptId; pendingForkPromptId = null;',
        '      setTimeout(() => send({ jsonrpc: "2.0", id, error: { code: -32000, message: "cancelled" } }), 20);',
        '    }',
        '    return;',
        '  }',
        '  if (msg.method === "session/prompt") {',
        '    const sid = msg.params.sessionId;',
        '    if (sid === "forked-agy-sess") {',
        '      sawFork = true;',
        '      pendingForkPromptId = msg.id;',
        '      return;',
        '    }',
        '    if (sawFork) {',
        '      setTimeout(() => {',
        '        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "forked-agy-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE_AGY_BLEED" } } } });',
        '        send({ jsonrpc: "2.0", id: ++srvReqId, method: "session/request_permission", params: { sessionId: "forked-agy-sess", toolCall: { title: "Late fork edit" }, options: [{ optionId: "allow", kind: "allow_once" }] } });',
        '      }, 15);',
        '      setTimeout(() => {',
        '        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-agy-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CLEAN_AGY_PARENT" } } } });',
        '        send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '      }, 55);',
        '    } else {',
        '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-agy-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "WARM_AGY_OK" } } } });',
        '      send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '    }',
        '    return;',
        '  }',
        '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '});'
      ].join('\n'),
      'utf8'
    )
    await chmod(fakeAgy, 0o755)

    const iso = () => ({
      codexHomeDir: path.join(tmpDir, 'c-home'),
      agyGeminiDir: path.join(tmpDir, 'a-home'),
      agyAppDataDirName: 'a-data'
    })

    // ─── Codex: timeout + late notifications/approval isolation ───
    codexAdapter = new CodexAppServerAdapter(() => DEFAULT_APP_SETTINGS, () => fakeCodex, iso)
    await codexAdapter.sendTurn({
      sessionId: 'codex-late-sess',
      messageId: 'c-1',
      cwd: ws,
      externalThreadId: null,
      permissionMode: 'ask_before_edit',
      modelId: null,
      reasoningEffort: null,
      text: 'warm',
      callbacks: { onExternalThreadId: () => undefined, onEvent: () => undefined }
    })

    const codexTimeoutRes = await codexAdapter.runForkedTurn({
      parentSessionId: 'codex-late-sess',
      cwd: ws,
      prompt: 'fork timeout test',
      timeoutMs: 80
    })
    assert.equal(codexTimeoutRes.ok, false, 'Hanging Codex forked turn must time out cleanly')
    assert.ok(
      /timed out/i.test(codexTimeoutRes.error || ''),
      'Timeout error message must indicate timeout'
    )

    let codexParentText = ''
    let codexUsageEvents = 0
    let codexApprovalEvents = 0
    await codexAdapter.sendTurn({
      sessionId: 'codex-late-sess',
      messageId: 'c-2',
      cwd: ws,
      externalThreadId: 'parent-codex-thr',
      permissionMode: 'ask_before_edit',
      modelId: null,
      reasoningEffort: null,
      text: 'real parent turn after timeout',
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: (ev) => {
          if (ev.type === 'text_delta') codexParentText += ev.delta
          if (ev.type === 'usage_updated') codexUsageEvents += 1
          if (ev.type === 'approval_requested') codexApprovalEvents += 1
        }
      }
    })
    assert.equal(
      codexParentText,
      'CLEAN_PARENT_TEXT',
      'Late Codex fork deltas & turn/completed must NOT bleed into or prematurely finish parent turn'
    )
    assert.equal(codexUsageEvents, 0, 'Late Codex fork usage_updated must be ignored')
    assert.equal(codexApprovalEvents, 0, 'Late Codex fork approval request must NOT emit UI approval_requested')

    const codexClientResps = (await readFile(codexLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { clientResponse?: { result?: { decision?: string } } })
      .filter((r) => r.clientResponse)
    assert.equal(
      codexClientResps[0]?.clientResponse?.result?.decision,
      'decline',
      'Late Codex fork approval request must be auto-declined'
    )

    // ─── Agy: timeout + late notifications/permission isolation ───
    agyAdapter = new AgyAcpAdapter(() => DEFAULT_APP_SETTINGS, () => fakeAgy, iso)
    await agyAdapter.sendTurn({
      sessionId: 'agy-late-sess',
      messageId: 'a-1',
      cwd: ws,
      externalThreadId: null,
      permissionMode: 'ask_before_edit',
      modelId: null,
      reasoningEffort: null,
      text: 'warm',
      callbacks: { onExternalThreadId: () => undefined, onEvent: () => undefined }
    })

    const agyTimeoutRes = await agyAdapter.runForkedTurn({
      parentSessionId: 'agy-late-sess',
      cwd: ws,
      prompt: 'agy fork timeout test',
      timeoutMs: 80
    })
    assert.equal(agyTimeoutRes.ok, false, 'Hanging Agy forked turn must time out cleanly')
    assert.ok(
      /timed out/i.test(agyTimeoutRes.error || ''),
      'Agy timeout error message must indicate timeout'
    )

    let agyParentText = ''
    let agyApprovalEvents = 0
    await agyAdapter.sendTurn({
      sessionId: 'agy-late-sess',
      messageId: 'a-2',
      cwd: ws,
      externalThreadId: 'parent-agy-sess',
      permissionMode: 'ask_before_edit',
      modelId: null,
      reasoningEffort: null,
      text: 'real agy parent turn after timeout',
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: (ev) => {
          if (ev.type === 'text_delta') agyParentText += ev.delta
          if (ev.type === 'approval_requested') agyApprovalEvents += 1
        }
      }
    })
    assert.equal(
      agyParentText,
      'CLEAN_AGY_PARENT',
      'Late Agy fork session/update chunks must NOT bleed into parent turn'
    )
    assert.equal(agyApprovalEvents, 0, 'Late Agy fork permission request must NOT emit UI approval_requested')

    const agyClientResps = (await readFile(agyLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { clientResponse?: { result?: { outcome?: { outcome?: string } } } })
      .filter((r) => r.clientResponse)
    assert.equal(
      agyClientResps[0]?.clientResponse?.result?.outcome?.outcome,
      'cancelled',
      'Late Agy fork permission request must be auto-cancelled'
    )

    // Give macrotask queue a tick to confirm zero unhandled promise rejections
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(unhandledRejections, 0, 'Timed-out forked turns must produce ZERO UnhandledPromiseRejections')
  } finally {
    process.off('unhandledRejection', onUnhandled)
    await codexAdapter?.disposeAll().catch(() => undefined)
    await agyAdapter?.disposeAll().catch(() => undefined)
    await rm(tmpDir, { recursive: true, force: true })
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// Part 1 & Part 2 (#67): Formal-Card-Only AI Triage & Dev Session Workflow Tools
// ═══════════════════════════════════════════════════════════════════════════════

test('Part 1 (#67): Private AI triage strictly allows only formal workflow cards and prunes legacy plain mentions', async () => {
  // 1. Exported set & predicate
  assert.deepEqual(
    Array.from(FORMAL_WORKFLOW_TRIAGE_CARD_KINDS).sort(),
    ['contract_change', 'handoff', 'rework', 'task_dispatch']
  )
  assert.equal(isFormalWorkflowCardKind('task_dispatch'), true)
  assert.equal(isFormalWorkflowCardKind('rework'), true)
  assert.equal(isFormalWorkflowCardKind('contract_change'), true)
  assert.equal(isFormalWorkflowCardKind('handoff'), true)
  assert.equal(isFormalWorkflowCardKind('mention'), false)
  assert.equal(isFormalWorkflowCardKind(undefined), false)
  assert.equal(isFormalWorkflowCardKind('chat'), false)

  // 2. Plain human chat @me from ANOTHER teammate MUST return false
  assert.equal(
    shouldAutoTriageRequirementMessage({
      currentUserId: 'user-me',
      mentionedMe: true,
      isUpdate: false,
      message: {
        id: 'chat-from-bob',
        authorType: 'human',
        authorUserId: 'user-bob',
        messageKind: 'chat',
        content: 'Hey @me can you take a quick look?',
        mentionedUserIds: ['user-me']
      }
    }),
    false,
    'Plain chat @me from another teammate MUST NOT trigger private AI triage'
  )

  // Workflow card with missing/non-formal cardKind MUST return false
  assert.equal(
    shouldAutoTriageRequirementMessage({
      currentUserId: 'user-me',
      mentionedMe: true,
      isUpdate: false,
      message: {
        id: 'card-unknown',
        authorType: 'human',
        authorUserId: 'user-bob',
        messageKind: 'workflow_card',
        content: 'Unknown card',
        mentionedUserIds: ['user-me'],
        cardPayload: { targetUserIds: ['user-me'] }
      }
    }),
    false,
    'workflow_card without a formal cardKind must NOT trigger triage'
  )

  // All 4 formal workflow card kinds PASS gating (handoff skips self-handoff)
  for (const ck of ['task_dispatch', 'rework', 'contract_change'] as const) {
    assert.equal(
      shouldAutoTriageRequirementMessage({
        currentUserId: 'user-me',
        mentionedMe: true,
        isUpdate: false,
        message: {
          id: `card-self-${ck}`,
          authorType: 'human',
          authorUserId: 'user-me',
          messageKind: 'workflow_card',
          content: `Self ${ck}`,
          cardPayload: { cardKind: ck, targetUserIds: ['user-me'] }
        }
      }),
      true,
      `${ck} card must allow triage even when self-authored (solo testing)`
    )
  }
  assert.equal(
    shouldAutoTriageRequirementMessage({
      currentUserId: 'user-me',
      mentionedMe: true,
      isUpdate: false,
      message: {
        id: 'card-handoff-bob',
        authorType: 'human',
        authorUserId: 'user-bob',
        messageKind: 'workflow_card',
        content: 'Handoff to QA',
        cardPayload: { cardKind: 'handoff', targetUserIds: ['user-me'] }
      }
    }),
    true,
    'handoff card from teammate must allow triage'
  )
  assert.equal(
    shouldAutoTriageRequirementMessage({
      currentUserId: 'user-me',
      mentionedMe: true,
      isUpdate: false,
      message: {
        id: 'card-handoff-self',
        authorType: 'human',
        authorUserId: 'user-me',
        messageKind: 'workflow_card',
        content: 'Self handoff',
        cardPayload: { cardKind: 'handoff', targetUserIds: ['user-me'] }
      }
    }),
    true,
    'solo self-handoff card MUST allow triage for closed-loop solo workflows'
  )

  // 3. Manager runtime gating, ingestSyncBacklog filtering, legacy pruning & triggerAnalysis guard
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-part1-triage-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    const now = new Date().toISOString()

    // Seed legacy mention-triage.json with 1 plain 'mention' record + 1 formal 'rework' record
    const storeFile = path.join(spaceManager.getPaths('personal').rootDir, 'mention-triage.json')
    await mkdir(path.dirname(storeFile), { recursive: true })
    await writeFile(
      storeFile,
      JSON.stringify([
        {
          key: 'req-legacy::msg-plain::user-me',
          requirementId: 'req-legacy',
          groupSessionId: 'gs-legacy',
          messageId: 'msg-plain',
          userId: 'user-me',
          cardKind: 'mention',
          status: 'ready',
          summary: 'Old plain mention',
          impactAssessment: '',
          keyPoints: [],
          urgency: 'low',
          suggestedActions: [],
          executedActionIds: [],
          generatedByAgentKind: null,
          generatedByModelId: null,
          error: null,
          createdAt: now,
          updatedAt: now
        },
        {
          key: 'req-legacy::msg-rework::user-me',
          requirementId: 'req-legacy',
          groupSessionId: 'gs-legacy',
          messageId: 'msg-rework',
          userId: 'user-me',
          cardKind: 'rework',
          status: 'ready',
          summary: 'Formal rework card',
          impactAssessment: 'Fix auth check',
          keyPoints: ['Add null check'],
          urgency: 'high',
          suggestedActions: [],
          executedActionIds: [],
          generatedByAgentKind: null,
          generatedByModelId: null,
          error: null,
          createdAt: now,
          updatedAt: now
        }
      ]),
      'utf8'
    )

    let aiCalls = 0
    const mgr = new MentionTriageManager({
      spaceManager,
      getCurrentUserId: () => 'user-me',
      getSettings: () => DEFAULT_APP_SETTINGS,
      listProjects: async () => [],
      listRequirementSessions: async () => [],
      getStageBindings: async () => ({}),
      runFastUtilityTurn: async () => {
        aiCalls += 1
        return {
          ok: true,
          text: JSON.stringify({
            summary: 'AI summary',
            impactAssessment: 'Medium impact',
            keyPoints: ['Point 1'],
            urgency: 'medium',
            suggestedActions: [{ id: 'a1', kind: 'acknowledge_or_ignore', label: 'Ack', description: 'Done', payload: {} }]
          }),
          agentType: 'codex',
          modelId: 'gpt-5-mini',
          reasoningEffort: 'low',
          latencyMs: 5
        }
      },
      emitTriageEvent: () => undefined,
      emitBotEffect: () => undefined
    })

    // Legacy plain mention record must be pruned on load (both in-memory & on disk)
    const legacyList = await mgr.listRecords({ requirementId: 'req-legacy' })
    assert.equal(legacyList.length, 1, 'Legacy plain-mention record must be pruned on load')
    assert.equal(legacyList[0]?.cardKind, 'rework')
    const persistedAfterPrune = JSON.parse(await readFile(storeFile, 'utf8')) as Array<{ cardKind: string }>
    assert.equal(persistedAfterPrune.length, 1, 'Pruned mention-triage.json must remove legacy plain-mention entries')

    // ingestIncomingMessage on plain chat @me from teammate creates 0 records
    await mgr.ingestIncomingMessage({
      requirementId: 'req-chat',
      groupSessionId: 'gs-chat',
      mentionedMe: true,
      isUpdate: false,
      message: {
        id: 'chat-bob-1',
        seq: 1,
        authorType: 'human',
        authorUserId: 'user-bob',
        messageKind: 'chat',
        content: '@me please check staging',
        mentionedUserIds: ['user-me']
      }
    })
    assert.equal((await mgr.listRecords({ requirementId: 'req-chat' })).length, 0)

    // ingestSyncBacklog skips group_mention and creates pending records ONLY for the 4 formal card kinds
    await mgr.ingestSyncBacklog([
      {
        id: 'n-mention',
        teamId: 'team-1',
        recipientUserId: 'user-me',
        requirementId: 'req-sync-mix',
        kind: 'group_mention',
        title: 'Bob mentioned you',
        body: '@me hello',
        payload: { groupSessionId: 'gs-mix', groupMessageId: 'm-mention', groupMessageSeq: 1 },
        actionStatus: 'pending',
        createdAt: now
      },
      {
        id: 'n-dispatch',
        teamId: 'team-1',
        recipientUserId: 'user-me',
        requirementId: 'req-sync-mix',
        kind: 'task_dispatched',
        title: 'Task dispatched',
        body: 'Implement API',
        payload: { groupSessionId: 'gs-mix', groupMessageId: 'm-dispatch', groupMessageSeq: 2 },
        actionStatus: 'pending',
        createdAt: now
      },
      {
        id: 'n-rework',
        teamId: 'team-1',
        recipientUserId: 'user-me',
        requirementId: 'req-sync-mix',
        kind: 'stage_rework',
        title: 'Rework requested',
        body: 'Fix race',
        payload: { groupSessionId: 'gs-mix', groupMessageId: 'm-rework', groupMessageSeq: 3 },
        actionStatus: 'pending',
        createdAt: now
      },
      {
        id: 'n-change',
        teamId: 'team-1',
        recipientUserId: 'user-me',
        requirementId: 'req-sync-mix',
        kind: 'contract_change',
        title: 'Contract change',
        body: 'Added currency field',
        payload: { groupSessionId: 'gs-mix', groupMessageId: 'm-change', groupMessageSeq: 4 },
        actionStatus: 'pending',
        createdAt: now
      },
      {
        id: 'n-handoff',
        teamId: 'team-1',
        recipientUserId: 'user-me',
        requirementId: 'req-sync-mix',
        kind: 'handoff_received',
        title: 'Stage handoff',
        body: 'Ready for QA',
        payload: { groupSessionId: 'gs-mix', groupMessageId: 'm-handoff', groupMessageSeq: 5 },
        actionStatus: 'pending',
        createdAt: now
      }
    ])
    const mixRecords = await mgr.listRecords({ requirementId: 'req-sync-mix' })
    assert.equal(mixRecords.length, 4, 'group_mention must be skipped; all 4 formal card kinds recorded')
    assert.deepEqual(
      mixRecords.map((r) => r.cardKind).sort(),
      ['contract_change', 'handoff', 'rework', 'task_dispatch']
    )

    // Direct IPC triggerAnalysis rejects plain mention without calling AI, succeeds on formal card
    const directReject = await mgr.triggerAnalysis({
      requirementId: 'req-chat',
      groupSessionId: 'gs-chat',
      messageId: 'chat-bob-1',
      cardKind: 'mention',
      messageContent: '@me please check staging',
      interactive: true
    })
    assert.equal(directReject.ok, false)
    assert.ok(
      /formal workflow cards/i.test(directReject.error || ''),
      'Rejection error must explain AI triage is limited to formal workflow cards'
    )
    assert.equal(aiCalls, 0, 'Plain mention must NEVER invoke AI')

    const formalOk = await mgr.triggerAnalysis({
      requirementId: 'req-sync-mix',
      groupSessionId: 'gs-mix',
      messageId: 'm-handoff',
      cardKind: 'handoff',
      messageContent: 'Ready for QA',
      interactive: true
    })
    assert.equal(formalOk.ok, true)
    assert.equal(formalOk.record?.status, 'ready')
    assert.equal(aiCalls, 1)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Part 2 (#67): Requirement Dev Sessions & Bot can execute task dispatch, contract change push, and stage handoff; read_only & freeze block all 3', async () => {
  const now = new Date().toISOString()

  // Static tool catalog & Turn-1 guidance checks
  const toolNames = WORKBENCH_MCP_TOOLS.map((t) => t.name)
  assert.ok(toolNames.includes('workbench_dispatch_stage_tasks'), 'WORKBENCH_MCP_TOOLS must expose workbench_dispatch_stage_tasks')
  assert.ok(toolNames.includes('workbench_push_contract_change'), 'WORKBENCH_MCP_TOOLS must expose workbench_push_contract_change')
  assert.ok(toolNames.includes('workbench_submit_stage_handoff'), 'WORKBENCH_MCP_TOOLS must expose workbench_submit_stage_handoff')

  const guidance = buildStaticSessionStartWorkbenchGuidance()
  assert.ok(guidance.includes('workbench_dispatch_stage_tasks'), 'Static workbench guidance must document workbench_dispatch_stage_tasks')
  assert.ok(guidance.includes('workbench_push_contract_change'), 'Static workbench guidance must document workbench_push_contract_change')
  assert.ok(guidance.includes('workbench_submit_stage_handoff'), 'Static workbench guidance must document workbench_submit_stage_handoff')

  const pointer = buildStaticDevSessionRequirementPointer({
    requirementId: 'req-dev-wf',
    requirementCode: 'REQ-WF',
    requirementTitle: 'Workflow Tools'
  })
  assert.ok(pointer.includes('workbench_dispatch_stage_tasks'), 'Dev session pointer must document workbench_dispatch_stage_tasks')
  assert.ok(pointer.includes('workbench_push_contract_change'), 'Dev session pointer must document workbench_push_contract_change')
  assert.ok(pointer.includes('workbench_submit_stage_handoff'), 'Dev session pointer must document workbench_submit_stage_handoff')

  const dispatchCalls: Array<{ requirementId: string; stageId: string; payload: Record<string, unknown> }> = []
  const handoffCalls: Array<{ requirementId: string; stageId: string; payload: Record<string, unknown> }> = []
  const emittedEffects: RequirementBotEffectEvent[] = []

  const stages = [
    makeStage({ id: 'st-be', requirementId: 'req-dev-wf', name: 'Backend', position: 0, status: 'active' }),
    makeStage({ id: 'st-fe', requirementId: 'req-dev-wf', name: 'Frontend', position: 1, status: 'pending', assigneeUserId: 'user-fe', assigneeDisplayName: 'Bob' }),
    makeStage({ id: 'st-qa', requirementId: 'req-dev-wf', name: 'QA', position: 2, status: 'pending', assigneeUserId: 'user-qa', assigneeDisplayName: 'Carol' })
  ]

  const mcpServer = new WorkbenchMcpServer({
    target: {
      getCurrentUserId: () => 'user-me',
      getDefaultAgentType: () => 'codex',
      fetchRequirementGroupContext: async (requirementId) => ({
        requirement: {
          id: requirementId,
          code: 'REQ-WF',
          title: 'Workflow Tools',
          status: 'in_progress',
          boardStatus: 'in_progress',
          priority: 'high',
          prdContent: 'PRD',
          stages
        },
        groupSession: { id: 'gs-wf', title: 'REQ-WF Group', latestMessageSeq: 5 },
        groupSessionId: 'gs-wf',
        bot: { id: '__tboat_requirement_bot__', handle: 'bot', displayName: 'TBoat 助手' },
        members: [],
        activeCards: [],
        latestMessageSeq: 5,
        hasMore: false,
        messages: []
      }),
      listLocalProjects: async () => [],
      getStageBindings: async () => ({}),
      listWorktrees: async () => [],
      listRequirementSessions: async () => [],
      getLocalSession: async () => null,
      createRequirementSession: async () => ({ ok: false }),
      sendOrQueueToSession: async () => ({ ok: true }),
      transitionStage: async () => ({ ok: true }),
      dispatchStageTasks: async (requirementId, stageId, payload) => {
        dispatchCalls.push({ requirementId, stageId, payload: payload as unknown as Record<string, unknown> })
        return {
          ok: true,
          data: {
            requirement: { id: requirementId } as never,
            handoffs: payload.items.map((it, idx) => ({
              id: `ho-disp-${idx + 1}`,
              requirementId,
              teamId: 'team-1',
              fromStageId: stageId,
              toStageId: it.toStageId,
              version: 1,
              handoffKind: payload.kind ?? 'task_dispatch',
              syncOnly: true,
              markdownContent: it.markdownContent,
              gitRefs: [],
              confirmedByUserId: 'user-me',
              createdAt: now
            })),
            notifications: payload.items.map((it, idx) => ({
              id: `notif-disp-${idx + 1}`,
              teamId: 'team-1',
              recipientUserId: 'user-fe',
              requirementId,
              stageId: it.toStageId,
              kind: 'task_dispatched',
              title: 'Dispatched',
              body: it.markdownContent,
              payload: {},
              actionStatus: 'pending',
              createdAt: now
            })),
            syncMemoryIds: []
          }
        }
      },
      submitStageHandoff: async (requirementId, stageId, payload) => {
        handoffCalls.push({ requirementId, stageId, payload: payload as unknown as Record<string, unknown> })
        const kind = payload.handoffKind ?? 'stage_complete'
        const targetIds =
          kind === 'contract_change'
            ? (payload.toStageIds ?? ['st-fe'])
            : [payload.toStageId ?? 'st-fe']
        return {
          ok: true,
          data: {
            requirement: { id: requirementId } as never,
            handoff: {
              id: `ho-${kind}-${handoffCalls.length}`,
              requirementId,
              teamId: 'team-1',
              fromStageId: stageId,
              toStageId: payload.toStageId ?? targetIds[0] ?? null,
              version: 1,
              handoffKind: kind,
              syncOnly: kind === 'contract_change',
              markdownContent: payload.markdownContent,
              gitRefs: [],
              confirmedByUserId: 'user-me',
              createdAt: now
            },
            notifications: targetIds.map((sid, idx) => ({
              id: `notif-ho-${idx + 1}`,
              teamId: 'team-1',
              recipientUserId: 'user-fe',
              requirementId,
              stageId: sid,
              kind: kind === 'contract_change' ? 'contract_change' : 'handoff_received',
              title: kind,
              body: payload.markdownContent,
              payload: {},
              actionStatus: 'pending',
              createdAt: now
            })),
            syncMemoryId: null
          }
        }
      },
      emitBotEffect: (eff) => emittedEffects.push(eff)
    }
  })

  try {
    const conn = await mcpServer.start()
    const callTool = async (token: string, name: string, args: Record<string, unknown>) => {
      const res = await fetch(conn.mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      })
      assert.equal(res.status, 200)
      const json = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> }
      }
      return {
        isError: json.result?.isError,
        payload: JSON.parse(json.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
      }
    }

    // 1. Prompt Cache parity: tools/list returns identical tool names across bot, dev, read_only
    const listNames = async (tok: string) => {
      const res = await fetch(conn.mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      })
      const json = (await res.json()) as { result?: { tools?: Array<{ name: string }> } }
      return (json.result?.tools ?? []).map((t) => t.name)
    }
    const [botTools, devTools, roTools] = await Promise.all([
      listNames(conn.token),
      listNames(conn.devToken!),
      listNames(conn.readOnlyToken!)
    ])
    assert.deepEqual(roTools, devTools, 'read_only and dev tokens must expose identical static tool schemas')
    assert.deepEqual(
      botTools,
      devTools.filter((name) => name !== 'workbench_upsert_stage_note'),
      'bot token must exclude dev-only workbench_upsert_stage_note'
    )

    // Open a bot ledger to prove dev-scoped calls NEVER pollute the bot turn ledger
    const botLedgerId = mcpServer.beginTurnLedger('req-dev-wf')
    try {
      // 2. Validation errors on devToken
      const badStage = await callTool(conn.devToken!, 'workbench_dispatch_stage_tasks', {
        requirementId: 'req-dev-wf',
        stageId: 'st-be',
        items: [{ toStageId: 'st-nonexistent', markdownContent: 'Do task' }]
      })
      assert.equal(badStage.isError, true)
      assert.equal(badStage.payload.code, 'workbench_not_found')

      const badContent = await callTool(conn.devToken!, 'workbench_dispatch_stage_tasks', {
        requirementId: 'req-dev-wf',
        stageId: 'st-be',
        items: [{ toStageId: 'st-fe', markdownContent: '   ' }]
      })
      assert.equal(badContent.isError, true)
      assert.equal(badContent.payload.code, 'workbench_invalid_args')

      // 3. devToken executes workbench_dispatch_stage_tasks
      const dispRes = await callTool(conn.devToken!, 'workbench_dispatch_stage_tasks', {
        requirementId: 'req-dev-wf',
        stageId: 'st-be',
        kind: 'rework',
        items: [
          { toStageId: 'st-fe', markdownContent: 'Fix form error state' },
          { toStageId: 'st-qa', markdownContent: 'Re-verify checkout edge case' }
        ],
        gitRefs: [
          { branch: 'feat/req-wf', commitSha: 'abc1234', changedFiles: ['src/api.ts'] },
          { branch: '   ', commitSha: 'ignored' }
        ],
        syncToMemory: false
      })
      assert.equal(dispRes.isError, undefined, 'devToken must be allowed to call workbench_dispatch_stage_tasks')
      assert.equal(dispRes.payload.ok, true)
      assert.equal(dispRes.payload.fromStageId, 'st-be')
      assert.equal(dispRes.payload.fromStageName, 'Backend')
      assert.equal(dispRes.payload.kind, 'rework')
      assert.equal(dispRes.payload.handoffsCount, 2)
      assert.deepEqual(dispRes.payload.handoffIds, ['ho-disp-1', 'ho-disp-2'])
      assert.equal(dispRes.payload.notifiedCount, 2)
      assert.deepEqual(dispRes.payload.targetStageNames, ['Frontend', 'QA'])
      assert.equal(dispatchCalls.length, 1)
      assert.deepEqual(dispatchCalls[0]?.payload.gitRefs, [
        { branch: 'feat/req-wf', commitSha: 'abc1234', changedFiles: ['src/api.ts'] }
      ])
      assert.equal(dispatchCalls[0]?.payload.syncToMemory, false)

      // 4. devToken executes workbench_push_contract_change
      const badChangeTarget = await callTool(conn.devToken!, 'workbench_push_contract_change', {
        requirementId: 'req-dev-wf',
        stageId: 'st-be',
        toStageIds: ['st-ghost'],
        markdownContent: 'Schema change'
      })
      assert.equal(badChangeTarget.isError, true)
      assert.equal(badChangeTarget.payload.code, 'workbench_not_found')

      const changeRes = await callTool(conn.devToken!, 'workbench_push_contract_change', {
        requirementId: 'req-dev-wf',
        stageId: 'st-be',
        toStageIds: ['st-fe', 'st-qa'],
        markdownContent: 'Response field `currency` is now required (ISO-4217).',
        gitRefs: [{ branch: 'feat/req-wf', changedFiles: ['packages/protocol/src/pay.ts'] }]
      })
      assert.equal(changeRes.isError, undefined, 'devToken must be allowed to call workbench_push_contract_change')
      assert.equal(changeRes.payload.ok, true)
      assert.equal(changeRes.payload.handoffKind, 'contract_change')
      assert.equal(changeRes.payload.handoffId, 'ho-contract_change-1')
      assert.equal(changeRes.payload.notifiedCount, 2)
      assert.deepEqual(changeRes.payload.targetStageNames, ['Frontend', 'QA'])
      assert.equal(handoffCalls[0]?.payload.handoffKind, 'contract_change')
      assert.deepEqual(handoffCalls[0]?.payload.toStageIds, ['st-fe', 'st-qa'])
      assert.equal(
        handoffCalls[0]?.payload.syncToMemory,
        false,
        'workbench_push_contract_change must default syncToMemory to false'
      )

      // 5. devToken executes workbench_submit_stage_handoff
      const badHandoffTarget = await callTool(conn.devToken!, 'workbench_submit_stage_handoff', {
        requirementId: 'req-dev-wf',
        stageId: 'st-be',
        toStageId: 'st-missing',
        markdownContent: 'Done'
      })
      assert.equal(badHandoffTarget.isError, true)
      assert.equal(badHandoffTarget.payload.code, 'workbench_not_found')

      const hoRes = await callTool(conn.devToken!, 'workbench_submit_stage_handoff', {
        requirementId: 'req-dev-wf',
        stageId: 'st-be',
        toStageId: 'st-fe',
        markdownContent: 'Backend endpoints implemented and unit tested.',
        gitRefs: [{ branch: 'feat/req-wf', commitSha: 'def5678' }]
      })
      assert.equal(hoRes.isError, undefined, 'devToken must be allowed to call workbench_submit_stage_handoff')
      assert.equal(hoRes.payload.ok, true)
      assert.equal(hoRes.payload.fromStageId, 'st-be')
      assert.equal(hoRes.payload.toStageId, 'st-fe')
      assert.equal(hoRes.payload.handoffId, 'ho-stage_complete-2')
      assert.equal(hoRes.payload.handoffKind, 'stage_complete')
      assert.equal(hoRes.payload.notifiedCount, 1)
      assert.equal(handoffCalls[1]?.payload.handoffKind, 'stage_complete')
      assert.equal(handoffCalls[1]?.payload.toStageId, 'st-fe')
      assert.equal(
        handoffCalls[1]?.payload.syncToMemory,
        false,
        'workbench_submit_stage_handoff must default syncToMemory to false'
      )

      assert.deepEqual(
        emittedEffects.map((e) => (e.type === 'requirement_refresh_needed' ? e.reason : e.type)),
        ['mcp_dispatch_stage_tasks', 'mcp_push_contract_change', 'mcp_submit_stage_handoff']
      )
    } finally {
      const ledgerAfterDev = mcpServer.finishTurnLedger(botLedgerId)
      assert.equal(
        ledgerAfterDev.actions.length,
        0,
        'devToken workflow actions MUST NOT write into active Requirement Bot turn ledger'
      )
    }

    // 6. botToken MUST be rejected on direct team-broadcasting tools (must use workbench_propose_stage_action)
    const botLedger2 = mcpServer.beginTurnLedger('req-dev-wf')
    const dispatchCountBeforeBot = dispatchCalls.length
    const handoffCountBeforeBot = handoffCalls.length
    try {
      for (const [toolName, args] of [
        [
          'workbench_dispatch_stage_tasks',
          {
            requirementId: 'req-dev-wf',
            stageId: 'st-be',
            items: [{ toStageId: 'st-fe', markdownContent: 'Bot dispatch' }]
          }
        ],
        [
          'workbench_push_contract_change',
          {
            requirementId: 'req-dev-wf',
            stageId: 'st-be',
            markdownContent: 'Bot contract change'
          }
        ],
        [
          'workbench_submit_stage_handoff',
          {
            requirementId: 'req-dev-wf',
            stageId: 'st-be',
            markdownContent: 'Bot direct handoff'
          }
        ]
      ] as const) {
        const botRes = await callTool(conn.token, toolName, args)
        assert.equal(botRes.isError, true, `botToken MUST NOT directly execute ${toolName}`)
        assert.equal(botRes.payload.code, 'workbench_permission_denied')
        assert.ok(
          String(botRes.payload.error ?? '').includes('workbench_propose_stage_action'),
          `botToken rejection for ${toolName} must guide bot to workbench_propose_stage_action`
        )
      }
      assert.equal(dispatchCalls.length, dispatchCountBeforeBot)
      assert.equal(handoffCalls.length, handoffCountBeforeBot)
    } finally {
      const resLedger = mcpServer.finishTurnLedger(botLedger2)
      assert.equal(resLedger.actions.length, 0, 'Rejected bot direct-broadcast calls must not record ledger actions')
    }

    // 7. readOnlyToken hard-rejects all 3 new tools with workbench_read_only_mode
    for (const [toolName, args] of [
      ['workbench_dispatch_stage_tasks', { requirementId: 'req-dev-wf', stageId: 'st-be', items: [{ toStageId: 'st-fe', markdownContent: 'x' }] }],
      ['workbench_push_contract_change', { requirementId: 'req-dev-wf', stageId: 'st-be', markdownContent: 'x' }],
      ['workbench_submit_stage_handoff', { requirementId: 'req-dev-wf', stageId: 'st-be', markdownContent: 'x' }]
    ] as const) {
      const roRes = await callTool(conn.readOnlyToken!, toolName, args)
      assert.equal(roRes.isError, true, `readOnlyToken MUST reject ${toolName}`)
      assert.equal(roRes.payload.code, 'workbench_read_only_mode')
    }

    // 8. withReadOnlyFreeze hard-rejects all 3 new tools with FORBIDDEN for BOTH devToken and botToken
    await mcpServer.withReadOnlyFreeze('req-dev-wf', async () => {
      for (const tok of [conn.devToken!, conn.token]) {
        for (const [toolName, args] of [
          ['workbench_dispatch_stage_tasks', { requirementId: 'req-dev-wf', stageId: 'st-be', items: [{ toStageId: 'st-fe', markdownContent: 'x' }] }],
          ['workbench_push_contract_change', { requirementId: 'req-dev-wf', stageId: 'st-be', markdownContent: 'x' }],
          ['workbench_submit_stage_handoff', { requirementId: 'req-dev-wf', stageId: 'st-be', markdownContent: 'x' }]
        ] as const) {
          const frzRes = await callTool(tok, toolName, args)
          assert.equal(frzRes.isError, true, `withReadOnlyFreeze MUST reject ${toolName}`)
          assert.equal(frzRes.payload.code, 'FORBIDDEN')
        }
      }
    })
  } finally {
    await mcpServer.stop()
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// Wave 2 (#75): Git Refs Collector, AI Broadcast Confirmation, Multi-Assignee & Parallel Handoff
// ═══════════════════════════════════════════════════════════════════════════════

test('Wave 2 (#75): collectRequirementGitRefs inspects real Git repo (dirty + clean fallback) and auto-attaches in MCP handoffs', async () => {
  const execFileAsync = promisify(execFile)
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-wave2-gitrefs-'))
  const repoDir = path.join(tmpDir, 'repo-api')
  const nonGitDir = path.join(tmpDir, 'plain-dir')
  const now = new Date().toISOString()

  try {
    await mkdir(repoDir, { recursive: true })
    await mkdir(nonGitDir, { recursive: true })

    // Initialize a real local Git repo with 2 commits so HEAD~1..HEAD works
    const git = (args: string[]) => execFileAsync('git', args, { cwd: repoDir })
    await git(['init', '-b', 'feat/req-git-refs'])
    await git(['config', 'user.email', 'dev@tboat.local'])
    await git(['config', 'user.name', 'TBoat Dev'])
    await writeFile(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8')
    await git(['add', '.'])
    await git(['commit', '-m', 'init'])

    await writeFile(path.join(repoDir, 'api.ts'), 'export const v = 1\n', 'utf8')
    await git(['add', '.'])
    await git(['commit', '-m', 'add api'])

    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    const projectStore = new ProjectStore(tmpDir, spaceManager)
    await projectStore.init()
    const proj = await projectStore.create({ name: 'API Repo', folderPath: repoDir })
    const nonGitProj = await projectStore.create({ name: 'Docs Folder', folderPath: nonGitDir })
    const worktreeManager = new WorktreeManager(tmpDir, projectStore, spaceManager)
    await worktreeManager.init()
    await worktreeManager.setStageBinding('st-be', 'req-git', proj.id, { source: 'manual' })

    // 1. Clean working tree -> falls back to git diff --name-only HEAD~1 HEAD
    const cleanRes = await collectRequirementGitRefs({
      requirementId: 'req-git',
      stageId: 'st-be',
      worktreeManager,
      projectStore
    })
    assert.equal(cleanRes.ok, true)
    assert.equal(cleanRes.source, 'stage_binding')
    assert.equal(cleanRes.gitRefs.length, 1)
    assert.equal(cleanRes.gitRefs[0]?.branch, 'feat/req-git-refs')
    assert.ok(
      typeof cleanRes.gitRefs[0]?.commitSha === 'string' && cleanRes.gitRefs[0].commitSha.length >= 7,
      'Must capture commitSha from real Git repo'
    )
    assert.deepEqual(cleanRes.gitRefs[0]?.changedFiles, ['api.ts'])

    // 2. Dirty working tree -> prefers git status --porcelain files
    await writeFile(path.join(repoDir, 'api.ts'), 'export const v = 2\n', 'utf8')
    await writeFile(path.join(repoDir, 'new-helper.ts'), 'export const h = true\n', 'utf8')
    const dirtyRes = await collectRequirementGitRefs({
      requirementId: 'req-git',
      stageId: 'st-be',
      worktreeManager,
      projectStore
    })
    assert.equal(dirtyRes.ok, true)
    assert.equal(dirtyRes.gitRefs.length, 1)
    assert.deepEqual(dirtyRes.gitRefs[0]?.changedFiles.slice().sort(), ['api.ts', 'new-helper.ts'])

    // 3. Non-git directory -> never throws, cleanly returns empty gitRefs
    const nonGitRes = await collectRequirementGitRefs({
      requirementId: 'req-non-git',
      projectId: nonGitProj.id,
      worktreeManager,
      projectStore
    })
    assert.equal(nonGitRes.ok, true)
    assert.deepEqual(nonGitRes.gitRefs, [])

    // 3b. Defect #7 regression: active worktree MUST NOT duplicate base repo (main) for the same projectId
    const wtDir = path.join(tmpDir, 'repo-api-wt')
    await git(['worktree', 'add', '-b', 'feat/wt-only', wtDir, 'HEAD'])
    await writeFile(path.join(wtDir, 'wt-change.ts'), 'export const wt = 1\n', 'utf8')
    const mockWtManager = {
      listWorktrees: async () => [
        {
          requirementId: 'req-git',
          requirementCode: 'REQ-GIT',
          projectId: proj.id,
          projectFolderPath: repoDir,
          worktreePath: wtDir,
          branch: 'feat/wt-only',
          baseBranch: 'feat/req-git-refs',
          isGitWorktree: true,
          created: true,
          copiedFiles: [],
          setupRan: false
        }
      ],
      getStageBindings: () => worktreeManager.getStageBindings()
    }
    const wtDedupRes = await collectRequirementGitRefs({
      requirementId: 'req-git',
      stageId: 'st-be',
      projectId: proj.id,
      worktreeManager: mockWtManager,
      projectStore,
      extraCandidatePaths: [repoDir]
    })
    assert.equal(wtDedupRes.ok, true)
    assert.equal(wtDedupRes.source, 'stage_worktree')
    assert.equal(
      wtDedupRes.gitRefs.length,
      1,
      'Must deduplicate per projectId so base repo is never attached alongside active worktree'
    )
    assert.equal(wtDedupRes.gitRefs[0]?.branch, 'feat/wt-only')
    assert.deepEqual(wtDedupRes.gitRefs[0]?.changedFiles, ['wt-change.ts'])

    // If worktree path is deleted/unreadable, cleanly falls back to base project folder
    const brokenWtRes = await collectRequirementGitRefs({
      requirementId: 'req-git',
      stageId: 'st-be',
      worktreeManager: {
        listWorktrees: async () => [
          {
            requirementId: 'req-git',
            requirementCode: 'REQ-GIT',
            projectId: proj.id,
            projectFolderPath: repoDir,
            worktreePath: path.join(tmpDir, 'missing-wt-dir'),
            branch: 'feat/deleted',
            baseBranch: 'feat/req-git-refs',
            isGitWorktree: true,
            created: true,
            copiedFiles: [],
            setupRan: false
          }
        ],
        getStageBindings: () => worktreeManager.getStageBindings()
      },
      projectStore
    })
    assert.equal(brokenWtRes.ok, true)
    assert.equal(brokenWtRes.source, 'stage_binding')
    assert.equal(brokenWtRes.gitRefs.length, 1)
    assert.equal(brokenWtRes.gitRefs[0]?.branch, 'feat/req-git-refs')

    // 4. WorkbenchMcpServer auto-attaches gitRefs when workbench_submit_stage_handoff omits gitRefs
    const receivedGitRefs: Array<unknown> = []
    const mcpServer = new WorkbenchMcpServer({
      target: {
        getCurrentUserId: () => 'user-me',
        getDefaultAgentType: () => 'codex',
        fetchRequirementGroupContext: async (requirementId) => ({
          requirement: {
            id: requirementId,
            code: 'REQ-GIT',
            title: 'Auto Git Refs',
            status: 'in_progress',
            boardStatus: 'in_progress',
            priority: 'high',
            prdContent: 'PRD',
            stages: [
              makeStage({ id: 'st-be', requirementId, name: 'Backend', position: 0, status: 'active' }),
              makeStage({ id: 'st-fe', requirementId, name: 'Frontend', position: 1, status: 'pending' })
            ]
          },
          groupSession: { id: 'gs-git', title: 'REQ-GIT Group', latestMessageSeq: 1 },
          groupSessionId: 'gs-git',
          bot: { id: '__tboat_requirement_bot__', handle: 'bot', displayName: 'TBoat 助手' },
          members: [],
          activeCards: [],
          latestMessageSeq: 1,
          hasMore: false,
          messages: []
        }),
        listLocalProjects: async () => [],
        getStageBindings: async () => ({}),
        listWorktrees: async () => [],
        listRequirementSessions: async () => [],
        getLocalSession: async () => null,
        createRequirementSession: async () => ({ ok: false }),
        sendOrQueueToSession: async () => ({ ok: true }),
        transitionStage: async () => ({ ok: true }),
        collectGitRefs: (inp) =>
          collectRequirementGitRefs({
            requirementId: inp.requirementId,
            stageId: inp.stageId ?? null,
            projectId: inp.projectId ?? null,
            worktreeManager,
            projectStore
          }),
        submitStageHandoff: async (requirementId, stageId, payload) => {
          receivedGitRefs.push(payload.gitRefs)
          return {
            ok: true,
            data: {
              requirement: { id: requirementId } as never,
              handoff: {
                id: 'ho-auto-git',
                requirementId,
                teamId: 'team-1',
                fromStageId: stageId,
                toStageId: payload.toStageId ?? null,
                version: 1,
                handoffKind: 'stage_complete',
                syncOnly: false,
                markdownContent: payload.markdownContent,
                gitRefs: [],
                confirmedByUserId: 'user-me',
                createdAt: now
              },
              notifications: [],
              syncMemoryId: null
            }
          }
        },
        emitBotEffect: () => undefined
      }
    })
    try {
      const conn = await mcpServer.start()
      const res = await fetch(conn.mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${conn.devToken!}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'workbench_submit_stage_handoff',
            arguments: {
              requirementId: 'req-git',
              stageId: 'st-be',
              toStageId: 'st-fe',
              markdownContent: 'Backend done!'
            }
          }
        })
      })
      const json = (await res.json()) as { result?: { isError?: boolean } }
      assert.equal(json.result?.isError, undefined, 'Handoff with auto-collected gitRefs must succeed')
      assert.equal(receivedGitRefs.length, 1)
      const attached = receivedGitRefs[0] as Array<{ branch: string; commitSha?: string; changedFiles: string[] }>
      assert.equal(attached.length, 1)
      assert.equal(attached[0]?.branch, 'feat/req-git-refs')
      assert.deepEqual(attached[0]?.changedFiles.slice().sort(), ['api.ts', 'new-helper.ts'])
    } finally {
      await mcpServer.stop()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Wave 2 (#75): Dev-session AI broadcast confirmation guardrail (deny / allow_once / allow_always / auto) + multi-assignee & parallel toStageIds', async () => {
  const now = new Date().toISOString()
  let policy: 'confirm' | 'auto' = 'confirm'
  let nextDecision: 'allow_once' | 'allow_always' | 'deny' = 'deny'
  const confirmRequests: Array<{ tool: string; actionKind: string; targetStageNames: string[]; gitRefsCount: number }> = []
  const submittedPayloads: Array<Record<string, unknown>> = []
  let startedCount = 0

  const stages: RequirementStage[] = [
    {
      ...makeStage({
        id: 'st-design',
        requirementId: 'req-w2',
        name: 'Design',
        position: 0,
        status: 'active',
        assigneeUserId: 'user-owner',
        assigneeDisplayName: 'Owner'
      }),
      assigneeUserIds: ['user-owner', 'user-me'],
      assignees: [
        { userId: 'user-owner', displayName: 'Owner' },
        { userId: 'user-me', displayName: 'Me' }
      ],
      blockedReason: null
    },
    {
      ...makeStage({
        id: 'st-be',
        requirementId: 'req-w2',
        name: 'Backend',
        position: 1,
        status: 'pending',
        assigneeUserId: 'user-lead',
        assigneeDisplayName: 'Lead'
      }),
      assigneeUserIds: ['user-lead', 'user-me'],
      assignees: [
        { userId: 'user-lead', displayName: 'Lead' },
        { userId: 'user-me', displayName: 'Me' }
      ],
      blockedReason: null
    },
    {
      ...makeStage({
        id: 'st-fe',
        requirementId: 'req-w2',
        name: 'Frontend',
        position: 2,
        status: 'blocked',
        assigneeUserId: 'user-other',
        assigneeDisplayName: 'Bob'
      }),
      assigneeUserIds: ['user-other'],
      assignees: [{ userId: 'user-other', displayName: 'Bob' }],
      blockedReason: 'Waiting on OpenAPI spec'
    }
  ]

  // Also confirm classifyBotActionSafety respects multi-assignee assigneeUserIds
  const safetyMine = classifyBotActionSafety(
    { type: 'workflow_stage_action', command: 'start', stageId: 'st-be' },
    {
      requirementId: 'req-w2',
      currentUserId: 'user-me',
      requirementSessions: [],
      stages,
      autoCountSoFar: 0
    }
  )
  assert.equal(
    safetyMine.verdict,
    'auto',
    'classifyBotActionSafety must recognize 2nd co-assignee in assigneeUserIds'
  )

  const mcpServer = new WorkbenchMcpServer({
    target: {
      getCurrentUserId: () => 'user-me',
      getDefaultAgentType: () => 'codex',
      fetchRequirementGroupContext: async (requirementId) => {
        if (requirementId !== 'req-w2') return null
        return {
          requirement: {
            id: requirementId,
            code: 'REQ-W2',
            title: 'Wave 2 Parallel & Guardrail',
            status: 'in_progress',
            boardStatus: 'in_progress',
            priority: 'high',
            prdContent: 'PRD',
            canceledAt: null,
            canceledReason: null,
            archivedAt: null,
            stages
          },
          groupSession: { id: 'gs-w2', title: 'REQ-W2 Group', latestMessageSeq: 1 },
          groupSessionId: 'gs-w2',
          bot: { id: '__tboat_requirement_bot__', handle: 'bot', displayName: 'TBoat 助手' },
          members: [],
          activeCards: [],
          latestMessageSeq: 1,
          hasMore: false,
          messages: []
        }
      },
      listLocalProjects: async () => [],
      getStageBindings: async () => ({}),
      listWorktrees: async () => [],
      listRequirementSessions: async () => [],
      getLocalSession: async () => null,
      createRequirementSession: async () => ({ ok: false }),
      sendOrQueueToSession: async () => ({ ok: true }),
      transitionStage: async () => {
        startedCount += 1
        return { ok: true }
      },
      getWorkflowBroadcastPolicy: () => policy,
      requestWorkflowConfirmation: async (req) => {
        confirmRequests.push({
          tool: req.tool,
          actionKind: req.actionKind,
          targetStageNames: req.targetStageNames,
          gitRefsCount: req.gitRefsCount
        })
        if (nextDecision === 'allow_always') {
          policy = 'auto'
        }
        return nextDecision
      },
      submitStageHandoff: async (requirementId, stageId, payload) => {
        submittedPayloads.push(payload as unknown as Record<string, unknown>)
        const ids = payload.toStageIds ?? (payload.toStageId ? [payload.toStageId] : [])
        const handoffs = ids.map((tid, idx) => ({
          id: `ho-par-${idx + 1}`,
          requirementId,
          teamId: 'team-1',
          fromStageId: stageId,
          toStageId: tid,
          version: 1,
          handoffKind: payload.handoffKind ?? 'stage_complete',
          syncOnly: false,
          markdownContent: payload.markdownContent,
          gitRefs: [],
          confirmedByUserId: 'user-me',
          createdAt: now
        }))
        return {
          ok: true,
          data: {
            requirement: { id: requirementId } as never,
            handoff: handoffs[0]!,
            handoffs,
            notifications: [],
            syncMemoryId: null
          }
        }
      },
      emitBotEffect: () => undefined
    }
  })

  try {
    const conn = await mcpServer.start()
    const callTool = async (token: string, name: string, args: Record<string, unknown>) => {
      const res = await fetch(conn.mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      })
      const json = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> }
      }
      return {
        isError: json.result?.isError,
        payload: JSON.parse(json.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
      }
    }

    // 1. workbench_get_requirement_overview includes blockedReason, assigneeUserIds, assignees
    const ov = await callTool(conn.devToken!, 'workbench_get_requirement_overview', {
      requirementId: 'req-w2'
    })
    assert.equal(ov.isError, undefined)
    const ovStages = ov.payload.stages as Array<Record<string, unknown>>
    assert.deepEqual(ovStages[1]?.assigneeUserIds, ['user-lead', 'user-me'])
    assert.equal(ovStages[2]?.blockedReason, 'Waiting on OpenAPI spec')

    // 1b. Batch workbench_get_requirement_overview supports requirementIds[] (deduped + notFound)
    const batchOv = await callTool(conn.devToken!, 'workbench_get_requirement_overview', {
      requirementIds: ['req-w2', 'req-w2', 'req-missing-batch']
    })
    assert.equal(batchOv.isError, undefined)
    assert.equal(batchOv.payload.ok, true)
    assert.equal(batchOv.payload.count, 1)
    assert.equal(((batchOv.payload.items as Array<{ requirement: { id: string } }>)[0]?.requirement.id), 'req-w2')
    assert.deepEqual(batchOv.payload.notFound, ['req-missing-batch'])

    // 2. Multi-assignee workbench_start_my_stage allows 2nd co-assignee ('user-me') and rejects non-assignee
    const startCoAssignee = await callTool(conn.devToken!, 'workbench_start_my_stage', {
      requirementId: 'req-w2',
      stageId: 'st-be'
    })
    assert.equal(startCoAssignee.isError, undefined, 'Co-assignee in assigneeUserIds must be allowed to start stage')
    assert.equal(startedCount, 1)

    const startOther = await callTool(conn.devToken!, 'workbench_start_my_stage', {
      requirementId: 'req-w2',
      stageId: 'st-fe'
    })
    assert.equal(startOther.isError, true, 'Unassigned stage must still be denied')
    assert.equal(startOther.payload.code, 'workbench_permission_denied')

    // 3. policy='confirm' + decision='deny' -> throws workbench_user_denied, 0 server calls
    nextDecision = 'deny'
    const deniedRes = await callTool(conn.devToken!, 'workbench_submit_stage_handoff', {
      requirementId: 'req-w2',
      stageId: 'st-design',
      toStageIds: ['st-be', 'st-fe'],
      markdownContent: 'Design ready for parallel BE + FE dev',
      gitRefs: [{ branch: 'feat/design' }]
    })
    assert.equal(deniedRes.isError, true, 'User denial must block dev-session workflow broadcast')
    assert.equal(deniedRes.payload.code, 'workbench_user_denied')
    assert.equal(submittedPayloads.length, 0)
    assert.equal(confirmRequests.length, 1)
    assert.deepEqual(confirmRequests[0]?.targetStageNames, ['Backend', 'Frontend'])
    assert.equal(confirmRequests[0]?.gitRefsCount, 1)

    // 4. policy='confirm' + decision='allow_once' -> executes parallel handoff once, policy stays 'confirm'
    nextDecision = 'allow_once'
    const onceRes = await callTool(conn.devToken!, 'workbench_submit_stage_handoff', {
      requirementId: 'req-w2',
      stageId: 'st-design',
      toStageIds: ['st-be', 'st-fe'],
      markdownContent: 'Parallel handoff to BE and FE'
    })
    assert.equal(onceRes.isError, undefined, 'allow_once must execute parallel handoff')
    assert.deepEqual(onceRes.payload.toStageIds, ['st-be', 'st-fe'])
    assert.deepEqual(onceRes.payload.handoffIds, ['ho-par-1', 'ho-par-2'])
    assert.deepEqual(submittedPayloads[0]?.toStageIds, ['st-be', 'st-fe'])
    assert.equal(policy, 'confirm')
    assert.equal(confirmRequests.length, 2)

    // 5. policy='confirm' + decision='allow_always' -> upgrades policy to 'auto', next call skips confirmation
    nextDecision = 'allow_always'
    const alwaysRes = await callTool(conn.devToken!, 'workbench_push_contract_change', {
      requirementId: 'req-w2',
      stageId: 'st-design',
      toStageIds: ['st-be'],
      markdownContent: 'Added field X'
    })
    assert.equal(alwaysRes.isError, undefined)
    assert.equal(policy, 'auto')
    assert.equal(confirmRequests.length, 3)

    // Subsequent call with policy='auto' executes directly without confirmation prompt
    const autoRes = await callTool(conn.devToken!, 'workbench_push_contract_change', {
      requirementId: 'req-w2',
      stageId: 'st-design',
      toStageIds: ['st-fe'],
      markdownContent: 'Added field Y'
    })
    assert.equal(autoRes.isError, undefined)
    assert.equal(confirmRequests.length, 3, 'Policy=auto must not prompt for confirmation again')
    assert.equal(submittedPayloads.length, 3)
  } finally {
    await mcpServer.stop()
  }
})

test('generateHandoffSummary: stage-note-first synthesis, QA non-dev stage, warm runForkedTurn without 28k diff dump, and bounded fallback', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-handoff-stage-note-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()

    let agentsEnabled = true
    const capturedSendTurns: Array<{
      externalThreadId: string | null
      text: string
      declineAllApprovals?: boolean
    }> = []
    const capturedForkedTurns: Array<{
      parentSessionId: string
      prompt: string
    }> = []
    let forkThreadCalls = 0
    let runForkedTurnShouldFail = false
    let nextReplyMarkdown =
      '## 阶段交接说明\n\n- 已完成核心接口与验证，详见下方说明。\n- 请下游按约定继续推进。'

    const engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        totalCount: 0,
        activeCount: 0,
        mandatoryCount: 0,
        disabledCount: 0,
        lastSyncAt: null,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => ({
        ...DEFAULT_APP_SETTINGS,
        enabledAgents: {
          codex: agentsEnabled,
          antigravity: agentsEnabled
        }
      }),
      getMainWindow: () => null,
      emitEvent: () => undefined
    })

    const mockCodex: AgentAdapter = {
      ...makeMockAdapter('codex', async (params) => {
        capturedSendTurns.push({
          externalThreadId: params.externalThreadId,
          text: params.text,
          declineAllApprovals: params.declineAllApprovals
        })
        params.callbacks.onExternalThreadId(params.externalThreadId ?? 'ext-cold-1')
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          delta: nextReplyMarkdown
        })
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          durationMs: 10
        })
      }),
      async runForkedTurn(params) {
        capturedForkedTurns.push({
          parentSessionId: params.parentSessionId,
          prompt: params.prompt
        })
        if (runForkedTurnShouldFail) {
          return { ok: false, text: '', error: 'Parent runtime not warm' }
        }
        return { ok: true, text: nextReplyMarkdown, forkedThreadId: 'fork-live-1' }
      },
      async forkThread() {
        forkThreadCalls += 1
        return 'fork-legacy-1'
      }
    }

    engine.registerAdapter(mockCodex)
    await engine.init()

    // Create a stage session with messages both BEFORE and AFTER stageNote.updatedAt
    const devSession = await engine.createSession({
      title: 'Backend API Tab',
      agentType: 'codex',
      requirementId: 'req-sn-1',
      requirementCode: 'REQ-SN-1',
      requirementTitle: 'Coupon Redemption API',
      requirementStageId: 'stage-be'
    })
    // Seed session history & warm externalThreadId via internal state through sendMessage-free direct mutation
    const loadedSession = await engine.getSession(devSession.id)
    assert.ok(loadedSession)
    const internalSessions = (engine as unknown as { sessions: Map<string, typeof loadedSession> }).sessions
    const liveDevSession = internalSessions.get(devSession.id)!
    liveDevSession.externalThreadId = 'ext-warm-dev-1'
    liveDevSession.worktreeBranch = 'tboat/req-sn-1'
    liveDevSession.messages = [
      {
        id: 'm-old-1',
        role: 'user',
        blocks: [{ id: 'b1', type: 'text', text: 'OLD_TURN_BEFORE_NOTE_SENTINEL implement coupon API' }],
        status: 'done',
        createdAt: '2026-10-01T10:00:00.000Z'
      },
      {
        id: 'm-old-2',
        role: 'assistant',
        blocks: [{ id: 'b2', type: 'text', text: 'OLD_REPLY_BEFORE_NOTE_SENTINEL done' }],
        status: 'done',
        createdAt: '2026-10-01T10:05:00.000Z'
      },
      {
        id: 'm-new-1',
        role: 'assistant',
        blocks: [{ id: 'b3', type: 'text', text: 'POST_NOTE_INCREMENTAL_UPDATE added idempotency key check' }],
        status: 'done',
        createdAt: '2026-10-01T10:20:00.000Z'
      }
    ]

    const stageNote: StageNoteSnapshot = {
      requirementId: 'req-sn-1',
      stageId: 'stage-be',
      requirementCode: 'REQ-SN-1',
      stageName: '后端开发',
      filePath: '/tmp/notes/req-sn-1/stage-be.md',
      markdown: '## 阶段进展与结论\n\n已完成 `POST /api/coupons/redeem` 幂等核销接口。\n\n## 接口与数据结构\n\n- 请求字段：`couponCode`, `orderId`, `idempotencyKey`',
      sections: [
        {
          key: 'summary',
          title: '阶段进展与结论',
          content: '已完成 `POST /api/coupons/redeem` 幂等核销接口。',
          updatedAt: '2026-10-01T10:15:00.000Z'
        }
      ],
      revision: 3,
      updatedAt: '2026-10-01T10:15:00.000Z',
      updatedBy: 'agent'
    }

    const hugeRawDiffText = `diff --git a/src/coupon.ts b/src/coupon.ts\n${'+HUGE_RAW_DIFF_SENTINEL_LINE_0123456789\n'.repeat(800)}`
    assert.ok(hugeRawDiffText.length > 28_000)
    const bigDiff: WorktreeDiffResult = {
      ok: true,
      worktreePath: '/tmp/wt-req-sn-1',
      branch: 'tboat/req-sn-1',
      baseBranch: 'main',
      commitSha: 'a1b2c3d',
      changedFiles: ['src/coupon.ts', 'src/coupon.test.ts'],
      diffText: hugeRawDiffText,
      statsSummary: ' src/coupon.ts | 45 ++++\n 1 file changed, 45 insertions(+)',
      truncated: false,
      recentCommits: ['a1b2c3d feat(coupon): add redeem endpoint'],
      filteredNoiseCount: 2
    }

    // 1. Warm session Path A prefers zero-spawn runForkedTurn, uses stageNote, and NEVER dumps 28k raw diffText
    const warmRes = await engine.generateHandoffSummary(
      {
        requirementId: 'req-sn-1',
        requirementCode: 'REQ-SN-1',
        requirementTitle: 'Coupon Redemption API',
        fromStageId: 'stage-be',
        fromStageName: '后端开发',
        toStageName: '前端开发',
        handoffPromptHint: '请列出接口路径、错误码与联调账号说明',
        sessionIds: [devSession.id],
        activeSessionId: devSession.id,
        preferredAgentType: 'codex'
      },
      bigDiff,
      stageNote
    )

    assert.equal(warmRes.ok, true)
    assert.equal(warmRes.usedWarmSession, true)
    assert.equal(warmRes.usedStageNote, true)
    assert.equal(warmRes.stageNoteUpdatedAt, '2026-10-01T10:15:00.000Z')
    assert.equal(warmRes.diffIncluded, true)
    assert.equal(warmRes.stageRole, 'code')
    assert.equal(capturedForkedTurns.length, 1, 'Must prefer zero-spawn adapter.runForkedTurn when warm')
    assert.equal(forkThreadCalls, 0, 'Must not call legacy forkThread when runForkedTurn succeeds')
    assert.equal(capturedSendTurns.length, 0)
    assert.ok(capturedForkedTurns[0]!.prompt.includes('POST /api/coupons/redeem'))
    assert.ok(capturedForkedTurns[0]!.prompt.includes('请列出接口路径、错误码与联调账号说明'))
    assert.ok(capturedForkedTurns[0]!.prompt.includes('a1b2c3d feat(coupon): add redeem endpoint'))
    assert.ok(
      !capturedForkedTurns[0]!.prompt.includes('HUGE_RAW_DIFF_SENTINEL_LINE'),
      'Warm session path must NEVER dump raw 28k diffText'
    )

    // 2. Cold Path B with stageNote: cross-checks local working memory against post-note updates,
    //    concise corroborating session context, AND bounded real git diff (still strictly capped well below 28k)
    capturedForkedTurns.length = 0
    capturedSendTurns.length = 0
    liveDevSession.externalThreadId = null // force cold Path B
    const coldNoteRes = await engine.generateHandoffSummary(
      {
        requirementId: 'req-sn-1',
        requirementCode: 'REQ-SN-1',
        requirementTitle: 'Coupon Redemption API',
        fromStageId: 'stage-be',
        fromStageName: '后端开发',
        toStageName: '前端开发',
        sessionIds: [devSession.id],
        preferredAgentType: 'codex'
      },
      bigDiff,
      stageNote
    )
    assert.equal(coldNoteRes.ok, true)
    assert.equal(coldNoteRes.usedWarmSession, false)
    assert.equal(coldNoteRes.usedStageNote, true)
    assert.equal(capturedSendTurns.length, 1)
    assert.equal(capturedSendTurns[0]!.declineAllApprovals, true)
    assert.ok(capturedSendTurns[0]!.text.includes('POST /api/coupons/redeem'))
    assert.ok(capturedSendTurns[0]!.text.includes('POST_NOTE_INCREMENTAL_UPDATE'))
    assert.ok(
      capturedSendTurns[0]!.text.includes('OLD_TURN_BEFORE_NOTE_SENTINEL'),
      'Cold path must retain concise corroborating recent session context alongside working memory'
    )
    assert.ok(
      capturedSendTurns[0]!.text.includes('HUGE_RAW_DIFF_SENTINEL_LINE'),
      'Cold path must NOT starve real worktree git diff merely because a fresh stage note exists'
    )
    assert.ok(
      capturedSendTurns[0]!.text.length < 22_000,
      `Cold path with stage note + bounded diff must stay tightly capped (got ${capturedSendTurns[0]!.text.length} chars)`
    )

    // 3. Agent disabled + stageNote -> deterministic fallback returns stageNote.markdown directly (0 tokens)
    agentsEnabled = false
    const disabledNoteFallback = await engine.generateHandoffSummary(
      {
        requirementId: 'req-sn-1',
        requirementCode: 'REQ-SN-1',
        requirementTitle: 'Coupon Redemption API',
        fromStageId: 'stage-be',
        fromStageName: '后端开发',
        toStageName: '前端开发',
        sessionIds: [devSession.id],
        preferredAgentType: 'codex'
      },
      bigDiff,
      stageNote
    )
    assert.equal(disabledNoteFallback.ok, true)
    assert.equal(disabledNoteFallback.fallbackUsed, true)
    assert.equal(disabledNoteFallback.usedStageNote, true)
    assert.equal(disabledNoteFallback.stageNoteUpdatedAt, '2026-10-01T10:15:00.000Z')
    assert.equal(disabledNoteFallback.diffIncluded, true)
    assert.ok(disabledNoteFallback.markdown.startsWith(stageNote.markdown))
    assert.ok(disabledNoteFallback.markdown.includes('tboat/req-sn-1'))

    // 4. Non-dev QA stage (`联调测试`, worktreeDiff = null): QA-focused prompt + fallback, stageRole='qa', diffIncluded=false
    agentsEnabled = true
    capturedSendTurns.length = 0
    const qaSession = await engine.createSession({
      title: 'QA Verification Tab',
      agentType: 'codex',
      requirementId: 'req-sn-1',
      requirementCode: 'REQ-SN-1',
      requirementTitle: 'Coupon Redemption API',
      requirementStageId: 'stage-qa'
    })
    const liveQaSession = internalSessions.get(qaSession.id)!
    liveQaSession.messages = [
      {
        id: 'm-qa-1',
        role: 'assistant',
        blocks: [{ id: 'b-qa-1', type: 'text', text: '全部 18 条核心验收用例通过，P1 缺陷已回归验证关闭。' }],
        status: 'done',
        createdAt: '2026-10-01T12:00:00.000Z'
      }
    ]

    const qaRes = await engine.generateHandoffSummary(
      {
        requirementId: 'req-sn-1',
        requirementCode: 'REQ-SN-1',
        requirementTitle: 'Coupon Redemption API',
        fromStageId: 'stage-qa',
        fromStageName: '联调测试',
        toStageName: '上线发布',
        handoffPromptHint: '请汇总测试覆盖矩阵、Bug闭环状态与可发布结论',
        stageDispatchesSummary: '- [已闭环] #BUG-101 并发核销重复扣减（已派单后端修复并回归通过）',
        sessionIds: [qaSession.id],
        preferredAgentType: 'codex'
      },
      null,
      null
    )
    assert.equal(qaRes.ok, true)
    assert.equal(qaRes.stageRole, 'qa')
    assert.equal(qaRes.diffIncluded, false)
    assert.equal(qaRes.usedStageNote, false)
    assert.equal(capturedSendTurns.length, 1)
    assert.ok(capturedSendTurns[0]!.text.includes('请汇总测试覆盖矩阵、Bug闭环状态与可发布结论'))
    assert.ok(capturedSendTurns[0]!.text.includes('#BUG-101 并发核销重复扣减'))
    assert.ok(capturedSendTurns[0]!.text.includes('QA / Verification Stage Handoff Report'))
    assert.ok(!capturedSendTurns[0]!.text.includes('Current Worktree Diff'))

    // QA deterministic fallback (agent disabled) must also be QA-focused without API/Mock boilerplate
    agentsEnabled = false
    const qaFallback = await engine.generateHandoffSummary(
      {
        requirementId: 'req-sn-1',
        requirementCode: 'REQ-SN-1',
        requirementTitle: 'Coupon Redemption API',
        fromStageId: 'stage-qa',
        fromStageName: '联调测试',
        toStageName: '上线发布',
        stageDispatchesSummary: '- [已闭环] #BUG-101 并发核销重复扣减',
        sessionIds: [qaSession.id],
        preferredAgentType: 'codex'
      },
      null,
      null
    )
    assert.equal(qaFallback.fallbackUsed, true)
    assert.equal(qaFallback.stageRole, 'qa')
    assert.equal(qaFallback.diffIncluded, false)
    assert.ok(qaFallback.markdown.includes('测试验收与交接报告'))
    assert.ok(qaFallback.markdown.includes('缺陷派单与返工闭环状态'))
    assert.ok(qaFallback.markdown.includes('#BUG-101 并发核销重复扣减'))
    assert.ok(!qaFallback.markdown.includes('接口 / Mock / 字段变更摘要'))

    // 5. Cold Path B without stageNote caps raw diffText tightly at 8,000 chars (not 28,000)
    agentsEnabled = true
    capturedSendTurns.length = 0
    await engine.generateHandoffSummary(
      {
        requirementId: 'req-sn-1',
        requirementCode: 'REQ-SN-1',
        requirementTitle: 'Coupon Redemption API',
        fromStageId: 'stage-be',
        fromStageName: '后端开发',
        toStageName: '前端开发',
        sessionIds: [devSession.id],
        preferredAgentType: 'codex'
      },
      bigDiff,
      null
    )
    assert.equal(capturedSendTurns.length, 1)
    assert.ok(
      capturedSendTurns[0]!.text.length < 15_000,
      `Cold fallback prompt must stay bounded well under 28k (got ${capturedSendTurns[0]!.text.length} chars)`
    )

    // 6. Warm session fallback: when runForkedTurn fails, falls back to forkThread + sendTurn (still no raw diff dump)
    liveDevSession.externalThreadId = 'ext-warm-dev-1'
    runForkedTurnShouldFail = true
    capturedForkedTurns.length = 0
    capturedSendTurns.length = 0
    forkThreadCalls = 0
    const forkFallbackRes = await engine.generateHandoffSummary(
      {
        requirementId: 'req-sn-1',
        requirementCode: 'REQ-SN-1',
        requirementTitle: 'Coupon Redemption API',
        fromStageId: 'stage-be',
        fromStageName: '后端开发',
        toStageName: '前端开发',
        sessionIds: [devSession.id],
        activeSessionId: devSession.id,
        preferredAgentType: 'codex'
      },
      bigDiff,
      stageNote
    )
    assert.equal(forkFallbackRes.usedWarmSession, true)
    assert.equal(capturedForkedTurns.length, 1)
    assert.equal(forkThreadCalls, 1)
    assert.equal(capturedSendTurns.length, 1)
    assert.equal(capturedSendTurns[0]!.externalThreadId, 'fork-legacy-1')
    assert.ok(!capturedSendTurns[0]!.text.includes('HUGE_RAW_DIFF_SENTINEL_LINE'))
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('compactStageNote generates role-adaptive Markdown in 1 turn (no regex loop) and generateHandoffSummary enforces portability & preserves stale diff', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-compact-stale-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()

    const capturedTurns: Array<{ text: string; systemContext?: string }> = []
    const scriptedReplies: string[] = [
      // 1. compactStageNote for Dev stage (wrapped in markdown fence to verify stripping)
      [
        '```markdown',
        '## 当前方案与决策',
        '',
        '- **锁态存储**：新建 `coupert_tracking.store_rule_lock_log`，不改原表结构；按 `rule_id` 取最大 `id` 判定当前锁态。',
        '',
        '## 验证与待办',
        '',
        '- **待办**：先在生产执行建表 DDL，再完成双仓发布与线上验收。',
        '```'
      ].join('\n'),
      // 2. compactStageNote for PM stage (role-adaptive non-dev headings)
      [
        '## 核心结论',
        '',
        '- **范围冻结**：一期仅支持后台单规则锁态配置，沿用 V3 白名单。',
        '',
        '## 范围与验收口径',
        '',
        '- 锁定态规则保存和开关均需拦截无权限账号。'
      ].join('\n'),
      // 3. Stale handoff summary response
      '## 后端开发 → 前端开发 交接说明\n\n- 已按最新独立锁表方案完成实现并通过验证。'
    ]

    const engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        totalCount: 0,
        activeCount: 0,
        mandatoryCount: 0,
        disabledCount: 0,
        lastSyncAt: null,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => ({
        ...DEFAULT_APP_SETTINGS,
        enabledAgents: { codex: true, antigravity: true }
      }),
      getMainWindow: () => null,
      emitEvent: () => undefined
    })

    engine.registerAdapter(
      makeMockAdapter('codex', async (params) => {
        capturedTurns.push({ text: params.text, systemContext: params.systemContext })
        const reply = scriptedReplies.shift() ?? ''
        params.callbacks.onExternalThreadId(params.externalThreadId ?? 'ext-utility-1')
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          delta: reply
        })
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          durationMs: 5
        })
      })
    )
    await engine.init()

    const devSession = await engine.createSession({
      title: 'REQ-3 Backend Dev',
      agentType: 'codex',
      requirementId: 'req-3',
      requirementCode: 'REQ-3',
      requirementTitle: 'V2 Rule Lock Permission',
      requirementStageId: 'stage-be'
    })
    const internalSessions = (engine as unknown as { sessions: Map<string, LocalSession> }).sessions
    const liveSession = internalSessions.get(devSession.id)!
    liveSession.messages = [
      {
        id: 'm-1',
        role: 'user',
        blocks: [{ id: 'b-1', type: 'text', text: '改成独立表 store_rule_lock_log' }],
        status: 'done',
        createdAt: '2026-12-16T08:00:00.000Z'
      },
      {
        id: 'm-2',
        role: 'assistant',
        blocks: [
          { id: 'b-2', type: 'text', text: 'POST_NOTE_SCHEMA_PIVOT 已更新为独立锁表设计并修改后端文件' },
          { id: 'b-3', type: 'file_change', path: 'src/store_rule_lock.go', action: 'modify' }
        ],
        status: 'done',
        createdAt: '2026-12-16T08:30:00.000Z'
      }
    ]

    const staleNote: StageNoteSnapshot = {
      requirementId: 'req-3',
      stageId: 'stage-be',
      requirementCode: 'REQ-3',
      stageName: '后端开发',
      filePath: '/tmp/notes/req-3/stage-be.md',
      markdown:
        '## 范围与提单核验\n\n11:24:27 标记失败，14:36:52 重提 REQ-3019，每 15 分钟检查。\n\n## 测试与验证\n\n旧版加列测试记录。',
      sections: [
        {
          key: 'summary',
          title: '范围与提单核验',
          content: '11:24:27 标记失败，14:36:52 重提 REQ-3019，每 15 分钟检查。',
          updatedAt: '2026-12-16T07:00:00.000Z'
        },
        {
          key: 'verification',
          title: '测试与验证',
          content: '旧版加列测试记录。',
          updatedAt: '2026-12-16T07:00:00.000Z'
        }
      ],
      revision: 8,
      updatedAt: '2026-12-16T07:00:00.000Z',
      updatedBy: 'agent'
    }

    // 1. compactStageNote produces crisp role-adaptive Markdown in 1 turn with portability & current-state prompt rules
    const compactedDev = await engine.compactStageNote({
      requirementId: 'req-3',
      requirementCode: 'REQ-3',
      requirementTitle: 'V2 Rule Lock Permission',
      stageId: 'stage-be',
      stageName: '后端开发',
      existingNote: staleNote,
      sessionIds: [devSession.id],
      preferredAgentType: 'codex'
    })
    assert.equal(compactedDev.ok, true, `Expected compaction success, got: ${compactedDev.error}`)
    assert.equal(capturedTurns.length, 1, 'Role-adaptive Markdown compaction runs in a single clean turn')
    assert.ok(capturedTurns[0]!.systemContext?.includes('/Users/...'))
    assert.ok(capturedTurns[0]!.systemContext?.includes('scratch'))
    assert.ok(capturedTurns[0]!.systemContext?.includes('8000'))
    assert.ok(compactedDev.markdown?.startsWith('## 当前方案与决策'))
    assert.ok(!compactedDev.markdown?.includes('```'))
    assert.ok(compactedDev.markdown?.includes('store_rule_lock_log'))

    // 2. compactStageNote adapts headings for non-dev roles (PM stage)
    const compactedPm = await engine.compactStageNote({
      requirementId: 'req-3',
      requirementCode: 'REQ-3',
      requirementTitle: 'V2 Rule Lock Permission',
      stageId: 'stage-pm',
      stageName: '产品需求评审',
      existingNote: { ...staleNote, stageId: 'stage-pm', stageName: '产品需求评审' },
      preferredAgentType: 'codex'
    })
    assert.equal(compactedPm.ok, true)
    assert.ok(capturedTurns[1]!.systemContext?.includes('核心结论'))
    assert.ok(compactedPm.markdown?.includes('## 核心结论'))
    assert.ok(compactedPm.markdown?.includes('## 范围与验收口径'))

    // 3. Stale stage note in generateHandoffSummary sets stageNoteStale=true, enforces cross-machine portability in prompt,
    //    and preserves bounded git diff & tab summaries
    capturedTurns.length = 0
    const diff: WorktreeDiffResult = {
      ok: true,
      worktreePath: '/tmp/wt-req-3',
      branch: 'tboat/req-3',
      baseBranch: 'release',
      commitSha: 'deadbeef',
      changedFiles: ['src/store_rule_lock.go'],
      diffText: 'diff --git a/src/store_rule_lock.go b/src/store_rule_lock.go\n+STALE_HANDOFF_DIFF_SENTINEL',
      statsSummary: ' src/store_rule_lock.go | 42 ++++\n 1 file changed, 42 insertions(+)',
      truncated: false,
      recentCommits: ['deadbeef feat: separate store_rule_lock_log table']
    }
    const handoffRes = await engine.generateHandoffSummary(
      {
        requirementId: 'req-3',
        requirementCode: 'REQ-3',
        requirementTitle: 'V2 Rule Lock Permission',
        fromStageId: 'stage-be',
        fromStageName: '后端开发',
        toStageName: '前端开发',
        sessionIds: [devSession.id],
        preferredAgentType: 'codex'
      },
      diff,
      staleNote
    )
    assert.equal(handoffRes.ok, true)
    assert.equal(handoffRes.usedStageNote, true)
    assert.equal(handoffRes.stageNoteStale, true)
    assert.equal(capturedTurns.length, 1)
    assert.ok(capturedTurns[0]!.text.includes('/Users/...'))
    assert.ok(capturedTurns[0]!.text.includes('scratch'))
    assert.ok(
      capturedTurns[0]!.text.includes('STALE_HANDOFF_DIFF_SENTINEL'),
      'Stale stage note must NOT suppress bounded git diff on cold handoff generation'
    )
    assert.ok(
      capturedTurns[0]!.text.includes('POST_NOTE_SCHEMA_PIVOT'),
      'Stale stage note must include full stage tab summaries'
    )
    assert.ok(capturedTurns[0]!.text.includes('Stale Reference'))
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})
