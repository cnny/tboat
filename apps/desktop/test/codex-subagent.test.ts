import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  CODEX_COLLAB_TOOL_NAME,
  CODEX_SUBAGENT_COLLAB_BLOCK_KIND,
  CodexAppServerAdapter,
  extractCodexSubagentTargetLabel,
  formatCodexCollabToolTitle,
  isOpaqueFernetCiphertext,
  sanitizeCodexSubagentText
} from '../src/main/agents/codex-adapter.js'
import { getMainLocale, setMainLocale } from '../src/main/i18n.js'
import { DEFAULT_APP_SETTINGS } from '../src/main/settings/store.js'
import type { AgentStreamEvent } from '../src/shared/types.js'

const SAMPLE_FERNET_TOKEN = 'gAAAAABn8x7kL9pQ2rS4tU6vW8xY0zA1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tU'
const SAMPLE_FERNET_PADDED_SINGLE = `${SAMPLE_FERNET_TOKEN}=`
const SAMPLE_FERNET_PADDED_DOUBLE = `${SAMPLE_FERNET_TOKEN}==`
const SAMPLE_FERNET_TRUNCATED_ELLIPSIS = `${SAMPLE_FERNET_TOKEN}…`
const SAMPLE_FERNET_TRUNCATED_DOTS = `${SAMPLE_FERNET_TOKEN}...`

