import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import {
  CreateMemoryRequestSchema,
  MemoryListQuerySchema,
  MemoryPromoteRequestSchema,
  MemoryRollbackRequestSchema,
  MemorySearchQuerySchema,
  MemoryStaleCheckRequestSchema,
  MemorySyncQuerySchema,
  MemoryVerifyRequestSchema,
  UpdateMemoryRequestSchema,
  UpsertMemoryRequestSchema,
  hasMinimumRole,
  normalizeMemoryScope,
  normalizeMemorySummary,
  sanitizeKnowledgeText,
  scanKnowledgeSecrets,
  type MemoryRevisionAction,
  type SecretFinding,
} from '@tboat/protocol';
import {
  departments,
  memories,
  memoryRevisions,
  memoryEvidence,
  projects,
  requirements,
  skills,
  skillVersions,
  users,
} from '../db/schema.js';
import {
  AppError,
  assertTeamRole,
  getTeamSettings,
  requireUserAuth,
  resolveTeamContext,
  resolveUserOrNodeTeamAuth,
  writeAuditLog,
} from '../lib/auth.js';
import { newId } from '../lib/crypto.js';
import { getRequestLocale, tLocale, tServer } from '../lib/i18n.js';
import {
  serializeMemory,
  serializeMemoryRevision,
  serializeSkill,
} from '../lib/serializers.js';
import type { ServerContext } from '../lib/context.js';
import { embedMemoryDocument } from '../services/embedding.js';
import {
  canAccessMemoryRow,
  checkStaleMemories,
  getUserDepartmentIds,
  insertMemoryWithShortId,
  normalizeRepoPath,
  normalizeUniqueStrings,
  recordMemoryRevision,
  memoryAudienceFilter,
  serializeMemoryWithEvidence,
  classify,
  updateFact,
  classificationSnapshot,
  retainPreviousAnswer,
  recordManualEvidence,
  withdrawEvidence,
  versionConflict,
  syncMemoryIndex,
  syncMemoryPgVector,
  upsertMemory,
} from '../services/memory-governance.js';
import { activeSession } from '../services/memory-sources.js';
import { domainCondition, loadVocabulary, memoryClassified, memoryEffectiveAt, sharedActiveMemory } from '../services/knowledge.js';
import { memoryCollectionFilter, searchMemoriesHybrid } from '../services/memory-search.js';
import { memoryUsage } from '../services/memory-outcome.js';
import { buildMemoryKnowledgeNetwork } from '../services/memory-network.js';

