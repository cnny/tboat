import { agentName } from '@tboat/protocol';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, asc, desc, eq, gt, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import {
  AddSessionMembersRequestSchema,
  CreateSessionRequestSchema,
  DEFAULT_LOCALE,
  PostAgentReplyRequestSchema,
  PostMessageRequestSchema,
  SessionMessagesQuerySchema,
  UpdateSessionRequestSchema,
  canUserDispatchToNode,
  extractGroupMentions,
  groupReplyReference,
  hasMinimumRole,
  type AgentTurnJobPayload,
  type CanonicalRunEvent,
  type Locale,
  type MessageKind,
  type MessageMentionTarget,
  type SessionExecutionMode,
  type SessionMember,
  type SessionMemberLockReason,
  type SessionSseEvent,
} from '@tboat/protocol';
import { scanForSecrets } from '../governance/secret-scanner.js';
import {
  collectMandatoryRequirementMemberLockMap,
  getRequirementBotProfile,
  loadActiveSessionMemberIds,
} from '../services/requirement-group.js';
import { runWorkflow } from '../services/workflow-tx.js';
import { resolveWorkDepartment, resolveWorkDepartmentForWrite } from '../services/work-department.js';
import {
  messages,
  nodeDispatchJobs,
  nodes,
  projects,
  requirementStages,
  requirements,
  runApprovals,
  runEvents,
  runs,
  sessionMembers,
  sessionMembershipIntervals,
  sessions,
  teamMembers,
  users,
} from '../db/schema.js';
import {
  AppError,
  assertTeamRole,
  createScopedMcpToken,
  extractBearerToken,
  requireNodeAuth,
  requireUserAuth,
  resolveTeamContext,
  writeAuditLog,
} from '../lib/auth.js';
import { newId } from '../lib/crypto.js';
import { getRequestLocale, tLocale, tServer } from '../lib/i18n.js';
import {
  serializeApproval,
  serializeMessage,
  serializeRun,
  serializeSession,
} from '../lib/serializers.js';
import type { ServerContext } from '../lib/context.js';
import {
  getMandatorySkillsForSession,
  pickOnlineNodeForTeam,
} from '../services/node-skills.js';
import {
  insertSessionMessageWithSeq,
  insertSessionMessageWithSeqTx,
} from '../services/session-messages.js';

const PostAgentReplyExtendedSchema = PostAgentReplyRequestSchema.extend({
  sourceNodeId: z.string().min(1).nullable().optional(),
  relatedPaths: z.array(z.string().min(1).max(500)).max(50).optional(),
});

async function resolveValidatedMentions(
  ctx: ServerContext,
  params: {
    teamId: string;
    sessionId?: string;
    restrictToSessionMembers?: boolean;
    requestedUserIds?: string[];
    requestedTargets?: MessageMentionTarget[];
    rawTextMentions: string[];
    botMentioned: boolean;
    locale: Locale;
  },
): Promise<{
  mentionedUserIds: string[];
  mentionTargets: MessageMentionTarget[];
  mentions: string[];
}> {
  const candidateUserIds = new Set<string>(params.requestedUserIds ?? []);
  for (const t of params.requestedTargets ?? []) {
    if (t.kind === 'user' && t.userId) {
      candidateUserIds.add(t.userId);
    }
  }

  const mentionedUserIds: string[] = [];
  const mentionTargets: MessageMentionTarget[] = [];
  const mentions = new Set<string>(params.rawTextMentions);

  if (candidateUserIds.size > 0) {
    const validRows =
      params.restrictToSessionMembers && params.sessionId
        ? await ctx.db
            .select({
              userId: sessionMembers.userId,
              displayName: users.displayName,
            })
            .from(sessionMembers)
            .innerJoin(
              teamMembers,
              and(
                eq(teamMembers.teamId, params.teamId),
                eq(teamMembers.userId, sessionMembers.userId),
              ),
            )
            .innerJoin(users, eq(sessionMembers.userId, users.id))
            .where(
              and(
                eq(sessionMembers.sessionId, params.sessionId),
                isNull(sessionMembers.leftAt),
                inArray(sessionMembers.userId, Array.from(candidateUserIds)),
              ),
            )
        : await ctx.db
            .select({
              userId: teamMembers.userId,
              displayName: users.displayName,
            })
            .from(teamMembers)
            .innerJoin(users, eq(teamMembers.userId, users.id))
            .where(
              and(
                eq(teamMembers.teamId, params.teamId),
                eq(teamMembers.status, 'active'),
                inArray(teamMembers.userId, Array.from(candidateUserIds)),
              ),
            );
    const validMap = new Map(validRows.map((r) => [r.userId, r.displayName]));
    for (const uid of candidateUserIds) {
      const displayName = validMap.get(uid);
      if (!displayName) continue;
      mentionedUserIds.push(uid);
      mentionTargets.push({
        kind: 'user',
        userId: uid,
        displayName,
      });
      mentions.add(`@${displayName}`);
    }
  }

  const requestedBotTarget = (params.requestedTargets ?? []).find(
    (t) => t.kind === 'bot',
  );
  if (params.botMentioned || requestedBotTarget) {
    const bot = getRequirementBotProfile(params.locale);
    mentionTargets.push({
      kind: 'bot',
      userId: null,
      displayName: requestedBotTarget?.displayName || bot.displayName,
      handle: requestedBotTarget?.handle || bot.handle,
    });
    mentions.add(`@${bot.handle}`);
  }

  return {
    mentionedUserIds,
    mentionTargets,
    mentions: Array.from(mentions),
  };
}

async function loadRequirementGroupLockInfo(
  ctx: ServerContext,
  sessionRow: Pick<
    typeof sessions.$inferSelect,
    'sessionKind' | 'requirementId'
  >,
): Promise<{
  reqRow: {
    id: string;
    teamId: string;
    code: string;
    createdByUserId: string;
    ownerUserId: string | null;
  };
  lockMap: Map<string, SessionMemberLockReason>;
} | null> {
  if (
    sessionRow.sessionKind !== 'requirement_group' ||
    !sessionRow.requirementId
  ) {
    return null;
  }
  const [[reqRow], stageRows] = await Promise.all([
    ctx.db
      .select({
        id: requirements.id,
        teamId: requirements.teamId,
        code: requirements.code,
        createdByUserId: requirements.createdByUserId,
        ownerUserId: requirements.ownerUserId,
      })
      .from(requirements)
      .where(eq(requirements.id, sessionRow.requirementId))
      .limit(1),
    ctx.db
      .select({
        assigneeUserId: requirementStages.assigneeUserId,
        assigneeUserIds: requirementStages.assigneeUserIds,
      })
      .from(requirementStages)
      .where(eq(requirementStages.requirementId, sessionRow.requirementId)),
  ]);
  if (!reqRow) return null;
  const lockMap = await collectMandatoryRequirementMemberLockMap(
    ctx.db,
    reqRow,
    stageRows,
  );
  return { reqRow, lockMap };
}

async function isActiveSessionMember(
  ctx: ServerContext,
  sessionId: string,
  userId: string,
): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: sessionMembers.id })
    .from(sessionMembers)
    .where(
      and(
        eq(sessionMembers.sessionId, sessionId),
        eq(sessionMembers.userId, userId),
        isNull(sessionMembers.leftAt),
      ),
    )
    .limit(1);
  return Boolean(row);
}

async function assertActiveRequirementGroupPoster(
  ctx: ServerContext,
  sessionRow: typeof sessions.$inferSelect,
  userId: string,
  locale: Locale,
): Promise<void> {
  if (sessionRow.sessionKind !== 'requirement_group') {
    return;
  }
  if (await isActiveSessionMember(ctx, sessionRow.id, userId)) {
    return;
  }
  const lockInfo = await loadRequirementGroupLockInfo(ctx, sessionRow);
  if (lockInfo?.lockMap.has(userId)) {
    const now = new Date();
    const [existing] = await ctx.db
      .select({ id: sessionMembers.id, leftAt: sessionMembers.leftAt })
      .from(sessionMembers)
      .where(
        and(
          eq(sessionMembers.sessionId, sessionRow.id),
          eq(sessionMembers.userId, userId),
        ),
      )
      .limit(1);
    if (!existing) {
      await ctx.db.insert(sessionMembers).values({
        id: newId(),
        teamId: sessionRow.teamId,
        sessionId: sessionRow.id,
        userId,
        joinedAt: now,
      });
      await ctx.db.insert(sessionMembershipIntervals).values({
        id: newId(),
        teamId: sessionRow.teamId,
        sessionId: sessionRow.id,
        userId,
        joinedAt: now,
      });
    } else if (existing.leftAt) {
      await ctx.db
        .update(sessionMembers)
        .set({ joinedAt: now, leftAt: null })
        .where(eq(sessionMembers.id, existing.id));
      await ctx.db.insert(sessionMembershipIntervals).values({
        id: newId(),
        teamId: sessionRow.teamId,
        sessionId: sessionRow.id,
        userId,
        joinedAt: now,
      });
    }
    return;
  }
  throw new AppError(
    403,
    'not_group_member',
    tLocale(
      locale,
      'You are not a member of this requirement group chat',
      '你不是该需求群聊的成员，无法发送消息',
    ),
  );
}

