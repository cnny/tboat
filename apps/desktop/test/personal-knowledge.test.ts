import assert from 'node:assert/strict'
import http from 'node:http'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ENTERPRISE_KNOWLEDGE_GUIDANCE, PERSONAL_KNOWLEDGE_GUIDANCE } from '@tboat/connector'
import { isPersonalMemoryId, MemoryCategorySchema } from '@tboat/protocol'
import { syncAgyEagerMcpConfig } from '../src/main/agents/agy-adapter.js'
import { CodexAppServerAdapter } from '../src/main/agents/codex-adapter.js'
import { manageExtensions } from '../src/main/agents/native-extensions.js'
import { LocalAgentEngine } from '../src/main/agents/engine.js'
import type { AgentAdapter, AgentSendTurnParams } from '../src/main/agents/types.js'
import { EnterpriseBridge, scanChildGitReposSync } from '../src/main/enterprise/bridge.js'
import { EnterpriseNotificationClient, type NotificationWebSocketLike } from '../src/main/enterprise/notifications.js'
import { KnowledgeDirectory } from '../src/main/enterprise/knowledge-directory.js'
import { WorkSessionTokenCache } from '../src/main/enterprise/work-session-cache.js'
import { parseExtractedKnowledgeFromToolOutput } from '../src/shared/knowledge-extraction.js'
import {
  LocalKnowledgeMcpRouter,
  MIN_LOCAL_MEMORY_SCORE,
  resolveScopedEnterpriseProxyEnv,
  sanitizeArgsForServerProxy,
  scoreLocalMemoryMatch
} from '../src/main/knowledge/local-mcp-router.js'
import { PersonalKnowledgeStore } from '../src/main/personal/store.js'
import { WorkbenchMcpServer } from '../src/main/requirements/workbench-mcp-server.js'
import { DEFAULT_APP_SETTINGS } from '../src/main/settings/store.js'
import { PERSONAL_SPACE_KEY, SpaceManager } from '../src/main/spaces/manager.js'
import type {
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentModelCatalog,
  LocalSession,
  TboatMemoryIndexEntry
} from '../src/shared/types.js'

async function exists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function createCatalog(kind: AgentKind): AgentModelCatalog {
  return { agentType: kind, models: [], defaultModelId: null, fetchedAt: new Date().toISOString() }
}

function createCapabilities(kind: AgentKind): AgentCapabilitiesSnapshot {
  return {
    agentType: kind,
    modes: [],
    commands: [],
    skills: [],
    mcpServers: [],
    fetchedAt: new Date().toISOString()
  }
}

