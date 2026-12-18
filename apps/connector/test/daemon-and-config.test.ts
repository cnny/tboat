import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { computeBundleHash, type CanonicalRunEvent, type DispatchJob } from '@tboat/protocol';
import type { AdapterRegistry } from '../src/adapters/index.js';
import type {
  AgentAdapter,
  ReadOnlyStructuredPromptInput,
  ReadOnlyStructuredPromptResult,
  RunTurnInput,
  RunTurnResult,
} from '../src/adapters/types.js';
import { ConnectorApiClient } from '../src/daemon/api-client.js';
import {
  adoptCanonicalServerUrl,
  loadConnectorConfig,
  normalizeConnectorConfig,
  resolvePrimarySkillsDir,
  resolveSafeServerEndpoint,
  saveConnectorConfig,
  type ConnectorConfig,
} from '../src/daemon/config.js';
import {
  ConnectorDaemon,
  type ConnectorStatusSnapshot,
} from '../src/daemon/daemon.js';
import { computeSha256Hex } from '../src/sync/skill-sync.js';

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

describe('Connector config & daemon loop integration', () => {
  it('saves/loads isolated TBOAT_HOME config with 0600 permissions and runs one full daemon cycle', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-daemon-test-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const skillsDir = path.join(tmpRoot, 'skills');
    const tboatHome = path.join(tmpRoot, 'home');
    await mkdir(wsDir, { recursive: true });

    const prevHome = process.env.TBOAT_HOME;
    const prevSkills = process.env.TBOAT_SKILLS_DIR;
    process.env.TBOAT_HOME = tboatHome;
    process.env.TBOAT_SKILLS_DIR = skillsDir;

    const skillContent = '# Mandatory Security Rule\n\n## Steps\n1. Never log tokens.\n';
    const skillHash = computeSha256Hex(skillContent);

    const receivedEvents: CanonicalRunEvent[] = [];
    let completedPayload: Record<string, unknown> | null = null;
    let heartbeatCount = 0;
    let leasedOnce = false;

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? '/';
      const rawBody = await readBody(req);
      const jsonBody = rawBody ? JSON.parse(rawBody) : null;

      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url === '/api/v1/connector/skills/manifest') {
        res.end(
          JSON.stringify({
            teamId: 'team-1',
            generatedAt: '2026-12-07T14:00:00.000Z',
            manifestHash: 'manifest-hash-1',
            skills: [
              {
                skillId: 'sk-sec',
                slug: 'security-rule',
                name: 'Security Rule',
                description: 'Never log tokens',
                scope: 'team',
                enforcementMode: 'mandatory',
                targetAgents: ['codex', 'antigravity'],
                status: 'active',
                version: 1,
                contentHash: skillHash,
                updatedAt: '2026-12-07T14:00:00.000Z',
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url === '/api/v1/connector/skills/sk-sec/content') {
        res.end(
          JSON.stringify({
            skillId: 'sk-sec',
            slug: 'security-rule',
            name: 'Security Rule',
            description: 'Never log tokens',
            version: 1,
            content: skillContent,
            contentHash: skillHash,
            enforcementMode: 'mandatory',
            targetAgents: ['codex', 'antigravity'],
            status: 'active',
            updatedAt: '2026-12-07T14:00:00.000Z',
          }),
        );
        return;
      }

      if (req.method === 'POST' && url === '/api/v1/connector/heartbeat') {
        heartbeatCount += 1;
        res.end(
          JSON.stringify({
            ok: true,
            serverTime: '2026-12-07T14:00:00.000Z',
            nodeStatus: 'online',
            mandatorySkillsVersionHash: 'manifest-hash-1',
          }),
        );
        return;
      }

      if (req.method === 'POST' && url === '/api/v1/connector/jobs/lease') {
        const jobs: DispatchJob[] = leasedOnce
          ? []
          : [
              {
                id: 'job-turn-1',
                teamId: 'team-1',
                nodeId: 'node-1',
                type: 'agent_turn',
                status: 'leased',
                leaseToken: 'lease-tok-1',
                attempts: 1,
                maxAttempts: 3,
                createdAt: '2026-12-07T14:00:00.000Z',
                updatedAt: '2026-12-07T14:00:00.000Z',
                payload: {
                  runId: 'run-1',
                  sessionId: 'sess-1',
                  teamId: 'team-1',
                  agentKind: 'codex',
                  workspacePath: wsDir,
                  sessionMode: 'direct',
                  prompt: 'Explain the repo',
                  mandatorySkills: [],
                  mcpGatewayUrl: 'http://127.0.0.1:3100/mcp',
                  mcpAuthToken: 'mcp-token-1',
                  privateKnowledgeAllowed: true,
                },
              },
            ];
        leasedOnce = true;
        res.end(JSON.stringify({ jobs }));
        return;
      }

      if (req.method === 'POST' && url === '/api/v1/connector/jobs/job-turn-1/events') {
        receivedEvents.push(...(jsonBody.events as CanonicalRunEvent[]));
        res.end(JSON.stringify({ ok: true, acceptedCount: jsonBody.events.length }));
        return;
      }

      if (req.method === 'POST' && url === '/api/v1/connector/jobs/job-turn-1/complete') {
        completedPayload = jsonBody.result;
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found', message: url }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const cfg: ConnectorConfig = {
        serverUrl,
        nodeId: 'node-1',
        teamId: 'team-1',
        nodeToken: 'tok-1234567890abcdef',
        nodeName: 'test-mac',
        mode: 'personal',
        mcpUrl: `${serverUrl}/mcp`,
        workspaces: [{ path: wsDir, name: 'ws' }],
        syncAgentDirs: false,
        registeredAt: '2026-12-07T14:00:00.000Z',
      };
      const savedPath = await saveConnectorConfig(cfg);
      const modeBits = (await stat(savedPath)).mode & 0o777;
      assert.equal(modeBits, 0o600);

      const loaded = await loadConnectorConfig();
      assert.equal(loaded?.nodeId, 'node-1');
      assert.equal(resolvePrimarySkillsDir(loaded), path.resolve(skillsDir));

      const fakeAdapter: AgentAdapter = {
        id: 'codex',
        async detectInstalled() {
          return {
            kind: 'codex',
            available: true,
            version: '0.173.0',
            binaryPath: '/usr/local/bin/codex',
            supportsChat: true,
          };
        },
        async runTurn(input: RunTurnInput): Promise<RunTurnResult> {
          const ts = '2026-12-07T14:00:01.000Z';
          input.onEvent?.({
            type: 'turn_started',
            runId: input.runId,
            sessionId: input.sessionId,
            timestamp: ts,
            agentKind: 'codex',
            externalSessionRef: 'thread-live-1',
          });
          input.onEvent?.({
            type: 'text_delta',
            runId: input.runId,
            sessionId: input.sessionId,
            timestamp: ts,
            delta: 'Repo summary ready.',
          });
          input.onEvent?.({
            type: 'turn_completed',
            runId: input.runId,
            sessionId: input.sessionId,
            timestamp: ts,
            finalText: 'Repo summary ready.',
            externalSessionRef: 'thread-live-1',
            toolActivityCount: 1,
            durationMs: 45,
          });
          return {
            externalSessionRef: 'thread-live-1',
            finalText: 'Repo summary ready.',
            toolActivityCount: 1,
            transcriptSummary: 'tools=1 | Repo summary ready.',
            diffFiles: [],
            durationMs: 45,
          };
        },
        async runReadOnlyStructuredPrompt<T = unknown>(
          _input: ReadOnlyStructuredPromptInput,
        ): Promise<ReadOnlyStructuredPromptResult<T>> {
          throw new Error('not used');
        },
      };

      const registry: AdapterRegistry = {
        codex: fakeAdapter,
        antigravity: { ...fakeAdapter, id: 'antigravity' },
        get: () => fakeAdapter,
        detectAll: async () => [await fakeAdapter.detectInstalled()],
        pickAvailable: async () => fakeAdapter,
      };

      const daemon = new ConnectorDaemon({
        config: cfg,
        apiClient: new ConnectorApiClient(serverUrl, cfg.nodeToken),
        adapters: registry,
        codexHomeDir: path.join(tmpRoot, 'codex-home'),
        agyGeminiDir: path.join(tmpRoot, 'agy-gemini'),
        sharedCodexHomeDir: path.join(tmpRoot, 'shared-codex-home'),
        sharedAgyGeminiDir: path.join(tmpRoot, 'shared-agy-gemini'),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });

      const cycle = await daemon.runOnce();
      assert.equal(cycle.processedCount, 1);
      assert.equal(heartbeatCount, 1);
      assert.equal(receivedEvents.length, 3);
      assert.deepEqual(
        receivedEvents.map((e) => e.type),
        ['turn_started', 'text_delta', 'turn_completed'],
      );
      assert.equal(completedPayload?.externalSessionRef, 'thread-live-1');
      assert.equal(completedPayload?.finalText, 'Repo summary ready.');

      // Verify mandatory skill synced to skillsDir and AGENTS.md updated in wsDir
      const syncedMd = await readFile(path.join(skillsDir, 'security-rule', 'SKILL.md'), 'utf8');
      assert.equal(syncedMd, skillContent);
      const agentsMd = await readFile(path.join(wsDir, 'AGENTS.md'), 'utf8');
      assert.ok(agentsMd.includes('security-rule'));
    } finally {
      server.close();
      if (prevHome === undefined) delete process.env.TBOAT_HOME;
      else process.env.TBOAT_HOME = prevHome;
      if (prevSkills === undefined) delete process.env.TBOAT_SKILLS_DIR;
      else process.env.TBOAT_SKILLS_DIR = prevSkills;
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('tracks heartbeat mandatorySkillsVersionHash separately from manifestHash and stays alive until stop()', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-daemon-hb-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const skillsDir = path.join(tmpRoot, 'skills');
    await mkdir(wsDir, { recursive: true });

    let manifestFetchCount = 0;
    let heartbeatCount = 0;
    let leaseCount = 0;
    let currentHeartbeatHash = 'hb-hash-v1';

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? '/';
      await readBody(req);
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url === '/api/v1/connector/skills/manifest') {
        manifestFetchCount += 1;
        res.end(
          JSON.stringify({
            teamId: 'team-1',
            generatedAt: '2026-12-07T14:00:00.000Z',
            // Deliberately different from mandatorySkillsVersionHash
            manifestHash: 'manifest-formula-hash-abc',
            skills: [],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url === '/api/v1/connector/heartbeat') {
        heartbeatCount += 1;
        res.end(
          JSON.stringify({
            ok: true,
            serverTime: '2026-12-07T14:00:00.000Z',
            nodeStatus: 'online',
            mandatorySkillsVersionHash: currentHeartbeatHash,
          }),
        );
        return;
      }

      if (req.method === 'POST' && url === '/api/v1/connector/jobs/lease') {
        leaseCount += 1;
        res.end(JSON.stringify({ jobs: [] }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const cfg: ConnectorConfig = {
        serverUrl,
        nodeId: 'node-2',
        teamId: 'team-1',
        nodeToken: 'tok-abcdef1234567890',
        nodeName: 'test-daemon',
        mode: 'personal',
        mcpUrl: `${serverUrl}/mcp`,
        workspaces: [{ path: wsDir, name: 'ws' }],
        skillsDir,
        syncAgentDirs: false,
        registeredAt: '2026-12-07T14:00:00.000Z',
      };

      const fakeAdapter: AgentAdapter = {
        id: 'codex',
        async detectInstalled() {
          return {
            kind: 'codex',
            available: true,
            version: '0.173.0',
            binaryPath: '/usr/local/bin/codex',
            supportsChat: true,
          };
        },
        async runTurn(): Promise<RunTurnResult> {
          throw new Error('not used');
        },
        async runReadOnlyStructuredPrompt<T>(): Promise<ReadOnlyStructuredPromptResult<T>> {
          throw new Error('not used');
        },
      };

      const registry: AdapterRegistry = {
        codex: fakeAdapter,
        antigravity: { ...fakeAdapter, id: 'antigravity' },
        get: () => fakeAdapter,
        detectAll: async () => [await fakeAdapter.detectInstalled()],
        pickAvailable: async () => fakeAdapter,
      };

      const daemon = new ConnectorDaemon({
        config: cfg,
        apiClient: new ConnectorApiClient(serverUrl, cfg.nodeToken),
        adapters: registry,
        pollIntervalMs: 120,
        heartbeatIntervalMs: 150,
        skillSyncIntervalMs: 60_000,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });

      await daemon.start();
      let stoppedResolved = false;
      const waitP = daemon.waitUntilStopped().then(() => {
        stoppedResolved = true;
      });

      // Wait for at least 2 heartbeats and 2 polls with UNCHANGED heartbeat hash
      await new Promise((r) => setTimeout(r, 380));
      assert.equal(stoppedResolved, false);
      assert.ok(heartbeatCount >= 2, `expected >=2 heartbeats, got ${heartbeatCount}`);
      assert.ok(leaseCount >= 2, `expected >=2 lease polls, got ${leaseCount}`);
      // Only the 1 initial manifest sync should have occurred — NO spurious heartbeat re-sync!
      assert.equal(manifestFetchCount, 1);

      // Now simulate server publishing a new mandatory skill (hash changes!)
      currentHeartbeatHash = 'hb-hash-v2';
      await new Promise((r) => setTimeout(r, 260));
      assert.equal(manifestFetchCount, 2);

      // Stopping resolves waitUntilStopped cleanly
      await daemon.stop();
      await waitP;
      assert.equal(stoppedResolved, true);
    } finally {
      server.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports programmatic embedding API (updateWorkspaces, getStatusSnapshot, onStatusChange)', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-daemon-prog-'));
    const ws1 = path.join(tmpRoot, 'repo-one');
    const ws2 = path.join(tmpRoot, 'repo-two');
    const skillsDir = path.join(tmpRoot, 'skills');
    await mkdir(ws1, { recursive: true });
    await mkdir(ws2, { recursive: true });

    const seenHeartbeatWorkspaces: Array<Array<{ path: string; name?: string }>> = [];
    const server = http.createServer(async (req, res) => {
      const url = req.url ?? '/';
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : null;
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url === '/api/v1/connector/skills/manifest') {
        res.end(
          JSON.stringify({
            teamId: 'team-prog',
            generatedAt: '2026-12-07T15:00:00.000Z',
            manifestHash: 'm-prog-1',
            skills: [],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url === '/api/v1/connector/heartbeat') {
        seenHeartbeatWorkspaces.push(body?.workspaces ?? []);
        res.end(
          JSON.stringify({
            ok: true,
            serverTime: '2026-12-07T15:00:00.000Z',
            nodeStatus: 'online',
            mandatorySkillsVersionHash: 'hb-prog-1',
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
      const fakeAdapter: AgentAdapter = {
        id: 'codex',
        async detectInstalled() {
          return {
            kind: 'codex',
            available: true,
            version: '0.173.0',
            binaryPath: '/usr/local/bin/codex',
            supportsChat: true,
          };
        },
        async runTurn(): Promise<RunTurnResult> {
          throw new Error('not used');
        },
        async runReadOnlyStructuredPrompt<T>(): Promise<ReadOnlyStructuredPromptResult<T>> {
          throw new Error('not used');
        },
      };
      const registry: AdapterRegistry = {
        codex: fakeAdapter,
        antigravity: { ...fakeAdapter, id: 'antigravity' },
        get: () => fakeAdapter,
        detectAll: async () => [await fakeAdapter.detectInstalled()],
        pickAvailable: async () => fakeAdapter,
      };

      // Minimal programmatic config (no CLI register needed!)
      const daemon = new ConnectorDaemon({
        config: {
          serverUrl,
          teamId: 'team-prog',
          nodeId: 'node-prog-1',
          nodeToken: 'tok-programmatic-123456',
          nodeName: 'MacBook-Desktop',
          workspaces: [{ path: ws1, name: 'Repo One' }],
          skillsDir,
        },
        adapters: registry,
        codexHomeDir: path.join(tmpRoot, 'codex-home'),
        agyGeminiDir: path.join(tmpRoot, 'agy-gemini'),
        sharedCodexHomeDir: path.join(tmpRoot, 'shared-codex-home'),
        sharedAgyGeminiDir: path.join(tmpRoot, 'shared-agy-gemini'),
        pollIntervalMs: 5000,
        heartbeatIntervalMs: 60_000,
        skillSyncIntervalMs: 60_000,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });

      const snapshots: ConnectorStatusSnapshot[] = [];
      const unsubscribe = daemon.onStatusChange((snap) => snapshots.push(snap));

      const beforeStart = daemon.getStatusSnapshot();
      assert.equal(beforeStart.running, false);
      assert.equal(beforeStart.connected, false);

      await daemon.start();
      const afterStart = daemon.getStatusSnapshot();
      assert.equal(afterStart.running, true);
      assert.equal(afterStart.connected, true);
      assert.ok(afterStart.lastHeartbeatAt);
      assert.ok(afterStart.lastSyncAt);
      assert.equal(afterStart.lastError, null);
      assert.equal(afterStart.activeJobCount, 0);
      assert.equal(afterStart.detectedAgents.length, 1);
      assert.equal(seenHeartbeatWorkspaces.length, 1);
      assert.equal(seenHeartbeatWorkspaces[0]?.[0]?.path, path.resolve(ws1));

      // updateWorkspaces triggers immediate heartbeat with updated folder list
      await daemon.updateWorkspaces([
        { path: ws1, name: 'Repo One' },
        { path: ws2, name: 'Repo Two' },
      ]);
      assert.equal(seenHeartbeatWorkspaces.length, 2);
      assert.deepEqual(
        seenHeartbeatWorkspaces[1]?.map((w) => w.path),
        [path.resolve(ws1), path.resolve(ws2)],
      );
      assert.equal(daemon.getStatusSnapshot().workspaces.length, 2);

      // Explicit syncSkillsNow returns summary and emits status updates
      const countBeforeSync = snapshots.length;
      const syncRes = await daemon.syncSkillsNow();
      assert.equal(syncRes?.manifestHash, 'm-prog-1');
      assert.ok(snapshots.length > countBeforeSync);

      // Unsubscribe stops further callbacks
      unsubscribe();
      const countAfterUnsub = snapshots.length;
      await daemon.stop();
      assert.equal(snapshots.length, countAfterUnsub);
      assert.equal(daemon.getStatusSnapshot().running, false);
      assert.equal(daemon.getStatusSnapshot().connected, false);
    } finally {
      server.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('exposes getMcpEnv and getSyncedSkillsSummary with status event emission', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-daemon-orca-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const skillsDir = path.join(tmpRoot, 'skills');
    await mkdir(wsDir, { recursive: true });

    const mandatoryMd = '# Safe Migration SOP\n\n## Steps\n1. Always set lock_timeout.\n';
    const mandatoryHash = computeSha256Hex(mandatoryMd);

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? '/';
      await readBody(req);
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url === '/api/v1/connector/skills/manifest') {
        res.end(
          JSON.stringify({
            teamId: 'team-orca',
            generatedAt: '2026-12-08T00:00:00.000Z',
            manifestHash: 'manifest-orca-1',
            skills: [
              {
                skillId: 'sk-mig',
                slug: 'safe-migration-sop',
                name: 'Safe Migration SOP',
                description: 'Database migration safety rules',
                scope: 'team',
                enforcementMode: 'mandatory',
                targetAgents: ['codex', 'antigravity'],
                status: 'active',
                version: 1,
                contentHash: mandatoryHash,
                updatedAt: '2026-12-08T00:00:00.000Z',
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url === '/api/v1/connector/skills/sk-mig/content') {
        res.end(
          JSON.stringify({
            skillId: 'sk-mig',
            slug: 'safe-migration-sop',
            name: 'Safe Migration SOP',
            description: 'Database migration safety rules',
            version: 1,
            content: mandatoryMd,
            contentHash: mandatoryHash,
            enforcementMode: 'mandatory',
            targetAgents: ['codex', 'antigravity'],
            status: 'active',
            updatedAt: '2026-12-08T00:00:00.000Z',
          }),
        );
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
      const fakeAdapter: AgentAdapter = {
        id: 'codex',
        async detectInstalled() {
          return {
            kind: 'codex',
            available: true,
            version: '0.173.0',
            binaryPath: '/usr/local/bin/codex',
            supportsChat: true,
          };
        },
        async runTurn(): Promise<RunTurnResult> {
          throw new Error('not used');
        },
        async runReadOnlyStructuredPrompt<T>(): Promise<ReadOnlyStructuredPromptResult<T>> {
          throw new Error('not used');
        },
      };

      const registry: AdapterRegistry = {
        codex: fakeAdapter,
        antigravity: { ...fakeAdapter, id: 'antigravity' },
        get: () => fakeAdapter,
        detectAll: async () => [await fakeAdapter.detectInstalled()],
        pickAvailable: async () => fakeAdapter,
      };

      const daemon = new ConnectorDaemon({
        config: {
          serverUrl,
          teamId: 'team-orca',
          nodeId: 'node-orca-1',
          nodeToken: 'tok-orca-mcp-1234567890',
          nodeName: 'Orca-TBoat-Mac',
          workspaces: [{ path: wsDir, name: 'ws' }],
          skillsDir,
        },
        adapters: registry,
        codexHomeDir: path.join(tmpRoot, 'codex-home'),
        agyGeminiDir: path.join(tmpRoot, 'agy-gemini'),
        sharedCodexHomeDir: path.join(tmpRoot, 'shared-codex-home'),
        sharedAgyGeminiDir: path.join(tmpRoot, 'shared-agy-gemini'),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });

      const statusEvents: ConnectorStatusSnapshot[] = [];
      daemon.onStatusChange((s) => statusEvents.push(s));

      // 1. getMcpEnv returns ready-to-inject MCP vars
      assert.deepEqual(daemon.getMcpEnv(), {
        TBOAT_MCP_URL: `${serverUrl}/mcp`,
        TBOAT_MCP_TOKEN: 'tok-orca-mcp-1234567890',
      });

      // 2. Sync skills and inspect getSyncedSkillsSummary
      await daemon.syncSkillsNow();
      const summary = await daemon.getSyncedSkillsSummary();
      assert.equal(summary.primarySkillsDir, path.resolve(skillsDir));
      assert.equal(summary.totalCount, 1);
      assert.equal(summary.activeCount, 1);
      assert.equal(summary.mandatoryCount, 1);
      assert.equal(summary.disabledCount, 0);
      assert.ok(summary.lastSyncAt);
      assert.equal(summary.skills[0]?.slug, 'safe-migration-sop');
      assert.equal(summary.skills[0]?.contentHash, mandatoryHash);
      assert.equal(
        summary.skills[0]?.skillPath,
        path.join(path.resolve(skillsDir), 'safe-migration-sop', 'SKILL.md'),
      );
      assert.ok(statusEvents.length >= 1);
      assert.equal(daemon.getStatusSnapshot().activeJobCount, 0);
    } finally {
      server.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('backs off idle lease polling up to maxIdlePollIntervalMs and resets promptly when a job is leased', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-daemon-backoff-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const skillsDir = path.join(tmpRoot, 'skills');
    await mkdir(wsDir, { recursive: true });

    const leaseTimestamps: number[] = [];
    let shouldLeaseOnNextPoll = false;
    let leasedJobCompleted = false;

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? '/';
      await readBody(req);
      res.setHeader('Content-Type', 'application/json');

      if (url === '/api/v1/connector/skills/manifest' && req.method === 'GET') {
        res.end(
          JSON.stringify({
            teamId: 'team-backoff',
            generatedAt: '2026-12-08T00:00:00.000Z',
            manifestHash: 'empty',
            skills: [],
          }),
        );
        return;
      }
      if (url === '/api/v1/connector/heartbeat' && req.method === 'POST') {
        res.end(
          JSON.stringify({
            ok: true,
            serverTime: new Date().toISOString(),
            nodeStatus: 'online',
            mandatorySkillsVersionHash: null,
          }),
        );
        return;
      }
      if (url === '/api/v1/connector/jobs/lease' && req.method === 'POST') {
        leaseTimestamps.push(Date.now());
        if (shouldLeaseOnNextPoll) {
          shouldLeaseOnNextPoll = false;
          const nowIso = new Date().toISOString();
          const jobs: DispatchJob[] = [
            {
              id: 'job-backoff-1',
              teamId: 'team-backoff',
              nodeId: 'node-backoff-1',
              type: 'agent_turn',
              status: 'leased',
              leaseToken: 'lease-tok-1',
              attempts: 1,
              maxAttempts: 3,
              createdAt: nowIso,
              updatedAt: nowIso,
              payload: {
                runId: 'run-b1',
                sessionId: 'sess-b1',
                teamId: 'team-backoff',
                agentKind: 'codex',
                workspacePath: wsDir,
                sessionMode: 'direct',
                prompt: 'ping',
                mandatorySkills: [],
                mcpGatewayUrl: 'http://127.0.0.1:3100/mcp',
                mcpAuthToken: 'mcp-tok-1',
                privateKnowledgeAllowed: true,
              },
            },
          ];
          res.end(JSON.stringify({ jobs }));
          return;
        }
        res.end(JSON.stringify({ jobs: [] }));
        return;
      }
      if (url.endsWith('/events')) {
        res.end(JSON.stringify({ ok: true, acceptedCount: 1 }));
        return;
      }
      if (url.endsWith('/complete') || url.endsWith('/fail')) {
        if (url.endsWith('/complete')) leasedJobCompleted = true;
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const fakeAdapter: LocalCliAdapter = {
        id: 'codex',
        async detectInstalled() {
          return { kind: 'codex', available: true, version: '0.99.0', binaryPath: '/bin/codex' };
        },
        async runTurn(input): Promise<RunTurnResult> {
          input.onEvent?.({
            type: 'turn_completed',
            timestamp: new Date().toISOString(),
            durationMs: 5,
          });
          return {
            externalSessionRef: 'ext-b1',
            finalText: 'pong',
            toolActivityCount: 0,
            transcriptSummary: 'pong',
            diffFiles: [],
            durationMs: 5,
          };
        },
        async runReadOnlyStructuredPrompt<T>(): Promise<ReadOnlyStructuredPromptResult<T>> {
          throw new Error('not used');
        },
      };

      const registry: AdapterRegistry = {
        codex: fakeAdapter,
        antigravity: { ...fakeAdapter, id: 'antigravity' },
        get: () => fakeAdapter,
        detectAll: async () => [await fakeAdapter.detectInstalled()],
        pickAvailable: async () => fakeAdapter,
      };

      const daemon = new ConnectorDaemon({
        config: {
          serverUrl,
          teamId: 'team-backoff',
          nodeId: 'node-backoff-1',
          nodeToken: 'tok-backoff-123456',
          nodeName: 'Backoff-Test',
          workspaces: [{ path: wsDir, name: 'ws' }],
          skillsDir,
        },
        adapters: registry,
        codexHomeDir: path.join(tmpRoot, 'codex-home'),
        agyGeminiDir: path.join(tmpRoot, 'agy-gemini'),
        sharedCodexHomeDir: path.join(tmpRoot, 'shared-codex-home'),
        sharedAgyGeminiDir: path.join(tmpRoot, 'shared-agy-gemini'),
        pollIntervalMs: 40,
        maxIdlePollIntervalMs: 260,
        heartbeatIntervalMs: 60_000,
        skillSyncIntervalMs: 60_000,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });

      await daemon.start();
      try {
        // Wait for at least 5 idle polls to observe backoff stepping up (40 -> 60 -> 90 -> 135 -> ...)
        const deadline = Date.now() + 2500;
        while (leaseTimestamps.length < 5 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(leaseTimestamps.length >= 5, `expected >=5 idle polls, got ${leaseTimestamps.length}`);
        const gap1 = leaseTimestamps[1]! - leaseTimestamps[0]!;
        const gap4 = leaseTimestamps[4]! - leaseTimestamps[3]!;
        assert.ok(
          gap4 > gap1 + 40,
          `expected idle poll interval to back off (gap1=${gap1}ms, gap4=${gap4}ms)`,
        );

        // Now lease a job on the next poll and confirm immediate fast follow-up reset
        const leasedPollIndex = leaseTimestamps.length;
        shouldLeaseOnNextPoll = true;
        const jobDeadline = Date.now() + 2500;
        while (leaseTimestamps.length <= leasedPollIndex + 1 && Date.now() < jobDeadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(leaseTimestamps.length >= leasedPollIndex + 2);
        const resetGap = leaseTimestamps[leasedPollIndex + 1]! - leaseTimestamps[leasedPollIndex]!;
        assert.ok(
          resetGap < gap4,
          `expected leased job to reset poll delay quickly (resetGap=${resetGap}ms, backedOffGap=${gap4}ms)`,
        );
      } finally {
        await daemon.stop();
      }
      assert.equal(leasedJobCompleted, true);
    } finally {
      server.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('ConnectorApiClient exposes memory upsert/sync/list/search and postAgentReply helpers', async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const now = '2026-12-08T15:50:00.000Z';

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith('/api/v1/memories/upsert')) {
        return new Response(
          JSON.stringify({
            action: 'created',
            memory: {
              id: 'mem-1',
              teamId: 'team-1',
              scope: 'project',
              projectId: 'proj-1',
              category: 'pitfall',
              status: 'active',
              title: 'Test Pitfall',
              content: 'Use atomic seq updates.',
              tags: ['db'],
              confidence: 0.5,
              corroborationCount: 1,
              relatedPaths: [],
              version: 1,
              autoExtracted: true,
              sourceType: 'mcp_hot',
              promotedFromIds: [],
              createdAt: now,
              updatedAt: now,
            },
            promotedMemoryIds: [],
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/api/v1/memories/sync')) {
        return new Response(
          JSON.stringify({
            teamId: 'team-1',
            serverTime: now,
            nextCursor: now,
            indexHash: 'hash-1',
            entries: [],
            deletedIds: [],
            sessionStartTopK: [],
            hasMore: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/api/v1/sessions/sess-1/agent-replies')) {
        return new Response(
          JSON.stringify({
            message: {
              id: 'msg-5',
              sessionId: 'sess-1',
              seq: 5,
              authorType: 'agent',
              agentKind: 'codex',
              invokedByUserId: 'user-1',
              invokedByDisplayName: 'Alice',
              content: 'Compact conclusion.',
              mentions: [],
              metadata: {},
              createdAt: now,
            },
            latestMessageSeq: 5,
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ memories: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const client = new ConnectorApiClient('http://localhost:3100', 'node-token-1234567890');
      const upserted = await client.upsertMemory({
        title: 'Test Pitfall',
        content: 'Use atomic seq updates.',
        projectId: 'proj-1',
        sourceType: 'mcp_hot',
      });
      assert.equal(upserted.action, 'created');
      assert.equal(upserted.memory?.id, 'mem-1');

      const synced = await client.syncMemories({ projectId: 'proj-1', topK: 10 });
      assert.equal(synced.indexHash, 'hash-1');

      const replied = await client.postAgentReply('sess-1', {
        content: 'Compact conclusion.',
        agentKind: 'codex',
        replyToSeq: 4,
      });
      assert.equal(replied.latestMessageSeq, 5);
      assert.equal(replied.message.invokedByDisplayName, 'Alice');

      assert.equal(calls.length, 3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('skips locally edited/unmanaged skills with a warning without breaking full sync, lastSyncAt, or emitSkillsChanged', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-daemon-skip-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const skillsDir = path.join(tmpRoot, 'skills');
    const codexHomeDir = path.join(tmpRoot, 'codex-home');
    const agyGeminiDir = path.join(tmpRoot, 'agy-gemini');
    await mkdir(wsDir, { recursive: true });

    // Pre-populate an unmanaged user skill in codexHomeDir/skills colliding with "conflict-skill"
    const unmanagedSkillDir = path.join(codexHomeDir, 'skills', 'conflict-skill');
    await mkdir(unmanagedSkillDir, { recursive: true });
    await writeFile(path.join(unmanagedSkillDir, 'SKILL.md'), '# My Personal Override\n', 'utf8');

    const conflictMd = '# Conflict Skill\nTeam version.\n';
    const healthyMd = '# Healthy Skill\nSyncs normally.\n';
    const conflictHash = computeSha256Hex(conflictMd);
    const healthyHash = computeSha256Hex(healthyMd);

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? '/';
      await readBody(req);
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url === '/api/v1/connector/skills/manifest') {
        res.end(
          JSON.stringify({
            teamId: 'team-skip',
            generatedAt: '2026-12-15T00:00:00.000Z',
            manifestHash: 'manifest-skip-1',
            skills: [
              {
                skillId: 'sk-conflict',
                slug: 'conflict-skill',
                name: 'Conflict Skill',
                description: 'Collides with unmanaged local skill',
                scope: 'team',
                enforcementMode: 'optional',
                targetAgents: ['codex', 'antigravity'],
                status: 'active',
                version: 1,
                contentHash: conflictHash,
                updatedAt: '2026-12-15T00:00:00.000Z',
              },
              {
                skillId: 'sk-healthy',
                slug: 'healthy-skill',
                name: 'Healthy Skill',
                description: 'Should still sync cleanly',
                scope: 'team',
                enforcementMode: 'optional',
                targetAgents: ['codex', 'antigravity'],
                status: 'active',
                version: 1,
                contentHash: healthyHash,
                updatedAt: '2026-12-15T00:00:00.000Z',
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url === '/api/v1/connector/skills/sk-conflict/content') {
        res.end(
          JSON.stringify({
            skillId: 'sk-conflict',
            slug: 'conflict-skill',
            name: 'Conflict Skill',
            description: 'Collides with unmanaged local skill',
            version: 1,
            content: conflictMd,
            contentHash: conflictHash,
            enforcementMode: 'optional',
            targetAgents: ['codex', 'antigravity'],
            status: 'active',
            updatedAt: '2026-12-15T00:00:00.000Z',
          }),
        );
        return;
      }

      if (req.method === 'GET' && url === '/api/v1/connector/skills/sk-healthy/content') {
        res.end(
          JSON.stringify({
            skillId: 'sk-healthy',
            slug: 'healthy-skill',
            name: 'Healthy Skill',
            description: 'Should still sync cleanly',
            version: 1,
            content: healthyMd,
            contentHash: healthyHash,
            enforcementMode: 'optional',
            targetAgents: ['codex', 'antigravity'],
            status: 'active',
            updatedAt: '2026-12-15T00:00:00.000Z',
          }),
        );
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
      const warnings: string[] = [];
      const fakeAdapter: AgentAdapter = {
        id: 'codex',
        async detectInstalled() {
          return { kind: 'codex', available: true, version: '0.173.0', binaryPath: '/bin/codex', supportsChat: true };
        },
        async runTurn(): Promise<RunTurnResult> {
          throw new Error('not used');
        },
        async runReadOnlyStructuredPrompt<T>(): Promise<ReadOnlyStructuredPromptResult<T>> {
          throw new Error('not used');
        },
      };
      const registry: AdapterRegistry = {
        codex: fakeAdapter,
        antigravity: { ...fakeAdapter, id: 'antigravity' },
        get: () => fakeAdapter,
        detectAll: async () => [await fakeAdapter.detectInstalled()],
        pickAvailable: async () => fakeAdapter,
      };

      const daemon = new ConnectorDaemon({
        config: {
          serverUrl,
          teamId: 'team-skip',
          nodeId: 'node-skip-1',
          nodeToken: 'tok-skip-1234567890',
          nodeName: 'Skip-Test',
          workspaces: [{ path: wsDir, name: 'ws' }],
          skillsDir,
        },
        adapters: registry,
        codexHomeDir,
        agyGeminiDir,
        sharedCodexHomeDir: path.join(tmpRoot, 'shared-codex'),
        sharedAgyGeminiDir: path.join(tmpRoot, 'shared-agy'),
        logger: {
          info: () => {},
          warn: (msg) => warnings.push(msg),
          error: () => {},
        },
      });

      let skillsChangedCount = 0;
      daemon.onSkillsChanged(() => {
        skillsChangedCount += 1;
      });

      // MUST resolve cleanly (NOT throw!) despite skippedUnmanaged
      const summary = await daemon.syncSkillsNow();
      assert.equal(summary.errors.length, 0);
      assert.equal(summary.skippedUnmanaged.length, 1);
      assert.equal(summary.skippedUnmanaged[0]?.slug, 'conflict-skill');

      // Warning logged, remaining skill synced, skillsChanged emitted, lastSyncAt updated, lastError null
      assert.ok(warnings.some((w) => w.includes('conflict-skill')));
      assert.equal(skillsChangedCount, 1);
      const snap = daemon.getStatusSnapshot();
      assert.ok(snap.lastSyncAt);
      assert.equal(snap.lastError, null);

      // Unmanaged local file untouched; healthy skill installed in codex & agy
      assert.equal(
        await readFile(path.join(unmanagedSkillDir, 'SKILL.md'), 'utf8'),
        '# My Personal Override\n',
      );
      const healthyCodex = await readFile(path.join(codexHomeDir, 'skills', 'healthy-skill', 'SKILL.md'), 'utf8');
      assert.ok(healthyCodex.includes('Syncs normally.'));
    } finally {
      server.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('defers routine AGY skill writes via canFlushAgySkills, flushes via flushDeferredAgySkillsNow / forceFlushAgy, and disables revoked skills immediately', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-daemon-agy-defer-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const skillsDir = path.join(tmpRoot, 'skills');
    const codexHomeDir = path.join(tmpRoot, 'codex-home');
    const agyGeminiDir = path.join(tmpRoot, 'agy-gemini');
    await mkdir(wsDir, { recursive: true });

    const skill1Md = '# Initial Skill\nBaseline.\n';
    const skill2Md = '# New Routine Skill\nAdded while AGY active.\n';
    const skill1Hash = computeSha256Hex(skill1Md);
    const skill2Hash = computeSha256Hex(skill2Md);

    let activeSkills = [
      {
        skillId: 'sk-1',
        slug: 'initial-skill',
        name: 'Initial Skill',
        description: 'Baseline skill',
        scope: 'team',
        domains: ['ops'],
        tags: ['baseline'],
        enforcementMode: 'optional',
        targetAgents: ['codex', 'antigravity'],
        status: 'active',
        version: 1,
        contentHash: skill1Hash,
        updatedAt: '2026-12-15T00:00:00.000Z',
      },
    ];
    const contents: Record<string, { content: string; hash: string; slug: string; name: string; description: string }> = {
      'sk-1': { content: skill1Md, hash: skill1Hash, slug: 'initial-skill', name: 'Initial Skill', description: 'Baseline skill' },
      'sk-2': { content: skill2Md, hash: skill2Hash, slug: 'routine-skill', name: 'Routine Skill', description: 'Routine skill' },
    };

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? '/';
      await readBody(req);
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url === '/api/v1/connector/skills/manifest') {
        res.end(
          JSON.stringify({
            teamId: 'team-agy',
            generatedAt: '2026-12-15T00:00:00.000Z',
            manifestHash: computeSha256Hex(JSON.stringify(activeSkills)),
            skills: activeSkills,
          }),
        );
        return;
      }

      const contentMatch = /^\/api\/v1\/connector\/skills\/([^/]+)\/content$/.exec(url);
      if (req.method === 'GET' && contentMatch) {
        const entry = contents[contentMatch[1]!];
        if (!entry) {
          res.statusCode = 404;
          res.end('{}');
          return;
        }
        res.end(
          JSON.stringify({
            skillId: contentMatch[1],
            slug: entry.slug,
            name: entry.name,
            description: entry.description,
            version: 1,
            content: entry.content,
            contentHash: entry.hash,
            enforcementMode: 'optional',
            targetAgents: ['codex', 'antigravity'],
            status: 'active',
            updatedAt: '2026-12-15T00:00:00.000Z',
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end('{}');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    const fileExists = (p: string) => stat(p).then(() => true).catch(() => false);

    try {
      let agyIdle = true;
      let deferredCallbackCount = 0;

      const fakeAdapter: AgentAdapter = {
        id: 'codex',
        async detectInstalled() {
          return { kind: 'codex', available: true, version: '0.173.0', binaryPath: '/bin/codex', supportsChat: true };
        },
        async runTurn(): Promise<RunTurnResult> {
          throw new Error('not used');
        },
        async runReadOnlyStructuredPrompt<T>(): Promise<ReadOnlyStructuredPromptResult<T>> {
          throw new Error('not used');
        },
      };
      const registry: AdapterRegistry = {
        codex: fakeAdapter,
        antigravity: { ...fakeAdapter, id: 'antigravity' },
        get: () => fakeAdapter,
        detectAll: async () => [await fakeAdapter.detectInstalled()],
        pickAvailable: async () => fakeAdapter,
      };

      const daemon = new ConnectorDaemon({
        config: {
          serverUrl,
          teamId: 'team-agy',
          nodeId: 'node-agy-1',
          nodeToken: 'tok-agy-1234567890',
          nodeName: 'AGY-Defer-Test',
          workspaces: [{ path: wsDir, name: 'ws' }],
          skillsDir,
        },
        adapters: registry,
        codexHomeDir,
        agyGeminiDir,
        sharedCodexHomeDir: path.join(tmpRoot, 'shared-codex'),
        sharedAgyGeminiDir: path.join(tmpRoot, 'shared-agy'),
        canFlushAgySkills: () => agyIdle,
        onAgySkillsDeferred: () => {
          deferredCallbackCount += 1;
        },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });

      const agySkillsDir = path.join(agyGeminiDir, 'config', 'skills');

      // 1. Idle startup sync: initial-skill lands in primary, codex, and AGY
      const s1 = await daemon.syncSkillsNow();
      assert.equal(s1.deferredAgy.length, 0);
      assert.equal(daemon.hasDeferredAgySkills, false);
      assert.equal(await fileExists(path.join(agySkillsDir, 'initial-skill', 'SKILL.md')), true);

      // 2. AGY becomes active (not idle): routine-skill is added while initial-skill is revoked!
      agyIdle = false;
      activeSkills = [
        {
          skillId: 'sk-2',
          slug: 'routine-skill',
          name: 'Routine Skill',
          description: 'Routine skill',
          scope: 'team',
          domains: ['ops'],
          tags: ['routine'],
          enforcementMode: 'optional',
          targetAgents: ['codex', 'antigravity'],
          status: 'active',
          version: 1,
          contentHash: skill2Hash,
          updatedAt: '2026-12-15T00:01:00.000Z',
        },
      ];

      const s2 = await daemon.syncSkillsNow();
      assert.ok(s2.deferredAgy.some((d) => d.slug === 'routine-skill'));
      assert.equal(daemon.hasDeferredAgySkills, true);
      assert.equal(daemon.getStatusSnapshot().hasDeferredAgySkills, true);
      assert.equal(deferredCallbackCount, 1);

      // Codex got routine-skill immediately; AGY deferred routine-skill
      assert.equal(await fileExists(path.join(codexHomeDir, 'skills', 'routine-skill', 'SKILL.md')), true);
      assert.equal(await fileExists(path.join(agySkillsDir, 'routine-skill', 'SKILL.md')), false);

      // Revoked initial-skill was disabled in AGY IMMEDIATELY despite agyIdle === false!
      assert.equal(await fileExists(path.join(agySkillsDir, 'initial-skill', 'SKILL.md')), false);
      assert.equal(await fileExists(path.join(agySkillsDir, 'initial-skill', 'SKILL.md.disabled')), true);

      // 3. flushDeferredAgySkillsNow() while still busy returns null and does not touch AGY
      assert.equal(await daemon.flushDeferredAgySkillsNow(), null);
      assert.equal(await fileExists(path.join(agySkillsDir, 'routine-skill', 'SKILL.md')), false);

      // 4. Once AGY enters 5-min idle window, flushDeferredAgySkillsNow() writes routine-skill cleanly
      agyIdle = true;
      const flushed = await daemon.flushDeferredAgySkillsNow();
      assert.ok(flushed);
      assert.equal(flushed.deferredAgy.length, 0);
      assert.equal(daemon.hasDeferredAgySkills, false);
      const agyRoutineMd = await readFile(path.join(agySkillsDir, 'routine-skill', 'SKILL.md'), 'utf8');
      assert.ok(agyRoutineMd.includes('Added while AGY active.'));
      assert.ok(!agyRoutineMd.includes('[domains='));

      // 5. Explicit syncSkillsNow({ forceFlushAgy: true }) bypasses agyIdle === false
      agyIdle = false;
      const skill3Md = '# Forced Skill\nFlushed explicitly.\n';
      const skill3Hash = computeSha256Hex(skill3Md);
      contents['sk-3'] = {
        content: skill3Md,
        hash: skill3Hash,
        slug: 'forced-skill',
        name: 'Forced Skill',
        description: 'Explicitly flushed skill',
      };
      activeSkills = [
        ...activeSkills,
        {
          skillId: 'sk-3',
          slug: 'forced-skill',
          name: 'Forced Skill',
          description: 'Explicitly flushed skill',
          scope: 'team',
          domains: ['ops'],
          tags: ['forced'],
          enforcementMode: 'optional',
          targetAgents: ['codex', 'antigravity'],
          status: 'active',
          version: 1,
          contentHash: skill3Hash,
          updatedAt: '2026-12-15T00:02:00.000Z',
        },
      ];
      const sForced = await daemon.syncSkillsNow({ forceFlushAgy: true });
      assert.equal(sForced.deferredAgy.length, 0);
      assert.equal(daemon.hasDeferredAgySkills, false);
      assert.equal(await fileExists(path.join(agySkillsDir, 'forced-skill', 'SKILL.md')), true);

      // 6. Urgent WS rollback signal: syncSkillsNow({ afterCurrent: true, urgentAgyFlush: true }) flushes AGY immediately while active
      const skill4Md = '# Urgent Rollback Skill\nEmergency rollback content.\n';
      const skill4Hash = computeSha256Hex(skill4Md);
      contents['sk-4'] = {
        content: skill4Md,
        hash: skill4Hash,
        slug: 'urgent-rollback-skill',
        name: 'Urgent Rollback Skill',
        description: 'Flushed via urgentAgyFlush',
      };
      activeSkills = [
        ...activeSkills,
        {
          skillId: 'sk-4',
          slug: 'urgent-rollback-skill',
          name: 'Urgent Rollback Skill',
          description: 'Flushed via urgentAgyFlush',
          scope: 'team',
          domains: ['ops'],
          tags: ['urgent'],
          enforcementMode: 'optional',
          targetAgents: ['codex', 'antigravity'],
          status: 'active',
          version: 1,
          contentHash: skill4Hash,
          updatedAt: '2026-12-15T00:03:00.000Z',
        },
      ];
      const sUrgent = await daemon.syncSkillsNow({ afterCurrent: true, urgentAgyFlush: true });
      assert.equal(sUrgent.deferredAgy.length, 0);
      assert.equal(daemon.hasDeferredAgySkills, false);
      assert.equal(await fileExists(path.join(agySkillsDir, 'urgent-rollback-skill', 'SKILL.md')), true);
    } finally {
      server.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('prevents silent HTTPS -> HTTP downgrade via unified protocol URL helpers and preserves reverse-proxy /admin/tboat paths', () => {
    // Reject HTTPS -> HTTP downgrade on same host (default port and explicit port)
    assert.equal(
      adoptCanonicalServerUrl('https://tboat.example.com', 'http://tboat.example.com'),
      'https://tboat.example.com',
    );
    assert.equal(
      adoptCanonicalServerUrl('https://tboat.example.com:8443/team', 'http://tboat.example.com:8443/team'),
      'https://tboat.example.com:8443/team',
    );
    assert.equal(
      resolveSafeServerEndpoint(
        'https://tboat.example.com',
        'http://tboat.example.com/mcp',
        '/mcp',
      ),
      'https://tboat.example.com/mcp',
    );
    assert.equal(
      resolveSafeServerEndpoint(
        'https://tboat.example.com:8443/team',
        'http://tboat.example.com:8443/team/mcp',
        '/mcp',
      ),
      'https://tboat.example.com:8443/team/mcp',
    );

    // Reject embedded credentials in server-reported canonical URL / endpoint
    assert.equal(
      resolveSafeServerEndpoint(
        'https://tboat.example.com',
        'https://user:pass@tboat.example.com/mcp',
        '/mcp',
      ),
      'https://tboat.example.com/mcp',
    );

    // Permit HTTP -> HTTPS upgrade on same host (default port) while blocking non-default port jumps
    assert.equal(
      adoptCanonicalServerUrl('http://tboat.example.com', 'https://tboat.example.com'),
      'https://tboat.example.com',
    );
    assert.equal(
      adoptCanonicalServerUrl('http://tboat.example.com:3100', 'https://tboat.example.com'),
      'http://tboat.example.com:3100',
    );
    assert.equal(
      resolveSafeServerEndpoint(
        'http://tboat.example.com',
        'https://tboat.example.com/mcp',
        '/mcp',
      ),
      'https://tboat.example.com/mcp',
    );

    // Preserve reverse-proxy subpath under /admin/tboat while stripping trailing /admin/
    const cfg = normalizeConnectorConfig({
      serverUrl: 'https://intra.corp.example/admin/tboat/admin/',
      nodeId: 'node-proxy',
      teamId: 'team-proxy',
      nodeToken: 'tbn_1234567890abcdef',
      nodeName: 'proxy-runner',
    });
    assert.equal(cfg.serverUrl, 'https://intra.corp.example/admin/tboat');
    assert.equal(cfg.mcpUrl, 'https://intra.corp.example/admin/tboat/mcp');
  });

  it('triggers pre-turn mandatory skill sync when only bundleHash changes while SKILL.md contentHash is unchanged (#35 #10)', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tboat-daemon-bundlehash-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const skillsDir = path.join(tmpRoot, 'skills');
    await mkdir(wsDir, { recursive: true });

    const rootMd = '# Release Guard\n\n## Steps\n1. Run scripts/check.sh.\n';
    const rootHash = computeSha256Hex(rootMd);
    const scriptV1 = '#!/bin/sh\necho v1\n';
    const scriptV2 = '#!/bin/sh\necho v2-fixed\n';
    const scriptV1Sha = computeSha256Hex(scriptV1);
    const scriptV2Sha = computeSha256Hex(scriptV2);

    const makeBundleFiles = (scriptText: string, scriptSha: string) => [
      {
        path: 'SKILL.md',
        sha256: rootHash,
        size: Buffer.byteLength(rootMd, 'utf8'),
        mode: 0o644 as const,
        isExecutable: false,
      },
      {
        path: 'scripts/check.sh',
        sha256: scriptSha,
        size: Buffer.byteLength(scriptText, 'utf8'),
        mode: 0o755 as const,
        isExecutable: true,
        isScript: true,
      },
    ];

    const filesV1 = makeBundleFiles(scriptV1, scriptV1Sha);
    const filesV2 = makeBundleFiles(scriptV2, scriptV2Sha);
    const bundleHashV1 = computeBundleHash(filesV1);
    const bundleHashV2 = computeBundleHash(filesV2);

    const blobMap = new Map<string, Buffer>([
      [rootHash, Buffer.from(rootMd, 'utf8')],
      [scriptV1Sha, Buffer.from(scriptV1, 'utf8')],
      [scriptV2Sha, Buffer.from(scriptV2, 'utf8')],
    ]);

    let currentVersion = 1;
    let currentFiles = filesV1;
    let currentBundleHash = bundleHashV1;
    let manifestFetches = 0;
    let leasedOnce = false;
    let completed = false;

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? '/';
      const rawBody = await readBody(req);
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url === '/api/v1/connector/skills/manifest') {
        manifestFetches += 1;
        res.end(
          JSON.stringify({
            teamId: 'team-bh',
            generatedAt: '2026-12-18T00:00:00.000Z',
            manifestHash: currentBundleHash,
            skills: [
              {
                skillId: 'sk-release-guard',
                slug: 'release-guard',
                name: 'Release Guard',
                description: 'Run check script before release',
                scope: 'team',
                enforcementMode: 'mandatory',
                targetAgents: ['codex', 'antigravity'],
                status: 'active',
                version: currentVersion,
                contentHash: rootHash,
                bundleHash: currentBundleHash,
                files: currentFiles,
                fileCount: 2,
                containsScripts: true,
                scriptCount: 1,
                updatedAt: '2026-12-18T00:00:00.000Z',
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url === '/api/v1/connector/skills/sk-release-guard/blobs/batch') {
        const parsed = JSON.parse(rawBody) as { hashes: string[] };
        const blobs: Record<string, { sha256: string; size: number; contentBase64: string }> = {};
        for (const h of parsed.hashes) {
          const buf = blobMap.get(h);
          if (buf) blobs[h] = { sha256: h, size: buf.byteLength, contentBase64: buf.toString('base64') };
        }
        res.end(JSON.stringify({ blobs }));
        return;
      }

      if (req.method === 'POST' && url === '/api/v1/connector/heartbeat') {
        res.end(
          JSON.stringify({
            ok: true,
            serverTime: '2026-12-18T00:00:00.000Z',
            nodeStatus: 'online',
            mandatorySkillsVersionHash: currentBundleHash,
          }),
        );
        return;
      }

      if (req.method === 'POST' && url === '/api/v1/connector/jobs/lease') {
        if (!leasedOnce) {
          leasedOnce = true;
          // Switch server manifest to v2 (same SKILL.md contentHash, NEW script bundleHash!) before turn starts
          currentVersion = 2;
          currentFiles = filesV2;
          currentBundleHash = bundleHashV2;
          res.end(
            JSON.stringify({
              jobs: [
                {
                  id: 'job-bundlehash-1',
                  teamId: 'team-bh',
                  nodeId: 'node-bh-1',
                  type: 'agent_turn',
                  status: 'leased',
                  leaseToken: 'lease-bh-1',
                  attempts: 1,
                  maxAttempts: 3,
                  createdAt: '2026-12-18T00:00:00.000Z',
                  updatedAt: '2026-12-18T00:00:00.000Z',
                  payload: {
                    runId: 'run-bh-1',
                    sessionId: 'sess-bh-1',
                    teamId: 'team-bh',
                    agentKind: 'codex',
                    workspacePath: wsDir,
                    sessionMode: 'direct',
                    prompt: 'Run release check',
                    mandatorySkills: [
                      {
                        id: 'sk-release-guard',
                        slug: 'release-guard',
                        name: 'Release Guard',
                        version: 2,
                        contentHash: rootHash, // IDENTICAL SKILL.md hash!
                        bundleHash: bundleHashV2, // CHANGED script bundleHash!
                      },
                    ],
                    mcpGatewayUrl: 'http://127.0.0.1:9999/mcp',
                    mcpAuthToken: 'tok-mcp',
                    privateKnowledgeAllowed: false,
                  },
                },
              ],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ jobs: [] }));
        return;
      }

      if (req.method === 'POST' && url.includes('/complete')) {
        completed = true;
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && url.includes('/events')) {
        res.end(JSON.stringify({ ok: true, accepted: 1 }));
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
      let scriptContentAtTurnStart = '';
      const fakeAdapter: AgentAdapter = {
        id: 'codex',
        async detectInstalled() {
          return { kind: 'codex', available: true, version: '1.0.0', binaryPath: '/usr/bin/codex', supportsChat: true };
        },
        async runTurn(): Promise<RunTurnResult> {
          scriptContentAtTurnStart = await readFile(
            path.join(skillsDir, 'release-guard', 'scripts', 'check.sh'),
            'utf8',
          );
          return {
            externalSessionRef: 'ext-1',
            finalText: 'ok',
            toolActivityCount: 0,
            transcriptSummary: 'ok',
            diffFiles: [],
            durationMs: 5,
          };
        },
        async runReadOnlyStructuredPrompt<T>(): Promise<ReadOnlyStructuredPromptResult<T>> {
          throw new Error('unused');
        },
      };
      const registry: AdapterRegistry = {
        codex: fakeAdapter,
        antigravity: { ...fakeAdapter, id: 'antigravity' },
        get: () => fakeAdapter,
        detectAll: async () => [await fakeAdapter.detectInstalled()],
        pickAvailable: async () => fakeAdapter,
      };

      const daemon = new ConnectorDaemon({
        config: {
          serverUrl,
          teamId: 'team-bh',
          nodeId: 'node-bh-1',
          nodeToken: 'tok-bh-1234567890abcdef',
          nodeName: 'BH-Mac',
          skillsDir,
          workspaces: [{ path: wsDir, name: 'ws' }],
        },
        adapters: registry,
        codexHomeDir: path.join(tmpRoot, 'codex-home'),
        agyGeminiDir: path.join(tmpRoot, 'agy-gemini'),
        sharedCodexHomeDir: path.join(tmpRoot, 'shared-codex'),
        sharedAgyGeminiDir: path.join(tmpRoot, 'shared-agy'),
        blobCacheDir: null,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });

      const res = await daemon.runOnce();
      assert.equal(res.processedCount, 1);
      assert.equal(completed, true);
      // Initial runOnce sync fetched v1 (manifestFetches=1); pre-turn detected bundleHash mismatch -> fetched v2 (manifestFetches=2)!
      assert.equal(manifestFetches, 2);
      assert.equal(scriptContentAtTurnStart, scriptV2);
    } finally {
      server.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
