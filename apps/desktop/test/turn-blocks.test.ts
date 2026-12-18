import assert from 'node:assert/strict'
import test from 'node:test'
import { COMPUTER_TOOL_DEFINITIONS } from '../src/shared/computer-tools.js'
import {
  extractConclusionMarkdown,
  splitTurnProcessAndConclusion
} from '../src/shared/turn-blocks.js'
import type { LocalMessageBlock } from '../src/shared/types.js'
import { setLocale, t } from '../src/renderer/i18n/index.js'
import { summarizeToolActivity, summarizeToolRun } from '../src/renderer/lib/utils.js'

test('splitTurnProcessAndConclusion keeps intermediate narration visible while running and folds once settled with conclusion', () => {
  const blocks: LocalMessageBlock[] = [
    { id: 't1', type: 'text', text: '我会在内置浏览器打开链接，查看这个飞书页面并总结内容。' },
    { id: 'tc1', type: 'tool_call', name: 'browser_open_url', status: 'completed' },
    { id: 'tc2', type: 'tool_call', name: 'browser_snapshot', status: 'completed' },
    { id: 't2', type: 'text', text: '中间分析一下结果...' },
    { id: 'tc3', type: 'tool_call', name: 'web_search', status: 'running' },
    { id: 't3', type: 'text', text: '最终总结：\n1. 核心结论 A\n2. 核心结论 B' }
  ]

  // While still running: keep intermediate narration visible in-flow (do NOT fold yet)
  const live = splitTurnProcessAndConclusion(blocks, true)
  assert.equal(live.settled, false)
  assert.equal(live.shouldFoldProcess, false)
  assert.deepEqual(
    live.processBlocks.map((b) => b.id),
    ['t1', 'tc1', 'tc2', 't2', 'tc3']
  )
  assert.deepEqual(
    live.finalBlocks.map((b) => b.id),
    ['t3']
  )

  // Even after isTurnRunning flips false, an in-flight tool still prevents premature folding
  const stillRunningTool = splitTurnProcessAndConclusion(blocks, false)
  assert.equal(stillRunningTool.settled, false)
  assert.equal(stillRunningTool.shouldFoldProcess, false)

  // Once settled with final conclusion: fold the entire process up to last tool call, leaving only final conclusion
  const settledBlocks = blocks.map((b) =>
    b.id === 'tc3' && b.type === 'tool_call' ? { ...b, status: 'failed' as const } : b
  )
  const done = splitTurnProcessAndConclusion(settledBlocks, false)
  assert.equal(done.settled, true)
  assert.equal(done.shouldFoldProcess, true)
  assert.deepEqual(
    done.processBlocks.map((b) => b.id),
    ['t1', 'tc1', 'tc2', 't2', 'tc3']
  )
  assert.deepEqual(
    done.finalBlocks.map((b) => b.id),
    ['t3']
  )
  assert.equal(extractConclusionMarkdown(settledBlocks), '最终总结：\n1. 核心结论 A\n2. 核心结论 B')

  // Settled WITHOUT any trailing conclusion text (e.g., aborted or failed after tool calls): do NOT hide intermediate text
  const withoutConclusion = splitTurnProcessAndConclusion(settledBlocks.slice(0, 5), false)
  assert.equal(withoutConclusion.settled, true)
  assert.equal(withoutConclusion.shouldFoldProcess, false)
  assert.deepEqual(withoutConclusion.finalBlocks, [])
})

