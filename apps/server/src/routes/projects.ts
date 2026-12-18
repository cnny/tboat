import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, asc, eq } from 'drizzle-orm';
import {
  CreateProjectRequestSchema,
  ResolveProjectRequestSchema,
  UpdateProjectRequestSchema,
  normalizeGitRemote,
} from '@tboat/protocol';
import { departments, projects } from '../db/schema.js';
import {
  AppError,
  assertTeamRole,
  requireUserAuth,
  resolveTeamContext,
  resolveUserOrNodeTeamAuth,
  writeAuditLog,
} from '../lib/auth.js';
import { newId, slugify } from '../lib/crypto.js';
import { getRequestLocale, tLocale } from '../lib/i18n.js';
import { serializeProject } from '../lib/serializers.js';
import type { ServerContext } from '../lib/context.js';
import { projectDirectory } from '../services/project-directory.js';
import {
  findProjectByNormalizedRemote,
  resolveOrCreateGitProject,
} from '../services/project-resolver.js';

export { findProjectByNormalizedRemote };

function normalizeAliases(
  aliases: string[] | undefined,
  primaryNormalized: string | null,
): string[] {
  if (!aliases || aliases.length === 0) return [];
  const seen = new Set<string>();
  if (primaryNormalized) {
    seen.add(primaryNormalized);
  }
  const result: string[] = [];
  for (const raw of aliases) {
    const norm = normalizeGitRemote(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      result.push(norm);
    }
  }
  return result;
}

