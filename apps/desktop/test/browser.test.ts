import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { ensureBrowserCliShim } from '../src/main/browser/cli-shim.js'
import {
  BROWSER_MCP_TOOLS,
  BrowserControlError,
  BrowserControlServer,
  type BrowserControlTarget,
  type BrowserEffects
} from '../src/main/browser/control-server.js'
import {
  DEFAULT_HIDDEN_VIEW_BOUNDS,
  EmbeddedBrowserManager,
  normalizeBrowserUrl,
  scaleCssCoordsToDip
} from '../src/main/browser/manager.js'
import {
  buildAiCursorScript,
  buildDomQuietWaitScript,
  buildDomSnapshotScript,
  buildFillElementScript,
  buildGetTextScript,
  buildResolveTargetScript,
  buildSafeEvalScript,
  buildScrollScript,
  buildSelectOptionScript,
  buildStartGrabModeScript,
  buildStopGrabModeScript,
  buildWaitCheckScript,
  computeSnapshotDelta
} from '../src/main/browser/page-scripts.js'

const execFileAsync = promisify(execFile)

function makeEffects(overrides?: Partial<BrowserEffects>): BrowserEffects {
  return {
    settled: true,
    loading: false,
    url: 'http://localhost:3000/',
    title: 'Test App',
    ...overrides
  }
}

