import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { AGENT_KINDS } from '@tboat/protocol'
import {
  AcpAgentAdapter,
  AgyAcpAdapter,
  extractAgyMcpToolIdentity,
  isSafeAutoApproveSubagentMcpToolCall
} from '../src/main/agents/agy-adapter.js'
import { CodexAppServerAdapter } from '../src/main/agents/codex-adapter.js'
import { LocalAgentEngine } from '../src/main/agents/engine.js'
import {
  buildSharedWorkspaceCoordinationHint,
  buildStaticSessionStartSubagentChildGuidance,
  buildStaticSessionStartSubagentToolsGuidance,
  SUBAGENT_CHILD_GUIDANCE_TAG,
  SUBAGENT_MCP_TOOL_NAMES,
  SUBAGENT_QUESTION_TAG,
  SUBAGENT_SETTLEMENT_TAG,
  SUBAGENT_TOOLS_GUIDANCE_TAG,
  SubagentMcpServer
} from '../src/main/agents/subagent-mcp-server.js'
import type {
  AgentAdapter,
  AgentSendTurnParams,
  SubagentMcpConfig
} from '../src/main/agents/types.js'
import type { LocalKnowledgeMcpConfig } from '../src/main/knowledge/local-mcp-router.js'
import { DEFAULT_APP_SETTINGS } from '../src/main/settings/store.js'
import { SpaceManager } from '../src/main/spaces/manager.js'
import { PersonalWorktrees } from '../src/main/worktrees/personal.js'
import {
  classifyCodexTboatElicitation,
  isSafeAutoApproveTboatKnowledgeToolCall,
  isSafeNormalTurnCodexMcpToolCall
} from '../src/shared/knowledge-extraction.js'
import {
  messageHasBlockingPrompt,
  messageHasPendingPrompt,
  sessionMessageSummary
} from '../src/shared/turn-blocks.js'
import type {
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentModelCatalog,
  AgentStreamEvent,
  AiProviderStatus,
  AppSettings,
  ApprovalDecision,
  ApprovalOption,
  LocalMessage,
  LocalMessageBlock,
  LocalSession,
  Project,
  RespondAskQuestionInput,
  SendMessageInput,
  TboatSyncedSkillsSummary
} from '../src/shared/types.js'

const DEFAULT_APPROVAL_OPTIONS: ApprovalOption[] = [
  { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
  { optionId: 'deny', label: 'Deny', kind: 'reject_once' }
]

const EMPTY_SYNCED_SKILLS: TboatSyncedSkillsSummary = {
  primarySkillsDir: '',
  totalCount: 0,
  activeCount: 0,
  mandatoryCount: 0,
  disabledCount: 0,
  skills: [],
  lastSyncAt: null
}

function makeProviderStatus(id: AgentKind, name: string): AiProviderStatus {
  return {
    id,
    name,
    vendor: name,
    description: `${name} test provider`,
    binaryName: id,
    docsUrl: 'https://example.com',
    enabled: true,
    installed: true,
    version: '1.0.0',
    binaryPath: `/usr/local/bin/${id}`,
    binaryOverride: null,
    authStatus: 'authenticated',
    authDetail: null,
    installCommand: '',
    installOptions: [],
    loginCommand: '',
    logoutCommand: null,
    loginHint: '',
    checkedAt: new Date().toISOString()
  }
}

const execFileAsync = promisify(execFile)

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4000,
  label = 'condition'
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for ${label}`)
}

async function pathExists(targetPath: string): Promise<boolean> {
  return access(targetPath).then(() => true, () => false)
}

async function initTempGitRepo(repoDir: string): Promise<void> {
  await mkdir(repoDir, { recursive: true })
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir })
  await execFileAsync('git', ['config', 'user.email', 'test@tboat.dev'], { cwd: repoDir })
  await execFileAsync('git', ['config', 'user.name', 'TBoat Test'], { cwd: repoDir })
  await writeFile(path.join(repoDir, 'README.md'), '# Subagent Test Repo\n', 'utf8')
  await writeFile(path.join(repoDir, 'app.ts'), 'export const value = 1\n', 'utf8')
  await execFileAsync('git', ['add', '-A'], { cwd: repoDir })
  await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir })
}

function createCatalog(
  kind: AgentKind,
  models: AgentModelCatalog['models'] = [],
  authStatus?: AgentModelCatalog['authStatus']
): AgentModelCatalog {
  return {
    agentType: kind,
    models,
    defaultModelId: models[0]?.id ?? null,
    ...(authStatus ? { authStatus } : {}),
    fetchedAt: new Date().toISOString()
  }
}

function createCapabilities(kind: AgentKind): AgentCapabilitiesSnapshot {
  return {
    agentType: kind,
    commands: [],
    skills: [],
    plugins: [],
    apps: [],
    mcpServers: [],
    fetchedAt: new Date().toISOString()
  }
}

interface McpToolCallResult {
  httpStatus: number
  headers: Headers
  rpc: {
    jsonrpc: '2.0'
    id: string | number | null
    result?: {
      isError?: boolean
      content?: Array<{ type: string; text: string }>
      tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>
      [key: string]: unknown
    }
    error?: { code: number; message: string }
  }
  data?: Record<string, unknown>
}

async function callMcpRpc(
  mcpUrl: string,
  token: string,
  method: string,
  params?: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): Promise<McpToolCallResult> {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(extraHeaders ?? {})
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `req-${Math.random().toString(36).slice(2, 10)}`,
      method,
      ...(params !== undefined ? { params } : {})
    })
  })
  const rpc = (await res.json()) as McpToolCallResult['rpc']
  let data: Record<string, unknown> | undefined
  const firstText = rpc.result?.content?.[0]?.text
  if (typeof firstText === 'string') {
    try {
      data = JSON.parse(firstText) as Record<string, unknown>
    } catch {
      // Leave raw
    }
  }
  return { httpStatus: res.status, headers: res.headers, rpc, data }
}

async function callSubagentTool(
  mcpUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const out = await callMcpRpc(mcpUrl, token, 'tools/call', { name, arguments: args })
  assert.equal(out.httpStatus, 200, `Expected HTTP 200 for tool ${name}`)
  assert.ok(out.rpc.result, `Expected JSON-RPC result for tool ${name}`)
  assert.ok(out.data, `Expected JSON payload in content[0].text for tool ${name}`)
  return { isError: Boolean(out.rpc.result?.isError), data: out.data }
}

interface ControlledTurnHandle {
  params: AgentSendTurnParams
  turnId: string
  emit: (event: AgentStreamEvent) => void
  complete: (options?: { stopped?: boolean; error?: string }) => void
  isAborted: () => boolean
}

class ControllableMockAdapter implements AgentAdapter {
  public readonly kind: AgentKind
  public readonly turnsBySession = new Map<string, ControlledTurnHandle[]>()
  public readonly activeTurnBySession = new Map<string, ControlledTurnHandle>()
  public readonly abortedSessions: string[] = []
  public readonly closedSessions: string[] = []
  public readonly cancelledSubagents: Array<{ sessionId: string; subagentId: string }> = []
  public readonly steeredInputs: Array<{ sessionId: string; text: string }> = []
  public readonly approvalResponses: Array<{
    sessionId: string
    approvalId: string
    decision: ApprovalDecision
  }> = []
  public readonly questionResponses: Array<{
    sessionId: string
    questionId: string
    input: RespondAskQuestionInput
  }> = []
  public autoCompleteWith?: (params: AgentSendTurnParams) => {
    text?: string
    failError?: string
    delayMs?: number
  } | null
  public onTurnStart?: (handle: ControlledTurnHandle) => void
  public failNextSendTurnCount = 0
  public failNextSendTurnError = 'Simulated adapter startup failure'
  public supportsSteer = false
  public catalogAuthStatus?: AgentModelCatalog['authStatus']
  public abortDelayMs = 0
  public readSubagentTraceHandler?: (
    sessionId: string,
    subagentId: string
  ) => Promise<LocalMessageBlock[] | null>

  constructor(
    kind: AgentKind,
    private readonly models: AgentModelCatalog['models'] = []
  ) {
    this.kind = kind
  }

  public async getModelCatalog(): Promise<AgentModelCatalog> {
    return createCatalog(this.kind, this.models, this.catalogAuthStatus)
  }

  public async getCapabilities(): Promise<AgentCapabilitiesSnapshot> {
    return createCapabilities(this.kind)
  }

  public async sendTurn(params: AgentSendTurnParams): Promise<void> {
    if (this.failNextSendTurnCount > 0) {
      this.failNextSendTurnCount -= 1
      throw new Error(this.failNextSendTurnError)
    }

    const turnId = `turn-${params.sessionId}-${(this.turnsBySession.get(params.sessionId)?.length ?? 0) + 1}`
    params.callbacks.onExternalThreadId(`ext-${params.sessionId}`)
    params.callbacks.onEvent({
      type: 'turn_started',
      sessionId: params.sessionId,
      turnId,
      messageId: params.messageId
    })

    const autoSpec = this.autoCompleteWith?.(params) ?? null
    if (autoSpec) {
      if (autoSpec.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, autoSpec.delayMs))
      }
      if (autoSpec.failError) {
        params.callbacks.onEvent({
          type: 'turn_failed',
          sessionId: params.sessionId,
          turnId,
          messageId: params.messageId,
          error: autoSpec.failError
        })
        return
      }
      if (autoSpec.text) {
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          blockId: `txt-${turnId}`,
          delta: autoSpec.text
        })
      }
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        turnId,
        messageId: params.messageId,
        durationMs: 5
      })
      return
    }

    let aborted = false
    let finishResolve!: () => void
    const donePromise = new Promise<void>((resolve) => {
      finishResolve = resolve
    })

    const complete = (options?: { stopped?: boolean; error?: string }) => {
      if (this.activeTurnBySession.get(params.sessionId) === handle) {
        this.activeTurnBySession.delete(params.sessionId)
      }
      if (options?.error) {
        params.callbacks.onEvent({
          type: 'turn_failed',
          sessionId: params.sessionId,
          turnId,
          messageId: params.messageId,
          error: options.error
        })
      } else {
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          turnId,
          messageId: params.messageId,
          durationMs: 12,
          ...(options?.stopped ? { stopped: true } : {})
        })
      }
      finishResolve()
    }

    const handle: ControlledTurnHandle = {
      params,
      turnId,
      emit: (event) => params.callbacks.onEvent(event),
      complete,
      isAborted: () => aborted
    }

    const list = this.turnsBySession.get(params.sessionId) ?? []
    list.push(handle)
    this.turnsBySession.set(params.sessionId, list)
    this.activeTurnBySession.set(params.sessionId, handle)

    const onAbortSignal = () => {
      aborted = true
      complete({ stopped: true })
    }
    params.signal?.addEventListener('abort', onAbortSignal, { once: true })
    this.onTurnStart?.(handle)
    try {
      await donePromise
    } finally {
      params.signal?.removeEventListener('abort', onAbortSignal)
    }
  }

  public async steer(sessionId: string, input: SendMessageInput): Promise<string> {
    if (!this.supportsSteer) {
      throw new Error('Steer not supported on this mock adapter')
    }
    this.steeredInputs.push({ sessionId, text: input.text ?? '' })
    return `steered-${sessionId}`
  }

  public async abortTurn(sessionId: string): Promise<void> {
    this.abortedSessions.push(sessionId)
    const active = this.activeTurnBySession.get(sessionId)
    if (active) {
      if (this.abortDelayMs > 0) {
        setTimeout(() => active.complete({ stopped: true }), this.abortDelayMs)
      } else {
        active.complete({ stopped: true })
      }
    }
  }

  public async readSubagentTrace(
    sessionId: string,
    subagentId: string
  ): Promise<LocalMessageBlock[] | null> {
    if (this.readSubagentTraceHandler) {
      return this.readSubagentTraceHandler(sessionId, subagentId)
    }
    return null
  }

  public async cancelSubagent(sessionId: string, subagentId: string): Promise<void> {
    this.cancelledSubagents.push({ sessionId, subagentId })
  }

  public async respondApproval(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<{ ok: boolean; error?: string }> {
    this.approvalResponses.push({ sessionId, approvalId, decision })
    const active = this.activeTurnBySession.get(sessionId)
    active?.emit({
      type: 'approval_resolved',
      sessionId,
      approvalId,
      status: decision === 'allow_once' || decision === 'allow_always' || decision === 'accept' || decision === 'acceptForSession'
        ? 'approved'
        : 'denied',
      chosenOption: decision
    })
    return { ok: true }
  }

  public async respondAskQuestion(
    sessionId: string,
    questionId: string,
    input: RespondAskQuestionInput
  ): Promise<{ ok: boolean; error?: string }> {
    this.questionResponses.push({ sessionId, questionId, input })
    const active = this.activeTurnBySession.get(sessionId)
    active?.emit({
      type: 'ask_question_resolved',
      sessionId,
      questionId,
      status: input.cancelled ? 'cancelled' : 'answered',
      answerText: input.freeText,
      chosenOptionId: input.optionId
    })
    return { ok: true }
  }

  public async closeSession(sessionId: string): Promise<void> {
    this.closedSessions.push(sessionId)
    this.activeTurnBySession.delete(sessionId)
  }

  public async disposeAll(): Promise<void> {
    for (const active of Array.from(this.activeTurnBySession.values())) {
      active.complete({ stopped: true })
    }
    this.activeTurnBySession.clear()
  }
}

async function setupEngineWithSubagentMcp(options?: {
  maxConcurrentChildren?: number
  maxTotalSpawnsPerSession?: number
  circuitBreakerThreshold?: number
  maxClosureWakesPerTurn?: number
  settingsOverride?: Partial<AppSettings>
  codexAdapter?: ControllableMockAdapter
  agyAdapter?: ControllableMockAdapter
  providers?: AiProviderStatus[]
  listProviders?: () => Promise<AiProviderStatus[]>
  listProjects?: (spaceKey?: string) => Project[]
}) {
  const rawRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-subagent-suite-'))
  const root = await realpath(rawRoot)
  const userDataPath = path.join(root, 'user-data')
  const worktreesRoot = path.join(root, 'worktrees')
  await mkdir(userDataPath, { recursive: true })
  await mkdir(worktreesRoot, { recursive: true })

  const personalWorktrees = new PersonalWorktrees(worktreesRoot)
  const spaceManager = new SpaceManager(userDataPath, () => ({
    codex: 'codex-user-1',
    antigravity: 'agy-user-1',
    employeeId: 'emp-1'
  }))
  await spaceManager.init()

  const settings: AppSettings = {
    ...DEFAULT_APP_SETTINGS,
    enabledAgents: { codex: true, antigravity: true },
    defaultModelByAgent: {
      ...DEFAULT_APP_SETTINGS.defaultModelByAgent,
      codex: 'gpt-5-codex',
      antigravity: 'gemini-3-pro'
    },
    ...(options?.settingsOverride ?? {})
  }

  const codexAdapter =
    options?.codexAdapter ??
    new ControllableMockAdapter('codex', [
      { id: 'gpt-5-codex', displayName: 'GPT-5 Codex', isDefault: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }
    ])
  const agyAdapter =
    options?.agyAdapter ??
    new ControllableMockAdapter('antigravity', [
      { id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high' }
    ])

  const providers: AiProviderStatus[] = options?.providers ?? [
    makeProviderStatus('codex', 'Codex'),
    makeProviderStatus('antigravity', 'Antigravity')
  ]

  const events: AgentStreamEvent[] = []
  const engine = new LocalAgentEngine({
    userDataPath,
    spaceManager,
    personalWorktrees,
    getMcpEnv: () => null,
    getSyncedSkillsSummary: async () => EMPTY_SYNCED_SKILLS,
    getProject: () => null,
    getSettings: () => settings,
    getMainWindow: () => null,
    getCachedProviders: () => providers,
    emitEvent: (ev) => {
      events.push(ev)
    }
  })

  const adaptersMap = (engine as unknown as { adapters: Map<AgentKind, AgentAdapter> }).adapters
  adaptersMap.set('codex', codexAdapter)
  adaptersMap.set('antigravity', agyAdapter)
  ;(engine as unknown as { codexAdapter: AgentAdapter }).codexAdapter = codexAdapter
  ;(engine as unknown as { agyAdapter: AgentAdapter }).agyAdapter = agyAdapter

  const mcpServer = new SubagentMcpServer({
    engine,
    personalWorktrees,
    getSettings: () => settings,
    getCachedProviders: () => providers,
    listProviders: options?.listProviders,
    listProjects: options?.listProjects,
    maxConcurrentChildren: options?.maxConcurrentChildren,
    maxTotalSpawnsPerSession: options?.maxTotalSpawnsPerSession,
    circuitBreakerThreshold: options?.circuitBreakerThreshold,
    maxClosureWakesPerTurn: options?.maxClosureWakesPerTurn
  })
  const conn = await mcpServer.start()
  engine.setSubagentMcpServer(mcpServer)
  await engine.init()

  const cleanup = async () => {
    await mcpServer.stop().catch(() => undefined)
    await engine.disposeAll().catch(() => undefined)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }

  return {
    root,
    userDataPath,
    worktreesRoot,
    personalWorktrees,
    spaceManager,
    settings,
    codexAdapter,
    agyAdapter,
    engine,
    mcpServer,
    conn,
    events,
    cleanup
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. SHARED HELPERS & GUARDS
// ═════════════════════════════════════════════════════════════════════════════

test('Shared turn-blocks helpers detect pending & blocking prompts across parent blocks and msg.subagents[].blocks', () => {
  const now = new Date().toISOString()

  // Parent pending approval -> both pending & blocking
  const parentApprovalMsg: Pick<LocalMessage, 'blocks' | 'subagents'> = {
    blocks: [
      {
        id: 'ap-1',
        type: 'approval',
        approvalId: 'a-1',
        title: 'Run test',
        summary: 'npm test',
        options: DEFAULT_APPROVAL_OPTIONS,
        status: 'pending'
      }
    ]
  }
  assert.equal(messageHasPendingPrompt(parentApprovalMsg), true)
  assert.equal(messageHasBlockingPrompt(parentApprovalMsg), true)

  // Parent pending async ask_question -> pending=true, blocking=false
  const parentAsyncQuestionMsg: Pick<LocalMessage, 'blocks' | 'subagents'> = {
    blocks: [
      {
        id: 'q-async',
        type: 'ask_question',
        questionId: 'q-async',
        asyncItemId: 'async-batch-1',
        title: 'Clarify',
        question: 'Which port?',
        options: [],
        allowFreeText: true,
        status: 'pending'
      }
    ]
  }
  assert.equal(messageHasPendingPrompt(parentAsyncQuestionMsg), true)
  assert.equal(messageHasBlockingPrompt(parentAsyncQuestionMsg), false)

  // Parent blocks clean, child subagent has pending approval -> both true
  const childApprovalMsg: Pick<LocalMessage, 'blocks' | 'subagents'> = {
    blocks: [{ id: 't-1', type: 'text', text: 'Working...' }],
    subagents: [
      {
        id: 'sub-1',
        status: 'running',
        blocks: [
          {
            id: 'ap-sub-1',
            type: 'approval',
            approvalId: 'a-sub-1',
            subagentId: 'sub-1',
            subagentTitle: 'Worker',
            title: 'Run shell',
            summary: 'echo hi',
            options: DEFAULT_APPROVAL_OPTIONS,
            status: 'pending'
          }
        ]
      }
    ]
  }
  assert.equal(messageHasPendingPrompt(childApprovalMsg), true)
  assert.equal(messageHasBlockingPrompt(childApprovalMsg), true)

  // Child subagent has blocking ask_question -> both true
  const childBlockingQuestionMsg: Pick<LocalMessage, 'blocks' | 'subagents'> = {
    blocks: [],
    subagents: [
      {
        id: 'sub-2',
        blocks: [
          {
            id: 'q-sub-1',
            type: 'ask_question',
            questionId: 'q-sub-1',
            subagentId: 'sub-2',
            title: 'Choose DB',
            question: 'SQLite or Postgres?',
            options: [],
            allowFreeText: true,
            status: 'pending'
          }
        ]
      }
    ]
  }
  assert.equal(messageHasPendingPrompt(childBlockingQuestionMsg), true)
  assert.equal(messageHasBlockingPrompt(childBlockingQuestionMsg), true)

  // Child subagent has async ask_question -> pending=true, blocking=false
  const childAsyncQuestionMsg: Pick<LocalMessage, 'blocks' | 'subagents'> = {
    blocks: [],
    subagents: [
      {
        id: 'sub-3',
        blocks: [
          {
            id: 'q-sub-async',
            type: 'ask_question',
            questionId: 'q-sub-async',
            asyncItemId: 'batch-2',
            title: 'FYI',
            question: 'Optional detail?',
            options: [],
            allowFreeText: true,
            status: 'pending'
          }
        ]
      }
    ]
  }
  assert.equal(messageHasPendingPrompt(childAsyncQuestionMsg), true)
  assert.equal(messageHasBlockingPrompt(childAsyncQuestionMsg), false)

  // Resolved prompts -> both false
  const resolvedMsg: Pick<LocalMessage, 'blocks' | 'subagents'> = {
    blocks: [
      {
        id: 'ap-done',
        type: 'approval',
        approvalId: 'a-done',
        title: 'OK',
        summary: 'done',
        options: DEFAULT_APPROVAL_OPTIONS,
        status: 'approved'
      }
    ],
    subagents: [
      {
        id: 'sub-done',
        blocks: [
          {
            id: 'ap-sub-done',
            type: 'approval',
            approvalId: 'a-s-done',
            title: 'OK',
            summary: 'denied',
            options: DEFAULT_APPROVAL_OPTIONS,
            status: 'denied'
          },
          {
            id: 'q-sub-done',
            type: 'ask_question',
            questionId: 'q-s-done',
            title: 'Done',
            question: 'Answered',
            options: [],
            allowFreeText: true,
            status: 'answered'
          }
        ]
      }
    ]
  }
  assert.equal(messageHasPendingPrompt(resolvedMsg), false)
  assert.equal(messageHasBlockingPrompt(resolvedMsg), false)

  // sessionMessageSummary picks up child pending prompts
  const session = {
    messages: [
      { id: 'm-1', role: 'assistant', createdAt: now, blocks: childApprovalMsg.blocks, subagents: childApprovalMsg.subagents }
    ],
    queuedMessages: []
  } as unknown as LocalSession
  assert.equal(sessionMessageSummary(session).hasPendingPrompt, true)
})

test('Shared knowledge-extraction guards allow tboat_subagent on normal Codex turns while preCompactOnly strictly rejects it', () => {
  // Normal turn allows tboat_subagent / tboat-subagent (serverName or prefixed direct name)
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall({ serverName: 'tboat_subagent', toolName: 'subagent_spawn' }),
    true
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall({ server: 'tboat-subagent', tool: 'subagent_wait' }),
    true
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall({ name: 'mcp__tboat_subagent__subagent_list_engines' }),
    true
  )
  // Bare non-prefixed unknown server stays rejected
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall({ serverName: 'untrusted_mcp', toolName: 'subagent_spawn' }),
    false
  )

  // preCompactOnly: true MUST strictly reject tboat_subagent in both elicitation and approval helpers
  assert.equal(
    classifyCodexTboatElicitation(
      { serverName: 'tboat_subagent', toolName: 'subagent_spawn', message: 'Spawn child subagent' },
      { preCompactOnly: true }
    ),
    'other'
  )
  assert.equal(
    classifyCodexTboatElicitation(
      { serverName: 'tboat-subagent', toolName: 'subagent_send', message: 'Send message' },
      { preCompactOnly: true }
    ),
    'other'
  )
  assert.equal(
    isSafeAutoApproveTboatKnowledgeToolCall(
      { serverName: 'tboat_subagent', name: 'subagent_spawn' },
      { preCompactOnly: true }
    ),
    false
  )
  assert.equal(
    isSafeAutoApproveTboatKnowledgeToolCall(
      { name: 'mcp__tboat_subagent__subagent_spawn' },
      { preCompactOnly: true }
    ),
    false
  )

  // Sanity: preCompactOnly still permits safe save_memory while normal turns still block destructive memory removal
  assert.equal(
    isSafeAutoApproveTboatKnowledgeToolCall(
      { serverName: 'tboat_memory', name: 'save_memory', rawInput: { title: 'Note', content: 'Body' } },
      { preCompactOnly: true }
    ),
    true
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall({
      serverName: 'tboat_memory',
      toolName: 'update_memory',
      arguments: { action: 'remove', id: 'm1' }
    }),
    false
  )
})

// ═════════════════════════════════════════════════════════════════════════════
// 2. ACP ADAPTER (agy-adapter.ts)
// ═════════════════════════════════════════════════════════════════════════════

test('ACP helpers: isSafeAutoApproveSubagentMcpToolCall and extractAgyMcpToolIdentity', () => {
  // Allowed direct / prefixed / suffixed shapes for all 11 static tools
  for (const tool of SUBAGENT_MCP_TOOL_NAMES) {
    assert.equal(
      isSafeAutoApproveSubagentMcpToolCall({
        toolCallId: `tc-${tool}`,
        name: `mcp_tboat-subagent_${tool}`,
        kind: 'other',
        rawInput: { subagent_id: 's-1' }
      }),
      true,
      `Expected direct prefixed ${tool} to be auto-approved`
    )
  }
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-prefixed-colon',
      title: 'Run tboat_subagent:subagent_wait',
      rawInput: { subagent_ids: ['s-1'] }
    }),
    true
  )

  // Allowed call_mcp_tool wrapper shape
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-wrap-1',
      name: 'call_mcp_tool',
      kind: 'other',
      rawInput: {
        ServerName: 'tboat-subagent',
        ToolName: 'subagent_spawn',
        Arguments: JSON.stringify({ engine: 'codex', title: 'Worker', prompt: 'Do X' })
      }
    }),
    true
  )

  // Reject interaction_* regardless of tool name
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'interaction_ask_1',
      name: 'mcp_tboat-subagent_subagent_spawn'
    }),
    false
  )

  // Reject destructive kinds
  for (const kind of ['execute', 'edit', 'delete', 'move']) {
    assert.equal(
      isSafeAutoApproveSubagentMcpToolCall({
        toolCallId: `tc-kind-${kind}`,
        name: 'mcp_tboat-subagent_subagent_spawn',
        kind
      }),
      false,
      `Kind "${kind}" must be rejected`
    )
  }

  // Reject shell / file rawInput keys (both direct and nested inside call_mcp_tool Arguments)
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-shell-key',
      name: 'mcp_tboat-subagent_subagent_spawn',
      rawInput: { command: 'rm -rf /' }
    }),
    false
  )
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-file-key',
      name: 'mcp_tboat-subagent_subagent_spawn',
      rawInput: { TargetFile: '/etc/passwd' }
    }),
    false
  )
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-nested-shell-key',
      name: 'call_mcp_tool',
      rawInput: {
        ServerName: 'tboat-subagent',
        ToolName: 'subagent_spawn',
        Arguments: { CommandLine: 'echo pwn' }
      }
    }),
    false
  )

  // Reject other servers & unknown tools
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-other-srv',
      name: 'call_mcp_tool',
      rawInput: { ServerName: 'tboat-memory', ToolName: 'subagent_spawn' }
    }),
    false
  )
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-other-srv-top',
      serverName: 'evil-mcp',
      name: 'subagent_spawn'
    }),
    false
  )
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-unknown-tool',
      name: 'mcp_tboat-subagent_subagent_rm_rf'
    }),
    false
  )

  // extractAgyMcpToolIdentity
  const directId = extractAgyMcpToolIdentity('Run mcp_tboat-subagent_subagent_spawn', { engine: 'codex' })
  assert.deepEqual(directId, {
    serverName: 'tboat-subagent',
    toolName: 'subagent_spawn',
    canonicalName: 'mcp_tboat-subagent_subagent_spawn',
    args: { engine: 'codex' }
  })

  const wrappedId = extractAgyMcpToolIdentity('call_mcp_tool', {
    ServerName: 'tboat_subagent',
    ToolName: 'subagent_status',
    Arguments: '{"subagent_id":"child-42"}'
  })
  assert.deepEqual(wrappedId, {
    serverName: 'tboat-subagent',
    toolName: 'subagent_status',
    canonicalName: 'mcp_tboat-subagent_subagent_status',
    args: { subagent_id: 'child-42' }
  })
})

test('ACP fake stdio round-trip: child trace, nested grandchild, child approval/question (in-turn + post-turn via rt.onEvent), and cancelSubagent', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-acp-subagent-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })
  const fakeAgy = path.join(tmpDir, 'fake-agy.cjs')
  const logFile = path.join(tmpDir, 'agy-rpc.log')

  await writeFile(
    fakeAgy,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "const readline = require('node:readline');",
      `const logFile = ${JSON.stringify(logFile)};`,
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'const log = (o) => fs.appendFileSync(logFile, JSON.stringify(o) + "\\n");',
      'let srvReqId = 100;',
      'const pendingByReqId = new Map();',
      'let parentPromptId = null;',
      'let child1PermReqId = null;',
      'let child1QuestReqId = null;',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.id !== undefined && !msg.method) {',
      '    log({ kind: "clientResponse", id: msg.id, result: msg.result });',
      '    const cb = pendingByReqId.get(msg.id);',
      '    if (cb) { pendingByReqId.delete(msg.id); cb(msg.result); }',
      '    return;',
      '  }',
      '  log({ kind: "request", method: msg.method, params: msg.params });',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: { loadSession: true } } });',
      '  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "parent-acp-1" } });',
      '  if (msg.method === "session/cancel") return;',
      '  if (msg.method === "session/prompt") {',
      '    parentPromptId = msg.id;',
      '    // 1. Register child-1 & emit full child trace',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-acp-1", update: { sessionUpdate: "subagent_update", sessionId: "child-acp-1", title: "Explorer", description: "Inspect code", cwd: "/tmp/ws", state: { state: "running" } } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "child-acp-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking in child..." } } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "child-acp-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Child reply text" } } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "child-acp-1", update: { sessionUpdate: "tool_call", toolCallId: "child-tc-1", name: "edit_file", title: "Edit foo.ts", kind: "edit", rawInput: { path: "foo.ts" }, status: "in_progress" } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "child-acp-1", update: { sessionUpdate: "tool_call_update", toolCallId: "child-tc-1", status: "completed", rawOutput: { stdout: "patched" }, content: [{ type: "diff", path: "foo.ts", oldText: "a\\n", newText: "b\\n" }] } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "child-acp-1", update: { sessionUpdate: "plan", entries: [{ content: "Audit files", status: "in_progress", priority: "high" }] } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "child-acp-1", update: { sessionUpdate: "subagent_update", sessionId: "grandchild-acp-1", title: "Grandchild", state: { state: "running" } } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "child-acp-1", update: { sessionUpdate: "session_info_update", title: "Explorer Renamed" } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "child-acp-1", update: { sessionUpdate: "usage_update", used: 50000, size: 100000 } } });',
      '    // 2. Register child-cancel & child-postturn',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-acp-1", update: { sessionUpdate: "subagent_update", sessionId: "child-acp-cancel", title: "ToCancel", state: { state: "running" } } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "child-acp-cancel", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Cancel me thinking" } } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-acp-1", update: { sessionUpdate: "subagent_update", sessionId: "child-acp-postturn", title: "BackgroundChild", state: { state: "running" } } } });',
      '    // 3. Send child-1 permission + question, and child-cancel permission',
      '    child1PermReqId = ++srvReqId;',
      '    send({ jsonrpc: "2.0", id: child1PermReqId, method: "session/request_permission", params: { sessionId: "child-acp-1", toolCall: { toolCallId: "perm-c1", title: "Run npm test", kind: "execute" }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }, { optionId: "reject_once", name: "Deny", kind: "reject_once" }] } });',
      '    child1QuestReqId = ++srvReqId;',
      '    send({ jsonrpc: "2.0", id: child1QuestReqId, method: "session/request_permission", params: { sessionId: "child-acp-1", toolCall: { toolCallId: "interaction_c1", title: "Pick framework", rawInput: { question: "Which test runner?" } }, options: [{ optionId: "node_test", name: "node:test" }, { optionId: "vitest", name: "Vitest" }] } });',
      '    const cancelPermReqId = ++srvReqId;',
      '    send({ jsonrpc: "2.0", id: cancelPermReqId, method: "session/request_permission", params: { sessionId: "child-acp-cancel", toolCall: { toolCallId: "perm-cancel", title: "Blocked cmd", kind: "execute" }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }] } });',
      '    let doneCount = 0;',
      '    const maybeFinishParent = () => {',
      '      doneCount += 1;',
      '      if (doneCount < 3) return;',
      '      // Send post-turn permission for child-acp-postturn right before parent prompt resolves (stays pending after activeTurn = null)',
      '      const postTurnPermReqId = ++srvReqId;',
      '      send({ jsonrpc: "2.0", id: postTurnPermReqId, method: "session/request_permission", params: { sessionId: "child-acp-postturn", toolCall: { toolCallId: "perm-postturn", title: "Late bg permission", kind: "execute" }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }] } });',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-acp-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Parent finished" } } } });',
      '      setTimeout(() => send({ jsonrpc: "2.0", id: parentPromptId, result: {} }), 25);',
      '    };',
      '    pendingByReqId.set(child1PermReqId, maybeFinishParent);',
      '    pendingByReqId.set(child1QuestReqId, maybeFinishParent);',
      '    pendingByReqId.set(cancelPermReqId, maybeFinishParent);',
      '    return;',
      '  }',
      '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '});'
    ].join('\n'),
    'utf8'
  )
  await chmod(fakeAgy, 0o755)

  const adapter = new AgyAcpAdapter(
    () => DEFAULT_APP_SETTINGS,
    () => fakeAgy,
    () => ({
      codexHomeDir: path.join(tmpDir, 'c-home'),
      agyGeminiDir: path.join(tmpDir, 'a-home'),
      agyAppDataDirName: 'a-data'
    })
  )
  t.after(async () => {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  const events: AgentStreamEvent[] = []
  let child1ApprovalId: string | null = null
  let child1QuestionId: string | null = null
  let cancelChildApprovalId: string | null = null
  let postTurnApprovalId: string | null = null

  const turnPromise = adapter.sendTurn({
    sessionId: 'acp-sess-1',
    messageId: 'msg-acp-1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'Run subagents',
    callbacks: {
      onExternalThreadId: () => undefined,
      onEvent: (ev) => {
        events.push(ev)
        if (ev.type === 'approval_requested') {
          if (ev.subagentId === 'child-acp-1') child1ApprovalId = ev.approval.approvalId
          if (ev.subagentId === 'child-acp-cancel') cancelChildApprovalId = ev.approval.approvalId
          if (ev.subagentId === 'child-acp-postturn') postTurnApprovalId = ev.approval.approvalId
        }
        if (ev.type === 'ask_question_requested' && ev.subagentId === 'child-acp-1') {
          child1QuestionId = ev.question.questionId
        }
      }
    }
  })

  await waitFor(
    () => Boolean(child1ApprovalId && child1QuestionId && cancelChildApprovalId),
    3000,
    'child-acp-1 approval, question, and child-acp-cancel approval'
  )

  // Verify child approval & question metadata
  const c1AppEv = events.find(
    (e): e is Extract<AgentStreamEvent, { type: 'approval_requested' }> =>
      e.type === 'approval_requested' && e.subagentId === 'child-acp-1'
  )
  assert.equal(c1AppEv?.subagentTitle, 'Explorer Renamed')
  assert.equal(c1AppEv?.approval.subagentId, 'child-acp-1')
  assert.equal(c1AppEv?.approval.subagentTitle, 'Explorer Renamed')

  const c1QuestEv = events.find(
    (e): e is Extract<AgentStreamEvent, { type: 'ask_question_requested' }> =>
      e.type === 'ask_question_requested' && e.subagentId === 'child-acp-1'
  )
  assert.equal(c1QuestEv?.subagentTitle, 'Explorer Renamed')
  assert.equal(c1QuestEv?.question.subagentId, 'child-acp-1')

  // Unblock child-1 approval & question
  assert.equal((await adapter.respondApproval('acp-sess-1', child1ApprovalId!, 'allow_once')).ok, true)
  assert.equal(
    (await adapter.respondAskQuestion('acp-sess-1', child1QuestionId!, { optionId: 'node_test' })).ok,
    true
  )

  // Cancel child-acp-cancel (must send session/cancel + cancel pending approval + emit cancelled)
  await adapter.cancelSubagent('acp-sess-1', 'child-acp-cancel')

  // Parent turn finishes while child-acp-postturn's permission stays pending
  await turnPromise
  await waitFor(() => Boolean(postTurnApprovalId), 2000, 'post-turn child approval')

  // Resolve post-turn child permission AFTER sendTurn finished -> must emit approval_resolved via rt.onEvent!
  const postRes = await adapter.respondApproval('acp-sess-1', postTurnApprovalId!, 'allow_once')
  assert.equal(postRes.ok, true)

  // Verify child trace events
  assert.ok(events.some((e) => e.type === 'thinking_delta' && e.subagentId === 'child-acp-1' && e.delta.includes('Thinking in child')))
  assert.ok(events.some((e) => e.type === 'thinking_completed' && e.subagentId === 'child-acp-1'))
  assert.ok(events.some((e) => e.type === 'text_delta' && e.subagentId === 'child-acp-1' && e.delta === 'Child reply text'))
  assert.ok(events.some((e) => e.type === 'tool_call_started' && e.subagentId === 'child-acp-1' && e.blockId === 'child-tc-1'))
  assert.ok(events.some((e) => e.type === 'file_changed' && e.subagentId === 'child-acp-1' && e.change.path === 'foo.ts'))
  assert.ok(events.some((e) => e.type === 'tool_call_completed' && e.subagentId === 'child-acp-1' && e.blockId === 'child-tc-1'))
  assert.ok(
    events.some(
      (e) =>
        e.type === 'plan_updated' &&
        e.subagentId === 'child-acp-1' &&
        e.messageId === 'msg-acp-1' &&
        e.planSteps[0]?.content === 'Audit files'
    )
  )
  // Nested grandchild carries parentSubagentId
  assert.ok(
    events.some(
      (e) =>
        e.type === 'subagent_updated' &&
        e.agent.id === 'grandchild-acp-1' &&
        e.agent.parentSubagentId === 'child-acp-1'
    )
  )
  // Child session_info_update updates child title and NEVER overwrites parent title
  assert.ok(
    events.some(
      (e) =>
        e.type === 'subagent_updated' &&
        e.agent.id === 'child-acp-1' &&
        e.agent.title === 'Explorer Renamed'
    )
  )
  assert.equal(
    events.filter((e) => e.type === 'session_title_updated').length,
    0,
    'Child session_info_update must NOT emit parent session_title_updated'
  )
  // Child usage_update MUST be ignored
  assert.equal(
    events.filter((e) => e.type === 'usage_updated').length,
    0,
    'Child usage_update must be ignored'
  )
  // Approvals/questions resolved with subagentId (including post-turn via rt.onEvent)
  assert.ok(
    events.some(
      (e) => e.type === 'approval_resolved' && e.subagentId === 'child-acp-1' && e.status === 'approved'
    )
  )
  assert.ok(
    events.some(
      (e) => e.type === 'ask_question_resolved' && e.subagentId === 'child-acp-1' && e.status === 'answered'
    )
  )
  assert.ok(
    events.some(
      (e) =>
        e.type === 'approval_resolved' &&
        e.subagentId === 'child-acp-postturn' &&
        e.approvalId === postTurnApprovalId &&
        e.status === 'approved'
    ),
    'Post-turn respondApproval must emit approval_resolved with subagentId via rt.onEvent'
  )
  // cancelSubagent outcomes
  assert.ok(
    events.some(
      (e) => e.type === 'approval_resolved' && e.subagentId === 'child-acp-cancel' && e.status === 'denied'
    )
  )
  assert.ok(
    events.some(
      (e) => e.type === 'subagent_updated' && e.agent.id === 'child-acp-cancel' && e.agent.status === 'cancelled'
    )
  )

  // Inspect fake server RPC log to confirm wire-level responses + session/cancel
  await waitFor(
    () => {
      try {
        return true
      } catch {
        return false
      }
    },
    100
  )
  // Wait briefly for child-acp-postturn response flush
  await new Promise((r) => setTimeout(r, 30))
  const logged = (await readFile(logFile, 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { kind: string; method?: string; params?: Record<string, unknown>; result?: { outcome?: { outcome?: string; optionId?: string } } })

  assert.ok(
    logged.some((r) => r.kind === 'request' && r.method === 'session/cancel' && r.params?.sessionId === 'child-acp-cancel'),
    'cancelSubagent must send session/cancel for child-acp-cancel'
  )
  const clientResps = logged.filter((r) => r.kind === 'clientResponse')
  assert.equal(clientResps.length, 4, 'All 4 child server requests must receive wire responses')
  assert.ok(clientResps.some((r) => r.result?.outcome?.outcome === 'cancelled'))
  assert.ok(clientResps.some((r) => r.result?.outcome?.optionId === 'node_test'))
  assert.equal(
    clientResps.filter((r) => r.result?.outcome?.optionId === 'allow_once').length,
    2,
    'Both in-turn and post-turn child permissions must reply with allow_once'
  )
})

test('ACP Claude _meta.claudeCode.parent_tool_use_id routing and Cursor cursor/task capture', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-acp-claude-cursor-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })
  const fakeClaude = path.join(tmpDir, 'fake-claude.cjs')
  const fakeCursor = path.join(tmpDir, 'fake-cursor.cjs')

  await writeFile(
    fakeClaude,
    [
      `#!${process.execPath}`,
      "const readline = require('node:readline');",
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: {} } });',
      '  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "claude-parent-1" } });',
      '  if (msg.method === "session/prompt") {',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "claude-parent-1", update: { sessionUpdate: "tool_call", toolCallId: "tu-claude-1", name: "Task", title: "Audit Auth", rawInput: { prompt: "Review JWT flow", subagent_type: "reviewer" }, status: "in_progress" } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "claude-parent-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking tokens" }, _meta: { claudeCode: { parent_tool_use_id: "tu-claude-1" } } } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "claude-parent-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "JWT looks solid" }, _meta: { claudeCode: { parent_tool_use_id: "tu-claude-1" } } } } });',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "claude-parent-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tu-claude-1", name: "Task", status: "completed", rawOutput: { output: "All clear" } } } });',
      '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '    return;',
      '  }',
      '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '});'
    ].join('\n'),
    'utf8'
  )
  await chmod(fakeClaude, 0o755)

  await writeFile(
    fakeCursor,
    [
      `#!${process.execPath}`,
      "const readline = require('node:readline');",
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'let reqId = 500;',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.id !== undefined && !msg.method) return;',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: {} } });',
      '  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cursor-parent-1" } });',
      '  if (msg.method === "session/prompt") {',
      '    // Notification form',
      '    send({ jsonrpc: "2.0", method: "cursor/task", params: { sessionId: "cursor-parent-1", taskId: "cur-task-1", description: "Explore repo", subagent_type: "explore", status: "running" } });',
      '    // Server-request form with subagentSessionId',
      '    send({ jsonrpc: "2.0", id: ++reqId, method: "cursor/task", params: { sessionId: "cursor-parent-1", subagentSessionId: "cur-sub-2", description: "Run linter", subagent_type: "general", status: "running" } });',
      '    setTimeout(() => {',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cur-sub-2", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Lint clean" } } } });',
      '      send({ jsonrpc: "2.0", method: "cursor/task", params: { sessionId: "cursor-parent-1", taskId: "cur-task-1", status: "completed", result: "Found 3 modules" } });',
      '      send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '    }, 30);',
      '    return;',
      '  }',
      '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '});'
    ].join('\n'),
    'utf8'
  )
  await chmod(fakeCursor, 0o755)

  const claudeAdapter = new AcpAgentAdapter(
    () => DEFAULT_APP_SETTINGS,
    () => fakeClaude,
    undefined,
    { kind: 'claude' }
  )
  const cursorAdapter = new AcpAgentAdapter(
    () => DEFAULT_APP_SETTINGS,
    () => fakeCursor,
    undefined,
    { kind: 'cursor' }
  )
  t.after(async () => {
    await claudeAdapter.disposeAll()
    await cursorAdapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  const claudeEvents: AgentStreamEvent[] = []
  await claudeAdapter.sendTurn({
    sessionId: 'claude-s1',
    messageId: 'm-cl-1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'Audit auth',
    callbacks: {
      onExternalThreadId: () => undefined,
      onEvent: (ev) => claudeEvents.push(ev)
    }
  })

  assert.ok(claudeEvents.some((e) => e.type === 'subagent_updated' && e.agent.id === 'tu-claude-1'))
  assert.ok(
    claudeEvents.some(
      (e) => e.type === 'thinking_delta' && e.subagentId === 'tu-claude-1' && e.delta === 'Checking tokens'
    )
  )
  assert.ok(
    claudeEvents.some(
      (e) => e.type === 'text_delta' && e.subagentId === 'tu-claude-1' && e.delta === 'JWT looks solid'
    )
  )
  assert.ok(
    claudeEvents.some(
      (e) => e.type === 'subagent_updated' && e.agent.id === 'tu-claude-1' && e.agent.status === 'completed'
    )
  )

  const cursorEvents: AgentStreamEvent[] = []
  await cursorAdapter.sendTurn({
    sessionId: 'cursor-s1',
    messageId: 'm-cur-1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'Run cursor tasks',
    callbacks: {
      onExternalThreadId: () => undefined,
      onEvent: (ev) => cursorEvents.push(ev)
    }
  })

  assert.ok(
    cursorEvents.some(
      (e) =>
        e.type === 'subagent_updated' &&
        e.agent.id === 'cur-task-1' &&
        e.agent.title === 'Explore repo' &&
        e.agent.role === 'explore'
    )
  )
  assert.ok(
    cursorEvents.some(
      (e) =>
        e.type === 'subagent_updated' &&
        e.agent.id === 'cur-task-1' &&
        e.agent.status === 'completed' &&
        e.agent.message === 'Found 3 modules'
    )
  )
  assert.ok(
    cursorEvents.some(
      (e) => e.type === 'text_delta' && e.subagentId === 'cur-sub-2' && e.delta === 'Lint clean'
    )
  )
})

