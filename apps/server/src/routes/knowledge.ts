import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { and, desc, eq, inArray, isNotNull, ne, or, sql } from 'drizzle-orm';
import { KnowledgeTermSchema, scanKnowledgeSecrets, type KnowledgeChange } from '@tboat/protocol';
import { departments, knowledgeTerms, memories, projects, skills, skillVersions } from '../db/schema.js';
import { AppError, assertTeamRole, requireUserAuth, resolveTeamContext, writeAuditLog } from '../lib/auth.js';
import { newId } from '../lib/crypto.js';
import type { ServerContext } from '../lib/context.js';
import { resolveMcpActorContext } from '../mcp-gateway/index.js';
import {
  GetMemoriesArgsShape,
  ListMemorySummariesArgsShape,
  ReadSkillArgsShape,
  SaveMemoryArgsShape,
  SaveSkillArgsShape,
  SearchMemoryArgsShape,
  SearchSkillArgsShape,
  UpdateMemoryArgsShape,
  UpdateSkillArgsShape,
} from '../mcp-gateway/team-knowledge-tools.js';
import { memoryCollectionFilter, visibleMemoryFilter } from '../services/memory-search.js';
import { activePublishedSkill, publishedVersion, visibleSkillFilter } from '../services/skill-access.js';
import { knowledgeCatalog, unique, vocabulary } from '../services/knowledge.js';
import { executeTeamMemoryAction } from '../services/team-memory-service.js';
import { executeTeamSkillAction } from '../services/team-skill-service.js';

