import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AGENTS_MD_BEGIN_MARKER, AGENTS_MD_END_MARKER } from '@tboat/connector'
import { CURRENT_PROTOCOL_VERSION, type ServerInfoResponse } from '@tboat/protocol'
import { EnterpriseBridge, normalizeServerUrl } from '../src/main/enterprise/bridge.js'
import {
  EnterpriseNotificationClient,
  type NotificationWebSocketLike
} from '../src/main/enterprise/notifications.js'
import { buildEnterpriseSpaceKey, SpaceManager } from '../src/main/spaces/manager.js'
import {
  adoptCanonicalServerUrl,
  buildAdminConsoleUrl,
  evaluateServerCompatibility,
  getServerStorageKey,
  resolveSafeServerEndpoint,
  serverHasCapability
} from '../src/shared/enterprise-urls.js'

test('Desktop URL canonicalization, openAdmin path-prefix preservation, and space key casing consistency', () => {
  assert.equal(normalizeServerUrl('tboat.acme.com'), 'https://tboat.acme.com')
  assert.equal(normalizeServerUrl('localhost:3100/admin/'), 'http://localhost:3100')
  assert.equal(
    normalizeServerUrl('https://App.TBoat.App/acme/admin/?lang=zh-CN#members'),
    'https://app.tboat.app/acme'
  )
  assert.equal(
    normalizeServerUrl('https://app.tboat.app/acme/mcp/board'),
    'https://app.tboat.app/acme'
  )
  assert.equal(
    normalizeServerUrl('https://app.tboat.app/acme/api/v1/auth/login'),
    'https://app.tboat.app/acme'
  )

  // openAdmin must preserve /{companyCode} (NEVER strip via .origin)
  assert.equal(
    buildAdminConsoleUrl('https://tboat.acme.com', { locale: 'zh-CN', teamId: 'team_1' }),
    'https://tboat.acme.com/admin/?lang=zh-CN&team=team_1'
  )
  assert.equal(
    buildAdminConsoleUrl('https://app.tboat.app/acme', { locale: 'zh-CN', teamId: 'team_acme' }),
    'https://app.tboat.app/acme/admin/?lang=zh-CN&team=team_acme'
  )
  assert.equal(
    buildAdminConsoleUrl('https://app.tboat.app/acme', {
      adminEndpoint: 'https://app.tboat.app/acme/admin/',
      locale: 'en',
      teamId: 'team_acme'
    }),
    'https://app.tboat.app/acme/admin/?lang=en&team=team_acme'
  )

  // Reverse-proxied server with misconfigured PUBLIC_SERVER_URL=http://localhost:3100 must NOT hijack admin or MCP URL
  assert.equal(
    buildAdminConsoleUrl('https://tboat.acme.com', {
      adminEndpoint: 'http://localhost:3100/admin/',
      locale: 'zh-CN',
      teamId: 'team_acme'
    }),
    'https://tboat.acme.com/admin/?lang=zh-CN&team=team_acme'
  )
  assert.equal(
    resolveSafeServerEndpoint('https://tboat.acme.com', 'http://localhost:3100/mcp', '/mcp'),
    'https://tboat.acme.com/mcp'
  )
  assert.equal(
    resolveSafeServerEndpoint('https://app.tboat.app/acme', 'https://app.tboat.app/acme/mcp', '/mcp'),
    'https://app.tboat.app/acme/mcp'
  )

  // P0-6: strictly forbid silent HTTPS -> HTTP downgrade while permitting HTTP -> HTTPS default-port upgrade
  assert.equal(
    adoptCanonicalServerUrl('https://tboat.acme.com', 'http://tboat.acme.com'),
    'https://tboat.acme.com'
  )
  assert.equal(
    adoptCanonicalServerUrl('https://tboat.acme.com/acme', 'http://tboat.acme.com/acme'),
    'https://tboat.acme.com/acme'
  )
  assert.equal(
    adoptCanonicalServerUrl('http://tboat.acme.com', 'https://tboat.acme.com'),
    'https://tboat.acme.com'
  )
  assert.equal(
    resolveSafeServerEndpoint('https://tboat.acme.com', 'http://tboat.acme.com/mcp', '/mcp'),
    'https://tboat.acme.com/mcp'
  )
  assert.equal(
    resolveSafeServerEndpoint('http://tboat.acme.com', 'https://tboat.acme.com/mcp', '/mcp'),
    'https://tboat.acme.com/mcp'
  )
  assert.equal(
    buildAdminConsoleUrl('https://tboat.acme.com', {
      adminEndpoint: 'http://tboat.acme.com/admin/',
      locale: 'zh-CN'
    }),
    'https://tboat.acme.com/admin/?lang=zh-CN'
  )

  // Space key & storage key stay identical across path/host casing & pasted suffixes
  assert.equal(
    getServerStorageKey('https://App.TBoat.App/ACME/admin/'),
    getServerStorageKey('https://app.tboat.app/acme')
  )
  assert.equal(
    buildEnterpriseSpaceKey('https://App.TBoat.App/ACME/mcp', 'team_1', 'user_1'),
    buildEnterpriseSpaceKey('https://app.tboat.app/acme', 'team_1', 'user_1')
  )
})