test('splitTurnProcessAndConclusion keeps plain replies, single thinking/tool lines, and pending prompts visible outside the fold', () => {
  // Plain text reply
  const plain = splitTurnProcessAndConclusion([{ id: 't1', type: 'text', text: '你好！' }], false)
  assert.equal(plain.shouldFoldProcess, false)
  assert.equal(plain.finalBlocks.length, 1)

  // Single thinking block + final text (already 1 collapsed line, avoid double fold)
  const singleThink = splitTurnProcessAndConclusion(
    [
      { id: 'th1', type: 'thinking', text: 'reasoning', done: true },
      { id: 't1', type: 'text', text: 'Answer' }
    ],
    false
  )
  assert.equal(singleThink.shouldFoldProcess, false)
  assert.equal(singleThink.processBlocks.length, 1)
  assert.equal(singleThink.finalBlocks.length, 1)

  // Single tool call preceded by whitespace-only text + final text -> still avoid double fold
  const singleTool = splitTurnProcessAndConclusion(
    [
      { id: 'blank', type: 'text', text: '   ' },
      { id: 'tc1', type: 'tool_call', name: 'browser_open_url', status: 'completed' },
      { id: 't1', type: 'text', text: 'Done!' }
    ],
    false
  )
  assert.equal(singleTool.shouldFoldProcess, false)
  assert.equal(singleTool.processBlocks.length, 1)
  assert.equal(singleTool.finalBlocks.length, 1)

  // Narration text + single tool call + final text -> SHOULD fold so narration is tucked away
  const narratedSingleTool = splitTurnProcessAndConclusion(
    [
      { id: 't0', type: 'text', text: '我去打开看看' },
      { id: 'tc1', type: 'tool_call', name: 'browser_open_url', status: 'completed' },
      { id: 't1', type: 'text', text: '页面结论如下' }
    ],
    false
  )
  assert.equal(narratedSingleTool.shouldFoldProcess, true)
  assert.deepEqual(
    narratedSingleTool.processBlocks.map((b) => b.id),
    ['t0', 'tc1']
  )
  assert.deepEqual(
    narratedSingleTool.finalBlocks.map((b) => b.id),
    ['t1']
  )

  // Pending approval with no prior tools must NEVER fold
  const pendingApproval = splitTurnProcessAndConclusion(
    [
      { id: 't0', type: 'text', text: '需要确认' },
      {
        id: 'ap1',
        type: 'approval',
        approvalId: 'a1',
        title: 'Run shell',
        status: 'pending'
      }
    ],
    false
  )
  assert.equal(pendingApproval.settled, false)
  assert.equal(pendingApproval.shouldFoldProcess, false)

  // Prior tool chain + pending approval stay unfolded while waiting for user input
  const toolsThenPendingApproval = splitTurnProcessAndConclusion(
    [
      { id: 'th1', type: 'thinking', text: 'check repo', done: true },
      { id: 'tc1', type: 'tool_call', name: 'rg', status: 'completed' },
      { id: 't0', type: 'text', text: '需要您批准执行命令' },
      {
        id: 'ap1',
        type: 'approval',
        approvalId: 'a1',
        title: 'Run git fetch',
        status: 'pending'
      }
    ],
    true
  )
  assert.equal(toolsThenPendingApproval.settled, false)
  assert.equal(toolsThenPendingApproval.shouldFoldProcess, false)
  assert.deepEqual(
    toolsThenPendingApproval.processBlocks.map((b) => b.id),
    ['th1', 'tc1']
  )
  assert.deepEqual(
    toolsThenPendingApproval.finalBlocks.map((b) => b.id),
    ['t0', 'ap1']
  )
})

test('splitTurnProcessAndConclusion preserves consecutive trailing conclusion blocks and ignores file_change', () => {
  const blocks: LocalMessageBlock[] = [
    { id: 'th1', type: 'thinking', text: 'plan', done: true },
    { id: 'tc1', type: 'tool_call', name: 'edit_file', status: 'completed' },
    { id: 'fc1', type: 'file_change', path: 'a.ts', status: 'modified', additions: 5, deletions: 1 },
    { id: 't1', type: 'text', text: '第一段结论' },
    { id: 't2', type: 'text', text: '第二段结论' }
  ]

  const res = splitTurnProcessAndConclusion(blocks, false)
  assert.equal(res.shouldFoldProcess, true)
  assert.deepEqual(
    res.processBlocks.map((b) => b.id),
    ['th1', 'tc1']
  )
  assert.deepEqual(
    res.finalBlocks.map((b) => b.id),
    ['t1', 't2']
  )
  assert.equal(extractConclusionMarkdown(blocks), '第一段结论\n\n第二段结论')
})

test('summarizeToolActivity never hijacks shell, file, phantom, or 3rd-party MCP tools as computer use', () => {
  setLocale('en')

  const rgCmd = summarizeToolActivity(
    'commandExecution',
    'Run Command · rg computer_click apps/',
    'commandExecution',
    'rg computer_click apps/'
  )
  assert.equal(rgCmd.category, 'command')

  const agyShell = summarizeToolActivity(
    'run_command',
    'rg computer_click apps/',
    'execute',
    JSON.stringify({ CommandLine: 'rg computer_click apps/' })
  )
  assert.equal(agyShell.category, 'command')

  const readFile = summarizeToolActivity(
    'read_file',
    'Read computer_use.test.ts',
    'read',
    JSON.stringify({ path: 'apps/desktop/test/computer_use.test.ts' })
  )
  assert.equal(readFile.category, 'read')

  const editFile = summarizeToolActivity(
    'edit_file',
    'Edit computer_helper.swift',
    'edit',
    JSON.stringify({ path: 'apps/desktop/native/computer_helper.swift' })
  )
  assert.equal(editFile.category, 'edit')

  const thirdPartyDirect = summarizeToolActivity(
    'mcp_acme_get_computer_info',
    'acme.get_computer_info',
    'mcpToolCall',
    JSON.stringify({ host: 'mac' })
  )
  assert.equal(thirdPartyDirect.category, 'tool')

  const thirdPartyWrapped = summarizeToolActivity(
    'call_mcp_tool',
    'call_mcp_tool',
    'execute',
    JSON.stringify({ ServerName: 'acme', ToolName: 'computer_click', Arguments: { app: 'Finder' } })
  )
  assert.equal(thirdPartyWrapped.category, 'tool')

  for (const phantom of ['computer_snapshot', 'computer_terminate']) {
    const res = summarizeToolActivity(phantom, phantom, 'execute', '{}')
    assert.notEqual(res.category, 'computer', `phantom tool ${phantom} must not match computer`)
  }
})

