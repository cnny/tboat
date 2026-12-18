import { retireMemorySources } from '../services/memory-governance.js';
import { resolveWorkDepartment } from '../services/work-department.js';
import { listSprintDepartments, resolveRequirementSchedule } from '../services/sprints.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  sql,
} from 'drizzle-orm';
import {
  CancelRequirementRequestSchema,
  CreateRequirementRequestSchema,
  DispatchStageTasksRequestSchema,
  MessageKindSchema,
  PromoteSessionToRequirementRequestSchema,
  RequirementGroupContextQuerySchema,
  RequirementListQuerySchema,
  RequirementSyncQuerySchema,
  ResolveGroupCardActionRequestSchema,
  ReviewReworkRequestSchema,
  SearchRequirementGroupQuerySchema,
  StageTransitionRequestSchema,
  SubmitStageHandoffRequestSchema,
  UpdateRequirementRequestSchema,
  UpdateRequirementStageStatusRequestSchema,
  UpsertRequirementStagesRequestSchema,
  WorkflowCardKindSchema,
  deriveRequirementStatus,
  selectActiveSprint,
  soleDepartmentId,
  getStageAssigneeIds,
  isStageAssignedToUser,
  type Locale,
  type MessageKind,
  type RequirementStageInput,
  type StageHandoff,
  type StageHandoffKind,
  type TeamWithRole,
  type WorkflowCardKind,
  type WorkflowCardStatus,
} from '@tboat/protocol';
import {
  messages,
  requirementStages,
  requirements,
  sessions,
  skills,
  sprints,
  stageHandoffs,
  users,
} from '../db/schema.js';
import { scanForSecrets } from '../governance/secret-scanner.js';
import {
  AppError,
  assertTeamRole,
  requireUserAuth,
  resolveTeamContext,
  writeAuditLog,
} from '../lib/auth.js';
import { newId } from '../lib/crypto.js';
import { getRequestLocale, tLocale } from '../lib/i18n.js';
import {
  serializeMessage,
  serializeSkill,
  serializeSprint,
  serializeStageHandoff,
} from '../lib/serializers.js';
import type { ServerContext } from '../lib/context.js';
import { listUserNotifications } from '../services/notifications.js';
import {
  ensureRequirementGroupSession,
  ensureRequirementGroupSessionTx,
  formatRequirementGroupTitle,
  getRequirementBotProfile,
  localizeRequirementGroupMessageForViewer,
  postRequirementTransitionTx,
  postRequirementWorkflowCardTx,
  renderRequirementGroupContextMarkdown,
  searchRequirementGroupMessages,
} from '../services/requirement-group.js';
import {
  allocateRequirementCode,
  assertTeamMember,
  computeDispatchStatusMap,
  hydrateRequirements,
  isRequirementMine,
  loadRequirementById,
  loadStageRows,
  lockRequirement,
  recomputeRequirementBoardStatus,
  renderRequirementContextMarkdown,
  selectUpstreamHandoffs,
  syncRequirementStages,
  validateTeamMembersAndSkills,
} from '../services/requirements.js';
import {
  cancelRequirement,
  dispatchStageTasks,
  reopenRequirement,
  resolveGroupCardAction,
  reviewRework,
  setStageStatusDirect,
  submitStageHandoff,
  transitionStage,
  type StageStatusCommand,
  type WorkflowActor,
} from '../services/requirement-workflow.js';
import { runWorkflow } from '../services/workflow-tx.js';
import { activePublishedSkill, sharedSkillFilter } from '../services/skill-access.js';
import { assertSessionAccess, loadEnrichedSession } from './sessions.js';
import { sortSprints } from './sprints.js';

type AuthContext = Awaited<ReturnType<typeof requireUserAuth>>;

// ============================================================
// Shared route helpers
// ============================================================

function normalizeInitialRequirementStages(
  stagesInput: RequirementStageInput[],
): RequirementStageInput[] {
  return stagesInput.map((stage, idx) => {
    const position = stage.position ?? idx;
    return { ...stage, position, stepIndex: position, status: stage.status ?? 'pending' };
  });
}

function toActor(auth: AuthContext, team: TeamWithRole, locale: Locale): WorkflowActor {
  return {
    userId: auth.user.id,
    displayName: auth.user.displayName,
    role: team.role,
    locale,
  };
}

/**
 * Loads a requirement, resolves the team context and (optionally) asserts the
 * minimum role. Replaces the 404/team/role boilerplate every route used to repeat.
 */
async function loadRequirementRoute(
  ctx: ServerContext,
  req: FastifyRequest,
  requirementId: string,
  write?: { deniedEn: string; deniedZh: string },
) {
  const locale = getRequestLocale(req);
  const auth = await requireUserAuth(req, ctx.db, ctx.config);
  const [row] = await ctx.db
    .select()
    .from(requirements)
    .where(eq(requirements.id, requirementId))
    .limit(1);
  if (!row) {
    throw new AppError(
      404,
      'requirement_not_found',
      tLocale(locale, 'Requirement not found', '需求不存在'),
    );
  }
  const team = resolveTeamContext(auth, row.teamId, req);
  if (write) {
    assertTeamRole(team, 'member', tLocale(locale, write.deniedEn, write.deniedZh), locale);
  }
  return { locale, auth, team, row, actor: toActor(auth, team, locale) };
}

function ownerError(locale: Locale) {
  return {
    code: 'invalid_owner',
    message: tLocale(
      locale,
      'Requirement owner must be a member of this team',
      '需求负责人必须属于当前团队',
    ),
  };
}

function secretBlocked(
  locale: Locale,
  findings: ReturnType<typeof scanForSecrets>,
  what: 'handoff' | 'promote' | 'prd',
) {
  return {
    error: 'secret_scan_failed',
    message:
      what === 'handoff'
        ? tLocale(
            locale,
            'Suspected secret or credential detected in handoff document; blocked',
            '交接文档中检测到疑似密钥或敏感凭证，已拦截提交',
          )
        : what === 'prd'
          ? tLocale(
              locale,
              'Suspected secret or credential detected in PRD content; blocked',
              'PRD 文档中检测到疑似密钥或敏感凭证，已拦截提交',
            )
          : tLocale(
              locale,
              'Suspected secret or credential detected in promoted content; blocked',
              '升级内容中检测到疑似密钥或敏感凭证，已拦截',
            ),
    findings,
  };
}

const STAGE_COMMAND_DENIED: Record<StageStatusCommand, [string, string]> = {
  start: ['Viewers do not have permission to start requirement stages', '查看者无权启动需求阶段'],
  reopen: ['Viewers do not have permission to reopen requirement stages', '查看者无权重新开启需求阶段'],
  skip: ['Viewers do not have permission to skip requirement stages', '查看者无权跳过需求阶段'],
  restore: ['Viewers do not have permission to restore requirement stages', '查看者无权恢复需求阶段'],
  block: ['Viewers do not have permission to block requirement stages', '查看者无权标记阻塞阶段'],
  unblock: ['Viewers do not have permission to unblock requirement stages', '查看者无权解除阶段阻塞'],
};

