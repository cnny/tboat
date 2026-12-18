import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import http from 'node:http'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  CURRENT_PROTOCOL_VERSION,
  buildSkillManifestSigningPayload,
  computeBundleHash,
  computeSigningKeyIdFromPublicKeyPem,
  sha256Hex,
  type SkillBundleFile,
  type SkillManifestEntry,
  type SkillSigningPublicKey
} from '@tboat/protocol'
import type { SyncedSkillsSummary } from '@tboat/connector'
import {
  EnterpriseBridge,
  encodeSkillBundleFilePath,
  enrichSyncedSkillsSummary,
  sanitizeSkillSigningKeys
} from '../src/main/enterprise/bridge.js'
import { LocalAgentEngine, labelManagedBundleSkill } from '../src/main/agents/engine.js'
import { SpaceManager } from '../src/main/spaces/manager.js'
import type { AgentAdapter } from '../src/main/agents/types.js'
import {
  IPC_CHANNELS,
  type AgentCapabilitiesSnapshot,
  type AgentKind,
  type AgentModelCatalog,
  type AppSettings,
  type TboatSyncedSkillsSummary
} from '../src/shared/types.js'
import {
  buildBundleFileTree,
  encodeBundlePathForApi,
  formatBundleBytes,
  formatOctalMode,
  resolveVersionDiffFromVersion
} from '../src/renderer/components/SkillBundleInspector.js'

function makeTestSigningKeyPair(active = true): {
  publicKey: SkillSigningPublicKey
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const keyId = computeSigningKeyIdFromPublicKeyPem(publicKeyPem)
  assert.ok(keyId)
  return {
    publicKey: {
      keyId,
      algorithm: 'ed25519',
      publicKeyPem,
      createdAt: '2026-12-17T00:00:00.000Z',
      active
    },
    privateKey
  }
}

function makeStubAdapter(
  kind: AgentKind,
  skills: AgentCapabilitiesSnapshot['skills']
): AgentAdapter {
  const catalog: AgentModelCatalog = {
    agentType: kind,
    models: [],
    defaultModelId: null,
    fetchedAt: new Date().toISOString()
  }
  return {
    kind,
    async getModelCatalog() {
      return catalog
    },
    async getCapabilities() {
      return {
        agentType: kind,
        commands: [],
        skills,
        plugins: [],
        apps: [],
        mcpServers: [],
        fetchedAt: new Date().toISOString()
      }
    },
    async sendTurn() {
      // no-op
    },
    async abortTurn() {
      // no-op
    },
    async respondApproval() {
      return { ok: true }
    },
    async respondAskQuestion() {
      return { ok: true }
    },
    async closeSession() {
      // no-op
    },
    async disposeAll() {
      // no-op
    }
  }
}

