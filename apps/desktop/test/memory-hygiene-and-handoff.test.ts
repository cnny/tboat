import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { CodexAppServerAdapter } from '../src/main/agents/codex-adapter.js'
import { LocalAgentEngine, sanitizeHandoffMarkdown } from '../src/main/agents/engine.js'
import type { AgentAdapter } from '../src/main/agents/types.js'
import { EnterpriseBridge, resolveGitRepoInfoSync } from '../src/main/enterprise/bridge.js'
import { DEFAULT_APP_SETTINGS } from '../src/main/settings/store.js'
import { SpaceManager } from '../src/main/spaces/manager.js'
import type { LocalSession, TboatAutoMemoryAuditEntry } from '../src/shared/types.js'

const execFileAsync = promisify(execFile)

test('sanitizeHandoffMarkdown strips glued & multi-line AI preambles and outer code fences while preserving clean Markdown', () => {
  // 1. Single-line glued pre-tool commentary right before a Markdown heading
  const glued =
    '我会核对当前工作树和需求分支，确认有哪些内容可以交接给后端。# REQ-1「测试」阶段交接\n\n### 变更\n- 完成订单状态机更新'
  assert.equal(
    sanitizeHandoffMarkdown(glued),
    '# REQ-1「测试」阶段交接\n\n### 变更\n- 完成订单状态机更新'
  )

  // 2. Multiple Chinese & English preamble lines before heading
  const multiPreamble = [
    '我会核对当前工作树和需求分支，确认有哪些内容可以交接给后端。',
    '',
    '我会先核对当前工作树和提交记录，再整理给后端开发的交接内容。',
    '',
    '## REQ-1「测试」 | 测试 → 后端开发',
    '',
    '### 变更与验证',
    '- 接口已回归通过'
  ].join('\n')
  assert.equal(
    sanitizeHandoffMarkdown(multiPreamble),
    '## REQ-1「测试」 | 测试 → 后端开发\n\n### 变更与验证\n- 接口已回归通过'
  )

  // 3. English pre-tool narration before heading
  const enPreamble =
    "Let me check the current worktree and recent commits first.\n\n## Backend -> QA Handoff\n- Added idempotency check"
  assert.equal(
    sanitizeHandoffMarkdown(enPreamble),
    '## Backend -> QA Handoff\n- Added idempotency check'
  )

  // 4. Outer ```markdown fence is unwrapped while keeping inner fenced code blocks intact
  const fenced = [
    '```markdown',
    '## 后端交接说明',
    '',
    '```ts',
    'export const ok = true',
    '```',
    '```'
  ].join('\n')
  assert.equal(
    sanitizeHandoffMarkdown(fenced),
    '## 后端交接说明\n\n```ts\nexport const ok = true\n```'
  )

  // 5. Substantive bullet list before a heading is preserved (NOT mistaken for preamble)
  const structuredLead = '- 新增 `/api/v1/orders` 接口\n- 覆盖率 95%\n\n## 验证步骤\n1. 运行单测'
  assert.equal(sanitizeHandoffMarkdown(structuredLead), structuredLead)

  // 6. Substantive opening business summary paragraphs containing branch/commit/worktree/summary/确认 MUST be preserved
  const zhSubstantiveLead =
    '本阶段已在分支 tboat/req-42 完成支付回调幂等校验，提交记录见 commit 9f2a1c，请测试同学重点确认超时重试场景。\n\n## 验证清单\n- 重试 3 次不重复扣款'
  assert.equal(sanitizeHandoffMarkdown(zhSubstantiveLead), zhSubstantiveLead)

  const enSubstantiveLead =
    'This stage completed the refund state machine on branch tboat/req-42 (commit 1234abc). Summary: please verify retry idempotency in QA.\n\n## Changes\n- Added idempotency key'
  assert.equal(sanitizeHandoffMarkdown(enSubstantiveLead), enSubstantiveLead)

  const substantiveIntroWithColon =
    '以下是核心改动：订单表新增幂等键并修复并发超卖问题，请 QA 回归下单链路。\n\n## 影响范围\n- orders 表'
  assert.equal(sanitizeHandoffMarkdown(substantiveIntroWithColon), substantiveIntroWithColon)

  // 7. Narrow pure conversational filler lines are still cleanly stripped
  assert.equal(
    sanitizeHandoffMarkdown('好的，我先来整理一下：\n\n## 交接说明\n- 已完成接口联调'),
    '## 交接说明\n- 已完成接口联调'
  )
  assert.equal(
    sanitizeHandoffMarkdown("Sure, I'll prepare the handoff:\n\n## Handoff\n- Ready for QA"),
    '## Handoff\n- Ready for QA'
  )
})