function createMockBrowserTarget(calls: Array<{ method: string; args: unknown; callerId?: string }>): BrowserControlTarget {
  const defaultTab = {
    id: 'tab-1',
    url: 'http://localhost:3000/',
    title: 'Test App',
    favicon: null,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    zoomFactor: 1,
    viewportPreset: 'responsive' as const,
    devToolsOpen: false,
    lastError: null,
    aiControlledAt: Date.now(),
    consoleErrorCount: 0,
    createdAt: 1000,
    updatedAt: 2000
  }

  return {
    async aiListTabs(callerId) {
      calls.push({ method: 'aiListTabs', args: {}, callerId })
      return {
        tabs: [defaultTab],
        activeTabId: 'tab-1',
        preferredTabId: 'tab-1'
      }
    },
    async aiOpenUrl(args, callerId) {
      calls.push({ method: 'aiOpenUrl', args, callerId })
      const normalized = normalizeBrowserUrl(args.url, { allowSearch: false })
      return {
        tabId: 'tab-1',
        url: normalized,
        title: 'Opened Page',
        created: Boolean(args.newTab),
        effects: makeEffects({ url: normalized, title: 'Opened Page' })
      }
    },
    async aiNavigate(args, callerId) {
      calls.push({ method: 'aiNavigate', args, callerId })
      const normalized = normalizeBrowserUrl(args.url, { allowSearch: false })
      return {
        tabId: args.tabId || 'tab-1',
        url: normalized,
        title: 'Navigated',
        effects: makeEffects({ url: normalized, title: 'Navigated' })
      }
    },
    async aiBack(args, callerId) {
      calls.push({ method: 'aiBack', args, callerId })
      return { tabId: args?.tabId || 'tab-1', navigated: true, url: 'http://localhost:3000/', title: 'Back', effects: makeEffects() }
    },
    async aiForward(args, callerId) {
      calls.push({ method: 'aiForward', args, callerId })
      return { tabId: args?.tabId || 'tab-1', navigated: false, url: 'http://localhost:3000/', title: 'Forward', effects: makeEffects() }
    },
    async aiReload(args, callerId) {
      calls.push({ method: 'aiReload', args, callerId })
      return { tabId: args?.tabId || 'tab-1', url: 'http://localhost:3000/', title: 'Reloaded', effects: makeEffects() }
    },
    async aiSnapshot(args, callerId) {
      calls.push({ method: 'aiSnapshot', args, callerId })
      return {
        tabId: args?.tabId || 'tab-1',
        url: 'http://localhost:3000/',
        title: 'Test App',
        revision: 1,
        gen: 2,
        delta: Boolean(args?.delta),
        unchanged: false,
        snapshot: '- button "Submit" [@e1]',
        refCount: 1,
        clickableFallbackCount: 0,
        truncated: false,
        viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 }
      }
    },
    async aiScreenshot(args, callerId) {
      calls.push({ method: 'aiScreenshot', args, callerId })
      const format = args?.format === 'jpeg' ? 'jpeg' : 'png'
      return {
        tabId: args?.tabId || 'tab-1',
        path: `/tmp/tboat-browser-screenshots/mock.${format === 'jpeg' ? 'jpg' : 'png'}`,
        base64: Buffer.from('mock-image-bytes').toString('base64'),
        mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
        width: 1280,
        height: 800,
        url: 'http://localhost:3000/',
        title: 'Test App'
      }
    },
    async aiClick(args, callerId) {
      calls.push({ method: 'aiClick', args, callerId })
      if (args.ref === '@e999') {
        throw new BrowserControlError(
          'browser_stale_ref',
          'Element ref @e999 is stale after page navigation.',
          { ref: '@e999' }
        )
      }
      return {
        tabId: args.tabId || 'tab-1',
        clicked: {
          x: args.x ?? 100,
          y: args.y ?? 200,
          ref: args.ref,
          selector: args.selector,
          button: args.button ?? 'left',
          doubleClick: Boolean(args.doubleClick)
        },
        effects: makeEffects()
      }
    },
    async aiFill(args, callerId) {
      calls.push({ method: 'aiFill', args, callerId })
      return {
        tabId: args.tabId || 'tab-1',
        filled: true,
        submitted: Boolean(args.submit),
        effects: makeEffects()
      }
    },
    async aiType(args, callerId) {
      calls.push({ method: 'aiType', args, callerId })
      return {
        tabId: args.tabId || 'tab-1',
        typedLength: args.text.length,
        submitted: Boolean(args.submit),
        effects: makeEffects()
      }
    },
    async aiPress(args, callerId) {
      calls.push({ method: 'aiPress', args, callerId })
      return { tabId: args.tabId || 'tab-1', key: args.key, effects: makeEffects() }
    },
    async aiSelect(args, callerId) {
      calls.push({ method: 'aiSelect', args, callerId })
      return {
        tabId: args.tabId || 'tab-1',
        selected: { value: args.value ?? 'opt-1', label: args.label ?? 'Option 1' },
        effects: makeEffects()
      }
    },
    async aiHover(args, callerId) {
      calls.push({ method: 'aiHover', args, callerId })
      return { tabId: args.tabId || 'tab-1', hovered: { x: 42, y: 84 }, effects: makeEffects() }
    },
    async aiScroll(args, callerId) {
      calls.push({ method: 'aiScroll', args, callerId })
      return {
        tabId: args?.tabId || 'tab-1',
        scrollX: 0,
        scrollY: 500,
        scrollWidth: 1280,
        scrollHeight: 2400,
        viewportWidth: 1280,
        viewportHeight: 800,
        effects: makeEffects()
      }
    },
    async aiWait(args, callerId) {
      calls.push({ method: 'aiWait', args, callerId })
      if (args?.text === '__TIMEOUT__') {
        throw new BrowserControlError('browser_timeout', 'Timed out waiting for __TIMEOUT__')
      }
      return {
        tabId: args?.tabId || 'tab-1',
        matched: true,
        elapsedMs: 12,
        url: 'http://localhost:3000/',
        title: 'Test App',
        readyState: 'complete'
      }
    },
    async aiEval(args, callerId) {
      calls.push({ method: 'aiEval', args, callerId })
      return {
        tabId: args.tabId || 'tab-1',
        value: 42,
        type: 'number',
        url: 'http://localhost:3000/',
        title: 'Test App'
      }
    },
    async aiGetText(args, callerId) {
      calls.push({ method: 'aiGetText', args, callerId })
      return {
        tabId: args?.tabId || 'tab-1',
        text: 'Hello TBoat',
        length: 11,
        truncated: false,
        url: 'http://localhost:3000/',
        title: 'Test App'
      }
    },
    async aiConsole(args, callerId) {
      calls.push({ method: 'aiConsole', args, callerId })
      return {
        tabId: args?.tabId || 'tab-1',
        entries: [
          {
            id: 'c-1',
            tabId: 'tab-1',
            level: 'error',
            message: 'Boom',
            timestamp: 123456
          }
        ],
        total: 1
      }
    },
    async aiNetwork(args, callerId) {
      calls.push({ method: 'aiNetwork', args, callerId })
      if (args?.tabId === 'missing-tab') {
        throw new BrowserControlError('browser_tab_not_found', 'Tab missing-tab not found')
      }
      return {
        tabId: args?.tabId || 'tab-1',
        entries: [
          {
            id: 'n-1',
            tabId: 'tab-1',
            method: 'GET',
            url: 'http://localhost:3000/api/health',
            status: 200,
            ok: true,
            durationMs: 15,
            startedAt: 123456
          }
        ],
        total: 1
      }
    }
  }
}

