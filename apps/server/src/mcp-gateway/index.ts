import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  DEFAULT_LOCALE,
  type WorkKnowledge,
  StageHandoffGitRefSchema,
  MessageKindSchema,
  WorkflowCardKindSchema,
  getUnfinishedDependencies,
  hasMinimumRole,
  normalizeGitRemote,
  scanKnowledgeSecrets,
  type Locale,
} from '@tboat/protocol';
import {
  departments,
  knowledgeTerms,
  memories,
  messages,
  nodes,
  projects,
  requirementStages,
  requirements,
  sessions,
  skills,
  skillVersions,
  stageHandoffs,
  teamMembers,
} from '../db/schema.js';
import { resolveWorkDepartment } from '../services/work-department.js';
import { hydrateRequirements } from '../services/requirements.js';
import { sha256 } from '../lib/crypto.js';
import { activePublishedSkill, currentPublication, sharedSkillFilter, visibleSkillFilter } from '../services/skill-access.js';
import { loadVocabulary, sharedActiveMemory } from '../services/knowledge.js';
import {
  AppError,
  createScopedMcpToken,
  resolveMcpAuth,
  resolveUserOrNodeTeamAuth,
  writeAuditLog,
  type McpAuthContext,
} from '../lib/auth.js';
import { getRequestLocale, tLocale, tServer } from '../lib/i18n.js';
import { serializeMessage } from '../lib/serializers.js';
import type { ServerContext } from '../lib/context.js';
import { activeSession } from '../services/memory-sources.js';
import {
  ensureRequirementGroupSession,
  loadActiveSessionMemberIds,
  searchRequirementGroupMessages,
} from '../services/requirement-group.js';
import { insertSessionMessageWithSeq } from '../services/session-messages.js';
import { assertSessionAccess } from '../routes/sessions.js';
import { listActorDepartments, type TeamKnowledgeActorContext } from '../services/team-memory-service.js';
import { buildMemoryKnowledgeNetwork } from '../services/memory-network.js';
import {
  isGitRegisteredProject,
  listTeamGitProjects,
  resolveOrCreateGitProject,
  type ProjectOption,
} from '../services/project-resolver.js';
import { registerRequirementBoardMcpTools } from './requirement-board-tools.js';
import {
  registerTeamMemoryMcpTools,
  registerTeamSkillMcpTools,
  TEAM_MEMORY_MCP_INSTRUCTIONS,
} from './team-knowledge-tools.js';

function jsonToolResult(data: unknown, isError = false) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

interface SessionMcpContext {
  id: string | null;
  requirementId: string | null;
  mode: 'direct' | 'group';
  projectId: string | null;
  workspaceProjectIds?: string[];
  departmentId: string | null;
  privateKnowledgeAllowed: boolean;
}

// Both discovery and the turn preview operate on published, authorized versions.
async function workSkills(ctx: ServerContext, actor: Parameters<typeof visibleSkillFilter>[0], options: {
  scope?: 'team' | 'private' | 'all';
  agentKind?: 'codex' | 'antigravity';
  enforcementMode?: 'optional' | 'mandatory';
  domain?: string | null;
  departmentId?: string | null;
  suggestions?: boolean;
  tags?: string[];
  actions?: string[];
}) {
  const { agentKind, enforcementMode, departmentId, domain } = options;
  const rows = await ctx.db.select({
    id: skills.id, slug: skills.slug, scope: skills.scope, departmentId: skills.departmentId,
    name: skillVersions.name, description: skillVersions.description,
    enforcementMode: skillVersions.enforcementMode, targetAgents: skillVersions.targetAgents,
    version: skillVersions.version, currentVersion: skills.currentVersion,
    domains: sql<string[] | null>`${skillVersions.learning}->'domains'`,
    tags: sql<string[] | null>`${skillVersions.learning}->'tags'`,
    actions: sql<string[] | null>`${skillVersions.learning}->'actions'`,
  }).from(skills).innerJoin(skillVersions, currentPublication)
    .where(and(visibleSkillFilter(actor), eq(skills.status, 'active'),
      options.scope && options.scope !== 'all' ? eq(skills.scope, options.scope) : undefined,
      enforcementMode ? eq(skillVersions.enforcementMode, enforcementMode) : undefined,
    )).orderBy(asc(skillVersions.enforcementMode), asc(skills.slug));
  const vocab = domain || options.tags?.length ? await loadVocabulary(ctx.db, actor.teamId) : null;
  const aliases = domain ? vocab!.variants('domain', domain).map(name => name.toLowerCase()) : [];
  const topics = new Set((options.tags ?? []).flatMap(tag => vocab!.variants('tag', tag)).map(tag => tag.toLowerCase()));
  const actions = new Set(options.actions?.map(action => action.toLowerCase()));
  const matches = (values: string[] | null, filter: Set<string>) =>
    values?.some(value => filter.has(value.toLowerCase())) ?? false;
  return rows.filter(row => {
    if (agentKind && !row.targetAgents.includes(agentKind)) return false;
    if (row.enforcementMode === 'mandatory') return true;
    if (departmentId && row.departmentId && row.departmentId !== departmentId) return false;
    if (topics.size && !matches(row.tags, topics)) return false;
    if (actions.size && !matches(row.actions, actions)) return false;
    if (domain && row.domains?.length) return row.domains.some(name => aliases.includes(name.toLowerCase()));
    return !options.suggestions || Boolean(departmentId && row.departmentId === departmentId);
  });
}

async function loadKnownDomains(
  ctx: ServerContext,
  teamId: string,
  allowedDeptIds: string[],
): Promise<string[]> {
  const deptSet = new Set(allowedDeptIds);
  const [termRows, observedRows] = await Promise.all([
    ctx.db
      .select({
        name: knowledgeTerms.name,
        departmentIds: knowledgeTerms.departmentIds,
      })
      .from(knowledgeTerms)
      .where(and(eq(knowledgeTerms.teamId, teamId), eq(knowledgeTerms.kind, 'domain')))
      .orderBy(asc(knowledgeTerms.name))
      .limit(40),
    ctx.db.execute<{ domain: string; cnt: number }>(sql`
      SELECT d.label AS domain, count(*)::int AS cnt
      FROM ${memories}, jsonb_array_elements_text(${memories.domains}) AS d(label)
      WHERE ${memories.teamId} = ${teamId}
        AND ${sharedActiveMemory}
        AND (${memories.scope} <> 'department' OR ${
          allowedDeptIds.length > 0
            ? inArray(memories.departmentId, allowedDeptIds)
            : sql`false`
        })
      GROUP BY d.label
      ORDER BY cnt DESC, d.label ASC
      LIMIT 20
    `),
  ]);

  const seen = new Set<string>();
  const result: string[] = [];
  const push = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(trimmed);
  };

  for (const row of termRows) {
    if (!row.departmentIds.length || row.departmentIds.some((id) => deptSet.has(id))) {
      push(row.name);
    }
  }
  for (const row of observedRows) {
    push(row.domain);
  }
  return result.slice(0, 20);
}