async function loadSessionMembers(
  ctx: ServerContext,
  sessionId: string,
  teamId: string,
  lockMap?: Map<string, SessionMemberLockReason> | null,
): Promise<SessionMember[]> {
  const rows = await ctx.db
    .select({
      sm: sessionMembers,
      user: users,
      tmRole: teamMembers.role,
    })
    .from(sessionMembers)
    .innerJoin(users, eq(sessionMembers.userId, users.id))
    .innerJoin(
      teamMembers,
      and(
        eq(teamMembers.teamId, teamId),
        eq(teamMembers.userId, sessionMembers.userId),
      ),
    )
    .where(and(eq(sessionMembers.sessionId, sessionId), isNull(sessionMembers.leftAt)))
    .orderBy(asc(sessionMembers.joinedAt));

  return rows.map((r) => {
    const lockReason = lockMap ? (lockMap.get(r.sm.userId) ?? null) : undefined;
    return {
      id: r.sm.id,
      sessionId: r.sm.sessionId,
      userId: r.sm.userId,
      displayName: r.user.displayName,
      email: r.user.email,
      role: r.tmRole ?? 'member',
      ...(lockMap
        ? { locked: lockReason !== null, lockReason: lockReason ?? null }
        : {}),
      joinedAt: r.sm.joinedAt.toISOString(),
      leftAt: r.sm.leftAt ? r.sm.leftAt.toISOString() : null,
    };
  });
}

export async function loadEnrichedSession(
  ctx: ServerContext,
  sessionRow: typeof sessions.$inferSelect,
) {
  const lockInfo = await loadRequirementGroupLockInfo(ctx, sessionRow);
  const members = await loadSessionMembers(
    ctx,
    sessionRow.id,
    sessionRow.teamId,
    lockInfo?.lockMap ?? null,
  );
  let activeNodeName: string | null = null;
  if (sessionRow.activeNodeId) {
    const [nodeRow] = await ctx.db
      .select({ name: nodes.name })
      .from(nodes)
      .where(eq(nodes.id, sessionRow.activeNodeId))
      .limit(1);
    activeNodeName = nodeRow?.name ?? null;
  }
  return serializeSession(sessionRow, {
    activeNodeName,
    memberCount: members.length,
    members,
  });
}

export async function assertSessionAccess(
  ctx: ServerContext,
  sessionId: string,
  userId: string,
  teamIds: Set<string>,
  locale: Locale = DEFAULT_LOCALE,
): Promise<typeof sessions.$inferSelect> {
  const [session] = await ctx.db
    .select()
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);

  if (!session) {
    throw new AppError(
      404,
      'session_not_found',
      tServer(locale, 'sessions.not_found'),
    );
  }
  if (!teamIds.has(session.teamId)) {
    throw new AppError(
      403,
      'forbidden',
      tServer(locale, 'sessions.access_forbidden'),
    );
  }

  // Direct sessions without requirementId/taskId are private to their members (creator + any invited)
  if (session.mode === 'direct' && !session.requirementId && !session.taskId) {
    if (session.createdByUserId !== userId) {
      const memberRows = await ctx.db
        .select({ id: sessionMembers.id })
        .from(sessionMembers)
        .where(
          and(
            eq(sessionMembers.sessionId, session.id),
            eq(sessionMembers.userId, userId),
            isNull(sessionMembers.leftAt),
          ),
        )
        .limit(1);
      if (memberRows.length === 0) {
        throw new AppError(
          403,
          'forbidden',
          tServer(locale, 'sessions.direct_creator_only'),
        );
      }
    }
  }

  return session;
}

