import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  DEFAULT_LOCALE,
  deriveRequirementStatus,
  getStageAssigneeIds,
  isStageAssignedToUser,
  isHandoffForStage,
  getUnfinishedDependencies,
  orderStages,
  type DerivedRequirementStatus,
  type Locale,
  type Message,
  type Requirement,
  type RequirementStage,
  type RequirementStageInput,
  type StageDispatchStatus,
  type StageHandoff,
  type TeamRole,
} from '@tboat/protocol';
import type { DbExecutor, DbTransaction } from '../db/index.js';
import { sharedSkillFilter } from './skill-access.js';
import {
  messages,
  requirementNotifications,
  requirementStages,
  requirements,
  sessionMembers,
  sessions,
  skills,
  stageHandoffs,
  teamMembers,
  users,
} from '../db/schema.js';
import { AppError } from '../lib/auth.js';
import { newId } from '../lib/crypto.js';
import { tLocale } from '../lib/i18n.js';
import {
  serializeRequirement,
  serializeRequirementStage,
  serializeStageHandoff,
} from '../lib/serializers.js';
import {
  ensureRequirementGroupSessionTx,
  postRequirementTransitionTx,
  resolveStageIncomingCardsTx,
} from './requirement-group.js';
import type { WorkflowEffects } from './workflow-tx.js';

export type RequirementRow = typeof requirements.$inferSelect;
export type RequirementStageRow = typeof requirementStages.$inferSelect;

// ============================================================
// Code allocation & locking
// ============================================================

/**
 * Allocates the next `REQ-<n>` code for a team. Must run inside a transaction:
 * a transaction-scoped advisory lock serializes concurrent allocations so the
 * unique index never trips (and no retry loop is needed).
 */