test('evaluateServerCompatibility detects client_too_old, server_older, legacy_server, and compatible states', () => {
  const baseInfo: ServerInfoResponse = {
    canonicalUrl: 'https://tboat.acme.com',
    mode: 'single_company',
    initialized: true,
    companyName: 'Acme Corp',
    company: { id: 'team_1', name: 'Acme Corp', companyCode: 'acme' },
    serverVersion: '0.2.0',
    protocolVersion: CURRENT_PROTOCOL_VERSION,
    minClientVersion: '0.1.0',
    capabilities: ['server_info', 'single_company_bootstrap', 'member_approval', 'invite_links'],
    endpoints: {
      api: 'https://tboat.acme.com/api/v1',
      admin: 'https://tboat.acme.com/admin/',
      mcp: 'https://tboat.acme.com/mcp'
    },
    registration: {
      policy: 'approval_required',
      requireInviteCode: false,
      allowedEmailDomains: [],
      enforceEmailDomainForRegistration: false
    }
  }

  assert.equal(evaluateServerCompatibility('0.1.0', baseInfo).status, 'compatible')
  assert.equal(
    evaluateServerCompatibility('0.1.0', { ...baseInfo, minClientVersion: '0.5.0' }).status,
    'client_too_old'
  )
  assert.equal(
    evaluateServerCompatibility('0.1.0', { ...baseInfo, capabilities: ['server_info'] }).status,
    'server_older'
  )

  const multiTenantInfo: ServerInfoResponse = {
    ...baseInfo,
    canonicalUrl: 'https://soar.tboat.work',
    mode: 'multi_tenant',
    capabilities: ['server_info', 'multi_tenant', 'member_approval', 'invite_links']
  }
  assert.deepEqual(evaluateServerCompatibility('0.1.0', multiTenantInfo), {
    status: 'compatible',
    clientVersion: '0.1.0',
    serverVersion: '0.2.0',
    serverProtocolVersion: CURRENT_PROTOCOL_VERSION,
    minClientVersion: '0.1.0',
    missingCapabilities: []
  })
  assert.equal(
    evaluateServerCompatibility('0.1.0', {
      ...multiTenantInfo,
      capabilities: ['server_info', 'member_approval']
    }).status,
    'server_older'
  )

  assert.equal(evaluateServerCompatibility('0.1.0', null).status, 'legacy_server')
  assert.equal(serverHasCapability(baseInfo, 'invite_links'), true)
  assert.equal(serverHasCapability(baseInfo, 'member_approval'), true)
  assert.equal(serverHasCapability(baseInfo, 'multi_tenant'), false)
  assert.equal(serverHasCapability(multiTenantInfo, 'multi_tenant'), true)
  assert.equal(serverHasCapability(null, 'invite_links'), false)
})

