import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { register } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DEFAULT_APP_SETTINGS, SettingsStore } from '../src/main/settings/store.js'
import { SUBAGENT_MCP_TOOL_NAMES } from '../src/shared/knowledge-extraction.js'
import {
  messageHasBlockingPrompt,
  messageHasPendingPrompt,
  sessionMessageSummary
} from '../src/shared/turn-blocks.js'
import type {
  ApprovalOption,
  LocalMessage,
  LocalMessageBlock,
  LocalSession,
  NativeSubagent
} from '../src/shared/types.js'
import { getLocale, setLocale } from '../src/renderer/i18n/index.tsx'
import {
  aggregateFileChangeBlocks,
  formatToolInputRawDisplay,
  formatToolOutputDisplay,
  isOpaqueCiphertext,
  normalizeFileChangePath,
  parseToolInputEntries,
  sanitizeSubagentText,
  SUBAGENT_COLLAB_TOOL_KIND,
  summarizeToolActivity,
  summarizeToolRun,
  type FileChangeBlock
} from '../src/renderer/lib/utils.ts'

// Stub static asset imports (.svg/.css/images) so SubagentList.tsx's pure exported helpers
// can be imported directly under `node --import tsx` without any DOM or bundler setup.
register(
  'data:text/javascript,' +
    encodeURIComponent(
      [
        'export async function load(url, context, nextLoad) {',
        '  if (/\\.(svg|css|png|jpe?g|gif|webp)(\\?.*)?$/i.test(url)) {',
        '    return { format: "module", shortCircuit: true, source: "export default \\"\\";" };',
        '  }',
        '  return nextLoad(url, context);',
        '}'
      ].join('\n')
    )
)

