import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  CodexAppServerAdapter,
  isUnsupportedSandboxPolicyFieldError,
  resolveCodexSandboxMode,
  toCodexSandboxPolicy
} from '../src/main/agents/codex-adapter.js'
import { DEFAULT_APP_SETTINGS } from '../src/main/settings/store.js'
import type { PermissionMode } from '../src/shared/types.js'

test('resolveCodexSandboxMode and toCodexSandboxPolicy map full_auto to danger-full-access while honoring sandboxOverride', () => {
  assert.equal(resolveCodexSandboxMode('plan'), 'read-only')
  assert.equal(resolveCodexSandboxMode('ask'), 'workspace-write')
  assert.equal(resolveCodexSandboxMode('accept_edits'), 'workspace-write')
  assert.equal(resolveCodexSandboxMode('full_auto'), 'danger-full-access')

  // Background utility/triage turns pass full_auto + sandboxOverride: 'read-only'
  assert.equal(resolveCodexSandboxMode('full_auto', 'read-only'), 'read-only')
  assert.equal(resolveCodexSandboxMode('accept_edits', 'danger-full-access'), 'danger-full-access')

  assert.deepEqual(toCodexSandboxPolicy('read-only'), { type: 'readOnly' })
  assert.deepEqual(toCodexSandboxPolicy('workspace-write'), { type: 'workspaceWrite' })
  assert.deepEqual(toCodexSandboxPolicy('danger-full-access'), { type: 'dangerFullAccess' })
})

