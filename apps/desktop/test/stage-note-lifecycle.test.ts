import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { AgentAdapter, SendTurnParams } from '../src/main/agents/types.js'
import {
  buildLocalStageNoteContextBlock,
  formatStageSessionTurnsForCompaction,
  formatStageWorktreeDiffsForCompaction,
  hasDuplicateStageNoteContext,
  LocalAgentEngine,
  shouldInjectStageNoteTurnCheck
} from '../src/main/agents/engine.js'
import { StageNoteStore } from '../src/main/requirements/stage-note-store.js'
import { STAGE_NOTE_TURN_CHECK } from '../src/main/requirements/workbench-mcp-server.js'
import { SpaceManager } from '../src/main/spaces/manager.js'
import { STAGE_NOTE_AGENT_MAX_TOTAL_CHARS } from '../src/shared/stage-note-utils.js'
import { DEFAULT_APP_SETTINGS } from '../src/main/settings/store.js'
import type {
  AgentKind,
  LocalMessage,
  LocalSession,
  StageNoteSnapshot,
  WorktreeDiffResult
} from '../src/shared/types.js'

function makeMockAdapter(
  kind: AgentKind,
  onSendTurn: (params: SendTurnParams) => Promise<void>,
  extra?: Partial<AgentAdapter>
): AgentAdapter {
  return {
    kind,
    getCapabilities: async () => ({
      agentType: kind,
      installed: true,
      binaryPath: `/usr/local/bin/${kind}`,
      version: '1.0.0',
      authenticated: true,
      models: [
        {
          id: 'mock-model',
          label: 'Mock Model',
          efforts: ['low', 'medium'],
          defaultEffort: 'low'
        }
      ],
      defaultModelId: 'mock-model',
      supportedEfforts: ['medium'],
      defaultEffort: 'medium',
      commands: []
    }),
    getModelCatalog: async () => ({
      agentType: kind,
      models: [
        {
          id: 'mock-model',
          label: 'Mock Model',
          efforts: ['low', 'medium'],
          defaultEffort: 'low'
        }
      ],
      defaultModelId: 'mock-model',
      supportedEfforts: ['medium'],
      defaultEffort: 'medium'
    }),
    sendTurn: onSendTurn,
    abortTurn: async () => undefined,
    closeSession: async () => undefined,
    dispose: async () => undefined,
    ...extra
  }
}

function makeStageNote(overrides: Partial<StageNoteSnapshot> = {}): StageNoteSnapshot {
  return {
    requirementId: 'req-10',
    stageId: 'stage-be',
    requirementCode: 'REQ-10',
    stageName: '后端开发',
    filePath: '/tmp/notes/req-10/stage-be.md',
    markdown: [
      '## 当前方案与关键决策',
      '',
      '- **锁态存储**：新建 `coupert_tracking.store_rule_lock_log`（Why：避免大表加列锁表）。',
      '',
      '## 代码变更与接口契约',
      '',
      '- `app/Services/RuleLockService.php::checkLocked()`：按 `rule_id` 取最新 `id` 判断锁态。',
      '',
      '## 手工备注',
      '',
      '- 灰度白名单账号：`qa_lock_01`。'
    ].join('\n'),
    sections: [
      {
        key: 'decisions',
        title: '当前方案与关键决策',
        content: '- **锁态存储**：新建 `coupert_tracking.store_rule_lock_log`（Why：避免大表加列锁表）。',
        updatedAt: '2026-12-18T10:00:00.000Z'
      },
      {
        key: 'changes',
        title: '代码变更与接口契约',
        content: '- `app/Services/RuleLockService.php::checkLocked()`：按 `rule_id` 取最新 `id` 判断锁态。',
        updatedAt: '2026-12-18T10:00:00.000Z'
      },
      {
        key: 'notes',
        title: '手工备注',
        content: '- 灰度白名单账号：`qa_lock_01`。',
        updatedAt: '2026-12-18T09:50:00.000Z'
      }
    ],
    sectionOwners: {
      decisions: 'agent',
      changes: 'agent',
      notes: 'user'
    },
    revision: 5,
    updatedAt: '2026-12-18T10:00:00.000Z',
    updatedBy: 'agent',
    aiAutoUpdateLocked: false,
    ...overrides
  }
}

