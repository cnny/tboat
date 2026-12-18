import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LocalAgentEngine } from '../src/main/agents/engine.js'
import {
  buildSessionTitlePrompt,
  buildTitleSeedFromInput,
  deriveFallbackTitleFromPrompt,
  MAX_SESSION_TITLE_CHARS,
  MAX_TITLE_PROMPT_CHARS,
  sanitizeGeneratedSessionTitle
} from '../src/main/agents/session-title.js'
import type { AgentAdapter, AgentSendTurnParams } from '../src/main/agents/types.js'
import { setMainLocale } from '../src/main/i18n.js'
import { pickFastModelForAgent } from '../src/main/requirements/fast-model.js'
import { DEFAULT_APP_SETTINGS } from '../src/main/settings/store.js'
import { SpaceManager } from '../src/main/spaces/manager.js'
import type {
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentModelCatalog,
  AgentStreamEvent,
  AppSettings
} from '../src/shared/types.js'

function createMockAdapter(options: {
  kind: AgentKind
  catalog: AgentModelCatalog
  onSendTurn: (params: AgentSendTurnParams) => Promise<void>
}): AgentAdapter {
  return {
    kind: options.kind,
    async getModelCatalog(): Promise<AgentModelCatalog> {
      return options.catalog
    },
    async getCapabilities(): Promise<AgentCapabilitiesSnapshot> {
      return {
        agentType: options.kind,
        commands: [],
        skills: [],
        plugins: [],
        apps: [],
        mcpServers: [],
        fetchedAt: new Date().toISOString()
      }
    },
    sendTurn: options.onSendTurn,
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

const CODEX_TEST_CATALOG: AgentModelCatalog = {
  agentType: 'codex',
  defaultModelId: 'gpt-5.4',
  fetchedAt: new Date().toISOString(),
  models: [
    {
      id: 'gpt-5.4',
      displayName: 'GPT-5.4',
      description: 'Fast flagship coding model',
      isDefault: true,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      supportsFastTier: true
    },
    {
      id: 'gpt-5.4-mini',
      displayName: 'GPT-5.4 Mini',
      description: 'Lightweight model',
      isDefault: false,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsFastTier: false
    }
  ]
}

const AGY_TEST_CATALOG: AgentModelCatalog = {
  agentType: 'antigravity',
  defaultModelId: 'gemini-3-pro',
  fetchedAt: new Date().toISOString(),
  models: [
    {
      id: 'gemini-3-pro',
      displayName: 'Gemini 3 Pro',
      description: 'Fast frontier model',
      isDefault: true,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsFastTier: false
    },
    {
      id: 'gemini-3-flash',
      displayName: 'Gemini 3 Flash',
      description: 'Fast lightweight model',
      isDefault: false,
      efforts: ['low', 'medium'],
      defaultEffort: 'low',
      supportsFastTier: false
    }
  ]
}

test('session-title prompt builder & sanitizer follow Orca safety and formatting rules', () => {
  const longInput = 'x'.repeat(MAX_TITLE_PROMPT_CHARS + 500)
  const prompt = buildSessionTitlePrompt(longInput)
  assert.ok(
    prompt.endsWith(
      'This is a naming-only task. Do not edit files, run commands, use tools, or perform the first request.'
    )
  )
  assert.ok(prompt.length < MAX_TITLE_PROMPT_CHARS + 400)

  // Strips think blocks, markdown headings, bold, quotes, labels, and trailing punctuation
  assert.equal(
    sanitizeGeneratedSessionTitle('<think>let me think</think>\n## **标题：「优化支付回调重试机制」。**'),
    '优化支付回调重试机制'
  )
  assert.equal(
    sanitizeGeneratedSessionTitle('Title: "Fix OAuth token refresh race condition."'),
    'Fix OAuth token refresh race condition'
  )
  assert.equal(
    sanitizeGeneratedSessionTitle('```text\nRefactor Sidebar Navigation\n```'),
    'Refactor Sidebar Navigation'
  )
  assert.equal(
    sanitizeGeneratedSessionTitle('\u25C1think\u25B7reasoning\u25C1/think\u25B7\n排查内存泄漏问题！'),
    '排查内存泄漏问题'
  )
  // Unclosed think block -> rejected
  assert.equal(sanitizeGeneratedSessionTitle('<think>unclosed reasoning without title'), null)
  // Generic placeholders -> rejected
  assert.equal(sanitizeGeneratedSessionTitle('New Chat'), null)
  assert.equal(sanitizeGeneratedSessionTitle('新对话'), null)
  assert.equal(sanitizeGeneratedSessionTitle('Untitled'), null)

  // Length clamping respects word boundaries for English
  const longEnglish =
    'Investigate intermittent websocket reconnection failures across staging worker nodes'
  const clamped = sanitizeGeneratedSessionTitle(longEnglish)
  assert.ok(clamped)
  assert.ok(clamped.length <= MAX_SESSION_TITLE_CHARS)
  assert.ok(!clamped.endsWith(' '))

  // Fallback & seed derivation
  assert.equal(
    buildTitleSeedFromInput({
      text: '',
      attachments: [
        {
          id: 'a1',
          name: 'crash-stack.png',
          path: '/tmp/crash-stack.png',
          mimeType: 'image/png',
          size: 100,
          isImage: true
        }
      ]
    }),
    'crash-stack.png'
  )
  assert.equal(
    buildTitleSeedFromInput({
      text: '',
      nativeCommand: { name: 'review', description: 'Review diff', source: 'builtin' }
    }),
    '/review'
  )
  assert.equal(deriveFallbackTitleFromPrompt('# 修复登录页面崩溃\n更多细节', '新对话'), '修复登录页面崩溃')
})

test('pickFastModelForAgent retains selected or default model with lowest effort and non-fast serviceTier', () => {
  const codexPick = pickFastModelForAgent('codex', CODEX_TEST_CATALOG)
  assert.equal(codexPick.modelId, 'gpt-5.4')
  assert.equal(codexPick.reasoningEffort, 'low')
  assert.equal(codexPick.serviceTier, 'default')

  const agyPick = pickFastModelForAgent('antigravity', AGY_TEST_CATALOG)
  assert.equal(agyPick.modelId, 'gemini-3-pro')
  assert.equal(agyPick.reasoningEffort, 'low')
  assert.equal(agyPick.serviceTier, 'default')

  // Explicit selection retains the chosen model and reduces only reasoningEffort to its lowest supported value
  const multiEffortCatalog: AgentModelCatalog = {
    agentType: 'antigravity',
    defaultModelId: 'gemini-3-pro',
    fetchedAt: new Date().toISOString(),
    models: [
      {
        id: 'claude-opus-4',
        displayName: 'Claude Opus 4',
        description: 'Fast deep reasoning',
        efforts: ['medium', 'high']
      },
      {
        id: 'gemini-3-pro',
        displayName: 'Gemini 3 Pro',
        description: 'Balanced model',
        isDefault: true,
        efforts: ['low', 'high']
      }
    ]
  }
  const explicitPick = pickFastModelForAgent('antigravity', multiEffortCatalog, null, 'claude-opus-4')
  assert.equal(explicitPick.modelId, 'claude-opus-4')
  assert.equal(explicitPick.reasoningEffort, 'medium')
  assert.equal(explicitPick.serviceTier, 'default')
})

test('LocalAgentEngine auto-titles unnamed sessions via fast model in non-fast mode and reuses cached utility thread', async () => {
  setMainLocale('zh-CN')
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-autotitle-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    const events: AgentStreamEvent[] = []
    const mainTurns: AgentSendTurnParams[] = []
    const utilityTurns: AgentSendTurnParams[] = []
    let settings: AppSettings = {
      ...DEFAULT_APP_SETTINGS,
      autoTitleSessions: true,
      defaultServiceTier: 'priority' // User has Fast Mode enabled globally!
    }

    const engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        skillsDir: tmpDir,
        manifestPath: path.join(tmpDir, 'm.json'),
        skillCount: 0,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => settings,
      getMainWindow: () => null,
      emitEvent: (evt) => events.push(evt)
    })

    let utilThreadCounter = 0
    let releaseUtilityGate: (() => void) | null = null
    let utilityGate = new Promise<void>((resolve) => {
      releaseUtilityGate = resolve
    })
    const resetUtilityGate = () => {
      utilityGate = new Promise<void>((resolve) => {
        releaseUtilityGate = resolve
      })
    }
    engine.registerAdapter(
      createMockAdapter({
        kind: 'codex',
        catalog: CODEX_TEST_CATALOG,
        onSendTurn: async (params) => {
          if (params.sessionId.startsWith('__tboat_fast_utility__')) {
            await utilityGate
            utilityTurns.push(params)
            const threadId = params.externalThreadId || `util-thread-${++utilThreadCounter}`
            params.callbacks.onExternalThreadId(threadId)
            const titleText =
              utilityTurns.length === 1
                ? '标题：「修复支付宝回调幂等性问题」'
                : '优化 Electron 启动白屏'
            params.callbacks.onEvent({
              type: 'text_delta',
              sessionId: params.sessionId,
              messageId: params.messageId,
              blockId: 't1',
              delta: titleText
            })
            params.callbacks.onEvent({
              type: 'turn_completed',
              sessionId: params.sessionId,
              messageId: params.messageId,
              durationMs: 25
            })
            return
          }
          mainTurns.push(params)
          params.callbacks.onExternalThreadId(`main-thread-${mainTurns.length}`)
          params.callbacks.onEvent({
            type: 'turn_completed',
            sessionId: params.sessionId,
            messageId: params.messageId,
            durationMs: 10
          })
        }
      })
    )
    await engine.init()

    // 1. Unnamed standard session with Fast Mode ('priority') enabled on the main session
    const s1 = await engine.createSession({
      agentType: 'codex',
      modelId: 'gpt-5.4',
      serviceTier: 'priority'
    })
    assert.equal(s1.titleSource, 'default')

    const sendRes = await engine.sendMessage(s1.id, {
      text: '帮我排查一下支付宝异步回调在并发场景下重复入账的问题，并加上分布式锁和幂等校验'
    })
    assert.equal(sendRes.ok, true)

    // Synchronous provisional fallback title is emitted immediately
    const midSession = await engine.getSession(s1.id)
    assert.equal(midSession?.titleSource, 'prompt_fallback')
    assert.ok(midSession?.title.includes('帮我排查一下支付宝'))

    // Wait for background fast-model title generation
    releaseUtilityGate?.()
    await engine.flushPendingAutoTitles()

    const afterAi = await engine.getSession(s1.id)
    assert.equal(afterAi?.title, '修复支付宝回调幂等性问题')
    assert.equal(afterAi?.titleSource, 'ai')

    // Verify utility turn retained the session's selected model with low effort, NON-FAST mode (serviceTier: 'default'), read-only & no approvals
    assert.equal(utilityTurns.length, 1)
    assert.equal(utilityTurns[0]?.modelId, 'gpt-5.4')
    assert.equal(utilityTurns[0]?.reasoningEffort, 'low')
    assert.equal(utilityTurns[0]?.serviceTier, 'default')
    assert.equal(utilityTurns[0]?.sandboxOverride, 'read-only')
    assert.equal(utilityTurns[0]?.disablePlanCollaborationMode, true)
    assert.equal(utilityTurns[0]?.declineAllApprovals, true)
    assert.equal(utilityTurns[0]?.mcpEnv, null)
    assert.ok(utilityTurns[0]?.systemContext?.includes('naming-only task'))

    // Main session still kept the user's requested flagship model & priority tier
    assert.equal(mainTurns[0]?.modelId, 'gpt-5.4')
    assert.equal(mainTurns[0]?.serviceTier, 'priority')

    // Turn 2 must NOT re-trigger auto-naming
    await engine.sendMessage(s1.id, { text: '顺便把单测也补一下' })
    await engine.flushPendingAutoTitles()
    assert.equal(utilityTurns.length, 1)
    assert.equal((await engine.getSession(s1.id))?.title, '修复支付宝回调幂等性问题')

    // 2. Requirement session created with auto-suggested placeholder title (titleSource: 'default')
    //    must STILL be AI-named from the user's first message AND reuse the cached utility thread!
    const s2 = await engine.createSession({
      agentType: 'codex',
      title: '后端开发 · 桌面端性能优化',
      titleSource: 'default',
      requirementId: 'req-1'
    })
    assert.equal(s2.titleSource, 'default')

    resetUtilityGate()
    await engine.sendMessage(s2.id, {
      text: '打开客户端的时候有 2 秒白屏，帮我定位一下主进程启动瓶颈'
    })
    // Placeholder title is preserved while AI runs (no double-flash)
    assert.equal((await engine.getSession(s2.id))?.title, '后端开发 · 桌面端性能优化')

    releaseUtilityGate?.()
    await engine.flushPendingAutoTitles()
    const s2After = await engine.getSession(s2.id)
    assert.equal(s2After?.title, '优化 Electron 启动白屏')
    assert.equal(s2After?.titleSource, 'ai')

    // Second naming call reused the cached utility thread (Prompt Cache hit!)
    assert.equal(utilityTurns.length, 2)
    assert.equal(utilityTurns[1]?.resetThread, false)
    assert.equal(utilityTurns[1]?.externalThreadId, 'util-thread-1')
    assert.equal(utilityTurns[1]?.systemContext, undefined)

    // Verify title events were emitted cleanly
    const aiTitleEvents = events.filter(
      (e): e is Extract<AgentStreamEvent, { type: 'session_title_updated' }> =>
        e.type === 'session_title_updated' && e.titleSource === 'ai'
    )
    assert.deepEqual(
      aiTitleEvents.map((e) => ({ id: e.sessionId, title: e.title })),
      [
        { id: s1.id, title: '修复支付宝回调幂等性问题' },
        { id: s2.id, title: '优化 Electron 启动白屏' }
      ]
    )

    await engine.disposeAll()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('LocalAgentEngine respects user-named sessions, CAS race protection, autoTitleSessions=false, and Antigravity provider title guard', async () => {
  setMainLocale('en')
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-autotitle-guards-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    const events: AgentStreamEvent[] = []
    let settings: AppSettings = { ...DEFAULT_APP_SETTINGS, autoTitleSessions: true }
    let releaseSlowUtilityTurn: (() => void) | null = null
    let utilityCalls = 0

    const engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        skillsDir: tmpDir,
        manifestPath: path.join(tmpDir, 'm.json'),
        skillCount: 0,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => settings,
      getMainWindow: () => null,
      emitEvent: (evt) => events.push(evt)
    })

    engine.registerAdapter(
      createMockAdapter({
        kind: 'antigravity',
        catalog: AGY_TEST_CATALOG,
        onSendTurn: async (params) => {
          if (params.sessionId.startsWith('__tboat_fast_utility__')) {
            utilityCalls++
            await new Promise<void>((resolve) => {
              releaseSlowUtilityTurn = resolve
            })
            params.callbacks.onEvent({
              type: 'text_delta',
              sessionId: params.sessionId,
              messageId: params.messageId,
              blockId: 'u1',
              delta: 'Stale AI Title'
            })
            params.callbacks.onEvent({
              type: 'turn_completed',
              sessionId: params.sessionId,
              messageId: params.messageId,
              durationMs: 15
            })
            return
          }
          // Simulate Antigravity ACP emitting session_info_update with a provider title
          params.callbacks.onEvent({
            type: 'session_title_updated',
            sessionId: params.sessionId,
            title: 'Provider Overwrite Attempt'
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
    await engine.init()

    // 1. User explicitly named the session at creation -> NEITHER utility AI NOR Antigravity session_info_update may overwrite it
    const userNamed = await engine.createSession({
      agentType: 'antigravity',
      title: 'My Custom Investigation'
    })
    assert.equal(userNamed.titleSource, 'user')

    await engine.sendMessage(userNamed.id, { text: 'Check why builds are slow' })
    await engine.flushPendingAutoTitles()
    assert.equal(utilityCalls, 0)
    assert.equal((await engine.getSession(userNamed.id))?.title, 'My Custom Investigation')
    assert.equal(
      events.filter((e) => e.type === 'session_title_updated' && e.sessionId === userNamed.id)
        .length,
      0
    )

    // 2. Hidden requirement_bot session -> NEVER auto-titled
    const botSession = await engine.createSession({
      agentType: 'antigravity',
      sessionRole: 'requirement_bot',
      title: 'Bot · REQ-42',
      titleSource: 'default'
    })
    await engine.sendMessage(botSession.id, { text: 'Summarize sprint updates' })
    await engine.flushPendingAutoTitles()
    assert.equal(utilityCalls, 0)
    assert.equal((await engine.getSession(botSession.id))?.title, 'Bot · REQ-42')

    // 3. In-flight CAS race protection: user renames BEFORE slow AI utility turn completes
    const raceSession = await engine.createSession({
      agentType: 'codex'
    })
    // Register a slow codex adapter for the race test
    engine.registerAdapter(
      createMockAdapter({
        kind: 'codex',
        catalog: CODEX_TEST_CATALOG,
        onSendTurn: async (params) => {
          if (params.sessionId.startsWith('__tboat_fast_utility__')) {
            utilityCalls++
            await new Promise<void>((resolve) => {
              releaseSlowUtilityTurn = resolve
            })
            params.callbacks.onEvent({
              type: 'text_delta',
              sessionId: params.sessionId,
              messageId: params.messageId,
              blockId: 'u1',
              delta: 'Stale AI Title'
            })
            params.callbacks.onEvent({
              type: 'turn_completed',
              sessionId: params.sessionId,
              messageId: params.messageId,
              durationMs: 15
            })
            return
          }
          params.callbacks.onEvent({
            type: 'turn_completed',
            sessionId: params.sessionId,
            messageId: params.messageId,
            durationMs: 10
          })
        }
      })
    )

    await engine.sendMessage(raceSession.id, { text: 'Investigate postgres deadlock in checkout' })
    // Wait a tick for the background utility turn to start and block on releaseSlowUtilityTurn
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(utilityCalls, 1)

    // User manually renames while AI is still running
    await engine.updateSession(raceSession.id, { title: 'Checkout Deadlock Fix' })
    assert.equal((await engine.getSession(raceSession.id))?.titleSource, 'user')

    // Release slow AI turn -> CAS MUST reject stale AI title
    releaseSlowUtilityTurn?.()
    await engine.flushPendingAutoTitles()
    const finalRace = await engine.getSession(raceSession.id)
    assert.equal(finalRace?.title, 'Checkout Deadlock Fix')
    assert.equal(finalRace?.titleSource, 'user')

    // 4. autoTitleSessions === false disables auto-naming completely
    settings = { ...settings, autoTitleSessions: false }
    const disabledSession = await engine.createSession({ agentType: 'antigravity' })
    await engine.sendMessage(disabledSession.id, { text: 'Should not rename when disabled' })
    await engine.flushPendingAutoTitles()
    assert.equal(utilityCalls, 1)
    assert.equal((await engine.getSession(disabledSession.id))?.title, 'New Chat')

    await engine.disposeAll()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('LocalAgentEngine uses default model directly without speculative fast-model swap and falls back to prompt excerpt on AI failure', async () => {
  setMainLocale('zh-CN')
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-autotitle-fallback-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    const utilAttempts: AgentSendTurnParams[] = []
    let failAll = false

    const engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({
        skillsDir: tmpDir,
        manifestPath: path.join(tmpDir, 'm.json'),
        skillCount: 0,
        skills: []
      }),
      getProject: () => null,
      getSettings: () => ({ ...DEFAULT_APP_SETTINGS, autoTitleSessions: true }),
      getMainWindow: () => null,
      emitEvent: () => undefined
    })

    engine.registerAdapter(
      createMockAdapter({
        kind: 'codex',
        catalog: {
          agentType: 'codex',
          defaultModelId: 'gpt-5.4',
          fetchedAt: new Date().toISOString(),
          models: [
            {
              id: 'gpt-5.3-codex-spark',
              displayName: 'GPT-5.3 Codex Spark',
              efforts: ['low', 'medium']
            },
            {
              id: 'gpt-5.4',
              displayName: 'GPT-5.4',
              isDefault: true,
              efforts: ['low', 'medium', 'high']
            }
          ]
        },
        onSendTurn: async (params) => {
          if (params.sessionId.startsWith('__tboat_fast_utility__')) {
            utilAttempts.push(params)
            if (failAll) {
              params.callbacks.onEvent({
                type: 'turn_failed',
                sessionId: params.sessionId,
                messageId: params.messageId,
                error: 'network offline'
              })
              return
            }
            if (params.modelId === 'gpt-5.3-codex-spark') {
              params.callbacks.onEvent({
                type: 'turn_failed',
                sessionId: params.sessionId,
                messageId: params.messageId,
                error: 'model unsupported for current plan'
              })
              return
            }
            params.callbacks.onEvent({
              type: 'text_delta',
              sessionId: params.sessionId,
              messageId: params.messageId,
              blockId: 'b1',
              delta: '配置 Vite 代理转发'
            })
            params.callbacks.onEvent({
              type: 'turn_completed',
              sessionId: params.sessionId,
              messageId: params.messageId,
              durationMs: 12
            })
            return
          }
          params.callbacks.onEvent({
            type: 'turn_completed',
            sessionId: params.sessionId,
            messageId: params.messageId,
            durationMs: 8
          })
        }
      })
    )
    await engine.init()

    // 1. Auto-title retains default model (gpt-5.4) with low effort & non-fast tier instead of swapping to unsupported spark model
    const s1 = await engine.createSession({ agentType: 'codex' })
    await engine.sendMessage(s1.id, { text: '帮我配置一下 Vite 开发环境的 API 代理转发规则' })
    await engine.flushPendingAutoTitles()

    assert.equal(utilAttempts.length, 1)
    assert.equal(utilAttempts[0]?.modelId, 'gpt-5.4')
    assert.equal(utilAttempts[0]?.reasoningEffort, 'low')
    assert.equal(utilAttempts[0]?.serviceTier, 'default')
    assert.equal((await engine.getSession(s1.id))?.title, '配置 Vite 代理转发')
    assert.equal((await engine.getSession(s1.id))?.titleSource, 'ai')

    // 2. Total AI failure on a requirement placeholder session gracefully falls back to prompt excerpt
    failAll = true
    const s2 = await engine.createSession({
      agentType: 'codex',
      title: '后端开发 · 通用需求',
      titleSource: 'default'
    })
    await engine.sendMessage(s2.id, { text: '修复订单导出 CSV 中文乱码问题' })
    await engine.flushPendingAutoTitles()

    const s2After = await engine.getSession(s2.id)
    assert.equal(s2After?.title, '修复订单导出 CSV 中文乱码问题')
    assert.equal(s2After?.titleSource, 'prompt_fallback')

    await engine.disposeAll()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})
