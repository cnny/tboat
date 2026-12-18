import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  buildComputerUseInstructions,
  COMPUTER_ERROR_HTTP_STATUS,
  KNOWN_COMPUTER_ERROR_CODES,
  isSupportedMacOsDarwinRelease
} from '../src/shared/computer-tools.js'
import { ensureComputerCliShim } from '../src/main/computer/cli-shim.js'
import {
  ComputerHelperClient,
  parsePermissionStatusJson,
  probeHelperPermissions
} from '../src/main/computer/client.js'
import {
  COMPUTER_MCP_TOOLS,
  ComputerControlServer
} from '../src/main/computer/control-server.js'
import { archiveComputerSessionScreenshot } from '../src/main/computer/session-screenshot.js'
import {
  COMPUTER_SCREENSHOT_DIR_NAME,
  ComputerSidecarManager,
  getBlockedSystemShortcutReason,
  parseKeyChord
} from '../src/main/computer/sidecar-manager.js'
import {
  TreeDiffCache,
  computeTreeDiff,
  filterTreeByQuery,
  formatIndexRanges,
  isParsedElementDisabled,
  parseAccessibilityTree
} from '../src/main/computer/tree-diff.js'
import {
  ComputerControlError,
  type ComputerActionResponse,
  type ComputerControlTarget,
  type ComputerHandshakeResult,
  type ComputerSnapshotResponse,
  type ComputerStatusSnapshot
} from '../src/main/computer/types.js'

const execFileAsync = promisify(execFile)

// Tiny valid 1x1 PNG encoded as base64
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII='

const SAMPLE_TREE_HEADER = [
  'App=com.google.Chrome (pid 4242)',
  'Window: "TBoat Dashboard", App: Google Chrome.'
].join('\n')

function buildSampleTree(bodyLines: string[], footer = 'The focused UI element is 10 textField Search.'): string {
  return `${SAMPLE_TREE_HEADER}\n\n${bodyLines.join('\n')}\n\n${footer}`
}

function createMockHelperScript(dir: string, controlFilePath: string): string {
  const scriptPath = path.join(dir, 'mock-computer-helper.mjs')
  const script = `#!/usr/bin/env node
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';

const CONTROL_FILE = ${JSON.stringify(controlFilePath)};

function loadControl() {
  try {
    return JSON.parse(readFileSync(CONTROL_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveControl(next) {
  writeFileSync(CONTROL_FILE, JSON.stringify(next, null, 2), 'utf8');
}

function recordEvent(event) {
  const ctrl = loadControl();
  if (!Array.isArray(ctrl.events)) ctrl.events = [];
  ctrl.events.push(event);
  saveControl(ctrl);
}

const args = process.argv.slice(2);

if (args.includes('--permission-status')) {
  const ctrl = loadControl();
  const promptAccessibility = args.includes('--prompt-accessibility');
  const promptScreenshots = args.includes('--prompt-screenshots');
  recordEvent({ kind: 'permission-status', promptAccessibility, promptScreenshots });
  if (ctrl.failPermissionCli) {
    process.stderr.write('permission CLI probe disabled for fallback test\\n');
    process.exit(1);
  }
  const perms = ctrl.permissionStatus ?? {
    accessibility: true,
    screenRecording: true,
    screenLocked: false,
    helperBundleId: 'com.tboat.desktop.computer-use'
  };
  process.stdout.write(JSON.stringify(perms) + '\\n');
  process.exit(0);
}

const agentIdx = args.indexOf('--agent');
const tokenIdx = args.indexOf('--token-file');
const sockPath = agentIdx !== -1 ? args[agentIdx + 1] : null;
const tokenFile = tokenIdx !== -1 ? args[tokenIdx + 1] : null;
if (!sockPath || !tokenFile) {
  process.exit(2);
}

const initialCtrl = loadControl();
if (initialCtrl.ignoreSigterm) {
  process.on('SIGTERM', () => {
    recordEvent({ kind: 'sigterm-ignored', pid: process.pid });
  });
}

const tokenFileMode = (await import('node:fs')).statSync(tokenFile).mode & 0o777;
const expectedToken = readFileSync(tokenFile, 'utf8').trim();
recordEvent({
  kind: 'started',
  pid: process.pid,
  sockPath,
  tokenFile,
  tokenFileMode,
  overlayEnv: process.env.TBOAT_COMPUTER_OVERLAY_ENABLED ?? null
});

function makeSnapshot(overrides = {}) {
  const treeText = overrides.treeText ?? [
    'App=com.google.Chrome (pid 4242)',
    'Window: "TBoat Dashboard", App: Google Chrome.',
    '',
    '1 window TBoat Dashboard',
    '\\t2 toolbar Navigation',
    '\\t\\t3 button Back',
    '\\t\\t4 button Forward',
    '\\t\\t5 textField (settable) Address, Value: https://example.com',
    '\\t6 group Content',
    '\\t\\t7 staticText Welcome to TBoat',
    '\\t\\t8 button Submit',
    '\\t\\t9 button (disabled) Save Draft',
    '\\t\\t10 textField (settable) Search, Value: ',
    '\\t\\t11 staticText Status: Ready',
    '',
    'The focused UI element is 10 textField Search.'
  ].join('\\n');

  const noScreenshot = Boolean(overrides.noScreenshot);
  const format = overrides.screenshotFormat === 'jpeg' ? 'jpeg' : 'png';
  return {
    snapshot: {
      id: overrides.id ?? 'com.google.Chrome:4242:101',
      app: { name: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 4242 },
      window: {
        title: overrides.windowTitle ?? 'TBoat Dashboard',
        id: overrides.windowId ?? 101,
        index: overrides.windowIndex ?? 0,
        x: 0,
        y: 0,
        width: 1200,
        height: 800,
        isMinimized: false,
        isOffscreen: false,
        screenIndex: 0
      },
      coordinateSpace: 'window',
      treeText,
      elementCount: 11,
      focusedElementId: 10,
      disabledElementIndexes: overrides.disabledElementIndexes ?? [9],
      ...(overrides.rootElementIndex !== undefined ? { rootElementIndex: overrides.rootElementIndex } : {}),
      truncation: { truncated: false, maxNodes: 1200, maxDepth: 64, maxDepthReached: false }
    },
    screenshot: noScreenshot
      ? null
      : {
          data: ${JSON.stringify(TINY_PNG_BASE64)},
          format,
          width: 2400,
          height: 1600,
          scale: 2
        },
    screenshotStatus: noScreenshot
      ? { state: 'skipped', reason: 'no_screenshot_flag' }
      : { state: 'captured', metadata: { engine: 'cgWindowList', windowId: overrides.windowId ?? 101 } }
  };
}

let inFlight = 0;
let maxConcurrent = 0;

const server = net.createServer((socket) => {
  let buf = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buf += chunk;
    let idx = buf.indexOf('\\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) void handleLine(socket, line);
      idx = buf.indexOf('\\n');
    }
  });
});

async function handleLine(socket, line) {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }

  const send = (payload) => {
    if (!socket.destroyed && socket.writable) {
      socket.write(JSON.stringify(payload) + '\\n');
    }
  };

  if (req.token !== expectedToken) {
    send({
      id: req.id,
      ok: false,
      error: { code: 'permission_denied', message: 'Invalid helper token.' }
    });
    return;
  }

  inFlight += 1;
  if (inFlight > maxConcurrent) maxConcurrent = inFlight;

  const ctrl = loadControl();
  const method = req.method;
  const params = req.params ?? {};

  try {
    if (method === 'handshake') {
      if (typeof ctrl.handshakeDelayMs === 'number' && ctrl.handshakeDelayMs > 0) {
        await new Promise((r) => setTimeout(r, ctrl.handshakeDelayMs));
      }
      const attemptIdx = (ctrl.handshakeCount ?? 0);
      ctrl.handshakeCount = attemptIdx + 1;
      saveControl(ctrl);

      const versions = Array.isArray(ctrl.protocolVersions) ? ctrl.protocolVersions : [1];
      const protoVersion = versions[Math.min(attemptIdx, versions.length - 1)];

      send({
        id: req.id,
        ok: true,
        result: {
          platform: 'darwin',
          provider: 'tboat-computer-use-macos',
          providerVersion: '1.0.0',
          protocolVersion: protoVersion,
          supports: {
            apps: { list: true, bundleIds: true, pids: true, launch: true },
            windows: { list: true, targetById: true, targetByIndex: true, focus: false, moveResize: false },
            observation: {
              screenshot: true,
              annotatedScreenshot: false,
              elementFrames: true,
              ocr: false,
              disabledState: ctrl.disabledStateSupported ?? true,
              treeDiff: false
            },
            actions: {
              click: true,
              typeText: true,
              typeTextElement: true,
              pressKey: true,
              hotkey: true,
              pasteText: true,
              scroll: true,
              drag: true,
              setValue: true,
              performAction: true
            },
            surfaces: { menus: false, dialogs: false, dock: false, menubar: false },
            input: { background: true, screenCaptureKit: true, remoteAccessibility: true }
          }
        }
      });
      return;
    }

    if (method === 'terminate') {
      recordEvent({ kind: 'terminate', maxConcurrent });
      send({ id: req.id, ok: true, result: { terminated: true } });
      setTimeout(() => {
        try { server.close(); } catch {}
        try { unlinkSync(sockPath); } catch {}
        process.exit(0);
      }, 10);
      return;
    }

    if (ctrl.delayByMethod && typeof ctrl.delayByMethod[method] === 'number') {
      await new Promise((r) => setTimeout(r, ctrl.delayByMethod[method]));
    }

    if (method === 'permissions') {
      recordEvent({ kind: 'rpc', method, params });
      const perms = ctrl.permissionStatus ?? {
        accessibility: true,
        screenRecording: true,
        screenLocked: false,
        helperBundleId: 'com.tboat.desktop.computer-use'
      };
      send({
        id: req.id,
        ok: true,
        result: perms
      });
      return;
    }

    if (method === 'listApps') {
      recordEvent({ kind: 'rpc', method, params });
      if (ctrl.closeSocketAndHangOnListApps) {
        // Simulate a hung helper whose socket breaks while the detached process stays alive.
        setInterval(() => {}, 1000);
        socket.destroy();
        return;
      }
      send({
        id: req.id,
        ok: true,
        result: {
          apps: [
            { name: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 4242, isRunning: true, lastUsedAt: null, useCount: null },
            { name: 'Finder', bundleId: 'com.apple.finder', pid: 1001, isRunning: true, lastUsedAt: null, useCount: null }
          ]
        }
      });
      return;
    }

    if (method === 'launchApp') {
      recordEvent({ kind: 'rpc', method, params });
      send({
        id: req.id,
        ok: true,
        result: {
          app: { name: params.app, bundleId: params.app, pid: 5555, isRunning: true },
          launched: true,
          delivery: params.activate ? 'foreground' : 'background'
        }
      });
      return;
    }

    if (method === 'listWindows') {
      const pollIdx = ctrl.listWindowsCallCount ?? 0;
      ctrl.listWindowsCallCount = pollIdx + 1;
      saveControl(ctrl);
      recordEvent({ kind: 'rpc', method, params, pollIdx });

      if (Array.isArray(ctrl.listWindowsSequence) && ctrl.listWindowsSequence.length > 0) {
        const entry = ctrl.listWindowsSequence[Math.min(pollIdx, ctrl.listWindowsSequence.length - 1)];
        if (entry.error) {
          send({ id: req.id, ok: false, error: entry.error });
          return;
        }
        send({ id: req.id, ok: true, result: entry.result });
        return;
      }

      send({
        id: req.id,
        ok: true,
        result: {
          app: { name: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 4242 },
          windows: [
            {
              index: 0,
              id: 101,
              title: 'TBoat Dashboard',
              x: 0,
              y: 0,
              width: 1200,
              height: 800,
              isMinimized: false,
              isOffscreen: false,
              screenIndex: 0
            }
          ]
        }
      });
      return;
    }

    if (method === 'getAppState') {
      const pollIdx = ctrl.getAppStateCallCount ?? 0;
      ctrl.getAppStateCallCount = pollIdx + 1;
      saveControl(ctrl);
      recordEvent({ kind: 'rpc', method, params, pollIdx, tokenFileExists: existsSync(tokenFile) });

      if (Array.isArray(ctrl.getAppStateSequence) && ctrl.getAppStateSequence.length > 0) {
        const entry = ctrl.getAppStateSequence[Math.min(pollIdx, ctrl.getAppStateSequence.length - 1)];
        if (entry.error) {
          send({ id: req.id, ok: false, error: entry.error });
          return;
        }
        send({
          id: req.id,
          ok: true,
          result: makeSnapshot({
            ...entry,
            noScreenshot: params.noScreenshot,
            screenshotFormat: params.screenshotFormat,
            rootElementIndex: params.rootElementIndex
          })
        });
        return;
      }

      send({
        id: req.id,
        ok: true,
        result: makeSnapshot({
          noScreenshot: params.noScreenshot,
          screenshotFormat: params.screenshotFormat,
          rootElementIndex: params.rootElementIndex
        })
      });
      return;
    }

    if (method === 'setValue') {
      recordEvent({ kind: 'rpc', method, params });
      const mode = ctrl.setValueMode ?? 'verified';
      const snap = makeSnapshot({ noScreenshot: params.noScreenshot, id: 'com.google.Chrome:4242:101:after-set' });
      let verification = { state: 'verified', property: 'value' };
      if (mode === 'mismatch') {
        verification = { state: 'unverified', reason: 'value_mismatch', actualPreview: 'stale-old-value' };
      } else if (mode === 'redacted') {
        verification = { state: 'unverified', reason: 'value_mismatch', actualPreview: '[redacted]' };
      } else if (mode === 'truncated-prefix') {
        const longPrefix = String(params.value ?? '').slice(0, 505) + '...';
        verification = { state: 'unverified', reason: 'value_mismatch', actualPreview: longPrefix };
      }
      send({
        id: req.id,
        ok: true,
        result: {
          ...snap,
          action: {
            delivery: params.restoreWindow ? 'foreground' : 'background',
            path: 'accessibility',
            actionName: 'setValue',
            fallbackReason: null,
            targetWindowId: 101,
            targetWindowIndex: 0,
            verification
          }
        }
      });
      return;
    }

    if (method === 'setOverlayEnabled') {
      recordEvent({ kind: 'rpc', method, params });
      send({
        id: req.id,
        ok: true,
        result: { enabled: Boolean(params.enabled) }
      });
      return;
    }

    if (['click', 'performSecondaryAction', 'scroll', 'drag', 'typeText', 'pressKey', 'hotkey', 'pasteText'].includes(method)) {
      recordEvent({ kind: 'rpc', method, params });
      const snapOverrides = ctrl.actionSnapshotOverrides ?? {};
      const snap = makeSnapshot({
        ...snapOverrides,
        noScreenshot: params.noScreenshot,
        screenshotFormat: params.screenshotFormat,
        id: snapOverrides.id ?? ('com.google.Chrome:4242:101:after-' + method)
      });
      const action = {
        delivery: params.restoreWindow ? 'foreground' : 'background',
        path: method === 'pasteText' ? 'clipboard' : (method === 'hotkey' || method === 'pressKey' ? 'synthetic' : 'accessibility'),
        actionName: method,
        fallbackReason: null,
        targetWindowId: 101,
        targetWindowIndex: 0
      };
      if (!ctrl.omitActionVerification) {
        action.verification = { state: 'verified', property: 'selection' };
      }
      send({
        id: req.id,
        ok: true,
        result: { ...snap, action }
      });
      return;
    }

    send({
      id: req.id,
      ok: false,
      error: { code: 'action_not_supported', message: 'Unknown method ' + method }
    });
  } finally {
    inFlight -= 1;
  }
}

const bindDelayMs = typeof initialCtrl.startupBindDelayMs === 'number' ? initialCtrl.startupBindDelayMs : 0;
if (bindDelayMs > 0) {
  setTimeout(() => {
    server.listen(sockPath, () => {
      try { chmodSync(sockPath, 0o600); } catch {}
    });
  }, bindDelayMs);
} else {
  server.listen(sockPath, () => {
    try { chmodSync(sockPath, 0o600); } catch {}
  });
}
`
  writeFileSync(scriptPath, script, { encoding: 'utf8', mode: 0o755 })
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

function readControl(controlFilePath: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(controlFilePath, 'utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

function writeControl(controlFilePath: string, data: Record<string, unknown>): void {
  writeFileSync(controlFilePath, JSON.stringify(data, null, 2), 'utf8')
}

async function fetchJson(
  url: string,
  options: {
    method?: string
    token?: string
    body?: unknown
    headers?: Record<string, string>
  } = {}
): Promise<{ status: number; headers: Headers; json: unknown }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) }
  if (options.token) headers.Authorization = `Bearer ${options.token}`
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'

  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  })
  const text = await res.text()
  let json: unknown = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = text
  }
  return { status: res.status, headers: res.headers, json }
}