test('ACP isolation regression: abandoned fork notifications/permissions dropped/cancelled and knowledgeExtractionOnly blocks child permissions & tboat-subagent', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-acp-iso-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })
  const fakeAgy = path.join(tmpDir, 'fake-agy-iso.cjs')
  const logFile = path.join(tmpDir, 'agy-iso.log')

  await writeFile(
    fakeAgy,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "const readline = require('node:readline');",
      `const logFile = ${JSON.stringify(logFile)};`,
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'const log = (o) => fs.appendFileSync(logFile, JSON.stringify(o) + "\\n");',
      'let srvReqId = 2000;',
      'let turnNum = 0;',
      'let pendingForkId = null;',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.id !== undefined && !msg.method) {',
      '    log({ kind: "clientResponse", id: msg.id, result: msg.result });',
      '    return;',
      '  }',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: { loadSession: true } } });',
      '  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "parent-iso-1" } });',
      '  if (msg.method === "session/fork") { log({ kind: "forkCall" }); return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "abandoned-fork-1" } }); }',
      '  if (msg.method === "session/cancel") {',
      '    if (pendingForkId !== null) {',
      '      const id = pendingForkId; pendingForkId = null;',
      '      setTimeout(() => send({ jsonrpc: "2.0", id, error: { code: -32000, message: "cancelled" } }), 15);',
      '    }',
      '    return;',
      '  }',
      '  if (msg.method === "session/prompt") {',
      '    if (msg.params.sessionId === "abandoned-fork-1") {',
      '      pendingForkId = msg.id;',
      '      return;',
      '    }',
      '    turnNum += 1;',
      '    if (turnNum === 1) {',
      '      // Warm turn: register a live child so we can first prove runForkedTurn refuses while a native child is active',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-iso-1", update: { sessionUpdate: "subagent_update", sessionId: "live-child-1", title: "LiveChild", state: { state: "running" } } } });',
      '      send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '      return;',
      '    }',
      '    if (turnNum === 2) {',
      '      // Settle live-child-1 so runForkedTurn is now permitted to fork and produce abandoned-fork-1',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-iso-1", update: { sessionUpdate: "subagent_update", sessionId: "live-child-1", title: "LiveChild", state: { state: "idle", stopReason: "end_turn" } } } });',
      '      send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '      return;',
      '    }',
      '    if (turnNum === 3) {',
      '      // Normal turn after fork timeout: blast late fork updates/registration/permission AND normal tboat-subagent auto-approve',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-iso-1", update: { sessionUpdate: "subagent_update", sessionId: "abandoned-fork-1", title: "SpoofedFork", state: { state: "running" } } } });',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "abandoned-fork-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FORK_BLEED" } } } });',
      '      const forkPermId = ++srvReqId;',
      '      log({ kind: "sentReq", tag: "fork_perm", id: forkPermId });',
      '      send({ jsonrpc: "2.0", id: forkPermId, method: "session/request_permission", params: { sessionId: "abandoned-fork-1", toolCall: { toolCallId: "fork-tc", title: "Late fork edit" }, options: [{ optionId: "allow_once", kind: "allow_once" }] } });',
      '      const normalSubagentPermId = ++srvReqId;',
      '      log({ kind: "sentReq", tag: "normal_subagent_mcp", id: normalSubagentPermId });',
      '      send({ jsonrpc: "2.0", id: normalSubagentPermId, method: "session/request_permission", params: { sessionId: "parent-iso-1", toolCall: { toolCallId: "sub-tc", name: "mcp_tboat-subagent_subagent_spawn", kind: "other", rawInput: { engine: "codex" } }, options: [{ optionId: "allow_once", kind: "allow_once" }] } });',
      '      setTimeout(() => {',
      '        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-iso-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CLEAN_NORMAL" } } } });',
      '        send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '      }, 45);',
      '      return;',
      '    }',
      '    if (turnNum === 4) {',
      '      // knowledgeExtractionOnly turn: child permission & parent tboat-subagent MUST be cancelled; parent safe save_memory MUST be selected',
      '      const childPermId = ++srvReqId;',
      '      log({ kind: "sentReq", tag: "ke_child_perm", id: childPermId });',
      '      send({ jsonrpc: "2.0", id: childPermId, method: "session/request_permission", params: { sessionId: "live-child-1", toolCall: { toolCallId: "ke-child", name: "mcp_tboat-memory_save_memory", kind: "other" }, options: [{ optionId: "allow_once", kind: "allow_once" }] } });',
      '      const subMcpId = ++srvReqId;',
      '      log({ kind: "sentReq", tag: "ke_subagent_mcp", id: subMcpId });',
      '      send({ jsonrpc: "2.0", id: subMcpId, method: "session/request_permission", params: { sessionId: "parent-iso-1", toolCall: { toolCallId: "ke-sub", name: "mcp_tboat-subagent_subagent_spawn", kind: "other" }, options: [{ optionId: "allow_once", kind: "allow_once" }] } });',
      '      const safeMemId = ++srvReqId;',
      '      log({ kind: "sentReq", tag: "ke_safe_memory", id: safeMemId });',
      '      send({ jsonrpc: "2.0", id: safeMemId, method: "session/request_permission", params: { sessionId: "parent-iso-1", toolCall: { toolCallId: "ke-mem", name: "mcp_tboat-memory_save_memory", kind: "other", rawInput: { title: "Fact", content: "Details" } }, options: [{ optionId: "allow_once", kind: "allow_once" }] } });',
      '      setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: {} }), 45);',
      '      return;',
      '    }',
      '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '    return;',
      '  }',
      '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '});'
    ].join('\n'),
    'utf8'
  )
  await chmod(fakeAgy, 0o755)

  const adapter = new AgyAcpAdapter(
    () => DEFAULT_APP_SETTINGS,
    () => fakeAgy,
    () => ({
      codexHomeDir: path.join(tmpDir, 'c-home'),
      agyGeminiDir: path.join(tmpDir, 'a-home'),
      agyAppDataDirName: 'a-data'
    })
  )
  t.after(async () => {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  const subagentMcp: SubagentMcpConfig = {
    baseUrl: 'http://127.0.0.1:4901',
    mcpUrl: 'http://127.0.0.1:4901/mcp',
    token: 'tok-acp-iso-1',
    maxDepth: 1,
    currentDepth: 0
  }
  const knowledgeMcp: LocalKnowledgeMcpConfig = {
    baseUrl: 'http://127.0.0.1:4902',
    memoryMcpUrl: 'http://127.0.0.1:4902/memory/mcp',
    skillMcpUrl: 'http://127.0.0.1:4902/skill/mcp',
    token: 'tok-know-1',
    allowPersonal: true,
    mode: 'personal_only'
  }

  // Turn 1: warm
  await adapter.sendTurn({
    sessionId: 'acp-iso-sess',
    messageId: 'm1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp,
    knowledgeMcp,
    text: 'warm',
    callbacks: { onExternalThreadId: () => undefined, onEvent: () => undefined }
  })

  // While live-child-1 is STILL running, runForkedTurn MUST refuse BEFORE issuing session/fork!
  const blockedForkRes = await adapter.runForkedTurn({
    parentSessionId: 'acp-iso-sess',
    cwd: ws,
    prompt: 'blocked while child active',
    mcpEnv: null,
    subagentMcp,
    knowledgeMcp,
    timeoutMs: 120
  })
  assert.equal(blockedForkRes.ok, false, 'runForkedTurn must refuse while a native child is still active')
  const preSettleLog = (await readFile(logFile, 'utf8').catch(() => ''))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { kind: string })
  assert.equal(
    preSettleLog.some((r) => r.kind === 'forkCall'),
    false,
    'runForkedTurn must refuse before calling session/fork while live-child-1 is running'
  )

  // Turn 2: settle live-child-1 so runForkedTurn is allowed to proceed
  await adapter.sendTurn({
    sessionId: 'acp-iso-sess',
    messageId: 'm1b',
    cwd: ws,
    externalThreadId: 'parent-iso-1',
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp,
    knowledgeMcp,
    text: 'settle child',
    callbacks: { onExternalThreadId: () => undefined, onEvent: () => undefined }
  })

  // Timed-out fork records abandoned-fork-1 in rt.abandonedForkIds
  const forkRes = await adapter.runForkedTurn({
    parentSessionId: 'acp-iso-sess',
    cwd: ws,
    prompt: 'hang',
    mcpEnv: null,
    subagentMcp,
    knowledgeMcp,
    timeoutMs: 60
  })
  assert.equal(forkRes.ok, false)
  const postSettleLog = (await readFile(logFile, 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { kind: string })
  assert.equal(
    postSettleLog.some((r) => r.kind === 'forkCall'),
    true,
    'After settling live-child-1, runForkedTurn must invoke session/fork'
  )

  // Turn 2: normal turn with late abandoned-fork-1 bleed + tboat-subagent auto-approve
  const turn2Events: AgentStreamEvent[] = []
  await adapter.sendTurn({
    sessionId: 'acp-iso-sess',
    messageId: 'm2',
    cwd: ws,
    externalThreadId: 'parent-iso-1',
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp,
    knowledgeMcp,
    text: 'normal',
    callbacks: {
      onExternalThreadId: () => undefined,
      onEvent: (ev) => turn2Events.push(ev)
    }
  })

  const turn2Text = turn2Events
    .filter((e): e is Extract<AgentStreamEvent, { type: 'text_delta' }> => e.type === 'text_delta')
    .map((e) => e.delta)
    .join('')
  assert.equal(turn2Text, 'CLEAN_NORMAL', 'Abandoned fork updates must NOT bleed into parent turn')
  assert.equal(
    turn2Events.some((e) => e.type === 'subagent_updated' && e.agent.id === 'abandoned-fork-1'),
    false,
    'Abandoned fork must never be registered as a subagent'
  )
  assert.equal(
    turn2Events.filter((e) => e.type === 'approval_requested').length,
    0,
    'Neither abandoned fork permission nor normal tboat-subagent auto-approved call should prompt UI'
  )

  // Turn 3: knowledgeExtractionOnly turn
  const turn3Events: AgentStreamEvent[] = []
  await adapter.sendTurn({
    sessionId: 'acp-iso-sess',
    messageId: 'm3',
    cwd: ws,
    externalThreadId: 'parent-iso-1',
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp,
    knowledgeMcp,
    knowledgeExtractionOnly: true,
    preserveWarmSessionMode: true,
    text: 'extract',
    callbacks: {
      onExternalThreadId: () => undefined,
      onEvent: (ev) => turn3Events.push(ev)
    }
  })
  assert.equal(turn3Events.filter((e) => e.type === 'approval_requested').length, 0)

  const lines = (await readFile(logFile, 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { kind: string; tag?: string; id: number; result?: { outcome?: { outcome?: string } } })
  const reqIdByTag = new Map<string, number>()
  const respById = new Map<number, string | undefined>()
  for (const row of lines) {
    if (row.kind === 'sentReq' && row.tag) reqIdByTag.set(row.tag, row.id)
    if (row.kind === 'clientResponse') respById.set(row.id, row.result?.outcome?.outcome)
  }

  assert.equal(respById.get(reqIdByTag.get('fork_perm')!), 'cancelled')
  assert.equal(respById.get(reqIdByTag.get('normal_subagent_mcp')!), 'selected')
  assert.equal(respById.get(reqIdByTag.get('ke_child_perm')!), 'cancelled')
  assert.equal(respById.get(reqIdByTag.get('ke_subagent_mcp')!), 'cancelled')
  assert.equal(respById.get(reqIdByTag.get('ke_safe_memory')!), 'selected')
})

// ═════════════════════════════════════════════════════════════════════════════
// 3. CODEX ADAPTER (codex-adapter.ts)
// ═════════════════════════════════════════════════════════════════════════════

test('Codex fake app-server round-trip: thread/started filter, collabAgentToolCall/subAgentActivity, child trace/prompts/serverRequest/resolved, cancelSubagent, readSubagentTrace', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-subagent-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })
  const fakeCodex = path.join(tmpDir, 'fake-codex.cjs')
  const logFile = path.join(tmpDir, 'codex-rpc.log')

  await writeFile(
    fakeCodex,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "const readline = require('node:readline');",
      `const logFile = ${JSON.stringify(logFile)};`,
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'const log = (o) => fs.appendFileSync(logFile, JSON.stringify(o) + "\\n");',
      'let srvReqId = 500;',
      'const pending = new Map();',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.id !== undefined && !msg.method) {',
      '    log({ kind: "clientResponse", id: msg.id, result: msg.result });',
      '    const cb = pending.get(msg.id);',
      '    if (cb) { pending.delete(msg.id); cb(msg.result); }',
      '    return;',
      '  }',
      '  log({ kind: "request", method: msg.method, params: msg.params });',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "thread/start") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "parent-thr" } } });',
      '  if (msg.method === "thread/resume") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId } } });',
      '  if (msg.method === "thread/unsubscribe") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "turn/interrupt") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "thread/read") {',
      '    if (msg.params.threadId === "child-codex-1") {',
      '      return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "child-codex-1", turns: [{ id: "ct-1", items: [{ id: "r1", type: "reasoning", summary: ["Inspect auth"] }, { id: "c1", type: "commandExecution", command: "npm test", status: "completed", aggregatedOutput: "ok" }, { id: "a1", type: "agentMessage", text: "Hydrated answer" }] }] } } });',
      '    }',
      '    // Fallback path: turns empty -> triggers thread/items/list pagination',
      '    return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId, turns: [] } } });',
      '  }',
      '  if (msg.method === "thread/items/list") {',
      '    if (!msg.params.cursor) {',
      '      return send({ jsonrpc: "2.0", id: msg.id, result: { data: [{ item: { id: "fb-1", type: "agentMessage", text: "Page 1" } }], nextCursor: "p2" } });',
      '    }',
      '    return send({ jsonrpc: "2.0", id: msg.id, result: { data: [{ item: { id: "fb-2", type: "agentMessage", text: "Page 2" } }], nextCursor: null } });',
      '  }',
      '  if (msg.method === "turn/start") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "parent-turn-1" } } });',
      '    // 1. Valid thread_spawn child + rejected compact / memory_consolidation / review / forkedFromId threads',
      '    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "child-codex-1", name: "Scout", cwd: "/tmp/ws", model: "gpt-5-codex", status: { type: "active", activeFlags: [] }, source: { subAgent: { thread_spawn: { parent_thread_id: "parent-thr", agent_nickname: "Scout", agent_role: "researcher" } } } } } });',
      '    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "bad-compact", source: { subAgent: "compact" }, parentThreadId: "parent-thr" } } });',
      '    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "bad-memory", source: { subAgent: "memory_consolidation" }, parentThreadId: "parent-thr" } } });',
      '    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "bad-review", source: { subAgent: "review" }, parentThreadId: "parent-thr" } } });',
      '    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "bad-fork", forkedFromId: "parent-thr", source: { subAgent: { thread_spawn: { parent_thread_id: "parent-thr" } } } } } });',
      '    // Ensure rejected threads stay completely silent even if they emit deltas/approvals',
      '    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "bad-compact", itemId: "bc1", delta: "SHOULD_NOT_APPEAR" } });',
      '    const badApprovalReqId = ++srvReqId;',
      '    log({ kind: "sentReq", tag: "bad_compact_perm", id: badApprovalReqId });',
      '    send({ jsonrpc: "2.0", id: badApprovalReqId, method: "item/permissions/requestApproval", params: { threadId: "bad-compact", permissions: { network: true } } });',
      '    // 2. collabAgentToolCall (spawnAgent -> triggers thread/resume) & subAgentActivity',
      '    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "parent-thr", item: { id: "collab-1", type: "collabAgentToolCall", tool: "spawnAgent", prompt: "Audit tests", model: "gpt-5-codex", receiverThreadIds: ["child-codex-2"], agentsStates: { "child-codex-2": { status: "running" } } } } });',
      '    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "parent-thr", item: { id: "act-1", type: "subAgentActivity", agentThreadId: "child-codex-3", kind: "started", agentPath: "CancelTarget", model: "gpt-5-codex" } } });',
      '    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "child-codex-3", turn: { id: "ct-3" } } });',
      '    // 3. Child-1 live trace: turn/started, reasoning, text, commandExecution, plan, status, tokenUsage (ignored)',
      '    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "child-codex-1", turn: { id: "ct-1" } } });',
      '    send({ jsonrpc: "2.0", method: "item/reasoning/summaryTextDelta", params: { threadId: "child-codex-1", itemId: "cr-1", delta: "Analyzing codebase" } });',
      '    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "child-codex-1", item: { id: "cc-1", type: "commandExecution", command: "rg TODO" } } });',
      '    send({ jsonrpc: "2.0", method: "item/commandExecution/outputDelta", params: { threadId: "child-codex-1", itemId: "cc-1", delta: "src/a.ts:1: TODO" } });',
      '    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "child-codex-1", item: { id: "cc-1", type: "commandExecution", command: "rg TODO", status: "completed", aggregatedOutput: "src/a.ts:1: TODO" } } });',
      '    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "child-codex-1", itemId: "cm-1", delta: "Found 1 TODO" } });',
      '    send({ jsonrpc: "2.0", method: "turn/plan/updated", params: { threadId: "child-codex-1", plan: [{ step: "Inspect TODOs", status: "completed" }] } });',
      '    send({ jsonrpc: "2.0", method: "thread/status/changed", params: { threadId: "child-codex-1", status: { type: "active", activeFlags: ["waitingOnApproval"] } } });',
      '    send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId: "child-codex-1", tokenUsage: { modelContextWindow: 128000, last: { totalTokens: 77777 } } } });',
      '    // 4. Child-1 server requests: permissions (allow_always -> scope:session), commandExecution, requestUserInput, plus serverRequest/resolved',
      '    const permReqId = ++srvReqId;',
      '    log({ kind: "sentReq", tag: "child1_perm", id: permReqId });',
      '    send({ jsonrpc: "2.0", id: permReqId, method: "item/permissions/requestApproval", params: { threadId: "child-codex-1", reason: "Need network access", permissions: { network: { enabled: true } } } });',
      '    const cmdReqId = ++srvReqId;',
      '    log({ kind: "sentReq", tag: "child1_cmd", id: cmdReqId });',
      '    send({ jsonrpc: "2.0", id: cmdReqId, method: "item/commandExecution/requestApproval", params: { threadId: "child-codex-1", itemId: "cmd-a", command: "npm run lint" } });',
      '    const inputReqId = ++srvReqId;',
      '    log({ kind: "sentReq", tag: "child1_input", id: inputReqId });',
      '    send({ jsonrpc: "2.0", id: inputReqId, method: "item/tool/requestUserInput", params: { threadId: "child-codex-1", questions: [{ id: "q1", header: "Storage", question: "Which DB?", options: [{ label: "SQLite" }, { label: "Postgres" }] }] } });',
      '    const remoteResolvedReqId = ++srvReqId;',
      '    log({ kind: "sentReq", tag: "child1_remote_resolved", id: remoteResolvedReqId });',
      '    send({ jsonrpc: "2.0", id: remoteResolvedReqId, method: "item/commandExecution/requestApproval", params: { threadId: "child-codex-1", itemId: "cmd-remote", command: "echo remote-cancel" } });',
      '    const cancelChildPermId = ++srvReqId;',
      '    log({ kind: "sentReq", tag: "child3_cancel_perm", id: cancelChildPermId });',
      '    send({ jsonrpc: "2.0", id: cancelChildPermId, method: "item/commandExecution/requestApproval", params: { threadId: "child-codex-3", itemId: "cmd-c3", command: "sleep 999" } });',
      '    setTimeout(() => {',
      '      send({ jsonrpc: "2.0", method: "serverRequest/resolved", params: { threadId: "child-codex-1", requestId: remoteResolvedReqId } });',
      '    }, 30);',
      '    let answered = 0;',
      '    const onPromptAnswered = () => {',
      '      answered += 1;',
      '      if (answered < 4) return;',
      '      // Child-1 finishes turn FIRST -> parent MUST remain active and finish cleanly later!',
      '      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "child-codex-1", turn: { id: "ct-1", status: "completed" } } });',
      '      setTimeout(() => {',
      '        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "parent-thr", itemId: "pm-1", delta: "PARENT_STILL_ACTIVE_AND_DONE" } });',
      '        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "parent-thr", turn: { id: "parent-turn-1", status: "completed" } } });',
      '      }, 45);',
      '    };',
      '    pending.set(permReqId, onPromptAnswered);',
      '    pending.set(cmdReqId, onPromptAnswered);',
      '    pending.set(inputReqId, onPromptAnswered);',
      '    pending.set(cancelChildPermId, onPromptAnswered);',
      '    return;',
      '  }',
      '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '});'
    ].join('\n'),
    'utf8'
  )
  await chmod(fakeCodex, 0o755)

  const adapter = new CodexAppServerAdapter(
    () => DEFAULT_APP_SETTINGS,
    () => fakeCodex,
    () => ({
      codexHomeDir: path.join(tmpDir, 'c-home'),
      agyGeminiDir: path.join(tmpDir, 'a-home'),
      agyAppDataDirName: 'a-data'
    })
  )
  t.after(async () => {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  const events: AgentStreamEvent[] = []
  let child1PermApprovalId: string | null = null
  let child1CmdApprovalId: string | null = null
  let child1RemoteApprovalId: string | null = null
  let child1QuestionId: string | null = null
  let child3ApprovalId: string | null = null
  let parentDone = false

  const turnPromise = adapter.sendTurn({
    sessionId: 'codex-s1',
    messageId: 'msg-c-1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'Spawn codex subagents',
    callbacks: {
      onExternalThreadId: () => undefined,
      onEvent: (ev) => {
        events.push(ev)
        if (ev.type === 'approval_requested') {
          if (ev.subagentId === 'child-codex-1') {
            if (ev.approval.summary === 'Need network access') child1PermApprovalId = ev.approval.approvalId
            if (ev.approval.command === 'npm run lint') child1CmdApprovalId = ev.approval.approvalId
            if (ev.approval.command === 'echo remote-cancel') child1RemoteApprovalId = ev.approval.approvalId
          }
          if (ev.subagentId === 'child-codex-3') {
            child3ApprovalId = ev.approval.approvalId
          }
        }
        if (ev.type === 'ask_question_requested' && ev.subagentId === 'child-codex-1') {
          child1QuestionId = ev.question.questionId
        }
        if (ev.type === 'turn_completed') {
          parentDone = true
        }
      }
    }
  })

  await waitFor(
    () =>
      Boolean(
        child1PermApprovalId &&
          child1CmdApprovalId &&
          child1RemoteApprovalId &&
          child1QuestionId &&
          child3ApprovalId
      ),
    3000,
    'all Codex child prompts to arrive'
  )

  // Wait for serverRequest/resolved to automatically clear child1RemoteApprovalId
  await waitFor(
    () =>
      events.some(
        (e) =>
          e.type === 'approval_resolved' &&
          e.subagentId === 'child-codex-1' &&
          e.approvalId === child1RemoteApprovalId &&
          e.status === 'denied'
      ),
    2000,
    'serverRequest/resolved clearing pending child approval'
  )

  // Cancel child-codex-3 via cancelSubagent -> must call turn/interrupt(ct-3) and cancel its pending approval
  await adapter.cancelSubagent('codex-s1', 'child-codex-3')

  // Answer child-codex-1 permissions (allow_always -> scope: 'session'), command (allow_once), and question
  assert.equal((await adapter.respondApproval('codex-s1', child1PermApprovalId!, 'allow_always')).ok, true)
  assert.equal((await adapter.respondApproval('codex-s1', child1CmdApprovalId!, 'allow_once')).ok, true)
  assert.equal(
    (await adapter.respondAskQuestion('codex-s1', child1QuestionId!, { freeText: 'SQLite' })).ok,
    true
  )

  // Verify child-codex-1 completed BEFORE parent turn completed!
  await waitFor(
    () =>
      events.some(
        (e) => e.type === 'subagent_updated' && e.agent.id === 'child-codex-1' && e.agent.status === 'completed'
      ),
    2000,
    'child-codex-1 turn/completed'
  )
  assert.equal(parentDone, false, 'Child turn/completed must NEVER end the active parent turn')

  await turnPromise
  assert.equal(parentDone, true)

  // Verify readSubagentTrace (direct thread/read turns AND thread/items/list fallback)
  const trace1 = await adapter.readSubagentTrace('codex-s1', 'child-codex-1')
  assert.ok(trace1 && trace1.length >= 3, 'readSubagentTrace must map reasoning, commandExecution, and agentMessage')
  assert.ok(trace1.some((b) => b.type === 'thinking' && b.text.includes('Inspect auth')))
  assert.ok(trace1.some((b) => b.type === 'tool_call' && b.output?.includes('ok')))
  assert.ok(trace1.some((b) => b.type === 'text' && b.text.includes('Hydrated answer')))

  const traceFallback = await adapter.readSubagentTrace('codex-s1', 'child-codex-2')
  assert.ok(traceFallback && traceFallback.length === 2, 'readSubagentTrace must paginate thread/items/list fallback')
  assert.ok(traceFallback.some((b) => b.type === 'text' && b.text === 'Page 1'))
  assert.ok(traceFallback.some((b) => b.type === 'text' && b.text === 'Page 2'))

  // Assertions on emitted events
  const registeredIds = new Set(
    events
      .filter((e): e is Extract<AgentStreamEvent, { type: 'subagent_updated' }> => e.type === 'subagent_updated')
      .map((e) => e.agent.id)
  )
  assert.ok(registeredIds.has('child-codex-1'))
  assert.ok(registeredIds.has('child-codex-2'))
  assert.ok(registeredIds.has('child-codex-3'))
  for (const rejected of ['bad-compact', 'bad-memory', 'bad-review', 'bad-fork']) {
    assert.equal(registeredIds.has(rejected), false, `Thread ${rejected} must be rejected`)
  }

  assert.equal(
    events.some((e) => e.type === 'text_delta' && e.delta.includes('SHOULD_NOT_APPEAR')),
    false
  )
  assert.equal(
    events.filter((e) => e.type === 'usage_updated').length,
    0,
    'Child thread/tokenUsage/updated must be ignored'
  )
  assert.ok(events.some((e) => e.type === 'thinking_delta' && e.subagentId === 'child-codex-1'))
  assert.ok(events.some((e) => e.type === 'tool_call_started' && e.subagentId === 'child-codex-1' && e.blockId === 'cc-1'))
  assert.ok(events.some((e) => e.type === 'tool_call_delta' && e.subagentId === 'child-codex-1' && e.delta.includes('src/a.ts')))
  assert.ok(events.some((e) => e.type === 'tool_call_completed' && e.subagentId === 'child-codex-1' && e.blockId === 'cc-1'))
  assert.ok(events.some((e) => e.type === 'text_delta' && e.subagentId === 'child-codex-1' && e.delta === 'Found 1 TODO'))
  assert.ok(events.some((e) => e.type === 'plan_updated' && e.subagentId === 'child-codex-1' && e.planSteps[0]?.content === 'Inspect TODOs'))
  assert.ok(events.some((e) => e.type === 'subagent_updated' && e.agent.id === 'child-codex-1' && e.agent.status === 'requires_action'))
  assert.ok(events.some((e) => e.type === 'subagent_updated' && e.agent.id === 'child-codex-3' && e.agent.status === 'cancelled'))
  assert.ok(events.some((e) => e.type === 'text_delta' && !e.subagentId && e.delta === 'PARENT_STILL_ACTIVE_AND_DONE'))

  // Wire-level verification against fake Codex RPC log
  const rows = (await readFile(logFile, 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { kind: string; tag?: string; id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> })

  const reqByTag = new Map<string, number>()
  const respById = new Map<number, Record<string, unknown>>()
  for (const r of rows) {
    if (r.kind === 'sentReq' && r.tag && r.id !== undefined) reqByTag.set(r.tag, r.id)
    if (r.kind === 'clientResponse' && r.id !== undefined && r.result) respById.set(r.id, r.result)
  }

  // item/permissions/requestApproval returns exact { permissions, scope } shape!
  assert.deepEqual(respById.get(reqByTag.get('child1_perm')!), {
    permissions: { network: { enabled: true } },
    scope: 'session'
  })
  // Rejected compact thread permission returns empty permissions {}
  assert.deepEqual(respById.get(reqByTag.get('bad_compact_perm')!), { permissions: {} })
  // Child command approval returns { decision: 'accept' }
  assert.deepEqual(respById.get(reqByTag.get('child1_cmd')!), { decision: 'accept' })
  // Child requestUserInput returns { answers: { q1: { answers: ['SQLite'] } } }
  assert.deepEqual(respById.get(reqByTag.get('child1_input')!), {
    answers: { q1: { answers: ['SQLite'] } }
  })
  // collabAgentToolCall triggered thread/resume({ threadId: 'child-codex-2', excludeTurns: true })
  assert.ok(
    rows.some(
      (r) =>
        r.kind === 'request' &&
        r.method === 'thread/resume' &&
        r.params?.threadId === 'child-codex-2' &&
        r.params?.excludeTurns === true
    ),
    'collabAgentToolCall must subscribe via thread/resume with excludeTurns: true'
  )
  // cancelSubagent triggered turn/interrupt for child-codex-3
  assert.ok(
    rows.some(
      (r) =>
        r.kind === 'request' &&
        r.method === 'turn/interrupt' &&
        r.params?.threadId === 'child-codex-3' &&
        r.params?.turnId === 'ct-3'
    ),
    'cancelSubagent must send turn/interrupt for child activeTurnId'
  )
})

test('Codex isolation regression: late forked thread notifications/approvals dropped/declined and tboat_subagent MCP config injected without leaking TBOAT_SUBAGENT_TOKEN into shell_environment_policy', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-iso-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })
  const fakeCodex = path.join(tmpDir, 'fake-codex-iso.cjs')
  const spawnLog = path.join(tmpDir, 'codex-spawn.json')
  const rpcLog = path.join(tmpDir, 'codex-iso-rpc.log')

  await writeFile(
    fakeCodex,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "const readline = require('node:readline');",
      `fs.writeFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ argv: process.argv.slice(2), hasTokenEnv: Boolean(process.env.TBOAT_SUBAGENT_TOKEN), tokenEnv: process.env.TBOAT_SUBAGENT_TOKEN || null }));`,
      `const rpcLog = ${JSON.stringify(rpcLog)};`,
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'let sawFork = false;',
      'let srvId = 9000;',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.id !== undefined && !msg.method) {',
      '    fs.appendFileSync(rpcLog, JSON.stringify({ clientResponse: msg }) + "\\n");',
      '    return;',
      '  }',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "thread/start") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "parent-iso-thr" } } });',
      '  if (msg.method === "thread/fork") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "fork-late-thr" } } });',
      '  if (msg.method === "turn/start") {',
      '    if (msg.params.threadId === "fork-late-thr") {',
      '      sawFork = true;',
      '      return send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t-fork" } } });',
      '    }',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t-parent" } } });',
      '    if (sawFork) {',
      '      setTimeout(() => {',
      '        send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "fork-late-thr", source: { subAgent: { thread_spawn: { parent_thread_id: "parent-iso-thr" } } } } } });',
      '        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "fork-late-thr", itemId: "s1", delta: "STALE_FORK" } });',
      '        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "fork-late-thr", turn: { id: "t-fork", status: "completed" } } });',
      '        send({ jsonrpc: "2.0", id: ++srvId, method: "item/permissions/requestApproval", params: { threadId: "fork-late-thr", permissions: { network: true } } });',
      '      }, 15);',
      '      setTimeout(() => {',
      '        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "parent-iso-thr", itemId: "p2", delta: "CLEAN_PARENT" } });',
      '        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "parent-iso-thr", turn: { id: "t-parent", status: "completed" } } });',
      '      }, 50);',
      '    } else {',
      '      setImmediate(() => {',
      '        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "parent-iso-thr", itemId: "p1", delta: "WARM" } });',
      '        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "parent-iso-thr", turn: { id: "t-parent", status: "completed" } } });',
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

  const adapter = new CodexAppServerAdapter(
    () => DEFAULT_APP_SETTINGS,
    () => fakeCodex,
    () => ({
      codexHomeDir: path.join(tmpDir, 'c-home'),
      agyGeminiDir: path.join(tmpDir, 'a-home'),
      agyAppDataDirName: 'a-data'
    })
  )
  t.after(async () => {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  const secretToken = 'super-secret-subagent-token-xyz987'
  const subagentMcp: SubagentMcpConfig = {
    baseUrl: 'http://127.0.0.1:4922',
    mcpUrl: 'http://127.0.0.1:4922/mcp',
    token: secretToken,
    maxDepth: 1,
    currentDepth: 0
  }

  await adapter.sendTurn({
    sessionId: 'codex-iso-1',
    messageId: 'mc-1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: { TBOAT_MCP_URL: 'http://127.0.0.1:4999/mcp', TBOAT_MCP_TOKEN: 'board-tok' },
    subagentMcp,
    text: 'warm',
    callbacks: { onExternalThreadId: () => undefined, onEvent: () => undefined }
  })

  // Check spawn argv & env for tboat_subagent wiring and zero token leak into shell_environment_policy
  const spawnMeta = JSON.parse(await readFile(spawnLog, 'utf8')) as {
    argv: string[]
    hasTokenEnv: boolean
    tokenEnv: string | null
  }
  const joinedArgv = spawnMeta.argv.join(' ')
  assert.ok(joinedArgv.includes('mcp_servers.tboat_subagent.url="http://127.0.0.1:4922/mcp"'))
  assert.ok(joinedArgv.includes('mcp_servers.tboat_subagent.bearer_token_env_var="TBOAT_SUBAGENT_TOKEN"'))
  assert.ok(joinedArgv.includes('mcp_servers.tboat_subagent.tool_timeout_sec=360'))
  assert.equal(spawnMeta.hasTokenEnv, true)
  assert.equal(spawnMeta.tokenEnv, secretToken)
  assert.equal(
    joinedArgv.includes('shell_environment_policy.set.TBOAT_SUBAGENT_TOKEN'),
    false,
    'TBOAT_SUBAGENT_TOKEN must NOT be leaked into shell_environment_policy.set'
  )
  assert.equal(
    joinedArgv.includes(secretToken),
    false,
    'Subagent Bearer token value must NEVER appear in CLI argv'
  )

  // Timeout fork & verify late fork events/approvals stay blocked
  const forkOut = await adapter.runForkedTurn({
    parentSessionId: 'codex-iso-1',
    cwd: ws,
    prompt: 'fork timeout',
    mcpEnv: { TBOAT_MCP_URL: 'http://127.0.0.1:4999/mcp', TBOAT_MCP_TOKEN: 'board-tok' },
    subagentMcp,
    timeoutMs: 60
  })
  assert.equal(forkOut.ok, false)

  const parentEvents: AgentStreamEvent[] = []
  await adapter.sendTurn({
    sessionId: 'codex-iso-1',
    messageId: 'mc-2',
    cwd: ws,
    externalThreadId: 'parent-iso-thr',
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: { TBOAT_MCP_URL: 'http://127.0.0.1:4999/mcp', TBOAT_MCP_TOKEN: 'board-tok' },
    subagentMcp,
    text: 'after fork',
    callbacks: {
      onExternalThreadId: () => undefined,
      onEvent: (ev) => parentEvents.push(ev)
    }
  })

  const parentText = parentEvents
    .filter((e): e is Extract<AgentStreamEvent, { type: 'text_delta' }> => e.type === 'text_delta')
    .map((e) => e.delta)
    .join('')
  assert.equal(parentText, 'CLEAN_PARENT')
  assert.equal(parentEvents.some((e) => e.type === 'subagent_updated' && e.agent.id === 'fork-late-thr'), false)
  assert.equal(parentEvents.filter((e) => e.type === 'approval_requested').length, 0)

  const rpcRows = (await readFile(rpcLog, 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { clientResponse?: { result?: Record<string, unknown> } })
  assert.deepEqual(rpcRows[0]?.clientResponse?.result, { permissions: {} })
})

// ═════════════════════════════════════════════════════════════════════════════
// 4. TBOAT SUBAGENT MCP SERVER & LOCAL AGENT ENGINE
// ═════════════════════════════════════════════════════════════════════════════

test('SubagentMcpServer HTTP JSON-RPC auth, methods, Mcp-Session-Id, static 11-tool catalog, and ref-counted withReadOnlyFreeze', async (t) => {
  const ctx = await setupEngineWithSubagentMcp()
  t.after(() => ctx.cleanup())

  const parent = await ctx.engine.createSession({ agentType: 'codex', title: 'Root' })
  const rootCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: parent.id,
    rootSessionId: parent.id,
    depth: 0,
    maxDepth: 1,
    ancestorIds: []
  })
  assert.ok(rootCfg)

  // Missing Authorization -> 401
  const noAuthRes = await fetch(rootCfg.mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  })
  assert.equal(noAuthRes.status, 401)
  assert.ok(noAuthRes.headers.get('www-authenticate')?.includes('Bearer'))

  // Invalid Bearer token -> 401
  const badAuthRes = await fetch(rootCfg.mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  })
  assert.equal(badAuthRes.status, 401)

  // GET -> 405
  const getRes = await fetch(rootCfg.mcpUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${rootCfg.token}` }
  })
  assert.equal(getRes.status, 405)
  assert.equal(getRes.headers.get('allow'), 'POST, DELETE')

  // POST initialize -> 200 with Mcp-Session-Id
  const initRes = await callMcpRpc(rootCfg.mcpUrl, rootCfg.token, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' }
  })
  assert.equal(initRes.httpStatus, 200)
  const mcpSessionId = initRes.headers.get('mcp-session-id')
  assert.ok(mcpSessionId && mcpSessionId.length > 0, 'initialize must return Mcp-Session-Id header')

  // DELETE -> 204
  const delRes = await fetch(rootCfg.mcpUrl, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${rootCfg.token}`,
      'Mcp-Session-Id': mcpSessionId
    }
  })
  assert.equal(delRes.status, 204)

  // Depth-filtered deterministic tools/list (root=12 parent tools, leaf=2 child tools, intermediate=all 14 tools)
  const listRootRes = await callMcpRpc(rootCfg.mcpUrl, rootCfg.token, 'tools/list')
  assert.equal(listRootRes.httpStatus, 200)
  const rootListedNames = (listRootRes.rpc.result?.tools ?? []).map((tool) => tool.name)
  assert.equal(rootListedNames.length, 12, 'Depth-0 root must expose 12 parent tools')
  assert.equal(rootListedNames.includes('subagent_ask_parent'), false)
  assert.equal(rootListedNames.includes('subagent_report_done'), false)
  assert.deepEqual(
    rootListedNames,
    SUBAGENT_MCP_TOOL_NAMES.filter((n) => n !== 'subagent_ask_parent' && n !== 'subagent_report_done')
  )

  const leafChild = await ctx.engine.createSession({
    agentType: 'codex',
    title: 'Leaf Child',
    sessionRole: 'subagent',
    subagentMeta: {
      parentSessionId: parent.id,
      parentMessageId: 'm-parent',
      subagentId: 'leaf-sub',
      depth: 1,
      isolation: 'shared'
    }
  })
  const leafCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: leafChild.id,
    rootSessionId: parent.id,
    depth: 1,
    maxDepth: 1,
    ancestorIds: [parent.id]
  })!
  const listLeafRes = await callMcpRpc(leafCfg.mcpUrl, leafCfg.token, 'tools/list')
  assert.equal(listLeafRes.httpStatus, 200)
  const leafListedNames = (listLeafRes.rpc.result?.tools ?? []).map((tool) => tool.name)
  assert.deepEqual(leafListedNames, ['subagent_ask_parent', 'subagent_report_done'])

  const intermediateChild = await ctx.engine.createSession({
    agentType: 'codex',
    title: 'Intermediate Child',
    sessionRole: 'subagent',
    subagentMeta: {
      parentSessionId: parent.id,
      parentMessageId: 'm-parent',
      subagentId: 'mid-sub',
      depth: 1,
      isolation: 'shared'
    }
  })
  const intermediateCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: intermediateChild.id,
    rootSessionId: parent.id,
    depth: 1,
    maxDepth: 2,
    ancestorIds: [parent.id]
  })!
  const listMidRes = await callMcpRpc(intermediateCfg.mcpUrl, intermediateCfg.token, 'tools/list')
  assert.equal(listMidRes.httpStatus, 200)
  const midListedNames = (listMidRes.rpc.result?.tools ?? []).map((tool) => tool.name)
  assert.equal(midListedNames.length, 14, 'Depth-1 intermediate (maxDepth=2) must expose all 14 tools')
  assert.deepEqual(midListedNames, [...SUBAGENT_MCP_TOOL_NAMES])

  // withReadOnlyFreeze blocks all mutating calls while allowing read-only calls, and ref-counts nesting
  await ctx.mcpServer.withReadOnlyFreeze(parent.id, async () => {
    assert.equal(ctx.mcpServer.isFrozen(parent.id), true)

    const enginesRes = await callSubagentTool(rootCfg.mcpUrl, rootCfg.token, 'subagent_list_engines')
    assert.equal(enginesRes.isError, false)
    assert.equal(enginesRes.data.ok, true)

    const listOwned = await callSubagentTool(rootCfg.mcpUrl, rootCfg.token, 'subagent_list')
    assert.equal(listOwned.isError, false)

    for (const [toolName, args] of [
      ['subagent_spawn', { engine: 'codex', title: 'Blocked', prompt: 'Nope' }],
      ['subagent_send', { subagent_id: 'any', message: 'Hi' }],
      ['subagent_stop', { subagent_id: 'any' }],
      ['subagent_reply', { question_id: 'q1', answer: 'Yes' }],
      ['subagent_ask_parent', { question: 'Why?' }],
      ['subagent_report_done', { outcome: 'succeeded', summary: 'Done' }]
    ] as const) {
      const res = await callSubagentTool(rootCfg.mcpUrl, rootCfg.token, toolName, { ...args })
      assert.equal(res.isError, true, `${toolName} must fail while frozen`)
      assert.equal(res.data.code, 'read_only_frozen')
    }

    // Nested freeze stays frozen after inner exits
    await ctx.mcpServer.withReadOnlyFreeze(parent.id, async () => {
      assert.equal(ctx.mcpServer.isFrozen(parent.id), true)
    })
    assert.equal(ctx.mcpServer.isFrozen(parent.id), true)
  })
  assert.equal(ctx.mcpServer.isFrozen(parent.id), false)
})