test('PersonalKnowledgeStore persists strictly locally, supports short pxxxxxx IDs + revision rollback, caps <personal_preferences> at 500 chars, and mirrors skills without .tboat-managed.json', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-personal-store-'))
  const codexHomeDir = path.join(tmpDir, 'codex-home')
  const agyGeminiDir = path.join(tmpDir, 'agy-gemini')
  let agyIdle = false
  const deferredSpaces: string[] = []
  const changedSpaces: string[] = []

  const store = new PersonalKnowledgeStore({
    userDataPath: tmpDir,
    getMirrorTargets: () => [
      { spaceKey: 'enterprise/team-1/u1', codexHomeDir, agyGeminiDir }
    ],
    canFlushAgySkills: () => agyIdle,
    onSkillsChanged: (spaceKey) => changedSpaces.push(spaceKey),
    onDeferredAgyMirror: (spaceKey) => deferredSpaces.push(spaceKey)
  })

  try {
    // 1. Personal memory CRUD, short pxxxxxx ID format & rollback
    const m1 = await store.addMemory({
      title: 'Output Format',
      content: 'Always answer in concise Chinese bullet points.',
      tags: ['style', 'chinese']
    })
    assert.match(m1.id, /^p[0-9a-z]{6}$/, `Personal memory ID should match /^p[0-9a-z]{6}$/, got ${m1.id}`)
    assert.equal(isPersonalMemoryId(m1.id), true)
    assert.equal(m1.version, 1)

    const m2 = await store.addMemory({
      title: 'Editor Habit',
      content: 'Prefer native rg and edit_file over bash sed scripts.',
      tags: ['workflow']
    })
    assert.equal(await exists(path.join(tmpDir, 'personal', 'personal-memories.json')), true)
    assert.equal((await store.listMemories()).length, 2)
    assert.equal((await store.listMemories('chinese')).length, 1)

    const patched = await store.patchMemory(m1.id, { content: 'Concise Chinese with code links.' })
    assert.equal(patched?.content, 'Concise Chinese with code links.')
    assert.equal(patched?.version, 2)

    const rolledBack = await store.rollbackMemory(m1.id, 1)
    assert.equal(rolledBack?.content, 'Always answer in concise Chinese bullet points.')

    // Snapshot stays strictly <= 500 chars even with many large items
    for (let i = 0; i < 12; i++) {
      await store.addMemory({ title: `Preference ${i}`, content: 'X'.repeat(120) })
    }
    const snap = await store.formatPersonalPreferencesSnapshot(500)
    assert.ok(snap)
    assert.ok(snap.startsWith('<personal_preferences>'))
    assert.ok(snap.endsWith('</personal_preferences>'))
    assert.ok(snap.length <= 500, `Snapshot exceeded 500 chars: ${snap.length}`)

    assert.equal(await store.removeMemory(m2.id), true)

    // 2. Team-managed skill directory (.tboat-managed.json) must NEVER be overwritten
    const teamCodexDir = path.join(codexHomeDir, 'skills', 'team-owned-skill')
    await mkdir(teamCodexDir, { recursive: true })
    await writeFile(path.join(teamCodexDir, '.tboat-managed.json'), '{"managed":true}', 'utf8')
    await writeFile(path.join(teamCodexDir, 'SKILL.md'), '# Original Team Skill\n', 'utf8')

    // 3. Upsert personal skill while AGY is busy -> Codex mirrored immediately, AGY deferred
    const skill = await store.upsertSkill({
      slug: 'my-local-helper',
      name: 'My Local Helper',
      description: 'Personal local checklist',
      content: '# Steps\n1. Run local check.'
    })
    assert.equal(skill.slug, 'my-local-helper')
    assert.equal(
      await exists(path.join(tmpDir, 'personal', 'personal-skills', 'my-local-helper', 'SKILL.md')),
      true
    )

    // Update & rollback local personal skill
    const updatedSkill = await store.upsertSkill({
      slug: 'my-local-helper',
      name: 'My Local Helper',
      description: 'Updated checklist',
      content: '# Steps\n1. Updated step.'
    })
    assert.match(updatedSkill.content, /Updated step/)
    const restoredSkill = await store.rollbackSkill('my-local-helper', 1)
    assert.match(restoredSkill?.content ?? '', /Run local check/)

    const codexMirrorFile = path.join(codexHomeDir, 'skills', 'my-local-helper', 'SKILL.md')
    const codexMarkerFile = path.join(codexHomeDir, 'skills', 'my-local-helper', '.tboat-managed.json')
    const agyMirrorFile = path.join(agyGeminiDir, 'config', 'skills', 'my-local-helper', 'SKILL.md')
    const agyMarkerFile = path.join(agyGeminiDir, 'config', 'skills', 'my-local-helper', '.tboat-managed.json')

    assert.equal(await exists(codexMirrorFile), true, 'Codex mirror must be written immediately')
    assert.equal(await exists(codexMarkerFile), false, 'Personal mirror MUST NOT write .tboat-managed.json')
    assert.equal(await exists(agyMirrorFile), false, 'AGY mirror MUST defer while AGY is active (< 5 min idle)')
    assert.ok(deferredSpaces.includes('enterprise/team-1/u1'))

    await store.upsertSkill({
      slug: 'team-owned-skill',
      name: 'Collision Attempt',
      description: 'Should not clobber team-managed dir',
      content: '# Personal override'
    })
    assert.equal(
      await readFile(path.join(teamCodexDir, 'SKILL.md'), 'utf8'),
      '# Original Team Skill\n',
      'Personal mirror must never overwrite a directory containing .tboat-managed.json'
    )

    // 4. Flush deferred AGY mirror once AGY becomes idle
    agyIdle = true
    const flushed = await store.flushDeferredAgyMirrors()
    assert.equal(flushed, true)
    assert.equal(await exists(agyMirrorFile), true)
    assert.equal(await exists(agyMarkerFile), false, 'AGY personal mirror MUST NOT write .tboat-managed.json')
    assert.ok(changedSpaces.length >= 1)

    // 5. Deleting personal skill removes both mirrors immediately
    agyIdle = false
    assert.equal(await store.removeSkill('my-local-helper'), true)
    assert.equal(await exists(codexMirrorFile), false)
    assert.equal(await exists(agyMirrorFile), false)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Option A LocalKnowledgeMcpRouter routes scope=personal locally (0 server requests), proxies shared scopes to /api/v1/knowledge/proxy/*, enforces allowPersonal=false on group/bot, and WorkbenchMcpServer never exposes personal_memory', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-local-router-'))
  const personalStore = new PersonalKnowledgeStore({ userDataPath: tmpDir })

  // Track ALL HTTP calls hitting the mock enterprise server
  const proxyCalls: Array<{ path: string; auth?: string; body: { tool: string; args: Record<string, unknown> } }> = []
  const mockEnterpriseServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        tool: string
        args: Record<string, unknown>
      }
      proxyCalls.push({ path: req.url || '', auth: req.headers.authorization, body })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (req.url === '/api/v1/knowledge/proxy/memory') {
        if (body.tool === 'search_memory') {
          res.end(
            JSON.stringify({
              isError: false,
              data: {
                ok: true,
                items: [
                  { id: 'team-mem-1', scope: 'company', title: 'Travel Policy', content: 'Max 500 RMB/night', version: 2 }
                ]
              }
            })
          )
          return
        }
        res.end(
          JSON.stringify({
            isError: false,
            data: {
              ok: true,
              kind: 'memory',
              action: body.tool === 'save_memory' ? 'add' : body.args.action,
              id: 'team-mem-99',
              title: String(body.args.title ?? 'Team Rule'),
              scope: String(body.args.scope ?? 'company'),
              version: 1,
              undoable: true
            }
          })
        )
        return
      }
      if (req.url === '/api/v1/knowledge/proxy/skill') {
        if (body.tool === 'search_skill') {
          res.end(
            JSON.stringify({
              isError: false,
              data: {
                ok: true,
                items: [{ id: 'team-sk-1', slug: 'team-release', name: 'Team Release', scope: 'company', version: 1 }]
              }
            })
          )
          return
        }
        res.end(
          JSON.stringify({
            isError: false,
            data: {
              ok: true,
              kind: 'skill',
              action: body.tool === 'save_skill' ? 'create' : body.args.action,
              id: 'team-sk-99',
              slug: String(body.args.slug ?? 'team-sop'),
              name: String(body.args.name ?? 'Team SOP'),
              scope: String(body.args.scope ?? 'department'),
              version: 1,
              undoable: true
            }
          })
        )
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
  })
  await new Promise<void>((resolve) => mockEnterpriseServer.listen(0, '127.0.0.1', () => resolve()))
  const srvPort = (mockEnterpriseServer.address() as { port: number }).port

  const router = new LocalKnowledgeMcpRouter({
    personalStore,
    resolveEnterpriseMcpEnv: async () => ({
      TBOAT_MCP_URL: `http://127.0.0.1:${srvPort}/mcp`,
      TBOAT_MCP_TOKEN: 'work-sess-jwt-1'
    }),
    serverVersion: '0.1.0'
  })

  const wbServer = new WorkbenchMcpServer({
    target: {
      getCurrentUserId: () => 'user-1',
      getDefaultAgentType: () => 'codex',
      fetchRequirementGroupContext: async () => null,
      searchRequirementGroup: async () => ({ ok: true, matches: [] }),
      setRequirementProjects: async () => ({ ok: true }),
      listLocalProjects: async () => [],
      getStageBindings: () => [],
      listWorktrees: () => [],
      listRequirementSessions: async () => [],
      getLocalSession: async () => null,
      createRequirementSession: async () => ({ ok: true }),
      sendOrQueueToSession: async () => ({ ok: true }),
      transitionStage: async () => ({ ok: true }),
      dispatchStageTasks: async () => ({ ok: true }),
      submitStageHandoff: async () => ({ ok: true }),
      collectGitRefs: async () => ({}),
      getWorkflowBroadcastPolicy: () => 'auto',
      requestWorkflowConfirmation: async () => 'approve'
    }
  })

  const rpc = async (url: string, token: string, method: string, params?: Record<string, unknown>) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    })
    return (await res.json()) as {
      result?: {
        tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, { enum?: string[] }> } }>
        content?: Array<{ text: string }>
        isError?: boolean
      }
      error?: { message?: string }
    }
  }

  try {
    await router.start()
    const wbConn = await wbServer.start()

    // 1. Verify WorkbenchMcpServer has ZERO personal_memory tools on ANY scope
    for (const token of [wbConn.token, wbConn.devToken!, wbConn.sessionsToken!, wbConn.readOnlyToken!]) {
      const list = await rpc(wbConn.mcpUrl, token, 'tools/list')
      const names = (list.result?.tools ?? []).map((t) => t.name)
      assert.equal(names.includes('personal_memory'), false, 'WorkbenchMcpServer must NEVER expose personal_memory')
    }

    const directCfg = router.issueSessionConfig({
      sessionId: 'sess-direct-1',
      mode: 'enterprise_direct',
      spaceKey: 'enterprise/team-1/u1'
    })!
    const sharedOnlyCfg = router.issueSessionConfig({
      sessionId: 'sess-bot-1',
      mode: 'enterprise_shared_only',
      spaceKey: 'enterprise/team-1/u1'
    })!
    const personalSpaceCfg = router.issueSessionConfig({
      sessionId: 'sess-personal-1',
      mode: 'personal_only',
      spaceKey: PERSONAL_SPACE_KEY
    })!

    // 2. Verify exact 5 memory tools (including progressive retrieval) & 4 skill tools with strict enums
    const memTools = (await rpc(directCfg.memoryMcpUrl, directCfg.token, 'tools/list')).result?.tools ?? []
    assert.deepEqual(
      memTools.map((t) => t.name),
      ['list_memory_summaries', 'get_memories', 'search_memory', 'save_memory', 'update_memory']
    )
    const directSaveTool = memTools.find((t) => t.name === 'save_memory')
    assert.deepEqual(directSaveTool?.inputSchema?.properties?.scope?.enum, [
      'personal',
      'project',
      'department',
      'company'
    ])

    const skillTools = (await rpc(directCfg.skillMcpUrl, directCfg.token, 'tools/list')).result?.tools ?? []
    assert.deepEqual(
      skillTools.map((t) => t.name),
      ['search_skill', 'read_skill', 'save_skill', 'update_skill']
    )

    // Group/Bot shared-only MUST exclude 'personal' from scope enum across save_memory & list_memory_summaries
    const botMemTools = (await rpc(sharedOnlyCfg.memoryMcpUrl, sharedOnlyCfg.token, 'tools/list')).result?.tools ?? []
    const botSaveTool = botMemTools.find((t) => t.name === 'save_memory')
    const botSummariesTool = botMemTools.find((t) => t.name === 'list_memory_summaries')
    assert.deepEqual(botSaveTool?.inputSchema?.properties?.scope?.enum, ['project', 'department', 'company'])
    assert.deepEqual(botSummariesTool?.inputSchema?.properties?.scope?.enum, ['project', 'department', 'company'])

    // 3. scope === 'personal' writes 100% locally with ZERO HTTP requests to enterprise server!
    const savePersonalMem = await rpc(directCfg.memoryMcpUrl, directCfg.token, 'tools/call', {
      name: 'save_memory',
      arguments: { title: 'My Concise Style', content: 'Use short bullets.', scope: 'personal', tags: ['style'] }
    })
    assert.notEqual(savePersonalMem.result?.isError, true)
    const savedLocal = JSON.parse(savePersonalMem.result?.content?.[0]?.text ?? '{}') as {
      id: string
      scope: string
      localOnly: boolean
      undoable: boolean
    }
    assert.equal(savedLocal.scope, 'personal')
    assert.equal(savedLocal.localOnly, true)
    assert.equal(savedLocal.undoable, true)
    assert.match(savedLocal.id, /^p[0-9a-z]{6}$/)
    assert.equal(isPersonalMemoryId(savedLocal.id), true)
    assert.equal(proxyCalls.length, 0, 'scope="personal" save_memory MUST send 0 requests to enterprise server')

    // Update personal memory routes locally with previousVersion & 0 server calls
    const patchPersonalMem = await rpc(directCfg.memoryMcpUrl, directCfg.token, 'tools/call', {
      name: 'update_memory',
      arguments: { id: savedLocal.id, action: 'patch', oldText: 'short bullets', newText: 'terse Chinese bullets' }
    })
    const patchedLocal = JSON.parse(patchPersonalMem.result?.content?.[0]?.text ?? '{}') as {
      previousVersion: number
      version: number
      undoable: boolean
    }
    assert.equal(patchedLocal.previousVersion, 1)
    assert.equal(patchedLocal.version, 2)
    assert.equal(patchedLocal.undoable, true)
    assert.equal(proxyCalls.length, 0, 'Personal update_memory MUST send 0 requests to enterprise server')

    // Personal Space save_skill writes 100% locally with 0 server calls
    const savePersonalSkill = await rpc(personalSpaceCfg.skillMcpUrl, personalSpaceCfg.token, 'tools/call', {
      name: 'save_skill',
      arguments: { name: 'My Local Lint', description: 'Personal lint steps', content: '1. Run lint', scope: 'personal' }
    })
    assert.notEqual(savePersonalSkill.result?.isError, true)
    assert.equal(proxyCalls.length, 0, 'Personal Space save_skill MUST send 0 requests to enterprise server')

    // 4. Shared scope forwards cleanly to /api/v1/knowledge/proxy/memory and /api/v1/knowledge/proxy/skill
    const saveTeamMem = await rpc(directCfg.memoryMcpUrl, directCfg.token, 'tools/call', {
      name: 'save_memory',
      arguments: { title: 'Germany Refund Window', content: '30 days confirmation window', scope: 'company' }
    })
    assert.notEqual(saveTeamMem.result?.isError, true)
    assert.equal(proxyCalls.length, 1)
    assert.equal(proxyCalls[0]?.path, '/api/v1/knowledge/proxy/memory')
    assert.equal(proxyCalls[0]?.auth, 'Bearer work-sess-jwt-1')
    assert.equal(proxyCalls[0]?.body.tool, 'save_memory')

    // 5. Merged search_memory returns BOTH shared team + local personal items with explicit scope
    const mergedSearch = await rpc(directCfg.memoryMcpUrl, directCfg.token, 'tools/call', {
      name: 'search_memory',
      arguments: { queries: ['bullets', 'travel'] }
    })
    const mergedPayload = JSON.parse(mergedSearch.result?.content?.[0]?.text ?? '{}') as {
      items: Array<{ id: string; scope: string }>
    }
    assert.ok(mergedPayload.items.some((i) => i.scope === 'company' && i.id === 'team-mem-1'))
    assert.ok(mergedPayload.items.some((i) => i.scope === 'personal' && i.id === savedLocal.id))

    // 6. Group/Bot (`allowPersonal: false`) NEVER sees personal memories and rejects scope='personal'
    const botSearch = await rpc(sharedOnlyCfg.memoryMcpUrl, sharedOnlyCfg.token, 'tools/call', {
      name: 'search_memory',
      arguments: { queries: ['bullets', 'travel'] }
    })
    const botItems = (JSON.parse(botSearch.result?.content?.[0]?.text ?? '{}') as { items: Array<{ scope: string }> }).items
    assert.equal(botItems.some((i) => i.scope === 'personal'), false, 'Group/Bot MUST NEVER see personal memories')

    const botPersonalWrite = await rpc(sharedOnlyCfg.memoryMcpUrl, sharedOnlyCfg.token, 'tools/call', {
      name: 'save_memory',
      arguments: { title: 'Leak Attempt', content: 'Nope', scope: 'personal' }
    })
    assert.equal(botPersonalWrite.result?.isError, true, 'Group/Bot MUST reject scope="personal" writes')

    // 7. Merged search_skill returns both personal and shared skills
    const mergedSkillSearch = await rpc(directCfg.skillMcpUrl, directCfg.token, 'tools/call', {
      name: 'search_skill',
      arguments: { queries: ['lint', 'release'] }
    })
    const mergedSkills = (JSON.parse(mergedSkillSearch.result?.content?.[0]?.text ?? '{}') as {
      items: Array<{ slug: string; scope: string }>
    }).items
    assert.ok(mergedSkills.some((s) => s.scope === 'company' && s.slug === 'team-release'))
    assert.ok(mergedSkills.some((s) => s.scope === 'personal' && s.slug === 'my-local-lint'))
  } finally {
    await router.stop()
    await wbServer.stop()
    await new Promise<void>((resolve) => mockEnterpriseServer.close(() => resolve()))
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('EnterpriseBridge.migrateLegacyServerPrivateMemories runs once, saves memories & skills locally, and purges server rows', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-export-private-'))
  const spaceManager = new SpaceManager(tmpDir)
  await spaceManager.init()
  const personalStore = new PersonalKnowledgeStore({ userDataPath: tmpDir })

  const exportRequests: Array<{ purge?: boolean; teamId?: string }> = []
  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      const body = bodyStr ? (JSON.parse(bodyStr) as { purge?: boolean; teamId?: string }) : {}
      if (req.method === 'POST' && req.url?.startsWith('/api/v1/memories/export-private')) {
        exportRequests.push(body)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            memories: body.purge
              ? []
              : [{ id: 'legacy-1', title: 'My Shortcut Note', content: 'Use Cmd+K.', tags: ['shortcuts'] }],
            skills: body.purge
              ? []
              : [{ slug: 'legacy-private-skill', name: 'Legacy Private Skill', description: 'Migrated', content: '# Steps' }],
            purgedMemories: body.purge ? 1 : 0,
            purgedSkills: body.purge ? 1 : 0
          })
        )
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
  })

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
  const addr = mockServer.address() as { port: number }
  const bridge = new EnterpriseBridge(tmpDir, { personalStore }, spaceManager)
  const internal = bridge as unknown as {
    config: { serverUrl: string; token: string | null; activeTeamId: string | null }
    user: { id: string; email: string; displayName: string } | null
  }
  internal.config.serverUrl = `http://127.0.0.1:${addr.port}`
  internal.config.token = 'test-user-jwt'
  internal.config.activeTeamId = 'team-1'
  internal.user = { id: 'user-1', email: 'u1@example.com', displayName: 'User One' }

  try {
    const first = await bridge.migrateLegacyServerPrivateMemories()
    assert.equal(first.migrated, true)
    assert.equal(first.importedCount, 1)
    assert.equal(first.importedSkillCount, 1)
    assert.deepEqual(exportRequests.map((r) => r.purge), [false, true])

    exportRequests.length = 0
    const second = await bridge.migrateLegacyServerPrivateMemories()
    assert.equal(second.migrated, false)
    assert.equal(exportRequests.length, 0)
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('KnowledgeDirectory builds <=2500-char Turn-1 Frozen Snapshot with Option A search_memory hint, structured conditions, offline fallback, and strict <personal_preferences> boundary', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-snapshot-'))
  const spaceManager = new SpaceManager(tmpDir, () => ({
    codex: 'codex-user-1',
    antigravity: 'agy-user-1',
    employeeId: 'user-1'
  }))
  await spaceManager.init()
  await spaceManager.syncEnterpriseContext({
    authenticated: true,
    serverUrl: 'https://tboat.example.com',
    teamId: 'team-1',
    teamName: 'Acme',
    employeeId: 'user-1',
    autoSwitchToEnterprise: false
  })
  const entKey = spaceManager.getEnterpriseSpaceKey()!
  const kd = new KnowledgeDirectory(spaceManager)

  const nowIso = new Date().toISOString()
  const expiredIso = new Date(Date.now() - 86_400_000).toISOString()
  const entries: TboatMemoryIndexEntry[] = [
    {
      id: 'm-proj-locked',
      scope: 'project',
      projectId: 'proj-1',
      departmentId: null,
      ownerUserId: null,
      title: 'Checkout Idempotency Key',
      summary: 'Always pass Idempotency-Key header on /v2/charge calls.',
      category: 'domain_rule',
      factKind: 'rule',
      domains: ['payments'],
      tags: ['checkout'],
      conditions: [
        { key: 'env', value: 'production' },
        { key: 'api', value: 'v2' }
      ],
      locked: true,
      conflictNote: { summary: 'Confirm timeout', flaggedByUserId: 'user-2', flaggedAt: nowIso },
      sourceType: 'manual',
      status: 'active',
      confidence: 0.95,
      corroborationCount: 3,
      updatedAt: nowIso
    },
    {
      id: 'm-expired',
      scope: 'company',
      projectId: null,
      departmentId: null,
      ownerUserId: null,
      title: 'Expired Promo Rule',
      summary: 'Expired',
      category: 'fact',
      domains: ['promo'],
      tags: [],
      validUntil: expiredIso,
      sourceType: 'manual',
      status: 'active',
      confidence: 0.9,
      corroborationCount: 2,
      updatedAt: nowIso
    }
  ]

  try {
    kd.update(entKey, entries)
    const paths = spaceManager.getPaths(entKey)
    assert.equal(await exists(path.join(paths.rootDir, 'tboat-memory-topics.json')), false)

    const directSession = {
      id: 'sess-direct-1',
      spaceKey: entKey,
      enterpriseProjectId: 'proj-1',
      enterpriseDepartmentId: 'dept-eng',
      agentType: 'codex',
      title: 'Direct Chat',
      workspacePath: '/tmp/repo',
      messages: []
    } as unknown as LocalSession

    const personalPrefs = '<personal_preferences>\n- Output Format: Concise Chinese\n</personal_preferences>'
    const snap = kd.buildTurn1Snapshot(directSession, {
      work: {
        projectId: 'proj-1',
        projectName: 'Checkout',
        departmentId: 'dept-eng',
        departmentName: 'Engineering',
        domain: null,
        departments: [{ id: 'dept-eng', name: 'Engineering' }],
        knownDomains: ['payments', 'compliance'],
        skills: []
      },
      personalPreferences: personalPrefs
    })

    assert.ok(snap?.teamText)
    assert.ok(snap!.teamText!.length <= 2_500)
    assert.ok(snap!.teamText!.includes('Knowledge Network (scope -> tags):'))
    assert.ok(snap!.teamText!.includes('- project · Checkout (1): checkout, payments'))
    assert.match(snap!.teamText!, /list_memory_summaries\(\{ scope, tags \}\) -> get_memories\(\{ ids \}\)/)
    assert.match(snap!.teamText!, /search_memory\(\{ queries: \[\.\.\.\] \}\)/)
    assert.match(snap!.teamText!, /条件: env=production; api=v2/)
    assert.equal(snap!.teamText!.includes('[object Object]'), false)
    assert.equal(snap!.teamText!.includes('Expired Promo Rule'), false)
    assert.ok(snap!.text!.includes('<personal_preferences>'))

    const groupSession = { ...directSession, groupSessionId: 'grp-1', sessionRole: 'requirement_bot' } as unknown as LocalSession
    const groupSnap = kd.buildTurn1Snapshot(groupSession, { work: undefined, personalPreferences: personalPrefs })
    assert.equal(groupSnap!.text!.includes('<personal_preferences>'), false)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('LocalAgentEngine mounts Option A knowledgeMcp across Personal Space + Enterprise direct/dev/group/peer/scheduled and syncAgyEagerMcpConfig writes idempotent per-tool eager config', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-opt-a-engine-'))
  const spaceManager = new SpaceManager(tmpDir, () => ({
    codex: 'codex-user-1',
    antigravity: 'agy-user-1',
    employeeId: 'user-1'
  }))
  await spaceManager.init()
  await spaceManager.syncEnterpriseContext({
    authenticated: true,
    serverUrl: 'https://tboat.example.com',
    teamId: 'team-1',
    teamName: 'Acme',
    employeeId: 'user-1',
    autoSwitchToEnterprise: false
  })
  const entKey = spaceManager.getEnterpriseSpaceKey()!

  const personalStore = new PersonalKnowledgeStore({ userDataPath: tmpDir })
  const router = new LocalKnowledgeMcpRouter({ personalStore })
  await router.start()

  const kd = new KnowledgeDirectory(spaceManager)
  kd.update(entKey, [
    {
      id: 'm-offline-1',
      scope: 'company',
      projectId: null,
      departmentId: null,
      ownerUserId: null,
      title: 'Offline Cached Policy',
      summary: 'ISO-8601 UTC timestamps.',
      category: 'domain_rule',
      factKind: 'rule',
      domains: ['api'],
      tags: [],
      locked: true,
      sourceType: 'manual',
      status: 'active',
      confidence: 0.9,
      corroborationCount: 2,
      updatedAt: new Date().toISOString()
    }
  ])

  const capturedTurns: AgentSendTurnParams[] = []
  const mockCodex: AgentAdapter = {
    kind: 'codex',
    getModelCatalog: async () => createCatalog('codex'),
    getCapabilities: async () => createCapabilities('codex'),
    async sendTurn(params) {
      capturedTurns.push(params)
      params.callbacks.onExternalThreadId(`thr-${params.sessionId}`)
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: `b-${capturedTurns.length}`,
        delta: 'ok'
      })
      params.callbacks.onEvent({ type: 'turn_completed', sessionId: params.sessionId, messageId: params.messageId })
    },
    async compactThread() { return true },
    async abortTurn() {},
    async respondApproval() { return { ok: true } },
    async respondAskQuestion() { return { ok: true } },
    async closeSession() {},
    async disposeAll() {}
  }

  const engine = new LocalAgentEngine({
    userDataPath: tmpDir,
    spaceManager,
    getMcpEnv: () => null,
    getKnowledgeMcpConfig: (input) => router.issueSessionConfig(input),
    getSyncedSkillsSummary: async () => ({ syncedAt: null, activeCount: 0, targetCount: 0, skills: [] }),
    getKnowledgeContext: (session, personalPrefs) =>
      kd.buildTurn1Snapshot(session, { work: undefined, personalPreferences: personalPrefs }),
    getPersonalPreferencesSnapshot: async () =>
      '<personal_preferences>\n- Style: Direct and concise\n</personal_preferences>',
    getProject: () => null,
    getSettings: () => ({ ...DEFAULT_APP_SETTINGS }),
    getMainWindow: () => null,
    emitEvent: () => undefined
  })
  engine.setWorkbenchMcpConfig({
    baseUrl: 'http://127.0.0.1:45555',
    mcpUrl: 'http://127.0.0.1:45555/mcp',
    token: 'bot-tok',
    devToken: 'dev-tok',
    sessionsToken: 'sess-tok',
    readOnlyToken: 'ro-tok'
  })
  ;(engine as unknown as { adapters: Map<AgentKind, AgentAdapter> }).adapters.set('codex', mockCodex)
  await engine.init()

  try {
    // 1. Personal Space: mounts tboat-memory + tboat-skill (personal_only, allowPersonal=true), injects PERSONAL_KNOWLEDGE_GUIDANCE + <personal_preferences>, workbenchMcp=null
    await spaceManager.switchSpace('personal')
    const pSess = await engine.createSession({ spaceKey: PERSONAL_SPACE_KEY, agentType: 'codex', title: 'Personal' })
    assert.equal((await engine.sendMessage(pSess.id, { text: 'Hello' })).ok, true)
    await waitFor(() => capturedTurns.length === 1)
    assert.equal(capturedTurns[0]!.knowledgeMcp?.mode, 'personal_only')
    assert.equal(capturedTurns[0]!.knowledgeMcp?.allowPersonal, true)
    assert.equal(capturedTurns[0]!.workbenchMcp, null)
    assert.equal(capturedTurns[0]!.allowNativeMemories, true)
    assert.ok(capturedTurns[0]!.systemContext?.includes(PERSONAL_KNOWLEDGE_GUIDANCE))
    assert.ok(capturedTurns[0]!.systemContext?.includes('<personal_preferences>'))

    // 2. Enterprise direct chat (offline): mounts enterprise_direct (allowPersonal=true) + Frozen Snapshot on Turn 1, 0 knowledgeContext on Turn 2
    await spaceManager.switchSpace('enterprise')
    const entSess = await engine.createSession({ spaceKey: entKey, agentType: 'codex', title: 'Enterprise Direct' })
    assert.equal((await engine.sendMessage(entSess.id, { text: 'T1' })).ok, true)
    await waitFor(() => capturedTurns.length === 2)
    assert.equal((await engine.sendMessage(entSess.id, { text: 'T2' })).ok, true)
    await waitFor(() => capturedTurns.length === 3)
    assert.equal(capturedTurns[1]!.knowledgeMcp?.mode, 'enterprise_direct')
    assert.equal(capturedTurns[1]!.knowledgeMcp?.allowPersonal, true)
    assert.equal(capturedTurns[1]!.allowNativeMemories, true)
    assert.ok(capturedTurns[1]!.systemContext?.includes(ENTERPRISE_KNOWLEDGE_GUIDANCE))
    assert.ok(capturedTurns[1]!.systemContext?.includes('Offline Cached Policy'))
    assert.ok(capturedTurns[1]!.systemContext?.includes('<personal_preferences>'))
    assert.equal(capturedTurns[2]!.knowledgeContext, undefined)
    assert.equal(capturedTurns[2]!.systemContext, undefined)
    assert.ok(capturedTurns[2]!.fallbackSystemContext?.includes('Offline Cached Policy'))

    // 3. Enterprise group chat, Requirement Bot, peerTask, and scheduled sessions get enterprise_shared_only (allowPersonal=false) AND allowNativeMemories=false!
    const grpSess = await engine.createSession({ spaceKey: entKey, agentType: 'codex', groupSessionId: 'grp-1', title: 'Group' })
    assert.equal((await engine.sendMessage(grpSess.id, { text: 'Grp' })).ok, true)
    await waitFor(() => capturedTurns.length === 4)
    assert.equal(capturedTurns[3]!.knowledgeMcp?.mode, 'enterprise_shared_only')
    assert.equal(capturedTurns[3]!.knowledgeMcp?.allowPersonal, false)
    assert.equal(
      capturedTurns[3]!.allowNativeMemories,
      false,
      'Enterprise group chat MUST disable native Codex memories (no read leak of host 1:1 memories)'
    )

    const botTurn = await engine.runRequirementBotLocalTurn({
      requirementId: 'req-bot-1',
      groupSessionId: 'grp-bot-1',
      agentType: 'codex',
      cwd: tmpDir,
      turnText: 'Check group status'
    })
    assert.equal(botTurn.ok, true)
    assert.equal(capturedTurns[4]!.knowledgeMcp?.mode, 'enterprise_shared_only')
    assert.equal(capturedTurns[4]!.knowledgeMcp?.allowPersonal, false)
    assert.equal(
      capturedTurns[4]!.allowNativeMemories,
      false,
      'Enterprise Requirement Bot MUST disable native Codex memories (no read leak of host 1:1 memories)'
    )

    const peerSess = await engine.createSession(
      { spaceKey: entKey, agentType: 'codex', requirementId: 'req-1', title: 'Peer' },
      undefined,
      { sourceId: entSess.id, kind: 'review' }
    )
    assert.equal((await engine.sendMessage(peerSess.id, { text: 'Peer' })).ok, true)
    await waitFor(() => capturedTurns.length === 6)
    assert.equal(capturedTurns[5]!.knowledgeMcp?.mode, 'enterprise_shared_only')
    assert.equal(capturedTurns[5]!.knowledgeMcp?.allowPersonal, false)
    assert.equal(capturedTurns[5]!.allowNativeMemories, false)

    assert.equal((await engine.sendMessage(entSess.id, { text: 'Sched' }, () => true)).ok, true)
    await waitFor(() => capturedTurns.length === 7)
    assert.equal(capturedTurns[6]!.knowledgeMcp?.mode, 'enterprise_shared_only')
    assert.equal(capturedTurns[6]!.knowledgeMcp?.allowPersonal, false)
    assert.equal(capturedTurns[6]!.allowNativeMemories, false)

    // 4. Verify syncAgyEagerMcpConfig writes per-tool eager:true for ONLY tboat-memory + tboat-skill (idempotent & preserves custom servers)
    const agyDir = path.join(tmpDir, 'agy-eager-test')
    await mkdir(path.join(agyDir, 'config'), { recursive: true })
    await writeFile(
      path.join(agyDir, 'config', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { custom: { url: 'http://localhost:9999/mcp' } } }),
      'utf8'
    )
    const cfg = router.issueSessionConfig({ sessionId: 'agy-1', mode: 'enterprise_direct', spaceKey: entKey })!
    assert.equal(await syncAgyEagerMcpConfig(agyDir, cfg), true)
    assert.equal(await syncAgyEagerMcpConfig(agyDir, cfg), false, 'Second call must be a no-op (zero mid-session mutation)')
    const written = JSON.parse(await readFile(path.join(agyDir, 'config', 'mcp_config.json'), 'utf8')) as {
      mcpServers: Record<string, { url?: string; tools?: Record<string, { eager?: boolean }> }>
    }
    assert.ok(written.mcpServers.custom, 'Must preserve user custom MCP servers')
    assert.equal(written.mcpServers['tboat-memory']?.tools?.list_memory_summaries?.eager, true)
    assert.equal(written.mcpServers['tboat-memory']?.tools?.get_memories?.eager, true)
    assert.equal(written.mcpServers['tboat-memory']?.tools?.search_memory?.eager, true)
    assert.equal(written.mcpServers['tboat-memory']?.tools?.save_memory?.eager, true)
    assert.equal(written.mcpServers['tboat-memory']?.tools?.update_memory?.eager, true)
    assert.equal(written.mcpServers['tboat-skill']?.tools?.search_skill?.eager, true)
    assert.equal(written.mcpServers['tboat-skill']?.tools?.read_skill?.eager, true)
    assert.equal(written.mcpServers['tboat-skill']?.tools?.save_skill?.eager, true)
    assert.equal(written.mcpServers['tboat-skill']?.tools?.update_skill?.eager, true)
    assert.equal(written.mcpServers['tboat-board'], undefined, 'tboat-board must stay lazy (never in mcp_config.json)')
  } finally {
    await engine.disposeAll()
    await router.stop()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('WorkSessionTokenCache freezes Turn-1 token on Turn 2+ (0 HTTP calls) and refreshes on binding change or <60s TTL', async () => {
  let fakeNow = 1_700_000_000_000
  const cache = new WorkSessionTokenCache({ now: () => fakeNow })
  let httpCalls = 0
  const session = {
    id: 'sess-cache-1',
    spaceKey: 'enterprise/team-1/u1',
    workspacePath: '/repos/checkout',
    requirementId: 'req-1',
    groupSessionId: null,
    agentType: 'codex'
  } as unknown as LocalSession
  const baseEnv = { TBOAT_MCP_URL: 'http://127.0.0.1:4999/mcp', TBOAT_MCP_TOKEN: 'node-tok-1' }
  const makeBody = (reqId: string | null = 'req-1') => ({
    nodeId: 'node-1',
    localSessionId: session.id,
    agentKind: 'codex' as const,
    knowledgeDomain: null,
    projectId: 'proj-1',
    departmentId: 'dept-1',
    groupSessionId: null,
    requirementId: reqId
  })
  const requestWorkSession = async () => {
    httpCalls += 1
    return {
      ok: true,
      data: {
        token: `ws-token-${httpCalls}`,
        expiresIn: 86_400,
        knowledge: {
          projectId: 'proj-1',
          projectName: 'Checkout',
          departmentId: 'dept-1',
          departmentName: 'Engineering',
          domain: null,
          departments: [{ id: 'dept-1', name: 'Engineering' }],
          knownDomains: ['payments'],
          skills: []
        }
      }
    }
  }

  const env1 = await cache.resolve({ session, baseEnv, body: makeBody(), isStillCurrent: () => true, requestWorkSession })
  assert.equal(httpCalls, 1)
  assert.equal(env1?.TBOAT_MCP_TOKEN, 'ws-token-1')
  assert.equal(cache.getWork(session)?.departments?.[0]?.name, 'Engineering')

  fakeNow += 3_600_000
  const env2 = await cache.resolve({ session, baseEnv, body: makeBody(), inferredDomain: 'billing', isStillCurrent: () => true, requestWorkSession })
  assert.equal(httpCalls, 1)
  assert.equal(env2?.TBOAT_MCP_TOKEN, 'ws-token-1')

  const env3 = await cache.resolve({ session, baseEnv, body: makeBody('req-2'), isStillCurrent: () => true, requestWorkSession })
  assert.equal(httpCalls, 2)
  assert.equal(env3?.TBOAT_MCP_TOKEN, 'ws-token-2')

  fakeNow += 86_400_000 - 30_000
  const env4 = await cache.resolve({ session, baseEnv, body: makeBody('req-2'), isStillCurrent: () => true, requestWorkSession })
  assert.equal(httpCalls, 3)
  assert.equal(env4?.TBOAT_MCP_TOKEN, 'ws-token-3')
})

test('Option A security & schema parity (#103): enterprise_shared_only never falls back to host nodeToken, and router schemas + proxy sanitizer match strict server Zod', async () => {
  // 1. enterprise_shared_only MUST fail closed (never fall back to unscoped host nodeToken!)
  let hostFallbackCalls = 0
  const hostEnv = { TBOAT_MCP_URL: 'http://127.0.0.1:4999/mcp', TBOAT_MCP_TOKEN: 'host-node-token' }
  const scopedEnv = { TBOAT_MCP_URL: 'http://127.0.0.1:4999/mcp', TBOAT_MCP_TOKEN: 'group-work-session-token' }

  const sharedNoSession = await resolveScopedEnterpriseProxyEnv({
    mode: 'enterprise_shared_only',
    sessionId: null,
    resolveSessionWorkEnv: async () => scopedEnv,
    getHostFallbackEnv: () => {
      hostFallbackCalls += 1
      return hostEnv
    }
  })
  assert.equal(sharedNoSession, null, 'enterprise_shared_only without sessionId MUST fail closed')
  assert.equal(hostFallbackCalls, 0)

  const sharedWorkNull = await resolveScopedEnterpriseProxyEnv({
    mode: 'enterprise_shared_only',
    sessionId: 'bot-sess-1',
    resolveSessionWorkEnv: async () => null,
    getHostFallbackEnv: () => {
      hostFallbackCalls += 1
      return hostEnv
    }
  })
  assert.equal(sharedWorkNull, null, 'enterprise_shared_only when work-session token fails MUST NOT fall back to host nodeToken')
  assert.equal(hostFallbackCalls, 0)

  const sharedWithScoped = await resolveScopedEnterpriseProxyEnv({
    mode: 'enterprise_shared_only',
    sessionId: 'bot-sess-1',
    resolveSessionWorkEnv: async () => scopedEnv,
    getHostFallbackEnv: () => hostEnv
  })
  assert.equal(sharedWithScoped?.TBOAT_MCP_TOKEN, 'group-work-session-token')

  const directFallback = await resolveScopedEnterpriseProxyEnv({
    mode: 'enterprise_direct',
    sessionId: null,
    resolveSessionWorkEnv: async () => null,
    getHostFallbackEnv: () => hostEnv
  })
  assert.equal(directFallback?.TBOAT_MCP_TOKEN, 'host-node-token')

  // 2. Strict JSON Schema parity + proxy sanitization for source, conditions, category, enforcementMode
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-schema-parity-'))
  const personalStore = new PersonalKnowledgeStore({ userDataPath: tmpDir })
  const seenModes: string[] = []
  const forwardedPayloads: Array<{ path: string; body: { tool: string; args: Record<string, unknown> } }> = []
  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tool: string; args: Record<string, unknown> }
      forwardedPayloads.push({ path: req.url || '', body })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ isError: false, data: { ok: true, id: 'ok-1' } }))
    })
  })
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
  const srvPort = (mockServer.address() as { port: number }).port

  const router = new LocalKnowledgeMcpRouter({
    personalStore,
    resolveEnterpriseMcpEnv: async ({ mode }) => {
      seenModes.push(mode)
      if (mode === 'enterprise_shared_only') return null
      return { TBOAT_MCP_URL: `http://127.0.0.1:${srvPort}/mcp`, TBOAT_MCP_TOKEN: 'ws-tok-1' }
    }
  })

  try {
    await router.start()
    const direct = router.issueSessionConfig({
      sessionId: 'direct-1',
      mode: 'enterprise_direct',
      spaceKey: 'enterprise/team-1/u1'
    })!
    const sharedOnly = router.issueSessionConfig({
      sessionId: 'bot-1',
      mode: 'enterprise_shared_only',
      spaceKey: 'enterprise/team-1/u1'
    })!

    const rpc = async (url: string, token: string, method: string, params?: Record<string, unknown>) => {
      const r = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      })
      return (await r.json()) as {
        result?: {
          tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, Record<string, unknown>> } }>
          isError?: boolean
        }
      }
    }

    const memTools = (await rpc(direct.memoryMcpUrl, direct.token, 'tools/list')).result?.tools ?? []
    const saveMemProps = memTools.find((t) => t.name === 'save_memory')?.inputSchema?.properties ?? {}
    const updateMemProps = memTools.find((t) => t.name === 'update_memory')?.inputSchema?.properties ?? {}
    assert.deepEqual(saveMemProps.source?.enum, ['autonomous', 'pre_compact', 'explicit'])
    assert.deepEqual(updateMemProps.source?.enum, ['autonomous', 'pre_compact', 'explicit'])
    assert.deepEqual(saveMemProps.category?.enum, [...MemoryCategorySchema.options])
    assert.equal((saveMemProps.conditions?.items as Record<string, unknown>)?.oneOf, undefined, 'conditions must NOT use oneOf')
    assert.equal((saveMemProps.conditions?.items as Record<string, unknown>)?.type, 'object')
    assert.equal((updateMemProps.conditions?.items as Record<string, unknown>)?.oneOf, undefined)

    const skillTools = (await rpc(direct.skillMcpUrl, direct.token, 'tools/list')).result?.tools ?? []
    const saveSkillProps = skillTools.find((t) => t.name === 'save_skill')?.inputSchema?.properties ?? {}
    const updateSkillProps = skillTools.find((t) => t.name === 'update_skill')?.inputSchema?.properties ?? {}
    assert.deepEqual(saveSkillProps.enforcementMode?.enum, ['optional', 'mandatory'])
    assert.deepEqual(saveSkillProps.source?.enum, ['autonomous', 'pre_compact', 'explicit'])
    assert.deepEqual(updateSkillProps.source?.enum, ['autonomous', 'pre_compact', 'explicit'])

    // End-to-end forwarding sanitizes Codex free-text `source`, string `conditions`, invalid `category`, and `recommended` enforcementMode!
    await rpc(direct.memoryMcpUrl, direct.token, 'tools/call', {
      name: 'update_memory',
      arguments: {
        id: 'team-mem-1',
        expectedVersion: 1,
        action: 'patch',
        oldText: '14天',
        newText: '30天',
        source: '用户明确确认德国站返现确认期已改为 30 天',
        conditions: ['region=DE', 'plain condition'],
        scope: 'company'
      }
    })
    await rpc(direct.memoryMcpUrl, direct.token, 'tools/call', {
      name: 'save_memory',
      arguments: {
        title: 'Rule',
        content: 'Body',
        scope: 'company',
        category: 'invented_category',
        source: 'free text'
      }
    })
    await rpc(direct.skillMcpUrl, direct.token, 'tools/call', {
      name: 'save_skill',
      arguments: {
        name: 'SOP',
        description: 'Desc',
        content: 'Steps',
        scope: 'company',
        enforcementMode: 'recommended',
        source: 'user asked'
      }
    })

    // Confirm enterprise_shared_only receives mode='enterprise_shared_only' and fails closed when resolver returns null
    const failedBotWrite = await rpc(sharedOnly.memoryMcpUrl, sharedOnly.token, 'tools/call', {
      name: 'save_memory',
      arguments: { title: 'Group Rule', content: 'Body', scope: 'company' }
    })
    assert.equal(failedBotWrite.result?.isError, true)
    assert.ok(seenModes.includes('enterprise_shared_only'))

    assert.equal(forwardedPayloads.length, 3)
    // Payload 0: update_memory moved free-text source -> reason, coerced conditions, stripped scope & invalid source
    assert.equal(forwardedPayloads[0]?.body.args.source, undefined)
    assert.equal(forwardedPayloads[0]?.body.args.reason, '用户明确确认德国站返现确认期已改为 30 天')
    assert.equal(forwardedPayloads[0]?.body.args.scope, undefined)
    assert.deepEqual(forwardedPayloads[0]?.body.args.conditions, [
      { key: 'region', value: 'DE' },
      { key: 'context', value: 'plain condition' }
    ])
    // Payload 1: save_memory dropped invalid category and invalid source
    assert.equal(forwardedPayloads[1]?.body.args.category, undefined)
    assert.equal(forwardedPayloads[1]?.body.args.source, undefined)
    // Payload 2: save_skill mapped recommended -> optional and moved free-text source -> reason
    assert.equal(forwardedPayloads[2]?.body.args.enforcementMode, 'optional')
    assert.equal(forwardedPayloads[2]?.body.args.source, undefined)
    assert.equal(forwardedPayloads[2]?.body.args.reason, 'user asked')

    // Valid values pass through untouched
    const clean = sanitizeArgsForServerProxy('save_memory', {
      title: 'T',
      content: 'C',
      category: 'domain_rule',
      source: 'explicit',
      conditions: [{ key: 'env', value: 'prod' }]
    })
    assert.equal(clean.category, 'domain_rule')
    assert.equal(clean.source, 'explicit')
    assert.deepEqual(clean.conditions, [{ key: 'env', value: 'prod' }])
  } finally {
    await router.stop()
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Audit P0/P1 regression: searchOfflineEnterpriseCache fail-closed, explicit shared scope hijack guard, pre_compact router guard, and WorkSessionTokenCache structuredClone hit', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-router-p0-'))
  const personalStore = new PersonalKnowledgeStore({ userDataPath: tmpDir })
  const forwardedCalls: Array<{ path: string; tool: string; args: Record<string, unknown> }> = []

  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        tool: string
        args: Record<string, unknown>
      }
      forwardedCalls.push({ path: req.url || '', tool: body.tool, args: body.args })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (body.tool === 'search_memory' && body.args.query === '__trigger_server_error__') {
        res.end(JSON.stringify({ isError: true, data: { ok: false, error: 'server_rejected_query' } }))
        return
      }
      if (body.tool === 'search_memory' && !body.args.query && !body.args.queries) {
        res.end(JSON.stringify({ isError: true, data: { ok: false, error: 'missing_query' } }))
        return
      }
      res.end(JSON.stringify({ isError: false, data: { ok: true, forwarded: true, tool: body.tool, scope: body.args.scope ?? null } }))
    })
  })
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
  const port = (mockServer.address() as { port: number }).port

  const offlineEntries: TboatMemoryIndexEntry[] = [
    {
      id: 'mem-proj-a',
      scope: 'project',
      projectId: 'proj-A',
      title: 'Project A Secret Architecture',
      summary: 'Only for Project A',
      status: 'active',
      updatedAt: new Date().toISOString()
    },
    {
      id: 'mem-proj-b',
      scope: 'project',
      projectId: 'proj-B',
      title: 'Project B Confidential Architecture',
      summary: 'Only for Project B',
      status: 'active',
      updatedAt: new Date().toISOString()
    },
    {
      id: 'mem-company',
      scope: 'company',
      title: 'Company Architecture Policy',
      summary: 'Visible to everyone',
      status: 'active',
      updatedAt: new Date().toISOString()
    }
  ]

  let online = true
  const router = new LocalKnowledgeMcpRouter({
    personalStore,
    resolveEnterpriseMcpEnv: async ({ mode }) => {
      if (!online || mode === 'enterprise_shared_only') return null
      return { TBOAT_MCP_URL: `http://127.0.0.1:${port}/mcp`, TBOAT_MCP_TOKEN: 'ws-tok' }
    },
    getOfflineMemoryEntries: () => offlineEntries,
    getSessionOfflineScope: async (sid) =>
      sid === 'sess-proj-A' ? { projectId: 'proj-A', departmentIds: ['dept-1'] } : { projectId: null, departmentIds: [] }
  })

  try {
    await router.start()
    const direct = router.issueSessionConfig({ sessionId: 'sess-proj-A', mode: 'enterprise_direct', spaceKey: 'ent:1' })!
    const sharedOnly = router.issueSessionConfig({ sessionId: 'sess-bot-1', mode: 'enterprise_shared_only', spaceKey: 'ent:1' })!

    const callTool = async (url: string, token: string, name: string, args: Record<string, unknown>) => {
      const r = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      })
      const j = (await r.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
      return { isError: j.result.isError === true, data: JSON.parse(j.result.content[0]!.text) as Record<string, unknown> }
    }

    // 1. Empty query rejects immediately with `missing_query`, and server `{ isError: true }` MUST be returned directly (NO offline fallback!)
    const errSearch = await callTool(direct.memoryMcpUrl, direct.token, 'search_memory', {})
    assert.equal(errSearch.isError, true)
    assert.equal(errSearch.data.error, 'missing_query')

    const serverErrSearch = await callTool(direct.memoryMcpUrl, direct.token, 'search_memory', {
      query: '__trigger_server_error__'
    })
    assert.equal(serverErrSearch.isError, true)
    assert.equal(serverErrSearch.data.error, 'server_rejected_query')
    assert.equal(serverErrSearch.data.offlineFallback, undefined)

    // 2. `enterprise_shared_only` offline/fail-closed MUST fail closed (NEVER leak host memoryIndexCache!)
    const sharedSearch = await callTool(sharedOnly.memoryMcpUrl, sharedOnly.token, 'search_memory', { query: 'Architecture' })
    assert.equal(sharedSearch.isError, true)
    assert.equal(sharedSearch.data.error, 'enterprise_offline')

    // 3. `enterprise_direct` offline fallback filters strictly by session projectId (sees proj-A + company, NEVER proj-B!)
    online = false
    const directOffline = await callTool(direct.memoryMcpUrl, direct.token, 'search_memory', { query: 'Architecture' })
    assert.equal(directOffline.isError, false)
    assert.equal(directOffline.data.offlineFallback, true)
    const ids = ((directOffline.data.items as Array<{ id: string }>) ?? []).map((x) => x.id)
    assert.ok(ids.includes('mem-proj-a'))
    assert.ok(ids.includes('mem-company'))
    assert.equal(ids.includes('mem-proj-b'), false, 'Offline direct cache must NOT leak unrelated project memories')

    // 4. Explicit `scope: 'company'` update_skill NEVER gets hijacked by local personal skill sharing the same slug!
    online = true
    await personalStore.upsertSkill({ slug: 'deploy-flow', name: 'Local Deploy', content: 'Local steps v1' })
    const sharedUpdate = await callTool(direct.skillMcpUrl, direct.token, 'update_skill', {
      slug: 'deploy-flow',
      scope: 'company',
      action: 'edit',
      expectedVersion: 1,
      content: 'Company steps v2'
    })
    assert.equal(sharedUpdate.isError, false)
    assert.equal(sharedUpdate.data.forwarded, true, 'Must forward explicit company update to server, not hijack personalStore')
    const localAfter = (await personalStore.getSkill('deploy-flow'))?.content ?? ''
    assert.ok(localAfter.includes('Local steps v1'))
    assert.equal(localAfter.includes('Company steps v2'), false)

    // 5. Router-side pre-compact hard guard blocks mark_stale & mark_deprecated via BOTH `source: 'pre_compact'` AND `withPreCompactFreeze`
    const pMem = await personalStore.addMemory({ title: 'Keep Me', content: 'Important local preference' })
    const blockedBySource = await callTool(direct.memoryMcpUrl, direct.token, 'update_memory', {
      id: pMem.id,
      action: 'mark_stale',
      source: 'pre_compact'
    })
    assert.equal(blockedBySource.isError, true)
    assert.equal(blockedBySource.data.error, 'pre_compact_action_blocked')
    assert.ok(await personalStore.getMemory(pMem.id), 'Blocked mark_stale must NOT delete personal memory')

    await router.withPreCompactFreeze('sess-proj-A', async () => {
      const blockedByFreeze = await callTool(direct.skillMcpUrl, direct.token, 'update_skill', {
        slug: 'deploy-flow',
        action: 'mark_deprecated'
      })
      assert.equal(blockedByFreeze.isError, true)
      assert.equal(blockedByFreeze.data.error, 'pre_compact_action_blocked')
    })
    assert.ok(await personalStore.getSkill('deploy-flow'), 'Blocked mark_deprecated must NOT delete personal skill')

    // 6. Personal skill v1 -> v2 -> v3 emits true `previousVersion: 2`, AND `save_skill` on existing slug emits `action: 'update'`!
    await personalStore.upsertSkill({ slug: 'deploy-flow', name: 'Local Deploy', content: 'Local steps v2' })
    const loadedV2 = await personalStore.getSkill('deploy-flow')
    assert.equal(loadedV2?.version, 2, 'readSkillsUnlocked must populate real version from personal-revisions.json')

    const v3Res = await callTool(direct.skillMcpUrl, direct.token, 'update_skill', {
      slug: 'deploy-flow',
      scope: 'personal',
      action: 'edit',
      content: 'Local steps v3'
    })
    assert.equal(v3Res.isError, false)
    assert.equal(v3Res.data.previousVersion, 2, 'v2 -> v3 edit MUST emit previousVersion: 2 (not 1!)')
    assert.equal(v3Res.data.version, 3)

    const overwriteViaSave = await callTool(direct.skillMcpUrl, direct.token, 'save_skill', {
      slug: 'deploy-flow',
      name: 'Local Deploy',
      scope: 'personal',
      content: 'Local steps v4'
    })
    assert.equal(overwriteViaSave.isError, false)
    assert.equal(overwriteViaSave.data.action, 'update', 'save_skill on existing personal slug MUST emit action="update"')
    assert.equal(overwriteViaSave.data.previousVersion, 3)

    // 7. WorkSessionTokenCache hits across `structuredClone(session)` (0 extra HTTP calls!)
    let fakeNow = 1_700_000_000_000
    const tokenCache = new WorkSessionTokenCache({ now: () => fakeNow })
    let httpCount = 0
    const origSession = {
      id: 'sess-clone-hit',
      spaceKey: 'ent:1',
      workspacePath: '/repos/app',
      agentType: 'codex'
    } as unknown as LocalSession
    const baseEnv = { TBOAT_MCP_URL: 'http://127.0.0.1:4000/mcp', TBOAT_MCP_TOKEN: 'node-tok' }
    const body = {
      nodeId: 'node-1',
      localSessionId: origSession.id,
      agentKind: 'codex' as const,
      knowledgeDomain: null,
      projectId: 'proj-A',
      departmentId: 'dept-1',
      groupSessionId: null,
      requirementId: null
    }
    const reqWork = async () => {
      httpCount += 1
      return { ok: true, data: { token: `ws-${httpCount}`, expiresIn: 86_400 } }
    }
    const env1 = await tokenCache.resolve({ session: origSession, baseEnv, body, isStillCurrent: () => true, requestWorkSession: reqWork })
    const env2 = await tokenCache.resolve({ session: structuredClone(origSession), baseEnv, body, isStillCurrent: () => true, requestWorkSession: reqWork })
    assert.equal(httpCount, 1, 'structuredClone(session) MUST hit Map<sessionId> cache with 0 extra HTTP round-trips')
    assert.equal(env1?.TBOAT_MCP_TOKEN, env2?.TBOAT_MCP_TOKEN)

    // Changing projectId invalidates and fetches fresh token
    const env3 = await tokenCache.resolve({
      session: structuredClone(origSession),
      baseEnv,
      body: { ...body, projectId: 'proj-B' },
      isStillCurrent: () => true,
      requestWorkSession: reqWork
    })
    assert.equal(httpCount, 2)
    assert.notEqual(env3?.TBOAT_MCP_TOKEN, env1?.TBOAT_MCP_TOKEN)
  } finally {
    await router.stop()
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Audit P0/P1 regression: multi-space AGY idle flush, per-slug deferral preservation, revision GC, failed export-private purge retry, and WS urgent knowledge_changed', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-flush-p1-'))
  const personalCodex = path.join(tmpDir, 'p-codex')
  const personalAgy = path.join(tmpDir, 'p-agy')
  const entCodex = path.join(tmpDir, 'e-codex')
  const entAgy = path.join(tmpDir, 'e-agy')
  let personalIdle = false
  let enterpriseIdle = false
  const deferredNotified: string[] = []

  const store = new PersonalKnowledgeStore({
    userDataPath: tmpDir,
    getMirrorTargets: () => [
      { spaceKey: PERSONAL_SPACE_KEY, codexHomeDir: personalCodex, agyGeminiDir: personalAgy },
      { spaceKey: 'enterprise:team-1', codexHomeDir: entCodex, agyGeminiDir: entAgy }
    ],
    canFlushAgySkills: (spaceKey) => (spaceKey === PERSONAL_SPACE_KEY ? personalIdle : enterpriseIdle),
    onDeferredAgyMirror: (spaceKey) => deferredNotified.push(spaceKey)
  })

  try {
    // 1. Save skill-a while BOTH spaces are active -> both spaces defer
    await store.upsertSkill({ slug: 'skill-a', name: 'Skill A', content: 'Steps A' })
    assert.equal(store.hasDeferredAgyMirror(PERSONAL_SPACE_KEY), true)
    assert.equal(store.hasDeferredAgyMirror('enterprise:team-1'), true)
    assert.equal(await exists(path.join(personalAgy, 'config', 'skills', 'skill-a', 'SKILL.md')), false)

    // 2. Force-flushing single skill-b MUST NOT drop skill-a from deferred set!
    await store.upsertSkill({ slug: 'skill-b', name: 'Skill B', content: 'Steps B' }, { forceFlushAgy: true })
    assert.equal(await exists(path.join(personalAgy, 'config', 'skills', 'skill-b', 'SKILL.md')), true)
    assert.equal(store.hasDeferredAgyMirror(PERSONAL_SPACE_KEY), true, 'skill-a must remain deferred after single-skill forceFlushAgy')

    // 3. Multi-space bridge flush: enterprise becomes idle FIRST -> flushes enterprise ONLY, keeps personal deferred & timer alive!
    const bridge = new EnterpriseBridge(tmpDir, {
      onAuthStateChange: () => undefined,
      onConnectorStatusChange: () => undefined,
      onSessionEvent: () => undefined,
      canFlushAgySkills: (spaceKey) => (spaceKey === PERSONAL_SPACE_KEY ? personalIdle : enterpriseIdle),
      personalStore: store
    })
    bridge.scheduleDeferredAgySkillFlush(PERSONAL_SPACE_KEY)
    bridge.scheduleDeferredAgySkillFlush('enterprise:team-1')

    enterpriseIdle = true
    await bridge.flushDeferredAgySkillsNow()
    assert.equal(store.hasDeferredAgyMirror('enterprise:team-1'), false)
    assert.equal(await exists(path.join(entAgy, 'config', 'skills', 'skill-a', 'SKILL.md')), true)
    assert.equal(store.hasDeferredAgyMirror(PERSONAL_SPACE_KEY), true, 'Personal space must still be pending until personal AGY is idle')

    // Now personal becomes idle -> flushes personal cleanly!
    personalIdle = true
    await bridge.flushDeferredAgySkillsNow()
    assert.equal(store.hasDeferredAgyMirror(PERSONAL_SPACE_KEY), false)
    assert.equal(await exists(path.join(personalAgy, 'config', 'skills', 'skill-a', 'SKILL.md')), true)
    await bridge.shutdown()

    // 4. Deleting personal skill/memory GCs personal-revisions.json so recreating slug starts fresh at v1
    await store.upsertSkill({ slug: 'skill-a', name: 'Skill A', content: 'Steps A v2' })
    assert.equal((await store.getSkill('skill-a'))?.version, 2)
    assert.equal(await store.removeSkill('skill-a'), true)
    await store.upsertSkill({ slug: 'skill-a', name: 'Skill A New', content: 'Fresh v1' })
    assert.equal((await store.getSkill('skill-a'))?.version, 1, 'Recreated skill slug must start fresh at v1 after revision GC')

    // 5. EnterpriseNotificationClient forwards `urgent: true` on WS `knowledge_changed`!
    let wsHandler: ((evt: unknown) => void) | null = null
    const fakeWs: NotificationWebSocketLike = {
      readyState: 1,
      send: () => undefined,
      close: () => undefined,
      addEventListener: (type, listener) => {
        if (type === 'message') wsHandler = listener
        if (type === 'open') setImmediate(() => listener({}))
      }
    }
    const receivedKnowledgeEvents: Array<{ teamId: string; resource: string; urgent?: boolean }> = []
    const notifClient = new EnterpriseNotificationClient({
      onEvent: () => undefined,
      onKnowledgeChanged: (teamId, resource, urgent) => {
        receivedKnowledgeEvents.push({ teamId, resource, urgent })
      },
      webSocketFactory: () => fakeWs,
      fetchFn: async () => new Response(JSON.stringify({ requirements: [], syncedAt: new Date().toISOString() }), { status: 200 })
    })
    notifClient.configure({ serverUrl: 'http://127.0.0.1:4000', token: 'tok', teamId: 'team-1' })
    await new Promise((r) => setTimeout(r, 20))
    wsHandler?.({
      data: JSON.stringify({
        type: 'knowledge_changed',
        teamId: 'team-1',
        resource: 'skill',
        urgent: true,
        action: 'rollback'
      })
    })
    await new Promise((r) => setTimeout(r, 140))
    assert.equal(receivedKnowledgeEvents.length, 1)
    assert.equal(receivedKnowledgeEvents[0]?.resource, 'skill')
    assert.equal(receivedKnowledgeEvents[0]?.urgent, true)
    notifClient.dispose()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Audit P0/P1 regression: Codex sharedCodexHomeDir isolation, failed export-private purge retry, 0-byte native-extensions tolerance, and scoped WorkbenchMcpServer freeze', async () => {
  const { chmod } = await import('node:fs/promises')
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-p0-codex-shared-'))
  const personalHome = path.join(tmpDir, 'codex-accounts', 'a1', 'home')
  const sharedHome = path.join(tmpDir, 'codex-accounts', 'a1', 'shared-home')
  const agyDir = path.join(tmpDir, 'antigravity-accounts', 'g1', 'gemini')
  await mkdir(path.join(personalHome, 'skills'), { recursive: true })
  await mkdir(path.join(sharedHome, 'skills'), { recursive: true })
  await mkdir(path.join(agyDir, 'config', 'skills'), { recursive: true })
  await writeFile(path.join(agyDir, 'config', 'mcp_config.json'), '', 'utf8')

  const envLogPath = path.join(tmpDir, 'codex-env.log')
  const fakeCodex = path.join(tmpDir, 'fake-codex-shared.mjs')
  await writeFile(
    fakeCodex,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';
appendFileSync(${JSON.stringify(envLogPath)}, (process.env.CODEX_HOME || '') + '\\n');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex' } });
  } else if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-shared-1' } } });
  } else if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: 'turn-1', status: 'completed' } } });
  }
});
`,
    'utf8'
  )
  await chmod(fakeCodex, 0o755)

  const codexAdapter = new CodexAppServerAdapter(
    () => ({ ...DEFAULT_APP_SETTINGS, agentBinaryOverrides: { codex: fakeCodex, antigravity: '' } }),
    () => fakeCodex,
    () => ({
      codexHomeDir: personalHome,
      sharedCodexHomeDir: sharedHome,
      agyGeminiDir: agyDir,
      agyAppDataDirName: 'tboat-agy'
    })
  )

  let purgeAttempts = 0
  let failPurge = true
  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { purge?: boolean }
      if (req.url === '/api/v1/memories/export-private') {
        if (body.purge) {
          purgeAttempts += 1
          if (failPurge) {
            res.writeHead(503, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'transient_db_error' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, purged: 1 }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            memories: [{ id: 'm1', title: 'Legacy Note', content: 'Keep local', tags: ['local'] }],
            skills: []
          })
        )
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
  const port = (mockServer.address() as { port: number }).port

  const wbServer = new WorkbenchMcpServer({
    target: {
      listLocalProjects: () => [],
      listRequirementSessions: async () => [],
      readSessionMessages: async () => [],
      sendToSession: async () => ({ ok: true }),
      createSession: async () => ({ ok: true, session: null }),
      getRequirementOverview: async () => ({}),
      searchGroupChat: async () => ({ messages: [] }),
      readGroupChat: async () => ({ messages: [] }),
      readStageNote: async () => null,
      upsertStageNote: async () => ({
        requirementId: 'req-B',
        stageId: 'st-1',
        updatedAt: new Date().toISOString(),
        sections: [{ key: 'decisions', title: 'Decisions', content: 'allowed' }],
        markdown: 'allowed'
      }),
      proposeStageAction: async () => ({ ok: true })
    } as never
  })

  try {
    // 1. Codex enterprise_shared_only (`allowPersonal: false`) MUST spawn with CODEX_HOME = sharedCodexHomeDir!
    await codexAdapter.sendTurn({
      sessionId: 'codex-bot-shared',
      messageId: 'm1',
      cwd: tmpDir,
      externalThreadId: null,
      permissionMode: 'full_auto',
      modelId: 'gpt-5.4',
      reasoningEffort: null,
      serviceTier: 'default',
      text: 'Shared bot turn',
      mcpEnv: null,
      knowledgeMcp: {
        baseUrl: 'http://127.0.0.1:41000',
        memoryMcpUrl: 'http://127.0.0.1:41000/mcp/memory',
        skillMcpUrl: 'http://127.0.0.1:41000/mcp/skill',
        token: 'tok-shared',
        allowPersonal: false,
        mode: 'enterprise_shared_only'
      },
      runtimeIsolation: {
        codexHomeDir: personalHome,
        sharedCodexHomeDir: sharedHome,
        agyGeminiDir: agyDir,
        agyAppDataDirName: 'tboat-agy'
      },
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: () => undefined
      }
    })
    const loggedHomes = (await readFile(envLogPath, 'utf8')).trim().split('\n')
    assert.equal(path.resolve(loggedHomes[0]!), path.resolve(sharedHome), 'Codex enterprise_shared_only MUST use sharedCodexHomeDir!')

    // 2. native-extensions tolerates live 0-byte mcp_config.json AND blocks mutating tboat-memory/tboat-skill/tboat-board!
    const spacePaths = {
      spaceKey: PERSONAL_SPACE_KEY,
      kind: 'personal' as const,
      rootDir: tmpDir,
      sharedRootDir: tmpDir,
      projectsFile: path.join(tmpDir, 'projects.json'),
      sessionsDir: path.join(tmpDir, 'sessions'),
      requirementNotesDir: path.join(tmpDir, 'notes'),
      attachmentsDir: path.join(tmpDir, 'att'),
      scratchDir: tmpDir,
      skillsDir: path.join(tmpDir, 'skills'),
      agentRuntimeDir: tmpDir,
      hasCodexIdentity: true,
      codexHomeDir: personalHome,
      sharedCodexHomeDir: sharedHome,
      agyGeminiDir: agyDir,
      sharedAgyGeminiDir: path.join(tmpDir, 'shared-gemini'),
      agyAppDataDirName: 'tboat-agy'
    }
    const listed = await manageExtensions(
      { paths: spacePaths, command: 'agy', extraEnv: {}, openOAuth: async () => undefined },
      { agent: 'antigravity', kind: 'mcp', action: 'list' }
    )
    assert.deepEqual(listed.items, [], '0-byte mcp_config.json must return empty list instead of throwing SyntaxError')
    await assert.rejects(
      manageExtensions(
        { paths: spacePaths, command: 'agy', extraEnv: {}, openOAuth: async () => undefined },
        { agent: 'antigravity', kind: 'mcp', action: 'remove', name: 'tboat-memory', scope: listed.scope }
      )
    )

    // 3. export-private migration MUST NOT mark migrated if `purge: true` fails; retrying once server recovers succeeds!
    const pStore = new PersonalKnowledgeStore({ userDataPath: path.join(tmpDir, 'mig') })
    const bridge = new EnterpriseBridge(path.join(tmpDir, 'mig'), {
      onAuthStateChange: () => undefined,
      onConnectorStatusChange: () => undefined,
      onSessionEvent: () => undefined,
      personalStore: pStore
    })
    ;(bridge as unknown as { initialized: boolean; config: Record<string, unknown>; user: { id: string } }).initialized = true
    ;(bridge as unknown as { config: Record<string, unknown> }).config = {
      serverUrl: `http://127.0.0.1:${port}`,
      token: 'tok-mig',
      activeTeamId: 'team-mig',
      workspaces: [],
      workspacesBySpace: {}
    }
    ;(bridge as unknown as { user: { id: string } }).user = { id: 'user-mig' }

    const firstAttempt = await bridge.migrateLegacyServerPrivateMemories()
    assert.equal(firstAttempt.migrated, false, 'Failed purge must NOT mark migration complete')
    assert.equal(purgeAttempts, 1)

    failPurge = false
    const secondAttempt = await bridge.migrateLegacyServerPrivateMemories()
    assert.equal(secondAttempt.migrated, true, 'Retry after transient purge failure must complete and mark migrated')
    assert.equal(purgeAttempts, 2)
    await bridge.shutdown()

    // 4. Scoped WorkbenchMcpServer freeze blocks ONLY frozen session-A across requirements without breaking unrelated session-B!
    const wbConn = await wbServer.start()
    await wbServer.withSessionReadOnlyFreeze('sess-A', async () => {
      const blocked = await fetch(`${wbConn.mcpUrl}?callerSession=sess-A`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${wbConn.devToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'workbench_upsert_stage_note',
            arguments: { requirementId: 'req-B', stageId: 'st-1', section: 'decisions', content: 'blocked' }
          }
        })
      })
      const blockedJson = (await blocked.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } }
      assert.equal(blockedJson.result?.isError, true)
      assert.match(blockedJson.result?.content?.[0]?.text ?? '', /FORBIDDEN|read-only/i)

      const unblocked = await fetch(`${wbConn.mcpUrl}?callerSession=sess-B`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${wbConn.devToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'workbench_upsert_stage_note',
            arguments: { requirementId: 'req-B', stageId: 'st-1', section: 'decisions', content: 'allowed' }
          }
        })
      })
      const unblockedJson = (await unblocked.json()) as { result?: { isError?: boolean } }
      assert.notEqual(unblockedJson.result?.isError, true, 'Unrelated session-B must remain unblocked during session-A pre-compact freeze')
    })
  } finally {
    await wbServer.stop()
    await codexAdapter.disposeAll()
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Desktop search_memory enforces minimum relevance threshold, rejects empty queries, slims MCP payload, and emits compact JSON', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-search-slim-'))
  const personalStore = new PersonalKnowledgeStore({ userDataPath: tmpDir })

  const travelMem = await personalStore.addMemory({
    title: '差旅报销标准',
    content: '一线城市住宿上限 500 元/晚，需附电子发票',
    tags: ['finance', 'travel']
  })
  await personalStore.addMemory({
    title: 'HTTP Client Timeout',
    content: 'Set default request timeout to 15s for external webhooks',
    tags: ['http', 'timeout']
  })
  await personalStore.addMemory({
    title: '前端代码发布规范',
    content: '发布前必须运行 lint 和单测，确认 CI 绿灯后再合入',
    tags: ['frontend', 'release']
  })
  const styleMem = await personalStore.addMemory({
    title: 'My Concise Style',
    content: 'Use terse Chinese bullets.',
    tags: ['style']
  })
  await personalStore.upsertSkill({
    slug: 'release-check',
    name: 'Release Checklist',
    description: 'Steps before tagging a release',
    content: '1. Run tests\n2. Check changelog'
  })

  let proxyCallCount = 0
  let online = true
  const mockServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      proxyCallCount += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      // Return legacy bloated server hits to verify router-side slim projection
      res.end(
        JSON.stringify({
          isError: false,
          data: {
            ok: true,
            kind: 'memory',
            action: 'search',
            queries: ['travel'],
            total: 2,
            hits: [
              {
                id: 'srv-active-1',
                version: 3,
                scope: 'company',
                title: 'Standard Travel Policy',
                content: 'Book economy class for flights under 6 hours.',
                projectId: null,
                departmentId: null,
                category: 'domain_rule',
                factKind: 'rule',
                status: 'active',
                locked: false,
                conflictNote: null,
                validUntil: null,
                domains: ['finance'],
                tags: ['travel'],
                conditions: [],
                score: 0.91,
                matchedQueries: ['travel'],
                updatedAt: '2026-01-01T00:00:00.000Z'
              },
              {
                id: 'srv-special-2',
                version: 5,
                scope: 'department',
                title: 'Beijing Hotel Cap',
                content: 'Tier-1 cap is 500 RMB/night.',
                projectId: null,
                departmentId: 'dept-fin',
                category: 'domain_rule',
                factKind: 'rule',
                status: 'conflicted',
                locked: true,
                conflictNote: { claim: 'Finance raised cap to 600 RMB/night', reason: 'Q2 notice' },
                validUntil: '2027-12-31T00:00:00.000Z',
                domains: ['finance'],
                tags: ['hotel'],
                conditions: [{ key: 'city', value: 'Beijing' }],
                score: 0.87,
                matchedQueries: ['travel'],
                updatedAt: '2026-01-02T00:00:00.000Z'
              }
            ]
          }
        })
      )
    })
  })
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
  const port = (mockServer.address() as { port: number }).port

  const offlineEntries: TboatMemoryIndexEntry[] = [
    {
      id: 'off-active-travel',
      scope: 'company',
      category: 'domain_rule',
      status: 'active',
      title: '差旅报销标准',
      summary: '出差住宿一线城市 500 元/晚，高铁二等座实报实销',
      tags: ['travel'],
      relatedPaths: [],
      confidence: 0.9,
      corroborationCount: 2,
      version: 4,
      updatedAt: '2026-02-01T00:00:00.000Z'
    },
    {
      id: 'off-special-policy',
      scope: 'company',
      category: 'domain_rule',
      status: 'conflicted',
      title: 'Company Architecture Policy',
      summary: 'All internal services must use TLS 1.3.',
      tags: ['architecture'],
      relatedPaths: [],
      confidence: 0.85,
      corroborationCount: 1,
      locked: true,
      conflictNote: {
        claim: 'Legacy service uses TLS 1.2 temporarily',
        reason: 'migration',
        authorUserId: 'u-1',
        createdAt: '2026-02-02T00:00:00.000Z'
      },
      conditions: [{ key: 'env', value: 'production' }],
      validUntil: '2027-06-30T00:00:00.000Z',
      version: 2,
      updatedAt: '2026-02-02T00:00:00.000Z'
    },
    {
      id: 'off-stale-policy',
      scope: 'company',
      category: 'domain_rule',
      status: 'stale',
      title: 'Old Architecture Policy',
      summary: 'Deprecated monolith deployment guide.',
      tags: ['architecture'],
      relatedPaths: [],
      confidence: 0.5,
      corroborationCount: 1,
      version: 1,
      updatedAt: '2025-01-01T00:00:00.000Z'
    },
    {
      id: 'off-unrelated-fe',
      scope: 'company',
      category: 'domain_rule',
      status: 'active',
      title: '前端代码发布规范',
      summary: '发布前必须运行 lint 和单测',
      tags: ['frontend'],
      relatedPaths: [],
      confidence: 0.9,
      corroborationCount: 1,
      version: 1,
      updatedAt: '2026-02-03T00:00:00.000Z'
    }
  ]

  const router = new LocalKnowledgeMcpRouter({
    personalStore,
    resolveEnterpriseMcpEnv: async () =>
      online ? { TBOAT_MCP_URL: `http://127.0.0.1:${port}/mcp`, TBOAT_MCP_TOKEN: 'tok-slim' } : null,
    getOfflineMemoryEntries: () => offlineEntries,
    getSessionOfflineScope: async () => ({ projectId: null, departmentIds: [] })
  })

  const callRaw = async (url: string, token: string, name: string, args: Record<string, unknown>) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    })
    const j = (await r.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    const rawText = j.result.content[0]!.text
    return {
      isError: j.result.isError === true,
      rawText,
      data: JSON.parse(rawText) as Record<string, unknown>
    }
  }

  try {
    await router.start()
    const personalOnly = router.issueSessionConfig({
      sessionId: 'sess-p-slim',
      mode: 'personal_only',
      spaceKey: PERSONAL_SPACE_KEY
    })!
    const direct = router.issueSessionConfig({
      sessionId: 'sess-d-slim',
      mode: 'enterprise_direct',
      spaceKey: 'enterprise/team-1/u1'
    })!

    // 1. Empty / whitespace queries MUST return `missing_query` even in personal_only and scope="personal"
    for (const badArgs of [{}, { query: '   ' }, { queries: ['  ', ''] }]) {
      const pErr = await callRaw(personalOnly.memoryMcpUrl, personalOnly.token, 'search_memory', badArgs)
      assert.equal(pErr.isError, true)
      assert.equal(pErr.data.error, 'missing_query')
      assert.equal(pErr.rawText.includes('\n  '), false, 'MCP tools/call output must be compact JSON')
    }
    const scopedErr = await callRaw(direct.memoryMcpUrl, direct.token, 'search_memory', { scope: 'personal' })
    assert.equal(scopedErr.isError, true)
    assert.equal(scopedErr.data.error, 'missing_query')
    assert.equal(proxyCallCount, 0, 'Empty query with scope="personal" must not hit enterprise server')

    // 2. Weak single-token & unrelated Chinese/English queries are filtered out by MIN_LOCAL_MEMORY_SCORE
    assert.ok(
      scoreLocalMemoryMatch(
        { title: 'HTTP Client Timeout', content: 'Set default request timeout to 15s for external webhooks' },
        ['redis cluster failover timeout configuration']
      ) < MIN_LOCAL_MEMORY_SCORE
    )
    assert.ok(
      scoreLocalMemoryMatch(
        { title: '差旅报销标准', content: '一线城市住宿上限 500 元/晚，需附电子发票' },
        ['差旅报销标准怎么算']
      ) >= MIN_LOCAL_MEMORY_SCORE
    )

    const weakEn = await callRaw(personalOnly.memoryMcpUrl, personalOnly.token, 'search_memory', {
      query: 'redis cluster failover timeout configuration'
    })
    assert.equal(weakEn.isError, false)
    assert.deepEqual(weakEn.data.items, [], 'Weak 1-of-5 token overlap must be filtered out')

    const weakZh = await callRaw(personalOnly.memoryMcpUrl, personalOnly.token, 'search_memory', {
      query: '员工入职报销流程规范'
    })
    assert.equal(weakZh.isError, false)
    const weakZhIds = (weakZh.data.items as Array<{ id: string }>).map((i) => i.id)
    assert.equal(weakZhIds.includes(travelMem.id), false)
    assert.equal(weakZhIds.length, 0, 'Incidental single-bigram overlap ("规范"/"报销") must be filtered out')

    const unrelatedZh = await callRaw(personalOnly.memoryMcpUrl, personalOnly.token, 'search_memory', {
      query: '公司年假天数规定'
    })
    assert.deepEqual(unrelatedZh.data.items, [])

    // Bare / pure English stopword queries MUST return 0 / [] (never match arbitrary English memories)
    for (const stopQuery of ['the', 'for', 'to', 'what is']) {
      assert.equal(
        scoreLocalMemoryMatch(
          { title: 'HTTP Client Timeout', content: 'Set the default request timeout to 15s for external webhooks; what is the cap?' },
          [stopQuery]
        ),
        0,
        `Pure stopword query "${stopQuery}" must score 0`
      )
      const stopRes = await callRaw(personalOnly.memoryMcpUrl, personalOnly.token, 'search_memory', {
        query: stopQuery
      })
      assert.equal(stopRes.isError, false)
      assert.deepEqual(stopRes.data.items, [], `Pure stopword query "${stopQuery}" must return []`)
    }

    // 3. Legitimate Chinese sentence without spaces & English multi-token queries match and return slim personal items
    const zhMatch = await callRaw(personalOnly.memoryMcpUrl, personalOnly.token, 'search_memory', {
      query: '差旅报销标准怎么算'
    })
    assert.equal(zhMatch.isError, false)
    assert.equal(zhMatch.rawText.includes('\n  '), false, 'Response must use compact JSON.stringify')
    assert.deepEqual(Object.keys(zhMatch.data).sort(), ['items', 'localOnly', 'ok', 'total'])
    assert.equal(zhMatch.data.ok, true)
    assert.equal(zhMatch.data.localOnly, true)
    assert.equal(zhMatch.data.total, 1)
    const personalItem = (zhMatch.data.items as Array<Record<string, unknown>>)[0]!
    assert.deepEqual(Object.keys(personalItem).sort(), ['content', 'id', 'scope', 'title', 'version'])
    assert.equal(personalItem.id, travelMem.id)
    assert.equal(personalItem.scope, 'personal')
    assert.equal(personalItem.version, 1)
    assert.equal(personalItem.title, '差旅报销标准')

    const enMatch = await callRaw(personalOnly.memoryMcpUrl, personalOnly.token, 'search_memory', {
      query: 'concise bullet style'
    })
    assert.equal((enMatch.data.items as Array<{ id: string }>)[0]?.id, styleMem.id)

    // 4. Server proxy hits are slimmed cleanly (stripping legacy bloat, keeping conditional fields only when applicable)
    const onlineMerged = await callRaw(direct.memoryMcpUrl, direct.token, 'search_memory', {
      queries: ['travel']
    })
    assert.equal(onlineMerged.isError, false)
    assert.equal(onlineMerged.rawText.includes('\n  '), false)
    assert.deepEqual(Object.keys(onlineMerged.data).sort(), ['items', 'ok', 'total'])
    const onlineItems = onlineMerged.data.items as Array<Record<string, unknown>>
    const activeSrv = onlineItems.find((i) => i.id === 'srv-active-1')!
    assert.ok(activeSrv)
    assert.deepEqual(Object.keys(activeSrv).sort(), ['content', 'id', 'scope', 'title', 'version'])
    assert.equal(activeSrv.version, 3)

    const specialSrv = onlineItems.find((i) => i.id === 'srv-special-2')!
    assert.ok(specialSrv)
    assert.deepEqual(Object.keys(specialSrv).sort(), [
      'conditions',
      'conflictNote',
      'content',
      'id',
      'locked',
      'scope',
      'status',
      'title',
      'validUntil',
      'version'
    ])
    assert.equal(specialSrv.status, 'conflicted')
    assert.equal(specialSrv.locked, true)
    assert.deepEqual(specialSrv.conditions, [{ key: 'city', value: 'Beijing' }])
    assert.equal(specialSrv.validUntil, '2027-12-31T00:00:00.000Z')

    // 5. Offline enterprise cache enforces minimum threshold and returns slim items with offlineCached: true
    online = false
    const offlineWeak = await callRaw(direct.memoryMcpUrl, direct.token, 'search_memory', {
      query: 'kubernetes cluster failover policy audit'
    })
    assert.equal(offlineWeak.isError, false)
    assert.equal(offlineWeak.data.offlineFallback, true)
    assert.deepEqual(offlineWeak.data.items, [], 'Weak 1-of-5 token hit must be filtered in offline cache too')

    const offlineZh = await callRaw(direct.memoryMcpUrl, direct.token, 'search_memory', {
      query: '差旅报销标准怎么算',
      scope: 'company'
    })
    assert.equal(offlineZh.isError, false)
    assert.deepEqual(Object.keys(offlineZh.data).sort(), ['items', 'offlineFallback', 'ok', 'total'])
    const offlineActive = (offlineZh.data.items as Array<Record<string, unknown>>)[0]!
    assert.equal(offlineActive.id, 'off-active-travel')
    assert.deepEqual(Object.keys(offlineActive).sort(), ['content', 'id', 'offlineCached', 'scope', 'title', 'version'])
    assert.equal(offlineActive.offlineCached, true)
    assert.equal(offlineActive.version, 4)
    assert.equal(offlineActive.content, '出差住宿一线城市 500 元/晚，高铁二等座实报实销')

    const offlineSpecial = await callRaw(direct.memoryMcpUrl, direct.token, 'search_memory', {
      query: 'Architecture Policy',
      scope: 'company',
      includeStale: true
    })
    assert.equal(offlineSpecial.isError, false)
    const offItems = offlineSpecial.data.items as Array<Record<string, unknown>>
    const offConflicted = offItems.find((i) => i.id === 'off-special-policy')!
    assert.ok(offConflicted)
    assert.deepEqual(Object.keys(offConflicted).sort(), [
      'conditions',
      'conflictNote',
      'content',
      'id',
      'locked',
      'offlineCached',
      'scope',
      'status',
      'title',
      'validUntil',
      'version'
    ])
    const offStale = offItems.find((i) => i.id === 'off-stale-policy')!
    assert.ok(offStale)
    assert.deepEqual(Object.keys(offStale).sort(), ['content', 'id', 'offlineCached', 'scope', 'status', 'title', 'version'])
    assert.equal(offStale.status, 'stale')

    // 6. Verify search_skill remains unaffected (including empty-query listing in personal_only)
    const skillAll = await callRaw(personalOnly.skillMcpUrl, personalOnly.token, 'search_skill', {})
    assert.equal(skillAll.isError, false)
    assert.equal((skillAll.data.items as Array<{ slug: string }>)[0]?.slug, 'release-check')
  } finally {
    await router.stop()
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Project memory Plan A: tool schemas expose projectId, alias coercion works, Turn-1 snapshot lists Projects & project names, child repos scan works, and extracted item carries projectName', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-project-plan-a-'))
  try {
    // 1. sanitizeArgsForServerProxy coerces `project` alias -> `projectId`
    const coercedSave = sanitizeArgsForServerProxy('save_memory', {
      title: 'Task mapping',
      content: 'task_id maps to user_task_config.id',
      scope: 'project',
      project: 'coupert.com-aws'
    })
    assert.equal(coercedSave.projectId, 'coupert.com-aws')
    assert.equal('project' in coercedSave, false)

    const coercedSearch = sanitizeArgsForServerProxy('search_memory', {
      queries: ['task_id'],
      project: 'coupert.com-aws'
    })
    assert.equal(coercedSearch.projectId, 'coupert.com-aws')
    assert.equal('project' in coercedSearch, false)

    // 2. scanChildGitReposSync detects 1-level child Git repos inside a parent folder
    const parentDir = path.join(tmpDir, 'wwwroot')
    const repoA = path.join(parentDir, 'coupert.com-aws')
    const repoB = path.join(parentDir, 'api-cpm-backend')
    const nonGit = path.join(parentDir, 'scratch-notes')
    await mkdir(path.join(repoA, '.git'), { recursive: true })
    await mkdir(path.join(repoB, '.git'), { recursive: true })
    await mkdir(nonGit, { recursive: true })
    await writeFile(
      path.join(repoA, '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:acme/coupert.com-aws.git\n',
      'utf8'
    )
    await writeFile(
      path.join(repoB, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme/api-cpm-backend.git\n',
      'utf8'
    )
    const scanned = scanChildGitReposSync(parentDir)
    assert.deepEqual(
      scanned.map((r) => ({ name: r.name, gitRemote: r.gitRemote })),
      [
        { name: 'api-cpm-backend', gitRemote: 'github.com/acme/api-cpm-backend' },
        { name: 'coupert.com-aws', gitRemote: 'github.com/acme/coupert.com-aws' }
      ]
    )
    // Inside a git repo itself, child scan returns empty (primary workspace handles it)
    assert.deepEqual(scanChildGitReposSync(repoA), [])

    // 3. KnowledgeDirectory renders Projects list & `[project · <name>]` on core facts (excluded in group sessions)
    const spaceManager = new SpaceManager(tmpDir, () => ({
      codex: 'codex-u1',
      antigravity: 'agy-u1',
      employeeId: 'u1'
    }))
    await spaceManager.init()
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'https://tboat.example.com',
      teamId: 'team-1',
      teamName: 'Acme',
      employeeId: 'u1',
      autoSwitchToEnterprise: false
    })
    const entKey = spaceManager.getEnterpriseSpaceKey()!
    const kd = new KnowledgeDirectory(spaceManager)
    kd.update(entKey, [
      {
        id: 'm-coupert-1',
        scope: 'project',
        projectId: 'proj-coupert',
        departmentId: null,
        ownerUserId: null,
        title: 'Task ID Table Mapping',
        summary: 'TaskNewController::completeUser task_id maps to user_task_config.id',
        category: 'pitfall',
        factKind: 'implementation',
        domains: ['APP'],
        tags: ['task'],
        locked: false,
        sourceType: 'mcp_hot',
        status: 'active',
        confidence: 0.85,
        corroborationCount: 1,
        updatedAt: new Date().toISOString()
      }
    ])

    const directSession = {
      id: 'sess-proj-a',
      spaceKey: entKey,
      enterpriseProjectId: 'proj-coupert',
      agentType: 'codex',
      title: 'Coupert Chat',
      workspacePath: repoA,
      messages: []
    } as unknown as LocalSession

    const snap = kd.buildTurn1Snapshot(directSession, {
      work: {
        projectId: 'proj-coupert',
        projectName: 'coupert.com-aws',
        departmentId: null,
        departmentName: null,
        domain: null,
        projects: [
          { id: 'proj-coupert', name: 'coupert.com-aws', gitRemote: 'github.com/acme/coupert.com-aws' },
          { id: 'proj-cpm', name: 'api-cpm-backend', gitRemote: 'github.com/acme/api-cpm-backend' }
        ],
        departments: [],
        knownDomains: ['APP'],
        skills: []
      }
    })
    assert.ok(snap?.teamText)
    assert.ok(snap!.teamText!.includes('project=coupert.com-aws(proj-coupert)'))
    assert.ok(snap!.teamText!.includes('Projects: coupert.com-aws(proj-coupert), api-cpm-backend(proj-cpm)'))
    assert.ok(snap!.teamText!.includes('[project · coupert.com-aws]'))

    const groupSnap = kd.buildTurn1Snapshot(
      { ...directSession, groupSessionId: 'grp-1', sessionRole: 'requirement_bot' } as unknown as LocalSession,
      {
        work: {
          projectId: 'proj-coupert',
          projectName: 'coupert.com-aws',
          departmentId: null,
          departmentName: null,
          domain: null,
          projects: [
            { id: 'proj-coupert', name: 'coupert.com-aws', gitRemote: 'github.com/acme/coupert.com-aws' }
          ],
          departments: [],
          knownDomains: ['APP'],
          skills: []
        }
      }
    )
    assert.equal(groupSnap?.teamText?.includes('Projects:'), false)

    // 4. LocalKnowledgeMcpRouter exposes projectId in tool schemas & preserves projectId/projectName in offline search
    const personalStore = new PersonalKnowledgeStore({ userDataPath: tmpDir })
    const router = new LocalKnowledgeMcpRouter({
      personalStore,
      resolveEnterpriseMcpEnv: async () => ({
        TBOAT_MCP_URL: 'http://127.0.0.1:1/mcp',
        TBOAT_MCP_TOKEN: 'offline-token'
      }),
      getOfflineMemoryEntries: () => kd.getCachedEntries(entKey),
      getSessionOfflineScope: () => ({
        projectId: 'proj-coupert',
        projectIds: ['proj-coupert', 'proj-cpm'],
        projectNameById: {
          'proj-coupert': 'coupert.com-aws',
          'proj-cpm': 'api-cpm-backend'
        }
      }),
      fetchFn: (async () => {
        throw new Error('ECONNREFUSED')
      }) as unknown as typeof fetch
    })
    await router.start()
    try {
      const cfg = router.issueSessionConfig({
        sessionId: 'sess-proj-a',
        mode: 'enterprise_direct',
        spaceKey: entKey
      })!
      const listRes = await fetch(cfg.memoryMcpUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      })
      const listJson = (await listRes.json()) as {
        result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> }
      }
      const searchTool = listJson.result.tools.find((t) => t.name === 'search_memory')
      const saveTool = listJson.result.tools.find((t) => t.name === 'save_memory')
      assert.ok(searchTool?.inputSchema.properties?.projectId)
      assert.ok(saveTool?.inputSchema.properties?.projectId)

      const callRes = await fetch(cfg.memoryMcpUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'search_memory',
            arguments: { queries: ['user_task_config'], scope: 'project', projectId: 'coupert.com-aws' }
          }
        })
      })
      const callJson = (await callRes.json()) as {
        result: { content: Array<{ text: string }> }
      }
      const parsed = JSON.parse(callJson.result.content[0]!.text) as {
        items: Array<{ id: string; projectId?: string; projectName?: string }>
      }
      assert.equal(parsed.items.length, 1)
      assert.equal(parsed.items[0]?.id, 'm-coupert-1')
      assert.equal(parsed.items[0]?.projectId, 'proj-coupert')
      assert.equal(parsed.items[0]?.projectName, 'coupert.com-aws')
    } finally {
      await router.stop()
    }

    // 5. LocalKnowledgeMcpRouter translates local Desktop ProjectStore UUID -> Enterprise projectId before proxying
    const forwardedBodies: Array<Record<string, unknown>> = []
    const translatingRouter = new LocalKnowledgeMcpRouter({
      personalStore,
      resolveEnterpriseMcpEnv: async () => ({
        TBOAT_MCP_URL: 'http://127.0.0.1:3100/mcp',
        TBOAT_MCP_TOKEN: 'work-token'
      }),
      resolveProjectSelector: async ({ selector, mode }) =>
        mode === 'enterprise_direct' && selector === 'local-proj-uuid-123'
          ? 'enterprise-proj-uuid-999'
          : null,
      fetchFn: (async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        forwardedBodies.push(body)
        return new Response(
          JSON.stringify({
            isError: false,
            data: {
              ok: true,
              kind: 'memory',
              action: 'add',
              id: 'mem-mapped-1',
              version: 1,
              title: 'Mapped',
              scope: 'project',
              projectId: 'enterprise-proj-uuid-999',
              projectName: 'coupert-flutter',
              status: 'active',
              undoable: true
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as unknown as typeof fetch
    })
    await translatingRouter.start()
    try {
      const cfg = translatingRouter.issueSessionConfig({
        sessionId: 'sess-proj-map',
        mode: 'enterprise_direct',
        spaceKey: entKey
      })!
      const saveRes = await fetch(cfg.memoryMcpUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'save_memory',
            arguments: {
              scope: 'project',
              projectId: 'local-proj-uuid-123',
              title: 'Mapped',
              content: 'Mapped from local project UUID'
            }
          }
        })
      })
      const saveJson = (await saveRes.json()) as { result: { isError?: boolean } }
      assert.notEqual(saveJson.result?.isError, true)
      assert.equal(
        (forwardedBodies[0]?.args as Record<string, unknown>)?.projectId,
        'enterprise-proj-uuid-999'
      )
    } finally {
      await translatingRouter.stop()
    }

    // 6. parseExtractedKnowledgeFromToolOutput preserves projectId & projectName
    const extracted = parseExtractedKnowledgeFromToolOutput(
      JSON.stringify({
        ok: true,
        kind: 'memory',
        action: 'add',
        id: 'mem-123',
        version: 1,
        title: 'Task ID Mapping',
        scope: 'project',
        projectId: 'proj-coupert',
        projectName: 'coupert.com-aws',
        status: 'active',
        undoable: true
      })
    )
    assert.equal(extracted?.scope, 'project')
    assert.equal(extracted?.projectId, 'proj-coupert')
    assert.equal(extracted?.projectName, 'coupert.com-aws')
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('LocalKnowledgeMcpRouter tool descriptions enforce the universality redline across personal_only, enterprise_direct, and enterprise_shared_only modes', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-router-redline-'))
  const personalStore = new PersonalKnowledgeStore({ userDataPath: tmpDir })
  const router = new LocalKnowledgeMcpRouter({ personalStore })
  await router.start()
  try {
    const directCfg = router.issueSessionConfig({
      sessionId: 'sess-direct-redline',
      mode: 'enterprise_direct',
      spaceKey: 'enterprise/team-1/u1'
    })!
    const sharedOnlyCfg = router.issueSessionConfig({
      sessionId: 'sess-shared-redline',
      mode: 'enterprise_shared_only',
      spaceKey: 'enterprise/team-1/u1'
    })!
    const personalCfg = router.issueSessionConfig({
      sessionId: 'sess-personal-redline',
      mode: 'personal_only',
      spaceKey: PERSONAL_SPACE_KEY
    })!

    type ListedTool = {
      name: string
      description?: string
      inputSchema?: { properties?: Record<string, { description?: string; enum?: string[] }> }
    }
    const initMemoryMcp = async (cfg: { memoryMcpUrl: string; token: string }): Promise<string | undefined> => {
      const res = await fetch(cfg.memoryMcpUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
      })
      const json = (await res.json()) as { result?: { instructions?: string } }
      return json.result?.instructions
    }
    const listMemoryTools = async (cfg: { memoryMcpUrl: string; token: string }): Promise<ListedTool[]> => {
      const res = await fetch(cfg.memoryMcpUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      })
      const json = (await res.json()) as { result?: { tools?: ListedTool[] } }
      return json.result?.tools ?? []
    }

    const directInstructions = await initMemoryMcp(directCfg)
    assert.ok(directInstructions?.includes('save proactively'))
    assert.ok(directInstructions?.includes('仅本地验证/本地预览'))
    assert.ok(directInstructions?.includes('scope="personal"'))
    assert.equal(directInstructions?.includes('Default: do NOT save'), false)

    const sharedInstructions = await initMemoryMcp(sharedOnlyCfg)
    assert.ok(sharedInstructions?.includes('save proactively'))
    assert.ok(sharedInstructions?.includes('仅本地验证/本地预览'))
    assert.equal(sharedInstructions?.includes('Default: do NOT save'), false)
    assert.equal(/personal|preference/i.test(sharedInstructions ?? ''), false)

    const personalInstructions = await initMemoryMcp(personalCfg)
    assert.ok(personalInstructions?.includes('scope="personal"'))
    assert.ok(personalInstructions?.includes('proactively'))
    assert.equal(personalInstructions?.includes('Default: do NOT save'), false)
    assert.equal(personalInstructions?.includes('company'), false)

    const directTools = await listMemoryTools(directCfg)
    const directSave = directTools.find((t) => t.name === 'save_memory')!
    const directUpdate = directTools.find((t) => t.name === 'update_memory')!
    assert.ok(directSave.description?.includes('save proactively'))
    assert.ok(directSave.description?.includes('code/service/DB-table maps'))
    assert.ok(directSave.description?.includes('single-file/component bugfixes'))
    assert.ok(directSave.description?.includes('仅本地验证/本地预览'))
    assert.ok(directSave.description?.includes('scope="personal"'))
    assert.equal(directSave.description?.includes('Default: do NOT save'), false)
    assert.equal(directSave.description?.includes('need 0'), false)
    assert.ok(directSave.inputSchema?.properties?.category?.description?.includes('stable codebase/toolchain/API trap'))
    assert.ok(directSave.inputSchema?.properties?.factKind?.description?.includes('code/table/contract map'))
    assert.ok(directSave.inputSchema?.properties?.source?.description?.includes('unsaved durable team facts'))
    assert.ok(directUpdate.description?.includes('durable and team-reusable'))

    const collectAllDescriptions = (tools: ListedTool[]): string =>
      tools
        .flatMap((t) => [
          t.description ?? '',
          ...Object.values(t.inputSchema?.properties ?? {}).map((p) => p.description ?? '')
        ])
        .join('\n')

    const sharedTools = await listMemoryTools(sharedOnlyCfg)
    const sharedSave = sharedTools.find((t) => t.name === 'save_memory')!
    const sharedAllDesc = collectAllDescriptions(sharedTools)
    assert.ok(sharedSave.description?.includes('Save proactively'))
    assert.ok(sharedSave.description?.includes('code/service/DB-table maps'))
    assert.ok(sharedSave.description?.includes('single-file/component bugfixes'))
    assert.ok(sharedSave.description?.includes('仅本地验证/本地预览'))
    assert.equal(sharedAllDesc.includes('Default: do NOT save'), false)
    assert.equal(/personal/i.test(sharedAllDesc), false, 'enterprise_shared_only tools/list descriptions must not mention personal scope')
    assert.equal(/preference/i.test(sharedAllDesc), false, 'enterprise_shared_only tools/list descriptions must not mention personal preferences')

    const personalTools = await listMemoryTools(personalCfg)
    const personalSave = personalTools.find((t) => t.name === 'save_memory')!
    const personalAllDesc = collectAllDescriptions(personalTools)
    assert.ok(personalSave.description?.includes('scope="personal"'))
    assert.ok(personalSave.description?.includes('proactively'))
    assert.equal(personalAllDesc.includes('Default: do NOT save'), false)
    assert.equal(personalAllDesc.includes('unsolicited debug spam'), false)
    assert.equal(personalAllDesc.includes('company'), false)
    assert.equal(personalAllDesc.includes('scope="project"'), false)
    assert.equal(personalAllDesc.includes('multiple departments'), false)
    assert.equal(personalAllDesc.includes('shared team memories'), false)
    assert.equal(personalAllDesc.includes('repo-wide'), false)
    assert.equal(personalAllDesc.includes('flag_conflict'), false)
  } finally {
    await router.stop()
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('Progressive memory retrieval: PersonalKnowledgeStore summary/network/summaries/batch-get, Turn-1 Knowledge Network across Personal & Enterprise, and LocalKnowledgeMcpRouter list_memory_summaries + get_memories', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-progressive-mem-'))
  const personalStore = new PersonalKnowledgeStore({ userDataPath: tmpDir })

  try {
    // 1. PersonalKnowledgeStore: <=15-char CJK/emoji summary normalization + title fallback + rollback
    const m1 = await personalStore.addMemory({
      title: '这是一个非常长的标题超过十五个字符用于测试自动截断回退',
      content: 'Always answer in concise Chinese bullet points.',
      tags: ['Style', 'output', 'style'] // case-insensitive dedupe
    })
    assert.equal(Array.from(m1.summary ?? '').length, 15)
    assert.equal(m1.summary, '这是一个非常长的标题超过十五个')

    const m2 = await personalStore.addMemory({
      title: 'Emoji & Custom Summary',
      summary: '  🚀 优先使用 pnpm\n不要用 npm 安装依赖  ',
      content: 'Use pnpm in all JS workspaces.',
      tags: ['tooling', 'Style']
    })
    assert.equal(Array.from(m2.summary ?? '').length, 15)
    assert.equal(m2.summary, '🚀 优先使用 pnpm 不要用')

    // Patching summary, clearing back to title-derived default (`summary: ''`), and rolling back
    const patchedM2 = await personalStore.patchMemory(m2.id, {
      summary: '改用 bun 管理依赖'
    })
    assert.equal(patchedM2?.summary, '改用 bun 管理依赖')
    const clearedM2 = await personalStore.patchMemory(m2.id, {
      summary: ''
    })
    assert.equal(clearedM2?.summary, 'Emoji & Custom', 'Clearing summary via "" must re-derive from title')
    const rolledM2 = await personalStore.rollbackMemory(m2.id, 1)
    assert.equal(rolledM2?.summary, '🚀 优先使用 pnpm 不要用')

    // sanitizeArgsForServerProxy MUST NOT pre-truncate `summary` to 15 chars before server L0/L1 secret/PII scanning (cap at 200 chars)
    const secretSummaryPayload = '  API Rule with token sk-proj-1234567890abcdef1234567890  '
    const sanitizedSave = sanitizeArgsForServerProxy('save_memory', {
      title: 'Rule',
      summary: secretSummaryPayload,
      content: 'Details'
    })
    assert.equal(
      sanitizedSave.summary,
      'API Rule with token sk-proj-1234567890abcdef1234567890',
      'Proxy sanitizer must forward full summary (<=200 chars) so server L0/L1 guard inspects secrets/PII before clamping to 15 chars'
    )
    const overlongSanitized = sanitizeArgsForServerProxy('update_memory', {
      id: 'm-1',
      action: 'patch',
      summary: 'x'.repeat(260)
    })
    assert.equal((overlongSanitized.summary as string).length, 200)

    // getPersonalTagNetwork orders by count DESC then alpha ASC
    const net = await personalStore.getPersonalTagNetwork()
    assert.equal(net.totalCount, 2)
    assert.equal(net.tags[0]?.tag.toLowerCase(), 'style')
    assert.equal(net.tags[0]?.count, 2)

    // listMemorySummaries: empty tags returns empty (full-scope dumps disabled); matchMode='any' ranking, matchMode='all', cap 100
    const emptySummaries = await personalStore.listMemorySummaries({})
    assert.equal(emptySummaries.total, 0)
    assert.equal(emptySummaries.items.length, 0)
    assert.equal(emptySummaries.truncated, false)

    const anyRanked = await personalStore.listMemorySummaries({
      tags: ['style', 'tooling'],
      matchMode: 'any'
    })
    assert.equal(anyRanked.total, 2)
    assert.equal(anyRanked.items[0]?.id, m2.id, 'Entry matching 2 tags must rank ahead of entry matching 1 tag')
    assert.equal(anyRanked.items[1]?.id, m1.id)

    const allMode = await personalStore.listMemorySummaries({
      tags: ['style', 'tooling'],
      matchMode: 'all'
    })
    assert.equal(allMode.total, 1)
    assert.equal(allMode.items[0]?.id, m2.id)

    // Cap at 100 summaries & 20 batch gets
    const extraIds: string[] = []
    for (let i = 0; i < 105; i += 1) {
      const created = await personalStore.addMemory({
        title: `Bulk Note ${i}`,
        summary: `批量备忘${i}`,
        content: `Body ${i}`,
        tags: ['bulk']
      })
      extraIds.push(created.id)
    }
    const capped = await personalStore.listMemorySummaries({ tags: ['bulk'] })
    assert.equal(capped.total, 105)
    assert.equal(capped.truncated, true)
    assert.equal(capped.items.length, 100)

    const batchRes = await personalStore.getMemoriesByIds([m2.id, ...extraIds.slice(0, 25), 'p9z8y7x'])
    assert.equal(batchRes.memories.length, 20, 'getMemoriesByIds must cap at 20 IDs')
    assert.equal(batchRes.memories[0]?.id, m2.id, 'getMemoriesByIds must preserve requested order')

    // Verify slim personal summary payload (omits redundant scope & updatedAt)
    const slimLocal = await personalStore.listMemorySummaries({ tags: ['tooling'], limit: 5 })
    const slimEntry = slimLocal.items.find((it) => it.id === m2.id) as Record<string, unknown> | undefined
    assert.ok(slimEntry)
    assert.equal(slimEntry.summary, '🚀 优先使用 pnpm 不要用')
    assert.equal('updatedAt' in slimEntry, false, 'updatedAt must be omitted on slim summary items')
    assert.equal('scope' in slimEntry, false, 'Redundant scope must be omitted on slim summary items')

    // 2. Turn-1 Knowledge Network in Enterprise Direct (multi-project + personal), Group/Bot (zero personal, bound only), and Personal Space
    const spaceManager = new SpaceManager(tmpDir, () => ({
      codex: 'codex-prog-1',
      antigravity: 'agy-prog-1',
      employeeId: 'u-prog-1'
    }))
    await spaceManager.init()
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'https://tboat.example.com',
      teamId: 'team-prog',
      teamName: 'Acme',
      employeeId: 'u-prog-1',
      autoSwitchToEnterprise: false
    })
    const entKey = spaceManager.getEnterpriseSpaceKey()!
    const kd = new KnowledgeDirectory(spaceManager)
    const nowIso = new Date().toISOString()
    kd.update(entKey, [
      {
        id: 'e-proj-1',
        scope: 'project',
        projectId: 'proj-a',
        departmentId: null,
        title: 'Order Refund API Entry',
        summary: 'POST /v2/refunds handles idempotent refunds.',
        shortSummary: '退款接口幂等规则',
        category: 'domain_rule',
        domains: ['billing'],
        tags: ['refund'],
        relatedPaths: [],
        confidence: 0.9,
        corroborationCount: 2,
        version: 1,
        status: 'active',
        updatedAt: nowIso
      },
      {
        id: 'e-proj-2',
        scope: 'project',
        projectId: 'proj-b',
        departmentId: null,
        title: 'Admin Dashboard Auth',
        summary: 'Admin uses SSO cookie.',
        shortSummary: '后台SSO认证',
        category: 'convention',
        domains: ['auth'],
        tags: ['sso'],
        relatedPaths: [],
        confidence: 0.8,
        corroborationCount: 1,
        version: 1,
        status: 'active',
        updatedAt: nowIso
      },
      {
        id: 'e-dept-1',
        scope: 'department',
        projectId: null,
        departmentId: 'dept-eng',
        title: 'Release Window Policy',
        summary: 'No Friday deploys.',
        shortSummary: '周五禁止发版',
        category: 'convention',
        domains: ['deploy'],
        tags: ['release'],
        relatedPaths: [],
        confidence: 0.9,
        corroborationCount: 3,
        version: 1,
        status: 'active',
        updatedAt: nowIso
      },
      {
        id: 'e-comp-1',
        scope: 'company',
        projectId: null,
        departmentId: null,
        title: 'VIP SLA Standard',
        summary: 'Respond within 2 hours.',
        shortSummary: 'VIP工单2h响应',
        category: 'domain_rule',
        domains: ['support'],
        tags: ['sla'],
        relatedPaths: [],
        confidence: 0.95,
        corroborationCount: 4,
        version: 1,
        status: 'active',
        updatedAt: nowIso
      }
    ])

    const directSession = {
      id: 'sess-prog-direct',
      spaceKey: entKey,
      enterpriseProjectId: 'proj-a',
      enterpriseDepartmentId: 'dept-eng',
      agentType: 'codex',
      title: 'Direct',
      workspacePath: '/tmp/repo-a',
      messages: []
    } as unknown as LocalSession

    const directSnap = kd.buildTurn1Snapshot(directSession, {
      work: {
        projectId: 'proj-a',
        projectName: 'Orders',
        departmentId: 'dept-eng',
        departmentName: 'Engineering',
        domain: null,
        projects: [
          { id: 'proj-a', name: 'Orders', gitRemote: 'github.com/acme/orders' },
          { id: 'proj-b', name: 'Admin', gitRemote: 'github.com/acme/admin' }
        ],
        departments: [{ id: 'dept-eng', name: 'Engineering' }],
        skills: []
      },
      personalTagNetwork: { totalCount: 2, tags: [{ tag: 'style', count: 2 }, { tag: 'tooling', count: 1 }] }
    })
    assert.ok(directSnap?.teamText)
    assert.ok(directSnap!.teamText!.includes('Knowledge Network (scope -> tags):'))
    assert.ok(directSnap!.teamText!.includes('- personal (2): style, tooling'))
    assert.ok(directSnap!.teamText!.includes('- project · Orders (1): billing, refund'))
    assert.ok(directSnap!.teamText!.includes('- project · Admin (1): auth, sso'))
    assert.ok(directSnap!.teamText!.includes('- department · Engineering (1): deploy, release'))
    assert.ok(directSnap!.teamText!.includes('- company (1): sla, support'))

    // Group/Bot MUST NEVER expose personal bucket or unrelated projects even when personalTagNetwork is supplied
    const botSession = { ...directSession, groupSessionId: 'grp-prog', sessionRole: 'requirement_bot' } as unknown as LocalSession
    const botSnap = kd.buildTurn1Snapshot(botSession, {
      work: {
        projectId: 'proj-a',
        projectName: 'Orders',
        departmentId: 'dept-eng',
        departmentName: 'Engineering',
        domain: null,
        projects: [
          { id: 'proj-a', name: 'Orders', gitRemote: 'github.com/acme/orders' },
          { id: 'proj-b', name: 'Admin', gitRemote: 'github.com/acme/admin' }
        ],
        departments: [{ id: 'dept-eng', name: 'Engineering' }],
        skills: []
      },
      personalTagNetwork: { totalCount: 2, tags: [{ tag: 'style', count: 2 }] }
    })
    assert.ok(botSnap?.teamText)
    assert.equal(botSnap!.teamText!.includes('personal'), false, 'Group/Bot Turn-1 Knowledge Network must NEVER leak personal scope')
    assert.equal(botSnap!.teamText!.includes('project · Admin'), false, 'Group/Bot must strictly restrict to bound project')
    assert.ok(botSnap!.teamText!.includes('- project · Orders (1): billing, refund'))

    // Personal Space Turn-1 snapshot injects <memory_knowledge_network> via LocalAgentEngine
    const capturedPersonalTurns: AgentSendTurnParams[] = []
    const mockAdapter: AgentAdapter = {
      kind: 'codex',
      getModelCatalog: async () => createCatalog('codex'),
      getCapabilities: async () => createCapabilities('codex'),
      async sendTurn(params) {
        capturedPersonalTurns.push(params)
        params.callbacks.onExternalThreadId(`thr-${params.sessionId}`)
        params.callbacks.onEvent({ type: 'turn_completed', sessionId: params.sessionId, messageId: params.messageId })
      },
      async compactThread() { return true },
      async abortTurn() {},
      async respondApproval() { return { ok: true } },
      async respondAskQuestion() { return { ok: true } },
      async closeSession() {},
      async disposeAll() {}
    }
    const engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => ({ syncedAt: null, activeCount: 0, targetCount: 0, skills: [] }),
      getPersonalPreferencesSnapshot: () => personalStore.formatPersonalPreferencesSnapshot(500),
      getPersonalTagNetwork: () => personalStore.getPersonalTagNetwork(),
      getProject: () => null,
      getSettings: () => ({ ...DEFAULT_APP_SETTINGS }),
      getMainWindow: () => null,
      emitEvent: () => undefined
    })
    ;(engine as unknown as { adapters: Map<string, AgentAdapter> }).adapters.set('codex', mockAdapter)
    const pSession = await engine.createSession({ agentType: 'codex', title: 'Personal Progressive', spaceKey: PERSONAL_SPACE_KEY })
    await engine.sendMessage(pSession.id, { text: 'hello' })
    assert.ok(capturedPersonalTurns[0]?.systemContext?.includes('<memory_knowledge_network>'))
    assert.ok(capturedPersonalTurns[0]?.systemContext?.includes('Knowledge Network (scope -> tags):'))
    assert.ok(capturedPersonalTurns[0]?.systemContext?.includes('- personal (107):'))
    await engine.disposeAll()

    // 3. LocalKnowledgeMcpRouter: list_memory_summaries + get_memories (local, proxy, mixed-ID partitioning, offline fallback, shared-only fail-closed)
    const proxyCalls: Array<{ tool: string; args: Record<string, unknown> }> = []
    let serverOnline = true
    const router = new LocalKnowledgeMcpRouter({
      personalStore,
      resolveEnterpriseMcpEnv: async ({ mode }) =>
        serverOnline && mode !== 'personal_only'
          ? { TBOAT_MCP_URL: 'https://tboat.example.com/mcp', TBOAT_MCP_TOKEN: 'tok-live' }
          : null,
      getOfflineMemoryEntries: () => kd.getCachedEntries(entKey),
      getSessionOfflineScope: () => ({
        projectId: 'proj-a',
        projectIds: ['proj-a', 'proj-b'],
        projectNameById: { 'proj-a': 'Orders', 'proj-b': 'Admin' },
        departmentIds: ['dept-eng']
      }),
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { tool: string; args: Record<string, unknown> }
        proxyCalls.push(body)
        if (body.tool === 'list_memory_summaries') {
          return new Response(
            JSON.stringify({
              data: {
                ok: true,
                scope: body.args.scope,
                total: 1,
                truncated: false,
                items: [{ id: 'e-proj-1', summary: '退款接口幂等规则', tags: ['refund'], scope: 'project' }]
              }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (body.tool === 'get_memories') {
          const ids = (body.args.ids as string[]) ?? []
          const memories = ids
            .filter((id) => id === 'e-proj-1')
            .map((id) => ({
              id,
              version: 2,
              scope: 'project',
              title: 'Order Refund API Entry',
              summary: '退款接口幂等规则',
              content: 'Full refund API documentation.',
              tags: ['refund']
            }))
          return new Response(
            JSON.stringify({
              data: {
                ok: true,
                memories,
                notFoundIds: ids.filter((id) => id !== 'e-proj-1')
              }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 })
      }
    })
    await router.start()

    try {
      const rpcCall = async (cfg: { memoryMcpUrl: string; token: string }, name: string, args: Record<string, unknown>) => {
        const res = await fetch(cfg.memoryMcpUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
        })
        const json = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } }
        return {
          isError: Boolean(json.result?.isError),
          data: JSON.parse(json.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
        }
      }

      const directCfg = router.issueSessionConfig({ sessionId: 'sess-prog-direct', mode: 'enterprise_direct', spaceKey: entKey })!
      const sharedCfg = router.issueSessionConfig({ sessionId: 'sess-prog-bot', mode: 'enterprise_shared_only', spaceKey: entKey })!
      const personalCfg = router.issueSessionConfig({ sessionId: 'sess-prog-personal', mode: 'personal_only', spaceKey: PERSONAL_SPACE_KEY })!

      // Verify tools/list schemas enforce required non-empty tags on list_memory_summaries & required ids[] (no singular id) on get_memories
      const listToolsRpc = async (cfg: { memoryMcpUrl: string; token: string }) => {
        const res = await fetch(cfg.memoryMcpUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
        })
        const json = (await res.json()) as {
          result?: { tools?: Array<{ name: string; inputSchema?: { required?: string[]; properties?: Record<string, Record<string, unknown>> } }> }
        }
        return json.result?.tools ?? []
      }
      for (const cfg of [personalCfg, directCfg, sharedCfg]) {
        const listed = await listToolsRpc(cfg)
        const sumTool = listed.find((t) => t.name === 'list_memory_summaries')
        const getTool = listed.find((t) => t.name === 'get_memories')
        assert.deepEqual(sumTool?.inputSchema?.required, ['scope', 'tags'])
        assert.equal(sumTool?.inputSchema?.properties?.tags?.minItems, 1)
        assert.deepEqual(getTool?.inputSchema?.required, ['ids'])
        assert.equal(getTool?.inputSchema?.properties?.ids?.minItems, 1)
        assert.equal(getTool?.inputSchema?.properties?.id, undefined, 'Singular id must NOT be exposed on get_memories schema')
      }

      // Empty or omitted tags MUST fail with tags_required (0 server requests) across personal_only, enterprise_direct, and enterprise_shared_only
      const pMissingTags = await rpcCall(personalCfg, 'list_memory_summaries', { scope: 'personal' })
      assert.equal(pMissingTags.isError, true)
      assert.equal(pMissingTags.data.error, 'tags_required')
      const pEmptyTags = await rpcCall(personalCfg, 'list_memory_summaries', { scope: 'personal', tags: ['  '] })
      assert.equal(pEmptyTags.isError, true)
      assert.equal(pEmptyTags.data.error, 'tags_required')
      const dMissingTags = await rpcCall(directCfg, 'list_memory_summaries', { scope: 'project' })
      assert.equal(dMissingTags.isError, true)
      assert.equal(dMissingTags.data.error, 'tags_required')
      const sEmptyTags = await rpcCall(sharedCfg, 'list_memory_summaries', { scope: 'company', tags: [] })
      assert.equal(sEmptyTags.isError, true)
      assert.equal(sEmptyTags.data.error, 'tags_required')
      assert.equal(proxyCalls.length, 0, 'Missing/empty tags must fail locally before calling server proxy')

      // Personal summaries & get_memories make ZERO HTTP calls and return slim items
      const pSum = await rpcCall(personalCfg, 'list_memory_summaries', { scope: 'personal', tags: ['tooling'] })
      assert.equal(pSum.isError, false)
      assert.equal(pSum.data.localOnly, true)
      const pFirst = (pSum.data.items as Array<Record<string, unknown>>)[0]
      assert.equal(pFirst?.id, m2.id)
      assert.equal('updatedAt' in (pFirst ?? {}), false)
      assert.equal('scope' in (pFirst ?? {}), false)
      assert.equal(proxyCalls.length, 0)

      // Enterprise direct shared list_memory_summaries proxies with sanitized args (project -> projectId)
      const sharedSum = await rpcCall(directCfg, 'list_memory_summaries', {
        scope: 'project',
        project: 'proj-a',
        tags: ['refund', 'billing']
      })
      assert.equal(sharedSum.isError, false)
      assert.equal(proxyCalls.length, 1)
      assert.equal(proxyCalls[0]?.tool, 'list_memory_summaries')
      assert.equal(proxyCalls[0]?.args.projectId, 'proj-a')
      assert.equal('project' in (proxyCalls[0]?.args ?? {}), false)

      // Enterprise direct mixed get_memories partitions local vs remote via isPersonalMemoryId, never sends pxxxxxx to server, preserves order!
      const mixedGet = await rpcCall(directCfg, 'get_memories', {
        ids: [m2.id, 'e-proj-1', 'p9z8y7x', 'm9z8y7x']
      })
      assert.equal(mixedGet.isError, false)
      assert.equal(proxyCalls.length, 2)
      assert.deepEqual(proxyCalls[1]?.args.ids, ['e-proj-1', 'm9z8y7x'], 'Must NOT send personal pxxxxxx IDs to enterprise server')
      const gotMemories = mixedGet.data.memories as Array<{ id: string; summary: string }>
      assert.deepEqual(gotMemories.map((m) => m.id), [m2.id, 'e-proj-1'])
      assert.deepEqual(mixedGet.data.notFoundIds, ['p9z8y7x', 'm9z8y7x'])

      // enterprise_shared_only rejects scope="personal" on both new tools
      const botPersonalSum = await rpcCall(sharedCfg, 'list_memory_summaries', { scope: 'personal' })
      assert.equal(botPersonalSum.isError, true)
      assert.equal(botPersonalSum.data.error, 'personal_not_allowed')
      const botPersonalGet = await rpcCall(sharedCfg, 'get_memories', { ids: [m2.id], scope: 'personal' })
      assert.equal(botPersonalGet.isError, true)
      assert.equal(botPersonalGet.data.error, 'personal_not_allowed')

      // Offline fallback: enterprise_direct reads local cache (matching domains+tags & shortSummary),
      // hoists projectName on single-project responses, attaches per-item projectName on multi-project responses,
      // and NEVER repeats projectId/departmentId/updatedAt UUIDs on items; enterprise_shared_only fails closed!
      serverOnline = false
      const offlineSum = await rpcCall(directCfg, 'list_memory_summaries', {
        scope: 'project',
        tags: ['billing'] // matches entry.domains!
      })
      assert.equal(offlineSum.isError, false)
      assert.equal(offlineSum.data.offlineFallback, true)
      assert.equal(offlineSum.data.projectName, 'Orders', 'Single-project offline summaries must hoist projectName to top level')
      const offlineItems = offlineSum.data.items as Array<Record<string, unknown>>
      assert.equal(offlineItems.length, 1)
      assert.equal(offlineItems[0]?.id, 'e-proj-1')
      assert.equal(offlineItems[0]?.summary, '退款接口幂等规则')
      assert.equal('projectId' in offlineItems[0]!, false, 'Must omit per-item projectId UUID')
      assert.equal('departmentId' in offlineItems[0]!, false, 'Must omit per-item departmentId UUID')
      assert.equal('projectName' in offlineItems[0]!, false, 'Single-project items must omit redundant projectName')
      assert.equal('updatedAt' in offlineItems[0]!, false, 'Slim summary items must omit updatedAt')

      const offlineMissingTags = await rpcCall(directCfg, 'list_memory_summaries', { scope: 'project' })
      assert.equal(offlineMissingTags.isError, true)
      assert.equal(offlineMissingTags.data.error, 'tags_required')

      const offlineMultiProj = await rpcCall(directCfg, 'list_memory_summaries', {
        scope: 'project',
        tags: ['billing', 'sso']
      })
      assert.equal(offlineMultiProj.isError, false)
      assert.equal('projectName' in offlineMultiProj.data, false, 'Multi-project response must NOT hoist a single projectName')
      const multiItems = offlineMultiProj.data.items as Array<Record<string, unknown>>
      assert.equal(multiItems.length, 2)
      assert.ok(multiItems.every((it) => typeof it.projectName === 'string' && !('projectId' in it)))

      const offlineGet = await rpcCall(directCfg, 'get_memories', { ids: ['e-proj-1', m1.id] })
      assert.equal(offlineGet.isError, false)
      assert.equal(offlineGet.data.offlineFallback, true)
      assert.deepEqual((offlineGet.data.memories as Array<{ id: string }>).map((m) => m.id), ['e-proj-1', m1.id])

      const botOfflineSum = await rpcCall(sharedCfg, 'list_memory_summaries', { scope: 'company', tags: ['sla'] })
      assert.equal(botOfflineSum.isError, true, 'enterprise_shared_only offline list_memory_summaries MUST fail closed')
      assert.notEqual(botOfflineSum.data.error, 'tags_required')
      const botOfflineGet = await rpcCall(sharedCfg, 'get_memories', { ids: ['e-comp-1'] })
      assert.equal(botOfflineGet.isError, true, 'enterprise_shared_only offline get_memories MUST fail closed')
    } finally {
      await router.stop()
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})




