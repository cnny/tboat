import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import WebSocket from 'ws';
import type { FastifyInstance } from 'fastify';
import {
  RequirementGroupContextResponseSchema,
  RequirementSchema,
  RequirementSyncResponseSchema,
  RequirementTemplateListResponseSchema,
  RequirementTemplateSchema,
  ResolveGroupCardActionResponseSchema,
  ResolveNotificationActionResponseSchema,
  SearchRequirementGroupResponseSchema,
  StartRequirementStageResponseSchema,
  SubmitStageHandoffResponseSchema,
  TeamSettingsResponseSchema,
  WsNotificationEventSchema,
  deriveMyRequirementPerspective,
  deriveRequirementFlowSummary,
  deriveRequirementStatus,
  deriveStageActions,
  extractGroupMentions,
  isStageAssignedToUser,
  type WsNotificationEvent,
} from '@tboat/protocol';
import { buildServer } from '../src/app.js';
import { createTeamWithDefaultSprint } from '../src/services/bootstrap.js';
import { backfillRequirementGroupChats } from '../src/services/requirement-group.js';
import { ensureSchema } from '../src/db/index.js';
import { messages, sessions } from '../src/db/schema.js';
import { eq } from 'drizzle-orm';

const BASE_DB_URL =
  process.env.DATABASE_URL ?? 'postgres://tboat:tboat@127.0.0.1:5432/tboat';

