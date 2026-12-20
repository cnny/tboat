import { retireMemorySources } from '../services/memory-governance.js';
import { assertSprintDepartment, listSprintDepartments, resolveRequirementSchedule } from '../services/sprints.js';
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  DispatchStageTaskItemSchema,
  PrdLinkSchema,
  RequirementBoardStatusSchema,
  RequirementPrioritySchema,
  RequirementStageInputSchema,
  RequirementStageStatusSchema,
  SprintStatusSchema,
  StageDispatchKindSchema,
  StageHandoffGitRefSchema,
  StageHandoffKindSchema,
  SubmitStageHandoffRequestSchema,
  deriveRequirementStatus,
  selectActiveSprint,
  soleDepartmentId,
  getStageAssigneeIds,
  hasMinimumRole,
  isStageAssignedToUser,
  type Locale,
  type Requirement,
  type RequirementBoardStatus,
  type RequirementPriority,
  type RequirementStageInput,
  type TeamRole,
} from '@tboat/protocol';
import {
  requirementStages,
  requirementTemplates,
  requirements,
  sessions,
  sprints,
  teamMembers,
  users,
} from '../db/schema.js';
import type { DbExecutor } from '../db/index.js';
import { scanForSecrets } from '../governance/secret-scanner.js';
import { AppError, writeAuditLog, type McpAuthContext } from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';
import { newId } from '../lib/crypto.js';
import { tLocale } from '../lib/i18n.js';
import {
  serializeRequirementTemplate,
  serializeSprint,
} from '../lib/serializers.js';
import { sortSprints } from '../routes/sprints.js';
import { ensureStarterRequirementTemplatesSeeded } from '../services/bootstrap.js';
import {
  ensureRequirementGroupSessionTx,
  formatRequirementGroupTitle,
  postRequirementTransitionTx,
} from '../services/requirement-group.js';
import {
  allocateRequirementCode,
  assertTeamMember,
  hydrateRequirements,
  isRequirementMine,
  loadRequirementById,
  loadStageRows,
  lockRequirement,
  recomputeRequirementBoardStatus,
  syncRequirementStages,
} from '../services/requirements.js';
import {
  cancelRequirement,
  dispatchStageTasks,
  reopenRequirement,
  setStageStatusDirect,
  submitStageHandoff,
  transitionStage,
  type StageStatusCommand,
  type WorkflowActor,
} from '../services/requirement-workflow.js';
import { runWorkflow } from '../services/workflow-tx.js';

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

function handleMcpToolError(err: unknown) {
  if (err instanceof AppError) {
    return jsonToolResult(
      { error: err.errorCode, message: err.message },
      true,
    );
  }
  throw err;
}

function summarizeBoardCounts(items: ReadonlyArray<Requirement>) {
  const byBoardStatus: Record<RequirementBoardStatus, number> = {
    todo: 0,
    in_progress: 0,
    blocked: 0,
    done: 0,
    canceled: 0,
  };
  const byPriority: Record<RequirementPriority, number> = {
    urgent: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const r of items) {
    byBoardStatus[r.boardStatus] = (byBoardStatus[r.boardStatus] ?? 0) + 1;
    byPriority[r.priority] = (byPriority[r.priority] ?? 0) + 1;
  }
  return { byBoardStatus, byPriority };
}

function toCompactRequirementItem(r: Requirement) {
  return {
    id: r.id,
    code: r.code,
    title: r.title,
    sprintId: r.sprintId,
    boardStatus: r.boardStatus,
    priority: r.priority,
    departmentId: r.departmentId,
    ownerUserId: r.ownerUserId,
    ownerDisplayName: r.ownerDisplayName,
    canceledAt: r.canceledAt ?? null,
    canceledReason: r.canceledReason ?? null,
    archivedAt: r.archivedAt ?? null,
    updatedAt: r.updatedAt,
    stages: r.stages.map((s) => ({
      id: s.id,
      name: s.name,
      position: s.position,
      stepIndex: s.stepIndex,
      status: s.status,
      dependsOnStageIds: s.dependsOnStageIds ?? [],
      blockedReason: s.blockedReason ?? null,
      assignees: s.assignees.map((a) => ({
        userId: a.userId,
        displayName: a.displayName,
      })),
    })),
  };
}

function normalizeInitialStages(
  stagesInput: RequirementStageInput[],
): RequirementStageInput[] {
  return stagesInput.map((stage, idx) => {
    const position = stage.position ?? idx;
    return {
      ...stage,
      position,
      stepIndex: stage.stepIndex ?? position,
      status: stage.status ?? 'pending',
    };
  });
}

async function resolveMcpWorkflowActor(
  db: DbExecutor,
  auth: McpAuthContext,
  locale: Locale,
  writeDenied?: { en: string; zh: string },
): Promise<WorkflowActor> {
  const [row] = await db
    .select({
      role: teamMembers.role,
      displayName: users.displayName,
    })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(
      and(
        eq(teamMembers.teamId, auth.teamId),
        eq(teamMembers.userId, auth.userId),
        eq(teamMembers.status, 'active'),
      ),
    )
    .limit(1);

  if (!row) {
    throw new AppError(
      403,
      'forbidden',
      tLocale(locale, 'Not a member of this team', '当前用户不属于该团队'),
    );
  }
  const role = row.role as TeamRole;
  if (writeDenied && !hasMinimumRole(role, 'member')) {
    throw new AppError(
      403,
      'forbidden',
      tLocale(locale, writeDenied.en, writeDenied.zh),
    );
  }
  return {
    userId: auth.userId,
    displayName: row.displayName,
    role,
    locale,
  };
}

