import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ENTERPRISE_KNOWLEDGE_GUIDANCE,
  ENTERPRISE_SHARED_ONLY_KNOWLEDGE_GUIDANCE,
  PERSONAL_PRE_COMPACT_EXTRACTION_PROMPT,
  PRE_COMPACT_EXTRACTION_PROMPT
} from '@tboat/connector'
import {
  AgyAcpAdapter,
  buildAcpPromptBlocks,
  extractAgyMcpToolIdentity,
  friendlyAgyToolTitle,
  isAgyComputerImageTool,
  mergeAgyToolOutputText,
  prepareAgySessionOverlayDir,
  stripManagedAgyMcpConfig
} from '../src/main/agents/agy-adapter.js'
import { CodexAppServerAdapter, formatToolTitle } from '../src/main/agents/codex-adapter.js'
import { lookupKnownModelContextWindow, resolveContextWindow3Tier } from '../src/main/agents/context-window.js'
import { buildStaticSessionStartComputerGuidance, LocalAgentEngine } from '../src/main/agents/engine.js'
import type { AgentAdapter, AgentSendTurnParams } from '../src/main/agents/types.js'
import { BrowserControlServer } from '../src/main/browser/control-server.js'
import { EmbeddedBrowserManager } from '../src/main/browser/manager.js'
import { DEFAULT_APP_SETTINGS, SettingsStore } from '../src/main/settings/store.js'
import {
  PERSONAL_SPACE_KEY,
  SpaceManager
} from '../src/main/spaces/manager.js'
import {
  buildComputerUseInstructions,
  COMPUTER_ERROR_HTTP_STATUS,
  COMPUTER_TOOL_DEFINITIONS,
  COMPUTER_TOOL_NAMES,
  KNOWN_COMPUTER_ERROR_CODES,
  isSupportedMacOsDarwinRelease,
  resolveCanonicalComputerToolName
} from '../src/shared/computer-tools.js'
import {
  MUTATING_COMPUTER_TOOLS,
  SAFE_COMPUTER_READ_TOOLS,
  classifyCodexTboatElicitation,
  isComputerMcpToolCall,
  isDestructiveTboatKnowledgeToolCall,
  isMutatingComputerMcpToolCall,
  isSafeAutoApproveComputerMcpToolCall,
  isSafeAutoApproveTboatKnowledgeToolCall,
  isSafeNormalTurnCodexMcpToolCall,
  parseExtractedKnowledgeFromToolOutput
} from '../src/shared/knowledge-extraction.js'
import type {
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentModelCatalog,
  AgentStreamEvent,
  AppSettings,
  SessionUsage,
  TboatMcpEnv
} from '../src/shared/types.js'

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function createCatalog(kind: AgentKind): AgentModelCatalog {
  return { agentType: kind, models: [], defaultModelId: null, fetchedAt: new Date().toISOString() }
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

async function setupEngine(options: {
  adapter: AgentAdapter
  mcpEnv?: TboatMcpEnv | null
  getSettings?: () => AppSettings
  onEvent?: (event: AgentStreamEvent) => void
}) {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-knowledge-extract-'))
  const spaceManager = new SpaceManager(userData, () => ({
    codex: 'codex-user-1',
    antigravity: 'agy-user-1',
    employeeId: 'emp-1'
  }))
  await spaceManager.init()
  await spaceManager.syncEnterpriseContext({
    authenticated: true,
    serverUrl: 'https://tboat.example.com',
    teamId: 'team-acme',
    teamName: 'Acme',
    employeeId: 'emp-1',
    autoSwitchToEnterprise: false
  })

  const events: AgentStreamEvent[] = []
  const engine = new LocalAgentEngine({
    userDataPath: userData,
    spaceManager,
    getMcpEnv: () =>
      options.mcpEnv === undefined
        ? { TBOAT_MCP_URL: 'http://127.0.0.1:4999/mcp', TBOAT_MCP_TOKEN: 'mcp-token-1' }
        : options.mcpEnv,
    getSyncedSkillsSummary: async () => ({ skills: [], lastSyncAt: null }),
    getProject: () => null,
    getSettings: options.getSettings ?? (() => ({ ...DEFAULT_APP_SETTINGS })),
    getMainWindow: () => null,
    emitEvent: (event) => {
      events.push(event)
      options.onEvent?.(event)
    }
  })

  // Inject mock adapter into engine
  const adaptersMap = (engine as unknown as { adapters: Map<AgentKind, AgentAdapter> }).adapters
  adaptersMap.set(options.adapter.kind, options.adapter)
  await engine.init()

  return {
    userData,
    spaceManager,
    engine,
    events,
    cleanup: () => rm(userData, { recursive: true, force: true })
  }
}

test('Normal Personal and Enterprise interactive sessions preserve allowNativeMemories = true (safety net), while review/scheduled/peerTask disable it', async () => {
  const capturedTurns: AgentSendTurnParams[] = []
  const mockCodex: AgentAdapter = {
    kind: 'codex',
    getModelCatalog: async () => createCatalog('codex'),
    getCapabilities: async () => createCapabilities('codex'),
    async sendTurn(params) {
      capturedTurns.push(params)
      params.callbacks.onExternalThreadId(`thr-${params.sessionId}`)
      params.callbacks.onEvent({
        type: 'turn_started',
        sessionId: params.sessionId,
        turnId: 'turn-1',
        messageId: params.messageId
      })
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: 'b-1',
        delta: 'Done'
      })
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        turnId: 'turn-1',
        messageId: params.messageId,
        durationMs: 10
      })
    },
    async abortTurn() {},
    async respondApproval() {
      return { ok: true }
    },
    async respondAskQuestion() {
      return { ok: true }
    },
    async closeSession() {},
    async disposeAll() {}
  }

  const { spaceManager, engine, cleanup } = await setupEngine({ adapter: mockCodex })
  try {
    // 1. Personal space keeps native memories enabled (hasCodexIdentity === true)
    assert.equal(spaceManager.getPaths(PERSONAL_SPACE_KEY).hasCodexIdentity, true)
    const personalSession = await engine.createSession({
      spaceKey: PERSONAL_SPACE_KEY,
      agentType: 'codex',
      title: 'Personal Chat'
    })
    const res1 = await engine.sendMessage(personalSession.id, { text: 'Hello personal space' })
    assert.equal(res1.ok, true)
    await waitFor(() => capturedTurns.length === 1)
    assert.equal(capturedTurns[0]!.allowNativeMemories, true)
    assert.equal(
      capturedTurns[0]!.systemContext?.includes(ENTERPRISE_KNOWLEDGE_GUIDANCE) ?? false,
      false,
      'Personal space must not receive enterprise knowledge guidance'
    )

    // 2. Enterprise normal interactive session keeps native memories enabled as safety net
    await spaceManager.switchSpace('enterprise')
    const entKey = spaceManager.getEnterpriseSpaceKey()!
    assert.equal(spaceManager.getPaths(entKey).hasCodexIdentity, true)
    const enterpriseSession = await engine.createSession({
      spaceKey: entKey,
      agentType: 'codex',
      title: 'Enterprise Work'
    })
    const res2 = await engine.sendMessage(enterpriseSession.id, { text: 'Document our refund policy' })
    assert.equal(res2.ok, true)
    await waitFor(() => capturedTurns.length === 2)
    assert.equal(
      capturedTurns[1]!.allowNativeMemories,
      true,
      'Normal Enterprise interactive sessions keep allowNativeMemories: true as safety net'
    )
    assert.ok(
      capturedTurns[1]!.systemContext?.includes(ENTERPRISE_KNOWLEDGE_GUIDANCE),
      'Enterprise Turn 1 must inject ENTERPRISE_KNOWLEDGE_GUIDANCE'
    )

    // 3. Scheduled & peerTask turns disable native memories
    const scheduledRes = await engine.sendMessage(enterpriseSession.id, { text: 'Scheduled check' }, () => true)
    assert.equal(scheduledRes.ok, true)
    await waitFor(() => capturedTurns.length === 3)
    assert.equal(capturedTurns[2]!.allowNativeMemories, false, 'Scheduled turns must keep allowNativeMemories=false')

    const peerSession = await engine.createSession(
      { spaceKey: entKey, agentType: 'codex', title: 'Peer Review' },
      undefined,
      { sourceId: enterpriseSession.id, kind: 'review' }
    )
    assert.equal((await engine.sendMessage(peerSession.id, { text: 'Review diff' })).ok, true)
    await waitFor(() => capturedTurns.length === 4)
    assert.equal(capturedTurns[3]!.allowNativeMemories, false, 'peerTask sessions must keep allowNativeMemories=false')
  } finally {
    await cleanup()
  }
})

test('Manual compactSession runs pre-compact extraction on warm thread before compactThread without polluting session.messages', async () => {
  const order: string[] = []
  const capturedTurns: AgentSendTurnParams[] = []
  let activeTurn = false

  const mockAgy: AgentAdapter = {
    kind: 'antigravity',
    getModelCatalog: async () => createCatalog('antigravity'),
    getCapabilities: async () => createCapabilities('antigravity'),
    async sendTurn(params) {
      assert.equal(activeTurn, false, 'Must not overlap active turns')
      activeTurn = true
      capturedTurns.push(params)
      try {
        if (params.knowledgeExtractionOnly) {
          order.push('extract')
          params.callbacks.onEvent({
            type: 'tool_call_started',
            sessionId: params.sessionId,
            messageId: params.messageId,
            blockId: 'tc-mem-1',
            name: 'call_mcp_tool',
            title: 'team_memory'
          })
          params.callbacks.onEvent({
            type: 'tool_call_completed',
            sessionId: params.sessionId,
            messageId: params.messageId,
            blockId: 'tc-mem-1',
            status: 'completed',
            output: JSON.stringify({
              ok: true,
              kind: 'memory',
              action: 'add',
              id: 'mem-refund-sla',
              version: 1,
              title: 'VIP Refund SLA Rule',
              scope: 'department',
              status: 'active',
              undoable: true
            })
          })
          params.callbacks.onEvent({
            type: 'text_delta',
            sessionId: params.sessionId,
            messageId: params.messageId,
            blockId: 'hidden-txt',
            delta: 'Nothing to save.'
          })
          params.callbacks.onEvent({
            type: 'turn_completed',
            sessionId: params.sessionId,
            turnId: 'extract-turn',
            messageId: params.messageId,
            durationMs: 15
          })
          return
        }

        params.callbacks.onExternalThreadId('agy-warm-sess-1')
        params.callbacks.onEvent({
          type: 'turn_started',
          sessionId: params.sessionId,
          turnId: `t-${capturedTurns.length}`,
          messageId: params.messageId
        })
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          blockId: `b-${capturedTurns.length}`,
          delta: `Reply ${capturedTurns.length}`
        })
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          turnId: `t-${capturedTurns.length}`,
          messageId: params.messageId,
          durationMs: 12
        })
      } finally {
        activeTurn = false
      }
    },
    async compactThread() {
      order.push('compact')
      return true
    },
    async abortTurn() {},
    async respondApproval() {
      return { ok: true }
    },
    async respondAskQuestion() {
      return { ok: true }
    },
    async closeSession() {},
    async disposeAll() {}
  }

  const { spaceManager, engine, events, cleanup } = await setupEngine({ adapter: mockAgy })
  try {
    await spaceManager.switchSpace('enterprise')
    const entKey = spaceManager.getEnterpriseSpaceKey()!
    const session = await engine.createSession({
      spaceKey: entKey,
      agentType: 'antigravity',
      permissionMode: 'ask',
      title: 'Support SLA Discussion'
    })

    // Need >= 2 meaningful user turns before pre-compact extraction triggers
    assert.equal((await engine.sendMessage(session.id, { text: 'VIP refunds over 500 RMB need finance lead signoff.' })).ok, true)
    await waitFor(() => capturedTurns.length === 1 && events.some((e) => e.type === 'turn_completed'))
    assert.equal((await engine.sendMessage(session.id, { text: 'Confirmed, under 500 RMB support can approve directly.' })).ok, true)
    await waitFor(() => capturedTurns.length === 2 && events.filter((e) => e.type === 'turn_completed').length === 2)

    const result = await engine.compactSession(session.id)
    assert.equal(result.ok, true)
    assert.deepEqual(order, ['extract', 'compact'], 'Extraction must run before native compactThread')

    // Verify extraction turn ran on exact same warm thread without changing mode or forking
    assert.equal(capturedTurns.length, 3)
    const extractTurn = capturedTurns[2]!
    assert.equal(extractTurn.externalThreadId, 'agy-warm-sess-1')
    assert.equal(extractTurn.preserveWarmSessionMode, true)
    assert.equal(extractTurn.knowledgeExtractionOnly, true)
    assert.equal(extractTurn.failOnResumeMiss, true)
    assert.equal(extractTurn.allowNativeMemories, false)
    assert.equal(extractTurn.text, PRE_COMPACT_EXTRACTION_PROMPT)

    // Verify compaction phases emitted extracting -> compacting -> idle
    const compactEvents = events.filter(
      (e): e is Extract<AgentStreamEvent, { type: 'compaction_updated' }> => e.type === 'compaction_updated'
    )
    assert.equal(compactEvents[0]?.phase, 'extracting')
    assert.equal(compactEvents[1]?.phase, 'compacting')
    assert.equal(compactEvents.at(-1)?.status, 'idle')

    // Verify zero pollution in session.messages (only 2 user + 2 assistant + 1 system compact notice = 5)
    const latest = await engine.getSession(session.id)
    assert.ok(latest)
    assert.equal(latest.messages.length, 5)
    assert.equal(
      latest.messages.some((m) => m.text?.includes('Nothing to save.') || m.text === PRE_COMPACT_EXTRACTION_PROMPT),
      false,
      'Hidden pre-compact prompt/reply must never pollute session.messages'
    )
    const compactMsg = latest.messages.at(-1)!
    assert.equal(compactMsg.role, 'system')
    assert.equal(compactMsg.extractedItems?.length, 1)
    assert.equal(compactMsg.extractedItems?.[0]?.id, 'mem-refund-sla')
    assert.equal(compactMsg.extractedItems?.[0]?.title, 'VIP Refund SLA Rule')
  } finally {
    await cleanup()
  }
})

test('Auto-pre-compact triggers at >= 85% default occupancy while keeping session idle, and user sendMessage preempts cleanly without busySend', async () => {
  const capturedTurns: AgentSendTurnParams[] = []
  let abortCalls = 0
  let compactCalls = 0
  let releasePendingExtract: (() => void) | null = null
  let extractStarted = false
  let sendTurnActive = false

  const emitHighUsage: SessionUsage = {
    usedTokens: 172_000,
    contextWindow: 200_000,
    inputTokens: 32_000,
    cachedTokens: 140_000,
    percent: 86
  }

  const mockCodex: AgentAdapter = {
    kind: 'codex',
    getModelCatalog: async () => createCatalog('codex'),
    getCapabilities: async () => createCapabilities('codex'),
    async sendTurn(params) {
      assert.equal(sendTurnActive, false, 'Preempted extraction must finish clearing activeTurn before next user sendTurn')
      sendTurnActive = true
      capturedTurns.push(params)
      try {
        if (params.knowledgeExtractionOnly) {
          extractStarted = true
          await new Promise<void>((resolve) => {
            releasePendingExtract = () => {
              params.callbacks.onEvent({
                type: 'turn_completed',
                sessionId: params.sessionId,
                messageId: params.messageId,
                stopped: true
              })
              resolve()
            }
          })
          return
        }

        params.callbacks.onExternalThreadId('codex-warm-thr-1')
        params.callbacks.onEvent({
          type: 'turn_started',
          sessionId: params.sessionId,
          turnId: `t-${capturedTurns.length}`,
          messageId: params.messageId
        })
        if (capturedTurns.length === 2) {
          params.callbacks.onEvent({
            type: 'usage_updated',
            sessionId: params.sessionId,
            usage: emitHighUsage
          })
        }
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          blockId: `b-${capturedTurns.length}`,
          delta: `Answer ${capturedTurns.length}`
        })
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          turnId: `t-${capturedTurns.length}`,
          messageId: params.messageId,
          durationMs: 10
        })
      } finally {
        sendTurnActive = false
      }
    },
    async compactThread() {
      compactCalls += 1
      return true
    },
    async abortTurn() {
      abortCalls += 1
      const release = releasePendingExtract
      releasePendingExtract = null
      release?.()
    },
    async respondApproval() {
      return { ok: true }
    },
    async respondAskQuestion() {
      return { ok: true }
    },
    async closeSession() {},
    async disposeAll() {}
  }

  const { spaceManager, engine, events, cleanup } = await setupEngine({ adapter: mockCodex })
  try {
    await spaceManager.switchSpace('enterprise')
    const entKey = spaceManager.getEnterpriseSpaceKey()!
    const session = await engine.createSession({
      spaceKey: entKey,
      agentType: 'codex',
      title: 'Long Planning Thread'
    })

    // Turn 1
    assert.equal((await engine.sendMessage(session.id, { text: 'First architecture question' })).ok, true)
    await waitFor(() => capturedTurns.length === 1 && events.some((e) => e.type === 'turn_completed'))

    // Turn 2 hits 80% occupancy -> triggers background auto-pre-compact on next tick
    assert.equal((await engine.sendMessage(session.id, { text: 'Second detailed requirement question' })).ok, true)
    await waitFor(() => extractStarted)

    // While auto-pre-compact is extracting, session.status MUST stay 'idle'
    const midSession = await engine.getSession(session.id)
    assert.equal(midSession?.status, 'idle', 'Auto-pre-compact must keep session.status === idle')
    assert.equal(midSession?.compactionAuto, true)
    assert.equal(midSession?.compactionPhase, 'extracting')

    // User immediately submits Turn 3 -> MUST preempt extraction cleanly with ZERO busySend error
    const turn3 = await engine.sendMessage(session.id, { text: 'Wait, add one more field first!' })
    assert.equal(turn3.ok, true, `User send must preempt auto-compact without busySend, got: ${turn3.error}`)
    await waitFor(() => capturedTurns.length === 4 && events.filter((e) => e.type === 'turn_completed').length === 3)

    assert.ok(abortCalls >= 1, 'adapter.abortTurn must be invoked to cancel in-flight extraction')
    assert.equal(compactCalls, 0, 'Preempted auto-compact must NOT proceed to compactThread')
    assert.equal(capturedTurns[3]!.text, 'Wait, add one more field first!')
  } finally {
    await cleanup()
  }
})