test('normalizeBrowserUrl handles localhost, bare domains, full URLs, search fallback, and unsafe schemes', () => {
  assert.equal(normalizeBrowserUrl(''), 'about:blank')
  assert.equal(normalizeBrowserUrl('about:blank'), 'about:blank')
  assert.equal(normalizeBrowserUrl('localhost:3000'), 'http://localhost:3000/')
  assert.equal(normalizeBrowserUrl('localhost:5173/dashboard?tab=1'), 'http://localhost:5173/dashboard?tab=1')
  assert.equal(normalizeBrowserUrl('127.0.0.1:8080/health'), 'http://127.0.0.1:8080/health')
  assert.equal(normalizeBrowserUrl('[::1]:4000/test'), 'http://[::1]:4000/test')
  assert.equal(normalizeBrowserUrl('192.168.1.10:3000'), 'http://192.168.1.10:3000/')
  assert.equal(normalizeBrowserUrl('dev-api:8080'), 'http://dev-api:8080/')
  assert.equal(normalizeBrowserUrl('staging:3000/api/health?v=1'), 'http://staging:3000/api/health?v=1')
  assert.equal(normalizeBrowserUrl('mybox.local:3000'), 'http://mybox.local:3000/')
  assert.equal(normalizeBrowserUrl('mybox.local'), 'http://mybox.local/')
  assert.equal(normalizeBrowserUrl('example.com'), 'https://example.com/')
  assert.equal(normalizeBrowserUrl('docs.github.com/en/actions'), 'https://docs.github.com/en/actions')
  assert.equal(normalizeBrowserUrl('https://openai.com/api'), 'https://openai.com/api')
  assert.equal(normalizeBrowserUrl('http://localhost:9000'), 'http://localhost:9000/')
  assert.equal(
    normalizeBrowserUrl('electron webcontentsview guide'),
    'https://www.google.com/search?q=electron%20webcontentsview%20guide'
  )
  // Version strings, camelCase identifiers, filenames, and time strings stay on search fallback (never misclassified as domains/hosts)
  for (const query of ['v2.1.0', 'React.useEffect', 'package.json', 'README.md', 'console.log', '12:30']) {
    assert.equal(
      normalizeBrowserUrl(query),
      `https://www.google.com/search?q=${encodeURIComponent(query)}`,
      `Expected "${query}" to fall back to search`
    )
  }

  for (const unsafe of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'file:8080',
    'data:text/html,<h1>hi</h1>',
    'vbscript:msgbox(1)',
    'chrome://settings',
    'ftp://example.com/file.txt',
    'tel:12345',
    'mailto:user@example.com',
    'dev-api:99999'
  ]) {
    assert.throws(
      () => normalizeBrowserUrl(unsafe),
      (err: unknown) => err instanceof BrowserControlError && err.code === 'browser_unsafe_url',
      `Expected ${unsafe} to throw browser_unsafe_url`
    )
  }

  assert.throws(
    () => normalizeBrowserUrl('just a search query', { allowSearch: false }),
    (err: unknown) => err instanceof BrowserControlError && err.code === 'browser_unsafe_url'
  )
})