function makeAssistantMessage(
  id: string,
  createdAt: string,
  blocks: LocalMessage['blocks'],
  text?: string
): LocalMessage {
  return {
    id,
    role: 'assistant',
    createdAt,
    text,
    blocks
  }
}

test('shouldInjectStageNoteTurnCheck enforces lock, Turn-1 guard, explicit milestone trigger, and post-note cooldown', () => {
  const unlockedNote = makeStageNote({ updatedAt: '2026-12-18T10:00:00.000Z', aiAutoUpdateLocked: false })
  const lockedNote = makeStageNote({ updatedAt: '2026-12-18T10:00:00.000Z', aiAutoUpdateLocked: true })

  // 1. Locked note NEVER injects even with explicit stage-note request + file changes
  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: false,
      userPromptText: '请把最新结论更新到阶段笔记并准备交接',
      stageNote: lockedNote,
      messages: [
        makeAssistantMessage('m1', '2026-12-18T10:05:00.000Z', [
          { id: 'fc1', type: 'file_change', path: 'src/a.ts', kind: 'modified' }
        ])
      ]
    }),
    false
  )

  // 2. Turn 1 skips normal prompts (static Turn-1 guidance already present), allows explicit stage-note/milestone prompt
  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: true,
      userPromptText: '帮我看一下 print 日志为什么报 500，先排查 problem',
      stageNote: null,
      messages: []
    }),
    false
  )
  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: true,
      userPromptText: '已定位到根因，更新一下阶段笔记',
      stageNote: null,
      messages: []
    }),
    true
  )

  // 3. Word-boundary guard: "print" / "prepare" / "approve" must NOT match \bpr\b
  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: false,
      userPromptText: 'Please print the config and prepare to approve the problem analysis',
      stageNote: unlockedNote,
      messages: []
    }),
    false
  )
  // Real "PR" keyword matches
  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: false,
      userPromptText: 'Ready to open the PR now',
      stageNote: unlockedNote,
      messages: []
    }),
    true
  )

  // 4. No existing note yet: requires >= 1 file_change OR >= 2 substantive assistant turns
  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: false,
      userPromptText: '继续查这个字段',
      stageNote: null,
      messages: [
        makeAssistantMessage('m1', '2026-12-18T10:01:00.000Z', [
          {
            id: 't1',
            type: 'tool_call',
            name: 'grep',
            title: 'grep',
            status: 'completed'
          }
        ])
      ]
    }),
    false,
    'Only 1 substantive assistant turn without file_change should not nag yet'
  )
  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: false,
      userPromptText: '继续查这个字段',
      stageNote: null,
      messages: [
        makeAssistantMessage('m1', '2026-12-18T10:01:00.000Z', [
          { id: 't1', type: 'tool_call', name: 'grep', title: 'grep', status: 'completed' }
        ]),
        makeAssistantMessage('m2', '2026-12-18T10:02:00.000Z', [
          { id: 't2', type: 'tool_call', name: 'bash', title: 'bash', status: 'completed' }
        ])
      ]
    }),
    true,
    '>= 2 substantive assistant turns when no note exists should trigger'
  )
  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: false,
      userPromptText: '继续看下一个文件',
      stageNote: null,
      messages: [
        makeAssistantMessage('m1', '2026-12-18T10:01:00.000Z', [
          { id: 'fc1', type: 'file_change', path: 'src/api.ts', kind: 'modified' }
        ])
      ]
    }),
    true,
    '>= 1 file_change when no note exists should trigger'
  )

  // 5. Existing note cooldown: ignores pre-note messages and requires >= 1 post-note file_change OR >= 3 post-note substantive turns
  const preNoteChanges = [
    makeAssistantMessage('old-1', '2026-12-18T09:55:00.000Z', [
      { id: 'fc-old', type: 'file_change', path: 'src/old.ts', kind: 'modified' }
    ]),
    makeAssistantMessage('post-1', '2026-12-18T10:01:00.000Z', [
      { id: 't-post-1', type: 'tool_call', name: 'bash', title: 'bash', status: 'completed' }
    ]),
    makeAssistantMessage('post-2', '2026-12-18T10:02:00.000Z', [
      { id: 't-post-2', type: 'tool_call', name: 'bash', title: 'bash', status: 'completed' }
    ]),
    // Stage-note self tool call must NOT count toward cooldown
    makeAssistantMessage('post-note-self', '2026-12-18T10:02:30.000Z', [
      {
        id: 't-sn',
        type: 'tool_call',
        name: 'workbench_read_stage_note',
        title: 'workbench_read_stage_note',
        status: 'completed'
      }
    ])
  ]
  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: false,
      userPromptText: '再看下日志输出',
      stageNote: unlockedNote,
      messages: preNoteChanges
    }),
    false,
    '2 post-note turns without file_change must remain under cooldown'
  )

  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: false,
      userPromptText: '再看下日志输出',
      stageNote: unlockedNote,
      messages: [
        ...preNoteChanges,
        makeAssistantMessage('post-3', '2026-12-18T10:03:00.000Z', [
          { id: 't-post-3', type: 'tool_call', name: 'bash', title: 'bash', status: 'completed' }
        ])
      ]
    }),
    true,
    '3rd post-note substantive turn clears cooldown'
  )

  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: false,
      userPromptText: '再看下日志输出',
      stageNote: unlockedNote,
      messages: [
        makeAssistantMessage('post-fc', '2026-12-18T10:01:00.000Z', [
          { id: 'fc-new', type: 'file_change', path: 'src/fix.ts', kind: 'modified' }
        ])
      ]
    }),
    true,
    'Post-note file_change immediately enables turn check'
  )

  // 6. AGY/ACP completed edit tool_call (kind='edit' or name='fileChange') without diff/file_change block also counts as file change
  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: false,
      userPromptText: '再看下日志输出',
      stageNote: unlockedNote,
      messages: [
        makeAssistantMessage('post-acp-edit', '2026-12-18T10:01:00.000Z', [
          {
            id: 'edit-1',
            type: 'tool_call',
            name: 'edit_file',
            title: 'Edit src/fix.ts',
            kind: 'edit',
            status: 'completed'
          }
        ])
      ]
    }),
    true,
    'Completed AGY/ACP kind=edit tool_call without file_change block must trigger cadence'
  )
  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: false,
      userPromptText: '再看下日志输出',
      stageNote: unlockedNote,
      messages: [
        makeAssistantMessage('post-codex-fc', '2026-12-18T10:01:00.000Z', [
          {
            id: 'fc-tool-1',
            type: 'tool_call',
            name: 'fileChange',
            title: 'Update file',
            status: 'completed'
          }
        ])
      ]
    }),
    true,
    'Completed fileChange tool_call must trigger cadence'
  )
  assert.equal(
    shouldInjectStageNoteTurnCheck({
      isFirstTurn: false,
      userPromptText: '再看下日志输出',
      stageNote: unlockedNote,
      messages: [
        makeAssistantMessage('post-failed-edit', '2026-12-18T10:01:00.000Z', [
          {
            id: 'edit-fail',
            type: 'tool_call',
            name: 'edit_file',
            title: 'Edit src/fix.ts',
            kind: 'edit',
            status: 'failed'
          }
        ])
      ]
    }),
    false,
    'Failed edit tool_call must not trigger cadence'
  )
})