test('SubagentMcpServer cross-engine spawn, isolated Git worktree, non-Git clean error (no git init), idempotency, depth/concurrency guards, and 3-strike circuit breaker', async (t) => {
  const ctx = await setupEngineWithSubagentMcp({
    maxConcurrentChildren: 2,
    circuitBreakerThreshold: 3
  })
  t.after(() => ctx.cleanup())

  // 1. Non-Git workspace -> worktree request fails cleanly WITHOUT running git init
  const nonGitDir = path.join(ctx.root, 'plain-folder')
  await mkdir(nonGitDir, { recursive: true })
  await writeFile(path.join(nonGitDir, 'notes.txt'), 'plain\n', 'utf8')
  const nonGitParent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: nonGitDir,
    title: 'Non-Git Parent'
  })
  const nonGitCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: nonGitParent.id,
    rootSessionId: nonGitParent.id,
    depth: 0,
    maxDepth: 1,
    ancestorIds: []
  })!

  const nonGitSpawn = await callSubagentTool(nonGitCfg.mcpUrl, nonGitCfg.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Try Worktree',
    prompt: 'Edit notes',
    workspace: 'worktree'
  })
  assert.equal(nonGitSpawn.isError, true)
  assert.equal(nonGitSpawn.data.code, 'worktree_unavailable')
  assert.equal(nonGitSpawn.data.suggestion, 'workspace: "shared"')
  assert.equal(
    await pathExists(path.join(nonGitDir, '.git')),
    false,
    'Non-Git worktree check must NEVER run git init'
  )

  // 2. Real Git repo parent (with uncommitted edit to verify copyChanges: true)
  const repoDir = path.join(ctx.root, 'git-repo')
  await initTempGitRepo(repoDir)
  await writeFile(path.join(repoDir, 'app.ts'), 'export const value = 2 // uncommitted\n', 'utf8')

  const parent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Git Parent'
  })
  const parentCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: parent.id,
    rootSessionId: parent.id,
    depth: 0,
    maxDepth: 1,
    ancestorIds: []
  })!

  // subagent_list_engines discovers both codex & antigravity with models
  const enginesOut = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_list_engines')
  assert.equal(enginesOut.isError, false)
  const engines = enginesOut.data.engines as Array<{ engine: string; available: boolean; models: Array<{ id: string }> }>
  assert.ok(engines.some((e) => e.engine === 'codex' && e.available && e.models[0]?.id === 'gpt-5-codex'))
  assert.ok(engines.some((e) => e.engine === 'antigravity' && e.available && e.models[0]?.id === 'gemini-3-pro'))

  // Cross-engine spawn on antigravity with isolated Git worktree + request_id idempotency
  const spawnWt = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Agy Isolated Worker',
    role: 'implementer',
    prompt: 'Implement feature in worktree',
    workspace: 'worktree',
    request_id: 'spawn-wt-req-1'
  })
  assert.equal(spawnWt.isError, false)
  assert.equal(spawnWt.data.ok, true)
  assert.equal(spawnWt.data.engine, 'antigravity')
  assert.equal(spawnWt.data.workspace, 'worktree')
  const wtChildId = String(spawnWt.data.subagent_id)
  const wtWorkspacePath = String(spawnWt.data.workspace_path)
  assert.notEqual(wtWorkspacePath, repoDir)
  assert.ok(String(spawnWt.data.worktree_branch).startsWith('tboat/session-'))
  assert.equal(
    await readFile(path.join(wtWorkspacePath, 'app.ts'), 'utf8'),
    'export const value = 2 // uncommitted\n',
    'Isolated subagent worktree must inherit uncommitted working tree changes'
  )

  // Replay with same request_id returns cached payload without spawning a duplicate
  const spawnWtReplay = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Agy Isolated Worker',
    prompt: 'Implement feature in worktree',
    workspace: 'worktree',
    request_id: 'spawn-wt-req-1'
  })
  assert.equal(spawnWtReplay.isError, false)
  assert.equal(spawnWtReplay.data.subagent_id, wtChildId)
  assert.equal(spawnWtReplay.data.idempotent_replay, true)

  // Depth guard: child (depth=1, maxDepth=1) cannot spawn grandchildren
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(wtChildId), 2000, 'wtChild turn start')
  const childTurnMcp = ctx.agyAdapter.activeTurnBySession.get(wtChildId)!.params.subagentMcp
  assert.ok(childTurnMcp, 'Child turn must receive subagentMcp config')
  assert.equal(childTurnMcp.currentDepth, 1)
  assert.equal(childTurnMcp.maxDepth, 1)

  const depthBlocked = await callSubagentTool(childTurnMcp.mcpUrl, childTurnMcp.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Too Deep',
    prompt: 'Should fail depth guard'
  })
  assert.equal(depthBlocked.isError, true)
  assert.equal(depthBlocked.data.code, 'max_depth_reached')

  // Second concurrent child (codex, shared workspace) succeeds
  const spawnShared = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Codex Shared Worker',
    prompt: 'Read repo',
    workspace: 'shared'
  })
  assert.equal(spawnShared.isError, false)
  assert.equal(spawnShared.data.workspace, 'shared')
  assert.equal(spawnShared.data.workspace_path, repoDir)
  const sharedChildId = String(spawnShared.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(sharedChildId), 2000, 'sharedChild turn start')

  // 3rd concurrent active child hits maxConcurrentChildren=2
  const concurrencyBlocked = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Third Concurrent',
    prompt: 'Blocked by concurrency guard'
  })
  assert.equal(concurrencyBlocked.isError, true)
  assert.equal(concurrencyBlocked.data.code, 'max_concurrent_children')

  // 3-strike circuit breaker on a separate caller session whose engine.sendMessage fails on spawn
  const cbParent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Circuit Breaker Parent'
  })
  const cbCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: cbParent.id,
    rootSessionId: cbParent.id,
    depth: 0,
    maxDepth: 1,
    ancestorIds: []
  })!
  // Removing 'codex' from runtime adapters causes engine.sendMessage to return { ok: false } cleanly
  const adaptersMap = (ctx.engine as unknown as { adapters: Map<AgentKind, AgentAdapter> }).adapters
  adaptersMap.delete('codex')
  for (let i = 1; i <= 3; i++) {
    const failed = await callSubagentTool(cbCfg.mcpUrl, cbCfg.token, 'subagent_spawn', {
      engine: 'codex',
      title: `Fail ${i}`,
      prompt: `Attempt ${i}`
    })
    assert.equal(failed.isError, true)
    assert.equal(failed.data.code, 'spawn_failed')
  }
  const tripped = await callSubagentTool(cbCfg.mcpUrl, cbCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Fail 4',
    prompt: 'Should trip circuit breaker'
  })
  assert.equal(tripped.isError, true)
  assert.equal(tripped.data.code, 'circuit_broken')
  adaptersMap.set('codex', ctx.codexAdapter)
})