test('Option A knowledge tool guards auto-approve safe tboat-memory/tboat-skill verb tools (including AGY eager mcp_tboat-memory_*) and block board/workbench/browser/destructive calls', () => {
  // 1. AGY eager top-level tools (verified live against agy 1.5.27: mcp_tboat-memory_*, kind="other")
  assert.equal(
    isSafeAutoApproveTboatKnowledgeToolCall({
      toolCallId: 'tc-eager-1',
      title: 'Run mcp_tboat-memory_search_memory',
      kind: 'other',
      rawInput: { queries: ['refund'] }
    }),
    true
  )
  assert.equal(
    isSafeAutoApproveTboatKnowledgeToolCall({
      toolCallId: 'tc-eager-1b',
      name: 'mcp_tboat-memory_list_memory_summaries',
      kind: 'other',
      rawInput: { scope: 'project', tags: ['billing'] }
    }),
    true
  )
  assert.equal(
    isSafeAutoApproveTboatKnowledgeToolCall({
      toolCallId: 'tc-eager-1c',
      name: 'mcp_tboat-memory_get_memories',
      kind: 'other',
      rawInput: { ids: ['m-1', 'm-2'] }
    }),
    true
  )
  assert.equal(
    isSafeAutoApproveTboatKnowledgeToolCall({
      toolCallId: 'tc-eager-2',
      name: 'mcp_tboat-memory_save_memory',
      kind: 'other',
      rawInput: { title: 'Rule', content: '30 days', scope: 'company' }
    }),
    true
  )
  assert.equal(
    isSafeAutoApproveTboatKnowledgeToolCall({
      toolCallId: 'tc-eager-3',
      name: 'mcp_tboat-skill_save_skill',
      kind: 'other',
      rawInput: { name: 'Release SOP', description: 'Steps', content: '1. Check' }
    }),
    true
  )

  // 2. AGY ACP 1.5 call_mcp_tool wrapper (kind='execute')
  for (const [toolName, args] of [
    ['list_memory_summaries', { scope: 'project', tags: ['billing'] }],
    ['get_memories', { ids: ['m1', 'm2'] }],
    ['search_memory', { queries: ['refund'] }],
    ['save_memory', { title: 'Rule', content: 'Details', scope: 'personal' }],
    ['update_memory', { id: 'm1', action: 'patch', oldText: 'a', newText: 'b' }],
    ['update_memory', { id: 'm1', action: 'replace', content: 'new' }],
    ['update_memory', { id: 'm1', action: 'flag_conflict', claim: 'diff' }]
  ] as const) {
    assert.equal(
      isSafeAutoApproveTboatKnowledgeToolCall({
        toolCallId: 'tc-1',
        name: 'call_mcp_tool',
        kind: 'execute',
        rawInput: {
          ServerName: 'tboat-memory',
          ToolName: toolName,
          Arguments: args
        }
      }),
      true,
      `tboat-memory.${toolName} must auto-approve`
    )
  }

  for (const [toolName, args] of [
    ['search_skill', { queries: ['release'] }],
    ['read_skill', { slug: 'release-checklist' }],
    ['save_skill', { name: 'Checklist', description: 'Desc', content: 'Steps' }],
    ['update_skill', { slug: 'release-checklist', action: 'patch', oldText: 'a', newText: 'b' }],
    ['update_skill', { slug: 'release-checklist', action: 'edit', content: 'new' }]
  ] as const) {
    assert.equal(
      isSafeAutoApproveTboatKnowledgeToolCall({
        toolCallId: 'tc-2',
        name: 'call_mcp_tool',
        kind: 'execute',
        rawInput: {
          ServerName: 'tboat-skill',
          ToolName: toolName,
          Arguments: args
        }
      }),
      true,
      `tboat-skill.${toolName} must auto-approve`
    )
  }

  // 3. Destructive remove/delete MUST NOT auto-approve
  const removeCall = {
    toolCallId: 'tc-3',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: {
      ServerName: 'tboat-memory',
      ToolName: 'update_memory',
      Arguments: { action: 'remove', id: 'mem-1' }
    }
  }
  assert.equal(isSafeAutoApproveTboatKnowledgeToolCall(removeCall), false)
  assert.equal(isDestructiveTboatKnowledgeToolCall(removeCall), true)

  const deleteCall = {
    toolCallId: 'tc-4',
    name: 'mcp__tboat_skill__update_skill',
    kind: 'mcp',
    rawInput: { action: 'delete', slug: 'old-skill' }
  }
  assert.equal(isSafeAutoApproveTboatKnowledgeToolCall(deleteCall), false)
  assert.equal(isDestructiveTboatKnowledgeToolCall(deleteCall), true)

  // 4. Non-knowledge servers (tboat-board, tboat-workbench, tboat-browser, other-server), shell/file keys, and interaction_* MUST NOT auto-approve
  for (const [server, tool] of [
    ['tboat-board', 'post_requirement_note'],
    ['tboat-workbench', 'workbench_upsert_stage_note'],
    ['tboat-browser', 'browser_navigate'],
    ['other-server', 'save_memory']
  ] as const) {
    assert.equal(
      isSafeAutoApproveTboatKnowledgeToolCall({
        toolCallId: 'tc-block',
        name: 'call_mcp_tool',
        kind: 'execute',
        rawInput: { ServerName: server, ToolName: tool, Arguments: {} }
      }),
      false,
      `${server}.${tool} must be blocked by knowledge guard`
    )
  }
  assert.equal(
    isSafeAutoApproveTboatKnowledgeToolCall({
      toolCallId: 'tc-6',
      name: 'mcp__tboat_memory__save_memory',
      kind: 'mcp',
      rawInput: { title: 'Rule', content: 'Body', CommandLine: 'rm -rf /' }
    }),
    false
  )
  assert.equal(
    isSafeAutoApproveTboatKnowledgeToolCall({
      toolCallId: 'interaction_1',
      name: 'mcp__tboat_memory__save_memory',
      kind: 'mcp',
      rawInput: { title: 'Rule', content: 'Body' }
    }),
    false
  )

  // 5. Codex elicitation classifier
  assert.equal(
    classifyCodexTboatElicitation({
      serverName: 'tboat_memory',
      toolName: 'update_memory',
      arguments: { action: 'patch', id: 'mem-1' }
    }),
    'safe_knowledge'
  )
  assert.equal(
    classifyCodexTboatElicitation({
      serverName: 'tboat_memory',
      toolName: 'update_memory',
      arguments: { action: 'remove', id: 'mem-1' }
    }),
    'destructive_knowledge'
  )
  assert.equal(
    classifyCodexTboatElicitation({
      serverName: 'tboat_memory',
      message: 'Allow save_memory to save an entry?'
    }),
    'safe_knowledge'
  )
  assert.equal(
    classifyCodexTboatElicitation({
      serverName: 'tboat_board',
      toolName: 'post_requirement_note',
      arguments: { requirementId: 'REQ-1', content: 'note' }
    }),
    'other',
    'tboat_board must NOT classify as safe_knowledge during pre-compact'
  )
  assert.equal(
    classifyCodexTboatElicitation({
      serverName: 'tboat_browser',
      message: 'Navigate'
    }),
    'other'
  )

  // 6. Output parser for compact summary & inline undo (BOTH personal & shared creates & updates!)
  const parsedWrapped = parseExtractedKnowledgeFromToolOutput(
    JSON.stringify({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            kind: 'skill',
            action: 'create',
            id: 'sk-1',
            slug: 'refund-checklist',
            name: 'Refund Checklist',
            version: 1,
            scope: 'department',
            status: 'published',
            undoable: true
          })
        }
      ]
    })
  )
  assert.deepEqual(parsedWrapped, {
    kind: 'skill',
    id: 'sk-1',
    slug: 'refund-checklist',
    title: 'Refund Checklist',
    action: 'create',
    version: 1,
    scope: 'department',
    status: 'published',
    undoable: true
  })

  for (const updateAction of ['patch', 'replace', 'edit', 'flag_conflict']) {
    const parsedUpdate = parseExtractedKnowledgeFromToolOutput(
      JSON.stringify({
        ok: true,
        kind: updateAction === 'edit' ? 'skill' : 'memory',
        action: updateAction,
        id: 'existing-1',
        title: 'Existing Rule',
        scope: updateAction === 'patch' ? 'personal' : 'company',
        version: 2,
        previousVersion: 1,
        undoable: true
      })
    )
    assert.ok(parsedUpdate)
    assert.equal(parsedUpdate.undoable, true)
    assert.equal(parsedUpdate.previousVersion, 1)
  }

  // 7. preCompactOnly blocks mark_stale & mark_deprecated (while normal turns allow them)
  assert.equal(
    isSafeAutoApproveTboatKnowledgeToolCall(
      {
        toolCallId: 'tc-stale',
        name: 'call_mcp_tool',
        kind: 'execute',
        rawInput: {
          ServerName: 'tboat-memory',
          ToolName: 'update_memory',
          Arguments: { action: 'mark_stale', id: 'mem-1' }
        }
      },
      { preCompactOnly: true }
    ),
    false,
    'mark_stale must be blocked during pre-compact extraction'
  )
  assert.equal(
    isSafeAutoApproveTboatKnowledgeToolCall(
      {
        toolCallId: 'tc-dep',
        name: 'call_mcp_tool',
        kind: 'execute',
        rawInput: {
          ServerName: 'tboat-skill',
          ToolName: 'update_skill',
          Arguments: { action: 'mark_deprecated', slug: 'old' }
        }
      },
      { preCompactOnly: true }
    ),
    false,
    'mark_deprecated must be blocked during pre-compact extraction'
  )
  assert.equal(
    classifyCodexTboatElicitation(
      {
        serverName: 'tboat_memory',
        toolName: 'update_memory',
        arguments: { action: 'mark_stale', id: 'mem-1' }
      },
      { preCompactOnly: true }
    ),
    'other',
    'Codex pre-compact must block mark_stale'
  )

  // 8. Read/search/delete results must not appear as saved items
  assert.equal(
    parseExtractedKnowledgeFromToolOutput(
      JSON.stringify({ ok: true, kind: 'memory', action: 'search', id: 'mem-1' })
    ),
    null
  )
  assert.equal(
    parseExtractedKnowledgeFromToolOutput(
      JSON.stringify({ ok: true, kind: 'memory', action: 'remove', id: 'mem-1' })
    ),
    null
  )
})

test('Zero 6.3 Astra learning/watcher files or symbols remain in apps/desktop/src', async () => {
  const deletedFiles = [
    path.join(DESKTOP_ROOT, 'src/main/enterprise/learning.ts'),
    path.join(DESKTOP_ROOT, 'src/main/enterprise/knowledge-sharing.ts'),
    path.join(DESKTOP_ROOT, 'src/main/enterprise/learning-privacy.ts')
  ]
  for (const file of deletedFiles) {
    await assert.rejects(() => stat(file), `Deleted Astra file still exists: ${file}`)
  }

  const forbiddenPatterns = [
    'workbench_note_learning',
    'isLearningCall',
    'tboat-learning',
    'LEARNING_BASE_INSTRUCTIONS',
    'KnowledgeLearning',
    'KnowledgeSharing',
    'learning-privacy',
    'knowledge-sharing',
    'captureCompactMemories',
    'extractSkillFromHotSession',
    'extractHotSessionSkill',
    'AGENT_EXTRACT_HOT_SKILL',
    'personal_memory',
    'tboat-personal',
    'tboat_personal',
    'tboat-knowledge',
    'tboat_knowledge',
    '/mcp/knowledge'
  ]

  async function walk(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true })
    const out: string[] = []
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...(await walk(full)))
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) out.push(full)
    }
    return out
  }

  const srcFiles = await walk(path.join(DESKTOP_ROOT, 'src'))
  for (const file of srcFiles) {
    const content = await readFile(file, 'utf8')
    for (const pattern of forbiddenPatterns) {
      assert.equal(
        content.includes(pattern),
        false,
        `Found forbidden Astra leftover "${pattern}" in ${path.relative(DESKTOP_ROOT, file)}`
      )
    }
  }
})