test('buildLocalStageNoteContextBlock & hasDuplicateStageNoteContext format metadata cleanly and prevent duplication', () => {
  const note = makeStageNote()
  const block = buildLocalStageNoteContextBlock(note)
  assert.ok(block)
  assert.ok(block.includes('<local_stage_note requirement="REQ-10" stage="后端开发" revision="v5" locked="false" user_sections="手工备注">'))
  assert.ok(block.includes('Reuse its file paths, contracts, and commands directly'))
  assert.ok(block.includes('RuleLockService.php::checkLocked()'))
  assert.ok(block.endsWith('</local_stage_note>'))

  assert.equal(hasDuplicateStageNoteContext(note, [undefined, 'unrelated context']), false)
  assert.equal(hasDuplicateStageNoteContext(note, [block]), true)
  assert.equal(hasDuplicateStageNoteContext(note, [`[REQ-10] 方案 → 后端\n\n${note.markdown}`]), true)

  // Oversized note is safely bounded to STAGE_NOTE_AGENT_MAX_TOTAL_CHARS (8,000)
  const hugeNote = makeStageNote({ markdown: `## 契约\n\n${'x'.repeat(12_000)}` })
  const bounded = buildLocalStageNoteContextBlock(hugeNote, STAGE_NOTE_AGENT_MAX_TOTAL_CHARS)
  assert.ok(bounded)
  assert.ok(bounded.length < STAGE_NOTE_AGENT_MAX_TOTAL_CHARS + 500)
  assert.ok(bounded.includes('…'))
})