test('summarizeToolActivity resolves all 17 canonical computer_* tools across locales and schemas', () => {
  try {
    assert.equal(COMPUTER_TOOL_DEFINITIONS.length, 17)

    for (const locale of ['en', 'zh-CN', 'zh-TW', 'ja', 'fr', 'ar'] as const) {
      setLocale(locale)
      for (const def of COMPUTER_TOOL_DEFINITIONS) {
        const direct = summarizeToolActivity(def.name, def.name, 'execute', '{}')
        assert.equal(direct.category, 'computer')
        assert.equal(direct.verb, t(def.i18nKey))

        const prefixed = summarizeToolActivity(
          `mcp_tboat-computer_${def.name}`,
          `Computer Use · ${def.defaultLabel}`,
          'execute',
          '{}'
        )
        assert.equal(prefixed.category, 'computer')
        assert.equal(prefixed.verb, t(def.i18nKey))

        const codexStyle = summarizeToolActivity(
          'mcpToolCall',
          `Computer Use · ${def.defaultLabel}`,
          'mcpToolCall',
          '{}'
        )
        assert.equal(codexStyle.category, 'computer')
        assert.equal(codexStyle.verb, t(def.i18nKey))
      }
    }

    // Verify secondary_action is accurately translated in zh-CN (not "右键菜单操作")
    setLocale('zh-CN')
    const secAction = summarizeToolActivity(
      'computer_secondary_action',
      'Computer Use · Secondary Action',
      'execute',
      JSON.stringify({ app: 'Finder', elementIndex: 5, action: 'AXShowMenu' })
    )
    assert.equal(secAction.verb, '辅助操作')
    assert.equal(secAction.target, 'Finder · #5 · AXShowMenu')

    // Legacy persisted zh-CN title dynamically re-localizes when switching to English or Japanese
    setLocale('ja')
    const legacyPersisted = summarizeToolActivity(
      'mcpToolCall',
      '桌面操控 · 右键菜单操作 (Chrome (Canary))',
      'mcpToolCall',
      JSON.stringify({ app: 'Chrome (Canary)', elementIndex: 9, action: 'AXPress' })
    )
    assert.equal(legacyPersisted.category, 'computer')
    assert.equal(legacyPersisted.verb, t('chat.tools.computer.secondary_action'))
    assert.equal(legacyPersisted.target, 'Chrome (Canary) · #9 · AXPress')

    // Parenthesized app name without input JSON does not duplicate app name
    setLocale('en')
    const parenOnly = summarizeToolActivity(
      'mcpToolCall',
      'Computer Use · Click Element (Chrome (Canary))',
      'mcpToolCall'
    )
    assert.equal(parenOnly.category, 'computer')
    assert.equal(parenOnly.verb, 'Click Element')
    assert.equal(parenOnly.target, 'Chrome (Canary)')

    // Bare "Computer Use" / "桌面操控" title falls back cleanly
    const bare = summarizeToolActivity('mcpToolCall', 'Computer Use', 'mcpToolCall')
    assert.equal(bare.category, 'computer')
    assert.equal(bare.verb, 'Computer Use')

    // Schema-accurate target extraction across tool kinds
    assert.equal(
      summarizeToolActivity(
        'computer_scroll',
        'computer_scroll',
        'execute',
        JSON.stringify({ app: 'Safari', direction: 'down', elementIndex: 8 })
      ).target,
      'Safari · down · #8'
    )
    assert.equal(
      summarizeToolActivity(
        'computer_drag',
        'computer_drag',
        'execute',
        JSON.stringify({ app: 'Finder', fromElementIndex: 3, toElementIndex: 9 })
      ).target,
      'Finder · #3 → #9'
    )
    assert.equal(
      summarizeToolActivity(
        'computer_drag',
        'computer_drag',
        'execute',
        JSON.stringify({ app: 'Finder', fromX: 10, fromY: 20, toX: 100, toY: 200 })
      ).target,
      'Finder · (10, 20) → (100, 200)'
    )
    assert.equal(
      summarizeToolActivity(
        'computer_click',
        'computer_click',
        'execute',
        JSON.stringify({ app: 'Finder', x: 120.4, y: 240.6 })
      ).target,
      'Finder · (120, 241)'
    )
    assert.equal(
      summarizeToolActivity(
        'computer_wait',
        'computer_wait',
        'execute',
        JSON.stringify({ app: 'Safari', enabled: 'Submit' })
      ).target,
      'Safari · Submit'
    )
    assert.equal(
      summarizeToolActivity(
        'computer_permissions',
        'computer_permissions',
        'execute',
        JSON.stringify({ id: 'accessibility' })
      ).target,
      'accessibility'
    )
    assert.equal(
      summarizeToolActivity(
        'computer_hotkey',
        'computer_hotkey',
        'execute',
        JSON.stringify({ app: 'Safari', key: 'Cmd+L' })
      ).target,
      'Safari · Cmd+L'
    )
  } finally {
    setLocale('en')
  }
})

