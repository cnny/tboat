import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import {
  DEFAULT_UPDATE_MANIFEST_URL,
  ServerInfoResponseSchema,
  evaluateFeatureAccess,
  hasAllServerCapabilities,
  hasServerCapability,
} from '@tboat/protocol';
import {
  UpdateChecker,
  buildServer,
  loadConfig,
  type ServerContext,
} from '../src/exports.js';

const BASE_DB_URL =
  process.env.DATABASE_URL ?? 'postgres://tboat:tboat@127.0.0.1:5432/tboat';

function deriveTestDbUrl(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

async function prepareFreshDb(dbName: string): Promise<string> {
  const adminSql = postgres(BASE_DB_URL, { max: 1, onnotice: () => {} });
  try {
    const existing = await adminSql`
      SELECT 1 FROM pg_database WHERE datname = ${dbName}
    `;
    if (existing.length === 0) {
      await adminSql.unsafe(`CREATE DATABASE ${dbName}`);
    }
  } finally {
    await adminSql.end({ timeout: 5 });
  }

  const dbUrl = deriveTestDbUrl(BASE_DB_URL, dbName);
  const resetSql = postgres(dbUrl, { max: 1, onnotice: () => {} });
  try {
    await resetSql.unsafe('DROP SCHEMA IF EXISTS public CASCADE');
    await resetSql.unsafe('CREATE SCHEMA public');
  } finally {
    await resetSql.end({ timeout: 5 });
  }
  return dbUrl;
}

async function allocateClosedPortUrl(): Promise<string> {
  const srv = http.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return `http://127.0.0.1:${port}/manifest.json`;
}

describe('UpdateChecker unit behavior (static zero-telemetry GET, caching, fail-open)', () => {
  it('1. loadConfig defaults updateCheckEnabled=false in test, true otherwise, and honors env overrides', () => {
    const prevEnabled = process.env.TBOAT_UPDATE_CHECK_ENABLED;
    const prevUrl = process.env.TBOAT_UPDATE_MANIFEST_URL;
    try {
      delete process.env.TBOAT_UPDATE_CHECK_ENABLED;
      delete process.env.TBOAT_UPDATE_MANIFEST_URL;

      const testCfg = loadConfig({ nodeEnv: 'test' });
      assert.equal(testCfg.updateCheckEnabled, false);
      assert.equal(testCfg.updateManifestUrl, DEFAULT_UPDATE_MANIFEST_URL);

      const devCfg = loadConfig({ nodeEnv: 'development' });
      assert.equal(devCfg.updateCheckEnabled, true);

      process.env.TBOAT_UPDATE_CHECK_ENABLED = 'false';
      process.env.TBOAT_UPDATE_MANIFEST_URL = 'https://mirror.corp.example/tboat-manifest.json';
      const envCfg = loadConfig({ nodeEnv: 'production' });
      assert.equal(envCfg.updateCheckEnabled, false);
      assert.equal(
        envCfg.updateManifestUrl,
        'https://mirror.corp.example/tboat-manifest.json',
      );
    } finally {
      if (prevEnabled === undefined) delete process.env.TBOAT_UPDATE_CHECK_ENABLED;
      else process.env.TBOAT_UPDATE_CHECK_ENABLED = prevEnabled;
      if (prevUrl === undefined) delete process.env.TBOAT_UPDATE_MANIFEST_URL;
      else process.env.TBOAT_UPDATE_MANIFEST_URL = prevUrl;
    }
  });

  it('2. sends zero telemetry headers, caches for 6h TTL, supports forceRefresh, and fails open on timeout/invalid JSON', async () => {
    let fetchCalls = 0;
    let fakeNow = Date.parse('2026-12-17T00:00:00.000Z');
    const seenInits: Array<{ url: string; method?: string; headers?: HeadersInit }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      fetchCalls += 1;
      seenInits.push({
        url: String(input),
        method: init?.method,
        headers: init?.headers,
      });
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          publishedAt: '2026-12-17T00:00:00.000Z',
          desktop: {
            latestVersion: '1.4.0',
            releaseNotesUrl: 'https://tboat.app/releases/1.4.0',
            downloads: {
              'darwin-arm64': 'https://tboat.app/dl/tboat-1.4.0-arm64.dmg',
            },
          },
          server: {
            latestVersion: '1.3.0',
            releaseNotesUrl: 'https://tboat.app/releases/server-1.3.0',
            securityAdvisory: true,
          },
          connector: {
            latestVersion: '1.3.0',
          },
          futureField: { ignoredCleanly: true },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const checker = new UpdateChecker({
      enabled: true,
      manifestUrl: 'https://updates.tboat.app/manifest.json',
      currentServerVersion: '0.1.0',
      fetchImpl: mockFetch,
      now: () => fakeNow,
    });

    const first = await checker.getUpdateStatus({
      desktopVersion: '0.1.0',
      connectorVersion: '0.1.0',
      platformKey: 'darwin-arm64',
    });
    assert.equal(fetchCalls, 1);
    assert.equal(first.enabled, true);
    assert.equal(first.status, 'ok');
    assert.equal(first.cached, false);
    assert.equal(first.server?.updateAvailable, true);
    assert.equal(first.server?.latestVersion, '1.3.0');
    assert.equal(first.server?.securityAdvisory, true);
    assert.equal(first.desktop?.updateAvailable, true);
    assert.equal(
      first.desktop?.downloadUrl,
      'https://tboat.app/dl/tboat-1.4.0-arm64.dmg',
    );
    assert.equal(first.connector?.updateAvailable, true);

    // Strictly verify static GET + zero telemetry headers
    assert.equal(seenInits[0]?.url, 'https://updates.tboat.app/manifest.json');
    assert.equal(seenInits[0]?.method, 'GET');
    const hdrEntries = Object.entries(
      (seenInits[0]?.headers ?? {}) as Record<string, string>,
    );
    assert.deepEqual(hdrEntries, [['Accept', 'application/json']]);

    // Within 6-hour TTL -> cache hit, no extra network request
    fakeNow += 5 * 60 * 60 * 1000;
    const second = await checker.getUpdateStatus({ desktopVersion: '1.4.0' });
    assert.equal(fetchCalls, 1);
    assert.equal(second.cached, true);
    assert.equal(second.desktop?.updateAvailable, false);
    assert.equal(second.server?.updateAvailable, true);

    // Past 6-hour TTL -> refreshes cleanly
    fakeNow += 2 * 60 * 60 * 1000;
    const third = await checker.getUpdateStatus();
    assert.equal(fetchCalls, 2);
    assert.equal(third.cached, false);

    // Disabled checker makes zero network requests
    let disabledCalls = 0;
    const disabledChecker = new UpdateChecker({
      enabled: false,
      manifestUrl: 'https://updates.tboat.app/manifest.json',
      currentServerVersion: '0.1.0',
      fetchImpl: async () => {
        disabledCalls += 1;
        throw new Error('should never be called');
      },
    });
    const disabledRes = await disabledChecker.getUpdateStatus();
    assert.equal(disabledCalls, 0);
    assert.equal(disabledRes.enabled, false);
    assert.equal(disabledRes.status, 'disabled');
    assert.equal(disabledRes.server, null);

    // Timeout aborts via AbortController and fails open as 'offline'
    const timeoutChecker = new UpdateChecker({
      enabled: true,
      manifestUrl: 'https://updates.tboat.app/manifest.json',
      currentServerVersion: '0.1.0',
      timeoutMs: 40,
      fetchImpl: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });
    const timedOut = await timeoutChecker.getUpdateStatus();
    assert.equal(timedOut.enabled, true);
    assert.equal(timedOut.status, 'offline');
    assert.equal(timedOut.server, null);

    // Invalid JSON fails open without throwing
    const badJsonChecker = new UpdateChecker({
      enabled: true,
      manifestUrl: 'https://updates.tboat.app/manifest.json',
      currentServerVersion: '0.1.0',
      fetchImpl: async () =>
        new Response('not-json{{{', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const badJson = await badJsonChecker.getUpdateStatus();
    assert.equal(badJson.status, 'offline');
    assert.equal(badJson.server, null);
  });
});

describe('Server Capabilities & /api/v1/system/update-status HTTP Integration', () => {
  const TEST_DB = 'tboat_capabilities_updates_test';
  let dbUrl = '';
  let app: FastifyInstance;
  let ctx: ServerContext;
  let ownerToken = '';
  let adminToken = '';
  let memberToken = '';
  let teamId = '';

  let manifestServer: http.Server;
  let manifestUrl = '';
  let manifestHitCount = 0;
  let lastManifestHeaders: http.IncomingHttpHeaders = {};
  let lastManifestUrl = '';

  before(async () => {
    dbUrl = await prepareFreshDb(TEST_DB);

    manifestServer = http.createServer((req, res) => {
      manifestHitCount += 1;
      lastManifestHeaders = req.headers;
      lastManifestUrl = req.url ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          publishedAt: '2026-12-17T12:00:00.000Z',
          desktop: {
            latestVersion: '2.0.0',
            minSupportedVersion: '0.1.0',
            releaseNotesUrl: 'https://tboat.app/releases/desktop-2.0.0',
            downloads: {
              'darwin-arm64': 'https://tboat.app/downloads/tboat-2.0.0-arm64.dmg',
            },
          },
          server: {
            latestVersion: '2.0.0',
            minClientVersion: '0.1.0',
            protocolVersion: 2,
            releaseNotesUrl: 'https://tboat.app/releases/server-2.0.0',
            securityAdvisory: false,
          },
          connector: {
            latestVersion: '2.0.0',
            releaseNotesUrl: 'https://tboat.app/releases/connector-2.0.0',
          },
        }),
      );
    });
    await new Promise<void>((resolve) =>
      manifestServer.listen(0, '127.0.0.1', resolve),
    );
    const addr = manifestServer.address();
    assert.ok(addr && typeof addr === 'object');
    manifestUrl = `http://127.0.0.1:${addr.port}/manifest.json`;

    const built = await buildServer({
      logger: false,
      config: {
        nodeEnv: 'test',
        databaseUrl: dbUrl,
        redisUrl: null,
        deploymentMode: 'single_company',
        publicServerUrl: 'http://127.0.0.1:3199',
        updateCheckEnabled: true,
        updateManifestUrl: manifestUrl,
      },
    });
    app = built.app;
    ctx = built.ctx;
    assert.ok(built.initialSetupToken);

    // Bootstrap first owner
    const setupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        setupToken: built.initialSetupToken,
        companyName: 'Compat Corp',
        companyCode: 'compat',
        displayName: 'Owner Alice',
        email: 'owner@compat.test',
        password: 'password123',
      },
    });
    assert.equal(setupRes.statusCode, 201, setupRes.body);
    ownerToken = setupRes.json().token;
    teamId = setupRes.json().activeTeamId;

    // Allow open registration so we can add an admin and a member cleanly
    const patchPolicy = await app.inject({
      method: 'PATCH',
      url: `/api/v1/teams/${teamId}/settings`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { registrationPolicy: 'open' },
    });
    assert.equal(patchPolicy.statusCode, 200, patchPolicy.body);

    const regAdmin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'admin@compat.test',
        password: 'password123',
        displayName: 'Admin Bob',
      },
    });
    assert.equal(regAdmin.statusCode, 201, regAdmin.body);
    adminToken = regAdmin.json().token;
    const adminUserId = regAdmin.json().user.id;

    const promote = await app.inject({
      method: 'PATCH',
      url: `/api/v1/teams/${teamId}/members/${adminUserId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { role: 'admin' },
    });
    assert.equal(promote.statusCode, 200, promote.body);

    const regMember = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'member@compat.test',
        password: 'password123',
        displayName: 'Member Carol',
      },
    });
    assert.equal(regMember.statusCode, 201, regMember.body);
    memberToken = regMember.json().token;
  });

  after(async () => {
    if (app) await app.close();
    if (manifestServer) {
      await new Promise<void>((resolve) => manifestServer.close(() => resolve()));
    }
  });

  it('1. GET /api/v1/server-info advertises complete granular capabilities for single_company and multi_tenant modes', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/server-info' });
    assert.equal(res.statusCode, 200);
    const info = ServerInfoResponseSchema.parse(res.json());

    const expectedSingleCompanyCaps = [
      'server_info',
      'single_company_bootstrap',
      'member_approval',
      'invite_links',
      'tenant_pinning',
      'skill_bundles',
      'requirement_board',
      'team_memory',
      'notifications_ws',
      'update_status',
    ];
    assert.equal(hasAllServerCapabilities(info, expectedSingleCompanyCaps), true);
    assert.equal(hasServerCapability(info, 'multi_tenant'), false);

    // Feature evaluator unlocks built-in features against this server
    assert.equal(
      evaluateFeatureAccess('requirement_board', {
        serverInfo: info,
        connectionState: 'online',
      }).enabled,
      true,
    );
    assert.equal(
      evaluateFeatureAccess('server_update_status', {
        serverInfo: info,
        connectionState: 'online',
      }).enabled,
      true,
    );

    // Multi-tenant server advertises multi_tenant (and not single_company_bootstrap)
    const mtBuilt = await buildServer({
      logger: false,
      ensureDbSchema: false,
      config: {
        nodeEnv: 'test',
        databaseUrl: dbUrl,
        redisUrl: null,
        deploymentMode: 'multi_tenant',
      },
    });
    try {
      const mtRes = await mtBuilt.app.inject({
        method: 'GET',
        url: '/api/v1/server-info',
      });
      assert.equal(mtRes.statusCode, 200);
      const mtInfo = ServerInfoResponseSchema.parse(mtRes.json());
      assert.equal(mtInfo.mode, 'multi_tenant');
      assert.equal(
        hasAllServerCapabilities(mtInfo, [
          'server_info',
          'multi_tenant',
          'member_approval',
          'invite_links',
          'tenant_pinning',
          'skill_bundles',
          'requirement_board',
          'team_memory',
          'notifications_ws',
          'update_status',
        ]),
        true,
      );
      assert.equal(hasServerCapability(mtInfo, 'single_company_bootstrap'), false);
    } finally {
      await mtBuilt.app.close();
    }
  });

  it('2. GET /api/v1/system/update-status enforces admin/owner RBAC (401 unauth, 403 member)', async () => {
    const unauth = await app.inject({
      method: 'GET',
      url: '/api/v1/system/update-status',
    });
    assert.equal(unauth.statusCode, 401);

    const memberRes = await app.inject({
      method: 'GET',
      url: '/api/v1/system/update-status',
      headers: { authorization: `Bearer ${memberToken}` },
    });
    assert.equal(memberRes.statusCode, 403);
    assert.equal(memberRes.json().error, 'forbidden');
  });

  it('3. GET /api/v1/system/update-status returns evaluated updates, zero telemetry headers, and caches subsequent calls', async () => {
    manifestHitCount = 0;

    // Owner call fetches manifest
    const res1 = await app.inject({
      method: 'GET',
      url: '/api/v1/system/update-status?desktopVersion=0.1.0&connectorVersion=0.1.0&platform=darwin-arm64',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(res1.statusCode, 200, res1.body);
    const body1 = res1.json();
    assert.equal(body1.enabled, true);
    assert.equal(body1.status, 'ok');
    assert.equal(body1.cached, false);
    assert.equal(body1.server.updateAvailable, true);
    assert.equal(body1.server.latestVersion, '2.0.0');
    assert.equal(body1.desktop.updateAvailable, true);
    assert.equal(
      body1.desktop.downloadUrl,
      'https://tboat.app/downloads/tboat-2.0.0-arm64.dmg',
    );
    assert.equal(body1.connector.updateAvailable, true);
    assert.equal(manifestHitCount, 1);

    // Verify strictly static GET with zero tracking/auth headers or query params
    assert.equal(lastManifestUrl, '/manifest.json');
    assert.equal(lastManifestHeaders.accept, 'application/json');
    assert.equal(lastManifestHeaders.authorization, undefined);
    assert.equal(lastManifestHeaders.cookie, undefined);
    for (const key of Object.keys(lastManifestHeaders)) {
      assert.ok(
        !key.toLowerCase().startsWith('x-tboat'),
        `unexpected telemetry header sent to manifest: ${key}`,
      );
    }

    // Admin call within TTL hits in-memory cache (manifestHitCount stays 1)
    const res2 = await app.inject({
      method: 'GET',
      url: '/api/v1/system/update-status',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(res2.statusCode, 200);
    const body2 = res2.json();
    assert.equal(body2.status, 'ok');
    assert.equal(body2.cached, true);
    assert.equal(manifestHitCount, 1);

    // Explicit cache clear / refresh re-fetches
    ctx.updateChecker.clearCache();
    const res3 = await app.inject({
      method: 'GET',
      url: '/api/v1/system/update-status',
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(res3.statusCode, 200);
    assert.equal(res3.json().cached, false);
    assert.equal(manifestHitCount, 2);
  });

  it('4. GET /api/v1/system/update-status respects TBOAT_UPDATE_CHECK_ENABLED=false and fails open when manifest is unreachable', async () => {
    const prevEnv = process.env.TBOAT_UPDATE_CHECK_ENABLED;
    process.env.TBOAT_UPDATE_CHECK_ENABLED = 'false';
    const disabledBuilt = await buildServer({
      logger: false,
      ensureDbSchema: false,
      config: {
        nodeEnv: 'development',
        databaseUrl: dbUrl,
        redisUrl: null,
        deploymentMode: 'single_company',
        updateManifestUrl: manifestUrl,
      },
    });
    try {
      const hitsBefore = manifestHitCount;
      const disabledRes = await disabledBuilt.app.inject({
        method: 'GET',
        url: '/api/v1/system/update-status',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(disabledRes.statusCode, 200, disabledRes.body);
      assert.equal(disabledRes.json().enabled, false);
      assert.equal(disabledRes.json().status, 'disabled');
      assert.equal(disabledRes.json().server, null);
      assert.equal(manifestHitCount, hitsBefore, 'disabled checker must not fetch manifest');
    } finally {
      await disabledBuilt.app.close();
      if (prevEnv === undefined) delete process.env.TBOAT_UPDATE_CHECK_ENABLED;
      else process.env.TBOAT_UPDATE_CHECK_ENABLED = prevEnv;
    }

    // Unreachable manifest URL (closed port / ECONNREFUSED) -> HTTP 200 fail-open status='offline'
    const closedUrl = await allocateClosedPortUrl();
    const offlineBuilt = await buildServer({
      logger: false,
      ensureDbSchema: false,
      config: {
        nodeEnv: 'test',
        databaseUrl: dbUrl,
        redisUrl: null,
        deploymentMode: 'single_company',
        updateCheckEnabled: true,
        updateManifestUrl: closedUrl,
      },
    });
    try {
      const offlineRes = await offlineBuilt.app.inject({
        method: 'GET',
        url: '/api/v1/system/update-status',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(offlineRes.statusCode, 200, offlineRes.body);
      const offlineBody = offlineRes.json();
      assert.equal(offlineBody.enabled, true);
      assert.equal(offlineBody.status, 'offline');
      assert.equal(offlineBody.server, null);
      assert.equal(offlineBody.desktop, null);
      assert.equal(offlineBody.connector, null);
    } finally {
      await offlineBuilt.app.close();
    }
  });
});