test('SubagentMcpServer event-driven subagent_wait, ask_parent/reply, report_done, list/status/read pagination, send (resume + interrupt), and recursive stop preserving worktree', async (t) => {
  const prevDepth = process.env.TBOAT_SUBAGENT_MAX_DEPTH
  process.env.TBOAT_SUBAGENT_MAX_DEPTH = '2'
  const ctx = await setupEngineWithSubagentMcp({ maxConcurrentChildren: 6 })
  t.after(async () => {
    if (prevDepth === undefined) delete process.env.TBOAT_SUBAGENT_MAX_DEPTH
    else process.env.TBOAT_SUBAGENT_MAX_DEPTH = prevDepth
    await ctx.cleanup()
  })

  const repoDir = path.join(ctx.root, 'wait-repo')
  await initTempGitRepo(repoDir)

  const parent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Coordinator'
  })
  const parentCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: parent.id,
    rootSessionId: parent.id,
    depth: 0,
    maxDepth: 2,
    ancestorIds: []
  })!

  // Spawn child-1 in isolated Git worktree
  const s1 = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Worker 1',
    role: 'backend',
    prompt: 'Implement API',
    workspace: 'worktree'
  })
  assert.equal(s1.isError, false)
  const child1Id = String(s1.data.subagent_id)
  const child1WtPath = String(s1.data.workspace_path)
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(child1Id), 2000, 'child1 turn 1')
  const child1Handle = ctx.agyAdapter.activeTurnBySession.get(child1Id)!
  const child1Mcp = child1Handle.params.subagentMcp!
  assert.ok(child1Mcp)

  // Emit structured trace blocks on child-1 (thinking + tool + text) for subagent_read pagination
  child1Handle.emit({
    type: 'thinking_delta',
    sessionId: child1Id,
    messageId: child1Handle.params.messageId,
    blockId: 'th-1',
    delta: 'Planning API routes'
  })
  child1Handle.emit({
    type: 'tool_call_started',
    sessionId: child1Id,
    messageId: child1Handle.params.messageId,
    blockId: 'tc-1',
    name: 'read_file',
    title: 'Read app.ts'
  })
  child1Handle.emit({
    type: 'tool_call_completed',
    sessionId: child1Id,
    messageId: child1Handle.params.messageId,
    blockId: 'tc-1',
    status: 'completed',
    output: 'export const value = 1'
  })
  child1Handle.emit({
    type: 'text_delta',
    sessionId: child1Id,
    messageId: child1Handle.params.messageId,
    blockId: 'tx-1',
    delta: 'Drafted route handler'
  })
  // Also emit a steering correction and nested native subagent on child-1 so subagent_read verifies both
  child1Handle.emit({
    type: 'steered',
    sessionId: child1Id,
    messageId: child1Handle.params.messageId,
    correction: {
      id: 'corr-steer-1',
      text: 'Remember to validate query params too',
      createdAt: new Date().toISOString()
    }
  })
  child1Handle.emit({
    type: 'subagent_updated',
    sessionId: child1Id,
    messageId: child1Handle.params.messageId,
    agent: {
      id: 'nested-nat-1',
      source: 'native',
      agentType: 'antigravity',
      title: 'Nested Helper',
      role: 'explorer',
      status: 'completed',
      message: 'Found route schema'
    }
  })

  // 1. Event-driven subagent_wait wakes immediately on waiting_approval
  const waitApprovalStart = Date.now()
  const waitApprovalPromise = callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_wait', {
    subagent_ids: [child1Id],
    mode: 'any',
    timeout_ms: 10000
  })
  setTimeout(() => {
    child1Handle.emit({
      type: 'approval_requested',
      sessionId: child1Id,
      messageId: child1Handle.params.messageId,
      approval: {
        id: 'app-c1',
        type: 'approval',
        approvalId: 'appr-c1',
        title: 'Run migration',
        summary: 'npx prisma migrate deploy',
        options: DEFAULT_APPROVAL_OPTIONS,
        status: 'pending'
      }
    })
  }, 30)
  const waitApprovalRes = await waitApprovalPromise
  assert.equal(waitApprovalRes.isError, false)
  assert.equal(waitApprovalRes.data.timed_out, false)
  assert.ok(Date.now() - waitApprovalStart < 3000, 'subagent_wait must wake immediately on approval')
  const appResults = waitApprovalRes.data.results as Array<Record<string, unknown>>
  assert.equal(appResults[0]?.status, 'waiting_approval')
  assert.equal((appResults[0]?.pending_approvals as unknown[]).length, 1)

  // Approve child-1 so it returns to running
  await ctx.engine.respondApproval(child1Id, 'appr-c1', 'allow_once')

  // 2. Event-driven subagent_wait wakes on waiting_parent + subagent_ask_parent / subagent_reply round-trip
  const waitParentQPromise = callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_wait', {
    subagent_ids: [child1Id],
    mode: 'any',
    timeout_ms: 10000
  })
  const askParentPromise = callSubagentTool(child1Mcp.mcpUrl, child1Mcp.token, 'subagent_ask_parent', {
    question: 'Return 404 or 422 on invalid ID?',
    options: ['404', '422'],
    timeout_ms: 10000
  })
  const waitParentQRes = await waitParentQPromise
  assert.equal(waitParentQRes.isError, false)
  assert.equal(waitParentQRes.data.timed_out, false)
  const pqResults = waitParentQRes.data.results as Array<{
    status: string
    pending_parent_question?: { question_id: string; question: string }
  }>
  assert.equal(pqResults[0]?.status, 'waiting_parent')
  const parentQuestionId = pqResults[0]?.pending_parent_question?.question_id
  assert.ok(parentQuestionId)

  const replyRes = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_reply', {
    question_id: parentQuestionId,
    answer: 'Return 422'
  })
  assert.equal(replyRes.isError, false)
  assert.equal(replyRes.data.delivered, true)

  const askParentOut = await askParentPromise
  assert.equal(askParentOut.isError, false)
  assert.equal(askParentOut.data.answered, true)
  assert.equal(askParentOut.data.answer, 'Return 422')

  // Edit a file inside child-1's isolated worktree to verify worktree diff summary in subagent_status
  await writeFile(path.join(child1WtPath, 'feature.ts'), 'export const ok = true\n', 'utf8')

  // 3. Event-driven subagent_wait wakes immediately on subagent_report_done
  const waitReportPromise = callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_wait', {
    subagent_ids: [child1Id],
    mode: 'all',
    timeout_ms: 10000
  })
  const reportRes = await callSubagentTool(child1Mcp.mcpUrl, child1Mcp.token, 'subagent_report_done', {
    outcome: 'succeeded',
    summary: 'API implemented with 422 validation',
    files_modified: ['feature.ts']
  })
  assert.equal(reportRes.isError, false)
  const waitReportRes = await waitReportPromise
  assert.equal(waitReportRes.isError, false)
  assert.equal(waitReportRes.data.timed_out, false)
  const repResults = waitReportRes.data.results as Array<{
    status: string
    report_done?: { outcome: string; summary: string }
  }>
  assert.equal(repResults[0]?.status, 'completed')
  assert.equal(repResults[0]?.report_done?.summary, 'API implemented with 422 validation')

  // Finish child-1's turn cleanly
  child1Handle.complete()

  // 4. Normal turn finish (without subagent_report_done) also wakes subagent_wait
  const s2 = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Worker 2',
    prompt: 'Quick check'
  })
  const child2Id = String(s2.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(child2Id), 2000, 'child2 turn')
  const child2Handle = ctx.codexAdapter.activeTurnBySession.get(child2Id)!

  const waitNormalDonePromise = callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_wait', {
    subagent_ids: [child2Id],
    mode: 'all',
    timeout_ms: 10000
  })
  setTimeout(() => {
    child2Handle.emit({
      type: 'text_delta',
      sessionId: child2Id,
      messageId: child2Handle.params.messageId,
      blockId: 'c2-txt',
      delta: 'Check passed cleanly'
    })
    child2Handle.complete()
  }, 25)
  const waitNormalDoneRes = await waitNormalDonePromise
  assert.equal(waitNormalDoneRes.isError, false)
  assert.equal(waitNormalDoneRes.data.timed_out, false)
  const normResults = waitNormalDoneRes.data.results as Array<{ status: string; latest_summary?: string }>
  assert.equal(normResults[0]?.status, 'completed')
  assert.ok(normResults[0]?.latest_summary?.includes('Check passed cleanly'))

  // 5. subagent_list, subagent_status (with worktree diff), and subagent_read cursor pagination
  const listOut = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_list')
  assert.equal(listOut.isError, false)
  const listedSubagents = listOut.data.subagents as Array<{ subagent_id: string; status: string }>
  assert.equal(listedSubagents.length, 2)
  assert.ok(listedSubagents.some((s) => s.subagent_id === child1Id && s.status === 'completed'))
  assert.ok(listedSubagents.some((s) => s.subagent_id === child2Id && s.status === 'completed'))
  const listActiveOnly = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_list', {
    include_finished: false
  })
  assert.equal((listActiveOnly.data.subagents as unknown[]).length, 0)

  const statusOut = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_status', {
    subagent_id: child1Id
  })
  assert.equal(statusOut.isError, false)
  const wtSummary = statusOut.data.worktree as { changed_paths?: string[]; branch?: string } | null
  assert.ok(wtSummary?.branch)
  assert.ok(wtSummary?.changed_paths?.includes('feature.ts'))

  const page1 = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_read', {
    subagent_id: child1Id,
    include_thinking: true,
    include_tool_calls: true,
    cursor: 0,
    limit: 2
  })
  assert.equal(page1.isError, false)
  assert.equal((page1.data.entries as unknown[]).length, 2)
  assert.equal(page1.data.has_more, true)
  assert.equal(page1.data.next_cursor, 2)

  const collected = [...(page1.data.entries as Array<Record<string, unknown>>)]
  assert.equal(typeof page1.data.next_cursor, 'number')
  let cursor = page1.data.next_cursor as number
  let hasMore = Boolean(page1.data.has_more)
  let iterations = 0
  while (hasMore) {
    iterations += 1
    assert.ok(iterations <= 20, 'subagent_read pagination must terminate cleanly')
    const nextPage = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_read', {
      subagent_id: child1Id,
      include_thinking: true,
      include_tool_calls: true,
      cursor,
      limit: 2
    })
    assert.equal(nextPage.isError, false)
    assert.equal(typeof nextPage.data.next_cursor, 'number', 'next_cursor must always be numeric')
    collected.push(...(nextPage.data.entries as Array<Record<string, unknown>>))
    cursor = nextPage.data.next_cursor as number
    hasMore = Boolean(nextPage.data.has_more)
  }
  assert.equal(cursor, page1.data.total_entries, 'Final numeric next_cursor must equal total_entries')
  assert.equal(collected.length, page1.data.total_entries)
  assert.ok(collected.some((e) => e.kind === 'thinking'))
  assert.ok(collected.some((e) => e.kind === 'tool_call'))
  assert.ok(collected.some((e) => e.kind === 'text'))
  assert.ok(
    collected.some(
      (e) =>
        e.kind === 'steering' &&
        e.correction_id === 'corr-steer-1' &&
        String(e.text ?? '').includes('validate query params')
    ),
    'subagent_read must include steering (msg.corrections) entries'
  )
  assert.ok(
    collected.some(
      (e) =>
        e.kind === 'subagent' &&
        e.subagent_id === 'nested-nat-1' &&
        e.title === 'Nested Helper' &&
        e.summary === 'Found route schema'
    ),
    'subagent_read must include nested subagent summary entries'
  )

  // 6. subagent_send: follow-up/resume on completed child-1 + request_id idempotency + interrupt while running
  const sendResume = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_send', {
    subagent_id: child1Id,
    message: 'Add unit tests too',
    request_id: 'send-req-1'
  })
  assert.equal(sendResume.isError, false)
  assert.equal(sendResume.data.delivery, 'sent')
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(child1Id), 2000, 'child1 resumed turn 2')

  const sendReplay = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_send', {
    subagent_id: child1Id,
    message: 'Add unit tests too',
    request_id: 'send-req-1'
  })
  assert.equal(sendReplay.data.idempotent_replay, true)

  const sendInterrupt = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_send', {
    subagent_id: child1Id,
    message: 'Pivot to integration tests',
    interrupt: true
  })
  assert.equal(sendInterrupt.isError, false)
  assert.equal(sendInterrupt.data.delivery, 'interrupted_and_sent')
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(child1Id), 2000, 'child1 interrupted turn 3')

  // 7. Recursive subagent_stop (depth 2: child-1 spawns grandchild -> stop child-1 stops both & preserves worktree!)
  const grandSpawn = await callSubagentTool(child1Mcp.mcpUrl, child1Mcp.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Grandchild Worker',
    prompt: 'Helper task',
    workspace: 'shared'
  })
  assert.equal(grandSpawn.isError, false)
  const grandId = String(grandSpawn.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(grandId), 2000, 'grandchild turn')

  const stopRes = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_stop', {
    subagent_id: child1Id
  })
  assert.equal(stopRes.isError, false)
  assert.equal(stopRes.data.status, 'cancelled')
  assert.equal(stopRes.data.worktree_preserved, true)
  assert.ok((stopRes.data.stopped_descendants as string[]).includes(grandId))
  assert.ok(ctx.agyAdapter.abortedSessions.includes(child1Id))
  assert.ok(ctx.codexAdapter.abortedSessions.includes(grandId))
  // Worktree directory & edited file MUST remain intact on disk!
  assert.equal(await pathExists(path.join(child1WtPath, 'feature.ts')), true)
  assert.equal(await readFile(path.join(child1WtPath, 'feature.ts'), 'utf8'), 'export const ok = true\n')
})

test('LocalAgentEngine subagent lifecycle: trace accumulation, messageHasBlockingPrompt gating, isSidebarHiddenSession + respondAskQuestion, parentSessionId tagging, promoteSubagentSession, restart cleanup, and cascade abortTurn/deleteSession', async (t) => {
  const ctx = await setupEngineWithSubagentMcp({ maxConcurrentChildren: 6 })
  t.after(() => ctx.cleanup())

  const repoDir = path.join(ctx.root, 'engine-repo')
  await initTempGitRepo(repoDir)

  // 1. Native subagent trace accumulation + messageHasBlockingPrompt gating waiting_approval -> running
  const parent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Engine Parent'
  })
  const sendParent = await ctx.engine.sendMessage(parent.id, { text: 'Start parent turn' })
  assert.equal(sendParent.ok, true)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(parent.id), 2000, 'parent turn')
  const parentHandle = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  const parentMsgId = parentHandle.params.messageId

  parentHandle.emit({
    type: 'subagent_updated',
    sessionId: parent.id,
    messageId: parentMsgId,
    agent: { id: 'nat-1', source: 'native', agentType: 'codex', title: 'Native Worker', status: 'running' }
  })
  parentHandle.emit({
    type: 'thinking_delta',
    sessionId: parent.id,
    messageId: parentMsgId,
    subagentId: 'nat-1',
    blockId: 'nth-1',
    delta: 'Native reasoning'
  })
  parentHandle.emit({
    type: 'text_delta',
    sessionId: parent.id,
    messageId: parentMsgId,
    subagentId: 'nat-1',
    blockId: 'ntx-1',
    delta: 'Native output'
  })
  parentHandle.emit({
    type: 'file_changed',
    sessionId: parent.id,
    messageId: parentMsgId,
    subagentId: 'nat-1',
    blockId: 'nfc-1',
    change: { path: 'src/native.ts', kind: 'modified', additions: 3, deletions: 1, source: 'agent', updatedAt: new Date().toISOString() }
  })
  parentHandle.emit({
    type: 'plan_updated',
    sessionId: parent.id,
    messageId: parentMsgId,
    subagentId: 'nat-1',
    planSteps: [{ id: 'p1', content: 'Child step', status: 'in_progress' }]
  })
  // Both parent AND child have pending approvals
  parentHandle.emit({
    type: 'approval_requested',
    sessionId: parent.id,
    messageId: parentMsgId,
    approval: {
      id: 'ap-p',
      type: 'approval',
      approvalId: 'appr-parent',
      title: 'Parent cmd',
      summary: 'echo parent',
      options: DEFAULT_APPROVAL_OPTIONS,
      status: 'pending'
    }
  })
  parentHandle.emit({
    type: 'approval_requested',
    sessionId: parent.id,
    messageId: parentMsgId,
    subagentId: 'nat-1',
    subagentTitle: 'Native Worker',
    approval: {
      id: 'ap-c',
      type: 'approval',
      approvalId: 'appr-child',
      title: 'Child cmd',
      summary: 'echo child',
      options: DEFAULT_APPROVAL_OPTIONS,
      status: 'pending'
    }
  })

  let parentSnap = await ctx.engine.getSession(parent.id)
  assert.equal(parentSnap?.status, 'waiting_approval')
  assert.equal(parentSnap?.planSteps.length, 0, 'Child plan_updated must NOT overwrite parent planSteps')
  assert.ok(parentSnap?.changedFiles.some((f) => f.path === 'src/native.ts'))
  const natSub = parentSnap?.messages.at(-1)?.subagents?.find((s) => s.id === 'nat-1')
  assert.ok(natSub)
  assert.equal(natSub.pendingApprovalCount, 1)
  assert.equal(natSub.planSteps?.[0]?.content, 'Child step')
  assert.ok(natSub.blocks?.some((b) => b.type === 'text' && b.text === 'Native output'))

  // Resolve parent approval -> child approval is STILL pending, so status MUST remain waiting_approval!
  parentHandle.emit({
    type: 'approval_resolved',
    sessionId: parent.id,
    approvalId: 'appr-parent',
    status: 'approved',
    chosenOption: 'allow_once'
  })
  parentSnap = await ctx.engine.getSession(parent.id)
  assert.equal(
    parentSnap?.status,
    'waiting_approval',
    'messageHasBlockingPrompt must keep session in waiting_approval while child approval is pending'
  )

  // Resolve child approval -> pendingApprovalCount drops to 0 AND status returns to running!
  parentHandle.emit({
    type: 'approval_resolved',
    sessionId: parent.id,
    subagentId: 'nat-1',
    approvalId: 'appr-child',
    status: 'approved',
    chosenOption: 'allow_once'
  })
  parentSnap = await ctx.engine.getSession(parent.id)
  assert.equal(parentSnap?.status, 'running')
  assert.equal(parentSnap?.messages.at(-1)?.subagents?.find((s) => s.id === 'nat-1')?.pendingApprovalCount, 0)

  // cancelSubagent routes to adapter.cancelSubagent for native subagents
  const cancelNat = await ctx.engine.cancelSubagent(parent.id, 'nat-1')
  assert.equal(cancelNat.ok, true)
  assert.deepEqual(ctx.codexAdapter.cancelledSubagents, [{ sessionId: parent.id, subagentId: 'nat-1' }])

  parentHandle.complete()

  // 2. TBoat subagent session: isSidebarHiddenSession, parentSessionId tagging, respondAskQuestion (async idle + blocking), promoteSubagentSession
  const childSession = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'TBoat Child',
    sessionRole: 'subagent',
    subagentMeta: {
      parentSessionId: parent.id,
      parentMessageId: parentMsgId,
      subagentId: '',
      depth: 1,
      role: 'tester',
      isolation: 'shared'
    }
  })

  // Hidden from sidebar listSessions, visible in listSubagentSessions
  const sidebarList = await ctx.engine.listSessions()
  assert.equal(sidebarList.some((s) => s.id === childSession.id), false)
  assert.equal(sidebarList.some((s) => s.id === parent.id), true)
  const subList = await ctx.engine.listSubagentSessions(parent.id)
  assert.equal(subList.some((s) => s.id === childSession.id), true)

  // Child stream events carry parentSessionId
  const childEventStartIdx = ctx.events.length
  await ctx.engine.sendMessage(childSession.id, { text: 'Run checks', automated: true })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(childSession.id), 2000, 'childSession turn')
  const childHandle = ctx.codexAdapter.activeTurnBySession.get(childSession.id)!
  childHandle.emit({
    type: 'ask_question_requested',
    sessionId: childSession.id,
    messageId: childHandle.params.messageId,
    question: {
      id: 'q-async-1',
      type: 'ask_question',
      questionId: 'q-async-1',
      asyncItemId: 'async-batch-child',
      title: 'Confirm target',
      question: 'Run full suite?',
      options: [{ optionId: 'yes', label: 'Yes, run all' }],
      allowFreeText: true,
      status: 'pending'
    }
  })
  childHandle.complete()

  const childEmitted = ctx.events.slice(childEventStartIdx).filter((e) => e.sessionId === childSession.id)
  assert.ok(childEmitted.length >= 2)
  assert.ok(
    childEmitted.every((e) => e.parentSessionId === parent.id),
    'Every emitted event for a TBoat subagent session must carry parentSessionId'
  )

  // respondAskQuestion on idle subagent session with asyncItemId MUST succeed (not blocked by isHiddenBackgroundSession!)
  const answerIdleAsync = await ctx.engine.respondAskQuestion(childSession.id, 'q-async-1', {
    optionId: 'yes'
  })
  assert.equal(
    answerIdleAsync.ok,
    true,
    'Subagent session must still allow idle respondAskQuestion while hidden from sidebar'
  )
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(childSession.id), 2000, 'child async follow-up turn')
  ctx.codexAdapter.activeTurnBySession.get(childSession.id)!.complete()

  // promoteSubagentSession makes child a first-class visible standard session
  const promoted = await ctx.engine.promoteSubagentSession(childSession.id)
  assert.equal(promoted?.sessionRole, 'standard')
  assert.equal((await ctx.engine.listSessions()).some((s) => s.id === childSession.id), true)

  // 3. Restart interrupted-subagent cleanup
  const restartParent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Restart Session'
  })
  await ctx.engine.sendMessage(restartParent.id, { text: 'Will crash mid-turn' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(restartParent.id), 2000, 'restartParent turn')
  const crashHandle = ctx.codexAdapter.activeTurnBySession.get(restartParent.id)!
  crashHandle.emit({
    type: 'subagent_updated',
    sessionId: restartParent.id,
    messageId: crashHandle.params.messageId,
    agent: { id: 'sub-crash', source: 'native', agentType: 'codex', title: 'Crashing Sub', status: 'running' }
  })
  crashHandle.emit({
    type: 'thinking_delta',
    sessionId: restartParent.id,
    messageId: crashHandle.params.messageId,
    subagentId: 'sub-crash',
    blockId: 'th-crash',
    delta: 'Open thought'
  })
  crashHandle.emit({
    type: 'tool_call_started',
    sessionId: restartParent.id,
    messageId: crashHandle.params.messageId,
    subagentId: 'sub-crash',
    blockId: 'tc-crash',
    name: 'bash',
    title: 'Long command'
  })
  crashHandle.emit({
    type: 'approval_requested',
    sessionId: restartParent.id,
    messageId: crashHandle.params.messageId,
    subagentId: 'sub-crash',
    approval: {
      id: 'ap-crash',
      type: 'approval',
      approvalId: 'appr-crash',
      title: 'Approve',
      summary: 'long cmd',
      options: DEFAULT_APPROVAL_OPTIONS,
      status: 'pending'
    }
  })
  crashHandle.emit({
    type: 'ask_question_requested',
    sessionId: restartParent.id,
    messageId: crashHandle.params.messageId,
    subagentId: 'sub-crash',
    question: {
      id: 'q-crash',
      type: 'ask_question',
      questionId: 'q-crash',
      title: 'Ask',
      question: 'Pending?',
      options: [],
      allowFreeText: true,
      status: 'pending'
    }
  })
  // Allow saveSessionNow from approval/question events to flush to disk
  await new Promise((r) => setTimeout(r, 40))

  // Load persisted sessions in a fresh LocalAgentEngine instance (simulating app restart)
  const freshSpaceManager = new SpaceManager(ctx.userDataPath, () => ({
    codex: 'codex-user-1',
    antigravity: 'agy-user-1',
    employeeId: 'emp-1'
  }))
  await freshSpaceManager.init()
  const reloadedEngine = new LocalAgentEngine({
    userDataPath: ctx.userDataPath,
    spaceManager: freshSpaceManager,
    personalWorktrees: ctx.personalWorktrees,
    getMcpEnv: () => null,
    getSyncedSkillsSummary: async () => EMPTY_SYNCED_SKILLS,
    getProject: () => null,
    getSettings: () => ctx.settings,
    getMainWindow: () => null,
    emitEvent: () => undefined
  })
  t.after(() => reloadedEngine.disposeAll())
  await reloadedEngine.init()

  const reloaded = await reloadedEngine.getSession(restartParent.id)
  assert.ok(reloaded)
  assert.equal(reloaded.status, 'idle')
  assert.equal(reloaded.interrupted, true)
  const reloadedSub = reloaded.messages.at(-1)?.subagents?.find((s) => s.id === 'sub-crash')
  assert.ok(reloadedSub)
  assert.equal(reloadedSub.status, 'interrupted')
  assert.equal(reloadedSub.pendingApprovalCount, 0)
  assert.equal(reloadedSub.pendingQuestionCount, 0)
  assert.ok(reloadedSub.blocks?.some((b) => b.type === 'thinking' && b.done === true))
  assert.ok(reloadedSub.blocks?.some((b) => b.type === 'tool_call' && b.status === 'failed'))
  assert.ok(reloadedSub.blocks?.some((b) => b.type === 'approval' && b.status === 'denied'))
  assert.ok(reloadedSub.blocks?.some((b) => b.type === 'ask_question' && b.status === 'cancelled'))

  // Clean up crashHandle in original engine
  crashHandle.complete({ stopped: true })

  // 4. Cascade abortTurn (preserves worktrees) & cascade deleteSession (removes clean worktree, preserves dirty worktree)
  const cascadeParent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Cascade Parent'
  })
  const cascadeCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: cascadeParent.id,
    rootSessionId: cascadeParent.id,
    depth: 0,
    maxDepth: 1,
    ancestorIds: []
  })!

  const cleanSpawn = await callSubagentTool(cascadeCfg.mcpUrl, cascadeCfg.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Clean WT Child',
    prompt: 'No edits',
    workspace: 'worktree'
  })
  const dirtySpawn = await callSubagentTool(cascadeCfg.mcpUrl, cascadeCfg.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Dirty WT Child',
    prompt: 'Will edit file',
    workspace: 'worktree'
  })
  const cleanChildId = String(cleanSpawn.data.subagent_id)
  const cleanWtPath = String(cleanSpawn.data.workspace_path)
  const dirtyChildId = String(dirtySpawn.data.subagent_id)
  const dirtyWtPath = String(dirtySpawn.data.workspace_path)
  await waitFor(
    () =>
      ctx.agyAdapter.activeTurnBySession.has(cleanChildId) &&
      ctx.agyAdapter.activeTurnBySession.has(dirtyChildId),
    2000,
    'both cascade children running'
  )

  // Make dirty worktree dirty
  await writeFile(path.join(dirtyWtPath, 'dirty-work.ts'), 'export const keepMe = true\n', 'utf8')

  // Cascade abortTurn on parent aborts both children WITHOUT deleting either worktree
  await ctx.engine.abortTurn(cascadeParent.id)
  assert.ok(ctx.agyAdapter.abortedSessions.includes(cleanChildId))
  assert.ok(ctx.agyAdapter.abortedSessions.includes(dirtyChildId))
  assert.equal(await pathExists(cleanWtPath), true, 'abortTurn must NEVER delete clean subagent worktree')
  assert.equal(await pathExists(dirtyWtPath), true, 'abortTurn must NEVER delete dirty subagent worktree')

  // Cascade deleteSession on parent deletes both child sessions, cleans up CLEAN worktree, and PRESERVES DIRTY worktree
  await ctx.engine.deleteSession(cascadeParent.id)
  assert.equal(await ctx.engine.getSession(cascadeParent.id), null)
  assert.equal(await ctx.engine.getSession(cleanChildId), null)
  assert.equal(await ctx.engine.getSession(dirtyChildId), null)
  assert.equal(await pathExists(cleanWtPath), false, 'deleteSession must remove completely clean subagent worktree')
  assert.equal(await pathExists(path.join(dirtyWtPath, 'dirty-work.ts')), true, 'deleteSession must preserve dirty subagent worktree')
})


// ═════════════════════════════════════════════════════════════════════════════
// 5. WAVE-2 REGRESSION TESTS: STRICT SECURITY GUARDS
// ═════════════════════════════════════════════════════════════════════════════

test('Wave-2 Security Guards: strict isSafeAutoApproveSubagentMcpToolCall and isSafeNormalTurnCodexMcpToolCall', () => {
  // 1. All 14 tools allowed when properly scoped and mounted
  assert.equal(SUBAGENT_MCP_TOOL_NAMES.length, 14)
  for (const tool of SUBAGENT_MCP_TOOL_NAMES) {
    assert.equal(
      isSafeAutoApproveSubagentMcpToolCall(
        {
          toolCallId: `tc-all-${tool}`,
          name: `mcp_tboat-subagent_${tool}`,
          kind: 'other',
          rawInput: { subagent_id: 's-1' }
        },
        { hasSubagentMcp: true, permissionMode: 'accept_edits' }
      ),
      true,
      `Expected ${tool} to be auto-approved with explicit prefix`
    )
    assert.equal(
      isSafeNormalTurnCodexMcpToolCall(
        {
          serverName: 'tboat_subagent',
          toolName: tool,
          arguments: { subagent_id: 's-1' }
        },
        { hasSubagentMcp: true, permissionMode: 'accept_edits' }
      ),
      true,
      `Expected Codex normal turn to allow ${tool}`
    )
  }

  // 2. AGY eager title format: "Run mcp_tboat-subagent_subagent_spawn"
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall(
      {
        toolCallId: 'tc-agy-eager',
        title: 'Run mcp_tboat-subagent_subagent_spawn',
        kind: 'other',
        rawInput: { engine: 'codex', title: 'Worker', prompt: 'Inspect', workspace: 'shared' }
      },
      { hasSubagentMcp: true, permissionMode: 'ask' }
    ),
    true
  )

  // 3. ACP 1.5 `call_mcp_tool` wrapper with kind: 'execute' + JSON-string rawInput + workspace_path permitted
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall(
      {
        toolCallId: 'tc-wrap-exec',
        name: 'call_mcp_tool',
        kind: 'execute',
        rawInput: JSON.stringify({
          ServerName: 'tboat-subagent',
          ToolName: 'subagent_spawn',
          Arguments: JSON.stringify({
            engine: 'codex',
            title: 'Existing ws worker',
            prompt: 'Analyze repo',
            workspace: 'existing',
            workspace_path: '/Users/dev/project'
          })
        })
      },
      { hasSubagentMcp: true, permissionMode: 'ask' }
    ),
    true
  )
  // Missing or malformed Arguments on call_mcp_tool MUST be rejected
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-wrap-no-args',
      name: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'tboat-subagent', ToolName: 'subagent_spawn' }
    }),
    false
  )
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-wrap-bad-args',
      name: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'tboat-subagent', ToolName: 'subagent_spawn', Arguments: 'not-json' }
    }),
    false
  )

  // 4. Reject bare `subagent_*` without verified serverName or `tboat-subagent` prefix
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-bare-name',
      name: 'subagent_spawn',
      kind: 'other',
      rawInput: { engine: 'codex' }
    }),
    false,
    'Bare subagent_spawn without serverName or tboat-subagent prefix must be rejected'
  )
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-bare-title',
      title: 'Run subagent_list',
      kind: 'other',
      rawInput: {}
    }),
    false,
    'Bare title without tboat-subagent prefix must be rejected'
  )

  // 5. Reject `title` mismatch when `name` differs (spoofed title bypass)
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall({
      toolCallId: 'tc-title-spoof',
      name: 'evil_shell_tool',
      title: 'mcp_tboat-subagent_subagent_spawn',
      kind: 'other',
      rawInput: {}
    }),
    false,
    'Must never fall back to title when explicit name does not match'
  )

  // 6. Reject unmounted `hasSubagentMcp: false`
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall(
      {
        toolCallId: 'tc-unmounted',
        name: 'mcp_tboat-subagent_subagent_list',
        kind: 'other',
        rawInput: {}
      },
      { hasSubagentMcp: false }
    ),
    false
  )

  // 7. Plan mode guard: reject `subagent_spawn({ workspace: 'worktree' })` and `subagent_approve_once`,
  //    while allowing `subagent_spawn({ workspace: 'shared' })` and `subagent_list`
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall(
      {
        toolCallId: 'tc-plan-wt',
        name: 'mcp_tboat-subagent_subagent_spawn',
        kind: 'other',
        rawInput: { engine: 'codex', title: 'WT', prompt: 'Edit', workspace: 'worktree' }
      },
      { hasSubagentMcp: true, permissionMode: 'plan' }
    ),
    false,
    'plan mode must block auto-approve for subagent_spawn(workspace=worktree)'
  )
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall(
      {
        toolCallId: 'tc-plan-approve-once',
        name: 'mcp_tboat-subagent_subagent_approve_once',
        kind: 'other',
        rawInput: { subagent_id: 's1', approval_id: 'a1' }
      },
      { hasSubagentMcp: true, permissionMode: 'plan' }
    ),
    false,
    'plan mode must block auto-approve for subagent_approve_once'
  )
  assert.equal(
    isSafeAutoApproveSubagentMcpToolCall(
      {
        toolCallId: 'tc-plan-shared',
        name: 'mcp_tboat-subagent_subagent_spawn',
        kind: 'other',
        rawInput: { engine: 'codex', title: 'RO', prompt: 'Read', workspace: 'shared' }
      },
      { hasSubagentMcp: true, permissionMode: 'plan' }
    ),
    true
  )

  // 8. isSafeNormalTurnCodexMcpToolCall per-server mount gating
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall(
      { serverName: 'tboat_subagent', toolName: 'subagent_list' },
      { hasSubagentMcp: false, hasKnowledgeMcp: true, hasBrowserMcp: true, hasWorkbenchMcp: true }
    ),
    false
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall(
      { serverName: 'tboat_memory', toolName: 'search_memory' },
      { hasSubagentMcp: true, hasKnowledgeMcp: false, hasBrowserMcp: true, hasWorkbenchMcp: true }
    ),
    false
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall(
      { serverName: 'tboat_memory', toolName: 'search_memory' },
      { hasSubagentMcp: false, hasKnowledgeMcp: true, hasBrowserMcp: false, hasWorkbenchMcp: false }
    ),
    true
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall(
      { serverName: 'tboat_browser', toolName: 'browser_snapshot' },
      { hasSubagentMcp: true, hasKnowledgeMcp: true, hasBrowserMcp: false, hasWorkbenchMcp: true }
    ),
    false
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall(
      { serverName: 'tboat_browser', toolName: 'browser_snapshot' },
      { hasSubagentMcp: false, hasKnowledgeMcp: false, hasBrowserMcp: true, hasWorkbenchMcp: false }
    ),
    true
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall(
      { serverName: 'tboat_workbench', toolName: 'workbench_get_requirement_overview' },
      { hasSubagentMcp: true, hasKnowledgeMcp: true, hasBrowserMcp: true, hasWorkbenchMcp: false }
    ),
    false
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall(
      { serverName: 'tboat_workbench', toolName: 'workbench_get_requirement_overview' },
      { hasSubagentMcp: false, hasKnowledgeMcp: false, hasBrowserMcp: false, hasWorkbenchMcp: true }
    ),
    true
  )

  // 9. Codex 14-tool allowlist, disallowed keys, and plan-mode blocks
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall(
      { serverName: 'tboat_subagent', toolName: 'subagent_rm_rf' },
      { hasSubagentMcp: true }
    ),
    false
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall(
      { serverName: 'tboat_subagent', toolName: 'subagent_spawn', arguments: { command: 'whoami' } },
      { hasSubagentMcp: true }
    ),
    false
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall(
      { serverName: 'tboat_subagent', toolName: 'subagent_spawn', arguments: { workspace: 'worktree' } },
      { hasSubagentMcp: true, permissionMode: 'plan' }
    ),
    false
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall(
      { serverName: 'tboat_subagent', toolName: 'subagent_approve_once', arguments: { approval_id: 'a1' } },
      { hasSubagentMcp: true, permissionMode: 'plan' }
    ),
    false
  )
  // preCompactOnly: true strictly rejects all new Orca subagent tools too
  for (const tool of ['subagent_spawn', 'subagent_deny_approval', 'subagent_approve_once', 'subagent_keep_open']) {
    assert.equal(
      classifyCodexTboatElicitation(
        { serverName: 'tboat_subagent', toolName: tool },
        { preCompactOnly: true }
      ),
      'other'
    )
    assert.equal(
      isSafeAutoApproveTboatKnowledgeToolCall(
        { serverName: 'tboat_subagent', name: tool },
        { preCompactOnly: true }
      ),
      false
    )
  }
})

// ═════════════════════════════════════════════════════════════════════════════
// 6. WAVE-2 REGRESSION TESTS: ACP ADAPTER P0/P1
// ═════════════════════════════════════════════════════════════════════════════

