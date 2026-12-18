import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LocalAgentEngine } from '../src/main/agents/engine.js'
import type { AgentAdapter, AgentSendTurnParams } from '../src/main/agents/types.js'
import { EnterpriseBridge } from '../src/main/enterprise/bridge.js'
import { ProjectStore } from '../src/main/projects/store.js'
import { DEFAULT_APP_SETTINGS } from '../src/main/settings/store.js'
import {
  buildEnterpriseSpaceKey,
  PERSONAL_SPACE_KEY,
  SpaceManager
} from '../src/main/spaces/manager.js'
import type {
  AgentCapabilitiesSnapshot,
  AgentModelCatalog,
  TboatMcpEnv,
  TboatSyncedSkillsSummary
} from '../src/shared/types.js'

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

function createMockCodexAdapter(capturedTurns: AgentSendTurnParams[]): AgentAdapter {
  const closedSessionIds: string[] = []
  return {
    kind: 'codex',
    async getModelCatalog(): Promise<AgentModelCatalog> {
      return { agentType: 'codex', models: [], defaultModelId: null, fetchedAt: new Date().toISOString() }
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
        turnId: 'turn-1',
        messageId: params.messageId
      })
      params.callbacks.onEvent({
        type: 'text_delta',
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: 'blk-1',
        delta: 'OK'
      })
      params.callbacks.onEvent({
        type: 'turn_completed',
        sessionId: params.sessionId,
        turnId: 'turn-1',
        messageId: params.messageId,
        durationMs: 12
      })
    },
    async abortTurn(): Promise<void> {},
    async respondApproval() {
      return { ok: true }
    },
    async respondAskQuestion() {
      return { ok: true }
    },
    async closeSession(sessionId: string): Promise<void> {
      closedSessionIds.push(sessionId)
    },
    async disposeAll(): Promise<void> {}
  }
}