test('EnterpriseBridge pins skillSigningKeys from server-info, persists across restart, refreshes signing keys, verifies signed bundle sync, and fetches bundle files & diff', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-desktop-bundle-bridge-'))
  const kpPrimary = makeTestSigningKeyPair(true)
  const kpRotated = makeTestSigningKeyPair(true)
  const kpRogue = makeTestSigningKeyPair(true)
  const keyPrimary = kpPrimary.publicKey
  const keyRotated = kpRotated.publicKey
  const keyRogue = kpRogue.publicKey
  let serveRogueSigningKeys = false
  let failSigningKeysWith503 = false
  let serveRogueServerInfoKey = false
  const seenFileRequests: string[] = []
  const seenDiffRequests: string[] = []
  let signingKeysRequested = 0

  const rootMd = '---\nname: Release Orchestrator\ndescription: Release flow\nrequires:\n  - git-conventions\n---\n\n# Release\n'
  const subMd = '---\nname: Changelog Helper\ndescription: Build changelog\n---\n\n# Changelog\n'
  const scriptSh = '#!/usr/bin/env bash\nset -euo pipefail\necho "verify"\n'
  const bundleFiles: SkillBundleFile[] = [
    {
      path: 'SKILL.md',
      sha256: sha256Hex(rootMd),
      size: Buffer.byteLength(rootMd, 'utf8'),
      mode: 420,
      isExecutable: false,
      isScript: false,
      mimeType: 'text/markdown'
    },
    {
      path: 'scripts/verify.sh',
      sha256: sha256Hex(scriptSh),
      size: Buffer.byteLength(scriptSh, 'utf8'),
      mode: 493,
      isExecutable: true,
      isScript: true,
      mimeType: 'text/x-shellscript'
    },
    {
      path: 'sub/changelog/SKILL.md',
      sha256: sha256Hex(subMd),
      size: Buffer.byteLength(subMd, 'utf8'),
      mode: 420,
      isExecutable: false,
      isScript: false,
      mimeType: 'text/markdown'
    }
  ]
  const bundleHash = computeBundleHash(bundleFiles)

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const host = req.headers.host || '127.0.0.1'
    const pathname = reqUrl.pathname

    if (pathname === '/api/v1/server-info') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          canonicalUrl: `http://${host}`,
          mode: 'single_company',
          initialized: true,
          companyName: 'Acme Corp',
          company: { id: 'team_acme', name: 'Acme Corp', companyCode: 'acme' },
          serverVersion: '0.2.0',
          protocolVersion: CURRENT_PROTOCOL_VERSION,
          minClientVersion: '0.1.0',
          capabilities: [
            'server_info',
            'single_company_bootstrap',
            'member_approval',
            'invite_links',
            'skill_bundles'
          ],
          endpoints: {
            api: `http://${host}/api/v1`,
            admin: `http://${host}/admin/`,
            mcp: `http://${host}/mcp`
          },
          registration: {
            policy: 'approval_required',
            requireInviteCode: false,
            allowedEmailDomains: [],
            enforceEmailDomainForRegistration: false
          },
          skillSigningKeys: serveRogueServerInfoKey ? [keyRogue] : [keyPrimary]
        })
      )
      return
    }

    if (pathname === '/api/v1/auth/login') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          token: 'test-session-token-123456',
          user: { id: 'user_1', email: 'alice@acme.com', displayName: 'Alice' },
          teams: [{ id: 'team_acme', name: 'Acme Corp', role: 'admin' }],
          activeTeamId: 'team_acme'
        })
      )
      return
    }

    if (pathname === '/api/v1/auth/me') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          user: { id: 'user_1', email: 'alice@acme.com', displayName: 'Alice' },
          teams: [{ id: 'team_acme', name: 'Acme Corp', role: 'admin' }],
          activeTeamId: 'team_acme'
        })
      )
      return
    }

    if (pathname === '/api/v1/teams/team_acme/nodes/auto-connect') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          node: { id: 'node_1', name: 'dev-mac', workspaces: [] },
          nodeToken: 'test-node-token-1234567890abcdef',
          mcpGatewayUrl: `http://${host}/mcp`,
          teamId: 'team_acme',
          skillSigningPublicKeys: [keyPrimary]
        })
      )
      return
    }

    if (pathname === '/api/v1/connector/skills/signing-keys') {
      signingKeysRequested += 1
      if (failSigningKeysWith503) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'service_unavailable' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          keys: serveRogueSigningKeys
            ? [keyRogue]
            : [keyRotated, { ...keyPrimary, active: false }]
        })
      )
      return
    }

    if (pathname === '/api/v1/skills/skill_rel/versions/2/files') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          skillId: 'skill_rel',
          version: 2,
          bundleHash,
          fileCount: bundleFiles.length,
          totalSize: bundleFiles.reduce((s, f) => s + f.size, 0),
          containsScripts: true,
          scriptCount: 1,
          subSkills: [{ path: 'sub/changelog/SKILL.md', slug: 'changelog', name: 'Changelog Helper' }],
          requires: [{ slug: 'git-conventions', raw: 'git-conventions' }],
          files: bundleFiles
        })
      )
      return
    }

    if (pathname.startsWith('/api/v1/skills/skill_rel/versions/2/files/')) {
      const rel = pathname.slice('/api/v1/skills/skill_rel/versions/2/files/'.length)
      seenFileRequests.push(rel)
      if (rel === 'scripts/verify.sh') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            path: 'scripts/verify.sh',
            sha256: sha256Hex(scriptSh),
            size: Buffer.byteLength(scriptSh, 'utf8'),
            mode: 493,
            isExecutable: true,
            isScript: true,
            mimeType: 'text/x-shellscript',
            isBinary: false,
            contentText: scriptSh
          })
        )
        return
      }
      if (rel === 'sub/changelog/SKILL.md') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            path: 'sub/changelog/SKILL.md',
            sha256: sha256Hex(subMd),
            size: Buffer.byteLength(subMd, 'utf8'),
            mode: 420,
            isExecutable: false,
            isScript: false,
            mimeType: 'text/markdown',
            isBinary: false,
            contentText: subMd
          })
        )
        return
      }
    }

    if (pathname === '/api/v1/skills/skill_rel/diff') {
      seenDiffRequests.push(reqUrl.search)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          skillId: 'skill_rel',
          slug: 'release-orchestrator',
          fromVersion: 1,
          toVersion: 2,
          fromBundleHash: null,
          toBundleHash: bundleHash,
          addedCount: 1,
          removedCount: 0,
          modifiedCount: 1,
          unchangedCount: 1,
          modeChangedCount: 0,
          scriptsChanged: true,
          files: [
            {
              path: 'scripts/verify.sh',
              status: 'added',
              isScript: true,
              isBinary: false,
              isSubSkill: false,
              newSha256: sha256Hex(scriptSh),
              newSize: Buffer.byteLength(scriptSh, 'utf8'),
              newMode: 493,
              modeChanged: false,
              unifiedDiff: '@@ -0,0 +1,3 @@\n+#!/usr/bin/env bash\n+set -euo pipefail\n+echo "verify"'
            }
          ]
        })
      )
      return
    }

    if (pathname === '/api/v1/connector/skills/manifest') {
      const generatedAt = '2026-12-17T12:00:00.000Z'
      const entry: SkillManifestEntry = {
        skillId: 'skill_rel',
        slug: 'release-orchestrator',
        name: 'Release Orchestrator',
        description: 'Release flow',
        scope: 'team',
        departmentId: null,
        enforcementMode: 'mandatory',
        targetAgents: ['codex', 'antigravity'],
        status: 'active',
        version: 2,
        contentHash: sha256Hex(rootMd),
        entry: 'SKILL.md',
        bundleHash,
        files: bundleFiles,
        fileCount: bundleFiles.length,
        totalSize: bundleFiles.reduce((s, f) => s + f.size, 0),
        containsScripts: true,
        scriptCount: 1,
        subSkills: [{ path: 'sub/changelog/SKILL.md', slug: 'changelog', name: 'Changelog Helper' }],
        requires: [{ slug: 'git-conventions', raw: 'git-conventions' }],
        effectiveDocsOnly: false,
        updatedAt: generatedAt
      }
      const manifestHash = sha256Hex(`manifest:${bundleHash}`)
      const payload = buildSkillManifestSigningPayload({
        teamId: 'team_acme',
        manifestHash,
        docsOnly: false,
        generatedAt,
        skills: [entry]
      })
      const sigValue = sign(null, Buffer.from(payload, 'utf8'), kpPrimary.privateKey).toString('base64')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          teamId: 'team_acme',
          generatedAt,
          manifestHash,
          docsOnly: false,
          signature: {
            algorithm: 'ed25519',
            keyId: keyPrimary.keyId,
            value: sigValue,
            signedAt: generatedAt
          },
          skills: [entry]
        })
      )
      return
    }

    if (pathname === '/api/v1/connector/skills/skill_rel/blobs/batch') {
      const blobMap: Record<string, { sha256: string; size: number; contentBase64: string }> = {
        [sha256Hex(rootMd)]: {
          sha256: sha256Hex(rootMd),
          size: Buffer.byteLength(rootMd, 'utf8'),
          contentBase64: Buffer.from(rootMd, 'utf8').toString('base64')
        },
        [sha256Hex(scriptSh)]: {
          sha256: sha256Hex(scriptSh),
          size: Buffer.byteLength(scriptSh, 'utf8'),
          contentBase64: Buffer.from(scriptSh, 'utf8').toString('base64')
        },
        [sha256Hex(subMd)]: {
          sha256: sha256Hex(subMd),
          size: Buffer.byteLength(subMd, 'utf8'),
          contentBase64: Buffer.from(subMd, 'utf8').toString('base64')
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ blobs: blobMap }))
      return
    }

    if (pathname === '/api/v1/connector/heartbeat') {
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

    if (pathname === '/api/v1/connector/jobs/lease') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jobs: [] }))
      return
    }

    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const baseUrl = `http://127.0.0.1:${addr.port}`

  let bridge1: EnterpriseBridge | null = null
  let bridge2: EnterpriseBridge | null = null
  try {
    const callbacks = {
      onAuthStateChange() {},
      onConnectorStatusChange() {},
      onSessionEvent() {}
    }

    bridge1 = new EnterpriseBridge(tmpDir, callbacks)
    const infoRes = await bridge1.fetchServerInfo(baseUrl)
    assert.equal(infoRes.ok, true)
    assert.equal(infoRes.serverInfo?.skillSigningKeys?.length, 1)
    assert.equal(bridge1.getPinnedSkillSigningKeys(baseUrl)[0]?.keyId, keyPrimary.keyId)

    const loginRes = await bridge1.login({
      serverUrl: baseUrl,
      email: 'alice@acme.com',
      password: 'test-password'
    })
    assert.equal(loginRes.ok, true)

    // Wait for embedded connector to start with pinned Ed25519 key & sync the signed bundle
    await bridge1.autoConnectAndStartDaemon()
    const syncRes = await bridge1.syncSkillsNow({ forceFlushAgy: true })
    assert.equal(syncRes.ok, true)
    assert.equal(syncRes.summary?.bundleCount, 1)
    assert.equal(syncRes.summary?.scriptSkillCount, 1)
    const syncedRel = syncRes.summary?.skills.find((s) => s.slug === 'release-orchestrator')
    assert.ok(syncedRel)
    assert.equal(syncedRel.bundleHash, bundleHash)
    assert.equal(syncedRel.fileCount, 3)
    assert.equal(syncedRel.containsScripts, true)
    assert.equal(syncedRel.scriptCount, 1)
    assert.equal(syncedRel.subSkills?.[0]?.slug, 'changelog')
    assert.equal(syncedRel.requires?.[0]?.slug, 'git-conventions')
    assert.equal(syncedRel.effectiveDocsOnly, false)

    // Bundle file listing, nested POSIX file fetch, traversal guard, and multi-file diff
    const filesRes = await bridge1.getSkillVersionFiles('skill_rel', 2)
    assert.equal(filesRes.ok, true)
    assert.equal(filesRes.data?.fileCount, 3)
    assert.equal(filesRes.data?.containsScripts, true)
    assert.equal(filesRes.data?.scriptCount, 1)
    assert.equal(filesRes.data?.subSkills.length, 1)
    assert.equal(filesRes.data?.requires.length, 1)

    const scriptRes = await bridge1.getSkillVersionFileContent('skill_rel', 2, 'scripts/verify.sh')
    assert.equal(scriptRes.ok, true)
    assert.equal(scriptRes.data?.isScript, true)
    assert.equal(scriptRes.data?.mode, 493)
    assert.equal(scriptRes.data?.contentText, scriptSh)

    const subRes = await bridge1.getSkillVersionFileContent('skill_rel', 2, 'sub/changelog/SKILL.md')
    assert.equal(subRes.ok, true)
    assert.equal(subRes.data?.contentText, subMd)
    assert.deepEqual(seenFileRequests, ['scripts/verify.sh', 'sub/changelog/SKILL.md'])

    const badPathRes = await bridge1.getSkillVersionFileContent('skill_rel', 2, '../etc/passwd')
    assert.equal(badPathRes.ok, false)
    assert.equal(badPathRes.status, 400)

    const diffRes = await bridge1.getSkillDiff('skill_rel', { from: 1, to: 2 })
    assert.equal(diffRes.ok, true)
    assert.equal(diffRes.data?.scriptsChanged, true)
    assert.equal(diffRes.data?.addedCount, 1)
    assert.ok(seenDiffRequests[0]?.includes('from=1') && seenDiffRequests[0]?.includes('to=2'))

    // Disjoint rogue signing-key refresh must be rejected to preserve pinned trust anchor
    serveRogueSigningKeys = true
    const rejectedRogue = await bridge1.refreshSkillSigningKeys('test-node-token-1234567890abcdef')
    assert.deepEqual(
      rejectedRogue.map((k) => k.keyId),
      [keyPrimary.keyId]
    )

    // Disjoint rogue key on unauthenticated /api/v1/server-info (via fetchServerInfo AND /signing-keys 503 fallback)
    // must NEVER overwrite existing pinned keys or cachedServerInfo
    serveRogueServerInfoKey = true
    const rogueInfoRes = await bridge1.fetchServerInfo(baseUrl)
    assert.equal(rogueInfoRes.ok, true)
    assert.deepEqual(
      bridge1.getPinnedSkillSigningKeys(baseUrl).map((k) => k.keyId),
      [keyPrimary.keyId]
    )
    assert.deepEqual(
      rogueInfoRes.serverInfo?.skillSigningKeys?.map((k) => k.keyId),
      [keyPrimary.keyId]
    )

    failSigningKeysWith503 = true
    const fallbackAfter503 = await bridge1.refreshSkillSigningKeys('test-node-token-1234567890abcdef')
    assert.deepEqual(
      fallbackAfter503.map((k) => k.keyId),
      [keyPrimary.keyId]
    )
    assert.deepEqual(
      bridge1.getPinnedSkillSigningKeys(baseUrl).map((k) => k.keyId),
      [keyPrimary.keyId]
    )
    failSigningKeysWith503 = false
    serveRogueServerInfoKey = false

    // Key refresh via /api/v1/connector/skills/signing-keys with overlapping pinned key updates pins & persists to disk
    serveRogueSigningKeys = false
    const refreshedKeys = await bridge1.refreshSkillSigningKeys('test-node-token-1234567890abcdef')
    assert.equal(signingKeysRequested, 3)
    assert.deepEqual(
      refreshedKeys.map((k) => k.keyId),
      [keyRotated.keyId, keyPrimary.keyId]
    )

    await bridge1.shutdown()
    bridge1 = null

    // Fresh EnterpriseBridge instance restores persisted pinned signing keys from tboat-enterprise.json
    bridge2 = new EnterpriseBridge(tmpDir, callbacks)
    await bridge2.restoreSavedSpaceContextFromDisk()
    const restoredKeys = bridge2.getPinnedSkillSigningKeys(baseUrl)
    assert.deepEqual(
      restoredKeys.map((k) => k.keyId),
      [keyRotated.keyId, keyPrimary.keyId]
    )
    assert.equal(sanitizeSkillSigningKeys([keyPrimary, keyPrimary, { invalid: true }]).length, 1)
  } finally {
    if (bridge1) await bridge1.shutdown().catch(() => undefined)
    if (bridge2) await bridge2.shutdown().catch(() => undefined)
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('enrichSyncedSkillsSummary surfaces bundle metadata directly and via .tboat-managed.json fallback', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-desktop-bundle-summary-'))
  try {
    const relDir = path.join(tmpDir, 'release-orchestrator')
    await mkdir(relDir, { recursive: true })
    const hashA = sha256Hex('root-md')
    const hashScript = sha256Hex('#!/bin/sh\necho ok\n')
    const hashSub = sha256Hex('sub-md')
    const bundleHash = computeBundleHash([
      { path: 'SKILL.md', sha256: hashA, size: 120, mode: 420 },
      { path: 'scripts/check.sh', sha256: hashScript, size: 48, mode: 493 },
      { path: 'sub/lint/SKILL.md', sha256: hashSub, size: 96, mode: 420 }
    ])

    const docsDir = path.join(tmpDir, 'policy-docs')
    await mkdir(docsDir, { recursive: true })
    await writeFile(
      path.join(docsDir, '.tboat-managed.json'),
      JSON.stringify({
        managedBy: 'tboat',
        skillId: 'skill_docs',
        slug: 'policy-docs',
        dependencyTargetAgents: ['antigravity']
      }),
      'utf8'
    )

    await writeFile(
      path.join(relDir, '.tboat-managed.json'),
      JSON.stringify({
        managedBy: 'tboat',
        skillId: 'skill_rel',
        slug: 'release-orchestrator',
        bundleHash,
        docsOnly: false,
        subSkills: [{ path: 'sub/lint/SKILL.md', slug: 'lint', name: 'Lint Helper' }],
        requires: [{ slug: 'git-conventions', raw: 'git-conventions@^2', constraint: '^2' }],
        dependencyTargetAgents: ['antigravity'],
        managedFiles: [
          { path: 'SKILL.md', sha256: hashA, diskSha256: hashA, size: 120, mode: 420, isExecutable: false },
          { path: 'scripts/check.sh', sha256: hashScript, diskSha256: hashScript, size: 48, mode: 493, isExecutable: true },
          { path: 'sub/lint/SKILL.md', sha256: hashSub, diskSha256: hashSub, size: 96, mode: 420, isExecutable: false }
        ]
      }),
      'utf8'
    )

    const rawSummary = {
      primarySkillsDir: tmpDir,
      totalCount: 2,
      activeCount: 2,
      mandatoryCount: 1,
      disabledCount: 0,
      lastSyncAt: '2026-12-17T00:00:00.000Z',
      skills: [
        // Item 1: legacy minimal connector item -> enriched from .tboat-managed.json
        {
          skillId: 'skill_rel',
          slug: 'release-orchestrator',
          name: 'Release Orchestrator',
          description: 'Full bundle',
          scope: 'team' as const,
          departmentId: null,
          version: 3,
          contentHash: hashA,
          enforcementMode: 'mandatory' as const,
          targetAgents: ['codex', 'antigravity'] as AgentKind[],
          status: 'active' as const,
          skillPath: path.join(relDir, 'SKILL.md'),
          syncedAt: '2026-12-17T00:00:00.000Z'
        },
        // Item 2: modern connector item with bundle fields directly populated
        {
          skillId: 'skill_docs',
          slug: 'policy-docs',
          name: 'Policy Docs',
          description: 'Docs-only bundle',
          scope: 'team' as const,
          departmentId: null,
          version: 1,
          contentHash: hashA,
          bundleHash: sha256Hex('docs-bundle'),
          fileCount: 2,
          totalSize: 512,
          containsScripts: false,
          scriptCount: 0,
          effectiveDocsOnly: true,
          subSkills: [],
          requires: [],
          enforcementMode: 'optional' as const,
          targetAgents: ['codex'] as AgentKind[],
          status: 'active' as const,
          skillPath: path.join(tmpDir, 'policy-docs', 'SKILL.md'),
          syncedAt: '2026-12-17T00:00:00.000Z'
        }
      ]
    } as SyncedSkillsSummary

    const enriched = await enrichSyncedSkillsSummary(rawSummary)
    assert.equal(enriched.bundleCount, 2)
    assert.equal(enriched.scriptSkillCount, 1)
    assert.equal(enriched.docsOnlyCount, 1)
    assert.equal(enriched.docsOnly, false)

    const rel = enriched.skills[0]!
    assert.equal(rel.bundleHash, bundleHash)
    assert.equal(rel.fileCount, 3)
    assert.equal(rel.totalSize, 264)
    assert.equal(rel.containsScripts, true)
    assert.equal(rel.scriptCount, 1)
    assert.equal(rel.effectiveDocsOnly, false)
    assert.equal(rel.subSkills?.[0]?.slug, 'lint')
    assert.equal(rel.requires?.[0]?.raw, 'git-conventions@^2')
    assert.deepEqual(rel.dependencyTargetAgents, ['antigravity'])

    // Item 2 had all 6 bundle fields populated except dependencyTargetAgents — needsDiskFallback must still hydrate it
    const docs = enriched.skills[1]!
    assert.equal(docs.fileCount, 2)
    assert.equal(docs.effectiveDocsOnly, true)
    assert.equal(docs.containsScripts, false)
    assert.deepEqual(docs.dependencyTargetAgents, ['antigravity'])
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('LocalAgentEngine labels Antigravity empty-path skills, deduplicates embedded sub-skills on native mirrors, and enforces dependencyTargetAgents safely', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-desktop-bundle-engine-'))
  try {
    const spaceManager = new SpaceManager(tmpDir)
    await spaceManager.init()
    await spaceManager.syncEnterpriseContext({
      authenticated: true,
      serverUrl: 'https://tboat.acme.com',
      teamId: 'team_acme',
      teamName: 'Acme Corp',
      autoSwitchToEnterprise: true
    })
    const entKey = spaceManager.getActiveSpaceKey()
    const entPaths = spaceManager.getPaths(entKey)
    await spaceManager.ensureSpaceDirs(entKey)

    const primaryBundleDir = path.join(entPaths.skillsDir, 'release-orchestrator')
    const codexBundleDir = path.join(entPaths.codexHomeDir, 'skills', 'release-orchestrator')
    const agyBundleDir = path.join(entPaths.agyGeminiDir, 'config', 'skills', 'release-orchestrator')
    const agyDepDir = path.join(entPaths.agyGeminiDir, 'config', 'skills', 'git-conventions')
    const outsideFile = path.join(tmpDir, 'outside-secret.md')

    await mkdir(path.join(primaryBundleDir, 'sub', 'changelog'), { recursive: true })
    await mkdir(path.join(primaryBundleDir, 'sub', 'evil'), { recursive: true })
    await mkdir(path.join(codexBundleDir, 'sub', 'changelog'), { recursive: true })
    await mkdir(path.join(agyBundleDir, 'sub', 'changelog'), { recursive: true })
    await mkdir(agyDepDir, { recursive: true })
    await writeFile(path.join(primaryBundleDir, 'SKILL.md'), '# Release\n', 'utf8')
    await writeFile(path.join(primaryBundleDir, 'sub', 'changelog', 'SKILL.md'), '# Changelog\n', 'utf8')
    await writeFile(path.join(codexBundleDir, 'SKILL.md'), '# Release\n', 'utf8')
    await writeFile(path.join(codexBundleDir, 'sub', 'changelog', 'SKILL.md'), '# Changelog\n', 'utf8')
    await writeFile(path.join(agyBundleDir, 'SKILL.md'), '# Release AGY\n', 'utf8')
    await writeFile(path.join(agyBundleDir, 'sub', 'changelog', 'SKILL.md'), '# Changelog AGY\n', 'utf8')
    await writeFile(path.join(agyDepDir, 'SKILL.md'), '# Git Conventions AGY\n', 'utf8')
    await writeFile(outsideFile, 'SECRET\n', 'utf8')
    await symlink(outsideFile, path.join(primaryBundleDir, 'sub', 'evil', 'SKILL.md'))

    const teamSummary: TboatSyncedSkillsSummary = {
      primarySkillsDir: entPaths.skillsDir,
      totalCount: 3,
      activeCount: 3,
      mandatoryCount: 1,
      disabledCount: 0,
      bundleCount: 1,
      scriptSkillCount: 1,
      docsOnlyCount: 1,
      lastSyncAt: '2026-12-17T00:00:00.000Z',
      skills: [
        {
          skillId: 'skill_rel',
          slug: 'release-orchestrator',
          name: 'Release Orchestrator',
          description: 'Full release bundle',
          scope: 'team',
          departmentId: null,
          version: 4,
          contentHash: sha256Hex('root'),
          bundleHash: sha256Hex('bundle'),
          fileCount: 4,
          totalSize: 1024,
          containsScripts: true,
          scriptCount: 1,
          effectiveDocsOnly: false,
          subSkills: [
            { path: 'sub/changelog/SKILL.md', slug: 'changelog', name: 'Changelog Helper', description: 'Generates notes' },
            { path: 'sub/evil/SKILL.md', slug: 'evil', name: 'Symlink Escape' }
          ],
          requires: [{ slug: 'git-conventions', raw: 'git-conventions' }],
          enforcementMode: 'mandatory',
          targetAgents: ['codex', 'antigravity'],
          status: 'active',
          skillPath: path.join(primaryBundleDir, 'SKILL.md'),
          skillDir: primaryBundleDir,
          syncedAt: '2026-12-17T00:00:00.000Z'
        },
        {
          skillId: 'skill_git',
          slug: 'git-conventions',
          name: 'Git Conventions',
          description: 'Shared dependency skill',
          scope: 'team',
          departmentId: null,
          version: 2,
          contentHash: sha256Hex('git'),
          bundleHash: sha256Hex('git-bundle'),
          fileCount: 1,
          totalSize: 256,
          containsScripts: false,
          scriptCount: 0,
          effectiveDocsOnly: true,
          subSkills: [],
          requires: [],
          enforcementMode: 'optional',
          targetAgents: ['codex'],
          dependencyTargetAgents: ['antigravity'],
          status: 'active',
          skillPath: path.join(entPaths.skillsDir, 'git-conventions', 'SKILL.md'),
          syncedAt: '2026-12-17T00:00:00.000Z'
        },
        {
          skillId: 'skill_missing_agy',
          slug: 'not-on-disk-skill',
          name: 'Not On Disk',
          description: 'Never flushed to AGY mirror',
          scope: 'team',
          departmentId: null,
          version: 1,
          contentHash: sha256Hex('missing'),
          fileCount: 1,
          containsScripts: false,
          scriptCount: 0,
          enforcementMode: 'optional',
          targetAgents: ['antigravity'],
          status: 'active',
          skillPath: path.join(entPaths.skillsDir, 'not-on-disk-skill', 'SKILL.md'),
          syncedAt: '2026-12-17T00:00:00.000Z'
        }
      ]
    }

    // Verify prefix safety & root vs sub-skill labeling
    const siblingItem = labelManagedBundleSkill(
      {
        slug: 'release-orchestrator-extra',
        name: 'Extra',
        description: 'Unrelated local skill',
        path: path.join(entPaths.codexHomeDir, 'skills', 'release-orchestrator-extra', 'SKILL.md'),
        source: 'local'
      },
      path.join(entPaths.codexHomeDir, 'skills'),
      teamSummary.skills
    )
    assert.equal(siblingItem.managedSkillId, undefined)
    assert.equal(siblingItem.parentSkillSlug, undefined)

    const settings: AppSettings = {
      theme: 'system',
      language: 'en',
      defaultAgentType: 'codex',
      defaultPermissionMode: 'ask',
      defaultModelByAgent: { codex: null, antigravity: null },
      defaultReasoningEffortByAgent: { codex: 'medium', antigravity: 'medium' },
      defaultServiceTier: null,
      enabledAgents: { codex: true, antigravity: true },
      autoTitleSessions: false,
      notificationsEnabled: false,
      soundEffectsEnabled: false
    }

    const engine = new LocalAgentEngine({
      userDataPath: tmpDir,
      spaceManager,
      getMcpEnv: () => null,
      getSyncedSkillsSummary: async () => teamSummary,
      getProject: () => null,
      getSettings: () => settings,
      getMainWindow: () => null,
      emitEvent: () => undefined
    })

    engine.registerAdapter(
      makeStubAdapter('codex', [
        {
          slug: 'release-orchestrator',
          name: 'release-orchestrator',
          description: 'raw',
          path: path.join(codexBundleDir, 'SKILL.md'),
          source: 'local',
          agentType: 'codex'
        },
        {
          slug: 'changelog',
          name: 'changelog',
          description: 'raw sub',
          path: path.join(codexBundleDir, 'sub', 'changelog', 'SKILL.md'),
          source: 'local',
          agentType: 'codex'
        }
      ])
    )
    // Antigravity ACP commands always emit path: '' (agyCommandsToSkills)
    engine.registerAdapter(
      makeStubAdapter('antigravity', [
        {
          slug: 'release-orchestrator',
          name: 'release-orchestrator',
          description: 'raw agy root',
          path: '',
          source: 'local',
          agentType: 'antigravity'
        },
        {
          slug: 'changelog',
          name: 'changelog',
          description: 'raw agy sub',
          path: '',
          source: 'local',
          agentType: 'antigravity'
        },
        {
          slug: 'git-conventions',
          name: 'git-conventions',
          description: 'raw agy dep',
          path: '',
          source: 'local',
          agentType: 'antigravity'
        },
        {
          slug: 'not-on-disk-skill',
          name: 'not-on-disk-skill',
          description: 'not mirrored on disk',
          path: '',
          source: 'local',
          agentType: 'antigravity'
        }
      ])
    )

    const caps = await engine.getCapabilities({ refresh: true })
    const codexRoot = caps.codex.skills.find((s) => s.slug === 'release-orchestrator')
    assert.ok(codexRoot)
    assert.equal(codexRoot.managedSkillId, 'skill_rel')
    assert.equal(codexRoot.managedVersion, 4)
    assert.equal(codexRoot.fileCount, 4)
    assert.equal(codexRoot.containsScripts, true)
    assert.equal(codexRoot.scriptCount, 1)
    assert.equal(codexRoot.subSkills?.length, 2)
    assert.equal(codexRoot.requires?.length, 1)

    const codexSub = caps.codex.skills.find((s) => s.slug === 'changelog')
    assert.ok(codexSub)
    assert.equal(codexSub.managedSkillId, undefined)
    assert.equal(codexSub.parentSkillId, 'skill_rel')
    assert.equal(codexSub.parentSkillSlug, 'release-orchestrator')
    assert.equal(codexSub.subSkillPath, 'sub/changelog/SKILL.md')
    assert.equal(codexSub.source, 'team_mandatory')

    // #36 #2: Antigravity empty-path team skill gets verified disk path & full bundle metadata ("Add to draft" match!)
    const agyRoot = caps.antigravity.skills.find((s) => s.slug === 'release-orchestrator')
    assert.ok(agyRoot)
    assert.equal(agyRoot.path, path.join(agyBundleDir, 'SKILL.md'))
    assert.equal(agyRoot.managedSkillId, 'skill_rel')
    assert.equal(agyRoot.managedVersion, 4)
    assert.equal(agyRoot.source, 'team_mandatory')
    assert.equal(agyRoot.enforcementMode, 'mandatory')
    assert.equal(agyRoot.fileCount, 4)
    assert.equal(agyRoot.subSkills?.length, 2)
    assert.equal(agyRoot.requires?.length, 1)
    assert.equal(agyRoot.subSkillPath, undefined)

    // Antigravity embedded sub-skill with empty path gets resolved & labeled without managedSkillId
    const agySub = caps.antigravity.skills.find((s) => s.slug === 'changelog')
    assert.ok(agySub)
    assert.equal(agySub.path, path.join(agyBundleDir, 'sub', 'changelog', 'SKILL.md'))
    assert.equal(agySub.managedSkillId, undefined)
    assert.equal(agySub.parentSkillId, 'skill_rel')
    assert.equal(agySub.parentSkillSlug, 'release-orchestrator')
    assert.equal(agySub.subSkillPath, 'sub/changelog/SKILL.md')
    assert.equal(agySub.source, 'team_mandatory')

    // #36 #5: dependencyTargetAgents=['antigravity'] + empty ACP path resolved & labeled on antigravity snapshot
    const agyDep = caps.antigravity.skills.find((s) => s.slug === 'git-conventions')
    assert.ok(agyDep)
    assert.equal(agyDep.path, path.join(agyDepDir, 'SKILL.md'))
    assert.equal(agyDep.managedSkillId, 'skill_git')
    assert.equal(agyDep.managedVersion, 2)
    assert.equal(agyDep.source, 'team_optional')
    assert.equal(agyDep.effectiveDocsOnly, true)

    // Non-existent mirror on disk must NEVER have a path fabricated
    const agyMissing = caps.antigravity.skills.find((s) => s.slug === 'not-on-disk-skill')
    assert.ok(agyMissing)
    assert.equal(agyMissing.path, '')
    assert.equal(agyMissing.managedSkillId, undefined)
    assert.equal(agyMissing.source, 'local')

    // #36 #3: listAvailableSkills deduplicates embedded sub-skills & preserves real native mirror paths
    const available = await engine.listAvailableSkills(null)
    const rootAvail = available.find((s) => s.slug === 'release-orchestrator')
    assert.ok(rootAvail)
    assert.equal(rootAvail.path, path.join(codexBundleDir, 'SKILL.md'))
    assert.equal(rootAvail.fileCount, 4)
    assert.equal(rootAvail.containsScripts, true)

    const allChangelogEntries = available.filter(
      (s) =>
        s.subSkillPath === 'sub/changelog/SKILL.md' ||
        s.slug === 'changelog' ||
        s.slug === 'release-orchestrator/changelog'
    )
    assert.equal(allChangelogEntries.length, 1, 'embedded sub-skill must not be duplicated')
    const subAvail = allChangelogEntries[0]!
    assert.equal(subAvail.path, path.join(codexBundleDir, 'sub', 'changelog', 'SKILL.md'))
    assert.equal(subAvail.parentSkillId, 'skill_rel')
    assert.equal(subAvail.parentSkillSlug, 'release-orchestrator')
    assert.equal(subAvail.subSkillPath, 'sub/changelog/SKILL.md')
    assert.equal(subAvail.source, 'team_mandatory')
    assert.equal(subAvail.managedSkillId, undefined)

    const evilSub = available.find((s) => s.subSkillPath === 'sub/evil/SKILL.md')
    assert.equal(evilSub, undefined)

    await engine.disposeAll()
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('SkillBundleInspector file tree builder, path traversal rejection, version-diff fallback, and IPC/preload wiring', async () => {
  const files: SkillBundleFile[] = [
    { path: 'references/guide.md', sha256: 'a'.repeat(64), size: 2048, mode: 420, isExecutable: false },
    { path: 'scripts/deploy.sh', sha256: 'b'.repeat(64), size: 512, mode: 493, isExecutable: true },
    { path: 'sub/lint/SKILL.md', sha256: 'c'.repeat(64), size: 1024, mode: 420, isExecutable: false },
    { path: 'SKILL.md', sha256: 'd'.repeat(64), size: 300, mode: 420, isExecutable: false }
  ]
  const tree = buildBundleFileTree(files)
  assert.equal(tree[0]?.kind, 'file')
  assert.equal(tree[0]?.path, 'SKILL.md')
  assert.equal(tree[0]?.isEntry, true)

  const dirs = tree.slice(1)
  assert.deepEqual(
    dirs.map((d) => d.name),
    ['references', 'scripts', 'sub']
  )

  const scriptFile = dirs[1]?.children?.[0]
  assert.equal(scriptFile?.path, 'scripts/deploy.sh')
  assert.equal(scriptFile?.isScript, true)

  const subSkillFile = dirs[2]?.children?.[0]?.children?.[0]
  assert.equal(subSkillFile?.path, 'sub/lint/SKILL.md')
  assert.equal(subSkillFile?.isSubSkill, true)

  assert.equal(formatBundleBytes(512), '512 B')
  assert.equal(formatBundleBytes(1536), '1.5 KB')
  assert.equal(formatOctalMode(493), '0755')
  assert.equal(formatOctalMode(420), '0644')
  assert.equal(encodeBundlePathForApi('sub/my dir/SKILL.md'), 'sub/my%20dir/SKILL.md')
  assert.equal(encodeSkillBundleFilePath('sub/lint/SKILL.md'), 'sub/lint/SKILL.md')
  // #36 #8: both renderer and main path encoders must reject traversal / absolute paths
  assert.throws(() => encodeBundlePathForApi('../../diff'))
  assert.throws(() => encodeBundlePathForApi('/etc/passwd'))
  assert.throws(() => encodeSkillBundleFilePath('../secret.txt'))
  assert.throws(() => encodeSkillBundleFilePath('/etc/passwd'))

  // #36 #9: oldest visible version in filtered version list falls back to 0 (never hidden/rejected version)
  const filteredVisibleVersions = [{ version: 5 }, { version: 2 }]
  assert.equal(resolveVersionDiffFromVersion(filteredVisibleVersions, 0), 2)
  assert.equal(resolveVersionDiffFromVersion(filteredVisibleVersions, 1), 0)
  assert.equal(resolveVersionDiffFromVersion([{ version: 2 }], 0), 0)

  // #36 #8: verify IPC channels are registered in main/index.ts, exposed in preload/index.ts, and called from SkillBundleInspector.tsx
  assert.equal(IPC_CHANNELS.ENTERPRISE_GET_SKILL_VERSION_FILES, 'tboat:enterprise:get-skill-version-files')
  assert.equal(IPC_CHANNELS.ENTERPRISE_GET_SKILL_VERSION_FILE_CONTENT, 'tboat:enterprise:get-skill-version-file-content')
  assert.equal(IPC_CHANNELS.ENTERPRISE_GET_SKILL_DIFF, 'tboat:enterprise:get-skill-diff')

  const [mainSrc, preloadSrc, inspectorSrc] = await Promise.all([
    readFile(path.resolve('src/main/index.ts'), 'utf8'),
    readFile(path.resolve('src/preload/index.ts'), 'utf8'),
    readFile(path.resolve('src/renderer/components/SkillBundleInspector.tsx'), 'utf8')
  ])
  for (const ch of [
    'ENTERPRISE_GET_SKILL_VERSION_FILES',
    'ENTERPRISE_GET_SKILL_VERSION_FILE_CONTENT',
    'ENTERPRISE_GET_SKILL_DIFF'
  ]) {
    assert.ok(mainSrc.includes(`IPC_CHANNELS.${ch}`), `main/index.ts must handle ${ch}`)
    assert.ok(preloadSrc.includes(`CH.${ch}`), `preload/index.ts must invoke ${ch}`)
  }
  assert.ok(inspectorSrc.includes('getSkillVersionFiles('))
  assert.ok(inspectorSrc.includes('getSkillVersionFileContent('))
  assert.ok(inspectorSrc.includes('getSkillDiff('))
  assert.equal(inspectorSrc.includes('enterpriseApi'), false, 'SkillBundleInspector must use typed IPC instead of raw enterpriseApi')
})