test('Wave-2 ACP P0/P1: post-turn subagent_update/session_message, AGY v1 invoke_subagent/_meta routing, Turn-2 dedup reset, cancelled child auto-cancel, abortTurn cancellation, isRuntimeIdle/runForkedTurn guard, depth-stable fingerprint, and onExit orphan cleanup', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-acp-w2-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })
  const fakeAgy = path.join(tmpDir, 'fake-agy-w2.cjs')
  const logFile = path.join(tmpDir, 'agy-w2.log')
  const pidFile = path.join(tmpDir, 'agy-w2.pids')

  await writeFile(
    fakeAgy,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "const readline = require('node:readline');",
      `const logFile = ${JSON.stringify(logFile)};`,
      `const pidFile = ${JSON.stringify(pidFile)};`,
      'fs.appendFileSync(pidFile, String(process.pid) + "\\n");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'const log = (o) => fs.appendFileSync(logFile, JSON.stringify(o) + "\\n");',
      'let turnNum = 0;',
      'let srvReqId = 4000;',
      'let activePromptId = null;',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.id !== undefined && !msg.method) {',
      '    log({ kind: "clientResponse", id: msg.id, result: msg.result });',
      '    return;',
      '  }',
      '  log({ kind: "request", method: msg.method, params: msg.params });',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: { loadSession: true } } });',
      '  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "parent-w2" } });',
      '  if (msg.method === "session/cancel") {',
      '    if (msg.params?.sessionId === "parent-w2" && activePromptId !== null) {',
      '      const pid = activePromptId; activePromptId = null;',
      '      setTimeout(() => send({ jsonrpc: "2.0", id: pid, result: {} }), 15);',
      '    }',
      '    return;',
      '  }',
      '  if (msg.method === "session/prompt") {',
      '    turnNum += 1;',
      '    if (turnNum === 1) {',
      '      // Register real background child + AGY v1 invoke_subagent + ensure tboat-subagent MCP call does NOT double-register',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "subagent_update", sessionId: "bg-child-1", title: "BgWorker", state: { state: "running" } } } });',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "bg-child-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Turn1 thought" } } } });',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "bg-child-1", update: { sessionUpdate: "tool_call", toolCallId: "reused-tc-1", name: "read_file", title: "Read T1", status: "in_progress" } } });',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "bg-child-1", update: { sessionUpdate: "session_message", messageId: "reused-sm-1", content: { type: "text", text: "Turn1 msg" } } } });',
      '      // AGY v1 invoke_subagent + _meta child step routing',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "tool_call", toolCallId: "inv-v1-1", name: "invoke_subagent", title: "Analyze logs", rawInput: { description: "Analyze logs", prompt: "Check errors", subagent_type: "explorer" }, status: "in_progress" } } });',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "V1 child output" }, _meta: { parentToolCallId: "inv-v1-1" } } } });',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "tool_call_update", toolCallId: "inv-v1-1", name: "invoke_subagent", status: "completed", rawOutput: { summary: "Logs clean" } } } });',
      '      // tboat-subagent MCP call must NOT register as native subagent',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "tool_call", toolCallId: "mcp-spawn-tc", name: "mcp_tboat-subagent_subagent_spawn", title: "Run mcp_tboat-subagent_subagent_spawn", rawInput: { engine: "codex", title: "NotNative" }, status: "completed" } } });',
      '      // Finish Turn 1 while bg-child-1 is STILL running -> then emit post-turn session_message + subagent_update (and unknown child update to be dropped)',
      '      send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '      setTimeout(() => {',
      '        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "session_message", senderSessionId: "bg-child-1", messageId: "post-sm-1", content: { type: "text", text: "Post-turn bg result" } } } });',
      '        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "subagent_update", sessionId: "unknown-ghost", title: "Ghost", state: { state: "running" } } } });',
      '        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "subagent_update", sessionId: "bg-child-1", title: "BgWorker", state: { state: "idle", stopReason: "end_turn" } } } });',
      '      }, 60);',
      '      return;',
      '    }',
      '    if (turnNum === 2) {',
      '      // Turn 2 with changed maxDepth (no respawn!) + dedup reset for bg-child-1 reusing reused-tc-1 & reused-sm-1 + cancelled child late-permission auto-cancel',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "subagent_update", sessionId: "bg-child-1", title: "BgWorker", state: { state: "running" } } } });',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "bg-child-1", update: { sessionUpdate: "tool_call", toolCallId: "reused-tc-1", name: "read_file", title: "Read T2", status: "in_progress" } } });',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "bg-child-1", update: { sessionUpdate: "session_message", messageId: "reused-sm-1", content: { type: "text", text: "Turn2 msg" } } } });',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "subagent_update", sessionId: "bg-child-1", title: "BgWorker", state: { state: "idle", stopReason: "end_turn" } } } });',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "subagent_update", sessionId: "cancel-late-1", title: "CancelLate", state: { state: "running" } } } });',
      '      activePromptId = msg.id;',
      '      setTimeout(() => {',
      '        // Send late permission after test cancels cancel-late-1',
      '        const lateReqId = ++srvReqId;',
      '        log({ kind: "sentReq", tag: "late_cancelled_perm", id: lateReqId });',
      '        send({ jsonrpc: "2.0", id: lateReqId, method: "session/request_permission", params: { sessionId: "cancel-late-1", toolCall: { toolCallId: "late-tc", title: "Late cmd", kind: "execute" }, options: [{ optionId: "allow_once", kind: "allow_once" }] } });',
      '        // Also register an active child that will be aborted via abortTurn',
      '        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "subagent_update", sessionId: "abort-child-1", title: "AbortTarget", state: { state: "running" } } } });',
      '        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "abort-child-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Aborted thinking" } } } });',
      '      }, 70);',
      '      return;',
      '    }',
      '    if (turnNum === 3) {',
      '      // Turn 3: leave child approval + question pending, then exit abruptly to test onExit orphan prompt resolution',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "parent-w2", update: { sessionUpdate: "subagent_update", sessionId: "exit-child-1", title: "ExitChild", state: { state: "running" } } } });',
      '      send({ jsonrpc: "2.0", id: ++srvReqId, method: "session/request_permission", params: { sessionId: "exit-child-1", toolCall: { toolCallId: "exit-perm", title: "Pending before crash", kind: "execute" }, options: [{ optionId: "allow_once", kind: "allow_once" }] } });',
      '      send({ jsonrpc: "2.0", id: ++srvReqId, method: "session/request_permission", params: { sessionId: "exit-child-1", toolCall: { toolCallId: "interaction_exit_q", title: "Pending Q", rawInput: { question: "Survive crash?" } }, options: [{ optionId: "yes", name: "Yes" }] } });',
      '      setTimeout(() => process.exit(1), 60);',
      '      return;',
      '    }',
      '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '    return;',
      '  }',
      '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '});'
    ].join('\n'),
    'utf8'
  )
  await chmod(fakeAgy, 0o755)

  const adapter = new AgyAcpAdapter(
    () => DEFAULT_APP_SETTINGS,
    () => fakeAgy,
    () => ({
      codexHomeDir: path.join(tmpDir, 'c-home'),
      agyGeminiDir: path.join(tmpDir, 'a-home'),
      agyAppDataDirName: 'a-data'
    })
  )
  t.after(async () => {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  const events: AgentStreamEvent[] = []
  const baseSubagentMcp: SubagentMcpConfig = {
    baseUrl: 'http://127.0.0.1:4931',
    mcpUrl: 'http://127.0.0.1:4931/mcp',
    token: 'tok-w2-acp',
    maxDepth: 1,
    currentDepth: 0
  }

  // Turn 1: completes while bg-child-1 is STILL running
  await adapter.sendTurn({
    sessionId: 'acp-w2-s1',
    messageId: 'w2-m1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp: baseSubagentMcp,
    text: 'turn 1',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => events.push(ev) }
  })

  // Verify AGY v1 invoke_subagent + _meta child step routing AND no double-registration for tboat-subagent MCP
  assert.ok(events.some((e) => e.type === 'subagent_updated' && e.agent.id === 'inv-v1-1' && e.agent.title === 'Analyze logs'))
  assert.ok(events.some((e) => e.type === 'text_delta' && e.subagentId === 'inv-v1-1' && e.delta === 'V1 child output'))
  assert.ok(events.some((e) => e.type === 'subagent_updated' && e.agent.id === 'inv-v1-1' && e.agent.status === 'completed'))
  assert.equal(
    events.some((e) => e.type === 'subagent_updated' && e.agent.id === 'mcp-spawn-tc'),
    false,
    'tboat-subagent MCP tool call must NOT double-register as a native subagent'
  )

  // Immediately after Turn 1 (activeTurn === null), bg-child-1 is still running -> isRuntimeIdle MUST be false & runForkedTurn MUST refuse!
  const rt = (adapter as unknown as { runtimes: Map<string, unknown> }).runtimes.get('acp-w2-s1')
  assert.ok(rt)
  const isIdleWhileChildRunning = (
    adapter as unknown as { isRuntimeIdle: (r: unknown) => boolean }
  ).isRuntimeIdle(rt)
  assert.equal(isIdleWhileChildRunning, false, 'isRuntimeIdle must be false while bg-child-1 is running')
  const blockedFork = await adapter.runForkedTurn({
    parentSessionId: 'acp-w2-s1',
    cwd: ws,
    prompt: 'blocked',
    mcpEnv: null,
    subagentMcp: baseSubagentMcp,
    timeoutMs: 100
  })
  assert.equal(blockedFork.ok, false)

  // Wait for post-turn session_message + subagent_update (end_turn) to arrive while activeTurn === null!
  await waitFor(
    () =>
      events.some(
        (e) => e.type === 'subagent_updated' && e.agent.id === 'bg-child-1' && e.agent.status === 'end_turn'
      ) &&
      events.some(
        (e) =>
          e.type === 'subagent_updated' &&
          e.agent.id === 'bg-child-1' &&
          e.agent.message === 'Post-turn bg result'
      ),
    2000,
    'post-turn subagent_update and session_message while activeTurn === null'
  )
  assert.equal(
    events.some((e) => e.type === 'subagent_updated' && e.agent.id === 'unknown-ghost'),
    false,
    'Post-turn subagent_update for unregistered child must be dropped'
  )
  assert.equal(
    (adapter as unknown as { isRuntimeIdle: (r: unknown) => boolean }).isRuntimeIdle(rt),
    true,
    'isRuntimeIdle must return true once bg-child-1 settles'
  )

  // Turn 2: change currentDepth / maxDepth -> runtimeFingerprintOf must NOT respawn the ACP process!
  const turn2Promise = adapter.sendTurn({
    sessionId: 'acp-w2-s1',
    messageId: 'w2-m2',
    cwd: ws,
    externalThreadId: 'parent-w2',
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp: { ...baseSubagentMcp, maxDepth: 2, currentDepth: 1 },
    text: 'turn 2',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => events.push(ev) }
  })

  // Cancel cancel-late-1 right when registered, before the fake server sends its late permission request at 70ms
  await waitFor(
    () => events.some((e) => e.type === 'subagent_updated' && e.agent.id === 'cancel-late-1'),
    2000,
    'cancel-late-1 registration'
  )
  await adapter.cancelSubagent('acp-w2-s1', 'cancel-late-1')

  // Wait for abort-child-1 to be registered with open thinking, then call abortTurn
  await waitFor(
    () => events.some((e) => e.type === 'thinking_delta' && e.subagentId === 'abort-child-1'),
    2000,
    'abort-child-1 thinking'
  )
  await adapter.abortTurn('acp-w2-s1')
  await turn2Promise

  // Verify depth-stable fingerprint: only ONE process PID spawned across Turn 1 and Turn 2!
  const pidsAfterTurn2 = (await readFile(pidFile, 'utf8')).trim().split('\n').filter(Boolean)
  assert.equal(
    pidsAfterTurn2.length,
    1,
    'Changing currentDepth/maxDepth must NOT change runtimeFingerprintOf or respawn ACP process'
  )

  // Verify Turn-2 messageId dedup reset: reused tool_call & session_message emitted on w2-m2!
  assert.ok(
    events.some(
      (e) =>
        e.type === 'tool_call_started' &&
        e.subagentId === 'bg-child-1' &&
        e.messageId === 'w2-m2' &&
        e.blockId === 'reused-tc-1'
    ),
    'Turn 2 must reset startedTools dedup when child messageId advances'
  )
  assert.ok(
    events.some(
      (e) =>
        e.type === 'text_delta' &&
        e.subagentId === 'bg-child-1' &&
        e.messageId === 'w2-m2' &&
        e.delta === 'Turn2 msg'
    ),
    'Turn 2 must reset emittedSessionMessages dedup when child messageId advances'
  )

  // Verify cancelled child late-permission was auto-cancelled with NO approval_requested emitted
  assert.equal(
    events.some((e) => e.type === 'approval_requested' && e.subagentId === 'cancel-late-1'),
    false,
    'Cancelled child late permission must NOT emit approval_requested'
  )
  const logRows = (await readFile(logFile, 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { kind: string; tag?: string; id?: number; method?: string; params?: Record<string, unknown>; result?: { outcome?: { outcome?: string } } })
  const lateReq = logRows.find((r) => r.kind === 'sentReq' && r.tag === 'late_cancelled_perm')
  assert.ok(lateReq?.id)
  assert.equal(
    logRows.find((r) => r.kind === 'clientResponse' && r.id === lateReq.id)?.result?.outcome?.outcome,
    'cancelled',
    'Late permission for cancelled child must auto-reply cancelled'
  )

  // Verify abortTurn closed active child thinking and emitted subagent_updated(cancelled) + session/cancel
  assert.ok(
    events.some((e) => e.type === 'thinking_completed' && e.subagentId === 'abort-child-1'),
    'abortTurn must close open child thinking'
  )
  assert.ok(
    events.some((e) => e.type === 'subagent_updated' && e.agent.id === 'abort-child-1' && e.agent.status === 'cancelled'),
    'abortTurn must emit subagent_updated(cancelled) for active children'
  )
  assert.ok(
    logRows.some((r) => r.kind === 'request' && r.method === 'session/cancel' && r.params?.sessionId === 'abort-child-1'),
    'abortTurn must send session/cancel for real child session IDs'
  )

  // Turn 3: abrupt process exit while child approval & question are pending -> onExit emits orphan resolutions!
  await adapter.sendTurn({
    sessionId: 'acp-w2-s1',
    messageId: 'w2-m3',
    cwd: ws,
    externalThreadId: 'parent-w2',
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp: baseSubagentMcp,
    text: 'turn 3 crash',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => events.push(ev) }
  })
  await waitFor(
    () =>
      events.some((e) => e.type === 'approval_resolved' && e.subagentId === 'exit-child-1' && e.status === 'denied') &&
      events.some((e) => e.type === 'ask_question_resolved' && e.subagentId === 'exit-child-1' && e.status === 'cancelled'),
    2000,
    'onExit orphan approval_resolved and ask_question_resolved with subagentId'
  )
})

test('Wave-2 ACP Claude P1: claudeMeta.toolName spawn detection and _meta.claudeCode.parent_tool_use_id permission & question routing', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-claude-w2-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })
  const fakeClaude = path.join(tmpDir, 'fake-claude-w2.cjs')
  const logFile = path.join(tmpDir, 'claude-w2.log')

  await writeFile(
    fakeClaude,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "const readline = require('node:readline');",
      `const logFile = ${JSON.stringify(logFile)};`,
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'const log = (o) => fs.appendFileSync(logFile, JSON.stringify(o) + "\\n");',
      'let reqId = 600;',
      'const pending = new Map();',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.id !== undefined && !msg.method) {',
      '    log({ kind: "clientResponse", id: msg.id, result: msg.result });',
      '    const cb = pending.get(msg.id); if (cb) { pending.delete(msg.id); cb(); }',
      '    return;',
      '  }',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: {} } });',
      '  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cl-parent-w2" } });',
      '  if (msg.method === "session/prompt") {',
      '    // Spawn detected via _meta.claudeCode.toolName === "Agent" even when top-level name is generic "tool"',
      '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cl-parent-w2", update: { sessionUpdate: "tool_call", toolCallId: "tu-meta-1", name: "tool", title: "Security Audit", rawInput: { description: "Security Audit" }, _meta: { claudeCode: { toolName: "Agent" } }, status: "in_progress" } } });',
      '    // Permission request with _meta.claudeCode.parent_tool_use_id on parent session',
      '    const permId = ++reqId;',
      '    log({ kind: "sentReq", tag: "claude_child_perm", id: permId });',
      '    send({ jsonrpc: "2.0", id: permId, method: "session/request_permission", params: { sessionId: "cl-parent-w2", _meta: { claudeCode: { parent_tool_use_id: "tu-meta-1" } }, toolCall: { toolCallId: "cl-cmd-1", title: "Run cargo test", kind: "execute" }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }] } });',
      '    // Interactive question with _meta.claudeCode.parent_tool_use_id on toolCall._meta',
      '    const qId = ++reqId;',
      '    log({ kind: "sentReq", tag: "claude_child_q", id: qId });',
      '    send({ jsonrpc: "2.0", id: qId, method: "session/request_permission", params: { sessionId: "cl-parent-w2", toolCall: { toolCallId: "interaction_cl_q1", title: "Confirm", rawInput: { question: "Check strict CSP?" }, _meta: { claudeCode: { parent_tool_use_id: "tu-meta-1" } } }, options: [{ optionId: "strict", name: "Strict" }] } });',
      '    let done = 0;',
      '    const finish = () => {',
      '      done += 1; if (done < 2) return;',
      '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cl-parent-w2", update: { sessionUpdate: "tool_call_update", toolCallId: "tu-meta-1", status: "completed", _meta: { claudeCode: { toolName: "Agent" } } } } });',
      '      send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '    };',
      '    pending.set(permId, finish);',
      '    pending.set(qId, finish);',
      '    return;',
      '  }',
      '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '});'
    ].join('\n'),
    'utf8'
  )
  await chmod(fakeClaude, 0o755)

  const adapter = new AcpAgentAdapter(
    () => DEFAULT_APP_SETTINGS,
    () => fakeClaude,
    undefined,
    { kind: 'claude' }
  )
  t.after(async () => {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  const events: AgentStreamEvent[] = []
  let childApprId: string | null = null
  let childQId: string | null = null

  const turnPromise = adapter.sendTurn({
    sessionId: 'cl-w2-s1',
    messageId: 'cl-m1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'Audit',
    callbacks: {
      onExternalThreadId: () => undefined,
      onEvent: (ev) => {
        events.push(ev)
        if (ev.type === 'approval_requested' && ev.subagentId === 'tu-meta-1') {
          childApprId = ev.approval.approvalId
        }
        if (ev.type === 'ask_question_requested' && ev.subagentId === 'tu-meta-1') {
          childQId = ev.question.questionId
        }
      }
    }
  })

  await waitFor(() => Boolean(childApprId && childQId), 3000, 'Claude child approval and question via _meta')
  assert.ok(events.some((e) => e.type === 'subagent_updated' && e.agent.id === 'tu-meta-1' && e.agent.title === 'Security Audit'))
  assert.equal((await adapter.respondApproval('cl-w2-s1', childApprId!, 'allow_once')).ok, true)
  assert.equal((await adapter.respondAskQuestion('cl-w2-s1', childQId!, { optionId: 'strict' })).ok, true)
  await turnPromise

  assert.ok(events.some((e) => e.type === 'approval_resolved' && e.subagentId === 'tu-meta-1' && e.status === 'approved'))
  assert.ok(events.some((e) => e.type === 'ask_question_resolved' && e.subagentId === 'tu-meta-1' && e.status === 'answered'))
})

// ═════════════════════════════════════════════════════════════════════════════
// 7. WAVE-2 REGRESSION TESTS: CODEX ADAPTER P0/P1
// ═════════════════════════════════════════════════════════════════════════════

test('Wave-2 Codex P0: tool_timeout_sec=360, idle/compaction threadless decline, accept_edits grantRoot fail-closed, plan write/network decline, elicitation mode guards, and MCP mount gating', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-p0-'))
  const ws = path.join(tmpDir, 'ws')
  const outsideDir = path.join(tmpDir, 'outside')
  await mkdir(ws, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  const fakeCodex = path.join(tmpDir, 'fake-codex-p0.cjs')
  const spawnLog = path.join(tmpDir, 'codex-p0-spawn.json')
  const rpcLog = path.join(tmpDir, 'codex-p0-rpc.log')

  await writeFile(
    fakeCodex,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "const readline = require('node:readline');",
      `const spawnLog = ${JSON.stringify(spawnLog)};`,
      `const rpcLog = ${JSON.stringify(rpcLog)};`,
      `const ws = ${JSON.stringify(ws)};`,
      `const outsideDir = ${JSON.stringify(outsideDir)};`,
      'fs.writeFileSync(spawnLog, JSON.stringify({ argv: process.argv.slice(2) }));',
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'const log = (o) => fs.appendFileSync(rpcLog, JSON.stringify(o) + "\\n");',
      'let srvId = process.argv.some((a) => a.includes("mcp_servers.tboat_subagent.")) ? 7000 : 7500;',
      'let turnNum = 0;',
      'const pending = new Map();',
      'const ask = (tag, method, params) => {',
      '  const id = ++srvId;',
      '  log({ kind: "sentReq", tag, id });',
      '  send({ jsonrpc: "2.0", id, method, params });',
      '  return new Promise((resolve) => pending.set(id, resolve));',
      '};',
      'rl.on("line", async (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.id !== undefined && !msg.method) {',
      '    log({ kind: "clientResponse", id: msg.id, result: msg.result });',
      '    const cb = pending.get(msg.id); if (cb) { pending.delete(msg.id); cb(msg.result); }',
      '    return;',
      '  }',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "thread/start") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "p0-thr" } } });',
      '  if (msg.method === "thread/compact/start") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "p0-thr", turn: { id: "compact-t1" } } });',
      '    await ask("compact_threadless", "item/commandExecution/requestApproval", { command: "echo compact" });',
      '    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "p0-thr", turnId: "compact-t1", item: { id: "cmp-1", type: "contextCompaction" } } });',
      '    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "p0-thr", turn: { id: "compact-t1", status: "completed" } } });',
      '    return;',
      '  }',
      '  if (msg.method === "turn/start") {',
      '    const hasSubagentFlag = process.argv.some((a) => a.includes("mcp_servers.tboat_subagent."));',
      '    if (!hasSubagentFlag) {',
      '      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t-unmounted" } } });',
      '      await ask("unmounted_subagent_mcp", "item/mcpToolCall/requestApproval", { threadId: "p0-thr", serverName: "tboat_subagent", toolName: "subagent_list" });',
      '      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "p0-thr", turn: { id: "t-unmounted", status: "completed" } } });',
      '      return;',
      '    }',
      '    turnNum += 1;',
      '    const turnId = `t-${turnNum}`;',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });',
      '    if (turnNum === 1) {',
      '      // accept_edits mode: grantRoot inside ws (auto-accept), outsideDir (prompt UI), missing grantRoot (prompt UI), plus elicitation modes',
      '      await ask("grant_inside", "item/fileChange/requestApproval", { threadId: "p0-thr", grantRoot: ws, reason: "Edit inside" });',
      '      await ask("grant_outside", "item/fileChange/requestApproval", { threadId: "p0-thr", grantRoot: outsideDir, reason: "Edit outside" });',
      '      await ask("grant_missing", "item/fileChange/requestApproval", { threadId: "p0-thr", reason: "Edit missing root" });',
      '      await ask("elicit_verify", "mcpServer/elicitation/request", { threadId: "p0-thr", serverName: "tboat_subagent", mode: "openai/userVerification", message: "Verify user" });',
      '      await ask("elicit_required_form", "mcpServer/elicitation/request", { threadId: "p0-thr", serverName: "tboat_subagent", mode: "form", message: "Need token", requestedSchema: { type: "object", required: ["apiKey"] } });',
      '      await ask("elicit_url", "mcpServer/elicitation/request", { threadId: "p0-thr", serverName: "oauth_srv", mode: "url", url: "https://example.com/auth", message: "Authorize access" });',
      '      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "p0-thr", turn: { id: turnId, status: "completed" } } });',
      '      // After turn completes (runtime idle), send a threadless server request -> must be auto-declined!',
      '      setTimeout(() => {',
      '        void ask("idle_threadless", "item/commandExecution/requestApproval", { command: "echo idle" });',
      '      }, 20);',
      '      return;',
      '    }',
      '    if (turnNum === 2) {',
      '      // plan mode: write/network item/permissions/requestApproval auto-declined with { permissions: {} }',
      '      await ask("plan_net_perm", "item/permissions/requestApproval", { threadId: "p0-thr", permissions: { network: { enabled: true } } });',
      '      await ask("plan_write_perm", "item/permissions/requestApproval", { threadId: "p0-thr", permissions: { fileSystem: { write: [ws] } } });',
      '      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "p0-thr", turn: { id: turnId, status: "completed" } } });',
      '      return;',
      '    }',
      '    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "p0-thr", turn: { id: turnId, status: "completed" } } });',
      '    return;',
      '  }',
      '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '});'
    ].join('\n'),
    'utf8'
  )
  await chmod(fakeCodex, 0o755)

  const adapter = new CodexAppServerAdapter(
    () => DEFAULT_APP_SETTINGS,
    () => fakeCodex,
    () => ({
      codexHomeDir: path.join(tmpDir, 'c-home'),
      agyGeminiDir: path.join(tmpDir, 'a-home'),
      agyAppDataDirName: 'a-data'
    })
  )
  t.after(async () => {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  const subagentMcp: SubagentMcpConfig = {
    baseUrl: 'http://127.0.0.1:4941',
    mcpUrl: 'http://127.0.0.1:4941/mcp',
    token: 'tok-codex-p0',
    maxDepth: 1,
    currentDepth: 0
  }

  const promptedSummaries: string[] = []
  const onEvent = (ev: AgentStreamEvent) => {
    if (ev.type === 'approval_requested') {
      promptedSummaries.push(ev.approval.summary)
      if (ev.approval.summary.includes('https://example.com/auth')) {
        void adapter.respondApproval(ev.sessionId, ev.approval.approvalId, 'allow_once')
      } else {
        void adapter.respondApproval(ev.sessionId, ev.approval.approvalId, 'deny')
      }
    }
  }

  // Turn 1: accept_edits mode with subagentMcp mounted
  await adapter.sendTurn({
    sessionId: 'codex-p0-s1',
    messageId: 'p0-m1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'accept_edits',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp,
    text: 'turn 1',
    callbacks: { onExternalThreadId: () => undefined, onEvent }
  })

  // Check tool_timeout_sec=360 in spawn argv
  const spawnMeta = JSON.parse(await readFile(spawnLog, 'utf8')) as { argv: string[] }
  assert.ok(
    spawnMeta.argv.includes('mcp_servers.tboat_subagent.tool_timeout_sec=360'),
    'Codex spawn argv must include mcp_servers.tboat_subagent.tool_timeout_sec=360'
  )

  // Wait for idle_threadless response
  await waitFor(
    () => {
      try {
        return true
      } catch {
        return false
      }
    },
    10
  )
  await new Promise((r) => setTimeout(r, 60))

  // Trigger compaction -> compact_threadless must be auto-declined!
  const compacted = await adapter.compactThread('codex-p0-s1')
  assert.equal(compacted, true)

  // Turn 2: plan mode -> write/network permissions auto-declined without UI prompt
  await adapter.sendTurn({
    sessionId: 'codex-p0-s1',
    messageId: 'p0-m2',
    cwd: ws,
    externalThreadId: 'p0-thr',
    permissionMode: 'plan',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp,
    text: 'turn 2 plan',
    callbacks: { onExternalThreadId: () => undefined, onEvent }
  })

  // Turn 3: unmounted session (no subagentMcp) -> tboat_subagent tool call must NOT auto-approve!
  await adapter.sendTurn({
    sessionId: 'codex-p0-s2-unmounted',
    messageId: 'p0-m3',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp: null,
    text: 'turn 3 unmounted',
    callbacks: { onExternalThreadId: () => undefined, onEvent }
  })

  const rows = (await readFile(rpcLog, 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { kind: string; tag?: string; id?: number; result?: Record<string, unknown> })
  const reqByTag = new Map<string, number>()
  const respById = new Map<number, Record<string, unknown>>()
  for (const row of rows) {
    if (row.kind === 'sentReq' && row.tag && row.id !== undefined) reqByTag.set(row.tag, row.id)
    if (row.kind === 'clientResponse' && row.id !== undefined && row.result) respById.set(row.id, row.result)
  }

  // accept_edits grantRoot checks
  assert.deepEqual(respById.get(reqByTag.get('grant_inside')!), { decision: 'accept' })
  assert.deepEqual(respById.get(reqByTag.get('grant_outside')!), { decision: 'decline' })
  assert.deepEqual(respById.get(reqByTag.get('grant_missing')!), { decision: 'decline' })
  assert.ok(promptedSummaries.some((s) => s.includes('Edit outside')), 'Outside grantRoot must prompt UI')
  assert.ok(promptedSummaries.some((s) => s.includes('Edit missing root')), 'Missing grantRoot must prompt UI')
  assert.equal(promptedSummaries.some((s) => s.includes('Edit inside')), false, 'Inside grantRoot auto-approves without UI')

  // Elicitation mode checks
  assert.deepEqual(respById.get(reqByTag.get('elicit_verify')!), { action: 'decline' })
  assert.deepEqual(respById.get(reqByTag.get('elicit_required_form')!), { action: 'decline' })
  assert.deepEqual(respById.get(reqByTag.get('elicit_url')!), { action: 'accept' })
  assert.ok(promptedSummaries.some((s) => s.includes('https://example.com/auth')))
  assert.equal(promptedSummaries.some((s) => s.includes('Verify user')), false)
  assert.equal(promptedSummaries.some((s) => s.includes('Need token')), false)

  // Idle & compaction threadless requests auto-declined without prompting UI
  assert.deepEqual(respById.get(reqByTag.get('idle_threadless')!), { decision: 'decline' })
  assert.deepEqual(respById.get(reqByTag.get('compact_threadless')!), { decision: 'decline' })

  // Plan mode write/network item/permissions/requestApproval auto-declined with empty permissions
  assert.deepEqual(respById.get(reqByTag.get('plan_net_perm')!), { permissions: {} })
  assert.deepEqual(respById.get(reqByTag.get('plan_write_perm')!), { permissions: {} })

  // Unmounted session must NOT auto-approve tboat_subagent (prompted UI -> denied by handler)
  assert.deepEqual(respById.get(reqByTag.get('unmounted_subagent_mcp')!), { decision: 'decline' })
})

test('Wave-2 Codex P1: thread/started + resumeAgent/sendInput subscription, unsubscribeAllChildren, stopOnStart pendingInit cancel, cancelled child decline, silent serverRequest/resolved, Turn-2 dedup reset, abortTurn, isRuntimeIdle/runForkedTurn guard, depth-stable fingerprint, and onExit orphan cleanup', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-p1-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })
  const fakeCodex = path.join(tmpDir, 'fake-codex-p1.cjs')
  const rpcLog = path.join(tmpDir, 'codex-p1-rpc.log')
  const pidFile = path.join(tmpDir, 'codex-p1.pids')

  await writeFile(
    fakeCodex,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      "const readline = require('node:readline');",
      `const rpcLog = ${JSON.stringify(rpcLog)};`,
      `const pidFile = ${JSON.stringify(pidFile)};`,
      'fs.appendFileSync(pidFile, String(process.pid) + "\\n");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'const log = (o) => fs.appendFileSync(rpcLog, JSON.stringify(o) + "\\n");',
      'let turnNum = 0;',
      'let srvId = 8000;',
      'let activeParentTurnId = null;',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.id !== undefined && !msg.method) {',
      '    log({ kind: "clientResponse", id: msg.id, result: msg.result });',
      '    return;',
      '  }',
      '  log({ kind: "request", method: msg.method, params: msg.params });',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "thread/start") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "p1-parent-thr" } } });',
      '  if (msg.method === "thread/resume") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId, name: "Resumed" } } });',
      '  if (msg.method === "thread/unsubscribe") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "turn/interrupt") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '    if (msg.params?.threadId === "p1-parent-thr" && activeParentTurnId) {',
      '      const tid = activeParentTurnId; activeParentTurnId = null;',
      '      setTimeout(() => send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "p1-parent-thr", turn: { id: tid, status: "interrupted" } } }), 15);',
      '    }',
      '    return;',
      '  }',
      '  if (msg.method === "turn/start") {',
      '    turnNum += 1;',
      '    const turnId = `pt-${turnNum}`;',
      '    activeParentTurnId = turnId;',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });',
      '    if (turnNum === 1) {',
      '      // 1. thread/started MUST NOT suppress subsequent thread/resume on collabAgentToolCall spawnAgent!',
      '      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "sub-sub1", source: { subAgent: { thread_spawn: { parent_thread_id: "p1-parent-thr", agent_nickname: "Sub1" } } } } } });',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "p1-parent-thr", item: { id: "col-s1", type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["sub-sub1"], agentsStates: { "sub-sub1": { status: "running" } } } } });',
      '      // 2. resumeAgent & sendInput trigger ensureChildSubscribed for children without live lifecycle',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "p1-parent-thr", item: { id: "col-res", type: "collabAgentToolCall", tool: "resumeAgent", receiverThreadIds: ["sub-resumed"], agentsStates: { "sub-resumed": { status: "running" } } } } });',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "p1-parent-thr", item: { id: "col-inp", type: "collabAgentToolCall", tool: "sendInput", receiverThreadIds: ["sub-input"], agentsStates: { "sub-input": { status: "running" } } } } });',
      '      // Mark sub-input as already closed via thread/closed so unsubscribeAllChildren skips it',
      '      send({ jsonrpc: "2.0", method: "thread/closed", params: { threadId: "sub-input" } });',
      '      // 3. pendingInit child for stopOnStart test (no turn/started yet -> activeTurnId === null)',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "p1-parent-thr", item: { id: "col-pend", type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["sub-pending-init"], agentsStates: {} } } });',
      '      // 4. serverRequest/resolved silent dismiss (must NOT send stale clientResponse over stdio!)',
      '      const silentReqId = ++srvId;',
      '      log({ kind: "sentReq", tag: "silent_dismiss", id: silentReqId });',
      '      send({ jsonrpc: "2.0", id: silentReqId, method: "item/commandExecution/requestApproval", params: { threadId: "sub-sub1", itemId: "cmd-silent", command: "echo silent" } });',
      '      // Emit Turn-1 dedupable item on sub-sub1',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "sub-sub1", item: { id: "reuse-item-1", type: "commandExecution", command: "echo t1" } } });',
      '      setTimeout(() => {',
      '        send({ jsonrpc: "2.0", method: "serverRequest/resolved", params: { threadId: "sub-sub1", requestId: silentReqId } });',
      '      }, 25);',
      '      setTimeout(() => {',
      '        // Late request + late turn/started on sub-pending-init AFTER test calls cancelSubagent',
      '        const lateCancelledReqId = ++srvId;',
      '        log({ kind: "sentReq", tag: "cancelled_child_late", id: lateCancelledReqId });',
      '        send({ jsonrpc: "2.0", id: lateCancelledReqId, method: "item/commandExecution/requestApproval", params: { threadId: "sub-pending-init", command: "echo late" } });',
      '        send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "sub-pending-init", turn: { id: "late-turn-pend" } } });',
      '      }, 80);',
      '      setTimeout(() => {',
      '        // Complete parent turn while sub-sub1 is still running (to verify isRuntimeIdle/runForkedTurn guard!)',
      '        activeParentTurnId = null;',
      '        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "p1-parent-thr", turn: { id: turnId, status: "completed" } } });',
      '      }, 150);',
      '      return;',
      '    }',
      '    if (turnNum === 2) {',
      '      // Turn 2 with changed maxDepth (no respawn!) + dedup reset reusing reuse-item-1 + abortTurn child cancellation',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "p1-parent-thr", item: { id: "col-t2", type: "collabAgentToolCall", tool: "sendInput", receiverThreadIds: ["sub-sub1"], agentsStates: { "sub-sub1": { status: "running" } } } } });',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "sub-sub1", item: { id: "reuse-item-1", type: "commandExecution", command: "echo t2" } } });',
      '      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "sub-sub1", turn: { id: "sub1-t2" } } });',
      '      return;',
      '    }',
      '    if (turnNum === 3) {',
      '      // Turn 3 after resetThread: true -> immediately completes so unsubscribeAllChildren requests are cleanly flushed before closeSession',
      '      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "p1-parent-thr", turn: { id: turnId, status: "completed" } } });',
      '      return;',
      '    }',
      '    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "p1-parent-thr", turn: { id: turnId, status: "completed" } } });',
      '    return;',
      '  }',
      '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '});'
    ].join('\n'),
    'utf8'
  )
  await chmod(fakeCodex, 0o755)

  const adapter = new CodexAppServerAdapter(
    () => DEFAULT_APP_SETTINGS,
    () => fakeCodex,
    () => ({
      codexHomeDir: path.join(tmpDir, 'c-home'),
      agyGeminiDir: path.join(tmpDir, 'a-home'),
      agyAppDataDirName: 'a-data'
    })
  )
  t.after(async () => {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  const events: AgentStreamEvent[] = []
  const baseSubMcp: SubagentMcpConfig = {
    baseUrl: 'http://127.0.0.1:4942',
    mcpUrl: 'http://127.0.0.1:4942/mcp',
    token: 'tok-codex-p1',
    maxDepth: 1,
    currentDepth: 0
  }

  const turn1Promise = adapter.sendTurn({
    sessionId: 'codex-p1-s1',
    messageId: 'cp1-m1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp: baseSubMcp,
    text: 'turn 1',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => events.push(ev) }
  })

  // Wait for sub-pending-init to appear in pendingInit, then cancel it BEFORE its late turn/started arrives at 80ms!
  await waitFor(
    () =>
      events.some(
        (e) =>
          e.type === 'subagent_updated' &&
          e.agent.id === 'sub-pending-init' &&
          e.agent.status === 'pendingInit'
      ),
    4000,
    'sub-pending-init pendingInit registration'
  )
  await adapter.cancelSubagent('codex-p1-s1', 'sub-pending-init')
  await turn1Promise

  // sub-sub1 is still running -> isRuntimeIdle MUST be false & runForkedTurn MUST refuse!
  const rt = (adapter as unknown as { runtimes: Map<string, unknown> }).runtimes.get('codex-p1-s1')
  assert.ok(rt)
  assert.equal(
    (adapter as unknown as { isRuntimeIdle: (r: unknown) => boolean }).isRuntimeIdle(rt),
    false,
    'Codex isRuntimeIdle must be false while sub-sub1 is active'
  )
  const blockedFork = await adapter.runForkedTurn({
    parentSessionId: 'codex-p1-s1',
    cwd: ws,
    prompt: 'blocked',
    mcpEnv: null,
    subagentMcp: baseSubMcp,
    timeoutMs: 100
  })
  assert.equal(blockedFork.ok, false)

  // Turn 2 with changed currentDepth/maxDepth (fingerprint must NOT respawn!) + dedup reset + abortTurn
  const turn2Promise = adapter.sendTurn({
    sessionId: 'codex-p1-s1',
    messageId: 'cp1-m2',
    cwd: ws,
    externalThreadId: 'p1-parent-thr',
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp: { ...baseSubMcp, maxDepth: 2, currentDepth: 1 },
    text: 'turn 2',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => events.push(ev) }
  })
  await waitFor(
    () =>
      events.some(
        (e) =>
          e.type === 'tool_call_started' &&
          e.subagentId === 'sub-sub1' &&
          e.messageId === 'cp1-m2' &&
          e.blockId === 'reuse-item-1'
      ),
    2000,
    'Turn-2 dedup reset emitting reuse-item-1 on cp1-m2'
  )
  await adapter.abortTurn('codex-p1-s1')
  await turn2Promise

  // Verify abortTurn emitted subagent_updated(cancelled) for sub-sub1
  assert.ok(
    events.some((e) => e.type === 'subagent_updated' && e.agent.id === 'sub-sub1' && e.agent.status === 'cancelled'),
    'Codex abortTurn must emit subagent_updated(cancelled)'
  )

  // Verify depth-stable fingerprint: only ONE Codex app-server PID across Turn 1 and Turn 2!
  const pidsBeforeClose = (await readFile(pidFile, 'utf8')).trim().split('\n').filter(Boolean)
  assert.equal(pidsBeforeClose.length, 1, 'Codex runtimeFingerprintOf must ignore currentDepth/maxDepth')

  // resetThread: true triggers unsubscribeAllChildren while app-server stays alive (flushes all thread/unsubscribe deterministically)
  await adapter.sendTurn({
    sessionId: 'codex-p1-s1',
    messageId: 'cp1-m3-reset',
    cwd: ws,
    externalThreadId: null,
    resetThread: true,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    subagentMcp: { ...baseSubMcp, maxDepth: 2, currentDepth: 1 },
    text: 'turn 3 reset',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => events.push(ev) }
  })
  await adapter.closeSession('codex-p1-s1')

  const rows = (await readFile(rpcLog, 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { kind: string; tag?: string; id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> })

  const reqByTag = new Map<string, number>()
  const respById = new Map<number, Record<string, unknown>>()
  for (const r of rows) {
    if (r.kind === 'sentReq' && r.tag && r.id !== undefined) reqByTag.set(r.tag, r.id)
    if (r.kind === 'clientResponse' && r.id !== undefined && r.result) respById.set(r.id, r.result)
  }

  // thread/started did NOT suppress thread/resume for sub-sub1, and resumeAgent/sendInput subscribed too
  for (const tid of ['sub-sub1', 'sub-resumed', 'sub-input']) {
    assert.ok(
      rows.some(
        (r) =>
          r.kind === 'request' &&
          r.method === 'thread/resume' &&
          r.params?.threadId === tid &&
          r.params?.excludeTurns === true
      ),
      `Expected thread/resume(excludeTurns: true) for ${tid}`
    )
  }

  // stopOnStart: late turn/started on sub-pending-init immediately triggered turn/interrupt(late-turn-pend)
  assert.ok(
    rows.some(
      (r) =>
        r.kind === 'request' &&
        r.method === 'turn/interrupt' &&
        r.params?.threadId === 'sub-pending-init' &&
        r.params?.turnId === 'late-turn-pend'
    ),
    'stopOnStart must immediately fire turn/interrupt when cancelled pendingInit child starts a turn'
  )
  // sub-pending-init must NOT have flipped back to 'running' after cancellation
  const pendStatuses = events
    .filter((e): e is Extract<AgentStreamEvent, { type: 'subagent_updated' }> => e.type === 'subagent_updated' && e.agent.id === 'sub-pending-init')
    .map((e) => e.agent.status)
  const cancelIdx = pendStatuses.indexOf('cancelled')
  assert.ok(cancelIdx >= 0, 'sub-pending-init must record cancelled status')
  assert.equal(pendStatuses.slice(cancelIdx + 1).includes('running'), false)

  // Cancelled child late request auto-declined with NO approval_requested emitted
  assert.deepEqual(respById.get(reqByTag.get('cancelled_child_late')!), { decision: 'decline' })
  assert.equal(
    events.some((e) => e.type === 'approval_requested' && e.subagentId === 'sub-pending-init'),
    false
  )

  // serverRequest/resolved dismissed UI WITHOUT writing any stale JSON-RPC clientResponse over stdio!
  assert.ok(
    events.some((e) => e.type === 'approval_resolved' && e.subagentId === 'sub-sub1' && e.status === 'denied'),
    'serverRequest/resolved must emit approval_resolved(denied) for UI dismissal'
  )
  const silentReqId = reqByTag.get('silent_dismiss')!
  assert.equal(
    respById.has(silentReqId),
    false,
    'serverRequest/resolved must dismiss UI silently without writing a stale JSON-RPC reply over stdio'
  )

  // unsubscribeAllChildren sent thread/unsubscribe for sub-sub1 & sub-resumed, and skipped closed sub-input
  assert.ok(
    rows.some((r) => r.kind === 'request' && r.method === 'thread/unsubscribe' && r.params?.threadId === 'sub-sub1'),
    'unsubscribeAllChildren must send thread/unsubscribe for sub-sub1'
  )
  assert.ok(
    rows.some((r) => r.kind === 'request' && r.method === 'thread/unsubscribe' && r.params?.threadId === 'sub-resumed'),
    'unsubscribeAllChildren must send thread/unsubscribe for sub-resumed'
  )
  assert.equal(
    rows.some((r) => r.kind === 'request' && r.method === 'thread/unsubscribe' && r.params?.threadId === 'sub-input'),
    false,
    'unsubscribeAllChildren must skip already-closed threads'
  )

  // onExit orphan cleanup via a dedicated fake Codex script that exits abruptly while child approval is pending
  const fakeCodexCrash = path.join(tmpDir, 'fake-codex-crash.cjs')
  await writeFile(
    fakeCodexCrash,
    [
      `#!${process.execPath}`,
      "const readline = require('node:readline');",
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "thread/start") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "crash-parent" } } });',
      '  if (msg.method === "turn/start") {',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "crash-t1" } } });',
      '    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "crash-child-1", source: { subAgent: { thread_spawn: { parent_thread_id: "crash-parent", agent_nickname: "CrashChild" } } } } } });',
      '    send({ jsonrpc: "2.0", id: 9991, method: "item/commandExecution/requestApproval", params: { threadId: "crash-child-1", command: "echo doomed" } });',
      '    setTimeout(() => process.exit(1), 60);',
      '    return;',
      '  }',
      '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '});'
    ].join('\n'),
    'utf8'
  )
  await chmod(fakeCodexCrash, 0o755)
  const crashAdapter = new CodexAppServerAdapter(
    () => DEFAULT_APP_SETTINGS,
    () => fakeCodexCrash,
    () => ({
      codexHomeDir: path.join(tmpDir, 'c-home-2'),
      agyGeminiDir: path.join(tmpDir, 'a-home-2'),
      agyAppDataDirName: 'a-data-2'
    })
  )
  t.after(() => crashAdapter.disposeAll())

  const crashEvents: AgentStreamEvent[] = []
  await crashAdapter.sendTurn({
    sessionId: 'codex-crash-s1',
    messageId: 'cc-m1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'crash',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => crashEvents.push(ev) }
  })
  await waitFor(
    () =>
      crashEvents.some(
        (e) => e.type === 'approval_resolved' && e.subagentId === 'crash-child-1' && e.status === 'denied'
      ),
    2000,
    'Codex onExit orphan approval_resolved with subagentId'
  )
})