function deriveTestDbUrl(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

async function prepareLegacyMigratedTestDatabase(): Promise<string> {
  const testDbName = 'tboat_req_test';
  const adminSql = postgres(BASE_DB_URL, { max: 1, onnotice: () => {} });
  try {
    const existing = await adminSql`
      SELECT 1 FROM pg_database WHERE datname = ${testDbName}
    `;
    if (existing.length === 0) {
      await adminSql.unsafe(`CREATE DATABASE ${testDbName}`);
    }
  } finally {
    await adminSql.end({ timeout: 5 });
  }

  const testDbUrl = deriveTestDbUrl(BASE_DB_URL, testDbName);
  const setupSql = postgres(testDbUrl, { max: 1, onnotice: () => {} });
  try {
    await setupSql.unsafe('DROP SCHEMA IF EXISTS public CASCADE');
    await setupSql.unsafe('CREATE SCHEMA public');

    // Simulate a pre-existing DB with legacy boards/board_stages/tasks/task_transitions & FKs
    await setupSql.unsafe(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, display_name TEXT NOT NULL, avatar_url TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, settings JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      CREATE TABLE nodes (id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'personal', status TEXT NOT NULL DEFAULT 'online', token_hash TEXT NOT NULL UNIQUE, machine_id TEXT, hostname TEXT, platform TEXT, connector_version TEXT, installed_agents JSONB NOT NULL DEFAULT '[]'::jsonb, workspaces JSONB NOT NULL DEFAULT '[]'::jsonb, synced_skill_count INTEGER NOT NULL DEFAULT 0, last_heartbeat_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      CREATE TABLE boards (id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, name TEXT NOT NULL);
      CREATE TABLE board_stages (id TEXT PRIMARY KEY, board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE, key TEXT NOT NULL, name TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE, stage_id TEXT NOT NULL REFERENCES board_stages(id) ON DELETE RESTRICT, title TEXT NOT NULL);
      CREATE TABLE task_transitions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, title TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'direct', trigger_mode TEXT NOT NULL DEFAULT 'auto', status TEXT NOT NULL DEFAULT 'active', created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, active_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL, active_agent_kind TEXT NOT NULL DEFAULT 'codex', workspace_path TEXT, external_session_ref TEXT, private_knowledge_allowed BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    `);
  } finally {
    await setupSql.end({ timeout: 5 });
  }
  return testDbUrl;
}

function waitForWsEvent(
  events: WsNotificationEvent[],
  predicate: (ev: WsNotificationEvent) => boolean,
  timeoutMs = 5000,
): Promise<WsNotificationEvent> {
  const existing = events.find(predicate);
  if (existing) return Promise.resolve(existing);

  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const found = events.find(predicate);
      if (found) {
        clearInterval(timer);
        resolve(found);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(
          new Error(
            `Timed out waiting for WS event; received ${events.length} events: ${JSON.stringify(events)}`,
          ),
        );
      }
    }, 25);
  });
}

describe('Requirement-Driven Collaboration: Dual-Perspective State, Emergent Parallelism, Contract Change Closed Loop & Offline Sync', () => {
  let app: FastifyInstance;
  let serverCtx: Awaited<ReturnType<typeof buildServer>>['ctx'];
  let wsBaseUrl = '';

  let ownerToken = '';
  let ownerUserId = '';
  let backendToken = '';
  let backendCookie = '';
  let backendUserId = '';
  let frontendToken = '';
  let frontendUserId = '';
  let offlineQaToken = '';
  let offlineQaUserId = '';
  let teamId = '';
  let activeSprintId = '';

  before(async () => {
    const testDbUrl = await prepareLegacyMigratedTestDatabase();
    const built = await buildServer({
      config: {
        nodeEnv: 'test',
        deploymentMode: 'multi_tenant',
        databaseUrl: testDbUrl,
        redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
        publicServerUrl: 'http://localhost:3100',
      },
      logger: false,
    });
    app = built.app;
    serverCtx = built.ctx;
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    assert.ok(addr && typeof addr === 'object');
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;

    // Verify legacy tables were dropped cleanly by idempotent migration
    const legacyCheck = await built.ctx.sql<{ tbl: string | null }[]>`
      SELECT to_regclass('public.boards')::text AS tbl
    `;
    assert.equal(legacyCheck[0]?.tbl, null);

    // Bootstrap owner + team
    const regOwner = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      headers: { 'accept-language': 'zh-CN' },
      payload: {
        email: 'pm@tboat.reqtest',
        password: 'password123',
        displayName: '周宁',
      },
    });
    assert.equal(regOwner.statusCode, 201, regOwner.body);
    ownerToken = regOwner.json().token;
    ownerUserId = regOwner.json().user.id;
    const { team: seededTeam } = await createTeamWithDefaultSprint(
      built.ctx.db,
      {
        ownerUserId,
        teamName: '默认团队',
        seedWelcomeData: true,
        locale: 'zh-CN',
      },
    );
    teamId = seededTeam.id;
    const setActiveRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/active-team',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { teamId },
    });
    assert.equal(setActiveRes.statusCode, 200, setActiveRes.body);

    // Invite Backend (陈墨), Frontend (林知夏), and Offline QA (沈清)
    const inviteAndLogin = async (email: string, displayName: string) => {
      const inv = await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/members`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          email,
          displayName,
          password: 'password123',
          role: 'member',
        },
      });
      assert.equal(inv.statusCode, 201, inv.body);
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password: 'password123' },
      });
      assert.equal(login.statusCode, 200, login.body);
      const setCookie = login.headers['set-cookie'];
      const cookie = (
        Array.isArray(setCookie) ? setCookie[0] : (setCookie ?? '')
      ).split(';')[0];
      return {
        token: login.json().token as string,
        cookie,
        userId: login.json().user.id as string,
      };
    };

    const be = await inviteAndLogin('be@tboat.reqtest', '陈墨');
    backendToken = be.token;
    backendCookie = be.cookie;
    backendUserId = be.userId;

    const fe = await inviteAndLogin('fe@tboat.reqtest', '林知夏');
    frontendToken = fe.token;
    frontendUserId = fe.userId;

    const qa = await inviteAndLogin('qa@tboat.reqtest', '沈清');
    offlineQaToken = qa.token;
    offlineQaUserId = qa.userId;
  });

  after(async () => {
    if (app) {
      await app.close();
    }
  });

  it('1. Sprints CRUD lifecycle & default active sprint bootstrap', async () => {
    const listRes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/sprints`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(listRes.statusCode, 200);
    const list = listRes.json().sprints;
    assert.equal(list.length, 1);
    assert.equal(list[0].name, '当前迭代');
    assert.equal(list[0].status, 'active');

    // Create a new sprint v2.4
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/sprints`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        name: 'v2.4 迭代',
        goal: '上线积分商城与契约变更闭环通知',
        status: 'active',
        startDate: '2026-12-09',
        endDate: '2026-12-20',
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    activeSprintId = createRes.json().sprint.id;

    // Update & delete a planned sprint
    const plannedRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/sprints`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { name: 'v2.5 规划', status: 'planned' },
    });
    assert.equal(plannedRes.statusCode, 201);
    const plannedId = plannedRes.json().sprint.id as string;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/sprints/${plannedId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { name: 'v2.5 迭代', status: 'completed' },
    });
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.json().sprint.name, 'v2.5 迭代');
    assert.equal(patchRes.json().sprint.status, 'completed');

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sprints/${plannedId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().ok, true);
  });

  it('2. Emergent parallel active stages, real-time WebSocket push (query & cookie auth), contract_change vs non-forcing stage_complete handoff, and zero project fields', async () => {
    // Reject unauthorized WS connection with 4401
    const unauthCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}/api/v1/ws/notifications`);
      ws.on('close', (code) => resolve(code));
    });
    assert.equal(unauthCode, 4401);

    // Connect Frontend (query token auth) & Backend (Cookie auth) to real WS endpoint
    const feEvents: WsNotificationEvent[] = [];
    const beEvents: WsNotificationEvent[] = [];

    const feWs = new WebSocket(
      `${wsBaseUrl}/api/v1/ws/notifications?token=${encodeURIComponent(frontendToken)}&teamId=${encodeURIComponent(teamId)}`,
    );
    const beWs = new WebSocket(
      `${wsBaseUrl}/api/v1/ws/notifications?teamId=${encodeURIComponent(teamId)}`,
      { headers: { cookie: backendCookie } },
    );

    await Promise.all([
      new Promise<void>((res, rej) => {
        feWs.once('open', () => res());
        feWs.once('error', rej);
      }),
      new Promise<void>((res, rej) => {
        beWs.once('open', () => res());
        beWs.once('error', rej);
      }),
    ]);

    feWs.on('message', (data) => {
      feEvents.push(WsNotificationEventSchema.parse(JSON.parse(data.toString())));
    });
    beWs.on('message', (data) => {
      beEvents.push(WsNotificationEventSchema.parse(JSON.parse(data.toString())));
    });

    try {
      // Verify ping/pong heartbeat on both token-auth and cookie-auth WS connections
      feWs.send(JSON.stringify({ type: 'ping' }));
      beWs.send(JSON.stringify({ type: 'ping' }));
      const [fePong, bePong] = await Promise.all([
        waitForWsEvent(feEvents, (e) => e.type === 'pong'),
        waitForWsEvent(beEvents, (e) => e.type === 'pong'),
      ]);
      assert.equal(fePong.type, 'pong');
      assert.equal(bePong.type, 'pong');

      // Create requirement (auto-assigns REQ-2 since onboarding REQ-1 exists)
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/requirements`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          sprintId: activeSprintId,
          title: '积分商城兑换与订单闭环',
          prdContent: '## 目标\n支持用户使用积分兑换商品，前后端并行开发。',
          prdLinks: [{ title: 'PRD 文档', url: 'https://docs.example.com/points' }],
          priority: 'urgent',
        },
      });
      assert.equal(createRes.statusCode, 201, createRes.body);
      const req = RequirementSchema.parse(createRes.json().requirement);
      assert.equal(req.code, 'REQ-2');
      // Explicitly verify NO project binding fields on Requirement entity
      assert.equal('projectId' in req, false);
      assert.equal('projectIds' in req, false);
      assert.equal('projects' in req, false);

      // Verify online WS clients received requirement_updated
      const createdWsEv = await waitForWsEvent(
        feEvents,
        (e) =>
          e.type === 'requirement_updated' &&
          e.requirementId === req.id &&
          e.action === 'created',
      );
      assert.equal(createdWsEv.type, 'requirement_updated');

      // Configure custom stages with BOTH Backend & Frontend simultaneously `active` (emergent parallel!)
      // and Offline QA as `pending`
      const putStagesRes = await app.inject({
        method: 'PUT',
        url: `/api/v1/requirements/${req.id}/stages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          stages: [
            { name: '方案', status: 'done', assigneeUserId: ownerUserId },
            {
              name: '后端',
              status: 'active',
              assigneeUserId: backendUserId,
              handoffPromptHint: '重点列出 REST 接口路径、错误码与测试账号',
            },
            { name: '前端', status: 'active', assigneeUserId: frontendUserId },
            { name: '测试', status: 'pending', assigneeUserId: offlineQaUserId },
          ],
        },
      });
      assert.equal(putStagesRes.statusCode, 200, putStagesRes.body);
      const updatedReq = putStagesRes.json().requirement;
      assert.equal(updatedReq.boardStatus, 'in_progress');
      const activeStages = updatedReq.stages.filter(
        (s: { status: string }) => s.status === 'active',
      );
      assert.equal(activeStages.length, 2);
      assert.deepEqual(
        activeStages.map((s: { name: string }) => s.name),
        ['后端', '前端'],
      );
      assert.equal('projectId' in updatedReq.stages[1], false);
      assert.equal('projectIds' in updatedReq.stages[1], false);

      const backendStageId = updatedReq.stages[1].id as string;
      const frontendStageId = updatedReq.stages[2].id as string;
      const qaStageId = updatedReq.stages[3].id as string;

      // Both online Backend and Frontend immediately received stage_activated notifications over WS!
      await Promise.all([
        waitForWsEvent(
          beEvents,
          (e) =>
            e.type === 'notification_created' &&
            e.notification.kind === 'stage_activated' &&
            e.notification.stageId === backendStageId,
        ),
        waitForWsEvent(
          feEvents,
          (e) =>
            e.type === 'notification_created' &&
            e.notification.kind === 'stage_activated' &&
            e.notification.stageId === frontendStageId,
        ),
      ]);

      // Backend creates 2 multi-tab sessions for its requirement
      const tab1 = await app.inject({
        method: 'POST',
        url: '/api/v1/sessions',
        headers: { authorization: `Bearer ${backendToken}` },
        payload: {
          teamId,
          requirementId: req.id,
          requirementStageId: backendStageId,
          title: '商品兑换接口',
        },
      });
      const tab2 = await app.inject({
        method: 'POST',
        url: '/api/v1/sessions',
        headers: { authorization: `Bearer ${backendToken}` },
        payload: {
          teamId,
          requirementId: req.id,
          requirementStageId: backendStageId,
          title: '积分流水事务',
        },
      });
      assert.equal(tab1.statusCode, 201);
      assert.equal(tab2.statusCode, 201);
      assert.equal(tab1.json().session.tabOrder, 0);
      assert.equal(tab2.json().session.tabOrder, 1);

      // Secret-containing handoff MUST be blocked (422)
      const secretHandoff = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${backendStageId}/handoff`,
        headers: { authorization: `Bearer ${backendToken}` },
        payload: {
          toStageId: frontendStageId,
          handoffKind: 'contract_change',
          markdownContent: 'Use token sk-proj-1234567890abcdefghijklmnop1234567890',
        },
      });
      assert.equal(secretHandoff.statusCode, 422);
      assert.equal(secretHandoff.json().error, 'secret_scan_failed');

      // Contract / dev change push (handoffKind: 'contract_change' / syncOnly: true):
      // keeps Backend active, creates pending contract_change notification for Frontend, broadcasts contract_change_pushed
      const changeHandoffRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${backendStageId}/handoff`,
        headers: { authorization: `Bearer ${backendToken}` },
        payload: {
          toStageId: frontendStageId,
          handoffKind: 'contract_change',
          markdownContent:
            '## 接口草案 v1\n- `POST /api/v1/points/redeem` `{ itemId, quantity }`\n- 错误码 `INSUFFICIENT_POINTS`',
          gitRefs: [
            {
              branch: 'tboat/req-2',
              commitSha: '1111aaaa',
              changedFiles: ['src/routes/points.ts'],
            },
          ],
          generatedByAgentKind: 'codex',
        },
      });
      assert.equal(changeHandoffRes.statusCode, 201, changeHandoffRes.body);
      assert.equal(changeHandoffRes.json().handoff.version, 1);
      assert.equal(changeHandoffRes.json().handoff.handoffKind, 'contract_change');
      assert.equal(changeHandoffRes.json().handoff.syncOnly, true);
      assert.equal(changeHandoffRes.json().syncMemoryId, null);
      assert.equal(changeHandoffRes.json().handoff.syncMemoryId, null);
      assert.equal(
        changeHandoffRes.json().requirement.stages.find(
          (s: { id: string }) => s.id === backendStageId,
        ).status,
        'active',
      );

      // Verify Frontend receives contract_change (actionStatus: 'pending') & contract_change_pushed over WebSocket
      const [feChangeEv, feWsUpdatedEv] = await Promise.all([
        waitForWsEvent(
          feEvents,
          (e) =>
            e.type === 'notification_created' &&
            e.notification.kind === 'contract_change' &&
            e.notification.handoffId === changeHandoffRes.json().handoff.id,
        ),
        waitForWsEvent(
          feEvents,
          (e) =>
            e.type === 'requirement_updated' &&
            e.requirementId === req.id &&
            e.action === 'contract_change_pushed',
        ),
      ]);
      assert.equal(feChangeEv.type, 'notification_created');
      if (feChangeEv.type === 'notification_created') {
        assert.equal(feChangeEv.notification.actionStatus, 'pending');
        // Resolve it as ignored here so REQ-2 doesn't interfere with later tests
        const resolveIgnore = await app.inject({
          method: 'POST',
          url: `/api/v1/notifications/${feChangeEv.notification.id}/action`,
          headers: { authorization: `Bearer ${frontendToken}` },
          payload: { action: 'ignore' },
        });
        assert.equal(resolveIgnore.statusCode, 200, resolveIgnore.body);
      }
      assert.equal(feWsUpdatedEv.type, 'requirement_updated');

      // Verify Frontend stage context contains PRD + upstream handoff + rendered markdown
      const feContextRes = await app.inject({
        method: 'GET',
        url: `/api/v1/requirements/${req.id}/stages/${frontendStageId}/context`,
        headers: { authorization: `Bearer ${frontendToken}` },
      });
      assert.equal(feContextRes.statusCode, 200, feContextRes.body);
      const feContext = feContextRes.json();
      assert.equal(feContext.upstreamHandoffs.length, 1);
      assert.ok(
        feContext.upstreamHandoffs[0].markdownContent.includes('INSUFFICIENT_POINTS'),
      );
      assert.ok(feContext.renderedContextMarkdown.includes('积分商城兑换与订单闭环'));

      // Stage completion handoff (stage_complete): Backend -> Offline QA
      // Backend becomes 'done', Frontend stays 'active', and Offline QA MUST STAY 'pending' (NEVER force-activated!)
      const serialHandoffRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${backendStageId}/handoff`,
        headers: { authorization: `Bearer ${backendToken}` },
        payload: {
          toStageId: qaStageId,
          handoffKind: 'stage_complete',
          syncOnly: false,
          markdownContent:
            '## 后端完成交付\n全部单测通过，请 QA 在测试环境验证兑换幂等性。',
          gitRefs: [
            {
              branch: 'tboat/req-2',
              commitSha: '2222bbbb',
              changedFiles: ['src/routes/points.ts', 'test/points.test.ts'],
            },
          ],
        },
      });
      assert.equal(serialHandoffRes.statusCode, 201, serialHandoffRes.body);
      assert.equal(serialHandoffRes.json().handoff.handoffKind, 'stage_complete');
      const afterSerial = serialHandoffRes.json().requirement;
      assert.equal(
        afterSerial.stages.find((s: { id: string }) => s.id === backendStageId).status,
        'done',
      );
      assert.equal(
        afterSerial.stages.find((s: { id: string }) => s.id === frontendStageId).status,
        'active',
      );
      assert.equal(
        afterSerial.stages.find((s: { id: string }) => s.id === qaStageId).status,
        'pending',
      );
      assert.equal(serialHandoffRes.json().notifications.length, 1);
      assert.equal(serialHandoffRes.json().notifications[0].kind, 'handoff_received');
      assert.equal(serialHandoffRes.json().notifications[0].actionStatus, 'none');

      // Stage handoffs are decoupled from memories: syncMemoryId stays null and no requirement_handoff memory is created
      assert.equal(serialHandoffRes.json().syncMemoryId, null);
      assert.equal(serialHandoffRes.json().handoff.syncMemoryId, null);
      const handoffMemListRes = await app.inject({
        method: 'GET',
        url: `/api/v1/memories?teamId=${teamId}&sourceType=requirement_handoff`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(handoffMemListRes.statusCode, 200);
      assert.equal(handoffMemListRes.json().memories.length, 0);
    } finally {
      feWs.close();
      beWs.close();
    }
  });

  it('3. Offline recipient never misses tasks: entity persistence + /requirements/sync + /notifications read/read-all', async () => {
    const syncRes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/requirements/sync`,
      headers: { authorization: `Bearer ${offlineQaToken}` },
    });
    assert.equal(syncRes.statusCode, 200, syncRes.body);
    const synced = RequirementSyncResponseSchema.parse(syncRes.json());
    assert.ok(synced.activeSprint);
    assert.ok(synced.sprints.length >= 2);
    assert.ok(synced.myRequirements.some((r) => r.code === 'REQ-2'));
    assert.ok(synced.unreadCount >= 2);
    assert.ok(
      synced.unreadNotifications.some((n) => n.kind === 'stage_assigned'),
    );
    assert.ok(
      synced.unreadNotifications.some((n) => n.kind === 'handoff_received'),
    );

    const notifListRes = await app.inject({
      method: 'GET',
      url: `/api/v1/notifications?teamId=${teamId}&unreadOnly=true`,
      headers: { authorization: `Bearer ${offlineQaToken}` },
    });
    assert.equal(notifListRes.statusCode, 200);
    const notifList = notifListRes.json();
    assert.equal(notifList.unreadCount, synced.unreadCount);

    const firstNotifId = notifList.notifications[0].id as string;
    const readOneRes = await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${firstNotifId}/read`,
      headers: { authorization: `Bearer ${offlineQaToken}` },
    });
    assert.equal(readOneRes.statusCode, 200);
    assert.ok(readOneRes.json().notification.readAt);
    assert.equal(readOneRes.json().unreadCount, synced.unreadCount - 1);

    const readAllRes = await app.inject({
      method: 'POST',
      url: '/api/v1/notifications/read-all',
      headers: { authorization: `Bearer ${offlineQaToken}` },
      payload: { teamId },
    });
    assert.equal(readAllRes.statusCode, 200);
    assert.equal(readAllRes.json().ok, true);
    assert.equal(readAllRes.json().unreadCount, 0);

    const syncAfter = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/requirements/sync`,
      headers: { authorization: `Bearer ${offlineQaToken}` },
    });
    assert.equal(syncAfter.statusCode, 200);
    assert.equal(syncAfter.json().unreadCount, 0);
    assert.ok(
      syncAfter
        .json()
        .myRequirements.some((r: { code: string }) => r.code === 'REQ-2'),
    );
  });

  it('4. Promote direct project session to requirement: Stage 1 done (or active on syncOnly), Stage 2 stays pending with handoff_received', async () => {
    const directSessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { authorization: `Bearer ${backendToken}` },
      payload: {
        teamId,
        title: '修复订单回调签名校验边界 Bug',
        mode: 'direct',
      },
    });
    assert.equal(directSessRes.statusCode, 201);
    const directSessionId = directSessRes.json().session.id as string;

    await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${directSessionId}/messages`,
      headers: { authorization: `Bearer ${backendToken}` },
      payload: { content: '已定位空 body 时 HMAC 校验异常，补完修复需要前端一起回归。' },
    });

    const promoteRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${directSessionId}/promote-to-requirement`,
      headers: { authorization: `Bearer ${backendToken}` },
      payload: {
        sprintId: activeSprintId,
        currentStageName: '后端修复',
        nextStageName: '前端回归',
        nextAssigneeUserId: frontendUserId,
        handoffMarkdown: '## 修复交接\n已修复回调签名空 body 校验，请前端回归支付页。',
        gitRefs: [
          {
            branch: 'tboat/req-3',
            changedFiles: ['src/payment/signature.ts'],
          },
        ],
      },
    });
    assert.equal(promoteRes.statusCode, 201, promoteRes.body);
    const promoted = promoteRes.json();
    assert.equal(promoted.requirement.code, 'REQ-3');
    assert.equal(promoted.requirement.boardStatus, 'in_progress');
    assert.equal(promoted.requirement.stages.length, 2);
    assert.equal(promoted.requirement.stages[0].status, 'done');
    // CRITICAL: Stage 2 starts as 'pending', NOT force-activated!
    assert.equal(promoted.requirement.stages[1].status, 'pending');
    assert.equal(promoted.requirement.stages[1].assigneeUserId, frontendUserId);
    assert.equal(promoted.session.requirementId, promoted.requirement.id);
    assert.equal(
      promoted.session.requirementStageId,
      promoted.requirement.stages[0].id,
    );
    assert.equal(promoted.handoff.version, 1);
    assert.equal(promoted.handoff.handoffKind, 'stage_complete');
    assert.equal(promoted.notifications.length, 1);
    assert.equal(promoted.notifications[0].recipientUserId, frontendUserId);
    assert.equal(promoted.notifications[0].kind, 'handoff_received');
    assert.equal(promoted.notifications[0].actionStatus, 'none');
  });

  it('5. Dual-perspective separation: all stages start pending (boardStatus=todo), strict isRequirementMine, non-forcing completion handoff, emergent parallelism & reopening done stages via /start', async () => {
    const beEvents: WsNotificationEvent[] = [];
    const feEvents: WsNotificationEvent[] = [];

    const beWs = new WebSocket(
      `${wsBaseUrl}/api/v1/ws/notifications?token=${encodeURIComponent(backendToken)}&teamId=${encodeURIComponent(teamId)}`,
    );
    const feWs = new WebSocket(
      `${wsBaseUrl}/api/v1/ws/notifications?token=${encodeURIComponent(frontendToken)}&teamId=${encodeURIComponent(teamId)}`,
    );

    await Promise.all([
      new Promise<void>((res, rej) => {
        beWs.once('open', () => res());
        beWs.once('error', rej);
      }),
      new Promise<void>((res, rej) => {
        feWs.once('open', () => res());
        feWs.once('error', rej);
      }),
    ]);

    beWs.on('message', (data) => {
      beEvents.push(WsNotificationEventSchema.parse(JSON.parse(data.toString())));
    });
    feWs.on('message', (data) => {
      feEvents.push(WsNotificationEventSchema.parse(JSON.parse(data.toString())));
    });

    try {
      // (a) Create `后端 -> 前端 -> 测试` (with omitted status & pending status):
      //     NEVER auto-activates stage 0! All non-skipped stages stay 'pending' and boardStatus is 'todo'!
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/requirements`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          sprintId: activeSprintId,
          title: '双视角与自然并行实测需求',
          stages: [
            { name: '跳过前置', status: 'skipped', assigneeUserId: ownerUserId },
            { name: '后端', assigneeUserId: backendUserId },
            { name: '前端', status: 'pending', assigneeUserId: frontendUserId },
            { name: '测试', assigneeUserId: offlineQaUserId },
          ],
        },
      });
      assert.equal(createRes.statusCode, 201, createRes.body);
      const req = RequirementSchema.parse(createRes.json().requirement);
      assert.equal(req.boardStatus, 'todo');
      assert.deepEqual(
        req.stages.map((s) => [s.name, s.position, s.status]),
        [
          ['跳过前置', 0, 'skipped'],
          ['后端', 1, 'pending'],
          ['前端', 2, 'pending'],
          ['测试', 3, 'pending'],
        ],
      );

      // Verify flow summary & personal perspectives right after creation
      const flow0 = deriveRequirementFlowSummary(req.stages);
      assert.equal(flow0.status, 'todo');
      assert.equal(flow0.activeStages.length, 0);
      assert.equal(flow0.completedStages.length, 0);
      assert.equal(flow0.nextPendingStage?.name, '后端');

      const bePersp0 = deriveMyRequirementPerspective(req, backendUserId);
      assert.equal(bePersp0.isAssignedToMe, true);
      assert.equal(bePersp0.myStatus, 'todo');
      assert.equal(bePersp0.primaryStage?.name, '后端');
      assert.equal(bePersp0.hasUpstreamHandoff, false);

      // (b) Strict isRequirementMine: if a requirement has stages and ownerUserId is NOT assigned to any stage,
      //     it MUST NOT pollute owner's `myRequirements`, while a 0-stage requirement DOES fallback to owner/creator!
      const nonAssignedReqRes = await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/requirements`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          sprintId: activeSprintId,
          title: 'PM 创建但未指派给 PM 的研发需求',
          stages: [
            { name: '后端', assigneeUserId: backendUserId },
            { name: '前端', assigneeUserId: frontendUserId },
          ],
        },
      });
      assert.equal(nonAssignedReqRes.statusCode, 201);
      const nonAssignedReqId = nonAssignedReqRes.json().requirement.id as string;

      const stagelessReqRes = await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/requirements`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          sprintId: activeSprintId,
          title: '尚无阶段的 PM 草稿需求',
        },
      });
      assert.equal(stagelessReqRes.statusCode, 201);
      const stagelessReqId = stagelessReqRes.json().requirement.id as string;

      const ownerMineRes = await app.inject({
        method: 'GET',
        url: `/api/v1/teams/${teamId}/requirements/sync`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(ownerMineRes.statusCode, 200);
      const ownerSynced = RequirementSyncResponseSchema.parse(ownerMineRes.json());
      assert.equal(
        ownerSynced.myRequirements.some((r) => r.id === nonAssignedReqId),
        false,
      );
      assert.equal(
        ownerSynced.myRequirements.some((r) => r.id === stagelessReqId),
        true,
      );
      assert.equal(
        deriveMyRequirementPerspective(
          nonAssignedReqRes.json().requirement,
          ownerUserId,
        ).isAssignedToMe,
        false,
      );

      const skippedStageId = req.stages[0].id;
      const backendStageId = req.stages[1].id;
      const frontendStageId = req.stages[2].id;
      const qaStageId = req.stages[3].id;

      // Starting a skipped stage is rejected with 409
      const skippedStartRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${skippedStageId}/start`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(skippedStartRes.statusCode, 409);

      // (c) Backend starts working -> Backend becomes 'active', requirement becomes 'in_progress' (后端进行中)
      const startBeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${backendStageId}/start`,
        headers: { authorization: `Bearer ${backendToken}` },
      });
      assert.equal(startBeRes.statusCode, 200, startBeRes.body);
      const afterStartBe = StartRequirementStageResponseSchema.parse(
        startBeRes.json(),
      );
      assert.equal(afterStartBe.stage.status, 'active');
      assert.equal(afterStartBe.requirement.boardStatus, 'in_progress');

      await waitForWsEvent(
        feEvents,
        (e) =>
          e.type === 'requirement_updated' &&
          e.requirementId === req.id &&
          e.action === 'stage_started' &&
          e.boardStatus === 'in_progress',
      );

      assert.equal(
        deriveMyRequirementPerspective(afterStartBe.requirement, backendUserId)
          .myStatus,
        'in_progress',
      );
      assert.equal(
        deriveMyRequirementPerspective(afterStartBe.requirement, frontendUserId)
          .myStatus,
        'todo',
      );

      // (d) Emergent parallelism: Frontend starts its 'pending' stage BEFORE Backend finishes!
      //     Now BOTH Backend & Frontend are 'active' simultaneously (`后端进行中 · 前端进行中`)!
      const startFeParallelRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${frontendStageId}/start`,
        headers: { authorization: `Bearer ${frontendToken}` },
      });
      assert.equal(startFeParallelRes.statusCode, 200, startFeParallelRes.body);
      const parallelReq = RequirementSchema.parse(
        startFeParallelRes.json().requirement,
      );
      const parallelFlow = deriveRequirementFlowSummary(parallelReq.stages);
      assert.deepEqual(
        parallelFlow.activeStages.map((s) => s.name),
        ['后端', '前端'],
      );

      // PUT /stages intentionally preserves existing stage statuses (members must use flow commands)
      const putStagesPreservesStatus = await app.inject({
        method: 'PUT',
        url: `/api/v1/requirements/${req.id}/stages`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          stages: [
            { id: skippedStageId, name: '跳过前置', position: 0, status: 'skipped', assigneeUserId: ownerUserId },
            { id: backendStageId, name: '后端', position: 1, status: 'active', assigneeUserId: backendUserId },
            { id: frontendStageId, name: '前端', position: 2, status: 'pending', assigneeUserId: frontendUserId },
            { id: qaStageId, name: '测试', position: 3, status: 'pending', assigneeUserId: offlineQaUserId },
          ],
        },
      });
      assert.equal(putStagesPreservesStatus.statusCode, 200);
      assert.equal(
        putStagesPreservesStatus
          .json()
          .requirement.stages.find((s: { id: string }) => s.id === frontendStageId)?.status,
        'active',
      );

      // Reset Frontend back to pending via explicit PATCH /status flow command to test non-forcing handoff onto a pending stage
      const resetFePending = await app.inject({
        method: 'PATCH',
        url: `/api/v1/requirements/${req.id}/stages/${frontendStageId}/status`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { status: 'pending' },
      });
      assert.equal(resetFePending.statusCode, 200, resetFePending.body);

      // (e) Backend completes & hands off (omitting toStageId -> auto-resolves immediate next non-skipped stage `前端`):
      //     Backend -> 'done' (for Backend: myStatus = 'done');
      //     CRITICAL: Frontend MUST stay 'pending' (for Frontend: myStatus = 'todo', hasUpstreamHandoff = true; flow = 后端已完成 · 前端待开始)!
      const beCompleteRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${backendStageId}/handoff`,
        headers: { authorization: `Bearer ${backendToken}` },
        payload: {
          markdownContent: '## 后端接口已完成\n请前端对接订单创建与查询接口。',
        },
      });
      assert.equal(beCompleteRes.statusCode, 201, beCompleteRes.body);
      const afterBeComplete = RequirementSchema.parse(
        beCompleteRes.json().requirement,
      );
      assert.equal(beCompleteRes.json().handoff.toStageId, frontendStageId);
      assert.equal(beCompleteRes.json().handoff.handoffKind, 'stage_complete');
      assert.equal(afterBeComplete.boardStatus, 'in_progress');
      assert.deepEqual(
        afterBeComplete.stages.map((s) => [s.name, s.status]),
        [
          ['跳过前置', 'skipped'],
          ['后端', 'done'],
          ['前端', 'pending'],
          ['测试', 'pending'],
        ],
      );

      // Frontend received handoff_received over WS while still 'pending'
      await waitForWsEvent(
        feEvents,
        (e) =>
          e.type === 'notification_created' &&
          e.notification.requirementId === req.id &&
          e.notification.stageId === frontendStageId &&
          e.notification.kind === 'handoff_received',
      );

      const bePerspDone = deriveMyRequirementPerspective(
        afterBeComplete,
        backendUserId,
      );
      assert.equal(bePerspDone.myStatus, 'done');

      const fePerspReady = deriveMyRequirementPerspective(
        afterBeComplete,
        frontendUserId,
      );
      assert.equal(fePerspReady.myStatus, 'todo');
      assert.equal(fePerspReady.hasUpstreamHandoff, true);

      const flowWaitingFe = deriveRequirementFlowSummary(afterBeComplete.stages);
      assert.deepEqual(
        flowWaitingFe.completedStages.map((s) => s.name),
        ['后端'],
      );
      assert.equal(flowWaitingFe.activeStages.length, 0);
      assert.equal(flowWaitingFe.nextPendingStage?.name, '前端');

      // (f) Frontend starts & finishes -> QA starts & finishes -> boardStatus becomes 'done'
      await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${frontendStageId}/start`,
        headers: { authorization: `Bearer ${frontendToken}` },
      });
      const feCompleteRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${frontendStageId}/handoff`,
        headers: { authorization: `Bearer ${frontendToken}` },
        payload: {
          markdownContent: '前端联调完成，移交测试验收。',
        },
      });
      assert.equal(feCompleteRes.statusCode, 201);
      assert.equal(
        feCompleteRes.json().requirement.stages.find(
          (s: { id: string }) => s.id === qaStageId,
        ).status,
        'pending',
      );

      const qaFinishRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${qaStageId}/handoff`,
        headers: { authorization: `Bearer ${offlineQaToken}` },
        payload: {
          markdownContent: '测试全部通过。',
        },
      });
      assert.equal(qaFinishRes.statusCode, 201);
      assert.equal(qaFinishRes.json().requirement.boardStatus, 'done');

      // (g) Reopening a 'done' stage via POST /stages/:stageId/start MUST succeed (200, NOT 409!)
      //     and recompute requirement boardStatus back from 'done' -> 'in_progress'!
      const reopenRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${frontendStageId}/start`,
        headers: { authorization: `Bearer ${frontendToken}` },
      });
      assert.equal(reopenRes.statusCode, 200, reopenRes.body);
      const reopened = StartRequirementStageResponseSchema.parse(
        reopenRes.json(),
      );
      assert.equal(reopened.stage.status, 'active');
      assert.equal(reopened.requirement.boardStatus, 'in_progress');
    } finally {
      beWs.close();
      feWs.close();
    }
  });

  it('6. Closed-loop contract_change workflow: multi-stage toStageIds, read-all preservation in /sync, POST /notifications/:id/action (apply auto-reopens done/pending stage vs ignore), and single-account self-test', async () => {
    const feEvents: WsNotificationEvent[] = [];
    const feWs = new WebSocket(
      `${wsBaseUrl}/api/v1/ws/notifications?token=${encodeURIComponent(frontendToken)}&teamId=${encodeURIComponent(teamId)}`,
    );
    await new Promise<void>((res, rej) => {
      feWs.once('open', () => res());
      feWs.once('error', rej);
    });
    feWs.on('message', (data) => {
      feEvents.push(WsNotificationEventSchema.parse(JSON.parse(data.toString())));
    });

    try {
      // 1. Create a fully completed requirement (`后端: done -> 前端: done -> 测试: done`, boardStatus = 'done')
      const createRes = await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/requirements`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          sprintId: activeSprintId,
          title: '已完成需求的契约变更重开闭环',
          stages: [
            { name: '后端', status: 'done', assigneeUserId: backendUserId },
            { name: '前端', status: 'done', assigneeUserId: frontendUserId },
            { name: '测试', status: 'done', assigneeUserId: offlineQaUserId },
          ],
        },
      });
      assert.equal(createRes.statusCode, 201, createRes.body);
      const doneReq = RequirementSchema.parse(createRes.json().requirement);
      assert.equal(doneReq.boardStatus, 'done');
      const [beStage, feStage, qaStage] = doneReq.stages;

      // Create a Frontend session Tab that Frontend will later select when applying the contract change
      const feTabRes = await app.inject({
        method: 'POST',
        url: '/api/v1/sessions',
        headers: { authorization: `Bearer ${frontendToken}` },
        payload: {
          teamId,
          requirementId: doneReq.id,
          requirementStageId: feStage.id,
          title: '前端订单页会话 Tab 1',
        },
      });
      assert.equal(feTabRes.statusCode, 201);
      const feSessionId = feTabRes.json().session.id as string;

      // 2. Backend pushes a contract_change to BOTH Frontend & QA (`toStageIds: [feStage.id, qaStage.id]`):
      //    MUST NOT mutate any stage status on send (all 3 stay 'done', boardStatus stays 'done')!
      const pushChangeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${doneReq.id}/stages/${beStage.id}/handoff`,
        headers: { authorization: `Bearer ${backendToken}` },
        payload: {
          handoffKind: 'contract_change',
          toStageIds: [feStage.id, qaStage.id],
          markdownContent:
            '## 契约变更 v1\n字段 `totalPrice` 已改为 `amountCents`（整型分），请前端与测试同步调整 Mock 与断言。',
          gitRefs: [
            {
              branch: 'tboat/contract-v1',
              commitSha: 'abcd9999',
              changedFiles: ['packages/protocol/src/orders.ts'],
            },
          ],
        },
      });
      assert.equal(pushChangeRes.statusCode, 201, pushChangeRes.body);
      const pushedReq = RequirementSchema.parse(
        pushChangeRes.json().requirement,
      );
      assert.equal(pushedReq.boardStatus, 'done');
      assert.deepEqual(
        pushedReq.stages.map((s) => s.status),
        ['done', 'done', 'done'],
      );
      assert.equal(pushChangeRes.json().handoff.handoffKind, 'contract_change');
      assert.equal(pushChangeRes.json().handoff.syncOnly, true);
      assert.equal(pushChangeRes.json().notifications.length, 2);

      const feChangeNotif = pushChangeRes
        .json()
        .notifications.find(
          (n: { stageId: string }) => n.stageId === feStage.id,
        );
      const qaChangeNotif = pushChangeRes
        .json()
        .notifications.find(
          (n: { stageId: string }) => n.stageId === qaStage.id,
        );
      assert.ok(feChangeNotif);
      assert.ok(qaChangeNotif);
      assert.equal(feChangeNotif.kind, 'contract_change');
      assert.equal(feChangeNotif.actionStatus, 'pending');
      assert.equal(
        feChangeNotif.payload.markdownContent.includes('amountCents'),
        true,
      );

      // 3. Frontend clicks "Mark All Read" (`POST /api/v1/notifications/read-all`):
      //    marks read_at = NOW() (unreadCount -> 0), BUT preserves action_status = 'pending' so `/requirements/sync` STILL surfaces it!
      const feReadAll = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/read-all',
        headers: { authorization: `Bearer ${frontendToken}` },
        payload: { teamId },
      });
      assert.equal(feReadAll.statusCode, 200);
      assert.equal(feReadAll.json().unreadCount, 0);

      const feSyncAfterReadAll = await app.inject({
        method: 'GET',
        url: `/api/v1/teams/${teamId}/requirements/sync`,
        headers: { authorization: `Bearer ${frontendToken}` },
      });
      assert.equal(feSyncAfterReadAll.statusCode, 200);
      const feSynced = RequirementSyncResponseSchema.parse(
        feSyncAfterReadAll.json(),
      );
      const persistedPending = feSynced.unreadNotifications.find(
        (n) => n.id === feChangeNotif.id,
      );
      assert.ok(
        persistedPending,
        'Pending contract_change MUST remain visible in /requirements/sync even after read-all',
      );
      assert.ok(persistedPending.readAt);
      assert.equal(persistedPending.actionStatus, 'pending');

      const fePerspBeforeApply = deriveMyRequirementPerspective(
        pushedReq,
        frontendUserId,
        feSynced.unreadNotifications,
      );
      assert.equal(fePerspBeforeApply.myStatus, 'done');
      assert.equal(fePerspBeforeApply.hasPendingChange, true);
      assert.equal(fePerspBeforeApply.pendingChangeNotifications.length, 1);
      assert.equal(fePerspBeforeApply.primaryStage?.id, feStage.id);

      // 4. QA resolves its contract_change with `{ action: 'ignore' }`:
      //    sets actionStatus = 'ignored', actedAt != null, leaving QA stage 'done' and requirement 'done'!
      const qaIgnoreRes = await app.inject({
        method: 'POST',
        url: `/api/v1/notifications/${qaChangeNotif.id}/action`,
        headers: { authorization: `Bearer ${offlineQaToken}` },
        payload: { action: 'ignore' },
      });
      assert.equal(qaIgnoreRes.statusCode, 200, qaIgnoreRes.body);
      const qaIgnored = ResolveNotificationActionResponseSchema.parse(
        qaIgnoreRes.json(),
      );
      assert.equal(qaIgnored.notification.actionStatus, 'ignored');
      assert.ok(qaIgnored.notification.actedAt);
      assert.ok(qaIgnored.notification.readAt);
      assert.equal(qaIgnored.stage?.status, 'done');
      assert.equal(qaIgnored.requirement?.boardStatus, 'done');

      // 5. Frontend resolves its contract_change with `{ action: 'apply', sessionId: feSessionId }`:
      //    sets actionStatus = 'applied', actedAt != null, AUTOMATICALLY transitions Frontend stage 'done' -> 'active',
      //    recomputes requirement boardStatus 'done' -> 'in_progress', and broadcasts 'contract_change_applied'!
      const feApplyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/notifications/${feChangeNotif.id}/action`,
        headers: { authorization: `Bearer ${frontendToken}` },
        payload: { action: 'apply', sessionId: feSessionId },
      });
      assert.equal(feApplyRes.statusCode, 200, feApplyRes.body);
      const feApplied = ResolveNotificationActionResponseSchema.parse(
        feApplyRes.json(),
      );
      assert.equal(feApplied.notification.actionStatus, 'applied');
      assert.ok(feApplied.notification.actedAt);
      assert.equal(
        feApplied.notification.payload.appliedSessionId,
        feSessionId,
      );
      assert.equal(feApplied.stage?.id, feStage.id);
      assert.equal(feApplied.stage?.status, 'active');
      assert.equal(feApplied.requirement?.boardStatus, 'in_progress');
      assert.ok(feApplied.handoff);
      assert.equal(feApplied.handoff?.handoffKind, 'contract_change');

      const wsAppliedEv = await waitForWsEvent(
        feEvents,
        (e) =>
          e.type === 'requirement_updated' &&
          e.requirementId === doneReq.id &&
          e.action === 'contract_change_applied' &&
          e.boardStatus === 'in_progress',
      );
      assert.equal(wsAppliedEv.type, 'requirement_updated');

      // Subsequent /requirements/sync clears the resolved notification from unreadNotifications
      const feSyncAfterApply = await app.inject({
        method: 'GET',
        url: `/api/v1/teams/${teamId}/requirements/sync`,
        headers: { authorization: `Bearer ${frontendToken}` },
      });
      const feSyncedAfter = RequirementSyncResponseSchema.parse(
        feSyncAfterApply.json(),
      );
      assert.equal(
        feSyncedAfter.unreadNotifications.some(
          (n) => n.id === feChangeNotif.id,
        ),
        false,
      );
      const feReqNow = feSyncedAfter.requirements.find(
        (r) => r.id === doneReq.id,
      )!;
      const fePerspAfterApply = deriveMyRequirementPerspective(
        feReqNow,
        frontendUserId,
        feSyncedAfter.unreadNotifications,
      );
      assert.equal(fePerspAfterApply.hasPendingChange, false);
      assert.equal(fePerspAfterApply.myStatus, 'in_progress');

      // 6. Single-account self-testing + applying on a 'pending' stage:
      //    Both Backend & Frontend assigned to `backendUserId`! Pushing contract_change from Backend MUST still create notification for Frontend!
      const selfReqCreate = await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/requirements`,
        headers: { authorization: `Bearer ${backendToken}` },
        payload: {
          sprintId: activeSprintId,
          title: '单账号全栈自测契约变更',
          stages: [
            { name: '后端', assigneeUserId: backendUserId },
            { name: '前端', assigneeUserId: backendUserId },
          ],
        },
      });
      assert.equal(selfReqCreate.statusCode, 201);
      const selfReq = RequirementSchema.parse(selfReqCreate.json().requirement);
      assert.equal(selfReq.boardStatus, 'todo');
      const [selfBe, selfFe] = selfReq.stages;

      // Pushing contract_change while selfBe was 'pending' moves selfBe -> 'active', keeps selfFe -> 'pending',
      // and creates a pending contract_change notification EVEN THOUGH selfFe.assigneeUserId === backendUserId!
      const selfPushRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${selfReq.id}/stages/${selfBe.id}/handoff`,
        headers: { authorization: `Bearer ${backendToken}` },
        payload: {
          handoffKind: 'contract_change',
          markdownContent: '单人全栈自测：新增 `/api/v1/self-check` 契约。',
        },
      });
      assert.equal(selfPushRes.statusCode, 201, selfPushRes.body);
      assert.equal(selfPushRes.json().notifications.length, 1);
      const selfNotif = selfPushRes.json().notifications[0];
      assert.equal(selfNotif.recipientUserId, backendUserId);
      assert.equal(selfNotif.stageId, selfFe.id);
      assert.equal(selfNotif.kind, 'contract_change');
      assert.equal(selfNotif.actionStatus, 'pending');
      assert.equal(
        selfPushRes.json().requirement.stages.find(
          (s: { id: string }) => s.id === selfBe.id,
        ).status,
        'active',
      );
      assert.equal(
        selfPushRes.json().requirement.stages.find(
          (s: { id: string }) => s.id === selfFe.id,
        ).status,
        'pending',
      );

      // Applying that contract_change transitions 'pending' selfFe -> 'active'!
      const selfApplyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/notifications/${selfNotif.id}/action`,
        headers: { authorization: `Bearer ${backendToken}` },
        payload: { action: 'apply' },
      });
      assert.equal(selfApplyRes.statusCode, 200, selfApplyRes.body);
      const selfApplied = ResolveNotificationActionResponseSchema.parse(
        selfApplyRes.json(),
      );
      assert.equal(selfApplied.stage?.id, selfFe.id);
      assert.equal(selfApplied.stage?.status, 'active');
    } finally {
      feWs.close();
    }
  });

  it('7. Built-in editable starter templates: auto-seeded once per team, stay deleted if removed, plus full CRUD lifecycle', async () => {
    const initialRes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/requirement-templates`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(initialRes.statusCode, 200, initialRes.body);
    const initialParsed = RequirementTemplateListResponseSchema.parse(
      initialRes.json(),
    );
    assert.equal(initialParsed.templates.length, 3);
    const starterNames = initialParsed.templates.map((t) => t.name);
    assert.ok(
      starterNames.some((n) => n === 'Full-Stack Feature' || n === '全栈功能迭代'),
      `expected Full-Stack Feature starter template, got ${starterNames.join(', ')}`,
    );
    assert.ok(
      starterNames.some((n) => n === 'Bugfix Flow' || n === '缺陷排查修复'),
      `expected Bugfix Flow starter template, got ${starterNames.join(', ')}`,
    );
    assert.ok(
      starterNames.some((n) => n === 'Solo Quick Task' || n === '单人快速任务'),
      `expected Solo Quick Task starter template, got ${starterNames.join(', ')}`,
    );

    const badTplRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirement-templates`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        name: '非法成员模板',
        stages: [
          {
            name: '开发',
            stepIndex: 0,
            assigneeUserId: 'non-existent-member-id',
          },
        ],
      },
    });
    assert.equal(badTplRes.statusCode, 400);

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirement-templates`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        name: '核心版本交付流',
        description: '方案 -> 后端 -> 前端 -> 集成验收',
        stages: [
          {
            name: '方案评审',
            stepIndex: 0,
            assigneeUserId: ownerUserId,
            handoffPromptHint: '输出接口设计与数据表变更摘要',
          },
          {
            name: '后端实现',
            stepIndex: 1,
            assigneeUserIds: [backendUserId, frontendUserId],
          },
          {
            name: '前端实现',
            stepIndex: 2,
            assigneeUserId: frontendUserId,
          },
          {
            name: '集成验收',
            stepIndex: 3,
            assigneeUserId: offlineQaUserId,
          },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const createdTpl = RequirementTemplateSchema.parse(
      createRes.json().template,
    );
    assert.equal(createdTpl.name, '核心版本交付流');
    assert.equal(createdTpl.stages.length, 4);
    assert.deepEqual(createdTpl.stages[1]?.assigneeUserIds, [
      backendUserId,
      frontendUserId,
    ]);
    assert.equal(createdTpl.stages[1]?.assigneeUserId, backendUserId);
    assert.equal('projectId' in createdTpl, false);

    const listRes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/requirement-templates`,
      headers: { authorization: `Bearer ${backendToken}` },
    });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.json().templates.length, 4);

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/requirement-templates/${createdTpl.id}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        name: '极简三段研发流',
        description: '更新后的团队模板',
        stages: [
          { name: '后端', stepIndex: 0, assigneeUserId: backendUserId },
          { name: '前端', stepIndex: 1, assigneeUserId: frontendUserId },
          { name: '测试', stepIndex: 2, assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(patchRes.statusCode, 200, patchRes.body);
    const updatedTpl = RequirementTemplateSchema.parse(
      patchRes.json().template,
    );
    assert.equal(updatedTpl.name, '极简三段研发流');

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/requirement-templates/${createdTpl.id}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().ok, true);

    // Create a fresh team with zh-CN locale, verify 3 zh starter templates, delete ALL of them,
    // and verify they stay deleted (default_templates_seeded = true prevents re-seeding!)
    const freshTeamRes = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'accept-language': 'zh-CN',
      },
      payload: { name: 'Starter Template Team' },
    });
    assert.equal(freshTeamRes.statusCode, 201, freshTeamRes.body);
    const freshTeamId = freshTeamRes.json().team.id as string;

    const freshList1 = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${freshTeamId}/requirement-templates`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(freshList1.statusCode, 200);
    const freshTemplates = RequirementTemplateListResponseSchema.parse(
      freshList1.json(),
    ).templates;
    assert.equal(freshTemplates.length, 3);
    assert.ok(freshTemplates.some((t) => t.name === '全栈功能迭代'));
    assert.ok(freshTemplates.some((t) => t.name === '缺陷排查修复'));
    assert.ok(freshTemplates.some((t) => t.name === '单人快速任务'));

    for (const tpl of freshTemplates) {
      const rm = await app.inject({
        method: 'DELETE',
        url: `/api/v1/requirement-templates/${tpl.id}`,
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(rm.statusCode, 200);
    }

    const freshList2 = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${freshTeamId}/requirement-templates`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(freshList2.statusCode, 200);
    assert.equal(freshList2.json().templates.length, 0);
  });

  it('8. Idempotent DB schema upgrade adds stage_handoffs.handoff_kind and requirement_notifications.(action_status, acted_at) cleanly on pre-existing tables', async () => {
    const migDbName = 'tboat_req_step_mig_test';
    const adminSql = postgres(BASE_DB_URL, { max: 1, onnotice: () => {} });
    try {
      const exists = await adminSql`
        SELECT 1 FROM pg_database WHERE datname = ${migDbName}
      `;
      if (exists.length === 0) {
        await adminSql.unsafe(`CREATE DATABASE ${migDbName}`);
      }
    } finally {
      await adminSql.end({ timeout: 5 });
    }

    const migSql = postgres(deriveTestDbUrl(BASE_DB_URL, migDbName), {
      max: 1,
      onnotice: () => {},
    });
    try {
      await migSql.unsafe('DROP SCHEMA IF EXISTS public CASCADE');
      await migSql.unsafe('CREATE SCHEMA public');
      // Pre-existing DB without handoff_kind, action_status, acted_at, or step_index
      await migSql.unsafe(`
        CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, display_name TEXT NOT NULL, avatar_url TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, settings JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE sprints (id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, name TEXT NOT NULL, goal TEXT, status TEXT NOT NULL DEFAULT 'active', start_date TEXT, end_date TEXT, created_by_user_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE departments (id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, name TEXT NOT NULL, slug TEXT NOT NULL, description TEXT, created_by_user_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE sessions (id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, task_id TEXT, title TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'direct', trigger_mode TEXT NOT NULL DEFAULT 'auto', status TEXT NOT NULL DEFAULT 'active', created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, active_node_id TEXT, active_agent_kind TEXT NOT NULL DEFAULT 'codex', workspace_path TEXT, external_session_ref TEXT, private_knowledge_allowed BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE requirements (id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, sprint_id TEXT REFERENCES sprints(id) ON DELETE SET NULL, code TEXT NOT NULL, title TEXT NOT NULL, prd_content TEXT NOT NULL DEFAULT '', prd_links JSONB NOT NULL DEFAULT '[]'::jsonb, board_status TEXT NOT NULL DEFAULT 'review', priority TEXT NOT NULL DEFAULT 'medium', owner_user_id TEXT, department_id TEXT, group_session_id TEXT, position INTEGER NOT NULL DEFAULT 0, created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE requirement_stages (id TEXT PRIMARY KEY, requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', assignee_user_id TEXT, mandatory_skill_ids JSONB NOT NULL DEFAULT '[]'::jsonb, handoff_prompt_hint TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE stage_handoffs (id TEXT PRIMARY KEY, requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, from_stage_id TEXT NOT NULL REFERENCES requirement_stages(id) ON DELETE CASCADE, to_stage_id TEXT REFERENCES requirement_stages(id) ON DELETE SET NULL, version INTEGER NOT NULL DEFAULT 1, sync_only BOOLEAN NOT NULL DEFAULT FALSE, markdown_content TEXT NOT NULL, git_refs JSONB NOT NULL DEFAULT '[]'::jsonb, generated_by_agent_kind TEXT, confirmed_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE requirement_notifications (id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL, requirement_id TEXT REFERENCES requirements(id) ON DELETE CASCADE, stage_id TEXT REFERENCES requirement_stages(id) ON DELETE SET NULL, handoff_id TEXT REFERENCES stage_handoffs(id) ON DELETE SET NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', payload JSONB NOT NULL DEFAULT '{}'::jsonb, read_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());

        INSERT INTO users (id, email, password_hash, display_name) VALUES ('u1', 'u1@test', 'hash', 'U1');
        INSERT INTO teams (id, name, slug) VALUES ('t1', 'T1', 't1');
        INSERT INTO requirements (id, team_id, code, title, board_status, created_by_user_id) VALUES ('r1', 't1', 'REQ-1', 'Legacy Req', 'review', 'u1');
        INSERT INTO requirement_stages (id, requirement_id, team_id, name, position, status) VALUES
          ('s1', 'r1', 't1', '方案', 0, 'done'),
          ('s2', 'r1', 't1', '开发', 1, 'active'),
          ('s3', 'r1', 't1', '验收', 2, 'pending');
        INSERT INTO stage_handoffs (id, requirement_id, team_id, from_stage_id, to_stage_id, markdown_content, confirmed_by_user_id)
          VALUES ('h1', 'r1', 't1', 's1', 's2', 'legacy handoff', 'u1');
        INSERT INTO requirement_notifications (id, team_id, recipient_user_id, requirement_id, stage_id, handoff_id, kind, title)
          VALUES ('n1', 't1', 'u1', 'r1', 's2', 'h1', 'handoff_received', 'Legacy Notification');
      `);

      // Running ensureSchema twice MUST succeed idempotently and populate defaults on existing rows
      await ensureSchema(migSql);
      await ensureSchema(migSql);

      const [handoffRow] = await migSql<{ handoff_kind: string }[]>`
        SELECT handoff_kind FROM stage_handoffs WHERE id = 'h1'
      `;
      assert.equal(handoffRow?.handoff_kind, 'stage_complete');

      const [notifRow] = await migSql<{
        action_status: string;
        acted_at: Date | null;
      }[]>`
        SELECT action_status, acted_at FROM requirement_notifications WHERE id = 'n1'
      `;
      assert.equal(notifRow?.action_status, 'none');
      assert.equal(notifRow?.acted_at, null);
    } finally {
      await migSql.end({ timeout: 5 });
    }
  });

  it('9. Unified flow state machine: direct 1-click PATCH /status, explicit skip/restore/reopen commands, 409 on invalid transitions, and removed stages close dangling pending changes', async () => {
    const auth = (token: string) => ({ authorization: `Bearer ${token}` });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(backendToken),
      payload: {
        title: '统一状态机校验',
        stages: [
          { name: '后端', assigneeUserId: backendUserId },
          { name: '前端', assigneeUserId: frontendUserId },
          { name: '测试', assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const req = RequirementSchema.parse(createRes.json().requirement);
    const [be, fe, qa] = req.stages;
    assert.deepEqual(req.stages.map((s) => s.position), [0, 1, 2]);
    assert.deepEqual(req.stages.map((s) => s.stepIndex), [0, 1, 2]);

    // Member can directly switch stage status via PATCH /status (1-click UX) and switch back
    const directDone = await app.inject({
      method: 'PATCH',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/status`,
      headers: auth(backendToken),
      payload: { status: 'done' },
    });
    assert.equal(directDone.statusCode, 200, directDone.body);
    assert.equal(directDone.json().stage.status, 'done');
    assert.equal(directDone.json().requirement.boardStatus, 'in_progress');

    const directBackPending = await app.inject({
      method: 'PATCH',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/status`,
      headers: auth(backendToken),
      payload: { status: 'pending' },
    });
    assert.equal(directBackPending.statusCode, 200, directBackPending.body);
    assert.equal(directBackPending.json().stage.status, 'pending');
    assert.equal(directBackPending.json().requirement.boardStatus, 'todo');

    // Structural edits (rename) via PUT /stages
    const rename = await app.inject({
      method: 'PUT',
      url: `/api/v1/requirements/${req.id}/stages`,
      headers: auth(backendToken),
      payload: {
        stages: [
          { id: be.id, name: '后端接口', status: 'pending', assigneeUserId: backendUserId },
          { id: fe.id, name: fe.name, assigneeUserId: frontendUserId },
          { id: qa.id, name: qa.name, assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(rename.statusCode, 200, rename.body);
    assert.equal(rename.json().requirement.stages[0].name, '后端接口');

    // reopen on a pending stage is an invalid transition
    const badReopen = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/reopen`,
      headers: auth(backendToken),
    });
    assert.equal(badReopen.statusCode, 409, badReopen.body);
    assert.equal(badReopen.json().error, 'stage_cannot_reopen');

    // Skip QA → skipped; completing a skipped stage is rejected; restore → pending
    const skipRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${qa.id}/skip`,
      headers: auth(backendToken),
    });
    assert.equal(skipRes.statusCode, 200, skipRes.body);
    const skipped = StartRequirementStageResponseSchema.parse(skipRes.json());
    assert.equal(skipped.stage.status, 'skipped');
    assert.equal(skipped.notifications[0]?.recipientUserId, offlineQaUserId);

    const completeSkipped = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${qa.id}/handoff`,
      headers: auth(offlineQaToken),
      payload: { handoffKind: 'stage_complete', markdownContent: '不应成功' },
    });
    assert.equal(completeSkipped.statusCode, 409, completeSkipped.body);
    assert.equal(completeSkipped.json().error, 'stage_cannot_complete');

    const restoreRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${qa.id}/restore`,
      headers: auth(backendToken),
    });
    assert.equal(restoreRes.statusCode, 200, restoreRes.body);
    assert.equal(restoreRes.json().stage.status, 'pending');

    // Start → complete (default target = next open downstream stage, not auto-activated) → reopen
    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/start`,
      headers: auth(backendToken),
    });
    const completeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/handoff`,
      headers: auth(backendToken),
      payload: { handoffKind: 'stage_complete', markdownContent: '## 接口已完成', syncToMemory: false },
    });
    assert.equal(completeRes.statusCode, 201, completeRes.body);
    assert.equal(completeRes.json().handoff.toStageId, fe.id);
    const afterComplete = RequirementSchema.parse(completeRes.json().requirement);
    assert.deepEqual(afterComplete.stages.map((s) => s.status), ['done', 'pending', 'pending']);

    const reopenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/reopen`,
      headers: auth(backendToken),
    });
    assert.equal(reopenRes.statusCode, 200, reopenRes.body);
    assert.equal(reopenRes.json().stage.status, 'active');

    // Push a contract change to frontend, then remove the frontend stage → the pending change is closed
    const changeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/handoff`,
      headers: auth(backendToken),
      payload: {
        handoffKind: 'contract_change',
        toStageIds: [fe.id],
        markdownContent: '字段 userName → nickname',
        syncToMemory: false,
      },
    });
    assert.equal(changeRes.statusCode, 201, changeRes.body);
    const changeNotifId = changeRes.json().notifications[0].id as string;

    const removeFe = await app.inject({
      method: 'PUT',
      url: `/api/v1/requirements/${req.id}/stages`,
      headers: auth(backendToken),
      payload: {
        stages: [
          { id: be.id, name: '后端接口', assigneeUserId: backendUserId },
          { id: qa.id, name: qa.name, assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(removeFe.statusCode, 200, removeFe.body);

    const feSync = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/requirements/sync`,
      headers: auth(frontendToken),
    });
    const feSynced = RequirementSyncResponseSchema.parse(feSync.json());
    assert.equal(
      feSynced.unreadNotifications.some(
        (n) => n.id === changeNotifId && n.actionStatus === 'pending',
      ),
      false,
    );
  });

  it('10. Closed-loop multi-stage task dispatch & rework: QA dispatches separate bugs to Backend & Frontend, live dispatchStatus tracking (pending → in_progress → resolved/ignored), and reply-back auto-targeting', async () => {
    const auth = (token: string) => ({ authorization: `Bearer ${token}` });

    // Setup requirement: Backend (done) -> Frontend (done) -> QA (active)
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        sprintId: activeSprintId,
        title: '测试多端分发 Bug 修复闭环',
        stages: [
          { name: '后端', status: 'done', assigneeUserId: backendUserId },
          { name: '前端', status: 'done', assigneeUserId: frontendUserId },
          { name: '测试', status: 'active', assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const req = RequirementSchema.parse(createRes.json().requirement);
    const [be, fe, qa] = req.stages;

    // 1. QA dispatches DIFFERENT bug descriptions to Backend and Frontend in ONE atomic /dispatch call
    const dispatchRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${qa.id}/dispatch`,
      headers: auth(offlineQaToken),
      payload: {
        kind: 'task_dispatch',
        items: [
          { toStageId: be.id, markdownContent: 'Bug #1: `/api/orders` 分页 total 计算偏小' },
          { toStageId: fe.id, markdownContent: 'Bug #2: 订单详情页金额缺少两位小数' },
        ],
        syncToMemory: true,
      },
    });
    assert.equal(dispatchRes.statusCode, 201, dispatchRes.body);
    const dispatchBody = dispatchRes.json();
    assert.equal(dispatchBody.handoffs.length, 2);
    assert.deepEqual(dispatchBody.syncMemoryIds, []);
    assert.ok(
      dispatchBody.handoffs.every(
        (h: { syncMemoryId: string | null }) => h.syncMemoryId === null,
      ),
    );
    assert.equal(dispatchBody.notifications.length, 2);
    assert.equal(dispatchBody.notifications[0].kind, 'task_dispatched');
    assert.equal(dispatchBody.notifications[0].actionStatus, 'pending');

    const beNotif = dispatchBody.notifications.find(
      (n: { recipientUserId: string }) => n.recipientUserId === backendUserId,
    );
    const feNotif = dispatchBody.notifications.find(
      (n: { recipientUserId: string }) => n.recipientUserId === frontendUserId,
    );
    assert.ok(beNotif && feNotif);

    // QA checks context: both dispatched tasks show dispatchStatus === 'pending'
    const qaCtx1 = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/stages/${qa.id}/context`,
      headers: auth(offlineQaToken),
    });
    assert.equal(qaCtx1.statusCode, 200, qaCtx1.body);
    const beDispatch1 = qaCtx1.json().allHandoffs.find(
      (h: { toStageId: string; handoffKind: string }) =>
        h.toStageId === be.id && h.handoffKind === 'task_dispatch',
    );
    const feDispatch1 = qaCtx1.json().allHandoffs.find(
      (h: { toStageId: string; handoffKind: string }) =>
        h.toStageId === fe.id && h.handoffKind === 'task_dispatch',
    );
    assert.equal(beDispatch1?.dispatchStatus, 'pending');
    assert.equal(feDispatch1?.dispatchStatus, 'pending');

    // Backend's perspective lights up hasPendingChange even though Backend stage was 'done'
    const beSync1 = RequirementSyncResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/teams/${teamId}/requirements/sync`,
          headers: auth(backendToken),
        })
      ).json(),
    );
    const bePersp1 = deriveMyRequirementPerspective(
      beSync1.requirements.find((r) => r.id === req.id)!,
      backendUserId,
      beSync1.unreadNotifications,
    );
    assert.equal(bePersp1.hasPendingChange, true);
    assert.equal(bePersp1.pendingChangeNotifications[0]?.kind, 'task_dispatched');

    // 2. Backend applies the task -> Backend reopens to 'active' and dispatchStatus becomes 'in_progress'
    const beApplyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${beNotif.id}/action`,
      headers: auth(backendToken),
      payload: { action: 'apply' },
    });
    assert.equal(beApplyRes.statusCode, 200, beApplyRes.body);
    const beApplyParsed = ResolveNotificationActionResponseSchema.parse(beApplyRes.json());
    assert.equal(beApplyParsed.stage?.status, 'active');

    const qaCtx2 = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/stages/${qa.id}/context`,
      headers: auth(offlineQaToken),
    });
    assert.equal(
      qaCtx2.json().allHandoffs.find((h: { id: string }) => h.id === beDispatch1.id)?.dispatchStatus,
      'in_progress',
    );
    assert.equal(
      qaCtx2.json().allHandoffs.find((h: { id: string }) => h.id === feDispatch1.id)?.dispatchStatus,
      'pending',
    );

    // 3. Backend finishes fix and submits stage_complete WITHOUT explicit toStageId ->
    //    auto reply-back targets QA! And Backend dispatch flips to 'resolved'!
    const beReplyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/handoff`,
      headers: auth(backendToken),
      payload: {
        handoffKind: 'stage_complete',
        markdownContent: '已修复 `/api/orders` total 统计逻辑，请回归测试',
        syncToMemory: false,
      },
    });
    assert.equal(beReplyRes.statusCode, 201, beReplyRes.body);
    assert.equal(beReplyRes.json().handoff.toStageId, qa.id);
    assert.equal(beReplyRes.json().notifications[0]?.recipientUserId, offlineQaUserId);
    assert.equal(beReplyRes.json().notifications[0]?.kind, 'handoff_received');

    // 4. Frontend ignores its bug dispatch -> Frontend dispatch flips to 'ignored'
    const feIgnoreRes = await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${feNotif.id}/action`,
      headers: auth(frontendToken),
      payload: { action: 'ignore' },
    });
    assert.equal(feIgnoreRes.statusCode, 200, feIgnoreRes.body);

    const qaCtx3 = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/stages/${qa.id}/context`,
      headers: auth(offlineQaToken),
    });
    assert.equal(
      qaCtx3.json().allHandoffs.find((h: { id: string }) => h.id === beDispatch1.id)?.dispatchStatus,
      'resolved',
    );
    assert.equal(
      qaCtx3.json().allHandoffs.find((h: { id: string }) => h.id === feDispatch1.id)?.dispatchStatus,
      'ignored',
    );

    // 5. Rework kind: QA sends explicit rework back to Frontend -> kind === 'stage_rework'
    const reworkRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${qa.id}/dispatch`,
      headers: auth(offlineQaToken),
      payload: {
        kind: 'rework',
        items: [{ toStageId: fe.id, markdownContent: '回归仍有小数位丢失，请返工修复' }],
        syncToMemory: false,
      },
    });
    assert.equal(reworkRes.statusCode, 201, reworkRes.body);
    assert.equal(reworkRes.json().notifications[0]?.kind, 'stage_rework');
    assert.equal(reworkRes.json().handoffs[0]?.handoffKind, 'rework');
    assert.equal(reworkRes.json().handoffs[0]?.dispatchStatus, 'pending');
  });

  it('11. Mandatory Requirement Group Chat: auto-creation, pinned protection, additive member auto-sync, title sync & delete cleanup', async () => {
    const auth = (token: string) => ({
      authorization: `Bearer ${token}`,
      'accept-language': 'zh-CN',
    });

    // 1. Create requirement with owner + Backend assignee (Frontend & QA not assigned yet)
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        sprintId: activeSprintId,
        title: '需求群聊自动建群测试',
        prdContent: '## 目标\n验证需求必带群聊、成员自动同步与防误删保护。',
        priority: 'high',
        stages: [
          { name: '后端', assigneeUserId: backendUserId },
          { name: '前端' },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const req = RequirementSchema.parse(createRes.json().requirement);
    assert.ok(req.groupSessionId, 'groupSessionId must be auto-created on requirement create');
    assert.ok((req.groupLatestMessageSeq ?? 0) >= 1);

    // 2. Inspect group-context -> pinned requirement_group session, distributed_local, members = {owner, backend}, bot profile present
    const ctx1Res = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/group-context`,
      headers: auth(backendToken),
    });
    assert.equal(ctx1Res.statusCode, 200, ctx1Res.body);
    const ctx1 = RequirementGroupContextResponseSchema.parse(ctx1Res.json());
    assert.equal(ctx1.groupSession.id, req.groupSessionId);
    assert.equal(ctx1.groupSession.mode, 'group');
    assert.equal(ctx1.groupSession.sessionKind, 'requirement_group');
    assert.equal(ctx1.groupSession.pinned, true);
    assert.equal(ctx1.groupSession.executionMode, 'distributed_local');
    assert.equal(ctx1.groupSession.activeNodeId, null);
    assert.equal(ctx1.groupSession.privateKnowledgeAllowed, false);
    assert.equal(ctx1.bot.id, 'tboat-requirement-bot');
    const memberIds1 = new Set((ctx1.groupSession.members ?? []).map((m) => m.userId));
    assert.equal(memberIds1.has(ownerUserId), true);
    assert.equal(memberIds1.has(backendUserId), true);
    assert.equal(memberIds1.has(frontendUserId), false);
    assert.equal(ctx1.messages.length, 1);
    assert.equal(ctx1.messages[0].messageKind, 'system');

    // 3. Protected guards: cannot archive/detach group chat or remove mandatory members
    const archiveRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/sessions/${req.groupSessionId}`,
      headers: auth(ownerToken),
      payload: { status: 'archived' },
    });
    assert.equal(archiveRes.statusCode, 409);
    assert.equal(archiveRes.json().error, 'requirement_group_protected');

    const kickMandatoryRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sessions/${req.groupSessionId}/members/${backendUserId}`,
      headers: auth(ownerToken),
    });
    assert.equal(kickMandatoryRes.statusCode, 409);
    assert.equal(kickMandatoryRes.json().error, 'requirement_member_locked');

    // 4. Reassign Frontend stage -> Frontend auto-synced into group chat; title change updates group chat title
    const [beStage, feStage] = req.stages;
    const putStagesRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/requirements/${req.id}/stages`,
      headers: auth(ownerToken),
      payload: {
        stages: [
          { id: beStage.id, name: beStage.name, position: 0, assigneeUserId: backendUserId },
          { id: feStage.id, name: feStage.name, position: 1, assigneeUserId: frontendUserId },
        ],
      },
    });
    assert.equal(putStagesRes.statusCode, 200, putStagesRes.body);

    const patchTitleOwnerRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/requirements/${req.id}`,
      headers: auth(ownerToken),
      payload: {
        title: '需求群聊自动建群测试（已改名）',
        ownerUserId: offlineQaUserId,
      },
    });
    assert.equal(patchTitleOwnerRes.statusCode, 200, patchTitleOwnerRes.body);

    const ctx2 = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${req.id}/group-context`,
          headers: auth(frontendToken),
        })
      ).json(),
    );
    const memberIds2 = new Set((ctx2.groupSession.members ?? []).map((m) => m.userId));
    assert.equal(memberIds2.has(ownerUserId), true);
    assert.equal(memberIds2.has(backendUserId), true);
    assert.equal(memberIds2.has(frontendUserId), true);
    assert.equal(memberIds2.has(offlineQaUserId), true);
    assert.ok(ctx2.groupSession.title.includes('需求群聊自动建群测试（已改名）'));

    // 5. Dev session under requirement persists modelId + reasoningEffort and still starts at tabOrder 0 (isolated from group chat)
    const devSessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: auth(backendToken),
      payload: {
        teamId,
        requirementId: req.id,
        requirementStageId: beStage.id,
        title: '后端接口开发',
        activeAgentKind: 'codex',
        modelId: 'gpt-5.3-codex',
        reasoningEffort: 'high',
      },
    });
    assert.equal(devSessRes.statusCode, 201, devSessRes.body);
    assert.equal(devSessRes.json().session.tabOrder, 0);
    assert.equal(devSessRes.json().session.sessionKind, 'standard');
    assert.equal(devSessRes.json().session.modelId, 'gpt-5.3-codex');
    assert.equal(devSessRes.json().session.reasoningEffort, 'high');

    // 6. Deleting requirement cleans up its requirement_group session cleanly
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/requirements/${req.id}`,
      headers: auth(ownerToken),
    });
    assert.equal(delRes.statusCode, 200);
    const deletedGroupRes = await app.inject({
      method: 'GET',
      url: `/api/v1/sessions/${req.groupSessionId}`,
      headers: auth(ownerToken),
    });
    assert.equal(deletedGroupRes.statusCode, 404);
  });

  it('12. Chronological status transitions in group chat, idempotent no-op dedup, incremental ?afterSeq= context & enriched stage context', async () => {
    const auth = (token: string) => ({
      authorization: `Bearer ${token}`,
      'accept-language': 'zh-CN',
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        sprintId: activeSprintId,
        title: '状态流转群聊持久化验证',
        prdContent: '初始 PRD：实现登录限流。',
        stages: [
          { name: '后端', assigneeUserId: backendUserId },
          { name: '前端', assigneeUserId: frontendUserId },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201);
    const req = createRes.json().requirement;
    const [be, fe] = req.stages;

    const initialCtx = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${req.id}/group-context`,
          headers: auth(backendToken),
        })
      ).json(),
    );
    const baseSeq = initialCtx.latestMessageSeq;

    // Start Backend -> posts status_transition; repeating start is idempotent no-op (no duplicate message!)
    const start1 = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/start`,
      headers: auth(backendToken),
    });
    assert.equal(start1.statusCode, 200);

    const start2 = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/start`,
      headers: auth(backendToken),
    });
    assert.equal(start2.statusCode, 200);

    // Skip & restore Frontend, direct status update, PRD update
    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${fe.id}/skip`,
      headers: auth(frontendToken),
    });
    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${fe.id}/restore`,
      headers: auth(frontendToken),
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/requirements/${req.id}`,
      headers: auth(ownerToken),
      payload: { prdContent: '更新后 PRD：补充 IP + 账号双维度限流规则。' },
    });

    // Incremental ?afterSeq= returns ONLY the 4 real transitions (start, skip, restore, prd_updated) with strictly monotonic seqs
    const deltaRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/group-context?afterSeq=${baseSeq}&compact=true`,
      headers: auth(backendToken),
    });
    assert.equal(deltaRes.statusCode, 200, deltaRes.body);
    const delta = RequirementGroupContextResponseSchema.parse(deltaRes.json());
    assert.equal(delta.messages.length, 4);
    assert.deepEqual(
      delta.messages.map((m) => m.transitionPayload?.transitionKind),
      ['stage_started', 'stage_skipped', 'stage_restored', 'prd_updated'],
    );
    for (let i = 1; i < delta.messages.length; i++) {
      assert.ok((delta.messages[i].seq ?? 0) > (delta.messages[i - 1].seq ?? 0));
    }
    assert.ok(delta.renderedContextMarkdown.includes('双维度限流规则'));
    assert.ok(delta.renderedContextMarkdown.includes('Requirement Group Chat Timeline'));

    // Enriched stage context includes groupSession + groupMessages + groupLatestMessageSeq without polluting dev sessions[]
    const stageCtxRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/context`,
      headers: auth(backendToken),
    });
    assert.equal(stageCtxRes.statusCode, 200, stageCtxRes.body);
    const stageCtx = stageCtxRes.json();
    assert.equal(stageCtx.groupSession?.id, req.groupSessionId);
    assert.equal(stageCtx.groupLatestMessageSeq, delta.latestMessageSeq);
    assert.ok((stageCtx.groupMessages?.length ?? 0) >= 5);
    assert.equal(stageCtx.sessions.some((s: { id: string }) => s.id === req.groupSessionId), false);
    assert.ok(stageCtx.renderedContextMarkdown.includes('Requirement Group Chat Reference'));
  });

  it('13. Interactive workflow cards in group chat: WS mentionedMe targeting, direct card action lifecycle (pending -> in_progress -> resolved/ignored) & reply-back auto-close', async () => {
    const auth = (token: string) => ({
      authorization: `Bearer ${token}`,
      'accept-language': 'zh-CN',
    });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        sprintId: activeSprintId,
        title: '群聊交互卡片与定向提及闭环',
        stages: [
          { name: '后端', assigneeUserId: backendUserId },
          { name: '前端', assigneeUserId: frontendUserId },
          { name: '测试', assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201);
    const req = createRes.json().requirement;
    const [be, fe, qa] = req.stages;

    // Start Backend & QA
    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/start`,
      headers: auth(backendToken),
    });

    // Connect WS for Frontend (target) and Owner (non-target member)
    const feWsEvents: WsNotificationEvent[] = [];
    const ownerWsEvents: WsNotificationEvent[] = [];
    const feWs = new WebSocket(
      `${wsBaseUrl}/api/v1/ws/notifications?token=${encodeURIComponent(frontendToken)}&teamId=${encodeURIComponent(teamId)}`,
    );
    const ownerWs = new WebSocket(
      `${wsBaseUrl}/api/v1/ws/notifications?token=${encodeURIComponent(ownerToken)}&teamId=${encodeURIComponent(teamId)}`,
    );
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        feWs.once('open', () => resolve());
        feWs.once('error', reject);
      }),
      new Promise<void>((resolve, reject) => {
        ownerWs.once('open', () => resolve());
        ownerWs.once('error', reject);
      }),
    ]);
    feWs.on('message', (d) => feWsEvents.push(WsNotificationEventSchema.parse(JSON.parse(d.toString()))));
    ownerWs.on('message', (d) => ownerWsEvents.push(WsNotificationEventSchema.parse(JSON.parse(d.toString()))));

    try {
      // 1. Backend dispatches a contract_change card to Frontend
      const dispatchRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${be.id}/dispatch`,
        headers: auth(backendToken),
        payload: {
          kind: 'contract_change',
          items: [
            {
              toStageId: fe.id,
              markdownContent: '新增 `traceId` 字段，请前端日志上报同步透传。',
            },
          ],
          gitRefs: [{ branch: 'feat/trace-id', commitSha: 'abc12345', changedFiles: ['src/api.ts'] }],
          syncToMemory: false,
        },
      });
      assert.equal(dispatchRes.statusCode, 201, dispatchRes.body);
      const dispatchNotif = dispatchRes.json().notifications[0];
      assert.equal(dispatchNotif.payload.groupSessionId, req.groupSessionId);
      assert.ok(dispatchNotif.payload.groupMessageId);

      // Frontend receives WS requirement_group_message with mentionedMe = true; Owner gets mentionedMe = false!
      const feCardEv = await waitForWsEvent(
        feWsEvents,
        (e) =>
          e.type === 'requirement_group_message' &&
          e.requirementId === req.id &&
          e.message.messageKind === 'workflow_card' &&
          !e.isUpdate,
      );
      assert.equal(feCardEv.type, 'requirement_group_message');
      if (feCardEv.type === 'requirement_group_message') {
        assert.equal(feCardEv.mentionedMe, true);
        assert.equal(feCardEv.message.cardPayload?.cardKind, 'contract_change');
        assert.equal(feCardEv.message.cardPayload?.status, 'pending');
        assert.deepEqual(feCardEv.message.mentionedUserIds, [frontendUserId]);
      }

      const ownerCardEv = await waitForWsEvent(
        ownerWsEvents,
        (e) =>
          e.type === 'requirement_group_message' &&
          e.requirementId === req.id &&
          e.message.messageKind === 'workflow_card' &&
          !e.isUpdate,
      );
      assert.equal(ownerCardEv.type, 'requirement_group_message');
      if (ownerCardEv.type === 'requirement_group_message') {
        assert.equal(ownerCardEv.mentionedMe, false);
      }

      const cardMessageId = dispatchNotif.payload.groupMessageId as string;

      // 2. Frontend resolves card directly via POST /requirements/:id/group/cards/:messageId/action (apply -> in_progress)
      const applyCardRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/group/cards/${cardMessageId}/action`,
        headers: auth(frontendToken),
        payload: { action: 'apply', note: '已在前端会话中开始适配' },
      });
      assert.equal(applyCardRes.statusCode, 200, applyCardRes.body);
      const applied = ResolveGroupCardActionResponseSchema.parse(applyCardRes.json());
      assert.equal(applied.message.cardPayload?.status, 'in_progress');
      assert.equal(applied.stage?.status, 'active');
      assert.ok(applied.transitionMessage?.transitionPayload?.transitionKind === 'card_resolved');

      // WS receives live card update (`isUpdate: true`, `mentionedMe: false`)
      const updateEv = await waitForWsEvent(
        ownerWsEvents,
        (e) =>
          e.type === 'requirement_group_message' &&
          e.isUpdate === true &&
          e.message.id === cardMessageId &&
          e.message.cardPayload?.status === 'in_progress',
      );
      assert.equal(updateEv.type, 'requirement_group_message');

      // 3. Frontend completes stage -> open card auto-transitions to 'resolved' AND hands off card to QA!
      const feDoneRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${fe.id}/handoff`,
        headers: auth(frontendToken),
        payload: {
          toStageId: qa.id,
          handoffKind: 'stage_complete',
          markdownContent: '前端已透传 traceId，请 QA 验收。',
          syncToMemory: false,
        },
      });
      assert.equal(feDoneRes.statusCode, 201, feDoneRes.body);

      const resolvedEv = await waitForWsEvent(
        ownerWsEvents,
        (e) =>
          e.type === 'requirement_group_message' &&
          e.isUpdate === true &&
          e.message.id === cardMessageId &&
          e.message.cardPayload?.status === 'resolved',
      );
      assert.equal(resolvedEv.type, 'requirement_group_message');

      // 4. QA starts stage -> handoff card targeting QA auto-advances pending -> in_progress
      const qaStartRes = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${req.id}/stages/${qa.id}/start`,
        headers: auth(offlineQaToken),
      });
      assert.equal(qaStartRes.statusCode, 200);

      const finalGroupCtx = RequirementGroupContextResponseSchema.parse(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/requirements/${req.id}/group-context`,
            headers: auth(ownerToken),
          })
        ).json(),
      );
      const contractCard = finalGroupCtx.messages.find((m) => m.id === cardMessageId);
      assert.equal(contractCard?.cardPayload?.status, 'resolved');
      const qaHandoffCard = finalGroupCtx.messages.find(
        (m) =>
          m.messageKind === 'workflow_card' &&
          m.cardPayload?.cardKind === 'handoff' &&
          m.cardPayload?.toStageId === qa.id,
      );
      assert.equal(qaHandoffCard?.cardPayload?.status, 'in_progress');
    } finally {
      feWs.close();
      ownerWs.close();
    }
  });

  it('14. Requirement Bot (@bot) mention parsing, bot_reply persistence with botAction & secret scan 422, human @mention offline notification & legacy group backfill', async () => {
    const auth = (token: string) => ({
      authorization: `Bearer ${token}`,
      'accept-language': 'zh-CN',
    });

    // 1. Unit check extractGroupMentions
    assert.equal(extractGroupMentions('@TBoat 助手 帮我创建一个前端会话').botMentioned, true);
    assert.equal(extractGroupMentions('@bot summarize status').botMentioned, true);
    assert.equal(extractGroupMentions('email dev@tboat.com please').botMentioned, false);
    assert.equal(extractGroupMentions('@botany class').botMentioned, false);

    // 2. Create requirement
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        sprintId: activeSprintId,
        title: '默认助手与人类提及闭环',
        stages: [
          { name: '后端', assigneeUserId: backendUserId },
          { name: '前端', assigneeUserId: frontendUserId },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201);
    const req = createRes.json().requirement;
    const groupSessionId = req.groupSessionId as string;

    // 3. Backend posts message mentioning @TBoat 助手 AND @林知夏 (Frontend)
    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupSessionId}/messages`,
      headers: auth(backendToken),
      payload: {
        content: '@TBoat 助手 请帮我总结进展，同时 @林知夏 看下接口文档',
        mentionedUserIds: [frontendUserId, backendUserId], // self included -> self must NOT get notification
      },
    });
    assert.equal(msgRes.statusCode, 201, msgRes.body);
    assert.equal(msgRes.json().botMentioned, true);
    assert.equal(msgRes.json().triggered, false);
    assert.equal(msgRes.json().executionMode, 'distributed_local');
    const userMsg = msgRes.json().message;
    assert.equal(userMsg.messageKind, 'chat');
    assert.ok(userMsg.mentionTargets.some((t: { kind: string }) => t.kind === 'bot'));
    assert.ok(userMsg.mentionTargets.some((t: { userId?: string }) => t.userId === frontendUserId));

    // Frontend receives offline group_mention notification with groupSessionId + groupMessageId
    const feNotifs = await app.inject({
      method: 'GET',
      url: `/api/v1/notifications?teamId=${teamId}&unreadOnly=true`,
      headers: auth(frontendToken),
    });
    const mentionNotif = feNotifs
      .json()
      .notifications.find(
        (n: { kind: string; payload?: { groupMessageId?: string } }) =>
          n.kind === 'group_mention' && n.payload?.groupMessageId === userMsg.id,
      );
    assert.ok(mentionNotif, 'Frontend must receive persisted group_mention notification');
    assert.equal(mentionNotif.payload.groupSessionId, groupSessionId);

    // 4. Secret scan blocks credential leak in agent-replies (422)
    const leakReply = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupSessionId}/agent-replies`,
      headers: auth(backendToken),
      payload: {
        content: 'Token is sk-proj-1234567890abcdefghijklmnop1234567890',
        agentKind: 'codex',
        messageKind: 'bot_reply',
      },
    });
    assert.equal(leakReply.statusCode, 422);
    assert.equal(leakReply.json().error, 'secret_scan_failed');

    // 5. Invoking user's Desktop posts bot_reply with structured botAction payload
    const botReplyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupSessionId}/agent-replies`,
      headers: auth(backendToken),
      payload: {
        content: '已为你总结当前需求进展，并新建了「前端接口联调」开发会话。',
        compactSummary: '总结需求进展并新建会话「前端接口联调」',
        agentKind: 'codex',
        messageKind: 'bot_reply',
        replyToMessageId: userMsg.id,
        replyToSeq: userMsg.seq,
        botAction: {
          botId: 'tboat-requirement-bot',
          botName: 'TBoat 助手',
          replyToMessageId: userMsg.id,
          replyToSeq: userMsg.seq,
          actions: [
            {
              id: 'act-1',
              type: 'create_session',
              status: 'executed',
              summary: '创建开发会话「前端接口联调」',
              sessionId: 'local-sess-123',
              sessionTitle: '前端接口联调',
            },
          ],
        },
      },
    });
    assert.equal(botReplyRes.statusCode, 201, botReplyRes.body);
    const botMsg = botReplyRes.json().message;
    assert.equal(botMsg.authorType, 'agent');
    assert.equal(botMsg.messageKind, 'bot_reply');
    assert.equal(botMsg.authorDisplayName, 'TBoat 助手');
    assert.equal(botMsg.invokedByUserId, backendUserId);
    assert.equal(botMsg.botAction?.actions[0]?.type, 'create_session');
    assert.equal(botMsg.botAction?.actions[0]?.status, 'executed');

    // 6. Legacy requirement backfill: simulate null group_session_id -> GET /group-context lazily self-heals
    const legacySql = postgres(deriveTestDbUrl(BASE_DB_URL, 'tboat_req_test'), {
      max: 1,
      onnotice: () => {},
    });
    try {
      const legacyReqId = 'legacy-req-no-group-1';
      await legacySql`
        INSERT INTO requirements (id, team_id, sprint_id, code, title, prd_content, board_status, priority, owner_user_id, created_by_user_id)
        VALUES (${legacyReqId}, ${teamId}, ${activeSprintId}, 'REQ-9999', '历史无群聊需求', '旧需求 PRD', 'todo', 'medium', ${ownerUserId}, ${ownerUserId})
      `;
      await legacySql`
        INSERT INTO requirement_stages (id, requirement_id, team_id, name, position, step_index, status, assignee_user_id)
        VALUES ('legacy-stage-1', ${legacyReqId}, ${teamId}, '开发', 0, 0, 'pending', ${backendUserId})
      `;

      const healedRes = await app.inject({
        method: 'GET',
        url: `/api/v1/requirements/${legacyReqId}/group-context`,
        headers: auth(backendToken),
      });
      assert.equal(healedRes.statusCode, 200, healedRes.body);
      const healed = RequirementGroupContextResponseSchema.parse(healedRes.json());
      assert.ok(healed.requirement.groupSessionId);
      assert.equal(healed.groupSession.id, healed.requirement.groupSessionId);
      const healedMembers = new Set((healed.groupSession.members ?? []).map((m) => m.userId));
      assert.equal(healedMembers.has(ownerUserId), true);
      assert.equal(healedMembers.has(backendUserId), true);
    } finally {
      await legacySql.end({ timeout: 5 });
    }
  });

  it('15. Verifier regression suite: cross-team WS isolation, multi-target card aggregate status & idempotency, direct-done/resolve dispatchStatus sync, promote group 409, viewer DELETE 403 & compactSummary secret scan', async () => {
    const auth = (token: string) => ({
      authorization: `Bearer ${token}`,
      'accept-language': 'zh-CN',
    });

    // 1. Cross-team WS isolation: owner creates a second team; Team B group chat messages MUST NOT leak to Team A WS!
    const teamBRes = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: auth(ownerToken),
      payload: { name: 'Isolated Team B' },
    });
    assert.equal(teamBRes.statusCode, 201, teamBRes.body);
    const teamBId = teamBRes.json().team.id as string;

    const reqBRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamBId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        title: 'Team B Secret Requirement',
        stages: [{ name: '开发', assigneeUserId: ownerUserId }],
      },
    });
    assert.equal(reqBRes.statusCode, 201, reqBRes.body);
    const reqB = reqBRes.json().requirement;

    const teamAWsEvents: WsNotificationEvent[] = [];
    const teamAWs = new WebSocket(
      `${wsBaseUrl}/api/v1/ws/notifications?token=${encodeURIComponent(ownerToken)}&teamId=${encodeURIComponent(teamId)}`,
    );
    await new Promise<void>((resolve, reject) => {
      teamAWs.once('open', () => resolve());
      teamAWs.once('error', reject);
    });
    teamAWs.on('message', (d) =>
      teamAWsEvents.push(WsNotificationEventSchema.parse(JSON.parse(d.toString()))),
    );

    try {
      const msgBRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${reqB.groupSessionId}/messages`,
        headers: auth(ownerToken),
        payload: { content: 'Team B confidential message' },
      });
      assert.equal(msgBRes.statusCode, 201, msgBRes.body);

      // Trigger a Team A ping/pong roundtrip to flush any pending WS frames
      teamAWs.send(JSON.stringify({ type: 'ping' }));
      await waitForWsEvent(teamAWsEvents, (e) => e.type === 'pong');
      assert.equal(
        teamAWsEvents.some(
          (e) =>
            e.type === 'requirement_group_message' && e.teamId === teamBId,
        ),
        false,
        'Team B requirement_group_message must NOT leak onto Team A WS',
      );
    } finally {
      teamAWs.close();
    }

    // 2. Multi-target contract_change card aggregate status + resolveChangeNotification idempotency
    const multiReqRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        sprintId: activeSprintId,
        title: '多目标卡片聚合状态回归',
        stages: [
          { name: '后端', assigneeUserId: backendUserId },
          { name: '前端', assigneeUserId: frontendUserId },
          { name: '测试', assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(multiReqRes.statusCode, 201);
    const multiReq = multiReqRes.json().requirement;
    const [mBe, mFe, mQa] = multiReq.stages;

    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${multiReq.id}/stages/${mBe.id}/start`,
      headers: auth(backendToken),
    });

    const multiPush = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${multiReq.id}/stages/${mBe.id}/handoff`,
      headers: auth(backendToken),
      payload: {
        handoffKind: 'contract_change',
        toStageIds: [mFe.id, mQa.id],
        markdownContent: '同步给前端和测试的共同契约变更',
        syncToMemory: false,
      },
    });
    assert.equal(multiPush.statusCode, 201, multiPush.body);
    assert.equal(multiPush.json().notifications.length, 2);
    const feMultiNotif = multiPush
      .json()
      .notifications.find((n: { recipientUserId: string }) => n.recipientUserId === frontendUserId);
    const qaMultiNotif = multiPush
      .json()
      .notifications.find((n: { recipientUserId: string }) => n.recipientUserId === offlineQaUserId);
    const multiCardId = feMultiNotif.payload.groupMessageId as string;

    // Frontend ignores -> QA is still pending, so shared card MUST stay 'pending' (NOT prematurely 'ignored'!)
    const feIgnore = await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${feMultiNotif.id}/action`,
      headers: auth(frontendToken),
      payload: { action: 'ignore' },
    });
    assert.equal(feIgnore.statusCode, 200);

    const ctxAfterOneIgnore = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${multiReq.id}/group-context`,
          headers: auth(ownerToken),
        })
      ).json(),
    );
    assert.equal(
      ctxAfterOneIgnore.messages.find((m) => m.id === multiCardId)?.cardPayload?.status,
      'pending',
    );
    const seqAfterFirstIgnore = ctxAfterOneIgnore.latestMessageSeq;

    // Repeating same ignore via POST /notifications/:id/action is idempotent (no duplicate transition!)
    const feIgnoreRepeat = await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${feMultiNotif.id}/action`,
      headers: auth(frontendToken),
      payload: { action: 'ignore' },
    });
    assert.equal(feIgnoreRepeat.statusCode, 200);
    const ctxAfterRepeatIgnore = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${multiReq.id}/group-context`,
          headers: auth(ownerToken),
        })
      ).json(),
    );
    assert.equal(ctxAfterRepeatIgnore.latestMessageSeq, seqAfterFirstIgnore);

    // QA applies -> shared card transitions to 'in_progress'
    const qaApply = await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${qaMultiNotif.id}/action`,
      headers: auth(offlineQaToken),
      payload: { action: 'apply' },
    });
    assert.equal(qaApply.statusCode, 200);
    const ctxAfterQaApply = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${multiReq.id}/group-context`,
          headers: auth(ownerToken),
        })
      ).json(),
    );
    assert.equal(
      ctxAfterQaApply.messages.find((m) => m.id === multiCardId)?.cardPayload?.status,
      'in_progress',
    );

    // 3. Direct card 'resolve' aligns handoff dispatchStatus -> 'resolved' even while stage is still 'active';
    //    and PATCH /stages/:id/status { status: 'done' } closes BOTH pending card and pending notification!
    const dRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${multiReq.id}/stages/${mBe.id}/dispatch`,
      headers: auth(backendToken),
      payload: {
        kind: 'task_dispatch',
        items: [
          { toStageId: mFe.id, markdownContent: '任务 A：卡片手动 resolve 验证' },
          { toStageId: mQa.id, markdownContent: '任务 B：direct done 关闭待办验证' },
        ],
        syncToMemory: false,
      },
    });
    assert.equal(dRes.statusCode, 201, dRes.body);
    const feTaskHandoff = dRes.json().handoffs.find((h: { toStageId: string }) => h.toStageId === mFe.id);
    const feTaskNotif = dRes.json().notifications.find((n: { stageId: string }) => n.stageId === mFe.id);
    const qaTaskNotif = dRes.json().notifications.find((n: { stageId: string }) => n.stageId === mQa.id);

    const resolveFeCard = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${multiReq.id}/group/cards/${feTaskNotif.payload.groupMessageId}/action`,
      headers: auth(frontendToken),
      payload: { action: 'resolve', note: '已在现有提交内解决' },
    });
    assert.equal(resolveFeCard.statusCode, 200, resolveFeCard.body);
    const stageCtxAfterResolve = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${multiReq.id}/stages/${mBe.id}/context`,
      headers: auth(backendToken),
    });
    assert.equal(
      stageCtxAfterResolve
        .json()
        .allHandoffs.find((h: { id: string }) => h.id === feTaskHandoff.id)
        ?.dispatchStatus,
      'resolved',
    );

    // Direct status = 'done' on QA stage MUST close QA's pending notification too
    const directDoneQa = await app.inject({
      method: 'PATCH',
      url: `/api/v1/requirements/${multiReq.id}/stages/${mQa.id}/status`,
      headers: auth(offlineQaToken),
      payload: { status: 'done' },
    });
    assert.equal(directDoneQa.statusCode, 200, directDoneQa.body);
    const qaSyncAfterDone = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/requirements/sync`,
      headers: auth(offlineQaToken),
    });
    assert.equal(
      qaSyncAfterDone
        .json()
        .unreadNotifications.some(
          (n: { id: string; actionStatus: string }) =>
            n.id === qaTaskNotif.id && n.actionStatus === 'pending',
        ),
      false,
      'PATCH /status=done must close pending notifications for that stage',
    );

    // 4. Promote requirement_group session rejected with 409 requirement_group_protected
    const promoteGroupRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${multiReq.groupSessionId}/promote-to-requirement`,
      headers: auth(ownerToken),
      payload: { title: 'Should Fail' },
    });
    assert.equal(promoteGroupRes.statusCode, 409);
    assert.equal(promoteGroupRes.json().error, 'requirement_group_protected');

    // 5. compactSummary secret scan (422) + Viewer DELETE /sessions/:id/members/:userId (403)
    const compactSecretRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${multiReq.groupSessionId}/agent-replies`,
      headers: auth(backendToken),
      payload: {
        content: 'Clean visible message',
        compactSummary: 'Leaked ghp_1234567890abcdefghijklmnopqrstuvwxyz1234',
        agentKind: 'codex',
        messageKind: 'bot_reply',
      },
    });
    assert.equal(compactSecretRes.statusCode, 422);
    assert.equal(compactSecretRes.json().error, 'secret_scan_failed');

    const viewerInv = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members`,
      headers: auth(ownerToken),
      payload: {
        email: 'viewer@tboat.reqtest',
        displayName: '只读观察者',
        password: 'password123',
        role: 'viewer',
      },
    });
    assert.equal(viewerInv.statusCode, 201, viewerInv.body);
    const viewerUserId = viewerInv.json().member.userId as string;
    const viewerLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'viewer@tboat.reqtest', password: 'password123' },
    });
    const viewerToken = viewerLogin.json().token as string;

    // Add viewer to group chat: viewer CANNOT kick another member (403), but CAN voluntarily self-leave (200)
    await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${multiReq.groupSessionId}/members`,
      headers: auth(ownerToken),
      payload: { userIds: [viewerUserId] },
    });
    const viewerKickOtherRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sessions/${multiReq.groupSessionId}/members/${backendUserId}`,
      headers: auth(viewerToken),
    });
    assert.equal(viewerKickOtherRes.statusCode, 403);
    const viewerSelfLeaveRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/sessions/${multiReq.groupSessionId}/members/${viewerUserId}`,
      headers: auth(viewerToken),
    });
    assert.equal(viewerSelfLeaveRes.statusCode, 200, viewerSelfLeaveRes.body);

    // 6. Localized group chat init message: Accept-Language zh-CN vs en viewer localization
    const enReqRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'accept-language': 'en',
      },
      payload: {
        sprintId: activeSprintId,
        title: 'Localized Init Banner Check',
        stages: [{ name: 'Backend', assigneeUserId: backendUserId }],
      },
    });
    assert.equal(enReqRes.statusCode, 201, enReqRes.body);
    const enReq = enReqRes.json().requirement;

    const enCtx = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${enReq.id}/group-context`,
          headers: {
            authorization: `Bearer ${ownerToken}`,
            'accept-language': 'en',
          },
        })
      ).json(),
    );
    assert.ok(enCtx.messages[0]?.content.includes('Requirement group chat initialized for'));

    const zhCtx = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${enReq.id}/group-context`,
          headers: {
            authorization: `Bearer ${ownerToken}`,
            'accept-language': 'zh-CN',
          },
        })
      ).json(),
    );
    assert.ok(zhCtx.messages[0]?.content.includes('需求沟通已自动创建'));
    assert.equal(zhCtx.messages[0]?.authorDisplayName, 'TBoat 系统');
  });

  it('16. Zero-LLM Hybrid Group-Chat Search + Targeted Window Read (aroundSeq, beforeSeq, messageIds) & cross-team isolation', async () => {
    const auth = (token: string) => ({
      authorization: `Bearer ${token}`,
      'accept-language': 'zh-CN',
    });

    // 1. Create a requirement with stages and populate rich mixed group messages (chat, transitions, cards, bot_reply)
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        sprintId: activeSprintId,
        title: '混合检索与按需窗口读取测试',
        prdContent: '验证支付回调幂等性与退款状态机设计。',
        stages: [
          { name: '后端', assigneeUserId: backendUserId },
          { name: '前端', assigneeUserId: frontendUserId },
          { name: '测试', assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const req = createRes.json().requirement;
    const [be, fe, qa] = req.stages;
    const groupId = req.groupSessionId as string;

    // seq 2: start backend (status_transition)
    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/start`,
      headers: auth(backendToken),
    });

    // seq 3: human chat (CJK + long body > 250 chars to verify <=180 char snippet trimming)
    const longChatBody =
      '关于支付回调的幂等性方案讨论：我们决定在订单退款表新增 idempotency_key 唯一索引，' +
      '当第三方网关重复推送 webhook 时直接命中幂等缓存并返回 200，避免重复触发退款入账。' +
      '同时补充告警监控与重试退避策略，详细压测数据请参考 Grafana 仪表盘，预计明天上午完成联调验证并补充完整的集成测试用例覆盖各种超时与并发重入边界情况。';
    const chat1Res = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupId}/messages`,
      headers: auth(backendToken),
      payload: { content: longChatBody },
    });
    assert.equal(chat1Res.statusCode, 201, chat1Res.body);
    const chat1Msg = chat1Res.json().message;

    // seq 4: human chat (unrelated topic)
    const chat2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupId}/messages`,
      headers: auth(frontendToken),
      payload: { content: '前端按钮圆角和暗黑模式主题色已调整完毕，准备截图评审。' },
    });
    assert.equal(chat2Res.statusCode, 201);
    const chat2Msg = chat2Res.json().message;

    // seq 5: contract_change workflow card with Latin/code identifiers & gitRefs
    const contractRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${be.id}/dispatch`,
      headers: auth(backendToken),
      payload: {
        kind: 'contract_change',
        items: [
          {
            toStageId: fe.id,
            markdownContent:
              'POST /api/v1/refunds 新增必填请求头 `X-Refund-Idempotency-Key` 与错误码 `REFUND_ALREADY_SETTLED`。',
          },
        ],
        gitRefs: [
          {
            branch: 'feat/refund-idempotency',
            commitSha: '99887766',
            changedFiles: ['src/routes/refunds.ts'],
          },
        ],
        syncToMemory: false,
      },
    });
    assert.equal(contractRes.statusCode, 201, contractRes.body);
    const contractCardMsgId = contractRes.json().notifications[0].payload
      .groupMessageId as string;

    // seq 6: rework card from QA to Frontend
    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${qa.id}/start`,
      headers: auth(offlineQaToken),
    });
    const reworkRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${qa.id}/dispatch`,
      headers: auth(offlineQaToken),
      payload: {
        kind: 'rework',
        items: [
          {
            toStageId: fe.id,
            markdownContent: 'Safari 移动端退款弹窗遮罩层滚动穿透，请打回返工修复。',
          },
        ],
        syncToMemory: false,
      },
    });
    assert.equal(reworkRes.statusCode, 201, reworkRes.body);
    const reworkCardMsgId = reworkRes.json().notifications[0].payload
      .groupMessageId as string;

    // seq 8: bot_reply
    const botRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupId}/agent-replies`,
      headers: auth(ownerToken),
      payload: {
        content: '已汇总当前风险：后端已完成退款幂等接口，前端需适配 X-Refund-Idempotency-Key 并修复 Safari 弹窗。',
        compactSummary: '汇总退款幂等契约变更与 Safari 返工项',
        agentKind: 'codex',
        messageKind: 'bot_reply',
      },
    });
    assert.equal(botRes.statusCode, 201);
    const botMsg = botRes.json().message;

    // 2. Hybrid CJK search: query "退款幂等性" finds chat + contract card + bot reply with compact <=180 char snippets
    const cjkSearchRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/group/search?q=${encodeURIComponent('退款幂等性')}&limit=5`,
      headers: auth(frontendToken),
    });
    assert.equal(cjkSearchRes.statusCode, 200, cjkSearchRes.body);
    const cjkSearch = SearchRequirementGroupResponseSchema.parse(cjkSearchRes.json());
    assert.equal(cjkSearch.requirementId, req.id);
    assert.equal(cjkSearch.groupSessionId, groupId);
    assert.ok(cjkSearch.totalMessages >= 8);
    assert.ok(cjkSearch.hits.length >= 2);
    assert.ok(
      cjkSearch.hits.some((h) => h.messageId === chat1Msg.id),
      'CJK hybrid search should recall the refund idempotency discussion',
    );
    for (const hit of cjkSearch.hits) {
      assert.ok(
        hit.snippet.length <= 180,
        `Snippet must be <=180 chars, got ${hit.snippet.length}`,
      );
      assert.ok(hit.score > 0);
    }

    // 3. Latin/code identifier search: "X-Refund-Idempotency-Key" ranks contract_change card #1
    const latinSearchRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/group/search?q=${encodeURIComponent('X-Refund-Idempotency-Key')}`,
      headers: auth(frontendToken),
    });
    assert.equal(latinSearchRes.statusCode, 200, latinSearchRes.body);
    const latinSearch = SearchRequirementGroupResponseSchema.parse(latinSearchRes.json());
    assert.ok(latinSearch.hits.length >= 1);
    assert.equal(latinSearch.hits[0].messageId, contractCardMsgId);
    assert.equal(latinSearch.hits[0].cardKind, 'contract_change');
    assert.equal(latinSearch.hits[0].cardStatus, 'pending');

    // 4. Filter by cardKinds=rework with empty query -> returns only rework cards
    const reworkFilterRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/group/search?cardKinds=rework`,
      headers: auth(ownerToken),
    });
    assert.equal(reworkFilterRes.statusCode, 200, reworkFilterRes.body);
    const reworkFilter = SearchRequirementGroupResponseSchema.parse(reworkFilterRes.json());
    assert.equal(reworkFilter.hits.length, 1);
    assert.equal(reworkFilter.hits[0].messageId, reworkCardMsgId);
    assert.equal(reworkFilter.hits[0].cardKind, 'rework');

    // 5. Filter by kinds=status_transition & author filter
    const transFilterRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/group/search?kinds=status_transition`,
      headers: auth(ownerToken),
    });
    assert.equal(transFilterRes.statusCode, 200, transFilterRes.body);
    const transFilter = SearchRequirementGroupResponseSchema.parse(transFilterRes.json());
    assert.ok(transFilter.hits.length >= 2);
    assert.ok(transFilter.hits.every((h) => h.messageKind === 'status_transition'));

    const authorFilterRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/group/search?author=${encodeURIComponent('林知夏')}`,
      headers: auth(ownerToken),
    });
    assert.equal(authorFilterRes.statusCode, 200, authorFilterRes.body);
    const authorFilter = SearchRequirementGroupResponseSchema.parse(authorFilterRes.json());
    assert.equal(authorFilter.hits.length, 1);
    assert.equal(authorFilter.hits[0].messageId, chat2Msg.id);

    // 6. Targeted window read: aroundSeq + window
    const aroundRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/group-context?aroundSeq=5&window=1&includeContextMarkdown=false`,
      headers: auth(frontendToken),
    });
    assert.equal(aroundRes.statusCode, 200, aroundRes.body);
    const aroundCtx = RequirementGroupContextResponseSchema.parse(aroundRes.json());
    assert.deepEqual(
      aroundCtx.messages.map((m) => m.seq),
      [4, 5, 6],
    );
    assert.equal(aroundCtx.hasMore, true);
    assert.equal(aroundCtx.renderedContextMarkdown, '');

    // 7. Targeted window read: beforeSeq + limit (returned in ascending seq order!)
    const beforeRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/group-context?beforeSeq=6&limit=2&includeContextMarkdown=false`,
      headers: auth(frontendToken),
    });
    assert.equal(beforeRes.statusCode, 200, beforeRes.body);
    const beforeCtx = RequirementGroupContextResponseSchema.parse(beforeRes.json());
    assert.deepEqual(
      beforeCtx.messages.map((m) => m.seq),
      [4, 5],
    );
    assert.equal(beforeCtx.hasMore, true);

    // 8. Targeted window read: exact messageIds lookup
    const byIdsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/group-context?messageIds=${encodeURIComponent(`${botMsg.id},${chat1Msg.id}`)}&includeContextMarkdown=false`,
      headers: auth(frontendToken),
    });
    assert.equal(byIdsRes.statusCode, 200, byIdsRes.body);
    const byIdsCtx = RequirementGroupContextResponseSchema.parse(byIdsRes.json());
    assert.deepEqual(
      byIdsCtx.messages.map((m) => m.id),
      [chat1Msg.id, botMsg.id], // sorted ascending by seq
    );
    assert.equal(byIdsCtx.hasMore, false);

    // 9. Cross-team isolation: Backend (only in Team A) MUST be blocked (403) from searching a Team B requirement
    const isoTeamRes = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: auth(ownerToken),
      payload: { name: 'Search Isolation Team C' },
    });
    assert.equal(isoTeamRes.statusCode, 201);
    const isoTeamId = isoTeamRes.json().team.id as string;
    const isoReqRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${isoTeamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        title: 'Private Team C Requirement',
        stages: [{ name: 'Dev', assigneeUserId: ownerUserId }],
      },
    });
    assert.equal(isoReqRes.statusCode, 201);
    const isoReqId = isoReqRes.json().requirement.id as string;

    const crossTeamSearchRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${isoReqId}/group/search?q=Private`,
      headers: auth(backendToken),
    });
    assert.equal(crossTeamSearchRes.statusCode, 403);

    const missingReqSearchRes = await app.inject({
      method: 'GET',
      url: '/api/v1/requirements/non-existent-req-id/group/search?q=test',
      headers: auth(backendToken),
    });
    assert.equal(missingReqSearchRes.statusCode, 404);
  });

  it('17. Stage block/unblock (+ blockedReason), all-skipped -> done, requirement cancel/reopen & archived filtering', async () => {
    const auth = (token: string) => ({ authorization: `Bearer ${token}` });

    // Unit-check deriveRequirementStatus & deriveStageActions invariants
    assert.equal(deriveRequirementStatus([]), 'todo');
    assert.equal(
      deriveRequirementStatus([{ status: 'skipped' }, { status: 'skipped' }]),
      'done',
    );
    assert.equal(
      deriveRequirementStatus([{ status: 'blocked' }, { status: 'pending' }]),
      'blocked',
    );
    assert.equal(
      deriveRequirementStatus([{ status: 'blocked' }, { status: 'active' }]),
      'in_progress',
    );
    assert.equal(
      deriveRequirementStatus([{ status: 'active' }], { canceled: true }),
      'canceled',
    );

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        title: 'Wave 1 Block/Cancel/Archive Lifecycle',
        stages: [
          { name: 'Backend', assigneeUserId: backendUserId },
          { name: 'Frontend', assigneeUserId: frontendUserId },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const req = RequirementSchema.parse(createRes.json().requirement);
    const [beStage, feStage] = req.stages;

    // Start Backend, then block Backend with a reason -> boardStatus becomes 'blocked'
    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${beStage.id}/start`,
      headers: auth(backendToken),
    });

    const blockRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${beStage.id}/block`,
      headers: auth(backendToken),
      payload: { reason: 'Waiting for Stripe webhook credentials' },
    });
    assert.equal(blockRes.statusCode, 200, blockRes.body);
    const blockedBody = StartRequirementStageResponseSchema.parse(blockRes.json());
    assert.equal(blockedBody.stage.status, 'blocked');
    assert.equal(
      blockedBody.stage.blockedReason,
      'Waiting for Stripe webhook credentials',
    );
    assert.equal(blockedBody.requirement.boardStatus, 'blocked');
    const blockedActions = deriveStageActions(blockedBody.stage, backendUserId);
    assert.equal(blockedActions.primary, 'unblock');
    assert.equal(blockedActions.can.unblock, true);
    assert.equal(blockedActions.can.complete, true);
    assert.equal(blockedActions.can.skip, true);

    // If Frontend starts in parallel while Backend is blocked -> boardStatus becomes 'in_progress'
    const feStart = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${feStage.id}/start`,
      headers: auth(frontendToken),
    });
    assert.equal(feStart.statusCode, 200);
    assert.equal(feStart.json().requirement.boardStatus, 'in_progress');

    // Unblock Backend -> status becomes 'active' and blockedReason is cleared!
    const unblockRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${beStage.id}/unblock`,
      headers: auth(backendToken),
    });
    assert.equal(unblockRes.statusCode, 200, unblockRes.body);
    const unblockedBody = StartRequirementStageResponseSchema.parse(unblockRes.json());
    assert.equal(unblockedBody.stage.status, 'active');
    assert.equal(unblockedBody.stage.blockedReason, null);

    // Skip BOTH stages -> all-skipped MUST derive boardStatus = 'done' (bug fix!)
    const skipBe = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${beStage.id}/skip`,
      headers: auth(backendToken),
    });
    assert.equal(skipBe.statusCode, 200);
    const skipFe = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${feStage.id}/skip`,
      headers: auth(frontendToken),
    });
    assert.equal(skipFe.statusCode, 200);
    assert.equal(skipFe.json().requirement.boardStatus, 'done');

    // Cancel requirement -> canceledAt & canceledReason persisted, boardStatus = 'canceled'
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/cancel`,
      headers: auth(ownerToken),
      payload: { reason: 'Deprioritized for Q3' },
    });
    assert.equal(cancelRes.statusCode, 200, cancelRes.body);
    const canceledReq = RequirementSchema.parse(cancelRes.json().requirement);
    assert.equal(canceledReq.boardStatus, 'canceled');
    assert.ok(canceledReq.canceledAt);
    assert.equal(canceledReq.canceledReason, 'Deprioritized for Q3');

    // Archive requirement -> excluded from default list, included when ?includeArchived=true
    const archiveRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/requirements/${req.id}`,
      headers: auth(ownerToken),
      payload: { archived: true },
    });
    assert.equal(archiveRes.statusCode, 200, archiveRes.body);
    assert.ok(archiveRes.json().requirement.archivedAt);

    const listDefault = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
    });
    assert.equal(
      listDefault.json().requirements.some((r: { id: string }) => r.id === req.id),
      false,
    );

    const listWithArchived = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/requirements?includeArchived=true`,
      headers: auth(ownerToken),
    });
    assert.equal(
      listWithArchived
        .json()
        .requirements.some((r: { id: string }) => r.id === req.id),
      true,
    );

    // Reopen requirement -> clears canceledAt, canceledReason, archivedAt, re-derives boardStatus ('done')
    const reopenRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/reopen`,
      headers: auth(ownerToken),
    });
    assert.equal(reopenRes.statusCode, 200, reopenRes.body);
    const reopenedReq = RequirementSchema.parse(reopenRes.json().requirement);
    assert.equal(reopenedReq.canceledAt, null);
    assert.equal(reopenedReq.canceledReason, null);
    assert.equal(reopenedReq.archivedAt, null);
    assert.equal(reopenedReq.boardStatus, 'done');

    // Verify block/unblock/cancel/reopen transitions were persisted chronologically in group chat
    const groupCtxRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/group-context`,
      headers: auth(ownerToken),
    });
    assert.equal(groupCtxRes.statusCode, 200);
    const groupCtx = RequirementGroupContextResponseSchema.parse(groupCtxRes.json());
    const transitionKinds = groupCtx.messages
      .filter((m) => m.messageKind === 'status_transition')
      .map((m) => m.transitionPayload?.transitionKind);
    assert.ok(transitionKinds.includes('stage_blocked'));
    assert.ok(transitionKinds.includes('stage_unblocked'));
    assert.ok(transitionKinds.includes('requirement_canceled'));
    assert.ok(transitionKinds.includes('requirement_reopened'));
  });

  it('18. Multi-assignee stages: auto-join group chat, multi-assignee queries, and fan-out notifications/cards', async () => {
    const auth = (token: string) => ({ authorization: `Bearer ${token}` });

    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        title: 'Multi-Assignee Stage Collaboration',
        stages: [
          {
            name: 'Design',
            assigneeUserId: ownerUserId,
          },
          {
            name: 'Shared Implementation',
            assigneeUserIds: [backendUserId, frontendUserId, offlineQaUserId],
          },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const req = RequirementSchema.parse(createRes.json().requirement);
    const [designStage, sharedStage] = req.stages;

    // Verify backward-compatible assigneeUserId === assigneeUserIds[0] + hydrated assignees
    assert.equal(sharedStage.assigneeUserId, backendUserId);
    assert.deepEqual(sharedStage.assigneeUserIds, [
      backendUserId,
      frontendUserId,
      offlineQaUserId,
    ]);
    assert.equal(sharedStage.assignees.length, 3);
    assert.equal(isStageAssignedToUser(sharedStage, frontendUserId), true);
    assert.equal(isStageAssignedToUser(sharedStage, offlineQaUserId), true);

    // Non-primary assignee (frontendUser & offlineQa) MUST see requirement in ?mine=true and ?assigneeUserId=
    const feMineRes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/requirements?mine=true`,
      headers: auth(frontendToken),
    });
    assert.equal(feMineRes.statusCode, 200);
    assert.ok(
      feMineRes.json().requirements.some((r: { id: string }) => r.id === req.id),
    );
    const fePerspective = deriveMyRequirementPerspective(req, frontendUserId);
    assert.equal(fePerspective.isAssignedToMe, true);
    assert.equal(fePerspective.primaryStage?.id, sharedStage.id);

    // All 3 multi-assignees MUST be auto-synced into the requirement group chat!
    const groupCtxRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${req.id}/group-context`,
      headers: auth(ownerToken),
    });
    assert.equal(groupCtxRes.statusCode, 200);
    const groupCtx = RequirementGroupContextResponseSchema.parse(groupCtxRes.json());
    const memberIds = (groupCtx.groupSession.members ?? []).map((m) => m.userId);
    assert.ok(memberIds.includes(ownerUserId));
    assert.ok(memberIds.includes(backendUserId));
    assert.ok(memberIds.includes(frontendUserId));
    assert.ok(memberIds.includes(offlineQaUserId));

    // Dispatch task from Design -> Shared Implementation: MUST fan out to ALL 3 assignees!
    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${designStage.id}/start`,
      headers: auth(ownerToken),
    });
    const dispatchRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req.id}/stages/${designStage.id}/dispatch`,
      headers: auth(ownerToken),
      payload: {
        kind: 'task_dispatch',
        items: [
          {
            toStageId: sharedStage.id,
            markdownContent: 'Please coordinate API + UI + QA test plan together.',
          },
        ],
        syncToMemory: false,
      },
    });
    assert.equal(dispatchRes.statusCode, 201, dispatchRes.body);
    const dispatchNotifs = dispatchRes.json().notifications as Array<{
      recipientUserId: string;
      payload: { groupMessageId: string };
    }>;
    assert.equal(dispatchNotifs.length, 3);
    assert.deepEqual(
      new Set(dispatchNotifs.map((n) => n.recipientUserId)),
      new Set([backendUserId, frontendUserId, offlineQaUserId]),
    );
  });

  it('19. Parallel multi-target stage_complete (toStageIds), solo self-handoff (selfHandoff: true) & per-recipient card resolution (1/2 -> 2/2)', async () => {
    const auth = (token: string) => ({ authorization: `Bearer ${token}` });

    // (a) Parallel multi-target stage_complete from Design -> [Backend, Frontend] + per-recipient resolution
    const parallelReqRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        title: 'Parallel Handoff & Per-Recipient Card Resolution',
        stages: [
          { name: 'Design', assigneeUserId: ownerUserId },
          { name: 'Backend', assigneeUserId: backendUserId },
          { name: 'Frontend', assigneeUserId: frontendUserId },
        ],
      },
    });
    assert.equal(parallelReqRes.statusCode, 201, parallelReqRes.body);
    const pReq = RequirementSchema.parse(parallelReqRes.json().requirement);
    const [pDesign, pBe, pFe] = pReq.stages;

    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${pReq.id}/stages/${pDesign.id}/start`,
      headers: auth(ownerToken),
    });

    const parallelHandoffRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${pReq.id}/stages/${pDesign.id}/handoff`,
      headers: auth(ownerToken),
      payload: {
        handoffKind: 'stage_complete',
        toStageIds: [pBe.id, pFe.id],
        markdownContent: '## Design Approved\nBackend and Frontend can implement in parallel.',
        syncToMemory: false,
      },
    });
    assert.equal(parallelHandoffRes.statusCode, 201, parallelHandoffRes.body);
    const parallelBody = SubmitStageHandoffResponseSchema.parse(
      parallelHandoffRes.json(),
    );
    // Design is done ONCE; 2 stage_handoff rows recorded for Backend & Frontend
    assert.equal(
      parallelBody.requirement.stages.find((s) => s.id === pDesign.id)?.status,
      'done',
    );
    assert.equal(parallelBody.handoffs?.length, 2);
    assert.deepEqual(
      new Set(parallelBody.handoffs?.map((h) => h.toStageId)),
      new Set([pBe.id, pFe.id]),
    );
    assert.equal(parallelBody.notifications.length, 2);

    const cardMessageId = parallelBody.notifications[0]?.payload
      .groupMessageId as string;
    assert.ok(cardMessageId);

    // Inspect initial cohesive workflow card in group chat
    const ctx0 = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${pReq.id}/group-context`,
          headers: auth(ownerToken),
        })
      ).json(),
    );
    const initialCard = ctx0.messages.find((m) => m.id === cardMessageId);
    assert.ok(initialCard?.cardPayload);
    assert.deepEqual(initialCard.cardPayload.toStageIds, [pBe.id, pFe.id]);
    assert.deepEqual(initialCard.cardPayload.toStageNames, ['Backend', 'Frontend']);
    assert.equal(initialCard.cardPayload.status, 'pending');
    assert.equal(initialCard.cardPayload.resolvedCount, 0);
    assert.equal(initialCard.cardPayload.totalRecipients, 2);
    assert.deepEqual(initialCard.cardPayload.recipientStatuses, {
      [backendUserId]: 'pending',
      [frontendUserId]: 'pending',
    });

    // Recipient 1 (Backend) resolves -> aggregate card MUST stay 'in_progress' (1/2)!
    const resolve1Res = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${pReq.id}/group/cards/${cardMessageId}/action`,
      headers: auth(backendToken),
      payload: { action: 'resolve', note: 'Backend API ready' },
    });
    assert.equal(resolve1Res.statusCode, 200, resolve1Res.body);
    const resolve1 = ResolveGroupCardActionResponseSchema.parse(resolve1Res.json());
    assert.equal(resolve1.message.cardPayload?.status, 'in_progress');
    assert.equal(resolve1.message.cardPayload?.resolvedCount, 1);
    assert.equal(resolve1.message.cardPayload?.totalRecipients, 2);
    assert.deepEqual(resolve1.message.cardPayload?.recipientStatuses, {
      [backendUserId]: 'resolved',
      [frontendUserId]: 'pending',
    });
    assert.ok(resolve1.transitionMessage?.content.includes('(1/2)'));

    // Recipient 2 (Frontend) resolves -> aggregate card transitions to 'resolved' (2/2)!
    const resolve2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${pReq.id}/group/cards/${cardMessageId}/action`,
      headers: auth(frontendToken),
      payload: { action: 'resolve', note: 'Frontend wired up' },
    });
    assert.equal(resolve2Res.statusCode, 200, resolve2Res.body);
    const resolve2 = ResolveGroupCardActionResponseSchema.parse(resolve2Res.json());
    assert.equal(resolve2.message.cardPayload?.status, 'resolved');
    assert.equal(resolve2.message.cardPayload?.resolvedCount, 2);
    assert.equal(resolve2.message.cardPayload?.totalRecipients, 2);
    assert.deepEqual(resolve2.message.cardPayload?.recipientStatuses, {
      [backendUserId]: 'resolved',
      [frontendUserId]: 'resolved',
    });
    assert.ok(resolve2.transitionMessage?.content.includes('(2/2)'));

    // (b) Solo self-handoff closed loop: stage_complete to another stage owned by the SAME user!
    const soloReqRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(backendToken),
      payload: {
        title: 'Solo Developer Multi-Stage Self-Handoff',
        stages: [
          { name: 'Plan', assigneeUserId: backendUserId },
          { name: 'Build', assigneeUserId: backendUserId },
        ],
      },
    });
    assert.equal(soloReqRes.statusCode, 201, soloReqRes.body);
    const soloReq = RequirementSchema.parse(soloReqRes.json().requirement);
    const [soloPlan, soloBuild] = soloReq.stages;

    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${soloReq.id}/stages/${soloPlan.id}/start`,
      headers: auth(backendToken),
    });

    const soloCompleteRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${soloReq.id}/stages/${soloPlan.id}/handoff`,
      headers: auth(backendToken),
      payload: {
        handoffKind: 'stage_complete',
        toStageId: soloBuild.id,
        markdownContent: '## Plan Done\nReady to implement in Build stage.',
        syncToMemory: false,
      },
    });
    assert.equal(soloCompleteRes.statusCode, 201, soloCompleteRes.body);
    const soloBody = SubmitStageHandoffResponseSchema.parse(soloCompleteRes.json());
    // Ordinary self-delivery records completion as a status_transition without nagging the sender with a self-acceptance card/notification
    assert.equal(soloBody.notifications.length, 0);

    const soloCtx = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${soloReq.id}/group-context`,
          headers: auth(backendToken),
        })
      ).json(),
    );
    const soloTransition = soloCtx.messages.find(
      (m) =>
        m.messageKind === 'status_transition' &&
        m.transitionPayload?.transitionKind === 'stage_completed' &&
        m.transitionPayload?.handoffId === soloBody.handoff.id,
    );
    assert.ok(soloTransition, 'Expected stage_completed status_transition for solo self-delivery');
    assert.equal(
      soloCtx.messages.some((m) => m.cardPayload?.handoffId === soloBody.handoff.id),
      false,
    );

    // Explicit collaboration dispatch (contract_change) to another stage owned by the same user DOES create a selfHandoff card + notification
    const soloChangeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${soloReq.id}/stages/${soloPlan.id}/handoff`,
      headers: auth(backendToken),
      payload: {
        handoffKind: 'contract_change',
        toStageId: soloBuild.id,
        markdownContent: '## API Contract Adjusted\nAdded pagination cursor to response.',
        syncToMemory: false,
      },
    });
    assert.equal(soloChangeRes.statusCode, 201, soloChangeRes.body);
    const soloChangeBody = SubmitStageHandoffResponseSchema.parse(soloChangeRes.json());
    assert.equal(soloChangeBody.notifications.length, 1);
    assert.equal(soloChangeBody.notifications[0]?.recipientUserId, backendUserId);
    assert.equal(soloChangeBody.notifications[0]?.payload.selfHandoff, true);

    const soloCardId = soloChangeBody.notifications[0]?.payload.groupMessageId as string;
    const soloCtxAfterChange = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${soloReq.id}/group-context`,
          headers: auth(backendToken),
        })
      ).json(),
    );
    const soloCard = soloCtxAfterChange.messages.find((m) => m.id === soloCardId);
    assert.ok(soloCard?.cardPayload);
    assert.deepEqual(soloCard.cardPayload.targetUserIds, [backendUserId]);
    assert.deepEqual(soloCard.mentionedUserIds, [backendUserId]);
    assert.deepEqual(soloCard.cardPayload.recipientStatuses, {
      [backendUserId]: 'pending',
    });
  });

  it('20. Open-source friendly permissions (strictStageOwnership): false allows with on-behalf audit annotation; true enforces 403 for non-assignee member', async () => {
    const auth = (token: string) => ({ authorization: `Bearer ${token}` });

    // Default team setting: strictStageOwnership === false (GET allowed for any member)
    const getSettingsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/settings`,
      headers: auth(frontendToken),
    });
    assert.equal(getSettingsRes.statusCode, 200, getSettingsRes.body);
    const initialSettings = TeamSettingsResponseSchema.parse(getSettingsRes.json());
    assert.equal(initialSettings.settings.strictStageOwnership, false);

    // Non-admin member cannot PATCH team settings (403)
    const memberPatchDenied = await app.inject({
      method: 'PATCH',
      url: `/api/v1/teams/${teamId}/settings`,
      headers: auth(frontendToken),
      payload: { strictStageOwnership: true },
    });
    assert.equal(memberPatchDenied.statusCode, 403);

    // Create a requirement owned by ownerUser, with Backend stage assigned ONLY to backendUser
    const permReqRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        title: 'Strict Stage Ownership Toggle Verification',
        stages: [
          { name: 'Backend', assigneeUserId: backendUserId },
          { name: 'QA', assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(permReqRes.statusCode, 201, permReqRes.body);
    const permReq = RequirementSchema.parse(permReqRes.json().requirement);
    const [pBe, pQa] = permReq.stages;

    // 1. With strictStageOwnership = false (default), frontendUser (non-assignee, non-owner, non-admin)
    //    CAN start Backend stage, and the group chat transition carries an on-behalf annotation!
    const onBehalfStart = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${permReq.id}/stages/${pBe.id}/start`,
      headers: {
        ...auth(frontendToken),
        'accept-language': 'en',
      },
    });
    assert.equal(onBehalfStart.statusCode, 200, onBehalfStart.body);

    const groupCtx = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${permReq.id}/group-context`,
          headers: auth(ownerToken),
        })
      ).json(),
    );
    const startMsg = groupCtx.messages.find(
      (m) =>
        m.messageKind === 'status_transition' &&
        m.transitionPayload?.transitionKind === 'stage_started',
    );
    assert.ok(startMsg);
    assert.ok(
      startMsg.content.includes('(on behalf of'),
      `expected on-behalf annotation, got: ${startMsg.content}`,
    );
    assert.ok((startMsg.transitionPayload?.actedOnBehalfOf?.length ?? 0) > 0);

    // 2. Owner enables strictStageOwnership = true
    const enableStrictRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/teams/${teamId}/settings`,
      headers: auth(ownerToken),
      payload: { strictStageOwnership: true },
    });
    assert.equal(enableStrictRes.statusCode, 200, enableStrictRes.body);
    assert.equal(
      TeamSettingsResponseSchema.parse(enableStrictRes.json()).settings
        .strictStageOwnership,
      true,
    );

    try {
      // Non-assignee member (frontendUser) MUST now get 403 stage_ownership_required on:
      // (a) transitionStage (block)
      const deniedBlock = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${permReq.id}/stages/${pBe.id}/block`,
        headers: auth(frontendToken),
        payload: { reason: 'Should be rejected' },
      });
      assert.equal(deniedBlock.statusCode, 403, deniedBlock.body);
      assert.equal(deniedBlock.json().error, 'stage_ownership_required');

      // (b) submitStageHandoff
      const deniedHandoff = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${permReq.id}/stages/${pBe.id}/handoff`,
        headers: auth(frontendToken),
        payload: {
          handoffKind: 'stage_complete',
          toStageId: pQa.id,
          markdownContent: 'Unauthorized completion attempt',
          syncToMemory: false,
        },
      });
      assert.equal(deniedHandoff.statusCode, 403, deniedHandoff.body);
      assert.equal(deniedHandoff.json().error, 'stage_ownership_required');

      // (c) dispatchStageTasks
      const deniedDispatch = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${permReq.id}/stages/${pBe.id}/dispatch`,
        headers: auth(frontendToken),
        payload: {
          kind: 'task_dispatch',
          items: [{ toStageId: pQa.id, markdownContent: 'Unauthorized dispatch' }],
          syncToMemory: false,
        },
      });
      assert.equal(deniedDispatch.statusCode, 403, deniedDispatch.body);
      assert.equal(deniedDispatch.json().error, 'stage_ownership_required');

      // Actual assignee (backendUser) & team owner STILL succeed under strict mode!
      const assigneeBlock = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${permReq.id}/stages/${pBe.id}/block`,
        headers: auth(backendToken),
        payload: { reason: 'Blocked by assignee' },
      });
      assert.equal(assigneeBlock.statusCode, 200, assigneeBlock.body);

      const ownerUnblock = await app.inject({
        method: 'POST',
        url: `/api/v1/requirements/${permReq.id}/stages/${pBe.id}/unblock`,
        headers: auth(ownerToken),
      });
      assert.equal(ownerUnblock.statusCode, 200, ownerUnblock.body);
    } finally {
      // Restore default strictStageOwnership = false
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/teams/${teamId}/settings`,
        headers: auth(ownerToken),
        payload: { strictStageOwnership: false },
      });
    }
  });

  it('21. Verifier #79 regression: per-stage parallel card resolution (direct done, on-behalf complete, multi-assignee, partial delete) & non-recipient apply preserves assignee notifications', async () => {
    const auth = (token: string) => ({ authorization: `Bearer ${token}` });

    // (a) Parallel card targeting Stage A (multi-assignee: Backend + Frontend) & Stage B (QA)
    //     Marking Stage A directly `done` MUST resolve ONLY Backend & Frontend (2/3, in_progress),
    //     keeping QA pending; marking Stage B `done` finishes the card (3/3, resolved).
    const req1Res = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        title: 'Parallel Direct Done & Multi-Assignee Regression',
        stages: [
          { name: 'Design', assigneeUserId: ownerUserId },
          { name: 'Impl', assigneeUserIds: [backendUserId, frontendUserId] },
          { name: 'QA', assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(req1Res.statusCode, 201, req1Res.body);
    const req1 = RequirementSchema.parse(req1Res.json().requirement);
    const [r1Design, r1Impl, r1Qa] = req1.stages;

    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req1.id}/stages/${r1Design.id}/start`,
      headers: auth(ownerToken),
    });
    const r1Handoff = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req1.id}/stages/${r1Design.id}/handoff`,
      headers: auth(ownerToken),
      payload: {
        handoffKind: 'stage_complete',
        toStageIds: [r1Impl.id, r1Qa.id],
        markdownContent: 'Parallel handoff to multi-assignee Impl + QA.',
        syncToMemory: false,
      },
    });
    assert.equal(r1Handoff.statusCode, 201, r1Handoff.body);
    assert.equal(r1Handoff.json().notifications.length, 3);
    const r1CardId = r1Handoff.json().notifications[0].payload
      .groupMessageId as string;

    // Direct `PATCH /status { status: 'done' }` on multi-assignee Impl stage
    const directImplDone = await app.inject({
      method: 'PATCH',
      url: `/api/v1/requirements/${req1.id}/stages/${r1Impl.id}/status`,
      headers: auth(backendToken),
      payload: { status: 'done' },
    });
    assert.equal(directImplDone.statusCode, 200, directImplDone.body);

    const ctxAfterImplDone = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${req1.id}/group-context`,
          headers: auth(ownerToken),
        })
      ).json(),
    );
    const cardAfterImplDone = ctxAfterImplDone.messages.find(
      (m) => m.id === r1CardId,
    )?.cardPayload;
    assert.equal(cardAfterImplDone?.status, 'in_progress');
    assert.equal(cardAfterImplDone?.resolvedCount, 2);
    assert.equal(cardAfterImplDone?.totalRecipients, 3);
    assert.deepEqual(cardAfterImplDone?.recipientStatuses, {
      [backendUserId]: 'resolved',
      [frontendUserId]: 'resolved',
      [offlineQaUserId]: 'pending',
    });

    // Direct `PATCH /status { status: 'done' }` on QA stage -> card now 3/3 resolved
    const directQaDone = await app.inject({
      method: 'PATCH',
      url: `/api/v1/requirements/${req1.id}/stages/${r1Qa.id}/status`,
      headers: auth(offlineQaToken),
      payload: { status: 'done' },
    });
    assert.equal(directQaDone.statusCode, 200, directQaDone.body);

    const ctxAfterQaDone = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${req1.id}/group-context`,
          headers: auth(ownerToken),
        })
      ).json(),
    );
    const cardAfterQaDone = ctxAfterQaDone.messages.find(
      (m) => m.id === r1CardId,
    )?.cardPayload;
    assert.equal(cardAfterQaDone?.status, 'resolved');
    assert.equal(cardAfterQaDone?.resolvedCount, 3);
    assert.equal(cardAfterQaDone?.totalRecipients, 3);

    // (b) On-behalf `submitStageHandoff` (Owner completes Backend stage of parallel [Backend, Frontend] card)
    //     MUST resolve ONLY Backend, NOT Frontend!
    const req2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        title: 'On-Behalf Complete & Partial Delete Regression',
        stages: [
          { name: 'Spec', assigneeUserId: ownerUserId },
          { name: 'Backend', assigneeUserId: backendUserId },
          { name: 'Frontend', assigneeUserId: frontendUserId },
          { name: 'QA', assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(req2Res.statusCode, 201, req2Res.body);
    const req2 = RequirementSchema.parse(req2Res.json().requirement);
    const [r2Spec, r2Be, r2Fe, r2Qa] = req2.stages;

    await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req2.id}/stages/${r2Spec.id}/start`,
      headers: auth(ownerToken),
    });
    const r2Handoff = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req2.id}/stages/${r2Spec.id}/handoff`,
      headers: auth(ownerToken),
      payload: {
        handoffKind: 'stage_complete',
        toStageIds: [r2Be.id, r2Fe.id],
        markdownContent: 'Spec handoff to Backend + Frontend.',
        syncToMemory: false,
      },
    });
    assert.equal(r2Handoff.statusCode, 201);
    const r2CardId = r2Handoff.json().notifications[0].payload
      .groupMessageId as string;

    // Owner (non-recipient of card!) completes Backend stage via submitStageHandoff
    const ownerCompleteBe = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req2.id}/stages/${r2Be.id}/handoff`,
      headers: auth(ownerToken),
      payload: {
        handoffKind: 'stage_complete',
        toStageId: r2Qa.id,
        markdownContent: 'Completed Backend on behalf of assignee.',
        syncToMemory: false,
      },
    });
    assert.equal(ownerCompleteBe.statusCode, 201, ownerCompleteBe.body);

    const ctxAfterOnBehalf = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${req2.id}/group-context`,
          headers: auth(ownerToken),
        })
      ).json(),
    );
    const r2CardAfterBe = ctxAfterOnBehalf.messages.find(
      (m) => m.id === r2CardId,
    )?.cardPayload;
    assert.equal(r2CardAfterBe?.status, 'in_progress');
    assert.equal(r2CardAfterBe?.resolvedCount, 1);
    assert.equal(r2CardAfterBe?.totalRecipients, 2);
    assert.deepEqual(r2CardAfterBe?.recipientStatuses, {
      [backendUserId]: 'resolved',
      [frontendUserId]: 'pending',
    });

    // (c) Non-recipient `apply` on an assigned contract_change card MUST NOT dismiss assignees' pending notifications,
    //     and deleting ONE stage of a parallel card MUST NOT ignore the other stage's recipient!
    const ccPush = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req2.id}/stages/${r2Spec.id}/handoff`,
      headers: auth(ownerToken),
      payload: {
        handoffKind: 'contract_change',
        toStageIds: [r2Fe.id, r2Qa.id],
        markdownContent: 'Contract update targeting Frontend and QA.',
        syncToMemory: false,
      },
    });
    assert.equal(ccPush.statusCode, 201, ccPush.body);
    const ccNotifs = ccPush.json().notifications as Array<{
      id: string;
      recipientUserId: string;
      payload: { groupMessageId: string };
    }>;
    assert.equal(ccNotifs.length, 2);
    const ccCardId = ccNotifs[0].payload.groupMessageId;

    // Owner (NOT in targetUserIds [frontendUserId, offlineQaUserId]) clicks `apply`
    const ownerApplyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${req2.id}/group/cards/${ccCardId}/action`,
      headers: auth(ownerToken),
      payload: { action: 'apply' },
    });
    assert.equal(ownerApplyRes.statusCode, 200, ownerApplyRes.body);
    const ownerApplyBody = ResolveGroupCardActionResponseSchema.parse(
      ownerApplyRes.json(),
    );
    assert.deepEqual(ownerApplyBody.message.cardPayload?.recipientStatuses, {
      [frontendUserId]: 'pending',
      [offlineQaUserId]: 'pending',
    });

    // Verify Frontend's and QA's pending notifications were NOT dismissed!
    const feSync = RequirementSyncResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/teams/${teamId}/requirements/sync`,
          headers: auth(frontendToken),
        })
      ).json(),
    );
    const feCcNotif = feSync.unreadNotifications.find(
      (n) => n.id === ccNotifs.find((x) => x.recipientUserId === frontendUserId)?.id,
    );
    assert.equal(feCcNotif?.actionStatus, 'pending');

    const qaSync = RequirementSyncResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/teams/${teamId}/requirements/sync`,
          headers: auth(offlineQaToken),
        })
      ).json(),
    );
    const qaCcNotif = qaSync.unreadNotifications.find(
      (n) => n.id === ccNotifs.find((x) => x.recipientUserId === offlineQaUserId)?.id,
    );
    assert.equal(qaCcNotif?.actionStatus, 'pending');

    // Now delete ONLY Frontend stage via PUT /stages -> card MUST mark Frontend 'ignored'
    // while keeping QA 'pending' (NOT blindly closing the entire parallel card!)
    const delFeStage = await app.inject({
      method: 'PUT',
      url: `/api/v1/requirements/${req2.id}/stages`,
      headers: auth(ownerToken),
      payload: {
        stages: [
          { id: r2Spec.id, name: r2Spec.name, position: 0, assigneeUserId: ownerUserId },
          { id: r2Be.id, name: r2Be.name, position: 1, assigneeUserId: backendUserId },
          { id: r2Qa.id, name: r2Qa.name, position: 2, assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(delFeStage.statusCode, 200, delFeStage.body);

    const ctxAfterDelFe = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${req2.id}/group-context`,
          headers: auth(ownerToken),
        })
      ).json(),
    );
    const ccCardAfterDelFe = ctxAfterDelFe.messages.find(
      (m) => m.id === ccCardId,
    )?.cardPayload;
    assert.equal(ccCardAfterDelFe?.status, 'pending');
    assert.equal(ccCardAfterDelFe?.resolvedCount, 1);
    assert.equal(ccCardAfterDelFe?.totalRecipients, 2);
    assert.deepEqual(ccCardAfterDelFe?.recipientStatuses, {
      [frontendUserId]: 'ignored',
      [offlineQaUserId]: 'pending',
    });
  });

  it('22. Group chat mention targeting, active-member-only @mention, invite/kick/leave + lockReason, isGroupMember, notifications_read WS, removed-team-member leak fix & SSE CORS allowlist', async () => {
    const auth = (token: string) => ({
      authorization: `Bearer ${token}`,
      'accept-language': 'zh-CN',
    });
    const openWs = async (token: string, tid = teamId) => {
      const events: WsNotificationEvent[] = [];
      const ws = new WebSocket(
        `${wsBaseUrl}/api/v1/ws/notifications?token=${encodeURIComponent(token)}&teamId=${encodeURIComponent(tid)}`,
      );
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.on('message', (d) =>
        events.push(WsNotificationEventSchema.parse(JSON.parse(d.toString()))),
      );
      return { ws, events };
    };

    // Create a requirement where:
    // - creator = ownerUserId ('creator')
    // - owner = backendUserId ('owner')
    // - stage multi-assignee = [backendUserId, frontendUserId] (frontendUserId is ONLY in assigneeUserIds!)
    // - offlineQaUserId is a valid team member who is NOT a requirement participant / group member
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: auth(ownerToken),
      payload: {
        sprintId: activeSprintId,
        title: '群聊成员管理与定向@提及全链路',
        ownerUserId: backendUserId,
        stages: [
          {
            name: '联调开发',
            assigneeUserIds: [backendUserId, frontendUserId],
          },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const req = RequirementSchema.parse(createRes.json().requirement);
    const groupSessionId = req.groupSessionId!;
    assert.equal(req.isGroupMember, true);

    // Verify lock metadata on groupSession.members (creator > owner > stage_assignee)
    const initCtx = RequirementGroupContextResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/requirements/${req.id}/group-context`,
          headers: auth(ownerToken),
        })
      ).json(),
    );
    const memberById = new Map(
      (initCtx.groupSession.members ?? []).map((m) => [m.userId, m]),
    );
    assert.equal(memberById.get(ownerUserId)?.locked, true);
    assert.equal(memberById.get(ownerUserId)?.lockReason, 'creator');
    assert.equal(memberById.get(backendUserId)?.locked, true);
    assert.equal(memberById.get(backendUserId)?.lockReason, 'owner');
    assert.equal(memberById.get(frontendUserId)?.locked, true);
    assert.equal(memberById.get(frontendUserId)?.lockReason, 'stage_assignee');
    assert.equal(memberById.has(offlineQaUserId), false);

    // Non-member QA sees isGroupMember === false and is blocked (403 not_group_member) from posting or inviting/kicking
    const qaSyncBefore = RequirementSyncResponseSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/teams/${teamId}/requirements/sync`,
          headers: auth(offlineQaToken),
        })
      ).json(),
    );
    assert.equal(
      qaSyncBefore.requirements.find((r) => r.id === req.id)?.isGroupMember,
      false,
    );
    const nonMemberPost = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupSessionId}/messages`,
      headers: auth(offlineQaToken),
      payload: { content: '非群成员尝试发言' },
    });
    assert.equal(nonMemberPost.statusCode, 403);
    assert.equal(nonMemberPost.json().error, 'not_group_member');

    const nonMemberInvite = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupSessionId}/members`,
      headers: auth(offlineQaToken),
      payload: { userIds: [offlineQaUserId] },
    });
    assert.equal(nonMemberInvite.statusCode, 403);

    // Connect live WS for Backend (sender), Frontend (active member), Owner (unmentioned member), QA (non-member)
    const [beConn, feConn, ownerConn, qaConn] = await Promise.all([
      openWs(backendToken),
      openWs(frontendToken),
      openWs(ownerToken),
      openWs(offlineQaToken),
    ]);

    try {
      // 1. Human @mention: Backend mentions Frontend (active member), Backend (self), AND QA (non-member)!
      const mentionPost = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${groupSessionId}/messages`,
        headers: auth(backendToken),
        payload: {
          content: '@林知夏 @质检同学 请看下接口文档',
          mentionedUserIds: [frontendUserId, backendUserId, offlineQaUserId],
          mentionTargets: [
            { kind: 'user', userId: frontendUserId, displayName: '林知夏' },
            { kind: 'user', userId: offlineQaUserId, displayName: '质检同学' },
          ],
        },
      });
      assert.equal(mentionPost.statusCode, 201, mentionPost.body);
      const mentionMsg = mentionPost.json().message;
      // Non-group-member QA MUST be stripped from persisted mentions & targets
      assert.equal(mentionMsg.mentionedUserIds.includes(frontendUserId), true);
      assert.equal(mentionMsg.mentionedUserIds.includes(offlineQaUserId), false);
      assert.equal(
        mentionMsg.mentionTargets.some(
          (t: { userId?: string | null }) => t.userId === offlineQaUserId,
        ),
        false,
      );

      // Frontend receives BOTH WS notification_created(group_mention) AND WS requirement_group_message(mentionedMe: true)
      const feNotifEv = await waitForWsEvent(
        feConn.events,
        (e) =>
          e.type === 'notification_created' &&
          e.notification.kind === 'group_mention' &&
          e.notification.payload?.groupMessageId === mentionMsg.id,
      );
      assert.equal(feNotifEv.type, 'notification_created');
      const feGroupNotifId = feNotifEv.notification.id;

      const feMsgEv = await waitForWsEvent(
        feConn.events,
        (e) =>
          e.type === 'requirement_group_message' &&
          e.message.id === mentionMsg.id,
      );
      assert.equal(feMsgEv.type, 'requirement_group_message');
      assert.equal(feMsgEv.mentionedMe, true);

      // Owner (unmentioned active member) & Backend (self-mention sender) receive requirement_group_message with mentionedMe: false
      const ownerMsgEv = await waitForWsEvent(
        ownerConn.events,
        (e) =>
          e.type === 'requirement_group_message' &&
          e.message.id === mentionMsg.id,
      );
      assert.equal(ownerMsgEv.type, 'requirement_group_message');
      assert.equal(ownerMsgEv.mentionedMe, false);

      const beMsgEv = await waitForWsEvent(
        beConn.events,
        (e) =>
          e.type === 'requirement_group_message' &&
          e.message.id === mentionMsg.id,
      );
      assert.equal(beMsgEv.type, 'requirement_group_message');
      assert.equal(beMsgEv.mentionedMe, false);

      // Wait briefly and confirm neither Backend (self-mention) nor QA (non-member) received notification_created or QA group msg
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(
        beConn.events.some(
          (e) =>
            e.type === 'notification_created' &&
            e.notification.payload?.groupMessageId === mentionMsg.id,
        ),
        false,
      );
      assert.equal(
        qaConn.events.some(
          (e) =>
            (e.type === 'notification_created' &&
              e.notification.payload?.groupMessageId === mentionMsg.id) ||
            (e.type === 'requirement_group_message' &&
              e.message.id === mentionMsg.id),
        ),
        false,
      );

      // 2. Multi-device notifications_read WS sync: mark single read + read-all
      const markOneRes = await app.inject({
        method: 'POST',
        url: `/api/v1/notifications/${feGroupNotifId}/read`,
        headers: auth(frontendToken),
      });
      assert.equal(markOneRes.statusCode, 200, markOneRes.body);
      const readOneEv = await waitForWsEvent(
        feConn.events,
        (e) =>
          e.type === 'notifications_read' &&
          e.all === false &&
          e.notificationIds.includes(feGroupNotifId),
      );
      assert.equal(readOneEv.type, 'notifications_read');
      assert.equal(readOneEv.teamId, teamId);
      assert.equal(readOneEv.unreadCount, markOneRes.json().unreadCount);

      const markAllRes = await app.inject({
        method: 'POST',
        url: `/api/v1/notifications/read-all?teamId=${teamId}`,
        headers: auth(frontendToken),
        payload: { teamId },
      });
      assert.equal(markAllRes.statusCode, 200, markAllRes.body);
      const readAllEv = await waitForWsEvent(
        feConn.events,
        (e) => e.type === 'notifications_read' && e.all === true,
      );
      assert.equal(readAllEv.type, 'notifications_read');
      assert.equal(readAllEv.unreadCount, 0);

      // 3. Invite QA into group chat -> emits messageKind='system' + WS requirement_group_members_updated -> QA gets isGroupMember=true & can be mentioned/post
      const inviteRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${groupSessionId}/members`,
        headers: auth(backendToken),
        payload: { userIds: [offlineQaUserId] },
      });
      assert.equal(inviteRes.statusCode, 200, inviteRes.body);
      const qaInvitedMember = inviteRes
        .json()
        .members.find((m: { userId: string }) => m.userId === offlineQaUserId);
      assert.equal(qaInvitedMember?.locked, false);
      assert.equal(qaInvitedMember?.lockReason, null);

      const qaMemberUpdatedEv = await waitForWsEvent(
        qaConn.events,
        (e) =>
          e.type === 'requirement_group_members_updated' &&
          e.groupSessionId === groupSessionId &&
          e.addedUserIds.includes(offlineQaUserId),
      );
      assert.equal(qaMemberUpdatedEv.type, 'requirement_group_members_updated');
      assert.equal(qaMemberUpdatedEv.actorUserId, backendUserId);

      const joinSysMsgEv = await waitForWsEvent(
        feConn.events,
        (e) =>
          e.type === 'requirement_group_message' &&
          e.groupSessionId === groupSessionId &&
          e.message.messageKind === 'system' &&
          e.message.metadata?.systemType === 'members_added',
      );
      assert.equal(joinSysMsgEv.type, 'requirement_group_message');

      // Invited QA now sees isGroupMember === true
      const qaReqDetail = RequirementSchema.parse(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/requirements/${req.id}`,
            headers: auth(offlineQaToken),
          })
        ).json().requirement,
      );
      assert.equal(qaReqDetail.isGroupMember, true);

      // Now Backend CAN mention QA, and QA CAN post
      const mentionQaRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${groupSessionId}/messages`,
        headers: auth(backendToken),
        payload: {
          content: '@质检同学 欢迎入群，请验收',
          mentionedUserIds: [offlineQaUserId],
        },
      });
      assert.equal(mentionQaRes.statusCode, 201, mentionQaRes.body);
      const mentionQaMsg = mentionQaRes.json().message;
      assert.deepEqual(mentionQaMsg.mentionedUserIds, [offlineQaUserId]);

      const qaMentionNotif = await waitForWsEvent(
        qaConn.events,
        (e) =>
          e.type === 'notification_created' &&
          e.notification.kind === 'group_mention' &&
          e.notification.payload?.groupMessageId === mentionQaMsg.id,
      );
      assert.equal(qaMentionNotif.type, 'notification_created');
      const qaMentionMsgEv = await waitForWsEvent(
        qaConn.events,
        (e) =>
          e.type === 'requirement_group_message' &&
          e.message.id === mentionQaMsg.id,
      );
      assert.equal(qaMentionMsgEv.type, 'requirement_group_message');
      assert.equal(qaMentionMsgEv.mentionedMe, true);

      const qaPostOk = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${groupSessionId}/messages`,
        headers: auth(offlineQaToken),
        payload: { content: '收到，马上开始验证' },
      });
      assert.equal(qaPostOk.statusCode, 201, qaPostOk.body);

      // 4. Mandatory member lock: creator, owner, AND secondary multi-assignee (frontendUserId in assigneeUserIds) CANNOT be kicked or self-leave (409)
      for (const [lockedUid, actorTok] of [
        [ownerUserId, ownerToken],
        [backendUserId, backendToken],
        [frontendUserId, frontendToken],
        [frontendUserId, ownerToken],
      ] as const) {
        const res = await app.inject({
          method: 'DELETE',
          url: `/api/v1/sessions/${groupSessionId}/members/${lockedUid}`,
          headers: auth(actorTok),
        });
        assert.equal(res.statusCode, 409, `Expected 409 for locked ${lockedUid}: ${res.body}`);
        assert.equal(res.json().error, 'requirement_member_locked');
      }

      // 5. Kick invited guest QA -> emits system notice + WS requirement_group_members_updated (including to kicked QA!)
      const kickQaRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sessions/${groupSessionId}/members/${offlineQaUserId}`,
        headers: auth(backendToken),
      });
      assert.equal(kickQaRes.statusCode, 200, kickQaRes.body);
      assert.equal(
        kickQaRes.json().members.some((m: { userId: string }) => m.userId === offlineQaUserId),
        false,
      );

      const qaKickedEv = await waitForWsEvent(
        qaConn.events,
        (e) =>
          e.type === 'requirement_group_members_updated' &&
          e.groupSessionId === groupSessionId &&
          e.removedUserIds.includes(offlineQaUserId),
      );
      assert.equal(qaKickedEv.type, 'requirement_group_members_updated');
      assert.equal(qaKickedEv.actorUserId, backendUserId);

      const kickSysMsgEv = await waitForWsEvent(
        feConn.events,
        (e) =>
          e.type === 'requirement_group_message' &&
          e.groupSessionId === groupSessionId &&
          e.message.messageKind === 'system' &&
          e.message.metadata?.systemType === 'member_removed',
      );
      assert.equal(kickSysMsgEv.type, 'requirement_group_message');

      // Kicked QA is blocked from posting again
      const kickedPostRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${groupSessionId}/messages`,
        headers: auth(offlineQaToken),
        payload: { content: '被移出后尝试发言' },
      });
      assert.equal(kickedPostRes.statusCode, 403);
      assert.equal(kickedPostRes.json().error, 'not_group_member');

      // 6. Voluntary self-leave: re-invite QA, then QA leaves voluntarily -> 200 + systemType='member_left'
      const reinviteRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${groupSessionId}/members`,
        headers: auth(ownerToken),
        payload: { userIds: [offlineQaUserId] },
      });
      assert.equal(reinviteRes.statusCode, 200);

      const leaveRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sessions/${groupSessionId}/members/${offlineQaUserId}`,
        headers: auth(offlineQaToken),
      });
      assert.equal(leaveRes.statusCode, 200, leaveRes.body);
      const leaveSysMsgEv = await waitForWsEvent(
        feConn.events,
        (e) =>
          e.type === 'requirement_group_message' &&
          e.groupSessionId === groupSessionId &&
          e.message.messageKind === 'system' &&
          e.message.metadata?.systemType === 'member_left',
      );
      assert.equal(leaveSysMsgEv.type, 'requirement_group_message');

      // 6b. Invited team viewer: cannot kick another member (403), CAN voluntarily self-leave (200)
      const groupViewerInv = await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/members`,
        headers: auth(ownerToken),
        payload: {
          email: 'group-viewer@tboat.reqtest',
          displayName: '群聊只读成员',
          password: 'password123',
          role: 'viewer',
        },
      });
      assert.equal(groupViewerInv.statusCode, 201, groupViewerInv.body);
      const groupViewerId = groupViewerInv.json().member.userId as string;
      const groupViewerLogin = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'group-viewer@tboat.reqtest', password: 'password123' },
      });
      const groupViewerToken = groupViewerLogin.json().token as string;
      const addViewerRes = await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${groupSessionId}/members`,
        headers: auth(ownerToken),
        payload: { userIds: [groupViewerId] },
      });
      assert.equal(addViewerRes.statusCode, 200, addViewerRes.body);
      const viewerKickOther = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sessions/${groupSessionId}/members/${backendUserId}`,
        headers: auth(groupViewerToken),
      });
      assert.equal(viewerKickOther.statusCode, 403);
      const viewerLeaveSelf = await app.inject({
        method: 'DELETE',
        url: `/api/v1/sessions/${groupSessionId}/members/${groupViewerId}`,
        headers: auth(groupViewerToken),
      });
      assert.equal(viewerLeaveSelf.statusCode, 200, viewerLeaveSelf.body);
      assert.equal(
        viewerLeaveSelf.json().members.some((m: { userId: string }) => m.userId === groupViewerId),
        false,
      );

      // 7. Removed team member WS leak fix & live DB subscribe re-check
      const tempInv = await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/members`,
        headers: auth(ownerToken),
        payload: {
          email: 'temp-removed@tboat.reqtest',
          displayName: '即将离职成员',
          password: 'password123',
          role: 'member',
        },
      });
      assert.equal(tempInv.statusCode, 201, tempInv.body);
      const tempUserId = tempInv.json().member.userId as string;
      const tempLogin = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'temp-removed@tboat.reqtest', password: 'password123' },
      });
      const tempToken = tempLogin.json().token as string;

      await app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${groupSessionId}/members`,
        headers: auth(ownerToken),
        payload: { userIds: [tempUserId] },
      });
      const tempConn = await openWs(tempToken);
      try {
        // Remove temp user from team -> must set leftAt on session_members & stop WS group pushes
        const delTeamMember = await app.inject({
          method: 'DELETE',
          url: `/api/v1/teams/${teamId}/members/${tempUserId}`,
          headers: auth(ownerToken),
        });
        assert.equal(delTeamMember.statusCode, 200, delTeamMember.body);

        // Post new secret message in group chat
        const afterRemovePost = await app.inject({
          method: 'POST',
          url: `/api/v1/sessions/${groupSessionId}/messages`,
          headers: auth(ownerToken),
          payload: { content: '仅在职成员可见的内部讨论' },
        });
        assert.equal(afterRemovePost.statusCode, 201);
        const secretMsgId = afterRemovePost.json().message.id as string;

        await waitForWsEvent(
          feConn.events,
          (e) => e.type === 'requirement_group_message' && e.message.id === secretMsgId,
        );

        // Sending subscribe for removed team MUST NOT return pong (DB re-checked!)
        const pongCountBefore = tempConn.events.filter((e) => e.type === 'pong').length;
        tempConn.ws.send(JSON.stringify({ type: 'subscribe', teamId }));
        await new Promise((r) => setTimeout(r, 150));

        assert.equal(
          tempConn.events.some(
            (e) => e.type === 'requirement_group_message' && e.message.id === secretMsgId,
          ),
          false,
          'Removed team member must NOT receive subsequent group chat WS messages',
        );
        assert.equal(
          tempConn.events.filter((e) => e.type === 'pong').length,
          pongCountBefore,
          'Removed team member subscribe frame must be rejected by live DB check',
        );
      } finally {
        tempConn.ws.close();
      }

      // 8. SSE CORS strict allowlist: arbitrary origin MUST NOT be reflected
      const httpBase = wsBaseUrl.replace(/^ws:/, 'http:');
      const evilCtrl = new AbortController();
      try {
        const evilSse = await fetch(
          `${httpBase}/api/v1/sessions/${groupSessionId}/stream`,
          {
            headers: {
              authorization: `Bearer ${ownerToken}`,
              origin: 'https://evil.example',
            },
            signal: evilCtrl.signal,
          },
        );
        assert.equal(evilSse.status, 200);
        assert.equal(evilSse.headers.get('access-control-allow-origin'), null);
      } finally {
        evilCtrl.abort();
      }
    } finally {
      beConn.ws.close();
      feConn.ws.close();
      ownerConn.ws.close();
      qaConn.ws.close();
    }
  });

  it('23. Hard-gate governance: HTTP PRD secret scan parity (Decision #3) & structured backfillRequirementGroupChats without fragile English LIKE (P0-16)', async () => {
    const fakeKey = `OPENAI_API_KEY=${'sk-proj-' + 'x'.repeat(32)}`;
    const sprintField = activeSprintId ? { sprintId: activeSprintId } : {};

    // 1. POST /api/v1/teams/:teamId/requirements blocks secrets in prdContent with 422 secret_scan_failed
    const createBlocked = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        ...sprintField,
        title: 'Secret PRD Create Guard',
        prdContent: `## Config\n${fakeKey}\n`,
      },
    });
    assert.equal(createBlocked.statusCode, 422, createBlocked.body);
    assert.equal(createBlocked.json().error, 'secret_scan_failed');
    assert.ok(Array.isArray(createBlocked.json().findings) && createBlocked.json().findings.length > 0);

    // 2. Clean requirement creates fine; PATCH with secret in prdContent is blocked with 422 secret_scan_failed
    const createClean = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: { authorization: `Bearer ${ownerToken}`, 'accept-language': 'en' },
      payload: {
        ...sprintField,
        title: 'Implement OAuth login flow for 北京 office users',
        prdContent: 'Support PKCE flow, token refresh, and session revocation across clients.',
      },
    });
    assert.equal(createClean.statusCode, 201, createClean.body);
    const enReq = createClean.json().requirement;

    const patchBlocked = await app.inject({
      method: 'PATCH',
      url: `/api/v1/requirements/${enReq.id}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        prdContent: `Updated PRD with leaked secret:\n${fakeKey}\n`,
      },
    });
    assert.equal(patchBlocked.statusCode, 422, patchBlocked.body);
    assert.equal(patchBlocked.json().error, 'secret_scan_failed');
    assert.ok(Array.isArray(patchBlocked.json().findings) && patchBlocked.json().findings.length > 0);

    // 3. P0-16: Structured backfill repairs legacy English init banner on Chinese requirement
    //    without touching ordinary user chat messages or flipping predominantly-English requirements with 1-2 stray Han chars.
    const zhReqRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: { authorization: `Bearer ${ownerToken}`, 'accept-language': 'en' },
      payload: {
        ...sprintField,
        title: '支付退款状态机重构',
        prdContent: '统一支付回调幂等校验与退款异步重试流程。',
      },
    });
    assert.equal(zhReqRes.statusCode, 201, zhReqRes.body);
    const zhReq = zhReqRes.json().requirement;

    // Simulate a legacy init banner (no metadata.locale + custom/English boilerplate) + an ordinary chat message containing the English phrase
    const [zhInitRow] = await serverCtx.db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, zhReq.groupSessionId));
    assert.ok(zhInitRow);
    await serverCtx.db
      .update(messages)
      .set({
        content: `[${zhReq.code}] Legacy init banner without English LIKE phrase`,
        metadata: { systemType: 'requirement_group_initialized', requirementId: zhReq.id },
      })
      .where(eq(messages.id, zhInitRow.id));

    await serverCtx.db
      .update(sessions)
      .set({ title: `[${zhReq.code}] ${zhReq.title} · Group Chat` })
      .where(eq(sessions.id, zhReq.groupSessionId));

    const userChatRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${zhReq.groupSessionId}/messages`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { content: 'FYI: Requirement group chat initialized text quoted by a human' },
    });
    assert.equal(userChatRes.statusCode, 201);
    const userChatId = userChatRes.json().message.id as string;

    // Also clear metadata.locale on the English-with-stray-Han requirement's init banner
    const [enInitRow] = await serverCtx.db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, enReq.groupSessionId));
    assert.ok(enInitRow);
    await serverCtx.db
      .update(messages)
      .set({
        metadata: { systemType: 'requirement_group_initialized', requirementId: enReq.id },
      })
      .where(eq(messages.id, enInitRow.id));

    await backfillRequirementGroupChats(serverCtx, 200);

    // Chinese requirement's init banner & session title repaired based on structured metadata.systemType
    const [zhInitAfter] = await serverCtx.db
      .select()
      .from(messages)
      .where(eq(messages.id, zhInitRow.id));
    assert.ok(zhInitAfter.content.includes('需求沟通已自动创建'), `Expected Chinese banner, got: ${zhInitAfter.content}`);
    assert.equal((zhInitAfter.metadata as Record<string, unknown>).locale, 'zh-CN');

    const [zhSessionAfter] = await serverCtx.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, zhReq.groupSessionId));
    assert.ok(zhSessionAfter.title.includes('需求沟通'), `Expected Chinese group title, got: ${zhSessionAfter.title}`);

    // Ordinary human chat message untouched
    const [userChatAfter] = await serverCtx.db
      .select()
      .from(messages)
      .where(eq(messages.id, userChatId));
    assert.equal(userChatAfter.content, 'FYI: Requirement group chat initialized text quoted by a human');

    // English requirement with 2 stray Han chars ('北京') stays English ('en')!
    const [enInitAfter] = await serverCtx.db
      .select()
      .from(messages)
      .where(eq(messages.id, enInitRow.id));
    assert.ok(!enInitAfter.content.includes('需求沟通已自动创建'), `English req with stray Han must stay English, got: ${enInitAfter.content}`);
    assert.equal((enInitAfter.metadata as Record<string, unknown>).locale, 'en');
  });

  it('downstream stages with dependsOnPositions can start, complete, dispatch, and apply changes without waiting for upstream stages', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: { authorization: `Bearer ${ownerToken}`, 'accept-language': 'zh-CN' },
      payload: {
        title: '验证上游依赖不阻塞下游阶段随时启动',
        sprintId: activeSprintId,
        stages: [
          { name: '方案设计', position: 0, assigneeUserId: ownerUserId },
          { name: '后端开发', position: 1, dependsOnPositions: [0], assigneeUserId: backendUserId },
          { name: '前端开发', position: 2, dependsOnPositions: [0], assigneeUserId: frontendUserId },
          { name: '联调测试', position: 3, dependsOnPositions: [1, 2], assigneeUserId: offlineQaUserId },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201, createRes.body);
    const createdReq = RequirementSchema.parse(createRes.json().requirement);
    const [designStage, backendStage, frontendStage, qaStage] = createdReq.stages;
    assert.deepEqual(backendStage.dependsOnStageIds, [designStage.id]);
    assert.deepEqual(qaStage.dependsOnStageIds, [backendStage.id, frontendStage.id]);

    // 1. Downstream stage (`后端开发`) MUST start even while `方案设计` is still `pending`
    const startBeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${createdReq.id}/stages/${backendStage.id}/start`,
      headers: { authorization: `Bearer ${backendToken}`, 'accept-language': 'zh-CN' },
    });
    assert.equal(startBeRes.statusCode, 200, startBeRes.body);
    assert.equal(startBeRes.json().stage.status, 'active');

    // 2. Final downstream stage (`联调测试`) MUST start even while `方案设计`, `后端开发`, `前端开发` are unfinished
    const startQaRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${createdReq.id}/stages/${qaStage.id}/start`,
      headers: { authorization: `Bearer ${offlineQaToken}`, 'accept-language': 'zh-CN' },
    });
    assert.equal(startQaRes.statusCode, 200, startQaRes.body);
    assert.equal(startQaRes.json().stage.status, 'active');

    // 3. Downstream stage (`后端开发`) MUST be able to complete & handoff to `联调测试` while `方案设计` and `前端开发` are still pending
    const handoffBeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${createdReq.id}/stages/${backendStage.id}/handoff`,
      headers: { authorization: `Bearer ${backendToken}`, 'accept-language': 'zh-CN' },
      payload: {
        markdownContent: '后端已先行完成核心接口，供测试提前介入验证。',
      },
    });
    assert.equal(handoffBeRes.statusCode, 201, handoffBeRes.body);
    const handoffPayload = handoffBeRes.json();
    assert.equal(handoffPayload.handoff.toStageId, qaStage.id);
    const qaNotif = handoffPayload.notifications.find(
      (n: { recipientUserId: string }) => n.recipientUserId === offlineQaUserId,
    );
    assert.ok(qaNotif, 'Expected handoff notification for QA');
    assert.ok(
      !qaNotif.title.includes('仍需等待') && !qaNotif.title.includes('is waiting for'),
      `Handoff notification should not tell QA it is waiting, got: ${qaNotif.title}`,
    );

    // 4. Dispatching a task to pending `前端开发` and applying that notification MUST succeed while `方案设计` is still pending
    const dispatchRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${createdReq.id}/stages/${qaStage.id}/dispatch`,
      headers: { authorization: `Bearer ${offlineQaToken}`, 'accept-language': 'zh-CN' },
      payload: {
        kind: 'task_dispatch',
        items: [{ toStageId: frontendStage.id, markdownContent: '请前端提前联调列表页状态' }],
      },
    });
    assert.equal(dispatchRes.statusCode, 201, dispatchRes.body);
    const feDispatchNotif = dispatchRes.json().notifications.find(
      (n: { recipientUserId: string }) => n.recipientUserId === frontendUserId,
    );
    assert.ok(feDispatchNotif, 'Expected dispatch notification for Frontend');

    const applyFeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${feDispatchNotif.id}/action`,
      headers: { authorization: `Bearer ${frontendToken}`, 'accept-language': 'zh-CN' },
      payload: { action: 'apply' },
    });
    assert.equal(applyFeRes.statusCode, 200, applyFeRes.body);
    assert.equal(
      applyFeRes.json().requirement.stages.find((s: { id: string }) => s.id === frontendStage.id)?.status,
      'active',
    );
  });
});