// ─── Suite 1: ComputerHelperClient (NDJSON Unix Socket Lifecycle) ─────────────

test('ComputerHelperClient: handshake, 0600 token unlink on connect, single-flight queue, graceful shutdown & tmpdir cleanup', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-client-'))
  const controlFile = path.join(workDir, 'control.json')
  writeControl(controlFile, { delayByMethod: { listApps: 40 } })
  const helperPath = createMockHelperScript(workDir, controlFile)

  const client = new ComputerHelperClient({
    resolveHelperPath: () => helperPath,
    requireDarwinKernel22: false,
    idleShutdownMs: 60_000,
    rpcTimeoutMs: 5_000
  })

  try {
    const handshake = await client.ensureHandshake()
    assert.equal(handshake.protocolVersion, 1)
    assert.equal(handshake.provider, 'tboat-computer-use-macos')

    // Launch two concurrent calls and verify single-flight serialization (maxConcurrent === 1).
    const [r1, r2] = await Promise.all([
      client.call<{ apps: unknown[] }>('listApps', {}),
      client.call<ComputerSnapshotResponse>('getAppState', { app: 'com.google.Chrome', noScreenshot: true })
    ])
    assert.equal(r1.apps.length, 2)
    assert.equal(r2.snapshot.app.bundleId, 'com.google.Chrome')

    const ctrlAfterCalls = readControl(controlFile)
    const events = ctrlAfterCalls.events as Array<Record<string, unknown>>
    const startedEv = events.find((e) => e.kind === 'started')!
    assert.ok(startedEv, 'helper should have recorded start event')
    assert.equal(startedEv.tokenFileMode, 0o600, 'token file must be created with 0600 mode')

    const sockDir = path.dirname(String(startedEv.sockPath))
    assert.equal(statSync(sockDir).mode & 0o777, 0o700, 'socket tmpdir must be 0700')

    const getAppEv = events.find((e) => e.kind === 'rpc' && e.method === 'getAppState')!
    assert.equal(getAppEv.tokenFileExists, false, 'token file must be unlinked immediately on connect')

    await client.shutdown()
    assert.equal(existsSync(sockDir), false, 'socket tmpdir must be removed on shutdown')
    assert.equal(client.getRuntimeState().running, false)

    const ctrlFinal = readControl(controlFile)
    const termEv = (ctrlFinal.events as Array<Record<string, unknown>>).find((e) => e.kind === 'terminate')
    assert.ok(termEv, 'graceful shutdown should send terminate RPC')
    assert.equal(termEv.maxConcurrent, 1, 'RPC calls must be strictly single-flight serialized')
  } finally {
    await client.shutdown()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('ComputerHelperClient: protocolVersion mismatch retries once then throws provider_incompatible', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-proto-'))
  const controlFile = path.join(workDir, 'control.json')
  writeControl(controlFile, { protocolVersions: [99, 99] })
  const helperPath = createMockHelperScript(workDir, controlFile)

  const client = new ComputerHelperClient({
    resolveHelperPath: () => helperPath,
    requireDarwinKernel22: false,
    rpcTimeoutMs: 5_000
  })

  try {
    await assert.rejects(
      () => client.ensureHandshake(),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'provider_incompatible'
    )
    const ctrl = readControl(controlFile)
    assert.equal(ctrl.handshakeCount, 2, 'should retry handshake exactly once on protocol mismatch')

    // Now simulate mismatch on first attempt, recovery to v1 on retry.
    writeControl(controlFile, { protocolVersions: [2, 1], handshakeCount: 0 })
    const hs = await client.ensureHandshake()
    assert.equal(hs.protocolVersion, 1)
    assert.equal(readControl(controlFile).handshakeCount, 2)
  } finally {
    await client.shutdown()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('ComputerHelperClient: RPC timeout shuts down helper and cleans up, idle timer auto-shuts down', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-timeout-'))
  const controlFile = path.join(workDir, 'control.json')
  writeControl(controlFile, { delayByMethod: { listApps: 400 } })
  const helperPath = createMockHelperScript(workDir, controlFile)

  const client = new ComputerHelperClient({
    resolveHelperPath: () => helperPath,
    requireDarwinKernel22: false,
    rpcTimeoutMs: 120,
    idleShutdownMs: 180
  })

  try {
    await assert.rejects(
      () => client.call('listApps', {}),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'action_timeout'
    )
    assert.equal(client.getRuntimeState().running, false, 'helper must shut down on RPC timeout')

    // Remove delay and verify lazy restart + idle auto-shutdown.
    writeControl(controlFile, {})
    const res = await client.call<{ apps: unknown[] }>('listApps', {})
    assert.equal(res.apps.length, 2)
    assert.equal(client.getRuntimeState().running, true)

    await new Promise((r) => setTimeout(r, 350))
    assert.equal(client.getRuntimeState().running, false, 'helper must auto-shutdown after idle period')
  } finally {
    await client.shutdown()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('probeHelperPermissions: supports Swift boolean format, Orca string format, and prompt flags', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-perms-'))
  const controlFile = path.join(workDir, 'control.json')
  writeControl(controlFile, {
    permissionStatus: {
      accessibility: true,
      screenRecording: false,
      screenLocked: false,
      helperBundleId: 'com.tboat.desktop.computer-use'
    }
  })
  const helperPath = createMockHelperScript(workDir, controlFile)

  try {
    const p1 = await probeHelperPermissions(helperPath, { prompt: 'screen_recording' })
    assert.equal(p1.accessibility, true)
    assert.equal(p1.screenRecording, false)
    assert.equal(p1.helperBundleId, 'com.tboat.desktop.computer-use')

    const events = readControl(controlFile).events as Array<Record<string, unknown>>
    assert.equal(events[0]?.promptScreenshots, true)
    assert.equal(events[0]?.promptAccessibility, false)

    // Independent boolean prompt flags allow prompting both panes at once
    await probeHelperPermissions(helperPath, { promptAccessibility: true, promptScreenshots: true })
    const eventsAfterBoth = readControl(controlFile).events as Array<Record<string, unknown>>
    assert.equal(eventsAfterBoth[1]?.promptAccessibility, true)
    assert.equal(eventsAfterBoth[1]?.promptScreenshots, true)

    // Verify Orca-style string status parser compatibility
    const parsedOrca = parsePermissionStatusJson({
      accessibility: 'granted',
      screenshots: 'not-granted',
      sessionLocked: true
    })
    assert.equal(parsedOrca.accessibility, true)
    assert.equal(parsedOrca.screenRecording, false)
    assert.equal(parsedOrca.screenLocked, true)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('ComputerSidecarManager.permissions: prompts both panes when id omitted, honors skipGranted, and forwards prompt in RPC fallback', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-perm-flows-'))
  const controlFile = path.join(workDir, 'control.json')
  writeControl(controlFile, {
    permissionStatus: {
      accessibility: true,
      screenRecording: false,
      screenLocked: false,
      helperBundleId: 'com.tboat.desktop.computer-use'
    }
  })
  const helperPath = createMockHelperScript(workDir, controlFile)

  const manager = new ComputerSidecarManager({
    getEnabled: () => true,
    helperPathOverride: helperPath,
    platformOverride: 'darwin',
    clientOptions: {
      requireDarwinKernel22: false,
      idleShutdownMs: 60_000,
      rpcTimeoutMs: 5_000
    }
  })

  try {
    // 1. prompt: true with no id prompts BOTH accessibility and screenshots
    await manager.permissions({ prompt: true })
    let events = readControl(controlFile).events as Array<Record<string, unknown>>
    assert.equal(events.length, 1)
    assert.equal(events[0]?.promptAccessibility, true)
    assert.equal(events[0]?.promptScreenshots, true)

    // 2. prompt: true + skipGranted: true probes non-prompted first, then prompts ONLY ungranted screenshots
    writeControl(controlFile, {
      permissionStatus: {
        accessibility: true,
        screenRecording: false,
        screenLocked: false,
        helperBundleId: 'com.tboat.desktop.computer-use'
      }
    })
    await manager.permissions({ prompt: true, skipGranted: true })
    events = readControl(controlFile).events as Array<Record<string, unknown>>
    assert.equal(events.length, 2)
    assert.deepEqual(
      { ax: events[0]?.promptAccessibility, sr: events[0]?.promptScreenshots },
      { ax: false, sr: false }
    )
    assert.deepEqual(
      { ax: events[1]?.promptAccessibility, sr: events[1]?.promptScreenshots },
      { ax: false, sr: true }
    )

    // 3. prompt: true + skipGranted: true when both are already granted skips prompting completely
    writeControl(controlFile, {
      permissionStatus: {
        accessibility: true,
        screenRecording: true,
        screenLocked: false,
        helperBundleId: 'com.tboat.desktop.computer-use'
      }
    })
    await manager.permissions({ prompt: true, skipGranted: true })
    events = readControl(controlFile).events as Array<Record<string, unknown>>
    assert.equal(events.length, 1)
    assert.deepEqual(
      { ax: events[0]?.promptAccessibility, sr: events[0]?.promptScreenshots },
      { ax: false, sr: false }
    )

    // 4. RPC fallback forwards id, prompt, promptAccessibility/promptScreenshots, and skipGranted
    writeControl(controlFile, {
      failPermissionCli: true,
      permissionStatus: {
        accessibility: false,
        screenRecording: false,
        screenLocked: false,
        helperBundleId: 'com.tboat.desktop.computer-use'
      }
    })
    const fallbackRes = await manager.permissions({ prompt: true, skipGranted: true })
    assert.equal(fallbackRes.accessibility, false)
    assert.equal(fallbackRes.screenRecording, false)
    events = readControl(controlFile).events as Array<Record<string, unknown>>
    const rpcEv = events.find((e) => e.kind === 'rpc' && e.method === 'permissions')
    assert.ok(rpcEv, 'should fall back to RPC permissions when CLI probe fails')
    assert.deepEqual(rpcEv.params, {
      prompt: true,
      promptAccessibility: true,
      promptScreenshots: true,
      skipGranted: true
    })
  } finally {
    await manager.dispose()
    rmSync(workDir, { recursive: true, force: true })
  }
})

// ─── Suite 2: treeDiff & Query Filter ─────────────────────────────────────────

test('treeDiff: computes changed (~), coalesced removed ranges (- a, b-c), no-change, fallbacks, and 50% size guard', () => {
  assert.equal(formatIndexRanges([3, 5, 6, 7, 8, 9, 14]), '3, 5-9, 14')

  const baseLines = [
    '1 window Main Workspace',
    '\t2 toolbar Top Navigation Bar with Controls',
    '\t\t3 button Back Navigation History',
    '\t\t4 button Forward Navigation History',
    '\t\t5 button Reload Current Page',
    '\t\t6 button Home Dashboard Link',
    '\t\t7 button Bookmarks Menu Trigger',
    '\t\t8 textField (settable) Address Bar, Value: https://example.com/overview',
    '\t9 group Primary Document Body Container',
    '\t\t10 staticText Document Heading: Quarterly Architecture Review Notes',
    '\t\t11 staticText Subtitle: Updated 5 minutes ago by Engineering Team',
    '\t\t12 button (selected) Overview Tab',
    '\t\t13 button Details Tab',
    '\t\t14 button History Tab',
    '\t\t15 staticText Paragraph 1 with enough descriptive context to keep full snapshot size realistic.',
    '\t\t16 staticText Paragraph 2 describing background accessibility automation workflows in detail.'
  ]
  const prevTree = buildSampleTree(baseLines)

  // 1. No change
  const noChange = computeTreeDiff(prevTree, prevTree, 'snap-1')
  assert.ok(noChange)
  assert.deepEqual(noChange.treeDiff, { baseSnapshotId: 'snap-1', changed: 0, added: 0, removed: 0 })
  assert.match(noChange.treeText, /No change in the accessibility tree since the previous snapshot\./)

  // 2. Changed + coalesced removed ranges (remove 3, 5, 6, 7, 14; change 8)
  const changedLines = baseLines
    .filter((l) => !/^\t*(?:3|5|6|7|14) /.test(l))
    .map((l) =>
      l.includes('8 textField')
        ? '\t\t8 textField (settable) Address Bar, Value: https://example.com/settings'
        : l
    )
  const nextChangedTree = buildSampleTree(changedLines)
  const diff = computeTreeDiff(prevTree, nextChangedTree, 'snap-1')
  assert.ok(diff)
  assert.deepEqual(diff.treeDiff, { baseSnapshotId: 'snap-1', changed: 1, added: 0, removed: 5 })
  assert.match(diff.treeText, /^~ \t\t8 textField \(settable\) Address Bar, Value: https:\/\/example\.com\/settings$/m)
  assert.match(diff.treeText, /^- 3, 5-7, 14$/m)

  // 3. Addition forces full-tree fallback (returns null)
  const addedTree = buildSampleTree([...baseLines, '\t\t17 button Newly Added Action'])
  assert.equal(computeTreeDiff(prevTree, addedTree, 'snap-1'), null)

  // 4. Parent-chain / depth change forces full-tree fallback
  const reparentedTree = buildSampleTree(
    baseLines.map((l) => (l.includes('14 button') ? '\t14 button History Tab' : l))
  )
  assert.equal(computeTreeDiff(prevTree, reparentedTree, 'snap-1'), null)

  // 5. Reorder forces full-tree fallback
  const reorderedLines = [...baseLines]
  const tmp = reorderedLines[11]!
  reorderedLines[11] = reorderedLines[12]!
  reorderedLines[12] = tmp
  assert.equal(computeTreeDiff(prevTree, buildSampleTree(reorderedLines), 'snap-1'), null)

  // 6. >50% size guard discards diff when nearly everything changes
  const allModifiedLines = baseLines.map((l) => `${l} [modified-payload-extra-characters]`)
  const allModifiedTree = buildSampleTree(allModifiedLines)
  assert.equal(computeTreeDiff(prevTree, allModifiedTree, 'snap-1'), null)
})

test('TreeDiffCache: 32-entry LRU eviction, 120s TTL, and window-change reset', () => {
  let fakeNow = 1_000_000
  const cache = new TreeDiffCache({ maxEntries: 2, ttlMs: 120_000, now: () => fakeNow })

  const bigTree = buildSampleTree(
    Array.from({ length: 15 }, (_, i) => `\t${i + 1} staticText Row item number ${i + 1} with descriptive text`)
  )
  const makeSnap = (pid: number, windowId: number, id: string, treeText = bigTree) => ({
    id,
    app: { name: 'App', bundleId: 'com.test.app', pid },
    window: {
      title: 'Win',
      id: windowId,
      index: 0,
      x: 0,
      y: 0,
      width: 800,
      height: 600,
      isMinimized: false,
      isOffscreen: false,
      screenIndex: 0
    },
    coordinateSpace: 'window' as const,
    treeText,
    elementCount: 15,
    focusedElementId: null,
    truncation: { truncated: false, maxNodes: 1200, maxDepth: 64, maxDepthReached: false }
  })

  // Seed pid 1, then diff same window
  const s1 = cache.applyAndRecord(makeSnap(1, 10, 's1'), { enableDiff: false })
  assert.equal(s1.treeDiff, undefined)
  const s2 = cache.applyAndRecord(makeSnap(1, 10, 's2'), { enableDiff: true })
  assert.equal(s2.treeDiff?.baseSnapshotId, 's1')

  // Window change resets to full tree
  const s3 = cache.applyAndRecord(makeSnap(1, 20, 's3'), { enableDiff: true })
  assert.equal(s3.treeDiff, undefined)

  // Fill LRU (maxEntries: 2) -> pid 2 and pid 3 evict pid 1
  cache.applyAndRecord(makeSnap(2, 10, 'p2'), { enableDiff: false })
  cache.applyAndRecord(makeSnap(3, 10, 'p3'), { enableDiff: false })
  assert.equal(cache.size, 2)
  const afterEvict = cache.applyAndRecord(makeSnap(1, 20, 's4'), { enableDiff: true })
  assert.equal(afterEvict.treeDiff, undefined, 'evicted pid 1 must fall back to full tree')

  // TTL expiry after >120s
  fakeNow += 120_001
  const afterExpiry = cache.applyAndRecord(makeSnap(1, 20, 's5'), { enableDiff: true })
  assert.equal(afterExpiry.treeDiff, undefined, 'expired baseline must fall back to full tree')
})

test('filterTreeByQuery: preserves ancestor chain, clips ancestor lines, respects maxElements, ignores numeric index itself', () => {
  const tree = buildSampleTree([
    '1 window Main',
    '\t2 group Sidebar',
    '\t... 2 extra sidebar items',
    '\t\t3 button Inbox',
    '\t\t4 button Archive',
    '\t5 group Editor',
    '\t\t12 button Save Changes',
    '\t\t13 button Save Draft'
  ])

  const parsed = parseAccessibilityTree(tree)
  assert.equal(parsed.elements.find((e) => e.index === 12)?.parentIndex, 5)
  assert.equal(parsed.elements.find((e) => e.index === 5)?.parentIndex, 1)

  // Matching "save" with maxElements=1 shows first match + ancestors (1, 5)
  const filtered = filterTreeByQuery(tree, { query: 'save', maxElements: 1 })
  assert.match(filtered, /2 of 7 elements match "save"; showing first 1 with their ancestors\./)
  assert.match(filtered, /^1 window Main$/m)
  assert.match(filtered, /^\t5 group Editor$/m)
  assert.match(filtered, /^\t\t12 button Save Changes$/m)
  assert.doesNotMatch(filtered, /13 button Save Draft/)
  assert.doesNotMatch(filtered, /Sidebar/)

  // Matching "inbox" clips multi-line ancestor (2 group Sidebar) to its first line
  const inboxFiltered = filterTreeByQuery(tree, { query: 'inbox' })
  assert.match(inboxFiltered, /^\t2 group Sidebar$/m)
  assert.doesNotMatch(inboxFiltered, /extra sidebar items/)
  assert.match(inboxFiltered, /^\t\t3 button Inbox$/m)

  // Searching "12" does NOT match element index 12 itself
  const indexSearch = filterTreeByQuery(tree, { query: '12' })
  assert.match(indexSearch, /No elements match "12"\./)
})

// ─── Suite 3: ComputerSidecarManager (Shortcuts, setValue, wait, Screenshot Offload, Status) ─

test('System-shortcut blocklist blocks destructive macOS chords unless allowSystemShortcut=true', () => {
  assert.deepEqual(parseKeyChord('Cmd++', 'darwin'), { modifiers: ['cmd'], key: '+' })
  assert.deepEqual(parseKeyChord('CommandOrControl+Shift+Delete', 'darwin'), {
    modifiers: ['cmd', 'shift'],
    key: 'backspace'
  })

  const blockedMac = [
    'Cmd+Q',
    'Command+Q',
    'Meta+Q',
    'Cmd+Ctrl+Q',
    'Cmd+Shift+Q',
    'Cmd+Option+Esc',
    'Cmd+Alt+Escape',
    'Cmd+Shift+Delete',
    'CommandOrControl+Shift+Backspace'
  ]
  for (const chord of blockedMac) {
    assert.ok(
      getBlockedSystemShortcutReason(chord, 'darwin'),
      `expected "${chord}" to be blocked on darwin`
    )
  }

  assert.equal(getBlockedSystemShortcutReason('Cmd+C', 'darwin'), null)
  assert.equal(getBlockedSystemShortcutReason('Cmd+L', 'darwin'), null)
  assert.equal(getBlockedSystemShortcutReason('Cmd++', 'darwin'), null)
})

test('ComputerSidecarManager: shortcut enforcement, setValue verification_failed, wait polling, screenshot offload & status', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-mgr-'))
  const screenshotDir = path.join(workDir, 'shots')
  const controlFile = path.join(workDir, 'control.json')
  writeControl(controlFile, {})
  const helperPath = createMockHelperScript(workDir, controlFile)

  let enabled = true
  const statusEvents: unknown[] = []
  const manager = new ComputerSidecarManager({
    getEnabled: () => enabled,
    helperPathOverride: helperPath,
    screenshotDir,
    platformOverride: 'darwin',
    waitPollMs: 25,
    clientOptions: {
      requireDarwinKernel22: false,
      idleShutdownMs: 60_000,
      rpcTimeoutMs: 5_000
    },
    onStateChanged: (s) => statusEvents.push(s)
  })

  try {
    // 1. Capabilities flips observation.treeDiff to true
    const caps = await manager.capabilities()
    assert.equal(caps.supports.observation.treeDiff, true)
    assert.equal(caps.supports.input.background, true)

    // 2. Shortcut blocklist & allowSystemShortcut override
    await assert.rejects(
      () => manager.hotkey({ app: 'com.google.Chrome', key: 'Cmd+Q' }),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'system_shortcut_blocked'
    )
    const allowedQuit = await manager.hotkey({
      app: 'com.google.Chrome',
      key: 'Cmd+Q',
      allowSystemShortcut: true,
      noScreenshot: true
    })
    assert.equal(allowedQuit.action.actionName, 'hotkey')

    // 3. setValue value_mismatch -> verification_failed, redacted/truncated -> readback_unsupported
    writeControl(controlFile, { setValueMode: 'mismatch' })
    await assert.rejects(
      () => manager.setValue({ app: 'com.google.Chrome', elementIndex: 5, value: 'https://tboat.dev', noScreenshot: true }),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'verification_failed'
    )

    writeControl(controlFile, { setValueMode: 'redacted' })
    const redactedRes = await manager.setValue({
      app: 'com.google.Chrome',
      elementIndex: 5,
      value: 's3cr3t',
      noScreenshot: true
    })
    assert.deepEqual(redactedRes.action.verification, {
      state: 'unverified',
      reason: 'readback_unsupported',
      actualPreview: '[redacted]'
    })

    writeControl(controlFile, { setValueMode: 'truncated-prefix' })
    const longVal = 'A'.repeat(600)
    const truncRes = await manager.setValue({
      app: 'com.google.Chrome',
      elementIndex: 5,
      value: longVal,
      noScreenshot: true
    })
    assert.equal(truncRes.action.verification.state, 'unverified')
    assert.equal(truncRes.action.verification.reason, 'readback_unsupported')

    // 4. Screenshot offload to 0700 dir / 0600 file + 24h cleanup
    mkdirSync(screenshotDir, { recursive: true, mode: 0o700 })
    const oldShotPath = path.join(screenshotDir, 'shot-1000000000000-deadbeef.png')
    writeFileSync(oldShotPath, Buffer.from('stale'), { mode: 0o600 })
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000)
    utimesSync(oldShotPath, twoDaysAgo, twoDaysAgo)

    writeControl(controlFile, {})
    const state1 = await manager.getAppState({ app: 'com.google.Chrome' }, 'sess-alpha')
    assert.ok(state1.screenshot?.path)
    assert.equal(state1.screenshot.data, undefined, 'raw base64 data must be omitted from offloaded SnapshotResponse')
    assert.equal(state1.screenshot.dataOmitted, true)
    assert.ok(state1.screenshot.expiresAt)
    assert.match(path.basename(state1.screenshot.path), /^shot-\d+-[0-9a-f]{8}\.png$/)
    assert.equal(statSync(state1.screenshot.path).mode & 0o777, 0o600)
    assert.equal(existsSync(oldShotPath), false, 'stale >24h screenshots must be cleaned up')

    // Dedicated screenshot tool returns top-level metadata + base64
    const shotRes = await manager.screenshot({ app: 'com.google.Chrome', format: 'jpeg' })
    assert.equal(shotRes.mimeType, 'image/jpeg')
    assert.equal(shotRes.appName, 'Google Chrome')
    assert.equal(shotRes.scale, 2)
    assert.equal(shotRes.base64, TINY_PNG_BASE64)
    assert.match(path.basename(shotRes.path), /^shot-\d+-[0-9a-f]{8}\.jpg$/)

    // 5. wait polling: text (recovers from transient window_not_found, matches on 3rd poll)
    writeControl(controlFile, {
      getAppStateCallCount: 0,
      getAppStateSequence: [
        { error: { code: 'window_not_found', message: 'Window opening...' } },
        { treeText: buildSampleTree(['1 window App', '\t2 staticText Loading...']) },
        { treeText: buildSampleTree(['1 window App', '\t2 staticText Build Succeeded!']) }
      ]
    })
    const waitTextRes = await manager.wait({
      app: 'com.google.Chrome',
      text: 'build succeeded',
      timeoutMs: 2_000
    })
    assert.equal(waitTextRes.wait.kind, 'text')
    assert.ok('snapshot' in waitTextRes)
    assert.match(waitTextRes.snapshot.treeText, /Build Succeeded!/)

    // 6. wait polling: enabled (waits until matching element is no longer disabled)
    writeControl(controlFile, {
      getAppStateCallCount: 0,
      getAppStateSequence: [
        {
          treeText: buildSampleTree(['1 window App', '\t9 button (disabled) Publish']),
          disabledElementIndexes: [9]
        },
        {
          treeText: buildSampleTree(['1 window App', '\t9 button Publish']),
          disabledElementIndexes: []
        }
      ]
    })
    const waitEnabledRes = await manager.wait({
      app: 'com.google.Chrome',
      enabled: 'Publish',
      timeoutMs: 2_000
    })
    assert.equal(waitEnabledRes.wait.kind, 'enabled')
    assert.ok('snapshot' in waitEnabledRes)
    assert.match(waitEnabledRes.snapshot.treeText, /9 button Publish/)

    // 7. wait polling: windowTitle success + reject windowId combo + empty-title Screen Recording timeout hint
    await assert.rejects(
      () => manager.wait({ app: 'com.google.Chrome', windowTitle: 'Inbox', windowId: 101 }),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'invalid_argument'
    )

    writeControl(controlFile, {
      listWindowsCallCount: 0,
      listWindowsSequence: [
        {
          result: {
            app: { name: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 4242 },
            windows: [{ index: 0, id: 101, title: 'Loading', x: 0, y: 0, width: 800, height: 600, isMinimized: false, isOffscreen: false, screenIndex: 0 }]
          }
        },
        {
          result: {
            app: { name: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 4242 },
            windows: [{ index: 0, id: 101, title: 'Settings - TBoat', x: 0, y: 0, width: 800, height: 600, isMinimized: false, isOffscreen: false, screenIndex: 0 }]
          }
        }
      ]
    })
    const waitWinRes = await manager.wait({
      app: 'com.google.Chrome',
      windowTitle: 'settings',
      timeoutMs: 2_000
    })
    assert.equal(waitWinRes.wait.kind, 'windowTitle')
    assert.ok('matchedWindow' in waitWinRes)
    assert.equal(waitWinRes.matchedWindow.title, 'Settings - TBoat')

    // Timeout with empty window titles emits Screen Recording hint
    writeControl(controlFile, {
      listWindowsCallCount: 0,
      listWindowsSequence: [
        {
          result: {
            app: { name: 'Google Chrome', bundleId: 'com.google.Chrome', pid: 4242 },
            windows: [{ index: 0, id: 101, title: '', x: 0, y: 0, width: 800, height: 600, isMinimized: false, isOffscreen: false, screenIndex: 0 }]
          }
        }
      ]
    })
    await assert.rejects(
      () => manager.wait({ app: 'com.google.Chrome', windowTitle: 'NeverAppears', timeoutMs: 80 }),
      (err: unknown) =>
        err instanceof ComputerControlError &&
        err.code === 'wait_timeout' &&
        /Screen Recording/i.test(err.message)
    )

    // 8. testConnection, getStatus, notifyEnabledChanged
    writeControl(controlFile, {})
    const connTest = await manager.testConnection()
    assert.equal(connTest.ok, true)
    assert.equal(connTest.appCount, 2)
    assert.equal(connTest.capabilities?.backgroundInput, true)
    assert.equal(connTest.permissions?.accessibility, true)

    enabled = false
    await manager.notifyEnabledChanged()
    const disabledStatus = await manager.getStatus({ refresh: true })
    assert.equal(disabledStatus.enabled, false)
    assert.equal(disabledStatus.helperState, 'disabled')
    assert.equal(disabledStatus.helperPid, null)
    assert.equal(disabledStatus.permissions?.accessibility, true)
    assert.ok(statusEvents.length > 0)
  } finally {
    await manager.dispose()
    rmSync(workDir, { recursive: true, force: true })
  }
})

// ─── Suite 4: ComputerControlServer (Auth, Disabled Gate, Read-Only Freeze, 17 Tools, MCP Image) ─

test('ComputerControlServer: auth, computer_disabled 403, per-session withReadOnlyFreeze, 17 MCP tools & inline image block', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-srv-'))
  const screenshotDir = path.join(workDir, 'shots')
  const controlFile = path.join(workDir, 'control.json')
  writeControl(controlFile, {})
  const helperPath = createMockHelperScript(workDir, controlFile)

  let enabled = true
  const manager = new ComputerSidecarManager({
    getEnabled: () => enabled,
    helperPathOverride: helperPath,
    screenshotDir,
    platformOverride: 'darwin',
    clientOptions: {
      requireDarwinKernel22: false,
      idleShutdownMs: 60_000,
      rpcTimeoutMs: 5_000
    }
  })

  const server = new ComputerControlServer(manager, {
    isEnabled: () => enabled
  })

  try {
    const conn = await server.start()
    const mcpConfig = server.getMcpConfig('session-A', '/tmp/bin')
    assert.equal(mcpConfig?.mcpUrl, `${conn.baseUrl}/mcp?session=session-A`)
    assert.equal(mcpConfig?.binDir, '/tmp/bin')

    // 1. Auth required
    const unauth = await fetchJson(`${conn.baseUrl}/api/computer/health`)
    assert.equal(unauth.status, 401)
    assert.match(unauth.headers.get('www-authenticate') ?? '', /tboat-computer/)

    const wrongToken = await fetchJson(`${conn.baseUrl}/api/computer/health`, { token: 'wrong-token' })
    assert.equal(wrongToken.status, 401)

    // 2. Health & exact 17 tools + readOnlyHint annotations
    const health = await fetchJson(`${conn.baseUrl}/api/computer/health`, { token: conn.token })
    assert.equal(health.status, 200)
    assert.equal((health.json as Record<string, unknown>).toolCount, 17)

    const toolsRes = await fetchJson(`${conn.baseUrl}/api/computer/tools`, { token: conn.token })
    assert.equal(toolsRes.status, 200)
    const tools = (toolsRes.json as { tools: typeof COMPUTER_MCP_TOOLS }).tools
    assert.equal(tools.length, 17)

    const readOnlyNames = tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name).sort()
    const mutatingNames = tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name).sort()
    assert.deepEqual(readOnlyNames, [
      'computer_capabilities',
      'computer_get_app_state',
      'computer_list_apps',
      'computer_list_windows',
      'computer_permissions',
      'computer_screenshot',
      'computer_wait'
    ])
    assert.deepEqual(mutatingNames, [
      'computer_click',
      'computer_drag',
      'computer_hotkey',
      'computer_launch_app',
      'computer_paste_text',
      'computer_press_key',
      'computer_scroll',
      'computer_secondary_action',
      'computer_set_value',
      'computer_type_text'
    ])

    // 3. MCP initialize, ping, GET 405, DELETE 204, tools/list
    const initRes = await fetchJson(`${conn.baseUrl}/mcp`, {
      method: 'POST',
      token: conn.token,
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }
    })
    assert.equal(initRes.status, 200)
    const initResult = (
      initRes.json as {
        result?: {
          protocolVersion?: string
          serverInfo?: { name?: string }
          instructions?: unknown
        }
      }
    ).result
    assert.equal(initResult?.serverInfo?.name, 'tboat-computer')
    assert.equal(typeof initResult?.instructions, 'string')
    assert.ok((initResult?.instructions as string).length > 0)
    assert.equal(initResult?.instructions, buildComputerUseInstructions())
    assert.ok((initResult?.instructions as string).includes('sole authoritative desktop GUI automation runtime'))
    assert.ok((initResult?.instructions as string).includes('do NOT load or read external desktop/computer-use'))
    assert.ok((initResult?.instructions as string).includes('SKILL.md'))
    assert.ok((initResult?.instructions as string).includes('action_x = px / screenshot.scale'))
    const mcpSessionId = initRes.headers.get('mcp-session-id')
    assert.ok(mcpSessionId)

    const notifRes = await fetchJson(`${conn.baseUrl}/mcp`, {
      method: 'POST',
      token: conn.token,
      headers: { 'Mcp-Session-Id': mcpSessionId },
      body: { jsonrpc: '2.0', method: 'notifications/initialized' }
    })
    assert.equal(notifRes.status, 202)

    const getMcp = await fetchJson(`${conn.baseUrl}/mcp`, { method: 'GET', token: conn.token })
    assert.equal(getMcp.status, 405)

    // 4. Inline MCP image block with audience: ['assistant'] & omitted base64 in JSON text block
    const mcpShotRes = await fetchJson(`${conn.baseUrl}/mcp`, {
      method: 'POST',
      token: conn.token,
      body: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'computer_screenshot', arguments: { app: 'com.google.Chrome' } }
      }
    })
    assert.equal(mcpShotRes.status, 200)
    const shotContent = (mcpShotRes.json as { result: { content: Array<Record<string, unknown>> } }).result.content
    assert.equal(shotContent.length, 2)
    assert.equal(shotContent[0]?.type, 'text')
    const shotMeta = JSON.parse(String(shotContent[0]?.text)) as Record<string, unknown>
    assert.equal('base64' in shotMeta, false, 'base64 must be omitted from MCP JSON text block')
    assert.equal(shotMeta.appName, 'Google Chrome')
    assert.deepEqual(shotContent[1], {
      type: 'image',
      data: TINY_PNG_BASE64,
      mimeType: 'image/png',
      annotations: { audience: ['assistant'] }
    })

    // Also verify get_app_state with screenshot emits inline image block, while noScreenshot emits only text
    const mcpStateWithShot = await fetchJson(`${conn.baseUrl}/mcp`, {
      method: 'POST',
      token: conn.token,
      body: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'computer_get_app_state', arguments: { app: 'com.google.Chrome' } }
      }
    })
    const stateContent = (mcpStateWithShot.json as { result: { content: Array<Record<string, unknown>> } }).result.content
    assert.equal(stateContent.length, 2)
    assert.deepEqual(stateContent[1]?.annotations, { audience: ['assistant'] })
    const stateTextParsed = JSON.parse(String(stateContent[0]?.text)) as ComputerSnapshotResponse
    assert.equal(stateTextParsed.screenshot?.data, undefined)
    assert.equal(stateTextParsed.screenshot?.base64, undefined)

    const mcpStateNoShot = await fetchJson(`${conn.baseUrl}/mcp`, {
      method: 'POST',
      token: conn.token,
      body: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'computer_get_app_state', arguments: { app: 'com.google.Chrome', noScreenshot: true } }
      }
    })
    assert.equal(
      (mcpStateNoShot.json as { result: { content: Array<Record<string, unknown>> } }).result.content.length,
      1
    )

    // 5. Per-session withReadOnlyFreeze blocks mutating on session-A, allows read-only on session-A & mutating on session-B
    await server.withReadOnlyFreeze(async () => {
      const frozenMut = await fetchJson(`${conn.baseUrl}/mcp?session=session-A`, {
        method: 'POST',
        token: conn.token,
        body: {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'computer_click', arguments: { app: 'com.google.Chrome', elementIndex: 8, noScreenshot: true } }
        }
      })
      const frozenPayload = frozenMut.json as { result: { isError: boolean; content: Array<{ text: string }> } }
      assert.equal(frozenPayload.result.isError, true)
      assert.equal(JSON.parse(frozenPayload.result.content[0]!.text).code, 'computer_read_only_frozen')

      const frozenRead = await fetchJson(`${conn.baseUrl}/mcp?session=session-A`, {
        method: 'POST',
        token: conn.token,
        body: {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'computer_list_apps', arguments: {} }
        }
      })
      assert.equal((frozenRead.json as { result: { isError?: boolean } }).result.isError, undefined)

      const otherSessionMut = await fetchJson(`${conn.baseUrl}/mcp?session=session-B`, {
        method: 'POST',
        token: conn.token,
        body: {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'computer_click', arguments: { app: 'com.google.Chrome', elementIndex: 8, noScreenshot: true } }
        }
      })
      assert.equal((otherSessionMut.json as { result: { isError?: boolean } }).result.isError, undefined)
    }, 'session-A')

    // 6. Fail-closed computer_disabled (403 on REST, isError on MCP)
    enabled = false
    const disabledRest = await fetchJson(`${conn.baseUrl}/api/computer/call`, {
      method: 'POST',
      token: conn.token,
      body: { tool: 'computer_list_apps', args: {} }
    })
    assert.equal(disabledRest.status, 403)
    assert.equal((disabledRest.json as Record<string, unknown>).code, 'computer_disabled')

    const disabledMcp = await fetchJson(`${conn.baseUrl}/mcp`, {
      method: 'POST',
      token: conn.token,
      body: {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'computer_list_apps', arguments: {} }
      }
    })
    const disabledPayload = disabledMcp.json as { result: { isError: boolean; content: Array<{ text: string }> } }
    assert.equal(disabledPayload.result.isError, true)
    assert.equal(JSON.parse(disabledPayload.result.content[0]!.text).code, 'computer_disabled')

    const delRes = await fetchJson(`${conn.baseUrl}/mcp`, {
      method: 'DELETE',
      token: conn.token,
      headers: { 'Mcp-Session-Id': mcpSessionId }
    })
    assert.equal(delRes.status, 204)
  } finally {
    await server.stop()
    await manager.dispose()
    rmSync(workDir, { recursive: true, force: true })
  }
})