type McpEndpointProfile = 'all' | 'memory' | 'skill' | 'board';

export interface ResolvedMcpActorContext {
  auth: McpAuthContext;
  role: typeof teamMembers.$inferSelect.role;
  locale: Locale;
  sessionContext: SessionMcpContext | null;
  actorCtx: TeamKnowledgeActorContext;
}

/**
 * Shared Bearer auth + session/group/Git-project resolution used identically by
 * `/mcp/memory`, `/mcp/skill`, `/mcp/board`, `/mcp`, and `/api/v1/knowledge/proxy/*`.
 */
export async function resolveMcpActorContext(
  ctx: ServerContext,
  req: FastifyRequest,
): Promise<ResolvedMcpActorContext> {
  const locale = getRequestLocale(req);
  const auth = await resolveMcpAuth(req, ctx.db, ctx.config);

  const [member] = await ctx.db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(
      and(
        eq(teamMembers.teamId, auth.teamId),
        eq(teamMembers.userId, auth.userId),
        eq(teamMembers.status, 'active'),
      ),
    )
    .limit(1);
  if (!member) {
    throw new AppError(403, 'team_forbidden', 'Team membership required');
  }

  const requestedSession = req.headers['x-tboat-session-id'];
  if (auth.kind === 'scoped_mcp' && requestedSession && requestedSession !== auth.sessionId) {
    throw new AppError(403, 'session_mismatch', 'Cannot change a scoped session');
  }
  const sessionId =
    auth.sessionId ?? (typeof requestedSession === 'string' ? requestedSession : null);
  const binding = auth.localBinding;
  const liveDirectDept =
    !sessionId && binding?.departmentId
      ? await resolveWorkDepartment(ctx.db, {
          teamId: auth.teamId,
          userId: auth.userId,
          projectId: null,
          departmentId: binding.departmentId,
        })
      : null;
  let sessionContext: SessionMcpContext | null = binding
    ? {
        id: null,
        mode: 'direct',
        projectId: binding.projectId,
        ...(binding.workspaceProjectIds?.length
          ? { workspaceProjectIds: binding.workspaceProjectIds }
          : {}),
        departmentId: liveDirectDept,
        requirementId: binding.requirementId,
        privateKnowledgeAllowed: auth.privateKnowledgeAllowed === true,
      }
    : null;
  if (sessionId) {
    const sess = await loadSessionBinding(ctx, auth, sessionId);
    // Resolve the requirement's department if session is linked to a requirement,
    // and ALWAYS live-intersect with department_members (P0-2: never trust stale 24h token or unscoped header!).
    let rawGroupDeptId = binding ? binding.departmentId : sess.departmentId ?? null;
    if (sess.mode === 'group' && !binding && sess.requirementId) {
      const [reqRow] = await ctx.db
        .select({ departmentId: requirements.departmentId })
        .from(requirements)
        .where(and(eq(requirements.id, sess.requirementId), eq(requirements.teamId, auth.teamId)))
        .limit(1);
      rawGroupDeptId = reqRow?.departmentId ?? rawGroupDeptId;
    }
    const groupDeptId = rawGroupDeptId
      ? await resolveWorkDepartment(ctx.db, {
          teamId: auth.teamId,
          userId: auth.userId,
          projectId: null,
          departmentId: rawGroupDeptId,
        })
      : null;
    // Only treat sess.projectId as valid if it is a registered Git repo project.
    let verifiedGroupProjectId: string | null = null;
    if (sess.projectId) {
      const [proj] = await ctx.db
        .select({
          id: projects.id,
          gitRemote: projects.gitRemote,
          aliases: projects.gitRemoteAliases,
        })
        .from(projects)
        .where(
          and(
            eq(projects.id, sess.projectId),
            eq(projects.teamId, auth.teamId),
            eq(projects.status, 'active'),
          ),
        )
        .limit(1);
      if (proj && (proj.gitRemote || proj.aliases.length > 0)) {
        verifiedGroupProjectId = proj.id;
      }
    }
    sessionContext = {
      id: sess.id,
      mode: sess.mode,
      requirementId: sess.requirementId,
      projectId: verifiedGroupProjectId,
      departmentId: groupDeptId,
      privateKnowledgeAllowed: false,
    };
  }

  const inGroup = sessionContext?.mode === 'group';
  const groupSessionId = inGroup ? (sessionContext?.id ?? null) : null;
  const workDepartment = sessionContext?.departmentId ?? null;
  const selectedDomain = auth.localBinding?.automaticDomain
    ? null
    : auth.localBinding?.knowledgeDomain ?? null;

  return {
    auth,
    role: member.role,
    locale,
    sessionContext,
    actorCtx: {
      ctx,
      auth,
      role: member.role,
      locale,
      inGroup,
      groupSessionId,
      sessionContext,
      workDepartment,
      selectedDomain,
    },
  };
}