async function resolveRequirementRow(
  db: DbExecutor,
  teamId: string,
  identifier: { requirementId?: string; requirementCode?: string },
  locale: Locale,
) {
  let reqId = identifier.requirementId?.trim() || null;
  if (!reqId && identifier.requirementCode?.trim()) {
    const [byCode] = await db
      .select({ id: requirements.id })
      .from(requirements)
      .where(
        and(
          eq(requirements.teamId, teamId),
          eq(requirements.code, identifier.requirementCode.trim().toUpperCase()),
        ),
      )
      .limit(1);
    reqId = byCode?.id ?? null;
  }
  if (!reqId) {
    throw new AppError(
      404,
      'requirement_not_found',
      tLocale(
        locale,
        'Requirement not found (provide a valid requirementId or requirementCode)',
        '需求不存在（请提供有效的 requirementId 或 requirementCode）',
      ),
    );
  }
  const [row] = await db
    .select()
    .from(requirements)
    .where(and(eq(requirements.id, reqId), eq(requirements.teamId, teamId)))
    .limit(1);
  if (!row) {
    throw new AppError(
      404,
      'requirement_not_found',
      tLocale(locale, 'Requirement not found in current team', '需求不存在或不属于当前团队'),
    );
  }
  return row;
}

async function resolveStageIdForRequirement(
  db: DbExecutor,
  requirementId: string,
  identifier: { stageId?: string; stageName?: string },
  locale: Locale,
): Promise<string> {
  const stageRows = await db
    .select({ id: requirementStages.id, name: requirementStages.name })
    .from(requirementStages)
    .where(eq(requirementStages.requirementId, requirementId))
    .orderBy(asc(requirementStages.position));

  if (identifier.stageId?.trim()) {
    const exact = stageRows.find((s) => s.id === identifier.stageId!.trim());
    if (!exact) {
      throw new AppError(
        404,
        'stage_not_found',
        tLocale(locale, 'Requirement stage not found', '需求阶段不存在'),
      );
    }
    return exact.id;
  }
  if (identifier.stageName?.trim()) {
    const needle = identifier.stageName.trim().toLowerCase();
    const matched = stageRows.find((s) => s.name.trim().toLowerCase() === needle);
    if (!matched) {
      throw new AppError(
        404,
        'stage_not_found',
        tLocale(
          locale,
          `Requirement stage "${identifier.stageName}" not found`,
          `未找到名称为「${identifier.stageName}」的需求阶段`,
        ),
      );
    }
    return matched.id;
  }
  throw new AppError(
    400,
    'missing_stage_identifier',
    tLocale(locale, 'Please provide stageId or stageName', '请提供 stageId 或 stageName'),
  );
}

/**
 * Registers all TBoat Requirement Board / Panel MCP tools on the `/mcp` server:
 *   - Read: `list_requirements`, `list_sprints`, `list_requirement_templates`, `list_team_members`
 *   - Write: `create_requirement`, `update_requirement`, `transition_requirement_stage`,
 *            `submit_stage_handoff`, `dispatch_stage_tasks`, `create_sprint`
 */