test('scaleCssCoordsToDip scales CSS viewport coordinates by tab zoom factor and hidden view bounds are non-zero', () => {
  assert.equal(DEFAULT_HIDDEN_VIEW_BOUNDS.width > 0, true)
  assert.equal(DEFAULT_HIDDEN_VIEW_BOUNDS.height > 0, true)
  assert.deepEqual(scaleCssCoordsToDip(100, 200, 1), { x: 100, y: 200 })
  assert.deepEqual(scaleCssCoordsToDip(100, 200, 1.5), { x: 150, y: 300 })
  assert.deepEqual(scaleCssCoordsToDip(101, 203, 0.75), { x: 76, y: 152 })
  assert.deepEqual(scaleCssCoordsToDip(80, 90, 0), { x: 80, y: 90 })
  assert.deepEqual(scaleCssCoordsToDip(80, 90, Number.NaN), { x: 80, y: 90 })
})

test('computeSnapshotDelta handles unchanged, inserted, removed, and replaced lines cleanly', () => {
  const base = [
    '- heading "Dashboard" [level=1]',
    '- button "Save" [@e1]',
    '- textbox "Email" [@e2] [value=""]',
    '- link "Docs" [@e3]'
  ]

  const same = computeSnapshotDelta(base, [...base])
  assert.equal(same.unchanged, true)
  assert.equal(same.summary, 'unchanged')
  assert.equal(same.changedHunks, 0)

  const edited = [
    '- heading "Dashboard" [level=1]',
    '- button "Save" [@e1]',
    '- textbox "Email" [@e2] [value="alice@example.com"]',
    '- link "Docs" [@e3]'
  ]
  const replaced = computeSnapshotDelta(base, edited)
  assert.equal(replaced.unchanged, false)
  assert.equal(replaced.changedHunks, 1)
  assert.match(replaced.summary, /replace line 3 with:/)
  assert.match(replaced.summary, /alice@example\.com/)

  const inserted = [...base, '- button "Delete" [@e4]']
  const insDiff = computeSnapshotDelta(base, inserted)
  assert.equal(insDiff.unchanged, false)
  assert.equal(insDiff.changedHunks, 1)
  assert.match(insDiff.summary, /insert after line 4:/)
  assert.match(insDiff.summary, /Delete/)

  const multi = [
    '- heading "Updated" [level=1]',
    '- button "Save" [@e1]',
    '- textbox "Email" [@e2] [value=""]',
    '- link "Docs" [@e3]',
    '- text "Saved!"'
  ]
  const multiDiff = computeSnapshotDelta(base, multi)
  assert.equal(multiDiff.unchanged, false)
  assert.equal(multiDiff.changedHunks, 2)
  assert.match(multiDiff.summary, /replace line 1 with:/)
  assert.match(multiDiff.summary, /insert after line 4:/)
})

test('page-scripts builders emit syntactically valid JavaScript', () => {
  const scripts = [
    buildDomSnapshotScript({ gen: 1, selector: '#app', interactiveOnly: false, compact: true }),
    buildResolveTargetScript({ gen: 1, ref: '@e1' }),
    buildAiCursorScript({ x: 100, y: 120, rect: { x: 80, y: 100, width: 40, height: 40 }, mode: 'click' }),
    buildFillElementScript({ gen: 1, ref: '@e2', value: 'hello', clear: true, submit: false }),
    buildSelectOptionScript({ gen: 1, selector: 'select#country', label: 'Japan' }),
    buildGetTextScript({ gen: 1, selector: 'main' }),
    buildScrollScript({ gen: 1, direction: 'down', amount: 400 }),
    buildWaitCheckScript({ text: 'Done', selector: '.toast', loadState: 'complete' }),
    buildDomQuietWaitScript(180, 750),
    buildSafeEvalScript('document.title', true),
    buildStartGrabModeScript(),
    buildStopGrabModeScript()
  ]

  for (const script of scripts) {
    assert.doesNotThrow(() => new Function(script))
  }
})