function createMcpServerForRequest(
  resolved: ResolvedMcpActorContext,
  profile: McpEndpointProfile = 'all',
): McpServer {
  const { auth, locale, sessionContext, actorCtx } = resolved;
  const { ctx } = actorCtx;
  const server = new McpServer(
    {
      name:
        profile === 'memory'
          ? 'tboat-memory'
          : profile === 'skill'
            ? 'tboat-skill'
            : profile === 'board'
              ? 'tboat-board'
              : 'tboat-mcp-gateway',
      version: '0.4.0',
    },
    profile === 'memory' || profile === 'all'
      ? { instructions: TEAM_MEMORY_MCP_INSTRUCTIONS }
      : undefined,
  );

  if (profile === 'all' || profile === 'memory') {
    registerTeamMemoryMcpTools(server, actorCtx);
  }
  if (profile === 'all' || profile === 'skill') {
    registerTeamSkillMcpTools(server, actorCtx);
  }
  if (profile === 'memory' || profile === 'skill') {
    return server;
  }

  // 3. get_requirement_context
  server.tool(
    'get_requirement_context',
    tServer(locale, 'mcp.tool.get_requirement_context_desc'),
    {
      requirementId: z.string().min(1).optional(),
      requirementCode: z.string().min(1).optional(),
      requirementIds: z
        .array(z.string().trim().min(1))
        .min(1)
        .max(20)
        .optional()
        .describe('Batch fetch up to 20 requirements by ID in a single call.'),
      requirementCodes: z
        .array(z.string().trim().min(1))
        .min(1)
        .max(20)
        .optional()
        .describe(
          'Batch fetch up to 20 requirements by code (e.g. ["REQ-1", "REQ-2"]) in a single call.',
        ),
      stageId: z.string().min(1).optional(),
      sessionId: z.string().min(1).optional(),
    },
    async ({
      requirementId,
      requirementCode,
      requirementIds,
      requirementCodes,
      stageId,
      sessionId,
    }) => {
      let resolvedReqId = requirementId ?? null;
      let resolvedStageId = stageId ?? null;
      const effectiveSessionId = sessionId ?? auth.sessionId ?? null;
      let validatedSession: typeof sessions.$inferSelect | null = null;

      if (effectiveSessionId) {
        try {
          validatedSession = await assertSessionAccess(
            ctx,
            effectiveSessionId,
            auth.userId,
            new Set([auth.teamId]),
            locale,
          );
        } catch (err) {
          const message =
            err instanceof AppError
              ? err.message
              : tLocale(
                  locale,
                  'Session does not exist or access is forbidden',
                  '会话不存在或无权访问',
                );
          return jsonToolResult(
            {
              error: 'session_forbidden',
              message,
            },
            true,
          );
        }
      }

      const buildRequirementContexts = async (
        reqRows: Array<typeof requirements.$inferSelect>,
        preferredStageId: string | null,
      ) => {
        if (reqRows.length === 0) return [];
        const reqIds = reqRows.map((row) => row.id);
        const hydratedList = await hydrateRequirements(ctx.db, reqRows);

        const currentStageByReqId = new Map<
          string,
          (typeof hydratedList)[number]['stages'][number] | null
        >();
        const allMandatorySkillIds = new Set<string>();
        for (const hydrated of hydratedList) {
          const currentStage =
            (preferredStageId
              ? hydrated.stages.find((s) => s.id === preferredStageId)
              : undefined) ??
            hydrated.stages.find((s) => s.status === 'active') ??
            hydrated.stages[0] ??
            null;
          currentStageByReqId.set(hydrated.id, currentStage);
          for (const skillId of currentStage?.mandatorySkillIds ?? []) {
            allMandatorySkillIds.add(skillId);
          }
        }

        const ensuredGroupSessionIdByReqId = new Map<string, string | null>();
        const missingGroupSessionReqIds: string[] = [];
        for (const row of reqRows) {
          if (row.groupSessionId) {
            ensuredGroupSessionIdByReqId.set(row.id, row.groupSessionId);
          } else {
            missingGroupSessionReqIds.push(row.id);
          }
        }
        if (missingGroupSessionReqIds.length > 0) {
          const ensuredPairs = await Promise.all(
            missingGroupSessionReqIds.map(
              async (id) =>
                [id, await ensureRequirementGroupSession(ctx, id, locale)] as const,
            ),
          );
          for (const [id, groupSessId] of ensuredPairs) {
            ensuredGroupSessionIdByReqId.set(id, groupSessId);
          }
        }

        const needFallbackSessionReqIds: string[] = [];
        const targetSessionIdByReqId = new Map<string, string | null>();
        for (const row of reqRows) {
          const ensuredGroupSessionId = ensuredGroupSessionIdByReqId.get(row.id) ?? null;
          const directTarget =
            (validatedSession && validatedSession.requirementId === row.id
              ? validatedSession.id
              : null) ?? ensuredGroupSessionId;
          if (directTarget) {
            targetSessionIdByReqId.set(row.id, directTarget);
          } else {
            needFallbackSessionReqIds.push(row.id);
          }
        }

        const rankedHandoffs = ctx.db
          .select({
            id: stageHandoffs.id,
            rn: sql<number>`row_number() over (partition by ${stageHandoffs.requirementId} order by ${stageHandoffs.createdAt} desc)`.as(
              'rn',
            ),
          })
          .from(stageHandoffs)
          .where(inArray(stageHandoffs.requirementId, reqIds))
          .as('ranked_handoffs');

        const [mandatorySkillRows, handoffJoinedRows, fallbackSessionRows] =
          await Promise.all([
            allMandatorySkillIds.size > 0
              ? ctx.db
                  .select({
                    id: skills.id,
                    slug: skills.slug,
                    name: skills.name,
                    description: skills.description,
                    version: skills.publishedVersion,
                  })
                  .from(skills)
                  .where(
                    and(
                      sharedSkillFilter(auth.teamId),
                      activePublishedSkill(ctx.db),
                      inArray(skills.id, Array.from(allMandatorySkillIds)),
                    ),
                  )
              : Promise.resolve([]),
            ctx.db
              .select({ handoff: stageHandoffs })
              .from(stageHandoffs)
              .innerJoin(rankedHandoffs, eq(stageHandoffs.id, rankedHandoffs.id))
              .where(sql`${rankedHandoffs.rn} <= 20`)
              .orderBy(desc(stageHandoffs.createdAt)),
            needFallbackSessionReqIds.length > 0
              ? ctx.db
                  .select({
                    id: sessions.id,
                    requirementId: sessions.requirementId,
                  })
                  .from(sessions)
                  .where(
                    and(
                      inArray(sessions.requirementId, needFallbackSessionReqIds),
                      eq(sessions.teamId, auth.teamId),
                    ),
                  )
                  .orderBy(desc(sessions.updatedAt))
              : Promise.resolve([]),
          ]);

        for (const sessRow of fallbackSessionRows) {
          if (sessRow.requirementId && !targetSessionIdByReqId.has(sessRow.requirementId)) {
            targetSessionIdByReqId.set(sessRow.requirementId, sessRow.id);
          }
        }

        const uniqueSessionIds = new Set<string>();
        for (const reqId of reqIds) {
          const groupSessId = ensuredGroupSessionIdByReqId.get(reqId);
          if (groupSessId) uniqueSessionIds.add(groupSessId);
          const targetSessId = targetSessionIdByReqId.get(reqId);
          if (targetSessId) uniqueSessionIds.add(targetSessId);
        }

        const messagesBySessionId = new Map<
          string,
          Array<typeof messages.$inferSelect>
        >();
        if (uniqueSessionIds.size > 0) {
          const rankedMessages = ctx.db
            .select({
              id: messages.id,
              rn: sql<number>`row_number() over (partition by ${messages.sessionId} order by ${messages.seq} desc, ${messages.createdAt} desc)`.as(
                'rn',
              ),
            })
            .from(messages)
            .where(
              and(
                inArray(messages.sessionId, Array.from(uniqueSessionIds)),
                eq(messages.teamId, auth.teamId),
              ),
            )
            .as('ranked_messages');

          const messageJoinedRows = await ctx.db
            .select({ message: messages })
            .from(messages)
            .innerJoin(rankedMessages, eq(messages.id, rankedMessages.id))
            .where(sql`${rankedMessages.rn} <= 20`)
            .orderBy(desc(messages.seq), desc(messages.createdAt));

          for (const { message } of messageJoinedRows) {
            const list = messagesBySessionId.get(message.sessionId) ?? [];
            list.push(message);
            messagesBySessionId.set(message.sessionId, list);
          }
        }

        const skillById = new Map(mandatorySkillRows.map((s) => [s.id, s]));
        const handoffsByReqId = new Map<
          string,
          Array<typeof stageHandoffs.$inferSelect>
        >();
        for (const { handoff } of handoffJoinedRows) {
          const list = handoffsByReqId.get(handoff.requirementId) ?? [];
          list.push(handoff);
          handoffsByReqId.set(handoff.requirementId, list);
        }

        return hydratedList.map((hydrated) => {
          const currentStage = currentStageByReqId.get(hydrated.id) ?? null;
          const stageMandatorySkills = Array.from(
            new Set(currentStage?.mandatorySkillIds ?? []),
          )
            .map((id) => skillById.get(id))
            .filter((row): row is NonNullable<typeof row> => Boolean(row));
          const handoffRows = handoffsByReqId.get(hydrated.id) ?? [];
          const stageById = new Map(hydrated.stages.map((s) => [s.id, s]));
          const latestById = new Map(hydrated.latestHandoffs.map((h) => [h.id, h]));
          const ensuredGroupSessionId =
            ensuredGroupSessionIdByReqId.get(hydrated.id) ?? null;
          const targetSessionId = targetSessionIdByReqId.get(hydrated.id) ?? null;
          const recentMessages = targetSessionId
            ? (messagesBySessionId.get(targetSessionId) ?? []).slice(0, 10).reverse()
            : [];
          const groupChatMsgRows = ensuredGroupSessionId
            ? (messagesBySessionId.get(ensuredGroupSessionId) ?? [])
                .slice(0, 20)
                .reverse()
            : [];

          return {
            requirement: {
              id: hydrated.id,
              code: hydrated.code,
              departmentId: hydrated.departmentId ?? null,
              sprintId: hydrated.sprintId,
              title: hydrated.title,
              prdContent: hydrated.prdContent,
              prdVersion: sha256(hydrated.prdContent),
              prdLinks: hydrated.prdLinks,
              boardStatus: hydrated.boardStatus,
              priority: hydrated.priority,
              ownerDisplayName: hydrated.ownerDisplayName,
              canceledAt: hydrated.canceledAt ?? null,
              canceledReason: hydrated.canceledReason ?? null,
              archivedAt: hydrated.archivedAt ?? null,
              groupSessionId: ensuredGroupSessionId,
              stages: hydrated.stages.map((s) => ({
                id: s.id,
                name: s.name,
                position: s.position,
                stepIndex: s.stepIndex,
                status: s.status,
                dependsOnStageIds: s.dependsOnStageIds ?? [],
                waitingForStageIds: getUnfinishedDependencies(
                  hydrated.stages,
                  s.id,
                ).map((dependency) => dependency.id),
                blockedReason: s.blockedReason ?? null,
                assigneeUserId: s.assigneeUserId,
                assigneeDisplayName: s.assigneeDisplayName,
                assigneeUserIds: s.assigneeUserIds,
                assignees: s.assignees,
                handoffPromptHint: s.handoffPromptHint,
              })),
            },
            currentStage,
            stageMandatorySkills,
            // An older open request can fall outside the recent handoff history below.
            openRequests: hydrated.latestHandoffs
              .filter(
                (h) =>
                  h.dispatchStatus &&
                  h.dispatchStatus !== 'resolved' &&
                  h.dispatchStatus !== 'ignored',
              )
              .map((h) => ({
                id: h.id,
                handoffKind: h.handoffKind,
                fromStageId: h.fromStageId,
                toStageId: h.toStageId,
                openStageIds: h.openStageIds,
                dispatchStatus: h.dispatchStatus,
                reviewHandoffId: h.reviewHandoffId,
                summary: h.markdownContent.slice(0, 400),
              })),
            handoffs: handoffRows.map((h) => ({
              id: h.id,
              handoffKind: h.handoffKind,
              fromStageId: h.fromStageId,
              toStageId: h.toStageId,
              toStageIds: h.toStageIds,
              replyToHandoffIds: h.replyToHandoffIds,
              dispatchStatus: latestById.get(h.id)?.dispatchStatus,
              fromStage: stageById.get(h.fromStageId)?.name ?? h.fromStageId,
              toStage: h.toStageId
                ? (stageById.get(h.toStageId)?.name ?? h.toStageId)
                : null,
              version: h.version,
              syncOnly: h.syncOnly,
              markdownContent: h.markdownContent,
              gitRefs: h.gitRefs,
              createdAt: h.createdAt.toISOString(),
            })),
            groupChatMessages: groupChatMsgRows.map((m) => ({
              seq: m.seq,
              messageKind: m.messageKind,
              authorType: m.authorType,
              authorName: m.authorDisplayName,
              cardPayload: m.cardPayload ?? null,
              transitionPayload: m.transitionPayload ?? null,
              content: (m.compactSummary || m.content).slice(0, 1000),
              createdAt: m.createdAt.toISOString(),
            })),
            recentMessages: recentMessages.map((m) => ({
              seq: m.seq,
              messageKind: m.messageKind,
              authorType: m.authorType,
              authorName: m.authorDisplayName,
              content: m.content.slice(0, 1000),
              createdAt: m.createdAt.toISOString(),
            })),
          };
        });
      };

      const isBatchMode =
        (requirementIds !== undefined && requirementIds.length > 0) ||
        (requirementCodes !== undefined && requirementCodes.length > 0);

      if (isBatchMode) {
        const REQUIREMENT_CONTEXT_BATCH_MAX = 20;
        const requestedIds: string[] = [];
        const seenIds = new Set<string>();
        for (const raw of [
          ...(requirementIds ?? []),
          ...(requirementId ? [requirementId] : []),
        ]) {
          const trimmed = raw.trim();
          if (!trimmed || seenIds.has(trimmed)) continue;
          seenIds.add(trimmed);
          requestedIds.push(trimmed);
        }

        const requestedCodes: Array<{ raw: string; upper: string }> = [];
        const seenUpperCodes = new Set<string>();
        for (const raw of [
          ...(requirementCodes ?? []),
          ...(requirementCode ? [requirementCode] : []),
        ]) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          const upper = trimmed.toUpperCase();
          if (seenUpperCodes.has(upper)) continue;
          seenUpperCodes.add(upper);
          requestedCodes.push({ raw: trimmed, upper });
        }

        if (requestedIds.length + requestedCodes.length > REQUIREMENT_CONTEXT_BATCH_MAX) {
          return jsonToolResult(
            {
              error: 'too_many_requirements',
              message: tLocale(
                locale,
                `At most ${REQUIREMENT_CONTEXT_BATCH_MAX} requirements may be fetched per get_requirement_context call`,
                `单次 get_requirement_context 最多批量查询 ${REQUIREMENT_CONTEXT_BATCH_MAX} 条需求`,
              ),
            },
            true,
          );
        }

        const matchPredicates = [];
        if (requestedIds.length > 0) {
          matchPredicates.push(inArray(requirements.id, requestedIds));
        }
        if (requestedCodes.length > 0) {
          matchPredicates.push(
            inArray(
              requirements.code,
              requestedCodes.map((c) => c.upper),
            ),
          );
        }

        const fetchedRows =
          matchPredicates.length > 0
            ? await ctx.db
                .select()
                .from(requirements)
                .where(and(eq(requirements.teamId, auth.teamId), or(...matchPredicates)))
            : [];

        const rowById = new Map(fetchedRows.map((row) => [row.id, row]));
        const rowByUpperCode = new Map(
          fetchedRows.map((row) => [row.code.toUpperCase(), row]),
        );

        const orderedRows: Array<typeof requirements.$inferSelect> = [];
        const emittedRowIds = new Set<string>();
        const notFound: string[] = [];

        for (const id of requestedIds) {
          const row = rowById.get(id);
          if (!row) {
            notFound.push(id);
            continue;
          }
          if (!emittedRowIds.has(row.id)) {
            emittedRowIds.add(row.id);
            orderedRows.push(row);
          }
        }

        for (const { raw, upper } of requestedCodes) {
          const row = rowByUpperCode.get(upper);
          if (!row) {
            notFound.push(raw);
            continue;
          }
          if (!emittedRowIds.has(row.id)) {
            emittedRowIds.add(row.id);
            orderedRows.push(row);
          }
        }

        if (
          sessionId &&
          validatedSession &&
          orderedRows.some((row) => validatedSession.requirementId !== row.id)
        ) {
          return jsonToolResult(
            {
              error: 'session_forbidden',
              message: tLocale(
                locale,
                'Session is not linked to the specified requirement',
                '该会话未关联到指定需求',
              ),
            },
            true,
          );
        }

        const items = await buildRequirementContexts(orderedRows, resolvedStageId);
        return jsonToolResult({
          ok: true,
          count: items.length,
          items,
          ...(notFound.length > 0 ? { notFound } : {}),
        });
      }

      if (!resolvedReqId && requirementCode?.trim()) {
        const [byCode] = await ctx.db
          .select({ id: requirements.id })
          .from(requirements)
          .where(
            and(
              eq(requirements.teamId, auth.teamId),
              eq(requirements.code, requirementCode.trim().toUpperCase()),
            ),
          )
          .limit(1);
        resolvedReqId = byCode?.id ?? null;
      }

      if (!resolvedReqId && validatedSession) {
        resolvedReqId = validatedSession.requirementId ?? null;
        if (!resolvedStageId) {
          resolvedStageId = validatedSession.requirementStageId ?? null;
        }
      }

      if (!resolvedReqId) {
        return jsonToolResult(
          {
            error: 'requirement_not_found',
            message: tLocale(
              locale,
              'Please provide requirementId, requirementCode, requirementIds, requirementCodes, or a sessionId linked to a requirement',
              '请提供 requirementId、requirementCode、requirementIds、requirementCodes 或关联需求的 sessionId',
            ),
          },
          true,
        );
      }

      const [reqRow] = await ctx.db
        .select()
        .from(requirements)
        .where(
          and(
            eq(requirements.id, resolvedReqId),
            eq(requirements.teamId, auth.teamId),
          ),
        )
        .limit(1);

      if (!reqRow) {
        return jsonToolResult(
          {
            error: 'requirement_not_found',
            message: tLocale(
              locale,
              'Requirement does not exist or does not belong to the current team',
              '需求不存在或不属于当前团队',
            ),
          },
          true,
        );
      }

      if (sessionId && validatedSession && validatedSession.requirementId !== reqRow.id) {
        return jsonToolResult(
          {
            error: 'session_forbidden',
            message: tLocale(
              locale,
              'Session is not linked to the specified requirement',
              '该会话未关联到指定需求',
            ),
          },
          true,
        );
      }

      const [contextItem] = await buildRequirementContexts([reqRow], resolvedStageId);
      return jsonToolResult(contextItem);
    },
  );

  // 9. post_requirement_note
  server.tool(
    'post_requirement_note',
    tServer(locale, 'mcp.tool.post_requirement_note_desc'),
    {
      requirementId: z.string().min(1),
      stageId: z.string().min(1).optional(),
      content: z.string().min(1).max(10000),
    },
    async ({ requirementId, stageId, content }) => {
      if (!hasMinimumRole(resolved.role, 'member')) {
        return jsonToolResult(
          {
            error: 'forbidden',
            message: tLocale(
              locale,
              'Viewers cannot post requirement notes',
              '只读成员无法发布需求备注',
            ),
          },
          true,
        );
      }

      const findings = scanKnowledgeSecrets(content);
      if (findings.length > 0) {
        return jsonToolResult(
          {
            error: 'secret_scan_failed',
            message: tServer(locale, 'mcp.error.note_secret_detected'),
          },
          true,
        );
      }

      const [reqRow] = await ctx.db
        .select()
        .from(requirements)
        .where(
          and(
            eq(requirements.id, requirementId),
            eq(requirements.teamId, auth.teamId),
          ),
        )
        .limit(1);

      if (!reqRow) {
        return jsonToolResult(
          {
            error: 'requirement_not_found',
            message: tLocale(
              locale,
              'Requirement not found in current team',
              '需求不存在或不属于当前团队',
            ),
          },
          true,
        );
      }

      if (stageId) {
        const [stageRow] = await ctx.db
          .select({ id: requirementStages.id })
          .from(requirementStages)
          .where(
            and(
              eq(requirementStages.id, stageId),
              eq(requirementStages.requirementId, reqRow.id),
            ),
          )
          .limit(1);
        if (!stageRow) {
          return jsonToolResult(
            {
              error: 'stage_not_found',
              message: tLocale(
                locale,
                'Requirement stage not found',
                '需求阶段不存在',
              ),
            },
            true,
          );
        }
      }

      let targetSessionId: string | null = null;
      if (stageId) {
        const [stageSess] = await ctx.db
          .select({ id: sessions.id })
          .from(sessions)
          .where(
            and(
              eq(sessions.requirementId, reqRow.id),
              eq(sessions.requirementStageId, stageId),
            ),
          )
          .orderBy(desc(sessions.updatedAt))
          .limit(1);
        targetSessionId = stageSess?.id ?? null;
      }

      if (!targetSessionId && auth.sessionId) {
        const [authSess] = await ctx.db
          .select({ id: sessions.id })
          .from(sessions)
          .where(
            and(
              eq(sessions.id, auth.sessionId),
              eq(sessions.requirementId, reqRow.id),
            ),
          )
          .limit(1);
        targetSessionId = authSess?.id ?? null;
      }

      const resolvedGroupSessionId =
        reqRow.groupSessionId ??
        (await ensureRequirementGroupSession(ctx, reqRow.id, locale));

      if (!targetSessionId) {
        if (resolvedGroupSessionId) {
          targetSessionId = resolvedGroupSessionId;
        } else {
          const [latestSess] = await ctx.db
            .select({ id: sessions.id })
            .from(sessions)
            .where(
              and(
                eq(sessions.requirementId, reqRow.id),
                eq(sessions.teamId, auth.teamId),
              ),
            )
            .orderBy(desc(sessions.updatedAt))
            .limit(1);
          targetSessionId = latestSess?.id ?? null;
        }
      }

      if (!targetSessionId) {
        return jsonToolResult(
          {
            error: 'requirement_session_not_found',
            message: tLocale(
              locale,
              'Requirement has no linked collaborative session yet',
              '该需求尚未关联任何协同会话',
            ),
          },
          true,
        );
      }

      const { message: createdMsg } = await insertSessionMessageWithSeq(ctx, {
        sessionId: targetSessionId,
        authorType: 'system',
        authorUserId: auth.userId,
        authorDisplayName: tLocale(locale, 'MCP Requirement Note', 'MCP 需求备注'),
        messageKind: 'system',
        content: content.trim(),
        mentions: [],
        mentionedUserIds: [],
        mentionTargets: [],
        metadata: {
          source: 'mcp_post_requirement_note',
          requirementId: reqRow.id,
          requirementCode: reqRow.code,
          stageId: stageId ?? null,
          actorNodeId: auth.nodeId,
        },
      });

      const serialized = serializeMessage(createdMsg);
      await ctx.pubsub.publish(targetSessionId, {
        kind: 'message_created',
        message: serialized,
      });
      if (resolvedGroupSessionId && targetSessionId === resolvedGroupSessionId) {
        const memberIds = await loadActiveSessionMemberIds(
          ctx.db,
          targetSessionId,
        );
        for (const recipientUserId of memberIds) {
          await ctx.pubsub.publishUserNotification(recipientUserId, {
            type: 'requirement_group_message',
            teamId: auth.teamId,
            requirementId: reqRow.id,
            requirementCode: reqRow.code,
            groupSessionId: targetSessionId,
            message: serialized,
            mentionedMe: false,
            isUpdate: false,
          });
        }
      }

      await writeAuditLog(ctx.db, {
        teamId: auth.teamId,
        actorUserId: auth.userId,
        actorNodeId: auth.nodeId,
        action: 'mcp.post_requirement_note',
        resourceType: 'requirement',
        resourceId: reqRow.id,
        metadata: {
          messageId: createdMsg.id,
          sessionId: targetSessionId,
          stageId: stageId ?? null,
        },
      });

      return jsonToolResult({
        ok: true,
        sessionId: targetSessionId,
        message: serialized,
      });
    },
  );

  // 10. search_requirement_group (Zero-LLM hybrid progressive-disclosure search)
  server.tool(
    'search_requirement_group',
    tLocale(
      locale,
      'Search a requirement group chat (messages, status transitions, handoff/dispatch/rework/contract_change cards, bot replies) using Zero-LLM hybrid lexical + local semantic search. Returns compact snippets and seq numbers for targeted window reads.',
      '使用零 LLM 混合词法+本地语义检索搜索需求沟通记录（普通讨论、状态流转、交接/分发/返工/契约变更卡片、助手回复），返回紧凑摘要与 seq 序号以按需读取上下文窗口。',
    ),
    {
      requirementId: z.string().min(1).optional(),
      requirementCode: z.string().min(1).optional(),
      query: z.string().max(400).optional(),
      kinds: z.array(MessageKindSchema).optional(),
      cardKinds: z.array(WorkflowCardKindSchema).optional(),
      author: z.string().max(120).optional(),
      limit: z.number().int().min(1).max(20).default(8),
    },
    async ({
      requirementId,
      requirementCode,
      query,
      kinds,
      cardKinds,
      author,
      limit,
    }) => {
      let resolvedReqId = requirementId ?? null;
      if (!resolvedReqId && requirementCode?.trim()) {
        const [byCode] = await ctx.db
          .select({ id: requirements.id })
          .from(requirements)
          .where(
            and(
              eq(requirements.teamId, auth.teamId),
              eq(requirements.code, requirementCode.trim().toUpperCase()),
            ),
          )
          .limit(1);
        resolvedReqId = byCode?.id ?? null;
      }

      if (!resolvedReqId && auth.sessionId) {
        const [sess] = await ctx.db
          .select({ requirementId: sessions.requirementId })
          .from(sessions)
          .where(
            and(
              eq(sessions.id, auth.sessionId),
              eq(sessions.teamId, auth.teamId),
            ),
          )
          .limit(1);
        resolvedReqId = sess?.requirementId ?? null;
      }

      if (!resolvedReqId) {
        return jsonToolResult(
          {
            error: 'missing_requirement_identifier',
            message: tLocale(
              locale,
              'Please provide requirementId or requirementCode (or invoke from a requirement-linked session)',
              '请提供 requirementId 或 requirementCode，或在关联需求的会话中调用',
            ),
          },
          true,
        );
      }

      const [reqRow] = await ctx.db
        .select({ id: requirements.id, teamId: requirements.teamId })
        .from(requirements)
        .where(
          and(
            eq(requirements.id, resolvedReqId),
            eq(requirements.teamId, auth.teamId),
          ),
        )
        .limit(1);

      if (!reqRow) {
        return jsonToolResult(
          {
            error: 'requirement_not_found',
            message: tLocale(
              locale,
              'Requirement not found in current team',
              '需求不存在或不属于当前团队',
            ),
          },
          true,
        );
      }

      await ensureRequirementGroupSession(ctx, reqRow.id, locale);
      const result = await searchRequirementGroupMessages(ctx.db, {
        teamId: auth.teamId,
        requirementId: reqRow.id,
        query,
        kinds,
        cardKinds,
        author,
        limit,
        locale,
      });
      return jsonToolResult(result);
    },
  );

  // 11-20. Requirement Board / Panel MCP Tools (list/filter/stats, sprints, templates, members, CRUD & transitions)
  registerRequirementBoardMcpTools(server, ctx, auth, locale, sessionContext?.projectId);

  return server;
}