export async function registerKnowledgeRoutes(app: FastifyInstance, ctx: ServerContext) {
  type Query = { teamId?: string; manage?: string };
  async function identity(req: FastifyRequest<{ Querystring: Query }>, manage: boolean) {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, req.query.teamId ?? null, req);
    if (manage) assertTeamRole(team, 'admin');
    return { teamId: team.id, userId: auth.user.id };
  }

  app.get<{ Querystring: Query }>('/api/v1/knowledge/catalog', async req => {
    const manage = req.query.manage === '1';
    const { teamId, userId } = await identity(req, manage);
    return knowledgeCatalog(ctx.db, teamId, userId, manage);
  });

  app.get<{ Querystring: Query }>('/api/v1/knowledge/updates', async req => {
    const actor = await identity(req, false);
    const limit = 50;
    const now = new Date();
    const visible = await visibleMemoryFilter(ctx, { ...actor, privateAllowed: false });
    // Draft activity must not move an existing publication to the top of the feed.
    const skillTime = sql<Date>`case when ${skills.status} <> 'active' then ${skills.updatedAt}
      else coalesce(${skillVersions.publishedAt}, ${skillVersions.createdAt}) end`.mapWith(skills.updatedAt);
    const memoryTime = sql<Date>`greatest(${memories.updatedAt},
      case when ${memories.validUntil} <= now() then ${memories.validUntil} end,
      case when ${memories.validFrom} <= now() then ${memories.validFrom} end)`.mapWith(memories.updatedAt);
    const [facts, workflows] = await Promise.all([
      ctx.db.select({
        id: memories.id, title: memories.title, scope: memories.scope, departmentId: memories.departmentId,
        version: memories.version, status: memories.status, validUntil: memories.validUntil, at: memoryTime,
      }).from(memories).where(and(visible, memoryCollectionFilter({ sharedOnly: true }),
        ne(memories.status, 'superseded'),
        or(sql`${memories.validFrom} is null`, sql`${memories.validFrom} <= now()`),
      )).orderBy(desc(memoryTime), memories.id).limit(limit),
      ctx.db.select({
        id: skills.id, title: skills.name, departmentId: skills.departmentId, version: skillVersions.version,
        available: sql<boolean>`${activePublishedSkill(ctx.db)}`, at: skillTime,
      }).from(skills).innerJoin(skillVersions, publishedVersion).where(and(
        visibleSkillFilter({ ...actor, privateAllowed: true, allowDepartmentSkills: true }),
        eq(skills.scope, 'team'), isNotNull(skills.publishedVersion),
      )).orderBy(desc(skillTime), skills.id).limit(limit),
    ]);
    const entries: KnowledgeChange[] = [];
    for (const { status, validUntil, scope, at, ...item } of facts) {
      if (scope === 'private') continue;
      entries.push({ ...item, scope, kind: 'memory', updatedAt: at.toISOString(),
        state: validUntil && validUntil <= now ? 'unavailable' : status === 'conflicted' ? 'conflicted'
          : status !== 'active' ? 'unavailable' : item.version === 1 ? 'published' : 'updated' });
    }
    for (const { available, at, ...item } of workflows) {
      entries.push({ ...item, scope: item.departmentId ? 'department' : 'team', kind: 'skill',
        updatedAt: at.toISOString(), state: !available ? 'unavailable' : item.version === 1 ? 'published' : 'updated' });
    }
    return { entries: entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit) };
  });

  for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
    app.route<{ Params: { id?: string }; Querystring: Query }>({
      method, url: '/api/v1/knowledge/terms' + (method === 'POST' ? '' : '/:id'),
      handler: async req => {
        const { teamId, userId } = await identity(req, true);
        const id = req.params.id ?? newId();
        const term = method === 'DELETE' ? null : KnowledgeTermSchema.parse(req.body);
        return ctx.db.transaction(async tx => {
          // Names and aliases share a namespace within each kind, even across concurrent edits.
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'terms:' + teamId},0))`);
          const rows = await tx.select().from(knowledgeTerms).where(eq(knowledgeTerms.teamId, teamId));
          const current = rows.find(r => r.id === id);
          if (!current && method !== 'POST') throw new AppError(404, 'missing_term', '词条不存在');
          if (!term) {
            await tx.delete(knowledgeTerms).where(eq(knowledgeTerms.id, id));
          } else {
            if (current && term.kind !== current.kind) throw new AppError(422, 'wrong_kind', '不能更改词条类型');
            const aliases = unique([...term.aliases, ...(current ? [current.name] : [])])
              .filter(a => a.toLowerCase() !== term.name.toLowerCase());
            const names = [term.name, ...aliases];
            if (aliases.length > 40 || (term.kind === 'tag' && names.some(a => a.length > 50)))
              throw new AppError(422, 'invalid_term', '标签最多 50 字，每个词条最多 40 个别名');
            if (scanKnowledgeSecrets(names.join('\n')).length) throw new AppError(422, 'secret_scan_failed', '请移除敏感信息');
            const vocab = vocabulary(rows.filter(row => row.id !== id));
            if (names.some(a => vocab.resolve(term.kind, a)))
              throw new AppError(409, 'duplicate_term', '名称或别名已被其他词条使用');
            const departmentIds = unique(term.departmentIds), projectIds = unique(term.projectIds);
            if (term.kind === 'tag' && (departmentIds.length || projectIds.length))
              throw new AppError(422, 'invalid_binding', '只有业务领域可以关联项目和部门');
            for (const [table, ids] of [[departments, departmentIds], [projects, projectIds]] as const) {
              if (!ids.length) continue;
              const matched = await tx.select({ id: table.id }).from(table)
                .where(and(eq(table.teamId, teamId), inArray(table.id, ids))).for('share');
              if (matched.length !== ids.length) throw new AppError(422, 'invalid_binding', '项目或部门不属于当前团队');
            }
            const fields = { ...term, aliases, departmentIds, projectIds };
            if (current) await tx.update(knowledgeTerms).set(fields).where(eq(knowledgeTerms.id, id));
            else await tx.insert(knowledgeTerms).values({ id, teamId, ...fields });
          }
          await writeAuditLog(tx, { teamId, actorUserId: userId, action: 'knowledge.term_' + method.toLowerCase(),
            resourceType: 'knowledge_term', resourceId: id });
          return { ok: true, id };
        });
      },
    });
  }

  // Option A authenticated JSON proxy endpoints for Desktop's localhost `tboat-memory` & `tboat-skill` router.
  // Accepts the exact `Authorization: Bearer <workSessionToken>` used by `/mcp` and enforces defense-in-depth
  // rejection of `scope: 'personal' | 'private'` so personal data NEVER lands on the enterprise server.
  const memoryProxyBodySchema = z.object({
    tool: z.enum([
      'search_memory',
      'list_memory_summaries',
      'get_memories',
      'save_memory',
      'update_memory',
    ]),
    args: z.record(z.unknown()).default({}),
  });
  const searchMemoryProxyArgs = z.object(SearchMemoryArgsShape);
  const listMemorySummariesProxyArgs = z.object(ListMemorySummariesArgsShape);
  const getMemoriesProxyArgs = z.object(GetMemoriesArgsShape);
  const saveMemoryProxyArgs = z.object(SaveMemoryArgsShape);
  const updateMemoryProxyArgs = z.object(UpdateMemoryArgsShape);

  app.post('/api/v1/knowledge/proxy/memory', async (req, reply) => {
    const resolved = await resolveMcpActorContext(ctx, req);
    const parsedBody = memoryProxyBodySchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return reply.send({
        isError: true,
        data: { error: 'invalid_params', message: parsedBody.error.issues[0]?.message ?? 'Invalid proxy payload' },
      });
    }
    const { tool, args } = parsedBody.data;
    const rawScope = typeof args.scope === 'string' ? args.scope.trim().toLowerCase() : '';
    if (rawScope === 'personal' || rawScope === 'private') {
      return reply.send({
        isError: true,
        data: {
          error: 'private_local_only',
          message: 'Personal/private memories must stay local on device and are never stored on the enterprise server.',
        },
      });
    }

    if (tool === 'search_memory') {
      const check = searchMemoryProxyArgs.safeParse(args);
      if (!check.success) {
        return reply.send({
          isError: true,
          data: { error: 'invalid_params', message: check.error.issues[0]?.message ?? 'Invalid search_memory args' },
        });
      }
      const outcome = await executeTeamMemoryAction(resolved.actorCtx, { action: 'search', ...check.data });
      return reply.send(outcome);
    }

    if (tool === 'list_memory_summaries') {
      const check = listMemorySummariesProxyArgs.safeParse(args);
      if (!check.success) {
        const tagsMissingOrEmpty =
          args.tags === undefined ||
          (Array.isArray(args.tags) &&
            args.tags.every((t) => typeof t === 'string' && t.trim().length === 0));
        const onlyTagIssue = check.error.issues.every((issue) => issue.path[0] === 'tags');
        if (tagsMissingOrEmpty && onlyTagIssue) {
          return reply.send({
            isError: true,
            data: {
              error: 'tags_required',
              message:
                'At least 1 tag is required. Pick relevant tags from the Turn-1 Knowledge Network (full-scope listing without tags is disabled).',
            },
          });
        }
        return reply.send({
          isError: true,
          data: {
            error: 'invalid_params',
            message: check.error.issues[0]?.message ?? 'Invalid list_memory_summaries args',
          },
        });
      }
      const outcome = await executeTeamMemoryAction(resolved.actorCtx, {
        action: 'list_summaries',
        ...check.data,
      });
      return reply.send(outcome);
    }

    if (tool === 'get_memories') {
      const check = getMemoriesProxyArgs.safeParse(args);
      if (!check.success) {
        return reply.send({
          isError: true,
          data: { error: 'invalid_params', message: check.error.issues[0]?.message ?? 'Invalid get_memories args' },
        });
      }
      const outcome = await executeTeamMemoryAction(resolved.actorCtx, { action: 'get', ...check.data });
      return reply.send(outcome);
    }

    if (tool === 'save_memory') {
      const check = saveMemoryProxyArgs.safeParse(args);
      if (!check.success) {
        return reply.send({
          isError: true,
          data: { error: 'invalid_params', message: check.error.issues[0]?.message ?? 'Invalid save_memory args' },
        });
      }
      const outcome = await executeTeamMemoryAction(resolved.actorCtx, { action: 'add', ...check.data });
      return reply.send(outcome);
    }

    const check = updateMemoryProxyArgs.safeParse(args);
    if (!check.success) {
      return reply.send({
        isError: true,
        data: { error: 'invalid_params', message: check.error.issues[0]?.message ?? 'Invalid update_memory args' },
      });
    }
    const outcome = await executeTeamMemoryAction(resolved.actorCtx, check.data);
    return reply.send(outcome);
  });

  const skillProxyBodySchema = z.object({
    tool: z.enum(['search_skill', 'read_skill', 'save_skill', 'update_skill']),
    args: z.record(z.unknown()).default({}),
  });
  const searchSkillProxyArgs = z.object(SearchSkillArgsShape);
  const readSkillProxyArgs = z.object(ReadSkillArgsShape);
  const saveSkillProxyArgs = z.object(SaveSkillArgsShape);
  const updateSkillProxyArgs = z.object(UpdateSkillArgsShape);

  app.post('/api/v1/knowledge/proxy/skill', async (req, reply) => {
    const resolved = await resolveMcpActorContext(ctx, req);
    const parsedBody = skillProxyBodySchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return reply.send({
        isError: true,
        data: { error: 'invalid_params', message: parsedBody.error.issues[0]?.message ?? 'Invalid proxy payload' },
      });
    }
    const { tool, args } = parsedBody.data;
    const rawScope = typeof args.scope === 'string' ? args.scope.trim().toLowerCase() : '';
    if (rawScope === 'personal' || rawScope === 'private') {
      return reply.send({
        isError: true,
        data: {
          error: 'private_local_only',
          message: 'Personal/private skills must stay local on device and are never stored on the enterprise server.',
        },
      });
    }

    if (tool === 'search_skill') {
      const check = searchSkillProxyArgs.safeParse(args);
      if (!check.success) {
        return reply.send({
          isError: true,
          data: { error: 'invalid_params', message: check.error.issues[0]?.message ?? 'Invalid search_skill args' },
        });
      }
      const outcome = await executeTeamSkillAction(resolved.actorCtx, { action: 'search', ...check.data });
      return reply.send(outcome);
    }

    if (tool === 'read_skill') {
      const check = readSkillProxyArgs.safeParse(args);
      if (!check.success) {
        return reply.send({
          isError: true,
          data: { error: 'invalid_params', message: check.error.issues[0]?.message ?? 'Invalid read_skill args' },
        });
      }
      const outcome = await executeTeamSkillAction(resolved.actorCtx, { action: 'read', ...check.data });
      return reply.send(outcome);
    }

    if (tool === 'save_skill') {
      const check = saveSkillProxyArgs.safeParse(args);
      if (!check.success) {
        return reply.send({
          isError: true,
          data: { error: 'invalid_params', message: check.error.issues[0]?.message ?? 'Invalid save_skill args' },
        });
      }
      const outcome = await executeTeamSkillAction(resolved.actorCtx, { action: 'create', ...check.data });
      return reply.send(outcome);
    }

    const check = updateSkillProxyArgs.safeParse(args);
    if (!check.success) {
      return reply.send({
        isError: true,
        data: { error: 'invalid_params', message: check.error.issues[0]?.message ?? 'Invalid update_skill args' },
      });
    }
    const outcome = await executeTeamSkillAction(resolved.actorCtx, check.data);
    return reply.send(outcome);
  });
}
