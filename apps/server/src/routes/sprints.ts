import type { FastifyInstance } from 'fastify';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  CreateSprintRequestSchema,
  UpdateSprintRequestSchema,
  type Sprint,
} from '@tboat/protocol';
import { requirements, sprints } from '../db/schema.js';
import { assertSprintDepartment, listSprintDepartments } from '../services/sprints.js';
import {
  AppError,
  assertTeamRole,
  requireUserAuth,
  resolveTeamContext,
  writeAuditLog,
} from '../lib/auth.js';
import { newId } from '../lib/crypto.js';
import { getRequestLocale, tLocale } from '../lib/i18n.js';
import { serializeSprint } from '../lib/serializers.js';
import type { ServerContext } from '../lib/context.js';

const SPRINT_STATUS_RANK: Record<Sprint['status'], number> = {
  active: 0,
  planned: 1,
  completed: 2,
};

export function sortSprints(rows: Sprint[]): Sprint[] {
  return [...rows].sort((a, b) => {
    if (!!a.archivedAt !== !!b.archivedAt) return a.archivedAt ? 1 : -1;
    const rankDiff = SPRINT_STATUS_RANK[a.status] - SPRINT_STATUS_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    return b.createdAt.localeCompare(a.createdAt);
  });
}

export async function registerSprintRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  app.get<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/sprints',
    async (req, reply) => {
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);

      const rows = await ctx.db
        .select()
        .from(sprints)
        .where(eq(sprints.teamId, team.id))
        .orderBy(desc(sprints.createdAt));

      return reply.send({
        sprints: sortSprints(rows.map(serializeSprint)),
        sprintDepartments: await listSprintDepartments(ctx.db, team.id, auth.user.id),
      });
    },
  );

  app.post<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/sprints',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can create sprints',
          '仅团队管理员或所有者可创建迭代周期',
        ),
        locale,
      );

      const body = CreateSprintRequestSchema.parse(req.body ?? {});
      await assertSprintDepartment(ctx.db, team.id, body.departmentId, locale);
      const [created] = await ctx.db
        .insert(sprints)
        .values({
          id: newId(),
          teamId: team.id,
          departmentId: body.departmentId,
          name: body.name.trim(),
          goal: body.goal?.trim() || null,
          status: body.status,
          startDate: body.startDate?.trim() || null,
          endDate: body.endDate?.trim() || null,
          createdByUserId: auth.user.id,
        })
        .returning();

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        action: 'sprint.created',
        resourceType: 'sprint',
        resourceId: created.id,
        metadata: { name: created.name, status: created.status, departmentId: created.departmentId },
      });

      return reply.code(201).send({ sprint: serializeSprint(created) });
    },
  );

  app.patch<{ Params: { id: string } }>(
    '/api/v1/sprints/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const [existing] = await ctx.db
        .select()
        .from(sprints)
        .where(eq(sprints.id, req.params.id))
        .limit(1);

      if (!existing) {
        throw new AppError(
          404,
          'sprint_not_found',
          tLocale(locale, 'Sprint not found', '迭代周期不存在'),
        );
      }

      const team = resolveTeamContext(auth, existing.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can update sprints',
          '仅团队管理员或所有者可修改迭代周期',
        ),
        locale,
      );

      const body = UpdateSprintRequestSchema.parse(req.body ?? {});
      const updated = await ctx.db.transaction(async (tx) => {
        if (body.departmentId) {
          await assertSprintDepartment(tx, team.id, body.departmentId, locale);
          await tx.select({ id: sprints.id }).from(sprints).where(eq(sprints.id, existing.id)).for('update');
          const [conflict] = await tx.select({ id: requirements.id }).from(requirements)
            .where(and(eq(requirements.sprintId, existing.id),
              sql`${requirements.departmentId} IS DISTINCT FROM ${body.departmentId}`)).limit(1);
          if (conflict) throw new AppError(409, 'sprint_department_mismatch',
            tLocale(locale, 'Move requirements outside this department out of the sprint first',
              '请先移出其他部门和未归属部门的需求，再修改迭代归属'));
        }
        const [row] = await tx
          .update(sprints)
          .set({
            ...(body.departmentId !== undefined ? { departmentId: body.departmentId } : {}),
            ...(body.name !== undefined ? { name: body.name.trim() } : {}),
            ...(body.goal !== undefined ? { goal: body.goal?.trim() || null } : {}),
            ...(body.status !== undefined ? { status: body.status } : {}),
            ...(body.archived !== undefined ? { archivedAt: body.archived ? new Date() : null } : {}),
            ...(body.startDate !== undefined
              ? { startDate: body.startDate?.trim() || null }
              : {}),
            ...(body.endDate !== undefined
              ? { endDate: body.endDate?.trim() || null }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(sprints.id, existing.id))
          .returning();
        return row;
      });

      await writeAuditLog(ctx.db, {
        teamId: existing.teamId,
        actorUserId: auth.user.id,
        action: body.archived === undefined ? 'sprint.updated'
          : body.archived ? 'sprint.archived' : 'sprint.restored',
        resourceType: 'sprint',
        resourceId: updated.id,
        metadata: { name: updated.name, status: updated.status, departmentId: updated.departmentId },
      });

      await ctx.pubsub.publishTeamRequirementEvent(team.id, {
        type: 'sprint_updated', teamId: team.id, sprintId: updated.id,
      });
      return reply.send({ sprint: serializeSprint(updated) });
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/v1/sprints/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const [existing] = await ctx.db
        .select()
        .from(sprints)
        .where(eq(sprints.id, req.params.id))
        .limit(1);

      if (!existing) {
        throw new AppError(
          404,
          'sprint_not_found',
          tLocale(locale, 'Sprint not found', '迭代周期不存在'),
        );
      }

      const team = resolveTeamContext(auth, existing.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can delete sprints',
          '仅团队管理员或所有者可删除迭代周期',
        ),
        locale,
      );

      await ctx.db.delete(sprints).where(eq(sprints.id, existing.id));

      await writeAuditLog(ctx.db, {
        teamId: existing.teamId,
        actorUserId: auth.user.id,
        action: 'sprint.deleted',
        resourceType: 'sprint',
        resourceId: existing.id,
        metadata: { name: existing.name },
      });

      return reply.send({ ok: true });
    },
  );
}