// ============================================================
// Routes
// ============================================================

export async function registerRequirementRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  // 1. List requirements for a team
  app.get<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/requirements',
    async (req, reply) => {
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      const query = RequirementListQuerySchema.parse(req.query ?? {});

      const conditions = [eq(requirements.teamId, team.id)];
      if (query.sprintId) {
        conditions.push(eq(requirements.sprintId, query.sprintId));
      }
      if (!query.includeArchived) {
        conditions.push(isNull(requirements.archivedAt));
      }

      const rows = await ctx.db
        .select()
        .from(requirements)
        .where(and(...conditions))
        .orderBy(asc(requirements.position), desc(requirements.updatedAt));

      let hydrated = await hydrateRequirements(ctx.db, rows, {
        viewerUserId: auth.user.id,
      });
      if (query.boardStatus) {
        hydrated = hydrated.filter((r) => r.boardStatus === query.boardStatus);
      }
      if (query.assigneeUserId) {
        hydrated = hydrated.filter((r) =>
          r.stages.some((s) => isStageAssignedToUser(s, query.assigneeUserId)),
        );
      }
      if (query.mine) {
        hydrated = hydrated.filter((r) => isRequirementMine(r, auth.user.id));
      }
      if (query.search?.trim()) {
        const needle = query.search.trim().toLowerCase();
        hydrated = hydrated.filter(
          (r) =>
            r.code.toLowerCase().includes(needle) ||
            r.title.toLowerCase().includes(needle) ||
            r.prdContent.toLowerCase().includes(needle),
        );
      }
      return reply.send({ requirements: hydrated });
    },
  );

  // 2. Startup / reconnect / focus full or incremental sync from entity tables
  app.get<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/requirements/sync',
    async (req, reply) => {
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      const query = RequirementSyncQuerySchema.parse(req.query ?? {});

      const [sprintDepartments, sprintRows, allReqRows, notifResult] = await Promise.all([
        listSprintDepartments(ctx.db, team.id, auth.user.id),
        ctx.db
          .select()
          .from(sprints)
          .where(eq(sprints.teamId, team.id))
          .orderBy(desc(sprints.createdAt)),
        ctx.db
          .select()
          .from(requirements)
          .where(
            and(
              eq(requirements.teamId, team.id),
              ...(query.sprintId ? [eq(requirements.sprintId, query.sprintId)] : []),
              ...(!query.includeArchived ? [isNull(requirements.archivedAt)] : []),
            ),
          )
          .orderBy(asc(requirements.position), desc(requirements.updatedAt)),
        listUserNotifications(ctx.db, auth.user.id, {
          teamId: team.id,
          unreadOnly: true,
          includePendingActions: true,
          limit: 100,
        }),
      ]);

      const serializedSprints = sortSprints(sprintRows.map(serializeSprint));
      const activeSprint = selectActiveSprint(serializedSprints, soleDepartmentId(sprintDepartments));

      const allHydrated = await hydrateRequirements(ctx.db, allReqRows, {
        viewerUserId: auth.user.id,
      });
      const myRequirements = allHydrated.filter((r) =>
        isRequirementMine(r, auth.user.id),
      );

      let syncedRequirements = allHydrated;
      if (query.since) {
        const sinceMs = new Date(query.since).getTime();
        if (!Number.isNaN(sinceMs)) {
          syncedRequirements = allHydrated.filter(
            (r) => new Date(r.updatedAt).getTime() >= sinceMs,
          );
        }
      }

      return reply.send({
        syncedAt: new Date().toISOString(),
        activeSprint,
        sprintDepartments,
        sprints: serializedSprints,
        requirements: syncedRequirements,
        myRequirements,
        unreadNotifications: notifResult.notifications,
        unreadCount: notifResult.unreadCount,
      });
    },
  );

  // 3. Create requirement (code allocation + stages in one transaction)
  app.post<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/requirements',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'member',
        tLocale(locale, 'Viewers do not have permission to create requirements', '查看者无权创建需求'),
        locale,
      );

      const body = CreateRequirementRequestSchema.parse(req.body ?? {});
      if (body.prdContent) {
        const findings = scanForSecrets(body.prdContent);
        if (findings.length > 0) {
          return reply.code(422).send(secretBlocked(locale, findings, 'prd'));
        }
      }
      if (body.ownerUserId) {
        await assertTeamMember(ctx.db, team.id, body.ownerUserId, ownerError(locale));
      }
      const stagesInput = normalizeInitialRequirementStages(body.stages ?? []);
      const boardStatus = deriveRequirementStatus(stagesInput);

      const { result: created } = await runWorkflow(ctx, async (tx, fx) => {
        const { departmentId, sprintId } = await resolveRequirementSchedule(tx, {
          teamId: team.id, userId: auth.user.id, departmentId: body.departmentId, sprintId: body.sprintId,
        }, locale);
        const code = await allocateRequirementCode(tx, team.id);
        const [row] = await tx
          .insert(requirements)
          .values({
            id: newId(),
            teamId: team.id,
            sprintId,
            dueDate: body.dueDate,
            code,
            title: body.title.trim(),
            prdContent: body.prdContent,
            prdLinks: body.prdLinks,
            boardStatus,
            priority: body.priority,
            ownerUserId: body.ownerUserId ?? auth.user.id,
            departmentId,
            position: body.position ?? 0,
            createdByUserId: auth.user.id,
          })
          .returning();

        if (stagesInput.length > 0) {
          await syncRequirementStages(tx, fx, {
            requirement: row,
            stagesInput,
            actorUserId: auth.user.id,
            actorDisplayName: auth.user.displayName,
            actorRole: team.role,
            locale,
            isInitialCreation: true,
          });
        } else {
          await ensureRequirementGroupSessionTx(tx, fx, {
            reqRow: row,
            stages: [],
            locale,
            postWelcomeIfCreated: true,
          });
        }

        await writeAuditLog(tx, {
          teamId: team.id,
          actorUserId: auth.user.id,
          action: 'requirement.created',
          resourceType: 'requirement',
          resourceId: row.id,
          metadata: { code: row.code, title: row.title, sprintId, boardStatus },
        });
        fx.publish({
          teamId: team.id,
          requirementId: row.id,
          requirementCode: row.code,
          sprintId: row.sprintId,
          boardStatus,
          action: 'created',
          updatedAt: row.updatedAt,
        });
        return row;
      });

      const hydrated = (await loadRequirementById(ctx.db, created.id, {
        viewerUserId: auth.user.id,
      }))!;
      return reply.code(201).send({ requirement: hydrated });
    },
  );

  // 4. Get single requirement detail
  app.get<{ Params: { id: string } }>(
    '/api/v1/requirements/:id',
    async (req, reply) => {
      const { auth, row } = await loadRequirementRoute(ctx, req, req.params.id);
      const [hydrated] = await hydrateRequirements(ctx.db, [row], {
        viewerUserId: auth.user.id,
      });
      return reply.send({ requirement: hydrated });
    },
  );

  // 5. Update requirement metadata / PRD / sprint and optionally the stage list
  app.patch<{ Params: { id: string } }>(
    '/api/v1/requirements/:id',
    async (req, reply) => {
      const { locale, auth, team, row: existing } = await loadRequirementRoute(
        ctx,
        req,
        req.params.id,
        { deniedEn: 'Viewers do not have permission to edit requirements', deniedZh: '查看者无权编辑需求' },
      );

      const body = UpdateRequirementRequestSchema.parse(req.body ?? {});
      if (body.prdContent) {
        const findings = scanForSecrets(body.prdContent);
        if (findings.length > 0) {
          return reply.code(422).send(secretBlocked(locale, findings, 'prd'));
        }
      }
      if (body.ownerUserId) {
        await assertTeamMember(ctx.db, team.id, body.ownerUserId, ownerError(locale));
      }

      await runWorkflow(ctx, async (tx, fx) => {
        const locked = await lockRequirement(tx, existing.id, locale);
        const schedule = await resolveRequirementSchedule(tx, {
          teamId: team.id, userId: auth.user.id, departmentId: body.departmentId, sprintId: body.sprintId,
        }, locale, locked);

        const prdChanged =
          body.prdContent !== undefined && body.prdContent !== locked.prdContent;
        const prdLinksChanged =
          body.prdLinks !== undefined &&
          JSON.stringify(body.prdLinks) !== JSON.stringify(locked.prdLinks ?? []);
        const titleChanged =
          body.title !== undefined && body.title.trim() !== locked.title;
        const priorityChanged =
          body.priority !== undefined && body.priority !== locked.priority;
        const ownerChanged =
          body.ownerUserId !== undefined && body.ownerUserId !== locked.ownerUserId;

        const archivedChanged =
          body.archived !== undefined &&
          Boolean(body.archived) !== Boolean(locked.archivedAt);

        const now = new Date();
        if (prdChanged) await retireMemorySources(tx, 'requirement', [locked.id], auth.user.id, '需求原文已修订');
        const [updated] = await tx
          .update(requirements)
          .set({
            ...(body.sprintId !== undefined ? { sprintId: schedule.sprintId } : {}),
            ...(body.dueDate !== undefined ? { dueDate: body.dueDate } : {}),
            ...(body.title !== undefined ? { title: body.title.trim() } : {}),
            ...(body.prdContent !== undefined ? { prdContent: body.prdContent } : {}),
            ...(body.prdLinks !== undefined ? { prdLinks: body.prdLinks } : {}),
            ...(body.priority !== undefined ? { priority: body.priority } : {}),
            ...(body.ownerUserId !== undefined ? { ownerUserId: body.ownerUserId } : {}),
            ...(body.departmentId !== undefined ? { departmentId: schedule.departmentId } : {}),
            ...(body.position !== undefined ? { position: body.position } : {}),
            ...(body.archived !== undefined
              ? { archivedAt: body.archived ? (locked.archivedAt ?? now) : null }
              : {}),
            updatedAt: now,
          })
          .where(eq(requirements.id, locked.id))
          .returning();

        let currentStages =
          body.stages !== undefined
            ? await syncRequirementStages(tx, fx, {
                requirement: updated,
                stagesInput: body.stages,
                actorUserId: auth.user.id,
                actorDisplayName: auth.user.displayName,
                actorRole: team.role,
                locale,
              })
            : await loadStageRows(tx, updated.id);

        const { groupSessionId } = await ensureRequirementGroupSessionTx(tx, fx, {
          reqRow: updated,
          stages: currentStages,
          locale,
          announceNewMembers: ownerChanged,
        });

        if (titleChanged) {
          await tx
            .update(sessions)
            .set({
              title: formatRequirementGroupTitle(updated, locale),
              updatedAt: now,
            })
            .where(eq(sessions.id, groupSessionId));
          fx.queueSessionUpdated(groupSessionId);
        }

        const boardStatus = await recomputeRequirementBoardStatus(tx, updated, now, false);

        // PRD changed → post chronological transition in group chat + notify active stage assignees
        if (prdChanged || prdLinksChanged) {
          const prdNoticeText = tLocale(
            locale,
            `${auth.user.displayName} updated the PRD for "${updated.title}"`,
            `${auth.user.displayName} 更新了「${updated.title}」的 PRD 需求文档`,
          );
          const activeAssigneeIds = Array.from(
            new Set(
              currentStages
                .filter((st) => st.status === 'active')
                .flatMap((st) => getStageAssigneeIds(st))
                .filter((uid) => uid !== auth.user.id),
            ),
          );
          const postedPrd = await postRequirementTransitionTx(tx, fx, {
            reqRow: updated,
            stages: currentStages,
            actorUserId: auth.user.id,
            actorDisplayName: auth.user.displayName,
            content: prdNoticeText,
            mentionedUserIds: activeAssigneeIds,
            transitionPayload: {
              transitionKind: 'prd_updated',
              requirementId: updated.id,
              requirementCode: updated.code,
              requirementTitle: updated.title,
              nextBoardStatus: boardStatus,
              actorUserId: auth.user.id,
              actorDisplayName: auth.user.displayName,
              summary: prdNoticeText,
            },
            locale,
          });

          if (prdChanged) {
            const notified = new Set<string>();
            for (const st of currentStages) {
              if (st.status !== 'active') continue;
              for (const assigneeUid of getStageAssigneeIds(st)) {
                if (assigneeUid === auth.user.id || notified.has(assigneeUid)) {
                  continue;
                }
                notified.add(assigneeUid);
                await fx.notify({
                  teamId: updated.teamId,
                  recipientUserId: assigneeUid,
                  actorUserId: auth.user.id,
                  actorDisplayName: auth.user.displayName,
                  requirementId: updated.id,
                  requirementCode: updated.code,
                  requirementTitle: updated.title,
                  stageId: st.id,
                  stageName: st.name,
                  kind: 'requirement_updated',
                  title: tLocale(
                    locale,
                    `[${updated.code}] PRD updated for "${updated.title}"`,
                    `[${updated.code}] 需求文档 (PRD) 已更新`,
                  ),
                  body: prdNoticeText,
                  payload: {
                    field: 'prdContent',
                    groupSessionId: postedPrd.groupSessionId,
                    groupMessageId: postedPrd.message.id,
                    groupMessageSeq: postedPrd.latestMessageSeq,
                  },
                });
              }
            }
          }
        } else if (titleChanged || priorityChanged || ownerChanged || archivedChanged) {
          const metaParts: string[] = [];
          if (titleChanged) metaParts.push(tLocale(locale, `title → "${updated.title}"`, `标题 → 「${updated.title}」`));
          if (priorityChanged) metaParts.push(tLocale(locale, `priority → ${updated.priority}`, `优先级 → ${updated.priority}`));
          if (ownerChanged) metaParts.push(tLocale(locale, 'owner updated', '需求负责人已变更'));
          if (archivedChanged) {
            metaParts.push(
              updated.archivedAt
                ? tLocale(locale, 'archived', '已归档')
                : tLocale(locale, 'unarchived', '已取消归档'),
            );
          }
          const metaText = tLocale(
            locale,
            `${auth.user.displayName} updated requirement (${metaParts.join(' · ')})`,
            `${auth.user.displayName} 更新了需求信息（${metaParts.join(' · ')}）`,
          );
          await postRequirementTransitionTx(tx, fx, {
            reqRow: updated,
            stages: currentStages,
            actorUserId: auth.user.id,
            actorDisplayName: auth.user.displayName,
            content: metaText,
            transitionPayload: {
              transitionKind: 'requirement_updated',
              requirementId: updated.id,
              requirementCode: updated.code,
              requirementTitle: updated.title,
              nextBoardStatus: boardStatus,
              actorUserId: auth.user.id,
              actorDisplayName: auth.user.displayName,
              summary: metaText,
            },
            locale,
          });
        }

        await writeAuditLog(tx, {
          teamId: team.id,
          actorUserId: auth.user.id,
          action: 'requirement.updated',
          resourceType: 'requirement',
          resourceId: updated.id,
          metadata: { code: updated.code, boardStatus, sprintId: updated.sprintId },
        });
        fx.publish({
          teamId: team.id,
          requirementId: updated.id,
          requirementCode: updated.code,
          sprintId: updated.sprintId,
          boardStatus,
          action: 'updated',
          updatedAt: now,
        });
      });

      const hydrated = (await loadRequirementById(ctx.db, existing.id, {
        viewerUserId: auth.user.id,
      }))!;
      return reply.send({ requirement: hydrated });
    },
  );

  // 6. Delete requirement
  app.delete<{ Params: { id: string } }>(
    '/api/v1/requirements/:id',
    async (req, reply) => {
      const { auth, team, row: existing } = await loadRequirementRoute(
        ctx,
        req,
        req.params.id,
        { deniedEn: 'Viewers do not have permission to delete requirements', deniedZh: '查看者无权删除需求' },
      );

      await runWorkflow(ctx, async (tx, fx) => {
        await tx
          .delete(sessions)
          .where(
            and(
              eq(sessions.requirementId, existing.id),
              eq(sessions.sessionKind, 'requirement_group'),
            ),
          );
        await tx.delete(requirements).where(eq(requirements.id, existing.id));
        await writeAuditLog(tx, {
          teamId: team.id,
          actorUserId: auth.user.id,
          action: 'requirement.deleted',
          resourceType: 'requirement',
          resourceId: existing.id,
          metadata: { code: existing.code, title: existing.title },
        });
        fx.publish({
          teamId: team.id,
          requirementId: existing.id,
          requirementCode: existing.code,
          sprintId: existing.sprintId,
          boardStatus: existing.boardStatus,
          action: 'deleted',
        });
      });

      return reply.send({ ok: true });
    },
  );

  // 7. Replace the stage list (structure: add / remove / rename / reorder / assign).
  //    Members may NOT change existing stage statuses here — use the flow commands.
  app.put<{ Params: { id: string } }>(
    '/api/v1/requirements/:id/stages',
    async (req, reply) => {
      const { locale, auth, team, row: existing } = await loadRequirementRoute(
        ctx,
        req,
        req.params.id,
        { deniedEn: 'Viewers do not have permission to edit requirement stages', deniedZh: '查看者无权修改需求阶段' },
      );
      const body = UpsertRequirementStagesRequestSchema.parse(req.body ?? {});

      const { notifications } = await runWorkflow(ctx, async (tx, fx) => {
        const locked = await lockRequirement(tx, existing.id, locale);
        const now = new Date();
        const stages = await syncRequirementStages(tx, fx, {
          requirement: locked,
          stagesInput: body.stages,
          actorUserId: auth.user.id,
          actorDisplayName: auth.user.displayName,
          actorRole: team.role,
          locale,
        });
        const boardStatus = await recomputeRequirementBoardStatus(tx, locked, now);

        await writeAuditLog(tx, {
          teamId: team.id,
          actorUserId: auth.user.id,
          action: 'requirement.stages_updated',
          resourceType: 'requirement',
          resourceId: locked.id,
          metadata: {
            code: locked.code,
            stageCount: stages.length,
            activeStageCount: stages.filter((s) => s.status === 'active').length,
          },
        });
        fx.publish({
          teamId: team.id,
          requirementId: locked.id,
          requirementCode: locked.code,
          sprintId: locked.sprintId,
          boardStatus,
          action: 'stages_updated',
          updatedAt: now,
        });
      });

      const hydrated = (await loadRequirementById(ctx.db, existing.id, {
        viewerUserId: auth.user.id,
      }))!;
      return reply.send({ requirement: hydrated, notifications });
    },
  );

  // 8. Stage context (PRD + upstream handoffs + mandatory Skills + requirement tab sessions + group chat summary)
  app.get<{ Params: { id: string; stageId: string } }>(
    '/api/v1/requirements/:id/stages/:stageId/context',
    async (req, reply) => {
      const { locale, auth, row } = await loadRequirementRoute(ctx, req, req.params.id);
      const ensuredGroupSessionId = await ensureRequirementGroupSession(
        ctx,
        row.id,
        locale,
      );
      const hydrated = (await loadRequirementById(ctx.db, row.id, {
        viewerUserId: auth.user.id,
      }))!;
      const stage = hydrated.stages.find((s) => s.id === req.params.stageId);
      if (!stage) {
        throw new AppError(
          404,
          'stage_not_found',
          tLocale(locale, 'Requirement stage not found', '需求阶段不存在'),
        );
      }
      const stageById = new Map(hydrated.stages.map((s) => [s.id, s]));

      const [handoffRows, requirementSessionRows, groupSessionRow, recentGroupMsgRows] =
        await Promise.all([
          ctx.db
            .select()
            .from(stageHandoffs)
            .where(eq(stageHandoffs.requirementId, hydrated.id))
            .orderBy(desc(stageHandoffs.createdAt), desc(stageHandoffs.version)),
          ctx.db
            .select()
            .from(sessions)
            .where(
              and(
                eq(sessions.requirementId, hydrated.id),
                eq(sessions.sessionKind, 'standard'),
              ),
            )
            .orderBy(asc(sessions.tabOrder), asc(sessions.createdAt)),
          ensuredGroupSessionId
            ? ctx.db
                .select()
                .from(sessions)
                .where(eq(sessions.id, ensuredGroupSessionId))
                .limit(1)
                .then((rows) => rows[0] ?? null)
            : Promise.resolve(null),
          ensuredGroupSessionId
            ? ctx.db
                .select()
                .from(messages)
                .where(eq(messages.sessionId, ensuredGroupSessionId))
                .orderBy(desc(messages.seq), desc(messages.createdAt))
                .limit(40)
            : Promise.resolve([]),
        ]);

      const confirmerIds = Array.from(new Set(handoffRows.map((h) => h.confirmedByUserId)));
      const userRows =
        confirmerIds.length > 0
          ? await ctx.db
              .select({ id: users.id, displayName: users.displayName })
              .from(users)
              .where(inArray(users.id, confirmerIds))
          : [];
      const userMap = new Map(userRows.map((u) => [u.id, u.displayName]));

      const dispatchStatusMap = await computeDispatchStatusMap(
        ctx.db,
        handoffRows,
        stageById,
      );

      const allHandoffs: StageHandoff[] = handoffRows.map((h) =>
        serializeStageHandoff(h, {
          fromStageName: stageById.get(h.fromStageId)?.name ?? null,
          toStageName: h.toStageId ? (stageById.get(h.toStageId)?.name ?? null) : null,
          confirmedByDisplayName: userMap.get(h.confirmedByUserId) ?? null,
          ...dispatchStatusMap.get(h.id),
        }),
      );
      const upstreamHandoffs = selectUpstreamHandoffs(allHandoffs, stage, stageById);

      // Mandatory Skills: team mandatory + stage mandatorySkillIds
      const [teamMandatoryRows, stageSkillRows] = await Promise.all([
        ctx.db
          .select()
          .from(skills)
          .where(
            and(
              sharedSkillFilter(hydrated.teamId),
              activePublishedSkill(ctx.db),
              eq(skills.enforcementMode, 'mandatory'),
            ),
          ),
        stage.mandatorySkillIds.length > 0
          ? ctx.db
              .select()
              .from(skills)
              .where(
                and(
                  sharedSkillFilter(hydrated.teamId),
                  activePublishedSkill(ctx.db),
                  inArray(skills.id, stage.mandatorySkillIds),
                ),
              )
          : Promise.resolve([]),
      ]);
      const skillById = new Map<string, typeof skills.$inferSelect>();
      for (const s of [...teamMandatoryRows, ...stageSkillRows]) {
        skillById.set(s.id, s);
      }

      const [enrichedSessions, enrichedGroupSession] = await Promise.all([
        Promise.all(requirementSessionRows.map((s) => loadEnrichedSession(ctx, s))),
        groupSessionRow ? loadEnrichedSession(ctx, groupSessionRow) : Promise.resolve(null),
      ]);
      const groupMemberNames = (enrichedGroupSession?.members ?? []).map(
        (m) => m.displayName,
      );
      const groupMessages = recentGroupMsgRows
        .reverse()
        .map(serializeMessage)
        .map((m) =>
          localizeRequirementGroupMessageForViewer(m, {
            requirement: hydrated,
            memberNames: groupMemberNames,
            locale,
          }),
        );
      const groupLatestMessageSeq = groupSessionRow?.latestMessageSeq ?? 0;

      return reply.send({
        requirement: hydrated,
        stage,
        upstreamHandoffs,
        allHandoffs,
        mandatorySkills: Array.from(skillById.values()).map((s) => serializeSkill(s)),
        sessions: enrichedSessions,
        groupSession: enrichedGroupSession,
        groupMessages,
        groupLatestMessageSeq,
        renderedContextMarkdown: renderRequirementContextMarkdown({
          requirement: hydrated,
          stage,
          upstreamHandoffs,
          groupMessages,
        }),
      });
    },
  );

  // 8.5 Requirement Group Chat Context (mounted PRD + stages + active cards + incremental messages + dev sessions + bot profile)
  app.get<{ Params: { id: string } }>(
    '/api/v1/requirements/:id/group-context',
    async (req, reply) => {
      const { locale, auth, row } = await loadRequirementRoute(ctx, req, req.params.id);
      const query = RequirementGroupContextQuerySchema.parse(req.query ?? {});
      const groupSessionId = await ensureRequirementGroupSession(ctx, row.id, locale);
      if (!groupSessionId) {
        throw new AppError(
          404,
          'requirement_not_found',
          tLocale(locale, 'Requirement not found', '需求不存在'),
        );
      }

      const [hydrated, groupSessionRow, devSessionRows, activeCardRows] =
        await Promise.all([
          loadRequirementById(ctx.db, row.id, { viewerUserId: auth.user.id }),
          ctx.db
            .select()
            .from(sessions)
            .where(eq(sessions.id, groupSessionId))
            .limit(1)
            .then((rows) => rows[0]!),
          ctx.db
            .select()
            .from(sessions)
            .where(
              and(
                eq(sessions.requirementId, row.id),
                eq(sessions.sessionKind, 'standard'),
              ),
            )
            .orderBy(asc(sessions.tabOrder), asc(sessions.createdAt)),
          ctx.db
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.sessionId, groupSessionId),
                eq(messages.messageKind, 'workflow_card'),
                sql`${messages.cardPayload}->>'status' IN ('pending', 'in_progress')`,
              ),
            )
            .orderBy(asc(messages.seq)),
        ]);

      const msgConditions = [eq(messages.sessionId, groupSessionId)];
      let hasMore = false;
      let serializedMessages: ReturnType<typeof serializeMessage>[];
      const parsedMessageIds = query.messageIds
        ? Array.from(
            new Set(
              query.messageIds
                .split(',')
                .map((id) => id.trim())
                .filter(Boolean),
            ),
          ).slice(0, 20)
        : [];

      if (parsedMessageIds.length > 0) {
        const msgRows = await ctx.db
          .select()
          .from(messages)
          .where(
            and(
              ...msgConditions,
              inArray(messages.id, parsedMessageIds),
            ),
          )
          .orderBy(asc(messages.seq), asc(messages.createdAt));
        hasMore = false;
        serializedMessages = msgRows.map(serializeMessage);
      } else if (query.aroundSeq !== undefined) {
        const win = query.window ?? 3;
        const minSeq = Math.max(1, query.aroundSeq - win);
        const maxSeq = query.aroundSeq + win;
        const msgRows = await ctx.db
          .select()
          .from(messages)
          .where(
            and(
              ...msgConditions,
              gte(messages.seq, minSeq),
              lte(messages.seq, maxSeq),
            ),
          )
          .orderBy(asc(messages.seq), asc(messages.createdAt));
        hasMore = minSeq > 1 || maxSeq < groupSessionRow.latestMessageSeq;
        serializedMessages = msgRows.map(serializeMessage);
      } else if (query.beforeSeq !== undefined) {
        const msgRows = await ctx.db
          .select()
          .from(messages)
          .where(and(...msgConditions, lt(messages.seq, query.beforeSeq)))
          .orderBy(desc(messages.seq), desc(messages.createdAt))
          .limit(query.limit + 1);
        hasMore = msgRows.length > query.limit;
        serializedMessages = msgRows
          .slice(0, query.limit)
          .reverse()
          .map(serializeMessage);
      } else if (query.afterSeq !== undefined) {
        msgConditions.push(gt(messages.seq, query.afterSeq));
        const msgRows = await ctx.db
          .select()
          .from(messages)
          .where(and(...msgConditions))
          .orderBy(asc(messages.seq), asc(messages.createdAt))
          .limit(query.limit + 1);
        hasMore = msgRows.length > query.limit;
        serializedMessages = msgRows.slice(0, query.limit).map(serializeMessage);
      } else {
        const msgRows = await ctx.db
          .select()
          .from(messages)
          .where(and(...msgConditions))
          .orderBy(desc(messages.seq), desc(messages.createdAt))
          .limit(query.limit + 1);
        hasMore = msgRows.length > query.limit;
        serializedMessages = msgRows
          .slice(0, query.limit)
          .reverse()
          .map(serializeMessage);
      }
      const serializedActiveCards = activeCardRows.map(serializeMessage);

      const [enrichedGroupSession, enrichedDevSessions] = await Promise.all([
        loadEnrichedSession(ctx, groupSessionRow),
        Promise.all(devSessionRows.map((s) => loadEnrichedSession(ctx, s))),
      ]);
      const groupMemberNames = (enrichedGroupSession.members ?? []).map(
        (m) => m.displayName,
      );
      const localizedMessages = serializedMessages.map((m) =>
        localizeRequirementGroupMessageForViewer(m, {
          requirement: hydrated!,
          memberNames: groupMemberNames,
          locale,
        }),
      );

      const includeMarkdown = query.includeContextMarkdown !== false;
      const renderedContextMarkdown = includeMarkdown
        ? renderRequirementGroupContextMarkdown({
            requirement: hydrated!,
            messages: localizedMessages,
            maxPrdChars: query.compact ? 4000 : 8000,
            maxMessages: query.compact ? 30 : 60,
          })
        : '';

      return reply.send({
        requirement: hydrated!,
        groupSession: enrichedGroupSession,
        bot: getRequirementBotProfile(locale),
        messages: localizedMessages,
        latestMessageSeq: groupSessionRow.latestMessageSeq,
        hasMore,
        activeCards: serializedActiveCards,
        sessions: enrichedDevSessions,
        renderedContextMarkdown,
      });
    },
  );

  // 8.55 Zero-LLM Hybrid Search over Requirement Group Chat (Progressive Disclosure)
  app.get<{ Params: { id: string } }>(
    '/api/v1/requirements/:id/group/search',
    async (req, reply) => {
      const { locale, row } = await loadRequirementRoute(ctx, req, req.params.id);
      const query = SearchRequirementGroupQuerySchema.parse(req.query ?? {});

      let kinds: MessageKind[] | undefined;
      if (query.kinds?.trim()) {
        const rawKinds = query.kinds
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean);
        kinds = rawKinds.map((v) => MessageKindSchema.parse(v));
      }

      let cardKinds: WorkflowCardKind[] | undefined;
      if (query.cardKinds?.trim()) {
        const rawCardKinds = query.cardKinds
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean);
        cardKinds = rawCardKinds.map((v) => WorkflowCardKindSchema.parse(v));
      }

      await ensureRequirementGroupSession(ctx, row.id, locale);
      const result = await searchRequirementGroupMessages(ctx.db, {
        teamId: row.teamId,
        requirementId: row.id,
        query: query.q,
        kinds,
        cardKinds,
        author: query.author,
        limit: query.limit ?? 8,
        locale,
      });

      return reply.send(result);
    },
  );

  // 8.6 Resolve a workflow card directly in the Requirement Group Chat
  app.post<{ Params: { id: string; messageId: string } }>(
    '/api/v1/requirements/:id/group/cards/:messageId/action',
    async (req, reply) => {
      const { actor } = await loadRequirementRoute(ctx, req, req.params.id, {
        deniedEn: 'Viewers do not have permission to act on workflow cards',
        deniedZh: '查看者无权处理需求协作卡片',
      });
      const body = ResolveGroupCardActionRequestSchema.parse(req.body ?? {});
      const result = await resolveGroupCardAction(ctx, {
        requirementId: req.params.id,
        messageId: req.params.messageId,
        stageId: body.stageId,
        action: body.action,
        sessionId: body.sessionId ?? null,
        note: body.note ?? null,
        actor,
      });
      return reply.send(result);
    },
  );

  // 8.7 Cancel / Reopen requirement
  app.post<{ Params: { id: string } }>(
    '/api/v1/requirements/:id/cancel',
    async (req, reply) => {
      const { actor } = await loadRequirementRoute(ctx, req, req.params.id, {
        deniedEn: 'Viewers do not have permission to cancel requirements',
        deniedZh: '查看者无权取消需求',
      });
      const body = CancelRequirementRequestSchema.parse(req.body ?? {});
      const result = await cancelRequirement(ctx, {
        requirementId: req.params.id,
        reason: body.reason ?? null,
        actor,
      });
      return reply.send(result);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/requirements/:id/reopen',
    async (req, reply) => {
      const { actor } = await loadRequirementRoute(ctx, req, req.params.id, {
        deniedEn: 'Viewers do not have permission to reopen requirements',
        deniedZh: '查看者无权重新开启需求',
      });
      const result = await reopenRequirement(ctx, {
        requirementId: req.params.id,
        actor,
      });
      return reply.send(result);
    },
  );

  // 9. Stage status commands: start | reopen | skip | restore | block | unblock
  //    (start also re-opens a done stage for backwards compatibility)
  for (const command of ['start', 'reopen', 'skip', 'restore', 'block', 'unblock'] as const) {
    app.post<{ Params: { id: string; stageId: string } }>(
      `/api/v1/requirements/:id/stages/:stageId/${command}`,
      async (req, reply) => {
        const [deniedEn, deniedZh] = STAGE_COMMAND_DENIED[command];
        const { actor } = await loadRequirementRoute(ctx, req, req.params.id, {
          deniedEn,
          deniedZh,
        });
        const body = StageTransitionRequestSchema.parse(req.body ?? {});
        const result = await transitionStage(ctx, {
          requirementId: req.params.id,
          stageId: req.params.stageId,
          command,
          reason: body.reason ?? null,
          actor,
        });
        return reply.send(result);
      },
    );
  }

  // 9.1 Unified stage transition endpoint (`{ command, reason? }`)
  app.post<{ Params: { id: string; stageId: string } }>(
    '/api/v1/requirements/:id/stages/:stageId/transition',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const body = StageTransitionRequestSchema.parse(req.body ?? {});
      if (!body.command) {
        throw new AppError(
          400,
          'missing_stage_command',
          tLocale(locale, 'Transition command is required', '必须提供阶段流转命令'),
        );
      }
      const [deniedEn, deniedZh] = STAGE_COMMAND_DENIED[body.command];
      const { actor } = await loadRequirementRoute(ctx, req, req.params.id, {
        deniedEn,
        deniedZh,
      });
      const result = await transitionStage(ctx, {
        requirementId: req.params.id,
        stageId: req.params.stageId,
        command: body.command,
        reason: body.reason ?? null,
        actor,
      });
      return reply.send(result);
    },
  );

  // 9.5 Direct 1-click stage status update (pending | active | blocked | done | skipped)
  app.patch<{ Params: { id: string; stageId: string } }>(
    '/api/v1/requirements/:id/stages/:stageId/status',
    async (req, reply) => {
      const { actor } = await loadRequirementRoute(ctx, req, req.params.id, {
        deniedEn: 'Viewers do not have permission to update stage status',
        deniedZh: '查看者无权修改阶段状态',
      });
      const rawBody = (req.body ?? {}) as Record<string, unknown>;
      const body = UpdateRequirementStageStatusRequestSchema.parse(rawBody);
      const reason =
        typeof rawBody.reason === 'string' ? rawBody.reason.slice(0, 1000) : null;
      const result = await setStageStatusDirect(ctx, {
        requirementId: req.params.id,
        stageId: req.params.stageId,
        status: body.status,
        reason,
        actor,
      });
      return reply.send(result);
    },
  );

  // 10. Handoff: `stage_complete` (finish + notify next) or `contract_change` (push change)
  app.post<{ Params: { id: string; stageId: string } }>(
    '/api/v1/requirements/:id/stages/:stageId/handoff',
    async (req, reply) => {
      const { locale, actor } = await loadRequirementRoute(ctx, req, req.params.id, {
        deniedEn: 'Viewers do not have permission to submit stage handoffs',
        deniedZh: '查看者无权提交阶段交接文档',
      });
      const body = SubmitStageHandoffRequestSchema.parse(req.body ?? {});
      const findings = scanForSecrets(body.markdownContent);
      if (findings.length > 0) {
        return reply.code(422).send(secretBlocked(locale, findings, 'handoff'));
      }
      const result = await submitStageHandoff(ctx, {
        requirementId: req.params.id,
        stageId: req.params.stageId,
        body,
        actor,
      });
      return reply.code(201).send(result);
    },
  );

  app.post<{ Params: { id: string; handoffId: string } }>(
    '/api/v1/requirements/:id/handoffs/:handoffId/review',
    async (req, reply) => {
      const { locale, actor } = await loadRequirementRoute(ctx, req, req.params.id, {
        deniedEn: 'Viewers cannot review rework', deniedZh: '查看者无权复验',
      });
      const body = ReviewReworkRequestSchema.parse(req.body ?? {});
      const findings = scanForSecrets(body.note ?? '');
      if (findings.length) return reply.code(422).send(secretBlocked(locale, findings, 'handoff'));
      return reply.send(await reviewRework(ctx, {
        requirementId: req.params.id, handoffId: req.params.handoffId, body, actor,
      }));
    },
  );

  // 10.5 Batch per-stage task dispatch / rework / contract change
  app.post<{ Params: { id: string; stageId: string } }>(
    '/api/v1/requirements/:id/stages/:stageId/dispatch',
    async (req, reply) => {
      const { locale, actor } = await loadRequirementRoute(ctx, req, req.params.id, {
        deniedEn: 'Viewers do not have permission to dispatch stage tasks',
        deniedZh: '查看者无权分发阶段任务',
      });
      const body = DispatchStageTasksRequestSchema.parse(req.body ?? {});
      const combinedContent = body.items.map((i) => i.markdownContent).join('\n\n');
      const findings = scanForSecrets(combinedContent);
      if (findings.length > 0) {
        return reply.code(422).send(secretBlocked(locale, findings, 'handoff'));
      }
      const result = await dispatchStageTasks(ctx, {
        requirementId: req.params.id,
        stageId: req.params.stageId,
        body,
        actor,
      });
      return reply.code(201).send(result);
    },
  );

  // 11. Promote a project direct session into a requirement
  //     (current stage done|active + next stage pending + handoff + notification)
  app.post<{ Params: { id: string } }>(
    '/api/v1/sessions/:id/promote-to-requirement',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const teamIds = new Set(auth.teams.map((t) => t.id));
      const sessionRow = await assertSessionAccess(ctx, req.params.id, auth.user.id, teamIds, locale);
      const team = resolveTeamContext(auth, sessionRow.teamId, req);
      assertTeamRole(
        team,
        'member',
        tLocale(
          locale,
          'Viewers do not have permission to promote sessions to requirements',
          '查看者无权将对话转为需求',
        ),
        locale,
      );
      if (sessionRow.sessionKind === 'requirement_group') {
        throw new AppError(
          409,
          'requirement_group_protected',
          tLocale(
            locale,
            'Requirement group chat cannot be promoted into another requirement',
            '「需求沟通」不可升级为新的需求',
          ),
        );
      }

      const body = PromoteSessionToRequirementRequestSchema.parse(req.body ?? {});
      if (body.nextAssigneeUserId) {
        await assertTeamMember(ctx.db, team.id, body.nextAssigneeUserId, {
          code: 'invalid_stage_assignee',
          message: tLocale(
            locale,
            'Next stage assignee is not a member of this team',
            '下一阶段负责人不属于当前团队',
          ),
        });
      }

      const recentMsgs = await ctx.db
        .select()
        .from(messages)
        .where(eq(messages.sessionId, sessionRow.id))
        .orderBy(desc(messages.seq), desc(messages.createdAt))
        .limit(8);
      const transcript = recentMsgs
        .reverse()
        .map(
          (m) =>
            `- **${m.authorDisplayName ?? m.authorType}**: ${m.content.replace(/\s+/g, ' ').trim().slice(0, 300)}`,
        )
        .join('\n');

      const title = body.title?.trim() || sessionRow.title;
      const prdContent =
        body.prdContent?.trim() ||
        (transcript
          ? `Promoted from session "${sessionRow.title}".\n\n### Session Context\n${transcript}`
          : `Promoted from session "${sessionRow.title}".`);
      const handoffMarkdown =
        body.handoffMarkdown?.trim() ||
        (transcript
          ? `## Promoted Handoff Summary\n\n${transcript}`
          : `## Promoted Handoff Summary\n\nPromoted from session "${sessionRow.title}".`);

      const findings = scanForSecrets(`${prdContent}\n${handoffMarkdown}`);
      if (findings.length > 0) {
        return reply.code(422).send(secretBlocked(locale, findings, 'promote'));
      }

      // `currentStageStatus` supersedes the legacy `syncOnly` flag.
      const keepWorking = (body.currentStageStatus ?? (body.syncOnly ? 'active' : 'done')) === 'active';
      const handoffKind: StageHandoffKind = keepWorking ? 'contract_change' : 'stage_complete';

      const { result, notifications } = await runWorkflow(ctx, async (tx, fx) => {
        const now = new Date();
        const sourceDepartment = body.departmentId === undefined && (sessionRow.departmentId || sessionRow.projectId)
          ? await resolveWorkDepartment(tx, {
              teamId: team.id, userId: auth.user.id, projectId: sessionRow.projectId,
              departmentId: sessionRow.departmentId ?? undefined,
            })
          : body.departmentId;
        const { departmentId, sprintId } = await resolveRequirementSchedule(tx, {
          teamId: team.id, userId: auth.user.id, departmentId: sourceDepartment, sprintId: body.sprintId,
        }, locale);
        const code = await allocateRequirementCode(tx, team.id);
        const [createdReq] = await tx
          .insert(requirements)
          .values({
            id: newId(),
            teamId: team.id,
            sprintId,
            dueDate: body.dueDate,
            code,
            title,
            prdContent,
            prdLinks: body.prdLinks ?? [],
            boardStatus: 'in_progress',
            priority: body.priority,
            ownerUserId: auth.user.id,
            departmentId,
            position: 0,
            createdByUserId: auth.user.id,
          })
          .returning();

        const [stage1, stage2] = await tx
          .insert(requirementStages)
          .values([
            {
              id: newId(),
              requirementId: createdReq.id,
              teamId: team.id,
              name: body.currentStageName,
              position: 0,
              stepIndex: 0,
              status: keepWorking ? 'active' : 'done',
              assigneeUserId: auth.user.id,
              assigneeUserIds: [auth.user.id],
              mandatorySkillIds: [],
              createdAt: now,
              updatedAt: now,
            },
            {
              id: newId(),
              requirementId: createdReq.id,
              teamId: team.id,
              name: body.nextStageName,
              position: 1,
              stepIndex: 1,
              status: 'pending',
              assigneeUserId: body.nextAssigneeUserId ?? null,
              assigneeUserIds: body.nextAssigneeUserId
                ? [body.nextAssigneeUserId]
                : [],
              mandatorySkillIds: [],
              createdAt: now,
              updatedAt: now,
            },
          ])
          .returning();

        const [updatedSession] = await tx
          .update(sessions)
          .set({
            requirementId: createdReq.id,
            requirementStageId: stage1.id,
            tabOrder: 0,
            updatedAt: now,
          })
          .where(eq(sessions.id, sessionRow.id))
          .returning();

        const [handoffRow] = await tx
          .insert(stageHandoffs)
          .values({
            id: newId(),
            requirementId: createdReq.id,
            teamId: team.id,
            fromStageId: stage1.id,
            toStageId: stage2.id,
            version: 1,
            handoffKind,
            syncOnly: keepWorking,
            markdownContent: handoffMarkdown,
            gitRefs: body.gitRefs,
            generatedByAgentKind: body.generatedByAgentKind ?? null,
            confirmedByUserId: auth.user.id,
            createdAt: now,
          })
          .returning();

        await ensureRequirementGroupSessionTx(tx, fx, {
          reqRow: createdReq,
          stages: [stage1, stage2],
          locale,
          postWelcomeIfCreated: true,
        });

        const selfDelivery = !keepWorking && stage2.assigneeUserId === auth.user.id;
        const shouldNotifyStage2 = Boolean(stage2.assigneeUserId) && !selfDelivery;
        const notifId = shouldNotifyStage2 ? newId() : null;
        const promoSummary = handoffMarkdown.replace(/\s+/g, ' ').trim().slice(0, 220);
        const promoTitle = tLocale(
          locale,
          `[${createdReq.code}] Promoted & handed off to "${stage2.name}"`,
          `[${createdReq.code}] 对话已转为需求并交接至「${stage2.name}」`,
        );
        const promoTargetUserIds =
          shouldNotifyStage2 && stage2.assigneeUserId
            ? [stage2.assigneeUserId]
            : [];
        const promoRecipientStatuses: Record<string, WorkflowCardStatus> =
          Object.fromEntries(
            promoTargetUserIds.map((uid) => [
              uid,
              'pending' as WorkflowCardStatus,
            ]),
          );

        const postedCard = await postRequirementWorkflowCardTx(tx, fx, {
          reqRow: createdReq,
          stages: [stage1, stage2],
          actorUserId: auth.user.id,
          actorDisplayName: auth.user.displayName,
          mentionedUserIds: promoTargetUserIds,
          content: `${promoTitle}\n\n${promoSummary}`,
          compactSummary: `${promoTitle}: ${promoSummary}`,
          cardPayload: {
            cardKind: keepWorking ? 'contract_change' : 'handoff',
            status: selfDelivery ? 'resolved' : 'pending',
            requirementId: createdReq.id,
            requirementCode: createdReq.code,
            requirementTitle: createdReq.title,
            handoffId: handoffRow.id,
            notificationIds: notifId ? [notifId] : [],
            fromStageId: stage1.id,
            fromStageName: stage1.name,
            toStageId: stage2.id,
            toStageName: stage2.name,
            toStageIds: [stage2.id],
            toStageNames: [stage2.name],
            targetUserIds: promoTargetUserIds,
            targetDisplayNames: [],
            recipientStatuses: promoRecipientStatuses,
            resolvedCount: 0,
            totalRecipients: promoTargetUserIds.length,
            version: 1,
            title: promoTitle,
            markdownSummary: promoSummary,
            markdownContent: handoffMarkdown,
            gitRefs: body.gitRefs,
          },
          locale,
        });

        if (shouldNotifyStage2 && stage2.assigneeUserId && notifId) {
          const isSelfHandoff = stage2.assigneeUserId === auth.user.id;
          await fx.notify({
            id: notifId,
            teamId: team.id,
            recipientUserId: stage2.assigneeUserId,
            actorUserId: auth.user.id,
            actorDisplayName: auth.user.displayName,
            requirementId: createdReq.id,
            requirementCode: createdReq.code,
            requirementTitle: createdReq.title,
            stageId: stage2.id,
            stageName: stage2.name,
            handoffId: handoffRow.id,
            kind: keepWorking ? 'contract_change' : 'handoff_received',
            actionStatus: keepWorking ? 'pending' : 'none',
            title: promoTitle,
            body: promoSummary,
            payload: {
              fromStageId: stage1.id,
              fromStageName: stage1.name,
              toStageId: stage2.id,
              toStageName: stage2.name,
              promotedFromSessionId: sessionRow.id,
              version: 1,
              syncOnly: keepWorking,
              handoffKind,
              ...(isSelfHandoff ? { selfHandoff: true } : {}),
              groupSessionId: postedCard.groupSessionId,
              groupMessageId: postedCard.message.id,
              groupMessageSeq: postedCard.latestMessageSeq,
              ...(keepWorking ? { markdownContent: handoffMarkdown, gitRefs: body.gitRefs } : {}),
            },
          });
        }

        await writeAuditLog(tx, {
          teamId: team.id,
          actorUserId: auth.user.id,
          action: 'session.promoted_to_requirement',
          resourceType: 'requirement',
          resourceId: createdReq.id,
          metadata: {
            code: createdReq.code,
            sessionId: sessionRow.id,
            stage1Id: stage1.id,
            stage2Id: stage2.id,
          },
        });
        fx.publish({
          teamId: team.id,
          requirementId: createdReq.id,
          requirementCode: createdReq.code,
          sprintId: createdReq.sprintId,
          boardStatus: createdReq.boardStatus,
          action: 'created',
          updatedAt: now,
        });

        return { createdReq, stage1, stage2, updatedSession, handoffRow };
      });

      const [hydratedReq, enrichedSession] = await Promise.all([
        loadRequirementById(ctx.db, result.createdReq.id, {
          viewerUserId: auth.user.id,
        }),
        loadEnrichedSession(ctx, result.updatedSession),
      ]);
      await ctx.pubsub.publish(result.updatedSession.id, {
        kind: 'session_updated',
        session: enrichedSession,
      });

      return reply.code(201).send({
        requirement: hydratedReq!,
        session: enrichedSession,
        handoff: serializeStageHandoff(result.handoffRow, {
          fromStageName: result.stage1.name,
          toStageName: result.stage2.name,
          confirmedByDisplayName: auth.user.displayName,
        }),
        notifications,
      });
    },
  );
}