export async function registerProjectRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  app.get<{ Params: { teamId: string } }>('/api/v1/teams/:teamId/projects/directory', async (req) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, req.params.teamId, req);
    assertTeamRole(team, 'admin');
    return { projects: await projectDirectory(ctx, team.id, team.role === 'owner') };
  });

  async function checkAliases(teamId: string, aliases: string[], exceptId?: string) {
    if (!aliases.length) return;
    const rows = await ctx.db.select({
      id: projects.id, primary: projects.gitRemote, aliases: projects.gitRemoteAliases,
    }).from(projects).where(eq(projects.teamId, teamId));
    const addresses = new Set(aliases);
    if (rows.some(row => row.id !== exceptId && (
      (row.primary && addresses.has(row.primary)) || row.aliases.some(a => addresses.has(a))
    ))) {
      throw new AppError(409, 'project_git_remote_exists', 'A repository address already belongs to another project');
    }
  }

  const listProjectsHandler = async (
    req: FastifyRequest<{ Querystring: { teamId?: string; status?: string } }>,
    reply: FastifyReply,
    requestedTeamId?: string,
  ) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(
      auth,
      requestedTeamId ?? req.query.teamId ?? null,
      req,
    );

    const conditions = [eq(projects.teamId, team.id)];
    if (req.query.status === 'active' || req.query.status === 'archived') {
      conditions.push(eq(projects.status, req.query.status));
    }

    const rows = await ctx.db
      .select()
      .from(projects)
      .where(and(...conditions))
      .orderBy(asc(projects.name), asc(projects.createdAt));

    return reply.send({
      projects: rows.map(serializeProject),
    });
  };

  app.get<{ Params: { teamId: string }; Querystring: { status?: string } }>(
    '/api/v1/teams/:teamId/projects',
    (req, reply) => listProjectsHandler(req, reply, req.params.teamId),
  );

  app.get<{ Querystring: { teamId?: string; status?: string } }>(
    '/api/v1/projects',
    (req, reply) => listProjectsHandler(req, reply, req.query.teamId),
  );

  const createProjectHandler = async (
    req: FastifyRequest,
    reply: FastifyReply,
    requestedTeamId?: string,
  ) => {
    const locale = getRequestLocale(req);
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, requestedTeamId ?? null, req);
    assertTeamRole(
      team,
      'admin',
      tLocale(
        locale,
        'Only administrators can create projects',
        '仅管理员可创建项目',
      ),
    );

    const body = CreateProjectRequestSchema.parse(req.body);
    const name = body.name.trim();
    const normalizedRemote = body.gitRemote
      ? normalizeGitRemote(body.gitRemote) || null
      : null;
    const normalizedAliases = normalizeAliases(
      body.gitRemoteAliases,
      normalizedRemote,
    );
    await checkAliases(team.id, normalizedAliases);

    if (body.primaryDepartmentId) {
      const [dept] = await ctx.db
        .select({ id: departments.id })
        .from(departments)
        .where(
          and(
            eq(departments.id, body.primaryDepartmentId),
            eq(departments.teamId, team.id),
          ),
        )
        .limit(1);
      if (!dept) {
        throw new AppError(
          400,
          'department_not_found',
          tLocale(
            locale,
            'Primary department does not belong to this team',
            '所属主部门不存在或不属于当前团队',
          ),
        );
      }
    }

    if (normalizedRemote) {
      const { project: existingRemote } = await findProjectByNormalizedRemote(
        ctx,
        team.id,
        normalizedRemote,
      );
      if (existingRemote) {
        throw new AppError(
          409,
          'project_git_remote_exists',
          tLocale(
            locale,
            'A project with this Git remote already exists in the team',
            '团队中已存在绑定相同 Git 仓库地址的项目',
          ),
        );
      }
    }

    let slug = slugify(body.slug ?? name, 'project');
    const dupSlug = await ctx.db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.teamId, team.id), eq(projects.slug, slug)))
      .limit(1);
    if (dupSlug.length > 0) {
      if (body.slug) {
        throw new AppError(
          409,
          'project_slug_exists',
          tLocale(
            locale,
            'A project with this slug already exists in the team',
            '团队中已存在相同标识的项目',
          ),
        );
      }
      slug = `${slug}-${newId().slice(0, 6)}`;
    }

    const [created] = await ctx.db
      .insert(projects)
      .values({
        id: newId(),
        teamId: team.id,
        name,
        slug,
        description: body.description?.trim() || null,
        gitRemote: normalizedRemote,
        gitRemoteAliases: normalizedAliases,
        defaultBranch: body.defaultBranch?.trim() || null,
        primaryDepartmentId: body.primaryDepartmentId ?? null,
        status: body.status ?? 'active',
        createdByUserId: auth.user.id,
      })
      .returning();

    await writeAuditLog(ctx.db, {
      teamId: team.id,
      actorUserId: auth.user.id,
      action: 'project.created',
      resourceType: 'project',
      resourceId: created.id,
      metadata: {
        name: created.name,
        slug: created.slug,
        gitRemote: created.gitRemote,
      },
    });

    return reply.code(201).send({ project: serializeProject(created) });
  };

  app.post<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/projects',
    (req, reply) => createProjectHandler(req, reply, req.params.teamId),
  );

  app.post<{ Querystring: { teamId?: string } }>(
    '/api/v1/projects',
    (req, reply) => createProjectHandler(req, reply, req.query.teamId),
  );

  // Resolve (and optionally auto-create) project by normalized gitRemote
  // Supports both User Bearer/Cookie auth and Connector Node Bearer token
  const resolveProjectHandler = async (
    req: FastifyRequest,
    reply: FastifyReply,
    requestedTeamId?: string,
  ) => {
    const locale = getRequestLocale(req);
    const actor = await resolveUserOrNodeTeamAuth(req, ctx.db, ctx.config, {
      requestedTeamId: requestedTeamId ?? null,
      minimumRole: 'member',
      roleDeniedMessage: tLocale(
        locale,
        'Viewers do not have permission to resolve or register projects',
        '查看者无权解析或注册项目',
      ),
    });

    const body = ResolveProjectRequestSchema.parse(req.body);
    const { project, normalizedGitRemote, created } = await resolveOrCreateGitProject(ctx, {
      teamId: actor.teamId,
      gitRemote: body.gitRemote,
      workspaceName: body.workspaceName,
      autoCreate: body.autoCreate,
      actorUserId: actor.userId,
      actorNodeId: actor.nodeId,
    });

    return reply.send({
      project: project ? serializeProject(project) : null,
      normalizedGitRemote,
      created,
    });
  };

  app.post<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/projects/resolve',
    (req, reply) => resolveProjectHandler(req, reply, req.params.teamId),
  );

  app.post<{ Querystring: { teamId?: string } }>(
    '/api/v1/projects/resolve',
    (req, reply) => resolveProjectHandler(req, reply, req.query.teamId),
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/projects/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);

      const [project] = await ctx.db
        .select()
        .from(projects)
        .where(eq(projects.id, req.params.id))
        .limit(1);

      if (!project) {
        throw new AppError(
          404,
          'project_not_found',
          tLocale(locale, 'Project not found', '项目不存在'),
        );
      }
      resolveTeamContext(auth, project.teamId, req);

      return reply.send({ project: serializeProject(project) });
    },
  );

  app.patch<{ Params: { id: string } }>(
    '/api/v1/projects/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const body = UpdateProjectRequestSchema.parse(req.body);

      const [project] = await ctx.db
        .select()
        .from(projects)
        .where(eq(projects.id, req.params.id))
        .limit(1);

      if (!project) {
        throw new AppError(
          404,
          'project_not_found',
          tLocale(locale, 'Project not found', '项目不存在'),
        );
      }
      const team = resolveTeamContext(auth, project.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only administrators can update projects',
          '仅管理员可修改项目',
        ),
      );

      let nextSlug: string | undefined;
      if (body.slug !== undefined) {
        nextSlug = slugify(body.slug, 'project');
        if (nextSlug !== project.slug) {
          const dup = await ctx.db
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.teamId, project.teamId),
                eq(projects.slug, nextSlug),
              ),
            )
            .limit(1);
          if (dup.length > 0) {
            throw new AppError(
              409,
              'project_slug_exists',
              tLocale(
                locale,
                'A project with this slug already exists in the team',
                '团队中已存在相同标识的项目',
              ),
            );
          }
        }
      }

      let nextRemote: string | null | undefined;
      if (body.gitRemote !== undefined) {
        nextRemote = body.gitRemote
          ? normalizeGitRemote(body.gitRemote) || null
          : null;
        if (nextRemote && nextRemote !== project.gitRemote) {
          const { project: existingRemote } = await findProjectByNormalizedRemote(
            ctx,
            project.teamId,
            nextRemote,
          );
          if (existingRemote && existingRemote.id !== project.id) {
            throw new AppError(
              409,
              'project_git_remote_exists',
              tLocale(
                locale,
                'A project with this Git remote already exists in the team',
                '团队中已存在绑定相同 Git 仓库地址的项目',
              ),
            );
          }
        }
      }

      const effectiveRemote =
        nextRemote !== undefined ? nextRemote : project.gitRemote;
      const nextAliases =
        body.gitRemoteAliases !== undefined
          ? normalizeAliases(body.gitRemoteAliases, effectiveRemote)
          : undefined;
      if (nextAliases) await checkAliases(team.id, nextAliases, project.id);

      if (body.primaryDepartmentId) {
        const [dept] = await ctx.db
          .select({ id: departments.id })
          .from(departments)
          .where(
            and(
              eq(departments.id, body.primaryDepartmentId),
              eq(departments.teamId, project.teamId),
            ),
          )
          .limit(1);
        if (!dept) {
          throw new AppError(
            400,
            'department_not_found',
            tLocale(
              locale,
              'Primary department does not belong to this team',
              '所属主部门不存在或不属于当前团队',
            ),
          );
        }
      }

      const [updated] = await ctx.db
        .update(projects)
        .set({
          ...(body.name !== undefined ? { name: body.name.trim() } : {}),
          ...(nextSlug !== undefined ? { slug: nextSlug } : {}),
          ...(body.description !== undefined
            ? { description: body.description?.trim() || null }
            : {}),
          ...(nextRemote !== undefined ? { gitRemote: nextRemote } : {}),
          ...(nextAliases !== undefined ? { gitRemoteAliases: nextAliases } : {}),
          ...(body.defaultBranch !== undefined
            ? { defaultBranch: body.defaultBranch?.trim() || null }
            : {}),
          ...(body.primaryDepartmentId !== undefined
            ? { primaryDepartmentId: body.primaryDepartmentId }
            : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          updatedAt: new Date(),
        })
        .where(eq(projects.id, project.id))
        .returning();

      await writeAuditLog(ctx.db, {
        teamId: project.teamId,
        actorUserId: auth.user.id,
        action: 'project.updated',
        resourceType: 'project',
        resourceId: updated.id,
        metadata: { name: updated.name, gitRemote: updated.gitRemote },
      });

      return reply.send({ project: serializeProject(updated) });
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/v1/projects/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);

      const [project] = await ctx.db
        .select()
        .from(projects)
        .where(eq(projects.id, req.params.id))
        .limit(1);

      if (!project) {
        throw new AppError(
          404,
          'project_not_found',
          tLocale(locale, 'Project not found', '项目不存在'),
        );
      }
      const team = resolveTeamContext(auth, project.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can delete projects',
          '仅团队管理员或所有者可以删除项目',
        ),
      );

      await ctx.db.delete(projects).where(eq(projects.id, project.id));

      await writeAuditLog(ctx.db, {
        teamId: project.teamId,
        actorUserId: auth.user.id,
        action: 'project.deleted',
        resourceType: 'project',
        resourceId: project.id,
        metadata: { name: project.name, slug: project.slug },
      });

      return reply.send({ ok: true });
    },
  );
}