/** Only an active member can bind a cloud session, including a distributed bot. */
async function loadSessionBinding(
  ctx: ServerContext,
  actor: { userId: string; teamId: string },
  sessionId: string,
) {
  const session = await activeSession(ctx.db, actor.teamId, actor.userId, sessionId);
  if (session.status !== 'active') {
    throw new AppError(403, 'session_forbidden', 'Session no longer active');
  }
  return session;
}

export async function registerMcpGateway(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  // A desktop thread has a local ID. Do not fabricate a cloud session row or pass
  // the unrestricted node credential to a shared bot.
  async function bindWorkSession(req: FastifyRequest) {
    const actor = await resolveUserOrNodeTeamAuth(req, ctx.db, ctx.config);
    const additionalRemoteEntrySchema = z.union([
      StageHandoffGitRefSchema.shape.gitRemote,
      z.object({
        gitRemote: StageHandoffGitRefSchema.shape.gitRemote,
        name: z.string().trim().min(1).max(120).nullish(),
      }),
    ]);
    const body = z.object({
      nodeId: z.string().min(1),
      localSessionId: z.string().min(1).max(200),
      knowledgeDomain: z.string().trim().min(1).max(80).nullish(),
      inferredDomain: z.string().trim().min(1).max(80).nullish(),
      workspaceGitRemote: StageHandoffGitRefSchema.shape.gitRemote,
      workspaceName: z.string().trim().min(1).max(120).nullish(),
      additionalWorkspaceGitRemotes: z.array(additionalRemoteEntrySchema).max(20).optional(),
      agentKind: z.enum(['codex', 'antigravity']).optional(),
      groupSessionId: z.string().min(1).nullish(),
      requirementId: z.string().min(1).nullish(),
      projectId: z.string().min(1).nullish(),
      departmentId: z.string().min(1).nullish(),
    }).parse(req.body);
    const [node] = await ctx.db.select({
      id: nodes.id, kind: nodes.kind, workspaces: nodes.workspaces,
    }).from(nodes).where(and(
      eq(nodes.teamId, actor.teamId), eq(nodes.id, body.nodeId), eq(nodes.ownerUserId, actor.userId),
    )).limit(1);
    if (!node || actor.kind !== 'user') {
      throw new AppError(403, 'node_forbidden', 'Invalid work session node');
    }
    const group = body.groupSessionId ? await loadSessionBinding(ctx, actor, body.groupSessionId) : null;
    if (group && (group.mode !== 'group' || (body.requirementId && group.requirementId !== body.requirementId))) {
      throw new AppError(403, 'session_mismatch', 'Invalid group session binding');
    }
    const requirementId = group?.requirementId ?? body.requirementId ?? null;
    let sourceDepartment = group?.departmentId ?? body.departmentId ?? undefined;
    if (requirementId) {
      const [row] = await ctx.db.select({
        departmentId: requirements.departmentId, groupId: requirements.groupSessionId,
      }).from(requirements).where(and(
        eq(requirements.id, requirementId), eq(requirements.teamId, actor.teamId),
      )).limit(1);
      if (!row?.groupId || (group && group.id !== row.groupId)) {
        throw new AppError(403, 'requirement_forbidden', 'Invalid requirement binding');
      }
      if (!group) await loadSessionBinding(ctx, actor, row.groupId);
      sourceDepartment = row.departmentId ?? undefined;
    }

    const canAutoRegisterProject = hasMinimumRole(actor.role, 'member');
    let projectId: string | null = null;
    let projectName: string | null = null;
    let projectGitRemote: string | null = null;
    const requestedProject = group ? group.projectId : body.projectId;
    if (requestedProject) {
      const [project] = await ctx.db.select().from(projects).where(and(
        eq(projects.id, requestedProject), eq(projects.teamId, actor.teamId), eq(projects.status, 'active'),
      )).limit(1);
      // Project scope is strictly Git-repo-only (canonical gitRemote verified against registered project).
      const hasGitRemote = isGitRegisteredProject(project);
      const matchesWorkspaceRemote = Boolean(
        project &&
          body.workspaceGitRemote &&
          (body.workspaceGitRemote === project.gitRemote ||
            project.gitRemoteAliases.includes(body.workspaceGitRemote)),
      );
      const matchesNodeWorkspace = project ? node.workspaces.some((workspace) => {
        if (workspace.projectId) return workspace.projectId === project.id;
        const remote = normalizeGitRemote(workspace.gitRemote);
        return Boolean(remote && (remote === project.gitRemote || project.gitRemoteAliases.includes(remote)));
      }) : false;
      if (project && hasGitRemote && (group || matchesNodeWorkspace || matchesWorkspaceRemote)) {
        projectId = project.id;
        projectName = project.name;
        projectGitRemote = project.gitRemote ?? project.gitRemoteAliases[0] ?? null;
      }
    }
    if (!group && !projectId && body.workspaceGitRemote) {
      // Auto-register valid canonical Git repositories for member+ so project memory works out of the box.
      const resolved = await resolveOrCreateGitProject(ctx, {
        teamId: actor.teamId,
        gitRemote: body.workspaceGitRemote,
        workspaceName: body.workspaceName,
        autoCreate: canAutoRegisterProject,
        actorUserId: actor.userId,
        actorNodeId: node.id,
      });
      if (
        resolved.project &&
        resolved.project.status === 'active' &&
        isGitRegisteredProject(resolved.project) &&
        (!requestedProject || resolved.project.id === requestedProject)
      ) {
        projectId = resolved.project.id;
        projectName = resolved.project.name;
        projectGitRemote = resolved.project.gitRemote ?? resolved.project.gitRemoteAliases[0] ?? null;
      }
    }

    // Collect multi-repo / parent-directory workspace Git repositories for direct sessions.
    const workspaceProjects: ProjectOption[] = [];
    const seenWorkspaceProjectIds = new Set<string>();
    if (projectId && projectName) {
      seenWorkspaceProjectIds.add(projectId);
      workspaceProjects.push({ id: projectId, name: projectName, gitRemote: projectGitRemote });
    }
    if (!group && body.additionalWorkspaceGitRemotes?.length) {
      const seenRemotes = new Set<string>();
      if (body.workspaceGitRemote) seenRemotes.add(body.workspaceGitRemote);
      for (const entry of body.additionalWorkspaceGitRemotes) {
        const rawRemote = typeof entry === 'string' ? entry : entry?.gitRemote ?? null;
        const rawName = typeof entry === 'string' ? null : entry?.name ?? null;
        if (!rawRemote || seenRemotes.has(rawRemote)) continue;
        seenRemotes.add(rawRemote);
        const resolved = await resolveOrCreateGitProject(ctx, {
          teamId: actor.teamId,
          gitRemote: rawRemote,
          workspaceName: rawName,
          autoCreate: canAutoRegisterProject,
          actorUserId: actor.userId,
          actorNodeId: node.id,
        });
        if (
          resolved.project &&
          resolved.project.status === 'active' &&
          isGitRegisteredProject(resolved.project) &&
          !seenWorkspaceProjectIds.has(resolved.project.id)
        ) {
          seenWorkspaceProjectIds.add(resolved.project.id);
          workspaceProjects.push({
            id: resolved.project.id,
            name: resolved.project.name,
            gitRemote: resolved.project.gitRemote ?? resolved.project.gitRemoteAliases[0] ?? null,
          });
        }
      }
    }

    // Group sessions bind ONLY the requirement's department (never inheriting the host's personal department).
    // Direct sessions preserve 1-department auto-binding even when opening an unregistered Git repo!
    const departmentId = group
      ? (sourceDepartment
          ? await resolveWorkDepartment(ctx.db, {
              teamId: actor.teamId, userId: actor.userId, projectId: null, departmentId: sourceDepartment,
            })
          : null)
      : await resolveWorkDepartment(ctx.db, {
          teamId: actor.teamId, userId: actor.userId, projectId, departmentId: sourceDepartment,
        });
    return {
      actor,
      body,
      node,
      group,
      requirementId,
      projectId,
      projectName,
      projectGitRemote,
      workspaceProjects,
      departmentId,
    };
  }

  app.post('/api/v1/mcp/work-session', async (req, reply) => {
    const {
      actor,
      body,
      node,
      group,
      requirementId,
      projectId,
      projectName,
      projectGitRemote,
      workspaceProjects,
      departmentId,
    } = await bindWorkSession(req);
    const domain = group ? null : body.knowledgeDomain ?? body.inferredDomain ?? null;
    const automaticDomain = Boolean(domain && !body.knowledgeDomain);
    const [dept] = departmentId ? await ctx.db.select({ name: departments.name }).from(departments)
      .where(and(eq(departments.teamId, actor.teamId), eq(departments.id, departmentId))) : [];
    const visibleDepartments = group
      ? (departmentId && dept ? [{ id: departmentId, name: dept.name }] : [])
      : await listActorDepartments(ctx, actor.teamId, actor.userId);
    const visibleProjects: ProjectOption[] = group
      ? (projectId && projectName ? [{ id: projectId, name: projectName, gitRemote: projectGitRemote }] : [])
      : (() => {
          return [] as ProjectOption[];
        })();
    if (!group) {
      const merged = new Map<string, ProjectOption>();
      for (const p of workspaceProjects) merged.set(p.id, p);
      const teamProjects = await listTeamGitProjects(ctx, actor.teamId, 24);
      for (const p of teamProjects) {
        if (!merged.has(p.id)) merged.set(p.id, p);
        if (merged.size >= 24) break;
      }
      visibleProjects.push(...merged.values());
    }
    const workspaceProjectIds = !group && workspaceProjects.length > 0
      ? workspaceProjects.map((p) => p.id)
      : undefined;
    const [knownDomains, memoryNetwork] = await Promise.all([
      loadKnownDomains(
        ctx,
        actor.teamId,
        visibleDepartments.map((d) => d.id),
      ),
      buildMemoryKnowledgeNetwork(ctx, {
        teamId: actor.teamId,
        userId: actor.userId,
        inGroup: Boolean(group),
        groupSessionId: group?.id ?? null,
        projectId,
        workspaceProjectIds,
        departmentId,
      }),
    ]);
    const candidates = !group && node.kind === 'personal' && (domain || departmentId)
      ? await workSkills(ctx, { teamId: actor.teamId, userId: actor.userId,
        privateAllowed: true, allowDepartmentSkills: true }, {
        scope: 'team', agentKind: body.agentKind, domain, departmentId, suggestions: true,
      }) : [];
    const knowledge: WorkKnowledge = {
      projectId,
      projectName,
      departmentId,
      departmentName: dept?.name ?? null,
      domain,
      projects: visibleProjects,
      departments: visibleDepartments,
      knownDomains,
      memoryNetwork,
      skills: candidates.slice(0, 8).map(({ id, name, domains, tags, actions }) => ({
        id, name, domains: domains?.slice(0, 3), tags: tags?.slice(0, 5), actions: actions?.slice(0, 3),
      })),
    };
    const expiresIn = 86400; // 24h TTL so Turn 2+ reuses locally frozen work-session token cleanly
    const token = createScopedMcpToken(ctx.config.cookieSecret, {
      teamId: actor.teamId,
      userId: actor.userId,
      nodeId: node.id,
      nodeKind: node.kind,
      sessionId: group?.id ?? null,
      localBinding: {
        localSessionId: body.localSessionId,
        requirementId,
        projectId,
        ...(workspaceProjectIds ? { workspaceProjectIds } : {}),
        departmentId,
        groupBotEmployeeRead: false,
        knowledgeDomain: body.knowledgeDomain ?? null,
        automaticDomain,
      },
      privateKnowledgeAllowed: false,
    }, expiresIn);
    return reply.send({ token, expiresIn, knowledge });
  });

  const activeMcpCleanups = new Set<() => Promise<void>>();
  app.addHook('preClose', async () => {
    await Promise.all(
      Array.from(activeMcpCleanups, (fn) => fn().catch(() => {})),
    );
  });

  const createMcpRouteHandler =
    (profile: McpEndpointProfile) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const locale = getRequestLocale(req);
      const pinnedRlsTeamId =
        req.tenant?.teamId &&
        req.tenant.status === 'active' &&
        ctx.extensions.tenantDbRunner.enforcesTenantScope
          ? req.tenant.teamId
          : null;

      let resolved: ResolvedMcpActorContext;
      try {
        resolved = pinnedRlsTeamId
          ? await ctx.extensions.tenantDbRunner.runInTenantTx(
              pinnedRlsTeamId,
              () => resolveMcpActorContext(ctx, req),
            )
          : await resolveMcpActorContext(ctx, req);
      } catch (err) {
        if (err instanceof AppError) {
          return reply.code(err.statusCode).send({
            error: err.errorCode,
            message: err.message,
          });
        }
        return reply.code(401).send({
          error: 'unauthorized',
          message: tServer(locale, 'mcp.error.auth_failed'),
        });
      }

      // Allow simple JSON HTTP clients in addition to full MCP clients
      if (req.method === 'POST') {
        const accept = req.raw.headers.accept ?? '';
        if (
          !accept.includes('application/json') ||
          !accept.includes('text/event-stream')
        ) {
          req.raw.headers.accept = 'application/json, text/event-stream';
        }
      }

      reply.hijack();
      const mcpServer = createMcpServerForRequest(resolved, profile);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      let cleaned = false;
      const cleanup = async () => {
        if (cleaned) return;
        cleaned = true;
        activeMcpCleanups.delete(cleanup);
        await Promise.allSettled([transport.close(), mcpServer.close()]);
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      };
      activeMcpCleanups.add(cleanup);

      reply.raw.on('close', () => {
        void cleanup();
      });

      await mcpServer.connect(transport);
      if (pinnedRlsTeamId && req.method === 'POST') {
        await ctx.extensions.tenantDbRunner.runInTenantTx(pinnedRlsTeamId, () =>
          transport.handleRequest(req.raw, reply.raw, req.body),
        );
      } else {
        await transport.handleRequest(req.raw, reply.raw, req.body);
      }
    };

  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp/memory',
    handler: createMcpRouteHandler('memory'),
  });

  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp/skill',
    handler: createMcpRouteHandler('skill'),
  });

  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp/board',
    handler: createMcpRouteHandler('board'),
  });

  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp',
    handler: createMcpRouteHandler('all'),
  });
}