test('EnterpriseNotificationClient preserves path prefix in WebSocket URL', () => {
  const connectedUrls: string[] = []
  const fakeSocket: NotificationWebSocketLike = {
    readyState: 1,
    send() {},
    close() {},
    addEventListener() {}
  }

  const client = new EnterpriseNotificationClient({
    onEvent() {},
    webSocketFactory: (url) => {
      connectedUrls.push(url)
      return fakeSocket
    },
    fetchFn: (async () =>
      new Response(JSON.stringify({ notifications: [], unreadCount: 0, syncedAt: new Date().toISOString() }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })) as typeof fetch
  })

  client.configure({
    serverUrl: 'https://App.TBoat.App/acme/admin/',
    token: 'tbs_test_token',
    teamId: 'team_acme'
  })

  assert.equal(connectedUrls.length, 1)
  assert.equal(
    connectedUrls[0],
    'wss://app.tboat.app/acme/api/v1/ws/notifications?token=tbs_test_token&teamId=team_acme'
  )
  client.dispose()
})

test('EnterpriseBridge handles server-info discovery, real-name validation, 202 pending_approval, 403 login status, and setupFirstAdmin', async () => {
  let approved = false
  let initialized = false
  const receivedBodies: Array<{ url: string; body: Record<string, unknown> | null }> = []

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null
    receivedBodies.push({ url: req.url || '', body: parsedBody })

    const host = req.headers.host || '127.0.0.1'

    if (req.url === '/acme/api/v1/server-info' || req.url === '/ACME/api/v1/server-info') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          canonicalUrl: `http://${host}/acme`,
          mode: 'single_company',
          initialized,
          companyName: initialized ? 'Acme Corp' : null,
          company: initialized ? { id: 'team_acme', name: 'Acme Corp', companyCode: 'acme' } : null,
          serverVersion: '0.1.0',
          protocolVersion: CURRENT_PROTOCOL_VERSION,
          minClientVersion: '0.1.0',
          capabilities: ['server_info', 'single_company_bootstrap', 'member_approval', 'invite_links'],
          endpoints: {
            api: `http://${host}/acme/api/v1`,
            admin: `http://${host}/acme/admin/`,
            mcp: `http://${host}/acme/mcp`
          },
          registration: {
            policy: 'approval_required',
            requireInviteCode: false,
            allowedEmailDomains: ['acme.com'],
            enforceEmailDomainForRegistration: false
          }
        })
      )
      return
    }

    if (req.url === '/legacy/api/v1/server-info') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ statusCode: 404, error: 'Not Found', message: 'Route not found' }))
      return
    }

    if (req.url === '/legacy/api/v1/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, service: 'tboat-server' }))
      return
    }

    if (req.url === '/html-site/api/v1/server-info' || req.url === '/html-site/api/v1/health') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><body>Not TBoat</body></html>')
      return
    }

    if (req.url === '/suspended/api/v1/server-info') {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'tenant_suspended', message: 'Workspace suspended' }))
      return
    }

    if (req.url === '/missing/api/v1/server-info') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'tenant_not_found', message: 'Company not found' }))
      return
    }

    if (req.url === '/acme/api/v1/auth/setup' && req.method === 'POST') {
      initialized = true
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: {
            id: 'usr_owner',
            email: parsedBody?.email,
            displayName: parsedBody?.displayName,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          },
          teams: [
            {
              id: 'team_acme',
              name: 'Acme Corp',
              slug: 'acme',
              role: 'owner',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }
          ],
          activeTeamId: 'team_acme',
          token: 'tbs_owner_token_1234567890'
        })
      )
      return
    }

    if (req.url === '/acme/api/v1/auth/register' && req.method === 'POST') {
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          status: 'pending_approval',
          companyName: 'Acme Corp',
          user: {
            id: 'usr_alice',
            email: parsedBody?.email,
            displayName: parsedBody?.displayName
          },
          teams: [],
          activeTeamId: null,
          token: null
        })
      )
      return
    }

    if (req.url === '/acme/api/v1/auth/login' && req.method === 'POST') {
      if (!approved) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            error: 'membership_pending',
            message: 'Pending administrator approval',
            details: {
              status: 'pending',
              companyName: 'Acme Corp',
              email: parsedBody?.email,
              displayName: 'Alice Lin'
            }
          })
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: {
            id: 'usr_alice',
            email: parsedBody?.email,
            displayName: 'Alice Lin',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          },
          teams: [
            {
              id: 'team_acme',
              name: 'Acme Corp',
              slug: 'acme',
              role: 'member',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }
          ],
          activeTeamId: 'team_acme',
          token: 'tbs_alice_token_1234567890'
        })
      )
      return
    }

    if (req.url === '/acme/api/v1/auth/logout' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const base = `http://127.0.0.1:${addr.port}`

  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-onboarding-test-'))
  const spaceManager = new SpaceManager(userData)
  const bridge = new EnterpriseBridge(
    userData,
    {
      onAuthStateChange() {},
      onConnectorStatusChange() {},
      onSessionEvent() {}
    },
    spaceManager
  )

  try {
    // 1. Default serverUrl starts empty (no hardcoded localhost:3100)
    const initialState = await bridge.getState()
    assert.equal(initialState.serverUrl, '')
    assert.equal(initialState.authenticated, false)

    // 2. Step 1 discovery strips pasted /admin/ and canonicalizes /ACME -> /acme without prematurely persisting serverUrl
    const infoRes = await bridge.fetchServerInfo(`${base}/ACME/admin/?lang=zh-CN`)
    assert.equal(infoRes.ok, true)
    assert.equal(infoRes.legacy, false)
    assert.equal(infoRes.canonicalUrl, `${base}/acme`)
    assert.equal(infoRes.serverInfo?.initialized, false)
    assert.equal(infoRes.compatibility?.status, 'compatible')
    assert.equal((await bridge.getState()).serverUrl, '')

    // 3. Legacy v1 (confirmed via /api/v1/health) vs non-TBoat URL vs tenant_suspended vs tenant_not_found
    const legacyRes = await bridge.fetchServerInfo(`${base}/legacy`)
    assert.equal(legacyRes.ok, true)
    assert.equal(legacyRes.legacy, true)
    assert.equal(legacyRes.compatibility?.status, 'legacy_server')

    const nonTboat404 = await bridge.fetchServerInfo(`${base}/random-404`)
    assert.equal(nonTboat404.ok, false)
    assert.equal(nonTboat404.errorCode, 'not_tboat_server')

    const nonTboatHtml = await bridge.fetchServerInfo(`${base}/html-site`)
    assert.equal(nonTboatHtml.ok, false)
    assert.equal(nonTboatHtml.errorCode, 'not_tboat_server')

    const suspendedRes = await bridge.fetchServerInfo(`${base}/suspended`)
    assert.equal(suspendedRes.ok, false)
    assert.equal(suspendedRes.errorCode, 'tenant_suspended')

    const missingRes = await bridge.fetchServerInfo(`${base}/missing`)
    assert.equal(missingRes.ok, false)
    assert.equal(missingRes.errorCode, 'tenant_not_found')

    // 4. First-admin setup succeeds and activates enterprise space
    const setupRes = await bridge.setupFirstAdmin({
      serverUrl: `${base}/acme`,
      setupToken: 'setup_token_0123456789abcdef',
      companyName: 'Acme Corp',
      displayName: 'Bob Owner',
      email: 'owner@acme.com',
      password: 'password123'
    })
    assert.equal(setupRes.ok, true)
    assert.equal(setupRes.state.authenticated, true)
    assert.equal(spaceManager.isEnterpriseAvailable(), true)
    await bridge.logout()

    // 5. Register rejects whitespace-only displayName (no silent email prefix fallback)
    const badNameRes = await bridge.register({
      serverUrl: `${base}/acme`,
      email: 'alice@acme.com',
      password: 'password123',
      displayName: '   '
    })
    assert.equal(badNameRes.ok, false)
    assert.equal(badNameRes.errorCode, 'invalid_display_name')

    // 6. Register under approval_required handles 202 pending_approval without activating Enterprise space
    const regRes = await bridge.register({
      serverUrl: `${base}/acme`,
      email: 'alice@acme.com',
      password: 'password123',
      displayName: 'Alice Lin',
      joinNote: 'Platform Team'
    })
    assert.equal(regRes.ok, true)
    assert.equal(regRes.status, 'pending_approval')
    assert.equal(regRes.state.authenticated, false)
    assert.equal(regRes.state.pendingMembership?.status, 'pending')
    assert.equal(regRes.state.pendingMembership?.companyName, 'Acme Corp')
    assert.equal(regRes.state.pendingMembership?.displayName, 'Alice Lin')
    assert.equal(spaceManager.isEnterpriseAvailable(), false)
    assert.equal(spaceManager.getActiveKind(), 'personal')
    const regCall = receivedBodies.find((r) => r.url === '/acme/api/v1/auth/register')
    assert.equal(regCall?.body?.joinNote, 'Platform Team')

    // 7. Login while still pending returns 403 membership_pending cleanly
    const pendingLogin = await bridge.login({
      serverUrl: `${base}/acme`,
      email: 'alice@acme.com',
      password: 'password123'
    })
    assert.equal(pendingLogin.ok, false)
    assert.equal(pendingLogin.status, 'membership_pending')
    assert.equal(pendingLogin.state.authenticated, false)
    assert.equal(pendingLogin.state.pendingMembership?.status, 'pending')
    assert.equal(spaceManager.isEnterpriseAvailable(), false)

    // 8. Persisted pendingMembership survives bridge reload and can be cleared
    const reloadedBridge = new EnterpriseBridge(
      userData,
      {
        onAuthStateChange() {},
        onConnectorStatusChange() {},
        onSessionEvent() {}
      },
      new SpaceManager(userData)
    )
    const reloadedState = await reloadedBridge.getState()
    assert.equal(reloadedState.authenticated, false)
    assert.equal(reloadedState.pendingMembership?.status, 'pending')
    const cleared = await reloadedBridge.clearPendingMembership()
    assert.equal(cleared.pendingMembership, null)
    await reloadedBridge.shutdown()

    // 9. After admin approves, login succeeds and clears pendingMembership
    approved = true
    const approvedLogin = await bridge.login({
      serverUrl: `${base}/acme`,
      email: 'alice@acme.com',
      password: 'password123'
    })
    assert.equal(approvedLogin.ok, true)
    assert.equal(approvedLogin.status, 'active')
    assert.equal(approvedLogin.state.authenticated, true)
    assert.equal(approvedLogin.state.pendingMembership, null)
    assert.equal(spaceManager.isEnterpriseAvailable(), true)
    assert.equal(spaceManager.getActiveKind(), 'enterprise')
  } finally {
    try {
      await bridge.shutdown()
    } finally {
      try {
        server.closeAllConnections?.()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      } finally {
        await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      }
    }
  }
})