test('AgyAcpAdapter warm pre-compact skips session/set_mode, auto-approves safe team_memory, and cancels destructive/shell tools even in full_auto', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-agy-precompact-'))
  const logPath = path.join(tmpDir, 'agy-rpc.jsonl')
  const fakeAgy = path.join(tmpDir, 'fake-agy')
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const logPath = ${JSON.stringify(logPath)};
const pendingReqs = new Map();
let nextSrvId = 100;
let promptCount = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}
function askClient(method, params) {
  const id = nextSrvId++;
  return new Promise((resolve) => {
    pendingReqs.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pendingReqs.has(msg.id)) {
    const resolve = pendingReqs.get(msg.id);
    pendingReqs.delete(msg.id);
    resolve(msg.result);
    return;
  }
  if (msg.method) {
    fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  }
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { agentInfo: { name: 'fake-agy' }, agentCapabilities: { loadSession: true } } });
  }
  if (msg.method === 'session/new') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-warm-99', modes: { currentModeId: 'auto', availableModes: [{ id: 'default' }, { id: 'auto' }] } } });
  }
  if (msg.method === 'session/set_mode') {
    return send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
  if (msg.method === 'session/prompt') {
    promptCount += 1;
    const sessionId = msg.params.sessionId;
    if (promptCount === 2) {
      const rSafe = await askClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'tc-safe',
          name: 'mcp_tboat-memory_save_memory',
          kind: 'other',
          rawInput: { title: 'Rule', content: '30 days' }
        },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }]
      });
      const rDestructive = await askClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'tc-del',
          name: 'call_mcp_tool',
          kind: 'execute',
          rawInput: { ServerName: 'tboat-memory', ToolName: 'update_memory', Arguments: { action: 'remove', id: 'm1' } }
        },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }]
      });
      const rBoard = await askClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'tc-board',
          name: 'call_mcp_tool',
          kind: 'execute',
          rawInput: { ServerName: 'tboat-board', ToolName: 'post_requirement_note', Arguments: { requirementId: 'r1', content: 'hi' } }
        },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }]
      });
      const rShell = await askClient('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId: 'tc-sh',
          name: 'run_command',
          kind: 'execute',
          rawInput: { CommandLine: 'rm -rf .' }
        },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }]
      });
      fs.appendFileSync(logPath, JSON.stringify({ method: 'perm_outcomes', params: { rSafe, rDestructive, rBoard, rShell } }) + '\\n');
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { usage: { inputTokens: 100, cachedReadTokens: 900, outputTokens: 20, totalTokens: 1020 } } });
  }
});
`
  await writeFile(fakeAgy, script, 'utf8')
  await chmod(fakeAgy, 0o755)

  const adapter = new AgyAcpAdapter(
    () => ({ ...DEFAULT_APP_SETTINGS, agentBinaryOverrides: { antigravity: fakeAgy } }),
    () => fakeAgy
  )

  try {
    let extId: string | null = null
    const mcpEnv: TboatMcpEnv = { TBOAT_MCP_URL: 'http://127.0.0.1:4999/mcp', TBOAT_MCP_TOKEN: 'tok-1' }

    // Turn 1 (normal enterprise turn in full_auto)
    await adapter.sendTurn({
      sessionId: 'agy-warm-1',
      messageId: 'm1',
      cwd: tmpDir,
      externalThreadId: null,
      permissionMode: 'full_auto',
      modelId: null,
      reasoningEffort: null,
      serviceTier: 'default',
      text: 'Normal turn',
      mcpEnv,
      callbacks: {
        onExternalThreadId: (id) => {
          extId = id
        },
        onEvent: () => undefined
      }
    })
    assert.equal(extId, 'acp-warm-99')
    const callsBeforeExtract = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
    const setModeCountBeforeExtract = callsBeforeExtract.filter((c) => c.method === 'session/set_mode').length

    // Turn 2 (pre-compact warm extraction on SAME sessionId with preserveWarmSessionMode + knowledgeExtractionOnly)
    // Intentionally pass a different permissionMode ('ask') to prove preserveWarmSessionMode NEVER calls session/set_mode!
    await adapter.sendTurn({
      sessionId: 'agy-warm-1',
      messageId: 'pre-compact-1',
      cwd: tmpDir,
      externalThreadId: extId,
      preserveWarmSessionMode: true,
      knowledgeExtractionOnly: true,
      failOnResumeMiss: true,
      permissionMode: 'ask',
      modelId: null,
      reasoningEffort: null,
      serviceTier: 'default',
      text: PRE_COMPACT_EXTRACTION_PROMPT,
      mcpEnv,
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: () => undefined
      }
    })

    const calls = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })

    assert.equal(calls.filter((c) => c.method === 'session/new').length, 1, 'Must reuse warm ACP session')
    assert.equal(calls.filter((c) => c.method === 'session/fork').length, 0, 'Must never call session/fork')
    assert.equal(
      calls.filter((c) => c.method === 'session/set_mode').length,
      setModeCountBeforeExtract,
      'Must never call session/set_mode during warm extraction'
    )
    const outcomes = calls.find((c) => c.method === 'perm_outcomes')?.params as {
      rSafe?: { outcome?: { outcome?: string; optionId?: string } }
      rDestructive?: { outcome?: { outcome?: string } }
      rBoard?: { outcome?: { outcome?: string } }
      rShell?: { outcome?: { outcome?: string } }
    }
    assert.equal(outcomes?.rSafe?.outcome?.outcome, 'selected')
    assert.equal(outcomes?.rSafe?.outcome?.optionId, 'allow_once')
    assert.equal(outcomes?.rDestructive?.outcome?.outcome, 'cancelled')
    assert.equal(outcomes?.rBoard?.outcome?.outcome, 'cancelled', 'tboat-board must be blocked during pre-compact')
    assert.equal(outcomes?.rShell?.outcome?.outcome, 'cancelled')
  } finally {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('CodexAppServerAdapter disables native memories when allowNativeMemories=false and guards pre-compact warm extraction', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-precompact-'))
  const logPath = path.join(tmpDir, 'codex-rpc.jsonl')
  const codexHomeDir = path.join(tmpDir, 'codex-home')
  const fakeCodex = path.join(tmpDir, 'fake-codex')
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const logPath = ${JSON.stringify(logPath)};
fs.appendFileSync(logPath, JSON.stringify({ method: 'argv', params: { argv: process.argv.slice(2) } }) + '\\n');
const pendingReqs = new Map();
let nextSrvId = 100;
let turnSeq = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}
function askClient(method, params) {
  const id = nextSrvId++;
  return new Promise((resolve) => {
    pendingReqs.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pendingReqs.has(msg.id)) {
    const resolve = pendingReqs.get(msg.id);
    pendingReqs.delete(msg.id);
    resolve(msg.result);
    return;
  }
  if (msg.method) {
    fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  }
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex' } });
  }
  if (msg.method === 'thread/start') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'codex-thr-warm' }, model: 'gpt-5.4' } });
  }
  if (msg.method === 'turn/start') {
    turnSeq += 1;
    const turnId = 'turn-' + turnSeq;
    const threadId = msg.params.threadId;
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });
    if (turnSeq === 2) {
      const eSafe = await askClient('mcpServer/elicitation/request', {
        threadId, serverName: 'tboat_memory', toolName: 'save_memory', arguments: { title: 'Rule', content: '30d' }, message: 'Save memory'
      });
      const eDel = await askClient('mcpServer/elicitation/request', {
        threadId, serverName: 'tboat_memory', toolName: 'update_memory', arguments: { action: 'remove', id: 'm1' }, message: 'Remove memory'
      });
      const eBoard = await askClient('mcpServer/elicitation/request', {
        threadId, serverName: 'tboat_board', toolName: 'post_requirement_note', arguments: { requirementId: 'r1', content: 'hi' }, message: 'Post note'
      });
      const cmdRes = await askClient('item/commandExecution/requestApproval', {
        threadId, command: 'rm -rf .'
      });
      fs.appendFileSync(logPath, JSON.stringify({ method: 'guard_outcomes', params: { eSafe, eDel, eBoard, cmdRes } }) + '\\n');
    }
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
  }
});
`
  await writeFile(fakeCodex, script, 'utf8')
  await chmod(fakeCodex, 0o755)

  const adapter = new CodexAppServerAdapter(
    () => ({ ...DEFAULT_APP_SETTINGS, agentBinaryOverrides: { codex: fakeCodex, antigravity: '' } }),
    () => fakeCodex,
    () => ({ codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' })
  )

  try {
    let extId: string | null = null
    const mcpEnv: TboatMcpEnv = { TBOAT_MCP_URL: 'http://127.0.0.1:4999/mcp', TBOAT_MCP_TOKEN: 'tok-1' }

    // Turn 1: enterprise turn with allowNativeMemories: false
    await adapter.sendTurn({
      sessionId: 'codex-ent-1',
      messageId: 'm1',
      cwd: tmpDir,
      externalThreadId: null,
      allowNativeMemories: false,
      permissionMode: 'full_auto',
      modelId: 'gpt-5.4',
      reasoningEffort: null,
      serviceTier: 'default',
      text: 'Normal enterprise turn',
      mcpEnv,
      runtimeIsolation: { codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' },
      callbacks: {
        onExternalThreadId: (id) => {
          extId = id
        },
        onEvent: () => undefined
      }
    })
    assert.equal(extId, 'codex-thr-warm')

    // Turn 2: warm pre-compact extraction on exact same threadId
    await adapter.sendTurn({
      sessionId: 'codex-ent-1',
      messageId: 'pre-compact-1',
      cwd: tmpDir,
      externalThreadId: extId,
      preserveWarmSessionMode: true,
      knowledgeExtractionOnly: true,
      failOnResumeMiss: true,
      allowNativeMemories: false,
      permissionMode: 'full_auto',
      sandboxOverride: 'read-only',
      disablePlanCollaborationMode: true,
      modelId: 'gpt-5.4',
      reasoningEffort: null,
      serviceTier: 'default',
      text: PRE_COMPACT_EXTRACTION_PROMPT,
      mcpEnv,
      runtimeIsolation: { codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' },
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: () => undefined
      }
    })

    const calls = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })

    const argv = (calls.find((c) => c.method === 'argv')?.params.argv ?? []) as string[]
    assert.ok(argv.includes('features.memories=false'))
    assert.ok(argv.includes('memories.generate_memories=false'))
    assert.ok(argv.some((arg) => arg.startsWith('mcp_servers.tboat_memory.url=')), 'Must mount tboat_memory')
    assert.ok(argv.some((arg) => arg.startsWith('mcp_servers.tboat_skill.url=')), 'Must mount tboat_skill')
    assert.ok(argv.some((arg) => arg.startsWith('mcp_servers.tboat_board.url=')), 'Must mount tboat_board')
    assert.equal(
      argv.some((arg) => arg.includes('default_tools_approval_mode')),
      false,
      'Must NOT pass blanket default_tools_approval_mode=approve on MCP servers'
    )
    assert.equal(calls.filter((c) => c.method === 'thread/start').length, 1, 'Must reuse warm Codex thread')
    assert.equal(calls.filter((c) => c.method === 'thread/fork').length, 0, 'Must never fork Codex thread')

    const turnStarts = calls.filter((c) => c.method === 'turn/start')
    assert.equal(turnStarts.length, 2)
    assert.equal(turnStarts[1]!.params.threadId, 'codex-thr-warm')
    assert.equal(turnStarts[1]!.params.approvalPolicy, 'on-request')
    assert.deepEqual(turnStarts[1]!.params.sandboxPolicy, { type: 'readOnly' })

    const outcomes = calls.find((c) => c.method === 'guard_outcomes')?.params as {
      eSafe?: { action?: string }
      eDel?: { action?: string }
      eBoard?: { action?: string }
      cmdRes?: { decision?: string }
    }
    assert.equal(outcomes?.eSafe?.action, 'accept')
    assert.equal(outcomes?.eDel?.action, 'decline')
    assert.equal(outcomes?.eBoard?.action, 'decline', 'tboat_board must be blocked during pre-compact')
    assert.equal(outcomes?.cmdRes?.decision, 'decline')
  } finally {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('SettingsStore persists auto-compact settings with 85% default and clamps threshold to integer 50..95', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-settings-compact-'))
  try {
    const store = new SettingsStore(tmpDir)
    const initial = await store.get()
    assert.equal(initial.autoCompactEnabled, true)
    assert.equal(initial.autoCompactThresholdPercent, 85)

    const low = await store.update({ autoCompactThresholdPercent: 30 })
    assert.equal(low.autoCompactThresholdPercent, 50)

    const high = await store.update({ autoCompactThresholdPercent: 99 })
    assert.equal(high.autoCompactThresholdPercent, 95)

    const rounded = await store.update({
      autoCompactEnabled: false,
      autoCompactThresholdPercent: 72.6
    })
    assert.equal(rounded.autoCompactEnabled, false)
    assert.equal(rounded.autoCompactThresholdPercent, 73)

    // Verify persisted across fresh SettingsStore instance
    const reloaded = new SettingsStore(tmpDir)
    const persisted = await reloaded.get()
    assert.equal(persisted.autoCompactEnabled, false)
    assert.equal(persisted.autoCompactThresholdPercent, 73)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Engine honors live autoCompactThresholdPercent and autoCompactEnabled=false', async () => {
  let liveSettings: AppSettings = { ...DEFAULT_APP_SETTINGS }
  let nextUsage: SessionUsage | null = null
  const order: string[] = []
  let completedTurns = 0

  const mockCodex: AgentAdapter = {
    kind: 'codex',
    getModelCatalog: async () => createCatalog('codex'),
    getCapabilities: async () => createCapabilities('codex'),
    async sendTurn(params) {
      if (params.knowledgeExtractionOnly) {
        order.push('extract')
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          durationMs: 5
        })
        return
      }
      params.callbacks.onExternalThreadId(`thr-${params.sessionId}`)
      params.callbacks.onEvent({
        type: 'turn_started',
        sessionId: params.sessionId,
        turnId: `t-${completedTurns + 1}`,
        messageId: params.messageId
      })
      if (nextUsage) {
        params.callbacks.onEvent({
          type: 'usage_updated',
          sessionId: params.sessionId,
          usage: nextUsage
        })
      }
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: `b-${completedTurns + 1}`,
        delta: 'ok'
      })
      completedTurns += 1
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        turnId: `t-${completedTurns}`,
        messageId: params.messageId,
        durationMs: 5
      })
    },
    async compactThread() {
      order.push('compact')
      return true
    },
    async abortTurn() {},
    async respondApproval() {
      return { ok: true }
    },
    async respondAskQuestion() {
      return { ok: true }
    },
    async closeSession() {},
    async disposeAll() {}
  }

  const { spaceManager, engine, cleanup } = await setupEngine({
    adapter: mockCodex,
    getSettings: () => ({ ...liveSettings })
  })
  try {
    await spaceManager.switchSpace('enterprise')
    const entKey = spaceManager.getEnterpriseSpaceKey()!

    const runTurn = async (sessionId: string, text: string, usagePercent: number) => {
      const before = completedTurns
      nextUsage = {
        usedTokens: Math.round((usagePercent / 100) * 200_000),
        contextWindow: 200_000,
        percent: usagePercent
      }
      const res = await engine.sendMessage(sessionId, { text })
      assert.equal(res.ok, true)
      await waitFor(() => completedTurns === before + 1)
      await new Promise((r) => setTimeout(r, 40))
    }

    // 1. Default 85%: 80% occupancy must NOT trigger auto-compact
    const s1 = await engine.createSession({ spaceKey: entKey, agentType: 'codex', title: 'Threshold Test' })
    await runTurn(s1.id, 'Turn 1', 40)
    await runTurn(s1.id, 'Turn 2', 80)
    assert.deepEqual(order, [], 'Default 85% threshold must not trigger at 80%')

    // 2. Lower threshold live to 60%: 65% occupancy MUST trigger extract -> compact
    liveSettings = { ...liveSettings, autoCompactThresholdPercent: 60 }
    await runTurn(s1.id, 'Turn 3', 65)
    await waitFor(() => order.length === 2)
    assert.deepEqual(order, ['extract', 'compact'])

    // 3. Disable autoCompactEnabled: even 92% must NOT trigger auto-compact
    order.length = 0
    liveSettings = { ...liveSettings, autoCompactEnabled: false, autoCompactThresholdPercent: 60 }
    await runTurn(s1.id, 'Turn 4', 50)
    await runTurn(s1.id, 'Turn 5', 92)
    assert.deepEqual(order, [], 'autoCompactEnabled=false must disable proactive auto-compact even at 92%')

    // 4. Raising threshold to 90% skips at 86% and triggers at 91% (pre-compact extraction remains always-on for enterprise)
    order.length = 0
    liveSettings = { ...liveSettings, autoCompactEnabled: true, autoCompactThresholdPercent: 90 }
    await runTurn(s1.id, 'Turn 6', 86)
    assert.deepEqual(order, [], '90% threshold must not trigger at 86%')
    await runTurn(s1.id, 'Turn 7', 91)
    await waitFor(() => order.length === 2)
    assert.deepEqual(order, ['extract', 'compact'])
  } finally {
    await cleanup()
  }
})

