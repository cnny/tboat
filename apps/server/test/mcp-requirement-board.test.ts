import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/app.js';
import { requirements, teams } from '../src/db/schema.js';
import { newId } from '../src/lib/crypto.js';

const BASE_DB_URL =
  process.env.DATABASE_URL ?? 'postgres://tboat:tboat@127.0.0.1:5432/tboat';

function deriveTestDbUrl(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

async function prepareFreshTestDb(): Promise<string> {
  const dbName = 'tboat_mcp_board_test';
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
  const setupSql = postgres(dbUrl, { max: 1, onnotice: () => {} });
  try {
    await setupSql.unsafe('DROP SCHEMA IF EXISTS public CASCADE');
    await setupSql.unsafe('CREATE SCHEMA public');
  } finally {
    await setupSql.end({ timeout: 5 });
  }
  return dbUrl;
}

describe('MCP Gateway Requirement Board Tools', () => {
  let app: FastifyInstance;
  let db: Awaited<ReturnType<typeof buildServer>>['ctx']['db'];
  let ownerNodeToken = '';
  let ownerUserId = '';
  let memberUserId = '';
  let viewerNodeToken = '';
  let teamId = '';

  async function callMcp(
    token: string,
    method: 'tools/list' | 'tools/call',
    params: Record<string, unknown>,
  ) {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${token}`,
        'x-tboat-team-id': teamId,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method,
        params,
      },
    });
    assert.equal(res.statusCode, 200);
    return res.json();
  }

  async function callTool(
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ) {
    const body = await callMcp(token, 'tools/call', { name, arguments: args });
    const text = body.result.content[0].text as string;
    return {
      isError: Boolean(body.result.isError),
      data: JSON.parse(text) as Record<string, unknown>,
    };
  }

  before(async () => {
    const databaseUrl = await prepareFreshTestDb();

    const built = await buildServer({
      config: {
        nodeEnv: 'test',
        databaseUrl,
        redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
        publicServerUrl: 'http://localhost:3100',
      },
      logger: false,
    });
    app = built.app;
    db = built.ctx.db;
    await app.ready();

    // 1. Bootstrap owner & team via single-company setup token
    assert.ok(built.initialSetupToken);
    const regOwner = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        setupToken: built.initialSetupToken,
        companyName: 'Board MCP Team',
        email: 'owner@board-mcp.test',
        password: 'password123',
        displayName: 'Alice Owner',
      },
    });
    assert.equal(regOwner.statusCode, 201, regOwner.body);
    const ownerJson = regOwner.json();
    const ownerAuthToken = ownerJson.token as string;
    ownerUserId = ownerJson.user.id;
    teamId = ownerJson.teams[0].id;

    // 2. Create member + viewer accounts in the team
    const addMember = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members`,
      headers: { authorization: `Bearer ${ownerAuthToken}` },
      payload: {
        email: 'bob@board-mcp.test',
        displayName: 'Bob Dev',
        password: 'password123',
        role: 'member',
      },
    });
    assert.equal(addMember.statusCode, 201, addMember.body);
    memberUserId = addMember.json().member.userId;

    const addViewer = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members`,
      headers: { authorization: `Bearer ${ownerAuthToken}` },
      payload: {
        email: 'viewer@board-mcp.test',
        displayName: 'Victor Viewer',
        password: 'password123',
        role: 'viewer',
      },
    });
    assert.equal(addViewer.statusCode, 201, addViewer.body);

    const viewerLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'viewer@board-mcp.test', password: 'password123' },
    });
    assert.equal(viewerLogin.statusCode, 200, viewerLogin.body);
    const viewerAuthToken = viewerLogin.json().token as string;

    // 3. Register connector nodes for owner & viewer to get MCP bearer tokens
    const codeOwner = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/node-codes`,
      headers: { authorization: `Bearer ${ownerAuthToken}` },
      payload: { kind: 'personal', label: 'owner-node' },
    });
    assert.equal(codeOwner.statusCode, 201, codeOwner.body);
    const nodeOwner = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/register',
      payload: {
        code: codeOwner.json().registrationCode.code,
        name: 'owner-laptop',
        hostname: 'owner-mac',
        platform: 'darwin',
        installedAgents: [],
        workspaces: [],
      },
    });
    assert.equal(nodeOwner.statusCode, 201, nodeOwner.body);
    ownerNodeToken = nodeOwner.json().nodeToken;
    // Viewer uses their user auth bearer token directly against /mcp
    viewerNodeToken = viewerAuthToken;
  });

  after(async () => {
    await app?.close();
  });

  it('exposes all Requirement Board tools on tools/list and supports full read/write board workflow', async () => {
    const listed = await callMcp(ownerNodeToken, 'tools/list', {});
    const toolNames = listed.result.tools.map((t: { name: string }) => t.name);
    for (const expected of [
      'list_requirements',
      'list_sprints',
      'list_requirement_templates',
      'list_team_members',
      'create_requirement',
      'update_requirement',
      'transition_requirement_stage',
      'submit_stage_handoff',
      'dispatch_stage_tasks',
      'create_sprint',
    ]) {
      assert.ok(toolNames.includes(expected), `missing MCP tool: ${expected}`);
    }

    // 1. list_team_members & list_requirement_templates & create_sprint
    const membersRes = await callTool(ownerNodeToken, 'list_team_members');
    assert.equal(membersRes.isError, false);
    assert.equal((membersRes.data.members as unknown[]).length, 3);

    const tplRes = await callTool(ownerNodeToken, 'list_requirement_templates');
    assert.equal(tplRes.isError, false);
    const templates = tplRes.data.templates as Array<{ id: string; name: string }>;
    assert.ok(templates.length >= 1);

    const sprintRes = await callTool(ownerNodeToken, 'create_sprint', {
      name: 'Sprint 42',
      goal: 'Ship MCP board tools',
      status: 'active',
    });
    assert.equal(sprintRes.isError, false);
    const sprintId = (sprintRes.data.sprint as { id: string }).id;

    // Snapshot initial board count (team bootstrap may seed a welcome requirement)
    const initialList = await callTool(ownerNodeToken, 'list_requirements');
    assert.equal(initialList.isError, false);
    const initialTotal = initialList.data.totalMatched as number;

    // 2. create_requirement (explicit stages + templateId + secret scan check)
    const secretBlocked = await callTool(ownerNodeToken, 'create_requirement', {
      title: 'Leaky PRD',
      prdContent: 'OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop1234567890',
    });
    assert.equal(secretBlocked.isError, true);
    assert.equal(secretBlocked.data.error, 'secret_scan_failed');

    const created1 = await callTool(ownerNodeToken, 'create_requirement', {
      title: 'Implement OAuth Login',
      prdContent: 'Add OAuth2 login flow for team members.',
      priority: 'urgent',
      sprintId,
      stages: [
        { name: 'Design', position: 0, stepIndex: 0, assigneeUserId: ownerUserId },
        { name: 'Backend', position: 1, stepIndex: 1, assigneeUserId: memberUserId },
      ],
    });
    assert.equal(created1.isError, false);
    const req1 = created1.data.requirement as {
      id: string;
      code: string;
      boardStatus: string;
      stages: Array<{ id: string; name: string; status: string }>;
    };
    assert.match(req1.code, /^REQ-\d+$/);
    assert.equal(req1.boardStatus, 'todo');
    assert.equal(req1.stages.length, 2);

    const created2 = await callTool(ownerNodeToken, 'create_requirement', {
      title: 'Template Based Task',
      templateId: templates[0]!.id,
      priority: 'low',
      sprintId,
    });
    assert.equal(created2.isError, false);
    const req2 = created2.data.requirement as { id: string; code: string; stages: unknown[] };
    assert.match(req2.code, /^REQ-\d+$/);
    assert.notEqual(req2.code, req1.code);
    assert.ok(req2.stages.length > 0);

    // 3. transition_requirement_stage (start by requirementCode + stageName)
    const started = await callTool(ownerNodeToken, 'transition_requirement_stage', {
      requirementCode: req1.code,
      stageName: 'Design',
      command: 'start',
    });
    assert.equal(started.isError, false);
    assert.equal((started.data.requirement as { boardStatus: string }).boardStatus, 'in_progress');

    // 4. list_requirements with boardStatus="in_progress" & team boardTotals
    const listInProgress = await callTool(ownerNodeToken, 'list_requirements', {
      sprintId,
      boardStatus: 'in_progress',
    });
    assert.equal(listInProgress.isError, false);
    assert.equal(listInProgress.data.totalMatched, 1);
    const boardTotals = listInProgress.data.boardTotals as {
      total: number;
      byBoardStatus: Record<string, number>;
    };
    assert.equal(boardTotals.total, 2);
    assert.equal(boardTotals.byBoardStatus.in_progress, 1);
    assert.equal(boardTotals.byBoardStatus.todo, 1);
    const listedReqs = listInProgress.data.requirements as Array<{ code: string }>;
    assert.equal(listedReqs[0]?.code, req1.code);

    // 5. list_sprints reflects live per-sprint counts
    const sprintsList = await callTool(ownerNodeToken, 'list_sprints');
    assert.equal(sprintsList.isError, false);
    const sp42 = (
      sprintsList.data.sprints as Array<{
        id: string;
        requirementCounts: { total: number; in_progress: number; todo: number };
      }>
    ).find((s) => s.id === sprintId);
    assert.ok(sp42);
    assert.equal(sp42!.requirementCounts.total, 2);
    assert.equal(sp42!.requirementCounts.in_progress, 1);
    assert.equal(sp42!.requirementCounts.todo, 1);

    // 6. dispatch_stage_tasks + submit_stage_handoff
    const dispatched = await callTool(ownerNodeToken, 'dispatch_stage_tasks', {
      requirementCode: req1.code,
      stageName: 'Design',
      kind: 'task_dispatch',
      items: [
        {
          toStageId: req1.stages[1]!.id,
          markdownContent: 'Please implement `/oauth/callback` endpoint.',
        },
      ],
    });
    assert.equal(dispatched.isError, false);

    const handoff = await callTool(ownerNodeToken, 'submit_stage_handoff', {
      requirementCode: req1.code,
      stageName: 'Design',
      toStageId: req1.stages[1]!.id,
      markdownContent: 'Design spec finalized and ready for backend.',
    });
    assert.equal(handoff.isError, false);

    // 7. update_requirement (metadata + cancel + reopen)
    const updated = await callTool(ownerNodeToken, 'update_requirement', {
      requirementCode: req2.code,
      priority: 'high',
      lifecycleAction: 'cancel',
      cancelReason: 'Deferred to next quarter',
    });
    assert.equal(updated.isError, false);
    assert.equal((updated.data.requirement as { boardStatus: string }).boardStatus, 'canceled');

    const reopened = await callTool(ownerNodeToken, 'update_requirement', {
      requirementCode: req2.code,
      lifecycleAction: 'reopen',
    });
    assert.equal(reopened.isError, false);
    assert.equal((reopened.data.requirement as { boardStatus: string }).boardStatus, 'todo');

    // 8. Viewer can read list_requirements, but is forbidden from mutating
    const viewerRead = await callTool(viewerNodeToken, 'list_requirements');
    assert.equal(viewerRead.isError, false);
    assert.equal(viewerRead.data.totalMatched, initialTotal + 2);

    const viewerWrite = await callTool(viewerNodeToken, 'create_requirement', {
      title: 'Unauthorized Requirement',
    });
    assert.equal(viewerWrite.isError, true);
    assert.equal(viewerWrite.data.error, 'forbidden');

    // 9. get_requirement_context: schema exposes batch requirementIds/requirementCodes,
    // singular call stays 100% backwards-compatible, and batch calls support IDs, codes,
    // dedup, missing/cross-team isolation in notFound, and explicit sessionId checks.
    const reqCtxTool = (
      listed.result.tools as Array<{
        name: string;
        description?: string;
        inputSchema?: {
          properties?: Record<string, { minItems?: number; maxItems?: number }>;
        };
      }>
    ).find((t) => t.name === 'get_requirement_context');
    assert.ok(reqCtxTool);
    assert.match(reqCtxTool?.description ?? '', /requirementIds|requirementCodes/i);
    assert.equal(reqCtxTool?.inputSchema?.properties?.requirementIds?.minItems, 1);
    assert.equal(reqCtxTool?.inputSchema?.properties?.requirementIds?.maxItems, 20);
    assert.equal(reqCtxTool?.inputSchema?.properties?.requirementCodes?.minItems, 1);
    assert.equal(reqCtxTool?.inputSchema?.properties?.requirementCodes?.maxItems, 20);

    // 9a. Singular call preserves exact single-object shape (no { ok, count, items } wrapper)
    const singularCtx = await callTool(ownerNodeToken, 'get_requirement_context', {
      requirementId: req1.id,
    });
    assert.equal(singularCtx.isError, false, JSON.stringify(singularCtx.data));
    assert.equal('items' in singularCtx.data, false);
    assert.equal((singularCtx.data.requirement as { id: string }).id, req1.id);
    assert.equal((singularCtx.data.requirement as { code: string }).code, req1.code);
    assert.equal((singularCtx.data.handoffs as unknown[]).length, 2);
    const req1GroupSessionId = (singularCtx.data.requirement as { groupSessionId: string })
      .groupSessionId;
    assert.ok(req1GroupSessionId);

    // 9b. Batch fetch by requirementIds (dedupes and preserves requested order)
    const batchByIds = await callTool(ownerNodeToken, 'get_requirement_context', {
      requirementIds: [req2.id, req1.id, req2.id],
    });
    assert.equal(batchByIds.isError, false, JSON.stringify(batchByIds.data));
    assert.equal(batchByIds.data.ok, true);
    assert.equal(batchByIds.data.count, 2);
    assert.equal('notFound' in batchByIds.data, false);
    const batchIdItems = batchByIds.data.items as Array<{
      requirement: { id: string; code: string; prdContent: string; groupSessionId: string };
      currentStage: { id: string; name: string } | null;
      handoffs: unknown[];
      groupChatMessages: unknown[];
      recentMessages: unknown[];
    }>;
    assert.deepEqual(
      batchIdItems.map((it) => it.requirement.id),
      [req2.id, req1.id],
    );
    assert.equal(batchIdItems[1]?.requirement.prdContent, 'Add OAuth2 login flow for team members.');
    assert.equal(batchIdItems[1]?.handoffs.length, 2);
    assert.ok(Array.isArray(batchIdItems[0]?.groupChatMessages));
    assert.ok(Array.isArray(batchIdItems[0]?.recentMessages));
    assert.ok(batchIdItems[0]?.currentStage);

    // 9c. Batch fetch by requirementCodes (case-insensitive)
    const batchByCodes = await callTool(ownerNodeToken, 'get_requirement_context', {
      requirementCodes: [req1.code.toLowerCase(), req2.code],
    });
    assert.equal(batchByCodes.isError, false, JSON.stringify(batchByCodes.data));
    assert.equal(batchByCodes.data.ok, true);
    assert.equal(batchByCodes.data.count, 2);
    assert.equal('notFound' in batchByCodes.data, false);
    assert.deepEqual(
      (batchByCodes.data.items as Array<{ requirement: { code: string } }>).map(
        (it) => it.requirement.code,
      ),
      [req1.code, req2.code],
    );

    // 9d. Mixed IDs + codes + duplicate across ID & code + missing + cross-team isolation
    const foreignTeamId = newId();
    const foreignReqId = newId();
    const foreignReqCode = 'REQ-9999';
    await db.insert(teams).values({
      id: foreignTeamId,
      name: 'Foreign Isolated Team',
      slug: `foreign-${foreignTeamId.slice(0, 8)}`,
    });
    await db.insert(requirements).values({
      id: foreignReqId,
      teamId: foreignTeamId,
      code: foreignReqCode,
      title: 'Top Secret Foreign PRD',
      prdContent: 'CONFIDENTIAL_FOREIGN_TEAM_PRD_DO_NOT_LEAK',
      priority: 'high',
      boardStatus: 'todo',
      createdByUserId: ownerUserId,
    });

    const mixedBatch = await callTool(ownerNodeToken, 'get_requirement_context', {
      requirementIds: [req1.id, 'req-missing-id', foreignReqId],
      requirementCodes: [req1.code, req2.code, 'REQ-40404', foreignReqCode],
    });
    assert.equal(mixedBatch.isError, false, JSON.stringify(mixedBatch.data));
    assert.equal(mixedBatch.data.ok, true);
    assert.equal(mixedBatch.data.count, 2);
    assert.equal(
      JSON.stringify(mixedBatch.data).includes('CONFIDENTIAL_FOREIGN_TEAM_PRD_DO_NOT_LEAK'),
      false,
      'Cross-team requirement content must never leak',
    );
    assert.deepEqual(
      (mixedBatch.data.items as Array<{ requirement: { id: string } }>).map(
        (it) => it.requirement.id,
      ),
      [req1.id, req2.id],
    );
    assert.deepEqual(mixedBatch.data.notFound, [
      'req-missing-id',
      foreignReqId,
      'REQ-40404',
      foreignReqCode,
    ]);

    // 9e. All-missing / foreign batch returns ok: true, count: 0, items: [], notFound: [...]
    const allMissingBatch = await callTool(ownerNodeToken, 'get_requirement_context', {
      requirementIds: [foreignReqId, 'does-not-exist'],
    });
    assert.equal(allMissingBatch.isError, false, JSON.stringify(allMissingBatch.data));
    assert.equal(allMissingBatch.data.ok, true);
    assert.equal(allMissingBatch.data.count, 0);
    assert.deepEqual(allMissingBatch.data.items, []);
    assert.deepEqual(allMissingBatch.data.notFound, [foreignReqId, 'does-not-exist']);

    // 9f. Explicit sessionId enforcement in batch mode (blocks fetching unlinked requirements)
    const batchSessionMismatch = await callTool(ownerNodeToken, 'get_requirement_context', {
      requirementIds: [req1.id, req2.id],
      sessionId: req1GroupSessionId,
    });
    assert.equal(batchSessionMismatch.isError, true);
    assert.equal(batchSessionMismatch.data.error, 'session_forbidden');

    const batchSessionMatch = await callTool(ownerNodeToken, 'get_requirement_context', {
      requirementIds: [req1.id],
      sessionId: req1GroupSessionId,
    });
    assert.equal(batchSessionMatch.isError, false, JSON.stringify(batchSessionMatch.data));
    assert.equal(batchSessionMatch.data.count, 1);

    // 9g. Combined requirementIds + requirementCodes exceeding 20 fails with too_many_requirements
    const overBatchCap = await callTool(ownerNodeToken, 'get_requirement_context', {
      requirementIds: Array.from({ length: 12 }, (_, idx) => `missing-id-${idx}`),
      requirementCodes: Array.from({ length: 12 }, (_, idx) => `REQ-90${idx}`),
    });
    assert.equal(overBatchCap.isError, true);
    assert.equal(overBatchCap.data.error, 'too_many_requirements');
  });
});
