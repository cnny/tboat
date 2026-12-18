import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  AddDepartmentMembersRequestSchema,
  CreateDepartmentRequestSchema,
  UpdateDepartmentRequestSchema,
  type DepartmentMember,
} from '@tboat/protocol';
import {
  departmentMembers,
  sprints,
  skills,
  knowledgeTerms,
  departments,
  teamMembers,
  users,
} from '../db/schema.js';
import {
  AppError,
  assertTeamRole,
  requireUserAuth,
  resolveTeamContext,
  writeAuditLog,
} from '../lib/auth.js';
import { newId, slugify } from '../lib/crypto.js';
import { getRequestLocale, tLocale } from '../lib/i18n.js';
import { serializeDepartment } from '../lib/serializers.js';
import type { ServerContext } from '../lib/context.js';

async function loadDepartmentMembers(
  ctx: ServerContext,
  departmentId: string,
  teamId: string,
): Promise<DepartmentMember[]> {
  const rows = await ctx.db
    .select({
      dm: departmentMembers,
      user: users,
      tmRole: teamMembers.role,
    })
    .from(departmentMembers)
    .innerJoin(users, eq(departmentMembers.userId, users.id))
    .leftJoin(
      teamMembers,
      and(
        eq(teamMembers.teamId, teamId),
        eq(teamMembers.userId, departmentMembers.userId),
      ),
    )
    .where(eq(departmentMembers.departmentId, departmentId))
    .orderBy(asc(departmentMembers.joinedAt));

  return rows.map((r) => ({
    id: r.dm.id,
    departmentId: r.dm.departmentId,
    teamId: r.dm.teamId,
    userId: r.dm.userId,
    email: r.user.email,
    displayName: r.user.displayName,
    role: r.tmRole ?? 'member',
    joinedAt: r.dm.joinedAt.toISOString(),
  }));
}