test('EnterpriseNotificationClient fires onSessionRevoked on 4403 close frame and deduplicates JSON + 4403', () => {
  const listenersBySocket: Array<Map<string, Array<(evt: unknown) => void>>> = []
  const revokedCalls: Array<{ teamId: string; reason?: string }> = []

  const client = new EnterpriseNotificationClient({
    onEvent() {},
    onSessionRevoked: (teamId, reason) => {
      revokedCalls.push({ teamId, reason })
    },
    webSocketFactory: () => {
      const map = new Map<string, Array<(evt: unknown) => void>>()
      listenersBySocket.push(map)
      const sock: NotificationWebSocketLike = {
        readyState: 1,
        send() {},
        close() {},
        addEventListener(type, fn) {
          const list = map.get(type) ?? []
          list.push(fn)
          map.set(type, list)
        }
      }
      return sock
    },
    fetchFn: (async () =>
      new Response(JSON.stringify({ notifications: [], unreadCount: 0, syncedAt: new Date().toISOString() }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })) as typeof fetch
  })

  // Case 1: Server closes with 4403 without sending JSON session_revoked frame first
  client.configure({ serverUrl: 'https://acme.tboat.app', token: 'tbs_1', teamId: 'team_acme' })
  for (const fn of listenersBySocket[0]!.get('close') ?? []) {
    fn({ code: 4403, reason: 'Session revoked' })
  }
  assert.equal(revokedCalls.length, 1)
  assert.deepEqual(revokedCalls[0], { teamId: 'team_acme', reason: 'Session revoked' })

  // Case 2: Server sends JSON session_revoked AND closes with 4403 -> fires only once
  client.configure({ serverUrl: 'https://acme.tboat.app', token: 'tbs_2', teamId: 'team_acme' })
  for (const fn of listenersBySocket[1]!.get('message') ?? []) {
    fn({ data: JSON.stringify({ type: 'session_revoked', teamId: 'team_acme', reason: 'Member disabled' }) })
  }
  for (const fn of listenersBySocket[1]!.get('close') ?? []) {
    fn({ code: 4403, reason: 'Session revoked' })
  }
  assert.equal(revokedCalls.length, 2)
  assert.deepEqual(revokedCalls[1], { teamId: 'team_acme', reason: 'Member disabled' })
  client.dispose()
})