test('BrowserControlServer enforces Bearer auth and serves MCP Streamable HTTP + REST API', async () => {
  const calls: Array<{ method: string; args: unknown; callerId?: string }> = []
  const target = createMockBrowserTarget(calls)
  const server = new BrowserControlServer({ target })
  const info = await server.start()

  try {
    assert.match(info.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(info.mcpUrl, `${info.baseUrl}/mcp`)
    assert.equal(info.token.length, 64)
    assert.deepEqual(server.getConnectionInfo(), info)

    const authHeaders = {
      Authorization: `Bearer ${info.token}`,
      'Content-Type': 'application/json'
    }

    // 1. Auth failures: missing and wrong Bearer token -> 401
    const noAuthHealth = await fetch(`${info.baseUrl}/api/browser/health`)
    assert.equal(noAuthHealth.status, 401)

    const badAuthMcp = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    })
    assert.equal(badAuthMcp.status, 401)

    // 2. REST Health & Tools
    const healthRes = await fetch(`${info.baseUrl}/api/browser/health`, {
      headers: { Authorization: `Bearer ${info.token}` }
    })
    assert.equal(healthRes.status, 200)
    const healthBody = (await healthRes.json()) as { ok: boolean; toolCount: number; server: string }
    assert.equal(healthBody.ok, true)
    assert.equal(healthBody.server, 'tboat-browser')
    assert.equal(healthBody.toolCount, 20)
    assert.equal(BROWSER_MCP_TOOLS.length, 20)

    const toolsRes = await fetch(`${info.baseUrl}/api/browser/tools`, {
      headers: { Authorization: `Bearer ${info.token}` }
    })
    assert.equal(toolsRes.status, 200)
    const toolsBody = (await toolsRes.json()) as { ok: boolean; tools: Array<{ name: string }> }
    assert.equal(toolsBody.ok, true)
    assert.equal(toolsBody.tools.length, 20)

    // 3. MCP initialize -> notifications/initialized -> ping -> tools/list -> tools/call
    const initRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '0.1.0' }
        }
      })
    })
    assert.equal(initRes.status, 200)
    const mcpSessionId = initRes.headers.get('mcp-session-id')
    assert.ok(mcpSessionId && mcpSessionId.length > 0)
    const initJson = (await initRes.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } }
    }
    assert.equal(initJson.result.protocolVersion, '2025-03-26')
    assert.equal(initJson.result.serverInfo.name, 'tboat-browser')

    const notifRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': mcpSessionId },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
    })
    assert.equal(notifRes.status, 202)

    const listRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': mcpSessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    })
    assert.equal(listRes.status, 200)
    const listJson = (await listRes.json()) as {
      result: {
        tools: Array<{
          name: string
          annotations?: {
            readOnlyHint?: boolean
            destructiveHint?: boolean
            idempotentHint?: boolean
            openWorldHint?: boolean
          }
        }>
      }
    }
    assert.equal(listJson.result.tools.length, 20)
    assert.ok(listJson.result.tools.some((t) => t.name === 'browser_snapshot'))
    assert.ok(listJson.result.tools.some((t) => t.name === 'browser_screenshot'))
    for (const tool of listJson.result.tools) {
      assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `${tool.name} must expose readOnlyHint`)
      assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} must not be marked destructive`)
    }
    const snapTool = listJson.result.tools.find((t) => t.name === 'browser_snapshot')
    const openTool = listJson.result.tools.find((t) => t.name === 'browser_open_url')
    assert.equal(snapTool?.annotations?.readOnlyHint, true)
    assert.equal(openTool?.annotations?.readOnlyHint, false)

    // 4. MCP tools/call: browser_screenshot attaches text metadata + inline image block
    const shotRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': mcpSessionId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'browser_screenshot', arguments: { format: 'png' } }
      })
    })
    assert.equal(shotRes.status, 200)
    const shotJson = (await shotRes.json()) as {
      result: {
        content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
      }
    }
    assert.equal(shotJson.result.content.length, 2)
    assert.equal(shotJson.result.content[0].type, 'text')
    const shotMeta = JSON.parse(shotJson.result.content[0].text || '{}') as Record<string, unknown>
    assert.equal(shotMeta.mimeType, 'image/png')
    assert.equal('base64' in shotMeta, false)
    assert.equal(shotJson.result.content[1].type, 'image')
    assert.equal(shotJson.result.content[1].mimeType, 'image/png')
    assert.equal(
      shotJson.result.content[1].data,
      Buffer.from('mock-image-bytes').toString('base64')
    )

    // 5. MCP tools/call structured error handling (browser_stale_ref)
    const staleRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': mcpSessionId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'browser_click', arguments: { ref: '@e999' } }
      })
    })
    assert.equal(staleRes.status, 200)
    const staleJson = (await staleRes.json()) as {
      result: { isError: boolean; content: Array<{ type: string; text: string }> }
    }
    assert.equal(staleJson.result.isError, true)
    const stalePayload = JSON.parse(staleJson.result.content[0].text) as { code: string }
    assert.equal(stalePayload.code, 'browser_stale_ref')

    // 6. MCP GET -> 405, DELETE -> 204
    const getMcp = await fetch(info.mcpUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${info.token}` }
    })
    assert.equal(getMcp.status, 405)

    const delMcp = await fetch(info.mcpUrl, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${info.token}`, 'Mcp-Session-Id': mcpSessionId }
    })
    assert.equal(delMcp.status, 204)

    // 7. REST POST /api/browser/call success & structured error status codes
    const restOk = await fetch(`${info.baseUrl}/api/browser/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        tool: 'browser_open_url',
        args: { url: 'localhost:3000' },
        callerId: 'agent-42'
      })
    })
    assert.equal(restOk.status, 200)
    const restOkJson = (await restOk.json()) as { ok: boolean; result: { url: string } }
    assert.equal(restOkJson.ok, true)
    assert.equal(restOkJson.result.url, 'http://localhost:3000/')
    assert.equal(calls.at(-1)?.callerId, 'agent-42')

    const restStale = await fetch(`${info.baseUrl}/api/browser/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ tool: 'browser_click', args: { ref: '@e999' } })
    })
    assert.equal(restStale.status, 409)
    const restStaleJson = (await restStale.json()) as { ok: boolean; code: string }
    assert.equal(restStaleJson.ok, false)
    assert.equal(restStaleJson.code, 'browser_stale_ref')

    const restTimeout = await fetch(`${info.baseUrl}/api/browser/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ tool: 'browser_wait', args: { text: '__TIMEOUT__' } })
    })
    assert.equal(restTimeout.status, 408)

    const restMissingTab = await fetch(`${info.baseUrl}/api/browser/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ tool: 'browser_network', args: { tabId: 'missing-tab' } })
    })
    assert.equal(restMissingTab.status, 404)

    // 8. MCP ping, unknown method (-32601), unknown tool (isError), and REST invalid JSON (400)
    const pingRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' })
    })
    assert.equal(pingRes.status, 200)
    const pingJson = (await pingRes.json()) as { result: Record<string, unknown> }
    assert.deepEqual(pingJson.result, {})

    const unknownMethodRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'resources/unknown' })
    })
    assert.equal(unknownMethodRes.status, 200)
    const unknownMethodJson = (await unknownMethodRes.json()) as { error: { code: number } }
    assert.equal(unknownMethodJson.error.code, -32601)

    const unknownToolRes = await fetch(info.mcpUrl, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'browser_does_not_exist', arguments: {} }
      })
    })
    assert.equal(unknownToolRes.status, 200)
    const unknownToolJson = (await unknownToolRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> }
    }
    assert.equal(unknownToolJson.result.isError, true)
    assert.equal(JSON.parse(unknownToolJson.result.content[0].text).code, 'browser_unknown_tool')

    const badJsonRest = await fetch(`${info.baseUrl}/api/browser/call`, {
      method: 'POST',
      headers: authHeaders,
      body: '{not-valid-json'
    })
    assert.equal(badJsonRest.status, 400)
  } finally {
    await server.stop()
    assert.equal(server.getConnectionInfo(), null)
  }
})

test('EmbeddedBrowserManager loads persisted history suggestions and exposes clean initial state in Node', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-browser-hist-'))
  try {
    await writeFile(
      path.join(tmpDir, 'browser-history.json'),
      JSON.stringify([
        {
          url: 'http://localhost:3000/dashboard',
          title: 'Local Dashboard',
          lastVisitedAt: 2000,
          visitCount: 5
        },
        {
          url: 'https://github.com/openai/codex',
          title: 'OpenAI Codex',
          lastVisitedAt: 3000,
          visitCount: 2
        },
        {
          url: 'https://docs.github.com/en',
          title: 'GitHub Docs',
          lastVisitedAt: 1000,
          visitCount: 1
        }
      ]),
      'utf8'
    )

    const manager = new EmbeddedBrowserManager({
      getMainWindow: () => null,
      userDataPath: tmpDir,
      controlServerUrl: () => 'http://127.0.0.1:41234'
    })

    const initial = manager.getState()
    assert.deepEqual(initial.tabs, [])
    assert.equal(initial.activeTabId, null)
    assert.equal(initial.visible, false)
    assert.equal(initial.grabModeActive, false)
    assert.equal(initial.controlServerUrl, 'http://127.0.0.1:41234')

    const all = manager.getHistorySuggestions()
    assert.equal(all.length, 3)
    assert.equal(all[0].url, 'https://github.com/openai/codex')

    const filtered = manager.getHistorySuggestions('github', 5)
    assert.equal(filtered.length, 2)
    assert.equal(filtered[0].url, 'https://github.com/openai/codex')

    const local = manager.getHistorySuggestions('localhost', 5)
    assert.equal(local.length, 1)
    assert.equal(local[0].title, 'Local Dashboard')

    // aiListTabs and aiClick without tabs work cleanly
    const listed = await manager.aiListTabs('caller-1')
    assert.deepEqual(listed, { tabs: [], activeTabId: null, preferredTabId: null })
    await assert.rejects(
      () => manager.aiClick({ ref: '@e1' }, 'caller-1'),
      (err: unknown) => err instanceof BrowserControlError && err.code === 'browser_no_tab'
    )

    manager.dispose()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('ensureBrowserCliShim creates executable CLI that talks to BrowserControlServer', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-browser-cli-'))
  const calls: Array<{ method: string; args: unknown; callerId?: string }> = []
  const server = new BrowserControlServer({ target: createMockBrowserTarget(calls) })
  const info = await server.start()

  try {
    const { binDir, cliPath } = await ensureBrowserCliShim(tmpDir)
    assert.equal(binDir, path.join(tmpDir, 'bin'))
    assert.equal(cliPath, path.join(tmpDir, 'bin', 'tboat-browser'))

    const fileStat = await stat(cliPath)
    assert.equal(fileStat.isFile(), true)
    if (process.platform !== 'win32') {
      assert.notEqual(fileStat.mode & 0o111, 0, 'CLI shim must be executable')
    }

    // --help works without env vars
    const helpOut = await execFileAsync(cliPath, ['--help'])
    assert.match(helpOut.stdout, /TBoat Browser CLI/)
    assert.match(helpOut.stdout, /snapshot/)

    // End-to-end call against real loopback server
    const env = {
      ...process.env,
      TBOAT_BROWSER_URL: info.baseUrl,
      TBOAT_BROWSER_TOKEN: info.token,
      TBOAT_BROWSER_CALLER_ID: 'cli-test'
    }

    const tabsOut = await execFileAsync(cliPath, ['tabs'], { env })
    const tabsJson = JSON.parse(tabsOut.stdout) as { ok: boolean; result: { activeTabId: string } }
    assert.equal(tabsJson.ok, true)
    assert.equal(tabsJson.result.activeTabId, 'tab-1')

    const snapOut = await execFileAsync(
      cliPath,
      ['snapshot', '--interactive', '--delta'],
      { env }
    )
    const snapJson = JSON.parse(snapOut.stdout) as {
      ok: boolean
      result: { delta: boolean; snapshot: string }
    }
    assert.equal(snapJson.ok, true)
    assert.equal(snapJson.result.delta, true)
    assert.match(snapJson.result.snapshot, /@e1/)

    const shotOut = await execFileAsync(cliPath, ['screenshot'], { env })
    const shotJson = JSON.parse(shotOut.stdout) as {
      ok: boolean
      result: { base64: string; path: string }
    }
    assert.equal(shotJson.ok, true)
    assert.match(shotJson.result.base64, /omitted/)
  } finally {
    await server.stop()
    await rm(tmpDir, { recursive: true, force: true })
  }
})