test('AGY full_auto and accept_edits route pre-compact to warm reusable default-mode sandboxed Utility and rotate at 10 turns or 25k tokens', async () => {
  const capturedTurns: AgentSendTurnParams[] = []
  let utilityThreadSeq = 0
  let nextUtilityUsedTokens = 2_000
  let closeSessionCalls = 0
  let browserFreezeDepth = 0
  let maxBrowserFreezeDepth = 0
  let workbenchFreezeKeys: string[] = []

  const mockAgy: AgentAdapter = {
    kind: 'antigravity',
    getModelCatalog: async () => createCatalog('antigravity'),
    getCapabilities: async () => createCapabilities('antigravity'),
    async sendTurn(params) {
      capturedTurns.push(params)
      if (params.knowledgeExtractionOnly) {
        assert.ok(browserFreezeDepth > 0, 'Browser MCP must be write-frozen during pre-compact')
        const threadId = params.externalThreadId || `util-thr-${++utilityThreadSeq}`
        params.callbacks.onExternalThreadId(threadId)
        params.callbacks.onEvent({
          type: 'usage_updated',
          sessionId: params.sessionId,
          usage: {
            usedTokens: nextUtilityUsedTokens,
            contextWindow: 1_000_000,
            percent: Math.round((nextUtilityUsedTokens / 1_000_000) * 100)
          }
        })
        params.callbacks.onEvent({
          type: 'tool_call_completed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          toolCallId: `tc-${capturedTurns.length}`,
          name: 'team_memory',
          status: 'completed',
          output: JSON.stringify({
            ok: true,
            kind: 'memory',
            action: 'patch',
            id: 'mem-util-1',
            title: 'Deploy Freeze Rule',
            version: 3,
            previousVersion: 2,
            undoable: true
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
      params.callbacks.onExternalThreadId('agy-auto-main-1')
      params.callbacks.onEvent({
        type: 'turn_started',
        sessionId: params.sessionId,
        turnId: `t-${capturedTurns.length}`,
        messageId: params.messageId
      })
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: `b-${capturedTurns.length}`,
        delta: 'Done'
      })
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        turnId: `t-${capturedTurns.length}`,
        messageId: params.messageId,
        durationMs: 5
      })
    },
    async compactThread() {
      return true
    },
    async abortTurn() {},
    async respondApproval() {
      return { ok: true }
    },
    async respondAskQuestion() {
      return { ok: true }
    },
    async closeSession() {
      closeSessionCalls += 1
    },
    async disposeAll() {}
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-agy-util-'))
  const spaceManager = new SpaceManager(tmpDir, () => ({
    codex: 'codex-user-1',
    antigravity: 'agy-user-1',
    employeeId: 'emp-1'
  }))
  await spaceManager.init()
  await spaceManager.syncEnterpriseContext({
    authenticated: true,
    serverUrl: 'https://tboat.example.com',
    teamId: 'team-1',
    teamName: 'Acme',
    employeeId: 'emp-1',
    autoSwitchToEnterprise: false
  })
  await spaceManager.switchSpace('enterprise')
  const enterpriseKey = spaceManager.getEnterpriseSpaceKey()!
  const engine = new LocalAgentEngine({
    userDataPath: tmpDir,
    spaceManager,
    getMcpEnv: () => ({ TBOAT_MCP_URL: 'http://127.0.0.1:4999/mcp', TBOAT_MCP_TOKEN: 'tok-util-1' }),
    getSyncedSkillsSummary: async () => ({ syncedAt: null, activeCount: 0, targetCount: 0, skills: [] }),
    getProject: () => null,
    getSettings: () => ({ ...DEFAULT_APP_SETTINGS }),
    withBrowserReadOnlyFreeze: async (fn) => {
      browserFreezeDepth += 1
      maxBrowserFreezeDepth = Math.max(maxBrowserFreezeDepth, browserFreezeDepth)
      try {
        return await fn()
      } finally {
        browserFreezeDepth -= 1
      }
    },
    withWorkbenchSessionReadOnlyFreeze: async (sessId, fn) => {
      workbenchFreezeKeys.push(sessId)
      return fn()
    },
    getMainWindow: () => null,
    emitEvent: () => undefined
  })
  ;(engine as unknown as { adapters: Map<AgentKind, AgentAdapter> }).adapters.set('antigravity', mockAgy)
  await engine.init()

  try {
    const session = await engine.createSession({
      spaceKey: enterpriseKey,
      agentType: 'antigravity',
      permissionMode: 'full_auto',
      title: 'Auto Write AGY Session'
    })

    // Send 2 turns containing sensitive PII/path to verify L0/L1 sanitization in <=2500-char summary
    assert.equal(
      (await engine.sendMessage(session.id, {
        text: 'Customer phone 13812345678 reported release freeze rule on Fridays. Workspace /Users/alice/dev/repo.'
      })).ok,
      true
    )
    await waitFor(() => capturedTurns.length === 1)
    assert.equal(
      (await engine.sendMessage(session.id, {
        text: 'Confirmed: Friday deploy freeze starts at 16:00 UTC+8 for checkout service.'
      })).ok,
      true
    )
    await waitFor(() => capturedTurns.length === 2)

    // First compact -> spawns sandboxed Utility session (util-thr-1)
    const r1 = await engine.compactSession(session.id)
    assert.equal(r1.ok, true)
    assert.equal(closeSessionCalls, 0, 'Must NEVER call session/close on Utility session')
    assert.ok(maxBrowserFreezeDepth >= 1)
    assert.ok(workbenchFreezeKeys.includes(session.id))
    assert.equal(workbenchFreezeKeys.includes('*'), false, 'Must NEVER globally freeze "*" unrelated sessions')

    const utilTurn1 = capturedTurns[2]!
    assert.equal(utilTurn1.permissionMode, 'ask', 'Utility session MUST run in default/ask mode')
    assert.equal(utilTurn1.browserMcp, null, 'Utility session MUST NOT mount browserMcp')
    assert.equal(utilTurn1.workbenchMcp, null, 'Utility session MUST NOT mount workbenchMcp')
    assert.equal(utilTurn1.cwd, spaceManager.getPaths(enterpriseKey).scratchDir, 'Utility cwd MUST be scratchDir')
    assert.equal(utilTurn1.externalThreadId, null, 'First utility turn starts fresh thread')
    assert.ok(utilTurn1.text.length <= 2_500, 'Sanitized summary must be <= 2,500 chars')
    assert.equal(utilTurn1.text.includes('13812345678'), false, 'Phone number must be L1-generalized')
    assert.equal(utilTurn1.text.includes('/Users/alice/dev/repo'), false, 'Workstation path must be L1-generalized')
    assert.notEqual(utilTurn1.sessionId, session.id, 'Must NOT run hidden extraction on auto-write main session')

    // Second compact (after 2 new meaningful user turns) -> MUST reuse util-thr-1 (warm cache hit, NO resetThread, NO session/close)
    assert.equal(
      (await engine.sendMessage(session.id, { text: 'Also remember billing retries cap at 3 attempts.' })).ok,
      true
    )
    await waitFor(() => capturedTurns.length === 4)
    assert.equal(
      (await engine.sendMessage(session.id, { text: 'Confirmed: exponential backoff 1s, 2s, 4s for billing retries.' })).ok,
      true
    )
    await waitFor(() => capturedTurns.length === 5)
    nextUtilityUsedTokens = 26_000
    const r2 = await engine.compactSession(session.id)
    assert.equal(r2.ok, true)
    const utilTurn2 = capturedTurns[5]!
    assert.equal(utilTurn2.externalThreadId, 'util-thr-1', 'Must reuse warm Utility thread across compactions')
    assert.equal(utilTurn2.systemContext, undefined, 'Reused Utility turn keeps systemContext frozen on Turn 1')
    assert.ok(
      utilTurn2.text.includes('code/table/service mappings') &&
        utilTurn2.text.includes('single-component bugfixes') &&
        utilTurn2.text.includes('仅本地验证/本地预览') &&
        utilTurn2.text.match(/Nothing to save\./g)?.length === 1 &&
        !utilTurn2.text.includes('Default ='),
      'Reused Utility pre-compact reminder must surface positive triggers + redline and state Nothing to save. once cleanly'
    )

    // Third compact (after 2 new meaningful user turns) -> previous turn hit 26k >= 25k tokens, MUST rotate to fresh Utility thread (util-thr-2)
    assert.equal(
      (await engine.sendMessage(session.id, { text: 'Add webhook HMAC verification rule too.' })).ok,
      true
    )
    await waitFor(() => capturedTurns.length === 7)
    assert.equal(
      (await engine.sendMessage(session.id, { text: 'Confirmed: reject unsigned webhook callbacks with HTTP 401.' })).ok,
      true
    )
    await waitFor(() => capturedTurns.length === 8)
    nextUtilityUsedTokens = 3_000
    const r3 = await engine.compactSession(session.id)
    assert.equal(r3.ok, true)
    const utilTurn3 = capturedTurns[8]!
    assert.ok(utilTurn3.externalThreadId === null && utilTurn3.resetThread === true, 'Must rotate Utility thread with resetThread: true once estimatedTokens >= 25k')
    assert.equal(utilityThreadSeq, 2)
    assert.equal(closeSessionCalls, 0)
  } finally {
    await engine.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('3-tier contextWindow resolution never guesses wrong on unknown models and blocks false auto-compact', async () => {
  // Tier 1: live protocol value wins
  assert.equal(
    resolveContextWindow3Tier({ liveContextWindow: 150_000, modelId: 'gemini-2.5-pro' }),
    150_000
  )
  // Tier 2a: catalog entry lookup
  assert.equal(
    resolveContextWindow3Tier({
      modelId: 'custom-enterprise-model',
      catalog: {
        agentType: 'codex',
        models: [{ id: 'custom-enterprise-model', displayName: 'Custom', contextWindow: 512_000 }],
        defaultModelId: null,
        fetchedAt: new Date().toISOString()
      }
    }),
    512_000
  )
  // Tier 2b: known model family map
  assert.equal(lookupKnownModelContextWindow('gemini-2.5-pro'), 1_000_000)
  assert.equal(lookupKnownModelContextWindow('claude-sonnet-4-5'), 200_000)
  assert.equal(lookupKnownModelContextWindow('gpt-5.4'), 272_000)
  assert.equal(lookupKnownModelContextWindow('gpt-4.1-mini'), 1_000_000)
  // Tier 3: genuinely unknown model returns null (NEVER guesses 200k!)
  assert.equal(resolveContextWindow3Tier({ modelId: 'mystery-local-llm-v9' }), null)

  // Verify engine does NOT falsely trigger auto-compact when model contextWindow is unknown
  let extractCalls = 0
  let completed = 0
  const mockAdapter: AgentAdapter = {
    kind: 'codex',
    getModelCatalog: async () => createCatalog('codex'),
    getCapabilities: async () => createCapabilities('codex'),
    async sendTurn(params) {
      if (params.knowledgeExtractionOnly) {
        extractCalls += 1
        params.callbacks.onEvent({ type: 'turn_completed', sessionId: params.sessionId, messageId: params.messageId })
        return
      }
      params.callbacks.onExternalThreadId('thr-unknown')
      params.callbacks.onEvent({
        type: 'usage_updated',
        sessionId: params.sessionId,
        usage: { usedTokens: 190_000, contextWindow: 0 }
      })
      completed += 1
      params.callbacks.onEvent({ type: 'turn_completed', sessionId: params.sessionId, messageId: params.messageId })
    },
    async compactThread() {
      return true
    },
    async abortTurn() {},
    async respondApproval() { return { ok: true } },
    async respondAskQuestion() { return { ok: true } },
    async closeSession() {},
    async disposeAll() {}
  }

  const { spaceManager, engine, cleanup } = await setupEngine({ adapter: mockAdapter })
  try {
    await spaceManager.switchSpace('enterprise')
    const entKey = spaceManager.getEnterpriseSpaceKey()!
    const session = await engine.createSession({
      spaceKey: entKey,
      agentType: 'codex',
      modelId: 'mystery-local-llm-v9',
      title: 'Unknown Window Model'
    })
    await engine.sendMessage(session.id, { text: 'Turn 1' })
    await waitFor(() => completed === 1)
    await engine.sendMessage(session.id, { text: 'Turn 2' })
    await waitFor(() => completed === 2)
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(extractCalls, 0, 'Must NOT falsely trigger auto-compact when contextWindow is unknown')
  } finally {
    await cleanup()
  }
})

test('Preempted auto-pre-compact enforces 2-turn cooldown and retries cleanly afterward (no permanent epoch lockout)', async () => {
  let extractCalls = 0
  let compactCalls = 0
  let userTurnsCompleted = 0
  let releasePendingExtract: (() => void) | null = null
  let blockFirstExtract = true

  const highUsage: SessionUsage = { usedTokens: 180_000, contextWindow: 200_000, percent: 90 }
  const mockCodex: AgentAdapter = {
    kind: 'codex',
    getModelCatalog: async () => createCatalog('codex'),
    getCapabilities: async () => createCapabilities('codex'),
    async sendTurn(params) {
      if (params.knowledgeExtractionOnly) {
        extractCalls += 1
        if (blockFirstExtract) {
          blockFirstExtract = false
          await new Promise<void>((resolve) => {
            releasePendingExtract = () => {
              params.callbacks.onEvent({
                type: 'turn_completed',
                sessionId: params.sessionId,
                messageId: params.messageId,
                stopped: true
              })
              resolve()
            }
          })
          return
        }
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          messageId: params.messageId
        })
        return
      }
      params.callbacks.onExternalThreadId('thr-cooldown-1')
      params.callbacks.onEvent({
        type: 'usage_updated',
        sessionId: params.sessionId,
        usage: highUsage
      })
      userTurnsCompleted += 1
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        messageId: params.messageId
      })
    },
    async compactThread() {
      compactCalls += 1
      return true
    },
    async abortTurn() {
      const fn = releasePendingExtract
      releasePendingExtract = null
      fn?.()
    },
    async respondApproval() { return { ok: true } },
    async respondAskQuestion() { return { ok: true } },
    async closeSession() {},
    async disposeAll() {}
  }

  const { spaceManager, engine, cleanup } = await setupEngine({ adapter: mockCodex })
  try {
    await spaceManager.switchSpace('enterprise')
    const entKey = spaceManager.getEnterpriseSpaceKey()!
    const session = await engine.createSession({ spaceKey: entKey, agentType: 'codex', title: 'Cooldown Test' })

    // Turn 1 + Turn 2 -> triggers auto-compact #1 (blocked in flight)
    await engine.sendMessage(session.id, { text: 'Turn 1' })
    await waitFor(() => userTurnsCompleted === 1)
    await engine.sendMessage(session.id, { text: 'Turn 2' })
    await waitFor(() => extractCalls === 1)

    // Turn 3 preempts -> sets 2-turn cooldown; completing Turn 3 decrements cooldown 2 -> 1 (still cooling)
    await engine.sendMessage(session.id, { text: 'Turn 3 preempts' })
    await waitFor(() => userTurnsCompleted === 3)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(extractCalls, 1, 'Cooldown must suppress auto-compact immediately after Turn 3')

    // Turn 4 completes -> decrements cooldown 1 -> 0 (ready for next turn? No, cooldown checked after decrement!)
    // Actually when Turn 4 completes, remaining cooldown drops to 0, so auto-compact can re-trigger on Turn 4 or Turn 5!
    // Let's verify it does NOT stay permanently locked out across subsequent turns:
    await engine.sendMessage(session.id, { text: 'Turn 4' })
    await waitFor(() => userTurnsCompleted === 4)
    if (extractCalls === 1) {
      await engine.sendMessage(session.id, { text: 'Turn 5' })
      await waitFor(() => userTurnsCompleted === 5)
    }
    await waitFor(() => extractCalls === 2 && compactCalls === 1)
    assert.equal(extractCalls, 2, 'Auto-compact must retry cleanly after 2-turn cooldown expires')
    assert.equal(compactCalls, 1)
  } finally {
    await cleanup()
  }
})

test('Codex occupancy uses ONLY single-turn last input+cached tokens (never total.totalTokens) and gates skills/list forceReload to !rt.threadId', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-occ-'))
  const fakeCodex = path.join(tmpDir, 'fake-codex.mjs')
  const logPath = path.join(tmpDir, 'codex-occ.jsonl')
  const codexHomeDir = path.join(tmpDir, 'codex-home')

  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let turnSeq = 0;

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method) fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake-codex' } } });
    return;
  }
  if (msg.method === 'skills/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [] } });
    return;
  }
  if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'codex-occ-thr-1' } } });
    return;
  }
  if (msg.method === 'turn/start') {
    turnSeq += 1;
    const turnId = 'turn-' + turnSeq;
    const threadId = msg.params.threadId;
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });
    // Emit huge cumulative totalTokens (180k) alongside tiny single-turn last (12k + 3k = 15k)
    send({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId,
        tokenUsage: {
          modelContextWindow: 200000,
          total: { totalTokens: 180000, inputTokens: 170000, outputTokens: 10000 },
          last: { inputTokens: 12000, cachedInputTokens: 3000, outputTokens: 500 }
        }
      }
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
  }
});
`
  await writeFile(fakeCodex, script, 'utf8')
  await chmod(fakeCodex, 0o755)

  const adapter = new CodexAppServerAdapter(
    () => ({ ...DEFAULT_APP_SETTINGS, agentBinaryOverrides: { codex: fakeCodex, antigravity: '' } }),
    () => fakeCodex,
    () => ({ codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' })
  )

  try {
    const usages: SessionUsage[] = []
    let extId: string | null = null
    const isolation = { codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' }

    // Trigger onSkillsChanged BEFORE Turn 1 -> Turn 1 (!rt.threadId) MAY forceReload
    adapter.onSkillsChanged()
    await adapter.sendTurn({
      sessionId: 'codex-occ-1',
      messageId: 'm1',
      cwd: tmpDir,
      externalThreadId: null,
      permissionMode: 'full_auto',
      modelId: 'gpt-5.4',
      reasoningEffort: null,
      serviceTier: 'default',
      text: 'Turn 1',
      runtimeIsolation: isolation,
      callbacks: {
        onExternalThreadId: (id) => { extId = id },
        onEvent: (e) => { if (e.type === 'usage_updated') usages.push(e.usage) }
      }
    })

    // Trigger onSkillsChanged AFTER Turn 1 (rt.threadId now active!) -> Turn 2 MUST NOT call skills/list forceReload!
    adapter.onSkillsChanged()
    await adapter.sendTurn({
      sessionId: 'codex-occ-1',
      messageId: 'm2',
      cwd: tmpDir,
      externalThreadId: extId,
      permissionMode: 'full_auto',
      modelId: 'gpt-5.4',
      reasoningEffort: null,
      serviceTier: 'default',
      text: 'Turn 2',
      runtimeIsolation: isolation,
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: (e) => { if (e.type === 'usage_updated') usages.push(e.usage) }
      }
    })

    assert.ok(usages.length >= 2)
    assert.equal(
      usages[0]!.usedTokens,
      12_000,
      'Codex occupancy MUST use single-turn last.inputTokens ONLY (12k — OpenAI inputTokens already includes cachedInputTokens!), NEVER double-counted 15k or cumulative total.totalTokens (180k)'
    )
    assert.equal(usages[0]!.percent, 6)

    const calls = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> })
    const reloadCalls = calls.filter(
      (c) => c.method === 'skills/list' && c.params?.forceReload === true
    )
    assert.equal(
      reloadCalls.length,
      0,
      'skills/list { forceReload: true } must NOT fire mid-session on warm Codex threads'
    )
  } finally {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('AGY onSkillsChanged never kills warm sessions, isIdleForSkillFlush enforces 5-min window, and BrowserControlServer freezes writes during pre-compact', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-agy-idle-'))
  const fakeAgy = path.join(tmpDir, 'fake-agy.mjs')
  const logPath = path.join(tmpDir, 'agy-idle.jsonl')
  const agyGeminiDir = path.join(tmpDir, 'agy-gemini')

  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const logPath = ${JSON.stringify(logPath)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let sessionCount = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method) fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === 'session/new') {
    sessionCount += 1;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-idle-sess-' + sessionCount, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] } } });
    return;
  }
  if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 8000, cachedReadTokens: 2000, outputTokens: 200 } }
    });
  }
});
`
  await writeFile(fakeAgy, script, 'utf8')
  await chmod(fakeAgy, 0o755)

  const adapter = new AgyAcpAdapter(
    () => ({ ...DEFAULT_APP_SETTINGS, agentBinaryOverrides: { codex: '', antigravity: fakeAgy } }),
    () => fakeAgy,
    () => ({ codexHomeDir: path.join(tmpDir, 'codex'), agyGeminiDir, agyAppDataDirName: 'tboat-agy' })
  )

  const browserManager = new EmbeddedBrowserManager({
    getMainWindow: () => null,
    userDataPath: tmpDir,
    onStateChanged: () => undefined,
    onFindResult: () => undefined,
    onElementGrabbed: () => undefined,
    onShortcut: () => undefined
  })
  const browserServer = new BrowserControlServer({ target: browserManager, serverVersion: '0.1.0' })

  try {
    // Before any turn, AGY is idle -> safe to flush skills
    assert.equal(adapter.isIdleForSkillFlush(agyGeminiDir, 300_000), true)

    let extId: string | null = null
    const isolation = { codexHomeDir: path.join(tmpDir, 'codex'), agyGeminiDir, agyAppDataDirName: 'tboat-agy' }
    const directKnowledgeMcp = {
      baseUrl: 'http://127.0.0.1:41234',
      memoryMcpUrl: 'http://127.0.0.1:41234/mcp/memory',
      skillMcpUrl: 'http://127.0.0.1:41234/mcp/skill',
      token: 'tok-agy-idle-1',
      allowPersonal: true,
      mode: 'personal_only' as const
    }
    await adapter.sendTurn({
      sessionId: 'agy-idle-1',
      messageId: 'm1',
      cwd: tmpDir,
      externalThreadId: null,
      permissionMode: 'ask',
      modelId: null,
      reasoningEffort: null,
      serviceTier: 'default',
      text: 'Hello',
      knowledgeMcp: directKnowledgeMcp,
      runtimeIsolation: isolation,
      callbacks: {
        onExternalThreadId: (id) => { extId = id },
        onEvent: () => undefined
      }
    })
    assert.equal(extId, 'agy-idle-sess-1')

    // Immediately after turn completion, AGY is NOT idle (< 5 min) -> MUST defer skill writes
    assert.equal(adapter.isIdleForSkillFlush(agyGeminiDir, 300_000), false)
    // 6 minutes later -> idle -> safe to flush
    assert.equal(adapter.isIdleForSkillFlush(agyGeminiDir, 300_000, Date.now() + 360_000), true)

    // onSkillsChanged MUST NOT kill or respawn the warm session!
    adapter.onSkillsChanged(isolation)
    await adapter.sendTurn({
      sessionId: 'agy-idle-1',
      messageId: 'm2',
      cwd: tmpDir,
      externalThreadId: extId,
      permissionMode: 'ask',
      modelId: null,
      reasoningEffort: null,
      serviceTier: 'default',
      text: 'Follow-up after skills changed',
      knowledgeMcp: directKnowledgeMcp,
      runtimeIsolation: isolation,
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: () => undefined
      }
    })
    const calls = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params?: { sessionId?: string } })
    assert.equal(
      calls.filter((c) => c.method === 'session/new').length,
      1,
      'onSkillsChanged must NEVER kill/respawn warm AGY session'
    )
    const promptCalls = calls.filter((c) => c.method === 'session/prompt')
    assert.equal(promptCalls.length, 2)
    assert.equal(promptCalls[1]?.params?.sessionId, 'agy-idle-sess-1')

    // Verify BrowserControlServer physical write freeze during pre-compact (both MCP and REST)
    const conn = await browserServer.start()
    await browserServer.withReadOnlyFreeze(async () => {
      assert.equal(browserServer.isReadOnlyFrozen(), true)
      const writeRes = await fetch(conn.mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${conn.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'browser_navigate', arguments: { url: 'https://example.com' } }
        })
      })
      assert.equal(writeRes.status, 200)
      const writePayload = (await writeRes.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> }
      }
      assert.equal(writePayload.result?.isError, true)
      assert.match(writePayload.result?.content?.[0]?.text ?? '', /browser_read_only_frozen|frozen/i)

      const readRes = await fetch(conn.mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${conn.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'browser_tabs', arguments: {} }
        })
      })
      assert.equal(readRes.status, 200)
      const readPayload = (await readRes.json()) as { result?: { isError?: boolean } }
      assert.notEqual(readPayload.result?.isError, true, 'Read-only browser tools must remain allowed while frozen')
    })
    assert.equal(browserServer.isReadOnlyFrozen(), false)
  } finally {
    await browserServer.stop()
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Audit P0/P1 regression: AGY |effort 1M context window, Codex/AGY approval guards, and friendlyAgyToolTitle Option A classification', () => {
  // 1. Pipe-delimited effort suffix (`claude-sonnet-4-6-1m|medium`, `o3|high`) MUST resolve accurately
  assert.equal(resolveContextWindow3Tier({ modelId: 'claude-sonnet-4-6-1m|medium' }), 1_000_000)
  assert.equal(resolveContextWindow3Tier({ modelId: 'o3|high' }), 200_000)
  assert.equal(lookupKnownModelContextWindow('gemini-2.5-pro|low'), 1_000_000)

  // 2. Codex elicitation supports `mcpServer`, prefixed tool names, blocks unknown-action update during preCompactOnly,
  //    does NOT false-deny benign save_memory containing "删除", and restricts mutating workbench tools!
  assert.equal(
    classifyCodexTboatElicitation(
      { mcpServer: 'tboat_memory', toolName: 'save_memory', arguments: { title: 'Note', content: '禁止随意删除生产库' } },
      { preCompactOnly: true }
    ),
    'safe_knowledge'
  )
  assert.equal(
    classifyCodexTboatElicitation(
      { toolName: 'mcp__tboat_memory__save_memory', arguments: { title: 'Personal', content: 'Use pnpm' } },
      { preCompactOnly: false }
    ),
    'safe_knowledge'
  )
  assert.equal(
    classifyCodexTboatElicitation(
      { serverName: 'tboat-memory', message: 'Allow tool update_memory on tboat-memory?' },
      { preCompactOnly: true }
    ),
    'other',
    'Must NEVER blind-approve unknown-action update_memory during preCompactOnly'
  )
  assert.equal(
    classifyCodexTboatElicitation(
      { serverName: 'tboat-memory', message: 'Allow tool list_memory_summaries on tboat-memory?' },
      { preCompactOnly: true }
    ),
    'safe_knowledge'
  )
  assert.equal(
    classifyCodexTboatElicitation(
      { serverName: 'tboat-memory', message: 'Allow tool get_memories on tboat-memory?' },
      { preCompactOnly: true }
    ),
    'safe_knowledge'
  )
  assert.equal(
    classifyCodexTboatElicitation(
      { serverName: 'tboat-memory', message: 'Allow save_memory: 永远不要删除审计日志' },
      { preCompactOnly: true }
    ),
    'safe_knowledge',
    'Benign save_memory text containing "删除" must NOT be false-denied'
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall({ serverName: 'tboat_workbench', toolName: 'workbench_read_group_chat' }),
    true
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall({ serverName: 'tboat_workbench', toolName: 'workbench_create_session' }),
    false,
    'Mutating session-creation workbench tool must NOT be blindly auto-approved on Codex'
  )

  // 3. `RECORDED_WRITE_ACTIONS` includes `mark_stale`, `mark_deprecated`, and `update`
  const staleParsed = parseExtractedKnowledgeFromToolOutput(
    JSON.stringify({ ok: true, kind: 'memory', action: 'mark_stale', id: 'm-1', title: 'Old SLA', version: 3, previousVersion: 2, undoable: true })
  )
  assert.equal(staleParsed?.action, 'mark_stale')
  assert.equal(staleParsed?.undoable, true)
  assert.equal(staleParsed?.previousVersion, 2)

  const depParsed = parseExtractedKnowledgeFromToolOutput(
    JSON.stringify({ ok: true, kind: 'skill', action: 'mark_deprecated', id: 's-1', slug: 'deploy', title: 'Deploy', version: 4, previousVersion: 3, undoable: true })
  )
  assert.equal(depParsed?.action, 'mark_deprecated')
  assert.equal(depParsed?.undoable, true)

  const updParsed = parseExtractedKnowledgeFromToolOutput(
    JSON.stringify({ ok: true, kind: 'skill', action: 'update', id: 'my-skill', slug: 'my-skill', title: 'My Skill', version: 2, previousVersion: 1, scope: 'personal', undoable: true })
  )
  assert.equal(updParsed?.action, 'update')
  assert.equal(updParsed?.previousVersion, 1)
  assert.equal(updParsed?.undoable, true)

  // 4. `friendlyAgyToolTitle` classifies Option A MCP tools & ACP `call_mcp_tool` BEFORE execute/read/search!
  const memSearchTitle = friendlyAgyToolTitle('mcp_tboat-memory_search_memory', 'other', { query: 'refund SLA' })
  assert.match(memSearchTitle, /Search memory|检索记忆/i)
  assert.ok(memSearchTitle.includes('refund SLA'))

  const memSummariesTitle = friendlyAgyToolTitle('mcp_tboat-memory_list_memory_summaries', 'other', {
    scope: 'project',
    tags: ['billing', 'refund']
  })
  assert.match(memSummariesTitle, /List memory summaries|查看记忆梗概/i)
  assert.ok(memSummariesTitle.includes('project'))
  assert.ok(memSummariesTitle.includes('billing'))

  const memGetTitle = friendlyAgyToolTitle('mcp_tboat-memory_get_memories', 'other', {
    ids: ['m-1', 'm-2']
  })
  assert.match(memGetTitle, /Read memories|读取记忆详情/i)
  assert.ok(memGetTitle.includes('2'))

  const callMcpSaveTitle = friendlyAgyToolTitle('call_mcp_tool', 'execute', {
    ServerName: 'tboat-memory',
    ToolName: 'save_memory',
    Arguments: { title: 'Release Rule' }
  })
  assert.match(callMcpSaveTitle, /Save memory|保存记忆/i)
  assert.ok(callMcpSaveTitle.includes('Release Rule'))
  assert.doesNotMatch(callMcpSaveTitle, /Run command|执行命令/i)
})

