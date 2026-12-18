import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  CURRENT_PROTOCOL_VERSION,
  type ServerInfoResponse,
} from '@tboat/protocol';
import type { AdapterRegistry } from '../src/adapters/index.js';
import type {
  AgentAdapter,
  ReadOnlyStructuredPromptResult,
  RunTurnResult,
} from '../src/adapters/types.js';
import {
  ConnectorApiClient,
  isAuthRejectionError,
  isTransientServerError,
} from '../src/daemon/api-client.js';
import {
  loadConnectorConfig,
  saveConnectorConfig,
  type ConnectorConfig,
} from '../src/daemon/config.js';
import { ConnectorDaemon } from '../src/daemon/daemon.js';
import { computeSha256Hex } from '../src/sync/skill-sync.js';

function createFakeRegistry(): AdapterRegistry {
  const fakeAdapter: AgentAdapter = {
    id: 'codex',
    async detectInstalled() {
      return {
        kind: 'codex',
        available: true,
        version: '0.173.0',
        binaryPath: '/bin/codex',
        supportsChat: true,
      };
    },
    async runTurn(): Promise<RunTurnResult> {
      throw new Error('not used in offline resilience tests');
    },
    async runReadOnlyStructuredPrompt<T>(): Promise<ReadOnlyStructuredPromptResult<T>> {
      throw new Error('not used in offline resilience tests');
    },
  };
  return {
    codex: fakeAdapter,
    antigravity: { ...fakeAdapter, id: 'antigravity' },
    get: () => fakeAdapter,
    detectAll: async () => [await fakeAdapter.detectInstalled()],
    pickAvailable: async () => fakeAdapter,
  };
}

function makeServerInfo(
  baseUrl: string,
  version: string,
  capabilities: string[],
): ServerInfoResponse {
  return {
    canonicalUrl: baseUrl,
    mode: 'single_company',
    initialized: true,
    companyName: 'Resilience Corp',
    company: { id: 'team-res', name: 'Resilience Corp', companyCode: 'res' },
    serverVersion: version,
    protocolVersion: CURRENT_PROTOCOL_VERSION,
    minClientVersion: '0.1.0',
    capabilities,
    endpoints: {
      api: `${baseUrl}/api/v1`,
      admin: `${baseUrl}/admin/`,
      mcp: `${baseUrl}/mcp`,
    },
    registration: {
      policy: 'approval_required',
      requireInviteCode: false,
      allowedEmailDomains: [],
      enforceEmailDomainForRegistration: false,
    },
  };
}