// ─── Suite 5: ensureComputerCliShim ───────────────────────────────────────────

test('ensureComputerCliShim: installs executable CLI and dispatches Orca-style subcommands against ComputerControlServer', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-cli-'))
  const calls: Array<{ method: string; args: unknown }> = []

  const mockTarget: ComputerControlTarget = {
    async capabilities() {
      calls.push({ method: 'capabilities', args: {} })
      return {
        platform: 'darwin',
        provider: 'tboat-computer-use-macos',
        providerVersion: '1.0.0',
        protocolVersion: 1,
        supports: {
          apps: { list: true, bundleIds: true, pids: true, launch: true },
          windows: { list: true, targetById: true, targetByIndex: true, focus: false, moveResize: false },
          observation: { screenshot: true, annotatedScreenshot: false, elementFrames: true, ocr: false, disabledState: true, treeDiff: true },
          actions: { click: true, typeText: true, typeTextElement: true, pressKey: true, hotkey: true, pasteText: true, scroll: true, drag: true, setValue: true, performAction: true },
          surfaces: { menus: false, dialogs: false, dock: false, menubar: false },
          input: { background: true, screenCaptureKit: true, remoteAccessibility: true }
        }
      } as ComputerHandshakeResult
    },
    async permissions(args) {
      calls.push({ method: 'permissions', args })
      return {
        platform: 'darwin',
        helperAppPath: '/mock/helper',
        helperBundleId: 'com.tboat.desktop.computer-use',
        accessibility: true,
        screenRecording: true,
        screenLocked: false,
        permissions: [
          { id: 'accessibility', status: 'granted' },
          { id: 'screenshots', status: 'granted' }
        ],
        openedSettings: false,
        nextStep: null
      }
    },
    async listApps() {
      calls.push({ method: 'listApps', args: {} })
      return { apps: [{ name: 'Safari', bundleId: 'com.apple.Safari', pid: 777, isRunning: true }] }
    },
    async launchApp(args) {
      calls.push({ method: 'launchApp', args })
      return { app: { name: args.app, bundleId: args.app, pid: 778, isRunning: true }, launched: true, delivery: args.activate ? 'foreground' : 'background' }
    },
    async listWindows(args) {
      calls.push({ method: 'listWindows', args })
      return { app: { name: 'Safari', bundleId: args.app, pid: 777 }, windows: [] }
    },
    async getAppState(args) {
      calls.push({ method: 'getAppState', args })
      return {
        snapshot: {
          id: 'snap-cli',
          app: { name: 'Safari', bundleId: args.app, pid: 777 },
          window: { title: 'Home', id: 1, index: 0, x: 0, y: 0, width: 1000, height: 700, isMinimized: false, isOffscreen: false, screenIndex: 0 },
          coordinateSpace: 'window',
          treeText: '1 window Home',
          elementCount: 1,
          focusedElementId: null,
          truncation: { truncated: false, maxNodes: 1200, maxDepth: 64, maxDepthReached: false }
        },
        screenshot: null,
        screenshotStatus: { state: 'skipped', reason: 'no_screenshot_flag' }
      }
    },
    async screenshot(args) {
      calls.push({ method: 'screenshot', args })
      return {
        path: '/tmp/tboat-computer-screenshots/shot-1700000000000-abcdef12.png',
        base64: TINY_PNG_BASE64,
        mimeType: 'image/png',
        format: 'png',
        width: 1000,
        height: 700,
        scale: 1,
        appName: 'Safari',
        bundleId: args.app,
        pid: 777,
        windowId: 1,
        windowIndex: 0,
        windowTitle: 'Home',
        delivery: 'background',
        engine: 'cgWindowList',
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      }
    },
    async wait(args) {
      calls.push({ method: 'wait', args })
      return {
        app: { name: 'Safari', bundleId: args.app, pid: 777 },
        windows: [],
        matchedWindow: { index: 0, id: 1, title: 'Home', x: 0, y: 0, width: 1000, height: 700, isMinimized: false, isOffscreen: false, screenIndex: 0 },
        wait: { kind: 'windowTitle', value: args.windowTitle ?? 'Home', elapsedMs: 12 }
      }
    },
    async click(args) {
      calls.push({ method: 'click', args })
      return makeMinimalActionResponse('click')
    },
    async performSecondaryAction(args) {
      calls.push({ method: 'performSecondaryAction', args })
      return makeMinimalActionResponse('performSecondaryAction')
    },
    async scroll(args) {
      calls.push({ method: 'scroll', args })
      return makeMinimalActionResponse('scroll')
    },
    async drag(args) {
      calls.push({ method: 'drag', args })
      return makeMinimalActionResponse('drag')
    },
    async typeText(args) {
      calls.push({ method: 'typeText', args })
      return makeMinimalActionResponse('typeText')
    },
    async pressKey(args) {
      calls.push({ method: 'pressKey', args })
      return makeMinimalActionResponse('pressKey')
    },
    async hotkey(args) {
      calls.push({ method: 'hotkey', args })
      return makeMinimalActionResponse('hotkey')
    },
    async pasteText(args) {
      calls.push({ method: 'pasteText', args })
      return makeMinimalActionResponse('pasteText')
    },
    async setValue(args) {
      calls.push({ method: 'setValue', args })
      return makeMinimalActionResponse('setValue')
    }
  }

  function makeMinimalActionResponse(name: string): ComputerActionResponse {
    return {
      snapshot: {
        id: 'snap-act',
        app: { name: 'Safari', bundleId: 'com.apple.Safari', pid: 777 },
        window: { title: 'Home', id: 1, index: 0, x: 0, y: 0, width: 1000, height: 700, isMinimized: false, isOffscreen: false, screenIndex: 0 },
        coordinateSpace: 'window',
        treeText: '1 window Home',
        elementCount: 1,
        focusedElementId: null,
        truncation: { truncated: false, maxNodes: 1200, maxDepth: 64, maxDepthReached: false }
      },
      screenshot: null,
      screenshotStatus: { state: 'skipped', reason: 'no_screenshot_flag' },
      action: {
        delivery: 'background',
        path: 'accessibility',
        actionName: name,
        fallbackReason: null,
        targetWindowId: 1,
        targetWindowIndex: 0,
        verification: { state: 'verified', property: 'selection' }
      }
    }
  }

  const server = new ComputerControlServer({ target: mockTarget })

  try {
    const conn = await server.start()
    const { binDir, cliPath } = await ensureComputerCliShim(workDir)
    assert.equal(binDir, path.join(workDir, 'bin'))
    assert.equal(statSync(cliPath).mode & 0o111, 0o111, 'CLI shim must be executable')

    const env = {
      ...process.env,
      TBOAT_COMPUTER_URL: conn.baseUrl,
      TBOAT_COMPUTER_TOKEN: conn.token
    }

    const helpOut = await execFileAsync(cliPath, ['--help'], { env })
    assert.match(helpOut.stdout, /TBoat Computer Use CLI/)

    // Boolean flag before positional app must NOT swallow <app>
    const clickOut = await execFileAsync(
      cliPath,
      ['click', '--no-screenshot', 'com.apple.Safari', '--element-index', '5', '--double'],
      { env }
    )
    const clickJson = JSON.parse(clickOut.stdout) as { ok: boolean }
    assert.equal(clickJson.ok, true)
    assert.deepEqual(calls[calls.length - 1], {
      method: 'click',
      args: {
        app: 'com.apple.Safari',
        noScreenshot: true,
        elementIndex: 5,
        clickCount: 2,
        windowId: undefined,
        windowIndex: undefined,
        session: undefined,
        worktree: undefined,
        restoreWindow: undefined,
        treeDiff: undefined,
        screenshotFormat: undefined,
        screenshotScale: undefined,
        screenshotMaxEdge: undefined,
        x: undefined,
        y: undefined,
        mouseButton: undefined,
        modifiers: undefined
      }
    })

    // screenshot strips base64 by default, includes it with --include-base64
    const shotOmitted = JSON.parse((await execFileAsync(cliPath, ['screenshot', 'com.apple.Safari'], { env })).stdout) as {
      ok: boolean
      result: { base64: string }
    }
    assert.equal(shotOmitted.ok, true)
    assert.match(shotOmitted.result.base64, /omitted/)

    const shotIncluded = JSON.parse(
      (await execFileAsync(cliPath, ['screenshot', 'com.apple.Safari', '--include-base64'], { env })).stdout
    ) as { ok: boolean; result: { base64: string } }
    assert.equal(shotIncluded.result.base64, TINY_PNG_BASE64)

    // set-value with empty string clears field
    const clearRes = JSON.parse(
      (await execFileAsync(cliPath, ['set-value', 'com.apple.Safari', '--element-index', '7', '--value', ''], { env })).stdout
    ) as { ok: boolean }
    assert.equal(clearRes.ok, true)
    assert.equal((calls[calls.length - 1]?.args as { value: string }).value, '')
  } finally {
    await server.stop()
    rmSync(workDir, { recursive: true, force: true })
  }
})