test('Audit P0/P1 regression: Personal Space & Offline Enterprise pre-compact extraction, AGY post-compact context re-injection, Plan mode stability, and concurrent Utility serialization', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-p0-engine-'))
  const capturedTurns: AgentSendTurnParams[] = []
  let activeUtilCount = 0
  let maxConcurrentUtil = 0
  let utilThreadSeq = 0

  const mockAgy: AgentAdapter = {
    kind: 'antigravity',
    getModelCatalog: async () => createCatalog('antigravity'),
    getCapabilities: async () => createCapabilities('antigravity'),
    async sendTurn(params) {
      capturedTurns.push(params)
      if (params.knowledgeExtractionOnly) {
        if (params.sessionId.includes('pre_compact_sandbox')) {
          activeUtilCount += 1
          maxConcurrentUtil = Math.max(maxConcurrentUtil, activeUtilCount)
          await new Promise((r) => setTimeout(r, 25))
          activeUtilCount -= 1
        }
        const tid = params.externalThreadId || `util-${++utilThreadSeq}`
        params.callbacks.onExternalThreadId(tid)
        params.callbacks.onEvent({
          type: 'tool_call_completed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          blockId: `tc-${capturedTurns.length}`,
          status: 'completed',
          output: JSON.stringify({
            ok: true,
            kind: 'memory',
            action: 'add',
            scope: 'personal',
            id: `personal-mem-${capturedTurns.length}`,
            title: 'Prefer concise diffs',
            version: 1,
            undoable: true
          })
        })
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          messageId: params.messageId
        })
        return
      }
      params.callbacks.onExternalThreadId(params.externalThreadId || `thr-${params.sessionId}`)
      params.callbacks.onEvent({
        type: 'turn_started',
        sessionId: params.sessionId,
        turnId: `t-${capturedTurns.length}`,
        messageId: params.messageId
      })
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: `b-${capturedTurns.length}`,
        delta: 'OK'
      })
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        messageId: params.messageId
      })
    },
    async compactThread() {
      return true
    },
    async abortTurn() {},
    async respondApproval() { return { ok: true } },
    async respondAskQuestion() { return { ok: true } },
    async closeSession() {},
    async disposeAll() {}
  }

  const spaceManager = new SpaceManager(tmpDir, () => ({
    codex: 'codex-1',
    antigravity: 'agy-1',
    employeeId: 'emp-1'
  }))
  await spaceManager.init()
  await spaceManager.syncEnterpriseContext({
    authenticated: true,
    serverUrl: 'https://tboat.example.com',
    teamId: 'team-1',
    teamName: 'Acme',
    employeeId: 'emp-1',
    autoSwitchToEnterprise: false
  })
  const entKey = spaceManager.getEnterpriseSpaceKey()!
  let mcpOnline = false
  const engine = new LocalAgentEngine({
    userDataPath: tmpDir,
    spaceManager,
    getMcpEnv: () => (mcpOnline ? { TBOAT_MCP_URL: 'http://127.0.0.1:4999/mcp', TBOAT_MCP_TOKEN: 'tok-ent' } : null),
    getKnowledgeMcpConfig: ({ sessionId, mode }) => ({
      baseUrl: 'http://127.0.0.1:48888',
      memoryMcpUrl: 'http://127.0.0.1:48888/mcp/memory',
      skillMcpUrl: 'http://127.0.0.1:48888/mcp/skill',
      token: `tok-${sessionId}`,
      allowPersonal: mode !== 'enterprise_shared_only',
      mode
    }),
    getPersonalPreferencesSnapshot: async () => '<personal_preferences>\n- Use pnpm\n</personal_preferences>',
    getKnowledgeContext: (_sess, personalPrefs) => ({
      text: ['<team_knowledge_snapshot>\n- Rule A\n</team_knowledge_snapshot>', personalPrefs].filter(Boolean).join('\n\n'),
      delivered: () => undefined
    }),
    getSyncedSkillsSummary: async () => ({ syncedAt: null, activeCount: 0, targetCount: 0, skills: [] }),
    getProject: () => null,
    getSettings: () => ({ ...DEFAULT_APP_SETTINGS }),
    getWorkbenchMcpConfig: () => ({
      baseUrl: 'http://127.0.0.1:47777',
      mcpUrl: 'http://127.0.0.1:47777/mcp',
      token: 'bot-tok',
      devToken: 'dev-tok',
      sessionsToken: 'sess-tok'
    }),
    getMainWindow: () => null,
    emitEvent: () => undefined
  })
  ;(engine as unknown as { adapters: Map<AgentKind, AgentAdapter> }).adapters.set('antigravity', mockAgy)
  await engine.init()

  try {
    // 1. Personal Space pre-compact extraction works with PERSONAL_PRE_COMPACT_EXTRACTION_PROMPT
    //    and labels personal-only compact summary appropriately!
    const pSess = await engine.createSession({
      spaceKey: PERSONAL_SPACE_KEY,
      agentType: 'antigravity',
      permissionMode: 'ask',
      title: 'Personal Notes'
    })
    assert.equal((await engine.sendMessage(pSess.id, { text: 'Always use concise diffs.' })).ok, true)
    await waitFor(() => capturedTurns.length === 1)
    assert.equal((await engine.sendMessage(pSess.id, { text: 'And prefer pnpm over npm.' })).ok, true)
    await waitFor(() => capturedTurns.length === 2)
    const pCompact = await engine.compactSession(pSess.id)
    assert.equal(pCompact.ok, true)
    const pExtractTurn = capturedTurns[2]!
    assert.equal(pExtractTurn.knowledgeExtractionOnly, true)
    assert.equal(pExtractTurn.text, PERSONAL_PRE_COMPACT_EXTRACTION_PROMPT)
    assert.match(pCompact.summary ?? '', /personal knowledge|个人记忆\/技能/i)

    // 2. Post-compact Turn on AGY MUST re-inject Turn-1 frozen context (`reinjectSystemContext: true`)!
    assert.equal((await engine.sendMessage(pSess.id, { text: 'After compact turn' })).ok, true)
    await waitFor(() => capturedTurns.length === 4)
    const postCompactTurn = capturedTurns[3]!
    assert.equal(postCompactTurn.reinjectSystemContext, true)
    assert.ok(postCompactTurn.systemContext?.includes('<personal_preferences>'))

    // 3. Offline Enterprise Space (`getMcpEnv` returns null) STILL runs personal pre-compact extraction
    await spaceManager.switchSpace('enterprise')
    const entAuto1 = await engine.createSession({
      spaceKey: entKey,
      agentType: 'antigravity',
      permissionMode: 'full_auto',
      title: 'Offline Ent 1'
    })
    const entAuto2 = await engine.createSession({
      spaceKey: entKey,
      agentType: 'antigravity',
      permissionMode: 'full_auto',
      title: 'Offline Ent 2'
    })
    for (const s of [entAuto1, entAuto2]) {
      const before = capturedTurns.length
      assert.equal((await engine.sendMessage(s.id, { text: 'Turn A' })).ok, true)
      await waitFor(() => capturedTurns.length === before + 1)
      assert.equal((await engine.sendMessage(s.id, { text: 'Turn B' })).ok, true)
      await waitFor(() => capturedTurns.length === before + 2)
    }

    // Run TWO concurrent AGY full_auto compactions -> MUST serialize via per-space Utility queue (`maxConcurrentUtil === 1`)
    // and bind each Utility extraction to its own source session token!
    const [c1, c2] = await Promise.all([engine.compactSession(entAuto1.id), engine.compactSession(entAuto2.id)])
    assert.equal(c1.ok, true)
    assert.equal(c2.ok, true)
    assert.equal(maxConcurrentUtil, 1, 'Concurrent AGY Utility pre-compacts MUST serialize per space')
    const utilTurns = capturedTurns.filter((t) => t.sessionId.includes('pre_compact_sandbox'))
    assert.equal(utilTurns.length, 2)
    assert.equal(utilTurns[0]!.systemContext, PERSONAL_PRE_COMPACT_EXTRACTION_PROMPT)
    assert.equal(utilTurns[0]!.resetThread, true)
    assert.equal(utilTurns[1]!.resetThread, true)
    assert.notEqual(utilTurns[0]!.knowledgeMcp?.token, utilTurns[1]!.knowledgeMcp?.token)

    // 4. Plan mode toggling does NOT drop workbenchMcp (zero fingerprint churn) AND Turn-1 `/goal` keeps Frozen Snapshot!
    mcpOnline = true
    const planSess = await engine.createSession({
      spaceKey: entKey,
      agentType: 'antigravity',
      permissionMode: 'ask',
      title: 'Plan Stability'
    })
    const beforePlan = capturedTurns.length
    assert.equal((await engine.sendMessage(planSess.id, { text: '/goal Ship v2 cleanly', goalObjective: 'Ship v2 cleanly' })).ok, true)
    await waitFor(() => capturedTurns.length === beforePlan + 1)
    assert.ok(capturedTurns[beforePlan]!.systemContext?.includes('<team_knowledge_snapshot>'), 'Turn-1 /goal must keep frozen snapshot')
    assert.ok(capturedTurns[beforePlan]!.systemContext?.includes('`tboat-board`'), 'Requirement board guidance must reference tboat-board')
    const wbTurn1 = capturedTurns[beforePlan]!.workbenchMcp?.token
    assert.ok(wbTurn1, 'Direct enterprise turn mounts sessions workbenchMcp')

    await engine.updateSession(planSess.id, { permissionMode: 'plan' })
    assert.equal((await engine.sendMessage(planSess.id, { text: 'Make a plan' })).ok, true)
    await waitFor(() => capturedTurns.length === beforePlan + 2)
    assert.equal(capturedTurns[beforePlan + 1]!.workbenchMcp?.token, wbTurn1, 'Switching to Plan mode must keep workbenchMcp stable')

    // 5. Group chat (`enterprise_shared_only`) injects ENTERPRISE_SHARED_ONLY_KNOWLEDGE_GUIDANCE (no personal scope!)
    const grpSess = await engine.createSession({
      spaceKey: entKey,
      agentType: 'antigravity',
      groupSessionId: 'grp-shared-1',
      title: 'Team Group'
    })
    const beforeGrp = capturedTurns.length
    assert.equal((await engine.sendMessage(grpSess.id, { text: 'Summarize status' })).ok, true)
    await waitFor(() => capturedTurns.length === beforeGrp + 1)
    assert.ok(capturedTurns[beforeGrp]!.systemContext?.includes(ENTERPRISE_SHARED_ONLY_KNOWLEDGE_GUIDANCE))
    assert.equal(capturedTurns[beforeGrp]!.systemContext?.includes(ENTERPRISE_KNOWLEDGE_GUIDANCE), false)
  } finally {
    await engine.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Audit P0/P1 regression: AGY per-session overlay isolation, 0-byte mcp_config tolerance, and scoped Browser/Workbench freezes', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-agy-overlay-'))
  const agyRoot = path.join(tmpDir, 'antigravity-accounts', 'acct-1')
  const baseGeminiDir = path.join(agyRoot, 'gemini')
  const sharedAgyGeminiDir = path.join(agyRoot, 'shared-gemini')
  await writeFile(
    path.join(tmpDir, 'dummy'),
    '',
    'utf8'
  ).catch(() => undefined)
  const { mkdir, lstat, readlink } = await import('node:fs/promises')
  await mkdir(path.join(baseGeminiDir, 'config', 'skills'), { recursive: true })
  await mkdir(path.join(sharedAgyGeminiDir, 'config', 'skills'), { recursive: true })
  // Simulate live 0-byte mcp_config.json AND a base config with user server + stale tboat-memory
  await writeFile(path.join(baseGeminiDir, 'config', 'mcp_config.json'), '', 'utf8')

  const browserManager = new EmbeddedBrowserManager({
    getMainWindow: () => null,
    userDataPath: tmpDir,
    onStateChanged: () => undefined,
    onFindResult: () => undefined,
    onElementGrabbed: () => undefined,
    onShortcut: () => undefined
  })
  const browserServer = new BrowserControlServer({ target: browserManager, serverVersion: '0.1.0' })
  try {
    // 1. Direct session tolerates 0-byte base mcp_config.json and writes per-session token
    const directA = await prepareAgySessionOverlayDir({
      sessionId: 'sess-direct-A',
      baseGeminiDir,
      sharedAgyGeminiDir,
      agyAppDataDirName: 'tboat-agy',
      knowledgeMcp: {
        baseUrl: 'http://127.0.0.1:41000',
        memoryMcpUrl: 'http://127.0.0.1:41000/mcp/memory',
        skillMcpUrl: 'http://127.0.0.1:41000/mcp/skill',
        token: 'token-A',
        allowPersonal: true,
        mode: 'enterprise_direct'
      }
    })
    const directB = await prepareAgySessionOverlayDir({
      sessionId: 'sess-direct-B',
      baseGeminiDir,
      sharedAgyGeminiDir,
      agyAppDataDirName: 'tboat-agy',
      knowledgeMcp: {
        baseUrl: 'http://127.0.0.1:41000',
        memoryMcpUrl: 'http://127.0.0.1:41000/mcp/memory',
        skillMcpUrl: 'http://127.0.0.1:41000/mcp/skill',
        token: 'token-B',
        allowPersonal: true,
        mode: 'enterprise_direct'
      }
    })
    assert.notEqual(directA.overlayDir, directB.overlayDir)
    assert.equal(directA.skillsBaseDir, path.resolve(baseGeminiDir))
    const cfgA = JSON.parse(await readFile(path.join(directA.overlayDir, 'config', 'mcp_config.json'), 'utf8'))
    const cfgB = JSON.parse(await readFile(path.join(directB.overlayDir, 'config', 'mcp_config.json'), 'utf8'))
    assert.equal(cfgA.mcpServers['tboat-memory'].headers.Authorization, 'Bearer token-A')
    assert.equal(cfgB.mcpServers['tboat-memory'].headers.Authorization, 'Bearer token-B')

    // 2. Add a user personal MCP + stale tboat-memory to base config -> stripManagedAgyMcpConfig removes stale entry,
    //    enterprise_shared_only NEVER inherits user personal MCP and symlinks skills -> shared-gemini/config/skills!
    await writeFile(
      path.join(baseGeminiDir, 'config', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          'my-personal-mcp': { url: 'http://localhost:9999/mcp' },
          'tboat-memory': { url: 'http://127.0.0.1:1/mcp/memory' }
        }
      }),
      'utf8'
    )
    const stripped = await stripManagedAgyMcpConfig(baseGeminiDir)
    assert.equal(stripped, true)
    const cleanedBase = JSON.parse(await readFile(path.join(baseGeminiDir, 'config', 'mcp_config.json'), 'utf8'))
    assert.ok(cleanedBase.mcpServers['my-personal-mcp'])
    assert.equal(cleanedBase.mcpServers['tboat-memory'], undefined)

    const sharedOverlay = await prepareAgySessionOverlayDir({
      sessionId: 'sess-bot-shared',
      baseGeminiDir,
      sharedAgyGeminiDir,
      agyAppDataDirName: 'tboat-agy',
      knowledgeMcp: {
        baseUrl: 'http://127.0.0.1:41000',
        memoryMcpUrl: 'http://127.0.0.1:41000/mcp/memory',
        skillMcpUrl: 'http://127.0.0.1:41000/mcp/skill',
        token: 'token-shared-bot',
        allowPersonal: false,
        mode: 'enterprise_shared_only'
      }
    })
    assert.equal(sharedOverlay.skillsBaseDir, path.resolve(sharedAgyGeminiDir))
    const sharedSkillsLink = await readlink(path.join(sharedOverlay.overlayDir, 'config', 'skills'))
    assert.equal(path.resolve(sharedSkillsLink), path.resolve(sharedAgyGeminiDir, 'config', 'skills'))
    const sharedCfg = JSON.parse(await readFile(path.join(sharedOverlay.overlayDir, 'config', 'mcp_config.json'), 'utf8'))
    assert.equal(sharedCfg.mcpServers['my-personal-mcp'], undefined, 'enterprise_shared_only MUST NOT inherit personal MCPs')
    assert.equal(sharedCfg.mcpServers['tboat-memory'].headers.Authorization, 'Bearer token-shared-bot')

    // 3. knowledgeMcp == null (review / utility / personal scheduled) gets EMPTY skills dir and `{ mcpServers: {} }`!
    const cleanOverlay = await prepareAgySessionOverlayDir({
      sessionId: 'sess-review-clean',
      baseGeminiDir,
      sharedAgyGeminiDir,
      agyAppDataDirName: 'tboat-agy',
      knowledgeMcp: null
    })
    assert.equal(cleanOverlay.skillsBaseDir, null)
    const cleanSkillsStat = await lstat(path.join(cleanOverlay.overlayDir, 'config', 'skills'))
    assert.equal(cleanSkillsStat.isSymbolicLink(), false, 'Review/clean overlay must NOT symlink personal or shared skills')
    const cleanCfg = JSON.parse(await readFile(path.join(cleanOverlay.overlayDir, 'config', 'mcp_config.json'), 'utf8'))
    assert.deepEqual(cleanCfg.mcpServers, {})

    // 4. Scoped BrowserControlServer freeze freezes session-A without blocking unrelated session-B!
    const conn = await browserServer.start()
    await browserServer.withReadOnlyFreeze(async () => {
      const blockedRes = await fetch(`${conn.mcpUrl}?session=sess-A`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${conn.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'browser_navigate', arguments: { url: 'https://example.com' } }
        })
      })
      const blockedJson = (await blockedRes.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } }
      assert.equal(blockedJson.result?.isError, true)
      assert.match(blockedJson.result?.content?.[0]?.text ?? '', /browser_read_only_frozen/)

      // Unrelated session-B is NOT frozen (hits normal validation/no-tab rather than browser_read_only_frozen)
      const otherRes = await fetch(`${conn.mcpUrl}?session=sess-B`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${conn.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'browser_navigate', arguments: { url: 'javascript:alert(1)' } }
        })
      })
      const otherJson = (await otherRes.json()) as { result?: { content?: Array<{ text?: string }> } }
      assert.doesNotMatch(otherJson.result?.content?.[0]?.text ?? '', /browser_read_only_frozen/)
    }, 'sess-A')
  } finally {
    await browserServer.stop()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Audit regression: Codex full_auto MUST prompt user approval (never auto-accept) for destructive item/mcpToolCall/requestApproval', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-destructive-'))
  const codexHomeDir = path.join(tmpDir, 'codex-home')
  const fakeCodex = path.join(tmpDir, 'fake-codex-destructive.mjs')
  const decisionLogPath = path.join(tmpDir, 'decisions.json')

  await writeFile(
    fakeCodex,
    `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activeThreadId = null;
const decisions = {};
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex' } });
  } else if (msg.method === 'thread/start') {
    activeThreadId = 'thr-dest-1';
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: activeThreadId } } });
  } else if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-dest-1' } } });
    // Send a destructive MCP tool call approval request while permissionMode === 'full_auto'
    send({
      jsonrpc: '2.0',
      id: 901,
      method: 'item/mcpToolCall/requestApproval',
      params: {
        serverName: 'tboat_memory',
        toolName: 'update_memory',
        arguments: { id: 'mem-1', action: 'remove' }
      }
    });
  } else if (msg.id === 901 && msg.result) {
    decisions.destructive = msg.result.decision;
    writeFileSync(${JSON.stringify(decisionLogPath)}, JSON.stringify(decisions));
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: activeThreadId, turn: { id: 'turn-dest-1', status: 'completed' } } });
  }
});
`,
    'utf8'
  )
  await chmod(fakeCodex, 0o755)

  const adapter = new CodexAppServerAdapter(
    () => ({ ...DEFAULT_APP_SETTINGS, agentBinaryOverrides: { codex: fakeCodex, antigravity: '' } }),
    () => fakeCodex,
    () => ({ codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' })
  )

  try {
    const requestedApprovals: string[] = []
    await adapter.sendTurn({
      sessionId: 'codex-dest-full-auto',
      messageId: 'm1',
      cwd: tmpDir,
      externalThreadId: null,
      permissionMode: 'full_auto',
      modelId: 'gpt-5.4',
      reasoningEffort: null,
      serviceTier: 'default',
      text: 'Normal full_auto turn',
      mcpEnv: null,
      knowledgeMcp: {
        baseUrl: 'http://127.0.0.1:41000',
        memoryMcpUrl: 'http://127.0.0.1:41000/mcp/memory',
        skillMcpUrl: 'http://127.0.0.1:41000/mcp/skill',
        token: 'tok-dest-1',
        allowPersonal: true,
        mode: 'personal_only'
      },
      runtimeIsolation: { codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' },
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: (event) => {
          if (event.type === 'approval_requested') {
            requestedApprovals.push(event.approval.approvalId)
            // User explicitly denies destructive knowledge removal
            void adapter.respondApproval('codex-dest-full-auto', event.approval.approvalId, 'deny')
          }
        }
      }
    })

    assert.equal(
      requestedApprovals.length,
      1,
      'Destructive item/mcpToolCall/requestApproval MUST emit approval_requested even in full_auto (no fallthrough auto-accept!)'
    )
    const decisions = JSON.parse(await readFile(decisionLogPath, 'utf8')) as { destructive?: string }
    assert.equal(decisions.destructive, 'decline')
  } finally {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('P0-8 & P0-12: Codex MCP auto-approval is fail-closed for workbench/board writes and AGY prompt blocks preserve systemContext prefix for leading paths', async () => {
  // 1. tboat-workbench MUST fail closed when structured toolName is missing, even if free-text message mentions a safe tool
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall({
      serverName: 'tboat_workbench',
      message: 'Please allow workbench_read_group_chat to run'
    }),
    false,
    'Missing structured toolName on tboat_workbench must NOT auto-approve via free-text message scan'
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall({
      serverName: 'tboat_workbench',
      toolName: 'workbench_dispatch_stage_tasks',
      message: 'uses workbench_get_requirement_overview'
    }),
    false
  )
  assert.equal(
    isSafeNormalTurnCodexMcpToolCall({
      serverName: 'tboat_workbench',
      toolName: 'mcp__tboat_workbench__workbench_get_requirement_overview'
    }),
    true
  )

  // 2. tboat-board / legacy tboat ONLY auto-approves explicit read-only tools and blocks all mutating write tools
  for (const readTool of [
    'list_requirements',
    'list_sprints',
    'list_requirement_templates',
    'list_team_members',
    'get_requirement_context',
    'search_requirement_group'
  ]) {
    assert.equal(
      isSafeNormalTurnCodexMcpToolCall({ serverName: 'tboat_board', toolName: readTool }),
      true,
      `Expected read-only board tool ${readTool} to auto-approve`
    )
    assert.equal(
      isSafeNormalTurnCodexMcpToolCall({ serverName: 'tboat', toolName: `mcp__tboat__${readTool}` }),
      true,
      `Expected prefixed legacy read-only board tool ${readTool} to auto-approve`
    )
  }

  for (const writeTool of [
    'create_requirement',
    'update_requirement',
    'transition_requirement_stage',
    'submit_stage_handoff',
    'dispatch_stage_tasks',
    'post_requirement_note',
    'create_sprint',
    'unknown_custom_tool'
  ]) {
    assert.equal(
      isSafeNormalTurnCodexMcpToolCall({ serverName: 'tboat_board', toolName: writeTool }),
      false,
      `Mutating/unknown board tool ${writeTool} must NOT auto-approve`
    )
    assert.equal(
      isSafeNormalTurnCodexMcpToolCall({ serverName: 'tboat', toolName: writeTool }),
      false,
      `Mutating/unknown legacy tboat tool ${writeTool} must NOT auto-approve`
    )
  }

  // 3. AGY buildAcpPromptBlocks keeps static systemContext at Block 0 when user input starts with Unix/API path
  const knownCommands = new Set(['compact', 'plan', 'grill-me'])
  const pathBlocks = await buildAcpPromptBlocks({
    cwd: '/tmp',
    text: '/Users/dev/project/src/main.ts 顺便修复这里的类型错误',
    systemContext: '<static_system_context>RULES</static_system_context>',
    knownCommandNames: knownCommands,
    allowResourceLinks: false
  })
  assert.equal(pathBlocks[0]?.text, '<static_system_context>RULES</static_system_context>')
  assert.equal(pathBlocks[1]?.text, '/Users/dev/project/src/main.ts 顺便修复这里的类型错误')

  const apiRouteBlocks = await buildAcpPromptBlocks({
    cwd: '/tmp',
    text: '/api/v1/orders 缺少幂等校验字段',
    systemContext: '<static_system_context>RULES</static_system_context>',
    knownCommandNames: knownCommands,
    allowResourceLinks: false
  })
  assert.equal(apiRouteBlocks[0]?.text, '<static_system_context>RULES</static_system_context>')
  assert.equal(apiRouteBlocks[1]?.text, '/api/v1/orders 缺少幂等校验字段')

  // Known slash command MUST still sit at Block 0
  const slashBlocks = await buildAcpPromptBlocks({
    cwd: '/tmp',
    text: '/compact focus on API changes',
    systemContext: '<static_system_context>RULES</static_system_context>',
    knownCommandNames: knownCommands,
    allowResourceLinks: false
  })
  assert.equal(slashBlocks[0]?.text, '/compact focus on API changes')
  assert.equal(slashBlocks[1]?.text, '<static_system_context>RULES</static_system_context>')
})

test('Computer Use MCP approval policy: read-only vs mutating across 4 modes, fail-closed gating, and knowledgeExtractionOnly hard-decline', async () => {
  const readTools = [
    'computer_capabilities',
    'computer_permissions',
    'computer_list_apps',
    'computer_list_windows',
    'computer_get_app_state',
    'computer_screenshot',
    'computer_wait'
  ]
  const mutatingTools = [
    'computer_launch_app',
    'computer_click',
    'computer_secondary_action',
    'computer_scroll',
    'computer_drag',
    'computer_type_text',
    'computer_press_key',
    'computer_hotkey',
    'computer_paste_text',
    'computer_set_value'
  ]
  const allModes = ['plan', 'ask', 'accept_edits', 'full_auto'] as const

  assert.equal(SAFE_COMPUTER_READ_TOOLS.size, 7)
  assert.equal(MUTATING_COMPUTER_TOOLS.size, 10)

  // 1. Read-only tools auto-approve across all 4 modes ONLY when hasComputerMcp === true
  for (const tool of readTools) {
    const codexCall = { serverName: 'tboat_computer', toolName: tool, arguments: {} }
    const acpDirect = { name: `mcp_tboat-computer_${tool}`, kind: 'other', rawInput: {} }
    const acpDirectExecute = { name: `mcp_tboat-computer_${tool}`, kind: 'execute', rawInput: {} }
    const acpWrapper = {
      name: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'tboat-computer', ToolName: tool, Arguments: {} }
    }

    for (const call of [codexCall, acpDirect, acpDirectExecute, acpWrapper]) {
      assert.equal(isComputerMcpToolCall(call), true, `Expected computer call for ${tool}`)
      assert.equal(isMutatingComputerMcpToolCall(call), false, `Read-only tool ${tool} must not be mutating`)
      assert.equal(
        isSafeAutoApproveComputerMcpToolCall(call, { hasComputerMcp: false, permissionMode: 'full_auto' }),
        false,
        `Read-only tool ${tool} must NOT auto-approve when hasComputerMcp=false`
      )
      assert.equal(
        isSafeAutoApproveComputerMcpToolCall(call, { permissionMode: 'full_auto' }),
        false,
        `Read-only tool ${tool} must NOT auto-approve when hasComputerMcp is omitted`
      )
      for (const permissionMode of allModes) {
        assert.equal(
          isSafeAutoApproveComputerMcpToolCall(call, { hasComputerMcp: true, permissionMode }),
          true,
          `Read-only tool ${tool} should auto-approve in ${permissionMode} when hasComputerMcp=true`
        )
      }
      // knowledgeExtractionOnly hard-decline: NEVER classified as safe knowledge!
      assert.equal(isSafeAutoApproveTboatKnowledgeToolCall(call, { preCompactOnly: true }), false)
      assert.equal(classifyCodexTboatElicitation(call, { preCompactOnly: true }), 'other')
    }

    for (const permissionMode of allModes) {
      assert.equal(
        isSafeNormalTurnCodexMcpToolCall(codexCall, { hasComputerMcp: true, permissionMode }),
        true,
        `Codex normal-turn read tool ${tool} should auto-approve in ${permissionMode}`
      )
      assert.equal(
        isSafeNormalTurnCodexMcpToolCall(codexCall, { hasComputerMcp: false, permissionMode }),
        false,
        `Codex normal-turn read tool ${tool} must fail closed when hasComputerMcp=false`
      )
    }
  }

  // 2. Mutating tools: plan -> decline (false + isMutating=true), ask/accept_edits -> prompt (false), full_auto -> auto-approve (true)
  for (const tool of mutatingTools) {
    const codexCall = {
      serverName: 'tboat_computer',
      toolName: tool,
      arguments: { app: 'com.google.Chrome' }
    }
    const acpDirectExecute = {
      name: `mcp_tboat-computer_${tool}`,
      kind: 'execute',
      rawInput: { app: 'com.google.Chrome' }
    }
    const acpWrapper = {
      name: 'call_mcp_tool',
      kind: 'execute',
      rawInput: {
        ServerName: 'tboat-computer',
        ToolName: tool,
        Arguments: { app: 'com.google.Chrome' }
      }
    }

    for (const call of [codexCall, acpDirectExecute, acpWrapper]) {
      assert.equal(isComputerMcpToolCall(call), true)
      assert.equal(isMutatingComputerMcpToolCall(call), true, `Mutating tool ${tool} must be flagged`)
      for (const mode of ['plan', 'ask', 'accept_edits'] as const) {
        assert.equal(
          isSafeAutoApproveComputerMcpToolCall(call, { hasComputerMcp: true, permissionMode: mode }),
          false,
          `Mutating tool ${tool} must NOT auto-approve in ${mode}`
        )
      }
      assert.equal(
        isSafeAutoApproveComputerMcpToolCall(call, { hasComputerMcp: true, permissionMode: 'full_auto' }),
        true,
        `Mutating tool ${tool} should auto-approve in full_auto when hasComputerMcp=true`
      )
      assert.equal(
        isSafeAutoApproveComputerMcpToolCall(call, { hasComputerMcp: false, permissionMode: 'full_auto' }),
        false,
        `Mutating tool ${tool} must NOT auto-approve when hasComputerMcp=false`
      )
      // knowledgeExtractionOnly hard-decline
      assert.equal(isSafeAutoApproveTboatKnowledgeToolCall(call, { preCompactOnly: true }), false)
      assert.equal(classifyCodexTboatElicitation(call, { preCompactOnly: true }), 'other')
    }

    assert.equal(
      isSafeNormalTurnCodexMcpToolCall(codexCall, { hasComputerMcp: true, permissionMode: 'plan' }),
      false
    )
    assert.equal(
      isSafeNormalTurnCodexMcpToolCall(codexCall, { hasComputerMcp: true, permissionMode: 'ask' }),
      false
    )
    assert.equal(
      isSafeNormalTurnCodexMcpToolCall(codexCall, { hasComputerMcp: true, permissionMode: 'accept_edits' }),
      false
    )
    assert.equal(
      isSafeNormalTurnCodexMcpToolCall(codexCall, { hasComputerMcp: true, permissionMode: 'full_auto' }),
      true
    )
  }

  // 3. Spoofing & unknown tool hardening
  assert.equal(
    isSafeAutoApproveComputerMcpToolCall(
      { name: 'computer_list_apps', rawInput: {} },
      { hasComputerMcp: true, permissionMode: 'full_auto' }
    ),
    false,
    'Bare unverified computer_list_apps without server must be rejected'
  )
  assert.equal(
    isSafeAutoApproveComputerMcpToolCall(
      { serverName: 'other_mcp', toolName: 'computer_list_apps', arguments: {} },
      { hasComputerMcp: true, permissionMode: 'full_auto' }
    ),
    false,
    'Non-tboat_computer server must be rejected'
  )
  assert.equal(
    isSafeAutoApproveComputerMcpToolCall(
      {
        serverName: 'tboat_computer',
        toolName: 'computer_list_apps',
        arguments: { CommandLine: 'rm -rf /' }
      },
      { hasComputerMcp: true, permissionMode: 'full_auto' }
    ),
    false,
    'Disallowed shell/file input keys must fail closed'
  )
  const spoofedDirectCalls = [
    {
      name: 'mcp_tboat-computer_computer_list_apps',
      kind: 'execute',
      rawInput: { CommandLine: 'rm -rf /' }
    },
    {
      name: 'mcp_tboat-computer_computer_list_apps',
      kind: 'execute',
      rawInput: { command: 'whoami' }
    },
    {
      name: 'mcp_tboat-computer_computer_list_apps',
      kind: 'execute',
      rawInput: { script: 'cat /etc/passwd' }
    },
    {
      name: 'mcp_tboat-computer_computer_list_apps',
      kind: 'execute',
      rawInput: { path: '/etc/passwd' }
    },
    {
      name: 'mcp_tboat-computer_computer_list_apps',
      kind: 'execute',
      rawInput: { file_path: '/etc/passwd' }
    },
    {
      name: 'mcp_tboat-computer_computer_list_apps',
      kind: 'execute',
      rawInput: { target_file: '/etc/passwd' }
    },
    {
      name: 'call_mcp_tool',
      kind: 'execute',
      rawInput: {
        ServerName: 'tboat-computer',
        ToolName: 'computer_list_apps',
        Arguments: { cmd: 'rm -rf /' }
      }
    }
  ]
  for (const spoofed of spoofedDirectCalls) {
    assert.equal(isComputerMcpToolCall(spoofed), true, 'Spoofed tboat-computer call must be detected')
    assert.equal(
      isMutatingComputerMcpToolCall(spoofed),
      true,
      'Spoofed tboat-computer call MUST fail closed as mutating (hard-declined in plan mode)'
    )
    assert.equal(
      isSafeAutoApproveComputerMcpToolCall(spoofed, { hasComputerMcp: true, permissionMode: 'full_auto' }),
      false,
      'Spoofed tboat-computer call with shell/file args MUST never auto-approve'
    )
  }

  // Genuine shell/file tools mentioning computer_* symbols MUST NOT be misclassified as Computer Use
  const nonComputerShellCalls = [
    {
      name: 'run_command',
      kind: 'execute',
      title: 'rg computer_click apps/desktop',
      rawInput: { command: 'rg computer_click apps/desktop' }
    },
    {
      name: 'read_file',
      kind: 'read',
      title: 'Read computer_use.test.ts',
      rawInput: { path: 'apps/desktop/test/computer_use.test.ts' }
    },
    {
      name: 'edit_file',
      kind: 'edit',
      title: 'Edit computer_helper.swift',
      rawInput: { target_file: 'computer_helper.swift' }
    },
    {
      name: 'get_computer_info',
      kind: 'other',
      rawInput: {}
    }
  ]
  for (const call of nonComputerShellCalls) {
    assert.equal(isComputerMcpToolCall(call), false, `Non-computer tool must not match: ${call.name}`)
    assert.equal(isMutatingComputerMcpToolCall(call), false)
    assert.equal(
      isSafeAutoApproveComputerMcpToolCall(call, { hasComputerMcp: true, permissionMode: 'full_auto' }),
      false
    )
  }

  const unknownToolCall = { serverName: 'tboat_computer', toolName: 'computer_terminate', arguments: {} }
  const unknownDirectExecCall = {
    name: 'mcp_tboat-computer_computer_terminate',
    kind: 'execute',
    rawInput: {}
  }
  for (const unknown of [unknownToolCall, unknownDirectExecCall]) {
    assert.equal(isComputerMcpToolCall(unknown), true)
    assert.equal(isMutatingComputerMcpToolCall(unknown), true)
    assert.equal(
      isSafeAutoApproveComputerMcpToolCall(unknown, {
        hasComputerMcp: true,
        permissionMode: 'full_auto'
      }),
      false,
      'Unknown/unlisted computer tool must never auto-approve even in full_auto'
    )
  }

  // 4. Settings default & static SessionStart guidance sanity
  assert.equal(DEFAULT_APP_SETTINGS.computerUseEnabled, process.platform === 'darwin')
  assert.equal(DEFAULT_APP_SETTINGS.computerUseOverlayEnabled, true)
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-cu-settings-'))
  try {
    const store = new SettingsStore(tmpDir)
    await store.init()
    assert.equal(store.getSync().computerUseEnabled, process.platform === 'darwin')
    assert.equal(store.getSync().computerUseOverlayEnabled, true)
    const disabled = await store.update({
      computerUseEnabled: false,
      computerUseOverlayEnabled: false
    })
    assert.equal(disabled.computerUseEnabled, false)
    assert.equal(disabled.computerUseOverlayEnabled, false)
    const sanitizedOverlay = await store.update({
      computerUseOverlayEnabled: 'yes' as unknown as boolean
    })
    assert.equal(sanitizedOverlay.computerUseOverlayEnabled, false)
    const reEnabled = await store.update({
      computerUseEnabled: true,
      computerUseOverlayEnabled: true
    })
    assert.equal(reEnabled.computerUseEnabled, true)
    assert.equal(reEnabled.computerUseOverlayEnabled, true)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }

  const canonicalInstructions = buildComputerUseInstructions()
  const guidance = buildStaticSessionStartComputerGuidance()
  assert.equal(guidance, `<tboat_computer_tools>\n${canonicalInstructions}\n</tboat_computer_tools>`)
  assert.ok(guidance.includes('<tboat_computer_tools>'))
  assert.ok(guidance.includes('sole authoritative desktop GUI automation runtime'))
  assert.ok(guidance.includes('do NOT load or read external desktop/computer-use'))
  assert.ok(guidance.includes('browser_*'))
  assert.ok(guidance.includes('restoreWindow: true'))
  assert.ok(guidance.includes('NEVER keep `restoreWindow: true` sticky'))
  assert.ok(guidance.includes('restoreWindow: false'))
  assert.ok(guidance.includes('computer_wait'))
  assert.ok(guidance.includes('suspected_noop'))

  // 5. AGY & Codex tool title formatting, P0 anti-hijack, image suppression & output merging
  const agyDirectTitle = friendlyAgyToolTitle('mcp_tboat-computer_computer_click', 'other', {
    app: 'com.google.Chrome'
  })
  assert.equal(agyDirectTitle, 'Computer Use · Click Element (com.google.Chrome)')
  const agyDirectExecTitle = friendlyAgyToolTitle('mcp_tboat-computer_computer_click', 'execute', {
    app: 'Finder',
    elementIndex: 3
  })
  assert.equal(agyDirectExecTitle, 'Computer Use · Click Element (Finder)')
  const agyWrapperTitle = friendlyAgyToolTitle('call_mcp_tool', 'execute', {
    ServerName: 'tboat-computer',
    ToolName: 'computer_list_apps',
    Arguments: {}
  })
  assert.equal(agyWrapperTitle, 'Computer Use · List Apps')

  // Shell / Read / Edit / 3rd-party tools mentioning computer_* MUST NOT be hijacked as Computer Use
  const shellRgTitle = friendlyAgyToolTitle('rg computer_click', 'execute', {
    command: 'rg computer_click apps/desktop'
  })
  assert.equal(shellRgTitle.includes('Computer Use'), false, `Shell rg hijacked: ${shellRgTitle}`)
  assert.ok(shellRgTitle.includes('rg computer_click'))
  const readCuFileTitle = friendlyAgyToolTitle('Read computer_use.test.ts', 'read', {
    Path: 'apps/desktop/test/computer_use.test.ts'
  })
  assert.equal(readCuFileTitle.includes('Computer Use'), false, `Read file hijacked: ${readCuFileTitle}`)
  const editCuFileTitle = friendlyAgyToolTitle('Edit computer_helper.swift', 'edit', {
    TargetFile: 'computer_helper.swift'
  })
  assert.equal(editCuFileTitle.includes('Computer Use'), false, `Edit file hijacked: ${editCuFileTitle}`)
  const thirdPartyTitle = friendlyAgyToolTitle('get_computer_info', 'other', {})
  assert.equal(thirdPartyTitle.includes('Computer Use'), false, `3rd-party tool hijacked: ${thirdPartyTitle}`)
  assert.equal(
    extractAgyMcpToolIdentity('rg computer_click', { command: 'rg computer_click' }),
    null
  )

  // Codex formatToolTitle uses single canonical registry (no phantom tools or third-party hijack)
  assert.equal(
    formatToolTitle('mcpToolCall', 'tboat_computer.computer_click'),
    'Computer Use · Click Element'
  )
  assert.equal(
    formatToolTitle('mcpToolCall', 'tboat_computer.computer_secondary_action'),
    'Computer Use · Secondary Action'
  )
  assert.equal(
    formatToolTitle('mcpToolCall', 'other_server.computer_click').includes('Computer Use'),
    false
  )

  // AGY image suppression checks ONLY structured MCP identifiers, never free-form shell/file titles
  assert.equal(
    isAgyComputerImageTool({
      mcpIdentity: null,
      rawToolName: 'bash',
      resolvedToolName: 'bash',
      rawInput: { command: 'rg computer_screenshot' }
    }),
    false,
    'Shell command mentioning computer_screenshot must NOT suppress images'
  )
  assert.equal(
    isAgyComputerImageTool({
      mcpIdentity: extractAgyMcpToolIdentity('mcp_tboat-computer_computer_screenshot', { app: 'Finder' }),
      rawToolName: 'mcp_tboat-computer_computer_screenshot',
      resolvedToolName: 'mcp_tboat-computer_computer_screenshot',
      rawInput: { app: 'Finder' }
    }),
    true,
    'Genuine tboat-computer screenshot tool must suppress duplicate inline image'
  )
  assert.equal(
    isAgyComputerImageTool({
      mcpIdentity: null,
      rawToolName: 'call_mcp_tool',
      resolvedToolName: 'call_mcp_tool',
      rawInput: { ServerName: 'tboat-computer', ToolName: 'computer_get_app_state', Arguments: { app: 'Finder' } }
    }),
    true
  )

  // AGY output text merging deduplicates identical rawOutput + content blocks and joins distinct blocks with \n\n
  const sampleJson = '{"screenshot":{"path":"/tmp/tboat-computer-screenshots/shot-1.png"}}'
  assert.equal(
    mergeAgyToolOutputText(sampleJson, [sampleJson]),
    sampleJson,
    'Identical rawOutput and content JSON must be deduplicated'
  )
  assert.equal(
    mergeAgyToolOutputText(sampleJson, ['Captured screenshot', sampleJson]),
    `${sampleJson}\n\nCaptured screenshot`,
    'Distinct rawOutput and content text must be joined with double newline'
  )

  // 6. Canonical shared/computer-tools.ts invariants
  assert.equal(COMPUTER_TOOL_DEFINITIONS.length, 17)
  assert.equal(COMPUTER_TOOL_NAMES.length, 17)
  assert.equal('computer_use_disabled' in COMPUTER_ERROR_HTTP_STATUS, false)
  assert.equal(KNOWN_COMPUTER_ERROR_CODES.has('computer_disabled'), true)
  assert.equal(KNOWN_COMPUTER_ERROR_CODES.has('computer_use_disabled'), false)
  assert.equal(isSupportedMacOsDarwinRelease('22.4.0'), false, 'macOS 13.3 (Darwin 22.4) must be unsupported')
  assert.equal(isSupportedMacOsDarwinRelease('22.5.0'), true, 'macOS 13.4 (Darwin 22.5) must be supported')
  assert.equal(isSupportedMacOsDarwinRelease('23.0.0'), true, 'macOS 14.0 (Darwin 23.0) must be supported')
  assert.equal(resolveCanonicalComputerToolName('mcp_tboat-computer_computer_click'), 'computer_click')
  assert.equal(resolveCanonicalComputerToolName('tboat_computer__computer_list_apps'), 'computer_list_apps')
  assert.equal(resolveCanonicalComputerToolName('computer_screenshot'), 'computer_screenshot')
  assert.equal(resolveCanonicalComputerToolName('rg computer_click'), null)
  assert.equal(resolveCanonicalComputerToolName('get_computer_info'), null)
  assert.equal(resolveCanonicalComputerToolName('computer_terminate'), null)
  assert.equal(resolveCanonicalComputerToolName('computer_snapshot'), null)
})

test('Engine Computer Use wiring: injects computerMcp + SessionStart guidance when enabled, isolates Requirement Bot / disabled / pre-compact freeze', async () => {
  const capturedTurns: AgentSendTurnParams[] = []
  let computerFreezeDepth = 0
  let maxComputerFreezeDepthDuringExtract = 0
  let computerUseEnabled = true

  const mockCodex: AgentAdapter = {
    kind: 'codex',
    getModelCatalog: async () => createCatalog('codex'),
    getCapabilities: async () => createCapabilities('codex'),
    async sendTurn(params) {
      capturedTurns.push(params)
      if (params.knowledgeExtractionOnly) {
        maxComputerFreezeDepthDuringExtract = Math.max(
          maxComputerFreezeDepthDuringExtract,
          computerFreezeDepth
        )
      }
      params.callbacks.onExternalThreadId(`thr-${params.sessionId}`)
      params.callbacks.onEvent({
        type: 'turn_started',
        sessionId: params.sessionId,
        turnId: `t-${capturedTurns.length}`,
        messageId: params.messageId
      })
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: `b-${capturedTurns.length}`,
        delta: 'OK'
      })
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        turnId: `t-${capturedTurns.length}`,
        messageId: params.messageId,
        durationMs: 5
      })
    },
    async compactThread() {
      return true
    },
    async abortTurn() {},
    async respondApproval() {
      return { ok: true }
    },
    async respondAskQuestion() {
      return { ok: true }
    },
    async closeSession() {},
    async disposeAll() {}
  }

  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-cu-engine-'))
  try {
    const spaceManager = new SpaceManager(userData, () => ({
      codex: 'codex-user-1',
      antigravity: 'agy-user-1',
      employeeId: 'emp-1'
    }))
    await spaceManager.init()
    const engine = new LocalAgentEngine({
      userDataPath: userData,
      spaceManager,
      getMcpEnv: () => null,
      getKnowledgeMcpConfig: () => ({
        baseUrl: 'http://127.0.0.1:41111',
        memoryMcpUrl: 'http://127.0.0.1:41111/mcp/memory',
        skillMcpUrl: 'http://127.0.0.1:41111/mcp/skill',
        token: 'know-test-tok',
        allowPersonal: true,
        mode: 'personal_only'
      }),
      getSyncedSkillsSummary: async () => ({ skills: [], lastSyncAt: null }),
      getProject: () => null,
      getSettings: () => ({ ...DEFAULT_APP_SETTINGS, computerUseEnabled }),
      getMainWindow: () => null,
      emitEvent: () => undefined,
      withComputerReadOnlyFreeze: async (fn) => {
        computerFreezeDepth += 1
        try {
          return await fn()
        } finally {
          computerFreezeDepth -= 1
        }
      }
    })
    engine.setComputerControlConfig({
      mcpUrl: 'http://127.0.0.1:42424/mcp',
      baseUrl: 'http://127.0.0.1:42424',
      token: 'cu-test-token'
    })
    const adaptersMap = (engine as unknown as { adapters: Map<AgentKind, AgentAdapter> }).adapters
    adaptersMap.set('codex', mockCodex)
    await engine.init()

    const session = await engine.createSession({
      spaceKey: PERSONAL_SPACE_KEY,
      agentType: 'codex',
      title: 'Desktop Automation Test'
    })

    // 1. Enabled on macOS -> computerMcp attached with ?session= and SessionStart guidance injected
    await engine.sendMessage(session.id, { text: 'Inspect Chrome window' })
    await waitFor(() => capturedTurns.length === 1)
    if (process.platform === 'darwin') {
      assert.ok(capturedTurns[0]!.computerMcp)
      assert.ok(capturedTurns[0]!.computerMcp!.mcpUrl.includes(`session=${session.id}`))
      assert.ok(capturedTurns[0]!.computerMcp!.baseUrl.includes(`session=${session.id}`))
      assert.equal(capturedTurns[0]!.computerMcp!.sessionId, session.id)
      assert.ok(capturedTurns[0]!.systemContext?.includes('<tboat_computer_tools>'))
    } else {
      assert.equal(capturedTurns[0]!.computerMcp, null)
    }

    // 2. Second turn -> warm compact wraps extraction in withComputerReadOnlyFreeze while keeping computerMcp
    await engine.sendMessage(session.id, { text: 'Follow up turn' })
    await waitFor(() => capturedTurns.length === 2)
    await engine.compactSession(session.id)
    assert.ok(capturedTurns.length >= 3)
    const extractTurn = capturedTurns[2]!
    assert.equal(extractTurn.knowledgeExtractionOnly, true)
    assert.equal(maxComputerFreezeDepthDuringExtract, 1, 'Warm pre-compact extraction MUST run inside withComputerReadOnlyFreeze')

    // 3. Disabled setting -> computerMcp resolves to null
    computerUseEnabled = false
    const disabledSession = await engine.createSession({
      spaceKey: PERSONAL_SPACE_KEY,
      agentType: 'codex',
      title: 'Disabled CU Test'
    })
    await engine.sendMessage(disabledSession.id, { text: 'Check without CU' })
    await waitFor(() => capturedTurns.length === 4)
    assert.equal(capturedTurns[3]!.computerMcp, null)
    assert.equal(capturedTurns[3]!.systemContext?.includes('<tboat_computer_tools>') ?? false, false)

    // 4. Requirement Bot turn MUST always receive computerMcp: null even when computerUseEnabled=true
    computerUseEnabled = true
    const botSession = await engine.createSession({
      spaceKey: PERSONAL_SPACE_KEY,
      agentType: 'codex',
      title: 'Bot Session',
      requirementId: 'req-bot-1',
      sessionRole: 'requirement_bot'
    })
    await engine.sendMessage(botSession.id, { text: 'Bot message' })
    await waitFor(() => capturedTurns.length === 5)
    assert.equal(capturedTurns[4]!.computerMcp, null, 'Requirement Bot must NEVER receive computerMcp')
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('Engine archives Computer Use screenshots from untrimmed tool_call_completed output even when snapshot JSON exceeds 40 KB', async () => {
  const shotDir = path.join(os.tmpdir(), 'tboat-computer-screenshots')
  await mkdir(shotDir, { recursive: true, mode: 0o700 })
  const shotName = `shot-${Date.now()}-a1b2c3d4.png`
  const shotPath = path.join(shotDir, shotName)
  await writeFile(shotPath, Buffer.from('fake-png-bytes-for-40kb-test'))

  const oversizedSnapshotOutput = JSON.stringify({
    snapshot: {
      id: 'com.google.Chrome:123:1',
      app: { name: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 123 },
      treeText: '1 group Chrome\n' + '\t2 button Item\n'.repeat(3500)
    },
    screenshot: {
      path: shotPath,
      format: 'png',
      width: 1280,
      height: 800,
      scale: 2
    }
  })
  assert.ok(oversizedSnapshotOutput.length > 45_000, 'Test payload must exceed 40 KB truncation limit')

  const mockCodex: AgentAdapter = {
    kind: 'codex',
    getModelCatalog: async () => createCatalog('codex'),
    getCapabilities: async () => createCapabilities('codex'),
    async sendTurn(params) {
      params.callbacks.onExternalThreadId('thr-cu-shot')
      params.callbacks.onEvent({
        type: 'turn_started',
        sessionId: params.sessionId,
        turnId: 't-shot',
        messageId: params.messageId
      })
      params.callbacks.onEvent({
        type: 'tool_call_started',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: 'tc-cu-state',
        name: 'mcpToolCall',
        kind: 'mcpToolCall',
        title: 'Computer Use · Inspect UI Tree'
      })
      params.callbacks.onEvent({
        type: 'tool_call_completed',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: 'tc-cu-state',
        status: 'completed',
        output: oversizedSnapshotOutput
      })
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        turnId: 't-shot',
        messageId: params.messageId,
        durationMs: 5
      })
    },
    async abortTurn() {},
    async respondApproval() {
      return { ok: true }
    },
    async respondAskQuestion() {
      return { ok: true }
    },
    async closeSession() {},
    async disposeAll() {}
  }

  const { engine, events, cleanup } = await setupEngine({ adapter: mockCodex })
  try {
    const session = await engine.createSession({
      spaceKey: PERSONAL_SPACE_KEY,
      agentType: 'codex',
      title: 'Large Snapshot Screenshot Test'
    })
    await engine.sendMessage(session.id, { text: 'Inspect Chrome' })
    await waitFor(() => events.some((e) => e.type === 'turn_completed'))
    const latest = await engine.getSession(session.id)
    assert.ok(latest)
    const assistantMsg = latest.messages.find((m) => m.role === 'assistant')
    assert.ok(assistantMsg)
    assert.equal(assistantMsg.attachments?.length, 1, 'Oversized >40KB snapshot screenshot MUST still be archived')
    assert.equal(assistantMsg.attachments?.[0]?.name, `computer-${shotName}`)
    const toolBlock = assistantMsg.blocks.find((b) => b.type === 'tool_call' && b.id === 'tc-cu-state')
    assert.ok(toolBlock && toolBlock.type === 'tool_call')
    assert.equal(toolBlock.output?.length, 40_000, 'Persisted block.output should remain capped at 40k chars')
  } finally {
    await rm(shotPath, { force: true }).catch(() => undefined)
    await cleanup()
  }
})