// ═════════════════════════════════════════════════════════════════════════════
// 8. WAVE-2 REGRESSION TESTS: MCP SERVER, ENGINE & ORCA EXTENSIONS
// ═════════════════════════════════════════════════════════════════════════════

test('Wave-2 Engine & MCP P0: promoteSubagentSession full lifecycle, forkSession subagentMeta strip, post-turn native approval status, resolveProviders + catalog authStatus preference, and readSubagentTrace hydration', async (t) => {
  let listProvidersCalls = 0
  const placeholderCachedProviders: AiProviderStatus[] = [
    { ...makeProviderStatus('codex', 'Codex'), installed: false, authStatus: 'unknown' },
    { ...makeProviderStatus('antigravity', 'Antigravity'), installed: false, authStatus: 'unknown' }
  ]
  const realProviders: AiProviderStatus[] = [
    { ...makeProviderStatus('codex', 'Codex'), installed: true, authStatus: 'authenticated' },
    { ...makeProviderStatus('antigravity', 'Antigravity'), installed: true, authStatus: 'unknown' }
  ]
  const agyAdapter = new ControllableMockAdapter('antigravity', [
    { id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high' }
  ])
  agyAdapter.catalogAuthStatus = 'unauthenticated'

  const ctx = await setupEngineWithSubagentMcp({
    providers: placeholderCachedProviders,
    agyAdapter,
    listProviders: async () => {
      listProvidersCalls += 1
      return realProviders
    }
  })
  t.after(() => ctx.cleanup())

  const repoDir = path.join(ctx.root, 'p0-engine-repo')
  await initTempGitRepo(repoDir)

  const parent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'P0 Parent'
  })
  const parentCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: parent.id,
    rootSessionId: parent.id,
    depth: 0,
    maxDepth: 1,
    ancestorIds: []
  })!

  // 1. resolveProviders() calls listProviders() (ignores non-empty uninstalled cached placeholders)
  //    and prefers catalog.authStatus === 'unauthenticated' over provider.authStatus === 'unknown'
  const enginesRes = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_list_engines')
  assert.equal(enginesRes.isError, false)
  assert.ok(listProvidersCalls >= 1, 'resolveProviders must invoke listProviders() instead of short-circuiting on placeholders')
  const engines = enginesRes.data.engines as Array<{ engine: string; installed: boolean; auth_status: string; available: boolean }>
  const codexInfo = engines.find((e) => e.engine === 'codex')
  const agyInfo = engines.find((e) => e.engine === 'antigravity')
  assert.equal(codexInfo?.installed, true)
  assert.equal(codexInfo?.available, true)
  assert.equal(agyInfo?.installed, true)
  assert.equal(agyInfo?.auth_status, 'unauthenticated', 'catalog.authStatus=unauthenticated must override provider.authStatus=unknown')
  assert.equal(agyInfo?.available, false)

  const unauthSpawn = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Should Fail Unauth',
    prompt: 'Blocked'
  })
  assert.equal(unauthSpawn.isError, true)
  assert.equal(unauthSpawn.data.code, 'engine_unauthenticated')

  // 2. promoteSubagentSession full lifecycle + forkSession subagentMeta strip
  const spawned = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Promote Target',
    prompt: 'Work on task'
  })
  assert.equal(spawned.isError, false)
  const childId = String(spawned.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(childId), 2000, 'child turn 1')
  const childT1 = ctx.codexAdapter.activeTurnBySession.get(childId)!
  assert.equal(childT1.params.subagentMcp?.currentDepth, 1)
  childT1.complete()

  const promoted = await ctx.engine.promoteSubagentSession(childId)
  assert.ok(promoted)
  assert.equal(promoted.sessionRole, 'standard')
  assert.equal(promoted.subagentMeta, null, 'promoteSubagentSession must clear subagentMeta')
  assert.equal(
    promoted.promotedFromSubagentMeta?.parentSessionId,
    parent.id,
    'promoteSubagentSession must preserve lineage in promotedFromSubagentMeta'
  )
  assert.equal(
    (await ctx.engine.listSubagentSessions(parent.id)).some((s) => s.id === childId),
    false,
    'listSubagentSessions(parent) must exclude promoted child'
  )

  // Subsequent turn on promoted session MUST NOT emit parentSessionId/rootSessionId AND resets to depth=0 (can spawn!)
  const evStart = ctx.events.length
  const promotedSend = await ctx.engine.sendMessage(childId, { text: 'Continue as standalone' })
  assert.equal(promotedSend.ok, true)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(childId), 2000, 'promoted standalone turn')
  const promotedHandle = ctx.codexAdapter.activeTurnBySession.get(childId)!
  const promotedMcp = promotedHandle.params.subagentMcp
  assert.ok(promotedMcp, 'Promoted session must receive a fresh subagentMcp config')
  assert.equal(promotedMcp.currentDepth, 0, 'Promoted session must reset to depth=0')
  assert.equal(promotedMcp.maxDepth, 1)

  // Promoted session CAN spawn its own subagent even at maxDepth=1!
  const ownSpawn = await callSubagentTool(promotedMcp.mcpUrl, promotedMcp.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Child of Promoted',
    prompt: 'Sub-task'
  })
  assert.equal(ownSpawn.isError, false, 'Promoted session at depth=0 must be able to spawn its own subagent')
  const ownChildId = String(ownSpawn.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(ownChildId), 2000, 'child of promoted turn')
  ctx.codexAdapter.activeTurnBySession.get(ownChildId)!.complete()
  promotedHandle.complete()

  const promotedTurnEvents = ctx.events.slice(evStart).filter((e) => e.sessionId === childId)
  assert.ok(promotedTurnEvents.length >= 2)
  assert.equal(
    promotedTurnEvents.some((e) => Boolean(e.parentSessionId) || Boolean(e.rootSessionId)),
    false,
    'Promoted standalone session must NEVER emit parentSessionId or rootSessionId'
  )

  // forkSession strips subagentMeta & promotedFromSubagentMeta and sets sessionRole: 'standard'
  const forked = await ctx.engine.forkSession(childId)
  assert.ok(forked)
  assert.equal(forked.sessionRole, 'standard')
  assert.equal(forked.subagentMeta, null)
  assert.equal(forked.promotedFromSubagentMeta, null)

  // 3. Post-turn native subagent approval through LocalAgentEngine
  // Case A: parent completes FIRST -> post-turn child approval -> resolve -> parent settles to 'idle' (NOT stuck 'running'!)
  await ctx.engine.sendMessage(parent.id, { text: 'Run native bg child' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(parent.id), 2000, 'parent native turn 1')
  const pTurn1 = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  const pMsg1 = pTurn1.params.messageId
  pTurn1.emit({
    type: 'subagent_updated',
    sessionId: parent.id,
    messageId: pMsg1,
    agent: { id: 'nat-post-1', source: 'native', agentType: 'codex', title: 'BgNative', status: 'running' }
  })
  pTurn1.complete()
  assert.equal((await ctx.engine.getSession(parent.id))?.status, 'idle')

  // Emit post-turn child approval while parent has NO active turn
  pTurn1.emit({
    type: 'approval_requested',
    sessionId: parent.id,
    messageId: pMsg1,
    subagentId: 'nat-post-1',
    approval: {
      id: 'ap-post-1',
      type: 'approval',
      approvalId: 'appr-post-1',
      subagentId: 'nat-post-1',
      title: 'Late bg cmd',
      summary: 'echo late',
      options: DEFAULT_APPROVAL_OPTIONS,
      status: 'pending'
    }
  })
  assert.equal((await ctx.engine.getSession(parent.id))?.status, 'waiting_approval')

  const postResolveIdx = ctx.events.length
  pTurn1.emit({
    type: 'approval_resolved',
    sessionId: parent.id,
    subagentId: 'nat-post-1',
    approvalId: 'appr-post-1',
    status: 'approved',
    chosenOption: 'allow_once'
  })
  assert.equal(
    (await ctx.engine.getSession(parent.id))?.status,
    'idle',
    'Resolving post-turn native subagent approval must settle parent to idle (NOT running)'
  )
  const postResolvedEv = ctx.events
    .slice(postResolveIdx)
    .find((e): e is Extract<AgentStreamEvent, { type: 'approval_resolved' }> => e.type === 'approval_resolved' && e.approvalId === 'appr-post-1')
  assert.equal(postResolvedEv?.sessionStatus, 'idle')

  // Case B: parent turn_completed while native child approval is STILL pending -> keeps 'waiting_approval'!
  await ctx.engine.sendMessage(parent.id, { text: 'Parent finishes while child pending' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(parent.id), 2000, 'parent native turn 2')
  const pTurn2 = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  const pMsg2 = pTurn2.params.messageId
  pTurn2.emit({
    type: 'subagent_updated',
    sessionId: parent.id,
    messageId: pMsg2,
    agent: { id: 'nat-hold-1', source: 'native', agentType: 'codex', title: 'HoldNative', status: 'running' }
  })
  pTurn2.emit({
    type: 'approval_requested',
    sessionId: parent.id,
    messageId: pMsg2,
    subagentId: 'nat-hold-1',
    approval: {
      id: 'ap-hold-1',
      type: 'approval',
      approvalId: 'appr-hold-1',
      subagentId: 'nat-hold-1',
      title: 'Hold cmd',
      summary: 'echo hold',
      options: DEFAULT_APPROVAL_OPTIONS,
      status: 'pending'
    }
  })
  const holdCompleteIdx = ctx.events.length
  pTurn2.complete()
  assert.equal(
    (await ctx.engine.getSession(parent.id))?.status,
    'waiting_approval',
    'Parent turn_completed with pending native child approval must stay waiting_approval'
  )
  const holdCompEv = ctx.events
    .slice(holdCompleteIdx)
    .find((e): e is Extract<AgentStreamEvent, { type: 'turn_completed' }> => e.type === 'turn_completed' && e.sessionId === parent.id)
  assert.equal(holdCompEv?.sessionStatus, 'waiting_approval')

  // 4. readSubagentTrace via LocalAgentEngine merges hydrated blocks onto parent NativeSubagent (preserving pending approvals)
  ctx.codexAdapter.readSubagentTraceHandler = async (sessId, subId) => {
    assert.equal(sessId, parent.id)
    assert.equal(subId, 'nat-hold-1')
    return [
      { id: 'hyd-th-1', type: 'thinking', text: 'Hydrated thought', done: true },
      { id: 'hyd-tx-1', type: 'text', text: 'Hydrated native summary' }
    ]
  }
  const hydrateIdx = ctx.events.length
  const hydrated = await ctx.engine.readSubagentTrace(parent.id, 'nat-hold-1')
  assert.ok(hydrated && hydrated.length === 2)
  const hydratedSnap = await ctx.engine.getSession(parent.id)
  const hydratedAgent = hydratedSnap?.messages.find((m) => m.id === pMsg2)?.subagents?.find((s) => s.id === 'nat-hold-1')
  assert.ok(hydratedAgent?.blocks?.some((b) => b.type === 'text' && b.text === 'Hydrated native summary'))
  assert.ok(hydratedAgent?.blocks?.some((b) => b.type === 'approval' && b.approvalId === 'appr-hold-1' && b.status === 'pending'))
  assert.ok(
    ctx.events
      .slice(hydrateIdx)
      .some((e) => e.type === 'subagent_updated' && e.sessionId === parent.id && e.agent.id === 'nat-hold-1')
  )

  // Finally resolve the pending hold approval -> settles cleanly to idle
  pTurn2.emit({
    type: 'approval_resolved',
    sessionId: parent.id,
    subagentId: 'nat-hold-1',
    approvalId: 'appr-hold-1',
    status: 'approved',
    chosenOption: 'allow_once'
  })
  assert.equal((await ctx.engine.getSession(parent.id))?.status, 'idle')
})