const DEFAULT_APPROVAL_OPTIONS: ApprovalOption[] = [
  { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
  { optionId: 'deny', label: 'Deny', kind: 'reject_once' }
]

async function loadSubagentListHelpers() {
  return import('../src/renderer/components/SubagentList.tsx')
}

async function loadAssistantReplyBlockHelpers() {
  return import('../src/renderer/components/AssistantReplyBlocks.tsx')
}

function makeChildSession(overrides: Partial<LocalSession> = {}): LocalSession {
  const now = new Date().toISOString()
  return {
    id: 'child-sess-1',
    spaceKey: 'personal',
    projectId: null,
    title: 'Child Worker',
    titleSource: 'user',
    agentType: 'codex',
    modelId: 'gpt-5-codex',
    reasoningEffort: 'medium',
    permissionMode: 'accept_edits',
    serviceTier: 'default',
    workspacePath: '/tmp/ws',
    worktreePath: null,
    worktreeBranch: null,
    additionalDirectories: [],
    externalThreadId: null,
    status: 'running',
    pinned: false,
    sessionRole: 'subagent',
    subagentMeta: {
      parentSessionId: 'parent-sess-1',
      parentMessageId: 'parent-msg-1',
      subagentId: 'child-sess-1',
      depth: 1,
      role: 'implementer',
      isolation: 'shared'
    },
    messages: [],
    queuedMessages: [],
    planSteps: [],
    changedFiles: [],
    usage: null,
    lastTurnDurationMs: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. SettingsStore: Orca Subagent Settings Defaults & Clamping
// ═════════════════════════════════════════════════════════════════════════════

test('SettingsStore enforces defaults, clamping, sanitization, persistence, and reset for all 5 Orca subagent settings', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-settings-subagent-'))
  t.after(() => rm(tmpDir, { recursive: true, force: true }))

  assert.equal(DEFAULT_APP_SETTINGS.subagentMaxDepth, 1)
  assert.equal(DEFAULT_APP_SETTINGS.subagentMaxConcurrent, 4)
  assert.equal(DEFAULT_APP_SETTINGS.subagentMaxTotalSpawns, 20)
  assert.equal(DEFAULT_APP_SETTINGS.subagentDefaultWorkspace, 'shared')
  assert.equal(DEFAULT_APP_SETTINGS.subagentAllowCoordinatorApproveOnce, false)

  const store = new SettingsStore(tmpDir)
  const initial = await store.get()
  assert.equal(initial.subagentMaxDepth, 1)
  assert.equal(initial.subagentMaxConcurrent, 4)
  assert.equal(initial.subagentMaxTotalSpawns, 20)
  assert.equal(initial.subagentDefaultWorkspace, 'shared')
  assert.equal(initial.subagentAllowCoordinatorApproveOnce, false)

  // Clamp high out-of-range values
  const clampedHigh = await store.update({
    subagentMaxDepth: 99,
    subagentMaxConcurrent: 42,
    subagentMaxTotalSpawns: 500,
    subagentDefaultWorkspace: 'worktree',
    subagentAllowCoordinatorApproveOnce: true
  })
  assert.equal(clampedHigh.subagentMaxDepth, 2)
  assert.equal(clampedHigh.subagentMaxConcurrent, 8)
  assert.equal(clampedHigh.subagentMaxTotalSpawns, 50)
  assert.equal(clampedHigh.subagentDefaultWorkspace, 'worktree')
  assert.equal(clampedHigh.subagentAllowCoordinatorApproveOnce, true)

  // Clamp low out-of-range values & verify rounding
  const clampedLow = await store.update({
    subagentMaxDepth: 0,
    subagentMaxConcurrent: -3,
    subagentMaxTotalSpawns: 0
  })
  assert.equal(clampedLow.subagentMaxDepth, 1)
  assert.equal(clampedLow.subagentMaxConcurrent, 1)
  assert.equal(clampedLow.subagentMaxTotalSpawns, 1)

  const rounded = await store.update({
    subagentMaxDepth: 1.6,
    subagentMaxConcurrent: 5.4,
    subagentMaxTotalSpawns: 19.7
  })
  assert.equal(rounded.subagentMaxDepth, 2)
  assert.equal(rounded.subagentMaxConcurrent, 5)
  assert.equal(rounded.subagentMaxTotalSpawns, 20)

  // Invalid / non-finite / wrong-type values must preserve previous sanitized base
  const sanitized = await store.update({
    subagentMaxDepth: Number.NaN,
    subagentMaxConcurrent: Number.POSITIVE_INFINITY,
    subagentMaxTotalSpawns: '30' as unknown as number,
    subagentDefaultWorkspace: 'existing' as unknown as 'shared' | 'worktree',
    subagentAllowCoordinatorApproveOnce: 'yes' as unknown as boolean
  })
  assert.equal(sanitized.subagentMaxDepth, 2)
  assert.equal(sanitized.subagentMaxConcurrent, 5)
  assert.equal(sanitized.subagentMaxTotalSpawns, 20)
  assert.equal(sanitized.subagentDefaultWorkspace, 'worktree')
  assert.equal(sanitized.subagentAllowCoordinatorApproveOnce, true)

  // Reload from disk in a fresh SettingsStore instance
  const reloadedStore = new SettingsStore(tmpDir)
  const reloaded = await reloadedStore.get()
  assert.equal(reloaded.subagentMaxDepth, 2)
  assert.equal(reloaded.subagentMaxConcurrent, 5)
  assert.equal(reloaded.subagentMaxTotalSpawns, 20)
  assert.equal(reloaded.subagentDefaultWorkspace, 'worktree')
  assert.equal(reloaded.subagentAllowCoordinatorApproveOnce, true)

  // Reset restores all 5 Orca defaults
  const reset = await reloadedStore.reset()
  assert.equal(reset.subagentMaxDepth, 1)
  assert.equal(reset.subagentMaxConcurrent, 4)
  assert.equal(reset.subagentMaxTotalSpawns, 20)
  assert.equal(reset.subagentDefaultWorkspace, 'shared')
  assert.equal(reset.subagentAllowCoordinatorApproveOnce, false)
})

// ═════════════════════════════════════════════════════════════════════════════
// 2. Shared turn-blocks: mirrored TBoat pendingApprovalCount / pendingQuestionCount
// ═════════════════════════════════════════════════════════════════════════════

test('messageHasPendingPrompt and sessionMessageSummary recognize mirrored TBoat pendingApprovalCount and pendingQuestionCount', () => {
  const now = new Date().toISOString()

  const mirroredApprovalMsg: Pick<LocalMessage, 'blocks' | 'subagents'> = {
    blocks: [{ id: 't1', type: 'text', text: 'Waiting on child approval' }],
    subagents: [
      {
        id: 'tboat-child-1',
        source: 'tboat',
        status: 'waiting_approval',
        pendingApprovalCount: 1,
        pendingQuestionCount: 0,
        blocks: []
      }
    ]
  }
  assert.equal(messageHasPendingPrompt(mirroredApprovalMsg), true)
  assert.equal(
    messageHasBlockingPrompt(mirroredApprovalMsg),
    false,
    'Mirrored TBoat count alone must not mark parent turn itself as blocking'
  )

  const mirroredQuestionMsg: Pick<LocalMessage, 'blocks' | 'subagents'> = {
    blocks: [],
    subagents: [
      {
        id: 'tboat-child-2',
        source: 'tboat',
        status: 'waiting_approval',
        pendingApprovalCount: 0,
        pendingQuestionCount: 2
      }
    ]
  }
  assert.equal(messageHasPendingPrompt(mirroredQuestionMsg), true)
  assert.equal(messageHasBlockingPrompt(mirroredQuestionMsg), false)

  const cleanMirroredMsg: Pick<LocalMessage, 'blocks' | 'subagents'> = {
    blocks: [{ id: 't2', type: 'text', text: 'All clear' }],
    subagents: [
      {
        id: 'tboat-child-3',
        source: 'tboat',
        status: 'running',
        pendingApprovalCount: 0,
        pendingQuestionCount: 0
      }
    ]
  }
  assert.equal(messageHasPendingPrompt(cleanMirroredMsg), false)
  assert.equal(messageHasBlockingPrompt(cleanMirroredMsg), false)

  const approvalSession = {
    messages: [
      {
        id: 'm-appr',
        role: 'assistant',
        createdAt: now,
        blocks: mirroredApprovalMsg.blocks,
        subagents: mirroredApprovalMsg.subagents
      }
    ],
    queuedMessages: []
  } as unknown as LocalSession
  assert.equal(sessionMessageSummary(approvalSession).hasPendingPrompt, true)

  const questionSession = {
    messages: [
      {
        id: 'm-q',
        role: 'assistant',
        createdAt: now,
        blocks: mirroredQuestionMsg.blocks,
        subagents: mirroredQuestionMsg.subagents
      }
    ],
    queuedMessages: []
  } as unknown as LocalSession
  assert.equal(sessionMessageSummary(questionSession).hasPendingPrompt, true)

  const cleanSession = {
    messages: [
      {
        id: 'm-clean',
        role: 'assistant',
        createdAt: now,
        blocks: cleanMirroredMsg.blocks,
        subagents: cleanMirroredMsg.subagents
      }
    ],
    queuedMessages: []
  } as unknown as LocalSession
  assert.equal(sessionMessageSummary(cleanSession).hasPendingPrompt, false)
})

// ═════════════════════════════════════════════════════════════════════════════
// 3. Renderer utils: summarizeToolActivity for all 14 tboat-subagent tools
// ═════════════════════════════════════════════════════════════════════════════

test('summarizeToolActivity formats all 14 tboat-subagent tools, ask_parent question preview, and zh-CN localization without raw "subagents" leaks', (t) => {
  const prevLocale = getLocale()
  t.after(() => {
    setLocale(prevLocale)
  })

  const expectedLabels: Record<string, [string, string]> = {
    subagent_list_engines: ['查看可用引擎', 'List Engines'],
    subagent_spawn: ['启动子 Agent', 'Spawn Subagent'],
    subagent_list: ['列出子 Agent', 'List Subagents'],
    subagent_status: ['查看子 Agent 状态', 'Subagent Status'],
    subagent_wait: ['等待子 Agent', 'Wait Subagents'],
    subagent_read: ['读取子 Agent 轨迹', 'Read Subagent Trace'],
    subagent_send: ['发送子 Agent 指令', 'Send to Subagent'],
    subagent_stop: ['停止子 Agent', 'Stop Subagent'],
    subagent_reply: ['回复子 Agent', 'Reply to Subagent'],
    subagent_ask_parent: ['询问父 Agent', 'Ask Parent'],
    subagent_report_done: ['汇报子任务完成', 'Report Done'],
    subagent_deny_approval: ['拒绝子 Agent 审批', 'Deny Subagent Approval'],
    subagent_approve_once: ['单次放行子 Agent', 'Approve Subagent Once'],
    subagent_keep_open: ['保持子 Agent 运行', 'Keep Subagent Open']
  }

  assert.equal(SUBAGENT_MCP_TOOL_NAMES.length, 14)

  // Chinese locale
  setLocale('zh-CN')
  for (const toolName of SUBAGENT_MCP_TOOL_NAMES) {
    const res = summarizeToolActivity(`mcp_tboat-subagent_${toolName}`, undefined, 'other', '{}')
    assert.equal(
      res.verb,
      expectedLabels[toolName]![0],
      `Expected Chinese verb for ${toolName}`
    )
    assert.equal(res.category, 'tool')
  }

  // subagent_ask_parent question preview (direct input AND call_mcp_tool wrapper)
  const askDirectZh = summarizeToolActivity(
    'mcp_tboat-subagent_subagent_ask_parent',
    'Ask Parent',
    'other',
    JSON.stringify({ question: 'Should we return HTTP 422 or 400?' })
  )
  assert.equal(askDirectZh.verb, '询问父 Agent')
  assert.equal(askDirectZh.target, 'Should we return HTTP 422 or 400?')

  const askWrappedZh = summarizeToolActivity(
    'call_mcp_tool',
    'call_mcp_tool',
    'execute',
    JSON.stringify({
      ServerName: 'tboat-subagent',
      ToolName: 'subagent_ask_parent',
      Arguments: JSON.stringify({ question: 'Use Redis or in-memory cache?' })
    })
  )
  assert.equal(askWrappedZh.verb, '询问父 Agent')
  assert.equal(askWrappedZh.target, 'Use Redis or in-memory cache?')

  // Multi-ID wait uses Chinese "3 个子 Agent" with NO raw "subagents" leak
  const waitMultiZh = summarizeToolActivity(
    'mcp_tboat-subagent_subagent_wait',
    undefined,
    'other',
    JSON.stringify({ subagent_ids: ['s-1', 's-2', 's-3'] })
  )
  assert.equal(waitMultiZh.verb, '等待子 Agent')
  assert.equal(waitMultiZh.target, '3 个子 Agent')
  assert.equal(/subagents/i.test(waitMultiZh.target), false, 'Must not leak English "subagents" in zh-CN')

  // Single-ID wait shows the single ID directly
  const waitSingleZh = summarizeToolActivity(
    'mcp_tboat-subagent_subagent_wait',
    undefined,
    'other',
    JSON.stringify({ subagent_ids: ['child-only-1'] })
  )
  assert.equal(waitSingleZh.target, 'child-only-1')

  // Spawn formats "title (engine)" and "title (engine · model)" cleanly
  const spawnZh = summarizeToolActivity(
    'mcp_tboat-subagent_subagent_spawn',
    undefined,
    'other',
    JSON.stringify({ title: 'API Auditor', engine: 'codex' })
  )
  assert.equal(spawnZh.verb, '启动子 Agent')
  assert.equal(spawnZh.target, 'API Auditor (codex)')

  const spawnWithModelZh = summarizeToolActivity(
    'mcp_tboat-subagent_subagent_spawn',
    undefined,
    'other',
    JSON.stringify({ title: 'API Auditor', engine: 'codex', model: 'gpt-5.4' })
  )
  assert.equal(spawnWithModelZh.verb, '启动子 Agent')
  assert.equal(spawnWithModelZh.target, 'API Auditor (codex · gpt-5.4)')

  // English locale
  setLocale('en')
  for (const toolName of SUBAGENT_MCP_TOOL_NAMES) {
    const res = summarizeToolActivity(`mcp__tboat_subagent__${toolName}`, undefined, 'other', '{}')
    assert.equal(
      res.verb,
      expectedLabels[toolName]![1],
      `Expected English verb for ${toolName}`
    )
  }

  const waitMultiEn = summarizeToolActivity(
    'mcp_tboat-subagent_subagent_wait',
    undefined,
    'other',
    JSON.stringify({ subagent_ids: ['s-1', 's-2', 's-3'] })
  )
  assert.equal(waitMultiEn.verb, 'Wait Subagents')
  assert.equal(waitMultiEn.target, '3 subagents')

  const approveOnceEn = summarizeToolActivity(
    'mcp_tboat-subagent_subagent_approve_once',
    undefined,
    'other',
    JSON.stringify({ approval_id: 'appr-42' })
  )
  assert.equal(approveOnceEn.verb, 'Approve Subagent Once')
  assert.equal(approveOnceEn.target, 'appr-42')
})

// ═════════════════════════════════════════════════════════════════════════════
// 4. SubagentList pure helpers: status, live preview, waiting_parent & nested prompts
// ═════════════════════════════════════════════════════════════════════════════

test('SubagentList pure helpers resolve status precedence, waiting_parent preview, and nested native subagent prompts', async (t) => {
  const prevLocale = getLocale()
  t.after(() => {
    setLocale(prevLocale)
  })
  setLocale('zh-CN')

  const {
    formatSubagentStatus,
    getSubagentAllBlocks,
    getSubagentLivePreview,
    getSubagentPendingPrompts,
    isSubagentActiveStatus,
    isSubagentCompletedStatus,
    isSubagentErrorStatus,
    isSubagentNeedsInputStatus,
    isSubagentRunningStatus,
    resolveEffectiveSubagentStatus
  } = await loadSubagentListHelpers()

  const now = new Date().toISOString()

  // 1. Nested native subagent prompts inside a TBoat child session are extracted by getSubagentPendingPrompts
  const nestedApprovalChild = makeChildSession({
    status: 'running',
    messages: [
      {
        id: 'c-msg-1',
        role: 'assistant',
        createdAt: now,
        blocks: [
          {
            id: 'c-tool-1',
            type: 'tool_call',
            name: 'read_file',
            title: 'Read auth.ts',
            status: 'completed'
          },
          {
            id: 'c-appr-done',
            type: 'approval',
            approvalId: 'appr-old',
            title: 'Resolved approval',
            summary: 'echo done',
            options: DEFAULT_APPROVAL_OPTIONS,
            status: 'approved'
          }
        ],
        subagents: [
          {
            id: 'nested-native-1',
            source: 'native',
            status: 'requires_action',
            blocks: [
              {
                id: 'nested-appr-1',
                type: 'approval',
                approvalId: 'appr-nested-1',
                subagentId: 'nested-native-1',
                title: 'Run nested git status',
                summary: 'git status',
                options: DEFAULT_APPROVAL_OPTIONS,
                status: 'pending'
              },
              {
                id: 'nested-q-1',
                type: 'ask_question',
                questionId: 'q-nested-1',
                subagentId: 'nested-native-1',
                title: 'Target env',
                question: 'Deploy to staging?',
                options: [],
                allowFreeText: true,
                status: 'pending'
              }
            ]
          }
        ]
      }
    ]
  })
  const tboatAgentBase: NativeSubagent = {
    id: nestedApprovalChild.id,
    source: 'tboat',
    status: 'running'
  }
  const allBlocks = getSubagentAllBlocks(tboatAgentBase, nestedApprovalChild)
  assert.equal(allBlocks.length, 4, 'getSubagentAllBlocks must include both direct and nested subagent blocks')

  const nestedPrompts = getSubagentPendingPrompts(tboatAgentBase, nestedApprovalChild)
  assert.equal(nestedPrompts.pendingApprovals.length, 1)
  assert.equal(nestedPrompts.pendingApprovals[0]?.approvalId, 'appr-nested-1')
  assert.equal(nestedPrompts.pendingQuestions.length, 1)
  assert.equal(nestedPrompts.pendingQuestions[0]?.questionId, 'q-nested-1')
  assert.equal(resolveEffectiveSubagentStatus(tboatAgentBase, nestedApprovalChild), 'requires_action')
  assert.equal(
    getSubagentLivePreview(tboatAgentBase, nestedApprovalChild, true),
    '等待审批：Run nested git status'
  )
  assert.equal(
    getSubagentLivePreview(tboatAgentBase, nestedApprovalChild, false),
    'Needs approval: Run nested git status'
  )

  // 2. Mirrored pendingApprovalCount / pendingQuestionCount resolves to requires_action even without loaded childSession
  assert.equal(
    resolveEffectiveSubagentStatus({
      id: 'mirrored-1',
      source: 'tboat',
      status: 'running',
      pendingApprovalCount: 1
    }),
    'requires_action'
  )
  assert.equal(
    resolveEffectiveSubagentStatus({
      id: 'mirrored-2',
      source: 'tboat',
      status: 'running',
      pendingQuestionCount: 1
    }),
    'requires_action'
  )

  // 3. waiting_parent precedence: beats childSession.status === 'running' AND its preview beats running tool calls!
  const runningChildWithTool = makeChildSession({
    status: 'running',
    messages: [
      {
        id: 'c-msg-run',
        role: 'assistant',
        createdAt: now,
        blocks: [
          {
            id: 'c-running-tc',
            type: 'tool_call',
            name: 'mcp_tboat-subagent_subagent_ask_parent',
            title: 'Ask Parent',
            status: 'running',
            input: JSON.stringify({ question: 'Use v1 or v2 API?' })
          }
        ]
      }
    ]
  })
  const waitingParentAgent: NativeSubagent = {
    id: runningChildWithTool.id,
    source: 'tboat',
    status: 'running',
    pendingParentQuestion: {
      questionId: 'pq-1',
      question: 'Should we keep backwards compatibility with v1?\nExtra detail line',
      options: ['Keep v1', 'Drop v1'],
      createdAt: now
    }
  }
  assert.equal(
    resolveEffectiveSubagentStatus(waitingParentAgent, runningChildWithTool),
    'waiting_parent',
    'pendingParentQuestion must take precedence over childSession.status === running'
  )
  assert.equal(
    getSubagentLivePreview(waitingParentAgent, runningChildWithTool, true),
    '询问父 Agent：Should we keep backwards compatibility with v1?'
  )
  assert.equal(
    getSubagentLivePreview(waitingParentAgent, runningChildWithTool, false),
    'Asking parent: Should we keep backwards compatibility with v1?'
  )

  // Human approval still takes higher precedence than waiting_parent!
  const humanBlockedAndWaitingParent: NativeSubagent = {
    ...waitingParentAgent,
    pendingApprovalCount: 1
  }
  assert.equal(
    resolveEffectiveSubagentStatus(humanBlockedAndWaitingParent, runningChildWithTool),
    'requires_action'
  )

  // 4. Live preview fallback order: pending question -> running tool -> text -> completed tool -> active thinking -> error -> message -> description
  const questionOnlyAgent: NativeSubagent = {
    id: 'nat-q',
    source: 'native',
    status: 'requires_action',
    blocks: [
      {
        id: 'qb-1',
        type: 'ask_question',
        questionId: 'q-1',
        title: 'Choose option',
        question: 'SQLite or Postgres?',
        options: [],
        allowFreeText: true,
        status: 'pending'
      }
    ]
  }
  assert.equal(getSubagentLivePreview(questionOnlyAgent, null, true), '等待回复：SQLite or Postgres?')
  assert.equal(getSubagentLivePreview(questionOnlyAgent, null, false), 'Needs answer: SQLite or Postgres?')

  const textAndThinkingAgent: NativeSubagent = {
    id: 'nat-txt',
    source: 'native',
    status: 'running',
    blocks: [
      { id: 'th-1', type: 'thinking', text: 'Inspecting files', done: false },
      { id: 'tx-1', type: 'text', text: 'First line\nFinal summary line' }
    ]
  }
  assert.equal(getSubagentLivePreview(textAndThinkingAgent, null, true), 'Final summary line')

  const thinkingOnlyAgent: NativeSubagent = {
    id: 'nat-th',
    source: 'native',
    status: 'running',
    blocks: [{ id: 'th-empty', type: 'thinking', text: '   ', done: false }]
  }
  assert.equal(getSubagentLivePreview(thinkingOnlyAgent, null, true), '正在思考…')
  assert.equal(getSubagentLivePreview(thinkingOnlyAgent, null, false), 'Thinking…')

  const errorChild = makeChildSession({ status: 'error', lastError: 'Process exited 1' })
  assert.equal(
    resolveEffectiveSubagentStatus({ id: errorChild.id, source: 'tboat', status: 'running' }, errorChild),
    'errored'
  )
  assert.equal(
    getSubagentLivePreview({ id: errorChild.id, source: 'tboat', status: 'running' }, errorChild, false),
    'Process exited 1'
  )

  // Terminal agent.status preserved when idle childSession has messages
  const idleChild = makeChildSession({
    status: 'idle',
    messages: [{ id: 'm1', role: 'assistant', createdAt: now, blocks: [] }]
  })
  assert.equal(
    resolveEffectiveSubagentStatus({ id: idleChild.id, source: 'tboat', status: 'cancelled' }, idleChild),
    'cancelled'
  )
  assert.equal(
    resolveEffectiveSubagentStatus({ id: idleChild.id, source: 'tboat', status: 'running' }, idleChild),
    'completed'
  )

  // Status predicates & labels
  assert.equal(formatSubagentStatus('waiting_parent', true), '等待父 Agent')
  assert.equal(formatSubagentStatus('waiting_parent', false), 'Waiting parent')
  assert.equal(isSubagentRunningStatus('pendingInit'), true)
  assert.equal(isSubagentNeedsInputStatus('waiting_approval'), true)
  assert.equal(isSubagentActiveStatus('waiting_parent'), true)
  assert.equal(isSubagentActiveStatus('completed'), false)
  assert.equal(isSubagentErrorStatus('errored'), true)
  assert.equal(isSubagentCompletedStatus('end_turn'), true)
})

// ═════════════════════════════════════════════════════════════════════════════
// 5. FileChangeStrip aggregation: path normalization, deduplication & +/- sums
// ═════════════════════════════════════════════════════════════════════════════

test('aggregateFileChangeBlocks deduplicates by normalized path, preserves order, sums +/- lines, and tracks edit counts', async () => {
  const replyHelpers = await loadAssistantReplyBlockHelpers()
  assert.equal(
    replyHelpers.aggregateFileChangeBlocks,
    aggregateFileChangeBlocks,
    'AssistantReplyBlocks must re-export aggregateFileChangeBlocks'
  )

  assert.equal(normalizeFileChangePath('  ./tests\\Feature//NativeAppMcpTest.php/  '), 'tests/Feature/NativeAppMcpTest.php')
  assert.equal(normalizeFileChangePath('/Users/dev/app//src/index.ts'), '/Users/dev/app/src/index.ts')

  const repeatedBlocks: FileChangeBlock[] = [
    {
      id: 'fc-1',
      type: 'file_change',
      path: './tests/Feature/NativeAppMcpTest.php',
      kind: 'added',
      additions: 12,
      deletions: 0
    },
    {
      id: 'fc-2',
      type: 'file_change',
      path: 'tests/Feature/NativeAppMcpTest.php',
      kind: 'modified',
      additions: 5,
      deletions: 2
    },
    {
      id: 'fc-3',
      type: 'file_change',
      path: 'tests\\Feature\\NativeAppMcpTest.php',
      kind: 'modified',
      additions: 3,
      deletions: 1
    },
    {
      id: 'fc-4',
      type: 'file_change',
      path: 'tests/Feature//NativeAppMcpTest.php',
      kind: 'modified',
      additions: 4,
      deletions: 3
    }
  ]

  const singleAgg = aggregateFileChangeBlocks(repeatedBlocks)
  assert.equal(singleAgg.uniqueCount, 1)
  assert.equal(singleAgg.totalEdits, 4)
  assert.equal(singleAgg.additions, 24)
  assert.equal(singleAgg.deletions, 6)
  assert.equal(singleAgg.files.length, 1)
  assert.equal(singleAgg.files[0]?.id, 'fc-1')
  assert.equal(singleAgg.files[0]?.path, 'tests/Feature/NativeAppMcpTest.php')
  assert.equal(singleAgg.files[0]?.kind, 'added')
  assert.equal(singleAgg.files[0]?.editCount, 4)
  assert.equal(singleAgg.files[0]?.additions, 24)
  assert.equal(singleAgg.files[0]?.deletions, 6)

  // Multiple unique files preserve first-seen order and handle deletion + invalid numbers safely
  const multiAgg = aggregateFileChangeBlocks([
    { id: 'm1', type: 'file_change', path: 'src/a.ts', kind: 'modified', additions: 10, deletions: 4 },
    { id: 'm2', type: 'file_change', path: 'src/b.ts', kind: 'added', additions: 8, deletions: 0 },
    { id: 'm3', type: 'file_change', path: 'src/a.ts', kind: 'modified', additions: Number.NaN, deletions: 2 },
    { id: 'm4', type: 'file_change', path: 'src/c.ts', kind: 'modified', additions: 1, deletions: -5 },
    { id: 'm5', type: 'file_change', path: 'src/b.ts', kind: 'deleted', additions: 0, deletions: 8 }
  ])
  assert.equal(multiAgg.uniqueCount, 3)
  assert.equal(multiAgg.totalEdits, 5)
  assert.deepEqual(
    multiAgg.files.map((f) => ({
      path: f.path,
      kind: f.kind,
      editCount: f.editCount,
      additions: f.additions,
      deletions: f.deletions
    })),
    [
      { path: 'src/a.ts', kind: 'modified', editCount: 2, additions: 10, deletions: 6 },
      { path: 'src/b.ts', kind: 'deleted', editCount: 2, additions: 8, deletions: 8 },
      { path: 'src/c.ts', kind: 'modified', editCount: 1, additions: 1, deletions: 0 }
    ]
  )
  assert.equal(multiAgg.additions, 19)
  assert.equal(multiAgg.deletions, 14)

  // Empty array returns empty totals
  const emptyAgg = aggregateFileChangeBlocks([])
  assert.equal(emptyAgg.uniqueCount, 0)
  assert.equal(emptyAgg.totalEdits, 0)
  assert.equal(emptyAgg.files.length, 0)
})

// ═════════════════════════════════════════════════════════════════════════════
// 6. Codex native subagent_collab timeline rendering & ciphertext scrubbing
// ═════════════════════════════════════════════════════════════════════════════

test('summarizeToolActivity and summarizeToolRun handle subagent_collab cleanly and strip Fernet ciphertext', (t) => {
  const prevLocale = getLocale()
  t.after(() => {
    setLocale(prevLocale)
  })

  const sampleCiphertext = 'gAAAAABpX8kQ9r2mN5vT0wL4yJ6cH8bF1dE3aZ7uI9oP2qR4sW6xV8=='

  assert.equal(isOpaqueCiphertext(sampleCiphertext), true)
  assert.equal(isOpaqueCiphertext('gAAAAABshort'), false)
  assert.equal(isOpaqueCiphertext('Delegate subagent: uri_support'), false)
  assert.equal(sanitizeSubagentText(sampleCiphertext), '')
  assert.equal(sanitizeSubagentText(`Line 1\n${sampleCiphertext}\nLine 2`), 'Line 1\nLine 2')

  setLocale('zh-CN')
  const spawnZh = summarizeToolActivity(
    'collabAgentToolCall',
    '委派子 Agent：uri_support',
    SUBAGENT_COLLAB_TOOL_KIND,
    JSON.stringify({ prompt: sampleCiphertext })
  )
  assert.equal(spawnZh.category, 'subagent')
  assert.equal(spawnZh.verb, '委派子 Agent')
  assert.equal(spawnZh.target, 'uri_support')

  const msgCipherTargetZh = summarizeToolActivity(
    'collabAgentToolCall',
    `向子 Agent 发送消息：${sampleCiphertext}`,
    SUBAGENT_COLLAB_TOOL_KIND,
    JSON.stringify({ receiver: '/root/mcp_verify', message: sampleCiphertext })
  )
  assert.equal(msgCipherTargetZh.category, 'subagent')
  assert.equal(msgCipherTargetZh.verb, '向子 Agent 发送消息')
  assert.equal(msgCipherTargetZh.target, 'mcp_verify')

  const fallbackVerbZh = summarizeToolActivity(
    'collabAgentToolCall',
    sampleCiphertext,
    SUBAGENT_COLLAB_TOOL_KIND,
    JSON.stringify({ action: 'followupTask', target: '/root/uri_support' })
  )
  assert.equal(fallbackVerbZh.category, 'subagent')
  assert.equal(fallbackVerbZh.verb, '向子 Agent 追加任务')
  assert.equal(fallbackVerbZh.target, 'uri_support')

  // Expanded tool details must never expose raw Fernet ciphertext
  assert.equal(parseToolInputEntries(JSON.stringify({ prompt: sampleCiphertext })), null)
  assert.equal(formatToolInputRawDisplay(JSON.stringify({ prompt: sampleCiphertext })), '')
  assert.equal(formatToolInputRawDisplay(sampleCiphertext), '')
  assert.equal(formatToolOutputDisplay(sampleCiphertext), '')
  const mixedOutput = formatToolOutputDisplay(
    JSON.stringify({ status: 'completed', message: sampleCiphertext })
  )
  assert.equal(mixedOutput.includes('gAAAAAB'), false, 'Mixed JSON output must strip ciphertext fields')
  assert.ok(mixedOutput.includes('completed'))
  assert.deepEqual(
    parseToolInputEntries(JSON.stringify({ target: 'uri_support', prompt: sampleCiphertext })),
    [{ key: 'target', value: 'uri_support' }]
  )

  // TurnProcessFold / ToolActivityGroup summary counts subagent_collab cleanly alongside commands
  const mixedTools: Array<Extract<LocalMessageBlock, { type: 'tool_call' }>> = [
    {
      id: 'tc-cmd-1',
      type: 'tool_call',
      name: 'exec_command',
      title: 'Run command: npm test',
      kind: 'execute',
      status: 'completed'
    },
    {
      id: 'tc-collab-1',
      type: 'tool_call',
      name: 'collabAgentToolCall',
      title: '委派子 Agent：uri_support',
      kind: SUBAGENT_COLLAB_TOOL_KIND,
      status: 'completed'
    },
    {
      id: 'tc-collab-2',
      type: 'tool_call',
      name: 'collabAgentToolCall',
      title: '向子 Agent 发送消息：mcp_verify',
      kind: SUBAGENT_COLLAB_TOOL_KIND,
      status: 'completed'
    }
  ]

  const runSummaryZh = summarizeToolRun(mixedTools, false)
  assert.equal(runSummaryZh.dominantCategory, 'subagent')
  assert.equal(runSummaryZh.summary, '运行了 1 条命令、调度了 2 次子 Agent')

  setLocale('en')
  const runSummaryEn = summarizeToolRun(mixedTools, false)
  assert.equal(runSummaryEn.dominantCategory, 'subagent')
  assert.equal(runSummaryEn.summary, 'Ran 1 command and coordinated 2 subagent actions')

  const liveCollabEn = summarizeToolRun(
    [
      {
        id: 'tc-collab-live',
        type: 'tool_call',
        name: 'collabAgentToolCall',
        title: 'Delegate subagent: /root/uri_support',
        kind: SUBAGENT_COLLAB_TOOL_KIND,
        status: 'running'
      }
    ],
    true
  )
  assert.equal(liveCollabEn.dominantCategory, 'subagent')
  assert.equal(liveCollabEn.summary, 'Coordinating 1 subagent action')
  assert.equal(liveCollabEn.latestLabel, 'uri_support')
})

// ═════════════════════════════════════════════════════════════════════════════
// 7. Subagent observability helpers: workspace isolation, post-turn active, ciphertext guard
// ═════════════════════════════════════════════════════════════════════════════

test('SubagentList observability helpers surface workspace isolation, background-after-parent-turn status, and filter ciphertext', async (t) => {
  const prevLocale = getLocale()
  t.after(() => {
    setLocale(prevLocale)
  })

  const {
    formatBackgroundAfterParentLabel,
    formatSubagentWorkspaceHint,
    formatSubagentWorkspaceLabel,
    getSubagentLivePreview,
    isParentTurnLiveForMessage,
    isSubagentActiveAfterParentTurn,
    resolveSubagentWorkspaceInfo,
    subagentDisplayTitle
  } = await loadSubagentListHelpers()

  const sampleCiphertext = 'gAAAAABn9mK2pL4qR6sT8uV0wX2yZ4aB6cD8eF0gH2iJ4kL6mN8o=='

  // 1. Workspace isolation detection: Worktree vs Shared
  const worktreeChild = makeChildSession({
    workspacePath: '/tmp/repo-wt-1',
    worktreePath: '/tmp/repo-wt-1',
    worktreeBranch: 'tboat/subagent-auth',
    subagentMeta: {
      parentSessionId: 'parent-sess-1',
      parentMessageId: 'parent-msg-1',
      subagentId: 'child-wt-1',
      depth: 1,
      role: 'implementer',
      isolation: 'worktree'
    }
  })
  const wtInfo = resolveSubagentWorkspaceInfo(
    { id: worktreeChild.id, source: 'tboat', status: 'running' },
    worktreeChild
  )
  assert.equal(wtInfo.mode, 'worktree')
  assert.equal(wtInfo.branch, 'tboat/subagent-auth')
  assert.equal(wtInfo.workspacePath, '/tmp/repo-wt-1')
  assert.equal(formatSubagentWorkspaceLabel(wtInfo, 'zh-CN'), 'Worktree · tboat/subagent-auth')
  assert.equal(formatSubagentWorkspaceLabel(wtInfo, 'en'), 'Worktree · tboat/subagent-auth')
  assert.ok(formatSubagentWorkspaceHint(wtInfo, 'zh-CN').includes('独立 Git Worktree 隔离目录'))
  assert.ok(formatSubagentWorkspaceHint(wtInfo, 'en').includes('Isolated git worktree'))

  const sharedChild = makeChildSession({
    workspacePath: '/tmp/shared-repo',
    worktreePath: null,
    worktreeBranch: null
  })
  const sharedInfo = resolveSubagentWorkspaceInfo(
    { id: sharedChild.id, source: 'tboat', status: 'running' },
    sharedChild
  )
  assert.equal(sharedInfo.mode, 'shared')
  assert.equal(sharedInfo.branch, null)
  assert.equal(sharedInfo.workspacePath, '/tmp/shared-repo')
  assert.equal(formatSubagentWorkspaceLabel(sharedInfo, 'zh-CN'), '共享目录')
  assert.equal(formatSubagentWorkspaceLabel(sharedInfo, 'en'), 'Shared')
  assert.ok(formatSubagentWorkspaceHint(sharedInfo, 'zh-CN').includes('/tmp/shared-repo'))

  const nativeShared = resolveSubagentWorkspaceInfo({
    id: 'codex-sub-1',
    source: 'native',
    agentType: 'codex',
    cwd: '/tmp/parent-dir',
    status: 'running'
  })
  assert.equal(nativeShared.mode, 'shared')
  assert.equal(nativeShared.workspacePath, '/tmp/parent-dir')

  // Shared TBoat child inside a parent git worktree inherits worktreePath/worktreeBranch from parent
  // but has isolation: 'shared' and no personalWorktree -> MUST still report 'shared' with branch: null
  const sharedChildInParentWorktree = makeChildSession({
    workspacePath: '/tmp/parent-wt',
    worktreePath: '/tmp/parent-wt',
    worktreeBranch: 'feat/parent-worktree',
    personalWorktree: undefined,
    subagentMeta: {
      parentSessionId: 'parent-sess-1',
      parentMessageId: 'parent-msg-1',
      subagentId: 'child-shared-in-wt',
      depth: 1,
      role: 'reviewer',
      isolation: 'shared'
    }
  })
  const sharedInWtInfo = resolveSubagentWorkspaceInfo(
    { id: sharedChildInParentWorktree.id, source: 'tboat', status: 'running', worktreeBranch: 'feat/parent-worktree' },
    sharedChildInParentWorktree
  )
  assert.equal(sharedInWtInfo.mode, 'shared')
  assert.equal(sharedInWtInfo.branch, null)
  assert.equal(sharedInWtInfo.workspacePath, '/tmp/parent-wt')
  assert.equal(formatSubagentWorkspaceLabel(sharedInWtInfo, 'zh-CN'), '共享目录')
  assert.equal(formatSubagentWorkspaceLabel(sharedInWtInfo, 'en'), 'Shared')

  // Native subagent inside a worktree ownerSession must NEVER inherit ownerSession's worktree branch
  const worktreeOwnerSession = makeChildSession({
    id: 'owner-wt',
    sessionRole: 'primary',
    subagentMeta: null,
    workspacePath: '/tmp/owner-wt',
    worktreePath: '/tmp/owner-wt',
    worktreeBranch: 'feat/owner-branch',
    personalWorktree: {
      root: '/tmp/owner-wt',
      branch: 'feat/owner-branch',
      sourcePath: '/tmp/repo',
      baseCommit: 'abc1234',
      createdAt: new Date().toISOString()
    }
  })
  const nativeInOwnerWtFromList = resolveSubagentWorkspaceInfo(
    { id: 'codex-sub-2', source: 'native', agentType: 'codex', status: 'running' },
    null
  )
  const nativeInOwnerWtFromInspector = resolveSubagentWorkspaceInfo(
    { id: 'codex-sub-2', source: 'native', agentType: 'codex', status: 'running' },
    null,
    worktreeOwnerSession
  )
  assert.equal(nativeInOwnerWtFromList.mode, 'shared')
  assert.equal(nativeInOwnerWtFromList.branch, null)
  assert.equal(nativeInOwnerWtFromInspector.mode, 'shared')
  assert.equal(nativeInOwnerWtFromInspector.branch, null)
  assert.equal(nativeInOwnerWtFromInspector.workspacePath, '/tmp/owner-wt')

  // Explicit native worktreeBranch still displays as isolated worktree
  const nativeExplicitWt = resolveSubagentWorkspaceInfo(
    {
      id: 'codex-sub-3',
      source: 'native',
      agentType: 'codex',
      worktreeBranch: 'codex/isolated-wt',
      cwd: '/tmp/codex-wt',
      status: 'running'
    },
    null,
    worktreeOwnerSession
  )
  assert.equal(nativeExplicitWt.mode, 'worktree')
  assert.equal(nativeExplicitWt.branch, 'codex/isolated-wt')

  // Parent-turn live detection for SubagentInspectorPanel wiring (latest completed vs live vs history)
  const now = new Date().toISOString()
  const completedMsg: LocalMessage = {
    id: 'msg-latest',
    role: 'assistant',
    createdAt: now,
    blocks: [{ id: 't1', type: 'text', text: 'Done' }]
  }
  const earlierMsg: LocalMessage = {
    id: 'msg-earlier',
    role: 'assistant',
    createdAt: now,
    blocks: [{ id: 't0', type: 'text', text: 'Earlier' }]
  }
  const runningToolMsg: LocalMessage = {
    id: 'msg-running-tool',
    role: 'assistant',
    createdAt: now,
    blocks: [{ id: 'tc1', type: 'tool_call', name: 'exec', title: 'Run', status: 'running' }]
  }
  const idleParentSession = makeChildSession({
    id: 'parent-idle',
    sessionRole: 'primary',
    subagentMeta: null,
    status: 'idle',
    messages: [earlierMsg, completedMsg]
  })
  assert.equal(
    isParentTurnLiveForMessage(idleParentSession, completedMsg),
    false,
    'Latest completed turn on idle session must report parentTurnLive = false'
  )
  assert.equal(
    isParentTurnLiveForMessage(idleParentSession, earlierMsg),
    false,
    'Earlier historical message must report parentTurnLive = false'
  )
  const runningParentSession = makeChildSession({
    id: 'parent-running',
    sessionRole: 'primary',
    subagentMeta: null,
    status: 'running',
    messages: [earlierMsg, completedMsg]
  })
  assert.equal(isParentTurnLiveForMessage(runningParentSession, completedMsg), true)
  assert.equal(isParentTurnLiveForMessage(runningParentSession, earlierMsg), false)
  const compactingParentSession = makeChildSession({
    id: 'parent-compacting',
    sessionRole: 'primary',
    subagentMeta: null,
    status: 'running',
    compactionStartedAt: now,
    compactionAuto: false,
    messages: [completedMsg]
  })
  assert.equal(isParentTurnLiveForMessage(compactingParentSession, completedMsg), false)
  const idleWithRunningToolSession = makeChildSession({
    id: 'parent-tool-running',
    sessionRole: 'primary',
    subagentMeta: null,
    status: 'idle',
    messages: [runningToolMsg]
  })
  assert.equal(isParentTurnLiveForMessage(idleWithRunningToolSession, runningToolMsg), true)

  // 2. Background / unclosed subagent detection after parent turn ends
  assert.equal(isSubagentActiveAfterParentTurn('running', true), false)
  assert.equal(isSubagentActiveAfterParentTurn('waiting_parent', true), false)
  assert.equal(isSubagentActiveAfterParentTurn('requires_action', true), false)
  assert.equal(isSubagentActiveAfterParentTurn('running', false), true)
  assert.equal(isSubagentActiveAfterParentTurn('pendingInit', false), true)
  assert.equal(isSubagentActiveAfterParentTurn('waiting_parent', false), true)
  assert.equal(isSubagentActiveAfterParentTurn('requires_action', false), true)
  assert.equal(isSubagentActiveAfterParentTurn('waiting_approval', false), true)
  assert.equal(isSubagentActiveAfterParentTurn('completed', false), false)
  assert.equal(isSubagentActiveAfterParentTurn('errored', false), false)
  assert.equal(isSubagentActiveAfterParentTurn('shutdown', false), false)

  assert.equal(formatBackgroundAfterParentLabel('running', 'zh-CN'), '后台运行中（主流程已结束）')
  assert.equal(formatBackgroundAfterParentLabel('running', 'en'), 'Still running after parent turn')
  assert.equal(formatBackgroundAfterParentLabel('requires_action', 'zh-CN'), '待确认（主流程已结束）')
  assert.equal(formatBackgroundAfterParentLabel('requires_action', 'en'), 'Needs input after parent turn')
  assert.equal(formatBackgroundAfterParentLabel('waiting_parent', 'zh-CN'), '等待父 Agent（主流程已结束）')
  assert.equal(formatBackgroundAfterParentLabel('waiting_parent', 'en'), 'Waiting parent after parent turn')

  // 3. Ciphertext guard in preview and native display title
  const ciphertextAgent: NativeSubagent = {
    id: 'codex-enc-1',
    source: 'native',
    agentType: 'codex',
    title: sampleCiphertext,
    description: sampleCiphertext,
    message: sampleCiphertext,
    status: 'running',
    blocks: [{ id: 'txt-enc', type: 'text', text: sampleCiphertext }]
  }
  assert.equal(getSubagentLivePreview(ciphertextAgent, null, true), '')
  assert.equal(subagentDisplayTitle(ciphertextAgent, 'Task 1'), 'Task 1')

  const mixedCiphertextAgent: NativeSubagent = {
    id: 'codex-enc-2',
    source: 'native',
    agentType: 'codex',
    title: '/root/uri_support',
    message: sampleCiphertext,
    description: 'Verify MCP URI support',
    status: 'running',
    blocks: []
  }
  assert.equal(subagentDisplayTitle(mixedCiphertextAgent, 'Fallback'), 'uri_support')
  assert.equal(
    getSubagentLivePreview(mixedCiphertextAgent, null, false),
    'Verify MCP URI support',
    'Encrypted message must be skipped in favor of clean description'
  )
})

test('resolveSubagentModelInfo resolves catalog display names, variantMap efforts, and native inherit fallbacks', async () => {
  const { resolveSubagentModelInfo } = await loadSubagentListHelpers()
  const modelCatalog = {
    antigravity: {
      agentType: 'antigravity' as const,
      defaultModelId: 'MODEL_PLACEHOLDER_M26',
      fetchedAt: new Date().toISOString(),
      models: [
        {
          id: 'MODEL_PLACEHOLDER_M26',
          displayName: 'Gemini 4 Neon',
          isDefault: true,
          efforts: ['low', 'medium', 'high', 'xhigh'] as const,
          defaultEffort: 'high' as const,
          variantMap: {
            high: 'MODEL_PLACEHOLDER_M26_HIGH',
            xhigh: 'MODEL_PLACEHOLDER_M26_XHIGH'
          }
        }
      ]
    },
    codex: {
      agentType: 'codex' as const,
      defaultModelId: 'gpt-5.4',
      fetchedAt: new Date().toISOString(),
      models: [
        {
          id: 'gpt-5.4',
          displayName: 'GPT-5.4',
          isDefault: true,
          efforts: ['low', 'medium', 'high', 'xhigh'] as const,
          defaultEffort: 'medium' as const
        }
      ]
    }
  }

  // 1. TBoat subagent maps opaque catalog ID to displayName + effort
  const agyChild = makeChildSession({
    agentType: 'antigravity',
    modelId: 'MODEL_PLACEHOLDER_M26',
    reasoningEffort: 'xhigh'
  })
  const agyInfo = resolveSubagentModelInfo(
    { source: 'tboat', agentType: 'antigravity', model: 'MODEL_PLACEHOLDER_M26', reasoningEffort: 'xhigh' },
    agyChild,
    modelCatalog as never
  )
  assert.equal(agyInfo.modelDisplayName, 'Gemini 4 Neon')
  assert.equal(agyInfo.compactLabel, 'Gemini 4 Neon · Extra High')
  assert.equal(agyInfo.fullLabel, 'Antigravity · Gemini 4 Neon · Extra High')
  assert.equal(agyInfo.hint, 'Antigravity · Gemini 4 Neon (MODEL_PLACEHOLDER_M26) · Extra High')

  // 2. Concrete variantMap ID resolves both displayName and effort even without childSession
  const variantInfo = resolveSubagentModelInfo(
    { source: 'native', agentType: 'antigravity', model: 'MODEL_PLACEHOLDER_M26_HIGH' },
    null,
    modelCatalog as never
  )
  assert.equal(variantInfo.modelDisplayName, 'Gemini 4 Neon')
  assert.equal(variantInfo.reasoningEffort, 'high')
  assert.equal(variantInfo.compactLabel, 'Gemini 4 Neon · High')

  // 3. Native subagent with "inherit" or omitted model resolves from parentSession
  const parentSession = {
    agentType: 'codex' as const,
    modelId: 'gpt-5.4',
    reasoningEffort: 'high' as const
  }
  const inheritedNative = resolveSubagentModelInfo(
    { source: 'native', agentType: 'codex', model: 'inherit' },
    null,
    modelCatalog as never,
    parentSession
  )
  assert.equal(inheritedNative.modelDisplayName, 'GPT-5.4')
  assert.equal(inheritedNative.compactLabel, 'GPT-5.4 · High')
  assert.equal(inheritedNative.fullLabel, 'Codex · GPT-5.4 · High')

  // 4. TBoat subagent without model does NOT inherit unrelated parent model; falls back to engine name
  const legacyTboat = resolveSubagentModelInfo(
    { source: 'tboat', agentType: 'antigravity' },
    null,
    modelCatalog as never,
    parentSession
  )
  assert.equal(legacyTboat.modelDisplayName, null)
  assert.equal(legacyTboat.compactLabel, 'Antigravity')
  assert.equal(legacyTboat.fullLabel, 'Antigravity')
})