test('generateHandoffSummary isolates final assistant answer across tool calls and strips pre-tool narration', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-handoff-preamble-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()

    let capturedSuppressCommentary: boolean | undefined
    let capturedPrompt = ''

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

    const mockCodex: AgentAdapter = {
      kind: 'codex',
      async getModelCatalog() {
        return { agentType: 'codex', models: [], defaultModelId: null }
      },
      async getCapabilities() {
        return {
          agentType: 'codex',
          available: true,
          models: [],
          defaultModelId: null,
          nativeCommands: []
        }
      },
      async sendTurn(params) {
        capturedSuppressCommentary = params.suppressCommentaryText
        capturedPrompt = params.text
        params.callbacks.onExternalThreadId('ext-summary-1')
        // Simulate pre-tool narration block followed by read-only git inspection and final handoff block
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          blockId: 'item-commentary-1',
          delta: '我会先核对当前工作树和提交记录，再整理给后端开发的交接内容。'
        })
        params.callbacks.onEvent({
          type: 'tool_call_started',
          sessionId: params.sessionId,
          messageId: params.messageId,
          blockId: 'tool-git-status',
          name: 'commandExecution',
          title: 'git status'
        })
        params.callbacks.onEvent({
          type: 'tool_call_completed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          blockId: 'tool-git-status',
          status: 'completed'
        })
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          blockId: 'item-final-2',
          delta: '## 阶段交接说明\n\n- 已完成核心 API 接口\n- 单测全部通过'
        })
        params.callbacks.onEvent({
          type: 'turn_completed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          durationMs: 12
        })
      },
      async runForkedTurn() {
        return {
          ok: true,
          text: '我会核对当前工作树和需求分支，确认有哪些内容可以交接给后端。\n\n## 后端开发 → 测试\n\n- 已实现支付回调幂等校验',
          forkedThreadId: 'fork-1'
        }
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

    engine.registerAdapter(mockCodex)
    await engine.init()

    const session = await engine.createSession({
      title: 'Backend Dev',
      agentType: 'codex',
      requirementId: 'req-clean-1',
      requirementCode: 'REQ-10',
      requirementTitle: 'Payment Callback',
      requirementStageId: 'st-be'
    })

    // Cold Path B: tool-call reset discards pre-tool narration and sets suppressCommentaryText: true
    const coldRes = await engine.generateHandoffSummary(
      {
        requirementId: 'req-clean-1',
        requirementCode: 'REQ-10',
        requirementTitle: 'Payment Callback',
        fromStageId: 'st-be',
        fromStageName: '后端开发',
        toStageName: '测试',
        sessionIds: [session.id],
        activeSessionId: session.id,
        preferredAgentType: 'codex'
      },
      {
        ok: true,
        worktreePath: tmpDir,
        branch: 'tboat/req-10',
        baseBranch: 'main',
        commitSha: '1234abc',
        changedFiles: ['src/pay.ts'],
        diffText: '',
        statsSummary: ' src/pay.ts | 10 ++++\n 1 file changed',
        truncated: false
      }
    )

    assert.equal(coldRes.ok, true)
    assert.equal(capturedSuppressCommentary, true)
    assert.ok(
      capturedPrompt.includes('process narration') && capturedPrompt.includes('pre-tool commentary'),
      'Handoff prompt must explicitly forbid process narration and pre-tool commentary'
    )
    assert.equal(coldRes.markdown, '## 阶段交接说明\n\n- 已完成核心 API 接口\n- 单测全部通过')
    assert.ok(!coldRes.markdown.includes('我会先核对'))

    // Warm Path A1: even if adapter.runForkedTurn returns preamble text, sanitizeHandoffMarkdown cleans it
    const internalSessions = (
      engine as unknown as { sessions: Map<string, LocalSession> }
    ).sessions
    internalSessions.get(session.id)!.externalThreadId = 'ext-warm-1'

    const warmRes = await engine.generateHandoffSummary(
      {
        requirementId: 'req-clean-1',
        requirementCode: 'REQ-10',
        requirementTitle: 'Payment Callback',
        fromStageId: 'st-be',
        fromStageName: '后端开发',
        toStageName: '测试',
        sessionIds: [session.id],
        activeSessionId: session.id,
        preferredAgentType: 'codex'
      },
      null
    )
    assert.equal(warmRes.ok, true)
    assert.equal(warmRes.usedWarmSession, true)
    assert.equal(warmRes.markdown, '## 后端开发 → 测试\n\n- 已实现支付回调幂等校验')
    assert.ok(!warmRes.markdown.includes('我会核对当前工作树'))
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('EnterpriseBridge disables compact_hook raw transcript dumps, resolves worktree projectId, excludes requirement_handoff in SessionStart, and preserves global sync cursor', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-bridge-mem-'))
  const mainRepo = path.join(tmpDir, 'repo-main')
  const worktreeDir = path.join(tmpDir, 'worktrees', 'req-1')
  const originalFetch = globalThis.fetch
  const pendingSyncs = new Set<Promise<unknown>>()

  try {
    // Set up a real git repo + linked git worktree with an origin remote
    await mkdir(mainRepo, { recursive: true })
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: mainRepo })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo })
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: mainRepo })
    await execFileAsync(
      'git',
      ['remote', 'add', 'origin', 'git@github.com:acme/cpm-backend-new.git'],
      { cwd: mainRepo }
    )
    await writeFile(path.join(mainRepo, 'README.md'), '# test repo\n', 'utf8')
    await execFileAsync('git', ['add', 'README.md'], { cwd: mainRepo })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: mainRepo })
    await execFileAsync('git', ['worktree', 'add', '-b', 'tboat/req-1', worktreeDir], {
      cwd: mainRepo
    })
    const nestedWorktreeSubdir = path.join(worktreeDir, 'src', 'services')
    await mkdir(nestedWorktreeSubdir, { recursive: true })

    // 1. resolveGitRepoInfoSync resolves linked worktree & nested subdir back to main repo root + remote
    const wtInfo = resolveGitRepoInfoSync(nestedWorktreeSubdir)
    assert.ok(wtInfo.repoRoot?.endsWith('repo-main'))
    assert.equal(wtInfo.gitRemote, 'github.com/acme/cpm-backend-new')

    // 2. Instantiate EnterpriseBridge with mocked fetch
    const fetchCalls: Array<{ url: string; method: string; body?: unknown }> = []
    const auditEvents: TboatAutoMemoryAuditEntry[] = []

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      fetchCalls.push({ url, method, body })

      if (url.includes('/api/v1/memories/sync')) {
        const parsedUrl = new URL(url)
        const isFiltered = parsedUrl.searchParams.has('projectId')
        return new Response(
          JSON.stringify({
            teamId: 'team-1',
            serverTime: isFiltered ? '2026-12-11T12:05:00.000Z' : '2026-12-11T12:00:00.000Z',
            nextCursor: isFiltered ? 'cursor-project-should-not-overwrite' : 'cursor-team-1',
            indexHash: isFiltered ? 'hash-proj' : 'hash-team-1',
            entries: [
              {
                id: isFiltered ? 'mem-proj-only' : 'mem-team-1',
                scope: isFiltered ? 'project' : 'company',
                projectId: isFiltered ? 'proj-backend' : null,
                departmentId: null,
                category: 'architecture',
                status: 'active',
                sourceType: 'manual',
                title: isFiltered ? 'Backend Pool Limit' : 'Company Coding Standard',
                summary: 'Summary',
                tags: [],
                relatedPaths: [],
                confidence: 0.9,
                corroborationCount: 2,
                version: 1,
                updatedAt: '2026-12-11T12:00:00.000Z'
              }
            ],
            deletedIds: [],
            sessionStartTopK: []
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      if (url.includes('/api/v1/memories/search')) {
        return new Response(JSON.stringify({ query: 'test', hits: [], total: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      if (url.includes('/api/v1/memories/') && method === 'PATCH') {
        return new Response(
          JSON.stringify({
            memory: {
              id: 'mem-1',
              teamId: 'team-1',
              scope: 'project',
              category: 'architecture',
              status: 'active',
              title: 'Updated',
              content: 'Updated body',
              tags: ['db'],
              confidence: 0.8,
              corroborationCount: 1,
              relatedPaths: ['src/db.ts'],
              version: 2,
              autoExtracted: false,
              sourceType: 'manual',
              promotedFromIds: [],
              createdAt: '2026-12-11T12:00:00.000Z',
              updatedAt: '2026-12-11T12:01:00.000Z'
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      if (url.includes('/api/v1/memories')) {
        return new Response(JSON.stringify({ memories: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }) as typeof fetch

    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    const bridge = new EnterpriseBridge(
      tmpDir,
      {
        onAuthStateChange: () => undefined,
        onConnectorStatusChange: () => undefined,
        onSkillDraftCreated: () => undefined,
        onSessionEvent: () => undefined,
        onAutoMemoryCaptured: (entry) => auditEvents.push(entry)
      },
      spaceManager
    )
    // Track background `void this.syncMemoriesNow()` calls (e.g. triggered by updateMemory)
    // so `finally` awaits them before restoring `globalThis.fetch` and deleting `tmpDir`.
    const origSyncMemoriesNow = bridge.syncMemoriesNow.bind(bridge)
    bridge.syncMemoriesNow = ((projectId?: string | null) => {
      const p = origSyncMemoriesNow(projectId)
      pendingSyncs.add(p)
      void p.finally(() => {
        pendingSyncs.delete(p)
      })
      return p
    }) as typeof bridge.syncMemoriesNow

    // Configure bridge state directly for unit testing without live server login
    const internals = bridge as unknown as {
      initialized: boolean
      config: {
        serverUrl: string
        token: string | null
        activeTeamId: string | null
        workspaces: Array<{ path: string; name: string; gitRemote?: string | null; projectId?: string | null }>
        workspacesBySpace: Record<string, Array<{ path: string; name: string; gitRemote?: string | null; projectId?: string | null }>>
      }
      memoryIndexCache: {
        teamId: string | null
        indexHash: string | null
        nextCursor: string | null
        lastSyncAt: string | null
        entriesById: Record<string, unknown>
        sessionStartTopK: unknown[]
      }
    }
    internals.initialized = true
    internals.config.serverUrl = 'http://localhost:3100'
    internals.config.token = 'test-jwt-token'
    internals.config.activeTeamId = 'team-1'
    internals.config.workspaces = [
      {
        path: mainRepo,
        name: 'repo-main',
        gitRemote: 'github.com/acme/cpm-backend-new',
        projectId: 'proj-backend'
      }
    ]

    // 3. Dead captureCompactMemories raw-transcript uploader has been completely removed
    assert.equal(
      'captureCompactMemories' in (bridge as unknown as Record<string, unknown>),
      false,
      'captureCompactMemories raw-transcript uploader must be removed'
    )
    assert.equal(fetchCalls.length, 0)
    assert.equal(auditEvents.length, 0)

    // 4. Worktree path resolves to cached enterprise projectId synchronously
    assert.equal(bridge.getCachedWorkspaceProjectIdSync(worktreeDir), 'proj-backend')
    assert.equal(bridge.getCachedWorkspaceProjectIdSync(nestedWorktreeSubdir), 'proj-backend')

    // 5. getSessionStartMemoriesSync resolves project memories for worktree AND excludes requirement_handoff
    internals.memoryIndexCache = {
      teamId: 'team-1',
      indexHash: 'h1',
      nextCursor: 'c1',
      lastSyncAt: '2026-12-11T12:00:00.000Z',
      entriesById: {
        'mem-proj-1': {
          id: 'mem-proj-1',
          scope: 'project',
          projectId: 'proj-backend',
          departmentId: null,
          category: 'architecture',
          status: 'active',
          sourceType: 'manual',
          title: 'Backend Pool Rule',
          summary: 'Pool limit 20',
          tags: [],
          relatedPaths: [],
          confidence: 0.85,
          corroborationCount: 2,
          version: 1,
          updatedAt: '2026-12-11T12:00:00.000Z'
        },
        'mem-handoff-polluted': {
          id: 'mem-handoff-polluted',
          scope: 'company',
          projectId: null,
          departmentId: null,
          category: 'decision',
          status: 'active',
          sourceType: 'requirement_handoff',
          title: '[REQ-1] 测试 — 前端开发 → 测试',
          summary: 'Polluted handoff',
          tags: ['requirement', 'req-1', 'handoff'],
          relatedPaths: [],
          confidence: 0.96,
          corroborationCount: 3,
          version: 3,
          updatedAt: '2026-12-11T12:01:00.000Z'
        }
      },
      sessionStartTopK: []
    }

    const startMems = bridge.getSessionStartMemoriesSync({ workspacePath: worktreeDir })
    assert.deepEqual(
      startMems.map((m) => m.id),
      ['mem-proj-1'],
      'Worktree must receive project-scoped memories and defensively exclude requirement_handoff entries'
    )

    // 6. syncMemoriesNow: full sync updates global nextCursor; project-filtered sync must NOT overwrite global nextCursor
    internals.memoryIndexCache.nextCursor = null
    await bridge.syncMemoriesNow()
    assert.equal(internals.memoryIndexCache.nextCursor, 'cursor-team-1')

    await bridge.syncMemoriesNow('proj-backend')
    assert.equal(
      internals.memoryIndexCache.nextCursor,
      'cursor-team-1',
      'Project-filtered syncMemoriesNow MUST NOT overwrite global nextCursor'
    )
    assert.ok(
      'mem-proj-only' in internals.memoryIndexCache.entriesById,
      'Project-filtered sync should still merge returned entries into local cache'
    )
    const filteredSyncCall = fetchCalls.filter((c) => c.url.includes('/api/v1/memories/sync')).at(-1)
    assert.ok(
      filteredSyncCall && !filteredSyncCall.url.includes('since='),
      'Project-filtered sync should not pass global team since cursor'
    )

    // 7. IPC contract forwarding: listMemories, searchMemories, updateMemory, submitStageHandoff, dispatchStageTasks
    await bridge.listMemories({ sourceType: 'manual', includeStale: false })
    const listCall = fetchCalls.at(-1)!
    assert.ok(listCall.url.includes('sourceType=manual'))
    assert.ok(listCall.url.includes('includeStale=false'))

    await bridge.searchMemories({ q: 'pool', sourceType: 'mcp_hot' })
    const searchCall = fetchCalls.at(-1)!
    assert.ok(searchCall.url.includes('sourceType=mcp_hot'))

    await bridge.updateMemory('mem-1', {
      title: 'Updated',
      content: 'Updated body',
      relatedPaths: ['src/db.ts']
    })
    const patchCall = fetchCalls.find((c) => c.method === 'PATCH')!
    assert.deepEqual((patchCall.body as { relatedPaths?: string[] }).relatedPaths, ['src/db.ts'])

    await bridge.submitStageHandoff('req-1', 'st-1', {
      handoffKind: 'stage_complete',
      markdownContent: '## Done',
      gitRefs: []
    })
    const hoCall = fetchCalls.find((c) => c.url.includes('/handoff'))!
    assert.equal((hoCall.body as { syncToMemory?: boolean }).syncToMemory, false)

    await bridge.dispatchStageTasks('req-1', 'st-1', {
      kind: 'task_dispatch',
      items: [{ toStageId: 'st-2', markdownContent: 'Fix bug' }],
      gitRefs: []
    })
    const dispCall = fetchCalls.find((c) => c.url.includes('/dispatch'))!
    assert.equal((dispCall.body as { syncToMemory?: boolean }).syncToMemory, false)
  } finally {
    while (pendingSyncs.size > 0) {
      await Promise.allSettled(Array.from(pendingSyncs))
    }
    globalThis.fetch = originalFetch
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('CodexAppServerAdapter.runForkedTurn ignores phase=commentary items and resets buffer across tool calls', async () => {
  const adapter = new CodexAppServerAdapter()
  const runtimes = (
    adapter as unknown as {
      runtimes: Map<string, Record<string, unknown>>
      handleNotification: (rt: Record<string, unknown>, notif: { method: string; params?: Record<string, unknown> }) => void
    }
  ).runtimes
  const handleNotification = (
    adapter as unknown as {
      handleNotification: (rt: Record<string, unknown>, notif: { method: string; params?: Record<string, unknown> }) => void
    }
  ).handleNotification.bind(adapter)

  const fakeRuntime: Record<string, unknown> = {
    sessionId: 'sess-codex-fork',
    threadId: 'thread-parent-1',
    threadModel: 'gpt-5',
    cwd: process.cwd(),
    permissionMode: 'accept_edits',
    modelId: 'gpt-5',
    reasoningEffort: 'low',
    serviceTier: 'default',
    runtimeFingerprint: 'fp',
    envFingerprint: 'efp',
    lastUsedAt: Date.now(),
    initializing: false,
    activeTurn: null,
    pendingApprovals: new Map(),
    pendingQuestions: new Map(),
    client: {
      isAlive: true,
      async request(method: string) {
        if (method === 'thread/fork') {
          return { thread: { id: 'thread-fork-1' } }
        }
        if (method === 'turn/start') {
          queueMicrotask(() => {
            handleNotification(fakeRuntime, {
              method: 'turn/started',
              params: { threadId: 'thread-fork-1', turn: { id: 'turn-fork-1' } }
            })
            // 1. Codex commentary item (must be suppressed via item.phase === 'commentary')
            handleNotification(fakeRuntime, {
              method: 'item/started',
              params: {
                threadId: 'thread-fork-1',
                item: { id: 'msg-commentary', type: 'agentMessage', phase: 'commentary' }
              }
            })
            handleNotification(fakeRuntime, {
              method: 'item/agentMessage/delta',
              params: {
                threadId: 'thread-fork-1',
                itemId: 'msg-commentary',
                delta: '我会核对当前工作树和需求分支，确认有哪些内容可以交接给后端。'
              }
            })
            handleNotification(fakeRuntime, {
              method: 'item/completed',
              params: {
                threadId: 'thread-fork-1',
                item: {
                  id: 'msg-commentary',
                  type: 'agentMessage',
                  phase: 'commentary',
                  text: '我会核对当前工作树和需求分支，确认有哪些内容可以交接给后端。'
                }
              }
            })
            // 2. Untagged pre-tool narration + tool execution (must be discarded by tool reset)
            handleNotification(fakeRuntime, {
              method: 'item/started',
              params: {
                threadId: 'thread-fork-1',
                item: { id: 'msg-pretool', type: 'agentMessage' }
              }
            })
            handleNotification(fakeRuntime, {
              method: 'item/agentMessage/delta',
              params: {
                threadId: 'thread-fork-1',
                itemId: 'msg-pretool',
                delta: '我会先查看 git status 再整理交接说明。'
              }
            })
            handleNotification(fakeRuntime, {
              method: 'item/started',
              params: {
                threadId: 'thread-fork-1',
                item: { id: 'cmd-1', type: 'commandExecution', command: 'git status' }
              }
            })
            handleNotification(fakeRuntime, {
              method: 'item/completed',
              params: {
                threadId: 'thread-fork-1',
                item: { id: 'cmd-1', type: 'commandExecution', status: 'completed', command: 'git status' }
              }
            })
            // 3. Final answer item
            handleNotification(fakeRuntime, {
              method: 'item/started',
              params: {
                threadId: 'thread-fork-1',
                item: { id: 'msg-final', type: 'agentMessage', phase: 'final_answer' }
              }
            })
            handleNotification(fakeRuntime, {
              method: 'item/agentMessage/delta',
              params: {
                threadId: 'thread-fork-1',
                itemId: 'msg-final',
                delta: '## 后端开发 → 测试\n\n- 接口已完成并通过回归'
              }
            })
            handleNotification(fakeRuntime, {
              method: 'turn/completed',
              params: { threadId: 'thread-fork-1', turn: { id: 'turn-fork-1', status: 'completed' } }
            })
          })
          return { turn: { id: 'turn-fork-1' } }
        }
        return {}
      }
    }
  }
  runtimes.set('sess-codex-fork', fakeRuntime)

  const res = await adapter.runForkedTurn({
    parentSessionId: 'sess-codex-fork',
    cwd: process.cwd(),
    prompt: 'Generate handoff',
    mcpEnv: null,
    timeoutMs: 5_000
  })

  assert.equal(res.ok, true)
  assert.equal(res.text, '## 后端开发 → 测试\n\n- 接口已完成并通过回归')
  assert.ok(!res.text.includes('我会核对当前工作树'))
  assert.ok(!res.text.includes('我会先查看 git status'))
})