test('LocalAgentEngine auto-injects <local_stage_note> on Turn 1 & post-compact, skips Turn 2+ cache busting, deduplicates continuedFrom, and gates STAGE_NOTE_TURN_CHECK', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-lifecycle-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'https://tboat.example.com',
      teamId: 'team-1',
      teamName: 'Core',
      autoSwitchToEnterprise: true
    })
    const entSpaceKey = spaceManager.getActiveSpaceKey()

    const liveNote = makeStageNote({ revision: 5, updatedAt: '2026-12-18T10:00:00.000Z' })
    const capturedTurns: SendTurnParams[] = []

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
      getWorkbenchMcpConfig: () => ({
        url: 'http://127.0.0.1:41999/mcp',
        token: 'dev-token',
        callerScope: 'dev'
      }),
      getStageNote: async (_spaceKey, reqId, stageId) =>
        reqId === 'req-10' && stageId === 'stage-be' ? liveNote : null,
      getMainWindow: () => null,
      emitEvent: () => undefined
    })

    const mockTurnRunner = async (params: SendTurnParams) => {
      capturedTurns.push(params)
      params.callbacks.onExternalThreadId(params.externalThreadId ?? `ext-${params.sessionId}`)
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        delta: 'OK'
      })
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        messageId: params.messageId,
        durationMs: 5
      })
    }

    engine.registerAdapter(
      makeMockAdapter('codex', mockTurnRunner, {
        compactThread: async () => true
      })
    )
    engine.registerAdapter(
      makeMockAdapter('antigravity', mockTurnRunner, {
        compactThread: async () => true
      })
    )
    await engine.init()

    // A. Codex dev session: Turn 1 injects <local_stage_note>, does NOT inject STAGE_NOTE_TURN_CHECK
    const codexSession = await engine.createSession({
      spaceKey: entSpaceKey,
      title: 'Backend Dev Tab',
      agentType: 'codex',
      requirementId: 'req-10',
      requirementCode: 'REQ-10',
      requirementTitle: 'Rule Lock',
      requirementStageId: 'stage-be'
    })
    await engine.sendMessage(codexSession.id, { text: '看一下锁态校验入口' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(capturedTurns.length, 1)
    assert.ok(capturedTurns[0]!.systemContext?.includes('<local_stage_note requirement="REQ-10"'))
    assert.ok(capturedTurns[0]!.systemContext?.includes('RuleLockService.php::checkLocked()'))
    assert.equal(capturedTurns[0]!.knowledgeContext, undefined, 'Normal Turn 1 must skip STAGE_NOTE_TURN_CHECK')

    // Turn 2: normal follow-up -> NO <local_stage_note> re-injection (prompt-cache safe) AND NO turn check (cooldown)
    await engine.sendMessage(codexSession.id, { text: '再看下白名单配置在哪读取' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(capturedTurns.length, 2)
    assert.equal(capturedTurns[1]!.systemContext, undefined)
    assert.ok(!capturedTurns[1]!.text.includes('<local_stage_note'))
    assert.equal(capturedTurns[1]!.knowledgeContext, undefined, 'Turn 2 under cooldown must skip STAGE_NOTE_TURN_CHECK')

    // Turn 3: explicit milestone prompt -> triggers STAGE_NOTE_TURN_CHECK
    await engine.sendMessage(codexSession.id, { text: '确认方案，准备提交 PR 并更新阶段笔记' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(capturedTurns.length, 3)
    assert.equal(capturedTurns[2]!.knowledgeContext, STAGE_NOTE_TURN_CHECK)

    // Codex native compact -> next turn refreshes <local_stage_note> once via turn prefix, subsequent turn does NOT
    const codexCompactRes = await engine.compactSession(codexSession.id)
    assert.equal(codexCompactRes.ok, true)
    await engine.sendMessage(codexSession.id, { text: '继续排查接口超时' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(capturedTurns.length, 4)
    assert.ok(
      capturedTurns[3]!.text.includes('<local_stage_note requirement="REQ-10"'),
      'Codex post-compact turn must rehydrate <local_stage_note> once'
    )
    await engine.sendMessage(codexSession.id, { text: '好的下一步呢' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(capturedTurns.length, 5)
    assert.ok(
      !capturedTurns[4]!.text.includes('<local_stage_note'),
      'Subsequent Codex turn after post-compact refresh must not repeat <local_stage_note>'
    )

    // B. AGY dev session: native compact triggers postCompactRefreshSessions -> re-injects <local_stage_note> in systemContext
    capturedTurns.length = 0
    const agySession = await engine.createSession({
      spaceKey: entSpaceKey,
      title: 'AGY Backend Tab',
      agentType: 'antigravity',
      requirementId: 'req-10',
      requirementCode: 'REQ-10',
      requirementTitle: 'Rule Lock',
      requirementStageId: 'stage-be'
    })
    await engine.sendMessage(agySession.id, { text: '开始看代码' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(capturedTurns.length, 1)
    assert.ok(capturedTurns[0]!.systemContext?.includes('<local_stage_note requirement="REQ-10"'))

    const agyCompactRes = await engine.compactSession(agySession.id)
    assert.equal(agyCompactRes.ok, true)
    await engine.sendMessage(agySession.id, { text: '压缩后继续' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(capturedTurns.length, 2)
    assert.equal(capturedTurns[1]!.reinjectSystemContext, true)
    assert.ok(
      capturedTurns[1]!.systemContext?.includes('<local_stage_note requirement="REQ-10"'),
      'AGY post-compact refresh must include <local_stage_note> in systemContext'
    )

    // C. Deduplication: when initialSystemContext already carries the exact stage note, Turn 1 does not duplicate it
    capturedTurns.length = 0
    const dedupSession = await engine.createSession({
      spaceKey: entSpaceKey,
      title: 'Continued Tab',
      agentType: 'codex',
      requirementId: 'req-10',
      requirementCode: 'REQ-10',
      requirementTitle: 'Rule Lock',
      requirementStageId: 'stage-be',
      initialSystemContext: `[REQ-10] 方案 → 后端开发\n\n${liveNote.markdown}`
    })
    await engine.sendMessage(dedupSession.id, { text: '按上面继续做' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(capturedTurns.length, 1)
    const occurrences = (capturedTurns[0]!.systemContext ?? '').split('RuleLockService.php::checkLocked()').length - 1
    assert.equal(occurrences, 1, 'Stage note already present in initialSystemContext must not be duplicated')
    assert.ok(!capturedTurns[0]!.systemContext?.includes('<local_stage_note'))
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('compactStageNote extracts structured tool/file artifacts, multi-worktree diffs, and honors preservedUserSectionTitles + StageNoteStore lock/user-section preservation', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-stage-note-compact-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'https://tboat.example.com',
      teamId: 'team-compact',
      teamName: 'Compact',
      autoSwitchToEnterprise: true
    })
    const entSpaceKey = spaceManager.getActiveSpaceKey()

    // Pure helper unit assertions
    const sampleSessions: Array<Pick<LocalSession, 'title' | 'messages'>> = [
      {
        title: 'Dev Tab 1',
        messages: [
          makeAssistantMessage(
            'a1',
            '2026-12-18T10:10:00.000Z',
            [
              { id: 't1', type: 'text', text: '修复了锁态校验并跑完单测。' },
              {
                id: 'fc1',
                type: 'file_change',
                path: 'app/Services/RuleLockService.php',
                kind: 'modified',
                additions: 24,
                deletions: 4
              },
              {
                id: 'cmd1',
                type: 'tool_call',
                name: 'run_command',
                title: 'Run PHPUnit',
                kind: 'execute',
                input: JSON.stringify({ CommandLine: 'vendor/bin/phpunit tests/Unit/RuleLockServiceTest.php' }),
                output: 'OK (5 tests, 44 assertions)',
                status: 'completed',
                exitCode: 0
              },
              {
                id: 'cmd-codex-1',
                type: 'tool_call',
                name: 'commandExecution',
                title: '执行命令: npm run typecheck',
                kind: 'commandExecution',
                input: 'npm run typecheck',
                output: '',
                status: 'completed',
                exitCode: 0
              },
              {
                id: 'agy-read-noise',
                type: 'tool_call',
                name: 'view_file_outline',
                title: 'Read file outline',
                kind: 'read',
                output: 'GIANT_READ_DUMP_SHOULD_BE_SKIPPED',
                status: 'completed'
              },
              {
                id: 'agy-search-noise',
                type: 'tool_call',
                name: 'grep_search',
                title: 'Search repo',
                kind: 'search',
                output: 'GIANT_SEARCH_DUMP_SHOULD_BE_SKIPPED',
                status: 'completed'
              },
              {
                id: 'sn1',
                type: 'tool_call',
                name: 'workbench_upsert_stage_note',
                title: 'workbench_upsert_stage_note',
                output: '{"ok":true}',
                status: 'completed'
              }
            ]
          )
        ]
      }
    ]
    const turnsFormatted = formatStageSessionTurnsForCompaction(sampleSessions)
    assert.ok(turnsFormatted.includes('file_change(modified): `app/Services/RuleLockService.php` (+24/-4)'))
    assert.ok(turnsFormatted.includes('vendor/bin/phpunit tests/Unit/RuleLockServiceTest.php'))
    assert.ok(turnsFormatted.includes('OK (5 tests, 44 assertions)'))
    assert.ok(
      turnsFormatted.includes('- command [exit=0]: `npm run typecheck`'),
      'Codex commandExecution (even stdout-less) must be extracted with input command and exitCode'
    )
    assert.ok(
      !turnsFormatted.includes('GIANT_READ_DUMP_SHOULD_BE_SKIPPED'),
      'AGY/ACP kind=read tool dumps must be skipped from compaction artifacts'
    )
    assert.ok(
      !turnsFormatted.includes('GIANT_SEARCH_DUMP_SHOULD_BE_SKIPPED'),
      'AGY/ACP kind=search tool dumps must be skipped from compaction artifacts'
    )
    assert.ok(!turnsFormatted.includes('workbench_upsert_stage_note'))

    const diffBackend: WorktreeDiffResult = {
      ok: true,
      worktreePath: '/tmp/wt/backend-api',
      branch: 'tboat/req-10-be',
      baseBranch: 'main',
      commitSha: '111aaaa',
      changedFiles: ['app/Services/RuleLockService.php'],
      diffText: 'diff --git a/app/Services/RuleLockService.php b/app/Services/RuleLockService.php\n+public function checkLocked(int $ruleId): bool',
      statsSummary: ' app/Services/RuleLockService.php | 28 ++++----',
      truncated: false,
      recentCommits: ['111aaaa feat: rule lock check']
    }
    const diffAdmin: WorktreeDiffResult = {
      ok: true,
      worktreePath: '/tmp/wt/admin-web',
      branch: 'tboat/req-10-fe',
      baseBranch: 'main',
      commitSha: '222bbbb',
      changedFiles: ['src/pages/RuleLockToggle.tsx'],
      diffText: 'diff --git a/src/pages/RuleLockToggle.tsx b/src/pages/RuleLockToggle.tsx\n+disabled={!canEditLockedRule}',
      statsSummary: ' src/pages/RuleLockToggle.tsx | 15 +++++',
      truncated: false,
      recentCommits: ['222bbbb feat: disable save for locked rule']
    }
    const multiDiffText = formatStageWorktreeDiffsForCompaction([diffBackend, diffAdmin, diffBackend])
    assert.ok(multiDiffText.includes('### Repo: backend-api'))
    assert.ok(multiDiffText.includes('### Repo: admin-web'))
    assert.ok(multiDiffText.includes('public function checkLocked(int $ruleId): bool'))
    assert.ok(multiDiffText.includes('disabled={!canEditLockedRule}'))

    // End-to-end engine.compactStageNote + StageNoteStore.replaceBrief({ preserveUserSections: true })
    const capturedTurns: SendTurnParams[] = []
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
        capturedTurns.push(params)
        params.callbacks.onExternalThreadId('ext-compact-1')
        params.callbacks.onEvent({
          type: 'text_delta',
          sessionId: params.sessionId,
          messageId: params.messageId,
          delta: [
            '## 当前方案与关键决策',
            '',
            '- 新建 `coupert_tracking.store_rule_lock_log` 存锁态（Why：零表锁）。',
            '',
            '## 代码变更与接口契约',
            '',
            '- `app/Services/RuleLockService.php::checkLocked()` + `src/pages/RuleLockToggle.tsx`。',
            '',
            '## 验证命令与待办风险',
            '',
            '- 命令：`vendor/bin/phpunit tests/Unit/RuleLockServiceTest.php` -> `OK (5 tests, 44 assertions)`。'
          ].join('\n')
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

    const stageSession = await engine.createSession({
      spaceKey: entSpaceKey,
      title: 'Backend Session',
      agentType: 'codex',
      requirementId: 'req-10',
      requirementCode: 'REQ-10',
      requirementTitle: 'Rule Lock',
      requirementStageId: 'stage-be'
    })
    const internalSessions = (engine as unknown as { sessions: Map<string, LocalSession> }).sessions
    internalSessions.get(stageSession.id)!.messages = sampleSessions[0]!.messages

    const existingNote = makeStageNote()
    const compacted = await engine.compactStageNote({
      requirementId: 'req-10',
      requirementCode: 'REQ-10',
      requirementTitle: 'Rule Lock',
      stageId: 'stage-be',
      stageName: '后端开发',
      existingNote,
      sessionIds: [stageSession.id],
      worktreeDiffs: [diffBackend, diffAdmin],
      preservedUserSectionTitles: ['手工备注'],
      preferredAgentType: 'codex',
      spaceKey: entSpaceKey
    })
    assert.equal(compacted.ok, true)
    assert.equal(capturedTurns.length, 1)
    assert.ok(!capturedTurns[0]!.systemContext?.includes('<= 15s scan'))
    assert.ok(!capturedTurns[0]!.systemContext?.includes('要点**：结论'))
    assert.ok(capturedTurns[0]!.systemContext?.includes('Actionable Engineering Working Memory'))
    assert.ok(capturedTurns[0]!.systemContext?.includes('`## 手工备注`'))
    assert.ok(capturedTurns[0]!.text.includes('vendor/bin/phpunit tests/Unit/RuleLockServiceTest.php'))
    assert.ok(capturedTurns[0]!.text.includes('disabled={!canEditLockedRule}'))

    // Verify StageNoteStore integration: agent writes initial sections, user adds a manual section,
    // then AI reorganize via replaceBrief({ preserveUserSections: true }) preserves user section and refuses locked notes
    const store = new StageNoteStore({ spaceManager })
    await store.replaceBrief(entSpaceKey, {
      requirementId: 'req-10',
      stageId: 'stage-be',
      requirementCode: 'REQ-10',
      stageName: '后端开发',
      updatedBy: 'agent',
      markdown: [
        '## 当前方案与关键决策',
        '',
        '- old agent summary',
        '',
        '## 代码变更与接口契约',
        '',
        '- old changes'
      ].join('\n')
    })
    await store.saveMarkdown(entSpaceKey, {
      requirementId: 'req-10',
      stageId: 'stage-be',
      requirementCode: 'REQ-10',
      stageName: '后端开发',
      markdown: [
        '## 当前方案与关键决策',
        '',
        '- old agent summary',
        '',
        '## 代码变更与接口契约',
        '',
        '- old changes',
        '',
        '## 手工备注',
        '',
        '- 灰度白名单账号：`qa_lock_01`。'
      ].join('\n')
    })

    const saved = await store.replaceBrief(entSpaceKey, {
      requirementId: 'req-10',
      stageId: 'stage-be',
      markdown: compacted.markdown!,
      updatedBy: 'agent',
      preserveUserSections: true
    })
    assert.equal(saved.ok, true)
    assert.ok(saved.preservedUserSections?.includes('手工备注'))
    assert.ok(saved.note?.markdown.includes('qa_lock_01'), 'User-owned section must remain intact')
    assert.ok(saved.note?.markdown.includes('RuleLockServiceTest.php'), 'Agent sections must update')

    // Locking refuses preserveUserSections replaceBrief
    await store.setAiAutoUpdateLocked(entSpaceKey, 'req-10', 'stage-be', true)
    const lockedRes = await store.replaceBrief(entSpaceKey, {
      requirementId: 'req-10',
      stageId: 'stage-be',
      markdown: compacted.markdown!,
      updatedBy: 'agent',
      preserveUserSections: true
    })
    assert.equal(lockedRes.ok, false)
    assert.equal(lockedRes.blocked, 'locked')
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})