test('summarizeToolRun tie-breaker only chooses among tied top categories and preserves clean continuation casing', () => {
  type ToolCallBlock = Extract<LocalMessageBlock, { type: 'tool_call' }>
  const mk = (
    id: string,
    name: string,
    kind: string,
    status: ToolCallBlock['status'] = 'completed'
  ): ToolCallBlock => ({
    id,
    type: 'tool_call',
    name,
    kind,
    status
  })

  try {
    setLocale('en')

    // 3 command + 3 read + 1 computer: computer is NOT tied for topCount (3), so dominantCategory must be 'tool'
    const tieWithoutComputer = summarizeToolRun([
      mk('1', 'run_command', 'command'),
      mk('2', 'run_command', 'command'),
      mk('3', 'run_command', 'command'),
      mk('4', 'read_file', 'read'),
      mk('5', 'read_file', 'read'),
      mk('6', 'read_file', 'read'),
      mk('7', 'computer_click', 'execute')
    ])
    assert.equal(tieWithoutComputer.dominantCategory, 'tool')
    assert.equal(tieWithoutComputer.hasComputer, true)
    assert.equal(tieWithoutComputer.hasBrowser, false)

    // Live turn: 1 completed browser + 1 running computer + 1 running command -> browser is not running,
    // so live tie is between computer (1) and command (1) -> dominantCategory must be 'computer' while hasBrowser remains true
    const liveTie = summarizeToolRun(
      [
        mk('1', 'browser_open_url', 'mcpToolCall', 'completed'),
        mk('2', 'computer_click', 'execute', 'running'),
        mk('3', 'run_command', 'command', 'running')
      ],
      true
    )
    assert.equal(liveTie.dominantCategory, 'computer')
    assert.equal(liveTie.hasBrowser, true)
    assert.equal(liveTie.hasComputer, true)

    // Live turn with no currently running tool calls produces empty summary cleanly
    const liveIdle = summarizeToolRun([mk('1', 'read_file', 'read', 'completed')], true)
    assert.equal(liveIdle.summary, '')
    assert.equal(liveIdle.dominantCategory, 'tool')

    // Continuation capitalization in en, fr, it never corrupts "Computer Use"
    const readAndComputer: ToolCallBlock[] = [
      mk('1', 'read_file', 'read'),
      mk('2', 'computer_click', 'execute')
    ]
    for (const locale of ['en', 'fr', 'it'] as const) {
      setLocale(locale)
      const res = summarizeToolRun(readAndComputer)
      assert.equal(
        res.summary.includes('computer Use'),
        false,
        `locale ${locale} corrupted casing: ${res.summary}`
      )
    }
    setLocale('en')
    assert.equal(summarizeToolRun(readAndComputer).summary, 'Read 1 file and controlled desktop apps')
    setLocale('fr')
    assert.equal(
      summarizeToolRun(readAndComputer).summary,
      '1 fichier lu et a contrôlé des apps de bureau'
    )
    setLocale('it')
    assert.equal(
      summarizeToolRun(readAndComputer).summary,
      'Letto 1 file e ha controllato app desktop'
    )
  } finally {
    setLocale('en')
  }
})