async function waitFor(fn: () => boolean, timeoutMs = 3_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

test('Codex subagent text helpers filter Fernet ciphertext, extract leaf names, and localize collab titles', (t) => {
  const prevLocale = getMainLocale()
  t.after(() => {
    setMainLocale(prevLocale)
  })

  assert.equal(isOpaqueFernetCiphertext(SAMPLE_FERNET_TOKEN), true)
  assert.equal(isOpaqueFernetCiphertext(`  ${SAMPLE_FERNET_TOKEN}  `), true)
  assert.equal(isOpaqueFernetCiphertext(SAMPLE_FERNET_PADDED_SINGLE), true)
  assert.equal(isOpaqueFernetCiphertext(SAMPLE_FERNET_PADDED_DOUBLE), true)
  assert.equal(isOpaqueFernetCiphertext(SAMPLE_FERNET_TRUNCATED_ELLIPSIS), true)
  assert.equal(isOpaqueFernetCiphertext(SAMPLE_FERNET_TRUNCATED_DOTS), true)
  assert.equal(isOpaqueFernetCiphertext('Audit URI support'), false)

  assert.equal(sanitizeCodexSubagentText(SAMPLE_FERNET_TOKEN), undefined)
  assert.equal(sanitizeCodexSubagentText(SAMPLE_FERNET_PADDED_SINGLE), undefined)
  assert.equal(sanitizeCodexSubagentText(SAMPLE_FERNET_PADDED_DOUBLE), undefined)
  assert.equal(sanitizeCodexSubagentText(SAMPLE_FERNET_TRUNCATED_ELLIPSIS), undefined)
  assert.equal(sanitizeCodexSubagentText(SAMPLE_FERNET_TRUNCATED_DOTS), undefined)
  assert.equal(sanitizeCodexSubagentText(`  ${SAMPLE_FERNET_PADDED_DOUBLE}\n`), undefined)
  assert.equal(
    sanitizeCodexSubagentText(
      `Clean line\n${SAMPLE_FERNET_PADDED_DOUBLE}\n${SAMPLE_FERNET_TRUNCATED_ELLIPSIS}\nSecond clean line`
    ),
    'Clean line\nSecond clean line'
  )
  assert.equal(sanitizeCodexSubagentText('  Audit URI support  '), 'Audit URI support')

  assert.equal(extractCodexSubagentTargetLabel('/root/uri_support'), 'uri_support')
  assert.equal(extractCodexSubagentTargetLabel('/root/team/mcp_verify'), 'mcp_verify')
  assert.equal(extractCodexSubagentTargetLabel('Audit API / DB schema'), 'Audit API / DB schema')
  assert.equal(extractCodexSubagentTargetLabel(SAMPLE_FERNET_TOKEN), null)
  assert.equal(extractCodexSubagentTargetLabel(SAMPLE_FERNET_PADDED_DOUBLE), null)
  assert.equal(extractCodexSubagentTargetLabel(SAMPLE_FERNET_TRUNCATED_DOTS), null)

  setMainLocale('zh-CN')
  assert.equal(
    formatCodexCollabToolTitle('spawnAgent', ['/root/uri_support']),
    '委派子 Agent：uri_support'
  )
  assert.equal(
    formatCodexCollabToolTitle('sendInput', ['/root/mcp_verify']),
    '向子 Agent 发送消息：mcp_verify'
  )
  assert.equal(
    formatCodexCollabToolTitle('followupTask', ['/root/uri_support']),
    '向子 Agent 追加任务：uri_support'
  )
  assert.equal(
    formatCodexCollabToolTitle('wait', ['/root/uri_support', '/root/mcp_verify']),
    '等待子 Agent 完成：uri_support, mcp_verify'
  )
  assert.equal(
    formatCodexCollabToolTitle('closeAgent', ['/root/preview_vue']),
    '关闭子 Agent：preview_vue'
  )
  assert.equal(
    formatCodexCollabToolTitle('wait', ['/root/a', '/root/b', '/root/c', '/root/d']),
    '等待子 Agent 完成：a, b, c 等 +1 个'
  )

  setMainLocale('en')
  assert.equal(
    formatCodexCollabToolTitle('spawnAgent', ['/root/uri_support']),
    'Delegate subagent: uri_support'
  )
  assert.equal(
    formatCodexCollabToolTitle('sendInput', ['/root/mcp_verify']),
    'Message subagent: mcp_verify'
  )
  assert.equal(
    formatCodexCollabToolTitle('followupTask', ['/root/uri_support']),
    'Follow up with subagent: uri_support'
  )
  assert.equal(formatCodexCollabToolTitle('wait', []), 'Wait for subagent')
  assert.equal(
    formatCodexCollabToolTitle('wait', ['/root/a', '/root/b', '/root/c', '/root/d']),
    'Wait for subagent: a, b, c (+1)'
  )
})

test('Codex sibling interacted/sendInput/followupTask never overwrites parentSubagentId or flips terminal sibling back to running', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-sibling-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })
  const fakeCodex = path.join(tmpDir, 'fake-codex-sibling.cjs')

  await writeFile(
    fakeCodex,
    [
      `#!${process.execPath}`,
      "const readline = require('node:readline');",
      `const CIPHER = ${JSON.stringify(SAMPLE_FERNET_PADDED_DOUBLE)};`,
      `const CIPHER_TRUNC = ${JSON.stringify(SAMPLE_FERNET_TRUNCATED_ELLIPSIS)};`,
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'let turnSeq = 0;',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "thread/start") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "parent-thr" } } });',
      '  if (msg.method === "thread/resume") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId } } });',
      '  if (msg.method === "thread/unsubscribe") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "turn/start") {',
      '    turnSeq += 1;',
      '    const turnId = `pt-${turnSeq}`;',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });',
      '    if (turnSeq === 1) {',
      '      // Parent spawns two top-level siblings: preview_vue and mcp_verify',
      '      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thr-preview", name: "/root/preview_vue", model: "gpt-5.4", status: { type: "active", activeFlags: [] }, source: { subAgent: { thread_spawn: { parent_thread_id: "parent-thr", agent_path: "/root/preview_vue" } } } } } });',
      '      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thr-mcp", name: "/root/mcp_verify", model: "gpt-5.4", status: { type: "active", activeFlags: [] }, source: { subAgent: { thread_spawn: { parent_thread_id: "parent-thr", agent_path: "/root/mcp_verify" } } } } } });',
      '      // preview_vue runs and completes its live turn',
      '      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-preview", turn: { id: "pv-t1" } } });',
      '      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-preview", turn: { id: "pv-t1", status: "completed" } } });',
      '      // mcp_verify runs, spawns a REAL grandchild, AND interacts with completed sibling preview_vue',
      '      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-mcp", turn: { id: "mv-t1" } } });',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "thr-mcp", item: { id: "gc-spawn", type: "collabAgentToolCall", tool: "spawnAgent", prompt: "Inspect helper", receiverThreadIds: ["thr-grandchild"], agentsStates: { "thr-grandchild": { status: "running" } } } } });',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "thr-mcp", item: { id: "sib-act-1", type: "subAgentActivity", agentThreadId: "thr-preview", kind: "interacted", agentPath: "/root/preview_vue", model: "gpt-5.4" } } });',
      '      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-mcp", item: { id: "sib-send-1", type: "collabAgentToolCall", tool: "sendInput", prompt: CIPHER, receiverThreadIds: ["thr-preview"], agentsStates: { "thr-preview": { status: "running", message: CIPHER } } } } });',
      '      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-mcp", item: { id: "sib-follow-1", type: "collabAgentToolCall", tool: "followupTask", prompt: "Check preview", receiverThreadIds: ["thr-preview"], agentsStates: { "thr-preview": { status: "running", message: "Verified preview output" } } } } });',
      '      // Finish grandchild and mcp_verify cleanly',
      '      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-grandchild", turn: { id: "gc-t1" } } });',
      '      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-grandchild", turn: { id: "gc-t1", status: "completed" } } });',
      '      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-mcp", turn: { id: "mv-t1", status: "completed" } } });',
      '      setTimeout(() => {',
      '        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "parent-thr", turn: { id: turnId, status: "completed" } } });',
      '      }, 20);',
      '      return;',
      '    }',
      '    // Turn 2: real live turn/started on preview_vue DOES transition it back to running and then completed',
      '    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-preview", turn: { id: "pv-t2" } } });',
      '    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-preview", turn: { id: "pv-t2", status: "completed" } } });',
      '    setTimeout(() => {',
      '      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "parent-thr", turn: { id: turnId, status: "completed" } } });',
      '    }, 20);',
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
  await adapter.sendTurn({
    sessionId: 'codex-sibling-s1',
    messageId: 'msg-sib-1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'Run siblings',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => events.push(ev) }
  })

  const previewUpdates = events.filter(
    (e): e is Extract<AgentStreamEvent, { type: 'subagent_updated' }> =>
      e.type === 'subagent_updated' && e.agent.id === 'thr-preview'
  )
  assert.ok(previewUpdates.length >= 2)
  // 1. NEVER reparented under sibling thr-mcp
  assert.equal(
    previewUpdates.some((e) => Boolean(e.agent.parentSubagentId)),
    false,
    'Completed sibling must never be reparented under messaging sibling'
  )
  // 2. NEVER flipped back to running after reaching completed during Turn 1
  const completedIdx = previewUpdates.findIndex((e) => e.agent.status === 'completed')
  assert.ok(completedIdx >= 0)
  assert.equal(
    previewUpdates.slice(completedIdx + 1).some((e) => e.agent.status === 'running'),
    false,
    'Sibling interacted/sendInput/followupTask must not flip completed sibling back to running'
  )
  // 3. Ciphertext message filtered while clean message preserved
  assert.equal(
    previewUpdates.some(
      (e) =>
        (e.agent.message && e.agent.message.includes('gAAAAAB')) ||
        (e.agent.description && e.agent.description.includes('gAAAAAB'))
    ),
    false,
    'Fernet ciphertext must never leak into NativeSubagent fields'
  )
  assert.ok(
    previewUpdates.some((e) => e.agent.message === 'Verified preview output'),
    'Clean non-ciphertext message from collabAgentToolCall should still propagate'
  )

  // 4. Genuine grandchild spawned by thr-mcp MUST keep parentSubagentId = thr-mcp
  const grandchildUpdates = events.filter(
    (e): e is Extract<AgentStreamEvent, { type: 'subagent_updated' }> =>
      e.type === 'subagent_updated' && e.agent.id === 'thr-grandchild'
  )
  assert.ok(grandchildUpdates.length >= 1)
  assert.equal(grandchildUpdates[0]?.agent.parentSubagentId, 'thr-mcp')

  // 5. Child-thread collab items must NOT emit parent-timeline blocks
  assert.equal(
    events.some(
      (e) => e.type === 'tool_call_started' && !e.subagentId && e.kind === CODEX_SUBAGENT_COLLAB_BLOCK_KIND
    ),
    false,
    'Child-thread collab items must not emit parent-timeline collab blocks'
  )

  // 6. Runtime must now be idle (no stuck running child leaking runtime!)
  const rt = (adapter as unknown as { runtimes: Map<string, unknown> }).runtimes.get('codex-sibling-s1')
  assert.ok(rt)
  assert.equal(
    (adapter as unknown as { isRuntimeIdle: (r: unknown) => boolean }).isRuntimeIdle(rt),
    true,
    'Runtime must become idle once all siblings complete without being flipped back to running'
  )

  // Turn 2: real live turn/started on thr-preview DOES transition it to running -> completed
  const turn2StartIdx = events.length
  await adapter.sendTurn({
    sessionId: 'codex-sibling-s1',
    messageId: 'msg-sib-2',
    cwd: ws,
    externalThreadId: 'parent-thr',
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'Re-run preview',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => events.push(ev) }
  })
  const turn2PreviewStatuses = events
    .slice(turn2StartIdx)
    .filter(
      (e): e is Extract<AgentStreamEvent, { type: 'subagent_updated' }> =>
        e.type === 'subagent_updated' && e.agent.id === 'thr-preview'
    )
    .map((e) => e.agent.status)
  assert.deepEqual(turn2PreviewStatuses, ['running', 'completed'])
})