function parseStringArrayParam(
  raw: string | string[] | undefined,
): string[] | undefined {
  if (!raw) return undefined;
  if (Array.isArray(raw)) {
    return raw
      .flatMap((v) => v.split(','))
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return raw
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

export async function registerMemoryRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  // 1. List memories (4-layer filters; supports User and Node bearer auth)
  app.get('/api/v1/memories', async (req, reply) => {
    const query = MemoryListQuerySchema.parse(req.query ?? {});
    const actor = await resolveUserOrNodeTeamAuth(req, ctx.db, ctx.config, {
      requestedTeamId: query.teamId ?? null,
      minimumRole: 'viewer',
    });
    const isAdmin = actor.isAdmin && query.manage;
    const userDeptIds = await getUserDepartmentIds(
      ctx.db,
      actor.teamId,
      actor.userId,
    );

    let scopeFilter;
    const requestedScope = query.scope ?? 'all';
    if (requestedScope === 'company') {
      scopeFilter = and(eq(memories.scope, 'company'), isNull(memories.audienceSessionId));
    } else if (requestedScope === 'project') {
      scopeFilter = query.projectId
        ? and(
            eq(memories.scope, 'project'),
            eq(memories.projectId, query.projectId),
          )
        : eq(memories.scope, 'project');
    } else if (requestedScope === 'department') {
      if (query.departmentId) {
        if (!isAdmin && !userDeptIds.includes(query.departmentId)) {
          return reply.send({ memories: [] });
        }
        scopeFilter = and(
          eq(memories.scope, 'department'),
          eq(memories.departmentId, query.departmentId),
        );
      } else if (isAdmin) {
        scopeFilter = eq(memories.scope, 'department');
      } else if (userDeptIds.length > 0) {
        scopeFilter = and(
          eq(memories.scope, 'department'),
          inArray(memories.departmentId, userDeptIds),
        );
      } else {
        return reply.send({ memories: [] });
      }
    } else if (requestedScope === 'private') {
      if (!actor.privateAllowed) {
        return reply.send({ memories: [] });
      }
      scopeFilter = and(
        eq(memories.scope, 'private'),
        eq(memories.ownerUserId, actor.userId),
      );
    } else {
      const branches = [
        eq(memories.scope, 'company'),
        eq(memories.scope, 'project'),
      ];
      if (actor.privateAllowed) {
        branches.push(
          and(
            eq(memories.scope, 'private'),
            eq(memories.ownerUserId, actor.userId),
          )!,
        );
      }
      if (isAdmin) {
        branches.push(eq(memories.scope, 'department'));
      } else if (userDeptIds.length > 0) {
        branches.push(
          and(
            eq(memories.scope, 'department'),
            inArray(memories.departmentId, userDeptIds),
          )!,
        );
      }
      scopeFilter = or(...branches);
    }

    const conditions = [eq(memories.teamId, actor.teamId), scopeFilter, memoryCollectionFilter(query),
      actor.privateAllowed ? memoryAudienceFilter(actor.userId) : isNull(memories.audienceSessionId)];
    if (query.domain) conditions.push(domainCondition((await loadVocabulary(ctx.db, actor.teamId)).variants('domain', query.domain)));
    if (query.unclassified) conditions.push(sharedActiveMemory, sql`not (${memoryClassified})`);
    if (query.projectId && requestedScope !== 'project') {
      conditions.push(eq(memories.projectId, query.projectId));
    }
    if (query.departmentId && requestedScope !== 'department') {
      if (!isAdmin && !userDeptIds.includes(query.departmentId)) {
        return reply.send({ memories: [] });
      }
      conditions.push(eq(memories.departmentId, query.departmentId));
    }
    if (query.category) {
      conditions.push(eq(memories.category, query.category));
    }
    if (query.sourceType) {
      conditions.push(eq(memories.sourceType, query.sourceType));
    }
    if (query.review) {
      const expired = lte(memories.validUntil, new Date());
      const filters = {
        stale_or_expired: or(eq(memories.status, 'stale'), expired),
        expired,
        has_conflict: or(isNotNull(memories.conflictNote), eq(memories.status, 'conflicted')),
        locked: eq(memories.locked, true),
      };
      conditions.push(filters[query.review]);
    }
    if (query.status) {
      conditions.push(eq(memories.status, query.status));
      if (query.status === 'active' && !query.includeStale) {
        conditions.push(memoryEffectiveAt(new Date()));
      }
    } else if (query.includeStale) {
      const now = new Date();
      // Include expired validUntil <= now() rows alongside stale so admins/users can review & renew them,
      // while still excluding already-expired historical superseded snapshots.
      conditions.push(
        or(
          inArray(memories.status, ['active', 'conflicted', 'stale']),
          and(eq(memories.status, 'superseded'), gt(memories.validUntil, now)),
        ),
      );
    } else {
      const now = new Date();
      conditions.push(
        memoryEffectiveAt(now),
        or(
          inArray(memories.status, ['active', 'conflicted']),
          and(eq(memories.status, 'superseded'), gt(memories.validUntil, now)),
        ),
      );
    }

    const rows = await ctx.db
      .select()
      .from(memories)
      .where(and(...conditions))
      .orderBy(desc(memories.updatedAt), desc(memories.id))
      .limit(query.limit)
      .offset(query.offset);

    return reply.send({ memories: rows.map(serializeMemory) });
  });

  // 2. Weighted Hybrid Search (User or Node auth)
  app.route({ method: ['POST', 'GET'], url: '/api/v1/memories/search', handler: async (req, reply) => {
    const task = req.method === 'POST';
    const rawQuery = ((task ? req.body : req.query) ?? {}) as Record<string, unknown>;
    const actor = await resolveUserOrNodeTeamAuth(req, ctx.db, ctx.config, {
      requestedTeamId:
        typeof rawQuery.teamId === 'string' ? rawQuery.teamId : null,
      minimumRole: 'viewer',
    });
    const query = MemorySearchQuerySchema.parse(rawQuery);

    const group = query.groupSessionId
      ? await activeSession(ctx.db, actor.teamId, actor.userId, query.groupSessionId) : null;
    if (group && (group.mode !== 'group' || group.status !== 'active' ||
        (query.requirementId && group.requirementId !== query.requirementId))) {
      throw new AppError(403, 'forbidden', '需要当前需求已绑定的有效群会话');
    }
    // Never trust client-supplied departmentId/departmentIds when searching in a group session:
    // resolve the group's verified department and live-intersect with the actor's department membership.
    let verifiedGroupDepartmentId: string | null = null;
    if (group) {
      let rawGroupDeptId = group.departmentId ?? null;
      if (!rawGroupDeptId && group.requirementId) {
        const [reqRow] = await ctx.db
          .select({ departmentId: requirements.departmentId })
          .from(requirements)
          .where(and(eq(requirements.id, group.requirementId), eq(requirements.teamId, actor.teamId)))
          .limit(1);
        rawGroupDeptId = reqRow?.departmentId ?? null;
      }
      if (rawGroupDeptId) {
        const userDeptIds = await getUserDepartmentIds(ctx.db, actor.teamId, actor.userId);
        if (userDeptIds.includes(rawGroupDeptId)) {
          verifiedGroupDepartmentId = rawGroupDeptId;
        }
      }
    }
    const result = await searchMemoriesHybrid(ctx, {
      task, groupSessionId: group?.id, domain: query.domain, asOf: query.asOf,
      teamId: actor.teamId,
      userId: actor.userId,
      query: query.q,
      scope: query.scope,
      sharedOnly: query.sharedOnly,
      privateAllowed: !group && actor.privateAllowed,
      projectId: group ? group.projectId : query.projectId ?? null,
      gitRemote: group ? null : query.gitRemote ?? null,
      departmentId: group ? verifiedGroupDepartmentId : query.departmentId ?? null,
      departmentIds: group ? undefined : parseStringArrayParam(query.departmentIds),
      category: query.category,
      status: query.status,
      sourceType: query.sourceType,
      includeStale: query.includeStale,
      limit: query.limit,
      isAdmin: !group && actor.isAdmin && query.manage,
    });

    return reply.send(result);
  }});

  // 3. Incremental Memory Index Sync for Desktop/Connector local cache (User or Node auth)
  app.get('/api/v1/memories/sync', async (req, reply) => {
    const rawQuery = (req.query ?? {}) as Record<string, unknown>;
    const actor = await resolveUserOrNodeTeamAuth(req, ctx.db, ctx.config, {
      requestedTeamId:
        typeof rawQuery.teamId === 'string' ? rawQuery.teamId : null,
      minimumRole: 'viewer',
    });
    const query = MemorySyncQuerySchema.parse(rawQuery);

    const syncRes = await syncMemoryIndex(ctx, {
      teamId: actor.teamId,
      userId: actor.userId,
      since: query.since,
      offset: query.offset,
      projectId: query.projectId ?? null,
      gitRemote: query.gitRemote ?? null,
      departmentIds: parseStringArrayParam(query.departmentIds),
      sourceType: query.sourceType,
      includePrivate: query.includePrivate,
      privateAllowed: actor.privateAllowed,
      topK: query.topK,
      limit: query.limit,
      isAdmin: actor.isAdmin,
    });

    return reply.send(syncRes);
  });

  // 3a. Authorized Scope -> Tags Memory Knowledge Network (User or Node auth)
  app.get('/api/v1/memories/network', async (req, reply) => {
    const rawQuery = (req.query ?? {}) as Record<string, unknown>;
    const actor = await resolveUserOrNodeTeamAuth(req, ctx.db, ctx.config, {
      requestedTeamId:
        typeof rawQuery.teamId === 'string' ? rawQuery.teamId : null,
      minimumRole: 'viewer',
    });
    const projectId =
      typeof rawQuery.projectId === 'string' && rawQuery.projectId.trim()
        ? rawQuery.projectId.trim()
        : null;
    const departmentId =
      typeof rawQuery.departmentId === 'string' && rawQuery.departmentId.trim()
        ? rawQuery.departmentId.trim()
        : null;
    const network = await buildMemoryKnowledgeNetwork(ctx, {
      teamId: actor.teamId,
      userId: actor.userId,
      projectId,
      departmentId,
    });
    return reply.send({ network });
  });

  // 3b. One-time export & purge of legacy server `scope='private'` rows to local Desktop store
  const handleExportPrivate = async (
    req: FastifyRequest,
    reply: FastifyReply,
    purgeRequested: boolean,
  ) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const rawQuery = (req.query ?? {}) as Record<string, unknown>;
    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const requestedTeamId =
      (typeof rawBody.teamId === 'string' ? rawBody.teamId : null) ??
      (typeof rawQuery.teamId === 'string' ? rawQuery.teamId : null);
    const team = resolveTeamContext(auth, requestedTeamId, req);

    const legacyMemories = await ctx.db
      .select()
      .from(memories)
      .where(
        and(
          eq(memories.teamId, team.id),
          eq(memories.scope, 'private'),
          eq(memories.ownerUserId, auth.user.id),
          notInArray(memories.status, ['archived', 'superseded']),
        ),
      )
      .orderBy(desc(memories.updatedAt));

    const legacySkills = await ctx.db
      .select()
      .from(skills)
      .where(
        and(
          eq(skills.teamId, team.id),
          eq(skills.scope, 'private'),
          eq(skills.ownerUserId, auth.user.id),
          notInArray(skills.status, ['archived']),
        ),
      )
      .orderBy(desc(skills.updatedAt));

    // Hydrate unpublished legacy private skill drafts from their latest skill_versions row
    // so content is never lost as null when exporting before purge.
    const latestVersionBySkillId = new Map<string, typeof skillVersions.$inferSelect>();
    if (legacySkills.length > 0) {
      const verRows = await ctx.db
        .select()
        .from(skillVersions)
        .where(inArray(skillVersions.skillId, legacySkills.map((s) => s.id)))
        .orderBy(desc(skillVersions.version));
      for (const ver of verRows) {
        if (!latestVersionBySkillId.has(ver.skillId)) {
          latestVersionBySkillId.set(ver.skillId, ver);
        }
      }
    }
    const hydratedLegacySkills = legacySkills.map((s) => {
      const latestVer = latestVersionBySkillId.get(s.id);
      if (s.content === null && latestVer) {
        return {
          ...s,
          name: latestVer.name ?? s.name,
          description: latestVer.description ?? s.description,
          content: latestVer.content,
          contentHash: latestVer.contentHash ?? s.contentHash,
        };
      }
      return s;
    });

    let purgedMemories = 0;
    let purgedSkills = 0;
    if (purgeRequested) {
      await ctx.db.transaction(async (tx) => {
        const deletedMems = await tx
          .delete(memories)
          .where(
            and(
              eq(memories.teamId, team.id),
              eq(memories.scope, 'private'),
              eq(memories.ownerUserId, auth.user.id),
            ),
          )
          .returning({ id: memories.id });
        purgedMemories = deletedMems.length;

        const deletedSkills = await tx
          .delete(skills)
          .where(
            and(
              eq(skills.teamId, team.id),
              eq(skills.scope, 'private'),
              eq(skills.ownerUserId, auth.user.id),
            ),
          )
          .returning({ id: skills.id });
        purgedSkills = deletedSkills.length;
      });
    }

    return reply.send({
      ok: true,
      memories: legacyMemories.map(serializeMemory),
      skills: hydratedLegacySkills.map((s) =>
        serializeSkill(s, latestVersionBySkillId.get(s.id)?.status ?? null),
      ),
      purgedMemories,
      purgedSkills,
    });
  };

  app.get('/api/v1/memories/export-private', (req, reply) =>
    handleExportPrivate(req, reply, false),
  );
  app.post('/api/v1/memories/export-private', (req, reply) => {
    const body = z
      .object({
        teamId: z.string().min(1).optional(),
        purge: z.boolean().optional(),
      })
      .parse(req.body ?? {});
    return handleExportPrivate(req, reply, body.purge === true);
  });
  app.delete('/api/v1/memories/export-private', (req, reply) =>
    handleExportPrivate(req, reply, true),
  );

  // 4. Retrieve-before-Write Full-Implicit Upsert (User or Node auth)
  app.post('/api/v1/memories/upsert', async (req, reply) => {
    const locale = getRequestLocale(req);
    const rawQuery = (req.query ?? {}) as Record<string, unknown>;
    const actor = await resolveUserOrNodeTeamAuth(req, ctx.db, ctx.config, {
      requestedTeamId:
        typeof rawQuery.teamId === 'string' ? rawQuery.teamId : null,
      minimumRole: 'member',
      roleDeniedMessage: tServer(locale, 'memories.viewer_cannot_create'),
    });

    const body = UpsertMemoryRequestSchema.parse(req.body);
    if (body.scope === 'private') {
      throw new AppError(
        400,
        'private_local_only',
        'Personal/private memories are stored locally on your device and are not uploaded to the team server.',
      );
    }
    if (body.sourceType !== 'manual' || body.autoExtracted)
      throw new AppError(422, 'invalid_source', '该入口仅用于手工维护记忆');
    const result = await upsertMemory(ctx, {
      ...body,
      teamId: actor.teamId, actorUserId: actor.userId, actorNodeId: actor.nodeId,
      isAdmin: actor.isAdmin, privateKnowledgeAllowed: actor.privateAllowed,
    });

    const statusCode =
      result.action === 'created' || result.action === 'kept_private'
        ? 201
        : 200;
    return reply.code(statusCode).send(result);
  });

  // 5. Git Diff Stale Check (User or Node auth)
  app.post('/api/v1/memories/stale-check', async (req, reply) => {
    const locale = getRequestLocale(req);
    const rawQuery = (req.query ?? {}) as Record<string, unknown>;
    const actor = await resolveUserOrNodeTeamAuth(req, ctx.db, ctx.config, {
      requestedTeamId:
        typeof rawQuery.teamId === 'string' ? rawQuery.teamId : null,
      minimumRole: 'member',
      roleDeniedMessage: tLocale(
        locale,
        'Viewers do not have permission to run memory stale checks',
        '查看者无权执行记忆过时检测',
      ),
    });

    const body = MemoryStaleCheckRequestSchema.parse(req.body);
    const result = await checkStaleMemories(ctx, {
      teamId: actor.teamId,
      actorUserId: actor.userId,
      privateAllowed: actor.privateAllowed,
      isAdmin: actor.isAdmin,
      projectId: body.projectId ?? null,
      gitRemote: body.gitRemote ?? null,
      changedPaths: body.changedPaths,
      deletedPaths: body.deletedPaths,
      markStale: body.markStale,
    });

    return reply.send(result);
  });

  // 6. Explicit Manual Create (strict 4-layer scope: private | project | department | company)
  app.post<{ Querystring: { teamId?: string } }>(
    '/api/v1/memories',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.query.teamId ?? null, req);
      assertTeamRole(
        team,
        'member',
        tServer(locale, 'memories.viewer_cannot_create'),
      );

      const body = CreateMemoryRequestSchema.parse(req.body);
      if (body.autoExtracted || (body.sourceType && body.sourceType !== 'manual'))
        throw new AppError(422, 'invalid_source', '该入口仅用于手工新增记忆');
      const canonicalScope = normalizeMemoryScope(body.scope, 'company');
      if (canonicalScope === 'private') {
        throw new AppError(
          400,
          'private_local_only',
          'Personal/private memories are stored locally on your device and are not uploaded to the team server.',
        );
      }
      const teamSettings = await getTeamSettings(ctx.db, team.id);
      const sanitizeOpts = { allowedEmailDomains: teamSettings.allowedEmailDomains };
      const findings: SecretFinding[] = [];
      const sanitizeText = (value: string): string => {
        const res = sanitizeKnowledgeText(value, sanitizeOpts);
        if (res.blocked) {
          findings.push(...res.secretFindings);
          return value;
        }
        return res.text;
      };
      const sanitizedTitle = sanitizeText(body.title.trim()).trim();
      const sanitizedSummaryInput =
        body.summary !== undefined && body.summary !== null && body.summary.trim()
          ? sanitizeText(body.summary.trim()).trim()
          : undefined;
      const sanitizedSummary = normalizeMemorySummary(sanitizedSummaryInput, sanitizedTitle);
      const sanitizedContent = sanitizeText(body.content.trim()).trim();
      const sanitizedTags = body.tags?.map((t) => sanitizeText(t).trim()).filter(Boolean);
      const sanitizedDomains = body.domains?.map((d) => sanitizeText(d).trim()).filter(Boolean);
      const sanitizedPaths = body.relatedPaths?.map((p) => sanitizeText(p).trim()).filter(Boolean);
      const sanitizedAliases = body.aliases?.map((a) => ({
        ...a,
        tag: sanitizeText(a.tag).trim(),
        alias: sanitizeText(a.alias).trim(),
      }));
      const sanitizedConditions = body.conditions?.map((c) => ({
        key: sanitizeText(c.key).trim(),
        value: sanitizeText(c.value).trim(),
      }));
      if (findings.length > 0) {
        return reply.code(422).send({
          error: 'secret_scan_failed',
          message: tServer(locale, 'memories.secret_detected_create'),
          findings,
        });
      }

      let projectId: string | null = null;
      let departmentId: string | null = null;

      if (canonicalScope === 'project') {
        if (!body.projectId) {
          throw new AppError(
            400,
            'project_id_required',
            tLocale(
              locale,
              'projectId is required for project-scoped memories',
              '项目级记忆必须指定所属 projectId',
            ),
          );
        }
        const [proj] = await ctx.db
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(eq(projects.id, body.projectId), eq(projects.teamId, team.id)),
          )
          .limit(1);
        if (!proj) {
          throw new AppError(
            404,
            'project_not_found',
            tLocale(locale, 'Project not found', '项目不存在'),
          );
        }
        projectId = proj.id;
      } else if (canonicalScope === 'department') {
        if (!body.departmentId) {
          throw new AppError(
            400,
            'department_id_required',
            tLocale(
              locale,
              'departmentId is required for department-scoped memories',
              '部门级记忆必须指定所属 departmentId',
            ),
          );
        }
        const [dept] = await ctx.db
          .select({ id: departments.id })
          .from(departments)
          .where(
            and(
              eq(departments.id, body.departmentId),
              eq(departments.teamId, team.id),
            ),
          )
          .limit(1);
        if (!dept) {
          throw new AppError(
            404,
            'department_not_found',
            tLocale(locale, 'Department not found', '部门不存在'),
          );
        }
        departmentId = dept.id;
      }

      const isAdmin = hasMinimumRole(team.role, 'admin');
      const result = await upsertMemory(ctx, {
        ...body,
        title: sanitizedTitle,
        summary: sanitizedSummary,
        content: sanitizedContent,
        ...(sanitizedTags !== undefined ? { tags: sanitizedTags } : {}),
        ...(sanitizedDomains !== undefined ? { domains: sanitizedDomains } : {}),
        ...(sanitizedPaths !== undefined ? { relatedPaths: sanitizedPaths } : {}),
        ...(sanitizedAliases !== undefined ? { aliases: sanitizedAliases } : {}),
        ...(sanitizedConditions !== undefined ? { conditions: sanitizedConditions } : {}),
        teamId: team.id,
        actorUserId: auth.user.id,
        isAdmin,
        projectId,
        departmentId,
        sourceType: body.sourceType ?? 'manual',
        autoExtracted: false,
      });
      if (!result.memory) return reply.code(422).send({ error: 'secret_scan_failed' });
      return reply.code(201).send({ memory: result.memory });
    },
  );

  // 7. Read single memory
  app.get<{ Params: { id: string }; Querystring: { manage?: string } }>(
    '/api/v1/memories/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const [row] = await ctx.db
        .select()
        .from(memories)
        .where(and(eq(memories.id, req.params.id), memoryAudienceFilter(auth.user.id)))
        .limit(1);

      if (!row) {
        throw new AppError(
          404,
          'memory_not_found',
          tServer(locale, 'memories.not_found'),
        );
      }
      const team = resolveTeamContext(auth, row.teamId, req);
      const userDeptIds = new Set(
        await getUserDepartmentIds(ctx.db, team.id, auth.user.id),
      );
      if (
        !canAccessMemoryRow(row, {
          teamId: team.id,
          userId: auth.user.id,
          privateAllowed: true,
          userDepartmentIds: userDeptIds,
          isAdmin: req.query.manage === '1' && hasMinimumRole(team.role, 'admin'),
        })
      ) {
        throw new AppError(
          403,
          'forbidden',
          row.scope === 'private'
            ? tServer(locale, 'memories.private_view_forbidden')
            : tLocale(
                locale,
                'You do not have permission to view this department memory',
                '无权查看该部门记忆',
              ),
        );
      }

      const memory = await serializeMemoryWithEvidence(ctx.db, row);
      if (row.scope !== 'private' && row.audienceSessionId === null && row.sourceType !== 'requirement_handoff') {
        memory.usage = await memoryUsage(ctx, team.id, row);
      }
      return reply.send({ memory });
    },
  );

  // 8. List memory revision history
  app.get<{ Params: { id: string }; Querystring: { manage?: string } }>(
    '/api/v1/memories/:id/revisions',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const [row] = await ctx.db
        .select()
        .from(memories)
        .where(and(eq(memories.id, req.params.id), memoryAudienceFilter(auth.user.id)))
        .limit(1);

      if (!row) {
        throw new AppError(
          404,
          'memory_not_found',
          tServer(locale, 'memories.not_found'),
        );
      }
      const team = resolveTeamContext(auth, row.teamId, req);
      const userDeptIds = new Set(
        await getUserDepartmentIds(ctx.db, team.id, auth.user.id),
      );
      if (
        !canAccessMemoryRow(row, {
          teamId: team.id,
          userId: auth.user.id,
          privateAllowed: true,
          userDepartmentIds: userDeptIds,
          isAdmin: req.query.manage === '1' && hasMinimumRole(team.role, 'admin'),
        })
      ) {
        throw new AppError(
          403,
          'forbidden',
          tServer(locale, 'memories.private_view_forbidden'),
        );
      }

      const revRows = await ctx.db
        .select({
          rev: memoryRevisions,
          actorDisplayName: users.displayName,
        })
        .from(memoryRevisions)
        .leftJoin(users, eq(memoryRevisions.actorUserId, users.id))
        .where(eq(memoryRevisions.memoryId, row.id))
        .orderBy(desc(memoryRevisions.version), desc(memoryRevisions.createdAt))
        .limit(100);

      return reply.send({
        memoryId: row.id,
        revisions: revRows.map((r) =>
          serializeMemoryRevision(r.rev, r.actorDisplayName),
        ),
      });
    },
  );

  // 9. Patch memory (with optimistic concurrency check, re-embedding, and revision)
  app.patch<{ Params: { id: string } }>(
    '/api/v1/memories/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const body = UpdateMemoryRequestSchema.parse(req.body);

      const [row] = await ctx.db
        .select()
        .from(memories)
        .where(and(eq(memories.id, req.params.id), memoryAudienceFilter(auth.user.id)))
        .limit(1);

      if (!row) {
        throw new AppError(
          404,
          'memory_not_found',
          tServer(locale, 'memories.not_found'),
        );
      }
      const team = resolveTeamContext(auth, row.teamId, req);
      const isAdmin = hasMinimumRole(team.role, 'admin');
      assertTeamRole(team, 'member');
      const currentScope = normalizeMemoryScope(row.scope, 'company');
      const userDeptIds = new Set(
        await getUserDepartmentIds(ctx.db, team.id, auth.user.id),
      );

      if (currentScope === 'private' && row.ownerUserId !== auth.user.id) {
        throw new AppError(
          403,
          'forbidden',
          tServer(locale, 'memories.private_edit_forbidden'),
        );
      }
      if (
        !canAccessMemoryRow(row, {
          teamId: team.id,
          userId: auth.user.id,
          privateAllowed: true,
          userDepartmentIds: userDeptIds,
          isAdmin,
        })
      ) {
        throw new AppError(
          403,
          'forbidden',
          tLocale(
            locale,
            'You do not have permission to modify this department memory',
            '无权修改该部门记忆',
          ),
        );
      }
      if (body.scope === 'private') {
        throw new AppError(
          400,
          'private_local_only',
          'Personal/private memories are stored locally on your device and cannot be stored on the team server.',
        );
      }
      if (body.locked !== undefined && body.locked !== row.locked && !isAdmin) {
        throw new AppError(
          403,
          'admin_only_lock',
          tLocale(
            locale,
            'Only team admins or owners can lock or unlock official memories',
            '仅团队管理员或所有者可以锁定或解锁官方制度记忆',
          ),
        );
      }
      if (row.locked && !isAdmin) {
        throw new AppError(
          403,
          'memory_locked',
          tLocale(
            locale,
            'This memory is locked by an administrator as an official policy',
            '该记忆已被管理员锁定为官方制度，仅管理员可修改',
          ),
        );
      }
      if (
        body.status === 'archived' &&
        row.status !== 'archived' &&
        row.ownerUserId !== auth.user.id &&
        !isAdmin
      ) {
        throw new AppError(
          403,
          'forbidden',
          tServer(locale, 'memories.team_delete_forbidden'),
        );
      }

      if (
        body.expectedVersion !== undefined &&
        body.expectedVersion !== row.version
      ) {
        throw new AppError(
          409,
          'version_conflict',
          tLocale(
            locale,
            `Memory version conflict: current version is v${row.version}, expected v${body.expectedVersion}`,
            `记忆版本冲突：当前版本为 v${row.version}，提交预期版本为 v${body.expectedVersion}`,
          ),
          { currentVersion: row.version },
        );
      }

      if (row.status === 'superseded') throw versionConflict();
      if (row.status === 'conflicted' && body.status === 'active' && !body.clearConflict && (!body.content?.trim() || body.expectedVersion === undefined))
        throw new AppError(422, 'resolution_required', '请提交裁决后的结论和版本');
      const teamSettings = await getTeamSettings(ctx.db, team.id);
      const sanitizeOpts = { allowedEmailDomains: teamSettings.allowedEmailDomains };
      const findings: SecretFinding[] = [];
      const sanitizeText = (value: string): string => {
        const res = sanitizeKnowledgeText(value, sanitizeOpts);
        if (res.blocked) {
          findings.push(...res.secretFindings);
          return value;
        }
        return res.text;
      };
      const nextTitle = sanitizeText(body.title?.trim() ?? row.title).trim();
      const sanitizedSummaryInput =
        body.summary !== undefined
          ? body.summary && body.summary.trim()
            ? sanitizeText(body.summary.trim()).trim()
            : ''
          : undefined;
      const previousDefaultSummary = normalizeMemorySummary(undefined, row.title);
      const nextSummary =
        sanitizedSummaryInput !== undefined
          ? normalizeMemorySummary(sanitizedSummaryInput, nextTitle)
          : row.summary && row.summary !== previousDefaultSummary
            ? normalizeMemorySummary(row.summary, nextTitle)
            : normalizeMemorySummary(undefined, nextTitle);
      const nextContent = sanitizeText(body.content?.trim() ?? row.content).trim();
      const sanitizedTags = body.tags?.map((t) => sanitizeText(t).trim()).filter(Boolean);
      const sanitizedDomains = body.domains?.map((d) => sanitizeText(d).trim()).filter(Boolean);
      const sanitizedPaths = body.relatedPaths?.map((p) => sanitizeText(p).trim()).filter(Boolean);
      const sanitizedAliases = body.aliases?.map((a) => ({
        ...a,
        tag: sanitizeText(a.tag).trim(),
        alias: sanitizeText(a.alias).trim(),
      }));
      const sanitizedConditions = body.conditions?.map((c) => ({
        key: sanitizeText(c.key).trim(),
        value: sanitizeText(c.value).trim(),
      }));
      const sanitizedChangeReason = body.changeReason?.trim()
        ? sanitizeText(body.changeReason.trim()).trim()
        : null;
      if (findings.length > 0) {
        return reply.code(422).send({
          error: 'secret_scan_failed',
          message: tServer(locale, 'memories.secret_detected_update'),
          findings,
        });
      }

      const nextScope =
        body.scope !== undefined
          ? normalizeMemoryScope(body.scope, currentScope)
          : currentScope;

      if (row.audienceSessionId && nextScope !== currentScope)
        throw new AppError(403, 'forbidden', '受限群组知识不可直接改变可见范围');
      if (nextScope === 'company' && currentScope !== 'company' && !isAdmin) {
        throw new AppError(
          403,
          'forbidden',
          tLocale(
            locale,
            'Only team admins or owners can move a memory to company scope',
            '仅团队管理员或所有者可将记忆移动至公司层',
          ),
        );
      }

      let nextProjectId: string | null = null;
      let nextDepartmentId: string | null = null;

      if (nextScope === 'project') {
        const candidateProjectId =
          body.projectId !== undefined ? body.projectId : row.projectId;
        if (!candidateProjectId) {
          throw new AppError(
            400,
            'project_id_required',
            tLocale(
              locale,
              'projectId is required for project-scoped memories',
              '项目级记忆必须指定所属 projectId',
            ),
          );
        }
        const [proj] = await ctx.db
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.id, candidateProjectId),
              eq(projects.teamId, team.id),
            ),
          )
          .limit(1);
        if (!proj) {
          throw new AppError(
            404,
            'project_not_found',
            tLocale(locale, 'Project not found', '项目不存在'),
          );
        }
        nextProjectId = proj.id;
      } else if (nextScope === 'department') {
        const candidateDeptId =
          body.departmentId !== undefined
            ? body.departmentId
            : row.departmentId;
        if (!candidateDeptId) {
          throw new AppError(
            400,
            'department_id_required',
            tLocale(
              locale,
              'departmentId is required for department-scoped memories',
              '部门级记忆必须指定所属 departmentId',
            ),
          );
        }
        const [dept] = await ctx.db
          .select({ id: departments.id })
          .from(departments)
          .where(
            and(
              eq(departments.id, candidateDeptId),
              eq(departments.teamId, team.id),
            ),
          )
          .limit(1);
        if (!dept) {
          throw new AppError(
            404,
            'department_not_found',
            tLocale(locale, 'Department not found', '部门不存在'),
          );
        }
        if (!isAdmin && !userDeptIds.has(dept.id)) {
          throw new AppError(
            403,
            'forbidden',
            tLocale(
              locale,
              'You do not belong to the target department',
              '您不属于目标部门，无权将记忆归属到该部门',
            ),
          );
        }
        nextDepartmentId = dept.id;
      }
      const vocab = await loadVocabulary(ctx.db, team.id);
      const rawTags = sanitizedTags ?? row.tags;
      const labels = vocab.normalize({ tags: rawTags, domains: sanitizedDomains ?? row.domains });
      const nextTags = labels.tags;
      const nextPaths =
        sanitizedPaths !== undefined
          ? normalizeUniqueStrings(sanitizedPaths, normalizeRepoPath)
          : row.relatedPaths;

      const contentChanged =
        nextTitle !== row.title ||
        nextContent !== row.content ||
        JSON.stringify(nextTags) !== JSON.stringify(row.tags) ||
        body.relatedPaths !== undefined;

      const nextVec = contentChanged
        ? await embedMemoryDocument({
            title: nextTitle,
            content: nextContent,
            tags: nextTags ?? [],
            relatedPaths: nextPaths ?? [],
          })
        : row.embeddingJson;

      const fields = classify({
        ...body,
        ...(sanitizedConditions !== undefined ? { conditions: sanitizedConditions } : {}),
        domains: labels.domains,
        aliases: (sanitizedAliases ?? row.aliases)
          .map(a => ({ ...a, tag: vocab.resolve(rawTags.includes(a.tag) ? 'tag' : 'domain', a.tag)?.name ?? a.tag })),
      }, nextTags, team.id, row);
      const nextStatus =
        body.status ??
        (body.clearConflict && row.status === 'conflicted' ? 'active' : row.status);
      const nextLocked = body.locked !== undefined ? body.locked : row.locked;
      const nextConflictNote = body.clearConflict ? null : row.conflictNote;
      const changedAnswer = nextContent !== row.content || (row.status === 'conflicted' && nextStatus === 'active');
      let changeAction: MemoryRevisionAction = 'updated';
      if (body.locked !== undefined && body.locked !== row.locked) {
        changeAction = body.locked ? 'locked' : 'unlocked';
      } else if (body.clearConflict && row.conflictNote) {
        changeAction = 'resolved_conflict';
      } else if (nextStatus === 'archived' && row.status !== 'archived') {
        changeAction = 'archived';
      } else if (nextStatus === 'stale' && row.status !== 'stale') {
        changeAction = 'marked_stale';
      } else if (nextStatus === 'superseded') {
        throw new AppError(422, 'missing_target', '请通过知识合并操作指定替代关系');
      } else if (nextStatus === 'active' && row.status !== 'active') {
        changeAction = 'restored';
      }

      const updated = await ctx.db.transaction(async (tx) => {
        if (changedAnswer) {
          const starts = body.validFrom && fields.validFrom?.getTime() !== row.validFrom?.getTime() ? new Date(body.validFrom) : new Date();
          if (fields.validUntil && fields.validUntil <= starts) throw new AppError(422, 'invalid_interval', '失效时间须晚于新版本生效时间');
          await retainPreviousAnswer(tx, row, starts);
          fields.validFrom = starts;
        }
        const result = await updateFact(tx, row, {
          ...fields, title: nextTitle, summary: nextSummary, content: nextContent, tags: nextTags, relatedPaths: nextPaths,
          projectId: nextProjectId, departmentId: nextDepartmentId, scope: nextScope,
          category: body.category ?? row.category, status: nextStatus,
          locked: nextLocked, conflictNote: nextConflictNote,
          confidence: body.confidence ?? row.confidence, embeddingJson: nextVec,
          ...(changedAnswer ? { corroborationCount: 1, lastVerifiedAt: new Date() } : {}),
        }, auth.user.id, changeAction, sanitizedChangeReason);
        if (changedAnswer) await recordManualEvidence(tx, result, auth.user.id);
        return result;
      });
      if (contentChanged && nextVec) await syncMemoryPgVector(ctx, updated.id, nextVec);
      return reply.send({ memory: serializeMemory(updated) });
    },
  );

  // 9b. True Rollback to prior revision from memory_revisions (increments version & notifies)
  app.post<{ Params: { id: string } }>(
    '/api/v1/memories/:id/rollback',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const body = MemoryRollbackRequestSchema.parse(req.body ?? {});

      const [row] = await ctx.db
        .select()
        .from(memories)
        .where(and(eq(memories.id, req.params.id), memoryAudienceFilter(auth.user.id)))
        .limit(1);

      if (!row) {
        throw new AppError(404, 'memory_not_found', tServer(locale, 'memories.not_found'));
      }
      const team = resolveTeamContext(auth, row.teamId, req);
      const isAdmin = hasMinimumRole(team.role, 'admin');
      assertTeamRole(team, 'member');
      const userDeptIds = new Set(await getUserDepartmentIds(ctx.db, team.id, auth.user.id));

      if (
        !canAccessMemoryRow(row, {
          teamId: team.id,
          userId: auth.user.id,
          privateAllowed: true,
          userDepartmentIds: userDeptIds,
          isAdmin,
        })
      ) {
        throw new AppError(
          403,
          'forbidden',
          tLocale(locale, 'You do not have permission to roll back this memory', '无权回滚该记忆'),
        );
      }
      if (row.status === 'superseded') throw versionConflict();

      const teamSettings = await getTeamSettings(ctx.db, team.id);
      const sanitizedReasonRes = body.reason?.trim()
        ? sanitizeKnowledgeText(body.reason.trim(), {
            allowedEmailDomains: teamSettings.allowedEmailDomains,
          })
        : null;
      if (sanitizedReasonRes?.blocked) {
        return reply.code(422).send({
          error: 'secret_scan_failed',
          message: tServer(locale, 'memories.secret_detected_update'),
          findings: sanitizedReasonRes.secretFindings,
        });
      }
      const sanitizedReason = sanitizedReasonRes?.text.trim() ?? '';

      // Special non-admin exemption on locked official memories:
      // allow the author of the latest `flagged_conflict` note to undo ONLY their own conflict note
      // (clearing conflictNote back to null without mutating official content or locked status).
      let conflictOnlySelfUndo = false;
      if (row.locked && !isAdmin) {
        const [latestRev] = await ctx.db
          .select()
          .from(memoryRevisions)
          .where(
            and(
              eq(memoryRevisions.memoryId, row.id),
              eq(memoryRevisions.version, row.version),
            ),
          )
          .limit(1);
        const targetMatchesPrev =
          body.targetVersion === undefined || body.targetVersion === row.version - 1;
        if (
          latestRev &&
          latestRev.changeAction === 'flagged_conflict' &&
          latestRev.actorUserId === auth.user.id &&
          targetMatchesPrev
        ) {
          conflictOnlySelfUndo = true;
        } else {
          throw new AppError(
            403,
            'memory_locked',
            tLocale(locale, 'Locked official memories can only be rolled back by admins', '已锁定的官方制度记忆仅管理员可回滚'),
          );
        }
      }

      const [targetRev] =
        body.targetVersion !== undefined
          ? await ctx.db
              .select()
              .from(memoryRevisions)
              .where(
                and(
                  eq(memoryRevisions.memoryId, row.id),
                  eq(memoryRevisions.version, body.targetVersion),
                ),
              )
              .limit(1)
          : await ctx.db
              .select()
              .from(memoryRevisions)
              .where(
                and(
                  eq(memoryRevisions.memoryId, row.id),
                  lt(memoryRevisions.version, row.version),
                ),
              )
              .orderBy(desc(memoryRevisions.version))
              .limit(1);

      if (!targetRev) {
        throw new AppError(
          404,
          'revision_not_found',
          tLocale(locale, 'Target memory revision not found', '未找到可回滚的历史版本'),
        );
      }
      if (
        !conflictOnlySelfUndo &&
        targetRev.status === 'archived' &&
        row.ownerUserId !== auth.user.id &&
        !isAdmin
      ) {
        throw new AppError(
          403,
          'forbidden',
          tServer(locale, 'memories.team_delete_forbidden'),
        );
      }

      const nextVec = conflictOnlySelfUndo
        ? row.embeddingJson
        : await embedMemoryDocument({
            title: targetRev.title,
            content: targetRev.content,
            tags: targetRev.tags ?? [],
            relatedPaths: targetRev.relatedPaths ?? [],
          });

      const updated = await ctx.db.transaction(async (tx) => {
        const patchValues = conflictOnlySelfUndo
          ? { conflictNote: null }
          : {
              title: targetRev.title,
              summary: targetRev.summary ?? normalizeMemorySummary(undefined, targetRev.title),
              content: targetRev.content,
              tags: targetRev.tags ?? [],
              relatedPaths: targetRev.relatedPaths ?? [],
              domains: targetRev.domains,
              aliases: targetRev.aliases,
              conceptIds: targetRev.conceptIds,
              conditions: targetRev.conditions,
              factKind: targetRev.factKind,
              validFrom: targetRev.validFrom,
              validUntil: targetRev.validUntil,
              status: targetRev.status === 'superseded' ? ('active' as const) : targetRev.status,
              confidence: targetRev.confidence,
              corroborationCount: targetRev.corroborationCount,
              conflictNote: null,
              lastVerifiedAt: new Date(),
              embeddingJson: nextVec,
            };
        const result = await updateFact(
          tx,
          row,
          patchValues,
          auth.user.id,
          'rolled_back',
          sanitizedReason ||
            (conflictOnlySelfUndo
              ? `Withdrew own conflict note (v${row.version} -> v${targetRev.version})`
              : `Rolled back to v${targetRev.version}`),
        );
        if (!conflictOnlySelfUndo && result.content !== row.content) {
          await recordManualEvidence(tx, result, auth.user.id);
        }
        if (row.scope !== 'private') {
          await writeAuditLog(tx, {
            teamId: team.id,
            actorUserId: auth.user.id,
            action: 'memory.rolled_back',
            resourceType: 'memory',
            resourceId: row.id,
            metadata: {
              scope: row.scope,
              title: result.title,
              fromVersion: row.version,
              targetVersion: targetRev.version,
              newVersion: result.version,
              ...(conflictOnlySelfUndo ? { conflictOnlySelfUndo: true } : {}),
            },
          });
        }
        return result;
      });

      if (!conflictOnlySelfUndo && nextVec) {
        await syncMemoryPgVector(ctx, updated.id, nextVec);
      }
      return reply.send({
        memory: serializeMemory(updated),
        rolledBackFromVersion: row.version,
        restoredVersion: targetRev.version,
      });
    },
  );

  // 10. Verify / mark stale / restore memory
  app.post<{ Params: { id: string } }>(
    '/api/v1/memories/:id/verify',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const body = MemoryVerifyRequestSchema.parse(req.body ?? {});

      const [row] = await ctx.db
        .select()
        .from(memories)
        .where(and(eq(memories.id, req.params.id), memoryAudienceFilter(auth.user.id)))
        .limit(1);

      if (!row) {
        throw new AppError(
          404,
          'memory_not_found',
          tServer(locale, 'memories.not_found'),
        );
      }
      const team = resolveTeamContext(auth, row.teamId, req);
      assertTeamRole(
        team,
        'member',
        tLocale(
          locale,
          'Viewers do not have permission to verify memories',
          '查看者无权验证记忆',
        ),
      );
      const userDeptIds = new Set(
        await getUserDepartmentIds(ctx.db, team.id, auth.user.id),
      );
      if (
        !canAccessMemoryRow(row, {
          teamId: team.id,
          userId: auth.user.id,
          privateAllowed: true,
          userDepartmentIds: userDeptIds,
          isAdmin: hasMinimumRole(team.role, 'admin'),
        })
      ) {
        throw new AppError(
          403,
          'forbidden',
          row.scope === 'private'
            ? tServer(locale, 'memories.private_edit_forbidden')
            : tLocale(
                locale,
                'You do not have permission to verify this department memory',
                '无权验证该部门记忆',
              ),
        );
      }

      const isAdmin = hasMinimumRole(team.role, 'admin');
      if (row.locked && !isAdmin) {
        throw new AppError(
          403,
          'memory_locked',
          tLocale(
            locale,
            'Locked official memories can only be modified by admins',
            '已锁定的官方制度记忆仅管理员可修改',
          ),
        );
      }
      if (row.ownerUserId !== auth.user.id && !isAdmin)
        throw new AppError(403, 'forbidden', '仅作者或管理员可确认知识');
      if (row.status === 'superseded' || (row.status === 'conflicted' && (!body.status || body.status === 'active')))
        throw new AppError(409, 'resolution_required', '需要先核实并修订结论');
      const nextStatus = body.status ?? 'active';
      const defaultDelta =
        nextStatus === 'active' ? 0.15 : nextStatus === 'stale' ? -0.15 : 0;
      const delta = body.confidenceDelta ?? defaultDelta;
      const nextConfidence = Number(
        Math.max(0.05, Math.min(1.0, row.confidence + delta)).toFixed(4),
      );
      const now = new Date();

      const changeAction: MemoryRevisionAction =
        nextStatus === 'stale'
          ? 'marked_stale'
          : nextStatus === 'archived'
            ? 'archived'
            : row.status !== 'active'
              ? 'restored'
              : 'updated';

      const teamSettings = await getTeamSettings(ctx.db, team.id);
      const verifyReasonRes = body.reason?.trim()
        ? sanitizeKnowledgeText(body.reason.trim(), {
            allowedEmailDomains: teamSettings.allowedEmailDomains,
          })
        : null;
      if (verifyReasonRes?.blocked) {
        return reply.code(422).send({
          error: 'secret_scan_failed',
          message: tServer(locale, 'memories.secret_detected_update'),
          findings: verifyReasonRes.secretFindings,
        });
      }
      const sanitizedVerifyReason = verifyReasonRes?.text.trim() || null;

      const updated = await ctx.db.transaction(async tx => {
        const result = await updateFact(tx, row, { status: nextStatus, confidence: nextConfidence,
          lastVerifiedAt: nextStatus === 'active' ? now : row.lastVerifiedAt,
        }, auth.user.id, changeAction, sanitizedVerifyReason);
        if (nextStatus === 'active' && row.status === 'stale') {
          await recordManualEvidence(tx, result, auth.user.id);
        } else if (body.status === 'active' && row.status === 'active' && row.sourceType === 'auto_promoted' &&
            row.scope !== 'private' && (!row.validFrom || row.validFrom <= now) &&
            (!row.validUntil || row.validUntil > now)) {
          // The revision records who confirmed the summary. Keep its original
          // receipt so withdrawal still removes support for the shared answer.
          await tx.update(memoryEvidence).set({ verified: true }).where(and(
            eq(memoryEvidence.memoryId, result.id), eq(memoryEvidence.kind, 'memory'),
            eq(memoryEvidence.relation, 'promoted'), eq(memoryEvidence.verified, false),
            isNull(memoryEvidence.withdrawnAt), isNull(memoryEvidence.retiredAt),
          ));
        }
        return result;
      });
      if (updated.scope !== 'private') {
        await writeAuditLog(ctx.db, {
          teamId: team.id,
          actorUserId: auth.user.id,
          action: 'memory.verified',
          resourceType: 'memory',
          resourceId: updated.id,
          metadata: {
            status: updated.status,
            confidence: updated.confidence,
            reason: sanitizedVerifyReason,
          },
        });
      }

      return reply.send({ memory: serializeMemory(updated) });
    },
  );

  // 11. Manual Promote (private/project -> department, or project/department -> company)
  app.post<{ Params: { id: string } }>(
    '/api/v1/memories/:id/promote',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const body = MemoryPromoteRequestSchema.parse(req.body);

      const [source] = await ctx.db
        .select()
        .from(memories)
        .where(and(eq(memories.id, req.params.id), memoryAudienceFilter(auth.user.id)))
        .limit(1);

      if (!source) {
        throw new AppError(
          404,
          'memory_not_found',
          tServer(locale, 'memories.not_found'),
        );
      }
      if (source.audienceSessionId || source.status !== 'active')
        throw new AppError(403, 'forbidden', '仅可发布当前有效且不受群限制的知识');
      const team = resolveTeamContext(auth, source.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          body.targetScope === 'company'
            ? 'Only team admins or owners can manually promote memories to company scope'
            : 'Viewers do not have permission to promote memories',
          body.targetScope === 'company'
            ? '仅团队管理员或所有者可手动将记忆晋升至公司层'
            : '查看者无权晋升记忆',
        ),
      );
      const isAdmin = hasMinimumRole(team.role, 'admin');
      const userDeptIds = new Set(
        await getUserDepartmentIds(ctx.db, team.id, auth.user.id),
      );
      if (
        !canAccessMemoryRow(source, {
          teamId: team.id,
          userId: auth.user.id,
          privateAllowed: true,
          userDepartmentIds: userDeptIds,
          isAdmin,
        })
      ) {
        throw new AppError(
          403,
          'forbidden',
          source.scope === 'private'
            ? tServer(locale, 'memories.private_view_forbidden')
            : tLocale(
                locale,
                'You do not have permission to promote this department memory',
                '无权晋升该部门记忆',
              ),
        );
      }

      let targetDepartmentId: string | null = null;
      if (body.targetScope === 'department') {
        if (!body.targetDepartmentId) {
          throw new AppError(
            400,
            'department_id_required',
            tLocale(
              locale,
              'targetDepartmentId is required when promoting to department scope',
              '晋升至部门层必须指定 targetDepartmentId',
            ),
          );
        }
        const [dept] = await ctx.db
          .select({ id: departments.id })
          .from(departments)
          .where(
            and(
              eq(departments.id, body.targetDepartmentId),
              eq(departments.teamId, team.id),
            ),
          )
          .limit(1);
        if (!dept) {
          throw new AppError(
            404,
            'department_not_found',
            tLocale(locale, 'Department not found', '部门不存在'),
          );
        }
        if (!isAdmin && !userDeptIds.has(dept.id)) {
          throw new AppError(
            403,
            'forbidden',
            tLocale(
              locale,
              'You do not belong to the target department',
              '您不属于目标部门，无权晋升至该部门',
            ),
          );
        }
        targetDepartmentId = dept.id;
      }

      const teamSettings = await getTeamSettings(ctx.db, team.id);
      const sanitizeOpts = { allowedEmailDomains: teamSettings.allowedEmailDomains };
      const promoteFindings: SecretFinding[] = [];
      const sanitizePromote = (value: string): string => {
        const res = sanitizeKnowledgeText(value, sanitizeOpts);
        if (res.blocked) {
          promoteFindings.push(...res.secretFindings);
          return value;
        }
        return res.text;
      };
      const promotedTitle = sanitizePromote(source.title).trim();
      const promotedContent = sanitizePromote(source.content).trim();
      const promotedTags = (source.tags ?? []).map((t) => sanitizePromote(t).trim()).filter(Boolean);
      const promotedDomains = (source.domains ?? []).map((d) => sanitizePromote(d).trim()).filter(Boolean);
      const promotedAliases = (source.aliases ?? []).map((a) => ({
        ...a,
        tag: sanitizePromote(a.tag).trim(),
        alias: sanitizePromote(a.alias).trim(),
      }));
      const promotedConditions = (source.conditions ?? []).map((c) => ({
        key: sanitizePromote(c.key).trim(),
        value: sanitizePromote(c.value).trim(),
      }));
      const promotedReason = body.reason?.trim()
        ? sanitizePromote(body.reason.trim()).trim()
        : null;
      if (promoteFindings.length > 0) {
        return reply.code(422).send({
          error: 'secret_scan_failed',
          message: tServer(locale, 'memories.secret_detected_create'),
          findings: promoteFindings,
        });
      }

      const vec = await embedMemoryDocument({
        title: promotedTitle,
        content: promotedContent,
        tags: promotedTags,
        relatedPaths: [],
      });

      const promoted = await ctx.db.transaction(async tx => {
        const [current] = await tx.select().from(memories).where(and(eq(memories.id, source.id), eq(memories.version, source.version))).for('share');
        if (!current) throw versionConflict();
        const published = await insertMemoryWithShortId(tx, {
          ...classificationSnapshot(source),
          domains: promotedDomains,
          aliases: promotedAliases,
          conditions: promotedConditions,
          parentMemoryId: null,
          teamId: team.id,
          ownerUserId: auth.user.id,
          scope: body.targetScope,
          projectId: null,
          departmentId: targetDepartmentId,
          category: source.category,
          status: 'active',
          title: promotedTitle,
          content: promotedContent,
          tags: promotedTags,
          confidence: Number(Math.min(0.95, Math.max(source.confidence, 0.85)).toFixed(4)),
          corroborationCount: source.corroborationCount,
          relatedPaths: [],
          version: 1,
          autoExtracted: false,
          sourceType: 'manual',
          promotedFromIds: [source.id],
          sourceSessionId: source.sourceSessionId,
          sourceTaskId: source.sourceTaskId,
          sourceRequirementId: source.sourceRequirementId,
          sourceNodeId: source.sourceNodeId,
          lastVerifiedAt: new Date(),
          embeddingJson: vec,
        });

        await recordMemoryRevision(tx, published, 'promoted', auth.user.id, promotedReason);
        await tx.insert(memoryEvidence).values({
          id: newId(), teamId: team.id, actorUserId: auth.user.id, memoryId: published.id, memoryVersion: 1,
          origin: source.id, kind: 'memory', sourceId: source.id, version: String(source.version),
          quote: promotedContent.slice(0, 2000), relation: 'promoted', verified: true,
        });
        return published;
      });
      await syncMemoryPgVector(ctx, promoted.id, vec);

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        action: 'memory.promoted',
        resourceType: 'memory',
        resourceId: promoted.id,
        metadata: {
          sourceMemoryId: source.id,
          fromScope: source.scope,
          toScope: promoted.scope,
          targetDepartmentId,
        },
      });

      return reply.code(201).send({
        memory: serializeMemory(promoted),
        sourceMemoryId: source.id,
      });
    },
  );

  // 12. Delete memory
  app.post<{ Params: { id: string } }>('/api/v1/memories/:id/withdraw', async (req, reply) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const body = z.object({ evidenceId: z.string().min(1), action: z.enum(['delete', 'private']) }).parse(req.body);
    const [targetMem] = await ctx.db
      .select({ teamId: memories.teamId })
      .from(memories)
      .where(eq(memories.id, req.params.id))
      .limit(1);
    const team = resolveTeamContext(auth, targetMem?.teamId ?? null, req);
    assertTeamRole(team, 'member');
    await withdrawEvidence(
      ctx,
      team.id,
      auth.user.id,
      req.params.id,
      body.evidenceId,
      body.action,
      hasMinimumRole(team.role, 'admin'),
    );
    return reply.send({ ok: true });
  });

  app.delete<{ Params: { id: string } }>(
    '/api/v1/memories/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const [row] = await ctx.db
        .select()
        .from(memories)
        .where(and(eq(memories.id, req.params.id), memoryAudienceFilter(auth.user.id)))
        .limit(1);

      if (!row) {
        throw new AppError(
          404,
          'memory_not_found',
          tServer(locale, 'memories.not_found'),
        );
      }
      const team = resolveTeamContext(auth, row.teamId, req);
      assertTeamRole(team, 'member');
      const isAdmin = hasMinimumRole(team.role, 'admin');
      const scope = normalizeMemoryScope(row.scope, 'company');
      if (row.status === 'superseded') throw versionConflict();
      if (row.locked && !isAdmin) {
        throw new AppError(
          403,
          'memory_locked',
          tLocale(
            locale,
            'Locked official memories can only be archived by admins',
            '已锁定的官方制度记忆仅管理员可归档',
          ),
        );
      }
      if (scope === 'department' && !isAdmin &&
          !(await getUserDepartmentIds(ctx.db, team.id, auth.user.id)).includes(row.departmentId ?? ''))
        throw new AppError(403, 'forbidden', '当前成员无权修改该部门知识');
      if (scope === 'private' && row.ownerUserId !== auth.user.id) {
        throw new AppError(
          403,
          'forbidden',
          tServer(locale, 'memories.private_delete_forbidden'),
        );
      }
      if (
        scope !== 'private' &&
        row.ownerUserId !== auth.user.id &&
        !isAdmin
      ) {
        throw new AppError(
          403,
          'forbidden',
          tServer(locale, 'memories.team_delete_forbidden'),
        );
      }

      await ctx.db.transaction(tx => updateFact(tx, row, { status: 'archived' },
        auth.user.id, 'archived', 'Removed from active knowledge'));
      if (row.scope !== 'private') {
        await writeAuditLog(ctx.db, {
          teamId: team.id,
          actorUserId: auth.user.id,
          action: 'memory.deleted',
          resourceType: 'memory',
          resourceId: row.id,
          metadata: { scope: row.scope, title: row.title },
        });
      }

      return reply.send({ ok: true });
    },
  );
}