test('SpaceManager migrates legacy flat data into personal space and isolates personal vs enterprise workspaces', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-space-mgr-'))
  try {
    // Seed legacy flat projects.json + sessions/legacy-1.json + attachments/pic.png
    await mkdir(path.join(userData, 'sessions'), { recursive: true })
    await mkdir(path.join(userData, 'attachments'), { recursive: true })
    await writeFile(
      path.join(userData, 'projects.json'),
      JSON.stringify([
        {
          id: 'proj-legacy',
          name: 'Legacy Personal Project',
          folderPath: null,
          icon: 'folder',
          color: '#2563EB',
          instructions: '',
          pinned: false,
          archived: false,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z'
        }
      ]),
      'utf8'
    )
    await writeFile(
      path.join(userData, 'sessions', 'sess-legacy.json'),
      JSON.stringify({
        id: 'sess-legacy',
        title: 'Legacy Chat',
        agentType: 'codex',
        projectId: 'proj-legacy',
        pinned: false,
        workspacePath: null,
        externalThreadId: null,
        modelId: null,
        reasoningEffort: null,
        serviceTier: 'default',
        permissionMode: 'accept_edits',
        approvalMode: 'ask',
        status: 'idle',
        planSteps: [],
        usage: null,
        draftText: '',
        queuedMessages: [],
        lastTurnDurationMs: null,
        messages: [],
        changedFiles: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z'
      }),
      'utf8'
    )
    await writeFile(path.join(userData, 'attachments', 'pic.png'), 'PNG', 'utf8')

    const spaceManager = new SpaceManager(userData)
    await spaceManager.init()

    const personalPaths = spaceManager.getPaths(PERSONAL_SPACE_KEY)
    assert.equal(await exists(personalPaths.projectsFile), true)
    assert.equal(await exists(path.join(personalPaths.sessionsDir, 'sess-legacy.json')), true)
    assert.equal(await exists(path.join(personalPaths.attachmentsDir, 'pic.png')), true)

    // Login to Enterprise -> auto-switches to Enterprise space and triggers migration prompt
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'https://tboat.acme.com',
      teamId: 'team-acme',
      teamName: 'Acme Corp',
      autoSwitchToEnterprise: true
    })

    const expectedEntKey = buildEnterpriseSpaceKey('https://tboat.acme.com', 'team-acme')
    assert.equal(spaceManager.getActiveKind(), 'enterprise')
    assert.equal(spaceManager.getActiveSpaceKey(), expectedEntKey)

    const entState = spaceManager.getStateSnapshot({
      personalProjectCount: 1,
      personalSessionCount: 1
    })
    assert.equal(entState.needsMigrationPrompt, true)
    assert.notEqual(entState.codexHomeDir, personalPaths.codexHomeDir)
    assert.notEqual(entState.agyGeminiDir, personalPaths.agyGeminiDir)

    // Dismissing prompt persists so it won't nag again
    await spaceManager.markMigrationPromptHandled(expectedEntKey)
    assert.equal(
      spaceManager.getStateSnapshot({ personalProjectCount: 1, personalSessionCount: 1 })
        .needsMigrationPrompt,
      false
    )

    // Switch back to personal space and verify enterprise remains available
    const switched = await spaceManager.switchSpace('personal')
    assert.equal(switched, true)
    assert.equal(spaceManager.getActiveSpaceKey(), PERSONAL_SPACE_KEY)
    assert.equal(spaceManager.isEnterpriseAvailable(), true)

    // Logout clears enterprise and forces personal
    await spaceManager.syncEnterpriseContext({
      authenticated: false,
      serverUrl: null,
      teamId: null,
      teamName: null
    })
    assert.equal(spaceManager.getActiveKind(), 'personal')
    assert.equal(spaceManager.isEnterpriseAvailable(), false)
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('ProjectStore & LocalAgentEngine enforce strict Personal vs Enterprise isolation, runtime dirs, and cross-space transfer', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-engine-iso-'))
  try {
    const spaceManager = new SpaceManager(userData)
    await spaceManager.init()
    const projectStore = new ProjectStore(spaceManager)
    await projectStore.init()

    const enterpriseMcp: TboatMcpEnv = {
      TBOAT_MCP_URL: 'https://tboat.acme.com/mcp',
      TBOAT_MCP_TOKEN: 'secret-enterprise-token'
    }
    const enterpriseSkills: TboatSyncedSkillsSummary = {
      primarySkillsDir: path.join(userData, 'ent-skills'),
      totalCount: 1,
      activeCount: 1,
      mandatoryCount: 1,
      disabledCount: 0,
      lastSyncAt: new Date().toISOString(),
      skills: [
        {
          skillId: 'sk-corp',
          slug: 'corp-security-policy',
          name: 'Corp Security Policy',
          description: 'Mandatory corp skill',
          version: 1,
          contentHash: 'abc',
          enforcementMode: 'mandatory',
          targetAgents: ['codex', 'antigravity'],
          status: 'active',
          skillPath: path.join(userData, 'ent-skills', 'corp-security-policy', 'SKILL.md'),
          syncedAt: new Date().toISOString()
        }
      ]
    }

    const capturedTurns: AgentSendTurnParams[] = []
    const engine = new LocalAgentEngine({
      userDataPath: userData,
      spaceManager,
      getMcpEnv: () => enterpriseMcp,
      getSyncedSkillsSummary: async () => enterpriseSkills,
      getProject: (id) => projectStore.getSync(id),
      getSettings: () => DEFAULT_APP_SETTINGS,
      getMainWindow: () => null,
      emitEvent: () => undefined
    })
    engine.registerAdapter(createMockCodexAdapter(capturedTurns))
    await engine.init()

    // 1. Create a Personal project + Personal session (before enterprise login)
    const personalProject = await projectStore.create({ name: 'My Side Project' })
    const personalSession = await engine.createSession({
      title: 'Personal Draft',
      projectId: personalProject.id,
      agentType: 'codex'
    })
    assert.equal(personalProject.spaceKey, PERSONAL_SPACE_KEY)
    assert.equal(personalSession.spaceKey, PERSONAL_SPACE_KEY)

    // 2. Sign into Enterprise (now enterpriseMcp is active globally!)
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'https://tboat.acme.com',
      teamId: 'team-acme',
      teamName: 'Acme Corp',
      autoSwitchToEnterprise: true
    })
    const entKey = spaceManager.getActiveSpaceKey()

    // Enterprise space starts completely clean — personal data did NOT bleed into enterprise!
    assert.equal((await projectStore.list()).length, 0)
    assert.equal((await engine.listSessions()).length, 0)

    const entProject = await projectStore.create({ name: 'Acme Billing Service' })
    const entSession = await engine.createSession({
      title: 'Enterprise Sprint Task',
      projectId: entProject.id,
      taskId: 'task-42',
      agentType: 'codex'
    })
    assert.equal(entProject.spaceKey, entKey)
    assert.equal(entSession.spaceKey, entKey)
    assert.equal(entSession.taskId, 'task-42')

    // 3. Run a turn in Enterprise session -> MUST receive enterprise MCP & enterprise CODEX_HOME
    const sendEnt = await engine.sendMessage(entSession.id, { text: 'Implement billing check' })
    assert.equal(sendEnt.ok, true)
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(capturedTurns.length, 1)
    assert.deepEqual(capturedTurns[0]?.mcpEnv, enterpriseMcp)
    assert.equal(
      capturedTurns[0]?.runtimeIsolation?.codexHomeDir,
      spaceManager.getPaths(entKey).codexHomeDir
    )

    // Skills in Enterprise space include corp-security-policy
    const entSkills = await engine.listAvailableSkills(null)
    assert.ok(entSkills.some((s) => s.slug === 'corp-security-policy'))

    // 4. Switch to Personal space while STILL signed into Enterprise!
    await spaceManager.switchSpace('personal')
    assert.equal((await projectStore.list()).length, 1)
    assert.equal((await engine.listSessions()).length, 1)

    // Personal space MUST NOT see corp-security-policy!
    const personalSkills = await engine.listAvailableSkills(null)
    assert.equal(
      personalSkills.some((s) => s.slug === 'corp-security-policy'),
      false
    )

    // Run a turn in Personal session while Enterprise is signed in -> MUST receive mcpEnv=null & personal CODEX_HOME!
    const sendPersonal = await engine.sendMessage(personalSession.id, {
      text: 'Write my personal notes'
    })
    assert.equal(sendPersonal.ok, true)
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(capturedTurns.length, 2)
    assert.equal(capturedTurns[1]?.mcpEnv, null)
    assert.equal(
      capturedTurns[1]?.runtimeIsolation?.codexHomeDir,
      spaceManager.getPaths(PERSONAL_SPACE_KEY).codexHomeDir
    )
    assert.notEqual(
      capturedTurns[0]?.runtimeIsolation?.codexHomeDir,
      capturedTurns[1]?.runtimeIsolation?.codexHomeDir
    )

    // 5. Explicit cross-space transfer: move personal project + session to Enterprise
    const movedProj = await projectStore.transferProject(personalProject.id, entKey, 'move')
    assert.ok(movedProj)
    assert.equal(movedProj.project.spaceKey, entKey)
    const movedSess = await engine.transferSession(
      personalSession.id,
      entKey,
      'move',
      movedProj.project.id
    )
    assert.ok(movedSess)
    assert.equal(movedSess.spaceKey, entKey)
    // externalThreadId MUST be cleared across isolated runtimes so next turn starts cleanly with handoff context!
    assert.equal(movedSess.externalThreadId, null)

    // Old file removed from personal, written to enterprise
    assert.equal(
      await exists(
        path.join(spaceManager.getPaths(PERSONAL_SPACE_KEY).sessionsDir, `${personalSession.id}.json`)
      ),
      false
    )
    assert.equal(
      await exists(path.join(spaceManager.getPaths(entKey).sessionsDir, `${personalSession.id}.json`)),
      true
    )

    // Next turn in moved session carries handoff context and now uses Enterprise runtime + MCP!
    const sendMoved = await engine.sendMessage(movedSess.id, { text: 'Continue in enterprise' })
    assert.equal(sendMoved.ok, true)
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(capturedTurns.length, 3)
    assert.deepEqual(capturedTurns[2]?.mcpEnv, enterpriseMcp)
    assert.ok(capturedTurns[2]?.systemContext?.includes('Write my personal notes'))

    // Moving enterprise task session back to Personal strips taskId
    const backToPersonal = await engine.transferSession(entSession.id, PERSONAL_SPACE_KEY, 'move', null)
    assert.ok(backToPersonal)
    assert.equal(backToPersonal.spaceKey, PERSONAL_SPACE_KEY)
    assert.equal(backToPersonal.taskId, null)
    const rawSaved = JSON.parse(
      await readFile(
        path.join(spaceManager.getPaths(PERSONAL_SPACE_KEY).sessionsDir, `${entSession.id}.json`),
        'utf8'
      )
    ) as { spaceKey: string; taskId: string | null }
    assert.equal(rawSaved.spaceKey, PERSONAL_SPACE_KEY)
    assert.equal(rawSaved.taskId, null)
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})