// ─── Suite 6: archiveComputerSessionScreenshot Security Hardening ─────────────

test('archiveComputerSessionScreenshot: copies verified shots as computer-<name> and rejects symlinks, hardlinks & traversal', () => {
  const realShotDir = path.join(os.tmpdir(), COMPUTER_SCREENSHOT_DIR_NAME)
  mkdirSync(realShotDir, { recursive: true, mode: 0o700 })
  const attachmentsDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-attach-'))
  const otherDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-other-'))

  const createdFiles: string[] = []
  try {
    // 1. Valid computer_screenshot JSON payload
    const validName = `shot-${Date.now()}-a1b2c3d4.png`
    const validPath = path.join(realShotDir, validName)
    writeFileSync(validPath, Buffer.from(TINY_PNG_BASE64, 'base64'), { mode: 0o600 })
    createdFiles.push(validPath)

    const output = JSON.stringify({
      path: validPath,
      appName: 'Google Chrome',
      width: 1200,
      height: 800,
      mimeType: 'image/png',
      scale: 2
    })
    const archived = archiveComputerSessionScreenshot(output, attachmentsDir)
    assert.ok(archived)
    assert.equal(archived.name, `computer-${validName}`)
    assert.equal(archived.path, path.join(attachmentsDir, `computer-${validName}`))
    assert.equal(archived.kind, 'image')
    assert.equal(archived.mimeType, 'image/png')
    assert.equal(existsSync(archived.path), true)

    // Duplicate archive attempt fails cleanly (COPYFILE_EXCL) -> returns null
    assert.equal(archiveComputerSessionScreenshot(output, attachmentsDir), null)

    // 2. Valid SnapshotResponse nested screenshot payload
    const nestedName = `shot-${Date.now() + 1}-11223344.jpg`
    const nestedPath = path.join(realShotDir, nestedName)
    writeFileSync(nestedPath, Buffer.from('fake-jpeg-bytes'), { mode: 0o600 })
    createdFiles.push(nestedPath)

    const nestedOutput = JSON.stringify({
      snapshot: { app: { name: 'Slack', bundleId: 'com.tinyspeck.slackmacgap', pid: 99 } },
      screenshot: { path: nestedPath, format: 'jpeg', width: 800, height: 600, scale: 1 }
    })
    const nestedArchived = archiveComputerSessionScreenshot(nestedOutput, attachmentsDir)
    assert.ok(nestedArchived)
    assert.equal(nestedArchived.name, `computer-${nestedName}`)
    assert.equal(nestedArchived.mimeType, 'image/jpeg')

    // 3. Reject symlink inside screenshot dir
    const targetOutside = path.join(otherDir, 'secret.png')
    writeFileSync(targetOutside, Buffer.from('secret'))
    const symlinkName = `shot-${Date.now() + 2}-deadcafe.png`
    const symlinkPath = path.join(realShotDir, symlinkName)
    symlinkSync(targetOutside, symlinkPath)
    createdFiles.push(symlinkPath)
    assert.equal(
      archiveComputerSessionScreenshot(
        JSON.stringify({ path: symlinkPath, appName: 'Chrome', width: 10, height: 10, mimeType: 'image/png' }),
        attachmentsDir
      ),
      null
    )

    // 4. Reject hardlinked file (nlink > 1)
    const hardlinkName = `shot-${Date.now() + 3}-feedface.png`
    const hardlinkPath = path.join(realShotDir, hardlinkName)
    linkSync(targetOutside, hardlinkPath)
    createdFiles.push(hardlinkPath)
    assert.ok(lstatSync(hardlinkPath).nlink > 1)
    assert.equal(
      archiveComputerSessionScreenshot(
        JSON.stringify({ path: hardlinkPath, appName: 'Chrome', width: 10, height: 10, mimeType: 'image/png' }),
        attachmentsDir
      ),
      null
    )

    // 5. Reject path traversal & wrong directory & bad filename
    assert.equal(
      archiveComputerSessionScreenshot(
        JSON.stringify({
          path: path.join(realShotDir, '..', path.basename(otherDir), 'secret.png'),
          appName: 'Chrome',
          width: 10,
          height: 10,
          mimeType: 'image/png'
        }),
        attachmentsDir
      ),
      null
    )
    assert.equal(
      archiveComputerSessionScreenshot(
        JSON.stringify({
          path: path.join(realShotDir, 'not-a-shot.png'),
          appName: 'Chrome',
          width: 10,
          height: 10,
          mimeType: 'image/png'
        }),
        attachmentsDir
      ),
      null
    )

    // Confirm only the two valid files landed in attachmentsDir
    assert.equal(readdirSync(attachmentsDir).length, 2)
  } finally {
    for (const f of createdFiles) {
      rmSync(f, { force: true })
    }
    rmSync(attachmentsDir, { recursive: true, force: true })
    rmSync(otherDir, { recursive: true, force: true })
  }
})

