import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { desc, eq } from 'drizzle-orm';
import {
  CreateRequirementTemplateRequestSchema,
  UpdateRequirementTemplateRequestSchema,
  getStageAssigneeIds,
  type RequirementTemplateStageDef,
  type Locale,
} from '@tboat/protocol';
import { requirementTemplates } from '../db/schema.js';
import {
  AppError,
  assertTeamRole,
  requireUserAuth,
  resolveTeamContext,
  writeAuditLog,
} from '../lib/auth.js';
import { newId } from '../lib/crypto.js';
import { getRequestLocale, tLocale } from '../lib/i18n.js';
import { serializeRequirementTemplate } from '../lib/serializers.js';
import type { ServerContext } from '../lib/context.js';
import { ensureStarterRequirementTemplatesSeeded } from '../services/bootstrap.js';
import { validateTeamMembersAndSkills } from '../services/requirements.js';

function normalizeTemplateStages(
  stages: RequirementTemplateStageDef[],
  locale: Locale,
): RequirementTemplateStageDef[] {
  return stages.map((stage, index) => {
    if (stage.dependsOnPositions?.some((pos) => pos >= index)) {
      throw new AppError(400, 'invalid_stage_dependency', tLocale(locale,
        'Dependencies must refer to earlier stages', '只能选择排在当前阶段之前的前置阶段'));
    }
    const assigneeUserIds = getStageAssigneeIds(stage);
    return {
      name: stage.name.trim(),
      stepIndex: stage.stepIndex ?? 0,
      dependsOnPositions: stage.dependsOnPositions,
      assigneeFromOwner: stage.assigneeFromOwner,
      assigneeUserId: assigneeUserIds[0] ?? null,
      ...(assigneeUserIds.length > 0 ? { assigneeUserIds } : {}),
      mandatorySkillIds: stage.mandatorySkillIds ?? [],
      handoffPromptHint: stage.handoffPromptHint?.trim() || null,
    };
  });
}

export async function registerRequirementTemplateRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  const listTemplatesForTeam = async (
    req: FastifyRequest,
    reply: FastifyReply,
    requestedTeamId?: string,
  ) => {
    const locale = getRequestLocale(req);
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, requestedTeamId, req);

    await ensureStarterRequirementTemplatesSeeded(ctx.db, {
      teamId: team.id,
      actorUserId: auth.user.id,
      locale,
    });

    const rows = await ctx.db
      .select()
      .from(requirementTemplates)
      .where(eq(requirementTemplates.teamId, team.id))
      .orderBy(
        desc(requirementTemplates.updatedAt),
        desc(requirementTemplates.createdAt),
      );

    return reply.send({
      templates: rows.map(serializeRequirementTemplate),
    });
  };

  app.get('/api/v1/requirement-templates', async (req, reply) =>
    listTemplatesForTeam(req, reply, undefined),
  );

  app.get<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/requirement-templates',
    async (req, reply) => listTemplatesForTeam(req, reply, req.params.teamId),
  );

  app.post<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/requirement-templates',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can create requirement templates',
          '仅团队管理员或所有者可创建流程模板',
        ),
        locale,
      );

      const body = CreateRequirementTemplateRequestSchema.parse(req.body ?? {});
      const normalizedStages = normalizeTemplateStages(body.stages, locale);
      await validateTeamMembersAndSkills(
        ctx.db,
        team.id,
        normalizedStages,
        locale,
      );

      const now = new Date();
      const [created] = await ctx.db
        .insert(requirementTemplates)
        .values({
          id: newId(),
          teamId: team.id,
          name: body.name.trim(),
          description: body.description?.trim() || null,
          stages: normalizedStages,
          createdByUserId: auth.user.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        action: 'requirement_template.created',
        resourceType: 'requirement_template',
        resourceId: created.id,
        metadata: {
          name: created.name,
          stageCount: created.stages.length,
        },
      });

      return reply.code(201).send({
        template: serializeRequirementTemplate(created),
      });
    },
  );

  app.patch<{ Params: { id: string } }>(
    '/api/v1/requirement-templates/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const [existing] = await ctx.db
        .select()
        .from(requirementTemplates)
        .where(eq(requirementTemplates.id, req.params.id))
        .limit(1);

      if (!existing) {
        throw new AppError(
          404,
          'requirement_template_not_found',
          tLocale(locale, 'Requirement template not found', '流程模板不存在'),
        );
      }

      const team = resolveTeamContext(auth, existing.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can update requirement templates',
          '仅团队管理员或所有者可修改流程模板',
        ),
        locale,
      );

      const body = UpdateRequirementTemplateRequestSchema.parse(req.body ?? {});
      let normalizedStages: RequirementTemplateStageDef[] | undefined;
      if (body.stages !== undefined) {
        normalizedStages = normalizeTemplateStages(body.stages, locale);
        await validateTeamMembersAndSkills(
          ctx.db,
          team.id,
          normalizedStages,
          locale,
        );
      }

      const [updated] = await ctx.db
        .update(requirementTemplates)
        .set({
          ...(body.name !== undefined ? { name: body.name.trim() } : {}),
          ...(body.description !== undefined
            ? { description: body.description?.trim() || null }
            : {}),
          ...(normalizedStages !== undefined
            ? { stages: normalizedStages }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(requirementTemplates.id, existing.id))
        .returning();

      await writeAuditLog(ctx.db, {
        teamId: existing.teamId,
        actorUserId: auth.user.id,
        action: 'requirement_template.updated',
        resourceType: 'requirement_template',
        resourceId: updated.id,
        metadata: {
          name: updated.name,
          stageCount: updated.stages.length,
        },
      });

      return reply.send({
        template: serializeRequirementTemplate(updated),
      });
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/v1/requirement-templates/:id',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const [existing] = await ctx.db
        .select()
        .from(requirementTemplates)
        .where(eq(requirementTemplates.id, req.params.id))
        .limit(1);

      if (!existing) {
        throw new AppError(
          404,
          'requirement_template_not_found',
          tLocale(locale, 'Requirement template not found', '流程模板不存在'),
        );
      }

      const team = resolveTeamContext(auth, existing.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can delete requirement templates',
          '仅团队管理员或所有者可删除流程模板',
        ),
        locale,
      );

      await ctx.db
        .delete(requirementTemplates)
        .where(eq(requirementTemplates.id, existing.id));

      await writeAuditLog(ctx.db, {
        teamId: existing.teamId,
        actorUserId: auth.user.id,
        action: 'requirement_template.deleted',
        resourceType: 'requirement_template',
        resourceId: existing.id,
        metadata: { name: existing.name },
      });

      return reply.send({ ok: true });
    },
  );
}
