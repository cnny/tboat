import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import WebSocket from 'ws';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { ServerInfoResponseSchema } from '@tboat/protocol';
import {
  AppError,
  SessionEventBus,
  buildServer,
  createRlsTenantDbRunner,
  createScopedMcpToken,
  createTeamWithDefaultSprint,
  dbSchema,
  ensureRlsRuntimeRole,
  ensureTenantRlsPolicies,
  hashPassword,
  newId,
  withTenantRlsContext,
  type CookieScopeResolver,
  type OriginPolicy,
  type PublicBaseUrlResolver,
  type QuotaAction,
  type QuotaGuard,
  type ResolvedTenant,
  type ServerContext,
  type TenantResolver,
} from '../src/exports.js';

const BASE_DB_URL =
  process.env.DATABASE_URL ?? 'postgres://tboat:tboat@127.0.0.1:5432/tboat';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
const STRONG_SECRET = 'phase2-super-strong-cookie-secret-at-least-32-chars!!';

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

describe('Phase 2: Open-Core Extension Points, Multi-Tenant Pinning, Dynamic URLs, Quota, RLS & Redis Presence', () => {
  const TEST_DB = 'tboat_phase2_multitenant_test';
  let app: FastifyInstance;
  let ctx: ServerContext;
  let wsBaseUrl = '';

  let teamAId = '';
  let teamBId = '';
  let ownerAUserId = '';
  let ownerAToken = '';
  let ownerACookie = '';
  let ownerBUserId = '';
  let ownerBToken = '';
  let aliceANodeId = '';
  let aliceANodeToken = '';
  let aliceAToken = '';
  let aliceAUserId = '';
  let aliceBToken = '';

  // Dynamic test quota configuration per team
  const seatLimits = new Map<string, number>();
  const nodeLimits = new Map<string, number>();

  const extractSubdomain = (req: FastifyRequest): string | null => {
    const rawHost = String(req.headers.host ?? '').split(':', 1)[0].toLowerCase();
    const suffix = '.tboat.cloud';
    if (!rawHost.endsWith(suffix)) return null;
    const code = rawHost.slice(0, -suffix.length);
    return code || null;
  };

  const hostTenantResolver: TenantResolver = {
    async resolve(req, serverCtx): Promise<ResolvedTenant | null> {
      const code = extractSubdomain(req);
      if (!code) return null;
      const [team] = await serverCtx.db
        .select()
        .from(dbSchema.teams)
        .where(eq(dbSchema.teams.companyCode, code))
        .limit(1);
      if (!team) return null;
      return {
        teamId: team.id,
        companyCode: team.companyCode ?? team.slug,
        basePath: '',
        publicBaseUrl: `https://${code}.tboat.cloud`,
        status: team.status === 'suspended' ? 'suspended' : 'active',
      };
    },
  };

  const testQuotaGuard: QuotaGuard = {
    async assertTenantActive(_serverCtx, tenant) {
      if (tenant.status === 'suspended') {
        throw new AppError(403, 'tenant_suspended', 'Tenant suspended');
      }
    },
    async assertAllowed(serverCtx, tenant, action: QuotaAction) {
      await this.assertTenantActive!(serverCtx, tenant);
      if (!tenant.teamId) return;

      if (action === 'member.activate') {
        const cap = seatLimits.get(tenant.teamId);
        if (cap !== undefined) {
          const [row] = await serverCtx.sql<{ count: number }[]>`
            SELECT count(*)::int AS count FROM team_members
            WHERE team_id = ${tenant.teamId} AND status = 'active'
          `;
          if ((row?.count ?? 0) >= cap) {
            throw new AppError(402, 'quota_exceeded', 'Seat limit exceeded', {
              resource: 'seats',
              limit: cap,
              current: row?.count ?? 0,
            });
          }
        }
      } else if (action === 'node.register') {
        const cap = nodeLimits.get(tenant.teamId);
        if (cap !== undefined) {
          const [row] = await serverCtx.sql<{ count: number }[]>`
            SELECT count(*)::int AS count FROM nodes
            WHERE team_id = ${tenant.teamId} AND revoked_at IS NULL
          `;
          if ((row?.count ?? 0) >= cap) {
            throw new AppError(402, 'quota_exceeded', 'Node limit exceeded', {
              resource: 'nodes',
              limit: cap,
              current: row?.count ?? 0,
            });
          }
        }
      }
    },
  };

  const testPublicUrlResolver: PublicBaseUrlResolver = {
    resolveBaseUrl(_req, tenant, config) {
      return tenant?.publicBaseUrl ?? config.publicServerUrl;
    },
  };

  const testCookieScopeResolver: CookieScopeResolver = {
    resolveCookieOptions(_req, tenant) {
      return {
        name: tenant?.companyCode ? `tboat_${tenant.companyCode}` : 'tboat_session',
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: false, // test HTTP inject
        domain: undefined,
      };
    },
  };

  const testOriginPolicy: OriginPolicy = {
    isAllowedOrigin(origin, _req, tenant) {
      if (!tenant?.publicBaseUrl) return false;
      return origin.toLowerCase() === new URL(tenant.publicBaseUrl).origin.toLowerCase();
    },
  };

  before(async () => {
    const dbUrl = await prepareFreshDb(TEST_DB);
    const built = await buildServer({
      config: {
        nodeEnv: 'test',
        deploymentMode: 'multi_tenant',
        databaseUrl: dbUrl,
        redisUrl: REDIS_URL,
        publicServerUrl: 'https://tboat.cloud',
        cookieSecret: STRONG_SECRET,
      },
      extensions: {
        tenantResolver: hostTenantResolver,
        quotaGuard: testQuotaGuard,
        publicBaseUrlResolver: testPublicUrlResolver,
        cookieScopeResolver: testCookieScopeResolver,
        originPolicy: testOriginPolicy,
      },
      logger: false,
    });
    app = built.app;
    ctx = built.ctx;

    // Provision two independent companies ("acme" and "beta") in the shared DB
    ownerAUserId = newId();
    ownerBUserId = newId();
    const pwdHash = await hashPassword('owner-pass-123');

    await ctx.db.insert(dbSchema.users).values([
      {
        id: ownerAUserId,
        email: 'boss@acme.com',
        passwordHash: pwdHash,
        displayName: 'Acme Boss',
        status: 'active',
      },
      {
        id: ownerBUserId,
        email: 'boss@beta.com',
        passwordHash: pwdHash,
        displayName: 'Beta Boss',
        status: 'active',
      },
    ]);

    const resA = await createTeamWithDefaultSprint(ctx.db, {
      ownerUserId: ownerAUserId,
      teamName: 'Acme Cloud Corp',
      companyCode: 'acme',
      seedWelcomeData: true,
    });
    teamAId = resA.team.id;

    const resB = await createTeamWithDefaultSprint(ctx.db, {
      ownerUserId: ownerBUserId,
      teamName: 'Beta Cloud Corp',
      companyCode: 'beta',
      seedWelcomeData: true,
    });
    teamBId = resB.team.id;

    // Bind owner users to their respective tenants & set registrationPolicy='open' for tests
    await ctx.db
      .update(dbSchema.users)
      .set({ tenantTeamId: teamAId })
      .where(eq(dbSchema.users.id, ownerAUserId));
    await ctx.db
      .update(dbSchema.users)
      .set({ tenantTeamId: teamBId })
      .where(eq(dbSchema.users.id, ownerBUserId));

    await ctx.db
      .update(dbSchema.teams)
      .set({ settings: { registrationPolicy: 'open' } })
      .where(eq(dbSchema.teams.id, teamAId));
    await ctx.db
      .update(dbSchema.teams)
      .set({ settings: { registrationPolicy: 'open' } })
      .where(eq(dbSchema.teams.id, teamBId));

    // Sign in both owners via their own subdomains
    const loginA = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { host: 'acme.tboat.cloud' },
      payload: { email: 'boss@acme.com', password: 'owner-pass-123' },
    });
    assert.equal(loginA.statusCode, 200, loginA.body);
    ownerAToken = loginA.json().token;
    const scA = loginA.headers['set-cookie'];
    const rawCookieA = Array.isArray(scA) ? scA[0] : (scA ?? '');
    assert.ok(rawCookieA.startsWith('tboat_acme='), `Expected custom cookie name tboat_acme, got ${rawCookieA}`);
    assert.ok(!/domain=/i.test(rawCookieA), 'Cookie must remain Host-Only without Domain attribute');
    ownerACookie = rawCookieA.split(';')[0];

    const loginB = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { host: 'beta.tboat.cloud' },
      payload: { email: 'boss@beta.com', password: 'owner-pass-123' },
    });
    assert.equal(loginB.statusCode, 200, loginB.body);
    ownerBToken = loginB.json().token;

    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    assert.ok(addr && typeof addr === 'object');
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (app) {
      await app.close();
    }
  });

  it('1. Custom TenantResolver handles unknown host (404 tenant_not_found) while keeping /api/v1/health reachable', async () => {
    const health = await app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { host: 'unknown.tboat.cloud' },
    });
    assert.equal(health.statusCode, 200);

    const unknownInfo = await app.inject({
      method: 'GET',
      url: '/api/v1/server-info',
      headers: { host: 'unknown.tboat.cloud' },
    });
    assert.equal(unknownInfo.statusCode, 404);
    assert.equal(unknownInfo.json().error, 'tenant_not_found');
  });

  it('2. Two tenants share identical email alice@example.com independently with separate passwords, displayNames, and cookies', async () => {
    const regA = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      headers: { host: 'acme.tboat.cloud' },
      payload: {
        email: 'alice@example.com',
        password: 'acme-password-111',
        displayName: 'Alice Acme',
      },
    });
    assert.equal(regA.statusCode, 201, regA.body);
    assert.equal(regA.json().activeTeamId, teamAId);
    aliceAToken = regA.json().token;
    aliceAUserId = regA.json().user.id;

    const regB = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      headers: { host: 'beta.tboat.cloud' },
      payload: {
        email: 'alice@example.com',
        password: 'beta-password-222',
        displayName: 'Alice Beta',
      },
    });
    assert.equal(regB.statusCode, 201, regB.body);
    assert.equal(regB.json().activeTeamId, teamBId);
    assert.notEqual(regB.json().user.id, aliceAUserId);
    aliceBToken = regB.json().token;

    // Cross-password login fails; matching tenant password succeeds with isolated displayName
    const wrongOnA = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { host: 'acme.tboat.cloud' },
      payload: { email: 'alice@example.com', password: 'beta-password-222' },
    });
    assert.equal(wrongOnA.statusCode, 401);

    const okOnA = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { host: 'acme.tboat.cloud' },
      payload: { email: 'alice@example.com', password: 'acme-password-111' },
    });
    assert.equal(okOnA.statusCode, 200);
    assert.equal(okOnA.json().user.displayName, 'Alice Acme');

    const okOnB = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { host: 'beta.tboat.cloud' },
      payload: { email: 'alice@example.com', password: 'beta-password-222' },
    });
    assert.equal(okOnB.statusCode, 200);
    assert.equal(okOnB.json().user.displayName, 'Alice Beta');
  });

  it('3. Dynamic PublicBaseUrlResolver flows into server-info, auto-connect, node-codes, invites, and dispatched job mcpGatewayUrl', async () => {
    const infoA = ServerInfoResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/server-info',
          headers: { host: 'acme.tboat.cloud' },
        })
      ).json(),
    );
    assert.equal(infoA.canonicalUrl, 'https://acme.tboat.cloud');
    assert.equal(infoA.company?.companyCode, 'acme');
    assert.equal(infoA.endpoints.api, 'https://acme.tboat.cloud/api/v1');
    assert.equal(infoA.endpoints.admin, 'https://acme.tboat.cloud/admin/');
    assert.equal(infoA.endpoints.mcp, 'https://acme.tboat.cloud/mcp');

    const infoB = ServerInfoResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/server-info',
          headers: { host: 'beta.tboat.cloud' },
        })
      ).json(),
    );
    assert.equal(infoB.canonicalUrl, 'https://beta.tboat.cloud');
    assert.equal(infoB.company?.companyCode, 'beta');
    assert.equal(infoB.endpoints.mcp, 'https://beta.tboat.cloud/mcp');

    // Auto-connect node for Alice in Acme
    const autoConn = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamAId}/nodes/auto-connect`,
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${aliceAToken}`,
      },
      payload: {
        machineId: 'alice-acme-mac',
        name: 'Alice Acme MBP',
        installedAgents: [{ kind: 'codex', available: true, version: '0.175.0' }],
        workspaces: [{ name: 'repo', path: '/tmp/acme-repo' }],
      },
    });
    assert.equal(autoConn.statusCode, 200, autoConn.body);
    assert.equal(autoConn.json().mcpGatewayUrl, 'https://acme.tboat.cloud/mcp');
    aliceANodeId = autoConn.json().node.id;
    aliceANodeToken = autoConn.json().nodeToken;

    // Node registration code CLI command uses tenant publicBaseUrl
    const codeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamAId}/node-codes`,
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${ownerAToken}`,
      },
      payload: { kind: 'personal', label: 'Dev Laptop' },
    });
    assert.equal(codeRes.statusCode, 201);
    assert.ok(
      String(codeRes.json().cliCommand).includes('--server https://acme.tboat.cloud'),
    );

    // Invite URL uses tenant publicBaseUrl
    const invRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamAId}/invites`,
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${ownerAToken}`,
      },
      payload: { role: 'member', maxUses: 1 },
    });
    assert.equal(invRes.statusCode, 201);
    assert.ok(
      String(invRes.json().inviteUrl).startsWith(
        'https://acme.tboat.cloud/admin/#/join?invite=',
      ),
    );

    // Dispatched session message job payload uses tenant publicBaseUrl
    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${aliceAToken}`,
      },
      payload: {
        teamId: teamAId,
        title: 'Acme Dynamic URL Chat',
        activeNodeId: aliceANodeId,
        activeAgentKind: 'codex',
      },
    });
    assert.equal(sessRes.statusCode, 201, sessRes.body);
    const sessionId = sessRes.json().session.id as string;

    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sessionId}/messages`,
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${aliceAToken}`,
      },
      payload: { content: 'Hello dynamic MCP URL!' },
    });
    assert.equal(msgRes.statusCode, 201, msgRes.body);

    const [jobRow] = await ctx.db
      .select({ payload: dbSchema.nodeDispatchJobs.payload })
      .from(dbSchema.nodeDispatchJobs)
      .where(eq(dbSchema.nodeDispatchJobs.sessionId, sessionId))
      .limit(1);
    assert.equal(
      (jobRow?.payload as { mcpGatewayUrl?: string })?.mcpGatewayUrl,
      'https://acme.tboat.cloud/mcp',
    );
  });

  it('4. Hard tenant pinning blocks cross-tenant attacks across ALL 6 auth paths & custom OriginPolicy', async () => {
    // Path 1: User session token from Acme rejected on Beta -> 401 unauthorized
    const crossMe = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        host: 'beta.tboat.cloud',
        authorization: `Bearer ${aliceAToken}`,
      },
    });
    assert.equal(crossMe.statusCode, 401);

    // Path 2: x-team-id header mismatch -> 403 tenant_mismatch
    const crossHeader = await app.inject({
      method: 'GET',
      url: '/api/v1/nodes',
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${ownerAToken}`,
        'x-team-id': teamBId,
      },
    });
    assert.equal(crossHeader.statusCode, 403);
    assert.equal(crossHeader.json().error, 'tenant_mismatch');

    // Path 2b: :teamId URL param mismatch -> 403 tenant_mismatch
    const crossParam = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamBId}/members`,
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${ownerAToken}`,
      },
    });
    assert.equal(crossParam.statusCode, 403);
    assert.equal(crossParam.json().error, 'tenant_mismatch');

    // Path 3: POST /api/v1/auth/active-team switching to foreign team -> 403 tenant_mismatch
    const crossActive = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/active-team',
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${ownerAToken}`,
      },
      payload: { teamId: teamBId },
    });
    assert.equal(crossActive.statusCode, 403);
    assert.equal(crossActive.json().error, 'tenant_mismatch');

    // Creating a second team inside a pinned tenant workspace -> 403 tenant_mismatch
    const createTeamPinned = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${ownerAToken}`,
      },
      payload: { name: 'Shadow Co' },
    });
    assert.equal(createTeamPinned.statusCode, 403);
    assert.equal(createTeamPinned.json().error, 'tenant_mismatch');

    // Path 4: Acme node token hitting Beta host -> 403 tenant_mismatch
    const crossNode = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/heartbeat',
      headers: {
        host: 'beta.tboat.cloud',
        authorization: `Bearer ${aliceANodeToken}`,
      },
      payload: { status: 'online' },
    });
    assert.equal(crossNode.statusCode, 403);
    assert.equal(crossNode.json().error, 'tenant_mismatch');

    // Path 5: Acme scoped MCP token hitting Beta host -> 403 tenant_mismatch
    const scopedA = createScopedMcpToken(STRONG_SECRET, {
      teamId: teamAId,
      userId: aliceAUserId,
      nodeId: aliceANodeId,
      nodeKind: 'personal',
      sessionId: null,
      privateKnowledgeAllowed: true,
    });
    const crossMcp = await app.inject({
      method: 'POST',
      url: '/mcp/memory',
      headers: {
        host: 'beta.tboat.cloud',
        authorization: `Bearer ${scopedA}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    assert.equal(crossMcp.statusCode, 403);
    assert.equal(crossMcp.json().error, 'tenant_mismatch');

    // Path 6: WS with Acme token connecting to Beta host -> closes 4401; Acme token requesting teamBId -> closes 4403
    const crossWsHost = new WebSocket(
      `${wsBaseUrl}/api/v1/ws/notifications?token=${encodeURIComponent(aliceAToken)}`,
      { headers: { host: 'beta.tboat.cloud' } },
    );
    const crossWsHostCode = await new Promise<number>((resolve, reject) => {
      crossWsHost.once('close', (code) => resolve(code));
      crossWsHost.once('error', reject);
    });
    assert.equal(crossWsHostCode, 4401);

    const crossWsTeam = new WebSocket(
      `${wsBaseUrl}/api/v1/ws/notifications?token=${encodeURIComponent(aliceAToken)}&teamId=${encodeURIComponent(teamBId)}`,
      { headers: { host: 'acme.tboat.cloud' } },
    );
    const crossWsTeamCode = await new Promise<number>((resolve, reject) => {
      crossWsTeam.once('close', (code) => resolve(code));
      crossWsTeam.once('error', reject);
    });
    assert.equal(crossWsTeamCode, 4403);

    // Custom OriginPolicy: Beta origin blocked on Acme cookie write, Acme origin allowed
    const badOrigin = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamAId}/departments`,
      headers: {
        host: 'acme.tboat.cloud',
        cookie: ownerACookie,
        origin: 'https://beta.tboat.cloud',
      },
      payload: { name: 'Cross Origin Dept' },
    });
    assert.equal(badOrigin.statusCode, 403);
    assert.equal(badOrigin.json().error, 'invalid_origin');

    const goodOrigin = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamAId}/departments`,
      headers: {
        host: 'acme.tboat.cloud',
        cookie: ownerACookie,
        origin: 'https://acme.tboat.cloud',
      },
      payload: { name: 'Same Origin Dept' },
    });
    assert.equal(goodOrigin.statusCode, 201, goodOrigin.body);
  });

  it('5. QuotaGuard enforces seat/node limits (402 quota_exceeded) and suspended tenant locks out all APIs/MCP/WS', async () => {
    // Acme currently has 2 active members (owner + alice) and 1 node (aliceANodeId)
    seatLimits.set(teamAId, 2);
    nodeLimits.set(teamAId, 1);

    const overSeat = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      headers: { host: 'acme.tboat.cloud' },
      payload: {
        email: 'third@acme.com',
        password: 'password123',
        displayName: 'Third Seat',
      },
    });
    assert.equal(overSeat.statusCode, 402);
    assert.equal(overSeat.json().error, 'quota_exceeded');
    assert.equal(overSeat.json().details?.resource, 'seats');

    const overNode = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamAId}/nodes/auto-connect`,
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${ownerAToken}`,
      },
      payload: {
        machineId: 'owner-second-machine',
        name: 'Owner Mac',
      },
    });
    assert.equal(overNode.statusCode, 402);
    assert.equal(overNode.json().error, 'quota_exceeded');
    assert.equal(overNode.json().details?.resource, 'nodes');

    seatLimits.delete(teamAId);
    nodeLimits.delete(teamAId);

    // Suspend Acme -> ALL APIs (including /api/v1/server-info), MCP, and WS reject with 403 tenant_suspended
    await ctx.db
      .update(dbSchema.teams)
      .set({ status: 'suspended' })
      .where(eq(dbSchema.teams.id, teamAId));

    try {
      const infoSusp = await app.inject({
        method: 'GET',
        url: '/api/v1/server-info',
        headers: { host: 'acme.tboat.cloud' },
      });
      assert.equal(infoSusp.statusCode, 403);
      assert.equal(infoSusp.json().error, 'tenant_suspended');
      assert.equal(infoSusp.json().companyName, undefined);

      const meSusp = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: {
          host: 'acme.tboat.cloud',
          authorization: `Bearer ${ownerAToken}`,
        },
      });
      assert.equal(meSusp.statusCode, 403);
      assert.equal(meSusp.json().error, 'tenant_suspended');

      const hbSusp = await app.inject({
        method: 'POST',
        url: '/api/v1/connector/heartbeat',
        headers: {
          host: 'acme.tboat.cloud',
          authorization: `Bearer ${aliceANodeToken}`,
        },
        payload: { status: 'online' },
      });
      assert.equal(hbSusp.statusCode, 403);
      assert.equal(hbSusp.json().error, 'tenant_suspended');

      const wsSusp = new WebSocket(
        `${wsBaseUrl}/api/v1/ws/notifications?token=${encodeURIComponent(ownerAToken)}`,
        { headers: { host: 'acme.tboat.cloud' } },
      );
      const wsSuspCode = await new Promise<number>((resolve, reject) => {
        wsSusp.once('close', (code) => resolve(code));
        wsSusp.once('error', reject);
      });
      assert.equal(wsSuspCode, 4403);

      // Beta stays unaffected while Acme is suspended
      const betaStillOk = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: {
          host: 'beta.tboat.cloud',
          authorization: `Bearer ${aliceBToken}`,
        },
      });
      assert.equal(betaStillOk.statusCode, 200);
    } finally {
      // Resume Acme
      await ctx.db
        .update(dbSchema.teams)
        .set({ status: 'active' })
        .where(eq(dbSchema.teams.id, teamAId));
    }

    const meResumed = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${ownerAToken}`,
      },
    });
    assert.equal(meResumed.statusCode, 200);
  });

  it('6. All 8 child tables populate team_id & PostgreSQL RLS strictly isolates tenant rows under non-superuser role', async () => {
    // Verify child rows created by bootstrap + session/message flows all carry non-null team_id
    for (const tbl of [
      'session_members',
      'session_membership_intervals',
      'messages',
      'skill_versions',
    ]) {
      const [stats] = await ctx.sql<{ total: number; missing: number }[]>`
        SELECT count(*)::int AS total, count(*) FILTER (WHERE team_id IS NULL)::int AS missing
        FROM ${ctx.sql(tbl)}
      `;
      assert.ok((stats?.total ?? 0) > 0, `Expected rows in ${tbl}`);
      assert.equal(stats?.missing, 0, `${tbl} must have 0 rows with NULL team_id`);
    }

    // Also create a memory (populates memory_evidence) and verify team_id is populated
    const memRes = await app.inject({
      method: 'POST',
      url: '/api/v1/memories',
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${ownerAToken}`,
      },
      payload: {
        teamId: teamAId,
        scope: 'company',
        category: 'architecture',
        title: 'Acme RLS Convention',
        content: 'All multi-tenant tables enforce PostgreSQL RLS isolation.',
        tags: ['rls'],
      },
    });
    assert.equal(memRes.statusCode, 201, memRes.body);
    const [evStats] = await ctx.sql<{ total: number; missing: number }[]>`
      SELECT count(*)::int AS total, count(*) FILTER (WHERE team_id IS NULL)::int AS missing
      FROM memory_evidence
    `;
    assert.ok((evStats?.total ?? 0) > 0);
    assert.equal(evStats?.missing, 0);

    // Provision non-superuser runtime role & apply fail-closed PostgreSQL RLS policies across all 35 tables
    const rlsRole = 'tboat_app';
    await ensureRlsRuntimeRole(ctx.sql, rlsRole);
    await ensureTenantRlsPolicies(ctx.sql);

    // 0. Fail-closed check: under tboat_app with unset or empty app.current_team_id, ZERO rows are visible!
    const failClosedCounts = await ctx.sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL ROLE ${rlsRole}`);
      const [t0] = await tx<{ c: number }[]>`SELECT count(*)::int AS c FROM teams`;
      const [s0] = await tx<{ c: number }[]>`SELECT count(*)::int AS c FROM sessions`;
      const [u0] = await tx<{ c: number }[]>`SELECT count(*)::int AS c FROM users`;
      await tx.unsafe(`SELECT set_config('app.current_team_id', '', true)`);
      const [tEmpty] = await tx<{ c: number }[]>`SELECT count(*)::int AS c FROM teams`;
      return {
        teamsUnset: t0?.c ?? -1,
        sessionsUnset: s0?.c ?? -1,
        usersUnset: u0?.c ?? -1,
        teamsEmpty: tEmpty?.c ?? -1,
      };
    });
    assert.deepEqual(failClosedCounts, {
      teamsUnset: 0,
      sessionsUnset: 0,
      usersUnset: 0,
      teamsEmpty: 0,
    });

    // 1. Scoped to Acme: unfiltered SELECT sees ONLY Acme rows (zero Beta rows!)
    const acmeView = await withTenantRlsContext(
      ctx.sql,
      teamAId,
      async (tx) => {
        const sessRows = await tx<{ team_id: string }[]>`SELECT team_id FROM sessions`;
        const msgRows = await tx<{ team_id: string }[]>`SELECT team_id FROM messages`;
        const userRows = await tx<{ tenant_team_id: string }[]>`SELECT tenant_team_id FROM users`;
        return { sessRows, msgRows, userRows };
      },
      { role: rlsRole },
    );
    assert.ok(acmeView.sessRows.length > 0);
    assert.ok(acmeView.sessRows.every((r) => r.team_id === teamAId));
    assert.ok(acmeView.msgRows.length > 0);
    assert.ok(acmeView.msgRows.every((r) => r.team_id === teamAId));
    assert.ok(acmeView.userRows.length > 0);
    assert.ok(acmeView.userRows.every((r) => r.tenant_team_id === teamAId));

    // 2. Scoped to Beta via Drizzle createRlsTenantDbRunner: sees ONLY Beta rows
    const rlsRunner = createRlsTenantDbRunner(ctx.db, { role: rlsRole });
    const betaTeams = await rlsRunner.runInTenantTx(teamBId, async (tx) => {
      return tx.select({ id: dbSchema.teams.id }).from(dbSchema.teams);
    });
    assert.deepEqual(
      betaTeams.map((t) => t.id),
      [teamBId],
    );

    // 3. Cross-tenant INSERT inside Acme RLS tx MUST be rejected by PG WITH CHECK policy
    await assert.rejects(
      () =>
        withTenantRlsContext(
          ctx.sql,
          teamAId,
          async (tx) => {
            await tx`
              INSERT INTO departments (id, team_id, name, slug)
              VALUES (${newId()}, ${teamBId}, 'Evil Cross Dept', 'evil-cross-dept')
            `;
          },
          { role: rlsRole },
        ),
      /row-level security policy/i,
    );

    // 4. Without app.current_team_id (OSS / control-plane): sees both teams cleanly
    const allTeamsCount = await ctx.db
      .select({ count: sql<number>`count(*)::int` })
      .from(dbSchema.teams);
    assert.equal(allTeamsCount[0]?.count, 2);
  });

  it('7. Redis-backed sessionPresence synchronizes online users across multiple SessionEventBus replicas', async () => {
    const bus1 = new SessionEventBus(REDIS_URL);
    const bus2 = new SessionEventBus(REDIS_URL);
    await Promise.all([bus1.init(), bus2.init()]);
    assert.equal(bus1.mode, 'redis');
    assert.equal(bus2.mode, 'redis');

    const sessId = `presence-test-${newId()}`;
    try {
      const p1 = await bus1.trackPresenceJoin(sessId, 'user-replica-1');
      assert.deepEqual(p1, ['user-replica-1']);

      const p2 = await bus2.trackPresenceJoin(sessId, 'user-replica-2');
      assert.deepEqual(p2.sort(), ['user-replica-1', 'user-replica-2']);

      const p3 = await bus1.trackPresenceLeave(sessId, 'user-replica-1');
      assert.deepEqual(p3, ['user-replica-2']);
    } finally {
      await bus1.close();
      await bus2.close();
    }
  });

  it('8. Wave A: Live HTTP + MCP + SSE execute under real fail-closed tboat_app RLS, tenantExemptPrefixes, unknown-host /admin 404, and Cookie Tossing block', async () => {
    const tmpAdminDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tboat-p2-admin-'));
    fs.writeFileSync(
      path.join(tmpAdminDir, 'index.html'),
      '<!doctype html><html><body>Cloud Tenant Admin</body></html>',
    );
    const dbUrl = deriveTestDbUrl(BASE_DB_URL, TEST_DB);
    const rlsBuilt = await buildServer({
      config: {
        nodeEnv: 'test',
        deploymentMode: 'multi_tenant',
        databaseUrl: dbUrl,
        redisUrl: null,
        publicServerUrl: 'https://tboat.cloud',
        cookieSecret: STRONG_SECRET,
      },
      adminDistDir: tmpAdminDir,
      tenantExemptPrefixes: ['/control-plane', '/api/v1/control-plane'],
      extensions: {
        tenantResolver: hostTenantResolver,
        quotaGuard: testQuotaGuard,
        publicBaseUrlResolver: testPublicUrlResolver,
        cookieScopeResolver: testCookieScopeResolver,
        originPolicy: testOriginPolicy,
      },
      createTenantDbRunner: (rawDb) =>
        createRlsTenantDbRunner(rawDb, { role: 'tboat_app' }),
      extraRoutes: (instance, serverCtx) => {
        instance.get('/control-plane/ping', async () => ({ ok: true }));
        instance.get('/api/v1/wavec-rls-probe', async (_req, reply) => {
          const [row] = await serverCtx.sql<{
            role_name: string;
            tid: string | null;
            team_count: number;
          }[]>`
            SELECT
              current_user::text AS role_name,
              current_setting('app.current_team_id', true) AS tid,
              (SELECT count(*)::int FROM teams) AS team_count
          `;
          reply.header('x-rls-role', row?.role_name ?? '');
          reply.header('x-rls-team-id', row?.tid ?? '');
          reply.header('x-rls-team-count', String(row?.team_count ?? -1));
          return reply.send({ ok: true });
        });
      },
      ensureDbSchema: false,
      logger: false,
    });
    const rlsAddr = await rlsBuilt.app.listen({ host: '127.0.0.1', port: 0 });
    const rlsWsBaseUrl = rlsAddr.replace(/^http:/, 'ws:');

    try {
      // 8a. Live HTTP routes run under SET LOCAL ROLE tboat_app + app.current_team_id
      const infoOk = await rlsBuilt.app.inject({
        method: 'GET',
        url: '/api/v1/server-info',
        headers: { host: 'acme.tboat.cloud' },
      });
      assert.equal(infoOk.statusCode, 200, infoOk.body);
      assert.equal(infoOk.json().company.id, teamAId);

      const meOk = await rlsBuilt.app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: {
          host: 'acme.tboat.cloud',
          authorization: `Bearer ${ownerAToken}`,
        },
      });
      assert.equal(meOk.statusCode, 200, meOk.body);
      assert.equal(meOk.json().user.id, ownerAUserId);

      // Write -> immediate read proves PG tx COMMITs before HTTP 201 is flushed
      const sessCreate = await rlsBuilt.app.inject({
        method: 'POST',
        url: '/api/v1/sessions',
        headers: {
          host: 'acme.tboat.cloud',
          authorization: `Bearer ${ownerAToken}`,
        },
        payload: {
          teamId: teamAId,
          title: 'RLS Live Session',
          mode: 'direct',
          agentKind: 'codex',
          executionMode: 'interactive',
        },
      });
      assert.equal(sessCreate.statusCode, 201, sessCreate.body);
      const rlsSessionId = sessCreate.json().session.id as string;

      const sessRead = await rlsBuilt.app.inject({
        method: 'GET',
        url: `/api/v1/sessions/${rlsSessionId}`,
        headers: {
          host: 'acme.tboat.cloud',
          authorization: `Bearer ${ownerAToken}`,
        },
      });
      assert.equal(sessRead.statusCode, 200, sessRead.body);
      assert.equal(sessRead.json().session.id, rlsSessionId);

      // 8b. Live MCP route executes under tboat_app RLS
      const mcpOk = await rlsBuilt.app.inject({
        method: 'POST',
        url: '/mcp/board',
        headers: {
          host: 'acme.tboat.cloud',
          authorization: `Bearer ${ownerAToken}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      });
      assert.equal(mcpOk.statusCode, 200, mcpOk.body);
      assert.ok(Array.isArray(mcpOk.json().result?.tools));

      // 8c. Live SSE stream authenticates under tboat_app RLS and emits heartbeat
      const sawSseHeartbeat = await new Promise<boolean>((resolve, reject) => {
        const req = http.get(
          `${rlsAddr}/api/v1/sessions/${rlsSessionId}/stream`,
          {
            headers: {
              host: 'acme.tboat.cloud',
              authorization: `Bearer ${ownerAToken}`,
            },
          },
          (res) => {
            assert.equal(res.statusCode, 200);
            res.on('data', (chunk: Buffer) => {
              if (chunk.toString('utf8').includes('heartbeat')) {
                req.destroy();
                resolve(true);
              }
            });
            res.on('error', () => {
              // Expected on req.destroy()
            });
          },
        );
        req.on('error', () => {
          // Expected on req.destroy()
        });
        setTimeout(() => {
          req.destroy();
          reject(new Error('RLS SSE stream timed out waiting for heartbeat'));
        }, 3000);
      });
      assert.equal(sawSseHeartbeat, true);

      // 8d. Unknown host /admin/ -> 404 tenant_not_found; valid host /admin/ -> 200; exempt prefix -> 200 + no-store
      const unknownAdmin = await rlsBuilt.app.inject({
        method: 'GET',
        url: '/admin/',
        headers: { host: 'ghost.tboat.cloud' },
      });
      assert.equal(unknownAdmin.statusCode, 404);
      assert.equal(unknownAdmin.json().error, 'tenant_not_found');

      const validAdmin = await rlsBuilt.app.inject({
        method: 'GET',
        url: '/admin/',
        headers: { host: 'acme.tboat.cloud' },
      });
      assert.equal(validAdmin.statusCode, 200);
      assert.ok(validAdmin.body.includes('Cloud Tenant Admin'));

      const exemptPing = await rlsBuilt.app.inject({
        method: 'GET',
        url: '/control-plane/ping',
        headers: { host: 'console.tboat.cloud' },
      });
      assert.equal(exemptPing.statusCode, 200);
      assert.equal(exemptPing.json().ok, true);
      assert.equal(exemptPing.headers['cache-control'], 'no-store');

      // 8e. Cookie Tossing Defense: sending global `tboat_session=<valid>` when tenant requires `tboat_acme` MUST fail (401 / WS 4401)
      const tossedHttp = await rlsBuilt.app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: {
          host: 'acme.tboat.cloud',
          cookie: `tboat_session=${ownerAToken}`,
        },
      });
      assert.equal(tossedHttp.statusCode, 401);

      const tossedWs = new WebSocket(`${rlsWsBaseUrl}/api/v1/ws/notifications`, {
        headers: {
          host: 'acme.tboat.cloud',
          cookie: `tboat_session=${ownerAToken}`,
        },
      });
      const tossedWsCode = await new Promise<number>((resolve, reject) => {
        tossedWs.once('close', (code) => resolve(code));
        tossedWs.once('error', reject);
      });
      assert.equal(tossedWsCode, 4401);

      // Valid tenant-scoped cookie `tboat_acme` succeeds cleanly
      const scopedCookieHttp = await rlsBuilt.app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: {
          host: 'acme.tboat.cloud',
          cookie: ownerACookie,
        },
      });
      assert.equal(scopedCookieHttp.statusCode, 200);

      // 8f. Wave C security regressions:
      // (1) Auto-exposed HEAD /api/v1/* MUST execute inside fail-closed tboat_app PG RLS
      const headProbe = await rlsBuilt.app.inject({
        method: 'HEAD',
        url: '/api/v1/wavec-rls-probe',
        headers: { host: 'acme.tboat.cloud' },
      });
      assert.equal(headProbe.statusCode, 200);
      assert.equal(headProbe.headers['x-rls-role'], 'tboat_app');
      assert.equal(headProbe.headers['x-rls-team-id'], teamAId);
      assert.equal(headProbe.headers['x-rls-team-count'], '1');

      const headSession = await rlsBuilt.app.inject({
        method: 'HEAD',
        url: `/api/v1/sessions/${rlsSessionId}`,
        headers: {
          host: 'acme.tboat.cloud',
          authorization: `Bearer ${ownerAToken}`,
        },
      });
      assert.equal(headSession.statusCode, 200);

      // (2) Spoofed `Upgrade: websocket` header on non-WS routes MUST NOT bypass 404/403/RLS
      const spoofedRegister = await rlsBuilt.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        headers: {
          host: 'console.tboat.cloud',
          upgrade: 'websocket',
          connection: 'Upgrade',
        },
        payload: {
          email: 'rogue@evil.test',
          password: 'password123',
          displayName: 'Rogue User',
        },
      });
      assert.equal(spoofedRegister.statusCode, 404);
      assert.equal(spoofedRegister.json().error, 'tenant_not_found');

      const spoofedTeams = await rlsBuilt.app.inject({
        method: 'POST',
        url: '/api/v1/teams',
        headers: {
          host: 'console.tboat.cloud',
          authorization: `Bearer ${ownerAToken}`,
          upgrade: 'websocket',
        },
        payload: { name: 'Rogue Cloud Team' },
      });
      assert.equal(spoofedTeams.statusCode, 404);
      assert.equal(spoofedTeams.json().error, 'tenant_not_found');

      // Suspended tenant MUST reject `GET /api/v1/server-info` even with `Upgrade: websocket`
      await ctx.db
        .update(dbSchema.teams)
        .set({ status: 'suspended' })
        .where(eq(dbSchema.teams.id, teamAId));
      try {
        const spoofedSuspInfo = await rlsBuilt.app.inject({
          method: 'GET',
          url: '/api/v1/server-info',
          headers: {
            host: 'acme.tboat.cloud',
            upgrade: 'websocket',
            connection: 'Upgrade',
          },
        });
        assert.equal(spoofedSuspInfo.statusCode, 403);
        assert.equal(spoofedSuspInfo.json().error, 'tenant_suspended');
        assert.equal(spoofedSuspInfo.json().companyName, undefined);
      } finally {
        await ctx.db
          .update(dbSchema.teams)
          .set({ status: 'active' })
          .where(eq(dbSchema.teams.id, teamAId));
      }
    } finally {
      await rlsBuilt.app.close();
      fs.rmSync(tmpAdminDir, { recursive: true, force: true });
    }
  });

  it('9. Wave A: Cross-tenant MCP get_requirement_context IDOR, connector job event forgery & cross-tenant PATCH /sessions/:id blocked', async () => {
    // Setup: Requirement A + Session A in Acme, Requirement B + Session B (with secret message) in Beta
    const reqARes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamAId}/requirements`,
      headers: { host: 'acme.tboat.cloud', authorization: `Bearer ${ownerAToken}` },
      payload: { title: 'Acme Req For IDOR Test', priority: 'high' },
    });
    assert.equal(reqARes.statusCode, 201, reqARes.body);
    const reqAId = reqARes.json().requirement.id as string;

    const reqBRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamBId}/requirements`,
      headers: { host: 'beta.tboat.cloud', authorization: `Bearer ${ownerBToken}` },
      payload: { title: 'Beta Secret Req', priority: 'high' },
    });
    assert.equal(reqBRes.statusCode, 201, reqBRes.body);
    const reqBId = reqBRes.json().requirement.id as string;

    const sessARes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { host: 'acme.tboat.cloud', authorization: `Bearer ${ownerAToken}` },
      payload: {
        teamId: teamAId,
        title: 'Acme Session',
        mode: 'direct',
        agentKind: 'codex',
        executionMode: 'interactive',
      },
    });
    assert.equal(sessARes.statusCode, 201, sessARes.body);
    const sessAId = sessARes.json().session.id as string;

    const sessBRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { host: 'beta.tboat.cloud', authorization: `Bearer ${ownerBToken}` },
      payload: {
        teamId: teamBId,
        title: 'Beta Secret Session',
        mode: 'direct',
        agentKind: 'codex',
        executionMode: 'interactive',
      },
    });
    assert.equal(sessBRes.statusCode, 201, sessBRes.body);
    const sessBId = sessBRes.json().session.id as string;

    await ctx.db.insert(dbSchema.messages).values({
      id: newId(),
      teamId: teamBId,
      sessionId: sessBId,
      seq: 1,
      authorType: 'human',
      authorUserId: ownerBUserId,
      authorDisplayName: 'Beta Boss',
      messageKind: 'chat',
      content: 'BETA_TOP_SECRET_MESSAGE_999',
    });

    // 9a. MCP get_requirement_context IDOR: Tenant A passes Tenant B's sessionId -> BLOCKED!
    const idorMcp = await app.inject({
      method: 'POST',
      url: '/mcp/board',
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${ownerAToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_requirement_context',
          arguments: { requirementId: reqAId, sessionId: sessBId },
        },
      },
    });
    assert.equal(idorMcp.statusCode, 200, idorMcp.body);
    assert.equal(idorMcp.body.includes('BETA_TOP_SECRET_MESSAGE_999'), false);
    assert.equal(idorMcp.json().result?.isError, true);
    const idorPayload = JSON.parse(idorMcp.json().result?.content?.[0]?.text ?? '{}');
    assert.equal(idorPayload.error, 'session_forbidden');

    // 9b. PATCH /sessions/:id rejects cross-tenant requirementId & projectId
    const patchForeignReq = await app.inject({
      method: 'PATCH',
      url: `/api/v1/sessions/${sessAId}`,
      headers: { host: 'acme.tboat.cloud', authorization: `Bearer ${ownerAToken}` },
      payload: { requirementId: reqBId },
    });
    assert.equal(patchForeignReq.statusCode, 404);
    assert.equal(patchForeignReq.json().error, 'requirement_not_found');

    // 9c. Connector job event forgery: Acme node forging Beta's runId/sessionId MUST fail 403!
    const betaNodeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamBId}/nodes/auto-connect`,
      headers: { host: 'beta.tboat.cloud', authorization: `Bearer ${ownerBToken}` },
      payload: { machineId: 'beta-owner-mac-wavea', name: 'Beta Owner Mac' },
    });
    assert.equal(betaNodeRes.statusCode, 200, betaNodeRes.body);
    const betaNodeId = betaNodeRes.json().node.id as string;

    const runAId = newId();
    const runBId = newId();
    const jobAId = newId();
    const leaseToken = 'lease-wavea-test-token';
    await ctx.db.insert(dbSchema.runs).values([
      {
        id: runAId,
        teamId: teamAId,
        sessionId: sessAId,
        nodeId: aliceANodeId,
        agentKind: 'codex',
        triggeredByUserId: ownerAUserId,
        status: 'running',
      },
      {
        id: runBId,
        teamId: teamBId,
        sessionId: sessBId,
        nodeId: betaNodeId,
        agentKind: 'codex',
        triggeredByUserId: ownerBUserId,
        status: 'running',
        finalText: 'ORIGINAL_BETA_TEXT',
      },
    ]);
    await ctx.db.insert(dbSchema.nodeDispatchJobs).values({
      id: jobAId,
      teamId: teamAId,
      nodeId: aliceANodeId,
      sessionId: sessAId,
      runId: runAId,
      type: 'agent_turn',
      status: 'leased',
      payload: {},
      leaseToken,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });

    const forgedEvent = await app.inject({
      method: 'POST',
      url: `/api/v1/connector/jobs/${jobAId}/events`,
      headers: {
        host: 'acme.tboat.cloud',
        authorization: `Bearer ${aliceANodeToken}`,
      },
      payload: {
        leaseToken,
        events: [
          {
            type: 'turn_completed',
            runId: runBId,
            sessionId: sessBId,
            timestamp: new Date().toISOString(),
            finalText: 'PWNED_BY_ACME',
          },
        ],
      },
    });
    assert.equal(forgedEvent.statusCode, 403, forgedEvent.body);
    assert.equal(forgedEvent.json().error, 'forbidden');

    const [betaRunAfter] = await ctx.db
      .select({ finalText: dbSchema.runs.finalText })
      .from(dbSchema.runs)
      .where(eq(dbSchema.runs.id, runBId));
    assert.equal(betaRunAfter?.finalText, 'ORIGINAL_BETA_TEXT');
  });
});