export async function registerDepartmentRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  const listDepartmentsHandler = async (
    req: FastifyRequest,
    reply: FastifyReply,
    requestedTeamId?: string,
  ) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, requestedTeamId ?? null, req);

    const deptRows = await ctx.db
      .select()
      .from(departments)
      .where(eq(departments.teamId, team.id))
      .orderBy(asc(departments.name), asc(departments.createdAt));

    const deptIds = deptRows.map((d) => d.id);
    const countMap = new Map<string, number>();
    if (deptIds.length > 0) {
      const countRows = await ctx.db
        .select({
          departmentId: departmentMembers.departmentId,
          cnt: sql<number>`count(*)::int`,
        })
        .from(departmentMembers)
        .where(inArray(departmentMembers.departmentId, deptIds))
        .groupBy(departmentMembers.departmentId);
      for (const row of countRows) {
        countMap.set(row.departmentId, Number(row.cnt ?? 0));
      }
    }

    return reply.send({
      departments: deptRows.map((d) =>
        serializeDepartment(d, countMap.get(d.id) ?? 0),
      ),
    });
  };

  app.get<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/departments',
    (req, reply) => listDepartmentsHandler(req, reply, req.params.teamId),
  );

  app.get<{ Querystring: { teamId?: string } }>(
    '/api/v1/departments',
    (req, reply) => listDepartmentsHandler(req, reply, req.query.teamId),
  );

  const createDepartmentHandler = async (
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
        'Only team admins or owners can create departments',
        '仅团队管理员或所有者可以创建部门',
      ),
    );

    const body = CreateDepartmentRequestSchema.parse(req.body);
    const name = body.name.trim();
    let slug = slugify(body.slug ?? name, 'dept');

    const existingSlug = await ctx.db
      .select({ id: departments.id })
      .from(departments)
      .where(and(eq(departments.teamId, team.id), eq(departments.slug, slug)))
      .limit(1);

    if (existingSlug.length > 0) {
      if (body.slug) {
        throw new AppError(
          409,
          'department_slug_exists',
          tLocale(
            locale,
            'A department with this slug already exists in the team',
            '团队中已存在相同标识的部门',
          ),
        );
      }
      slug = `${slug}-${newId().slice(0, 6)}`;
    }

    const [created] = await ctx.db
      .insert(departments)
      .values({
        id: newId(),
        teamId: team.id,
        name,
        slug,
        description: body.description?.trim() || null,
        skillSyncMode: body.skillSyncMode ?? 'inherit',
        createdByUserId: auth.user.id,
      })
      .returning();

    await writeAuditLog(ctx.db, {
      teamId: team.id,
      actorUserId: auth.user.id,
      action: 'department.created',
      resourceType: 'department',
      resourceId: created.id,
      metadata: { name: created.name, slug: created.slug },
    });

    return reply.code(201).send({
      department: serializeDepartment(created, 0),
    });
  };

  app.post<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/departments',
    (req, reply) => createDepartmentHandler(req, reply, req.params.teamId),
  );

  app.post<{ Querystring: { teamId?: string } }>(
    '/api/v1/departments',
    (req, reply) => createDepartmentHandler(req, reply, req.query.teamId),
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/departments/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);

      const [dept] = await ctx.db
        .select()
        .from(departments)
        .where(eq(departments.id, req.params.id))
        .limit(1);

      if (!dept) {
        throw new AppError(
          404,
          'department_not_found',
          tLocale(locale, 'Department not found', '部门不存在'),
        );
      }
      resolveTeamContext(auth, dept.teamId, req);

      const members = await loadDepartmentMembers(ctx, dept.id, dept.teamId);
      return reply.send({
        department: serializeDepartment(dept, members.length),
        members,
      });
    },
  );

  app.patch<{ Params: { id: string } }>(
    '/api/v1/departments/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const body = UpdateDepartmentRequestSchema.parse(req.body);

      const [dept] = await ctx.db
        .select()
        .from(departments)
        .where(eq(departments.id, req.params.id))
        .limit(1);

      if (!dept) {
        throw new AppError(
          404,
          'department_not_found',
          tLocale(locale, 'Department not found', '部门不存在'),
        );
      }
      const team = resolveTeamContext(auth, dept.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can update departments',
          '仅团队管理员或所有者可以修改部门',
        ),
      );

      let nextSlug: string | undefined;
      if (body.slug !== undefined) {
        nextSlug = slugify(body.slug, 'dept');
        if (nextSlug !== dept.slug) {
          const dup = await ctx.db
            .select({ id: departments.id })
            .from(departments)
            .where(
              and(
                eq(departments.teamId, dept.teamId),
                eq(departments.slug, nextSlug),
              ),
            )
            .limit(1);
          if (dup.length > 0) {
            throw new AppError(
              409,
              'department_slug_exists',
              tLocale(
                locale,
                'A department with this slug already exists in the team',
                '团队中已存在相同标识的部门',
              ),
            );
          }
        }
      }

      const [updated] = await ctx.db
        .update(departments)
        .set({
          ...(body.name !== undefined ? { name: body.name.trim() } : {}),
          ...(nextSlug !== undefined ? { slug: nextSlug } : {}),
          ...(body.description !== undefined
            ? { description: body.description?.trim() || null }
            : {}),
          ...(body.skillSyncMode !== undefined
            ? { skillSyncMode: body.skillSyncMode }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(departments.id, dept.id))
        .returning();

      const members = await loadDepartmentMembers(ctx, updated.id, updated.teamId);

      await writeAuditLog(ctx.db, {
        teamId: dept.teamId,
        actorUserId: auth.user.id,
        action: 'department.updated',
        resourceType: 'department',
        resourceId: updated.id,
        metadata: {
          name: updated.name,
          slug: updated.slug,
          skillSyncMode: updated.skillSyncMode,
        },
      });

      if (
        body.skillSyncMode !== undefined &&
        body.skillSyncMode !== dept.skillSyncMode
      ) {
        const isUrgent = updated.skillSyncMode === 'docs_only';
        await ctx.db.execute(
          sql`SELECT tboat_notify_knowledge(${dept.teamId}, 'skill', 'department', NULL, ${dept.id}, NULL, ${isUrgent})`,
        );
      }

      return reply.send({
        department: serializeDepartment(updated, members.length),
      });
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/v1/departments/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);

      const [dept] = await ctx.db
        .select()
        .from(departments)
        .where(eq(departments.id, req.params.id))
        .limit(1);

      if (!dept) {
        throw new AppError(
          404,
          'department_not_found',
          tLocale(locale, 'Department not found', '部门不存在'),
        );
      }
      const team = resolveTeamContext(auth, dept.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can delete departments',
          '仅团队管理员或所有者可以删除部门',
        ),
      );

      const [linked] = await ctx.db.select({ id: skills.id }).from(skills)
        .where(eq(skills.departmentId, dept.id)).limit(1);
      const [domain] = await ctx.db.select({ id: knowledgeTerms.id }).from(knowledgeTerms)
        .where(and(eq(knowledgeTerms.teamId, dept.teamId), sql`${knowledgeTerms.departmentIds} @> ${JSON.stringify([dept.id])}::jsonb`)).limit(1);
      if (linked || domain) throw new AppError(409, 'department_in_use', '部门仍关联 Skill 或业务领域，无法删除');
      const [sprint] = await ctx.db.select({ id: sprints.id }).from(sprints)
        .where(eq(sprints.departmentId, dept.id)).limit(1);
      if (sprint) throw new AppError(409, 'department_in_use',
        tLocale(locale, 'Move linked sprints before deleting this department', '请先调整关联迭代的归属，再删除部门'));
      await ctx.db.delete(departments).where(eq(departments.id, dept.id));

      await writeAuditLog(ctx.db, {
        teamId: dept.teamId,
        actorUserId: auth.user.id,
        action: 'department.deleted',
        resourceType: 'department',
        resourceId: dept.id,
        metadata: { name: dept.name, slug: dept.slug },
      });

      return reply.send({ ok: true });
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/departments/:id/members',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const body = AddDepartmentMembersRequestSchema.parse(req.body);

      const [dept] = await ctx.db
        .select()
        .from(departments)
        .where(eq(departments.id, req.params.id))
        .limit(1);

      if (!dept) {
        throw new AppError(
          404,
          'department_not_found',
          tLocale(locale, 'Department not found', '部门不存在'),
        );
      }
      const team = resolveTeamContext(auth, dept.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can manage department members',
          '仅团队管理员或所有者可以管理部门成员',
        ),
      );

      const uniqueUserIds = Array.from(new Set(body.userIds));
      const validTeamMembers = await ctx.db
        .select({ userId: teamMembers.userId })
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.teamId, dept.teamId),
            eq(teamMembers.status, 'active'),
            inArray(teamMembers.userId, uniqueUserIds),
          ),
        );

      if (validTeamMembers.length !== uniqueUserIds.length) {
        throw new AppError(
          400,
          'invalid_members',
          tLocale(
            locale,
            'Some users do not belong to this team',
            '部分用户不属于当前团队',
          ),
        );
      }

      for (const userId of uniqueUserIds) {
        await ctx.db
          .insert(departmentMembers)
          .values({
            id: newId(),
            departmentId: dept.id,
            teamId: dept.teamId,
            userId,
          })
          .onConflictDoNothing();
      }

      const members = await loadDepartmentMembers(ctx, dept.id, dept.teamId);

      await writeAuditLog(ctx.db, {
        teamId: dept.teamId,
        actorUserId: auth.user.id,
        action: 'department.members_added',
        resourceType: 'department',
        resourceId: dept.id,
        metadata: { addedUserIds: uniqueUserIds },
      });

      return reply.send({
        department: serializeDepartment(dept, members.length),
        members,
      });
    },
  );

  app.delete<{ Params: { id: string; userId: string } }>(
    '/api/v1/departments/:id/members/:userId',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);

      const [dept] = await ctx.db
        .select()
        .from(departments)
        .where(eq(departments.id, req.params.id))
        .limit(1);

      if (!dept) {
        throw new AppError(
          404,
          'department_not_found',
          tLocale(locale, 'Department not found', '部门不存在'),
        );
      }
      const team = resolveTeamContext(auth, dept.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can remove department members',
          '仅团队管理员或所有者可以移除部门成员',
        ),
      );

      await ctx.db
        .delete(departmentMembers)
        .where(
          and(
            eq(departmentMembers.departmentId, dept.id),
            eq(departmentMembers.userId, req.params.userId),
          ),
        );

      await writeAuditLog(ctx.db, {
        teamId: dept.teamId,
        actorUserId: auth.user.id,
        action: 'department.member_removed',
        resourceType: 'department',
        resourceId: dept.id,
        metadata: { removedUserId: req.params.userId },
      });

      return reply.send({ ok: true });
    },
  );
}
