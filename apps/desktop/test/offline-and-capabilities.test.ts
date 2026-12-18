import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import http from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { AGENTS_MD_BEGIN_MARKER, AGENTS_MD_END_MARKER } from '@tboat/connector'
import {
  CURRENT_PROTOCOL_VERSION,
  TBOAT_FEATURES,
  type FeatureRequirement,
  type ServerInfoResponse
} from '@tboat/protocol'
import { LocalAgentEngine } from '../src/main/agents/engine.js'
import type { AgentAdapter, AgentSendTurnParams } from '../src/main/agents/types.js'
import {
  EnterpriseBridge,
  isServerOutageStatus
} from '../src/main/enterprise/bridge.js'
import {
  EnterpriseNotificationClient,
  type NotificationWebSocketLike
} from '../src/main/enterprise/notifications.js'
import { DEFAULT_APP_SETTINGS, SettingsStore } from '../src/main/settings/store.js'
import { SpaceManager } from '../src/main/spaces/manager.js'
import { DesktopUpdateChecker } from '../src/main/updates.js'
import { resolveFeatureAccess } from '../src/renderer/hooks/useFeatureAccess.js'
import type {
  AgentCapabilitiesSnapshot,
  AgentModelCatalog,
  TboatAuthState
} from '../src/shared/types.js'

function createMockCodexAdapter(capturedTurns: AgentSendTurnParams[]): AgentAdapter {
  return {
    kind: 'codex',
    async getModelCatalog(): Promise<AgentModelCatalog> {
      return {
        agentType: 'codex',
        models: [],
        defaultModelId: null,
        fetchedAt: new Date().toISOString()
      }
    },
    async getCapabilities(): Promise<AgentCapabilitiesSnapshot> {
      return {
        agentType: 'codex',
        commands: [],
        skills: [],
        plugins: [],
        apps: [],
        mcpServers: [],
        fetchedAt: new Date().toISOString()
      }
    },
    async sendTurn(params: AgentSendTurnParams): Promise<void> {
      capturedTurns.push(params)
      params.callbacks.onExternalThreadId(`thread-${params.sessionId}`)
      params.callbacks.onEvent({
        type: 'turn_started',
        sessionId: params.sessionId,
        turnId: `turn-${capturedTurns.length}`,
        messageId: params.messageId
      })
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: `blk-${capturedTurns.length}`,
        delta: 'Local response OK'
      })
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        turnId: `turn-${capturedTurns.length}`,
        messageId: params.messageId,
        durationMs: 5
      })
    },
    async abortTurn(): Promise<void> {},
    async respondApproval() {
      return { ok: true }
    },
    async respondAskQuestion() {
      return { ok: true }
    },
    async closeSession(): Promise<void> {},
    async disposeAll(): Promise<void> {}
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.fail(`Condition was not satisfied within ${timeoutMs}ms`)
}

function makeServerInfo(
  serverVersion: string,
  capabilities: string[],
  baseUrl = 'https://tboat.acme.com'
): ServerInfoResponse {
  return {
    canonicalUrl: baseUrl,
    mode: 'single_company',
    initialized: true,
    companyName: 'Acme Corp',
    company: { id: 'team_acme', name: 'Acme Corp', companyCode: 'acme' },
    serverVersion,
    protocolVersion: CURRENT_PROTOCOL_VERSION,
    minClientVersion: '0.1.0',
    capabilities,
    endpoints: {
      api: `${baseUrl}/api/v1`,
      admin: `${baseUrl}/admin/`,
      mcp: `${baseUrl}/mcp`
    },
    registration: {
      policy: 'approval_required',
      requireInviteCode: false,
      allowedEmailDomains: [],
      enforceEmailDomainForRegistration: false
    }
  }
}