test('Codex parent-thread collabAgentToolCall and uncovered subAgentActivity emit localized subagent_collab blocks without Fernet ciphertext or duplicates', async (t) => {
  const prevLocale = getMainLocale()
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-collab-obs-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })
  const fakeCodex = path.join(tmpDir, 'fake-codex-obs.cjs')

  await writeFile(
    fakeCodex,
    [
      `#!${process.execPath}`,
      "const readline = require('node:readline');",
      `const CIPHER = ${JSON.stringify(SAMPLE_FERNET_PADDED_DOUBLE)};`,
      `const CIPHER_TRUNC = ${JSON.stringify(SAMPLE_FERNET_TRUNCATED_ELLIPSIS)};`,
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'let turnSeq = 0;',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "thread/start") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "obs-parent" } } });',
      '  if (msg.method === "thread/resume") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId } } });',
      '  if (msg.method === "thread/unsubscribe") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "turn/start") {',
      '    turnSeq += 1;',
      '    const turnId = `obs-t-${turnSeq}`;',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });',
      '    const suffix = String(turnSeq);',
      '    const uriThr = `thr-uri-${suffix}`;',
      '    const mcpThr = `thr-mcp-${suffix}`;',
      '    const soloThr = `thr-solo-${suffix}`;',
      '    // Register /root/uri_support & /root/mcp_verify titles via thread/started',
      '    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: uriThr, name: "/root/uri_support", status: { type: "active", activeFlags: [] }, source: { subAgent: { thread_spawn: { parent_thread_id: "obs-parent", agent_path: "/root/uri_support" } } } } } });',
      '    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: mcpThr, name: "/root/mcp_verify", status: { type: "active", activeFlags: [] }, source: { subAgent: { thread_spawn: { parent_thread_id: "obs-parent", agent_path: "/root/mcp_verify" } } } } } });',
      '    // 1. spawnAgent with Fernet ciphertext prompt',
      '    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "obs-parent", turnId, item: { id: `col-spawn-${suffix}`, type: "collabAgentToolCall", tool: "spawnAgent", prompt: CIPHER, model: "gpt-5.4", receiverThreadIds: [uriThr], agentsStates: { [uriThr]: { status: "running", message: CIPHER } } } } });',
      '    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "obs-parent", turnId, item: { id: `col-spawn-${suffix}`, type: "collabAgentToolCall", tool: "spawnAgent", prompt: CIPHER, status: "completed", receiverThreadIds: [uriThr], agentsStates: { [uriThr]: { status: "running", message: CIPHER } } } } });',
      '    // Redundant subAgentActivity(started) for already-covered uriThr must NOT duplicate block',
      '    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "obs-parent", turnId, item: { id: `act-dup-${suffix}`, type: "subAgentActivity", agentThreadId: uriThr, kind: "started", agentPath: "/root/uri_support" } } });',
      '    // 2. sendInput to mcp_verify with ciphertext prompt',
      '    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "obs-parent", turnId, item: { id: `col-send-${suffix}`, type: "collabAgentToolCall", tool: "sendInput", prompt: CIPHER, status: "completed", receiverThreadIds: [mcpThr], agentsStates: { [mcpThr]: { status: "running" } } } } });',
      '    // 3. followupTask to uri_support with clean prompt',
      '    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "obs-parent", turnId, item: { id: `col-follow-${suffix}`, type: "collabAgentToolCall", tool: "followupTask", prompt: "Add URI edge-case tests", receiverThreadIds: [uriThr] } } });',
      '    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "obs-parent", turnId, item: { id: `col-follow-${suffix}`, type: "collabAgentToolCall", tool: "followupTask", prompt: "Add URI edge-case tests", status: "completed", receiverThreadIds: [uriThr], agentsStates: { [uriThr]: { status: "completed", message: "Added 4 tests" } } } } });',
      '    // 4. wait on both with mixed padded/truncated ciphertext and clean message',
      '    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "obs-parent", turnId, item: { id: `col-wait-${suffix}`, type: "collabAgentToolCall", tool: "wait", status: "completed", receiverThreadIds: [uriThr, mcpThr], agentsStates: { [uriThr]: { status: "completed", message: CIPHER_TRUNC }, [mcpThr]: { status: "completed", message: "MCP verified" } } } } });',
      '    // 5. closeAgent on mcp_verify',
      '    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "obs-parent", turnId, item: { id: `col-close-${suffix}`, type: "collabAgentToolCall", tool: "closeAgent", status: "completed", receiverThreadIds: [mcpThr] } } });',
      '    // 6. Uncovered standalone subAgentActivity for solo_worker (started + completed same item.id)',
      '    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "obs-parent", turnId, item: { id: `act-solo-${suffix}`, type: "subAgentActivity", agentThreadId: soloThr, kind: "started", agentPath: "/root/solo_worker" } } });',
      '    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "obs-parent", turnId, item: { id: `act-solo-${suffix}`, type: "subAgentActivity", agentThreadId: soloThr, kind: "started", agentPath: "/root/solo_worker" } } });',
      '    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: soloThr, turn: { id: `st-${suffix}`, status: "completed" } } });',
      '    setTimeout(() => {',
      '      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "obs-parent", turn: { id: turnId, status: "completed" } } });',
      '    }, 20);',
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
    setMainLocale(prevLocale)
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  // Turn 1 in zh-CN
  setMainLocale('zh-CN')
  const zhEvents: AgentStreamEvent[] = []
  await adapter.sendTurn({
    sessionId: 'codex-obs-s1',
    messageId: 'obs-m1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'Delegate zh',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => zhEvents.push(ev) }
  })

  const zhStarted = zhEvents.filter(
    (e): e is Extract<AgentStreamEvent, { type: 'tool_call_started' }> =>
      e.type === 'tool_call_started' && !e.subagentId
  )
  const zhCompleted = zhEvents.filter(
    (e): e is Extract<AgentStreamEvent, { type: 'tool_call_completed' }> =>
      e.type === 'tool_call_completed' && !e.subagentId
  )

  assert.equal(zhStarted.length, 6, 'Must emit 5 collabAgentToolCall + 1 uncovered subAgentActivity block (deduping redundant activity)')
  assert.equal(zhCompleted.length, 6)
  for (const ev of zhStarted) {
    assert.equal(ev.name, CODEX_COLLAB_TOOL_NAME)
    assert.equal(ev.kind, CODEX_SUBAGENT_COLLAB_BLOCK_KIND)
    assert.equal(ev.title.includes('gAAAAAB'), false)
    assert.equal(Boolean(ev.input && ev.input.includes('gAAAAAB')), false)
  }
  for (const ev of zhCompleted) {
    assert.equal(Boolean(ev.output && ev.output.includes('gAAAAAB')), false)
  }

  assert.deepEqual(
    zhStarted.map((e) => e.title),
    [
      '委派子 Agent：uri_support',
      '向子 Agent 发送消息：mcp_verify',
      '向子 Agent 追加任务：uri_support',
      '等待子 Agent 完成：uri_support, mcp_verify',
      '关闭子 Agent：mcp_verify',
      '委派子 Agent：solo_worker'
    ]
  )
  assert.equal(zhStarted[0]?.input, undefined, 'Ciphertext spawnAgent prompt must be stripped from input')
  assert.equal(zhStarted[2]?.input, 'Add URI edge-case tests', 'Clean followupTask prompt should populate input')
  const waitCompleted = zhCompleted.find((e) => e.blockId === 'col-wait-1')
  assert.ok(waitCompleted?.output?.includes('uri_support (completed)'))
  assert.ok(waitCompleted?.output?.includes('mcp_verify (completed): MCP verified'))
  assert.equal(waitCompleted?.output?.includes('gAAAAAB'), false)

  // Verify NO Fernet ciphertext in any NativeSubagent update
  for (const ev of zhEvents) {
    if (ev.type !== 'subagent_updated') continue
    assert.equal(Boolean(ev.agent.description?.includes('gAAAAAB')), false)
    assert.equal(Boolean(ev.agent.message?.includes('gAAAAAB')), false)
    assert.equal(Boolean(ev.agent.title?.includes('gAAAAAB')), false)
  }

  // Turn 2 in en
  setMainLocale('en')
  const enEvents: AgentStreamEvent[] = []
  await adapter.sendTurn({
    sessionId: 'codex-obs-s1',
    messageId: 'obs-m2',
    cwd: ws,
    externalThreadId: 'obs-parent',
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'Delegate en',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => enEvents.push(ev) }
  })

  const enStarted = enEvents.filter(
    (e): e is Extract<AgentStreamEvent, { type: 'tool_call_started' }> =>
      e.type === 'tool_call_started' && !e.subagentId
  )
  assert.deepEqual(
    enStarted.map((e) => e.title),
    [
      'Delegate subagent: uri_support',
      'Message subagent: mcp_verify',
      'Follow up with subagent: uri_support',
      'Wait for subagent: uri_support, mcp_verify',
      'Close subagent: mcp_verify',
      'Delegate subagent: solo_worker'
    ]
  )
})