export async function registerSessionRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  const activeSseCleanups = new Set<() => Promise<void>>();
  app.addHook('preClose', async () => {
    await Promise.all(
      Array.from(activeSseCleanups, (fn) => fn().catch(() => {})),
    );
  });
  app.get<{
    Querystring: {
      teamId?: string;
      taskId?: string;
      requirementId?: string;
      requirementStageId?: string;
      mode?: string;
      sessionKind?: string;
    };
  }>(
    '/api/v1/sessions',
    async (req, reply) => {
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.query.teamId ?? null, req);

      const conditions = [eq(sessions.teamId, team.id)];
      if (req.query.taskId) {
        conditions.push(eq(sessions.taskId, req.query.taskId));
      }
      if (req.query.requirementId) {
        conditions.push(eq(sessions.requirementId, req.query.requirementId));
      }
      if (req.query.requirementStageId) {
        conditions.push(
          eq(sessions.requirementStageId, req.query.requirementStageId),
        );
      }
      if (req.query.mode === 'direct' || req.query.mode === 'group') {
        conditions.push(eq(sessions.mode, req.query.mode));
      }
      if (
        req.query.sessionKind === 'standard' ||
        req.query.sessionKind === 'requirement_group'
      ) {
        conditions.push(eq(sessions.sessionKind, req.query.sessionKind));
      }

      const isReqQuery = Boolean(
        req.query.requirementId || req.query.requirementStageId,
      );
      const allTeamSessions = await ctx.db
        .select()
        .from(sessions)
        .where(and(...conditions))
        .orderBy(
          ...(isReqQuery
            ? [asc(sessions.tabOrder), asc(sessions.createdAt)]
            : [desc(sessions.updatedAt)]),
        )
        .limit(100);

      // Filter direct sessions so users only see their own 1v1 chats, group chats, or requirement sessions
      const memberSessionRows = await ctx.db
        .select({ sessionId: sessionMembers.sessionId })
        .from(sessionMembers)
        .where(
          and(
            eq(sessionMembers.userId, auth.user.id),
            isNull(sessionMembers.leftAt),
          ),
        );
      const myMemberSessionIds = new Set(memberSessionRows.map((r) => r.sessionId));

      const visible = allTeamSessions.filter(
        (s) =>
          !(s.sessionKind === 'standard' && s.mode === 'group') &&
          (s.sessionKind === 'requirement_group' ||
            Boolean(s.requirementId) ||
            Boolean(s.taskId) ||
            s.createdByUserId === auth.user.id ||
            myMemberSessionIds.has(s.id)),
      );

      const enriched = await Promise.all(
        visible.map((s) => loadEnrichedSession(ctx, s)),
      );

      return reply.send({ sessions: enriched });
    },
  );

  app.post('/api/v1/sessions', async (req, reply) => {
    const locale = getRequestLocale(req);
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const body = CreateSessionRequestSchema.parse(req.body ?? {});
    const team = resolveTeamContext(auth, body.teamId ?? null, req);
    assertTeamRole(
      team,
      'member',
      tServer(locale, 'sessions.viewer_cannot_create'),
    );

    if (body.mode === 'group') {
      throw new AppError(
        400,
        'standalone_group_chat_removed',
        tLocale(
          locale,
          'Standalone group chat has been removed; use a requirement group chat instead',
          '独立群聊已下线，请使用「需求沟通」',
        ),
      );
    }

    const mode = 'direct' as const;
    const executionMode: SessionExecutionMode = 'node_dispatch';
    let activeNodeId: string | null = body.activeNodeId ?? null;
    let workspacePath: string | null = body.workspacePath?.trim() || null;
    // Default node directories are execution fallbacks, not a project selection.
    const workspaceExplicit = workspacePath !== null;

    if (activeNodeId) {
      const [node] = await ctx.db
        .select()
        .from(nodes)
        .where(and(eq(nodes.id, activeNodeId), eq(nodes.teamId, team.id)))
        .limit(1);
      if (!node) {
        throw new AppError(
          404,
          'node_not_found',
          tServer(locale, 'sessions.selected_node_not_found'),
        );
      }
      if (!canUserDispatchToNode(node, auth.user.id)) {
        throw new AppError(
          403,
          'personal_node_cross_user_forbidden',
          tLocale(
            locale,
            'Personal subscription nodes cannot be bound or dispatched by another user',
            '个人订阅节点禁止跨用户绑定或派发任务',
          ),
        );
      }
      if (!workspacePath && node.workspaces.length > 0) {
        workspacePath = node.workspaces[0].path;
      }
    } else {
      const onlineNode = await pickOnlineNodeForTeam(ctx.db, ctx.config, team.id, {
        actorUserId: auth.user.id,
        preferredOwnerUserId: auth.user.id,
      });
      if (onlineNode) {
        activeNodeId = onlineNode.id;
        if (!workspacePath && onlineNode.workspaces.length > 0) {
          workspacePath = onlineNode.workspaces[0].path;
        }
      }
    }

    let resolvedRequirementId = body.requirementId ?? null;
    let resolvedRequirementStageId = body.requirementStageId ?? null;
    if (resolvedRequirementStageId) {
      const [stageRow] = await ctx.db
        .select({
          id: requirementStages.id,
          requirementId: requirementStages.requirementId,
        })
        .from(requirementStages)
        .where(
          and(
            eq(requirementStages.id, resolvedRequirementStageId),
            eq(requirementStages.teamId, team.id),
          ),
        )
        .limit(1);
      if (!stageRow) {
        throw new AppError(
          404,
          'stage_not_found',
          tLocale(
            locale,
            'Requirement stage not found',
            '需求阶段不存在',
          ),
        );
      }
      if (
        resolvedRequirementId &&
        resolvedRequirementId !== stageRow.requirementId
      ) {
        throw new AppError(
          400,
          'stage_requirement_mismatch',
          tLocale(
            locale,
            'Stage does not belong to the specified requirement',
            '阶段不属于指定需求',
          ),
        );
      }
      resolvedRequirementId = stageRow.requirementId;
    }
    let requirementDepartmentId: string | null = null;
    if (resolvedRequirementId) {
      const [reqRow] = await ctx.db
        .select({ departmentId: requirements.departmentId })
        .from(requirements)
        .where(
          and(
            eq(requirements.id, resolvedRequirementId),
            eq(requirements.teamId, team.id),
          ),
        )
        .limit(1);
      if (!reqRow) {
        throw new AppError(
          404,
          'requirement_not_found',
          tLocale(locale, 'Requirement not found', '需求不存在'),
        );
      }
      requirementDepartmentId = reqRow.departmentId;
    }

    let resolvedTabOrder = body.tabOrder;
    if (resolvedTabOrder === undefined && resolvedRequirementId) {
      const existingTabs = await ctx.db
        .select({ tabOrder: sessions.tabOrder })
        .from(sessions)
        .where(
          and(
            eq(sessions.requirementId, resolvedRequirementId),
            eq(sessions.sessionKind, 'standard'),
          ),
        );
      resolvedTabOrder =
        existingTabs.length === 0
          ? 0
          : Math.max(...existingTabs.map((t) => t.tabOrder)) + 1;
    }

    const triggerMode = body.triggerMode ?? 'auto';
    const privateKnowledgeAllowed = true;
    const sessionId = newId();
    const work = { teamId: team.id, userId: auth.user.id, projectId: body.projectId };
    const departmentId = body.departmentId === undefined && requirementDepartmentId
      ? await resolveWorkDepartment(ctx.db, { ...work, departmentId: requirementDepartmentId })
      : await resolveWorkDepartmentForWrite(ctx.db, { ...work, departmentId: body.departmentId }, locale);

    const [created] = await ctx.db
      .insert(sessions)
      .values({
        id: sessionId,
        teamId: team.id,
        taskId: body.taskId ?? null,
        requirementId: resolvedRequirementId,
        requirementStageId: resolvedRequirementStageId,
        tabOrder: resolvedTabOrder ?? 0,
        projectId: body.projectId ?? null,
        departmentId,
        title:
          body.title?.trim() ||
          tServer(locale, 'sessions.default_title', {
            agent: agentName(body.activeAgentKind),
          }),
        mode,
        sessionKind: 'standard',
        pinned: false,
        triggerMode,
        executionMode,
        status: 'active',
        createdByUserId: auth.user.id,
        activeNodeId,
        activeAgentKind: body.activeAgentKind,
        modelId: body.modelId ?? null,
        reasoningEffort: body.reasoningEffort ?? null,
        workspacePath,
        workspaceExplicit,
        privateKnowledgeAllowed,
        latestMessageSeq: 0,
      })
      .returning();

    await ctx.db.insert(sessionMembers).values({
      id: newId(),
      teamId: team.id,
      sessionId,
      userId: auth.user.id,
    });
    await ctx.db.insert(sessionMembershipIntervals).values({
      id: newId(),
      teamId: team.id,
      sessionId,
      userId: auth.user.id,
    });

    const enriched = await loadEnrichedSession(ctx, created);
    return reply.code(201).send({ session: enriched });
  });

  app.get<{ Params: { id: string } }>('/api/v1/sessions/:id', async (req, reply) => {
    const locale = getRequestLocale(req);
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const teamIds = new Set(auth.teams.map((t) => t.id));
    const sessionRow = await assertSessionAccess(
      ctx,
      req.params.id,
      auth.user.id,
      teamIds,
      locale,
    );

    const [enriched, msgRows, runRows, approvalRows] = await Promise.all([
      loadEnrichedSession(ctx, sessionRow),
      ctx.db
        .select()
        .from(messages)
        .where(eq(messages.sessionId, sessionRow.id))
        .orderBy(asc(messages.seq), asc(messages.createdAt)),
      ctx.db
        .select()
        .from(runs)
        .where(eq(runs.sessionId, sessionRow.id))
        .orderBy(desc(runs.createdAt))
        .limit(20),
      ctx.db
        .select()
        .from(runApprovals)
        .where(
          and(
            eq(runApprovals.sessionId, sessionRow.id),
            eq(runApprovals.status, 'pending'),
          ),
        )
        .orderBy(asc(runApprovals.createdAt)),
    ]);

    const runIds = runRows.map((r) => r.id);
    const runEventsByRunId: Record<string, CanonicalRunEvent[]> = {};
    if (runIds.length > 0) {
      const eventRows = await ctx.db
        .select()
        .from(runEvents)
        .where(inArray(runEvents.runId, runIds))
        .orderBy(asc(runEvents.seq));
      for (const ev of eventRows) {
        if (!runEventsByRunId[ev.runId]) {
          runEventsByRunId[ev.runId] = [];
        }
        runEventsByRunId[ev.runId].push(ev.payload as CanonicalRunEvent);
      }
    }

    return reply.send({
      session: enriched,
      messages: msgRows.map(serializeMessage),
      runs: runRows.map(serializeRun),
      pendingApprovals: approvalRows.map(serializeApproval),
      runEventsByRunId,
    });
  });

  app.patch<{ Params: { id: string } }>('/api/v1/sessions/:id', async (req, reply) => {
    const locale = getRequestLocale(req);
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const teamIds = new Set(auth.teams.map((t) => t.id));
    const sessionRow = await assertSessionAccess(
      ctx,
      req.params.id,
      auth.user.id,
      teamIds,
      locale,
    );
    const team = resolveTeamContext(auth, sessionRow.teamId, req);
    assertTeamRole(
      team,
      'member',
      tServer(locale, 'sessions.viewer_cannot_update'),
    );

    const body = UpdateSessionRequestSchema.parse(req.body);
    if (body.departmentId != null) {
      await resolveWorkDepartmentForWrite(ctx.db, {
        teamId: team.id, userId: auth.user.id, departmentId: body.departmentId,
      }, locale);
    }
    if (body.projectId != null) {
      const [projRow] = await ctx.db
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.id, body.projectId), eq(projects.teamId, team.id)))
        .limit(1);
      if (!projRow) {
        throw new AppError(
          404,
          'project_not_found',
          tLocale(
            locale,
            'Project not found in current team',
            '项目不存在或不属于当前团队',
          ),
        );
      }
    }
    if (body.requirementId != null) {
      const [reqRow] = await ctx.db
        .select({ id: requirements.id })
        .from(requirements)
        .where(
          and(
            eq(requirements.id, body.requirementId),
            eq(requirements.teamId, team.id),
          ),
        )
        .limit(1);
      if (!reqRow) {
        throw new AppError(
          404,
          'requirement_not_found',
          tLocale(
            locale,
            'Requirement not found in current team',
            '需求不存在或不属于当前团队',
          ),
        );
      }
    }
    if (body.requirementStageId != null) {
      const effectiveRequirementId =
        body.requirementId !== undefined
          ? body.requirementId
          : sessionRow.requirementId;
      const [stageRow] = await ctx.db
        .select({
          id: requirementStages.id,
          requirementId: requirementStages.requirementId,
        })
        .from(requirementStages)
        .where(
          and(
            eq(requirementStages.id, body.requirementStageId),
            eq(requirementStages.teamId, team.id),
          ),
        )
        .limit(1);
      if (
        !stageRow ||
        (effectiveRequirementId &&
          stageRow.requirementId !== effectiveRequirementId)
      ) {
        throw new AppError(
          404,
          'stage_not_found',
          tLocale(
            locale,
            'Requirement stage not found in current team',
            '需求阶段不存在或不属于当前团队',
          ),
        );
      }
    }
    if (sessionRow.sessionKind === 'requirement_group') {
      if (
        body.status === 'archived' ||
        (body.requirementId !== undefined &&
          body.requirementId !== sessionRow.requirementId)
      ) {
        throw new AppError(
          409,
          'requirement_group_protected',
          tLocale(
            locale,
            'Requirement group chat cannot be archived or detached from its requirement',
            '「需求沟通」是固定标签，不可归档或解除需求关联',
          ),
        );
      }
    }

    const [updated] = await ctx.db
      .update(sessions)
      .set({
        ...(body.title !== undefined ? { title: body.title.trim() } : {}),
        ...(body.triggerMode !== undefined ? { triggerMode: body.triggerMode } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.requirementId !== undefined
          ? { requirementId: body.requirementId }
          : {}),
        ...(body.requirementStageId !== undefined
          ? { requirementStageId: body.requirementStageId }
          : {}),
        ...(body.tabOrder !== undefined ? { tabOrder: body.tabOrder } : {}),
        ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
        ...(body.departmentId !== undefined
          ? { departmentId: body.departmentId }
          : {}),
        ...(body.modelId !== undefined ? { modelId: body.modelId } : {}),
        ...(body.reasoningEffort !== undefined
          ? { reasoningEffort: body.reasoningEffort }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(sessions.id, sessionRow.id))
      .returning();

    const enriched = await loadEnrichedSession(ctx, updated);
    await ctx.pubsub.publish(updated.id, {
      kind: 'session_updated',
      session: enriched,
    });

    return reply.send({ session: enriched });
  });

  app.get<{ Params: { id: string } }>(
    '/api/v1/sessions/:id/messages',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const teamIds = new Set(auth.teams.map((t) => t.id));
      const sessionRow = await assertSessionAccess(
        ctx,
        req.params.id,
        auth.user.id,
        teamIds,
        locale,
      );
      const query = SessionMessagesQuerySchema.parse(req.query ?? {});

      const conditions = [eq(messages.sessionId, sessionRow.id)];
      if (query.afterSeq !== undefined) {
        conditions.push(gt(messages.seq, query.afterSeq));
      }

      const rows = await ctx.db
        .select()
        .from(messages)
        .where(and(...conditions))
        .orderBy(asc(messages.seq), asc(messages.createdAt))
        .limit(query.limit + 1);

      const hasMore = rows.length > query.limit;
      const sliced = rows.slice(0, query.limit);

      return reply.send({
        messages: sliced.map(serializeMessage),
        latestMessageSeq: sessionRow.latestMessageSeq,
        hasMore,
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/sessions/:id/messages',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const teamIds = new Set(auth.teams.map((t) => t.id));
      const sessionRow = await assertSessionAccess(
        ctx,
        req.params.id,
        auth.user.id,
        teamIds,
        locale,
      );
      const team = resolveTeamContext(auth, sessionRow.teamId, req);
      assertTeamRole(
        team,
        'member',
        tServer(locale, 'sessions.viewer_cannot_send_message'),
      );
      await assertActiveRequirementGroupPoster(
        ctx,
        sessionRow,
        auth.user.id,
        locale,
      );

      const body = PostMessageRequestSchema.parse(req.body);
      const mentionResult = extractGroupMentions(body.content);
      const resolvedMentions = await resolveValidatedMentions(ctx, {
        teamId: sessionRow.teamId,
        sessionId: sessionRow.id,
        restrictToSessionMembers:
          sessionRow.mode === 'group' ||
          sessionRow.sessionKind === 'requirement_group',
        requestedUserIds: body.mentionedUserIds,
        requestedTargets: body.mentionTargets,
        rawTextMentions: mentionResult.rawMentions,
        botMentioned: mentionResult.botMentioned,
        locale,
      });
      const botMentioned =
        mentionResult.botMentioned ||
        resolvedMentions.mentionTargets.some((t) => t.kind === 'bot');

      // Distributed local group chat: persist message + offline mention notifications in ONE tx,
      // then flush SSE/WS/notifications strictly post-commit (zero remote node dispatch).
      if (
        sessionRow.mode === 'group' ||
        sessionRow.executionMode === 'distributed_local'
      ) {
        const { result: groupPost } = await runWorkflow(ctx, async (tx, fx) => {
          let replyTo;
          if (body.replyToMessageId) {
            const [original] = await tx
              .select()
              .from(messages)
              .where(and(
                eq(messages.sessionId, sessionRow.id),
                eq(messages.id, body.replyToMessageId),
              ))
              .limit(1);
            if (!original) {
              throw new AppError(
                404,
                'reply_target_not_found',
                tLocale(locale, 'Original message not found in this group', '在当前群聊中找不到被回复的消息'),
              );
            }
            replyTo = groupReplyReference(original);
          }

          const { message: createdMsg, latestMessageSeq } =
            await insertSessionMessageWithSeqTx(tx, {
              sessionId: sessionRow.id,
              authorType: 'human',
              authorUserId: auth.user.id,
              authorDisplayName: auth.user.displayName,
              authorRole: team.role,
              messageKind: 'chat',
              content: body.content,
              mentions: resolvedMentions.mentions,
              mentionedUserIds: resolvedMentions.mentionedUserIds,
              mentionTargets: resolvedMentions.mentionTargets,
              metadata: {
                ...(botMentioned ? { botMentioned: true } : {}),
                ...(replyTo ? { replyTo } : {}),
              },
            });

          const serializedMsg = serializeMessage(createdMsg);
          fx.publishSessionEvent(sessionRow.id, {
            kind: 'message_created',
            message: serializedMsg,
          });

          if (
            sessionRow.sessionKind === 'requirement_group' &&
            sessionRow.requirementId
          ) {
            const [[reqRow], memberUserIds] = await Promise.all([
              tx
                .select({
                  id: requirements.id,
                  code: requirements.code,
                  title: requirements.title,
                })
                .from(requirements)
                .where(eq(requirements.id, sessionRow.requirementId))
                .limit(1),
              loadActiveSessionMemberIds(tx, sessionRow.id),
            ]);

            // Plain human chat skips self-mention triage when author mentions themselves
            const triageMentionedUserIds = resolvedMentions.mentionedUserIds.filter(
              (uid) => uid !== auth.user.id,
            );
            fx.publishGroupMessageWs({
              teamId: sessionRow.teamId,
              requirementId: sessionRow.requirementId,
              requirementCode: reqRow?.code ?? null,
              groupSessionId: sessionRow.id,
              message: serializedMsg,
              memberUserIds,
              mentionedUserIds: triageMentionedUserIds,
              isUpdate: false,
            });

            if (triageMentionedUserIds.length > 0 && reqRow) {
              const excerpt = body.content.replace(/\s+/g, ' ').trim().slice(0, 220);
              for (const targetUserId of triageMentionedUserIds) {
                await fx.notify({
                  teamId: sessionRow.teamId,
                  recipientUserId: targetUserId,
                  actorUserId: auth.user.id,
                  actorDisplayName: auth.user.displayName,
                  requirementId: reqRow.id,
                  requirementCode: reqRow.code,
                  requirementTitle: reqRow.title,
                  stageId: null,
                  stageName: null,
                  kind: 'group_mention',
                  actionStatus: 'none',
                  title: tLocale(
                    locale,
                    `[${reqRow.code}] ${auth.user.displayName} mentioned you in group chat`,
                    `[${reqRow.code}] ${auth.user.displayName} 在需求沟通中 @ 了你`,
                  ),
                  body: excerpt,
                  payload: {
                    groupSessionId: sessionRow.id,
                    groupMessageId: serializedMsg.id,
                    groupMessageSeq: latestMessageSeq,
                    excerpt,
                  },
                });
              }
            }
          }

          return { serializedMsg, latestMessageSeq };
        });

        return reply.code(201).send({
          message: groupPost.serializedMsg,
          latestMessageSeq: groupPost.latestMessageSeq,
          executionMode: 'distributed_local' as const,
          triggered: false,
          botMentioned,
          run: null,
          jobId: null,
        });
      }

      // Decide whether to trigger Agent execution in node_dispatch mode
      const shouldTriggerAgent =
        sessionRow.mode === 'direct' ||
        sessionRow.triggerMode === 'auto' ||
        mentionResult.agentMentioned;

      let activeNode: typeof nodes.$inferSelect | null = null;
      if (shouldTriggerAgent && sessionRow.activeNodeId) {
        const [foundNode] = await ctx.db
          .select()
          .from(nodes)
          .where(eq(nodes.id, sessionRow.activeNodeId))
          .limit(1);
        activeNode = foundNode ?? null;

        // Hard compliance check BEFORE inserting message or enqueueing job!
        if (activeNode && !canUserDispatchToNode(activeNode, auth.user.id)) {
          throw new AppError(
            403,
            'personal_node_cross_user_forbidden',
            tLocale(
              locale,
              'Personal subscription nodes cannot execute jobs triggered by another user',
              '个人订阅节点禁止跨用户派发任务',
            ),
          );
        }
      }

      const now = new Date();
      const { message: createdMsg, latestMessageSeq } =
        await insertSessionMessageWithSeq(ctx, {
          sessionId: sessionRow.id,
          authorType: 'human',
          authorUserId: auth.user.id,
          authorDisplayName: auth.user.displayName,
          authorRole: team.role,
          messageKind: 'chat',
          content: body.content,
          mentions: resolvedMentions.mentions,
          mentionedUserIds: resolvedMentions.mentionedUserIds,
          mentionTargets: resolvedMentions.mentionTargets,
          metadata: {},
        });

      const serializedMsg = serializeMessage(createdMsg);
      await ctx.pubsub.publish(sessionRow.id, {
        kind: 'message_created',
        message: serializedMsg,
      });

      if (!shouldTriggerAgent) {
        return reply.code(201).send({
          message: serializedMsg,
          latestMessageSeq,
          executionMode: sessionRow.executionMode,
          triggered: false,
          run: null,
          jobId: null,
        });
      }

      if (!sessionRow.activeNodeId) {
        return reply.code(201).send({
          message: serializedMsg,
          latestMessageSeq,
          executionMode: sessionRow.executionMode,
          triggered: false,
          run: null,
          jobId: null,
          warning: tServer(locale, 'sessions.no_node_bound_warning'),
        });
      }

      if (!activeNode) {
        return reply.code(201).send({
          message: serializedMsg,
          latestMessageSeq,
          executionMode: sessionRow.executionMode,
          triggered: false,
          run: null,
          jobId: null,
          warning: tServer(locale, 'sessions.bound_node_missing_warning'),
        });
      }

      const targetAgentKind =
        body.agentKind ??
        mentionResult.targetAgentKind ??
        sessionRow.activeAgentKind;

      const prompt = body.content;

      const { mandatorySkills, stageName } = await getMandatorySkillsForSession(
        ctx.db,
        sessionRow.teamId,
        targetAgentKind,
        sessionRow.requirementStageId,
      );

      const workspacePath =
        sessionRow.workspacePath ||
        activeNode.workspaces[0]?.path ||
        '/tmp';

      const privateKnowledgeAllowed =
        sessionRow.privateKnowledgeAllowed && activeNode.kind === 'personal';
      const mcpAuthToken = createScopedMcpToken(ctx.config.cookieSecret, {
        teamId: sessionRow.teamId,
        userId: auth.user.id,
        nodeId: activeNode.id,
        nodeKind: activeNode.kind,
        sessionId: sessionRow.id,
        privateKnowledgeAllowed,
      });

      const runId = newId();
      const jobId = newId();

      const [createdRun] = await ctx.db
        .insert(runs)
        .values({
          id: runId,
          sessionId: sessionRow.id,
          teamId: sessionRow.teamId,
          nodeId: activeNode.id,
          agentKind: targetAgentKind,
          triggeredByUserId: auth.user.id,
          status: 'queued',
          externalSessionRef: sessionRow.externalSessionRef,
        })
        .returning();

      const payload: AgentTurnJobPayload = {
        runId,
        sessionId: sessionRow.id,
        teamId: sessionRow.teamId,
        taskId: sessionRow.taskId ?? null,
        requirementId: sessionRow.requirementId ?? null,
        requirementStageId: sessionRow.requirementStageId ?? null,
        projectId: sessionRow.projectId ?? null,
        departmentId: sessionRow.departmentId ?? null,
        requestedByUserId: auth.user.id,
        agentKind: targetAgentKind,
        workspacePath,
        workspaceExplicit: sessionRow.workspaceExplicit,
        externalSessionRef: sessionRow.externalSessionRef ?? null,
        sessionMode: sessionRow.mode,
        prompt,
        mandatorySkills,
        stageName,
        mcpGatewayUrl: `${ctx.resolvePublicBaseUrl(req)}/mcp`,
        mcpAuthToken,
        privateKnowledgeAllowed,
      };

      await ctx.db.insert(nodeDispatchJobs).values({
        id: jobId,
        teamId: sessionRow.teamId,
        nodeId: activeNode.id,
        sessionId: sessionRow.id,
        runId,
        type: 'agent_turn',
        status: 'queued',
        payload: payload as unknown as Record<string, unknown>,
      });

      // Keep activeAgentKind synced if explicitly switched by mention/override
      if (targetAgentKind !== sessionRow.activeAgentKind) {
        await ctx.db
          .update(sessions)
          .set({ activeAgentKind: targetAgentKind, updatedAt: now })
          .where(eq(sessions.id, sessionRow.id));
      }

      const serializedRun = serializeRun(createdRun);
      await ctx.pubsub.publish(sessionRow.id, {
        kind: 'run_status',
        run: serializedRun,
      });

      return reply.code(201).send({
        message: serializedMsg,
        latestMessageSeq,
        executionMode: sessionRow.executionMode,
        triggered: true,
        run: serializedRun,
        jobId,
      });
    },
  );

  // Distributed Group Chat: member posts compact reply produced by their OWN local CLI agent
  // Accepts either User auth (Cookie/Bearer tbs_) OR Personal Node Bearer token (tbn_)
  app.post<{ Params: { id: string } }>(
    '/api/v1/sessions/:id/agent-replies',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const body = PostAgentReplyExtendedSchema.parse(req.body);
      const bearer = extractBearerToken(req);

      let actorUserId: string;
      let actorDisplayName: string;
      let sessionRow: typeof sessions.$inferSelect;
      let effectiveSourceNodeId: string | null =
        body.sourceNodeId ?? body.nodeId ?? null;

      if (bearer && bearer.startsWith('tbn_')) {
        const { node } = await requireNodeAuth(req, ctx.db);
        if (node.kind !== 'personal') {
          throw new AppError(
            403,
            'personal_node_cross_user_forbidden',
            tLocale(
              locale,
              'Distributed local agent replies must be posted from a personal node owned by the invoking user',
              '分布式本地群聊回复仅允许通过成员本人的个人节点提交',
            ),
          );
        }

        const [ownerRow] = await ctx.db
          .select({
            user: users,
            role: teamMembers.role,
          })
          .from(users)
          .innerJoin(
            teamMembers,
            and(
              eq(teamMembers.userId, users.id),
              eq(teamMembers.teamId, node.teamId),
            ),
          )
          .where(eq(users.id, node.ownerUserId))
          .limit(1);

        if (!ownerRow) {
          throw new AppError(
            403,
            'forbidden',
            tServer(locale, 'auth.team_forbidden'),
          );
        }
        if (!hasMinimumRole(ownerRow.role, 'member')) {
          throw new AppError(
            403,
            'forbidden',
            tServer(locale, 'sessions.viewer_cannot_send_message'),
          );
        }

        sessionRow = await assertSessionAccess(
          ctx,
          req.params.id,
          ownerRow.user.id,
          new Set([node.teamId]),
          locale,
        );
        actorUserId = ownerRow.user.id;
        actorDisplayName = ownerRow.user.displayName;

        // If caller explicitly passed a different sourceNodeId, validate it belongs to same owner & is personal
        if (effectiveSourceNodeId && effectiveSourceNodeId !== node.id) {
          const [sourceNode] = await ctx.db
            .select()
            .from(nodes)
            .where(
              and(
                eq(nodes.id, effectiveSourceNodeId),
                eq(nodes.teamId, sessionRow.teamId),
              ),
            )
            .limit(1);
          if (!sourceNode) {
            throw new AppError(
              404,
              'node_not_found',
              tServer(locale, 'sessions.selected_node_not_found'),
            );
          }
          if (
            sourceNode.kind !== 'personal' ||
            sourceNode.ownerUserId !== actorUserId
          ) {
            throw new AppError(
              403,
              'personal_node_cross_user_forbidden',
              tLocale(
                locale,
                'Cannot attribute an agent reply to another user personal node or non-personal node',
                '不能将 Agent 回复归属到他人的个人订阅节点或非个人节点',
              ),
            );
          }
        } else {
          effectiveSourceNodeId = node.id;
        }
      } else {
        const auth = await requireUserAuth(req, ctx.db, ctx.config);
        const teamIds = new Set(auth.teams.map((t) => t.id));
        sessionRow = await assertSessionAccess(
          ctx,
          req.params.id,
          auth.user.id,
          teamIds,
          locale,
        );
        const team = resolveTeamContext(auth, sessionRow.teamId, req);
        assertTeamRole(
          team,
          'member',
          tServer(locale, 'sessions.viewer_cannot_send_message'),
        );
        actorUserId = auth.user.id;
        actorDisplayName = auth.user.displayName;

        if (effectiveSourceNodeId) {
          const [sourceNode] = await ctx.db
            .select()
            .from(nodes)
            .where(
              and(
                eq(nodes.id, effectiveSourceNodeId),
                eq(nodes.teamId, sessionRow.teamId),
              ),
            )
            .limit(1);
          if (!sourceNode) {
            throw new AppError(
              404,
              'node_not_found',
              tServer(locale, 'sessions.selected_node_not_found'),
            );
          }
          if (!canUserDispatchToNode(sourceNode, actorUserId)) {
            throw new AppError(
              403,
              'personal_node_cross_user_forbidden',
              tLocale(
                locale,
                'Cannot attribute an agent reply to another user personal node',
                '不能将 Agent 回复归属到他人的个人订阅节点',
              ),
            );
          }
        }
      }

      await assertActiveRequirementGroupPoster(
        ctx,
        sessionRow,
        actorUserId,
        locale,
      );

      const findings = scanForSecrets(
        `${body.content}\n${body.compactSummary ?? ''}`,
      );
      if (findings.length > 0) {
        return reply.code(422).send({
          error: 'secret_scan_failed',
          message: tLocale(
            locale,
            'Suspected secret or credential detected in agent reply; blocked',
            'Agent 回复内容中检测到疑似密钥或敏感凭证，已拦截发布',
          ),
          findings,
        });
      }

      const resolvedMentions = await resolveValidatedMentions(ctx, {
        teamId: sessionRow.teamId,
        sessionId: sessionRow.id,
        restrictToSessionMembers:
          sessionRow.mode === 'group' ||
          sessionRow.sessionKind === 'requirement_group',
        requestedUserIds: body.mentionedUserIds,
        requestedTargets: body.mentionTargets,
        rawTextMentions: [],
        botMentioned: false,
        locale,
      });

      const resolvedMessageKind: MessageKind =
        body.messageKind ?? (body.botAction ? 'bot_reply' : 'chat');
      const resolvedAuthorDisplayName =
        body.authorDisplayName?.trim() ||
        (resolvedMessageKind === 'bot_reply'
          ? (body.botAction?.botName ||
            getRequirementBotProfile(locale).displayName)
          : body.agentKind === 'codex'
            ? 'Codex'
            : 'Antigravity');

      const { message: createdMsg, latestMessageSeq } =
        await insertSessionMessageWithSeq(ctx, {
          sessionId: sessionRow.id,
          authorType: 'agent',
          authorUserId: actorUserId,
          authorDisplayName: resolvedAuthorDisplayName,
          agentKind: body.agentKind,
          invokedByUserId: actorUserId,
          invokedByDisplayName: actorDisplayName,
          sourceNodeId: effectiveSourceNodeId,
          compactSummary: body.compactSummary?.trim() || null,
          messageKind: resolvedMessageKind,
          content: body.content,
          mentions: resolvedMentions.mentions,
          mentionedUserIds: resolvedMentions.mentionedUserIds,
          mentionTargets: resolvedMentions.mentionTargets,
          botAction: body.botAction ?? null,
          metadata: {
            ...(body.metadata ?? {}),
            ...(body.modelId ? { modelId: body.modelId } : {}),
            ...(body.externalThreadId
              ? { externalThreadId: body.externalThreadId }
              : {}),
            ...(body.replyToSeq !== undefined
              ? { replyToSeq: body.replyToSeq }
              : {}),
            ...(body.replyToMessageId
              ? { replyToMessageId: body.replyToMessageId }
              : {}),
            ...(body.lastSyncedMessageSeq !== undefined
              ? { lastSyncedMessageSeq: body.lastSyncedMessageSeq }
              : {}),
            ...(body.toolCallCount !== undefined
              ? { toolCallCount: body.toolCallCount }
              : {}),
            ...(body.relatedPaths ? { relatedPaths: body.relatedPaths } : {}),
            distributedLocal: true,
          },
        });

      const serializedMsg = serializeMessage(createdMsg);
      await ctx.pubsub.publish(sessionRow.id, {
        kind: 'message_created',
        message: serializedMsg,
      });

      // Requirement group chat: broadcast WS update to members (bot replies NEVER auto-trigger triage/bot loops)
      if (
        sessionRow.sessionKind === 'requirement_group' &&
        sessionRow.requirementId
      ) {
        const [[reqRow], memberUserIds] = await Promise.all([
          ctx.db
            .select({ code: requirements.code })
            .from(requirements)
            .where(eq(requirements.id, sessionRow.requirementId))
            .limit(1),
          loadActiveSessionMemberIds(ctx.db, sessionRow.id),
        ]);
        for (const recipientUserId of memberUserIds) {
          await ctx.pubsub.publishUserNotification(recipientUserId, {
            type: 'requirement_group_message',
            teamId: sessionRow.teamId,
            requirementId: sessionRow.requirementId,
            requirementCode: reqRow?.code ?? null,
            groupSessionId: sessionRow.id,
            message: serializedMsg,
            mentionedMe: false,
            isUpdate: false,
          });
        }
      }

      return reply.code(201).send({
        message: serializedMsg,
        latestMessageSeq,
      });
    },
  );

  // Upgrade 1v1 to optional Group Chat / Add members
  app.post<{ Params: { id: string } }>(
    '/api/v1/sessions/:id/members',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const teamIds = new Set(auth.teams.map((t) => t.id));
      const sessionRow = await assertSessionAccess(
        ctx,
        req.params.id,
        auth.user.id,
        teamIds,
        locale,
      );
      const team = resolveTeamContext(auth, sessionRow.teamId, req);
      assertTeamRole(
        team,
        'member',
        tServer(locale, 'sessions.viewer_cannot_invite'),
      );

      if (sessionRow.sessionKind !== 'requirement_group') {
        throw new AppError(
          400,
          'standalone_group_chat_removed',
          tLocale(
            locale,
            'Only requirement group chats support member invitations; standalone group chat has been removed',
            '仅「需求沟通」支持邀请成员，独立群聊已下线',
          ),
        );
      }

      const lockInfo = await loadRequirementGroupLockInfo(ctx, sessionRow);
      if (!hasMinimumRole(team.role, 'admin')) {
        const callerIsActiveMember = await isActiveSessionMember(
          ctx,
          sessionRow.id,
          auth.user.id,
        );
        const callerIsMandatory = Boolean(lockInfo?.lockMap.has(auth.user.id));
        if (!callerIsActiveMember && !callerIsMandatory) {
          throw new AppError(
            403,
            'forbidden',
            tLocale(
              locale,
              'Only group members, requirement participants, or team admins can invite members',
              '仅群聊成员、需求参与者或团队管理员可以邀请成员',
            ),
          );
        }
      }

      const body = AddSessionMembersRequestSchema.parse(req.body);
      const uniqueUserIds = Array.from(new Set(body.userIds));

      // Verify all invited users belong to the same team
      const validMembers = await ctx.db
        .select({
          userId: teamMembers.userId,
          displayName: users.displayName,
        })
        .from(teamMembers)
        .innerJoin(users, eq(teamMembers.userId, users.id))
        .where(
          and(
            eq(teamMembers.teamId, sessionRow.teamId),
            eq(teamMembers.status, 'active'),
            inArray(teamMembers.userId, uniqueUserIds),
          ),
        );

      if (validMembers.length !== uniqueUserIds.length) {
        throw new AppError(
          400,
          'invalid_members',
          tServer(locale, 'sessions.invalid_members'),
        );
      }

      const now = new Date();
      const addedNames: string[] = [];
      const actuallyAddedUserIds: string[] = [];

      for (const m of validMembers) {
        const existing = await ctx.db
          .select()
          .from(sessionMembers)
          .where(
            and(
              eq(sessionMembers.sessionId, sessionRow.id),
              eq(sessionMembers.userId, m.userId),
            ),
          )
          .limit(1);

        if (existing.length === 0) {
          await ctx.db.insert(sessionMembers).values({
            id: newId(),
            teamId: sessionRow.teamId,
            sessionId: sessionRow.id,
            userId: m.userId,
            joinedAt: now,
          });
          await ctx.db.insert(sessionMembershipIntervals).values({
            id: newId(),
            teamId: sessionRow.teamId,
            sessionId: sessionRow.id,
            userId: m.userId,
            joinedAt: now,
          });
          addedNames.push(m.displayName);
          actuallyAddedUserIds.push(m.userId);
        } else if (existing[0].leftAt) {
          await ctx.db
            .update(sessionMembers)
            .set({ joinedAt: now, leftAt: null })
            .where(eq(sessionMembers.id, existing[0].id));
          await ctx.db.insert(sessionMembershipIntervals).values({
            id: newId(),
            teamId: sessionRow.teamId,
            sessionId: sessionRow.id,
            userId: m.userId,
            joinedAt: now,
          });
          addedNames.push(m.displayName);
          actuallyAddedUserIds.push(m.userId);
        }
      }

      const nextTriggerMode = body.triggerMode ?? sessionRow.triggerMode;

      // Requirement group chats ALWAYS run in pure distributed_local mode with zero bound server dispatch node.
      const [updatedSession] = await ctx.db
        .update(sessions)
        .set({
          mode: 'group',
          triggerMode: nextTriggerMode,
          executionMode: 'distributed_local',
          activeNodeId: null,
          privateKnowledgeAllowed: false,
          updatedAt: now,
        })
        .where(eq(sessions.id, sessionRow.id))
        .returning();

      let serializedSysMsg: ReturnType<typeof serializeMessage> | null = null;
      if (actuallyAddedUserIds.length > 0) {
        const nameSeparator = locale === 'zh-CN' ? '、' : ', ';
        const invitees =
          addedNames.join(nameSeparator) ||
          tServer(locale, 'sessions.teammates_fallback');
        const sysContent = tServer(locale, 'sessions.members_joined_notice', {
          inviter: auth.user.displayName,
          invitees,
        });
        const { message: sysMsg } = await insertSessionMessageWithSeq(ctx, {
          sessionId: sessionRow.id,
          authorType: 'system',
          authorUserId: auth.user.id,
          authorDisplayName: tServer(locale, 'system.tboat_system'),
          messageKind: 'system',
          content: sysContent,
          compactSummary: sysContent,
          mentions: [],
          mentionedUserIds: [],
          mentionTargets: [],
          metadata: {
            systemType: 'members_added',
            addedUserIds: actuallyAddedUserIds,
          },
        });
        serializedSysMsg = serializeMessage(sysMsg);
      }

      const [latestSessionRow] = await ctx.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, sessionRow.id))
        .limit(1);
      const enriched = await loadEnrichedSession(
        ctx,
        latestSessionRow ?? updatedSession,
      );

      if (serializedSysMsg) {
        await ctx.pubsub.publish(sessionRow.id, {
          kind: 'message_created',
          message: serializedSysMsg,
        });
      }

      await ctx.pubsub.publish(sessionRow.id, {
        kind: 'session_updated',
        session: enriched,
      });

      if (actuallyAddedUserIds.length > 0 && sessionRow.requirementId) {
        const activeMemberIds = await loadActiveSessionMemberIds(
          ctx.db,
          sessionRow.id,
        );
        const wsRecipients = Array.from(
          new Set([...activeMemberIds, ...actuallyAddedUserIds]),
        );
        if (serializedSysMsg) {
          for (const recipientUserId of activeMemberIds) {
            await ctx.pubsub.publishUserNotification(recipientUserId, {
              type: 'requirement_group_message',
              teamId: sessionRow.teamId,
              requirementId: sessionRow.requirementId,
              requirementCode: lockInfo?.reqRow.code ?? null,
              groupSessionId: sessionRow.id,
              message: serializedSysMsg,
              mentionedMe: false,
              isUpdate: false,
            });
          }
        }
        for (const recipientUserId of wsRecipients) {
          await ctx.pubsub.publishUserNotification(recipientUserId, {
            type: 'requirement_group_members_updated',
            teamId: sessionRow.teamId,
            requirementId: sessionRow.requirementId,
            groupSessionId: sessionRow.id,
            members: enriched.members ?? [],
            addedUserIds: actuallyAddedUserIds,
            removedUserIds: [],
            actorUserId: auth.user.id,
          });
        }
      }

      await writeAuditLog(ctx.db, {
        teamId: sessionRow.teamId,
        actorUserId: auth.user.id,
        action: 'session.members_added',
        resourceType: 'session',
        resourceId: sessionRow.id,
        metadata: {
          addedUserIds: actuallyAddedUserIds,
          privateKnowledgeAllowed: false,
        },
      });

      return reply.send({
        session: enriched,
        members: enriched.members ?? [],
      });
    },
  );

  app.delete<{ Params: { id: string; userId: string } }>(
    '/api/v1/sessions/:id/members/:userId',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const teamIds = new Set(auth.teams.map((t) => t.id));
      const sessionRow = await assertSessionAccess(
        ctx,
        req.params.id,
        auth.user.id,
        teamIds,
        locale,
      );
      const team = resolveTeamContext(auth, sessionRow.teamId, req);
      const targetUserId = req.params.userId;
      const isSelfLeave = targetUserId === auth.user.id;
      if (!isSelfLeave) {
        assertTeamRole(
          team,
          'member',
          tLocale(
            locale,
            'Viewers do not have permission to remove session members',
            '查看者无权移除会话成员',
          ),
          locale,
        );
      }

      const lockInfo = await loadRequirementGroupLockInfo(ctx, sessionRow);

      if (
        sessionRow.sessionKind === 'requirement_group' &&
        sessionRow.requirementId
      ) {
        if (lockInfo?.lockMap.has(targetUserId)) {
          throw new AppError(
            409,
            'requirement_member_locked',
            tLocale(
              locale,
              'Requirement creator, owner, and stage assignees cannot leave or be removed from the requirement group chat',
              '需求创建人、负责人及阶段负责人不可退出或被移出「需求沟通」',
            ),
          );
        }

        if (!isSelfLeave && !hasMinimumRole(team.role, 'admin')) {
          const callerIsActiveMember = await isActiveSessionMember(
            ctx,
            sessionRow.id,
            auth.user.id,
          );
          const callerIsMandatory = Boolean(lockInfo?.lockMap.has(auth.user.id));
          if (!callerIsActiveMember && !callerIsMandatory) {
            throw new AppError(
              403,
              'forbidden',
              tLocale(
                locale,
                'Only group members, requirement participants, or team admins can remove members',
                '仅群聊成员、需求参与者或团队管理员可以移出成员',
              ),
            );
          }
        }
      }

      const [activeTarget] = await ctx.db
        .select({
          id: sessionMembers.id,
          userId: sessionMembers.userId,
          displayName: users.displayName,
        })
        .from(sessionMembers)
        .innerJoin(users, eq(sessionMembers.userId, users.id))
        .where(
          and(
            eq(sessionMembers.sessionId, sessionRow.id),
            eq(sessionMembers.userId, targetUserId),
            isNull(sessionMembers.leftAt),
          ),
        )
        .limit(1);

      if (!activeTarget) {
        const enriched = await loadEnrichedSession(ctx, sessionRow);
        return reply.send({
          session: enriched,
          members: enriched.members ?? [],
        });
      }

      const now = new Date();
      await ctx.db
        .update(sessionMembers)
        .set({ leftAt: now })
        .where(
          and(
            eq(sessionMembers.sessionId, sessionRow.id),
            eq(sessionMembers.userId, targetUserId),
            isNull(sessionMembers.leftAt),
          ),
        );

      await ctx.db
        .update(sessionMembershipIntervals)
        .set({ leftAt: now })
        .where(
          and(
            eq(sessionMembershipIntervals.sessionId, sessionRow.id),
            eq(sessionMembershipIntervals.userId, targetUserId),
            isNull(sessionMembershipIntervals.leftAt),
          ),
        );

      const sysContent = isSelfLeave
        ? tLocale(
            locale,
            `${activeTarget.displayName} left the group chat`,
            `${activeTarget.displayName} 已退出需求沟通`,
          )
        : tLocale(
            locale,
            `${auth.user.displayName} removed ${activeTarget.displayName} from the group chat`,
            `${auth.user.displayName} 将 ${activeTarget.displayName} 移出了需求沟通`,
          );

      const { message: sysMsg } = await insertSessionMessageWithSeq(ctx, {
        sessionId: sessionRow.id,
        authorType: 'system',
        authorUserId: auth.user.id,
        authorDisplayName: tServer(locale, 'system.tboat_system'),
        messageKind: 'system',
        content: sysContent,
        compactSummary: sysContent,
        mentions: [],
        mentionedUserIds: [],
        mentionTargets: [],
        metadata: {
          systemType: isSelfLeave ? 'member_left' : 'member_removed',
          removedUserId: targetUserId,
          actorUserId: auth.user.id,
        },
      });
      const serializedSysMsg = serializeMessage(sysMsg);

      const [latestSessionRow] = await ctx.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, sessionRow.id))
        .limit(1);
      const enriched = await loadEnrichedSession(
        ctx,
        latestSessionRow ?? sessionRow,
      );

      await ctx.pubsub.publish(sessionRow.id, {
        kind: 'message_created',
        message: serializedSysMsg,
      });
      await ctx.pubsub.publish(sessionRow.id, {
        kind: 'session_updated',
        session: enriched,
      });

      if (
        sessionRow.sessionKind === 'requirement_group' &&
        sessionRow.requirementId
      ) {
        const remainingActiveIds = await loadActiveSessionMemberIds(
          ctx.db,
          sessionRow.id,
        );
        for (const recipientUserId of remainingActiveIds) {
          await ctx.pubsub.publishUserNotification(recipientUserId, {
            type: 'requirement_group_message',
            teamId: sessionRow.teamId,
            requirementId: sessionRow.requirementId,
            requirementCode: lockInfo?.reqRow.code ?? null,
            groupSessionId: sessionRow.id,
            message: serializedSysMsg,
            mentionedMe: false,
            isUpdate: false,
          });
        }
        const memberUpdateRecipients = Array.from(
          new Set([...remainingActiveIds, targetUserId]),
        );
        for (const recipientUserId of memberUpdateRecipients) {
          await ctx.pubsub.publishUserNotification(recipientUserId, {
            type: 'requirement_group_members_updated',
            teamId: sessionRow.teamId,
            requirementId: sessionRow.requirementId,
            groupSessionId: sessionRow.id,
            members: enriched.members ?? [],
            addedUserIds: [],
            removedUserIds: [targetUserId],
            actorUserId: auth.user.id,
          });
        }
      }

      await writeAuditLog(ctx.db, {
        teamId: sessionRow.teamId,
        actorUserId: auth.user.id,
        action: isSelfLeave ? 'session.member_left' : 'session.member_removed',
        resourceType: 'session',
        resourceId: sessionRow.id,
        metadata: {
          removedUserId: targetUserId,
          isSelfLeave,
        },
      });

      return reply.send({
        session: enriched,
        members: enriched.members ?? [],
      });
    },
  );

  // Live SSE stream for session (supports both /stream and /events with Cookie or Bearer auth)
  const sessionStreamHandler = async (
    req: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const locale = getRequestLocale(req);
    const pinnedRlsTeamId =
      req.tenant?.teamId &&
      req.tenant.status === 'active' &&
      ctx.extensions.tenantDbRunner.enforcesTenantScope
        ? req.tenant.teamId
        : null;

    const loadAuthAndSession = async () => {
      const a = await requireUserAuth(req, ctx.db, ctx.config);
      const tIds = new Set(a.teams.map((t) => t.id));
      const s = await assertSessionAccess(
        ctx,
        req.params.id,
        a.user.id,
        tIds,
        locale,
      );
      return { auth: a, sessionRow: s };
    };

    const { auth, sessionRow } = pinnedRlsTeamId
      ? await ctx.extensions.tenantDbRunner.runInTenantTx(
          pinnedRlsTeamId,
          loadAuthAndSession,
        )
      : await loadAuthAndSession();

    reply.hijack();
    const rawRes = reply.raw;
    const origin = req.headers.origin;
    const allowedOrigin =
      origin &&
      ctx.extensions.originPolicy.isAllowedOrigin(
        origin,
        req,
        req.tenant ?? null,
        ctx.config,
      )
        ? origin
        : null;
    rawRes.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...(allowedOrigin
        ? {
            'Access-Control-Allow-Origin': allowedOrigin,
            'Access-Control-Allow-Credentials': 'true',
          }
        : {}),
    });

    const writeSse = (event: SessionSseEvent) => {
      if (closed || rawRes.writableEnded) return;
      rawRes.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    let closed =
      rawRes.destroyed || rawRes.writableEnded || Boolean(req.socket?.destroyed);
    let cleaned = false;
    let joinedPresence = false;
    let unsubscribe: (() => Promise<void>) | null = null;
    let unsubscribeUser: (() => Promise<void>) | null = null;
    let timer: NodeJS.Timeout | null = null;

    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      closed = true;
      activeSseCleanups.delete(cleanup);
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (unsubscribeUser) {
        const fn = unsubscribeUser;
        unsubscribeUser = null;
        await fn();
      }
      if (unsubscribe) {
        const fn = unsubscribe;
        unsubscribe = null;
        await fn();
      }
      if (joinedPresence) {
        joinedPresence = false;
        await ctx.pubsub.trackPresenceLeave(sessionRow.id, auth.user.id);
      }
      if (!rawRes.writableEnded) {
        rawRes.end();
      }
    };
    activeSseCleanups.add(cleanup);

    // Attach close/error listeners on the response synchronously BEFORE any await so early client aborts never leak timers/presence
    rawRes.on('close', () => {
      closed = true;
      void cleanup();
    });
    rawRes.on('error', () => {
      closed = true;
      void cleanup();
    });

    if (closed) {
      await cleanup();
      return;
    }

    unsubscribe = await ctx.pubsub.subscribe(sessionRow.id, writeSse);
    if (closed) {
      await cleanup();
      return;
    }

    // Terminate the open SSE stream immediately if the user's membership is revoked
    // or if they are removed from this group session.
    unsubscribeUser = await ctx.pubsub.subscribeUserNotifications(
      auth.user.id,
      (notif) => {
        if (
          (notif.type === 'session_revoked' &&
            notif.teamId === sessionRow.teamId) ||
          (notif.type === 'requirement_group_members_updated' &&
            notif.groupSessionId === sessionRow.id &&
            notif.removedUserIds.includes(auth.user.id))
        ) {
          void cleanup();
        }
      },
    );
    if (closed) {
      await cleanup();
      return;
    }

    // Initial heartbeat + presence join
    writeSse({
      kind: 'heartbeat',
      timestamp: new Date().toISOString(),
    });
    await ctx.pubsub.trackPresenceJoin(sessionRow.id, auth.user.id);
    if (closed) {
      await ctx.pubsub.trackPresenceLeave(sessionRow.id, auth.user.id);
      await cleanup();
      return;
    }
    joinedPresence = true;

    timer = setInterval(() => {
      writeSse({
        kind: 'heartbeat',
        timestamp: new Date().toISOString(),
      });
    }, 20_000);
  };

  app.get<{ Params: { id: string } }>(
    '/api/v1/sessions/:id/stream',
    (req, reply) => sessionStreamHandler(req, reply),
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/sessions/:id/events',
    (req, reply) => sessionStreamHandler(req, reply),
  );
}