test('Server outage (503 / timeout / ECONNREFUSED) transitions to offline, preserves token & AGENTS.md, omits enterprise MCP in agent turns, and recovers cleanly', async () => {
  assert.equal(isServerOutageStatus(0), true)
  assert.equal(isServerOutageStatus(502), true)
  assert.equal(isServerOutageStatus(503), true)
  assert.equal(isServerOutageStatus(504), true)
  assert.equal(isServerOutageStatus(522), true)
  assert.equal(isServerOutageStatus(401), false)
  assert.equal(isServerOutageStatus(403), false)

  let serverMode: 'online' | '503' | 'hang' = 'online'
  const cachedSkillContent = '---\nname: Cached Company Skill\ndescription: Acme offline cached rule\n---\n\n# Cached Company Skill\nFollow Acme coding conventions.\n'
  const cachedSkillHash = createHash('sha256').update(cachedSkillContent, 'utf8').digest('hex')
  const skillUpdatedAt = new Date().toISOString()

  const server = http.createServer(async (req, res) => {
    const host = req.headers.host || '127.0.0.1'
    if (serverMode === 'hang') {
      // Simulate blackhole / TCP stall to test bounded request timeout
      return
    }
    if (serverMode === '503') {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'service_unavailable', message: 'Upstream maintenance' }))
      return
    }

    if (req.url === '/acme/api/v1/server-info') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          makeServerInfo(
            '1.2.0',
            [
              'server_info',
              'single_company_bootstrap',
              'member_approval',
              'invite_links',
              'skill_bundles',
              'requirement_board',
              'team_memory',
              'notifications_ws'
            ],
            `http://${host}/acme`
          )
        )
      )
      return
    }

    if (req.url === '/acme/api/v1/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: {
            id: 'usr_alice',
            email: 'alice@acme.com',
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
          token: 'tbs_alice_persistent_token'
        })
      )
      return
    }

    if (req.url === '/acme/api/v1/auth/me') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: {
            id: 'usr_alice',
            email: 'alice@acme.com',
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
          activeTeamId: 'team_acme'
        })
      )
      return
    }

    if (req.url === '/acme/api/v1/teams/team_acme/nodes/auto-connect' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          node: { id: 'node_1', name: 'alice-laptop', workspaces: [] },
          nodeToken: 'tbn_node_token_123456',
          mcpGatewayUrl: `http://${host}/acme/mcp`,
          teamId: 'team_acme'
        })
      )
      return
    }

    if (req.url === '/acme/api/v1/connector/heartbeat') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          serverTime: new Date().toISOString(),
          nodeStatus: 'online'
        })
      )
      return
    }

    if (req.url?.startsWith('/acme/api/v1/connector/skills/manifest')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          teamId: 'team_acme',
          generatedAt: skillUpdatedAt,
          manifestHash: cachedSkillHash,
          skills: [
            {
              skillId: 'sk_cached',
              slug: 'cached-company-skill',
              name: 'Cached Company Skill',
              description: 'Acme offline cached rule',
              scope: 'team',
              enforcementMode: 'mandatory',
              targetAgents: ['codex'],
              status: 'active',
              version: 1,
              contentHash: cachedSkillHash,
              updatedAt: skillUpdatedAt
            }
          ]
        })
      )
      return
    }

    if (req.url?.startsWith('/acme/api/v1/connector/skills/sk_cached/content')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          skillId: 'sk_cached',
          slug: 'cached-company-skill',
          name: 'Cached Company Skill',
          description: 'Acme offline cached rule',
          scope: 'team',
          enforcementMode: 'mandatory',
          targetAgents: ['codex'],
          status: 'active',
          version: 1,
          content: cachedSkillContent,
          contentHash: cachedSkillHash,
          updatedAt: skillUpdatedAt
        })
      )
      return
    }

    if (req.url?.startsWith('/acme/api/v1/connector/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, skills: [], keys: [], jobs: [] }))
      return
    }

    if (req.url === '/acme/api/v1/projects') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ projects: [] }))
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const base = `http://127.0.0.1:${addr.port}`

  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-offline-resilience-'))
  const workspaceDir = path.join(userData, 'acme-app')
  await mkdir(workspaceDir, { recursive: true })
  const agentsMdPath = path.join(workspaceDir, 'AGENTS.md')
  await writeFile(
    agentsMdPath,
    `# Acme App\n\n${AGENTS_MD_BEGIN_MARKER}\n- Cached Company Skill\n${AGENTS_MD_END_MARKER}\n`,
    'utf8'
  )

  const spaceManager = new SpaceManager(userData)
  const observedStates: TboatAuthState[] = []
  const bridge = new EnterpriseBridge(
    userData,
    {
      onAuthStateChange: (st) => observedStates.push(st),
      onConnectorStatusChange: () => undefined,
      onSessionEvent: () => undefined
    },
    spaceManager,
    {
      reconnectBackoffMs: [120, 200, 300],
      requestTimeoutMs: 1_000
    }
  )

  const capturedTurns: AgentSendTurnParams[] = []
  const engine = new LocalAgentEngine({
    userDataPath: userData,
    spaceManager,
    getProject: () => null,
    getSettings: () => DEFAULT_APP_SETTINGS,
    getMcpEnv: () => bridge.getMcpEnvSync(),
    getSyncedSkillsSummary: () => bridge.getSyncedSkillsSummary(),
    getMainWindow: () => null,
    emitEvent: () => undefined
  })
  engine.registerAdapter(createMockCodexAdapter(capturedTurns))

  try {
    // 1. Online login + workspace bind + serverInfo cached + enterprise MCP attached
    const loginRes = await bridge.login({
      serverUrl: `${base}/acme`,
      email: 'alice@acme.com',
      password: 'password123'
    })
    assert.equal(loginRes.ok, true)
    assert.equal(loginRes.state.connectionState, 'online')
    await bridge.updateConnectorWorkspaces([{ path: workspaceDir, name: 'acme-app' }])
    await waitFor(
      async () =>
        Boolean(bridge.getAuthStateSnapshot().serverInfo && bridge.getMcpEnvSync()) &&
        (await readFile(agentsMdPath, 'utf8')).includes('Cached Company Skill'),
      5_000
    )

    const onlineState = await bridge.getState()
    assert.equal(onlineState.connectionState, 'online')
    assert.equal(onlineState.features?.requirement_board.enabled, true)
    assert.equal(onlineState.features?.local_agent_workbench.enabled, true)

    await engine.init()
    const session = await engine.createSession({
      title: 'Offline Resilience Session',
      agentType: 'codex',
      workspacePath: workspaceDir
    })

    // Turn 1 while online -> enterprise MCP IS attached
    const turn1 = await engine.sendMessage(session.id, { text: 'Online turn' })
    assert.equal(turn1.ok, true, turn1.error)
    await waitFor(() => capturedTurns.length === 1)
    assert.ok(capturedTurns[0]!.mcpEnv, 'Online enterprise turn must include enterprise MCP env')
    assert.equal(capturedTurns[0]!.mcpEnv?.TBOAT_MCP_URL, `${base}/acme/mcp`)

    // 2. Server goes down (503) -> transitions to offline without logging out or deleting files!
    serverMode = '503'
    const failedReq = await bridge.request({ method: 'GET', path: '/api/v1/projects' })
    assert.equal(failedReq.ok, false)
    assert.equal(failedReq.status, 503)

    const offlineState = await bridge.getState()
    assert.equal(offlineState.authenticated, true, 'Outage MUST NEVER log the employee out')
    assert.equal(offlineState.connectionState, 'offline')
    assert.equal(offlineState.serverInfo?.companyName, 'Acme Corp', 'Cached serverInfo must remain available offline')
    assert.equal(spaceManager.isEnterpriseAvailable(), true)
    assert.equal(bridge.getMcpEnvSync(), null, 'Enterprise MCP env MUST be omitted while offline')
    assert.equal(offlineState.features?.local_agent_workbench.enabled, true)
    assert.equal(offlineState.features?.local_chat_and_files.enabled, true)
    assert.equal(offlineState.features?.requirement_board.enabled, false)
    assert.equal(offlineState.features?.requirement_board.reason, 'offline_degraded')
    assert.equal(offlineState.features?.enterprise_mcp_gateway.enabled, false)
    assert.equal(offlineState.features?.enterprise_mcp_gateway.reason, 'offline_degraded')

    // Saved config on disk still keeps token & cachedServerInfo, and workspace AGENTS.md is untouched
    const rawConfig = JSON.parse(await readFile(path.join(userData, 'tboat-enterprise.json'), 'utf8')) as {
      token: string | null
      cachedServerInfo?: ServerInfoResponse | null
    }
    assert.equal(rawConfig.token, 'tbs_alice_persistent_token')
    assert.equal(rawConfig.cachedServerInfo?.companyName, 'Acme Corp')
    const agentsMdOffline = await readFile(agentsMdPath, 'utf8')
    assert.equal(agentsMdOffline.includes('Cached Company Skill'), true)

    // Turn 2 while offline -> local agent runs cleanly with mcpEnv === null (no dead remote MCP!)
    const turn2 = await engine.sendMessage(session.id, { text: 'Work while offline' })
    assert.equal(turn2.ok, true, turn2.error)
    await waitFor(() => capturedTurns.length === 2)
    assert.equal(
      capturedTurns[1]!.mcpEnv,
      null,
      'Offline turn MUST omit remote enterprise MCP so local agent never hangs'
    )

    // 3. Cold restart while server is hanging (timeout) -> still boots into offline mode with cached identity
    serverMode = 'hang'
    const offlineRestartSpace = new SpaceManager(userData)
    const offlineRestartBridge = new EnterpriseBridge(
      userData,
      {
        onAuthStateChange: () => undefined,
        onConnectorStatusChange: () => undefined,
        onSessionEvent: () => undefined
      },
      offlineRestartSpace,
      {
        reconnectBackoffMs: [5_000],
        requestTimeoutMs: 250
      }
    )
    try {
      const startedAt = Date.now()
      const restartedState = await offlineRestartBridge.getState()
      assert.ok(Date.now() - startedAt < 3_000, 'Offline startup must be bounded by short timeout')
      assert.equal(restartedState.authenticated, true)
      assert.equal(restartedState.connectionState, 'offline')
      assert.equal(restartedState.user?.email, 'alice@acme.com')
      assert.equal(restartedState.serverInfo?.companyName, 'Acme Corp')
      assert.equal(offlineRestartBridge.getMcpEnvSync(), null)
    } finally {
      await offlineRestartBridge.shutdown()
    }

    // 4. Server recovers -> background exponential backoff auto-reconnect restores online state + re-attaches MCP!
    serverMode = 'online'
    await waitFor(
      () =>
        bridge.getAuthStateSnapshot().connectionState === 'online' &&
        bridge.getMcpEnvSync() !== null,
      5_000
    )
    const recoveredState = await bridge.getState()
    assert.equal(recoveredState.authenticated, true)
    assert.equal(recoveredState.connectionState, 'online')
    assert.equal(recoveredState.features?.requirement_board.enabled, true)

    // Turn 3 after auto-recovery -> enterprise MCP is automatically re-attached!
    const turn3 = await engine.sendMessage(session.id, { text: 'Online again' })
    assert.equal(turn3.ok, true, turn3.error)
    await waitFor(() => capturedTurns.length === 3)
    assert.ok(capturedTurns[2]!.mcpEnv, 'Recovered enterprise turn must re-attach enterprise MCP')

    // 4b. Explicit manual retryConnection() also recovers cleanly from 503 outage
    serverMode = '503'
    await bridge.request({ method: 'GET', path: '/api/v1/projects' })
    assert.equal((await bridge.getState()).connectionState, 'offline')
    serverMode = 'online'
    const manualRecovered = await bridge.retryConnection()
    assert.equal(manualRecovered.connectionState, 'online')

    // 5. Complete server shutdown (ECONNREFUSED) -> transitions to offline and STILL preserves credentials & AGENTS.md
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))

    const refusedReq = await bridge.request({ method: 'GET', path: '/api/v1/projects' })
    assert.equal(refusedReq.ok, false)
    assert.equal(refusedReq.status, 0)
    const afterRefused = await bridge.getState()
    assert.equal(afterRefused.authenticated, true)
    assert.equal(afterRefused.connectionState, 'offline')
    assert.equal(bridge.getMcpEnvSync(), null)
    assert.equal((await readFile(agentsMdPath, 'utf8')).includes('Cached Company Skill'), true)
  } finally {
    await engine.disposeAll().catch(() => undefined)
    await bridge.shutdown().catch(() => undefined)
    try {
      server.closeAllConnections?.()
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    } finally {
      await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }
})