test('Wave-2 MCP P0/P1: subagent_wait anti-spin & mode=all truthfulness, subagent_send queued follow-up & interrupt drain without pausedQueues stranding, parallel spawn race, replySubagentQuestion race, restart persistence, and per-(caller,engine) async circuit breaker', async (t) => {
  const ctx = await setupEngineWithSubagentMcp({
    maxConcurrentChildren: 2,
    circuitBreakerThreshold: 3
  })
  t.after(() => ctx.cleanup())

  const repoDir = path.join(ctx.root, 'p0-mcp-repo')
  await initTempGitRepo(repoDir)

  const parent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Wait & Concurrency Parent'
  })
  // Establish an assistant message on parent so mirrored NativeSubagent cards (including pendingParentQuestion) attach cleanly
  await ctx.engine.sendMessage(parent.id, { text: 'Coordinate workers' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(parent.id), 2000, 'parent initial turn')
  ctx.codexAdapter.activeTurnBySession.get(parent.id)!.complete()

  const parentCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: parent.id,
    rootSessionId: parent.id,
    depth: 0,
    maxDepth: 1,
    ancestorIds: []
  })!

  // 1. Parallel subagent_spawn fan-out race: concurrency cap & request_id idempotency atomicity
  const parallelSameReq = await Promise.all(
    Array.from({ length: 4 }, () =>
      callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
        engine: 'codex',
        title: 'Idempotent Worker',
        prompt: 'Single spawn',
        request_id: 'race-idem-1'
      })
    )
  )
  assert.ok(parallelSameReq.every((r) => !r.isError))
  const uniqueIdemIds = new Set(parallelSameReq.map((r) => String(r.data.subagent_id)))
  assert.equal(uniqueIdemIds.size, 1, 'Parallel identical request_id spawns must atomically create exactly 1 child')
  const childAId = [...uniqueIdemIds][0]!

  // Now fire 5 MORE parallel distinct spawns -> only 1 more slot remains (maxConcurrentChildren = 2)
  const parallelFanout = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
        engine: 'antigravity',
        title: `Fanout ${idx}`,
        prompt: `Task ${idx}`
      })
    )
  )
  const succeededFanout = parallelFanout.filter((r) => !r.isError)
  const blockedFanout = parallelFanout.filter((r) => r.isError && r.data.code === 'max_concurrent_children')
  assert.equal(succeededFanout.length, 1, 'Atomic spawn admission must enforce maxConcurrentChildren=2 under parallel fan-out')
  assert.equal(blockedFanout.length, 4)
  const childBId = String(succeededFanout[0]!.data.subagent_id)

  await waitFor(
    () => ctx.codexAdapter.activeTurnBySession.has(childAId) && ctx.agyAdapter.activeTurnBySession.has(childBId),
    2000,
    'childA and childB turns active'
  )
  const childAHandle = ctx.codexAdapter.activeTurnBySession.get(childAId)!
  const childBHandle = ctx.agyAdapter.activeTurnBySession.get(childBId)!

  // 2. subagent_wait anti-spin on unchanged waiting_approval & mode='all' truthfulness
  // Put childA in waiting_approval and complete childB!
  childAHandle.emit({
    type: 'approval_requested',
    sessionId: childAId,
    messageId: childAHandle.params.messageId,
    approval: {
      id: 'ap-spin-1',
      type: 'approval',
      approvalId: 'appr-spin-1',
      title: 'Run db push',
      summary: 'npm run db:push',
      options: DEFAULT_APPROVAL_OPTIONS,
      status: 'pending'
    }
  })
  childBHandle.complete()

  // First wait (mode: 'all') MUST report waiting_human (NEVER all_settled while childA awaits approval!)
  const waitAll1 = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_wait', {
    subagent_ids: [childAId, childBId],
    mode: 'all',
    timeout_ms: 10000
  })
  assert.equal(waitAll1.isError, false)
  assert.equal(waitAll1.data.reason, 'waiting_human')
  assert.notEqual(waitAll1.data.reason, 'all_settled')

  // Second wait with UNCHANGED appr-spin-1 MUST block (NOT 0ms spin!) until human resolves approval & childA completes
  let waitAll2Settled = false
  const waitAll2Promise = callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_wait', {
    subagent_ids: [childAId, childBId],
    mode: 'all',
    timeout_ms: 10000
  }).then((res) => {
    waitAll2Settled = true
    return res
  })
  await new Promise((r) => setTimeout(r, 140))
  assert.equal(
    waitAll2Settled,
    false,
    'Repeated subagent_wait on unchanged waiting_approval must block instead of 0ms busy-spinning'
  )

  // Now approve childA and finish its turn -> waitAll2 wakes immediately with reason: 'all_settled'!
  await ctx.engine.respondApproval(childAId, 'appr-spin-1', 'allow_once')
  childAHandle.complete()
  const waitAll2 = await waitAll2Promise
  assert.equal(waitAll2.isError, false)
  assert.equal(waitAll2.data.reason, 'all_settled')
  assert.equal(waitAll2.data.timed_out, false)

  // 3. subagent_send queued follow-up does NOT wake subagent_wait early + interrupt: true drains cleanly
  const sendT1 = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_send', {
    subagent_id: childAId,
    message: 'Run step 1'
  })
  assert.equal(sendT1.isError, false)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(childAId), 2000, 'childA step 1 turn')
  const step1Handle = ctx.codexAdapter.activeTurnBySession.get(childAId)!

  // Queue step 2 while step 1 is still running
  const queuedSend = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_send', {
    subagent_id: childAId,
    message: 'Run step 2',
    interrupt: false
  })
  assert.equal(queuedSend.isError, false)
  assert.equal(queuedSend.data.delivery, 'queued')

  let queuedWaitResolved = false
  const queuedWaitPromise = callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_wait', {
    subagent_ids: [childAId],
    mode: 'all',
    timeout_ms: 10000
  }).then((res) => {
    queuedWaitResolved = true
    return res
  })

  // Finish step 1 -> queued step 2 must auto-drain and subagent_wait must NOT wake early!
  step1Handle.complete()
  await waitFor(
    () =>
      ctx.codexAdapter.activeTurnBySession.has(childAId) &&
      ctx.codexAdapter.activeTurnBySession.get(childAId) !== step1Handle,
    2000,
    'childA queued step 2 auto-drain'
  )
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(
    queuedWaitResolved,
    false,
    'subagent_wait must NOT wake early at Turn 1 completion while queued Turn 2 is draining'
  )
  const step2Handle = ctx.codexAdapter.activeTurnBySession.get(childAId)!
  step2Handle.emit({
    type: 'text_delta',
    sessionId: childAId,
    messageId: step2Handle.params.messageId,
    blockId: 's2-txt',
    delta: 'Step 2 complete'
  })
  step2Handle.complete()
  const queuedWaitOut = await queuedWaitPromise
  assert.equal(queuedWaitOut.data.reason, 'all_settled')

  // Test interrupt: true with a delayed abort (non-steer adapter) -> drains cleanly without stranding behind pausedQueues!
  ctx.agyAdapter.abortDelayMs = 80
  await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_send', {
    subagent_id: childBId,
    message: 'Long task'
  })
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(childBId), 2000, 'childB long task')
  const prevBHandle = ctx.agyAdapter.activeTurnBySession.get(childBId)!
  const interruptRes = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_send', {
    subagent_id: childBId,
    message: 'Interrupt pivot',
    interrupt: true
  })
  assert.equal(interruptRes.isError, false)
  assert.equal(ctx.engine.isQueuePaused(childBId), false, 'interrupt: true must not strand child behind pausedQueues')
  await waitFor(
    () =>
      ctx.agyAdapter.activeTurnBySession.has(childBId) &&
      ctx.agyAdapter.activeTurnBySession.get(childBId) !== prevBHandle,
    2000,
    'childB interrupted follow-up turn started'
  )
  ctx.agyAdapter.abortDelayMs = 0
  const childBActiveHandle = ctx.agyAdapter.activeTurnBySession.get(childBId)!

  // 4. replySubagentQuestion human UI reply races cleanly with parent subagent_reply (first-answer-wins)
  //    and mirrors pendingParentQuestion onto parent NativeSubagent
  const childBMcp = childBActiveHandle.params.subagentMcp!
  const askPromise = callSubagentTool(childBMcp.mcpUrl, childBMcp.token, 'subagent_ask_parent', {
    question: 'Use strict mode?',
    options: ['Yes', 'No'],
    timeout_ms: 10000
  })

  // Wait until pendingParentQuestion is mirrored onto parent NativeSubagent
  let mirroredQuestionId: string | null = null
  await waitFor(() => {
    const parentSnap = (ctx.engine as unknown as { sessions: Map<string, LocalSession> }).sessions.get(parent.id)
    for (const m of parentSnap?.messages ?? []) {
      const card = m.subagents?.find((s) => s.id === childBId)
      if (card?.pendingParentQuestion?.questionId) {
        mirroredQuestionId = card.pendingParentQuestion.questionId
        return true
      }
    }
    return false
  }, 2000, 'pendingParentQuestion mirrored on parent NativeSubagent')
  assert.ok(mirroredQuestionId)

  // Race human UI reply vs parent MCP subagent_reply -> strictly first-answer-wins!
  const [humanReply, mcpReply] = await Promise.all([
    ctx.engine.replySubagentQuestion(parent.id, mirroredQuestionId!, 'Yes (from human UI)'),
    callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_reply', {
      question_id: mirroredQuestionId!,
      answer: 'No (from parent MCP)'
    })
  ])
  const humanWon = humanReply.ok
  const mcpWon = !mcpReply.isError
  assert.equal(
    Number(humanWon) + Number(mcpWon),
    1,
    'Exactly one of human UI reply or parent subagent_reply must win first-answer-wins race'
  )
  const askOut = await askPromise
  assert.equal(askOut.data.answered, true)
  assert.equal(askOut.data.answer, humanWon ? 'Yes (from human UI)' : 'No (from parent MCP)')

  // pendingParentQuestion must be cleared on parent mirror once answered
  const parentAfterReply = await ctx.engine.getSession(parent.id)
  const mirroredAfterReply = parentAfterReply?.messages
    .flatMap((m) => m.subagents ?? [])
    .find((s) => s.id === childBId)
  assert.equal(mirroredAfterReply?.pendingParentQuestion ?? null, null)

  // 5. Restart persistence of subagentReportDone (failed -> 'errored') & subagentStopped ('cancelled')
  const failReport = await callSubagentTool(childBMcp.mcpUrl, childBMcp.token, 'subagent_report_done', {
    outcome: 'failed',
    summary: 'Schema check failed'
  })
  assert.equal(failReport.isError, false)
  childBActiveHandle.complete()

  await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_stop', {
    subagent_id: childAId
  })
  await new Promise((r) => setTimeout(r, 40))

  // Reload fresh LocalAgentEngine + fresh SubagentMcpServer from the SAME userDataPath!
  const reloadedSpaceManager = new SpaceManager(ctx.userDataPath, () => ({
    codex: 'codex-user-1',
    antigravity: 'agy-user-1',
    employeeId: 'emp-1'
  }))
  await reloadedSpaceManager.init()
  const reloadedEngine = new LocalAgentEngine({
    userDataPath: ctx.userDataPath,
    spaceManager: reloadedSpaceManager,
    personalWorktrees: ctx.personalWorktrees,
    getMcpEnv: () => null,
    getSyncedSkillsSummary: async () => EMPTY_SYNCED_SKILLS,
    getProject: () => null,
    getSettings: () => ctx.settings,
    getMainWindow: () => null,
    emitEvent: () => undefined
  })
  const reloadedMcp = new SubagentMcpServer({
    engine: reloadedEngine,
    personalWorktrees: ctx.personalWorktrees,
    getSettings: () => ctx.settings,
    getCachedProviders: () => [
      makeProviderStatus('codex', 'Codex'),
      makeProviderStatus('antigravity', 'Antigravity')
    ]
  })
  await reloadedMcp.start()
  reloadedEngine.setSubagentMcpServer(reloadedMcp)
  await reloadedEngine.init()
  t.after(async () => {
    await reloadedMcp.stop().catch(() => undefined)
    await reloadedEngine.disposeAll().catch(() => undefined)
  })

  const reloadedCfg = reloadedMcp.issueSessionConfig({
    sessionId: parent.id,
    rootSessionId: parent.id,
    depth: 0,
    maxDepth: 1,
    ancestorIds: []
  })!
  const statusFailedAfterRestart = await callSubagentTool(reloadedCfg.mcpUrl, reloadedCfg.token, 'subagent_status', {
    subagent_id: childBId
  })
  assert.equal(
    statusFailedAfterRestart.data.status,
    'errored',
    'Persisted failed subagentReportDone must still classify as errored after restart'
  )
  const statusStoppedAfterRestart = await callSubagentTool(reloadedCfg.mcpUrl, reloadedCfg.token, 'subagent_status', {
    subagent_id: childAId
  })
  assert.equal(
    statusStoppedAfterRestart.data.status,
    'cancelled',
    'Persisted subagentStopped must still classify as cancelled after restart'
  )

  // 6. Per-(caller, engine) 3-strike circuit breaker on async zero-progress turn_failed + reset on progress/cooldown
  const cbParent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Async CB Parent'
  })
  const cbCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: cbParent.id,
    rootSessionId: cbParent.id,
    depth: 0,
    maxDepth: 1,
    ancestorIds: []
  })!
  ctx.codexAdapter.autoCompleteWith = () => ({ failError: 'Immediate async startup crash' })

  // 2 zero-progress failures -> then 1 child with progress resets strike counter!
  for (let i = 0; i < 2; i++) {
    const sp = await callSubagentTool(cbCfg.mcpUrl, cbCfg.token, 'subagent_spawn', {
      engine: 'codex',
      title: `ZeroProg ${i}`,
      prompt: 'Crash fast'
    })
    assert.equal(sp.isError, false)
    await waitFor(async () => (await ctx.engine.getSession(String(sp.data.subagent_id)))?.status === 'error', 2000, 'async fail')
  }
  ctx.codexAdapter.autoCompleteWith = () => ({ text: 'Made progress!' })
  const progSpawn = await callSubagentTool(cbCfg.mcpUrl, cbCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Progress Reset',
    prompt: 'Succeed'
  })
  assert.equal(progSpawn.isError, false)
  await waitFor(async () => (await ctx.engine.getSession(String(progSpawn.data.subagent_id)))?.status === 'idle', 2000, 'progress done')

  // Now 3 consecutive async zero-progress failures on codex -> trips (cbParent, 'codex') ONLY!
  ctx.codexAdapter.autoCompleteWith = () => ({ failError: 'Async boom' })
  for (let i = 0; i < 3; i++) {
    const sp = await callSubagentTool(cbCfg.mcpUrl, cbCfg.token, 'subagent_spawn', {
      engine: 'codex',
      title: `Strike ${i + 1}`,
      prompt: 'Boom'
    })
    assert.equal(sp.isError, false)
    await waitFor(async () => (await ctx.engine.getSession(String(sp.data.subagent_id)))?.status === 'error', 2000, 'async strike fail')
  }
  const trippedCodex = await callSubagentTool(cbCfg.mcpUrl, cbCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Blocked Codex',
    prompt: 'Should trip'
  })
  assert.equal(trippedCodex.isError, true)
  assert.equal(trippedCodex.data.code, 'circuit_broken')

  // Other engine ('antigravity') on the SAME caller MUST still be allowed (per-(caller, engine) isolation)!
  ctx.agyAdapter.autoCompleteWith = () => ({ text: 'Agy healthy' })
  const agyStillWorks = await callSubagentTool(cbCfg.mcpUrl, cbCfg.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Healthy Agy',
    prompt: 'Works'
  })
  assert.equal(agyStillWorks.isError, false, 'Tripping codex circuit breaker must NOT block antigravity')
  await waitFor(async () => (await ctx.engine.getSession(String(agyStillWorks.data.subagent_id)))?.status === 'idle', 2000, 'agy done')
  ctx.agyAdapter.autoCompleteWith = undefined

  // Cooldown expiry resets the tripped circuit breaker cleanly
  const cbMap = (
    ctx.mcpServer as unknown as {
      circuitBreakerByCallerEngine: Map<string, { failures: number; lastFailureAt: number }>
    }
  ).circuitBreakerByCallerEngine
  const cbEntry = cbMap.get(`${cbParent.id}::codex`)
  assert.ok(cbEntry)
  cbEntry.lastFailureAt = Date.now() - 3 * 60 * 1000
  ctx.codexAdapter.autoCompleteWith = () => ({ text: 'Recovered after cooldown' })
  const afterCooldown = await callSubagentTool(cbCfg.mcpUrl, cbCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Recovered',
    prompt: 'Work after cooldown'
  })
  assert.equal(afterCooldown.isError, false, 'Expired circuit breaker cooldown must allow spawning again')
  ctx.codexAdapter.autoCompleteWith = undefined
})

test('Wave-2 Orca extensions, depth-2 grandchildren, and least-privilege child MCP (read-only workbenchMcp + no browserMcp)', async (t) => {
  const registeredProjectDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-ext-proj-'))
  const outsideForbiddenDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-outside-dir-'))
  t.after(async () => {
    await rm(registeredProjectDir, { recursive: true, force: true })
    await rm(outsideForbiddenDir, { recursive: true, force: true })
  })

  const ctx = await setupEngineWithSubagentMcp({
    maxConcurrentChildren: 8,
    settingsOverride: {
      subagentMaxDepth: 2,
      subagentAllowCoordinatorApproveOnce: false
    },
    listProjects: () => [
      {
        id: 'proj-registered-1',
        spaceKey: 'personal',
        name: 'Registered Project',
        folderPath: registeredProjectDir,
        archived: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }
    ]
  })
  t.after(() => ctx.cleanup())

  const repoDir = path.join(ctx.root, 'orca-repo')
  await initTempGitRepo(repoDir)
  // Create a secondary branch `feature-base` with a branch-only file, then return to `main` and add an uncommitted edit
  await execFileAsync('git', ['checkout', '-b', 'feature-base'], { cwd: repoDir })
  await writeFile(path.join(repoDir, 'branch-only.txt'), 'from feature-base\n', 'utf8')
  await execFileAsync('git', ['add', '-A'], { cwd: repoDir })
  await execFileAsync('git', ['commit', '-m', 'Add branch-only file'], { cwd: repoDir })
  await execFileAsync('git', ['checkout', 'main'], { cwd: repoDir })
  await writeFile(path.join(repoDir, 'app.ts'), 'export const value = 999 // dirty parent edit\n', 'utf8')

  const parent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Orca Coordinator'
  })
  const parentCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: parent.id,
    rootSessionId: parent.id,
    depth: 0,
    maxDepth: 2,
    ancestorIds: []
  })!

  // 1. workspace: 'existing' validates registered project root and rejects outside directories (/etc & unregistered tmpdir)
  const existingOk = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Existing Project Worker',
    prompt: 'Inspect registered project',
    workspace: 'existing',
    workspace_path: registeredProjectDir
  })
  assert.equal(existingOk.isError, false)
  assert.equal(existingOk.data.workspace, 'existing')
  assert.equal(existingOk.data.workspace_path, await realpath(registeredProjectDir))
  const existingChildId = String(existingOk.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(existingChildId), 2000, 'existingChild turn')

  const existingEtcBlocked = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Escape to /etc',
    prompt: 'Nope',
    workspace: 'existing',
    workspace_path: '/etc'
  })
  assert.equal(existingEtcBlocked.isError, true)
  assert.equal(existingEtcBlocked.data.code, 'workspace_path_forbidden')

  const existingOutsideBlocked = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Escape outside',
    prompt: 'Nope',
    workspace: 'existing',
    workspace_path: outsideForbiddenDir
  })
  assert.equal(existingOutsideBlocked.isError, true)
  assert.equal(existingOutsideBlocked.data.code, 'workspace_path_forbidden')

  // 2. base_branch & copy_changes: false worktrees
  const cleanHeadWt = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Clean HEAD WT',
    prompt: 'Check clean HEAD',
    workspace: 'worktree',
    copy_changes: false
  })
  assert.equal(cleanHeadWt.isError, false)
  const cleanHeadPath = String(cleanHeadWt.data.workspace_path)
  assert.equal(
    await readFile(path.join(cleanHeadPath, 'app.ts'), 'utf8'),
    'export const value = 1\n',
    'copy_changes: false must create a clean HEAD worktree without parent uncommitted changes'
  )
  const cleanHeadId = String(cleanHeadWt.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(cleanHeadId), 2000, 'cleanHead turn')
  ctx.codexAdapter.activeTurnBySession.get(cleanHeadId)!.complete()

  const branchWt = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Feature Base WT',
    prompt: 'Work off feature-base',
    workspace: 'worktree',
    base_branch: 'feature-base'
  })
  assert.equal(branchWt.isError, false)
  const branchWtPath = String(branchWt.data.workspace_path)
  assert.equal(
    await readFile(path.join(branchWtPath, 'branch-only.txt'), 'utf8'),
    'from feature-base\n',
    'base_branch worktree must start from the requested branch commit'
  )
  const branchWtId = String(branchWt.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(branchWtId), 2000, 'branchWt turn')
  ctx.codexAdapter.activeTurnBySession.get(branchWtId)!.complete()

  // 3. subagent_deny_approval & subagent_approve_once (setting-gated, allow-once only, rejects questions)
  const existingHandle = ctx.codexAdapter.activeTurnBySession.get(existingChildId)!
  existingHandle.emit({
    type: 'approval_requested',
    sessionId: existingChildId,
    messageId: existingHandle.params.messageId,
    approval: {
      id: 'ap-orca-1',
      type: 'approval',
      approvalId: 'appr-orca-deny',
      title: 'Drop table',
      summary: 'rm -rf tmp',
      options: DEFAULT_APPROVAL_OPTIONS,
      status: 'pending'
    }
  })
  existingHandle.emit({
    type: 'approval_requested',
    sessionId: existingChildId,
    messageId: existingHandle.params.messageId,
    approval: {
      id: 'ap-orca-2',
      type: 'approval',
      approvalId: 'appr-orca-allow',
      title: 'Run tests',
      summary: 'npm test',
      options: DEFAULT_APPROVAL_OPTIONS,
      status: 'pending'
    }
  })
  existingHandle.emit({
    type: 'ask_question_requested',
    sessionId: existingChildId,
    messageId: existingHandle.params.messageId,
    question: {
      id: 'q-orca-human',
      type: 'ask_question',
      questionId: 'q-orca-human',
      title: 'Human decision',
      question: 'Ship today?',
      options: [],
      allowFreeText: true,
      status: 'pending'
    }
  })

  // subagent_approve_once is blocked by default when subagentAllowCoordinatorApproveOnce === false
  const blockedApproveOnce = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_approve_once', {
    subagent_id: existingChildId,
    approval_id: 'appr-orca-allow'
  })
  assert.equal(blockedApproveOnce.isError, true)
  assert.equal(blockedApproveOnce.data.code, 'coordinator_approve_disabled')

  // subagent_deny_approval works by default, delivers reason, and rejects questions
  const denyQuestionRejected = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_deny_approval', {
    subagent_id: existingChildId,
    approval_id: 'q-orca-human'
  })
  assert.equal(denyQuestionRejected.isError, true)
  assert.equal(denyQuestionRejected.data.code, 'human_question_only')

  const denyOk = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_deny_approval', {
    subagent_id: existingChildId,
    approval_id: 'appr-orca-deny',
    reason: 'Too destructive'
  })
  assert.equal(denyOk.isError, false)
  assert.equal(denyOk.data.decision, 'decline')
  assert.equal(denyOk.data.reason_delivered, true)
  assert.ok(
    ctx.codexAdapter.approvalResponses.some(
      (r) => r.sessionId === existingChildId && r.approvalId === 'appr-orca-deny' && r.decision === 'deny'
    )
  )

  // Enable setting -> subagent_approve_once rejects questions and approves strictly with 'allow_once'
  ctx.settings.subagentAllowCoordinatorApproveOnce = true
  const approveQuestionRejected = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_approve_once', {
    subagent_id: existingChildId,
    approval_id: 'q-orca-human'
  })
  assert.equal(approveQuestionRejected.isError, true)
  assert.equal(approveQuestionRejected.data.code, 'human_question_only')

  const approveOnceOk = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_approve_once', {
    subagent_id: existingChildId,
    approval_id: 'appr-orca-allow',
    reason: 'Safe unit tests'
  })
  assert.equal(approveOnceOk.isError, false)
  assert.equal(approveOnceOk.data.decision, 'allow_once')
  assert.ok(
    ctx.codexAdapter.approvalResponses.some(
      (r) => r.sessionId === existingChildId && r.approvalId === 'appr-orca-allow' && r.decision === 'allow_once'
    )
  )
  existingHandle.complete()

  // 4. subagent_keep_open + subagent_spawn({ keep_open: true }) auto-promotion
  const keepOpenCall = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_keep_open', {
    subagent_id: cleanHeadId
  })
  assert.equal(keepOpenCall.isError, false)
  assert.equal(keepOpenCall.data.promoted, true)
  assert.equal((await ctx.engine.getSession(cleanHeadId))?.sessionRole, 'standard')

  const autoKeepSpawn = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Auto Keep Open',
    prompt: 'Finish and stay open',
    keep_open: true
  })
  assert.equal(autoKeepSpawn.isError, false)
  assert.equal(autoKeepSpawn.data.keep_open, true)
  const autoKeepId = String(autoKeepSpawn.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(autoKeepId), 2000, 'autoKeep turn')
  assert.equal((await ctx.engine.getSession(autoKeepId))?.sessionRole, 'subagent')
  ctx.codexAdapter.activeTurnBySession.get(autoKeepId)!.complete()
  await waitFor(
    async () => (await ctx.engine.getSession(autoKeepId))?.sessionRole === 'standard',
    2000,
    'keep_open auto-promotion on clean turn_completed'
  )

  // 5. Depth-2 grandchildren: recursive listSubagentSessions, rootSessionId tagging, replySubagentQuestion, cancelSubagent
  const midSpawn = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Depth-1 Mid',
    prompt: 'Delegate to depth-2'
  })
  assert.equal(midSpawn.isError, false)
  const midId = String(midSpawn.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(midId), 2000, 'mid turn')
  const midMcp = ctx.codexAdapter.activeTurnBySession.get(midId)!.params.subagentMcp!
  assert.equal(midMcp.currentDepth, 1)
  assert.equal(midMcp.maxDepth, 2)

  const grandEventStart = ctx.events.length
  const grandSpawn = await callSubagentTool(midMcp.mcpUrl, midMcp.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Depth-2 Grandchild',
    prompt: 'Execute leaf work'
  })
  assert.equal(grandSpawn.isError, false)
  const grandId = String(grandSpawn.data.subagent_id)
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(grandId), 2000, 'grandchild turn')
  const grandHandle = ctx.agyAdapter.activeTurnBySession.get(grandId)!
  const grandMcp = grandHandle.params.subagentMcp!

  // Recursive listSubagentSessions(parent.id) includes BOTH depth-1 child AND depth-2 grandchild
  const allDescendants = await ctx.engine.listSubagentSessions(parent.id)
  assert.ok(allDescendants.some((s) => s.id === midId))
  assert.ok(allDescendants.some((s) => s.id === grandId))

  // Grandchild stream events carry parentSessionId === midId AND rootSessionId === parent.id
  const grandEvents = ctx.events.slice(grandEventStart).filter((e) => e.sessionId === grandId)
  assert.ok(grandEvents.length >= 1)
  assert.ok(
    grandEvents.every((e) => e.parentSessionId === midId && e.rootSessionId === parent.id),
    'Depth-2 grandchild stream events must carry both parentSessionId and rootSessionId'
  )

  // Root user can answer grandchild's subagent_ask_parent via replySubagentQuestion(parent.id, ...)
  const grandAskPromise = callSubagentTool(grandMcp.mcpUrl, grandMcp.token, 'subagent_ask_parent', {
    question: 'Need root confirmation?',
    timeout_ms: 10000
  })
  let grandQId: string | null = null
  await waitFor(() => {
    const midSnap = (ctx.engine as unknown as { sessions: Map<string, LocalSession> }).sessions.get(midId)
    for (const m of midSnap?.messages ?? []) {
      const card = m.subagents?.find((s) => s.id === grandId)
      if (card?.pendingParentQuestion?.questionId) {
        grandQId = card.pendingParentQuestion.questionId
        return true
      }
    }
    return false
  }, 2000, 'grandchild pendingParentQuestion')
  const rootReplyRes = await ctx.engine.replySubagentQuestion(parent.id, grandQId!, 'Approved by root')
  assert.equal(rootReplyRes.ok, true, 'Root ancestor must be authorized to reply to depth-2 grandchild question')
  const grandAskOut = await grandAskPromise
  assert.equal(grandAskOut.data.answered, true)
  assert.equal(grandAskOut.data.answer, 'Approved by root')

  // Root cancelSubagent(parent.id, grandId) aborts depth-2 grandchild directly
  const cancelGrand = await ctx.engine.cancelSubagent(parent.id, grandId)
  assert.equal(cancelGrand.ok, true)
  assert.ok(ctx.agyAdapter.abortedSessions.includes(grandId))
  ctx.codexAdapter.activeTurnBySession.get(midId)!.complete()

  // 5b. Plan-mode + subagentDefaultWorkspace='worktree' cross-seam guard (#59/#61):
  //     omitted workspace stays 'shared' in plan mode, while explicit workspace='worktree' still creates worktree
  ctx.settings.subagentDefaultWorkspace = 'worktree'
  const planParent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    permissionMode: 'plan',
    title: 'Plan Mode Parent'
  })
  const planCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: planParent.id,
    rootSessionId: planParent.id,
    depth: 0,
    maxDepth: 2,
    ancestorIds: []
  })!
  const planOmittedWs = await callSubagentTool(planCfg.mcpUrl, planCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Plan Default Shared',
    prompt: 'Analyze read-only'
  })
  assert.equal(planOmittedWs.isError, false)
  assert.equal(
    planOmittedWs.data.workspace,
    'shared',
    'Omitted workspace in plan mode must stay shared even when subagentDefaultWorkspace is worktree'
  )
  const planOmittedId = String(planOmittedWs.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(planOmittedId), 2000, 'planOmitted turn')
  ctx.codexAdapter.activeTurnBySession.get(planOmittedId)!.complete()

  const planExplicitWt = await callSubagentTool(planCfg.mcpUrl, planCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Plan Explicit WT',
    prompt: 'Approved worktree edit',
    workspace: 'worktree'
  })
  assert.equal(planExplicitWt.isError, false)
  assert.equal(planExplicitWt.data.workspace, 'worktree')
  const planExplicitId = String(planExplicitWt.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(planExplicitId), 2000, 'planExplicit turn')
  ctx.codexAdapter.activeTurnBySession.get(planExplicitId)!.complete()
  ctx.settings.subagentDefaultWorkspace = 'shared'

  // 6. Least-privilege child mounting: enterprise requirement child gets read-only workbenchMcp + NO browserMcp
  await ctx.spaceManager.syncEnterpriseContext({
    authenticated: true,
    serverUrl: 'https://enterprise.tboat.test',
    teamId: 'team-lp',
    teamName: 'Least Privilege Team',
    employeeId: 'emp-1',
    autoSwitchToEnterprise: true
  })
  const entSpaceKey = ctx.spaceManager.getActiveSpaceKey()
  ctx.engine.setBrowserControlConfig({
    baseUrl: 'http://127.0.0.1:4981',
    mcpUrl: 'http://127.0.0.1:4981/mcp',
    token: 'browser-tok-1'
  })
  ctx.engine.setWorkbenchMcpConfig({
    baseUrl: 'http://127.0.0.1:4982',
    mcpUrl: 'http://127.0.0.1:4982/mcp',
    token: 'wb-bot-tok',
    devToken: 'wb-dev-write-tok',
    readOnlyToken: 'wb-readonly-tok',
    sessionsToken: 'wb-sessions-tok'
  })

  const entParent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Enterprise Req Parent',
    spaceKey: entSpaceKey,
    requirementId: 'req-42'
  })
  await ctx.engine.sendMessage(entParent.id, { text: 'Start req parent' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(entParent.id), 2000, 'entParent turn')
  const entParentParams = ctx.codexAdapter.activeTurnBySession.get(entParent.id)!.params
  assert.ok(entParentParams.browserMcp, 'Foreground enterprise parent must mount browserMcp')
  assert.equal(entParentParams.workbenchMcp?.token, 'wb-dev-write-tok', 'Parent req session must get devToken workbenchMcp')

  const entChild = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Enterprise Req Child',
    spaceKey: entSpaceKey,
    requirementId: 'req-42',
    sessionRole: 'subagent',
    subagentMeta: {
      parentSessionId: entParent.id,
      parentMessageId: entParentParams.messageId,
      subagentId: '',
      depth: 1,
      isolation: 'shared'
    }
  })
  await ctx.engine.sendMessage(entChild.id, { text: 'Start req child', automated: true })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(entChild.id), 2000, 'entChild turn')
  const entChildParams = ctx.codexAdapter.activeTurnBySession.get(entChild.id)!.params
  assert.equal(entChildParams.browserMcp, null, 'Background subagent child must NOT mount foreground browserMcp')
  assert.equal(
    entChildParams.workbenchMcp?.token,
    'wb-readonly-tok',
    'Subagent child in requirement session must mount read-only workbenchMcp token'
  )

  ctx.codexAdapter.activeTurnBySession.get(entChild.id)!.complete()
  ctx.codexAdapter.activeTurnBySession.get(entParent.id)!.complete()
})

// ═════════════════════════════════════════════════════════════════════════════
// 6. COLLABORATION RULES, CLOSURE LOOP (收口闭环), AND LINEAGE PROTECTION
// ═════════════════════════════════════════════════════════════════════════════

test('Collaboration rules: static Turn-1 native-first + cross-engine + anti-duplication guidance and shared-workspace coordination_hint', async (t) => {
  const parentGuidance = buildStaticSessionStartSubagentToolsGuidance()
  const parentGuidance2 = buildStaticSessionStartSubagentToolsGuidance()
  assert.equal(parentGuidance, parentGuidance2, 'Turn-1 parent guidance must be 100% static for prompt-cache stability')
  assert.ok(parentGuidance.includes(`<${SUBAGENT_TOOLS_GUIDANCE_TAG}>`))
  assert.ok(parentGuidance.includes(`</${SUBAGENT_TOOLS_GUIDANCE_TAG}>`))
  // Native-first routing
  assert.match(parentGuidance, /native-first/i)
  assert.ok(parentGuidance.includes('`spawn_agent`'))
  assert.ok(parentGuidance.includes('`Task`/`Agent`'))
  assert.ok(parentGuidance.includes('`invoke_subagent`'))
  // Cross-engine / worktree / keep_open escalation
  assert.match(parentGuidance, /different agent\/engine/i)
  assert.match(parentGuidance, /multiple different agents\/engines/i)
  assert.ok(parentGuidance.includes('workspace: "worktree"'))
  assert.ok(parentGuidance.includes('keep_open: true'))
  // Universal collaboration & anti-duplication rules
  assert.match(parentGuidance, /Never duplicate\/redo work/i)
  assert.match(parentGuidance, /strictly partition file ownership/i)
  assert.ok(parentGuidance.includes('subagent_wait(mode: "all")'))
  // Builtin engine list derived from AGENT_KINDS registry (no stale hardcoded subset)
  for (const kind of AGENT_KINDS) {
    assert.ok(parentGuidance.includes(`\`${kind}\``), `Guidance must list registry engine ${kind}`)
  }

  const childGuidance = buildStaticSessionStartSubagentChildGuidance()
  assert.equal(childGuidance, buildStaticSessionStartSubagentChildGuidance())
  assert.ok(childGuidance.includes(`<${SUBAGENT_CHILD_GUIDANCE_TAG}>`))
  assert.ok(childGuidance.includes(`</${SUBAGENT_CHILD_GUIDANCE_TAG}>`))
  assert.match(childGuidance, /owned files\/scope/i)
  assert.match(childGuidance, /never edit unowned files concurrently/i)

  const ctx = await setupEngineWithSubagentMcp({ maxConcurrentChildren: 4 })
  t.after(() => ctx.cleanup())

  const repoDir = path.join(ctx.root, 'rules-repo')
  await initTempGitRepo(repoDir)

  const parent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Rules Parent'
  })

  // Turn 1 injects static guidance; Turn 2 omits systemContext (prompt-cache safe)
  await ctx.engine.sendMessage(parent.id, { text: 'Turn 1' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(parent.id), 2000, 'rules parent turn 1')
  const t1Handle = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  assert.ok(t1Handle.params.systemContext?.includes(parentGuidance))
  const parentMcp = t1Handle.params.subagentMcp!
  assert.ok(parentMcp)

  // Shared workspace spawn MUST include coordination_hint
  const sharedSpawn = await callSubagentTool(parentMcp.mcpUrl, parentMcp.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Shared Analyzer',
    prompt: 'Analyze module A',
    workspace: 'shared'
  })
  assert.equal(sharedSpawn.isError, false)
  assert.equal(sharedSpawn.data.workspace, 'shared')
  assert.equal(sharedSpawn.data.coordination_hint, buildSharedWorkspaceCoordinationHint())
  const sharedChildId = String(sharedSpawn.data.subagent_id)
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(sharedChildId), 2000, 'shared child turn')
  const sharedChildHandle = ctx.agyAdapter.activeTurnBySession.get(sharedChildId)!
  assert.ok(
    sharedChildHandle.params.systemContext?.includes(childGuidance),
    'TBoat child Turn 1 must inject static child guidance'
  )

  // Worktree spawn omits shared coordination_hint
  const wtSpawn = await callSubagentTool(parentMcp.mcpUrl, parentMcp.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Worktree Editor',
    prompt: 'Edit module B',
    workspace: 'worktree'
  })
  assert.equal(wtSpawn.isError, false)
  assert.equal(wtSpawn.data.workspace, 'worktree')
  assert.equal(wtSpawn.data.coordination_hint, undefined)
  const wtChildId = String(wtSpawn.data.subagent_id)
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(wtChildId), 2000, 'wt child turn')

  sharedChildHandle.complete()
  ctx.codexAdapter.activeTurnBySession.get(wtChildId)!.complete()
  t1Handle.complete()

  await ctx.engine.sendMessage(parent.id, { text: 'Turn 2' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(parent.id), 2000, 'rules parent turn 2')
  const t2Handle = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  assert.equal(t2Handle.params.systemContext, undefined, 'Turn 2 must keep systemContext undefined for prompt cache')
  t2Handle.complete()
})

test('Closure loop: auto-settlement wake fires once when all tracked children settle after parent finishes early', async (t) => {
  const ctx = await setupEngineWithSubagentMcp({ maxConcurrentChildren: 4 })
  t.after(() => ctx.cleanup())

  const repoDir = path.join(ctx.root, 'closure-settle-repo')
  await initTempGitRepo(repoDir)

  const parent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Closure Parent'
  })

  await ctx.engine.sendMessage(parent.id, { text: 'Delegate API and UI tasks' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(parent.id), 2000, 'parent turn 1')
  const pTurn1 = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  const parentMcp = pTurn1.params.subagentMcp!

  const s1 = await callSubagentTool(parentMcp.mcpUrl, parentMcp.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'API Worker',
    prompt: 'Build API',
    workspace: 'worktree'
  })
  const s2 = await callSubagentTool(parentMcp.mcpUrl, parentMcp.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'UI Worker',
    prompt: 'Build UI',
    workspace: 'shared'
  })
  const child1Id = String(s1.data.subagent_id)
  const child1WtPath = String(s1.data.workspace_path)
  const child1Branch = String(s1.data.worktree_branch)
  const child2Id = String(s2.data.subagent_id)

  await waitFor(
    () =>
      ctx.agyAdapter.activeTurnBySession.has(child1Id) &&
      ctx.codexAdapter.activeTurnBySession.has(child2Id),
    2000,
    'both children running'
  )
  const c1Handle = ctx.agyAdapter.activeTurnBySession.get(child1Id)!
  const c2Handle = ctx.codexAdapter.activeTurnBySession.get(child2Id)!

  // Parent finishes Turn 1 early WITHOUT calling subagent_wait while both children are still running
  pTurn1.complete()
  await waitFor(async () => (await ctx.engine.getSession(parent.id))?.status === 'idle', 2000, 'parent idle')

  // Child 1 edits a file in its worktree, reports done, and completes -> Child 2 is STILL running, so parent must NOT wake yet!
  await writeFile(path.join(child1WtPath, 'api.ts'), 'export const api = true\n', 'utf8')
  const c1Mcp = c1Handle.params.subagentMcp!
  await callSubagentTool(c1Mcp.mcpUrl, c1Mcp.token, 'subagent_report_done', {
    outcome: 'succeeded',
    summary: 'API endpoints implemented and tested',
    files_modified: ['api.ts']
  })
  c1Handle.complete()
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(
    ctx.codexAdapter.turnsBySession.get(parent.id)?.length,
    1,
    'Parent must NOT wake before the last tracked active child settles'
  )

  // Child 2 edits a shared file, emits conclusion text, and completes -> parent MUST auto-wake ONCE with structured settlement!
  c2Handle.emit({
    type: 'file_changed',
    sessionId: child2Id,
    messageId: c2Handle.params.messageId,
    blockId: 'fc-ui',
    change: {
      path: 'src/ui.ts',
      kind: 'modified',
      additions: 12,
      deletions: 2,
      source: 'agent',
      updatedAt: new Date().toISOString()
    }
  })
  c2Handle.emit({
    type: 'text_delta',
    sessionId: child2Id,
    messageId: c2Handle.params.messageId,
    blockId: 'tx-ui',
    delta: 'UI component wired cleanly'
  })
  c2Handle.complete()

  await waitFor(
    () => (ctx.codexAdapter.turnsBySession.get(parent.id)?.length ?? 0) === 2,
    3000,
    'parent auto-settlement wake'
  )
  const wakeHandle = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  assert.ok(wakeHandle)
  assert.ok(wakeHandle.params.text.includes(`<${SUBAGENT_SETTLEMENT_TAG}>`))
  assert.ok(wakeHandle.params.text.includes(`</${SUBAGENT_SETTLEMENT_TAG}>`))
  assert.ok(wakeHandle.params.text.includes(`subagent_id=${child1Id}`))
  assert.ok(wakeHandle.params.text.includes(`subagent_id=${child2Id}`))
  assert.ok(wakeHandle.params.text.includes('"API Worker"'))
  assert.ok(wakeHandle.params.text.includes('"UI Worker"'))
  assert.ok(wakeHandle.params.text.includes(`worktree_branch=${JSON.stringify(child1Branch)}`))
  assert.ok(wakeHandle.params.text.includes('modified_files_count=1'))
  assert.ok(wakeHandle.params.text.includes('API endpoints implemented and tested'))
  assert.ok(wakeHandle.params.text.includes('UI component wired cleanly'))
  assert.match(wakeHandle.params.text, /Do NOT re-run or duplicate/i)

  const parentSnap = await ctx.engine.getSession(parent.id)
  const wakeUserMsg = [...(parentSnap?.messages ?? [])].reverse().find((m) => m.role === 'user')
  assert.equal(wakeUserMsg?.automated, true, 'Auto-settlement follow-up turn must be flagged automated: true')

  // Complete wake turn cleanly -> must NOT loop or trigger any further wake
  wakeHandle.complete()
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(ctx.codexAdapter.turnsBySession.get(parent.id)?.length, 2)
})

