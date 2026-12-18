import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import postgres from 'postgres';
import WebSocket from 'ws';
import type { FastifyInstance } from 'fastify';
import {
  CURRENT_PROTOCOL_VERSION,
  RESERVED_COMPANY_CODES,
  RegisterRequestSchema,
  ServerInfoResponseSchema,
  buildServerEndpoint,
  compareSemver,
  isValidCompanyCode,
  normalizeServerBaseUrl,
  validateCompanyCode,
} from '@tboat/protocol';
import { eq } from 'drizzle-orm';
import { buildServer } from '../src/app.js';
import { ensureSchema } from '../src/db/index.js';
import {
  runs,
  serverState,
  sessions,
  teamInvites,
  teamMembers,
  teams,
  users,
} from '../src/db/schema.js';
import { createScopedMcpToken } from '../src/lib/auth.js';
import { hashPassword, newId } from '../src/lib/crypto.js';
import { resetSetupToken } from '../src/services/server-setup.js';
import type { ServerContext } from '../src/lib/context.js';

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

describe('Phase 1A: Protocol URL Normalization, Company Code & Schema Validation', () => {
  it('1. normalizeServerBaseUrl handles schemeless domains, local hosts, suffix stripping, path prefixes, and lowercase storageKey', () => {
    const prod = normalizeServerBaseUrl('TBoat.Acme.com/admin/#/settings?foo=1');
    assert.equal(prod.baseUrl, 'https://tboat.acme.com');
    assert.equal(prod.origin, 'https://tboat.acme.com');
    assert.equal(prod.basePath, '');
    assert.equal(prod.storageKey, 'https://tboat.acme.com');

    const local = normalizeServerBaseUrl('localhost:3100/mcp/memory/');
    assert.equal(local.baseUrl, 'http://localhost:3100');
    assert.equal(local.basePath, '');

    const localIp = normalizeServerBaseUrl('127.0.0.1:3100/api/v1/health');
    assert.equal(localIp.baseUrl, 'http://127.0.0.1:3100');

    const dotLocal = normalizeServerBaseUrl('mac-mini.local:3100/admin');
    assert.equal(dotLocal.baseUrl, 'http://mac-mini.local:3100');

    // Wave A: RFC1918 private LAN IPv4 with explicit non-443 port defaults to http://
    assert.equal(
      normalizeServerBaseUrl('192.168.1.10:3100/admin').baseUrl,
      'http://192.168.1.10:3100',
    );
    assert.equal(
      normalizeServerBaseUrl('10.0.0.5:8080').baseUrl,
      'http://10.0.0.5:8080',
    );
    assert.equal(
      normalizeServerBaseUrl('172.16.0.1:3100').baseUrl,
      'http://172.16.0.1:3100',
    );
    // Private IPv4 on 443 or bare host without port stays https://; public IPv4 stays https://
    assert.equal(
      normalizeServerBaseUrl('192.168.1.10:443').baseUrl,
      'https://192.168.1.10',
    );
    assert.equal(
      normalizeServerBaseUrl('192.168.1.10').baseUrl,
      'https://192.168.1.10',
    );
    assert.equal(
      normalizeServerBaseUrl('203.0.113.5:3100').baseUrl,
      'https://203.0.113.5:3100',
    );

    const pathPrefixedUpper = normalizeServerBaseUrl('https://App.TBoat.app/ACME/admin/#/org?tab=1');
    const pathPrefixedLower = normalizeServerBaseUrl('app.tboat.app/acme/mcp/');
    assert.equal(pathPrefixedUpper.baseUrl, 'https://app.tboat.app/ACME');
    assert.equal(pathPrefixedUpper.basePath, '/ACME');
    assert.equal(pathPrefixedLower.baseUrl, 'https://app.tboat.app/acme');
    assert.equal(pathPrefixedUpper.storageKey, pathPrefixedLower.storageKey);

    assert.equal(
      buildServerEndpoint('https://app.tboat.app/acme/', '/api/v1'),
      'https://app.tboat.app/acme/api/v1',
    );
    assert.throws(() => normalizeServerBaseUrl('   '));
    assert.throws(() => normalizeServerBaseUrl('ftp://tboat.acme.com'));
  });

  it('2. validateCompanyCode / isValidCompanyCode enforces format, punycode guard, and reserved words', () => {
    assert.equal(isValidCompanyCode('acme'), true);
    assert.equal(isValidCompanyCode('acme-team-01'), true);
    assert.deepEqual(validateCompanyCode('ab'), { valid: false, reason: 'invalid_format' });
    assert.deepEqual(validateCompanyCode('xn--puny'), { valid: false, reason: 'invalid_format' });
    assert.deepEqual(validateCompanyCode('-bad'), { valid: false, reason: 'invalid_format' });
    assert.deepEqual(validateCompanyCode('bad_code'), { valid: false, reason: 'invalid_format' });
    for (const reserved of ['www', 'api', 'admin', 'mcp', 'console', 'well-known']) {
      assert.ok(RESERVED_COMPANY_CODES.has(reserved));
      assert.deepEqual(validateCompanyCode(reserved), {
        valid: false,
        reason: 'reserved',
      });
    }
    assert.equal(compareSemver('0.1.0', '0.2.0'), -1);
    assert.equal(compareSemver('0.2.0', '0.2.0'), 0);
    assert.equal(compareSemver('1.0.0', '0.9.9'), 1);
  });

  it('3. RegisterRequestSchema rejects whitespace-only and 1-char displayName', () => {
    const ws = RegisterRequestSchema.safeParse({
      email: 'a@acme.com',
      password: 'password123',
      displayName: '     ',
    });
    assert.equal(ws.success, false);

    const tooShort = RegisterRequestSchema.safeParse({
      email: 'a@acme.com',
      password: 'password123',
      displayName: ' X ',
    });
    assert.equal(tooShort.success, false);

    const ok = RegisterRequestSchema.safeParse({
      email: '  Alice@Acme.com ',
      password: 'password123',
      displayName: '  张三  ',
      joinNote: '  研发部 - 工号1024  ',
    });
    assert.equal(ok.success, true);
    if (ok.success) {
      assert.equal(ok.data.displayName, '张三');
      assert.equal(ok.data.joinNote, '研发部 - 工号1024');
    }
  });
});