describe('Connector offline resilience & server capability awareness', () => {
  it('1. ConnectorApiClient.discoverServer degrades gracefully on ECONNREFUSED, 503, and timeout while distinguishing 403 revocation and checking capabilities', async () => {
    let mode: 'online' | '503' | 'hang' | 'suspended' = 'online';
    const server = http.createServer((req, res) => {
      if (req.url !== '/api/v1/server-info') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (mode === 'hang') {
        // Deliberately never respond so timeout triggers
        return;
      }
      if (mode === '503') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'service_unavailable', message: 'Upstream down' }));
        return;
      }
      if (mode === 'suspended') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'tenant_suspended', message: 'Suspended' }));
        return;
      }
      const host = req.headers.host || '127.0.0.1';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          makeServerInfo(`http://${host}`, '1.2.0', [
            'server_info',
            'single_company_bootstrap',
            'skill_bundles',
            'requirement_board',
            'cap_b',
          ]),
        ),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Online discovery + capability checks
      const online = await ConnectorApiClient.discoverServer(baseUrl, { timeoutMs: 500 });
      assert.equal(online.connectionState, 'online');
      assert.equal(online.transient, false);
      assert.equal(online.authRejected, false);
      assert.ok(online.serverInfo);
      assert.equal(
        ConnectorApiClient.hasServerCapability(online.serverInfo, 'requirement_board'),
        true,
      );
      assert.equal(
        ConnectorApiClient.hasServerCapability(online.serverInfo, 'update_status'),
        false,
      );
      assert.equal(
        ConnectorApiClient.hasAllServerCapabilities(online.serverInfo, [
          'server_info',
          'skill_bundles',
        ]),
        true,
      );

      // Custom feature gating via @tboat/protocol
      const featB = ConnectorApiClient.evaluateFeature(
        {
          id: 'feature_c_using_b',
          requiredCapabilities: ['cap_b'],
          availableOffline: false,
          minServerVersionHint: '1.2.0',
        },
        { serverInfo: online.serverInfo, connectionState: online.connectionState },
      );
      assert.equal(featB.enabled, true);

      // 503 outage -> fail-soft offline (not auth_revoked)
      mode = '503';
      const outage503 = await ConnectorApiClient.discoverServer(baseUrl, { timeoutMs: 500 });
      assert.equal(outage503.connectionState, 'offline');
      assert.equal(outage503.transient, true);
      assert.equal(outage503.authRejected, false);

      // Timeout -> aborts promptly and degrades to offline
      mode = 'hang';
      const timedOut = await ConnectorApiClient.discoverServer(baseUrl, { timeoutMs: 80 });
      assert.equal(timedOut.connectionState, 'offline');
      assert.equal(timedOut.transient, true);
      assert.equal(timedOut.authRejected, false);

      // Explicit 403 -> auth_revoked
      mode = 'suspended';
      const revoked = await ConnectorApiClient.discoverServer(baseUrl, { timeoutMs: 500 });
      assert.equal(revoked.connectionState, 'auth_revoked');
      assert.equal(revoked.authRejected, true);
      assert.equal(revoked.transient, false);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Closed port (ECONNREFUSED) -> fail-soft offline
    const refused = await ConnectorApiClient.discoverServer(baseUrl, { timeoutMs: 500 });
    assert.equal(refused.connectionState, 'offline');
    assert.equal(refused.transient, true);
    assert.equal(refused.authRejected, false);
    assert.equal(isTransientServerError(new TypeError('fetch failed')), true);
    assert.equal(isAuthRejectionError(new TypeError('fetch failed')), false);
  });

  it('2. ConnectorDaemon survives transient 503/timeout/ECONNREFUSED outages with backoff, preserves credentials & local skills, and recovers cleanly', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-connector-offline-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const skillsDir = path.join(tmpRoot, 'skills');
    const tboatHome = path.join(tmpRoot, 'home');
    await mkdir(wsDir, { recursive: true });

    const prevHome = process.env.TBOAT_HOME;
    process.env.TBOAT_HOME = tboatHome;

    const skillContent = '# Resilient Skill\n\n## Steps\n1. Stay local when offline.\n';
    const skillHash = computeSha256Hex(skillContent);

    let serverMode: 'online' | '503' | 'hang' = 'online';
    const heartbeatAttempts: number[] = [];
    let manifestRequests = 0;

    let server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      if (serverMode === 'hang') {
        return;
      }
      if (serverMode === '503') {
        if (url === '/api/v1/connector/heartbeat') heartbeatAttempts.push(Date.now());
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'service_unavailable', message: 'Temporary outage' }));
        return;
      }

      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && url === '/api/v1/connector/skills/manifest') {
        manifestRequests += 1;
        res.end(
          JSON.stringify({
            teamId: 'team-res',
            generatedAt: '2026-12-17T00:00:00.000Z',
            manifestHash: 'manifest-res-1',
            skills: [
              {
                skillId: 'sk-res',
                slug: 'resilient-skill',
                name: 'Resilient Skill',
                description: 'Stays intact offline',
                scope: 'team',
                enforcementMode: 'mandatory',
                targetAgents: ['codex', 'antigravity'],
                status: 'active',
                version: 1,
                contentHash: skillHash,
                updatedAt: '2026-12-17T00:00:00.000Z',
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url === '/api/v1/connector/skills/sk-res/content') {
        res.end(
          JSON.stringify({
            skillId: 'sk-res',
            slug: 'resilient-skill',
            name: 'Resilient Skill',
            description: 'Stays intact offline',
            version: 1,
            content: skillContent,
            contentHash: skillHash,
            enforcementMode: 'mandatory',
            targetAgents: ['codex', 'antigravity'],
            status: 'active',
            updatedAt: '2026-12-17T00:00:00.000Z',
          }),
        );
        return;
      }
      if (req.method === 'POST' && url === '/api/v1/connector/heartbeat') {
        heartbeatAttempts.push(Date.now());
        res.end(
          JSON.stringify({
            ok: true,
            serverTime: new Date().toISOString(),
            nodeStatus: 'online',
            mandatorySkillsVersionHash: 'manifest-res-1',
          }),
        );
        return;
      }
      if (req.method === 'POST' && url === '/api/v1/connector/jobs/lease') {
        res.end(JSON.stringify({ jobs: [] }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const port = addr.port;
    const serverUrl = `http://127.0.0.1:${port}`;

    try {
      const savedConfig: ConnectorConfig = {
        serverUrl,
        nodeId: 'node-res-1',
        teamId: 'team-res',
        nodeToken: 'tbn_resilient_token_1234567890',
        nodeName: 'resilient-mac',
        mode: 'personal',
        mcpUrl: `${serverUrl}/mcp`,
        workspaces: [{ path: wsDir, name: 'ws' }],
        skillsDir,
        registeredAt: '2026-12-17T00:00:00.000Z',
      };
      await saveConnectorConfig(savedConfig);

      const authRejections: Array<{ status: number; reason: string }> = [];
      const warnings: string[] = [];
      const apiClient = new ConnectorApiClient(serverUrl, savedConfig.nodeToken, {
        heartbeatTimeoutMs: 120,
        requestTimeoutMs: 200,
      });
      const daemon = new ConnectorDaemon({
        config: savedConfig,
        apiClient,
        adapters: createFakeRegistry(),
        codexHomeDir: path.join(tmpRoot, 'codex-home'),
        agyGeminiDir: path.join(tmpRoot, 'agy-gemini'),
        sharedCodexHomeDir: path.join(tmpRoot, 'shared-codex'),
        sharedAgyGeminiDir: path.join(tmpRoot, 'shared-agy'),
        heartbeatIntervalMs: 40,
        maxHeartbeatBackoffMs: 220,
        pollIntervalMs: 300,
        skillSyncIntervalMs: 60_000,
        initialServerInfo: makeServerInfo(serverUrl, '1.2.0', [
          'server_info',
          'skill_bundles',
          'requirement_board',
        ]),
        onAuthRejected: (status, reason) => {
          authRejections.push({ status, reason });
        },
        logger: {
          info: () => {},
          warn: (msg) => warnings.push(msg),
          error: () => {},
        },
      });

      await daemon.start();
      try {
        assert.equal(daemon.getStatusSnapshot().running, true);
        assert.equal(daemon.getStatusSnapshot().connected, true);
        assert.equal(daemon.getStatusSnapshot().connectionState, 'online');
        assert.equal(daemon.hasCapability('requirement_board'), true);
        assert.equal(daemon.evaluateFeature('requirement_board').enabled, true);

        const syncedSkillPath = path.join(skillsDir, 'resilient-skill', 'SKILL.md');
        assert.equal(await readFile(syncedSkillPath, 'utf8'), skillContent);

        // Simulate 503 outage -> verify backoff + offline state + preserved token & local skill
        heartbeatAttempts.length = 0;
        serverMode = '503';

        const outageDeadline = Date.now() + 2500;
        while (heartbeatAttempts.length < 4 && Date.now() < outageDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(
          heartbeatAttempts.length >= 4,
          `expected >=4 failing heartbeats during outage, got ${heartbeatAttempts.length}`,
        );

        const gapFirst = heartbeatAttempts[1]! - heartbeatAttempts[0]!;
        const gapLater = heartbeatAttempts[3]! - heartbeatAttempts[2]!;
        assert.ok(
          gapLater > gapFirst + 25,
          `expected heartbeat retry interval to back off (first=${gapFirst}ms, later=${gapLater}ms)`,
        );

        const offlineSnap = daemon.getStatusSnapshot();
        assert.equal(offlineSnap.running, true, 'daemon must stay alive during 503 outage');
        assert.equal(offlineSnap.connected, false);
        assert.equal(offlineSnap.connectionState, 'offline');
        assert.equal(authRejections.length, 0, '503 outage must NEVER trigger auth rejection');
        assert.ok(warnings.length > 0, 'expected concise warning log during outage');

        // Capability evaluation degrades gracefully offline while keeping local work enabled
        assert.equal(daemon.evaluateFeature('local_agent_workbench').enabled, true);
        assert.equal(daemon.evaluateFeature('requirement_board').reason, 'offline_degraded');

        // Saved credentials & local synced skill are 100% preserved
        const persisted = await loadConnectorConfig();
        assert.equal(persisted?.nodeToken, savedConfig.nodeToken);
        assert.equal(await readFile(syncedSkillPath, 'utf8'), skillContent);

        // Also verify request timeout fails soft without triggering auth rejection
        serverMode = 'hang';
        await assert.rejects(() => daemon.sendHeartbeat());
        assert.equal(daemon.getStatusSnapshot().running, true);
        assert.equal(daemon.getStatusSnapshot().connectionState, 'offline');
        assert.equal(authRejections.length, 0);

        // Also verify full ECONNREFUSED when server closes completely, then recovers
        const manifestBeforeOutage = manifestRequests;
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await assert.rejects(() => daemon.sendHeartbeat());
        await assert.rejects(() => daemon.syncSkillsNow());
        assert.equal(daemon.getStatusSnapshot().running, true);
        assert.equal(daemon.getStatusSnapshot().connectionState, 'offline');
        assert.equal(authRejections.length, 0);
        assert.equal((await loadConnectorConfig())?.nodeToken, savedConfig.nodeToken);

        // Restart server on the same port -> daemon automatically recovers to online + re-syncs
        serverMode = 'online';
        server = http.createServer((req, res) => {
          const url = req.url ?? '/';
          res.setHeader('Content-Type', 'application/json');
          if (req.method === 'GET' && url === '/api/v1/connector/skills/manifest') {
            manifestRequests += 1;
            res.end(
              JSON.stringify({
                teamId: 'team-res',
                generatedAt: '2026-12-17T00:05:00.000Z',
                manifestHash: 'manifest-res-1',
                skills: [
                  {
                    skillId: 'sk-res',
                    slug: 'resilient-skill',
                    name: 'Resilient Skill',
                    description: 'Stays intact offline',
                    scope: 'team',
                    enforcementMode: 'mandatory',
                    targetAgents: ['codex', 'antigravity'],
                    status: 'active',
                    version: 1,
                    contentHash: skillHash,
                    updatedAt: '2026-12-17T00:00:00.000Z',
                  },
                ],
              }),
            );
            return;
          }
          if (req.method === 'POST' && url === '/api/v1/connector/heartbeat') {
            res.end(
              JSON.stringify({
                ok: true,
                serverTime: new Date().toISOString(),
                nodeStatus: 'online',
                mandatorySkillsVersionHash: 'manifest-res-1',
              }),
            );
            return;
          }
          if (req.method === 'POST' && url === '/api/v1/connector/jobs/lease') {
            res.end(JSON.stringify({ jobs: [] }));
            return;
          }
          res.statusCode = 404;
          res.end('{}');
        });
        await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));

        const recoveryDeadline = Date.now() + 2500;
        while (
          (!daemon.getStatusSnapshot().connected ||
            daemon.getStatusSnapshot().lastError !== null ||
            manifestRequests <= manifestBeforeOutage) &&
          Date.now() < recoveryDeadline
        ) {
          await new Promise((r) => setTimeout(r, 25));
        }

        const recovered = daemon.getStatusSnapshot();
        assert.equal(recovered.running, true);
        assert.equal(recovered.connected, true);
        assert.equal(recovered.connectionState, 'online');
        assert.equal(recovered.lastError, null);
        assert.ok(
          manifestRequests > manifestBeforeOutage,
          'expected recovery skill sync after server came back online',
        );
        assert.equal(authRejections.length, 0);
      } finally {
        await daemon.stop();
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevHome === undefined) delete process.env.TBOAT_HOME;
      else process.env.TBOAT_HOME = prevHome;
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('3. Explicit 401/403 revocation flags auth_revoked, notifies onAuthRejected, and stops when stopOnAuthRejected=true', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-connector-revoke-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const skillsDir = path.join(tmpRoot, 'skills');
    await mkdir(wsDir, { recursive: true });

    let revokeNow = false;
    const server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      res.setHeader('Content-Type', 'application/json');
      if (revokeNow) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'node_unauthorized', message: 'Node revoked' }));
        return;
      }
      if (req.method === 'GET' && url === '/api/v1/connector/skills/manifest') {
        res.end(
          JSON.stringify({
            teamId: 'team-rev',
            generatedAt: '2026-12-17T00:00:00.000Z',
            manifestHash: 'empty',
            skills: [],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url === '/api/v1/connector/heartbeat') {
        res.end(
          JSON.stringify({
            ok: true,
            serverTime: new Date().toISOString(),
            nodeStatus: 'online',
          }),
        );
        return;
      }
      if (req.method === 'POST' && url === '/api/v1/connector/jobs/lease') {
        res.end(JSON.stringify({ jobs: [] }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const rejections: Array<{ status: number; reason: string }> = [];
      const daemon = new ConnectorDaemon({
        config: {
          serverUrl,
          nodeId: 'node-rev-1',
          teamId: 'team-rev',
          nodeToken: 'tbn_revoke_test_1234567890',
          nodeName: 'revoked-mac',
          workspaces: [{ path: wsDir, name: 'ws' }],
          skillsDir,
        },
        adapters: createFakeRegistry(),
        codexHomeDir: path.join(tmpRoot, 'codex-home'),
        agyGeminiDir: path.join(tmpRoot, 'agy-gemini'),
        sharedCodexHomeDir: path.join(tmpRoot, 'shared-codex'),
        sharedAgyGeminiDir: path.join(tmpRoot, 'shared-agy'),
        heartbeatIntervalMs: 40,
        pollIntervalMs: 120,
        skillSyncIntervalMs: 60_000,
        stopOnAuthRejected: true,
        onAuthRejected: (status, reason) => {
          rejections.push({ status, reason });
        },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });

      await daemon.start();
      assert.equal(daemon.getStatusSnapshot().connectionState, 'online');

      revokeNow = true;
      await Promise.race([
        daemon.waitUntilStopped(),
        new Promise<void>((_resolve, reject) =>
          setTimeout(() => reject(new Error('Expected daemon to stop on 401 revocation')), 2000),
        ),
      ]);

      assert.equal(daemon.getStatusSnapshot().running, false);
      assert.equal(daemon.getStatusSnapshot().connectionState, 'auth_revoked');
      assert.ok(rejections.length >= 1);
      assert.equal(rejections[0]?.status, 401);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