test('Codex finishTurn, turn_failed, and sweepIdleRuntimes reconcile stale non-active children without prematurely completing active async children', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-reconcile-'))
  const ws = path.join(tmpDir, 'ws')
  await mkdir(ws, { recursive: true })
  const fakeCodex = path.join(tmpDir, 'fake-codex-reconcile.cjs')

  await writeFile(
    fakeCodex,
    [
      `#!${process.execPath}`,
      "const readline = require('node:readline');",
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'let mode = "reconcile_idle";',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "thread/start") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "rec-parent" } } });',
      '  if (msg.method === "thread/resume") return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId } } });',
      '  if (msg.method === "thread/unsubscribe") return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
      '  if (msg.method === "thread/read") {',
      '    const tid = msg.params?.threadId;',
      '    if (tid === "child-idle-on-server") {',
      '      return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid, status: { type: "idle" } } } });',
      '    }',
      '    if (tid === "child-failed-parent-idle") {',
      '      return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid, status: { type: "notLoaded" } } } });',
      '    }',
      '    if (tid === "child-still-active") {',
      '      return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid, status: { type: "active", activeFlags: [] } } } });',
      '    }',
      '    // child-zombie-no-status returns no status field (older CLI simulation)',
      '    return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid } } });',
      '  }',
      '  if (msg.method === "turn/start") {',
      '    const text = msg.params?.input?.[0]?.text || "";',
      '    mode = text;',
      '    const turnId = `rec-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;',
      '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });',
      '    if (mode === "case-idle") {',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "rec-parent", turnId, item: { id: "c-idle", type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["child-idle-on-server"], agentsStates: { "child-idle-on-server": { status: "running" } } } } });',
      '      setTimeout(() => send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "rec-parent", turn: { id: turnId, status: "completed" } } }), 15);',
      '      return;',
      '    }',
      '    if (mode === "case-active") {',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "rec-parent", turnId, item: { id: "c-act", type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["child-still-active"], agentsStates: { "child-still-active": { status: "running" } } } } });',
      '      setTimeout(() => send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "rec-parent", turn: { id: turnId, status: "completed" } } }), 15);',
      '      return;',
      '    }',
      '    if (mode === "case-zombie") {',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "rec-parent", turnId, item: { id: "c-zom", type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["child-zombie-no-status"], agentsStates: { "child-zombie-no-status": { status: "running" } } } } });',
      '      setTimeout(() => send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "rec-parent", turn: { id: turnId, status: "completed" } } }), 15);',
      '      return;',
      '    }',
      '    if (mode === "case-parent-failed") {',
      '      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "rec-parent", turnId, item: { id: "c-fail", type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["child-failed-parent-idle"], agentsStates: { "child-failed-parent-idle": { status: "running" } } } } });',
      '      setTimeout(() => send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "rec-parent", turn: { id: turnId, status: "failed", error: { message: "boom" } } } }), 15);',
      '      return;',
      '    }',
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
    }),
    {
      idleTtlMs: 1_000,
      staleSubagentTimeoutMs: 60
    }
  )
  t.after(async () => {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  })

  const runtimes = (adapter as unknown as { runtimes: Map<string, unknown> }).runtimes
  const isRuntimeIdle = (rt: unknown): boolean =>
    (adapter as unknown as { isRuntimeIdle: (r: unknown) => boolean }).isRuntimeIdle(rt)

  // Case 1: child idle on server -> finishTurn reconciles via thread/read to completed -> runtime idle
  const ev1: AgentStreamEvent[] = []
  await adapter.sendTurn({
    sessionId: 'rec-s1',
    messageId: 'rec-m1',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'case-idle',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => ev1.push(ev) }
  })
  await waitFor(
    () =>
      ev1.some(
        (e) =>
          e.type === 'subagent_updated' &&
          e.agent.id === 'child-idle-on-server' &&
          e.agent.status === 'completed'
      ),
    2_000,
    'finishTurn thread/read reconciliation to completed'
  )
  assert.equal(isRuntimeIdle(runtimes.get('rec-s1')), true)

  // Case 2: child genuinely active on server -> NOT prematurely completed even after sweep
  const ev2: AgentStreamEvent[] = []
  await adapter.sendTurn({
    sessionId: 'rec-s2',
    messageId: 'rec-m2',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'case-active',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => ev2.push(ev) }
  })
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(
    ev2.some(
      (e) =>
        e.type === 'subagent_updated' &&
        e.agent.id === 'child-still-active' &&
        e.agent.status === 'completed'
    ),
    false,
    'Genuinely active async child must not be marked completed'
  )
  assert.equal(isRuntimeIdle(runtimes.get('rec-s2')), false)
  const evictedActive = await adapter.sweepIdleRuntimes(Date.now() + 5_000)
  assert.equal(evictedActive.includes('rec-s2'), false, 'Active async child must not be evicted by sweep')

  // Case 3: zombie child with no server status -> stays running immediately, reconciled & evicted after staleSubagentTimeoutMs + idleTtlMs
  const ev3: AgentStreamEvent[] = []
  await adapter.sendTurn({
    sessionId: 'rec-s3',
    messageId: 'rec-m3',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'case-zombie',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => ev3.push(ev) }
  })
  assert.equal(isRuntimeIdle(runtimes.get('rec-s3')), false)
  // Wait for finishTurn's background thread/read reconciliation to settle before invoking the simulated future idle sweep
  await waitFor(
    () => {
      const rt = runtimes.get('rec-s3') as
        | { subagentThreads?: Map<string, { reconciling?: boolean }> }
        | undefined
      return rt?.subagentThreads?.get('child-zombie-no-status')?.reconciling === false
    },
    2_000,
    'initial finishTurn thread/read reconciliation to settle before idle sweep'
  )
  assert.equal(isRuntimeIdle(runtimes.get('rec-s3')), false)
  const evictedZombie = await adapter.sweepIdleRuntimes(Date.now() + 2_000)
  assert.ok(
    evictedZombie.includes('rec-s3'),
    'Stale zombie child without server status must be reconciled and evicted during idle sweep'
  )
  assert.ok(
    ev3.some(
      (e) =>
        e.type === 'subagent_updated' &&
        e.agent.id === 'child-zombie-no-status' &&
        e.agent.status === 'completed'
    )
  )

  // Case 4: parent turn_failed -> also reconciles non-loaded child cleanly
  const ev4: AgentStreamEvent[] = []
  await adapter.sendTurn({
    sessionId: 'rec-s4',
    messageId: 'rec-m4',
    cwd: ws,
    externalThreadId: null,
    permissionMode: 'ask',
    modelId: null,
    reasoningEffort: null,
    serviceTier: 'default',
    mcpEnv: null,
    text: 'case-parent-failed',
    callbacks: { onExternalThreadId: () => undefined, onEvent: (ev) => ev4.push(ev) }
  })
  await waitFor(
    () =>
      ev4.some(
        (e) =>
          e.type === 'subagent_updated' &&
          e.agent.id === 'child-failed-parent-idle' &&
          e.agent.status === 'completed'
      ),
    2_000,
    'turn_failed thread/read reconciliation'
  )
  assert.equal(isRuntimeIdle(runtimes.get('rec-s4')), true)
})