// ─── Suite 7: Adversarial Root-Cause Regression Tests (#55 & #56) ────────────

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('ComputerHelperClient: concurrent ensureConnected() + shutdown()/dispose() leaves zero orphaned helper processes', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-race-'))
  const controlFile = path.join(workDir, 'control.json')
  const helperPath = createMockHelperScript(workDir, controlFile)

  // Case A: shutdown() during spawnAndConnect() socket wait
  writeControl(controlFile, { startupBindDelayMs: 500 })
  const clientA = new ComputerHelperClient({
    resolveHelperPath: () => helperPath,
    requireSupportedMacOs: false,
    startupTimeoutMs: 5_000,
    startupPollMs: 25,
    shutdownGraceMs: 200
  })

  try {
    const startCall = clientA.call('listApps', {})
    const startRejection = assert.rejects(
      () => startCall,
      (err: unknown) => err instanceof ComputerControlError
    )
    // Wait until mock helper has spawned and logged 'started'
    const deadline = Date.now() + 2_000
    let startedEv: Record<string, unknown> | undefined
    while (Date.now() < deadline) {
      const events = (readControl(controlFile).events as Array<Record<string, unknown>>) ?? []
      startedEv = events.find((e) => e.kind === 'started')
      if (startedEv) break
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.ok(startedEv, 'helper should have spawned before shutdown')

    const shutdownPromise = clientA.shutdown()
    await startRejection
    await shutdownPromise

    const pidA = Number(startedEv.pid)
    assert.equal(isPidAlive(pidA), false, 'spawned helper must be terminated when shutdown races spawnAndConnect')
    assert.equal(existsSync(path.dirname(String(startedEv.sockPath))), false, 'socket tmpdir must be removed')
    assert.equal(clientA.getRuntimeState().running, false)
    assert.equal(clientA.getRuntimeState().lastError, null, 'shutdown must clear lastError')
  } finally {
    await clientA.dispose()
  }

  // Case B: dispose() during in-flight handshake RPC, then subsequent call rejected without spawning
  writeControl(controlFile, { handshakeDelayMs: 500 })
  const clientB = new ComputerHelperClient({
    resolveHelperPath: () => helperPath,
    requireSupportedMacOs: false,
    startupTimeoutMs: 5_000,
    shutdownGraceMs: 200
  })

  try {
    const hsCall = clientB.ensureHandshake()
    const hsRejection = assert.rejects(
      () => hsCall,
      (err: unknown) => err instanceof ComputerControlError
    )
    const deadline = Date.now() + 2_000
    let startedEv: Record<string, unknown> | undefined
    while (Date.now() < deadline) {
      const events = (readControl(controlFile).events as Array<Record<string, unknown>>) ?? []
      startedEv = events.find((e) => e.kind === 'started')
      if (startedEv) break
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.ok(startedEv, 'helper should have started before dispose during handshake')
    // Brief wait so socket connects and enters handshake RPC
    await new Promise((r) => setTimeout(r, 50))

    const disposePromise = clientB.dispose()
    await hsRejection
    await disposePromise

    const pidB = Number(startedEv.pid)
    assert.equal(isPidAlive(pidB), false, 'helper must be terminated when dispose races handshake')
    assert.equal(existsSync(path.dirname(String(startedEv.sockPath))), false)

    // Subsequent calls after dispose must reject cleanly with computer_disabled without spawning
    const eventCountBefore = ((readControl(controlFile).events as unknown[]) ?? []).length
    await assert.rejects(
      () => clientB.call('listApps', {}),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'computer_disabled'
    )
    const eventCountAfter = ((readControl(controlFile).events as unknown[]) ?? []).length
    assert.equal(eventCountAfter, eventCountBefore, 'disposed client must never spawn a new helper')
  } finally {
    await clientB.dispose()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('ComputerHelperClient: unexpected socket close kills detached helper process via SIGTERM -> SIGKILL', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-close-'))
  const controlFile = path.join(workDir, 'control.json')
  writeControl(controlFile, {
    ignoreSigterm: true,
    closeSocketAndHangOnListApps: true
  })
  const helperPath = createMockHelperScript(workDir, controlFile)

  const client = new ComputerHelperClient({
    resolveHelperPath: () => helperPath,
    requireSupportedMacOs: false,
    shutdownGraceMs: 120,
    rpcTimeoutMs: 5_000
  })

  try {
    await client.ensureHandshake()
    const startedEv = ((readControl(controlFile).events as Array<Record<string, unknown>>) ?? []).find(
      (e) => e.kind === 'started'
    )
    assert.ok(startedEv)
    const helperPid = Number(startedEv.pid)
    const sockDir = path.dirname(String(startedEv.sockPath))
    assert.equal(isPidAlive(helperPid), true)

    await assert.rejects(
      () => client.call('listApps', {}),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'helper_crashed'
    )

    // Wait for unified unexpected teardown (SIGTERM -> grace -> SIGKILL) to complete
    const waitDeadline = Date.now() + 2_000
    while (isPidAlive(helperPid) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(isPidAlive(helperPid), false, 'detached helper ignoring SIGTERM must be SIGKILLed on socket close')
    assert.equal(client.getRuntimeState().running, false)
    assert.equal(existsSync(sockDir), false, 'socket tmpdir must be removed after unexpected close teardown')

    const events = (readControl(controlFile).events as Array<Record<string, unknown>>) ?? []
    assert.ok(
      events.some((e) => e.kind === 'sigterm-ignored'),
      'teardown should have attempted SIGTERM before escalating to SIGKILL'
    )
  } finally {
    await client.dispose()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('ComputerSidecarManager: abortable wait() on disable/dispose, maxElements validation, testConnection disabled guard, unsupported vs unavailable, lastError sync & permission-delta restart', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-mgr-reg-'))
  const controlFile = path.join(workDir, 'control.json')
  writeControl(controlFile, {
    getAppStateSequence: [
      { treeText: buildSampleTree(['1 window App', '\t2 staticText Still Loading...']) }
    ]
  })
  const helperPath = createMockHelperScript(workDir, controlFile)

  // 1. Canonical error code cleanup & Darwin 22.5 (macOS 13.4+) version boundary
  assert.equal(KNOWN_COMPUTER_ERROR_CODES.has('computer_use_disabled'), false)
  assert.equal(KNOWN_COMPUTER_ERROR_CODES.has('computer_disabled'), true)
  assert.equal(COMPUTER_ERROR_HTTP_STATUS.computer_disabled, 403)
  assert.equal(isSupportedMacOsDarwinRelease('22.4.0'), false, 'macOS 13.3 (Darwin 22.4) must be unsupported')
  assert.equal(isSupportedMacOsDarwinRelease('22.5.0'), true, 'macOS 13.4 (Darwin 22.5) must be supported')
  assert.equal(isSupportedMacOsDarwinRelease('23.0.0'), true, 'macOS 14 (Darwin 23.0) must be supported')

  // 2. unsupported vs unavailable helperState
  const unsupportedMgr = new ComputerSidecarManager({
    getEnabled: () => true,
    helperPathOverride: helperPath,
    platformOverride: 'darwin',
    darwinReleaseOverride: '22.4.0'
  })
  const unsupportedStatus = await unsupportedMgr.getStatus()
  assert.equal(unsupportedStatus.supported, false)
  assert.equal(unsupportedStatus.helperState, 'unsupported')
  const unsupportedTest = await unsupportedMgr.testConnection()
  assert.equal(unsupportedTest.ok, false)
  assert.match(unsupportedTest.error ?? '', /13\.4/)
  await unsupportedMgr.dispose()

  class MissingHelperManager extends ComputerSidecarManager {
    override resolveHelperPath(): string | null {
      return null
    }
  }
  const unavailableMgr = new MissingHelperManager({
    getEnabled: () => true,
    platformOverride: 'darwin',
    darwinReleaseOverride: '22.5.0'
  })
  const unavailableStatus = await unavailableMgr.getStatus()
  assert.equal(unavailableStatus.supported, true)
  assert.equal(unavailableStatus.helperAvailable, false)
  assert.equal(unavailableStatus.helperState, 'unavailable')
  await unavailableMgr.dispose()

  // 3. Disabled testConnection() rejects with computer_disabled and spawns zero helpers
  let enabled = false
  const disabledMgr = new ComputerSidecarManager({
    getEnabled: () => enabled,
    helperPathOverride: helperPath,
    platformOverride: 'darwin',
    darwinReleaseOverride: '22.5.0',
    clientOptions: { requireSupportedMacOs: false }
  })
  try {
    await assert.rejects(
      () => disabledMgr.testConnection(),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'computer_disabled'
    )
    const eventsAfterDisabledTest = (readControl(controlFile).events as unknown[]) ?? []
    assert.equal(eventsAfterDisabledTest.length, 0, 'testConnection while disabled must never spawn helper')

    // 4. Abortable wait() wakes immediately on disable and never respawns helper
    enabled = true
    await assert.rejects(
      () => disabledMgr.wait({ app: 'com.google.Chrome', text: 'x', maxElements: 0 }),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'invalid_argument'
    )

    const waitMgr = new ComputerSidecarManager({
      getEnabled: () => enabled,
      helperPathOverride: helperPath,
      platformOverride: 'darwin',
      darwinReleaseOverride: '22.5.0',
      waitPollMs: 5_000,
      clientOptions: { requireSupportedMacOs: false, shutdownGraceMs: 200 }
    })
    try {
      const waitStarted = Date.now()
      const waitPromise = waitMgr.wait({
        app: 'com.google.Chrome',
        text: 'NeverMatches',
        timeoutMs: 30_000
      })
      const waitRejection = assert.rejects(
        () => waitPromise,
        (err: unknown) => err instanceof ComputerControlError && err.code === 'computer_disabled'
      )

      // Wait until first getAppState poll executes and wait enters sleepAbortable
      const pollDeadline = Date.now() + 2_000
      while (Date.now() < pollDeadline) {
        if ((readControl(controlFile).getAppStateCallCount as number | undefined) === 1) break
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.equal(readControl(controlFile).getAppStateCallCount, 1)

      enabled = false
      await waitMgr.notifyEnabledChanged()
      await waitRejection
      assert.ok(Date.now() - waitStarted < 2_000, 'wait() must abort promptly instead of sleeping waitPollMs')
      assert.equal(readControl(controlFile).getAppStateCallCount, 1, 'wait() must not poll again after disable')

      // 5. lastError cleared on disable -> re-enable shows idle (not stale error)
      enabled = true
      const reenabledStatus = await waitMgr.getStatus()
      assert.equal(reenabledStatus.lastError, null)
      assert.equal(reenabledStatus.helperState, 'idle')

      // 6. Permission-delta restart on revocation (true -> false) even without options.refresh
      await waitMgr.capabilities()
      assert.equal((await waitMgr.getStatus()).helperState, 'running')
      writeControl(controlFile, {
        permissionStatus: {
          accessibility: false,
          screenRecording: true,
          screenLocked: false,
          helperBundleId: 'com.tboat.desktop.computer-use'
        }
      })
      const afterRevoke = await waitMgr.getStatus({ prompt: 'accessibility' })
      assert.equal(afterRevoke.permissions?.accessibility, false)
      assert.equal(afterRevoke.helperPid, null, 'helper must shut down on permission revocation delta')

      // 7. Abortable wait() on dispose()
      writeControl(controlFile, {
        getAppStateCallCount: 0,
        getAppStateSequence: [
          { treeText: buildSampleTree(['1 window App', '\t2 staticText Waiting...']) }
        ]
      })
      const waitBeforeDispose = waitMgr.wait({
        app: 'com.google.Chrome',
        text: 'NeverMatches',
        timeoutMs: 30_000
      })
      const disposeWaitRejection = assert.rejects(
        () => waitBeforeDispose,
        (err: unknown) => err instanceof ComputerControlError && err.code === 'computer_disabled'
      )
      const pollDeadline2 = Date.now() + 2_000
      while (Date.now() < pollDeadline2) {
        if ((readControl(controlFile).getAppStateCallCount as number | undefined) === 1) break
        await new Promise((r) => setTimeout(r, 15))
      }
      await waitMgr.dispose()
      await disposeWaitRejection
    } finally {
      await waitMgr.dispose()
    }
  } finally {
    await disabledMgr.dispose()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('System shortcuts block unconfirmed destructive variants, support fn modifier, and enforce 1-based element indexes', async () => {
  const unconfirmedDestructive = [
    'Cmd+Alt+Shift+Backspace',
    'Cmd+Option+Shift+Delete',
    'Cmd+Alt+Shift+Q',
    'Command+Option+Shift+Q',
    'Cmd+Alt+Shift+Escape',
    'Cmd+Option+Shift+Esc'
  ]
  for (const chord of unconfirmedDestructive) {
    assert.ok(
      getBlockedSystemShortcutReason(chord, 'darwin'),
      `expected unconfirmed destructive chord "${chord}" to be blocked`
    )
  }

  assert.deepEqual(parseKeyChord('Fn+F1', 'darwin'), { modifiers: ['fn'], key: 'f1' })
  assert.deepEqual(parseKeyChord('Function+Delete', 'darwin'), {
    modifiers: ['fn'],
    key: 'backspace'
  })

  const mgr = new ComputerSidecarManager({
    getEnabled: () => true,
    platformOverride: 'darwin',
    clientOptions: { requireSupportedMacOs: false }
  })
  try {
    await assert.rejects(
      () => mgr.click({ app: 'Finder', elementIndex: 0 }),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'invalid_argument'
    )
    await assert.rejects(
      () => mgr.getAppState({ app: 'Finder', rootElementIndex: 0 }),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'invalid_argument'
    )
    await assert.rejects(
      () => mgr.drag({ app: 'Finder', fromElementIndex: 0, toElementIndex: 2 }),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'invalid_argument'
    )
    await assert.rejects(
      () => mgr.setValue({ app: 'Finder', elementIndex: 0, value: 'abc' }),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'invalid_argument'
    )
  } finally {
    await mgr.dispose()
  }
})

test('treeDiff: top-level truncation lines stay separate from last element and disabledIndexes is authoritative', () => {
  const truncatedBodyLines = [
    '1 window Main Application Workspace',
    ...Array.from(
      { length: 12 },
      (_, i) => `\t${i + 2} button Workspace Action Item Number ${i + 1} Description`
    )
  ]
  const truncatedTree1 = [
    SAMPLE_TREE_HEADER,
    '',
    ...truncatedBodyLines,
    '... 12 more not shown (snapshot limit)',
    '',
    'The focused UI element is 2 button Workspace Action Item Number 1 Description.'
  ].join('\n')

  const parsed = parseAccessibilityTree(truncatedTree1)
  assert.equal(parsed.elements.length, 13)
  assert.deepEqual(parsed.elements[12]?.lines, [
    '\t13 button Workspace Action Item Number 12 Description'
  ])
  assert.deepEqual(parsed.truncation, ['... 12 more not shown (snapshot limit)'])
  assert.deepEqual(parsed.footer, [
    'The focused UI element is 2 button Workspace Action Item Number 1 Description.'
  ])

  // Changing only the truncation count does NOT falsely report the last element as changed
  const truncatedTree2 = truncatedTree1.replace('... 12 more not shown', '... 25 more not shown')
  const diff = computeTreeDiff(truncatedTree1, truncatedTree2, 'snap-1')
  assert.ok(diff)
  assert.equal(diff.treeDiff.changed, 0)
  assert.match(diff.treeText, /No change in the accessibility tree/)
  assert.match(diff.treeText, /\.\.\. 25 more not shown \(snapshot limit\)/)

  // Querying "snapshot limit" must NOT match element 3 and must keep the truncation warning
  const filteredMiss = filterTreeByQuery(truncatedTree1, { query: 'snapshot limit' })
  assert.match(filteredMiss, /No elements match "snapshot limit"\./)
  assert.match(filteredMiss, /\.\.\. 12 more not shown \(snapshot limit\)/)

  // Authoritative disabledIndexes overrides literal "(disabled)" in element title
  const enabledWithLiteralText = parseAccessibilityTree(
    buildSampleTree([
      '1 window Main',
      '\t9 button Show (disabled) items',
      '\t10 button (disabled) Save',
      '\t11 text field (settable, disabled) Email'
    ])
  )
  const el9 = enabledWithLiteralText.elements.find((e) => e.index === 9)!
  const el10 = enabledWithLiteralText.elements.find((e) => e.index === 10)!
  const el11 = enabledWithLiteralText.elements.find((e) => e.index === 11)!

  // Authoritative empty list -> all false (even el10)
  assert.equal(isParsedElementDisabled(el9, []), false)
  assert.equal(isParsedElementDisabled(el10, new Set()), false)
  // Authoritative index list -> exact membership
  assert.equal(isParsedElementDisabled(el9, [9]), true)
  assert.equal(isParsedElementDisabled(el10, [9]), false)
  // Fallback when disabledIndexes is undefined -> anchored role+trait regex avoids title false-positive
  assert.equal(isParsedElementDisabled(el9, undefined), false)
  assert.equal(isParsedElementDisabled(el10, undefined), true)
  assert.equal(isParsedElementDisabled(el11, undefined), true)
})

test('ComputerControlServer: strict argument validation rejects wrong types/NaN/0-index/bad enums, and REST/CLI ?session= enforces freeze & TreeDiffCache isolation', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-strict-'))
  const screenshotDir = path.join(workDir, 'shots')
  const controlFile = path.join(workDir, 'control.json')
  writeControl(controlFile, {})
  const helperPath = createMockHelperScript(workDir, controlFile)

  const manager = new ComputerSidecarManager({
    getEnabled: () => true,
    helperPathOverride: helperPath,
    screenshotDir,
    platformOverride: 'darwin',
    darwinReleaseOverride: '22.5.0',
    clientOptions: { requireSupportedMacOs: false, idleShutdownMs: 60_000 }
  })
  const server = new ComputerControlServer(manager)

  try {
    const conn = await server.start()
    const { cliPath } = await ensureComputerCliShim(workDir)

    // 1. Strict invalid argument rejection (HTTP 400 invalid_argument — zero silent coercion!)
    const invalidCases: Array<{ tool: string; args: unknown; label: string }> = [
      { tool: 'computer_click', args: { app: 'Finder', elementIndex: 5, windowId: '123' }, label: 'string windowId' },
      { tool: 'computer_get_app_state', args: { app: 'Finder', windowId: 5_000_000_000 }, label: 'windowId > UInt32.max on get_app_state' },
      { tool: 'computer_screenshot', args: { app: 'Finder', windowId: 5_000_000_000 }, label: 'windowId > UInt32.max on screenshot' },
      { tool: 'computer_wait', args: { app: 'Finder', text: 'OK', windowId: 5_000_000_000 }, label: 'windowId > UInt32.max on wait' },
      { tool: 'computer_click', args: { app: 'Finder', elementIndex: 5, windowId: 4_294_967_296 }, label: 'windowId == 2^32 on click' },
      { tool: 'computer_click', args: { app: 'Finder', elementIndex: 0 }, label: 'zero elementIndex' },
      { tool: 'computer_click', args: { app: 'Finder', x: null, y: 10 }, label: 'NaN/null coordinate' },
      { tool: 'computer_click', args: { app: 'Finder', elementIndex: 5, mouseButton: 123 }, label: 'numeric mouseButton' },
      { tool: 'computer_click', args: { app: 'Finder', elementIndex: 5, restoreWindow: 'true' }, label: 'string boolean' },
      { tool: 'computer_scroll', args: { app: 'Finder', direction: 'down', pages: '2' }, label: 'string pages' },
      { tool: 'computer_scroll', args: { app: 'Finder', direction: 'diagonal' }, label: 'invalid direction enum' },
      { tool: 'computer_wait', args: { app: 'Finder', text: 'OK', timeoutMs: 'abc' }, label: 'string timeoutMs' },
      { tool: 'computer_permissions', args: { id: 'camera' }, label: 'invalid permission id' },
      { tool: 'computer_screenshot', args: { app: 'Finder', format: 'png', screenshotFormat: 'jpeg' }, label: 'conflicting formats' },
      { tool: 'computer_get_app_state', args: 'not-an-object', label: 'non-object args' }
    ]

    for (const c of invalidCases) {
      const res = await fetchJson(`${conn.baseUrl}/api/computer/call`, {
        method: 'POST',
        token: conn.token,
        body: { tool: c.tool, args: c.args }
      })
      assert.equal(res.status, 400, `expected HTTP 400 for ${c.label}`)
      assert.equal((res.json as Record<string, unknown>).code, 'invalid_argument', `expected invalid_argument for ${c.label}`)
    }
    // None of the invalid argument checks above should have spawned the helper
    assert.equal(((readControl(controlFile).events as unknown[]) ?? []).length, 0, 'invalid arguments must be rejected before waking helper')

    // Direct sidecar-manager UInt32 windowId validation (0..0xFFFFFFFF) without spawning helper
    await assert.rejects(
      () => manager.getAppState({ app: 'Finder', windowId: 5_000_000_000 }),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'invalid_argument'
    )
    await assert.rejects(
      () => manager.screenshot({ app: 'Finder', windowId: 5_000_000_000 }),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'invalid_argument'
    )
    await assert.rejects(
      () => manager.wait({ app: 'Finder', text: 'OK', windowId: 5_000_000_000 }),
      (err: unknown) => err instanceof ComputerControlError && err.code === 'invalid_argument'
    )
    assert.equal(((readControl(controlFile).events as unknown[]) ?? []).length, 0, 'out-of-range windowId must fail before waking helper')

    // Valid UInt32 upper bound (0xFFFFFFFF) passes validation and reaches helper
    const maxUint32Res = await fetchJson(`${conn.baseUrl}/api/computer/call`, {
      method: 'POST',
      token: conn.token,
      body: { tool: 'computer_get_app_state', args: { app: 'com.google.Chrome', windowId: 0xffffffff, noScreenshot: true } }
    })
    assert.equal(maxUint32Res.status, 200)

    // 2. REST per-session freeze via ?session=, body.sessionId, and x-tboat-computer-session header
    await server.withReadOnlyFreeze(async () => {
      const byQuery = await fetchJson(`${conn.baseUrl}/api/computer/call?session=sess-A`, {
        method: 'POST',
        token: conn.token,
        body: { tool: 'computer_click', args: { app: 'com.google.Chrome', elementIndex: 8, noScreenshot: true } }
      })
      assert.equal(byQuery.status, 403)
      assert.equal((byQuery.json as Record<string, unknown>).code, 'computer_read_only_frozen')

      const byBody = await fetchJson(`${conn.baseUrl}/api/computer/call`, {
        method: 'POST',
        token: conn.token,
        body: { tool: 'computer_click', sessionId: 'sess-A', args: { app: 'com.google.Chrome', elementIndex: 8, noScreenshot: true } }
      })
      assert.equal(byBody.status, 403)
      assert.equal((byBody.json as Record<string, unknown>).code, 'computer_read_only_frozen')

      const byHeader = await fetchJson(`${conn.baseUrl}/api/computer/call`, {
        method: 'POST',
        token: conn.token,
        headers: { 'x-tboat-computer-session': 'sess-A' },
        body: { tool: 'computer_click', args: { app: 'com.google.Chrome', elementIndex: 8, noScreenshot: true } }
      })
      assert.equal(byHeader.status, 403)
      assert.equal((byHeader.json as Record<string, unknown>).code, 'computer_read_only_frozen')

      // CLI shim carrying ?session=sess-A on TBOAT_COMPUTER_URL is also frozen!
      await assert.rejects(
        () =>
          execFileAsync(cliPath, ['click', 'com.google.Chrome', '--element-index', '8', '--no-screenshot'], {
            env: {
              ...process.env,
              TBOAT_COMPUTER_URL: `${conn.baseUrl}?session=sess-A`,
              TBOAT_COMPUTER_TOKEN: conn.token
            }
          }),
        (err: unknown) => {
          const stdout = (err as { stdout?: string }).stdout ?? ''
          return stdout.includes('computer_read_only_frozen')
        }
      )

      // CLI shim carrying TBOAT_COMPUTER_SESSION_ID=sess-A is also frozen!
      await assert.rejects(
        () =>
          execFileAsync(cliPath, ['click', 'com.google.Chrome', '--element-index', '8', '--no-screenshot'], {
            env: {
              ...process.env,
              TBOAT_COMPUTER_URL: conn.baseUrl,
              TBOAT_COMPUTER_TOKEN: conn.token,
              TBOAT_COMPUTER_SESSION_ID: 'sess-A'
            }
          }),
        (err: unknown) => {
          const stdout = (err as { stdout?: string }).stdout ?? ''
          return stdout.includes('computer_read_only_frozen')
        }
      )

      // Unrelated session-B remains allowed!
      const sessB = await fetchJson(`${conn.baseUrl}/api/computer/call?session=sess-B`, {
        method: 'POST',
        token: conn.token,
        body: { tool: 'computer_click', args: { app: 'com.google.Chrome', elementIndex: 8, noScreenshot: true } }
      })
      assert.equal(sessB.status, 200)
    }, 'sess-A')

    // 3. REST & CLI TreeDiffCache isolation across sessions and stability across CLI invocations
    const bigLinesA = Array.from({ length: 12 }, (_, i) => `\t${i + 1} staticText Session A line ${i + 1} with content`)
    const bigLinesB = Array.from({ length: 12 }, (_, i) => `\t${i + 1} staticText Session B line ${i + 1} with content`)
    writeControl(controlFile, {
      getAppStateCallCount: 0,
      getAppStateSequence: [
        { id: 'snap-a1', treeText: buildSampleTree(bigLinesA) },
        { id: 'snap-b1', treeText: buildSampleTree(bigLinesB) },
        { id: 'snap-a2', treeText: buildSampleTree(bigLinesA) },
        { id: 'snap-cli-1', treeText: buildSampleTree(bigLinesA) },
        { id: 'snap-cli-2', treeText: buildSampleTree(bigLinesA) }
      ]
    })

    // Seed REST sess-iso-A
    const restA1 = await fetchJson(`${conn.baseUrl}/api/computer/call?session=sess-iso-A`, {
      method: 'POST',
      token: conn.token,
      body: { tool: 'computer_get_app_state', args: { app: 'com.google.Chrome', noScreenshot: true } }
    })
    assert.equal(restA1.status, 200)
    // REST sess-iso-B with treeDiff=true must NOT diff against sess-iso-A
    const restB1 = await fetchJson(`${conn.baseUrl}/api/computer/call?session=sess-iso-B`, {
      method: 'POST',
      token: conn.token,
      body: { tool: 'computer_get_app_state', args: { app: 'com.google.Chrome', noScreenshot: true, treeDiff: true } }
    })
    assert.equal((restB1.json as { result: ComputerSnapshotResponse }).result.snapshot.treeDiff, undefined)
    // REST sess-iso-A with treeDiff=true hits its own baseline (unchanged)
    const restA2 = await fetchJson(`${conn.baseUrl}/api/computer/call?session=sess-iso-A`, {
      method: 'POST',
      token: conn.token,
      body: { tool: 'computer_get_app_state', args: { app: 'com.google.Chrome', noScreenshot: true, treeDiff: true } }
    })
    assert.equal((restA2.json as { result: ComputerSnapshotResponse }).result.snapshot.treeDiff?.baseSnapshotId, 'snap-a1')

    // Two separate CLI invocations sharing TBOAT_COMPUTER_SESSION_ID hit the same TreeDiffCache namespace!
    const cliEnv = {
      ...process.env,
      TBOAT_COMPUTER_URL: conn.baseUrl,
      TBOAT_COMPUTER_TOKEN: conn.token,
      TBOAT_COMPUTER_SESSION_ID: 'sess-cli-cache'
    }
    await execFileAsync(cliPath, ['get-app-state', 'com.google.Chrome', '--no-screenshot'], { env: cliEnv })
    const cliDiffOut = JSON.parse(
      (await execFileAsync(cliPath, ['get-app-state', 'com.google.Chrome', '--no-screenshot', '--tree-diff'], { env: cliEnv })).stdout
    ) as { ok: boolean; result: ComputerSnapshotResponse }
    assert.equal(cliDiffOut.ok, true)
    assert.equal(cliDiffOut.result.snapshot.treeDiff?.baseSnapshotId, 'snap-cli-1')
  } finally {
    await server.stop()
    await manager.dispose()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('cli-shim: parses --flag values, does not hijack type-text Finder -h, and rejects empty/non-numeric flags', async () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-cli-reg-'))
  const received: Array<{ method: string; args: unknown; callerId?: string }> = []

  const stubAction: ComputerActionResponse = {
    snapshot: {
      id: 'snap-1',
      app: { name: 'Finder', bundleId: 'com.apple.finder', pid: 10 },
      window: { title: 'Finder', id: 1, index: 0, x: 0, y: 0, width: 800, height: 600, isMinimized: false, isOffscreen: false, screenIndex: 0 },
      coordinateSpace: 'window',
      treeText: '1 window Finder',
      elementCount: 1,
      focusedElementId: null,
      truncation: { truncated: false, maxNodes: 1200, maxDepth: 64, maxDepthReached: false }
    },
    screenshot: null,
    screenshotStatus: { state: 'skipped', reason: 'no_screenshot_flag' },
    action: {
      delivery: 'background',
      path: 'accessibility',
      actionName: 'typeText',
      fallbackReason: null,
      targetWindowId: 1,
      targetWindowIndex: 0,
      verification: { state: 'verified', property: 'value' }
    }
  }

  const target = {
    typeText: async (args: unknown, callerId?: string) => {
      received.push({ method: 'typeText', args, callerId })
      return stubAction
    },
    setValue: async (args: unknown, callerId?: string) => {
      received.push({ method: 'setValue', args, callerId })
      return stubAction
    },
    click: async (args: unknown, callerId?: string) => {
      received.push({ method: 'click', args, callerId })
      return stubAction
    }
  } as unknown as ComputerControlTarget

  const server = new ComputerControlServer({ target })
  try {
    const conn = await server.start()
    const { cliPath } = await ensureComputerCliShim(workDir)
    const env = {
      ...process.env,
      TBOAT_COMPUTER_URL: conn.baseUrl,
      TBOAT_COMPUTER_TOKEN: conn.token
    }

    // 1. --text "--flag" passes "--flag" literally
    const flagTextRes = JSON.parse(
      (await execFileAsync(cliPath, ['type-text', 'Finder', '--text', '--flag'], { env })).stdout
    ) as { ok: boolean }
    assert.equal(flagTextRes.ok, true)
    assert.equal((received[received.length - 1]?.args as { text: string }).text, '--flag')

    // 2. type-text Finder -h sends "-h" instead of hijacking as help!
    const dashHRes = JSON.parse(
      (await execFileAsync(cliPath, ['type-text', 'Finder', '-h'], { env })).stdout
    ) as { ok: boolean }
    assert.equal(dashHRes.ok, true)
    assert.equal((received[received.length - 1]?.args as { text: string }).text, '-h')

    // 3. Subcommand-level -h before positionals still shows help
    const subHelp = await execFileAsync(cliPath, ['type-text', '-h'], { env })
    assert.match(subHelp.stdout, /TBoat Computer Use CLI/)

    // 4. --value "---" works cleanly
    const dashValRes = JSON.parse(
      (await execFileAsync(cliPath, ['set-value', 'Finder', '--element-index', '5', '--value', '---'], { env })).stdout
    ) as { ok: boolean }
    assert.equal(dashValRes.ok, true)
    assert.equal((received[received.length - 1]?.args as { value: string }).value, '---')

    // 5. Empty numeric flag --x "" errors instead of coercing to 0
    await assert.rejects(
      () => execFileAsync(cliPath, ['click', 'Finder', '--x', '', '--y', '10'], { env }),
      (err: unknown) => /invalid_argument/.test((err as { stderr?: string }).stderr ?? '')
    )

    // 6. Non-numeric flag --window-id abc errors instead of being silently dropped
    await assert.rejects(
      () => execFileAsync(cliPath, ['click', 'Finder', '--window-id', 'abc', '--element-index', '1'], { env }),
      (err: unknown) => /invalid_argument/.test((err as { stderr?: string }).stderr ?? '')
    )

    // 7. Missing value after value-taking flag errors cleanly
    await assert.rejects(
      () => execFileAsync(cliPath, ['click', 'Finder', '--element-index'], { env }),
      (err: unknown) => /requires a value/.test((err as { stderr?: string }).stderr ?? '')
    )
  } finally {
    await server.stop()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('archiveComputerSessionScreenshot: handles single-newline concatenated JSON blocks and creates missing attachmentsDir', () => {
  const realShotDir = path.join(os.tmpdir(), COMPUTER_SCREENSHOT_DIR_NAME)
  mkdirSync(realShotDir, { recursive: true, mode: 0o700 })
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-attach-nested-'))
  const nonExistentAttachmentsDir = path.join(tempRoot, 'deep', 'nested', 'attachments')

  const validName = `shot-${Date.now()}-c0ffee12.png`
  const validPath = path.join(realShotDir, validName)
  writeFileSync(validPath, Buffer.from(TINY_PNG_BASE64, 'base64'), { mode: 0o600 })

  try {
    const firstJson = JSON.stringify({
      path: validPath,
      appName: 'Google Chrome {Main}',
      width: 1200,
      height: 800,
      mimeType: 'image/png',
      scale: 2
    })
    // Single-newline concatenation (no \n\n) simulating AGY rawOutput + content blocks
    const concatenated = `${firstJson}\n${JSON.stringify({ extra: 'second block' })}`

    const archived = archiveComputerSessionScreenshot(concatenated, nonExistentAttachmentsDir)
    assert.ok(archived)
    assert.equal(archived.name, `computer-${validName}`)
    assert.equal(existsSync(archived.path), true)
  } finally {
    rmSync(validPath, { force: true })
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('ComputerSidecarManager: activeControl transitions, hold expiry, disable/dispose/disconnect clear, overlay sync & non-sticky restoreWindow guidance', async () => {
  // 1. Canonical instructions include non-sticky restoreWindow guidance
  const instructions = buildComputerUseInstructions()
  assert.match(instructions, /NEVER keep `restoreWindow: true` sticky/i)
  assert.match(instructions, /computer_get_app_state/)
  assert.match(instructions, /computer_set_value/)
  assert.match(instructions, /restoreWindow: false/)

  const workDir = mkdtempSync(path.join(os.tmpdir(), 'tboat-cu-test-active-ctrl-'))
  const screenshotDir = path.join(workDir, 'shots')
  const controlFile = path.join(workDir, 'control.json')
  writeControl(controlFile, {})
  const helperPath = createMockHelperScript(workDir, controlFile)

  let enabled = true
  let overlayEnabled = false
  const snapshots: ComputerStatusSnapshot[] = []

  const manager = new ComputerSidecarManager({
    getEnabled: () => enabled,
    getOverlayEnabled: () => overlayEnabled,
    activeControlHoldMs: 90,
    helperPathOverride: helperPath,
    screenshotDir,
    platformOverride: 'darwin',
    clientOptions: {
      requireDarwinKernel22: false,
      idleShutdownMs: 60_000,
      rpcTimeoutMs: 5_000
    },
    onStateChanged: (status) => snapshots.push(status)
  })

  try {
    // 2. notifyOverlaySettingChanged when idle MUST NOT spawn the helper
    await manager.notifyOverlaySettingChanged()
    const eventsBeforeRpc = (readControl(controlFile).events as Array<Record<string, unknown>>) ?? []
    assert.equal(
      eventsBeforeRpc.filter((e) => e.kind === 'started').length,
      0,
      'notifyOverlaySettingChanged() must never spawn the helper when idle'
    )
    const idleStatus = await manager.getStatus()
    assert.equal(idleStatus.helperState, 'idle')
    assert.equal(idleStatus.activeControl, null)

    // 3. First window-targeting call: pre-RPC active:true -> post-RPC hydrated active:false hold
    snapshots.length = 0
    await manager.getAppState({ app: 'com.google.Chrome', noScreenshot: true })

    // Verify helper was spawned with TBOAT_COMPUTER_OVERLAY_ENABLED=0
    const startedEvents = ((readControl(controlFile).events as Array<Record<string, unknown>>) ?? []).filter(
      (e) => e.kind === 'started'
    )
    assert.equal(startedEvents.length, 1)
    assert.equal(startedEvents[0]?.overlayEnv, '0')

    const activeTransitions = snapshots.map((s) => s.activeControl)
    const preRpc = activeTransitions.find((c) => c?.active === true)
    assert.ok(preRpc, 'expected pre-RPC activeControl with active: true')
    assert.equal(preRpc.appName, 'com.google.Chrome')
    assert.equal(preRpc.bundleId, null)
    assert.equal(preRpc.windowId, null)
    assert.equal(preRpc.windowTitle, null)
    assert.equal(preRpc.action, 'getAppState')

    const postRpcHold = activeTransitions[activeTransitions.length - 1]
    assert.ok(postRpcHold, 'expected post-RPC hydrated activeControl in hold state')
    assert.equal(postRpcHold.active, false)
    assert.equal(postRpcHold.appName, 'Google Chrome')
    assert.equal(postRpcHold.bundleId, 'com.google.Chrome')
    assert.equal(postRpcHold.windowId, 101)
    assert.equal(postRpcHold.windowTitle, 'TBoat Dashboard')
    assert.equal(postRpcHold.action, 'getAppState')
    assert.equal(postRpcHold.delivery, 'background')
    assert.equal(typeof postRpcHold.updatedAt, 'number')

    // 4. Subsequent call on same app/window preserves previous appName/bundleId/windowTitle pre-RPC
    //    and hydrates updated windowTitle & foreground delivery post-RPC
    snapshots.length = 0
    writeControl(controlFile, {
      ...readControl(controlFile),
      actionSnapshotOverrides: { windowTitle: 'Settings - Google Chrome' }
    })
    await manager.click({
      app: 'com.google.Chrome',
      windowId: 101,
      elementIndex: 8,
      noScreenshot: true,
      restoreWindow: true
    })

    const clickPreRpc = snapshots.map((s) => s.activeControl).find((c) => c?.active === true)
    assert.ok(clickPreRpc)
    assert.equal(clickPreRpc.action, 'click')
    assert.equal(clickPreRpc.appName, 'Google Chrome')
    assert.equal(clickPreRpc.bundleId, 'com.google.Chrome')
    assert.equal(clickPreRpc.windowId, 101)
    assert.equal(clickPreRpc.windowTitle, 'TBoat Dashboard')

    const clickPostRpc = snapshots[snapshots.length - 1]?.activeControl
    assert.ok(clickPostRpc)
    assert.equal(clickPostRpc.active, false)
    assert.equal(clickPostRpc.windowTitle, 'Settings - Google Chrome')
    assert.equal(clickPostRpc.delivery, 'foreground')

    // 5. Hold timer clears activeControl to null after activeControlHoldMs
    const clearDeadline = Date.now() + 1_000
    while (Date.now() < clearDeadline && snapshots[snapshots.length - 1]?.activeControl !== null) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(
      snapshots[snapshots.length - 1]?.activeControl,
      null,
      'activeControl must clear to null after activeControlHoldMs'
    )

    // 6. notifyOverlaySettingChanged sends setOverlayEnabled RPC when helper IS running
    overlayEnabled = true
    await manager.notifyOverlaySettingChanged()
    overlayEnabled = false
    await manager.notifyOverlaySettingChanged()
    const overlayRpcs = ((readControl(controlFile).events as Array<Record<string, unknown>>) ?? []).filter(
      (e) => e.kind === 'rpc' && e.method === 'setOverlayEnabled'
    )
    assert.equal(overlayRpcs.length, 2)
    assert.deepEqual(overlayRpcs[0]?.params, { enabled: true })
    assert.deepEqual(overlayRpcs[1]?.params, { enabled: false })

    // 7. screenshot & launchApp also hydrate activeControl
    await manager.screenshot({ app: 'com.google.Chrome' })
    const afterShot = snapshots[snapshots.length - 1]?.activeControl
    assert.equal(afterShot?.action, 'screenshot')
    assert.equal(afterShot?.appName, 'Google Chrome')
    assert.equal(afterShot?.delivery, 'background')

    await manager.launchApp({ app: 'Finder', activate: false })
    const afterLaunch = snapshots[snapshots.length - 1]?.activeControl
    assert.equal(afterLaunch?.action, 'launchApp')
    assert.equal(afterLaunch?.appName, 'Finder')
    assert.equal(afterLaunch?.delivery, 'background')

    // 8. Unexpected helper disconnect clears activeControl immediately
    writeControl(controlFile, { ...readControl(controlFile), closeSocketAndHangOnListApps: true })
    await assert.rejects(() => manager.listApps())
    assert.equal(
      snapshots[snapshots.length - 1]?.activeControl,
      null,
      'unexpected helper disconnect must clear activeControl immediately'
    )
  } finally {
    await manager.dispose()
  }

  // 9. Immediate clear on disable (notifyEnabledChanged) and dispose() even with long hold
  let enabled2 = true
  const snapshots2: ComputerStatusSnapshot[] = []
  writeControl(controlFile, {})
  const manager2 = new ComputerSidecarManager({
    getEnabled: () => enabled2,
    getOverlayEnabled: () => true,
    activeControlHoldMs: 10_000,
    helperPathOverride: helperPath,
    screenshotDir,
    platformOverride: 'darwin',
    clientOptions: {
      requireDarwinKernel22: false,
      idleShutdownMs: 60_000,
      rpcTimeoutMs: 5_000
    },
    onStateChanged: (status) => snapshots2.push(status)
  })

  try {
    await manager2.getAppState({ app: 'com.google.Chrome', noScreenshot: true })
    assert.ok(snapshots2[snapshots2.length - 1]?.activeControl, 'expected activeControl during hold')

    // Disable clears immediately
    enabled2 = false
    await manager2.notifyEnabledChanged()
    assert.equal(
      snapshots2[snapshots2.length - 1]?.activeControl,
      null,
      'notifyEnabledChanged(disable) must clear activeControl immediately'
    )

    // Re-enable, trigger activeControl again, then dispose() must clear immediately
    enabled2 = true
    await manager2.notifyEnabledChanged()
    await manager2.getAppState({ app: 'com.google.Chrome', noScreenshot: true })
    assert.ok(snapshots2[snapshots2.length - 1]?.activeControl)

    await manager2.dispose()
    assert.equal(
      snapshots2[snapshots2.length - 1]?.activeControl,
      null,
      'dispose() must clear activeControl immediately'
    )
  } finally {
    await manager2.dispose()
    rmSync(workDir, { recursive: true, force: true })
  }
})