describe('Phase 1A: Startup Hardening, Setup Bootstrap, Admission Gate, Revocation & CSRF', () => {
  const TEST_DB = 'tboat_phase1_security_test';
  const STRONG_SECRET = 'phase1-super-strong-cookie-secret-at-least-32-chars!!';
  let app: FastifyInstance;
  let ctx: ServerContext;
  let wsBaseUrl = '';
  let setupToken = '';
  let ownerToken = '';
  let ownerCookie = '';
  let ownerUserId = '';
  let teamId = '';

  before(async () => {
    const dbUrl = await prepareFreshDb(TEST_DB);
    const built = await buildServer({
      config: {
        nodeEnv: 'test',
        deploymentMode: 'single_company',
        databaseUrl: dbUrl,
        redisUrl: null,
        publicServerUrl: 'http://localhost:3100',
        cookieSecret: STRONG_SECRET,
      },
      logger: false,
    });
    app = built.app;
    ctx = built.ctx;
    setupToken = built.initialSetupToken ?? '';
    assert.ok(setupToken.startsWith('tbsetup_'));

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

  it('1. Production refuses to start with default or short COOKIE_SECRET; cookieSecure derives from URL scheme', async () => {
    await assert.rejects(
      () =>
        buildServer({
          config: {
            nodeEnv: 'production',
            cookieSecret: 'tboat-dev-cookie-secret-change-me',
            databaseUrl: deriveTestDbUrl(BASE_DB_URL, TEST_DB),
            redisUrl: null,
          },
          ensureDbSchema: false,
          logger: false,
        }),
      /COOKIE_SECRET/,
    );

    await assert.rejects(
      () =>
        buildServer({
          config: {
            nodeEnv: 'production',
            cookieSecret: 'short-secret-12345',
            databaseUrl: deriveTestDbUrl(BASE_DB_URL, TEST_DB),
            redisUrl: null,
          },
          ensureDbSchema: false,
          logger: false,
        }),
      /COOKIE_SECRET/,
    );

    // Self-hosted LAN HTTP with NODE_ENV=production + strong secret should default cookieSecure=false
    const { loadConfig } = await import('../src/config.js');
    const lanCfg = loadConfig({
      nodeEnv: 'production',
      publicServerUrl: 'http://192.168.1.10:3100',
      cookieSecret: STRONG_SECRET,
    });
    assert.equal(lanCfg.cookieSecure, false);

    const httpsCfg = loadConfig({
      nodeEnv: 'production',
      publicServerUrl: 'https://tboat.acme.com',
      cookieSecret: STRONG_SECRET,
    });
    assert.equal(httpsCfg.cookieSecure, true);
  });

  it('2. Uninitialized server-info & safe first-admin bootstrap (rejects blind register, wrong/expired token, reserved code, concurrent race)', async () => {
    // 2a. GET /api/v1/server-info before setup
    const info1 = await app.inject({ method: 'GET', url: '/api/v1/server-info' });
    assert.equal(info1.statusCode, 200);
    assert.equal(
      info1.headers['x-tboat-protocol-version'],
      String(CURRENT_PROTOCOL_VERSION),
    );
    const parsedInfo1 = ServerInfoResponseSchema.parse(info1.json());
    assert.equal(parsedInfo1.mode, 'single_company');
    assert.equal(parsedInfo1.initialized, false);
    assert.equal(parsedInfo1.companyName, null);
    assert.equal(parsedInfo1.company, null);
    assert.equal(parsedInfo1.protocolVersion, CURRENT_PROTOCOL_VERSION);
    assert.ok(!info1.body.includes(setupToken), 'setupToken must NEVER appear in HTTP responses');

    // 2b. Blind /auth/register before setup MUST fail with 409 server_not_initialized
    const blindReg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'attacker@evil.test',
        password: 'password123',
        displayName: 'Attacker',
        teamName: 'Stolen Co',
      },
    });
    assert.equal(blindReg.statusCode, 409);
    assert.equal(blindReg.json().error, 'server_not_initialized');

    // 2c. Wrong setup token -> 403 invalid_setup_token
    const badTok = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        setupToken: 'tbsetup_wrong_token_0000000000000000',
        companyName: 'Acme Corp',
        displayName: '张老板',
        email: 'owner@acme.com',
        password: 'password123',
      },
    });
    assert.equal(badTok.statusCode, 403);
    assert.equal(badTok.json().error, 'invalid_setup_token');

    // 2d. Reserved companyCode -> 400 invalid_company_code
    const reservedCode = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        setupToken,
        companyName: 'Acme Corp',
        companyCode: 'admin',
        displayName: '张老板',
        email: 'owner@acme.com',
        password: 'password123',
      },
    });
    assert.equal(reservedCode.statusCode, 400);
    assert.equal(reservedCode.json().error, 'invalid_company_code');

    // 2e. Expired setup token -> 410 setup_token_expired; resetSetupToken rotates cleanly
    await ctx.db
      .update(serverState)
      .set({ setupTokenExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(serverState.id, 1));
    const expiredRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        setupToken,
        companyName: 'Acme Corp',
        displayName: '张老板',
        email: 'owner@acme.com',
        password: 'password123',
      },
    });
    assert.equal(expiredRes.statusCode, 410);
    assert.equal(expiredRes.json().error, 'setup_token_expired');

    const rotated = await resetSetupToken(ctx.db, ctx.config);
    assert.notEqual(rotated.setupToken, setupToken);
    setupToken = rotated.setupToken;

    // 2f. Concurrent setup race: 5 parallel calls with valid setupToken -> EXACTLY 1 succeeds (201), 4 fail (409)
    const raceResults = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/auth/setup',
          payload: {
            setupToken,
            companyName: 'Acme Corp',
            companyCode: 'acme',
            displayName: `Owner ${i}`,
            email: `owner-${i}@acme.com`,
            password: 'password123',
          },
        }),
      ),
    );
    const winners = raceResults.filter((r) => r.statusCode === 201);
    const conflicts = raceResults.filter((r) => r.statusCode === 409);
    assert.equal(winners.length, 1, 'Exactly one concurrent setup call may succeed');
    assert.equal(conflicts.length, 4);
    for (const c of conflicts) {
      assert.equal(c.json().error, 'already_initialized');
    }

    const winBody = winners[0].json();
    ownerToken = winBody.token;
    ownerUserId = winBody.user.id;
    teamId = winBody.activeTeamId;
    assert.equal(winBody.teams.length, 1);
    assert.equal(winBody.teams[0].companyCode, 'acme');
    assert.equal(winBody.teams[0].role, 'owner');
    const sc = winners[0].headers['set-cookie'];
    ownerCookie = (Array.isArray(sc) ? sc[0] : (sc ?? '')).split(';')[0];

    // 2g. Server-info now reflects initialized single company
    const info2 = ServerInfoResponseSchema.parse(
      (await app.inject({ method: 'GET', url: '/api/v1/server-info' })).json(),
    );
    assert.equal(info2.initialized, true);
    assert.equal(info2.companyName, 'Acme Corp');
    assert.equal(info2.company?.id, teamId);
    assert.equal(info2.company?.companyCode, 'acme');
    assert.equal(info2.registration.policy, 'approval_required');
  });

  it('3. Single-company mode enforces hard company lock (blocks POST /teams, cross-team x-team-id & active-team)', async () => {
    const createTeam = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { name: 'Second Company' },
    });
    assert.equal(createTeam.statusCode, 403);
    assert.equal(createTeam.json().error, 'single_company_mode');

    const switchTeam = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/active-team',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { teamId: 'non-existent-other-team' },
    });
    assert.equal(switchTeam.statusCode, 403);
    assert.equal(switchTeam.json().error, 'tenant_mismatch');

    const badHeader = await app.inject({
      method: 'GET',
      url: '/api/v1/nodes',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'x-team-id': 'other-company-id',
      },
    });
    assert.equal(badHeader.statusCode, 403);
    assert.equal(badHeader.json().error, 'tenant_mismatch');
  });

  it('4. Employee onboarding state machine: real-name validation, approval_required (202), password-first login check, approve/reject, domain guard', async () => {
    // 4a. Whitespace displayName -> 400
    const badName = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'badname@acme.com',
        password: 'password123',
        displayName: '   ',
      },
    });
    assert.equal(badName.statusCode, 400);

    // 4b. Default approval_required -> 202 pending_approval, NO token, NO cookie, ignores teamName
    const pendingReg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'alice@acme.com',
        password: 'password123',
        displayName: '李小明',
        joinNote: '后端研发组 - 工号 008',
        teamName: 'Rogue Team',
      },
    });
    assert.equal(pendingReg.statusCode, 202, pendingReg.body);
    assert.equal(pendingReg.headers['set-cookie'], undefined);
    const pendingJson = pendingReg.json();
    assert.equal(pendingJson.status, 'pending_approval');
    assert.equal(pendingJson.companyName, 'Acme Corp');
    assert.equal(pendingJson.token, null);
    assert.equal(pendingJson.activeTeamId, null);
    const aliceUserId = pendingJson.user.id as string;

    // Confirm no rogue second team was created
    const allTeams = await ctx.db.select({ id: teams.id }).from(teams);
    assert.equal(allTeams.length, 1);

    // 4c. Login with WRONG password must NOT reveal pending status (must return 401 invalid_credentials)
    const wrongPwd = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'alice@acme.com', password: 'wrong-password' },
    });
    assert.equal(wrongPwd.statusCode, 401);
    assert.equal(wrongPwd.json().error, 'invalid_credentials');

    // 4d. Login with RIGHT password returns 403 membership_pending
    const rightPwdPending = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'alice@acme.com', password: 'password123' },
    });
    assert.equal(rightPwdPending.statusCode, 403);
    assert.equal(rightPwdPending.json().error, 'membership_pending');
    assert.equal(rightPwdPending.json().details?.companyName, 'Acme Corp');

    // 4e. Pending user is NOT in active list, IS in pending list with joinNote
    const activeMembers = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/teams/${teamId}/members`,
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json().members as Array<{ userId: string }>;
    assert.equal(activeMembers.some((m) => m.userId === aliceUserId), false);

    const pendingMembers = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/teams/${teamId}/members?status=pending`,
        headers: { authorization: `Bearer ${ownerToken}` },
      })
    ).json().members as Array<{ userId: string; status: string; joinNote: string | null }>;
    const alicePending = pendingMembers.find((m) => m.userId === aliceUserId);
    assert.ok(alicePending);
    assert.equal(alicePending.status, 'pending');
    assert.equal(alicePending.joinNote, '后端研发组 - 工号 008');

    // 4f. Create a department and approve Alice directly into that department
    const deptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/departments`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { name: 'Engineering' },
    });
    assert.equal(deptRes.statusCode, 201);
    const deptId = deptRes.json().department.id as string;

    const approveAlice = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members/${aliceUserId}/approve`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { role: 'member', departmentIds: [deptId] },
    });
    assert.equal(approveAlice.statusCode, 200, approveAlice.body);
    assert.equal(approveAlice.json().member.status, 'active');

    // Now Alice can log in!
    const aliceLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'alice@acme.com', password: 'password123' },
    });
    assert.equal(aliceLogin.statusCode, 200);
    const aliceToken = aliceLogin.json().token as string;

    // Regular member cannot query ?status=pending (403)
    const memberPendingList = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/members?status=pending`,
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    assert.equal(memberPendingList.statusCode, 403);

    // 4g. Reject flow: register another applicant -> reject -> login returns 403 membership_rejected
    const rejReg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'outsider@random.org',
        password: 'password123',
        displayName: '外部访客',
      },
    });
    assert.equal(rejReg.statusCode, 202);
    const outsiderId = rejReg.json().user.id as string;

    const rejAction = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members/${outsiderId}/reject`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { reason: '非本公司员工' },
    });
    assert.equal(rejAction.statusCode, 200);
    assert.equal(rejAction.json().member.status, 'rejected');

    const outsiderLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'outsider@random.org', password: 'password123' },
    });
    assert.equal(outsiderLogin.statusCode, 403);
    assert.equal(outsiderLogin.json().error, 'membership_rejected');

    // 4h. Enforce corporate email domain whitelist pre-filter
    const patchDomain = await app.inject({
      method: 'PATCH',
      url: `/api/v1/teams/${teamId}/settings`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        allowedEmailDomains: ['acme.com'],
        enforceEmailDomainForRegistration: true,
      },
    });
    assert.equal(patchDomain.statusCode, 200);

    const blockedDomain = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'spam@gmail.com',
        password: 'password123',
        displayName: '路人甲',
      },
    });
    assert.equal(blockedDomain.statusCode, 403);
    assert.equal(blockedDomain.json().error, 'email_domain_not_allowed');
  });

  it('5. Invite-only, disabled, open policies, invite CRUD, email lock, expiry, revoke, and generatedPassword fix', async () => {
    // Switch to invite_only
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/teams/${teamId}/settings`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        registrationPolicy: 'invite_only',
        enforceEmailDomainForRegistration: false,
      },
    });

    const infoInvite = ServerInfoResponseSchema.parse(
      (await app.inject({ method: 'GET', url: '/api/v1/server-info' })).json(),
    );
    assert.equal(infoInvite.registration.policy, 'invite_only');
    assert.equal(infoInvite.registration.requireInviteCode, true);

    // Without invite code -> 403 invite_required
    const noCode = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'bob@acme.com',
        password: 'password123',
        displayName: '王工',
      },
    });
    assert.equal(noCode.statusCode, 403);
    assert.equal(noCode.json().error, 'invite_required');

    // Create email-locked single-use invite
    const invCreate = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/invites`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { email: 'bob@acme.com', role: 'admin', maxUses: 5, expiresInHours: 48 },
    });
    assert.equal(invCreate.statusCode, 201, invCreate.body);
    const { invite, inviteCode, inviteUrl } = invCreate.json();
    assert.equal(invite.maxUses, 1, 'Email-locked invite must be forced to single-use');
    assert.ok(inviteCode.startsWith('tbi_'));
    assert.ok(inviteUrl.includes('invite='));

    // List invites must NEVER expose plaintext inviteCode
    const invList = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/invites`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(invList.statusCode, 200);
    assert.ok(!invList.body.includes(inviteCode));

    // Wrong email -> 403 invalid_invite_code
    const wrongEmail = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'other@acme.com',
        password: 'password123',
        displayName: '冒充者',
        inviteCode,
      },
    });
    assert.equal(wrongEmail.statusCode, 403);
    assert.equal(wrongEmail.json().error, 'invalid_invite_code');

    // Matching email -> 201 active immediately with admin role
    const bobReg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'bob@acme.com',
        password: 'password123',
        displayName: '王工',
        inviteCode,
      },
    });
    assert.equal(bobReg.statusCode, 201, bobReg.body);
    assert.equal(bobReg.json().status, 'active');
    assert.equal(bobReg.json().teams[0].role, 'admin');

    // Reusing single-use invite -> 403 invalid_invite_code
    const reuse = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'bob2@acme.com',
        password: 'password123',
        displayName: '重复者',
        inviteCode,
      },
    });
    assert.equal(reuse.statusCode, 403);
    assert.equal(reuse.json().error, 'invalid_invite_code');

    // Revoked invite -> 403 invalid_invite_code
    const inv2 = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/invites`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { role: 'member', maxUses: 3 },
      })
    ).json();
    const revokeRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/teams/${teamId}/invites/${inv2.invite.id}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(revokeRes.statusCode, 200);
    const useRevoked = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'revoked-user@acme.com',
        password: 'password123',
        displayName: '吊销测试',
        inviteCode: inv2.inviteCode,
      },
    });
    assert.equal(useRevoked.statusCode, 403);
    assert.equal(useRevoked.json().error, 'invalid_invite_code');

    // Expired invite -> 410 invite_expired
    const inv3 = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/invites`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { role: 'member', maxUses: 2 },
      })
    ).json();
    await ctx.db
      .update(teamInvites)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(teamInvites.id, inv3.invite.id));
    const useExpired = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'expired-user@acme.com',
        password: 'password123',
        displayName: '过期测试',
        inviteCode: inv3.inviteCode,
      },
    });
    assert.equal(useExpired.statusCode, 410);
    assert.equal(useExpired.json().error, 'invite_expired');

    // Invite with requireApproval=true -> 202 pending_approval
    const inv4 = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/invites`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { role: 'member', maxUses: 2, requireApproval: true },
      })
    ).json();
    const inv4Reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'inv-pending@acme.com',
        password: 'password123',
        displayName: '需审批受邀者',
        inviteCode: inv4.inviteCode,
      },
    });
    assert.equal(inv4Reg.statusCode, 202);
    assert.equal(inv4Reg.json().status, 'pending_approval');

    // Policy: disabled -> 403 registration_disabled without invite
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/teams/${teamId}/settings`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { registrationPolicy: 'disabled' },
    });
    const disabledReg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'blocked-self@acme.com',
        password: 'password123',
        displayName: '禁止自助',
      },
    });
    assert.equal(disabledReg.statusCode, 403);
    assert.equal(disabledReg.json().error, 'registration_disabled');

    // Policy: open -> 201 active directly
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/teams/${teamId}/settings`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { registrationPolicy: 'open' },
    });
    const openReg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'open-user@acme.com',
        password: 'password123',
        displayName: '开放注册员工',
      },
    });
    assert.equal(openReg.statusCode, 201);
    assert.equal(openReg.json().status, 'active');

    // Direct admin POST /members without password returns one-time generatedPassword that works on login
    const directAdd = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        email: 'nopwd@acme.com',
        displayName: '无密直建',
        role: 'member',
      },
    });
    assert.equal(directAdd.statusCode, 201);
    const genPwd = directAdd.json().generatedPassword as string;
    assert.ok(genPwd && genPwd.startsWith('pwd_'));
    const genLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'nopwd@acme.com', password: genPwd },
    });
    assert.equal(genLogin.statusCode, 200);
  });

  it('6. Atomic member disable/enable & removal revokes tbs_* session, tbn_* node, tbm_* scoped MCP, and closes live WS with 4403', async () => {
    // Login as Alice (approved active member from test 4)
    const aliceLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'alice@acme.com', password: 'password123' },
    });
    assert.equal(aliceLogin.statusCode, 200);
    const aliceToken = aliceLogin.json().token as string;
    const aliceUserId = aliceLogin.json().user.id as string;

    // Auto-connect personal node for Alice
    const nodeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/nodes/auto-connect`,
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: {
        machineId: 'alice-mbp-phase1',
        name: 'Alice MacBook',
      },
    });
    assert.equal(nodeRes.statusCode, 200, nodeRes.body);
    const aliceNodeId = nodeRes.json().node.id as string;
    const aliceNodeToken = nodeRes.json().nodeToken as string;

    // Mint a scoped MCP token for Alice's node
    const scopedToken = createScopedMcpToken(STRONG_SECRET, {
      teamId,
      userId: aliceUserId,
      nodeId: aliceNodeId,
      nodeKind: 'personal',
      sessionId: null,
      privateKnowledgeAllowed: true,
    });

    // Open live WS for Alice
    const ws = new WebSocket(
      `${wsBaseUrl}/api/v1/ws/notifications?token=${encodeURIComponent(aliceToken)}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const wsMessages: Array<Record<string, unknown>> = [];
    ws.on('message', (buf) => {
      try {
        wsMessages.push(JSON.parse(buf.toString('utf8')) as Record<string, unknown>);
      } catch {
        // Ignore non-JSON frames
      }
    });
    const wsClosePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once('close', (code, buf) => resolve({ code, reason: buf.toString('utf8') }));
    });

    // Baseline: heartbeat + /auth/me + MCP tools/list succeed
    const hbOk = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/heartbeat',
      headers: { authorization: `Bearer ${aliceNodeToken}` },
      payload: { status: 'online' },
    });
    assert.equal(hbOk.statusCode, 200);

    const mcpOk = await app.inject({
      method: 'POST',
      url: '/mcp/memory',
      headers: {
        authorization: `Bearer ${scopedToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    assert.equal(mcpOk.statusCode, 200);

    // Owner DISABLES Alice
    const disableRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members/${aliceUserId}/disable`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { reason: '离职停用' },
    });
    assert.equal(disableRes.statusCode, 200);
    assert.equal(disableRes.json().member.status, 'disabled');

    // 6a. Live WS MUST emit JSON session_revoked frame BEFORE closing with 4403
    const closedInfo = await Promise.race([
      wsClosePromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('WS did not close after member disable')), 3000),
      ),
    ]);
    assert.equal(closedInfo.code, 4403);
    const revokedFrame = wsMessages.find((m) => m.type === 'session_revoked');
    assert.ok(revokedFrame, 'Expected session_revoked JSON frame before WS 4403 close');
    assert.equal(revokedFrame?.teamId, teamId);
    assert.equal(revokedFrame?.reason, '离职停用');

    // 6b. Existing tbs_* session MUST fail with 401
    const meAfterDisable = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    assert.equal(meAfterDisable.statusCode, 401);

    // 6c. Existing tbn_* node MUST fail heartbeat & lease with 401 node_unauthorized
    const hbAfterDisable = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/heartbeat',
      headers: { authorization: `Bearer ${aliceNodeToken}` },
      payload: { status: 'online' },
    });
    assert.equal(hbAfterDisable.statusCode, 401);
    assert.equal(hbAfterDisable.json().error, 'node_unauthorized');

    const leaseAfterDisable = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/jobs/lease',
      headers: { authorization: `Bearer ${aliceNodeToken}` },
      payload: { maxJobs: 1 },
    });
    assert.equal(leaseAfterDisable.statusCode, 401);
    assert.equal(leaseAfterDisable.json().error, 'node_unauthorized');

    // 6d. Existing tbm_* scoped MCP token MUST be rejected
    const mcpAfterDisable = await app.inject({
      method: 'POST',
      url: '/mcp/memory',
      headers: {
        authorization: `Bearer ${scopedToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    });
    assert.ok(
      mcpAfterDisable.statusCode === 401 || mcpAfterDisable.statusCode === 403,
      `Expected 401/403 for disabled scoped MCP, got ${mcpAfterDisable.statusCode}`,
    );

    // 6e. Re-login while disabled returns 403 account_disabled
    const loginWhileDisabled = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'alice@acme.com', password: 'password123' },
    });
    assert.equal(loginWhileDisabled.statusCode, 403);
    assert.equal(loginWhileDisabled.json().error, 'account_disabled');

    // 6f. Owner re-enables Alice -> login & auto-connect work again (old node token stays revoked!)
    const enableRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members/${aliceUserId}/enable`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {},
    });
    assert.equal(enableRes.statusCode, 200);
    assert.equal(enableRes.json().member.status, 'active');

    // Old node token MUST remain invalid even after re-enable
    const oldNodeStillDead = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/heartbeat',
      headers: { authorization: `Bearer ${aliceNodeToken}` },
      payload: { status: 'online' },
    });
    assert.equal(oldNodeStillDead.statusCode, 401);

    const aliceRelogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'alice@acme.com', password: 'password123' },
    });
    assert.equal(aliceRelogin.statusCode, 200);
    const aliceNewToken = aliceRelogin.json().token as string;

    const reconnectNode = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/nodes/auto-connect`,
      headers: { authorization: `Bearer ${aliceNewToken}` },
      payload: { machineId: 'alice-mbp-phase1', name: 'Alice MacBook' },
    });
    assert.equal(reconnectNode.statusCode, 200);
    const newNodeToken = reconnectNode.json().nodeToken as string;
    const hbRecovered = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/heartbeat',
      headers: { authorization: `Bearer ${newNodeToken}` },
      payload: { status: 'online' },
    });
    assert.equal(hbRecovered.statusCode, 200);

    // 6g. DELETE /members/:uid also atomically revokes session + node
    const deleteRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/teams/${teamId}/members/${aliceUserId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(deleteRes.statusCode, 200);

    const meAfterDelete = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${aliceNewToken}` },
    });
    assert.equal(meAfterDelete.statusCode, 401);

    const hbAfterDelete = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/heartbeat',
      headers: { authorization: `Bearer ${newNodeToken}` },
      payload: { status: 'online' },
    });
    assert.equal(hbAfterDelete.statusCode, 401);
  });

  it('7. CSRF Origin guard covers /api/*, /mcp*, and Cookie-authenticated WS upgrades', async () => {
    const apiCsrf = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/departments`,
      headers: {
        cookie: ownerCookie,
        origin: 'https://evil.example',
      },
      payload: { name: 'CSRF Dept' },
    });
    assert.equal(apiCsrf.statusCode, 403);
    assert.equal(apiCsrf.json().error, 'invalid_origin');

    // Cookie-authenticated POST to /mcp/memory with evil Origin MUST be blocked
    const mcpCsrf = await app.inject({
      method: 'POST',
      url: '/mcp/memory',
      headers: {
        cookie: ownerCookie,
        origin: 'https://evil.example',
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    assert.equal(mcpCsrf.statusCode, 403);
    assert.equal(mcpCsrf.json().error, 'invalid_origin');

    // Cookie-authenticated WS handshake with evil Origin MUST close with 4403
    const badWs = new WebSocket(`${wsBaseUrl}/api/v1/ws/notifications`, {
      headers: {
        cookie: ownerCookie,
        origin: 'https://evil.example',
      },
    });
    const badWsClosed = await new Promise<number>((resolve, reject) => {
      badWs.once('close', (code) => resolve(code));
      badWs.once('error', reject);
    });
    assert.equal(badWsClosed, 4403);
  });

  it('8. Auth rate limiter returns 429 rate_limited + Retry-After when enabled', async () => {
    const dbUrl = deriveTestDbUrl(BASE_DB_URL, TEST_DB);
    const rlBuilt = await buildServer({
      config: {
        nodeEnv: 'test',
        deploymentMode: 'single_company',
        databaseUrl: dbUrl,
        redisUrl: null,
        publicServerUrl: 'http://localhost:3100',
        cookieSecret: STRONG_SECRET,
        authRateLimitEnabled: true,
      },
      ensureDbSchema: false,
      logger: false,
    });
    try {
      let lastStatus = 0;
      let retryAfter: string | undefined;
      for (let i = 0; i < 31; i += 1) {
        const res = await rlBuilt.app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'nobody@acme.com', password: 'wrong' },
        });
        lastStatus = res.statusCode;
        if (lastStatus === 429) {
          assert.equal(res.json().error, 'rate_limited');
          retryAfter = String(res.headers['retry-after'] ?? '');
          break;
        }
      }
      assert.equal(lastStatus, 429);
      assert.ok(Number(retryAfter) >= 1);
    } finally {
      await rlBuilt.app.close();
    }
  });

  it('9. TBOAT_INITIAL_ADMIN_* env pre-seed & legacy DB server_state backfill both initialize cleanly', async () => {
    // 9a. Env pre-seed on fresh DB
    const envDbUrl = await prepareFreshDb('tboat_phase1_env_seed_test');
    const envBuilt = await buildServer({
      config: {
        nodeEnv: 'test',
        deploymentMode: 'single_company',
        databaseUrl: envDbUrl,
        redisUrl: null,
        publicServerUrl: 'http://localhost:3100',
        cookieSecret: STRONG_SECRET,
        initialAdminEmail: 'boss@preseed.io',
        initialAdminPassword: 'password123',
        initialAdminName: '预置老板',
        initialCompanyName: 'PreSeed Inc',
        initialCompanyCode: 'preseed',
      },
      logger: false,
    });
    try {
      assert.equal(envBuilt.initialSetupToken, undefined);
      const info = ServerInfoResponseSchema.parse(
        (await envBuilt.app.inject({ method: 'GET', url: '/api/v1/server-info' })).json(),
      );
      assert.equal(info.initialized, true);
      assert.equal(info.companyName, 'PreSeed Inc');
      assert.equal(info.company?.companyCode, 'preseed');

      const loginRes = await envBuilt.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'boss@preseed.io', password: 'password123' },
      });
      assert.equal(loginRes.statusCode, 200);
      assert.equal(loginRes.json().teams[0].role, 'owner');
    } finally {
      await envBuilt.app.close();
    }

    // 9b. Legacy DB upgrade backfill (pre-existing team without server_state row)
    const legacyDbUrl = await prepareFreshDb('tboat_phase1_legacy_backfill_test');
    const legacySql = postgres(legacyDbUrl, { max: 1, onnotice: () => {} });
    const legacyTeamId = newId();
    const legacyUserId = newId();
    try {
      await ensureSchema(legacySql);
      const pwdHash = await hashPassword('password123');
      await legacySql`
        INSERT INTO users (id, email, password_hash, display_name)
        VALUES (${legacyUserId}, 'legacy@corp.com', ${pwdHash}, '老用户')
      `;
      await legacySql`
        INSERT INTO teams (id, name, slug)
        VALUES (${legacyTeamId}, 'Legacy Corp', 'legacy-corp')
      `;
      await legacySql`
        INSERT INTO team_members (id, team_id, user_id, role)
        VALUES (${newId()}, ${legacyTeamId}, ${legacyUserId}, 'owner')
      `;
    } finally {
      await legacySql.end({ timeout: 5 });
    }

    const legacyBuilt = await buildServer({
      config: {
        nodeEnv: 'test',
        deploymentMode: 'single_company',
        databaseUrl: legacyDbUrl,
        redisUrl: null,
        publicServerUrl: 'http://localhost:3100',
        cookieSecret: STRONG_SECRET,
      },
      logger: false,
    });
    try {
      assert.equal(legacyBuilt.initialSetupToken, undefined);
      const info = ServerInfoResponseSchema.parse(
        (await legacyBuilt.app.inject({ method: 'GET', url: '/api/v1/server-info' })).json(),
      );
      assert.equal(info.initialized, true);
      assert.equal(info.company?.id, legacyTeamId);
      assert.equal(info.companyName, 'Legacy Corp');
    } finally {
      await legacyBuilt.app.close();
    }
  });

  it('10. multi_tenant mode rejects POST /api/v1/auth/setup with 403 setup_not_allowed', async () => {
    const dbUrl = deriveTestDbUrl(BASE_DB_URL, TEST_DB);
    const mtBuilt = await buildServer({
      config: {
        nodeEnv: 'test',
        deploymentMode: 'multi_tenant',
        databaseUrl: dbUrl,
        redisUrl: null,
        publicServerUrl: 'http://localhost:3100',
        cookieSecret: STRONG_SECRET,
      },
      ensureDbSchema: false,
      logger: false,
    });
    try {
      const res = await mtBuilt.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: {
          setupToken: 'tbsetup_anything_1234567890123456',
          companyName: 'Cloud Co',
          displayName: '云管理员',
          email: 'cloud@co.test',
          password: 'password123',
        },
      });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().error, 'setup_not_allowed');
    } finally {
      await mtBuilt.app.close();
    }
  });

  it('11. Wave A: Admin redirects, immediate SSE revocation, node-codes masking, register race/kind/creator checks, private run IDOR & MCP viewer guard', async () => {
    // 11a. Root / -> 302 /admin/ and /admin -> 301 /admin/
    const tmpAdminDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tboat-admin-dist-'));
    fs.writeFileSync(
      path.join(tmpAdminDir, 'index.html'),
      '<!doctype html><html><body>TBoat Admin Test</body></html>',
    );
    const dbUrl = deriveTestDbUrl(BASE_DB_URL, TEST_DB);
    const adminBuilt = await buildServer({
      config: {
        nodeEnv: 'test',
        deploymentMode: 'single_company',
        databaseUrl: dbUrl,
        redisUrl: null,
        publicServerUrl: 'http://localhost:3100',
        cookieSecret: STRONG_SECRET,
      },
      adminDistDir: tmpAdminDir,
      ensureDbSchema: false,
      logger: false,
    });
    try {
      const rootRes = await adminBuilt.app.inject({ method: 'GET', url: '/' });
      assert.equal(rootRes.statusCode, 302);
      assert.equal(rootRes.headers.location, '/admin/');

      const adminNoSlash = await adminBuilt.app.inject({ method: 'GET', url: '/admin' });
      assert.equal(adminNoSlash.statusCode, 301);
      assert.equal(adminNoSlash.headers.location, '/admin/');

      const adminIndex = await adminBuilt.app.inject({ method: 'GET', url: '/admin/' });
      assert.equal(adminIndex.statusCode, 200);
      assert.ok(adminIndex.body.includes('TBoat Admin Test'));
    } finally {
      await adminBuilt.app.close();
      fs.rmSync(tmpAdminDir, { recursive: true, force: true });
    }

    // Create Member A, Member B, and Viewer C via admin member creation
    const createMember = async (email: string, displayName: string, role: 'member' | 'viewer') => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/members`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { email, displayName, role, password: 'password123' },
      });
      assert.equal(res.statusCode, 201, res.body);
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password: 'password123' },
      });
      assert.equal(login.statusCode, 200, login.body);
      return {
        userId: login.json().user.id as string,
        token: login.json().token as string,
      };
    };

    const memberA = await createMember('wavea-member-a@acme.com', '成员甲', 'member');
    const memberB = await createMember('wavea-member-b@acme.com', '成员乙', 'member');
    const viewerC = await createMember('wavea-viewer-c@acme.com', '只读丙', 'viewer');

    // 11b. Node registration codes RBAC + masking + kind escalation + concurrency + disabled creator
    const viewerCodes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/node-codes`,
      headers: { authorization: `Bearer ${viewerC.token}` },
    });
    assert.equal(viewerCodes.statusCode, 403);

    const codeARes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/node-codes`,
      headers: { authorization: `Bearer ${memberA.token}` },
      payload: { kind: 'personal', label: 'Member A Laptop' },
    });
    assert.equal(codeARes.statusCode, 201, codeARes.body);
    const codeA = codeARes.json().registrationCode.code as string;

    const codeOwnerRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/node-codes`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { kind: 'personal', label: 'Owner Laptop' },
    });
    assert.equal(codeOwnerRes.statusCode, 201, codeOwnerRes.body);
    const codeOwner = codeOwnerRes.json().registrationCode.code as string;

    // Member B cannot see Member A's code
    const memberBCodes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/node-codes`,
      headers: { authorization: `Bearer ${memberB.token}` },
    });
    assert.equal(memberBCodes.statusCode, 200);
    assert.equal(
      (memberBCodes.json().codes as Array<{ code: string }>).some((c) => c.code === codeA),
      false,
    );

    // Owner sees their own code plaintext, but Member A's code is strictly masked
    const ownerCodes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/node-codes`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(ownerCodes.statusCode, 200);
    const ownerCodeRows = ownerCodes.json().codes as Array<{
      id: string;
      createdByUserId: string;
      code: string;
    }>;
    const seenOwnerRow = ownerCodeRows.find((r) => r.createdByUserId === ownerUserId && r.code === codeOwner);
    assert.ok(seenOwnerRow, 'Owner should see own code in plaintext');
    const seenMemberARow = ownerCodeRows.find((r) => r.createdByUserId === memberA.userId);
    assert.ok(seenMemberARow, 'Owner should see metadata for member code');
    assert.equal(seenMemberARow?.code, 'TB-****-****-****');

    // Kind escalation blocked: personal code cannot register as team_headless
    const escalateRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/register',
      payload: { code: codeA, name: 'Escalated Node', kind: 'team_headless' },
    });
    assert.equal(escalateRes.statusCode, 403);
    assert.equal(escalateRes.json().error, 'forbidden');

    // Concurrent registration race: strictly 1 succeeds (201), 2 fail (409)
    const raceResults = await Promise.all(
      [0, 1, 2].map((idx) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/connector/register',
          payload: { code: codeA, name: `Race Node ${idx}`, kind: 'personal' },
        }),
      ),
    );
    assert.equal(raceResults.filter((r) => r.statusCode === 201).length, 1);
    assert.equal(raceResults.filter((r) => r.statusCode === 409).length, 2);
    const memberANodeId = raceResults.find((r) => r.statusCode === 201)!.json()
      .node.id as string;

    // 11c. Private direct session run events IDOR blocked for teammate Member B
    const privateSessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { authorization: `Bearer ${memberA.token}` },
      payload: {
        teamId,
        title: 'Member A Private Direct Chat',
        mode: 'direct',
        agentKind: 'codex',
        executionMode: 'interactive',
      },
    });
    assert.equal(privateSessRes.statusCode, 201, privateSessRes.body);
    const privateSessionId = privateSessRes.json().session.id as string;
    const privateRunId = newId();
    await ctx.db.insert(runs).values({
      id: privateRunId,
      teamId,
      sessionId: privateSessionId,
      nodeId: memberANodeId,
      agentKind: 'codex',
      triggeredByUserId: memberA.userId,
      status: 'completed',
      finalText: 'Secret output',
    });

    const memberBRunEvents = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${privateRunId}/events`,
      headers: { authorization: `Bearer ${memberB.token}` },
    });
    assert.equal(memberBRunEvents.statusCode, 403);

    const memberARunEvents = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${privateRunId}/events`,
      headers: { authorization: `Bearer ${memberA.token}` },
    });
    assert.equal(memberARunEvents.statusCode, 200);

    // 11d. MCP post_requirement_note blocks viewer role
    const reqCreate = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { title: 'Wave A MCP Viewer Test Req', priority: 'medium' },
    });
    assert.equal(reqCreate.statusCode, 201, reqCreate.body);
    const reqId = reqCreate.json().requirement.id as string;

    const viewerNoteRes = await app.inject({
      method: 'POST',
      url: '/mcp/board',
      headers: {
        authorization: `Bearer ${viewerC.token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'post_requirement_note',
          arguments: { requirementId: reqId, content: 'Viewer trying to write note' },
        },
      },
    });
    assert.equal(viewerNoteRes.statusCode, 200, viewerNoteRes.body);
    const viewerNoteBody = viewerNoteRes.json();
    assert.equal(viewerNoteBody.result?.isError, true);
    const viewerNotePayload = JSON.parse(viewerNoteBody.result?.content?.[0]?.text ?? '{}');
    assert.equal(viewerNotePayload.error, 'forbidden');

    // 11e. Open SSE stream terminates immediately + unused node code expires when member is disabled
    const codeA2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/node-codes`,
      headers: { authorization: `Bearer ${memberA.token}` },
      payload: { kind: 'personal', label: 'Unused Before Disable' },
    });
    assert.equal(codeA2Res.statusCode, 201);
    const codeA2 = codeA2Res.json().registrationCode.code as string;

    const httpBaseUrl = wsBaseUrl.replace(/^ws:/, 'http:');
    const sseEnded = await new Promise<boolean>((resolve, reject) => {
      const sseReq = http.get(
        `${httpBaseUrl}/api/v1/sessions/${privateSessionId}/stream`,
        { headers: { authorization: `Bearer ${memberA.token}` } },
        (res) => {
          let sawHeartbeat = false;
          res.on('data', (chunk: Buffer) => {
            if (!sawHeartbeat && chunk.toString('utf8').includes('heartbeat')) {
              sawHeartbeat = true;
              // Disable Member A while SSE stream is open
              void app
                .inject({
                  method: 'POST',
                  url: `/api/v1/teams/${teamId}/members/${memberA.userId}/disable`,
                  headers: { authorization: `Bearer ${ownerToken}` },
                  payload: { reason: 'SSE revocation test' },
                })
                .catch(reject);
            }
          });
          res.once('end', () => resolve(sawHeartbeat));
          res.once('error', reject);
        },
      );
      sseReq.on('error', reject);
      setTimeout(() => {
        sseReq.destroy();
        reject(new Error('SSE stream did not terminate after member disable'));
      }, 3000);
    });
    assert.equal(sseEnded, true);

    // Unused code created by disabled Member A MUST be rejected (410 expired or 403 disabled)
    const regAfterDisable = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/register',
      payload: { code: codeA2, name: 'Ghost Node', kind: 'personal' },
    });
    assert.ok(
      regAfterDisable.statusCode === 410 || regAfterDisable.statusCode === 403,
      `Expected 410/403 for disabled creator code, got ${regAfterDisable.statusCode}`,
    );
  });

  it('12. Wave A: Legacy upgrade edge cases (reserved/short company_code, Boot #2 email collision, TBOAT_DEFAULT_TEAM_ID) & production 500 sanitization', async () => {
    const legacyDbUrl = await prepareFreshDb('tboat_phase1_wavea_legacy_test');
    const legacySql = postgres(legacyDbUrl, { max: 1, onnotice: () => {} });
    const teamAiId = newId();
    const teamAdminId = newId();
    const userInTeamId = newId();
    const orphanSameEmailId = newId();
    const targetOwnerId = newId();
    try {
      await ensureSchema(legacySql);
      const pwdHash = await hashPassword('password123');
      // Drop unique index temporarily & simulate pre-Phase-1 legacy DB rows:
      // 1) short + reserved team slugs ('ai', 'admin') with NULL company_code
      // 2) duplicate email across one team-bound user and one orphaned (0-team) user
      await legacySql`
        INSERT INTO teams (id, name, slug, company_code)
        VALUES
          (${teamAiId}, 'AI Team', 'ai', NULL),
          (${teamAdminId}, 'Admin Target Team', 'admin', NULL)
      `;
      await legacySql`
        INSERT INTO users (id, email, password_hash, display_name, tenant_team_id)
        VALUES
          (${userInTeamId}, 'dup@legacy.test', ${pwdHash}, '团队用户', ${teamAiId}),
          (${orphanSameEmailId}, 'dup@legacy.test', ${pwdHash}, '孤儿用户', NULL),
          (${targetOwnerId}, 'boss2@legacy.test', ${pwdHash}, '目标老板', NULL)
      `;
      await legacySql`
        INSERT INTO team_members (id, team_id, user_id, role, status)
        VALUES
          (${newId()}, ${teamAiId}, ${userInTeamId}, 'member', 'active'),
          (${newId()}, ${teamAdminId}, ${targetOwnerId}, 'owner', 'active')
      `;

      // Boot #1 and Boot #2: ensureSchema MUST succeed idempotently with zero 23505 collisions
      // and produce valid non-reserved company_code values for both legacy teams!
      await ensureSchema(legacySql);
      await ensureSchema(legacySql);

      const teamRows = await legacySql<{ id: string; company_code: string }[]>`
        SELECT id, company_code FROM teams ORDER BY id
      `;
      assert.equal(teamRows.length, 2);
      for (const row of teamRows) {
        assert.equal(
          isValidCompanyCode(row.company_code),
          true,
          `Backfilled company_code "${row.company_code}" must be valid`,
        );
      }
    } finally {
      await legacySql.end({ timeout: 5 });
    }

    // Boot single_company honoring TBOAT_DEFAULT_TEAM_ID = teamAdminId + production 500 sanitization
    const prodBuilt = await buildServer({
      config: {
        nodeEnv: 'production',
        deploymentMode: 'single_company',
        databaseUrl: legacyDbUrl,
        redisUrl: null,
        publicServerUrl: 'https://legacy.acme.test',
        cookieSecret: STRONG_SECRET,
        defaultTeamId: teamAdminId,
      },
      extraRoutes: (instance) => {
        instance.get('/api/v1/wavea-internal-crash', async () => {
          throw new Error('SECRET_DB_DSN_LEAK_DO_NOT_EXPOSE');
        });
      },
      logger: false,
    });
    try {
      const info = ServerInfoResponseSchema.parse(
        (await prodBuilt.app.inject({ method: 'GET', url: '/api/v1/server-info' })).json(),
      );
      assert.equal(info.initialized, true);
      assert.equal(info.company?.id, teamAdminId);

      // Owner of defaultTeamId (previously tenant_team_id = NULL) can now log in cleanly
      const loginRes = await prodBuilt.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'boss2@legacy.test', password: 'password123' },
      });
      assert.equal(loginRes.statusCode, 200, loginRes.body);
      assert.equal(loginRes.json().teams[0].id, teamAdminId);

      // Production 500 error MUST NOT leak internal error details
      const crashRes = await prodBuilt.app.inject({
        method: 'GET',
        url: '/api/v1/wavea-internal-crash',
      });
      assert.equal(crashRes.statusCode, 500);
      assert.equal(crashRes.body.includes('SECRET_DB_DSN_LEAK_DO_NOT_EXPOSE'), false);
      assert.equal(crashRes.json().message, 'Internal server error');
    } finally {
      await prodBuilt.app.close();
    }
  });
});