test('EnterpriseBridge isolates local workspaces across Company A -> Company B and cleans up workspace AGENTS.md on live revocation', async () => {
  let companyARevoked = false
  const autoConnectPayloads: Array<{ company: string; workspaces: unknown[] }> = []

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null
    const host = req.headers.host || '127.0.0.1'

    if (req.url === '/compA/api/v1/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: { id: 'usr_a', email: 'alice@compa.com', displayName: 'Alice A', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
          teams: [{ id: 'team_a', name: 'Company A', slug: 'comp-a', role: 'member', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
          activeTeamId: 'team_a',
          token: 'tbs_compA_token'
        })
      )
      return
    }

    if (req.url === '/compB/api/v1/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: { id: 'usr_b', email: 'alice@compb.com', displayName: 'Alice B', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
          teams: [{ id: 'team_b', name: 'Company B', slug: 'comp-b', role: 'member', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
          activeTeamId: 'team_b',
          token: 'tbs_compB_token'
        })
      )
      return
    }

    if (req.url === '/compA/api/v1/auth/me') {
      if (companyARevoked) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'account_disabled', message: 'Account disabled by admin' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: { id: 'usr_a', email: 'alice@compa.com', displayName: 'Alice A', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
          teams: [{ id: 'team_a', name: 'Company A', slug: 'comp-a', role: 'member', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
          activeTeamId: 'team_a'
        })
      )
      return
    }

    if (req.url === '/compA/api/v1/projects' && req.method === 'GET') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized', message: 'Session revoked' }))
      return
    }

    if (req.url === '/compB/api/v1/teams/team_b/nodes/auto-connect' && req.method === 'POST') {
      autoConnectPayloads.push({
        company: 'B',
        workspaces: Array.isArray(body?.workspaces) ? body.workspaces : []
      })
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'skip_daemon_in_test' }))
      return
    }

    if (req.url === '/compB/api/v1/auth/register' && req.method === 'POST') {
      if (body?.inviteCode !== 'INV-DISABLED-OK') {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'registration_disabled', message: 'Registration closed' }))
        return
      }
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          status: 'active',
          user: { id: 'usr_invited', email: body.email, displayName: body.displayName, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
          teams: [{ id: 'team_b', name: 'Company B', slug: 'comp-b', role: 'member', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
          activeTeamId: 'team_b',
          token: 'tbs_invited_token'
        })
      )
      return
    }

    if (req.url === '/compA/api/v1/auth/logout' || req.url === '/compB/api/v1/auth/logout') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (req.url === '/compA/api/v1/server-info' || req.url === '/compB/api/v1/server-info') {
      const comp = req.url.startsWith('/compA') ? 'compA' : 'compB'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          canonicalUrl: `http://${host}/${comp}`,
          mode: 'single_company',
          initialized: true,
          companyName: comp === 'compA' ? 'Company A' : 'Company B',
          company: { id: comp === 'compA' ? 'team_a' : 'team_b', name: comp, companyCode: comp.toLowerCase() },
          serverVersion: '0.1.0',
          protocolVersion: CURRENT_PROTOCOL_VERSION,
          minClientVersion: '0.1.0',
          capabilities: ['server_info', 'single_company_bootstrap', 'member_approval', 'invite_links'],
          endpoints: {
            api: `http://${host}/${comp}/api/v1`,
            admin: `http://${host}/${comp}/admin/`,
            mcp: `http://${host}/${comp}/mcp`
          },
          registration: {
            policy: 'disabled',
            requireInviteCode: false,
            allowedEmailDomains: [],
            enforceEmailDomainForRegistration: false
          }
        })
      )
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const base = `http://127.0.0.1:${addr.port}`

  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-wavea-isolation-'))
  const repoA = path.join(userData, 'acme-secret-repo')
  await mkdir(repoA, { recursive: true })
  const agentsMdPath = path.join(repoA, 'AGENTS.md')
  await writeFile(
    agentsMdPath,
    `# Local Repo\n\n${AGENTS_MD_BEGIN_MARKER}\n- Secret Company A Skill\n${AGENTS_MD_END_MARKER}\n`,
    'utf8'
  )

  const spaceManager = new SpaceManager(userData)
  const bridge = new EnterpriseBridge(
    userData,
    {
      onAuthStateChange() {},
      onConnectorStatusChange() {},
      onSessionEvent() {}
    },
    spaceManager
  )

  try {
    // 1. Login to Company A and bind a local repo
    const loginA = await bridge.login({ serverUrl: `${base}/compA`, email: 'alice@compa.com', password: 'password123' })
    assert.equal(loginA.ok, true)
    await bridge.updateConnectorWorkspaces([{ path: repoA, name: 'acme-secret-repo' }])
    assert.equal((await bridge.getState()).workspaces.length, 1)

    // 2. Logout Company A, login Company B -> ZERO Company A workspaces leaked!
    await bridge.logout()
    assert.equal((await bridge.getState()).serverInfo, null)

    const loginB = await bridge.login({ serverUrl: `${base}/compB`, email: 'alice@compb.com', password: 'password123' })
    assert.equal(loginB.ok, true)
    assert.deepEqual((await bridge.getState()).workspaces, [])
    await bridge.autoConnectAndStartDaemon()
    const bPayload = autoConnectPayloads.find((p) => p.company === 'B')
    assert.ok(bPayload)
    assert.deepEqual(bPayload.workspaces, [])

    // 3. Switch back to Company A, then admin revokes/disables user -> REST 401 triggers /auth/me recheck -> live revocation!
    await bridge.logout()
    await bridge.login({ serverUrl: `${base}/compA`, email: 'alice@compa.com', password: 'password123' })
    assert.equal((await bridge.getState()).workspaces.length, 1)

    companyARevoked = true
    const reqRes = await bridge.request({ method: 'GET', path: '/api/v1/projects' })
    assert.equal(reqRes.status, 401)
    // Poll until single-flight verifySessionStillActive + handleSessionRevoked completes
    const deadline = Date.now() + 2000
    while ((await bridge.getState()).authenticated && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }

    const afterRevoke = await bridge.getState()
    assert.equal(afterRevoke.authenticated, false)
    assert.equal(afterRevoke.activeTeamId, null)
    assert.equal(afterRevoke.pendingMembership?.status, 'disabled')
    assert.equal(spaceManager.isEnterpriseAvailable(), false)
    assert.equal(spaceManager.getActiveKind(), 'personal')

    // Managed AGENTS.md block from Company A must have been cleaned up on revocation
    const cleanedAgentsMd = await readFile(agentsMdPath, 'utf8')
    assert.equal(cleanedAgentsMd.includes('Secret Company A Skill'), false)
    assert.equal(cleanedAgentsMd.includes('# Local Repo'), true)

    // 4. Invite-code registration still succeeds when registration.policy === 'disabled' and invite_links capability is present
    const compBInfo = await bridge.fetchServerInfo(`${base}/compB`)
    assert.equal(compBInfo.ok, true)
    assert.equal(compBInfo.serverInfo?.registration.policy, 'disabled')
    assert.equal(serverHasCapability(compBInfo.serverInfo, 'invite_links'), true)

    const invitedReg = await bridge.register({
      serverUrl: `${base}/compB`,
      email: 'invited@compb.com',
      password: 'password123',
      displayName: 'Invited User',
      inviteCode: 'INV-DISABLED-OK'
    })
    assert.equal(invitedReg.ok, true)
    assert.equal(invitedReg.status, 'active')
    assert.equal(invitedReg.state.authenticated, true)
  } finally {
    try {
      await bridge.shutdown()
    } finally {
      try {
        server.closeAllConnections?.()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      } finally {
        await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      }
    }
  }
})