test('Startup restoreSavedSpaceContextFromDisk prevents Personal projects bleeding into Enterprise space on boot with zero network calls', async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), 'tboat-boot-space-'))
  const personalRepo = path.join(userData, 'personal-repo')
  const entRepo = path.join(userData, 'enterprise-repo')
  const serverUrl = 'https://tboat.acme.internal'
  const teamId = 'team-acme-01'
  const teamName = 'Acme Eng'
  const entKey = buildEnterpriseSpaceKey(serverUrl, teamId)

  const originalFetch = globalThis.fetch
  let fetchCalls = 0

  try {
    await mkdir(personalRepo, { recursive: true })
    await mkdir(entRepo, { recursive: true })

    // 1. Seed distinct projects in Personal vs Enterprise spaces & persist preferredKind='enterprise'
    const seedSpace = new SpaceManager(userData)
    await seedSpace.init()
    const seedProjects = new ProjectStore(seedSpace)
    await seedProjects.init()
    await seedProjects.create({ name: 'Personal Secret App', folderPath: personalRepo })

    await seedSpace.syncEnterpriseContext({
      authenticated: true,
      serverUrl,
      teamId,
      teamName,
      autoSwitchToEnterprise: true
    })
    await seedProjects.create({ name: 'Enterprise Platform API', folderPath: entRepo })

    // Persist saved enterprise config on disk (same format written by EnterpriseBridge.saveConfig)
    await writeFile(
      path.join(userData, 'tboat-enterprise.json'),
      JSON.stringify(
        {
          serverUrl,
          token: 'saved-jwt-token',
          activeTeamId: teamId,
          activeTeamName: teamName,
          machineId: 'machine-1',
          syncAgentDirs: false,
          workspaces: [],
          workspacesBySpace: {}
        },
        null,
        2
      ),
      'utf8'
    )

    // 2. Fresh app boot with network blocked to prove zero HTTP calls occur during disk restoration
    globalThis.fetch = (async () => {
      fetchCalls += 1
      throw new Error('Network MUST NOT be called during restoreSavedSpaceContextFromDisk')
    }) as typeof globalThis.fetch

    const bootSpace = new SpaceManager(userData)
    const bootBridge = new EnterpriseBridge(
      userData,
      {
        onAuthStateChange: () => undefined,
        onConnectorStatusChange: () => undefined,
        onSkillDraftCreated: () => undefined,
        onSessionEvent: () => undefined
      },
      bootSpace
    )
    const bootProjects = new ProjectStore(bootSpace)

    await bootSpace.init()
    await bootBridge.restoreSavedSpaceContextFromDisk()
    // Idempotent second call
    await bootBridge.restoreSavedSpaceContextFromDisk()
    await bootProjects.init()

    assert.equal(fetchCalls, 0, 'restoreSavedSpaceContextFromDisk must perform ZERO network calls')
    assert.equal(bootSpace.getActiveKind(), 'enterprise', 'Boot activeKind must immediately be enterprise')
    assert.equal(bootSpace.getActiveSpaceKey(), entKey, 'Boot activeSpaceKey must match saved enterprise space')
    assert.equal(
      bootSpace.getStateSnapshot({ personalProjectCount: 1, personalSessionCount: 0 })
        .enterpriseLabel,
      teamName,
      'Saved activeTeamName must populate enterpriseLabel immediately on boot'
    )

    const activeProjects = await bootProjects.list()
    assert.deepEqual(
      activeProjects.map((p) => p.name),
      ['Enterprise Platform API'],
      'Boot projectStore.list() must return ONLY Enterprise projects (0 Personal bleed!)'
    )
    const explicitPersonal = await bootProjects.list(PERSONAL_SPACE_KEY)
    assert.deepEqual(
      explicitPersonal.map((p) => p.name),
      ['Personal Secret App'],
      'Explicit spaceKey argument must still query Personal space cleanly'
    )

    // 3. When saved preferredKind is 'personal', restoreSavedSpaceContextFromDisk must NOT hijack Personal space
    await bootSpace.switchSpace('personal')
    const bootSpace2 = new SpaceManager(userData)
    const bootBridge2 = new EnterpriseBridge(
      userData,
      {
        onAuthStateChange: () => undefined,
        onConnectorStatusChange: () => undefined,
        onSkillDraftCreated: () => undefined,
        onSessionEvent: () => undefined
      },
      bootSpace2
    )
    const bootProjects2 = new ProjectStore(bootSpace2)

    await bootSpace2.init()
    await bootBridge2.restoreSavedSpaceContextFromDisk()
    await bootProjects2.init()

    assert.equal(bootSpace2.getActiveKind(), 'personal', 'Personal preference must be preserved on boot')
    assert.equal(bootSpace2.isEnterpriseAvailable(), true, 'Enterprise space must still be marked available')
    assert.deepEqual(
      (await bootProjects2.list()).map((p) => p.name),
      ['Personal Secret App'],
      'Personal boot must return ONLY Personal projects'
    )
  } finally {
    globalThis.fetch = originalFetch
    await rm(userData, { recursive: true, force: true })
  }
})