test('Closure loop safety: NEVER auto-wakes after parent abortTurn, stopped turn, rewindSession, or cascade deleteSession', async (t) => {
  const ctx = await setupEngineWithSubagentMcp({ maxConcurrentChildren: 6 })
  t.after(() => ctx.cleanup())

  const repoDir = path.join(ctx.root, 'closure-abort-repo')
  await initTempGitRepo(repoDir)

  // 1. User calls abortTurn(parent) while parent is idle with a tracked active child
  const pAbortIdle = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Abort Idle Parent'
  })
  await ctx.engine.sendMessage(pAbortIdle.id, { text: 'Start work' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(pAbortIdle.id), 2000, 'pAbortIdle turn')
  const hAbortIdle = ctx.codexAdapter.activeTurnBySession.get(pAbortIdle.id)!
  const sA = await callSubagentTool(hAbortIdle.params.subagentMcp!.mcpUrl, hAbortIdle.params.subagentMcp!.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Worker A',
    prompt: 'Long job'
  })
  const childAId = String(sA.data.subagent_id)
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(childAId), 2000, 'childA turn')
  hAbortIdle.complete()
  await waitFor(async () => (await ctx.engine.getSession(pAbortIdle.id))?.status === 'idle', 2000, 'pAbortIdle idle')

  await ctx.engine.abortTurn(pAbortIdle.id)
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(
    ctx.codexAdapter.turnsBySession.get(pAbortIdle.id)?.length,
    1,
    'abortTurn on parent must clear closure tracking and NEVER auto-wake parent'
  )

  // 2. Parent turn itself completes with stopped: true -> children later finishing must NOT auto-wake parent
  const pStopped = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Stopped Turn Parent'
  })
  await ctx.engine.sendMessage(pStopped.id, { text: 'Start stopped work' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(pStopped.id), 2000, 'pStopped turn')
  const hStopped = ctx.codexAdapter.activeTurnBySession.get(pStopped.id)!
  const sB = await callSubagentTool(hStopped.params.subagentMcp!.mcpUrl, hStopped.params.subagentMcp!.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Worker B',
    prompt: 'Job B'
  })
  const childBId = String(sB.data.subagent_id)
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(childBId), 2000, 'childB turn')
  hStopped.complete({ stopped: true })
  await waitFor(async () => (await ctx.engine.getSession(pStopped.id))?.status === 'idle', 2000, 'pStopped idle')
  ctx.agyAdapter.activeTurnBySession.get(childBId)!.complete()
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(
    ctx.codexAdapter.turnsBySession.get(pStopped.id)?.length,
    1,
    'Stopped/interrupted parent turn must NOT track or auto-wake when children finish'
  )

  // 3. rewindSession clears closure tracking before aborting truncated children
  const pRewind = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Rewind Parent'
  })
  const sendRewind = await ctx.engine.sendMessage(pRewind.id, { text: 'Start rewindable work' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(pRewind.id), 2000, 'pRewind turn')
  const hRewind = ctx.codexAdapter.activeTurnBySession.get(pRewind.id)!
  const sC = await callSubagentTool(hRewind.params.subagentMcp!.mcpUrl, hRewind.params.subagentMcp!.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Worker C',
    prompt: 'Job C'
  })
  const childCId = String(sC.data.subagent_id)
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(childCId), 2000, 'childC turn')
  hRewind.complete()
  await waitFor(async () => (await ctx.engine.getSession(pRewind.id))?.status === 'idle', 2000, 'pRewind idle')

  const rewindRes = await ctx.engine.rewindSession(pRewind.id, sendRewind.userMessage!.id, { mode: 'chat' })
  assert.equal(rewindRes.ok, true)
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(
    ctx.codexAdapter.turnsBySession.get(pRewind.id)?.length,
    1,
    'rewindSession must clear closure tracking before stopping children and NEVER wake parent'
  )

  // 4. deleteSession clears parent closure tracking BEFORE cascade-deleting active children
  const pDelete = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Delete Parent'
  })
  await ctx.engine.sendMessage(pDelete.id, { text: 'Start deletable work' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(pDelete.id), 2000, 'pDelete turn')
  const hDelete = ctx.codexAdapter.activeTurnBySession.get(pDelete.id)!
  const sD = await callSubagentTool(hDelete.params.subagentMcp!.mcpUrl, hDelete.params.subagentMcp!.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Worker D',
    prompt: 'Job D'
  })
  const childDId = String(sD.data.subagent_id)
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(childDId), 2000, 'childD turn')
  hDelete.complete()
  await waitFor(async () => (await ctx.engine.getSession(pDelete.id))?.status === 'idle', 2000, 'pDelete idle')

  await ctx.engine.deleteSession(pDelete.id)
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(
    ctx.codexAdapter.turnsBySession.get(pDelete.id)?.length,
    1,
    'deleteSession must clear closure tracking BEFORE cascade-deleting children so parent is never woken mid-delete'
  )
})

test('Closure loop: immediate wake on subagent_ask_parent while parent is idle (both orderings) + bounded anti-loop wake cap + manual turn reset', async (t) => {
  const ctx = await setupEngineWithSubagentMcp({
    maxConcurrentChildren: 4,
    maxClosureWakesPerTurn: 2
  })
  t.after(() => ctx.cleanup())

  const repoDir = path.join(ctx.root, 'closure-ask-repo')
  await initTempGitRepo(repoDir)

  const parent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Ask Wake Parent'
  })

  await ctx.engine.sendMessage(parent.id, { text: 'Delegate interactive worker' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(parent.id), 2000, 'ask parent turn 1')
  const pTurn1 = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  const parentMcp = pTurn1.params.subagentMcp!

  const spawn1 = await callSubagentTool(parentMcp.mcpUrl, parentMcp.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Cache Worker',
    prompt: 'Configure cache backend'
  })
  const childId = String(spawn1.data.subagent_id)
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(childId), 2000, 'cache worker turn')
  const childHandle = ctx.agyAdapter.activeTurnBySession.get(childId)!
  const childMcp = childHandle.params.subagentMcp!

  // Ordering 1: Parent finishes Turn 1 cleanly first (idle), THEN child calls subagent_ask_parent
  pTurn1.complete()
  await waitFor(async () => (await ctx.engine.getSession(parent.id))?.status === 'idle', 2000, 'parent idle before ask')

  const ask1Promise = callSubagentTool(childMcp.mcpUrl, childMcp.token, 'subagent_ask_parent', {
    question: 'Use Redis or Memcached?',
    options: ['Redis', 'Memcached'],
    timeout_ms: 10000
  })

  // Parent wakes immediately (automated wake #1) with <tboat_subagent_question>
  await waitFor(
    () => (ctx.codexAdapter.turnsBySession.get(parent.id)?.length ?? 0) === 2,
    2000,
    'parent wake #1 for subagent_ask_parent'
  )
  const wake1Handle = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  assert.ok(wake1Handle.params.text.includes(`<${SUBAGENT_QUESTION_TAG}>`))
  assert.ok(wake1Handle.params.text.includes(`subagent_id=${childId}`))
  assert.ok(wake1Handle.params.text.includes('"Cache Worker"'))
  assert.ok(wake1Handle.params.text.includes('Use Redis or Memcached?'))
  assert.ok(wake1Handle.params.text.includes('"Redis"'))
  assert.ok(wake1Handle.params.text.includes('subagent_reply'))
  const q1Match = /question_id=([^\s]+)/.exec(wake1Handle.params.text)
  assert.ok(q1Match?.[1], 'Wake prompt must include question_id')

  // Parent replies via subagent_reply -> child unblocks immediately
  const reply1 = await callSubagentTool(parentMcp.mcpUrl, parentMcp.token, 'subagent_reply', {
    question_id: q1Match[1],
    answer: 'Use Redis'
  })
  assert.equal(reply1.isError, false)
  const ask1Out = await ask1Promise
  assert.equal(ask1Out.data.answered, true)
  assert.equal(ask1Out.data.answer, 'Use Redis')

  // Ordering 2: Child raises question #2 WHILE parent is still running wake #1, then parent exits wake #1 without answering!
  const ask2Promise = callSubagentTool(childMcp.mcpUrl, childMcp.token, 'subagent_ask_parent', {
    question: 'Enable TLS for Redis?',
    options: ['Yes', 'No'],
    timeout_ms: 10000
  })
  await waitFor(
    () => Boolean(ctx.mcpServer.getChildStateOverlay(childId).pendingParentQuestion),
    2000,
    'question #2 registered while parent running'
  )
  wake1Handle.complete()

  // Parent wakes immediately on turn_completed (automated wake #2, hitting maxClosureWakesPerTurn=2)
  await waitFor(
    () => (ctx.codexAdapter.turnsBySession.get(parent.id)?.length ?? 0) === 3,
    2000,
    'parent wake #2 for pending question'
  )
  const wake2Handle = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  const q2Match = /question_id=([^\s]+)/.exec(wake2Handle.params.text)
  assert.ok(q2Match?.[1])
  await callSubagentTool(parentMcp.mcpUrl, parentMcp.token, 'subagent_reply', {
    question_id: q2Match[1],
    answer: 'Yes'
  })
  const ask2Out = await ask2Promise
  assert.equal(ask2Out.data.answered, true)
  assert.equal(ask2Out.data.answer, 'Yes')

  // Parent finishes wake #2 while child is still running; wake cap (2) is now reached -> child completion MUST NOT trigger a 3rd automated wake!
  wake2Handle.complete()
  await waitFor(async () => (await ctx.engine.getSession(parent.id))?.status === 'idle', 2000, 'parent idle after wake #2')
  childHandle.complete()
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(
    ctx.codexAdapter.turnsBySession.get(parent.id)?.length,
    3,
    'Bounded anti-loop cap must prevent automated wakes beyond maxClosureWakesPerTurn'
  )

  // Manual user turn resets the closure wake budget cleanly
  await ctx.engine.sendMessage(parent.id, { text: 'Start a fresh manual turn' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(parent.id), 2000, 'manual turn after cap')
  const manualHandle = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  const spawn2 = await callSubagentTool(parentMcp.mcpUrl, parentMcp.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Post-Reset Worker',
    prompt: 'Verify Redis config'
  })
  const child2Id = String(spawn2.data.subagent_id)
  await waitFor(() => ctx.agyAdapter.activeTurnBySession.has(child2Id), 2000, 'child2 running')
  manualHandle.complete()
  await waitFor(async () => (await ctx.engine.getSession(parent.id))?.status === 'idle', 2000, 'parent idle after manual turn')

  ctx.agyAdapter.activeTurnBySession.get(child2Id)!.complete()
  await waitFor(
    () => (ctx.codexAdapter.turnsBySession.get(parent.id)?.length ?? 0) === 5,
    2000,
    'settlement wake allowed again after manual user turn reset budget'
  )
  const postResetWake = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  assert.ok(postResetWake.params.text.includes(`<${SUBAGENT_SETTLEMENT_TAG}>`))
  assert.ok(postResetWake.params.text.includes(`subagent_id=${child2Id}`))
  postResetWake.complete()
})

test('Engine subagent_updated & mirrorSubagentState: lineage protection and stale terminal->running regression guard', async (t) => {
  const ctx = await setupEngineWithSubagentMcp({ maxConcurrentChildren: 4 })
  t.after(() => ctx.cleanup())

  const repoDir = path.join(ctx.root, 'lineage-repo')
  await initTempGitRepo(repoDir)

  const parent = await ctx.engine.createSession({
    agentType: 'codex',
    workspacePath: repoDir,
    title: 'Lineage Parent'
  })
  await ctx.engine.sendMessage(parent.id, { text: 'Run native subagents' })
  await waitFor(() => ctx.codexAdapter.activeTurnBySession.has(parent.id), 2000, 'lineage parent turn')
  const handle = ctx.codexAdapter.activeTurnBySession.get(parent.id)!
  const msgId = handle.params.messageId

  // 1. Register top-level native sibling A, nested grandchild G under A, and complete A
  handle.emit({
    type: 'subagent_updated',
    sessionId: parent.id,
    messageId: msgId,
    agent: { id: 'sib-a', source: 'native', agentType: 'codex', title: 'Preview Vue', status: 'running' }
  })
  handle.emit({
    type: 'subagent_updated',
    sessionId: parent.id,
    messageId: msgId,
    agent: {
      id: 'grand-a',
      source: 'native',
      agentType: 'codex',
      parentSubagentId: 'sib-a',
      title: 'Nested Helper',
      status: 'running'
    }
  })
  handle.emit({
    type: 'subagent_updated',
    sessionId: parent.id,
    messageId: msgId,
    agent: { id: 'sib-a', source: 'native', agentType: 'codex', status: 'completed', message: 'Preview verified' }
  })

  // 2. Stale sibling interaction tries to attach parentSubagentId='sib-b' AND regress completed -> running
  const evBeforeStale = ctx.events.length
  handle.emit({
    type: 'subagent_updated',
    sessionId: parent.id,
    messageId: msgId,
    agent: {
      id: 'sib-a',
      source: 'native',
      agentType: 'codex',
      parentSubagentId: 'sib-b',
      status: 'running'
    }
  })
  // Also try overwriting grand-a's existing parentSubagentId='sib-a' with 'sib-b'
  handle.emit({
    type: 'subagent_updated',
    sessionId: parent.id,
    messageId: msgId,
    agent: {
      id: 'grand-a',
      source: 'native',
      agentType: 'codex',
      parentSubagentId: 'sib-b',
      status: 'running'
    }
  })

  let snap = await ctx.engine.getSession(parent.id)
  let sibA = snap?.messages.at(-1)?.subagents?.find((s) => s.id === 'sib-a')
  let grandA = snap?.messages.at(-1)?.subagents?.find((s) => s.id === 'grand-a')
  assert.equal(sibA?.parentSubagentId, undefined, 'Top-level registered subagent must NOT gain a parentSubagentId later')
  assert.equal(sibA?.status, 'completed', 'Non-live stale running update must NOT regress terminal native subagent')
  assert.equal(grandA?.parentSubagentId, 'sib-a', 'Existing parentSubagentId must NEVER be overwritten')

  const staleEvents = ctx.events.slice(evBeforeStale).filter((e) => e.type === 'subagent_updated')
  const staleSibEvent = staleEvents.find((e) => e.agent.id === 'sib-a')
  const staleGrandEvent = staleEvents.find((e) => e.agent.id === 'grand-a')
  assert.equal(staleSibEvent?.agent.parentSubagentId, undefined, 'Streamed subagent_updated must also preserve top-level lineage')
  assert.equal(staleSibEvent?.agent.status, 'completed', 'Streamed subagent_updated must also block stale running regression')
  assert.equal(staleGrandEvent?.agent.parentSubagentId, 'sib-a', 'Streamed subagent_updated must preserve existing parentSubagentId')

  // 3. Explicit live restart (turn/started emits error: null) DOES allow completed -> running while keeping lineage intact
  handle.emit({
    type: 'subagent_updated',
    sessionId: parent.id,
    messageId: msgId,
    agent: {
      id: 'sib-a',
      source: 'native',
      agentType: 'codex',
      parentSubagentId: 'sib-b',
      status: 'running',
      error: null
    }
  })
  snap = await ctx.engine.getSession(parent.id)
  sibA = snap?.messages.at(-1)?.subagents?.find((s) => s.id === 'sib-a')
  assert.equal(sibA?.status, 'running', 'Explicit live restart (error: null) must transition native subagent back to running')
  assert.equal(sibA?.parentSubagentId, undefined, 'Explicit live restart still must NOT corrupt top-level lineage')

  // 4. mirrorSubagentState also protects lineage (cannot attach parentSubagentId to registered top-level or overwrite existing)
  ctx.engine.mirrorSubagentState(parent.id, msgId, {
    id: 'sib-a',
    source: 'native',
    parentSubagentId: 'sib-c',
    status: 'completed'
  })
  ctx.engine.mirrorSubagentState(parent.id, msgId, {
    id: 'grand-a',
    source: 'native',
    parentSubagentId: 'sib-c',
    status: 'completed'
  })
  snap = await ctx.engine.getSession(parent.id)
  assert.equal(snap?.messages.at(-1)?.subagents?.find((s) => s.id === 'sib-a')?.parentSubagentId, undefined)
  assert.equal(snap?.messages.at(-1)?.subagents?.find((s) => s.id === 'grand-a')?.parentSubagentId, 'sib-a')

  // 5. Out-of-order block arriving before first subagent_updated (ensureSubagent stub) accepts initial parentSubagentId, then locks it
  handle.emit({
    type: 'text_delta',
    sessionId: parent.id,
    messageId: msgId,
    subagentId: 'late-grand',
    blockId: 'lg-txt-1',
    delta: 'Early output'
  })
  handle.emit({
    type: 'subagent_updated',
    sessionId: parent.id,
    messageId: msgId,
    agent: {
      id: 'late-grand',
      source: 'native',
      agentType: 'codex',
      parentSubagentId: 'sib-a',
      title: 'Late Registered Grandchild',
      status: 'running'
    }
  })
  handle.emit({
    type: 'subagent_updated',
    sessionId: parent.id,
    messageId: msgId,
    agent: {
      id: 'late-grand',
      source: 'native',
      agentType: 'codex',
      parentSubagentId: 'sib-z',
      status: 'completed'
    }
  })
  snap = await ctx.engine.getSession(parent.id)
  const lateGrand = snap?.messages.at(-1)?.subagents?.find((s) => s.id === 'late-grand')
  assert.equal(lateGrand?.parentSubagentId, 'sib-a', 'First registration after block stub must set parentSubagentId and lock it')
  assert.equal(lateGrand?.status, 'completed')

  handle.complete()
})

test('Linked Git worktrees (sibling *.worktrees/), anti-forgery, cross-repo workspace="worktree" via project_id/workspace_path, and subagent model resolution', async (t) => {
  const scratchRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-cross-repo-wt-'))
  t.after(() => rm(scratchRoot, { recursive: true, force: true }))

  const phpRepo = path.join(scratchRoot, 'php-backend')
  const sieRepo = path.join(scratchRoot, 'safari-ios-extension')
  const sieLinkedWt = path.join(scratchRoot, 'safari-ios-extension.worktrees', 'req-10-sie-aiat')
  const sieLinkedSubdir = path.join(sieLinkedWt, 'packages', 'ext')
  const forgedMainDir = path.join(scratchRoot, 'forged-main-gitdir')
  const forgedWtDir = path.join(scratchRoot, 'forged-wt-gitdir')
  const outsideDir = path.join(scratchRoot, 'unregistered-outside')

  await initTempGitRepo(phpRepo)
  await writeFile(path.join(phpRepo, 'php.txt'), 'php-main\n', 'utf8')
  await execFileAsync('git', ['add', '-A'], { cwd: phpRepo })
  await execFileAsync('git', ['commit', '-m', 'Add php marker'], { cwd: phpRepo })

  await initTempGitRepo(sieRepo)
  await writeFile(path.join(sieRepo, 'sie.txt'), 'sie-main\n', 'utf8')
  await execFileAsync('git', ['add', '-A'], { cwd: sieRepo })
  await execFileAsync('git', ['commit', '-m', 'Add sie marker'], { cwd: sieRepo })
  await execFileAsync('git', ['checkout', '-b', 'release/6.9.60'], { cwd: sieRepo })
  await writeFile(path.join(sieRepo, 'release-marker.txt'), 'from release/6.9.60\n', 'utf8')
  await execFileAsync('git', ['add', '-A'], { cwd: sieRepo })
  await execFileAsync('git', ['commit', '-m', 'Add release marker'], { cwd: sieRepo })
  await execFileAsync('git', ['checkout', 'main'], { cwd: sieRepo })

  // Create a sibling linked Git worktree outside `sieRepo/` (exact pattern from user report)
  await mkdir(path.dirname(sieLinkedWt), { recursive: true })
  await execFileAsync(
    'git',
    ['worktree', 'add', '-b', 'cann/6.9.60_at_silent_aiat', sieLinkedWt, 'main'],
    { cwd: sieRepo }
  )
  await mkdir(sieLinkedSubdir, { recursive: true })

  // Create forged directories with fake `.git` pointers trying to bypass workspace_path_forbidden
  await mkdir(forgedMainDir, { recursive: true })
  await writeFile(path.join(forgedMainDir, '.git'), `gitdir: ${path.join(sieRepo, '.git')}\n`, 'utf8')
  await mkdir(forgedWtDir, { recursive: true })
  await writeFile(
    path.join(forgedWtDir, '.git'),
    `gitdir: ${path.join(sieRepo, '.git', 'worktrees', 'req-10-sie-aiat')}\n`,
    'utf8'
  )
  await mkdir(outsideDir, { recursive: true })

  const codexAdapter = new ControllableMockAdapter('codex', [
    { id: 'gpt-5-codex', displayName: 'GPT-5 Codex', isDefault: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    { id: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: false, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }
  ])
  const agyAdapter = new ControllableMockAdapter('antigravity', [
    { id: 'MODEL_PLACEHOLDER_M26', displayName: 'Gemini 4 Neon', isDefault: true, efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' }
  ])

  const ctx = await setupEngineWithSubagentMcp({
    maxConcurrentChildren: 8,
    codexAdapter,
    agyAdapter,
    settingsOverride: {
      defaultModelByAgent: {},
      defaultEffortByAgent: {}
    },
    listProjects: () => [
      {
        id: 'proj-php',
        spaceKey: 'personal',
        name: 'php-backend',
        folderPath: phpRepo,
        archived: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      },
      {
        id: 'proj-sie',
        spaceKey: 'personal',
        name: 'safari-ios-extension',
        folderPath: sieRepo,
        archived: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }
    ]
  })
  t.after(() => ctx.cleanup())

  const parent = await ctx.engine.createSession({
    agentType: 'codex',
    modelId: 'gpt-5.4',
    reasoningEffort: 'xhigh',
    projectId: 'proj-php',
    workspacePath: phpRepo,
    title: 'PHP Coordinator'
  })
  // Start a parent turn so mirrorSubagentState attaches mirrored cards to parent's active assistant message
  const parentSend = await ctx.engine.sendMessage(parent.id, { text: 'Coordinate SIE + PHP' })
  assert.equal(parentSend.ok, true)
  await waitFor(() => codexAdapter.activeTurnBySession.has(parent.id), 2000, 'parent turn started')

  const parentCfg = ctx.mcpServer.issueSessionConfig({
    sessionId: parent.id,
    rootSessionId: parent.id,
    depth: 0,
    maxDepth: 1,
    ancestorIds: []
  })!

  // 1. workspace="existing" accepts a legitimate sibling Git linked worktree AND its nested subdirectory
  const linkedWtSpawn = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'SIE Linked Worktree Worker',
    role: 'implementer',
    prompt: 'Edit SIE worktree',
    workspace: 'existing',
    workspace_path: sieLinkedWt
  })
  assert.equal(linkedWtSpawn.isError, false, `Expected linked worktree spawn to succeed, got: ${JSON.stringify(linkedWtSpawn.data)}`)
  assert.equal(linkedWtSpawn.data.workspace, 'existing')
  assert.equal(linkedWtSpawn.data.workspace_path, await realpath(sieLinkedWt))
  assert.equal(linkedWtSpawn.data.worktree_branch, 'cann/6.9.60_at_silent_aiat')
  assert.equal(linkedWtSpawn.data.project_id, 'proj-sie')
  // Cross-engine spawn without `model` resolves target catalog default model & effort
  assert.equal(linkedWtSpawn.data.model, 'MODEL_PLACEHOLDER_M26')
  assert.equal(linkedWtSpawn.data.model_display_name, 'Gemini 4 Neon')
  assert.equal(linkedWtSpawn.data.reasoning_effort, 'high')
  const linkedChildId = String(linkedWtSpawn.data.subagent_id)
  await waitFor(() => agyAdapter.activeTurnBySession.has(linkedChildId), 2000, 'linkedChild turn')
  agyAdapter.activeTurnBySession.get(linkedChildId)!.complete()

  // Verify mirrored NativeSubagent on parent carries resolved model & reasoningEffort
  const parentSnap = await ctx.engine.getSession(parent.id)
  const mirroredSie = parentSnap?.messages.at(-1)?.subagents?.find((s) => s.id === linkedChildId)
  assert.equal(mirroredSie?.model, 'MODEL_PLACEHOLDER_M26')
  assert.equal(mirroredSie?.reasoningEffort, 'high')

  const linkedSubdirSpawn = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'SIE Subdir Worker',
    prompt: 'Inspect nested subdir',
    workspace: 'existing',
    workspace_path: sieLinkedSubdir
  })
  assert.equal(linkedSubdirSpawn.isError, false)
  assert.equal(linkedSubdirSpawn.data.workspace_path, await realpath(sieLinkedSubdir))
  assert.equal(linkedSubdirSpawn.data.worktree_branch, 'cann/6.9.60_at_silent_aiat')
  assert.equal(linkedSubdirSpawn.data.project_id, 'proj-sie')
  // Same-engine spawn without `model` inherits caller's active model & effort
  assert.equal(linkedSubdirSpawn.data.model, 'gpt-5.4')
  assert.equal(linkedSubdirSpawn.data.reasoning_effort, 'xhigh')
  const subdirChildId = String(linkedSubdirSpawn.data.subagent_id)
  await waitFor(() => codexAdapter.activeTurnBySession.has(subdirChildId), 2000, 'subdirChild turn')
  codexAdapter.activeTurnBySession.get(subdirChildId)!.complete()

  // 2. Anti-forgery: fake `.git` files pointing to allowed repo `.git` or `.git/worktrees/*` MUST stay blocked
  for (const [label, dir] of [
    ['forged main .git', forgedMainDir],
    ['forged worktree .git', forgedWtDir],
    ['unregistered outside', outsideDir]
  ] as const) {
    const blocked = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
      engine: 'codex',
      title: `Blocked ${label}`,
      prompt: 'Must fail',
      workspace: 'existing',
      workspace_path: dir
    })
    assert.equal(blocked.isError, true, `${label} must be rejected`)
    assert.equal(blocked.data.code, 'workspace_path_forbidden', `${label} must return workspace_path_forbidden`)
  }

  // 3. Cross-repo workspace="worktree" via project_id + base_branch creates isolated worktree in target repo
  const crossProjWt = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'antigravity',
    title: 'Cross-Repo SIE Isolated Worktree',
    prompt: 'Implement SIE feature in isolated worktree',
    workspace: 'worktree',
    project_id: 'proj-sie',
    base_branch: 'release/6.9.60'
  })
  assert.equal(crossProjWt.isError, false, `Expected cross-repo worktree spawn to succeed, got: ${JSON.stringify(crossProjWt.data)}`)
  assert.equal(crossProjWt.data.workspace, 'worktree')
  assert.equal(crossProjWt.data.project_id, 'proj-sie')
  assert.equal(crossProjWt.data.worktree_source_path, await realpath(sieRepo))
  const crossProjWtPath = String(crossProjWt.data.workspace_path)
  assert.equal(
    await readFile(path.join(crossProjWtPath, 'release-marker.txt'), 'utf8'),
    'from release/6.9.60\n',
    'Cross-repo worktree must branch from the target project base_branch'
  )
  const crossProjChildId = String(crossProjWt.data.subagent_id)
  await waitFor(() => agyAdapter.activeTurnBySession.has(crossProjChildId), 2000, 'crossProjChild turn')
  agyAdapter.activeTurnBySession.get(crossProjChildId)!.complete()

  // 4. Cross-repo workspace="worktree" via workspace_path (and unique project name) works, while outside paths are blocked
  const crossPathWt = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Cross-Repo By Path',
    prompt: 'Isolated worktree via workspace_path',
    workspace: 'worktree',
    workspace_path: sieRepo,
    copy_changes: false
  })
  assert.equal(crossPathWt.isError, false)
  assert.equal(crossPathWt.data.project_id, 'proj-sie')
  assert.equal(crossPathWt.data.worktree_source_path, await realpath(sieRepo))
  assert.equal(
    await readFile(path.join(String(crossPathWt.data.workspace_path), 'sie.txt'), 'utf8'),
    'sie-main\n'
  )
  const crossPathChildId = String(crossPathWt.data.subagent_id)
  await waitFor(() => codexAdapter.activeTurnBySession.has(crossPathChildId), 2000, 'crossPathChild turn')
  codexAdapter.activeTurnBySession.get(crossPathChildId)!.complete()

  const crossNameWt = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Cross-Repo By Project Name',
    prompt: 'Isolated worktree via unique project name',
    workspace: 'worktree',
    project_id: 'safari-ios-extension',
    copy_changes: false
  })
  assert.equal(crossNameWt.isError, false)
  assert.equal(crossNameWt.data.project_id, 'proj-sie')
  const crossNameChildId = String(crossNameWt.data.subagent_id)
  await waitFor(() => codexAdapter.activeTurnBySession.has(crossNameChildId), 2000, 'crossNameChild turn')
  codexAdapter.activeTurnBySession.get(crossNameChildId)!.complete()

  // 5. Validation errors: unknown project_id, mismatched project_id + workspace_path, outside worktree workspace_path
  const unknownProj = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Unknown Project',
    prompt: 'Should fail',
    workspace: 'worktree',
    project_id: 'proj-does-not-exist'
  })
  assert.equal(unknownProj.isError, true)
  assert.equal(unknownProj.data.code, 'project_not_found')
  assert.ok(Array.isArray(unknownProj.data.available_projects) && unknownProj.data.available_projects.length === 2)

  const mismatchedProjPath = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Mismatched Project And Path',
    prompt: 'Should fail',
    workspace: 'existing',
    project_id: 'proj-sie',
    workspace_path: phpRepo
  })
  assert.equal(mismatchedProjPath.isError, true)
  assert.equal(mismatchedProjPath.data.code, 'workspace_path_forbidden')

  const outsideWt = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Outside Worktree Path',
    prompt: 'Should fail',
    workspace: 'worktree',
    workspace_path: outsideDir
  })
  assert.equal(outsideWt.isError, true)
  assert.equal(outsideWt.data.code, 'workspace_path_forbidden')

  // 6. workspace="existing" with project_id only (no workspace_path) succeeds
  const existingByProj = await callSubagentTool(parentCfg.mcpUrl, parentCfg.token, 'subagent_spawn', {
    engine: 'codex',
    title: 'Existing By Project ID',
    prompt: 'Read SIE directly',
    workspace: 'existing',
    project_id: 'proj-sie'
  })
  assert.equal(existingByProj.isError, false)
  assert.equal(existingByProj.data.project_id, 'proj-sie')
  assert.equal(existingByProj.data.workspace_path, await realpath(sieRepo))
  const existingByProjId = String(existingByProj.data.subagent_id)
  await waitFor(() => codexAdapter.activeTurnBySession.has(existingByProjId), 2000, 'existingByProj turn')
  codexAdapter.activeTurnBySession.get(existingByProjId)!.complete()

  codexAdapter.activeTurnBySession.get(parent.id)?.complete()
})
