import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildServer } from '../src/app.js';
import { ensureSchema } from '../src/db/index.js';
import type { ServerContext } from '../src/lib/context.js';

const BASE_DB_URL =
  process.env.DATABASE_URL ?? 'postgres://tboat:tboat@127.0.0.1:5432/tboat';

function deriveTestDbUrl(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

async function prepareCleanTestDatabase(): Promise<string> {
  const testDbName = 'tboat_test';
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
  const resetSql = postgres(testDbUrl, { max: 1, onnotice: () => {} });
  try {
    await resetSql.unsafe('DROP SCHEMA IF EXISTS public CASCADE');
    await resetSql.unsafe('CREATE SCHEMA public');
  } finally {
    await resetSql.end({ timeout: 5 });
  }
  return testDbUrl;
}

describe('TBoat Control Plane Full API & MCP Integration', () => {
  let app: FastifyInstance;
  let serverCtx: ServerContext;
  let initialSetupToken = '';

  // Shared state across ordered integration scenarios
  let ownerToken = '';
  let ownerCookie = '';
  let ownerUserId = '';
  let memberToken = '';
  let memberUserId = '';
  let teamId = '';
  let defaultSprintId = '';
  let requirementId = '';
  let requirementGroupSessionId = '';
  let requirementStageId = '';
  let node1Id = '';
  let node1Token = '';
  let node2Id = '';
  let node2Token = '';
  let headlessNodeId = '';
  let headlessNodeToken = '';
  let sessionId = '';
  let publishedMandatorySkillId = '';

  before(async () => {
    const testDbUrl = await prepareCleanTestDatabase();
    const built = await buildServer({
      config: {
        nodeEnv: 'test',
        databaseUrl: testDbUrl,
        redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
        publicServerUrl: 'http://localhost:3100',
      },
      logger: false,
    });
    app = built.app;
    serverCtx = built.ctx;
    initialSetupToken = built.initialSetupToken ?? '';
    assert.ok(initialSetupToken.length >= 16);
  });

  after(async () => {
    if (app) {
      await app.close();
    }
  });

  it('1. health check reports zero-LLM server status', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.ok, true);
    assert.equal(body.zeroLlmServer, true);
    assert.equal(body.db, 'ok');
  });

  it('2. first admin setup bootstraps default team, default active sprint, and HttpOnly cookie auth (legacy board routes removed)', async () => {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: {
        setupToken: initialSetupToken,
        companyName: 'Default Team',
        email: 'owner@tboat.test',
        password: 'password123',
        displayName: '张总监',
      },
    });
    assert.equal(reg.statusCode, 201);
    const data = reg.json();
    assert.equal(data.user.email, 'owner@tboat.test');
    assert.equal(data.teams.length, 1);
    assert.equal(data.teams[0].name, 'Default Team');
    assert.equal(data.teams[0].role, 'owner');
    assert.ok(data.token);

    ownerToken = data.token;
    ownerUserId = data.user.id;
    teamId = data.teams[0].id;

    const setCookieHeader = reg.headers['set-cookie'];
    assert.ok(setCookieHeader);
    ownerCookie = (Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader).split(';')[0];

    // Verify /auth/me works via HttpOnly cookie
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: ownerCookie },
    });
    assert.equal(meRes.statusCode, 200);
    assert.equal(meRes.json().activeTeamId, teamId);

    // Verify legacy 5-stage boards route is completely removed
    const legacyBoardsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/boards`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(legacyBoardsRes.statusCode, 404);

    // Verify default active sprint created
    const sprintsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/sprints`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(sprintsRes.statusCode, 200);
    const sprintsList = sprintsRes.json().sprints;
    assert.equal(sprintsList.length, 1);
    assert.equal(sprintsList[0].name, 'Current Sprint');
    assert.equal(sprintsList[0].status, 'active');
    defaultSprintId = sprintsList[0].id;

    // Register 2nd user (default approval_required -> 202 pending) and approve into owner's team
    const reg2 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'dev@tboat.test',
        password: 'password123',
        displayName: '李工',
      },
    });
    assert.equal(reg2.statusCode, 202);
    assert.equal(reg2.json().status, 'pending_approval');
    assert.equal(reg2.json().token, null);
    memberUserId = reg2.json().user.id;

    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members/${memberUserId}/approve`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { role: 'member' },
    });
    assert.equal(approveRes.statusCode, 200);
    assert.equal(approveRes.json().member.role, 'member');
    assert.equal(approveRes.json().member.status, 'active');

    const login2 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'dev@tboat.test', password: 'password123' },
    });
    assert.equal(login2.statusCode, 200);
    memberToken = login2.json().token;

    // Member cannot invite other members (RBAC)
    const forbiddenInvite = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { email: 'other@tboat.test', role: 'member' },
    });
    assert.equal(forbiddenInvite.statusCode, 403);
  });

  it('3. node registration code, single-use check, heartbeat, and multi-node setup', async () => {
    const codeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/node-codes`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { kind: 'personal', label: 'Owner MacBook' },
    });
    assert.equal(codeRes.statusCode, 201);
    const regCode = codeRes.json().registrationCode.code;
    assert.ok(regCode.startsWith('TB-'));

    const registerRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/register',
      payload: {
        code: regCode,
        name: 'MacBook-Pro-Owner',
        hostname: 'owner-mbp.local',
        platform: 'darwin-arm64',
        connectorVersion: '0.1.0',
        installedAgents: [
          { kind: 'codex', available: true, version: '0.173.0', supportsChat: true },
          { kind: 'antigravity', available: true, version: '1.5.25', supportsChat: true },
        ],
        workspaces: [{ path: '/tmp/ws-main', name: 'TBoat' }],
      },
    });
    assert.equal(registerRes.statusCode, 201);
    const regBody = registerRes.json();
    node1Id = regBody.node.id;
    node1Token = regBody.nodeToken;
    assert.equal(regBody.mcpUrl, 'http://localhost:3100/mcp');

    // Reusing registration code must fail with 409
    const reuseRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/register',
      payload: { code: regCode, name: 'Duplicate' },
    });
    assert.equal(reuseRes.statusCode, 409);

    // Heartbeat updates syncedSkillCount and returns mandatorySkillsVersionHash & memoryIndexVersionHash
    const hbRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/heartbeat',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: { syncedSkillCount: 2, status: 'online' },
    });
    assert.equal(hbRes.statusCode, 200);
    assert.equal(hbRes.json().ok, true);
    assert.ok(hbRes.json().mandatorySkillsVersionHash);
    assert.ok(hbRes.json().memoryIndexVersionHash);

    // Register a second personal node owned by member
    const code2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/node-codes`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { kind: 'personal', label: 'Member Mac' },
    });
    const reg2Res = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/register',
      payload: {
        code: code2Res.json().registrationCode.code,
        name: 'Mac-Member',
        installedAgents: [{ kind: 'antigravity', available: true, version: '1.5.25' }],
        workspaces: [{ path: '/tmp/ws-member', name: 'MemberWS' }],
      },
    });
    assert.equal(reg2Res.statusCode, 201);
    node2Id = reg2Res.json().node.id;
    node2Token = reg2Res.json().nodeToken;

    // Register a team_headless node (authorized for cross-user shared dispatch & handoff)
    const codeHeadlessRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/node-codes`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { kind: 'team_headless', label: 'Team Headless Runner' },
    });
    assert.equal(codeHeadlessRes.statusCode, 201);
    const regHeadlessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/register',
      payload: {
        code: codeHeadlessRes.json().registrationCode.code,
        name: 'Team-Headless-Runner',
        kind: 'team_headless',
        installedAgents: [
          { kind: 'codex', available: true, version: '0.173.0' },
          { kind: 'antigravity', available: true, version: '1.5.25' },
        ],
        workspaces: [{ path: '/tmp/ws-team', name: 'TeamWS' }],
      },
    });
    assert.equal(regHeadlessRes.statusCode, 201);
    headlessNodeId = regHeadlessRes.json().node.id;
    headlessNodeToken = regHeadlessRes.json().nodeToken;
  });

  it('4. deterministic skill governance: secret scan 422, draft-only edge submission, 409 conflict, publish, manifest, reject & rollback', async () => {
    // Secret scan rejects fake OpenAI key with 422
    const leakyDraft = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/skills/drafts',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: {
        decision: 'create',
        scope: 'team',
        slug: 'leaky-skill',
        name: '包含密钥的错误草稿',
        description: '测试密钥扫描拦截能力',
        content:
          '# Leaky Skill\n\n## Steps\n1. Use key sk-proj-1234567890abcdefghijklmnop1234567890 to call API.',
      },
    });
    assert.equal(leakyDraft.statusCode, 422);
    assert.equal(leakyDraft.json().error, 'secret_scan_failed');
    assert.equal(leakyDraft.json().gateReport.secretScanPassed, false);

    // Valid edge draft lands strictly as `draft` (never auto-published)
    const v1Content = `# Fastify API 规范

## 核心约定
1. 所有路由必须使用 Zod 校验输入参数。
2. 错误响应统一返回 \`{ error, message }\` 结构。
3. 严禁在服务端配置外部 LLM API Key。
`;
    const draftRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/skills/drafts',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: {
        decision: 'create',
        scope: 'team',
        slug: 'fastify-api-rules',
        name: 'Fastify API 规范',
        description: 'TBoat 服务端接口开发与错误处理强制规范',
        content: v1Content,
        enforcementMode: 'mandatory',
        targetAgents: ['codex', 'antigravity'],
      },
    });
    assert.equal(draftRes.statusCode, 201);
    const createdSkill = draftRes.json().skill;
    const createdVer = draftRes.json().version;
    assert.equal(createdVer.status, 'draft');
    assert.equal(createdSkill.publishedVersion, null);
    publishedMandatorySkillId = createdSkill.id;

    // Non-admin member cannot publish team skill
    const memberPublish = await app.inject({
      method: 'POST',
      url: `/api/v1/skills/${publishedMandatorySkillId}/versions/1/publish`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {},
    });
    assert.equal(memberPublish.statusCode, 403);

    // Owner publishes v1
    const pubRes = await app.inject({
      method: 'POST',
      url: `/api/v1/skills/${publishedMandatorySkillId}/versions/1/publish`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {},
    });
    assert.equal(pubRes.statusCode, 200);
    assert.equal(pubRes.json().skill.publishedVersion, 1);
    assert.equal(pubRes.json().skill.enforcementMode, 'mandatory');

    // Connector manifest exposes published mandatory skill with SHA-256 contentHash
    const manifestRes = await app.inject({
      method: 'GET',
      url: '/api/v1/connector/skills/manifest',
      headers: { authorization: `Bearer ${node1Token}` },
    });
    assert.equal(manifestRes.statusCode, 200);
    const manifestSkill = manifestRes
      .json()
      .skills.find((s: { slug: string }) => s.slug === 'fastify-api-rules');
    assert.ok(manifestSkill);
    assert.equal(manifestSkill.enforcementMode, 'mandatory');
    assert.equal(manifestSkill.version, 1);

    const contentRes = await app.inject({
      method: 'GET',
      url: `/api/v1/connector/skills/${publishedMandatorySkillId}/content`,
      headers: { authorization: `Bearer ${node1Token}` },
    });
    assert.equal(contentRes.statusCode, 200);
    assert.equal(contentRes.json().contentHash, manifestSkill.contentHash);

    // Optimistic concurrency check: stale baseVersion=0 returns HTTP 409 with latestSkill!
    const conflictRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/skills/drafts',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: {
        decision: 'update',
        scope: 'team',
        targetSkillId: publishedMandatorySkillId,
        baseVersion: 0,
        slug: 'fastify-api-rules',
        name: 'Fastify API 规范 v2',
        description: '补充 SSE 规范',
        content: `${v1Content}\n4. SSE 接口使用标准 text/event-stream 格式。\n`,
      },
    });
    assert.equal(conflictRes.statusCode, 409);
    assert.equal(conflictRes.json().error, 'version_conflict');
    assert.equal(conflictRes.json().latestSkill.version, 1);
    assert.equal(conflictRes.json().latestSkill.contentHash, manifestSkill.contentHash);

    // Resubmitting with matching baseVersion=1 succeeds as v2 draft
    const v2DraftRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/skills/drafts',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: {
        decision: 'update',
        scope: 'team',
        targetSkillId: publishedMandatorySkillId,
        baseVersion: 1,
        slug: 'fastify-api-rules',
        name: 'Fastify API 规范 v2',
        description: '补充 SSE 规范',
        content: `${v1Content}\n4. SSE 接口使用标准 text/event-stream 格式。\n`,
      },
    });
    assert.equal(v2DraftRes.statusCode, 201);
    assert.equal(v2DraftRes.json().version.version, 2);
    assert.equal(v2DraftRes.json().version.status, 'draft');

    // Admin rejects v2 with calibration reason -> appears in connector catalog recentRejections
    const rejectRes = await app.inject({
      method: 'POST',
      url: `/api/v1/skills/${publishedMandatorySkillId}/versions/2/reject`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { reason: '请合并到现有规范章节，避免重复条目' },
    });
    assert.equal(rejectRes.statusCode, 200);

    // Deprecated catalog & gardener routes are thoroughly removed (404)
    const removedCatalog = await app.inject({
      method: 'GET',
      url: '/api/v1/connector/skills/catalog',
      headers: { authorization: `Bearer ${node1Token}` },
    });
    assert.equal(removedCatalog.statusCode, 404);
    const removedGardener = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/skills/gardener`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {},
    });
    assert.equal(removedGardener.statusCode, 404);
  });

  it('5. 1v1 chat -> approval host-only check -> standalone group chat creation & upgrade rejected', async () => {
    const createSess = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        title: '核心架构协同会话',
        activeNodeId: node1Id,
        activeAgentKind: 'codex',
        workspacePath: '/tmp/ws-main',
      },
    });
    assert.equal(createSess.statusCode, 201);
    sessionId = createSess.json().session.id;
    assert.equal(createSess.json().session.mode, 'direct');
    assert.equal(createSess.json().session.privateKnowledgeAllowed, true);

    // Send 1v1 message -> immediately creates Run + agent_turn dispatch job
    const msgRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sessionId}/messages`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { content: '请帮我排查 Postgres 连接池配置并给出优化方案' },
    });
    assert.equal(msgRes.statusCode, 201);
    assert.equal(msgRes.json().triggered, true);
    const run1Id = msgRes.json().run.id;

    // Connector leases agent_turn job and verifies mandatory skill & MCP token injected
    const leaseRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/jobs/lease',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: { maxJobs: 1 },
    });
    assert.equal(leaseRes.statusCode, 200, leaseRes.body);
    assert.equal(leaseRes.json().jobs.length, 1);
    const job1 = leaseRes.json().jobs[0];
    assert.equal(job1.type, 'agent_turn');
    assert.ok(job1.payload.mcpAuthToken.startsWith('tbm_'));
    assert.ok(
      job1.payload.mandatorySkills.some(
        (s: { slug: string }) => s.slug === 'fastify-api-rules',
      ),
    );

    // Connector posts approval_request event -> only host owner can approve!
    const approvalId = 'appr-cmd-1';
    const evRes = await app.inject({
      method: 'POST',
      url: `/api/v1/connector/jobs/${job1.id}/events`,
      headers: { authorization: `Bearer ${node1Token}` },
      payload: {
        leaseToken: job1.leaseToken,
        events: [
          {
            type: 'turn_started',
            runId: run1Id,
            sessionId,
            agentKind: 'codex',
            externalSessionRef: 'thread-123',
            timestamp: new Date().toISOString(),
          },
          {
            type: 'tool_call',
            runId: run1Id,
            sessionId,
            toolCallId: 'tc-1',
            toolName: 'shell',
            summary: '检查数据库配置',
            timestamp: new Date().toISOString(),
          },
          {
            type: 'approval_request',
            runId: run1Id,
            sessionId,
            approvalId,
            actionType: 'shell_exec',
            summary: '执行数据库连接诊断脚本',
            command: 'psql -c "SHOW max_connections;"',
            riskLevel: 'medium',
            timestamp: new Date().toISOString(),
          },
        ],
      },
    });
    assert.equal(evRes.statusCode, 200);

    // Non-owner member MUST get 403 when attempting to approve on owner's personal node
    const forbiddenApprove = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${run1Id}/approvals/${approvalId}/decision`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { decision: 'approved' },
    });
    assert.equal(forbiddenApprove.statusCode, 403);
    assert.equal(forbiddenApprove.json().error, 'host_owner_required');

    // Host owner approves
    const ownerApprove = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${run1Id}/approvals/${approvalId}/decision`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { decision: 'approved', reason: '允许只读诊断' },
    });
    assert.equal(ownerApprove.statusCode, 200);

    // Connector polls approval status (flat ApprovalRecordSchema shape!)
    const pollAppr = await app.inject({
      method: 'GET',
      url: `/api/v1/connector/jobs/${job1.id}/approvals/${approvalId}`,
      headers: { authorization: `Bearer ${node1Token}` },
    });
    assert.equal(pollAppr.statusCode, 200);
    assert.equal(pollAppr.json().status, 'approved');
    assert.equal(pollAppr.json().approvalId, approvalId);

    // Connector completes substantive turn -> zero background skill_extract job enqueued!
    const complete1 = await app.inject({
      method: 'POST',
      url: `/api/v1/connector/jobs/${job1.id}/complete`,
      headers: { authorization: `Bearer ${node1Token}` },
      payload: {
        leaseToken: job1.leaseToken,
        result: {
          finalText:
            '已完成 Postgres 连接池诊断：建议将 max 设置为 15、idle_timeout 设置为 20 秒，并启用连接健康探活以避免连接泄漏。',
          externalSessionRef: 'thread-123',
          toolActivityCount: 1,
        },
      },
    });
    assert.equal(complete1.statusCode, 200);
    assert.equal(complete1.json().skillExtractionJobId, undefined);

    // Standalone group chat is removed: inviting members onto a standard 1v1 session is rejected
    const upgradeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sessionId}/members`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { userIds: [memberUserId] },
    });
    assert.equal(upgradeRes.statusCode, 400);
    assert.equal(upgradeRes.json().error, 'standalone_group_chat_removed');

    // Creating a standalone mode='group' session directly is also rejected
    const standaloneGroupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { teamId, title: 'Removed Standalone Group', mode: 'group' },
    });
    assert.equal(standaloneGroupRes.statusCode, 400);
    assert.equal(standaloneGroupRes.json().error, 'standalone_group_chat_removed');

    // Deprecated /handoff route is removed (404)
    const removedHandoff = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sessionId}/handoff`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { targetNodeId: headlessNodeId, targetAgentKind: 'antigravity' },
    });
    assert.equal(removedHandoff.statusCode, 404);
  });

  it('6. Requirement stage mandatory skills & submitting handoff stays decoupled from memories (zero server LLM)', async () => {
    // Create requirement with custom stages & bind mandatory skill
    const createReq = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        sprintId: defaultSprintId,
        title: '实现 Redis 断线自动降级内存 PubSub',
        prdContent: '确保在 Redis 不可用时 WebSocket 与 SSE 依然可靠工作',
        priority: 'high',
        stages: [
          {
            name: '后端实现',
            status: 'active',
            assigneeUserId: ownerUserId,
            mandatorySkillIds: [publishedMandatorySkillId],
          },
          {
            name: '验收测试',
            status: 'pending',
            assigneeUserId: memberUserId,
          },
        ],
      },
    });
    assert.equal(createReq.statusCode, 201, createReq.body);
    const createdRequirement = createReq.json().requirement;
    requirementId = createdRequirement.id;
    requirementGroupSessionId = createdRequirement.groupSessionId;
    assert.ok(requirementGroupSessionId);
    requirementStageId = createdRequirement.stages[0].id;
    const qaStageId = createdRequirement.stages[1].id;
    assert.deepEqual(createdRequirement.stages[0].mandatorySkillIds, [
      publishedMandatorySkillId,
    ]);

    // Create linked stage session
    const reqSessionRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        teamId,
        requirementId,
        requirementStageId,
        title: 'Redis 降级策略实现 Tab 1',
        activeNodeId: node1Id,
        activeAgentKind: 'codex',
      },
    });
    assert.equal(reqSessionRes.statusCode, 201, reqSessionRes.body);
    const reqSessionId = reqSessionRes.json().session.id;

    await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${reqSessionId}/messages`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { content: '已完成 Redis 降级策略实现并通过全部测试' },
    });

    // Submit stage handoff -> closes stage 1, keeps stage 2 pending, does NOT pollute memories (even if syncToMemory=true)
    const handoffRes = await app.inject({
      method: 'POST',
      url: `/api/v1/requirements/${requirementId}/stages/${requirementStageId}/handoff`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        toStageId: qaStageId,
        syncOnly: false,
        syncToMemory: true,
        markdownContent:
          '## 交接说明\n所有 PubSub 降级单元测试已通过，可沉淀为团队可靠性规范。',
        gitRefs: [
          {
            branch: `tboat/${createdRequirement.code.toLowerCase()}`,
            commitSha: 'abc1234',
            changedFiles: ['apps/server/src/lib/pubsub.ts'],
          },
        ],
      },
    });
    assert.equal(handoffRes.statusCode, 201, handoffRes.body);
    assert.equal(handoffRes.json().handoff.version, 1);
    assert.equal(handoffRes.json().syncMemoryId, null);
    assert.equal(handoffRes.json().handoff.syncMemoryId, null);
    assert.equal(handoffRes.json().requirement.stages[0].status, 'done');
    assert.equal(handoffRes.json().requirement.stages[1].status, 'pending');

    const handoffMemories = await app.inject({
      method: 'GET',
      url: `/api/v1/memories?teamId=${teamId}&sourceType=requirement_handoff`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(handoffMemories.statusCode, 200);
    assert.equal(handoffMemories.json().memories.length, 0);
  });

  it('7. Zero-LLM memories hybrid search & Streamable HTTP MCP gateway tools + useCount increment + group privacy isolation', async () => {
    // Legacy scope 'team' is strictly rejected (400); only 4 canonical scopes are accepted
    const rejectedLegacyScope = await app.inject({
      method: 'POST',
      url: '/api/v1/memories',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'team',
        title: 'Legacy Scope Rejected',
        content: 'Should reject legacy team scope',
      },
    });
    assert.equal(rejectedLegacyScope.statusCode, 400);

    // Create company memory & private memory
    const memTeam = await app.inject({
      method: 'POST',
      url: '/api/v1/memories',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'company',
        title: 'PostgreSQL 连接池最佳实践',
        content: '在 Fastify 服务中推荐将 postgres.js max 连接数设为 15，idle_timeout 设为 20 秒。',
        tags: ['postgres', 'performance'],
      },
    });
    assert.equal(memTeam.statusCode, 201);
    const teamMemoryId = memTeam.json().memory.id;
    assert.equal(memTeam.json().memory.scope, 'company');

    // Private memories are local-only and rejected by the team server with 400 private_local_only
    const memPrivate = await app.inject({
      method: 'POST',
      url: '/api/v1/memories',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'private',
        title: '个人调试备忘 PostgreSQL',
        content: '仅个人可见的 PostgreSQL 本地端口调试习惯记录。',
        tags: ['personal'],
      },
    });
    assert.equal(memPrivate.statusCode, 400);
    assert.equal(memPrivate.json().error, 'private_local_only');

    // Seed a legacy scope='private' DB row to verify group MCP search never leaks historical private rows
    await serverCtx.sql`
      INSERT INTO memories (
        id, team_id, owner_user_id, scope, category, status, title, content,
        tags, confidence, corroboration_count, related_paths, version, auto_extracted, source_type
      ) VALUES (
        'legacy-priv-pg-001', ${teamId}, ${ownerUserId}, 'private', 'general', 'active',
        '个人调试备忘 PostgreSQL', '仅个人可见的 PostgreSQL 本地端口调试习惯记录。',
        '["personal"]'::jsonb, 0.85, 1, '[]'::jsonb, 1, false, 'manual'
      )
    `;

    // Lexical search endpoint (Zero Embedding API)
    const searchRes = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/search?q=${encodeURIComponent('PostgreSQL 连接池')}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(searchRes.statusCode, 200);
    assert.ok(searchRes.json().hits.length >= 1);
    assert.equal(searchRes.json().hits[0].memory.id, teamMemoryId);

    // MCP Gateway: tools/list
    const mcpList = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${node1Token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      },
    });
    assert.equal(mcpList.statusCode, 200);
    const toolNames = mcpList
      .json()
      .result.tools.map((t: { name: string }) => t.name);
    assert.ok(toolNames.includes('list_memory_summaries'));
    assert.ok(toolNames.includes('get_memories'));
    assert.ok(toolNames.includes('search_memory'));
    assert.ok(toolNames.includes('save_memory'));
    assert.ok(toolNames.includes('update_memory'));
    assert.ok(toolNames.includes('search_skill'));
    assert.ok(toolNames.includes('read_skill'));
    assert.ok(toolNames.includes('save_skill'));
    assert.ok(toolNames.includes('update_skill'));
    assert.ok(!toolNames.includes('remember_memory'));
    assert.ok(toolNames.includes('get_requirement_context'));
    assert.ok(toolNames.includes('post_requirement_note'));
    assert.ok(toolNames.includes('search_requirement_group'));
    assert.ok(!toolNames.includes('get_task_context'));
    assert.ok(!toolNames.includes('post_task_note'));

    // MCP Gateway: read_skill increments useCount!
    const mcpRead1 = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${node1Token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'read_skill',
          arguments: { slug: 'fastify-api-rules' },
        },
      },
    });
    assert.equal(mcpRead1.statusCode, 200);
    const parsedSkill1 = JSON.parse(mcpRead1.json().result.content[0].text);
    assert.equal(parsedSkill1.ok, true);
    assert.equal(parsedSkill1.slug, 'fastify-api-rules');
    const skillAfterRead1 = await app.inject({
      method: 'GET',
      url: `/api/v1/skills/${publishedMandatorySkillId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(skillAfterRead1.statusCode, 200);
    assert.equal(skillAfterRead1.json().skill.useCount, 1);
    assert.ok(skillAfterRead1.json().skill.lastUsedAt);

    // Second read_skill increments useCount to 2
    const mcpRead2 = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${node1Token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'read_skill',
          arguments: { id: publishedMandatorySkillId },
        },
      },
    });
    assert.equal(mcpRead2.statusCode, 200);
    const parsedSkill2 = JSON.parse(mcpRead2.json().result.content[0].text);
    assert.equal(parsedSkill2.ok, true);
    const skillAfterRead2 = await app.inject({
      method: 'GET',
      url: `/api/v1/skills/${publishedMandatorySkillId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(skillAfterRead2.statusCode, 200);
    assert.equal(skillAfterRead2.json().skill.useCount, 2);

    // MCP Gateway: search_memory inside requirement group session (privateKnowledgeAllowed = false) hides legacy private memory!
    const mcpGroupMem = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${node1Token}`,
        'x-tboat-session-id': requirementGroupSessionId,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'search_memory',
          arguments: { query: 'PostgreSQL', scope: 'all' },
        },
      },
    });
    const groupMemResult = JSON.parse(mcpGroupMem.json().result.content[0].text);
    assert.equal(groupMemResult.ok, true);
    assert.ok(groupMemResult.hits.length >= 1);
    assert.ok(
      groupMemResult.hits.every(
        (h: { scope: string }) => h.scope !== 'private',
      ),
    );
    assert.ok(
      groupMemResult.hits.some(
        (h: { id: string; scope: string }) =>
          h.id === teamMemoryId && h.scope === 'company',
      ),
    );

    // MCP Gateway: get_requirement_context & post_requirement_note
    const mcpReqCtx = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${node1Token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'get_requirement_context',
          arguments: { requirementId },
        },
      },
    });
    const reqCtx = JSON.parse(mcpReqCtx.json().result.content[0].text);
    assert.equal(reqCtx.requirement.id, requirementId);
    assert.equal(reqCtx.handoffs.length, 1);

    const mcpNote = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${node1Token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'post_requirement_note',
          arguments: { requirementId, content: '验收自动化脚本全部通过' },
        },
      },
    });
    const noteRes = JSON.parse(mcpNote.json().result.content[0].text);
    assert.equal(noteRes.ok, true);
    assert.equal(noteRes.message.content, '验收自动化脚本全部通过');
  });

  it('8. per-session run serialization queues second turn until active turn completes', async () => {
    const sessRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        title: '串行队列验证会话',
        activeNodeId: node1Id,
        activeAgentKind: 'codex',
        workspacePath: '/tmp/ws-main',
      },
    });
    assert.equal(sessRes.statusCode, 201);
    const qSessionId = sessRes.json().session.id;

    // Trigger two rapid messages on the same session
    const m1 = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${qSessionId}/messages`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { content: '第一轮指令' },
    });
    const m2 = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${qSessionId}/messages`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { content: '第二轮指令' },
    });
    assert.equal(m1.statusCode, 201);
    assert.equal(m2.statusCode, 201);

    // Drain any prior queued agent_turn jobs from earlier task tests first
    const leaseBatch = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/jobs/lease',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: { maxJobs: 5, jobTypes: ['agent_turn'] },
    });
    assert.equal(leaseBatch.statusCode, 200);
    const qSessionJobs = leaseBatch
      .json()
      .jobs.filter(
        (j: { payload: { sessionId: string } }) => j.payload.sessionId === qSessionId,
      );
    // At most ONE active agent_turn per session may be leased at a time!
    assert.equal(qSessionJobs.length, 1);
    assert.equal(qSessionJobs[0].payload.prompt, '第一轮指令');

    // Trying to lease again while first is active must NOT lease the second turn for qSessionId
    const leaseWhileActive = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/jobs/lease',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: { maxJobs: 5, jobTypes: ['agent_turn'] },
    });
    const activeConflict = leaseWhileActive
      .json()
      .jobs.filter(
        (j: { payload: { sessionId: string } }) => j.payload.sessionId === qSessionId,
      );
    assert.equal(activeConflict.length, 0);

    // Complete first turn -> second turn immediately becomes leasable!
    await app.inject({
      method: 'POST',
      url: `/api/v1/connector/jobs/${qSessionJobs[0].id}/complete`,
      headers: { authorization: `Bearer ${node1Token}` },
      payload: {
        leaseToken: qSessionJobs[0].leaseToken,
        result: { finalText: '第一轮完成', toolActivityCount: 0 },
      },
    });

    const leaseSecond = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/jobs/lease',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: { maxJobs: 2, jobTypes: ['agent_turn'] },
    });
    const secondJobs = leaseSecond
      .json()
      .jobs.filter(
        (j: { payload: { sessionId: string } }) => j.payload.sessionId === qSessionId,
      );
    assert.equal(secondJobs.length, 1);
    assert.equal(secondJobs[0].payload.prompt, '第二轮指令');
  });

  it('9. skill rollback, deprecate/restore, and merge deprecates merged source skills', async () => {
    const detailBefore = await app.inject({
      method: 'GET',
      url: `/api/v1/skills/${publishedMandatorySkillId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    const v1Hash = detailBefore
      .json()
      .versions.find((v: { version: number }) => v.version === 1).contentHash;

    // Publish a new manual version (v3)
    const v3Res = await app.inject({
      method: 'POST',
      url: '/api/v1/skills',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        slug: 'fastify-api-rules',
        name: 'Fastify API 规范 v3',
        description: '测试新版本随后回滚',
        content:
          '# Fastify API 规范 v3\n\n## 新增内容\n1. 临时新增条目用于验证回滚逻辑和内容哈希恢复。\n2. 确保所有公开接口具备完整的审计日志记录与错误码定义。\n',
        scope: 'team',
        enforcementMode: 'mandatory',
        publishImmediately: true,
      },
    });
    assert.equal(v3Res.statusCode, 201);
    assert.equal(v3Res.json().skill.publishedVersion, 3);
    assert.notEqual(v3Res.json().skill.contentHash, v1Hash);

    // Rollback to v1 -> creates monotonically incremented published v4 matching v1 contentHash
    const rollbackRes = await app.inject({
      method: 'POST',
      url: `/api/v1/skills/${publishedMandatorySkillId}/rollback`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { targetVersion: 1, reason: '回滚至稳定 v1' },
    });
    assert.equal(rollbackRes.statusCode, 200);
    assert.equal(rollbackRes.json().skill.publishedVersion, 4);
    assert.equal(rollbackRes.json().skill.contentHash, v1Hash);

    // Deprecate & restore lifecycle
    const depRes = await app.inject({
      method: 'POST',
      url: `/api/v1/skills/${publishedMandatorySkillId}/deprecate`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {},
    });
    assert.equal(depRes.statusCode, 200);
    assert.equal(depRes.json().skill.status, 'deprecated');

    const resRes = await app.inject({
      method: 'POST',
      url: `/api/v1/skills/${publishedMandatorySkillId}/restore`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {},
    });
    assert.equal(resRes.statusCode, 200);
    assert.equal(resRes.json().skill.status, 'active');

    // Create redundant skill and merge into fastify-api-rules -> source skill gets deprecated on publish
    const dupSkillRes = await app.inject({
      method: 'POST',
      url: '/api/v1/skills',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        slug: 'fastify-error-tips',
        name: 'Fastify 错误处理小贴士',
        description: '重复片段待合并',
        content:
          '# Fastify 错误处理小贴士\n\n## 要点\n1. 始终使用统一错误处理器返回结构化 JSON 错误。\n2. 对 Zod 校验错误返回 400 状态码并附上字段级错误说明。\n',
        scope: 'team',
        publishImmediately: true,
      },
    });
    assert.equal(dupSkillRes.statusCode, 201);
    const dupSkillId = dupSkillRes.json().skill.id;

    const mergeDraftRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/skills/drafts',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: {
        decision: 'merge',
        scope: 'team',
        targetSkillId: publishedMandatorySkillId,
        baseVersion: 4,
        mergeSourceSkillIds: [dupSkillId],
        slug: 'fastify-api-rules',
        name: 'Fastify API 规范（已合并）',
        description: '合并错误处理小贴士后的统一规范',
        content:
          '# Fastify API 规范\n\n## 核心约定\n1. 所有路由使用 Zod 校验输入参数。\n2. 统一错误处理器返回结构化 JSON 错误并记录服务端日志。\n3. 严禁在服务端配置任何外部 LLM API Key。\n',
        enforcementMode: 'mandatory',
      },
    });
    assert.equal(mergeDraftRes.statusCode, 201);

    const pubMerge = await app.inject({
      method: 'POST',
      url: `/api/v1/skills/${publishedMandatorySkillId}/versions/5/publish`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {},
    });
    assert.equal(pubMerge.statusCode, 200);

    const dupAfter = await app.inject({
      method: 'GET',
      url: `/api/v1/skills/${dupSkillId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(dupAfter.json().skill.status, 'deprecated');
  });

  it('10. live HTTP SSE stream & official MCP StreamableHTTPClientTransport handshake', async () => {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });

    // 1. Live SSE stream test (on requirement group chat shared by owner + member)
    const controller = new AbortController();
    try {
      const sseRes = await fetch(`${address}/api/v1/sessions/${requirementGroupSessionId}/stream`, {
        headers: { authorization: `Bearer ${ownerToken}` },
        signal: controller.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get('content-type')?.includes('text/event-stream'));

      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      // Read initial heartbeat/presence chunk
      const firstChunk = await reader.read();
      buffer += decoder.decode(firstChunk.value, { stream: true });
      assert.ok(buffer.includes('"kind":"heartbeat"'));

      // Post a message while SSE is open and verify real-time delivery!
      const ssePostRes = await fetch(
        `${address}/api/v1/sessions/${requirementGroupSessionId}/messages`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${memberToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ content: 'SSE 实时推送校验消息' }),
        },
      );
      assert.equal(ssePostRes.status, 201);

      const deadline = Date.now() + 3000;
      while (!buffer.includes('SSE 实时推送校验消息') && Date.now() < deadline) {
        const next = await reader.read();
        if (next.done) break;
        buffer += decoder.decode(next.value, { stream: true });
      }
      assert.ok(buffer.includes('SSE 实时推送校验消息'));
    } finally {
      controller.abort();
    }

    // 2. Official MCP SDK Client + StreamableHTTPClientTransport handshake test
    const transport = new StreamableHTTPClientTransport(
      new URL(`${address}/mcp`),
      {
        requestInit: {
          headers: {
            authorization: `Bearer ${node1Token}`,
          },
        },
      },
    );
    const client = new Client({
      name: 'tboat-test-client',
      version: '0.1.0',
    });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.ok(tools.tools.some((t) => t.name === 'search_skill'));
      assert.ok(tools.tools.some((t) => t.name === 'read_skill'));
      assert.ok(tools.tools.some((t) => t.name === 'search_memory'));

      const callRes = await client.callTool({
        name: 'search_skill',
        arguments: { query: 'fastify-api-rules' },
      });
      assert.ok(Array.isArray(callRes.content));
      const textItem = callRes.content[0] as { type: string; text: string };
      assert.ok(textItem.text.includes('fastify-api-rules'));
    } finally {
      await client.close();
    }
  });

  it('11. desktop auto-connect idempotency by machineId, token rotation, heartbeat workspace updates, and viewer 403', async () => {
    const machineId = 'mac-desktop-uuid-001';

    // 1. First auto-connect creates a personal node
    const firstRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/nodes/auto-connect`,
      headers: { cookie: ownerCookie },
      payload: {
        machineId,
        name: '张总监的 MacBook Pro',
        hostname: 'zhang-mbp.local',
        platform: 'darwin-arm64',
        workspaces: [{ name: 'TBoat', path: '/Users/dev/TBoat' }],
        installedAgents: [
          { kind: 'codex', available: true, version: '0.173.0', supportsChat: true },
        ],
      },
    });
    assert.equal(firstRes.statusCode, 200, firstRes.body);
    const firstBody = firstRes.json();
    assert.equal(firstBody.created, true);
    assert.equal(firstBody.node.kind, 'personal');
    assert.equal(firstBody.node.status, 'online');
    assert.equal(firstBody.node.name, '张总监的 MacBook Pro');
    assert.equal(firstBody.node.workspaces.length, 1);
    assert.equal(firstBody.mcpGatewayUrl, 'http://localhost:3100/mcp');
    assert.ok(firstBody.nodeToken.startsWith('tbn_'));

    const createdNodeId = firstBody.node.id;
    const firstToken = firstBody.nodeToken;

    // 2. Second auto-connect with SAME machineId is idempotent & rotates token
    const secondRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/nodes/auto-connect`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        machineId,
        name: '张总监的 MacBook Pro (M4)',
        workspaces: [
          { name: 'TBoat', path: '/Users/dev/TBoat' },
          { name: 'Docs', path: '/Users/dev/Docs' },
        ],
        installedAgents: [
          { kind: 'codex', available: true, version: '0.173.0', supportsChat: true },
          { kind: 'antigravity', available: true, version: '1.5.25', supportsChat: true },
        ],
      },
    });
    assert.equal(secondRes.statusCode, 200, secondRes.body);
    const secondBody = secondRes.json();
    assert.equal(secondBody.created, false);
    assert.equal(secondBody.node.id, createdNodeId);
    assert.equal(secondBody.node.name, '张总监的 MacBook Pro (M4)');
    assert.equal(secondBody.node.workspaces.length, 2);
    assert.equal(secondBody.node.installedAgents.length, 2);
    assert.notEqual(secondBody.nodeToken, firstToken);

    // Old token MUST be rejected with 401
    const oldHb = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/heartbeat',
      headers: { authorization: `Bearer ${firstToken}` },
      payload: { status: 'online' },
    });
    assert.equal(oldHb.statusCode, 401);

    // 3. New token works on heartbeat and updates workspaces + installedAgents on server
    const newHb = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/heartbeat',
      headers: { authorization: `Bearer ${secondBody.nodeToken}` },
      payload: {
        status: 'online',
        workspaces: [
          { name: 'TBoat', path: '/Users/dev/TBoat' },
          { name: 'PickedFolder', path: '/Users/dev/PickedFolder' },
        ],
        installedAgents: [
          { kind: 'codex', available: true, version: '0.174.0', supportsChat: true },
        ],
      },
    });
    assert.equal(newHb.statusCode, 200);

    const nodesRes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/nodes`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(nodesRes.statusCode, 200);
    const updatedNode = nodesRes
      .json()
      .nodes.find((n: { id: string }) => n.id === createdNodeId);
    assert.ok(updatedNode);
    assert.deepEqual(
      updatedNode.workspaces.map((w: { path: string }) => w.path),
      ['/Users/dev/TBoat', '/Users/dev/PickedFolder'],
    );
    assert.equal(updatedNode.installedAgents[0].version, '0.174.0');

    // 4. Viewer role MUST be rejected with 403
    const viewerReg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'viewer@tboat.test',
        password: 'password123',
        displayName: '只读访客',
      },
    });
    assert.equal(viewerReg.statusCode, 202);
    const viewerUserId = viewerReg.json().user.id as string;

    const approveViewer = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members/${viewerUserId}/approve`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { role: 'viewer' },
    });
    assert.equal(approveViewer.statusCode, 200);

    const viewerLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'viewer@tboat.test', password: 'password123' },
    });
    assert.equal(viewerLogin.statusCode, 200);
    const viewerToken = viewerLogin.json().token;

    const viewerAutoConnect = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/nodes/auto-connect`,
      headers: { authorization: `Bearer ${viewerToken}` },
      payload: {
        machineId: 'viewer-machine-1',
        name: 'Viewer Mac',
      },
    });
    assert.equal(viewerAutoConnect.statusCode, 403);
  });

  it('12. Phase 3 Desktop bridge: login Bearer token on /sessions/:id/events SSE, user-auth /teams/:teamId/skills/drafts, and one-call /requirements/:id/stages/:stageId/context', async () => {
    // 1. Login returns Bearer token + sets HttpOnly cookie
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'owner@tboat.test', password: 'password123' },
    });
    assert.equal(loginRes.statusCode, 200);
    const loginToken = loginRes.json().token as string;
    assert.ok(loginToken.startsWith('tbs_'));
    assert.ok(loginRes.headers['set-cookie']);

    // 2. Bearer token works on SSE alias GET /api/v1/sessions/:id/events
    const addr = app.server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/v1/sessions/${sessionId}/events`, {
      headers: { authorization: `Bearer ${loginToken}` },
      signal: controller.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.headers.get('content-type')?.includes('text/event-stream'));
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    const text = new TextDecoder().decode(firstChunk.value);
    assert.ok(text.includes('"kind":"heartbeat"'));
    controller.abort();

    // 3. User-authenticated POST /api/v1/teams/:teamId/skills/drafts (for Orca local session extraction)
    const userDraftRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/skills/drafts`,
      headers: { authorization: `Bearer ${loginToken}` },
      payload: {
        decision: 'create',
        scope: 'team',
        slug: 'orca-worktree-checklist',
        name: 'Orca 工作树研发检查清单',
        description: '在 Orca 工作区执行任务前后的分支与测试检查规范',
        content:
          '# Orca 工作树研发检查清单\n\n## 执行前\n1. 确认当前分支与需求代码一致。\n2. 检查 TBOAT_MCP_URL 已自动注入。\n',
      },
    });
    assert.equal(userDraftRes.statusCode, 201, userDraftRes.body);
    assert.equal(userDraftRes.json().version.status, 'draft');
    assert.equal(userDraftRes.json().skill.publishedVersion, null);

    // Node token also accepted on /api/v1/teams/:teamId/skills/drafts & enforces 409 conflict
    const nodeConflict = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/skills/drafts`,
      headers: { authorization: `Bearer ${node1Token}` },
      payload: {
        decision: 'update',
        scope: 'team',
        targetSkillId: userDraftRes.json().skill.id,
        baseVersion: 0,
        slug: 'orca-worktree-checklist',
        name: 'Orca 工作树研发检查清单 v2',
        description: '测试乐观锁冲突校验',
        content:
          '# Orca 工作树研发检查清单 v2\n\n## 执行前\n1. 验证 stale baseVersion 返回 409 冲突并带回最新版本。\n2. 合并完成后重新提交草稿等待管理员发布。\n',
      },
    });
    assert.equal(nodeConflict.statusCode, 409);
    assert.equal(nodeConflict.json().error, 'version_conflict');

    // 4. One-call requirement stage context via GET /api/v1/requirements/:id/stages/:stageId/context
    const ctxRes = await app.inject({
      method: 'GET',
      url: `/api/v1/requirements/${requirementId}/stages/${requirementStageId}/context`,
      headers: { authorization: `Bearer ${loginToken}` },
    });
    assert.equal(ctxRes.statusCode, 200, ctxRes.body);
    const ctxBody = ctxRes.json();
    assert.equal(ctxBody.requirement.id, requirementId);
    assert.equal(ctxBody.stage.id, requirementStageId);
    assert.ok(
      ctxBody.mandatorySkills.some(
        (s: { id: string }) => s.id === publishedMandatorySkillId,
      ),
    );
    assert.ok(ctxBody.sessions.length >= 1);
    assert.ok(ctxBody.renderedContextMarkdown.includes(ctxBody.requirement.code));
  });

  it('13. i18n Accept-Language defaults to English and returns Simplified Chinese for zh-CN', async () => {
    // 1. Unauthorized error: default English vs Accept-Language: zh-CN
    const unauthEn = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
    });
    assert.equal(unauthEn.statusCode, 401);
    assert.equal(unauthEn.json().error, 'unauthorized');
    assert.equal(unauthEn.json().message, 'Please sign in to your TBoat account');

    const unauthZh = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
    });
    assert.equal(unauthZh.statusCode, 401);
    assert.equal(unauthZh.json().error, 'unauthorized');
    assert.equal(unauthZh.json().message, '请先登录 TBoat 账号');

    // 2. Invalid login credentials error: default English vs zh-CN
    const badLoginEn = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'owner@tboat.test', password: 'wrong-password' },
    });
    assert.equal(badLoginEn.statusCode, 401);
    assert.equal(badLoginEn.json().error, 'invalid_credentials');
    assert.equal(badLoginEn.json().message, 'Invalid email or password');

    const badLoginZh = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { 'accept-language': 'zh-CN' },
      payload: { email: 'owner@tboat.test', password: 'wrong-password' },
    });
    assert.equal(badLoginZh.statusCode, 401);
    assert.equal(badLoginZh.json().error, 'invalid_credentials');
    assert.equal(badLoginZh.json().message, '邮箱或密码错误');

    // 3. RBAC forbidden error: default English vs zh-CN
    const forbiddenEn = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { email: 'nobody@tboat.test', role: 'member' },
    });
    assert.equal(forbiddenEn.statusCode, 403);
    assert.equal(forbiddenEn.json().error, 'forbidden');
    assert.equal(
      forbiddenEn.json().message,
      'Only team admins or owners can invite members',
    );

    const forbiddenZh = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members`,
      headers: {
        authorization: `Bearer ${memberToken}`,
        'accept-language': 'zh-CN',
      },
      payload: { email: 'nobody@tboat.test', role: 'member' },
    });
    assert.equal(forbiddenZh.statusCode, 403);
    assert.equal(forbiddenZh.json().error, 'forbidden');
    assert.equal(
      forbiddenZh.json().message,
      '仅团队管理员或所有者可以邀请成员',
    );

    // 4. Deterministic structure gate error & checks: default English vs zh-CN
    const invalidSkillPayload = {
      scope: 'team',
      slug: 'short-skill',
      name: 'Short Skill',
      description: 'Valid description for structure gate test',
      content: 'too short',
    };

    const gateEn = await app.inject({
      method: 'POST',
      url: `/api/v1/skills?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: invalidSkillPayload,
    });
    assert.equal(gateEn.statusCode, 422);
    assert.equal(gateEn.json().error, 'structure_gate_failed');
    assert.equal(
      gateEn.json().message,
      'Skill Markdown structure did not pass the governance gate',
    );
    assert.ok(
      gateEn
        .json()
        .gateReport.structureChecks.some(
          (c: { checkId: string; message: string }) =>
            c.checkId === 'min_length' && c.message.includes('too short'),
        ),
    );

    const gateZh = await app.inject({
      method: 'POST',
      url: `/api/v1/skills?teamId=${teamId}`,
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'accept-language': 'zh-CN',
      },
      payload: invalidSkillPayload,
    });
    assert.equal(gateZh.statusCode, 422);
    assert.equal(gateZh.json().error, 'structure_gate_failed');
    assert.equal(gateZh.json().message, 'Skill Markdown 结构未通过校验门禁');
    assert.ok(
      gateZh
        .json()
        .gateReport.structureChecks.some(
          (c: { checkId: string; message: string }) =>
            c.checkId === 'min_length' && c.message.includes('Skill 正文过短'),
        ),
    );

    // 5. Single-company mode blocks POST /api/v1/teams with 403 single_company_mode,
    //    and zh-CN Accept-Language is honored during initial setup bootstrap.
    const blockedTeamRes = await app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'accept-language': 'zh-CN',
      },
      payload: { name: '中文研发团队' },
    });
    assert.equal(blockedTeamRes.statusCode, 403);
    assert.equal(blockedTeamRes.json().error, 'single_company_mode');

    const zhAdminSql = postgres(BASE_DB_URL, { max: 1, onnotice: () => {} });
    const zhDbName = 'tboat_test_zh_bootstrap';
    try {
      const exists = await zhAdminSql`SELECT 1 FROM pg_database WHERE datname = ${zhDbName}`;
      if (exists.length === 0) {
        await zhAdminSql.unsafe(`CREATE DATABASE ${zhDbName}`);
      }
    } finally {
      await zhAdminSql.end({ timeout: 5 });
    }
    const zhDbUrl = deriveTestDbUrl(BASE_DB_URL, zhDbName);
    const zhResetSql = postgres(zhDbUrl, { max: 1, onnotice: () => {} });
    try {
      await zhResetSql.unsafe('DROP SCHEMA IF EXISTS public CASCADE');
      await zhResetSql.unsafe('CREATE SCHEMA public');
    } finally {
      await zhResetSql.end({ timeout: 5 });
    }
    const zhBuilt = await buildServer({
      config: {
        nodeEnv: 'test',
        databaseUrl: zhDbUrl,
        redisUrl: null,
        publicServerUrl: 'http://localhost:3100',
      },
      logger: false,
    });
    try {
      const zhSetupRes = await zhBuilt.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        headers: { 'accept-language': 'zh-CN' },
        payload: {
          setupToken: zhBuilt.initialSetupToken!,
          companyName: '中文研发团队',
          displayName: '陈总',
          email: 'zh-owner@tboat.test',
          password: 'password123',
        },
      });
      assert.equal(zhSetupRes.statusCode, 201, zhSetupRes.body);
      const zhTeamId = zhSetupRes.json().teams[0].id as string;
      const zhToken = zhSetupRes.json().token as string;
      const zhSprintsRes = await zhBuilt.app.inject({
        method: 'GET',
        url: `/api/v1/teams/${zhTeamId}/sprints`,
        headers: { authorization: `Bearer ${zhToken}` },
      });
      assert.equal(zhSprintsRes.statusCode, 200);
      const zhSprints = zhSprintsRes.json().sprints;
      assert.equal(zhSprints.length, 1);
      assert.equal(zhSprints[0].name, '当前迭代');
      assert.equal(zhSprints[0].status, 'active');
    } finally {
      await zhBuilt.app.close();
    }
  });

  it('14. personal-node single-owner compliance lock across sessions, requirement tabs, and lease defense-in-depth', async () => {
    // Member cannot create a session bound to Owner's personal node
    const badSess = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { teamId, title: 'Cross-user personal attempt', activeNodeId: node1Id },
    });
    assert.equal(badSess.statusCode, 403);
    assert.equal(badSess.json().error, 'personal_node_cross_user_forbidden');

    // Member cannot create a requirement stage session bound to Owner's personal node
    const badReqSess = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        teamId,
        requirementId,
        requirementStageId,
        title: 'Cross-user requirement tab attempt',
        activeNodeId: node1Id,
      },
    });
    assert.equal(badReqSess.statusCode, 403);
    assert.equal(badReqSess.json().error, 'personal_node_cross_user_forbidden');

    // Member CAN create a session bound to team_headless node and dispatch messages
    const sharedSess = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { teamId, title: 'Shared Headless Session', activeNodeId: headlessNodeId },
    });
    assert.equal(sharedSess.statusCode, 201);
    const sharedMsg = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${sharedSess.json().session.id}/messages`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { content: 'Run check on team headless node' },
    });
    assert.equal(sharedMsg.statusCode, 201);
    assert.equal(sharedMsg.json().triggered, true);

    // Owner's direct session bound to Owner's personal node rejects cross-user dispatch if another member triggers it
    const ownerDirect = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        teamId,
        title: 'Owner Personal Direct',
        activeNodeId: node1Id,
      },
    });
    assert.equal(ownerDirect.statusCode, 201);
    const ownerDirectId = ownerDirect.json().session.id as string;

    // Simulate state where member is in direct session while personal node is still attached
    await serverCtx.sql`
      INSERT INTO session_members (id, session_id, user_id)
      VALUES ('sm-compliance-test', ${ownerDirectId}, ${memberUserId})
      ON CONFLICT DO NOTHING
    `;
    const crossDispatch = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${ownerDirectId}/messages`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { content: 'Trigger owner personal node' },
    });
    assert.equal(crossDispatch.statusCode, 403);
    assert.equal(crossDispatch.json().error, 'personal_node_cross_user_forbidden');

    // Verify 0 jobs enqueued for ownerDirectId
    const jobsForSession = await serverCtx.sql`
      SELECT id FROM node_dispatch_jobs WHERE session_id = ${ownerDirectId}
    `;
    assert.equal(jobsForSession.length, 0);

    // Defense-in-depth: even if a residual cross-user job exists in queue for personal node1Id, lease blocks & fails it!
    const rogueJobId = 'job-rogue-cross-user';
    await serverCtx.sql`
      INSERT INTO node_dispatch_jobs (id, team_id, node_id, type, status, payload)
      VALUES (
        ${rogueJobId},
        ${teamId},
        ${node1Id},
        'agent_turn',
        'queued',
        ${JSON.stringify({ teamId, requestedByUserId: memberUserId })}::jsonb
      )
    `;
    const leaseRes = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/jobs/lease',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: { maxJobs: 5, jobTypes: ['agent_turn'] },
    });
    assert.equal(leaseRes.statusCode, 200);
    assert.equal(
      leaseRes.json().jobs.some((j: { id: string }) => j.id === rogueJobId),
      false,
    );
    const [rogueAfter] = await serverCtx.sql`
      SELECT status, error_message FROM node_dispatch_jobs WHERE id = ${rogueJobId}
    `;
    assert.equal(rogueAfter.status, 'failed');
    assert.ok(String(rogueAfter.error_message).includes('compliance_blocked'));
  });

  it('15. requirement group chat: monotonic seq, ?afterSeq= delta cursor, and POST /agent-replies with invokedBy attribution', async () => {
    const reqRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        sprintId: defaultSprintId,
        title: '分布式本地执行研发需求',
      },
    });
    assert.equal(reqRes.statusCode, 201);
    const groupSessionId = reqRes.json().requirement.groupSessionId as string;
    assert.ok(groupSessionId);

    const groupDetailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/sessions/${groupSessionId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(groupDetailRes.statusCode, 200);
    const groupSess = groupDetailRes.json().session;
    assert.equal(groupSess.mode, 'group');
    assert.equal(groupSess.sessionKind, 'requirement_group');
    assert.equal(groupSess.executionMode, 'distributed_local');
    assert.equal(groupSess.activeNodeId, null);
    // Init system message takes seq=1
    assert.equal(groupSess.latestMessageSeq, 1);

    // Invite member into requirement group chat -> system notice takes seq=2
    const inv = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupSess.id}/members`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { userIds: [memberUserId] },
    });
    assert.equal(inv.statusCode, 200);

    // Owner posts human message -> seq=3, triggered=false
    const h1 = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupSess.id}/messages`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { content: '大家讨论一下需求群聊的游标同步方案' },
    });
    assert.equal(h1.statusCode, 201);
    assert.equal(h1.json().triggered, false);
    assert.equal(h1.json().executionMode, 'distributed_local');
    assert.equal(h1.json().message.seq, 3);
    assert.equal(h1.json().latestMessageSeq, 3);

    // Member posts human message with @codex -> still triggered=false (never remotely dispatches!)
    const h2 = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupSess.id}/messages`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { content: '@codex 我本地跑完分析后再把结论贴到群里' },
    });
    assert.equal(h2.statusCode, 201);
    assert.equal(h2.json().triggered, false);
    assert.equal(h2.json().message.seq, 4);
    assert.equal(h2.json().latestMessageSeq, 4);

    // Verify 0 dispatch jobs exist for this requirement group session
    const groupDispatchJobs = await serverCtx.sql`
      SELECT id FROM node_dispatch_jobs WHERE session_id = ${groupSess.id}
    `;
    assert.equal(groupDispatchJobs.length, 0);

    // Member cannot forge owner's personal nodeId on agent-replies
    const forgedReply = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupSess.id}/agent-replies`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        content: 'Attempted spoofed node',
        agentKind: 'antigravity',
        sourceNodeId: node1Id,
      },
    });
    assert.equal(forgedReply.statusCode, 403);
    assert.equal(forgedReply.json().error, 'personal_node_cross_user_forbidden');

    // Member posts compact local agent reply using their own personal node -> seq=5
    const replyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${groupSess.id}/agent-replies`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        content: '本地 Antigravity 分析结论：采用 session 级单调递增 seq + afterSeq 增量游标最稳定。',
        compactSummary: '建议采用单调 seq + afterSeq 增量游标方案',
        agentKind: 'antigravity',
        sourceNodeId: node2Id,
        replyToSeq: 4,
        relatedPaths: ['apps/server/src/routes/sessions.ts'],
      },
    });
    assert.equal(replyRes.statusCode, 201);
    const replyBody = replyRes.json();
    assert.equal(replyBody.latestMessageSeq, 5);
    assert.equal(replyBody.message.seq, 5);
    assert.equal(replyBody.message.authorType, 'agent');
    assert.equal(replyBody.message.agentKind, 'antigravity');
    assert.equal(replyBody.message.invokedByUserId, memberUserId);
    assert.equal(replyBody.message.invokedByDisplayName, '李工');
    assert.equal(replyBody.message.sourceNodeId, node2Id);
    assert.equal(replyBody.message.compactSummary, '建议采用单调 seq + afterSeq 增量游标方案');

    // Incremental delta fetch with ?afterSeq=3 returns strictly seq 4 and 5
    const deltaRes = await app.inject({
      method: 'GET',
      url: `/api/v1/sessions/${groupSess.id}/messages?afterSeq=3`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(deltaRes.statusCode, 200);
    const deltaBody = deltaRes.json();
    assert.equal(deltaBody.latestMessageSeq, 5);
    assert.equal(deltaBody.hasMore, false);
    assert.deepEqual(
      deltaBody.messages.map((m: { seq: number }) => m.seq),
      [4, 5],
    );
  });

  it('16. optional flat departments, independent git-remote projects resolve, and team settings RBAC', async () => {
    // Non-admin cannot change team settings or create departments
    const memberPatchSettings = await app.inject({
      method: 'PATCH',
      url: `/api/v1/teams/${teamId}/settings`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { strictStageOwnership: true },
    });
    assert.equal(memberPatchSettings.statusCode, 403);

    const memberGetSettings = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/settings`,
      headers: { authorization: `Bearer ${memberToken}` },
    });
    assert.equal(memberGetSettings.statusCode, 200);
    assert.equal(memberGetSettings.json().settings.strictStageOwnership, false);
    assert.equal(memberGetSettings.json().settings.requireAdminReviewForScriptSkills, true);

    const memberCreateDept = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/departments`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { name: '非法创建' },
    });
    assert.equal(memberCreateDept.statusCode, 403);

    // Owner creates Department via canonical route and lists via alias route
    const deptCreate = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/departments`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { name: 'Platform Engineering', description: 'Core infra & backend' },
    });
    assert.equal(deptCreate.statusCode, 201);
    const deptId = deptCreate.json().department.id as string;

    const addDeptMembers = await app.inject({
      method: 'POST',
      url: `/api/v1/departments/${deptId}/members`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { userIds: [ownerUserId, memberUserId] },
    });
    assert.equal(addDeptMembers.statusCode, 200);
    assert.equal(addDeptMembers.json().members.length, 2);

    const listDeptsAlias = await app.inject({
      method: 'GET',
      url: `/api/v1/departments?teamId=${teamId}`,
      headers: { authorization: `Bearer ${memberToken}` },
    });
    assert.equal(listDeptsAlias.statusCode, 200);
    assert.ok(
      listDeptsAlias
        .json()
        .departments.some(
          (d: { id: string; memberCount: number }) =>
            d.id === deptId && d.memberCount === 2,
        ),
    );

    // Project resolve auto-creates via SSH URL and resolves identically via HTTPS URL & node token!
    const resolveCreate = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/projects/resolve`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        gitRemote: 'git@github.com:TBoatOrg/Core-Server.git',
        workspaceName: 'Core Server',
        autoCreate: true,
      },
    });
    assert.equal(resolveCreate.statusCode, 200);
    assert.equal(resolveCreate.json().created, true);
    assert.equal(resolveCreate.json().normalizedGitRemote, 'github.com/tboatorg/core-server');
    const resolvedProjectId = resolveCreate.json().project.id as string;

    const resolveAliasWithNode = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/resolve',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: {
        gitRemote: 'https://github.com/tboatorg/core-server',
        autoCreate: false,
      },
    });
    assert.equal(resolveAliasWithNode.statusCode, 200);
    assert.equal(resolveAliasWithNode.json().created, false);
    assert.equal(resolveAliasWithNode.json().project.id, resolvedProjectId);

    // Clean up temporary member from dept and verify removal
    const rmDeptMember = await app.inject({
      method: 'DELETE',
      url: `/api/v1/departments/${deptId}/members/${memberUserId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(rmDeptMember.statusCode, 200);
  });

  it('17. 4-layer memory governance: deterministic scope lock, secret block, upsert dedup/corroborate/merge, auto-promotion (project->dept->company), weighted hybrid search, stale check, sync & MCP upsert_memory', async () => {
    // Register 3rd user (Charlie) in Dept B to verify cross-department isolation & Dept->Company auto-promotion
    const regCharlie = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'charlie@tboat.test',
        password: 'password123',
        displayName: '王架构',
      },
    });
    assert.equal(regCharlie.statusCode, 202);
    const charlieUserId = regCharlie.json().user.id as string;
    const approveCharlie = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/members/${charlieUserId}/approve`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { role: 'member' },
    });
    assert.equal(approveCharlie.statusCode, 200);
    const loginCharlie = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'charlie@tboat.test', password: 'password123' },
    });
    assert.equal(loginCharlie.statusCode, 200);
    const charlieToken = loginCharlie.json().token as string;

    // Create Dept A (memberUserId) & Dept B (charlieUserId)
    const deptARes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/departments`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { name: 'Backend Dept' },
    });
    const deptAId = deptARes.json().department.id as string;
    await app.inject({
      method: 'POST',
      url: `/api/v1/departments/${deptAId}/members`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { userIds: [ownerUserId, memberUserId] },
    });

    const deptBRes = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/departments`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { name: 'Data Dept' },
    });
    const deptBId = deptBRes.json().department.id as string;
    await app.inject({
      method: 'POST',
      url: `/api/v1/departments/${deptBId}/members`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { userIds: [charlieUserId] },
    });

    // Create 4 projects: P1 & P2 under Dept A, P3 & P4 under Dept B
    const mkProj = async (name: string, remote: string, primaryDepartmentId: string) => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/teams/${teamId}/projects`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { name, gitRemote: remote, primaryDepartmentId },
      });
      assert.equal(res.statusCode, 201, res.body);
      return res.json().project.id as string;
    };
    const proj1Id = await mkProj('Orders API', 'git@github.com:acme/orders-api.git', deptAId);
    const proj2Id = await mkProj('Billing API', 'git@github.com:acme/billing-api.git', deptAId);
    const proj3Id = await mkProj('ETL Pipeline', 'git@github.com:acme/etl-pipeline.git', deptBId);
    const proj4Id = await mkProj('Metrics Engine', 'git@github.com:acme/metrics-engine.git', deptBId);

    // (a) Unbound/scratch workspace resolves to local-only private and is rejected with 400 private_local_only
    const scratchUpsert = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        scope: 'project',
        workspaceBound: false,
        title: '临时本地调试脚本路径',
        content: '我在 /tmp/scratch 放了一个临时抓包脚本用于个人复现。',
      },
    });
    assert.equal(scratchUpsert.statusCode, 400);
    assert.equal(scratchUpsert.json().error, 'private_local_only');

    // (b) Secret hard-block returns `blocked_secret` cleanly without persisting
    const secretUpsert = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        projectId: proj1Id,
        title: '生产 API Key',
        content: '线上调用使用 sk-proj-abcdefghijklmnopqrstuvwxyz9876543210 作为凭据。',
      },
    });
    assert.equal(secretUpsert.statusCode, 200);
    assert.equal(secretUpsert.json().action, 'blocked_secret');
    assert.equal(secretUpsert.json().memory, null);
    assert.ok(secretUpsert.json().secretFindingCount >= 1);

    // (c) Implicit scope resolution from bound gitRemote deterministically scopes to `project`
    const boundGitUpsert = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        gitRemote: 'https://github.com/acme/orders-api',
        category: 'architecture',
        title: '写接口幂等键设计规范',
        content: '所有写操作接口必须校验 Idempotency-Key 请求头，并在 Redis 缓存 24 小时结果避免重复扣款或重复写入。',
        tags: ['idempotency', 'redis'],
        relatedPaths: ['src/orders/create.ts'],
      },
    });
    assert.equal(boundGitUpsert.statusCode, 201, boundGitUpsert.body);
    assert.equal(boundGitUpsert.json().action, 'created');
    assert.equal(boundGitUpsert.json().memory.scope, 'project');
    assert.equal(boundGitUpsert.json().memory.projectId, proj1Id);
    const p1MemId = boundGitUpsert.json().memory.id as string;
    const initialConfidence = boundGitUpsert.json().memory.confidence as number;

    // (d) Retrieve-before-Write Corroboration: identical upsert from independent actor increments corroborationCount & confidence + writes revision
    const corrobRes = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        projectId: proj1Id,
        category: 'architecture',
        title: '写接口幂等键设计规范',
        content: '所有写操作接口必须校验 Idempotency-Key 请求头，并在 Redis 缓存 24 小时结果避免重复扣款或重复写入。',
        tags: ['orders'],
        relatedPaths: ['src/orders/middleware.ts'],
      },
    });
    assert.equal(corrobRes.statusCode, 200);
    assert.equal(corrobRes.json().action, 'corroborated');
    assert.equal(corrobRes.json().matchedMemoryId, p1MemId);
    assert.equal(corrobRes.json().memory.corroborationCount, 2);
    assert.ok(corrobRes.json().memory.confidence > initialConfidence);
    assert.ok(corrobRes.json().memory.tags.includes('orders'));
    assert.ok(corrobRes.json().memory.relatedPaths.includes('src/orders/middleware.ts'));

    // Check revision history recorded both created & corroborated
    const revsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/${p1MemId}/revisions`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(revsRes.statusCode, 200);
    const revActions = revsRes.json().revisions.map((r: { changeAction: string }) => r.changeAction);
    assert.ok(revActions.includes('created'));
    assert.ok(revActions.includes('corroborated'));

    // Explicit version-checked supplement merges content & writes `merged` revision (similarity alone never mutates)
    const mergeSeed = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        projectId: proj1Id,
        category: 'pitfall',
        title: 'Kafka 消费者重平衡超时排查',
        content: 'Kafka 消费批处理耗时超过 max.poll.interval.ms 会触发频繁 Rebalance 导致重复消费。',
        tags: ['kafka', 'consumer'],
        relatedPaths: ['src/queue/consumer.ts'],
      },
    });
    assert.equal(mergeSeed.statusCode, 201);
    const mergeSeedId = mergeSeed.json().memory.id as string;

    const mergeRes = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        projectId: proj1Id,
        targetMemoryId: mergeSeedId,
        expectedVersion: 1,
        relation: 'supplement',
        category: 'pitfall',
        title: 'Kafka 消费者 Rebalance 超时补充',
        content: 'Kafka 消费批处理耗时超过 max.poll.interval.ms 会触发频繁 Rebalance，需要将单次拉取 max.poll.records 调小至 50 并异步提交位点。',
        tags: ['kafka', 'consumer'],
        relatedPaths: ['src/queue/consumer.ts'],
      },
    });
    assert.equal(mergeRes.statusCode, 200, mergeRes.body);
    assert.equal(mergeRes.json().action, 'merged');
    assert.equal(mergeRes.json().matchedMemoryId, mergeSeedId);
    assert.ok(mergeRes.json().memory.content.includes('max.poll.records'));

    // Optimistic concurrency conflict check (409)
    const conflictPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/memories/${mergeSeedId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { expectedVersion: 1, title: 'Stale write' },
    });
    assert.equal(conflictPatch.statusCode, 409);
    assert.equal(conflictPatch.json().error, 'version_conflict');

    // (e) Strict Department Isolation & Admin-Gated Explicit Promotion (project -> department -> company)
    const deptAMemCreate = await app.inject({
      method: 'POST',
      url: `/api/v1/memories?teamId=${teamId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        scope: 'department',
        departmentId: deptAId,
        category: 'architecture',
        title: '后端部门写接口幂等键设计规范',
        content: '后端部门所有写操作接口必须校验 Idempotency-Key 请求头，并在 Redis 缓存 24 小时结果避免重复写入。',
        tags: ['idempotency', 'redis'],
      },
    });
    assert.equal(deptAMemCreate.statusCode, 201, deptAMemCreate.body);
    const deptAMemId = deptAMemCreate.json().memory.id as string;

    // Strict Department Isolation: Charlie (Dept B only, non-admin) CANNOT read Dept A's memory!
    const charlieReadDeptA = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/${deptAMemId}`,
      headers: { authorization: `Bearer ${charlieToken}` },
    });
    assert.equal(charlieReadDeptA.statusCode, 403);

    // Non-admin CANNOT promote department memory to company scope (403)
    const nonAdminPromote = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/${deptAMemId}/promote`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { targetScope: 'company', reason: 'Non-admin attempt' },
    });
    assert.equal(nonAdminPromote.statusCode, 403);

    // Owner/Admin promotes Dept A memory to company scope -> now visible to Charlie as well!
    const promoteDeptToCompany = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/${deptAMemId}/promote`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { targetScope: 'company', reason: 'Standardize idempotency key across company' },
    });
    assert.equal(promoteDeptToCompany.statusCode, 201, promoteDeptToCompany.body);
    const promotedCompanyId = promoteDeptToCompany.json().memory.id as string;
    assert.equal(promoteDeptToCompany.json().memory.scope, 'company');
    assert.deepEqual(promoteDeptToCompany.json().memory.promotedFromIds, [deptAMemId]);

    const companyList = await app.inject({
      method: 'GET',
      url: `/api/v1/memories?teamId=${teamId}&scope=company`,
      headers: { authorization: `Bearer ${charlieToken}` },
    });
    assert.equal(companyList.statusCode, 200);
    assert.ok(
      companyList.json().memories.some((m: { id: string }) => m.id === promotedCompanyId),
      'Expected promoted company memory to be visible team-wide',
    );
    // Keep proj2/proj3/proj4 referenced so project creation check remains exercised
    assert.ok(proj2Id && proj3Id && proj4Id);

    // (f) Weighted Hybrid Retrieval: identical content across project (1.3x) > department (1.1x) > company (1.0x)
    const identicalTitle = 'GraphQL DataLoader 批处理防 N+1 查询规范';
    const identicalContent =
      '所有 GraphQL Resolver 必须使用 request-scoped DataLoader 合并数据库查询，禁止在循环中直接调用 SQL。';
    const createAtScope = async (payload: Record<string, unknown>) => {
      const r = await app.inject({
        method: 'POST',
        url: `/api/v1/memories?teamId=${teamId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          title: identicalTitle,
          content: identicalContent,
          confidence: 0.85,
          tags: ['graphql', 'dataloader'],
          ...payload,
        },
      });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().memory.id as string;
    };
    const compWeightId = await createAtScope({ scope: 'company' });
    const deptWeightId = await createAtScope({ scope: 'department', departmentId: deptAId });
    const projWeightId = await createAtScope({ scope: 'project', projectId: proj1Id });

    const weightedSearch = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/search?teamId=${teamId}&projectId=${proj1Id}&q=${encodeURIComponent('GraphQL DataLoader N+1')}`,
      headers: { authorization: `Bearer ${memberToken}` },
    });
    assert.equal(weightedSearch.statusCode, 200);
    const topHits = weightedSearch
      .json()
      .hits.filter((h: { memory: { id: string } }) =>
        [compWeightId, deptWeightId, projWeightId].includes(h.memory.id),
      );
    assert.equal(topHits.length, 3);
    assert.deepEqual(
      topHits.map((h: { memory: { scope: string } }) => h.memory.scope),
      ['project', 'department', 'company'],
    );
    assert.ok(topHits[0].score > topHits[1].score);
    assert.ok(topHits[1].score > topHits[2].score);

    // (g) Stale check via relatedPaths -> marks p1MemId stale & applies 0.5x penalty when includeStale=true
    const staleRes = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/stale-check?teamId=${teamId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        projectId: proj1Id,
        changedPaths: ['src/orders/create.ts'],
        markStale: true,
      },
    });
    assert.equal(staleRes.statusCode, 200);
    assert.ok(staleRes.json().affectedMemoryIds.includes(p1MemId));
    assert.ok(staleRes.json().markedStaleCount >= 1);

    // Verify endpoint restores stale memory back to active
    const verifyRes = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/${p1MemId}/verify`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { status: 'active', reason: 'Verified against latest order service' },
    });
    assert.equal(verifyRes.statusCode, 200);
    assert.equal(verifyRes.json().memory.status, 'active');
    assert.ok(verifyRes.json().memory.lastVerifiedAt);

    // Manual promote project memory -> company scope
    const manualPromoteRes = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/${projWeightId}/promote`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        targetScope: 'company',
        reason: 'Promote GraphQL DataLoader rule company-wide',
      },
    });
    assert.equal(manualPromoteRes.statusCode, 201);
    assert.equal(manualPromoteRes.json().memory.scope, 'company');
    assert.deepEqual(manualPromoteRes.json().memory.promotedFromIds, [projWeightId]);

    // (h) Incremental sync & heartbeat hash consistency
    const syncRes = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/sync?teamId=${teamId}&projectId=${proj1Id}&topK=5`,
      headers: { authorization: `Bearer ${node1Token}` },
    });
    assert.equal(syncRes.statusCode, 200);
    assert.ok(syncRes.json().indexHash);
    assert.ok(syncRes.json().entries.length >= 1);
    assert.ok(syncRes.json().sessionStartTopK.length >= 1);

    const hbCheck = await app.inject({
      method: 'POST',
      url: '/api/v1/connector/heartbeat',
      headers: { authorization: `Bearer ${node1Token}` },
      payload: { status: 'online' },
    });
    assert.equal(hbCheck.json().memoryIndexVersionHash, syncRes.json().indexHash);

    // (i) MCP save_memory + update_memory(mark_stale) + get_memories + list_memory_summaries
    const mcpRemember = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${node1Token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: {
          name: 'save_memory',
          arguments: {
            scope: 'project',
            projectId: proj1Id,
            category: 'pitfall',
            title: 'Fastify 静态路由必须注册在参数路由之前',
            content: '注册 /api/v1/memories/sync 和 /api/v1/memories/upsert 时必须在 /api/v1/memories/:id 之前避免路由抢占。',
            tags: ['fastify-routing'],
            relatedPaths: ['apps/server/src/routes/memories.ts'],
          },
        },
      },
    });
    assert.equal(mcpRemember.statusCode, 200);
    const rememberParsed = JSON.parse(mcpRemember.json().result.content[0].text);
    assert.equal(rememberParsed.ok, true);
    assert.equal(rememberParsed.action, 'add');
    assert.equal(rememberParsed.scope, 'project');
    const mcpMemId = rememberParsed.id as string;

    const mcpStale = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${node1Token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: {
          name: 'update_memory',
          arguments: {
            id: mcpMemId,
            expectedVersion: 1,
            action: 'mark_stale',
            reason: 'Router refactored',
          },
        },
      },
    });
    assert.equal(mcpStale.statusCode, 200);
    const staleParsed = JSON.parse(mcpStale.json().result.content[0].text);
    assert.equal(staleParsed.ok, true);
    assert.equal(staleParsed.status, 'stale');

    const mcpReadStale = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${node1Token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/call',
        params: {
          name: 'get_memories',
          arguments: { ids: [mcpMemId] },
        },
      },
    });
    assert.equal(mcpReadStale.statusCode, 200);
    const staleReadParsed = JSON.parse(mcpReadStale.json().result.content[0].text);
    assert.equal(staleReadParsed.ok, true);
    assert.equal(staleReadParsed.memories[0].id, mcpMemId);
    assert.equal(staleReadParsed.memories[0].status, 'stale');

    const mcpIndex = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${node1Token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 104,
        method: 'tools/call',
        params: {
          name: 'list_memory_summaries',
          arguments: {
            scope: 'project',
            projectId: proj1Id,
            tags: ['fastify-routing'],
            includeStale: true,
          },
        },
      },
    });
    assert.equal(mcpIndex.statusCode, 200);
    const indexParsed = JSON.parse(mcpIndex.json().result.content[0].text);
    assert.equal(indexParsed.ok, true);
    assert.ok(indexParsed.items.some((e: { id: string }) => e.id === mcpMemId));
  });

  it('18. regression: query boolean coercion (?includeStale=false & ?includePrivate=false), node-token /memories & /agent-replies, strict department/private isolation on verify/promote/upsert/stale-check/PATCH, and admin department search parity', async () => {
    // Prepare isolated departments & users (re-use memberUserId & charlie via fresh login)
    const charlieLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'charlie@tboat.test', password: 'password123' },
    });
    assert.equal(charlieLogin.statusCode, 200);
    const charlieToken = charlieLogin.json().token as string;

    const deptsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/teams/${teamId}/departments`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(deptsRes.statusCode, 200);
    const deptA = deptsRes
      .json()
      .departments.find((d: { name: string }) => d.name === 'Backend Dept');
    const deptB = deptsRes
      .json()
      .departments.find((d: { name: string }) => d.name === 'Data Dept');
    assert.ok(deptA && deptB);

    // 1. Create a stale memory and a private memory owned by Owner
    const staleCreate = await app.inject({
      method: 'POST',
      url: `/api/v1/memories?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'company',
        title: 'QuantumStaleToken 过时检索回归用例',
        content: 'QuantumStaleToken 用于验证 includeStale=false 字符串查询参数不会误返回 stale 记忆。',
        relatedPaths: ['src/stale-target.ts'],
      },
    });
    assert.equal(staleCreate.statusCode, 201);
    const staleMemId = staleCreate.json().memory.id as string;

    await app.inject({
      method: 'POST',
      url: `/api/v1/memories/${staleMemId}/verify`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { status: 'stale', reason: 'Mark stale for includeStale=false test' },
    });

    // ?includeStale=false MUST exclude stale memory!
    const searchNoStale = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/search?teamId=${teamId}&q=QuantumStaleToken&includeStale=false`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(searchNoStale.statusCode, 200);
    assert.equal(
      searchNoStale
        .json()
        .hits.some((h: { memory: { id: string } }) => h.memory.id === staleMemId),
      false,
    );

    // ?includeStale=true MUST include stale memory!
    const searchWithStale = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/search?teamId=${teamId}&q=QuantumStaleToken&includeStale=true`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(searchWithStale.statusCode, 200);
    assert.equal(
      searchWithStale
        .json()
        .hits.some((h: { memory: { id: string } }) => h.memory.id === staleMemId),
      true,
    );

    // 2. New private uploads are rejected with 400 private_local_only; legacy private DB rows still respect ?includePrivate=false on sync!
    const ownerPrivateAttempt = await app.inject({
      method: 'POST',
      url: `/api/v1/memories?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'private',
        title: 'OwnerSecretPrivateNote',
        content: '仅 Owner 个人可见的私有路径测试记忆。',
        relatedPaths: ['src/private-only-file.ts'],
      },
    });
    assert.equal(ownerPrivateAttempt.statusCode, 400);
    assert.equal(ownerPrivateAttempt.json().error, 'private_local_only');

    const ownerPrivateId = 'legacy-owner-private-001';
    await serverCtx.sql`
      INSERT INTO memories (
        id, team_id, owner_user_id, scope, category, status, title, content,
        tags, confidence, corroboration_count, related_paths, version, auto_extracted, source_type
      ) VALUES (
        ${ownerPrivateId}, ${teamId}, ${ownerUserId}, 'private', 'general', 'active',
        'OwnerSecretPrivateNote', '仅 Owner 个人可见的私有路径测试记忆。',
        '[]'::jsonb, 0.85, 1, '["src/private-only-file.ts"]'::jsonb, 1, false, 'manual'
      )
    `;

    const syncNoPrivate = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/sync?teamId=${teamId}&includePrivate=false`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(syncNoPrivate.statusCode, 200);
    assert.equal(
      syncNoPrivate.json().entries.some((e: { scope: string }) => e.scope === 'private'),
      false,
    );
    assert.equal(
      syncNoPrivate
        .json()
        .sessionStartTopK.some((e: { scope: string }) => e.scope === 'private'),
      false,
    );

    const syncWithPrivate = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/sync?teamId=${teamId}&includePrivate=true`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(syncWithPrivate.statusCode, 200);
    assert.equal(
      syncWithPrivate.json().entries.some((e: { id: string }) => e.id === ownerPrivateId),
      true,
    );

    // 3. Node-token GET /api/v1/memories (personal allowed private; team_headless blocked from private)
    const personalNodeList = await app.inject({
      method: 'GET',
      url: '/api/v1/memories?scope=private',
      headers: { authorization: `Bearer ${node1Token}` },
    });
    assert.equal(personalNodeList.statusCode, 200);
    assert.equal(
      personalNodeList.json().memories.some((m: { id: string }) => m.id === ownerPrivateId),
      true,
    );

    const headlessPrivateList = await app.inject({
      method: 'GET',
      url: '/api/v1/memories?scope=private',
      headers: { authorization: `Bearer ${headlessNodeToken}` },
    });
    assert.equal(headlessPrivateList.statusCode, 200);
    assert.equal(headlessPrivateList.json().memories.length, 0);

    const headlessAllList = await app.inject({
      method: 'GET',
      url: '/api/v1/memories?scope=all',
      headers: { authorization: `Bearer ${headlessNodeToken}` },
    });
    assert.equal(headlessAllList.statusCode, 200);
    assert.equal(
      headlessAllList.json().memories.some((m: { scope: string }) => m.scope === 'private'),
      false,
    );

    // 4. Node-token POST /api/v1/sessions/:id/agent-replies (via requirement group chat)
    const nodeReplyReq = await app.inject({
      method: 'POST',
      url: `/api/v1/teams/${teamId}/requirements`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { sprintId: defaultSprintId, title: 'Node Token Agent Replies Requirement' },
    });
    assert.equal(nodeReplyReq.statusCode, 201);
    const nodeReplyGroupId = nodeReplyReq.json().requirement.groupSessionId as string;
    await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${nodeReplyGroupId}/members`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { userIds: [memberUserId] },
    });

    // Personal node token succeeds and attributes reply to owner of node2
    const node2Reply = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${nodeReplyGroupId}/agent-replies`,
      headers: { authorization: `Bearer ${node2Token}` },
      payload: {
        content: '通过 Connector 个人节点 Token 上报的本地 Agent 精简回复',
        compactSummary: '个人节点 Token 回复校验通过',
        agentKind: 'antigravity',
      },
    });
    assert.equal(node2Reply.statusCode, 201, node2Reply.body);
    assert.equal(node2Reply.json().message.invokedByUserId, memberUserId);
    assert.equal(node2Reply.json().message.invokedByDisplayName, '李工');
    assert.equal(node2Reply.json().message.sourceNodeId, node2Id);

    // team_headless node token MUST be rejected on /agent-replies
    const headlessReply = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${nodeReplyGroupId}/agent-replies`,
      headers: { authorization: `Bearer ${headlessNodeToken}` },
      payload: {
        content: 'Attempt from team_headless',
        agentKind: 'codex',
      },
    });
    assert.equal(headlessReply.statusCode, 403);
    assert.equal(headlessReply.json().error, 'personal_node_cross_user_forbidden');

    // Personal node token spoofing another user's sourceNodeId MUST be rejected
    const spoofedNodeReply = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${nodeReplyGroupId}/agent-replies`,
      headers: { authorization: `Bearer ${node2Token}` },
      payload: {
        content: 'Spoofed nodeId',
        agentKind: 'antigravity',
        sourceNodeId: node1Id,
      },
    });
    assert.equal(spoofedNodeReply.statusCode, 403);
    assert.equal(spoofedNodeReply.json().error, 'personal_node_cross_user_forbidden');

    // 5. Strict department & private isolation on verify, promote, upsert(targetMemoryId), stale-check, and PATCH validation
    const deptBMemRes = await app.inject({
      method: 'POST',
      url: `/api/v1/memories?teamId=${teamId}`,
      headers: { authorization: `Bearer ${charlieToken}` },
      payload: {
        scope: 'department',
        departmentId: deptB.id,
        title: 'DeptBExclusiveSparkTuning 部门专属配置',
        content: 'DeptBExclusiveSparkTuning 仅 Data Dept 成员可见的 Spark 内存调优约定。',
        relatedPaths: ['src/dept-b-only.ts'],
      },
    });
    assert.equal(deptBMemRes.statusCode, 201);
    const deptBMemId = deptBMemRes.json().memory.id as string;

    // Member (Dept A only) CANNOT verify Dept B's memory
    const crossVerify = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/${deptBMemId}/verify`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { status: 'active' },
    });
    assert.equal(crossVerify.statusCode, 403);

    // Member (Dept A only) CANNOT promote Dept B's memory
    const crossPromote = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/${deptBMemId}/promote`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { targetScope: 'department', targetDepartmentId: deptA.id },
    });
    assert.equal(crossPromote.statusCode, 403);

    // Member (Dept A only) CANNOT overwrite Dept B's memory via upsert targetMemoryId
    const crossTargetUpsert = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        scope: 'department',
        departmentId: deptB.id,
        targetMemoryId: deptBMemId,
        expectedVersion: 1,
        title: 'Attempted cross-dept overwrite',
        content: 'Should be forbidden',
      },
    });
    assert.equal(crossTargetUpsert.statusCode, 403);

    // Non-admin Member CANNOT overwrite Owner's company memory via upsert targetMemoryId
    const crossCompanyTargetUpsert = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        scope: 'company',
        targetMemoryId: staleMemId,
        expectedVersion: 2,
        title: 'Attempted non-admin company overwrite',
        content: 'Should be forbidden',
      },
    });
    assert.equal(crossCompanyTargetUpsert.statusCode, 403);

    // Team-wide stale-check (no projectId) by Member MUST NOT affect or leak Owner's private memory or Dept B's memory!
    const teamWideStale = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/stale-check?teamId=${teamId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        changedPaths: ['src/private-only-file.ts', 'src/dept-b-only.ts'],
        markStale: true,
      },
    });
    assert.equal(teamWideStale.statusCode, 200);
    assert.equal(teamWideStale.json().affectedMemoryIds.includes(ownerPrivateId), false);
    assert.equal(teamWideStale.json().affectedMemoryIds.includes(deptBMemId), false);

    // Verify both inaccessible memories remained `active`
    const ownerPrivAfter = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/${ownerPrivateId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(ownerPrivAfter.json().memory.status, 'active');
    const deptBAfter = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/${deptBMemId}`,
      headers: { authorization: `Bearer ${charlieToken}` },
    });
    assert.equal(deptBAfter.json().memory.status, 'active');

    // PATCH scope validation: switching to project without projectId -> 400; switching to department not belonged to -> 403; non-admin switching to company -> 403; switching to private -> 400 private_local_only
    const memberDeptMemRes = await app.inject({
      method: 'POST',
      url: `/api/v1/memories?teamId=${teamId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: {
        scope: 'department',
        departmentId: deptA.id,
        title: 'Member Scope Validation Memory',
        content: 'Testing PATCH scope validation guards.',
      },
    });
    assert.equal(memberDeptMemRes.statusCode, 201, memberDeptMemRes.body);
    const memberMemId = memberDeptMemRes.json().memory.id as string;

    const patchMissingProj = await app.inject({
      method: 'PATCH',
      url: `/api/v1/memories/${memberMemId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { scope: 'project' },
    });
    assert.equal(patchMissingProj.statusCode, 400);

    const patchCrossDept = await app.inject({
      method: 'PATCH',
      url: `/api/v1/memories/${memberMemId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { scope: 'department', departmentId: deptB.id },
    });
    assert.equal(patchCrossDept.statusCode, 403);

    const patchToCompany = await app.inject({
      method: 'PATCH',
      url: `/api/v1/memories/${memberMemId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { scope: 'company' },
    });
    assert.equal(patchToCompany.statusCode, 403);

    const patchToPrivate = await app.inject({
      method: 'PATCH',
      url: `/api/v1/memories/${memberMemId}`,
      headers: { authorization: `Bearer ${memberToken}` },
      payload: { scope: 'private' },
    });
    assert.equal(patchToPrivate.statusCode, 400);
    assert.equal(patchToPrivate.json().error, 'private_local_only');

    // 6. Admin department search parity: Owner (NOT in Dept B) searches scope=department with manage=true and finds Dept B's memory!
    const adminDeptSearch = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/search?teamId=${teamId}&scope=department&manage=true&q=DeptBExclusiveSparkTuning`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(adminDeptSearch.statusCode, 200);
    assert.equal(
      adminDeptSearch
        .json()
        .hits.some((h: { memory: { id: string } }) => h.memory.id === deptBMemId),
      true,
    );

    // Meanwhile non-admin Member (Dept A only) searching scope=department (even with manage=true) MUST NOT see Dept B's memory!
    const memberDeptSearch = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/search?teamId=${teamId}&scope=department&manage=true&q=DeptBExclusiveSparkTuning`,
      headers: { authorization: `Bearer ${memberToken}` },
    });
    assert.equal(memberDeptSearch.statusCode, 200);
    assert.equal(
      memberDeptSearch
        .json()
        .hits.some((h: { memory: { id: string } }) => h.memory.id === deptBMemId),
      false,
    );
  });

  it('19. Memory hygiene hardening: scope=team migration, sourceType/status list/search/sync filters, sessionStartTopK handoff exclusion, category/sourceType dedup isolation, deterministic corroboration & PATCH editing', async () => {
    // 1. Legacy scope='team' migration via ensureSchema()
    const legacyMemId = 'legacy-team-scope-mem-001';
    await serverCtx.sql`
      INSERT INTO memories (
        id, team_id, owner_user_id, scope, category, status, title, content,
        tags, confidence, corroboration_count, related_paths, version, auto_extracted, source_type
      ) VALUES (
        ${legacyMemId}, ${teamId}, ${ownerUserId}, 'team', 'architecture', 'active',
        'LegacyTeamScopeStarter', 'Migrated from legacy team scope to company scope.',
        '["legacy","migration"]'::jsonb, 0.9, 1, '[]'::jsonb, 1, false, 'manual'
      )
    `;
    const beforeMig = await app.inject({
      method: 'GET',
      url: `/api/v1/memories?teamId=${teamId}&scope=company`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(
      beforeMig.json().memories.some((m: { id: string }) => m.id === legacyMemId),
      false,
    );

    await ensureSchema(serverCtx.sql);

    const afterMig = await app.inject({
      method: 'GET',
      url: `/api/v1/memories?teamId=${teamId}&scope=company`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(afterMig.statusCode, 200);
    const migratedRow = afterMig
      .json()
      .memories.find((m: { id: string }) => m.id === legacyMemId);
    assert.ok(migratedRow, 'Expected legacy scope=team row to migrate to company');
    assert.equal(migratedRow.scope, 'company');

    // POST /api/v1/memories still rejects scope='team' with 400
    const rejectTeam = await app.inject({
      method: 'POST',
      url: `/api/v1/memories?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { scope: 'team', title: 'Forbidden Legacy Scope', content: 'Should fail' },
    });
    assert.equal(rejectTeam.statusCode, 400);

    // 2. Manual-only HTTP creation guard (422 invalid_source) + list status hygiene & sourceType filters
    const rejectNonManualCreate = await app.inject({
      method: 'POST',
      url: `/api/v1/memories?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'company',
        sourceType: 'mcp_hot',
        title: 'Forbidden Non-Manual Source',
        content: 'HTTP POST /memories only allows manual writes.',
      },
    });
    assert.equal(rejectNonManualCreate.statusCode, 422);
    assert.equal(rejectNonManualCreate.json().error, 'invalid_source');

    const createMem = async (payload: Record<string, unknown>) => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/memories?teamId=${teamId}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { scope: 'company', ...payload },
      });
      assert.equal(res.statusCode, 201, res.body);
      return res.json().memory.id as string;
    };

    const activeManualId = await createMem({
      category: 'convention',
      sourceType: 'manual',
      title: 'HygieneFilterToken Manual Active',
      content: 'HygieneFilterToken durable convention created manually.',
    });
    // Create an mcp_hot memory via the real MCP save_memory tool
    const mcpCreateRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${node1Token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: {
          name: 'save_memory',
          arguments: {
            scope: 'company',
            category: 'convention',
            title: 'HygieneFilterToken MCP Stale',
            content: 'HygieneFilterToken convention marked stale.',
            tags: ['hygiene'],
          },
        },
      },
    });
    assert.equal(mcpCreateRes.statusCode, 200);
    const mcpCreatedParsed = JSON.parse(mcpCreateRes.json().result.content[0].text);
    assert.equal(mcpCreatedParsed.ok, true);
    const staleMcpId = mcpCreatedParsed.id as string;

    const archivedManualId = await createMem({
      category: 'convention',
      sourceType: 'manual',
      title: 'HygieneFilterToken Manual Archived',
      content: 'HygieneFilterToken convention archived.',
    });
    // Seed a legacy requirement_handoff row in DB to verify sessionStartTopK & dedup isolation
    const legacyHandoffId = 'legacy-handoff-mem-001';
    await serverCtx.sql`
      INSERT INTO memories (
        id, team_id, owner_user_id, scope, category, status, title, content,
        tags, confidence, corroboration_count, related_paths, version, auto_extracted, source_type
      ) VALUES (
        ${legacyHandoffId}, ${teamId}, ${ownerUserId}, 'company', 'decision', 'active',
        'HygieneFilterToken Legacy Orphan Handoff',
        'HygieneFilterToken legacy requirement_handoff row must never enter sessionStartTopK.',
        '[]'::jsonb, 0.99, 1, '[]'::jsonb, 1, true, 'requirement_handoff'
      )
    `;

    await app.inject({
      method: 'POST',
      url: `/api/v1/memories/${staleMcpId}/verify`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { status: 'stale', reason: 'test stale list filter' },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/memories/${archivedManualId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { status: 'archived', changeReason: 'test archived list filter' },
    });

    const defaultList = await app.inject({
      method: 'GET',
      url: `/api/v1/memories?teamId=${teamId}&scope=company`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    const defaultIds = new Set(
      defaultList.json().memories.map((m: { id: string }) => m.id),
    );
    assert.equal(defaultIds.has(activeManualId), true);
    assert.equal(defaultIds.has(staleMcpId), false);
    assert.equal(defaultIds.has(archivedManualId), false);

    const listWithStale = await app.inject({
      method: 'GET',
      url: `/api/v1/memories?teamId=${teamId}&scope=company&includeStale=true`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    const withStaleIds = new Set(
      listWithStale.json().memories.map((m: { id: string }) => m.id),
    );
    assert.equal(withStaleIds.has(activeManualId), true);
    assert.equal(withStaleIds.has(staleMcpId), true);
    assert.equal(withStaleIds.has(archivedManualId), false);

    const listArchived = await app.inject({
      method: 'GET',
      url: `/api/v1/memories?teamId=${teamId}&scope=company&status=archived`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(
      listArchived.json().memories.some((m: { id: string }) => m.id === archivedManualId),
      true,
    );

    const listOnlyManual = await app.inject({
      method: 'GET',
      url: `/api/v1/memories?teamId=${teamId}&scope=company&sourceType=manual`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.ok(
      listOnlyManual.json().memories.every((m: { sourceType: string }) => m.sourceType === 'manual'),
    );
    assert.equal(
      listOnlyManual.json().memories.some((m: { id: string }) => m.id === activeManualId),
      true,
    );

    const searchOnlyManual = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/search?teamId=${teamId}&q=HygieneFilterToken&sourceType=manual&includeStale=true`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(searchOnlyManual.statusCode, 200);
    assert.ok(
      searchOnlyManual
        .json()
        .hits.every((h: { memory: { sourceType: string } }) => h.memory.sourceType === 'manual'),
    );
    assert.equal(
      searchOnlyManual
        .json()
        .hits.some((h: { memory: { id: string } }) => h.memory.id === activeManualId),
      true,
    );

    // Sync honors sourceType AND sessionStartTopK defensively excludes legacy requirement_handoff rows
    const syncAll = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/sync?teamId=${teamId}&topK=50`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(syncAll.statusCode, 200);
    assert.equal(
      syncAll
        .json()
        .sessionStartTopK.some((e: { id: string }) => e.id === legacyHandoffId),
      false,
      'sessionStartTopK must exclude legacy requirement_handoff rows',
    );
    const syncOnlyManual = await app.inject({
      method: 'GET',
      url: `/api/v1/memories/sync?teamId=${teamId}&sourceType=manual&topK=20`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(syncOnlyManual.statusCode, 200);
    assert.ok(
      syncOnlyManual
        .json()
        .entries.every((e: { sourceType?: string }) => e.sourceType === 'manual'),
    );

    // 3. Upsert dedup hardening: manual-only HTTP guard, category isolation, sourceType isolation, deterministic actor corroboration & whitespace containment
    const rejectNonManualUpsert = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'company',
        category: 'architecture',
        sourceType: 'mcp_hot',
        title: 'Forbidden Non-Manual Upsert',
        content: 'HTTP /memories/upsert only accepts manual writes.',
      },
    });
    assert.equal(rejectNonManualUpsert.statusCode, 422);
    assert.equal(rejectNonManualUpsert.json().error, 'invalid_source');

    const isoSeed = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'company',
        category: 'architecture',
        sourceType: 'manual',
        title: 'StrictDedupToken 队列消费架构约定',
        content: 'StrictDedupToken 所有异步队列任务必须具备幂等重试键和死信告警。',
        tags: ['queue', 'dedup-test'],
      },
    });
    assert.equal(isoSeed.statusCode, 201, isoSeed.body);
    const isoSeedId = isoSeed.json().memory.id as string;
    const isoSeedConf = isoSeed.json().memory.confidence as number;

    // Different category with identical text MUST NOT merge or corroborate
    const diffCat = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'company',
        category: 'pitfall',
        sourceType: 'manual',
        title: 'StrictDedupToken 队列消费架构约定',
        content: 'StrictDedupToken 所有异步队列任务必须具备幂等重试键和死信告警。',
        tags: ['queue', 'dedup-test'],
      },
    });
    assert.equal(diffCat.statusCode, 201);
    assert.equal(diffCat.json().action, 'created');
    assert.notEqual(diffCat.json().memory.id, isoSeedId);

    // Durable manual write MUST NOT cross-merge with existing requirement_handoff of same category & identical text
    const durableVsHandoff = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'company',
        category: 'decision',
        sourceType: 'manual',
        title: 'HygieneFilterToken Legacy Orphan Handoff',
        content: 'HygieneFilterToken legacy requirement_handoff row must never enter sessionStartTopK.',
      },
    });
    assert.equal(durableVsHandoff.statusCode, 201);
    assert.equal(durableVsHandoff.json().action, 'created');
    assert.notEqual(durableVsHandoff.json().memory.id, legacyHandoffId);

    // Same user repeating identical upsert WITHOUT sourceSessionId MUST NOT inflate corroborationCount or confidence
    const selfRepeat = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'company',
        category: 'architecture',
        sourceType: 'manual',
        title: 'StrictDedupToken 队列消费架构约定',
        content: 'StrictDedupToken   所有异步队列任务必须具备幂等重试键和死信告警。',
        tags: ['queue', 'dedup-test'],
      },
    });
    assert.equal(selfRepeat.statusCode, 200);
    assert.equal(selfRepeat.json().action, 'corroborated');
    assert.equal(selfRepeat.json().matchedMemoryId, isoSeedId);
    assert.equal(selfRepeat.json().memory.corroborationCount, 1);
    assert.equal(selfRepeat.json().memory.confidence, isoSeedConf);

    // Loosely similar content MUST NOT falsely merge (exact structured equality only; similarity never mutates)
    const loose1 = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'company',
        category: 'decision',
        sourceType: 'manual',
        title: '[REQ-99] 支付改造 — 前端开发 → 测试',
        content: '# REQ-99 阶段说明\n工作树无未提交变更，分支指向基线提交，待确认前端交互细节与错误提示。',
        tags: ['req-99', 'payment', 'stage'],
      },
    });
    assert.equal(loose1.statusCode, 201);
    const loose2 = await app.inject({
      method: 'POST',
      url: `/api/v1/memories/upsert?teamId=${teamId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        scope: 'company',
        category: 'decision',
        sourceType: 'manual',
        title: '[REQ-99] 支付改造 — 后端开发 → 方案',
        content: '# REQ-99 阶段说明\n工作树无未提交变更，分支指向基线提交，待确认数据库分表方案与对账脚本。',
        tags: ['req-99', 'payment', 'stage'],
      },
    });
    assert.equal(loose2.statusCode, 201, `Expected separate create under 0.85 threshold, got ${loose2.body}`);
    assert.equal(loose2.json().action, 'created');
    assert.notEqual(loose2.json().memory.id, loose1.json().memory.id);

    // 4. PATCH /api/v1/memories/:id editing fields + secret scanning
    const patchEdit = await app.inject({
      method: 'PATCH',
      url: `/api/v1/memories/${activeManualId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        title: 'HygieneFilterToken Manual Edited',
        content: 'Updated durable convention content after review.',
        category: 'architecture',
        tags: ['edited', 'convention'],
        relatedPaths: ['apps/server/src/routes/memories.ts'],
      },
    });
    assert.equal(patchEdit.statusCode, 200, patchEdit.body);
    assert.equal(patchEdit.json().memory.title, 'HygieneFilterToken Manual Edited');
    assert.equal(patchEdit.json().memory.category, 'architecture');
    assert.deepEqual(patchEdit.json().memory.tags, ['edited', 'convention']);
    assert.deepEqual(patchEdit.json().memory.relatedPaths, ['apps/server/src/routes/memories.ts']);

    const patchSecret = await app.inject({
      method: 'PATCH',
      url: `/api/v1/memories/${activeManualId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {
        content: 'Leak token sk-proj-abcdefghijklmnopqrstuvwxyz9876543210 here.',
      },
    });
    assert.equal(patchSecret.statusCode, 422);
  });
});