export async function allocateRequirementCode(
  tx: DbTransaction,
  teamId: string,
): Promise<string> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`tboat:req_code:${teamId}`}))`,
  );
  const [row] = await tx
    .select({
      maxNum: sql<number | null>`MAX(SUBSTRING(${requirements.code} FROM 5)::int)`,
    })
    .from(requirements)
    .where(
      and(
        eq(requirements.teamId, teamId),
        sql`${requirements.code} ~ '^REQ-[0-9]+$'`,
      ),
    );
  return `REQ-${Number(row?.maxNum ?? 0) + 1}`;
}

/** Row-locks a requirement for the rest of the transaction (serializes flow commands). */
export async function lockRequirement(
  tx: DbTransaction,
  requirementId: string,
  locale: Locale = DEFAULT_LOCALE,
): Promise<RequirementRow> {
  const [row] = await tx
    .select()
    .from(requirements)
    .where(eq(requirements.id, requirementId))
    .limit(1)
    .for('update');
  if (!row) {
    throw new AppError(
      404,
      'requirement_not_found',
      tLocale(locale, 'Requirement not found', '需求不存在'),
    );
  }
  return row;
}

export async function loadStageRows(
  db: DbExecutor,
  requirementId: string,
): Promise<RequirementStageRow[]> {
  const rows = await db
    .select()
    .from(requirementStages)
    .where(eq(requirementStages.requirementId, requirementId));
  return orderStages(rows);
}

/**
 * Re-derives and persists `requirements.board_status` from stage statuses.
 * `touch` forces `updated_at` to advance even when the status is unchanged.
 */
export async function recomputeRequirementBoardStatus(
  db: DbExecutor,
  requirement: Pick<RequirementRow, 'id' | 'boardStatus'> & {
    canceledAt?: Date | null;
  },
  now: Date,
  touch = true,
): Promise<DerivedRequirementStatus> {
  const stageRows = await loadStageRows(db, requirement.id);
  let next = deriveRequirementStatus(stageRows, { canceled: Boolean(requirement.canceledAt) });
  if (next === 'done') {
    const handoffs = await loadFlowHandoffs(db, requirement.id, stageRows);
    next = deriveRequirementStatus(stageRows, { handoffs });
  }
  if (touch || next !== requirement.boardStatus) {
    await db
      .update(requirements)
      .set({ boardStatus: next, updatedAt: now })
      .where(eq(requirements.id, requirement.id));
  }
  return next;
}

// ============================================================
// Dispatch status derivation (closed-loop task / rework tracking)
// ============================================================

type DispatchState = Pick<StageHandoff, 'dispatchStatus' | 'openStageIds' | 'reviewHandoffId'>;

/** Resolve a request from its actual replies and recipients, independently of other requests. */
export async function computeDispatchStatusMap(
  db: DbExecutor,
  handoffRows: ReadonlyArray<typeof stageHandoffs.$inferSelect>,
  stageById: ReadonlyMap<string, Pick<RequirementStageRow, 'id' | 'status'>>,
): Promise<Map<string, DispatchState>> {
  const result = new Map<string, DispatchState>();
  const requests = handoffRows.filter((h) => h.handoffKind !== 'stage_complete');
  if (!requests.length) return result;

  const notifications = await db.select({
    handoffId: requirementNotifications.handoffId,
    stageId: requirementNotifications.stageId,
    actionStatus: requirementNotifications.actionStatus,
    resolved: sql<boolean>`coalesce((${requirementNotifications.payload}->>'cardResolved')::boolean, false)`,
  }).from(requirementNotifications)
    .where(inArray(requirementNotifications.handoffId, requests.map((r) => r.id)));
  const byRequest = new Map<string, typeof notifications>();
  for (const n of notifications) {
    if (!n.handoffId) continue;
    const list = byRequest.get(n.handoffId) ?? [];
    list.push(n);
    byRequest.set(n.handoffId, list);
  }
  const replies = new Map<string, Map<string, string>>();
  const legacyCompletions = new Map<string, number>();
  for (const row of handoffRows) {
    if (row.handoffKind !== 'stage_complete') continue;
    // Preserve old closed records, but never infer a reply from a new unrelated delivery.
    if (row.replyToHandoffIds === null) {
      legacyCompletions.set(row.fromStageId,
        Math.max(legacyCompletions.get(row.fromStageId) ?? 0, row.createdAt.getTime()));
    }
    for (const requestId of row.replyToHandoffIds ?? []) {
      const linked = replies.get(requestId) ?? new Map<string, string>();
      linked.set(row.fromStageId, row.id);
      replies.set(requestId, linked);
    }
  }
  for (const h of requests) {
    const links = byRequest.get(h.id) ?? [];
    const targets = h.toStageIds ?? (h.toStageId ? [h.toStageId] :
      Array.from(new Set(links.flatMap((n) => n.stageId ? [n.stageId] : []))));
    const delivered = replies.get(h.id);
    const reviewHandoffId = h.handoffKind === 'rework' && h.toStageId
      ? delivered?.get(h.toStageId) : undefined;
    const openStageIds = targets.filter((id) => {
      if (!stageById.has(id) || delivered?.has(id)) return false;
      if (!h.toStageIds && (legacyCompletions.get(id) ?? 0) > h.createdAt.getTime()) return false;
      const recipients = links.filter((n) => n.stageId === id);
      return !recipients.length || recipients.some((n) => n.actionStatus !== 'ignored' && !n.resolved);
    });
    const ignored = !delivered && links.length > 0 && links.every((n) => n.actionStatus === 'ignored');
    const inProgress = delivered || links.some((n) => n.actionStatus === 'applied');
    const dispatchStatus: StageDispatchStatus = reviewHandoffId && !h.reviewDecision
      ? 'awaiting_review'
      : !openStageIds.length ? (ignored ? 'ignored' : 'resolved')
        : inProgress ? 'in_progress' : 'pending';
    result.set(h.id, { dispatchStatus, openStageIds, reviewHandoffId });
  }
  return result;
}

export async function loadFlowHandoffs(
  db: DbExecutor, requirementId: string, stages: readonly RequirementStageRow[],
): Promise<StageHandoff[]> {
  const rows = await db.select().from(stageHandoffs)
    .where(eq(stageHandoffs.requirementId, requirementId))
    .orderBy(desc(stageHandoffs.createdAt), desc(stageHandoffs.version));
  const states = await computeDispatchStatusMap(db, rows, new Map(stages.map((s) => [s.id, s])));
  return rows.map((h) => serializeStageHandoff(h, states.get(h.id)));
}

function summaryKey(h: StageHandoff): string {
  if (h.dispatchStatus && !['resolved', 'ignored'].includes(h.dispatchStatus)) return h.id;
  return [h.handoffKind, h.fromStageId, h.toStageIds?.join(',') ?? h.toStageId].join(':');
}

// ============================================================
// Hydration
// ============================================================

export async function hydrateRequirements(
  db: DbExecutor,
  reqRows: Array<RequirementRow>,
  options?: { viewerUserId?: string },
): Promise<Requirement[]> {
  if (reqRows.length === 0) return [];

  const reqIds = reqRows.map((r) => r.id);

  const groupSessionIds = Array.from(
    new Set(
      reqRows
        .map((r) => r.groupSessionId)
        .filter((id): id is string => Boolean(id)),
    ),
  );

  const [stageRows, handoffRows, groupRows, viewerMembershipRows] = await Promise.all([
    db
      .select()
      .from(requirementStages)
      .where(inArray(requirementStages.requirementId, reqIds))
      .orderBy(asc(requirementStages.position), asc(requirementStages.createdAt)),
    db
      .select()
      .from(stageHandoffs)
      .where(inArray(stageHandoffs.requirementId, reqIds))
      .orderBy(desc(stageHandoffs.createdAt), desc(stageHandoffs.version)),
    groupSessionIds.length > 0
      ? db
          .select({
            id: sessions.id,
            latestMessageSeq: sessions.latestMessageSeq,
            latestMessageAt: messages.createdAt,
          })
          .from(sessions)
          .leftJoin(
            messages,
            and(eq(messages.sessionId, sessions.id), eq(messages.seq, sessions.latestMessageSeq)),
          )
          .where(inArray(sessions.id, groupSessionIds))
      : Promise.resolve([]),
    options?.viewerUserId && groupSessionIds.length > 0
      ? db
          .select({ sessionId: sessionMembers.sessionId })
          .from(sessionMembers)
          .where(
            and(
              inArray(sessionMembers.sessionId, groupSessionIds),
              eq(sessionMembers.userId, options.viewerUserId),
              isNull(sessionMembers.leftAt),
            ),
          )
      : Promise.resolve([]),
  ]);
  const groupsById = new Map(groupRows.map((group) => [group.id, group]));
  const viewerMemberGroupIds = new Set(
    viewerMembershipRows.map((row) => row.sessionId),
  );

  const userIds = new Set<string>();
  for (const r of reqRows) {
    if (r.ownerUserId) userIds.add(r.ownerUserId);
  }
  for (const s of stageRows) {
    for (const uid of getStageAssigneeIds(s)) {
      userIds.add(uid);
    }
  }
  for (const h of handoffRows) {
    if (h.confirmedByUserId) userIds.add(h.confirmedByUserId);
  }

  const userRows =
    userIds.size > 0
      ? await db
          .select({ id: users.id, displayName: users.displayName })
          .from(users)
          .where(inArray(users.id, Array.from(userIds)))
      : [];
  const userMap = new Map(userRows.map((u) => [u.id, u.displayName]));

  const stageById = new Map(stageRows.map((s) => [s.id, s]));
  const dispatchStatusMap = await computeDispatchStatusMap(db, handoffRows, stageById);
  const stagesByReqId = new Map<string, RequirementStage[]>();
  for (const s of orderStages(stageRows)) {
    const assigneeIds = getStageAssigneeIds(s);
    const assignees = assigneeIds.map((uid) => ({
      userId: uid,
      displayName: userMap.get(uid) ?? uid,
    }));
    const list = stagesByReqId.get(s.requirementId) ?? [];
    list.push(
      serializeRequirementStage(s, {
        assigneeDisplayName: assignees[0]?.displayName ?? null,
        assignees,
      }),
    );
    stagesByReqId.set(s.requirementId, list);
  }

  // Keep every open issue and the exact delivery currently awaiting review.
  const latestHandoffsByReqId = new Map<string, StageHandoff[]>();
  const reviewIds = new Set(Array.from(dispatchStatusMap.values())
    .filter((d) => d.dispatchStatus === 'awaiting_review').map((d) => d.reviewHandoffId));
  const seen = new Set<string>();
  for (const h of handoffRows) {
    const handoff = serializeStageHandoff(h, {
      fromStageName: stageById.get(h.fromStageId)?.name ?? null,
      toStageName: h.toStageId ? stageById.get(h.toStageId)?.name ?? null : null,
      confirmedByDisplayName: userMap.get(h.confirmedByUserId) ?? null,
      ...dispatchStatusMap.get(h.id),
    });
    const key = summaryKey(handoff);
    if (seen.has(key) && !reviewIds.has(h.id)) continue;
    seen.add(key);
    const list = latestHandoffsByReqId.get(h.requirementId) ?? [];
    list.push(handoff);
    latestHandoffsByReqId.set(h.requirementId, list);
  }

  return reqRows.map((r) => {
    const reqStages = stagesByReqId.get(r.id) ?? [];
    const group = r.groupSessionId ? groupsById.get(r.groupSessionId) : undefined;
    const derivedBoardStatus = deriveRequirementStatus(reqStages, {
      canceled: Boolean(r.canceledAt),
      handoffs: latestHandoffsByReqId.get(r.id),
    });
    return serializeRequirement(
      { ...r, boardStatus: derivedBoardStatus },
      {
        ownerDisplayName: r.ownerUserId
          ? (userMap.get(r.ownerUserId) ?? null)
          : null,
        stages: reqStages,
        latestHandoffs: latestHandoffsByReqId.get(r.id) ?? [],
        groupLatestMessageSeq: group?.latestMessageSeq ?? 0,
        groupLatestMessageAt: group?.latestMessageAt ?? null,
        ...(options?.viewerUserId
          ? {
              isGroupMember: Boolean(
                r.groupSessionId && viewerMemberGroupIds.has(r.groupSessionId),
              ),
            }
          : {}),
      },
    );
  });
}

export async function loadRequirementById(
  db: DbExecutor,
  requirementId: string,
  options?: { viewerUserId?: string },
): Promise<Requirement | null> {
  const [row] = await db
    .select()
    .from(requirements)
    .where(eq(requirements.id, requirementId))
    .limit(1);
  if (!row) return null;
  const [hydrated] = await hydrateRequirements(db, [row], options);
  return hydrated ?? null;
}

export function isRequirementMine(req: Requirement, userId: string): boolean {
  if (req.stages.length > 0) {
    return req.stages.some((s) => isStageAssignedToUser(s, userId));
  }
  return req.ownerUserId === userId || req.createdByUserId === userId;
}

// ============================================================
// Validation
// ============================================================

export async function assertTeamMember(
  db: DbExecutor,
  teamId: string,
  userId: string,
  error: { code: string; message: string },
): Promise<void> {
  const [member] = await db
    .select({ id: teamMembers.id })
    .from(teamMembers)
    .where(
      and(
        eq(teamMembers.teamId, teamId),
        eq(teamMembers.userId, userId),
        eq(teamMembers.status, 'active'),
      ),
    )
    .limit(1);
  if (!member) {
    throw new AppError(400, error.code, error.message);
  }
}

export async function validateTeamMembersAndSkills(
  db: DbExecutor,
  teamId: string,
  stagesInput: ReadonlyArray<{
    assigneeUserId?: string | null;
    assigneeUserIds?: string[];
    mandatorySkillIds?: string[];
  }>,
  locale: Locale = DEFAULT_LOCALE,
): Promise<void> {
  const assigneeIds = Array.from(
    new Set(stagesInput.flatMap((s) => getStageAssigneeIds(s))),
  );
  if (assigneeIds.length > 0) {
    const memberRows = await db
      .select({ userId: teamMembers.userId })
      .from(teamMembers)
      .where(
        and(
          eq(teamMembers.teamId, teamId),
          eq(teamMembers.status, 'active'),
          inArray(teamMembers.userId, assigneeIds),
        ),
      );
    const validSet = new Set(memberRows.map((m) => m.userId));
    const missing = assigneeIds.filter((id) => !validSet.has(id));
    if (missing.length > 0) {
      throw new AppError(
        400,
        'invalid_stage_assignee',
        tLocale(
          locale,
          'Some stage assignees are not members of this team',
          '部分阶段负责人不属于当前团队',
        ),
        { missingUserIds: missing },
      );
    }
  }

  const skillIds = Array.from(
    new Set(stagesInput.flatMap((s) => s.mandatorySkillIds ?? [])),
  );
  if (skillIds.length > 0) {
    const skillRows = await db
      .select({ id: skills.id })
      .from(skills)
      .where(and(sharedSkillFilter(teamId), inArray(skills.id, skillIds)));
    const validSet = new Set(skillRows.map((s) => s.id));
    const missing = skillIds.filter((id) => !validSet.has(id));
    if (missing.length > 0) {
      throw new AppError(
        400,
        'invalid_skill_ids',
        tLocale(
          locale,
          'Some mandatory Skills do not belong to the current team',
          '部分阶段强制 Skill 不属于当前团队',
        ),
        { missingSkillIds: missing },
      );
    }
  }
}

// ============================================================
// Stage list editing (structure only — status changes go through
// the flow commands in ./requirement-workflow.ts)
// ============================================================

function resolveStageInputAssigneeIds(
  item: Pick<RequirementStageInput, 'assigneeUserId' | 'assigneeUserIds'>,
  existing?: Pick<RequirementStageRow, 'assigneeUserId' | 'assigneeUserIds'>,
): string[] {
  if (item.assigneeUserIds !== undefined) {
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const uid of item.assigneeUserIds) {
      if (typeof uid === 'string' && uid.trim().length > 0 && !seen.has(uid)) {
        seen.add(uid);
        normalized.push(uid);
      }
    }
    return normalized;
  }
  if (item.assigneeUserId !== undefined) {
    return item.assigneeUserId ? [item.assigneeUserId] : [];
  }
  return existing ? getStageAssigneeIds(existing) : [];
}

export async function syncRequirementStages(
  tx: DbTransaction,
  effects: WorkflowEffects,
  params: {
    requirement: RequirementRow;
    stagesInput: RequirementStageInput[];
    actorUserId: string;
    actorDisplayName: string;
    actorRole: TeamRole;
    locale?: Locale;
    isInitialCreation?: boolean;
  },
): Promise<RequirementStageRow[]> {
  const locale = params.locale ?? DEFAULT_LOCALE;
  await validateTeamMembersAndSkills(
    tx,
    params.requirement.teamId,
    params.stagesInput,
    locale,
  );

  const existingRows = await loadStageRows(tx, params.requirement.id);
  const existingById = new Map(existingRows.map((s) => [s.id, s]));

  // A draft refers to positions, persisted dependencies always refer to stable stage IDs.
  const drafts = params.stagesInput.map((item, index) => ({
    ...item, position: item.position ?? index, id: item.id ?? newId(),
  }));
  const byPosition = new Map(drafts.map((s) => [s.position, s]));
  const byId = new Map(drafts.map((s) => [s.id, s]));
  if (byId.size !== drafts.length || byPosition.size !== drafts.length ||
      params.stagesInput.some((s) => s.id && !existingById.has(s.id))) {
    throw new AppError(409, 'invalid_stage_list', tLocale(locale,
      'Duplicate or stale stages. Reload the requirement.', '阶段重复或已失效，请重新加载需求。'));
  }
  const removedStages = existingRows.filter((r) => !byId.has(r.id));
  const removedIds = removedStages.map((r) => r.id);
  if (removedIds.length) {
    const [history] = await tx.select({ id: stageHandoffs.id }).from(stageHandoffs)
      .where(inArray(stageHandoffs.fromStageId, removedIds)).limit(1);
    if (history || removedStages.some((s) => !['pending', 'skipped'].includes(s.status))) {
      throw new AppError(409, 'stage_has_history', tLocale(locale,
        'Preserve stages with progress or deliveries. Skip an unneeded stage instead.',
        '已有进度或交接记录的阶段需保留，不再需要的阶段可以跳过。'));
    }
  }
  const now = new Date();
  const resultingRows: RequirementStageRow[] = [];
  const addedStageNames: string[] = [];
  const dependencyChanges: string[] = [];
  const reassignedStageNames: string[] = [];
  const toNotify: Array<{
    recipientUserId: string;
    stageId: string;
    stageName: string;
    kind: 'stage_assigned' | 'stage_activated';
  }> = [];

  for (const item of drafts) {
    const { position } = item;
    const existing = existingById.get(item.id);
    const name = item.name.trim();
    const previous = existing?.dependsOnStageIds ?? [];
    const dependsOnStageIds = Array.from(new Set(item.dependsOnPositions?.map((pos) =>
      byPosition.get(pos)?.id ?? '') ?? previous));
    if (dependsOnStageIds.some((id) => !byId.has(id) || byId.get(id)!.position >= position)) {
      throw new AppError(400, 'invalid_stage_dependency', tLocale(locale,
        'Dependencies must refer to earlier stages', '只能选择排在当前阶段之前的前置阶段'));
    }
    if (existing) {
      const changed = previous.length !== dependsOnStageIds.length ||
        previous.some((id) => !dependsOnStageIds.includes(id));
      if (changed && existing.status !== 'pending') {
        throw new AppError(409, 'stage_in_progress', tLocale(locale,
          'Only pending stages can change dependencies', '只有待开始的阶段可以调整前置条件'));
      }
      if (changed) dependencyChanges.push(name);
      const prevAssigneeIds = getStageAssigneeIds(existing);
      const nextAssigneeIds = resolveStageInputAssigneeIds(item, existing);
      const nextPrimaryAssignee = nextAssigneeIds[0] ?? null;

      const [updated] = await tx
        .update(requirementStages)
        .set({
          name,
          position,
          stepIndex: position,
          dependsOnStageIds,
          assigneeUserId: nextPrimaryAssignee,
          assigneeUserIds: nextAssigneeIds,
          mandatorySkillIds:
            item.mandatorySkillIds !== undefined
              ? item.mandatorySkillIds
              : existing.mandatorySkillIds,
          handoffPromptHint:
            item.handoffPromptHint !== undefined
              ? item.handoffPromptHint
              : existing.handoffPromptHint,
          updatedAt: now,
        })
        .where(eq(requirementStages.id, existing.id))
        .returning();
      resultingRows.push(updated);

      const addedAssigneeIds = nextAssigneeIds.filter(
        (uid) => !prevAssigneeIds.includes(uid),
      );
      const assigneesChanged =
        prevAssigneeIds.length !== nextAssigneeIds.length ||
        prevAssigneeIds.some((uid, idx) => nextAssigneeIds[idx] !== uid);
      if (assigneesChanged) {
        reassignedStageNames.push(updated.name);
      }
      for (const uid of addedAssigneeIds) {
        if (uid === params.actorUserId) continue;
        toNotify.push({
          recipientUserId: uid,
          stageId: updated.id,
          stageName: updated.name,
          kind: existing.status === 'active' ? 'stage_activated' : 'stage_assigned',
        });
      }
    } else {
      const nextStatus = existingRows.length === 0 ? item.status ?? 'pending' : 'pending';
      const nextAssigneeIds = resolveStageInputAssigneeIds(item);
      const nextPrimaryAssignee = nextAssigneeIds[0] ?? null;
      const nextBlockedReason =
        nextStatus === 'blocked' ? item.blockedReason?.trim() || null : null;

      const [inserted] = await tx
        .insert(requirementStages)
        .values({
          id: item.id,
          dependsOnStageIds,
          requirementId: params.requirement.id,
          teamId: params.requirement.teamId,
          name,
          position,
          stepIndex: position,
          status: nextStatus,
          blockedReason: nextBlockedReason,
          assigneeUserId: nextPrimaryAssignee,
          assigneeUserIds: nextAssigneeIds,
          mandatorySkillIds: item.mandatorySkillIds ?? [],
          handoffPromptHint: item.handoffPromptHint ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();


      resultingRows.push(inserted);
      addedStageNames.push(inserted.name);

      for (const uid of nextAssigneeIds) {
        if (uid === params.actorUserId) continue;
        toNotify.push({
          recipientUserId: uid,
          stageId: inserted.id,
          stageName: inserted.name,
          kind: nextStatus === 'active' ? 'stage_activated' : 'stage_assigned',
        });
      }
    }
  }

  // Removed stages: close their dangling pending change notifications & workflow cards first,
  // otherwise they would stay "pending" forever with stage_id = NULL.
  const orderedResult = orderStages(resultingRows);
  if (!existingRows.length && orderedResult.some((s) =>
    (s.status === 'active' || s.status === 'done') && getUnfinishedDependencies(orderedResult, s.id).length)) {
    throw new AppError(409, 'stage_dependencies_pending', tLocale(locale,
      'Finish prerequisite stages first', '请先完成前置阶段'));
  }

  // Ensure group chat exists and sync members (creator + owner + stage assignees)
  const { groupSessionId } = await ensureRequirementGroupSessionTx(tx, effects, {
    reqRow: params.requirement,
    stages: orderedResult,
    locale,
    postWelcomeIfCreated: true,
    announceNewMembers: !params.isInitialCreation,
  });

  if (removedIds.length > 0) {
    await tx
      .update(requirementNotifications)
      .set({
        actionStatus: 'ignored',
        actedAt: now,
        readAt: sql`COALESCE(${requirementNotifications.readAt}, NOW())`,
      })
      .where(
        and(
          inArray(requirementNotifications.stageId, removedIds),
          eq(requirementNotifications.actionStatus, 'pending'),
        ),
      );
    for (const removedStage of removedStages) {
      await resolveStageIncomingCardsTx(tx, effects, {
        reqRow: params.requirement,
        groupSessionId,
        stage: removedStage,
        allStages: orderedResult,
        outcome: 'ignored',
        resolvedByUserId: params.actorUserId,
        resolvedByDisplayName: params.actorDisplayName,
        now,
      });
    }
    await tx
      .delete(requirementStages)
      .where(inArray(requirementStages.id, removedIds));
  }

  // Post chronological transition message on post-creation stage updates
  let transitionMsgId: string | null = null;
  let transitionMsgSeq: number | null = null;
  if (
    !params.isInitialCreation &&
    (addedStageNames.length > 0 ||
      removedStages.length > 0 ||
      reassignedStageNames.length > 0 ||
      dependencyChanges.length > 0)
  ) {
    const parts: string[] = [];
    if (addedStageNames.length > 0) {
      parts.push(
        tLocale(
          locale,
          `added ${addedStageNames.join(', ')}`,
          `新增阶段 ${addedStageNames.join('、')}`,
        ),
      );
    }
    if (removedStages.length > 0) {
      parts.push(
        tLocale(
          locale,
          `removed ${removedStages.map((s) => s.name).join(', ')}`,
          `移除阶段 ${removedStages.map((s) => s.name).join('、')}`,
        ),
      );
    }
    if (reassignedStageNames.length > 0) {
      parts.push(
        tLocale(
          locale,
          `reassigned ${reassignedStageNames.join(', ')}`,
          `调整负责人：${reassignedStageNames.join('、')}`,
        ),
      );
    }
    if (dependencyChanges.length > 0) {
      parts.push(tLocale(locale,
        `updated dependencies for ${dependencyChanges.join(', ')}`,
        `调整前置阶段 ${dependencyChanges.join('、')}`));
    }
    const content = tLocale(
      locale,
      `${params.actorDisplayName} updated stages (${parts.join(' · ')})`,
      `${params.actorDisplayName} 更新了需求阶段（${parts.join(' · ')}）`,
    );
    const posted = await postRequirementTransitionTx(tx, effects, {
      reqRow: params.requirement,
      stages: orderedResult,
      actorUserId: params.actorUserId,
      actorDisplayName: params.actorDisplayName,
      content,
      transitionPayload: {
        transitionKind: 'stages_updated',
        requirementId: params.requirement.id,
        requirementCode: params.requirement.code,
        requirementTitle: params.requirement.title,
        actorUserId: params.actorUserId,
        actorDisplayName: params.actorDisplayName,
        summary: content,
      },
      locale,
    });
    transitionMsgId = posted.message.id;
    transitionMsgSeq = posted.latestMessageSeq;
  }

  for (const n of toNotify) {
    await effects.notify({
      teamId: params.requirement.teamId,
      recipientUserId: n.recipientUserId,
      actorUserId: params.actorUserId,
      actorDisplayName: params.actorDisplayName,
      requirementId: params.requirement.id,
      requirementCode: params.requirement.code,
      requirementTitle: params.requirement.title,
      stageId: n.stageId,
      stageName: n.stageName,
      kind: n.kind,
      title:
        n.kind === 'stage_activated'
          ? tLocale(
              locale,
              `[${params.requirement.code}] Stage "${n.stageName}" is now active`,
              `[${params.requirement.code}] 阶段「${n.stageName}」已激活，轮到你处理`,
            )
          : tLocale(
              locale,
              `[${params.requirement.code}] Assigned to stage "${n.stageName}"`,
              `[${params.requirement.code}] 你被指派负责阶段「${n.stageName}」`,
            ),
      body: tLocale(
        locale,
        `${params.actorDisplayName} updated "${params.requirement.title}"`,
        `${params.actorDisplayName} 更新了需求「${params.requirement.title}」`,
      ),
      payload: {
        requirementCode: params.requirement.code,
        stageName: n.stageName,
        groupSessionId,
        ...(transitionMsgId ? { groupMessageId: transitionMsgId } : {}),
        ...(transitionMsgSeq !== null ? { groupMessageSeq: transitionMsgSeq } : {}),
      },
    });
  }

  return orderedResult;
}

// ============================================================
// Stage context rendering
// ============================================================

export function selectUpstreamHandoffs(
  allHandoffs: ReadonlyArray<StageHandoff>,
  stage: Pick<RequirementStage, 'id' | 'position'>,
  stageById: ReadonlyMap<string, Pick<RequirementStage, 'id' | 'position'>>,
): StageHandoff[] {
  const stages = Array.from(stageById.values());
  const seen = new Set<string>();
  return allHandoffs.filter((h) => {
    if (!isHandoffForStage(h, stage, stages)) return false;
    const key = summaryKey(h);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function renderRequirementContextMarkdown(params: {
  requirement: Requirement;
  stage: RequirementStage;
  upstreamHandoffs: StageHandoff[];
  groupMessages?: ReadonlyArray<Message>;
}): string {
  const { requirement, stage, upstreamHandoffs, groupMessages } = params;
  const lines: string[] = [];
  lines.push(`# ${requirement.code} ${requirement.title}`);
  lines.push('');
  lines.push(
    `- **Current Stage**: ${stage.name} (step ${stage.position + 1}, ${stage.status})`,
  );
  lines.push(`- **Status**: ${requirement.boardStatus}`);
  lines.push(`- **Priority**: ${requirement.priority}`);

  const waiting = getUnfinishedDependencies(requirement.stages, stage.id);
  if (waiting.length) lines.push(`- **Waiting for**: ${waiting.map((s) => s.name).join(', ')}`);
  if (stage.blockedReason) lines.push(`- **Blocked**: ${stage.blockedReason}`);
  if (stage.handoffPromptHint) {
    lines.push(`- **Handoff Focus**: ${stage.handoffPromptHint}`);
  }

  if (requirement.prdContent.trim()) {
    lines.push('');
    lines.push('## PRD');
    lines.push(requirement.prdContent.trim());
  }

  if (requirement.prdLinks.length > 0) {
    lines.push('');
    lines.push('## Reference Links');
    for (const link of requirement.prdLinks) {
      lines.push(`- [${link.title}](${link.url})`);
    }
  }

  if (upstreamHandoffs.length > 0) {
    lines.push('');
    lines.push('## Upstream Stage Handoffs');
    for (const h of upstreamHandoffs) {
      const fromLabel = h.fromStageName ?? h.fromStageId;
      const toLabel = h.toStageName ?? h.toStageId ?? h.toStageIds?.join(', ') ?? 'All';
      const kindTag =
        h.handoffKind === 'task_dispatch'
          ? ' [Task Dispatch]'
          : h.handoffKind === 'rework'
            ? ' [Rework]'
            : h.handoffKind === 'contract_change'
              ? ' [Contract Change]'
              : '';
      lines.push(
        `### ${fromLabel} → ${toLabel} (v${h.version}${kindTag}, by ${h.confirmedByDisplayName ?? h.confirmedByUserId})`,
      );
      if (h.dispatchStatus) lines.push(`- Request ${h.id} · ${h.dispatchStatus}`);
      if (h.gitRefs.length > 0) {
        const refSummary = h.gitRefs
          .map(
            (g) =>
              `\`${g.branch}\`${g.commitSha ? `@${g.commitSha.slice(0, 8)}` : ''}${g.changedFiles.length > 0 ? ` (${g.changedFiles.length} files)` : ''}`,
          )
          .join(', ');
        lines.push(`- **Git Refs**: ${refSummary}`);
      }
      lines.push('');
      lines.push(h.markdownContent.trim());
      lines.push('');
    }
  }

  if (groupMessages && groupMessages.length > 0) {
    lines.push('');
    lines.push('## Requirement Group Chat Reference');
    for (const m of groupMessages.slice(-30)) {
      const seqLabel = m.seq !== undefined ? `#${m.seq}` : '#?';
      const kind = m.messageKind ?? 'chat';
      const author = m.authorDisplayName ?? m.invokedByDisplayName ?? m.authorType;
      const body = (
        m.cardPayload?.markdownSummary ||
        m.compactSummary ||
        m.content
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 320);
      const cardTag =
        kind === 'workflow_card' && m.cardPayload
          ? ` [${m.cardPayload.cardKind}:${m.cardPayload.status}]`
          : kind === 'status_transition'
            ? ' [transition]'
            : kind === 'bot_reply'
              ? ' [bot]'
              : '';
      lines.push(`- ${seqLabel}${cardTag} ${author}: ${body}`);
    }
  }

  return lines.join('\n').trim();
}