export function registerRequirementBoardMcpTools(
  server: McpServer,
  ctx: ServerContext,
  auth: McpAuthContext,
  locale: Locale,
  projectId: string | null = auth.localBinding?.projectId ?? null,
): void {
  // 1. list_requirements
  server.tool(
    'list_requirements',
    tLocale(
      locale,
      'List, search, filter, and count requirements on the team Requirement Board (by boardStatus, sprintId, priority, assigneeUserId, ownerUserId, mine, or keyword). Returns exact aggregate counts plus compact requirement & stage summaries; call get_requirement_context (supports single ID/code or batch requirementIds/requirementCodes up to 20) for full PRD/handoffs.',
      '查询、筛选并统计团队需求看板上的全部需求（支持按看板状态 boardStatus、迭代 sprintId、优先级、负责人、是否与我相关或关键词过滤），返回精确汇总计数与紧凑需求/阶段摘要；如需查看完整 PRD 与交接记录，可调用 get_requirement_context（支持单条或通过 requirementIds/requirementCodes 单次批量查询最多 20 条）。',
    ),
    {
      sprintId: z.string().min(1).optional(),
      boardStatus: RequirementBoardStatusSchema.optional(),
      priority: RequirementPrioritySchema.optional(),
      assigneeUserId: z.string().min(1).optional(),
      ownerUserId: z.string().min(1).optional(),
      mine: z.boolean().optional(),
      search: z.string().max(200).optional(),
      includeArchived: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async ({
      sprintId,
      boardStatus,
      priority,
      assigneeUserId,
      ownerUserId,
      mine,
      search,
      includeArchived = false,
      limit = 50,
    }) => {
      try {
        const conditions = [eq(requirements.teamId, auth.teamId)];
        if (sprintId) {
          conditions.push(eq(requirements.sprintId, sprintId));
        }
        if (!includeArchived) {
          conditions.push(isNull(requirements.archivedAt));
        }

        const [sprintDepartments, sprintRows, reqRows] = await Promise.all([
          listSprintDepartments(ctx.db, auth.teamId, auth.userId),
          ctx.db
            .select()
            .from(sprints)
            .where(eq(sprints.teamId, auth.teamId))
            .orderBy(desc(sprints.createdAt)),
          ctx.db
            .select()
            .from(requirements)
            .where(and(...conditions))
            .orderBy(asc(requirements.position), desc(requirements.updatedAt)),
        ]);

        const serializedSprints = sortSprints(sprintRows.map(serializeSprint));
        const activeSprint = selectActiveSprint(serializedSprints, soleDepartmentId(sprintDepartments));

        const allHydrated = await hydrateRequirements(ctx.db, reqRows);
        const boardScopeSummary = summarizeBoardCounts(allHydrated);

        let filtered = allHydrated;
        if (boardStatus) {
          filtered = filtered.filter((r) => r.boardStatus === boardStatus);
        }
        if (priority) {
          filtered = filtered.filter((r) => r.priority === priority);
        }
        if (assigneeUserId) {
          filtered = filtered.filter((r) =>
            r.stages.some((s) => isStageAssignedToUser(s, assigneeUserId)),
          );
        }
        if (ownerUserId) {
          filtered = filtered.filter((r) => r.ownerUserId === ownerUserId);
        }
        if (mine) {
          filtered = filtered.filter((r) => isRequirementMine(r, auth.userId));
        }
        if (search?.trim()) {
          const needle = search.trim().toLowerCase();
          filtered = filtered.filter(
            (r) =>
              r.code.toLowerCase().includes(needle) ||
              r.title.toLowerCase().includes(needle) ||
              r.prdContent.toLowerCase().includes(needle),
          );
        }

        const matchedSummary = summarizeBoardCounts(filtered);
        const sliced = filtered.slice(0, limit);

        return jsonToolResult({
          teamId: auth.teamId,
          activeSprint: activeSprint
            ? {
                id: activeSprint.id,
                name: activeSprint.name,
                status: activeSprint.status,
                departmentId: activeSprint.departmentId,
              }
            : null,
          totalMatched: filtered.length,
          returnedCount: sliced.length,
          summary: matchedSummary,
          boardTotals: {
            total: allHydrated.length,
            ...boardScopeSummary,
          },
          requirements: sliced.map(toCompactRequirementItem),
        });
      } catch (err) {
        return handleMcpToolError(err);
      }
    },
  );

  // 2. list_sprints
  server.tool(
    'list_sprints',
    tLocale(
      locale,
      'List all sprints on the team Requirement Board (active, planned, completed, then archived) with requirement status counts per sprint.',
      '获取团队需求看板上的全部迭代周期列表（按进行中、规划中、已结束排序，已归档迭代排在最后），并附带各迭代的需求状态统计。',
    ),
    {
      includeArchivedRequirements: z.boolean().optional(),
    },
    async ({ includeArchivedRequirements = false }) => {
      try {
        const [sprintDepartments, sprintRows, reqRows] = await Promise.all([
          listSprintDepartments(ctx.db, auth.teamId, auth.userId),
          ctx.db
            .select()
            .from(sprints)
            .where(eq(sprints.teamId, auth.teamId))
            .orderBy(desc(sprints.createdAt)),
          ctx.db
            .select()
            .from(requirements)
            .where(
              and(
                eq(requirements.teamId, auth.teamId),
                ...(!includeArchivedRequirements ? [isNull(requirements.archivedAt)] : []),
              ),
            ),
        ]);

        const hydrated = await hydrateRequirements(ctx.db, reqRows);
        const bySprint = new Map<string, Requirement[]>();
        const unassigned: Requirement[] = [];
        for (const r of hydrated) {
          if (r.sprintId) {
            const list = bySprint.get(r.sprintId) ?? [];
            list.push(r);
            bySprint.set(r.sprintId, list);
          } else {
            unassigned.push(r);
          }
        }

        const ordered = sortSprints(sprintRows.map(serializeSprint));
        const activeSprint = selectActiveSprint(ordered, soleDepartmentId(sprintDepartments));

        return jsonToolResult({
          teamId: auth.teamId,
          activeSprint,
          sprintDepartments,
          sprints: ordered.map((sp) => {
            const list = bySprint.get(sp.id) ?? [];
            return {
              ...sp,
              requirementCounts: {
                total: list.length,
                ...summarizeBoardCounts(list).byBoardStatus,
              },
            };
          }),
          unassignedRequirementsCount: unassigned.length,
        });
      } catch (err) {
        return handleMcpToolError(err);
      }
    },
  );

  // 3. list_requirement_templates
  server.tool(
    'list_requirement_templates',
    tLocale(
      locale,
      'List reusable requirement workflow templates configured for the team (including stage names, step indices, default assignees, and mandatory skills).',
      '获取团队已配置的需求流程模板列表（含阶段名称、并行步骤序号、默认负责人与必选 Skills）。',
    ),
    {},
    async () => {
      try {
        await ensureStarterRequirementTemplatesSeeded(ctx.db, {
          teamId: auth.teamId,
          actorUserId: auth.userId,
          locale,
        });
        const rows = await ctx.db
          .select()
          .from(requirementTemplates)
          .where(eq(requirementTemplates.teamId, auth.teamId))
          .orderBy(
            desc(requirementTemplates.updatedAt),
            desc(requirementTemplates.createdAt),
          );
        return jsonToolResult({
          teamId: auth.teamId,
          templates: rows.map(serializeRequirementTemplate),
        });
      } catch (err) {
        return handleMcpToolError(err);
      }
    },
  );

  // 4. list_team_members
  server.tool(
    'list_team_members',
    tLocale(
      locale,
      'List all members in the current team (userId, displayName, email, role) so you can filter requirements by teammate or assign requirement owners/stages.',
      '列出当前团队的全部成员（userId、displayName、email、role），用于按成员筛选需求或分配需求/阶段负责人。',
    ),
    {},
    async () => {
      try {
        const rows = await ctx.db
          .select({
            userId: users.id,
            displayName: users.displayName,
            email: users.email,
            role: teamMembers.role,
          })
          .from(teamMembers)
          .innerJoin(users, eq(users.id, teamMembers.userId))
          .where(
            and(
              eq(teamMembers.teamId, auth.teamId),
              eq(teamMembers.status, 'active'),
            ),
          )
          .orderBy(asc(users.displayName));

        return jsonToolResult({
          teamId: auth.teamId,
          currentUserId: auth.userId,
          members: rows,
        });
      } catch (err) {
        return handleMcpToolError(err);
      }
    },
  );

  // 5. create_requirement
  server.tool(
    'create_requirement',
    tLocale(
      locale,
      'Create a requirement from stages or templateId. Optionally use dependsOnPositions (zero-based earlier stage positions) for default handoff routing and upstream reference; stages never block each other and can start in parallel at any time.',
      '按 stages 或 templateId 创建需求。可选通过 dependsOnPositions（从 0 开始的上游阶段位置）配置默认交接路由与上游参考；各阶段互不阻塞，任何阶段均可随时开始处理与并行推进。',
    ),
    {
      title: z.string().min(1).max(240),
      prdContent: z.string().max(100000).optional(),
      prdLinks: z.array(PrdLinkSchema).max(30).optional(),
      priority: RequirementPrioritySchema.optional(),
      sprintId: z.string().min(1).nullable().optional(),
      ownerUserId: z.string().min(1).nullable().optional(),
      departmentId: z.string().min(1).nullable().optional(),
      templateId: z.string().min(1).optional(),
      stages: z.array(RequirementStageInputSchema).max(30).optional(),
    },
    async ({
      title,
      prdContent = '',
      prdLinks = [],
      priority = 'medium',
      sprintId,
      ownerUserId,
      departmentId,
      templateId,
      stages,
    }) => {
      try {
        const actor = await resolveMcpWorkflowActor(ctx.db, auth, locale, {
          en: 'Viewers do not have permission to create requirements',
          zh: '查看者无权创建需求',
        });

        if (prdContent) {
          const findings = scanForSecrets(prdContent);
          if (findings.length > 0) {
            return jsonToolResult(
              {
                error: 'secret_scan_failed',
                message: tLocale(
                  locale,
                  'Suspected secret or credential detected in PRD content; blocked',
                  'PRD 文档中检测到疑似密钥或敏感凭证，已拦截创建',
                ),
                findings,
              },
              true,
            );
          }
        }

        if (ownerUserId) {
          await assertTeamMember(ctx.db, auth.teamId, ownerUserId, {
            code: 'invalid_owner',
            message: tLocale(
              locale,
              'Requirement owner must be a member of this team',
              '需求负责人必须属于当前团队',
            ),
          });
        }

        let rawStages: RequirementStageInput[] = stages ?? [];
        if (rawStages.length === 0 && templateId) {
          const [tplRow] = await ctx.db
            .select()
            .from(requirementTemplates)
            .where(
              and(
                eq(requirementTemplates.id, templateId),
                eq(requirementTemplates.teamId, auth.teamId),
              ),
            )
            .limit(1);
          if (!tplRow) {
            throw new AppError(
              404,
              'template_not_found',
              tLocale(locale, 'Requirement template not found', '流程模板不存在'),
            );
          }
          const tpl = serializeRequirementTemplate(tplRow);
          rawStages = tpl.stages.map((st, idx) => ({
            name: st.name,
            position: idx,
            dependsOnPositions: st.dependsOnPositions,
            stepIndex: st.stepIndex ?? idx,
            status: 'pending' as const,
            assigneeUserId: st.assigneeUserId ?? null,
            assigneeUserIds: st.assigneeUserIds ?? [],
            mandatorySkillIds: st.mandatorySkillIds ?? [],
            handoffPromptHint: st.handoffPromptHint ?? null,
          }));
        }

        const stagesInput = normalizeInitialStages(rawStages);
        const boardStatus = deriveRequirementStatus(stagesInput);

        const { result: created } = await runWorkflow(ctx, async (tx, fx) => {
          const { departmentId: resolvedDepartmentId, sprintId: resolvedSprintId } = await resolveRequirementSchedule(tx, {
            teamId: auth.teamId, userId: actor.userId, projectId, departmentId, sprintId,
          }, locale);
          const code = await allocateRequirementCode(tx, auth.teamId);
          const [row] = await tx
            .insert(requirements)
            .values({
              id: newId(),
              teamId: auth.teamId,
              sprintId: resolvedSprintId,
              code,
              title: title.trim(),
              prdContent,
              prdLinks,
              boardStatus,
              priority,
              ownerUserId: ownerUserId ?? actor.userId,
              departmentId: resolvedDepartmentId,
              position: 0,
              createdByUserId: actor.userId,
            })
            .returning();

          if (stagesInput.length > 0) {
            await syncRequirementStages(tx, fx, {
              requirement: row,
              stagesInput,
              actorUserId: actor.userId,
              actorDisplayName: actor.displayName,
              actorRole: actor.role,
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
            teamId: auth.teamId,
            actorUserId: actor.userId,
            actorNodeId: auth.nodeId,
            action: 'mcp.requirement.created',
            resourceType: 'requirement',
            resourceId: row.id,
            metadata: {
              code: row.code,
              title: row.title,
              sprintId: resolvedSprintId,
              boardStatus,
            },
          });
          fx.publish({
            teamId: auth.teamId,
            requirementId: row.id,
            requirementCode: row.code,
            sprintId: row.sprintId,
            boardStatus,
            action: 'created',
            updatedAt: row.updatedAt,
          });
          return row;
        });

        const hydrated = (await loadRequirementById(ctx.db, created.id))!;
        return jsonToolResult({ requirement: hydrated });
      } catch (err) {
        return handleMcpToolError(err);
      }
    },
  );

  // 6. update_requirement
  server.tool(
    'update_requirement',
    tLocale(
      locale,
      'Update requirement details or cancel/reopen via lifecycleAction. To move a requirement between sprints, send only requirementId or requirementCode plus sprintId from list_sprints (null for backlog). To edit the flow, send the full ordered stages list, preserving IDs. Use zero-based dependsOnPositions for optional upstream handoff routing (non-blocking). Use workflow commands to change status.',
      '更新需求信息，或通过 lifecycleAction 取消和重新开启需求。移动迭代时只传 requirementId 或 requirementCode 和从 list_sprints 获取的 sprintId，移回未排期时传 null。编辑流程时提交完整阶段列表并保留原 ID。可选用 dependsOnPositions 指定上游关联阶段（仅用于默认交接路由，不阻塞开始），位置从 0 开始。状态变更请用流转命令。',
    ),
    {
      requirementId: z.string().min(1).optional(),
      requirementCode: z.string().min(1).optional(),
      title: z.string().min(1).max(240).optional(),
      prdContent: z.string().max(100000).optional(),
      prdLinks: z.array(PrdLinkSchema).max(30).optional(),
      priority: RequirementPrioritySchema.optional(),
      sprintId: z.string().min(1).nullable().optional().describe(tLocale(locale,
        'Target sprint ID (active or planned, not archived, team-wide or in the requirement’s department). Pass null to unschedule or omit to keep the current sprint.',
        '目标迭代 ID，限未归档的进行中或规划中迭代，须为团队共用或与需求同部门。传 null 移回未排期，省略则保留当前迭代。',
      )),
      ownerUserId: z.string().min(1).nullable().optional(),
      departmentId: z.string().min(1).nullable().optional(),
      archived: z.boolean().optional(),
      stages: z.array(RequirementStageInputSchema).max(30).optional(),
      lifecycleAction: z.enum(['cancel', 'reopen']).optional(),
      cancelReason: z.string().max(1000).optional(),
    },
    async ({
      requirementId,
      requirementCode,
      title,
      prdContent,
      prdLinks,
      priority,
      sprintId,
      ownerUserId,
      departmentId,
      archived,
      stages,
      lifecycleAction,
      cancelReason,
    }) => {
      try {
        const actor = await resolveMcpWorkflowActor(ctx.db, auth, locale, {
          en: 'Viewers do not have permission to edit requirements',
          zh: '查看者无权编辑需求',
        });
        const existing = await resolveRequirementRow(
          ctx.db,
          auth.teamId,
          { requirementId, requirementCode },
          locale,
        );

        if (prdContent !== undefined && prdContent.length > 0) {
          const findings = scanForSecrets(prdContent);
          if (findings.length > 0) {
            return jsonToolResult(
              {
                error: 'secret_scan_failed',
                message: tLocale(
                  locale,
                  'Suspected secret or credential detected in PRD content; blocked',
                  'PRD 文档中检测到疑似密钥或敏感凭证，已拦截更新',
                ),
                findings,
              },
              true,
            );
          }
        }

        const hasFieldChanges =
          title !== undefined ||
          prdContent !== undefined ||
          prdLinks !== undefined ||
          priority !== undefined ||
          sprintId !== undefined ||
          ownerUserId !== undefined ||
          departmentId !== undefined ||
          archived !== undefined ||
          stages !== undefined;

        if (hasFieldChanges) {
          if (ownerUserId) {
            await assertTeamMember(ctx.db, auth.teamId, ownerUserId, {
              code: 'invalid_owner',
              message: tLocale(
                locale,
                'Requirement owner must be a member of this team',
                '需求负责人必须属于当前团队',
              ),
            });
          }

          await runWorkflow(ctx, async (tx, fx) => {
            const locked = await lockRequirement(tx, existing.id, locale);
            const schedule = await resolveRequirementSchedule(tx, {
              teamId: auth.teamId, userId: actor.userId, departmentId, sprintId,
            }, locale, locked);

            const prdChanged =
              prdContent !== undefined && prdContent !== locked.prdContent;
            const prdLinksChanged =
              prdLinks !== undefined &&
              JSON.stringify(prdLinks) !== JSON.stringify(locked.prdLinks ?? []);
            const titleChanged =
              title !== undefined && title.trim() !== locked.title;
            const priorityChanged =
              priority !== undefined && priority !== locked.priority;
            const ownerChanged =
              ownerUserId !== undefined && ownerUserId !== locked.ownerUserId;
            const archivedChanged =
              archived !== undefined &&
              Boolean(archived) !== Boolean(locked.archivedAt);

            const now = new Date();
            if (prdChanged) await retireMemorySources(tx, 'requirement', [locked.id], auth.userId, '需求原文已修订');
            const [updated] = await tx
              .update(requirements)
              .set({
                ...(sprintId !== undefined ? { sprintId: schedule.sprintId } : {}),
                ...(title !== undefined ? { title: title.trim() } : {}),
                ...(prdContent !== undefined ? { prdContent } : {}),
                ...(prdLinks !== undefined ? { prdLinks } : {}),
                ...(priority !== undefined ? { priority } : {}),
                ...(ownerUserId !== undefined ? { ownerUserId } : {}),
                ...(departmentId !== undefined ? { departmentId: schedule.departmentId } : {}),
                ...(archived !== undefined
                  ? { archivedAt: archived ? (locked.archivedAt ?? now) : null }
                  : {}),
                updatedAt: now,
              })
              .where(eq(requirements.id, locked.id))
              .returning();

            const currentStages =
              stages !== undefined
                ? await syncRequirementStages(tx, fx, {
                    requirement: updated,
                    stagesInput: stages,
                    actorUserId: actor.userId,
                    actorDisplayName: actor.displayName,
                    actorRole: actor.role,
                    locale,
                  })
                : await loadStageRows(tx, updated.id);

            const { groupSessionId } = await ensureRequirementGroupSessionTx(
              tx,
              fx,
              {
                reqRow: updated,
                stages: currentStages,
                locale,
                announceNewMembers: ownerChanged,
              },
            );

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

            const boardStatus = await recomputeRequirementBoardStatus(
              tx,
              updated,
              now,
              false,
            );

            if (prdChanged || prdLinksChanged) {
              const prdNoticeText = tLocale(
                locale,
                `${actor.displayName} updated the PRD for "${updated.title}"`,
                `${actor.displayName} 更新了「${updated.title}」的 PRD 需求文档`,
              );
              const activeAssigneeIds = Array.from(
                new Set(
                  currentStages
                    .filter((st) => st.status === 'active')
                    .flatMap((st) => getStageAssigneeIds(st))
                    .filter((uid) => uid !== actor.userId),
                ),
              );
              const postedPrd = await postRequirementTransitionTx(tx, fx, {
                reqRow: updated,
                stages: currentStages,
                actorUserId: actor.userId,
                actorDisplayName: actor.displayName,
                content: prdNoticeText,
                mentionedUserIds: activeAssigneeIds,
                transitionPayload: {
                  transitionKind: 'prd_updated',
                  requirementId: updated.id,
                  requirementCode: updated.code,
                  requirementTitle: updated.title,
                  nextBoardStatus: boardStatus,
                  actorUserId: actor.userId,
                  actorDisplayName: actor.displayName,
                  summary: prdNoticeText,
                },
                locale,
              });

              if (prdChanged) {
                const notified = new Set<string>();
                for (const st of currentStages) {
                  if (st.status !== 'active') continue;
                  for (const assigneeUid of getStageAssigneeIds(st)) {
                    if (assigneeUid === actor.userId || notified.has(assigneeUid)) {
                      continue;
                    }
                    notified.add(assigneeUid);
                    await fx.notify({
                      teamId: updated.teamId,
                      recipientUserId: assigneeUid,
                      actorUserId: actor.userId,
                      actorDisplayName: actor.displayName,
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
            } else if (
              titleChanged ||
              priorityChanged ||
              ownerChanged ||
              archivedChanged
            ) {
              const metaParts: string[] = [];
              if (titleChanged) {
                metaParts.push(
                  tLocale(locale, `title → "${updated.title}"`, `标题 → 「${updated.title}」`),
                );
              }
              if (priorityChanged) {
                metaParts.push(
                  tLocale(locale, `priority → ${updated.priority}`, `优先级 → ${updated.priority}`),
                );
              }
              if (ownerChanged) {
                metaParts.push(tLocale(locale, 'owner updated', '需求负责人已变更'));
              }
              if (archivedChanged) {
                metaParts.push(
                  updated.archivedAt
                    ? tLocale(locale, 'archived', '已归档')
                    : tLocale(locale, 'unarchived', '已取消归档'),
                );
              }
              const metaText = tLocale(
                locale,
                `${actor.displayName} updated requirement (${metaParts.join(' · ')})`,
                `${actor.displayName} 更新了需求信息（${metaParts.join(' · ')}）`,
              );
              await postRequirementTransitionTx(tx, fx, {
                reqRow: updated,
                stages: currentStages,
                actorUserId: actor.userId,
                actorDisplayName: actor.displayName,
                content: metaText,
                transitionPayload: {
                  transitionKind: 'requirement_updated',
                  requirementId: updated.id,
                  requirementCode: updated.code,
                  requirementTitle: updated.title,
                  nextBoardStatus: boardStatus,
                  actorUserId: actor.userId,
                  actorDisplayName: actor.displayName,
                  summary: metaText,
                },
                locale,
              });
            }

            await writeAuditLog(tx, {
              teamId: auth.teamId,
              actorUserId: actor.userId,
              actorNodeId: auth.nodeId,
              action: 'mcp.requirement.updated',
              resourceType: 'requirement',
              resourceId: updated.id,
              metadata: { code: updated.code, boardStatus, sprintId: updated.sprintId },
            });
            fx.publish({
              teamId: auth.teamId,
              requirementId: updated.id,
              requirementCode: updated.code,
              sprintId: updated.sprintId,
              boardStatus,
              action: 'updated',
              updatedAt: now,
            });
          });
        }

        if (lifecycleAction === 'cancel') {
          const result = await cancelRequirement(ctx, {
            requirementId: existing.id,
            reason: cancelReason ?? null,
            actor,
          });
          return jsonToolResult(result);
        }
        if (lifecycleAction === 'reopen') {
          const result = await reopenRequirement(ctx, {
            requirementId: existing.id,
            actor,
          });
          return jsonToolResult(result);
        }

        const hydrated = (await loadRequirementById(ctx.db, existing.id))!;
        return jsonToolResult({ requirement: hydrated });
      } catch (err) {
        return handleMcpToolError(err);
      }
    },
  );

  // 7. transition_requirement_stage
  server.tool(
    'transition_requirement_stage',
    tLocale(
      locale,
      'Use a workflow command (start, block, unblock, reopen, skip, restore). Use submit_stage_handoff to deliver work. Reserve direct status changes for explicit corrections.',
      '使用流转命令 start、block、unblock、reopen、skip、restore。正式完成交付请用 submit_stage_handoff。只有用户明确要求纠正状态时才直接设置 status。',
    ),
    {
      requirementId: z.string().min(1).optional(),
      requirementCode: z.string().min(1).optional(),
      stageId: z.string().min(1).optional(),
      stageName: z.string().min(1).optional(),
      command: z
        .enum(['start', 'block', 'unblock', 'reopen', 'skip', 'restore'])
        .optional(),
      status: RequirementStageStatusSchema.optional(),
      reason: z.string().max(1000).optional(),
    },
    async ({
      requirementId,
      requirementCode,
      stageId,
      stageName,
      command,
      status,
      reason,
    }) => {
      try {
        if (!command && !status) {
          throw new AppError(
            400,
            'missing_stage_transition',
            tLocale(
              locale,
              'Please provide either command or status',
              '请提供 command 或 status',
            ),
          );
        }
        const actor = await resolveMcpWorkflowActor(ctx.db, auth, locale, {
          en: 'Viewers do not have permission to transition requirement stages',
          zh: '查看者无权流转需求阶段状态',
        });
        const reqRow = await resolveRequirementRow(
          ctx.db,
          auth.teamId,
          { requirementId, requirementCode },
          locale,
        );
        const resolvedStageId = await resolveStageIdForRequirement(
          ctx.db,
          reqRow.id,
          { stageId, stageName },
          locale,
        );

        const result = command
          ? await transitionStage(ctx, {
              requirementId: reqRow.id,
              stageId: resolvedStageId,
              command: command as StageStatusCommand,
              reason: reason ?? null,
              actor,
            })
          : await setStageStatusDirect(ctx, {
              requirementId: reqRow.id,
              stageId: resolvedStageId,
              status: status!,
              reason: reason ?? null,
              actor,
            });
        return jsonToolResult(result);
      } catch (err) {
        return handleMcpToolError(err);
      }
    },
  );

  // 8. submit_stage_handoff
  server.tool(
    'submit_stage_handoff',
    tLocale(
      locale,
      'Submit a stage completion or contract change. For stage_complete, use targetMode auto, selected (supply target IDs), or none (no notifications). List only addressed request IDs from get_requirement_context in replyToHandoffIds. Use [] to leave all open. Return rework to the requesting stage for review.',
      '提交阶段交付或契约变更。阶段交付可自动分发（auto）、指定目标（selected）或仅完成（none）。从 get_requirement_context 提供的事项中，仅将本次处理的 ID 填入 replyToHandoffIds，传 [] 保留全部事项。返工需交回发起阶段复验。',
    ),
    {
      requirementId: z.string().min(1).optional(),
      requirementCode: z.string().min(1).optional(),
      stageId: z.string().min(1).optional(),
      stageName: z.string().min(1).optional(),
      handoffKind: StageHandoffKindSchema.optional(),
      targetMode: SubmitStageHandoffRequestSchema.shape.targetMode,
      replyToHandoffIds: SubmitStageHandoffRequestSchema.shape.replyToHandoffIds,
      toStageId: z.string().min(1).nullable().optional(),
      toStageIds: z.array(z.string().min(1)).max(30).optional(),
      markdownContent: SubmitStageHandoffRequestSchema.shape.markdownContent,
      gitRefs: z.array(StageHandoffGitRefSchema).max(50).optional(),
    },
    async ({
      requirementId,
      requirementCode,
      stageId,
      stageName,
      handoffKind,
      targetMode,
      replyToHandoffIds,
      toStageId,
      toStageIds,
      markdownContent,
      gitRefs = [],
    }) => {
      try {
        const actor = await resolveMcpWorkflowActor(ctx.db, auth, locale, {
          en: 'Viewers do not have permission to submit stage handoffs',
          zh: '查看者无权提交阶段交接文档',
        });
        const findings = scanForSecrets(markdownContent);
        if (findings.length > 0) {
          return jsonToolResult(
            {
              error: 'secret_scan_failed',
              message: tLocale(
                locale,
                'Suspected secret or credential detected in handoff document; blocked',
                '交接文档中检测到疑似密钥或敏感凭证，已拦截提交',
              ),
              findings,
            },
            true,
          );
        }

        const reqRow = await resolveRequirementRow(
          ctx.db,
          auth.teamId,
          { requirementId, requirementCode },
          locale,
        );
        const resolvedStageId = await resolveStageIdForRequirement(
          ctx.db,
          reqRow.id,
          { stageId, stageName },
          locale,
        );

        const result = await submitStageHandoff(ctx, {
          requirementId: reqRow.id,
          stageId: resolvedStageId,
          body: {
            handoffKind: handoffKind ?? 'stage_complete',
            targetMode,
            replyToHandoffIds: replyToHandoffIds ?? [],
            syncOnly: handoffKind === 'contract_change',
            toStageId,
            toStageIds,
            markdownContent,
            gitRefs,
            syncToMemory: false,
          },
          actor,
        });
        return jsonToolResult(result);
      } catch (err) {
        return handleMcpToolError(err);
      }
    },
  );

  // 9. dispatch_stage_tasks
  server.tool(
    'dispatch_stage_tasks',
    tLocale(
      locale,
      'Batch dispatch task_dispatch, rework, or contract_change cards from one requirement stage to one or more target stages.',
      '从需求某阶段向一个或多个目标阶段批量分发任务卡（task_dispatch / rework / contract_change）。',
    ),
    {
      requirementId: z.string().min(1).optional(),
      requirementCode: z.string().min(1).optional(),
      stageId: z.string().min(1).optional(),
      stageName: z.string().min(1).optional(),
      kind: StageDispatchKindSchema.optional(),
      items: z.array(DispatchStageTaskItemSchema).min(1).max(30),
      gitRefs: z.array(StageHandoffGitRefSchema).max(50).optional(),
    },
    async ({
      requirementId,
      requirementCode,
      stageId,
      stageName,
      kind = 'task_dispatch',
      items,
      gitRefs = [],
    }) => {
      try {
        const actor = await resolveMcpWorkflowActor(ctx.db, auth, locale, {
          en: 'Viewers do not have permission to dispatch stage tasks',
          zh: '查看者无权分发阶段任务',
        });
        const combined = items.map((i) => i.markdownContent).join('\n\n');
        const findings = scanForSecrets(combined);
        if (findings.length > 0) {
          return jsonToolResult(
            {
              error: 'secret_scan_failed',
              message: tLocale(
                locale,
                'Suspected secret or credential detected in dispatch content; blocked',
                '分发内容中检测到疑似密钥或敏感凭证，已拦截提交',
              ),
              findings,
            },
            true,
          );
        }

        const reqRow = await resolveRequirementRow(
          ctx.db,
          auth.teamId,
          { requirementId, requirementCode },
          locale,
        );
        const resolvedStageId = await resolveStageIdForRequirement(
          ctx.db,
          reqRow.id,
          { stageId, stageName },
          locale,
        );

        const result = await dispatchStageTasks(ctx, {
          requirementId: reqRow.id,
          stageId: resolvedStageId,
          body: {
            kind,
            items,
            gitRefs,
            syncToMemory: false,
          },
          actor,
        });
        return jsonToolResult(result);
      } catch (err) {
        return handleMcpToolError(err);
      }
    },
  );

  // 10. create_sprint
  server.tool(
    'create_sprint',
    tLocale(
      locale,
      'Create a sprint on the team Requirement Board (team admin or owner only).',
      '在团队需求看板上创建迭代周期（仅团队管理员或所有者）。',
    ),
    {
      name: z.string().min(1).max(120),
      goal: z.string().max(1000).optional(),
      departmentId: z.string().min(1).nullish().describe('Department ID from list_sprints, or null for a team-wide sprint'),
      status: SprintStatusSchema.optional(),
      startDate: z.string().max(40).optional(),
      endDate: z.string().max(40).optional(),
    },
    async ({ name, goal, departmentId, status = 'active', startDate, endDate }) => {
      try {
        const actor = await resolveMcpWorkflowActor(ctx.db, auth, locale);
        if (!hasMinimumRole(actor.role, 'admin')) {
          throw new AppError(403, 'forbidden', tLocale(locale,
            'Only team admins or owners can create sprints',
            '仅团队管理员或所有者可创建迭代周期',
          ));
        }

        await assertSprintDepartment(ctx.db, auth.teamId, departmentId, locale);
        const [created] = await ctx.db
          .insert(sprints)
          .values({
            id: newId(),
            teamId: auth.teamId,
            name: name.trim(),
            departmentId,
            goal: goal?.trim() || null,
            status,
            startDate: startDate?.trim() || null,
            endDate: endDate?.trim() || null,
            createdByUserId: actor.userId,
          })
          .returning();

        await writeAuditLog(ctx.db, {
          teamId: auth.teamId,
          actorUserId: actor.userId,
          actorNodeId: auth.nodeId,
          action: 'mcp.sprint.created',
          resourceType: 'sprint',
          resourceId: created.id,
          metadata: { name: created.name, status: created.status, departmentId: created.departmentId },
        });

        return jsonToolResult({ sprint: serializeSprint(created) });
      } catch (err) {
        return handleMcpToolError(err);
      }
    },
  );
}