async function createMockCodexCli(
  dir: string,
  logPath: string,
  options: { rejectSandboxPolicyOnce?: boolean; turnStartErrorOnce?: string; failOnlyThreadId?: string } = {}
): Promise<string> {
  const scriptPath = path.join(dir, 'mock-codex')
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const logPath = ${JSON.stringify(logPath)};
let rejectedOnce = false;
const rejectOnce = ${JSON.stringify(Boolean(options.rejectSandboxPolicyOnce))};
const turnStartErrorOnce = ${JSON.stringify(options.turnStartErrorOnce ?? null)};
const failOnlyThreadId = ${JSON.stringify(options.failOnlyThreadId ?? null)};
let turnSeq = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method) {
    fs.appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  }
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'mock-codex' } });
  }
  if (msg.method === 'thread/start') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1' }, model: 'gpt-5.4' } });
  }
  if (msg.method === 'thread/resume') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId }, model: 'gpt-5.4' } });
  }
  if (msg.method === 'thread/fork') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-fork-1' }, model: 'gpt-5.4' } });
  }
  if (msg.method === 'thread/goal/clear') {
    return send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
  if (msg.method === 'turn/start') {
    const matchesTargetThread = !failOnlyThreadId || (msg.params && msg.params.threadId === failOnlyThreadId);
    if (turnStartErrorOnce && matchesTargetThread && !rejectedOnce && msg.params && msg.params.sandboxPolicy) {
      rejectedOnce = true;
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: turnStartErrorOnce } });
    }
    if (rejectOnce && matchesTargetThread && !rejectedOnce && msg.params && msg.params.sandboxPolicy) {
      rejectedOnce = true;
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown field sandboxPolicy' } });
    }
    turnSeq += 1;
    const turnId = 'turn-' + turnSeq;
    const threadId = msg.params.threadId;
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });
    setImmediate(() => {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, itemId: 'txt-' + turnSeq, delta: 'ok' } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    });
  }
});
`
  await writeFile(scriptPath, script, 'utf8')
  await chmod(scriptPath, 0o755)
  return scriptPath
}

test('CodexAppServerAdapter passes danger-full-access for full_auto and updates sandboxPolicy live on mid-session mode switches', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-sandbox-'))
  const logPath = path.join(tmpDir, 'rpc.jsonl')
  const codexHomeDir = path.join(tmpDir, 'codex-home')
  const mockBin = await createMockCodexCli(tmpDir, logPath)

  const adapter = new CodexAppServerAdapter(
    () => ({
      ...DEFAULT_APP_SETTINGS,
      agentBinaryOverrides: { codex: mockBin, antigravity: '' }
    }),
    () => mockBin,
    () => ({ codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' })
  )

  const send = async (
    sessionId: string,
    permissionMode: PermissionMode,
    text: string,
    extra: { externalThreadId?: string | null; sandboxOverride?: 'read-only' | 'workspace-write' | 'danger-full-access' } = {}
  ): Promise<string | null> => {
    let extId: string | null = extra.externalThreadId ?? null
    await adapter.sendTurn({
      sessionId,
      messageId: `msg-${Math.random().toString(36).slice(2)}`,
      cwd: tmpDir,
      externalThreadId: extId,
      permissionMode,
      modelId: 'gpt-5.4',
      reasoningEffort: null,
      serviceTier: 'default',
      text,
      mcpEnv: null,
      sandboxOverride: extra.sandboxOverride,
      runtimeIsolation: { codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' },
      callbacks: {
        onExternalThreadId: (id) => {
          extId = id
        },
        onEvent: () => undefined
      }
    })
    return extId
  }

  try {
    // 1. Session starts in full_auto -> thread/start gets danger-full-access, turn/start gets dangerFullAccess
    await send('sess-full-auto', 'full_auto', 'Migrate Orca skills to TBoat')

    // 2. Session starts in accept_edits, then switches mid-session to full_auto, then to plan
    const threadId = await send('sess-switch', 'accept_edits', 'Step 1')
    await send('sess-switch', 'full_auto', 'Step 2', { externalThreadId: threadId })
    await send('sess-switch', 'plan', 'Step 3', { externalThreadId: threadId })

    // 3. Background utility turn: full_auto + sandboxOverride: 'read-only' stays read-only
    await send('sess-readonly-override', 'full_auto', 'Read-only triage', {
      sandboxOverride: 'read-only'
    })

    const rawLog = await readFile(logPath, 'utf8')
    const calls = rawLog
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })

    const threadStarts = calls.filter((c) => c.method === 'thread/start')
    const turnStarts = calls.filter((c) => c.method === 'turn/start')

    assert.equal(threadStarts.length, 3)
    assert.equal(threadStarts[0]!.params.sandbox, 'danger-full-access')
    assert.equal(threadStarts[0]!.params.approvalPolicy, 'never')

    assert.equal(threadStarts[1]!.params.sandbox, 'workspace-write')
    assert.equal(threadStarts[1]!.params.approvalPolicy, 'on-request')

    assert.equal(threadStarts[2]!.params.sandbox, 'read-only')
    assert.equal(threadStarts[2]!.params.approvalPolicy, 'never')

    assert.equal(turnStarts.length, 5)
    assert.deepEqual(turnStarts[0]!.params.sandboxPolicy, { type: 'dangerFullAccess' })
    assert.deepEqual(turnStarts[1]!.params.sandboxPolicy, { type: 'workspaceWrite' })
    assert.deepEqual(turnStarts[2]!.params.sandboxPolicy, { type: 'dangerFullAccess' })
    assert.equal(turnStarts[2]!.params.approvalPolicy, 'never')
    assert.deepEqual(turnStarts[3]!.params.sandboxPolicy, { type: 'readOnly' })
    assert.equal(turnStarts[3]!.params.approvalPolicy, 'on-request')
    assert.deepEqual(turnStarts[4]!.params.sandboxPolicy, { type: 'readOnly' })
  } finally {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('CodexAppServerAdapter retries turn/start without sandboxPolicy if older CLI rejects the field', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-fallback-'))
  const logPath = path.join(tmpDir, 'rpc.jsonl')
  const codexHomeDir = path.join(tmpDir, 'codex-home')
  const mockBin = await createMockCodexCli(tmpDir, logPath, { rejectSandboxPolicyOnce: true })

  const adapter = new CodexAppServerAdapter(
    () => ({
      ...DEFAULT_APP_SETTINGS,
      agentBinaryOverrides: { codex: mockBin, antigravity: '' }
    }),
    () => mockBin,
    () => ({ codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' })
  )

  try {
    let completed = false
    await adapter.sendTurn({
      sessionId: 'sess-legacy',
      messageId: 'msg-1',
      cwd: tmpDir,
      externalThreadId: null,
      permissionMode: 'full_auto',
      modelId: 'gpt-5.4',
      reasoningEffort: null,
      serviceTier: 'default',
      text: 'Hello',
      mcpEnv: null,
      runtimeIsolation: { codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' },
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: (ev) => {
          if (ev.type === 'turn_completed') completed = true
        }
      }
    })
    assert.equal(completed, true)

    const calls = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
    const turnStarts = calls.filter((c) => c.method === 'turn/start')
    assert.equal(turnStarts.length, 2)
    assert.deepEqual(turnStarts[0]!.params.sandboxPolicy, { type: 'dangerFullAccess' })
    assert.equal('sandboxPolicy' in turnStarts[1]!.params, false)
  } finally {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('isUnsupportedSandboxPolicyFieldError strictly matches unsupported sandboxPolicy schema errors and never downgrades on generic invalid errors', async () => {
  assert.equal(isUnsupportedSandboxPolicyFieldError('unknown field sandboxPolicy'), true)
  assert.equal(isUnsupportedSandboxPolicyFieldError('Invalid params: unknown field `sandbox_policy`'), true)
  assert.equal(isUnsupportedSandboxPolicyFieldError("unrecognized parameter 'sandboxPolicy'"), true)
  assert.equal(isUnsupportedSandboxPolicyFieldError("invalid parameter 'sandboxPolicy'"), true)
  assert.equal(isUnsupportedSandboxPolicyFieldError('sandboxPolicy is not supported'), true)
  assert.equal(isUnsupportedSandboxPolicyFieldError('sandboxPolicy is not an allowed property'), true)
  assert.equal(isUnsupportedSandboxPolicyFieldError('sandboxPolicy is not a valid field'), true)
  assert.equal(isUnsupportedSandboxPolicyFieldError('turn/start does not support sandboxPolicy'), true)
  assert.equal(
    isUnsupportedSandboxPolicyFieldError("additional properties are not allowed ('sandboxPolicy' was unexpected)"),
    true
  )

  assert.equal(isUnsupportedSandboxPolicyFieldError('invalid model id'), false)
  assert.equal(isUnsupportedSandboxPolicyFieldError('Invalid params: missing threadId'), false)
  assert.equal(isUnsupportedSandboxPolicyFieldError("unknown field 'serviceTier'"), false)
  assert.equal(isUnsupportedSandboxPolicyFieldError('sandboxPolicy enforcement failed: permission denied'), false)
  assert.equal(isUnsupportedSandboxPolicyFieldError("Invalid params: sandboxPolicy.type must be 'readOnly'"), false)
  assert.equal(isUnsupportedSandboxPolicyFieldError('sandboxPolicy value is not valid'), false)
  assert.equal(isUnsupportedSandboxPolicyFieldError('sandboxPolicy: readOnly is not allowed'), false)
  assert.equal(isUnsupportedSandboxPolicyFieldError('sandboxPolicy: dangerFullAccess is not supported'), false)
  assert.equal(isUnsupportedSandboxPolicyFieldError('sandboxPolicy value is not supported'), false)
  assert.equal(isUnsupportedSandboxPolicyFieldError('sandboxPolicy.type is not supported'), false)
  assert.equal(isUnsupportedSandboxPolicyFieldError('sandboxPolicy.writableRoots is not allowed'), false)
  assert.equal(isUnsupportedSandboxPolicyFieldError('unknown field sandboxPolicy.writableRoots'), false)
  assert.equal(isUnsupportedSandboxPolicyFieldError('turn/start does not support sandboxPolicy mode readOnly'), false)

  // End-to-end: generic `invalid` error on sendTurn and runForkedTurn MUST NOT strip sandboxPolicy and retry
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-no-downgrade-'))
  const logPath = path.join(tmpDir, 'rpc.jsonl')
  const codexHomeDir = path.join(tmpDir, 'codex-home')
  const mockBin = await createMockCodexCli(tmpDir, logPath, {
    turnStartErrorOnce: 'invalid model: gpt-unknown'
  })

  const adapter = new CodexAppServerAdapter(
    () => ({
      ...DEFAULT_APP_SETTINGS,
      agentBinaryOverrides: { codex: mockBin, antigravity: '' }
    }),
    () => mockBin,
    () => ({ codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' })
  )

  try {
    let failedErr: string | null = null
    await adapter.sendTurn({
      sessionId: 'sess-no-downgrade',
      messageId: 'msg-1',
      cwd: tmpDir,
      externalThreadId: null,
      permissionMode: 'plan',
      modelId: 'gpt-unknown',
      reasoningEffort: null,
      serviceTier: 'default',
      text: 'Inspect repo',
      mcpEnv: null,
      runtimeIsolation: { codexHomeDir, agyGeminiDir: path.join(tmpDir, 'agy'), agyAppDataDirName: 'tboat-agy' },
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: (ev) => {
          if (ev.type === 'turn_failed') failedErr = ev.error
        }
      }
    })
    assert.ok(failedErr?.includes('invalid model'))

    const calls = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
    const turnStarts = calls.filter((c) => c.method === 'turn/start')
    assert.equal(turnStarts.length, 1, 'Must NOT retry without sandboxPolicy on generic invalid error')
    assert.deepEqual(turnStarts[0]!.params.sandboxPolicy, { type: 'readOnly' })
  } finally {
    await adapter.disposeAll()
    await rm(tmpDir, { recursive: true, force: true })
  }

  // Forked readOnly turn must also never strip sandboxPolicy on unrelated `unknown field` error
  const tmpForkDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-fork-no-downgrade-'))
  const forkLogPath = path.join(tmpForkDir, 'rpc.jsonl')
  const forkCodexHome = path.join(tmpForkDir, 'codex-home')
  const forkBin = await createMockCodexCli(tmpForkDir, forkLogPath, {
    turnStartErrorOnce: 'unknown field serviceTier',
    failOnlyThreadId: 'thr-fork-1'
  })

  const forkAdapter = new CodexAppServerAdapter(
    () => ({
      ...DEFAULT_APP_SETTINGS,
      agentBinaryOverrides: { codex: forkBin, antigravity: '' }
    }),
    () => forkBin,
    () => ({ codexHomeDir: forkCodexHome, agyGeminiDir: path.join(tmpForkDir, 'agy'), agyAppDataDirName: 'tboat-agy' })
  )

  try {
    // Warm up the parent full_auto session first so runForkedTurn executes against the live runtime
    await forkAdapter.sendTurn({
      sessionId: 'sess-live',
      messageId: 'msg-warm',
      cwd: tmpForkDir,
      externalThreadId: null,
      permissionMode: 'full_auto',
      modelId: 'gpt-5.4',
      reasoningEffort: null,
      serviceTier: 'default',
      text: 'Warm up session',
      mcpEnv: null,
      runtimeIsolation: { codexHomeDir: forkCodexHome, agyGeminiDir: path.join(tmpForkDir, 'agy'), agyAppDataDirName: 'tboat-agy' },
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: () => undefined
      }
    })

    const forkRes = await forkAdapter.runForkedTurn({
      parentSessionId: 'sess-live',
      cwd: tmpForkDir,
      prompt: 'Summarize handoff'
    })
    assert.equal(forkRes.ok, false)
    assert.ok(forkRes.error?.includes('unknown field serviceTier'))

    const calls = (await readFile(forkLogPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
    const forkTurnStarts = calls.filter(
      (c) => c.method === 'turn/start' && c.params.threadId === 'thr-fork-1'
    )
    assert.equal(forkTurnStarts.length, 1, 'Forked readOnly turn MUST NOT strip sandboxPolicy on unrelated unknown field')
    assert.deepEqual(forkTurnStarts[0]!.params.sandboxPolicy, { type: 'readOnly' })
  } finally {
    await forkAdapter.disposeAll()
    await rm(tmpForkDir, { recursive: true, force: true })
  }
})