test('Genuine auth revocation (401 / 403 account_disabled / WS 4403) STILL transitions to auth_revoked and cleans up workspace', async () => {
  let revoked = false
  const server = http.createServer((req, res) => {
    const host = req.headers.host || '127.0.0.1'
    if (req.url === '/acme/api/v1/server-info') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          makeServerInfo('1.2.0', ['server_info', 'single_company_bootstrap', 'member_approval'], `http://${host}/acme`)
        )
      )
      return
    }
    if (req.url === '/acme/api/v1/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: {
            id: 'usr_bob',
            email: 'bob@acme.com',
            displayName: 'Bob Dev',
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
          token: 'tbs_bob_token'
        })
      )
      return
    }
    if (req.url === '/acme/api/v1/auth/me') {
      if (revoked) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'account_disabled', message: 'Account disabled by admin' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: {
            id: 'usr_bob',
            email: 'bob@acme.com',
            displayName: 'Bob Dev',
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
          activeTeamId: 'team_acme'
        })
      )
      return
    }
    if (req.url === '/acme/api/v1/projects') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized', message: 'Token revoked' }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const base = `http://127.0.0.1:${addr.port}`

  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-revoke-check-'))
  const repoDir = path.join(userData, 'repo')
  await mkdir(repoDir, { recursive: true })
  const agentsMdPath = path.join(repoDir, 'AGENTS.md')
  await writeFile(
    agentsMdPath,
    `# Repo\n\n${AGENTS_MD_BEGIN_MARKER}\n- Secret Team Rule\n${AGENTS_MD_END_MARKER}\n`,
    'utf8'
  )

  const spaceManager = new SpaceManager(userData)
  const bridge = new EnterpriseBridge(
    userData,
    {
      onAuthStateChange: () => undefined,
      onConnectorStatusChange: () => undefined,
      onSessionEvent: () => undefined
    },
    spaceManager,
    { requestTimeoutMs: 500 }
  )

  try {
    const login = await bridge.login({
      serverUrl: `${base}/acme`,
      email: 'bob@acme.com',
      password: 'password123'
    })
    assert.equal(login.ok, true)
    await bridge.updateConnectorWorkspaces([{ path: repoDir, name: 'repo' }])

    // Revoke account -> 401 triggers /auth/me -> 403 account_disabled -> auth_revoked + cleanup
    revoked = true
    const reqRes = await bridge.request({ method: 'GET', path: '/api/v1/projects' })
    assert.equal(reqRes.status, 401)
    await waitFor(async () => !(await bridge.getState()).authenticated)

    const revokedState = await bridge.getState()
    assert.equal(revokedState.authenticated, false)
    assert.equal(revokedState.connectionState, 'auth_revoked')
    assert.equal(revokedState.pendingMembership?.status, 'disabled')
    assert.equal(spaceManager.isEnterpriseAvailable(), false)

    const cleaned = await readFile(agentsMdPath, 'utf8')
    assert.equal(cleaned.includes('Secret Team Rule'), false)
    assert.equal(cleaned.includes('# Repo'), true)

    // Verify WS close code 4403 continues to dispatch onSessionRevoked immediately
    const listeners = new Map<string, Array<(evt: unknown) => void>>()
    const wsRevocations: Array<{ teamId: string; reason?: string }> = []
    const notifClient = new EnterpriseNotificationClient({
      onEvent: () => undefined,
      onSessionRevoked: (teamId, reason) => wsRevocations.push({ teamId, reason }),
      webSocketFactory: () => {
        const sock: NotificationWebSocketLike = {
          readyState: 1,
          send() {},
          close() {},
          addEventListener(type, fn) {
            const list = listeners.get(type) ?? []
            list.push(fn)
            listeners.set(type, list)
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
    notifClient.configure({ serverUrl: `${base}/acme`, token: 'tbs_ws', teamId: 'team_acme' })
    for (const fn of listeners.get('close') ?? []) {
      fn({ code: 4403, reason: 'Session revoked' })
    }
    assert.equal(wsRevocations.length, 1)
    assert.equal(wsRevocations[0]?.teamId, 'team_acme')
    notifClient.dispose()
  } finally {
    await bridge.shutdown().catch(() => undefined)
    try {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    } finally {
      await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }
})

test('Capability gating across simulated v1.1 / v1.2 / v1.3 servers enables pure-client A everywhere and gates B/C on cap_b', () => {
  const featureA: FeatureRequirement = {
    id: 'feature_a_pure_frontend',
    requiredCapabilities: [],
    availableOffline: true
  }
  const featureB: FeatureRequirement = {
    id: 'feature_b_v12_backend',
    requiredCapabilities: ['cap_b'],
    availableOffline: false,
    minServerVersionHint: '1.2.0'
  }
  const featureC: FeatureRequirement = {
    id: 'feature_c_v13_uses_v12_cap',
    requiredCapabilities: ['cap_b'],
    availableOffline: false,
    minServerVersionHint: '1.2.0'
  }

  const baseAuth = (serverInfo: ServerInfoResponse | null, connectionState: TboatAuthState['connectionState']): TboatAuthState => ({
    authenticated: connectionState === 'online' || connectionState === 'offline',
    connectionState,
    serverUrl: 'https://tboat.acme.com',
    serverInfo,
    user: { id: 'u1', email: 'a@acme.com', displayName: 'Alice' },
    teams: [],
    activeTeamId: 'team_acme',
    activeRole: 'member',
    machineId: 'm1',
    workspaces: []
  })

  // Server v1.1: lacks cap_b and requirement_board -> only pure-frontend A works
  const authV11 = baseAuth(makeServerInfo('1.1.0', ['server_info']), 'online')
  assert.equal(resolveFeatureAccess(featureA, { authState: authV11 }).enabled, true)
  assert.equal(resolveFeatureAccess(TBOAT_FEATURES.local_agent_workbench.id, { authState: authV11 }).enabled, true)
  const bOn11 = resolveFeatureAccess(featureB, { authState: authV11 })
  assert.equal(bOn11.enabled, false)
  assert.equal(bOn11.reason, 'missing_server_capability')
  assert.deepEqual(bOn11.missingCapabilities, ['cap_b'])
  assert.equal(bOn11.minServerVersionHint, '1.2.0')
  const cOn11 = resolveFeatureAccess(featureC, { authState: authV11 })
  assert.equal(cOn11.enabled, false)
  assert.equal(cOn11.reason, 'missing_server_capability')
  assert.equal(resolveFeatureAccess('requirement_board', { authState: authV11 }).reason, 'missing_server_capability')

  // Server v1.2: advertises cap_b + requirement_board -> enables A, B, and C!
  const authV12 = baseAuth(makeServerInfo('1.2.0', ['server_info', 'cap_b', 'requirement_board']), 'online')
  assert.equal(resolveFeatureAccess(featureA, { authState: authV12 }).enabled, true)
  assert.equal(resolveFeatureAccess(featureB, { authState: authV12 }).enabled, true)
  assert.equal(resolveFeatureAccess(featureC, { authState: authV12 }).enabled, true)
  assert.equal(resolveFeatureAccess('requirement_board', { authState: authV12 }).enabled, true)

  // Server v1.3: advertises cap_b + cap_c + requirement_board -> enables A, B, and C!
  const authV13 = baseAuth(makeServerInfo('1.3.0', ['server_info', 'cap_b', 'cap_c', 'requirement_board']), 'online')
  assert.equal(resolveFeatureAccess(featureA, { authState: authV13 }).enabled, true)
  assert.equal(resolveFeatureAccess(featureB, { authState: authV13 }).enabled, true)
  assert.equal(resolveFeatureAccess(featureC, { authState: authV13 }).enabled, true)

  // Offline degradation on v1.3 server: pure-client A stays enabled, server-backed B/C degrade gracefully
  const authOffline = baseAuth(authV13.serverInfo ?? null, 'offline')
  assert.equal(resolveFeatureAccess(featureA, { authState: authOffline }).enabled, true)
  assert.equal(resolveFeatureAccess(featureB, { authState: authOffline }).reason, 'offline_degraded')
  assert.equal(resolveFeatureAccess(featureC, { authState: authOffline }).reason, 'offline_degraded')
})

test('DesktopUpdateChecker respects opt-out toggle, fails silently offline, sends zero PII, and detects newer semver', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-updates-test-'))
  try {
    const settingsStore = new SettingsStore(userData)
    await settingsStore.init()
    assert.equal(settingsStore.getSync().updateCheckEnabled, true)

    const requests: Array<{ url: string; method: string; headers: Record<string, string> }> = []
    let mode: 'offline' | 'newer' | 'same' = 'newer'

    const mockFetch: typeof fetch = async (input, init) => {
      const headersRecord: Record<string, string> = {}
      const rawHeaders = init?.headers
      if (rawHeaders instanceof Headers) {
        rawHeaders.forEach((v, k) => {
          headersRecord[k.toLowerCase()] = v
        })
      } else if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
        for (const [k, v] of Object.entries(rawHeaders)) {
          headersRecord[k.toLowerCase()] = String(v)
        }
      }
      requests.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: headersRecord
      })

      if (mode === 'offline') {
        throw new TypeError('fetch failed: ECONNREFUSED')
      }

      const latestVersion = mode === 'newer' ? '1.3.0' : '0.1.0'
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          publishedAt: '2026-12-18T00:00:00Z',
          futureUnknownField: { preserved: true },
          desktop: {
            latestVersion,
            minSupportedVersion: '0.1.0',
            releaseNotesUrl: 'https://updates.tboat.app/releases/v1.3.0',
            securityAdvisory: mode === 'newer',
            downloads: {
              'darwin-arm64': 'https://updates.tboat.app/downloads/TBoat-1.3.0-arm64.dmg',
              default: 'https://updates.tboat.app/downloads/TBoat-1.3.0.dmg'
            }
          },
          server: {
            latestVersion: '1.3.0',
            protocolVersion: 2
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    const checker = new DesktopUpdateChecker({
      currentVersion: '0.1.0',
      settingsStore,
      fetchImpl: mockFetch,
      timeoutMs: 500,
      platformKey: 'darwin-arm64',
      envManifestUrl: 'https://updates.example.test/manifest.json',
      isTestEnv: true
    })

    // 1. Disabled via persisted setting -> ZERO network requests!
    await checker.setUpdateSettings({ updateCheckEnabled: false })
    assert.equal(settingsStore.getSync().updateCheckEnabled, false)
    const disabledStatus = await checker.checkForUpdates({ force: true })
    assert.equal(disabledStatus.status, 'disabled')
    assert.equal(disabledStatus.enabled, false)
    assert.equal(disabledStatus.updateAvailable, false)
    assert.equal(requests.length, 0, 'Disabled update checker must make ZERO network requests')

    // 2. Re-enable & check while offline -> fails silently without throwing
    await checker.setUpdateSettings({ updateCheckEnabled: true })
    mode = 'offline'
    const offlineStatus = await checker.checkForUpdates({ force: true })
    assert.equal(offlineStatus.status, 'offline')
    assert.equal(offlineStatus.enabled, true)
    assert.equal(offlineStatus.updateAvailable, false)
    assert.equal(requests.length, 1)

    // 3. Mocked manifest returns newer version -> detects update cleanly & sends ZERO PII/telemetry headers
    mode = 'newer'
    const newerStatus = await checker.checkForUpdates({ force: true })
    assert.equal(newerStatus.status, 'ok')
    assert.equal(newerStatus.updateAvailable, true)
    assert.equal(newerStatus.currentVersion, '0.1.0')
    assert.equal(newerStatus.latestVersion, '1.3.0')
    assert.equal(newerStatus.securityAdvisory, true)
    assert.equal(newerStatus.releaseNotesUrl, 'https://updates.tboat.app/releases/v1.3.0')
    assert.equal(newerStatus.downloadUrl, 'https://updates.tboat.app/downloads/TBoat-1.3.0-arm64.dmg')

    const lastReq = requests[requests.length - 1]!
    assert.equal(lastReq.method, 'GET')
    assert.equal(lastReq.url, 'https://updates.example.test/manifest.json')
    assert.deepEqual(
      Object.keys(lastReq.headers),
      ['accept'],
      'Static update fetch must send ONLY Accept header (zero telemetry/PII/auth)'
    )
    assert.equal(lastReq.headers.accept, 'application/json')

    // 4. Same version -> updateAvailable === false
    mode = 'same'
    const sameStatus = await checker.checkForUpdates({ force: true })
    assert.equal(sameStatus.status, 'ok')
    assert.equal(sameStatus.updateAvailable, false)
    assert.equal(sameStatus.securityAdvisory, false)

    checker.dispose()
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('autoConnectAndStartDaemon never clobbers offline state back to online when initial daemon heartbeat fails with 503', async () => {
  const server = http.createServer((req, res) => {
    const host = req.headers.host || '127.0.0.1'
    if (req.url === '/acme/api/v1/server-info') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          makeServerInfo('1.2.0', ['server_info', 'single_company_bootstrap', 'requirement_board'], `http://${host}/acme`)
        )
      )
      return
    }
    if (req.url === '/acme/api/v1/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: {
            id: 'usr_race',
            email: 'race@acme.com',
            displayName: 'Race Tester',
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
          token: 'tbs_race_token'
        })
      )
      return
    }
    if (req.url === '/acme/api/v1/teams/team_acme/nodes/auto-connect' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          node: { id: 'node_race', name: 'race-laptop', workspaces: [] },
          nodeToken: 'tbn_race_node_token',
          mcpGatewayUrl: `http://${host}/acme/mcp`,
          teamId: 'team_acme'
        })
      )
      return
    }
    if (req.url?.startsWith('/acme/api/v1/connector/')) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'service_unavailable', message: 'Backend restarting' }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const base = `http://127.0.0.1:${addr.port}`

  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-daemon-start-503-'))
  const spaceManager = new SpaceManager(userData)
  const bridge = new EnterpriseBridge(
    userData,
    {
      onAuthStateChange: () => undefined,
      onConnectorStatusChange: () => undefined,
      onSessionEvent: () => undefined
    },
    spaceManager,
    {
      reconnectBackoffMs: [5_000],
      requestTimeoutMs: 500
    }
  )

  try {
    const login = await bridge.login({
      serverUrl: `${base}/acme`,
      email: 'race@acme.com',
      password: 'password123'
    })
    assert.equal(login.ok, true)

    const connSnap = await bridge.autoConnectAndStartDaemon()
    assert.equal(connSnap.connected, false)
    assert.equal(connSnap.mcpGatewayUrl, null)

    const state = await bridge.getState()
    assert.equal(state.authenticated, true)
    assert.equal(state.connectionState, 'offline')
    assert.equal(bridge.getMcpEnvSync(), null)
  } finally {
    await bridge.shutdown().catch(() => undefined)
    try {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    } finally {
      await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }
})
