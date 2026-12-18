import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AgyAcpAdapter, isUnsupportedResourceLinkError } from '../src/main/agents/agy-adapter.js'
import { CodexAppServerAdapter } from '../src/main/agents/codex-adapter.js'
import {
  expandHomePath,
  getProviderStaticMeta,
  parseAgyAuthOutput,
  parseCodexAuthOutput,
  ProviderManager,
  shellQuoteArg
} from '../src/main/agents/providers.js'
import { DEFAULT_APP_SETTINGS, SettingsStore } from '../src/main/settings/store.js'
import type { LazyTerminalManager } from '../src/main/terminal/pty-manager.js'
import type { AppSettings, TerminalCreateInput } from '../src/shared/types.js'

test('SettingsStore persists enabledAgents, migrates old files, and shifts defaultAgentType', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tboat-settings-test-'))
  try {
    // Backwards compatibility: old settings.json without enabledAgents
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({ defaultAgentType: 'codex', theme: 'dark' }),
      'utf8'
    )

    const store = new SettingsStore(dir)
    const initial = await store.get()
    assert.equal(initial.language, 'en')
    assert.deepEqual(initial.enabledAgents, { codex: true, antigravity: true })
    assert.equal(initial.defaultAgentType, 'codex')

    // Disabling current default provider shifts defaultAgentType to remaining enabled provider
    const afterDisableCodex = await store.update({
      enabledAgents: { codex: false, antigravity: true }
    })
    assert.deepEqual(afterDisableCodex.enabledAgents, { codex: false, antigravity: true })
    assert.equal(afterDisableCodex.defaultAgentType, 'antigravity')

    // Reload from disk preserves toggles
    const reloaded = new SettingsStore(dir)
    const persisted = await reloaded.get()
    assert.deepEqual(persisted.enabledAgents, { codex: false, antigravity: true })
    assert.equal(persisted.defaultAgentType, 'antigravity')

    // Disabling both providers is allowed cleanly
    const allDisabled = await reloaded.update({
      enabledAgents: { codex: false, antigravity: false }
    })
    assert.deepEqual(allDisabled.enabledAgents, { codex: false, antigravity: false })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('getProviderStaticMeta returns OS-appropriate official CLI install commands', () => {
  const codexMac = getProviderStaticMeta('codex', 'darwin')
  assert.equal(codexMac.binaryName, 'codex')
  assert.equal(codexMac.installOptions[0]?.command, 'npm install -g @openai/codex')
  assert.ok(codexMac.installOptions.some((o) => o.id === 'brew'))

  const agyMac = getProviderStaticMeta('antigravity', 'darwin')
  assert.equal(agyMac.binaryName, 'agy')
  assert.equal(
    agyMac.installOptions[0]?.command,
    'curl -fsSL https://antigravity.google/cli/install.sh | bash'
  )

  const agyWin = getProviderStaticMeta('antigravity', 'win32')
  assert.equal(
    agyWin.installOptions[0]?.command,
    'irm https://antigravity.google/cli/install.ps1 | iex'
  )
})

test('parseCodexAuthOutput and parseAgyAuthOutput handle authenticated & unauthenticated outputs', () => {
  assert.deepEqual(parseCodexAuthOutput('Logged in using ChatGPT\n', 0), {
    authStatus: 'authenticated',
    authDetail: 'ChatGPT Subscription'
  })
  assert.deepEqual(parseCodexAuthOutput('Logged in using ChatGPT\n', 0, 'zh-CN'), {
    authStatus: 'authenticated',
    authDetail: 'ChatGPT 订阅'
  })
  assert.deepEqual(parseCodexAuthOutput('\x1b[32mLogged in using an API key\x1b[0m', 0), {
    authStatus: 'authenticated',
    authDetail: 'API Key'
  })
  assert.deepEqual(parseCodexAuthOutput('Not logged in', 1), {
    authStatus: 'unauthenticated',
    authDetail: null
  })

  assert.deepEqual(
    parseAgyAuthOutput(JSON.stringify({ status: 'SUCCESS', response: 'Gemini Models' }), '', 0),
    {
      authStatus: 'authenticated',
      authDetail: 'Google Account'
    }
  )
  assert.deepEqual(
    parseAgyAuthOutput(
      JSON.stringify({ status: 'SUCCESS', response: 'Gemini Models' }),
      '',
      0,
      'zh-CN'
    ),
    {
      authStatus: 'authenticated',
      authDetail: 'Google 账号'
    }
  )
  assert.deepEqual(
    parseAgyAuthOutput('', 'Error: Please sign in to Antigravity first (unauthenticated)', 1),
    {
      authStatus: 'unauthenticated',
      authDetail: null
    }
  )
})

test('shellQuoteArg and expandHomePath handle spaces, special chars, and ~ prefixes', () => {
  assert.equal(shellQuoteArg('/usr/local/bin/codex', 'darwin'), '/usr/local/bin/codex')
  assert.equal(
    shellQuoteArg('/Users/my user/bin/codex', 'darwin'),
    "'/Users/my user/bin/codex'"
  )
  assert.equal(
    shellQuoteArg("C:\\Program Files\\codex.exe", 'win32'),
    "& 'C:\\Program Files\\codex.exe'"
  )
  assert.equal(expandHomePath('~/.local/bin/agy', '/Users/demo'), '/Users/demo/.local/bin/agy')
  assert.equal(expandHomePath('/usr/local/bin/codex', '/Users/demo'), '/usr/local/bin/codex')
})

test('ProviderManager probes installed/uninstalled CLIs, auth status, and launches PTY actions', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tboat-providers-test-'))
  try {
    const fakeCodex = path.join(dir, 'fake-codex')
    await writeFile(
      fakeCodex,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "codex-cli 0.99.1"; exit 0; fi',
        'if [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in using ChatGPT" >&2; exit 0; fi',
        'exit 0'
      ].join('\n'),
      'utf8'
    )
    await chmod(fakeCodex, 0o755)

    const missingAgy = path.join(dir, 'does-not-exist-agy')
    const capturedTerminalInputs: TerminalCreateInput[] = []
    const mockTerminal = {
      create: async (input: TerminalCreateInput) => {
        capturedTerminalInputs.push(input)
        return { ok: true, ptyId: 'pty-test-1', cwd: input.cwd ?? dir, backend: 'script' as const }
      }
    } as unknown as LazyTerminalManager

    let currentSettings: AppSettings = {
      ...DEFAULT_APP_SETTINGS,
      enabledAgents: { codex: true, antigravity: false },
      agentBinaryOverrides: {
        codex: fakeCodex,
        antigravity: missingAgy
      },
      agentExtraEnv: {
        HTTPS_PROXY: 'http://127.0.0.1:7890'
      }
    }

    const manager = new ProviderManager({
      getSettings: () => currentSettings,
      terminalManager: mockTerminal,
      platform: 'darwin',
      homeDir: dir
    })

    const list = await manager.refresh({ refresh: true, probeAuth: true })
    const codex = list.find((p) => p.id === 'codex')
    const agy = list.find((p) => p.id === 'antigravity')

    assert.ok(codex)
    assert.equal(codex.installed, true)
    assert.equal(codex.enabled, true)
    assert.equal(codex.version, '0.99.1')
    assert.equal(codex.binaryPath, fakeCodex)
    assert.equal(codex.authStatus, 'authenticated')
    assert.equal(codex.authDetail, 'ChatGPT Subscription')

    assert.ok(agy)
    assert.equal(agy.installed, false)
    assert.equal(agy.enabled, false)
    assert.equal(agy.authStatus, 'not_installed')
    assert.equal(agy.installCommand, 'curl -fsSL https://antigravity.google/cli/install.sh | bash')

    // Install action runs official install command with agentExtraEnv injected
    const installRes = await manager.runAction({
      agentType: 'antigravity',
      action: 'install'
    })
    assert.equal(installRes.ok, true)
    assert.equal(installRes.ptyId, 'pty-test-1')
    assert.equal(
      capturedTerminalInputs[0]?.command,
      'curl -fsSL https://antigravity.google/cli/install.sh | bash'
    )
    assert.equal(capturedTerminalInputs[0]?.extraEnv?.HTTPS_PROXY, 'http://127.0.0.1:7890')

    // Login action is rejected by ProviderManager because all account auth goes through AgentAccountManager
    const loginRes = await manager.runAction({
      agentType: 'codex',
      action: 'login'
    })
    assert.equal(loginRes.ok, false)
    assert.ok(loginRes.error)
    assert.equal(capturedTerminalInputs.length, 1)

    // Antigravity logout returns clear guidance error instead of spawning unknown command
    const agyLogout = await manager.runAction({
      agentType: 'antigravity',
      action: 'logout'
    })
    assert.equal(agyLogout.ok, false)
    assert.ok(agyLogout.error?.includes('/logout'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('CodexAppServerAdapter deduplicates concurrent probes and sweeps idle runtimes with thread/resume', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tboat-codex-hygiene-'))
  const wsA = path.join(dir, 'ws-a')
  const wsB = path.join(dir, 'ws-b')
  const logFile = path.join(dir, 'codex-rpc.jsonl')
  const fakeCodex = path.join(dir, 'fake-codex')

  try {
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })
    await writeFile(
      fakeCodex,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const readline = require('node:readline');",
        'const logFile = process.env.FAKE_CODEX_LOG;',
        'const rl = readline.createInterface({ input: process.stdin });',
        'function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, method: msg.method, params: msg.params }) + "\\n");',
        '  if (msg.id === undefined) return;',
        '  if (msg.method === "initialize") {',
        '    setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "fake-codex" } } }), 30);',
        '    return;',
        '  }',
        '  if (msg.method === "model/list") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { data: [{ id: "gpt-5-codex", displayName: "GPT-5 Codex", isDefault: true }] } });',
        '    return;',
        '  }',
        '  if (msg.method === "skills/list") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { data: [{ skills: [{ name: "my-skill", description: "desc", path: "/tmp/SKILL.md", enabled: true }] }] } });',
        '    return;',
        '  }',
        '  if (msg.method === "plugin/installed" || msg.method === "app/installed" || msg.method === "mcpServerStatus/list") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { data: [] } });',
        '    return;',
        '  }',
        '  if (msg.method === "thread/start") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-1" }, model: "gpt-5-codex" } });',
        '    return;',
        '  }',
        '  if (msg.method === "thread/resume") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId }, model: "gpt-5-codex" } });',
        '    return;',
        '  }',
        '  if (msg.method === "turn/start") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1" } } });',
        '    setImmediate(() => send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } }));',
        '    return;',
        '  }',
        '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '});'
      ].join('\n'),
      'utf8'
    )
    await chmod(fakeCodex, 0o755)

    const settings: AppSettings = {
      ...DEFAULT_APP_SETTINGS,
      agentBinaryOverrides: { codex: fakeCodex },
      agentExtraEnv: { FAKE_CODEX_LOG: logFile }
    }
    const adapter = new CodexAppServerAdapter(() => settings)

    try {
      // 1. Concurrent getModelCatalog + getCapabilities at startup share ONE probe process
      const [catalog, caps] = await Promise.all([
        adapter.getModelCatalog(wsA),
        adapter.getCapabilities(wsB)
      ])
      assert.equal(catalog.models[0]?.id, 'gpt-5-codex')
      assert.ok(caps.commands.length > 0)

      const startupEntries = (await readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { pid: number; method: string; params?: Record<string, unknown> })
      const initCalls = startupEntries.filter((e) => e.method === 'initialize')
      assert.equal(initCalls.length, 1, 'concurrent startup probes must share 1 codex app-server')
      assert.equal(new Set(startupEntries.map((e) => e.pid)).size, 1)

      // 2. Idle runtime cleanup closes idle process while preserving externalThreadId for thread/resume
      let externalThreadId: string | null = null
      await adapter.sendTurn({
        sessionId: 'sess-1',
        messageId: 'msg-1',
        cwd: wsA,
        externalThreadId: null,
        permissionMode: 'ask',
        modelId: 'gpt-5-codex',
        reasoningEffort: null,
        serviceTier: 'standard',
        text: 'hello',
        mcpEnv: null,
        callbacks: {
          onEvent: () => undefined,
          onExternalThreadId: (id) => {
            externalThreadId = id
          }
        }
      })
      assert.equal(externalThreadId, 'thr-1')

      // Not idle yet -> should NOT evict
      assert.deepEqual(await adapter.sweepIdleRuntimes(Date.now()), [])
      // Past 30m idle TTL -> should evict runtime cleanly
      assert.deepEqual(await adapter.sweepIdleRuntimes(Date.now() + 31 * 60 * 1000), ['sess-1'])

      // Next turn with preserved externalThreadId transparently calls thread/resume
      await adapter.sendTurn({
        sessionId: 'sess-1',
        messageId: 'msg-2',
        cwd: wsA,
        externalThreadId,
        permissionMode: 'ask',
        modelId: 'gpt-5-codex',
        reasoningEffort: null,
        serviceTier: 'standard',
        text: 'follow up',
        mcpEnv: null,
        callbacks: {
          onEvent: () => undefined,
          onExternalThreadId: (id) => {
            externalThreadId = id
          }
        }
      })

      const allEntries = (await readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { pid: number; method: string; params?: Record<string, unknown> })
      const resumeCalls = allEntries.filter((e) => e.method === 'thread/resume')
      assert.equal(resumeCalls.length, 1)
      assert.equal(resumeCalls[0]?.params?.threadId, 'thr-1')
    } finally {
      await adapter.disposeAll()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AgyAcpAdapter reuses cache and alive runtimes across workspaces, sweeps idle runtimes with session/load, and tightens resource_link retries', async () => {
  // 1. Strict resource_link retry classification
  assert.equal(isUnsupportedResourceLinkError('Unsupported content type: resource_link'), true)
  assert.equal(isUnsupportedResourceLinkError('Invalid params: unknown variant `resource_link`'), true)
  assert.equal(isUnsupportedResourceLinkError('unsupported content block type in prompt'), true)
  assert.equal(isUnsupportedResourceLinkError('Content block is not supported by this model'), true)
  assert.equal(isUnsupportedResourceLinkError('Content policy violation'), false)
  assert.equal(isUnsupportedResourceLinkError('Blocked due to unsafe content'), false)
  assert.equal(isUnsupportedResourceLinkError('Maximum content length exceeded'), false)
  assert.equal(isUnsupportedResourceLinkError('Unsupported model: gemini-unknown'), false)

  const dir = await mkdtemp(path.join(os.tmpdir(), 'tboat-agy-hygiene-'))
  const wsA = path.join(dir, 'ws-a')
  const wsB = path.join(dir, 'ws-b')
  const wsC = path.join(dir, 'ws-c')
  const logFile = path.join(dir, 'agy-rpc.jsonl')
  const fakeAgy = path.join(dir, 'fake-agy')

  try {
    await mkdir(wsA, { recursive: true })
    await mkdir(wsB, { recursive: true })
    await mkdir(wsC, { recursive: true })
    await writeFile(
      fakeAgy,
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const readline = require('node:readline');",
        'const logFile = process.env.FAKE_AGY_LOG;',
        'const rl = readline.createInterface({ input: process.stdin });',
        'function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }',
        'let seq = 0;',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, method: msg.method, params: msg.params }) + "\\n");',
        '  if (msg.id === undefined) return;',
        '  if (msg.method === "initialize") {',
        '    setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }), 25);',
        '    return;',
        '  }',
        '  if (msg.method === "session/new") {',
        '    seq += 1;',
        '    const sid = "acp-" + seq;',
        '    send({',
        '      jsonrpc: "2.0",',
        '      id: msg.id,',
        '      result: {',
        '        sessionId: sid,',
        '        models: { availableModels: [{ modelId: "gemini-3-pro", name: "Gemini 3 Pro" }] },',
        '        configOptions: [{ id: "model", currentValue: "gemini-3-pro", options: [{ value: "gemini-3-pro", name: "Gemini 3 Pro" }] }]',
        '      }',
        '    });',
        '    setImmediate(() => send({',
        '      jsonrpc: "2.0",',
        '      method: "session/update",',
        '      params: {',
        '        sessionId: sid,',
        '        update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "plan", description: "Plan" }, { name: "team-skill", description: "Skill" }] }',
        '      }',
        '    }));',
        '    return;',
        '  }',
        '  if (msg.method === "session/load") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '    return;',
        '  }',
        '  if (msg.method === "session/prompt") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '    return;',
        '  }',
        '  send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '});'
      ].join('\n'),
      'utf8'
    )
    await chmod(fakeAgy, 0o755)

    const settings: AppSettings = {
      ...DEFAULT_APP_SETTINGS,
      agentBinaryOverrides: { antigravity: fakeAgy },
      agentExtraEnv: { FAKE_AGY_LOG: logFile }
    }
    const adapter = new AgyAcpAdapter(() => settings)

    try {
      // 2. Concurrent getModelCatalog(wsA) + getCapabilities(wsA) share 1 probe & 1 session/new
      const [catalog, caps] = await Promise.all([
        adapter.getModelCatalog(wsA),
        adapter.getCapabilities(wsA)
      ])
      assert.equal(catalog.models[0]?.id, 'gemini-3-pro')
      assert.ok(caps.commands.some((c) => c.name === 'plan'))

      // 3. Reusing wsA capabilities and switching to wsC for model catalog hits fresh cache with ZERO extra probes;
      //    capabilities on a different workspace (wsB) probe once because ACP commands are workspace-scoped.
      const capsAAgain = await adapter.getCapabilities(wsA)
      const catC = await adapter.getModelCatalog(wsC)
      assert.ok(capsAAgain.commands.some((c) => c.name === 'team-skill'))
      assert.equal(catC.models[0]?.id, 'gemini-3-pro')

      const probeLogsAfterReuse = (await readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { pid: number; method: string; params?: Record<string, unknown> })
      assert.equal(probeLogsAfterReuse.filter((e) => e.method === 'session/new').length, 1)

      const capsB = await adapter.getCapabilities(wsB)
      const capsBAgain = await adapter.getCapabilities(wsB)
      assert.ok(capsB.commands.some((c) => c.name === 'team-skill'))
      assert.ok(capsBAgain.commands.some((c) => c.name === 'plan'))

      const probeLogs = (await readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { pid: number; method: string; params?: Record<string, unknown> })
      assert.equal(probeLogs.filter((e) => e.method === 'session/new').length, 2)

      // 4. Run a turn, verify alive runtime reuse even after cache TTL, then sweep idle runtime and verify session/load
      let externalSessionId: string | null = null
      await adapter.sendTurn({
        sessionId: 'agy-s1',
        messageId: 'm-1',
        cwd: wsA,
        externalThreadId: null,
        permissionMode: 'ask',
        modelId: 'gemini-3-pro',
        reasoningEffort: null,
        serviceTier: 'standard',
        text: 'hello',
        mcpEnv: null,
        callbacks: {
          onEvent: () => undefined,
          onExternalThreadId: (id) => {
            externalSessionId = id
          }
        }
      })
      assert.equal(externalSessionId, 'acp-1')

      assert.deepEqual(await adapter.sweepIdleRuntimes(Date.now()), [])
      assert.deepEqual(await adapter.sweepIdleRuntimes(Date.now() + 31 * 60 * 1000), ['agy-s1'])

      await adapter.sendTurn({
        sessionId: 'agy-s1',
        messageId: 'm-2',
        cwd: wsA,
        externalThreadId: externalSessionId,
        permissionMode: 'ask',
        modelId: 'gemini-3-pro',
        reasoningEffort: null,
        serviceTier: 'standard',
        text: 'resume please',
        mcpEnv: null,
        callbacks: {
          onEvent: () => undefined,
          onExternalThreadId: (id) => {
            externalSessionId = id
          }
        }
      })

      const allLogs = (await readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { pid: number; method: string; params?: Record<string, unknown> })
      const loadCalls = allLogs.filter((e) => e.method === 'session/load')
      assert.equal(loadCalls.length, 1)
      assert.equal(loadCalls[0]?.params?.sessionId, 'acp-1')
    } finally {
      await adapter.disposeAll()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
