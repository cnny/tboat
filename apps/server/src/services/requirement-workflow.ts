/**
 * Requirement flow commands.
 *
 * Every stage status change goes through this module. Each command:
 *   1. runs in ONE transaction with the requirement row locked,
 *   2. validates the transition with the shared protocol state machine
 *      (`resolveStageTransition`),
 *   3. writes stage / handoff / notification / audit rows atomically and
 *      re-derives `requirements.board_status`,
 *   4. pushes WebSocket notifications + team events only after commit.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  findDefaultCompletionTargets,
  getOpenStageRequests,
  getSelfContinuation,
  getUnfinishedDependencies,
  isHandoffForStage,
  type ReviewReworkRequest,
  findDefaultContractChangeTargets,
  getStageAssigneeIds,
  isStageAssignedToUser,
  resolveHandoffKind,
  resolveStageTransition,
  type DispatchStageTasksRequest,
  type Locale,
  type Message,
  type Requirement,
  type RequirementNotification,
  type RequirementNotificationKind,
  type RequirementStage,
  type RequirementStageStatus,
  type RequirementTransitionKind,
  type StageCommand,
  type StageDispatchKind,
  type StageHandoff,
  type StageHandoffKind,
  type StageTransition,
  type SubmitStageHandoffRequest,
  type TeamRole,
  type WorkflowCardKind,
  type WorkflowCardPayload,
  type WorkflowCardStatus,
  type WsRequirementUpdateAction,
} from '@tboat/protocol';
import type { DbTransaction } from '../db/index.js';
import {
  messages,
  requirementNotifications,
  requirementStages,
  requirements,
  stageHandoffs,
  users,
} from '../db/schema.js';
import { AppError, getTeamSettings, writeAuditLog } from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';
import { newId } from '../lib/crypto.js';
import { tLocale } from '../lib/i18n.js';
import { serializeMessage, serializeStageHandoff } from '../lib/serializers.js';
import { getUnreadNotificationCount, hydrateNotificationRows } from './notifications.js';
import {
  getStageRecipientStatuses,
  updateCardStageRecipients,
  ensureRequirementGroupSessionTx,
  postRequirementTransitionTx,
  postRequirementWorkflowCardTx,
  resolveStageIncomingCardsTx,
  updateWorkflowCardsStatusTx,
} from './requirement-group.js';
import {
  loadRequirementById,
  loadFlowHandoffs,
  loadStageRows,
  lockRequirement,
  recomputeRequirementBoardStatus,
  type RequirementRow,
  type RequirementStageRow,
} from './requirements.js';
import { retireMemorySources } from './memory-governance.js';
import { runWorkflow, type WorkflowEffects } from './workflow-tx.js';

export interface WorkflowActor {
  userId: string;
  displayName: string;
  role: TeamRole;
  locale: Locale;
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

function findStageOrThrow(
  stages: ReadonlyArray<RequirementStageRow>,
  stageId: string,
  locale: Locale,
  message: [en: string, zh: string] = ['Requirement stage not found', '需求阶段不存在'],
): RequirementStageRow {
  const stage = stages.find((s) => s.id === stageId);
  if (!stage) {
    throw new AppError(404, 'stage_not_found', tLocale(locale, ...message));
  }
  return stage;
}

const TRANSITION_ERRORS: Record<StageCommand, { code: string; en: string; zh: string }> = {
  start: { code: 'stage_cannot_start', en: 'Skipped stages cannot be started', zh: '已跳过的阶段不能直接启动' },
  reopen: { code: 'stage_cannot_reopen', en: 'Only finished stages can be reopened', zh: '只有已完成的阶段可以重新开启' },
  complete: { code: 'stage_cannot_complete', en: 'Skipped stages cannot be completed', zh: '已跳过的阶段不能提交完成交接' },
  skip: { code: 'stage_cannot_skip', en: 'Finished stages cannot be skipped', zh: '已完成的阶段不能跳过' },
  restore: { code: 'stage_cannot_restore', en: 'Only skipped stages can be restored', zh: '只有已跳过的阶段可以恢复' },
  block: { code: 'stage_cannot_block', en: 'Only pending or active stages can be marked blocked', zh: '仅待开始或进行中的阶段可以标记为阻塞' },
  unblock: { code: 'stage_cannot_unblock', en: 'Only blocked stages can be unblocked', zh: '只有阻塞中的阶段可以解除阻塞' },
  push_change: { code: 'stage_cannot_push_change', en: 'Skipped stages cannot push contract changes', zh: '已跳过的阶段不能推送变更' },
  apply_change: { code: 'stage_cannot_apply_change', en: 'Skipped stages cannot apply contract changes', zh: '已跳过的阶段不能应用变更' },
};

async function assertOrAnnotateStageOwnershipTx(
  tx: DbTransaction,
  params: {
    reqRow: RequirementRow;
    stage: RequirementStageRow;
    actor: WorkflowActor;
  },
): Promise<{ actedOnBehalfOf: string[]; behalfSuffix: string }> {
  const { reqRow, stage, actor } = params;
  const isAuthorized =
    isStageAssignedToUser(stage, actor.userId) ||
    reqRow.ownerUserId === actor.userId ||
    reqRow.createdByUserId === actor.userId ||
    actor.role === 'owner' ||
    actor.role === 'admin';

  if (isAuthorized) {
    return { actedOnBehalfOf: [], behalfSuffix: '' };
  }

  const teamSettings = await getTeamSettings(tx, reqRow.teamId);
  if (teamSettings.strictStageOwnership) {
    throw new AppError(
      403,
      'stage_ownership_required',
      tLocale(
        actor.locale,
        `Strict stage ownership is enabled: only assignees of stage "${stage.name}", requirement owner/creator, or team admins may perform this action`,
        `当前团队已开启严格阶段归属校验：仅阶段「${stage.name}」负责人、需求负责人/创建者或团队管理员可执行此操作`,
      ),
      {
        stageId: stage.id,
        stageName: stage.name,
        strictStageOwnership: true,
      },
    );
  }

  const assigneeIds = getStageAssigneeIds(stage);
  if (assigneeIds.length === 0) {
    return { actedOnBehalfOf: [], behalfSuffix: '' };
  }

  const userRows = await tx
    .select({ id: users.id, displayName: users.displayName })
    .from(users)
    .where(inArray(users.id, assigneeIds));
  const nameById = new Map(userRows.map((u) => [u.id, u.displayName]));
  const actedOnBehalfOf = assigneeIds.map((uid) => nameById.get(uid) ?? uid);
  const behalfSuffix = tLocale(
    actor.locale,
    ` (on behalf of ${actedOnBehalfOf.join(', ')})`,
    `（代 ${actedOnBehalfOf.join('、')} 操作）`,
  );

  return { actedOnBehalfOf, behalfSuffix };
}

function assertStageReady(
  stages: readonly RequirementStageRow[], stage: RequirementStageRow, locale: Locale,
): void {
  const waiting = getUnfinishedDependencies(stages, stage.id);
  if (!waiting.length) return;
  const names = waiting.map((s) => s.name).join(', ');
  throw new AppError(409, 'stage_dependencies_pending', tLocale(locale,
    `Finish these prerequisite stages first: ${names}`, `请先完成前置阶段「${names}」`),
    { stageIds: waiting.map((s) => s.id) });
}

function assertTransition(
  command: StageCommand,
  stage: RequirementStageRow,
  locale: Locale,
): StageTransition {
  const transition = resolveStageTransition(command, stage.status);
  if (!transition.allowed) {
    const err = TRANSITION_ERRORS[command];
    throw new AppError(409, err.code, tLocale(locale, err.en, err.zh), {
      command,
      from: transition.from,
    });
  }
  return transition;
}

async function setStageStatus(
  tx: DbTransaction,
  stage: RequirementStageRow,
  transition: StageTransition,
  now: Date,
  actorId: string,
  opts?: { blockedReason?: string | null },
): Promise<boolean> {
  const nextBlockedReason =
    transition.to === 'blocked'
      ? opts?.blockedReason !== undefined
        ? opts.blockedReason?.trim() || null
        : (stage.blockedReason ?? null)
      : null;
  const reasonChanged = nextBlockedReason !== (stage.blockedReason ?? null);
  if (!transition.changed && !reasonChanged) return false;
  if (stage.status === 'done' && transition.to !== 'done') {
    await retireStageDeliveries(tx, stage.requirementId, stage.id, actorId);
  }
  await tx
    .update(requirementStages)
    .set({
      status: transition.to,
      blockedReason: nextBlockedReason,
      updatedAt: now,
    })
    .where(eq(requirementStages.id, stage.id));
  stage.status = transition.to;
  stage.blockedReason = nextBlockedReason;
  return true;
}

function summarize(markdown: string): string {
  return markdown.replace(/\s+/g, ' ').trim().slice(0, 220);
}

async function retireStageDeliveries(tx: DbTransaction, requirementId: string, stageId: string, actor: string) {
  const previous = await tx.update(stageHandoffs).set({ memoryRetiredAt: new Date() })
    .where(and(eq(stageHandoffs.requirementId, requirementId), eq(stageHandoffs.fromStageId, stageId),
      eq(stageHandoffs.handoffKind, 'stage_complete')))
    .returning({ id: stageHandoffs.id });
  await retireMemorySources(tx, 'handoff', previous.map(h => h.id), actor, '交付阶段已重开');
}

async function hydrateResult(
  ctx: ServerContext,
  requirementId: string,
  stageId: string | null,
): Promise<{ requirement: Requirement; stage: RequirementStage | null }> {
  const requirement = (await loadRequirementById(ctx.db, requirementId))!;
  const stage = stageId
    ? (requirement.stages.find((s) => s.id === stageId) ?? null)
    : null;
  return { requirement, stage };
}

// ------------------------------------------------------------
// start / reopen / skip / restore / block / unblock
// ------------------------------------------------------------

export type StageStatusCommand =
  | 'start'
  | 'reopen'
  | 'skip'
  | 'restore'
  | 'block'
  | 'unblock';

const STATUS_COMMAND_EVENT: Record<StageStatusCommand, WsRequirementUpdateAction> = {
  start: 'stage_started',
  reopen: 'stage_started',
  skip: 'stage_skipped',
  restore: 'stage_restored',
  block: 'stage_blocked',
  unblock: 'stage_unblocked',
};

export async function transitionStage(
  ctx: ServerContext,
  params: {
    requirementId: string;
    stageId: string;
    command: StageStatusCommand;
    reason?: string | null;
    actor: WorkflowActor;
  },
): Promise<{
  requirement: Requirement;
  stage: RequirementStage;
  notifications: RequirementNotification[];
}> {
  const { actor, command } = params;
  const { locale } = actor;
  const trimmedReason = params.reason?.trim() || null;

  const { notifications } = await runWorkflow(ctx, async (tx, fx) => {
    const reqRow = await lockRequirement(tx, params.requirementId, locale);
    const stages = await loadStageRows(tx, reqRow.id);
    const stage = findStageOrThrow(stages, params.stageId, locale);
    const ownership = await assertOrAnnotateStageOwnershipTx(tx, {
      reqRow,
      stage,
      actor,
    });
    const previousStatus = stage.status;
    const previousBoardStatus = reqRow.boardStatus;
    const transition = assertTransition(command, stage, locale);
    if (transition.changed && transition.to === 'active') assertStageReady(stages, stage, locale);
    const now = new Date();

    const stageMutated = await setStageStatus(tx, stage, transition, now, actor.userId, {
      ...(command === 'block' ? { blockedReason: trimmedReason } : {}),
    });
    const boardStatus = await recomputeRequirementBoardStatus(
      tx,
      reqRow,
      now,
      stageMutated,
    );
    if (!stageMutated && boardStatus === previousBoardStatus) {
      return; // idempotent no-op (e.g. starting an already-active stage)
    }

    const transitionKind: RequirementTransitionKind =
      command === 'start'
        ? previousStatus === 'done'
          ? 'stage_reopened'
          : 'stage_started'
        : command === 'reopen'
          ? 'stage_reopened'
          : command === 'skip'
            ? 'stage_skipped'
            : command === 'block'
              ? 'stage_blocked'
              : command === 'unblock'
                ? 'stage_unblocked'
                : 'stage_restored';

    const reasonEn = trimmedReason ? `: ${trimmedReason}` : '';
    const reasonZh = trimmedReason ? `：${trimmedReason}` : '';
    const transitionText =
      command === 'start' && previousStatus !== 'done'
        ? tLocale(
            locale,
            `${actor.displayName} started stage "${stage.name}" (${previousStatus} → ${stage.status})${ownership.behalfSuffix}`,
            `${actor.displayName} 启动了阶段「${stage.name}」（${previousStatus} → ${stage.status}）${ownership.behalfSuffix}`,
          )
        : command === 'reopen' || (command === 'start' && previousStatus === 'done')
          ? tLocale(
              locale,
              `${actor.displayName} reopened stage "${stage.name}" (${previousStatus} → ${stage.status})${ownership.behalfSuffix}`,
              `${actor.displayName} 重新开启了阶段「${stage.name}」（${previousStatus} → ${stage.status}）${ownership.behalfSuffix}`,
            )
          : command === 'skip'
            ? tLocale(
                locale,
                `${actor.displayName} skipped stage "${stage.name}"${ownership.behalfSuffix}`,
                `${actor.displayName} 跳过了阶段「${stage.name}」${ownership.behalfSuffix}`,
              )
            : command === 'block'
              ? tLocale(
                  locale,
                  `${actor.displayName} blocked stage "${stage.name}"${reasonEn}${ownership.behalfSuffix}`,
                  `${actor.displayName} 将阶段「${stage.name}」标记为阻塞${reasonZh}${ownership.behalfSuffix}`,
                )
              : command === 'unblock'
                ? tLocale(
                    locale,
                    `${actor.displayName} unblocked stage "${stage.name}" (${previousStatus} → ${stage.status})${ownership.behalfSuffix}`,
                    `${actor.displayName} 解除了阶段「${stage.name}」的阻塞（${previousStatus} → ${stage.status}）${ownership.behalfSuffix}`,
                  )
                : tLocale(
                    locale,
                    `${actor.displayName} restored stage "${stage.name}" to pending${ownership.behalfSuffix}`,
                    `${actor.displayName} 恢复了阶段「${stage.name}」为待开始${ownership.behalfSuffix}`,
                  );

    const postedTransition = await postRequirementTransitionTx(tx, fx, {
      reqRow,
      stages,
      actorUserId: actor.userId,
      actorDisplayName: actor.displayName,
      content: transitionText,
      transitionPayload: {
        transitionKind,
        requirementId: reqRow.id,
        requirementCode: reqRow.code,
        requirementTitle: reqRow.title,
        stageId: stage.id,
        stageName: stage.name,
        command,
        previousStageStatus: previousStatus,
        nextStageStatus: stage.status,
        previousBoardStatus,
        nextBoardStatus: boardStatus,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
        ...(ownership.actedOnBehalfOf.length > 0
          ? { actedOnBehalfOf: ownership.actedOnBehalfOf }
          : {}),
        summary: transitionText,
      },
      locale,
    });

    if ((command === 'start' || command === 'unblock') && stage.status === 'active') {
      await startIncomingHandoffsTx(tx, fx, reqRow, postedTransition.groupSessionId, stage.id, actor, now);
    }

    const isActivation =
      command === 'start' || command === 'reopen' || command === 'unblock';
    const stageAssigneeIds = getStageAssigneeIds(stage);
    if (stageAssigneeIds.length > 0 && stageMutated) {
      const title = isActivation
        ? tLocale(
            locale,
            `[${reqRow.code}] Stage "${stage.name}" is now active`,
            `[${reqRow.code}] 阶段「${stage.name}」已开始，轮到你处理`,
          )
        : command === 'block'
          ? tLocale(
              locale,
              `[${reqRow.code}] Stage "${stage.name}" is blocked`,
              `[${reqRow.code}] 阶段「${stage.name}」已标记阻塞`,
            )
          : command === 'skip'
            ? tLocale(
                locale,
                `[${reqRow.code}] Stage "${stage.name}" was skipped`,
                `[${reqRow.code}] 阶段「${stage.name}」已被跳过`,
              )
            : tLocale(
                locale,
                `[${reqRow.code}] Stage "${stage.name}" was restored`,
                `[${reqRow.code}] 阶段「${stage.name}」已恢复为待开始`,
              );
      for (const recipientUserId of stageAssigneeIds) {
        if (recipientUserId === actor.userId) continue;
        await fx.notify({
          teamId: reqRow.teamId,
          recipientUserId,
          actorUserId: actor.userId,
          actorDisplayName: actor.displayName,
          requirementId: reqRow.id,
          requirementCode: reqRow.code,
          requirementTitle: reqRow.title,
          stageId: stage.id,
          stageName: stage.name,
          kind: isActivation ? 'stage_activated' : 'requirement_updated',
          title,
          body: transitionText,
          payload: {
            requirementCode: reqRow.code,
            stageId: stage.id,
            stageName: stage.name,
            command,
            ...(trimmedReason ? { reason: trimmedReason } : {}),
            startedExplicitly: isActivation,
            reopened: previousStatus === 'done',
            groupSessionId: postedTransition.groupSessionId,
            groupMessageId: postedTransition.message.id,
            groupMessageSeq: postedTransition.latestMessageSeq,
          },
        });
      }
    }

    await writeAuditLog(tx, {
      teamId: reqRow.teamId,
      actorUserId: actor.userId,
      action: `requirement.${STATUS_COMMAND_EVENT[command]}`,
      resourceType: 'requirement',
      resourceId: reqRow.id,
      metadata: {
        code: reqRow.code,
        stageId: stage.id,
        stageName: stage.name,
        command,
        previousStatus,
        nextStatus: stage.status,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
        ...(ownership.actedOnBehalfOf.length > 0
          ? { actedOnBehalfOf: ownership.actedOnBehalfOf }
          : {}),
        boardStatus,
      },
    });

    fx.publish({
      teamId: reqRow.teamId,
      requirementId: reqRow.id,
      requirementCode: reqRow.code,
      sprintId: reqRow.sprintId,
      boardStatus,
      action: STATUS_COMMAND_EVENT[command],
      updatedAt: now,
    });
  });

  const { requirement, stage } = await hydrateResult(
    ctx,
    params.requirementId,
    params.stageId,
  );
  return { requirement, stage: stage!, notifications };
}

/** Cancel a requirement (`boardStatus -> 'canceled'`) and record transition in group chat. */
export async function cancelRequirement(
  ctx: ServerContext,
  params: {
    requirementId: string;
    reason?: string | null;
    actor: WorkflowActor;
  },
): Promise<{ requirement: Requirement }> {
  const { actor } = params;
  const { locale } = actor;
  const trimmedReason = params.reason?.trim() || null;

  await runWorkflow(ctx, async (tx, fx) => {
    const reqRow = await lockRequirement(tx, params.requirementId, locale);
    const stages = await loadStageRows(tx, reqRow.id);
    if (reqRow.canceledAt && (reqRow.canceledReason ?? null) === trimmedReason) {
      return;
    }

    const now = new Date();
    await retireMemorySources(tx, 'requirement', [reqRow.id], actor.userId, '需求已取消');
    const deliveries = await tx.select({ id: stageHandoffs.id }).from(stageHandoffs)
      .where(eq(stageHandoffs.requirementId, reqRow.id));
    await retireMemorySources(tx, 'handoff', deliveries.map(d => d.id), actor.userId, '需求已取消');
    const previousBoardStatus = reqRow.boardStatus;
    const [updated] = await tx
      .update(requirements)
      .set({
        canceledAt: reqRow.canceledAt ?? now,
        canceledReason: trimmedReason,
        boardStatus: 'canceled',
        updatedAt: now,
      })
      .where(eq(requirements.id, reqRow.id))
      .returning();

    const reasonEn = trimmedReason ? `: ${trimmedReason}` : '';
    const reasonZh = trimmedReason ? `：${trimmedReason}` : '';
    const transitionText = tLocale(
      locale,
      `${actor.displayName} canceled requirement ${reqRow.code}${reasonEn}`,
      `${actor.displayName} 取消了需求 ${reqRow.code}${reasonZh}`,
    );

    await postRequirementTransitionTx(tx, fx, {
      reqRow: updated,
      stages,
      actorUserId: actor.userId,
      actorDisplayName: actor.displayName,
      content: transitionText,
      transitionPayload: {
        transitionKind: 'requirement_canceled',
        requirementId: updated.id,
        requirementCode: updated.code,
        requirementTitle: updated.title,
        previousBoardStatus,
        nextBoardStatus: 'canceled',
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
        summary: transitionText,
      },
      locale,
    });

    await writeAuditLog(tx, {
      teamId: updated.teamId,
      actorUserId: actor.userId,
      action: 'requirement.requirement_canceled',
      resourceType: 'requirement',
      resourceId: updated.id,
      metadata: {
        code: updated.code,
        previousBoardStatus,
        boardStatus: 'canceled',
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      },
    });

    fx.publish({
      teamId: updated.teamId,
      requirementId: updated.id,
      requirementCode: updated.code,
      sprintId: updated.sprintId,
      boardStatus: 'canceled',
      action: 'requirement_canceled',
      updatedAt: now,
    });
  });

  const requirement = (await loadRequirementById(ctx.db, params.requirementId))!;
  return { requirement };
}

/** Reopen a canceled or archived requirement and re-derive its board status. */
export async function reopenRequirement(
  ctx: ServerContext,
  params: {
    requirementId: string;
    actor: WorkflowActor;
  },
): Promise<{ requirement: Requirement }> {
  const { actor } = params;
  const { locale } = actor;

  await runWorkflow(ctx, async (tx, fx) => {
    const reqRow = await lockRequirement(tx, params.requirementId, locale);
    const stages = await loadStageRows(tx, reqRow.id);
    const now = new Date();
    const previousBoardStatus = reqRow.boardStatus;
    const nextBoardStatus = await recomputeRequirementBoardStatus(
      tx, { ...reqRow, canceledAt: null }, now,
    );

    const [updated] = await tx
      .update(requirements)
      .set({
        canceledAt: null,
        canceledReason: null,
        archivedAt: null,
        boardStatus: nextBoardStatus,
        updatedAt: now,
      })
      .where(eq(requirements.id, reqRow.id))
      .returning();

    const transitionText = tLocale(
      locale,
      `${actor.displayName} reopened requirement ${updated.code} (${previousBoardStatus} → ${nextBoardStatus})`,
      `${actor.displayName} 重新开启了需求 ${updated.code}（${previousBoardStatus} → ${nextBoardStatus}）`,
    );

    await postRequirementTransitionTx(tx, fx, {
      reqRow: updated,
      stages,
      actorUserId: actor.userId,
      actorDisplayName: actor.displayName,
      content: transitionText,
      transitionPayload: {
        transitionKind: 'requirement_reopened',
        requirementId: updated.id,
        requirementCode: updated.code,
        requirementTitle: updated.title,
        previousBoardStatus,
        nextBoardStatus,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        summary: transitionText,
      },
      locale,
    });

    await writeAuditLog(tx, {
      teamId: updated.teamId,
      actorUserId: actor.userId,
      action: 'requirement.requirement_reopened',
      resourceType: 'requirement',
      resourceId: updated.id,
      metadata: {
        code: updated.code,
        previousBoardStatus,
        boardStatus: nextBoardStatus,
      },
    });

    fx.publish({
      teamId: updated.teamId,
      requirementId: updated.id,
      requirementCode: updated.code,
      sprintId: updated.sprintId,
      boardStatus: nextBoardStatus,
      action: 'requirement_reopened',
      updatedAt: now,
    });
  });

  const requirement = (await loadRequirementById(ctx.db, params.requirementId))!;
  return { requirement };
}

async function startIncomingHandoffsTx(
  tx: DbTransaction, fx: WorkflowEffects, reqRow: RequirementRow,
  groupSessionId: string, stageId: string, actor: WorkflowActor, now: Date,
): Promise<void> {
  await updateWorkflowCardsStatusTx(tx, fx, {
    reqRow, groupSessionId,
    match: { toStageId: stageId, cardKinds: ['handoff'], onlyOpen: true },
    nextStatus: 'in_progress',
    resolvedByUserId: actor.userId,
    resolvedByDisplayName: actor.displayName,
    now,
  });
}

/** Mark only actual replies and ordinary incoming delivery cards as handled. */
async function finishIncomingTx(
  tx: DbTransaction, fx: WorkflowEffects,
  params: {
    reqRow: RequirementRow;
    groupSessionId: string;
    stage: RequirementStageRow;
    stages: RequirementStageRow[];
    handoffs: StageHandoff[];
    replies: StageHandoff[];
    actor: WorkflowActor;
    now: Date;
  },
): Promise<void> {
  const { reqRow, groupSessionId, stage, stages, handoffs, replies, actor, now } = params;
  const replyIds = replies.map((h) => h.id);
  if (replyIds.length) {
    await tx.update(requirementNotifications).set({
      actionStatus: 'applied',
      actedAt: now,
      readAt: sql`COALESCE(${requirementNotifications.readAt}, NOW())`,
      payload: sql`COALESCE(${requirementNotifications.payload}, '{}'::jsonb) || '{"cardResolved":true}'::jsonb`,
    }).where(and(
      eq(requirementNotifications.requirementId, reqRow.id),
      eq(requirementNotifications.stageId, stage.id),
      inArray(requirementNotifications.handoffId, replyIds),
      inArray(requirementNotifications.actionStatus, ['pending', 'applied']),
    ));
  }
  const pendingReviews = new Set(handoffs
    .filter((h) => h.dispatchStatus === 'awaiting_review').map((h) => h.reviewHandoffId));
  const incoming = handoffs.filter((h) => h.handoffKind === 'stage_complete' &&
    !pendingReviews.has(h.id) && isHandoffForStage(h, stage, stages));
  const incomingIds = incoming.map((h) => h.id);
  await fx.markHandoffsRead(reqRow.teamId, stage.id, actor.userId, incomingIds, now);
  await resolveStageIncomingCardsTx(tx, fx, {
    reqRow, groupSessionId, stage, allStages: stages,
    handoffIds: [...replyIds, ...incomingIds],
    outcome: 'resolved',
    resolvedByUserId: actor.userId,
    resolvedByDisplayName: actor.displayName,
    now,
  });
}

/** Direct 1-click stage status update (pending | active | blocked | done | skipped). */
export async function setStageStatusDirect(
  ctx: ServerContext,
  params: {
    requirementId: string;
    stageId: string;
    status: RequirementStageStatus;
    reason?: string | null;
    actor: WorkflowActor;
  },
): Promise<{
  requirement: Requirement;
  stage: RequirementStage;
  notifications: RequirementNotification[];
}> {
  const { actor, status } = params;
  const { locale } = actor;
  const trimmedReason = params.reason?.trim() || null;

  const { notifications } = await runWorkflow(ctx, async (tx, fx) => {
    const reqRow = await lockRequirement(tx, params.requirementId, locale);
    const stages = await loadStageRows(tx, reqRow.id);
    const stage = findStageOrThrow(stages, params.stageId, locale);
    const ownership = await assertOrAnnotateStageOwnershipTx(tx, {
      reqRow,
      stage,
      actor,
    });
    const previousStatus = stage.status;
    const previousBoardStatus = reqRow.boardStatus;
    if (status === 'active' || status === 'done') assertStageReady(stages, stage, locale);
    const nextBlockedReason = status === 'blocked' ? trimmedReason : null;
    if (
      previousStatus === status &&
      (stage.blockedReason ?? null) === nextBlockedReason
    ) {
      return;
    }

    const now = new Date();
    await tx
      .update(requirementStages)
      .set({
        status,
        blockedReason: nextBlockedReason,
        updatedAt: now,
      })
      .where(eq(requirementStages.id, stage.id));
    if (previousStatus === 'done' && status !== 'done')
      await retireStageDeliveries(tx, reqRow.id, stage.id, actor.userId);
    stage.status = status;
    stage.blockedReason = nextBlockedReason;

    if (status === 'done') {
      const handoffs = await loadFlowHandoffs(tx, reqRow.id, stages);
      // The legacy status endpoint can acknowledge one pending task. It cannot
      // choose between tasks, confirm a contract change or submit a fix for review.
      const pending = getOpenStageRequests(handoffs, stage.id)
        .filter((h) => h.handoffKind === 'task_dispatch' && h.dispatchStatus === 'pending');
      const { groupSessionId } = await ensureRequirementGroupSessionTx(tx, fx, { reqRow, stages, locale });
      await finishIncomingTx(tx, fx, {
        reqRow, groupSessionId, stage, stages, handoffs, actor, now,
        replies: pending.length === 1 ? pending : [],
      });
    }
    const boardStatus = await recomputeRequirementBoardStatus(tx, reqRow, now, true);

    const statusTransitionText = tLocale(
      locale,
      `${actor.displayName} changed stage "${stage.name}" status: ${previousStatus} → ${status}${ownership.behalfSuffix}`,
      `${actor.displayName} 将阶段「${stage.name}」状态更新为 ${status}（原：${previousStatus}）${ownership.behalfSuffix}`,
    );
    const postedTransition = await postRequirementTransitionTx(tx, fx, {
      reqRow,
      stages,
      actorUserId: actor.userId,
      actorDisplayName: actor.displayName,
      content: statusTransitionText,
      transitionPayload: {
        transitionKind:
          status === 'blocked'
            ? 'stage_blocked'
            : previousStatus === 'blocked' && status === 'active'
              ? 'stage_unblocked'
              : 'stage_status_changed',
        requirementId: reqRow.id,
        requirementCode: reqRow.code,
        requirementTitle: reqRow.title,
        stageId: stage.id,
        stageName: stage.name,
        command: 'direct_status',
        previousStageStatus: previousStatus,
        nextStageStatus: status,
        previousBoardStatus,
        nextBoardStatus: boardStatus,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        ...(nextBlockedReason ? { reason: nextBlockedReason } : {}),
        ...(ownership.actedOnBehalfOf.length > 0
          ? { actedOnBehalfOf: ownership.actedOnBehalfOf }
          : {}),
        summary: statusTransitionText,
      },
      locale,
    });

    if (status === 'active') {
      await startIncomingHandoffsTx(tx, fx, reqRow, postedTransition.groupSessionId, stage.id, actor, now);
    }

    await writeAuditLog(tx, {
      teamId: reqRow.teamId,
      actorUserId: actor.userId,
      action: 'requirement.stage_status_updated',
      resourceType: 'requirement',
      resourceId: reqRow.id,
      metadata: {
        code: reqRow.code,
        stageId: stage.id,
        stageName: stage.name,
        previousStatus,
        status,
        ...(nextBlockedReason ? { reason: nextBlockedReason } : {}),
        ...(ownership.actedOnBehalfOf.length > 0
          ? { actedOnBehalfOf: ownership.actedOnBehalfOf }
          : {}),
        boardStatus,
      },
    });

    const wsAction: WsRequirementUpdateAction =
      status === 'blocked'
        ? 'stage_blocked'
        : previousStatus === 'blocked' && status === 'active'
          ? 'stage_unblocked'
          : status === 'active'
            ? 'stage_started'
            : status === 'skipped'
              ? 'stage_skipped'
              : previousStatus === 'skipped'
                ? 'stage_restored'
                : 'stages_updated';

    fx.publish({
      teamId: reqRow.teamId,
      requirementId: reqRow.id,
      requirementCode: reqRow.code,
      sprintId: reqRow.sprintId,
      boardStatus,
      action: wsAction,
      updatedAt: now,
    });
  });

  const { requirement, stage } = await hydrateResult(
    ctx,
    params.requirementId,
    params.stageId,
  );
  return { requirement, stage: stage!, notifications };
}

// ------------------------------------------------------------
// Per-recipient workflow card status derivation
// ------------------------------------------------------------

function computePerRecipientCardUpdate(
  card: WorkflowCardPayload,
  stages: RequirementStageRow[],
  targetStageId: string | null,
  actorUserId: string,
  action: 'apply' | 'ignore' | 'resolve',
) {
  const statuses = getStageRecipientStatuses(card, stages);
  const actorIsRecipient = card.targetUserIds.includes(actorUserId);
  const stageUsers = targetStageId ? Object.keys(statuses[targetStageId] ?? {}) : [];
  const recipients = actorIsRecipient ? [actorUserId] : action === 'apply' ? [] : stageUsers;
  const outcome = action === 'apply' ? 'in_progress' : action === 'ignore' ? 'ignored' : 'resolved';
  const update = updateCardStageRecipients(card, statuses, targetStageId, recipients, outcome);
  if (!actorIsRecipient && action === 'apply' && update.nextStatus === 'pending') {
    // A team member may help without accepting anyone else's assignments.
    update.nextStatus = 'in_progress';
  }
  return { ...update, actorIsRecipient };
}

// ------------------------------------------------------------
// complete (stage_complete) / push contract change (contract_change)
// ------------------------------------------------------------

/** Called under the requirement row lock. Consumes a confirmed suggestion even if the board status stays put. */
function deliveryTimestamp(row: RequirementRow, expected: string | undefined, locale: Locale) {
  if (expected && (row.updatedAt.getTime() !== Date.parse(expected) || row.canceledAt || row.archivedAt)) {
    throw new AppError(409, 'requirement_changed', tLocale(locale,
      'The requirement has changed. Review the current stages and recipients before sending.',
      '需求已变更，请重新核对阶段和接收人。'));
  }
  return new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1));
}

function dispatchRecipients(stage: RequirementStageRow, actor: WorkflowActor, expected?: string) {
  const ids = getStageAssigneeIds(stage);
  if (!expected) return ids;
  const recipients = ids.filter(id => id !== actor.userId);
  if (!recipients.length) {
    throw new AppError(409, 'no_recipient', tLocale(actor.locale,
      'No other assignees can receive this suggestion.', '目标阶段没有其他负责人可以接收此建议。'));
  }
  return recipients;
}

export async function submitStageHandoff(
  ctx: ServerContext,
  params: {
    requirementId: string;
    stageId: string;
    body: SubmitStageHandoffRequest;
    actor: WorkflowActor;
  },
): Promise<{
  requirement: Requirement;
  handoff: StageHandoff;
  handoffs: StageHandoff[];
  notifications: RequirementNotification[];
  syncMemoryId: string | null;
}> {
  const { actor, body } = params;
  const { locale } = actor;
  const kind: StageHandoffKind = resolveHandoffKind(body);
  const isCollaborationDispatch = kind !== 'stage_complete';

  const { result, notifications } = await runWorkflow(ctx, async (tx, fx) => {
    const reqRow = await lockRequirement(tx, params.requirementId, locale);
    const now = deliveryTimestamp(reqRow, body.expectedRequirementUpdatedAt, locale);
    const stages = await loadStageRows(tx, reqRow.id);
    const stageById = new Map(stages.map((s) => [s.id, s]));
    const fromStage = findStageOrThrow(stages, params.stageId, locale, [
      'Source stage not found',
      '源阶段不存在',
    ]);
    const ownership = await assertOrAnnotateStageOwnershipTx(tx, {
      reqRow,
      stage: fromStage,
      actor,
    });

    const transition = assertTransition(
      isCollaborationDispatch ? 'push_change' : 'complete', fromStage, locale,
    );
    if (!isCollaborationDispatch || transition.changed) assertStageReady(stages, fromStage, locale);

    const requestedIds = Array.from(new Set([
      ...(body.toStageId ? [body.toStageId] : []), ...(body.toStageIds ?? []),
    ]));
    const mode = body.targetMode ?? (requestedIds.length ? 'selected' :
      !isCollaborationDispatch && (body.toStageId === null || body.toStageIds !== undefined)
        ? 'none' : 'auto');
    if ((mode === 'selected') !== (requestedIds.length > 0) ||
        (isCollaborationDispatch && (mode === 'none' || body.replyToHandoffIds?.length))) {
      throw new AppError(400, 'invalid_handoff_targets', tLocale(locale,
        'The delivery mode and recipients do not match', '交接方式和接收阶段不一致'));
    }
    const handoffs = isCollaborationDispatch ? [] : await loadFlowHandoffs(tx, reqRow.id, stages);
    const open = getOpenStageRequests(handoffs, fromStage.id);
    const replyIds = new Set(body.replyToHandoffIds ??
      (mode !== 'none' && open.length === 1 ? [open[0].id] : []));
    const replies = open.filter((h) => replyIds.has(h.id));
    if (replies.length !== replyIds.size) {
      throw new AppError(409, 'request_not_open', tLocale(locale,
        'Some requests are no longer open for this stage', '所选事项已处理或不属于当前阶段'));
    }
    const targets = mode === 'none' ? [] : mode === 'selected'
      ? requestedIds.map((id) => {
          const target = stageById.get(id);
          if (!target) throw new AppError(404, 'target_stage_not_found',
            tLocale(locale, 'Target stage not found', '目标阶段不存在'));
          if (target.id === fromStage.id || target.status === 'skipped') {
            throw new AppError(409, 'invalid_handoff_target', tLocale(locale,
              'Choose another non-skipped stage', '请选择其他未跳过的阶段'));
          }
          return target;
        })
      : isCollaborationDispatch ? findDefaultContractChangeTargets(stages, fromStage.id)
        : findDefaultCompletionTargets(stages, fromStage.id, handoffs, [...replyIds]);
    if ((isCollaborationDispatch && !targets.length) ||
        replies.some((h) => h.handoffKind === 'rework' && !targets.some((s) => s.id === h.fromStageId))) {
      throw new AppError(409, 'requester_required', tLocale(locale,
        'Choose a recipient. Rework must go back to the requesting stage for review.',
        '请选择接收阶段，返工需交回发起阶段复验。'));
    }
    const toStage = targets.length === 1 ? targets[0] : null;
    const continuation = body.continueToStageId
      ? getSelfContinuation({ stages, latestHandoffs: handoffs }, fromStage.id, actor.userId)
      : null;
    if (body.continueToStageId && (isCollaborationDispatch || reqRow.canceledAt || reqRow.archivedAt ||
        !continuation || continuation.id !== body.continueToStageId || continuation.id !== toStage?.id || replies.length)) {
      throw new AppError(409, 'continuation_changed', tLocale(locale,
        'The next stage cannot be started automatically. Review the current stages and open requests.',
        '无法继续下一阶段，请重新核对负责人、依赖和待处理事项。'));
    }
    // A personal continuation publishes only the status change, never the sender's work notes.
    const markdownContent = continuation ? tLocale(locale,
      `Completed "${fromStage.name}" and started "${continuation.name}"`,
      `已完成「${fromStage.name}」，开始「${continuation.name}」`) : body.markdownContent;
    const previousBoardStatus = reqRow.boardStatus;

    // Deliveries and work requests have a separate identity per recipient stage.
    // A broadcast contract change shares one record, with progress tracked per target.
    const insertedHandoffRows: Array<{
      row: typeof stageHandoffs.$inferSelect;
      target: RequirementStageRow | null;
    }> = [];
    const targetSlots: Array<RequirementStageRow | null> =
      kind !== 'contract_change' && targets.length > 1 ? targets : [toStage];

    const memoryOriginId = newId();
    for (const slotTarget of targetSlots) {
      const [versionRow] = await tx
        .select({
          maxVer: sql<number>`coalesce(max(${stageHandoffs.version}), 0)::int`,
        })
        .from(stageHandoffs)
        .where(
          and(
            eq(stageHandoffs.requirementId, reqRow.id),
            eq(stageHandoffs.fromStageId, fromStage.id),
            slotTarget
              ? eq(stageHandoffs.toStageId, slotTarget.id)
              : sql`${stageHandoffs.toStageId} IS NULL`,
          ),
        );
      const slotVersion = Number(versionRow?.maxVer ?? 0) + 1;
      const [inserted] = await tx
        .insert(stageHandoffs)
        .values({
          id: insertedHandoffRows.length ? newId() : memoryOriginId,
          memoryOriginId,
          requirementId: reqRow.id,
          teamId: reqRow.teamId,
          fromStageId: fromStage.id,
          toStageId: slotTarget?.id ?? null,
          toStageIds: slotTarget ? [slotTarget.id] : targets.map((s) => s.id),
          replyToHandoffIds: replies.filter((r) =>
            r.fromStageId === slotTarget?.id ||
            (insertedHandoffRows.length === 0 && !targets.some((s) => s.id === r.fromStageId)),
          ).map((r) => r.id),
          version: slotVersion,
          handoffKind: kind,
          syncOnly: isCollaborationDispatch,
          markdownContent,
          gitRefs: continuation ? [] : body.gitRefs,
          generatedByAgentKind: continuation ? null : body.generatedByAgentKind ?? null,
          confirmedByUserId: actor.userId,
          syncMemoryId: null,
          createdAt: now,
        })
        .returning();
      insertedHandoffRows.push({ row: inserted, target: slotTarget });
    }

    const handoffRow = insertedHandoffRows[0].row;
    const version = handoffRow.version;
    const handoffIdByTargetStageId = new Map<string, string>();
    for (const entry of insertedHandoffRows) {
      if (entry.target) {
        handoffIdByTargetStageId.set(entry.target.id, entry.row.id);
      }
    }

    await setStageStatus(tx, fromStage, transition, now, actor.userId);
    if (continuation) {
      assertStageReady(stages, continuation, locale);
      await setStageStatus(tx, continuation, assertTransition('start', continuation, locale), now, actor.userId);
    }
    const { groupSessionId } = await ensureRequirementGroupSessionTx(tx, fx, {
      reqRow,
      stages,
      locale,
    });

    if (!isCollaborationDispatch) {
      await finishIncomingTx(tx, fx, {
        reqRow, groupSessionId, stage: fromStage, stages, handoffs, replies, actor, now,
      });
    }

    const summary = summarize(markdownContent);
    const notifKind: RequirementNotificationKind =
      kind === 'task_dispatch'
        ? 'task_dispatched'
        : kind === 'rework'
          ? 'stage_rework'
          : kind === 'contract_change'
            ? 'contract_change'
            : 'handoff_received';

    // Ordinary deliveries are a record for the sender, not a request to accept their own work.
    const notifTargets: Array<{
      target: RequirementStageRow;
      recipientUserId: string;
      notifId: string;
      handoffId: string;
    }> = [];
    const seenTargetUserPair = new Set<string>();
    for (const target of targets) {
      if (target.id === fromStage.id) continue;
      const reviews = replies.filter(r => r.handoffKind === 'rework' && r.fromStageId === target.id);
      const stageAssigneeIds = new Set(isCollaborationDispatch
        ? dispatchRecipients(target, actor, body.expectedRequirementUpdatedAt)
        : getStageAssigneeIds(target).filter(id => reviews.length || id !== actor.userId));
      for (const r of reviews) stageAssigneeIds.add(r.confirmedByUserId);
      const targetHandoffId =
        handoffIdByTargetStageId.get(target.id) ?? handoffRow.id;
      for (const recipientUserId of stageAssigneeIds) {
        const pairKey = `${target.id}::${recipientUserId}`;
        if (seenTargetUserPair.has(pairKey)) continue;
        seenTargetUserPair.add(pairKey);
        notifTargets.push({
          target,
          recipientUserId,
          notifId: newId(),
          handoffId: targetHandoffId,
        });
      }
    }

    const cardKind: WorkflowCardKind =
      kind === 'stage_complete' ? 'handoff' : kind;
    const cardTargetUserIds = Array.from(
      new Set(notifTargets.map((t) => t.recipientUserId)),
    );
    const initialRecipientStatuses: Record<string, WorkflowCardStatus> =
      Object.fromEntries(
        cardTargetUserIds.map((uid) => [uid, 'pending' as WorkflowCardStatus]),
      );
    const targetStageNamesLabel = targets.map((s) => s.name).join(', ');
    const baseCardTitle = isCollaborationDispatch
      ? formatDispatchNotificationTitle(locale, kind as StageDispatchKind, {
          code: reqRow.code,
          fromStageName: fromStage.name,
          toStageName: toStage?.name ?? targetStageNamesLabel,
          version,
        })
      : targets.length > 0
        ? tLocale(
            locale,
            `[${reqRow.code}] Handoff from "${fromStage.name}" → "${toStage?.name ?? targetStageNamesLabel}" (v${version})`,
            `[${reqRow.code}] 「${fromStage.name}」完成交接 → 「${toStage?.name ?? targetStageNamesLabel}」(v${version})`,
          )
        : tLocale(
            locale,
            `[${reqRow.code}] Stage "${fromStage.name}" completed (v${version})`,
            `[${reqRow.code}] 阶段「${fromStage.name}」已完成交付 (v${version})`,
          );
    const cardTitle = `${baseCardTitle}${ownership.behalfSuffix}`;

    const selfDelivery = !isCollaborationDispatch && targets.length > 0 && !cardTargetUserIds.length &&
      targets.every(target => isStageAssignedToUser(target, actor.userId));
    const postedCard = selfDelivery ? await postRequirementTransitionTx(tx, fx, {
      reqRow, stages, actorUserId: actor.userId, actorDisplayName: actor.displayName,
      content: continuation ? markdownContent : cardTitle,
      transitionPayload: {
        transitionKind: 'stage_completed',
        requirementId: reqRow.id,
        requirementCode: reqRow.code,
        requirementTitle: reqRow.title,
        stageId: fromStage.id,
        stageName: fromStage.name,
        handoffId: handoffRow.id,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        summary: continuation ? markdownContent : cardTitle,
      },
      locale,
    }) : await postRequirementWorkflowCardTx(tx, fx, {
      reqRow,
      stages,
      actorUserId: actor.userId,
      actorDisplayName: actor.displayName,
      mentionedUserIds: cardTargetUserIds,
      content: `${cardTitle}\n\n${summary}`,
      compactSummary: `${cardTitle}: ${summary}`,
      cardPayload: {
        cardKind,
        status: isCollaborationDispatch
          ? 'pending'
          : targets.length > 0
            ? 'pending'
            : 'resolved',
        requirementId: reqRow.id,
        requirementCode: reqRow.code,
        requirementTitle: reqRow.title,
        handoffId: handoffRow.id,
        handoffIdsByStage: Object.fromEntries(targets.map((target) =>
          [target.id, handoffIdByTargetStageId.get(target.id) ?? handoffRow.id])),
        stageRecipientStatuses: Object.fromEntries(targets.map((target) => [
          target.id,
          Object.fromEntries(notifTargets.filter((n) => n.target.id === target.id)
            .map((n) => [n.recipientUserId, 'pending' as const])),
        ])),
        notificationIds: notifTargets.map((t) => t.notifId),
        fromStageId: fromStage.id,
        fromStageName: fromStage.name,
        toStageId: toStage?.id ?? null,
        toStageName:
          toStage?.name ??
          (targets.length > 0 ? targetStageNamesLabel : null),
        toStageIds: targets.map((s) => s.id),
        toStageNames: targets.map((s) => s.name),
        targetUserIds: cardTargetUserIds,
        targetDisplayNames: [],
        recipientStatuses: initialRecipientStatuses,
        resolvedCount: 0,
        totalRecipients: cardTargetUserIds.length,
        version,
        title: cardTitle,
        markdownSummary: summary,
        markdownContent: body.markdownContent,
        gitRefs: body.gitRefs,
      },
      locale,
    });

    for (const { target, recipientUserId, notifId, handoffId } of notifTargets) {
      const isSelfHandoff = recipientUserId === actor.userId;
      const needsReview = replies.some((h) => h.handoffKind === 'rework' && h.fromStageId === target.id);
      const waiting = getUnfinishedDependencies(stages, target.id);
      await fx.notify({
        id: notifId,
        teamId: reqRow.teamId,
        recipientUserId,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        requirementId: reqRow.id,
        requirementCode: reqRow.code,
        requirementTitle: reqRow.title,
        stageId: target.id,
        stageName: target.name,
        handoffId,
        kind: notifKind,
        actionStatus: isCollaborationDispatch ? 'pending' : 'none',
        title: isCollaborationDispatch
          ? formatDispatchNotificationTitle(locale, kind as StageDispatchKind, {
              code: reqRow.code,
              fromStageName: fromStage.name,
              toStageName: target.name,
              version,
            })
          : needsReview ? tLocale(locale,
              `[${reqRow.code}] Review the fix from "${fromStage.name}"`,
              `[${reqRow.code}] 「${fromStage.name}」已提交修复，请复验`)
          : waiting.length ? tLocale(locale,
              `[${reqRow.code}] "${target.name}" is waiting for ${waiting.map((s) => s.name).join(', ')}`,
              `[${reqRow.code}] 「${target.name}」已收到交付，仍需等待${waiting.map((s) => s.name).join('、')}`)
          : tLocale(
              locale,
              `[${reqRow.code}] Handoff ready for "${target.name}" from "${fromStage.name}"`,
              `[${reqRow.code}] 「${fromStage.name}」已交接至「${target.name}」，请接棒`,
            ),
        body: summary,
        payload: {
          fromStageId: fromStage.id,
          fromStageName: fromStage.name,
          toStageId: target.id,
          toStageName: target.name,
          version,
          syncOnly: isCollaborationDispatch,
          handoffKind: kind,
          ...(isSelfHandoff ? { selfHandoff: true } : {}),
          groupSessionId: postedCard.groupSessionId,
          groupMessageId: postedCard.message.id,
          groupMessageSeq: postedCard.latestMessageSeq,
          ...(isCollaborationDispatch
            ? { markdownContent: body.markdownContent, gitRefs: body.gitRefs }
            : {}),
        },
      });
    }

    const boardStatus = await recomputeRequirementBoardStatus(tx, reqRow, now);
    if (!isCollaborationDispatch && boardStatus !== previousBoardStatus && boardStatus === 'done') {
      const doneText = tLocale(
        locale,
        `All stages completed — requirement ${reqRow.code} is now done`,
        `全部阶段已完成，需求 ${reqRow.code} 状态已流转为已完成`,
      );
      await postRequirementTransitionTx(tx, fx, {
        reqRow,
        stages,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        content: doneText,
        transitionPayload: {
          transitionKind: 'stage_completed',
          requirementId: reqRow.id,
          requirementCode: reqRow.code,
          requirementTitle: reqRow.title,
          stageId: fromStage.id,
          stageName: fromStage.name,
          handoffId: handoffRow.id,
          previousBoardStatus,
          nextBoardStatus: boardStatus,
          actorUserId: actor.userId,
          actorDisplayName: actor.displayName,
          ...(ownership.actedOnBehalfOf.length > 0
            ? { actedOnBehalfOf: ownership.actedOnBehalfOf }
            : {}),
          summary: doneText,
        },
        locale,
      });
    }

    const wsAction: WsRequirementUpdateAction =
      kind === 'task_dispatch'
        ? 'task_dispatched'
        : kind === 'rework'
          ? 'stage_rework'
          : kind === 'contract_change'
            ? 'contract_change_pushed'
            : 'handoff_submitted';

    await writeAuditLog(tx, {
      teamId: reqRow.teamId,
      actorUserId: actor.userId,
      action: `requirement.${wsAction}`,
      resourceType: 'requirement',
      resourceId: reqRow.id,
      metadata: {
        code: reqRow.code,
        fromStageId: fromStage.id,
        toStageId: toStage?.id ?? null,
        targetStageIds: targets.map((s) => s.id),
        ...(continuation ? { continueToStageId: continuation.id } : {}),
        handoffIds: insertedHandoffRows.map((e) => e.row.id),
        replyToHandoffIds: [...replyIds],
        version,
        handoffKind: kind,
        syncOnly: isCollaborationDispatch,
        ...(ownership.actedOnBehalfOf.length > 0
          ? { actedOnBehalfOf: ownership.actedOnBehalfOf }
          : {}),
      },
    });

    fx.publish({
      teamId: reqRow.teamId,
      requirementId: reqRow.id,
      requirementCode: reqRow.code,
      sprintId: reqRow.sprintId,
      boardStatus,
      action: wsAction,
      ...(!continuation && (kind === 'stage_complete' || kind === 'contract_change')
        ? { document: { handoffId: handoffRow.id, authorId: actor.userId } } : {}),
      updatedAt: now,
    });

    return { reqRow, fromStage, toStage, targets, handoffRow, insertedHandoffRows };
  });

  const requirement = (await loadRequirementById(ctx.db, params.requirementId))!;
  const handoffs = result.insertedHandoffRows.map(({ row, target }) =>
    serializeStageHandoff(
      row,
      {
        fromStageName: result.fromStage.name,
        toStageName: target?.name ?? null,
        confirmedByDisplayName: actor.displayName,
        dispatchStatus: isCollaborationDispatch ? 'pending' : null,
      },
    ),
  );
  const handoff = handoffs[0];
  return { requirement, handoff, handoffs, notifications, syncMemoryId: null };
}

function formatDispatchNotificationTitle(
  locale: Locale,
  kind: StageDispatchKind,
  info: {
    code: string;
    fromStageName: string;
    toStageName: string;
    version: number;
  },
): string {
  switch (kind) {
    case 'task_dispatch':
      return tLocale(
        locale,
        `[${info.code}] Task from "${info.fromStageName}" for "${info.toStageName}" (v${info.version})`,
        `[${info.code}] 来自「${info.fromStageName}」的协作任务 →「${info.toStageName}」(v${info.version})`,
      );
    case 'rework':
      return tLocale(
        locale,
        `[${info.code}] Rework requested by "${info.fromStageName}" on "${info.toStageName}" (v${info.version})`,
        `[${info.code}] 「${info.fromStageName}」打回「${info.toStageName}」返工 (v${info.version})`,
      );
    case 'contract_change':
      return tLocale(
        locale,
        `[${info.code}] Contract change v${info.version} from "${info.fromStageName}"`,
        `[${info.code}] 来自「${info.fromStageName}」的契约变更提醒 (v${info.version})`,
      );
  }
}

// ------------------------------------------------------------
// Batch per-stage task dispatch / rework / contract change
// (e.g. QA dispatches separate bug tasks to Backend & Frontend in one go)
// ------------------------------------------------------------

async function createDispatchesTx(
  tx: DbTransaction, fx: WorkflowEffects,
  params: {
    reqRow: RequirementRow;
    stages: RequirementStageRow[];
    fromStage: RequirementStageRow;
    actor: WorkflowActor;
    body: Pick<DispatchStageTasksRequest, 'kind' | 'gitRefs' | 'generatedByAgentKind' | 'expectedRequirementUpdatedAt'>;
    validatedItems: { target: RequirementStageRow; markdownContent: string }[];
    now: Date;
    behalfSuffix: string;
  },
) {
  const { reqRow, stages, fromStage, actor, body, validatedItems, now, behalfSuffix } = params;
  const { locale } = actor;
  const kind = body.kind;
  const notifKind: RequirementNotificationKind =
    kind === 'rework'
      ? 'stage_rework'
      : kind === 'task_dispatch'
        ? 'task_dispatched'
        : 'contract_change';

  const insertedEntries: Array<{
    handoffRow: typeof stageHandoffs.$inferSelect;
    target: RequirementStageRow;
  }> = [];

  // A shared contract sent to multiple stages is one source of evidence.
  const contractOrigins = new Map<string, string>();
  for (const { target, markdownContent } of validatedItems) {
    const [versionRow] = await tx
      .select({
        maxVer: sql<number>`coalesce(max(${stageHandoffs.version}), 0)::int`,
      })
      .from(stageHandoffs)
      .where(
        and(
          eq(stageHandoffs.requirementId, reqRow.id),
          eq(stageHandoffs.fromStageId, fromStage.id),
          eq(stageHandoffs.toStageId, target.id),
        ),
      );
    const version = Number(versionRow?.maxVer ?? 0) + 1;

    const id = newId();
    if (kind === 'contract_change' && !contractOrigins.has(markdownContent)) contractOrigins.set(markdownContent, id);
    const [handoffRow] = await tx
      .insert(stageHandoffs)
      .values({
        id,
        memoryOriginId: contractOrigins.get(markdownContent),
        requirementId: reqRow.id,
        teamId: reqRow.teamId,
        fromStageId: fromStage.id,
        toStageId: target.id,
        toStageIds: [target.id],
        version,
        handoffKind: kind,
        syncOnly: true,
        markdownContent,
        gitRefs: body.gitRefs,
        generatedByAgentKind: body.generatedByAgentKind ?? null,
        confirmedByUserId: actor.userId,
        syncMemoryId: null,
        createdAt: now,
      })
      .returning();

    insertedEntries.push({ handoffRow, target });

    const targetUserIds = dispatchRecipients(target, actor, body.expectedRequirementUpdatedAt);
    const targetNotifs = targetUserIds.map((recipientUserId) => ({
      recipientUserId,
      notifId: newId(),
    }));
    const baseCardTitle = formatDispatchNotificationTitle(locale, kind, {
      code: reqRow.code,
      fromStageName: fromStage.name,
      toStageName: target.name,
      version,
    });
    const cardTitle = `${baseCardTitle}${behalfSuffix}`;
    const summaryText = summarize(markdownContent);
    const initialRecipientStatuses: Record<string, WorkflowCardStatus> =
      Object.fromEntries(
        targetUserIds.map((uid) => [uid, 'pending' as WorkflowCardStatus]),
      );

    const postedCard = await postRequirementWorkflowCardTx(tx, fx, {
      reqRow,
      stages,
      actorUserId: actor.userId,
      actorDisplayName: actor.displayName,
      mentionedUserIds: targetUserIds,
      content: `${cardTitle}\n\n${summaryText}`,
      compactSummary: `${cardTitle}: ${summaryText}`,
      cardPayload: {
        cardKind: kind,
        status: 'pending',
        requirementId: reqRow.id,
        requirementCode: reqRow.code,
        requirementTitle: reqRow.title,
        handoffId: handoffRow.id,
        notificationIds: targetNotifs.map((n) => n.notifId),
        fromStageId: fromStage.id,
        fromStageName: fromStage.name,
        toStageId: target.id,
        toStageName: target.name,
        toStageIds: [target.id],
        toStageNames: [target.name],
        targetUserIds,
        targetDisplayNames: [],
        recipientStatuses: initialRecipientStatuses,
        resolvedCount: 0,
        totalRecipients: targetUserIds.length,
        version,
        title: cardTitle,
        markdownSummary: summaryText,
        markdownContent,
        gitRefs: body.gitRefs,
      },
      locale,
    });

    for (const { recipientUserId, notifId } of targetNotifs) {
      const isSelfHandoff = recipientUserId === actor.userId;
      await fx.notify({
        id: notifId,
        teamId: reqRow.teamId,
        recipientUserId,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        requirementId: reqRow.id,
        requirementCode: reqRow.code,
        requirementTitle: reqRow.title,
        stageId: target.id,
        stageName: target.name,
        handoffId: handoffRow.id,
        kind: notifKind,
        actionStatus: 'pending',
        title: cardTitle,
        body: summaryText,
        payload: {
          fromStageId: fromStage.id,
          fromStageName: fromStage.name,
          toStageId: target.id,
          toStageName: target.name,
          version,
          syncOnly: true,
          handoffKind: kind,
          ...(isSelfHandoff ? { selfHandoff: true } : {}),
          markdownContent,
          gitRefs: body.gitRefs,
          groupSessionId: postedCard.groupSessionId,
          groupMessageId: postedCard.message.id,
          groupMessageSeq: postedCard.latestMessageSeq,
        },
      });
    }
  }

  return insertedEntries;
}

export async function reviewRework(
  ctx: ServerContext,
  params: { requirementId: string; handoffId: string; actor: WorkflowActor; body: ReviewReworkRequest },
) {
  const { actor, body } = params;
  const { locale } = actor;
  const { notifications } = await runWorkflow(ctx, async (tx, fx) => {
    const reqRow = await lockRequirement(tx, params.requirementId, locale);
    const stages = await loadStageRows(tx, reqRow.id);
    const handoffs = await loadFlowHandoffs(tx, reqRow.id, stages);
    const request = handoffs.find((h) => h.id === params.handoffId);
    if (!request?.toStageId || request.dispatchStatus !== 'awaiting_review' ||
        !request.reviewHandoffId || reqRow.canceledAt || reqRow.archivedAt) {
      throw new AppError(409, 'rework_not_reviewable', tLocale(locale,
        'This request is no longer awaiting review', '这条返工事项已不在待复验状态'));
    }
    const reviewer = findStageOrThrow(stages, request.fromStageId, locale);
    const target = findStageOrThrow(stages, request.toStageId, locale);
    if (request.confirmedByUserId !== actor.userId && !isStageAssignedToUser(reviewer, actor.userId)) {
      throw new AppError(403, 'rework_reviewer_required', tLocale(locale,
        'Only the requester or their stage assignees can review this fix',
        '只有返工发起人或发起阶段负责人可以复验'));
    }
    const now = new Date();
    const accepted = body.decision === 'accept';
    const title = accepted
      ? tLocale(locale, `Fix accepted · ${target.name}`, `复验通过 · ${target.name}`)
      : tLocale(locale, `Returned for changes · ${target.name}`, `退回修改 · ${target.name}`);
    const summary = `${actor.displayName} · ${title} · v${request.version}
${summarize(request.markdownContent)}`;
    await tx.update(stageHandoffs).set({ reviewDecision: body.decision })
      .where(eq(stageHandoffs.id, request.id));
    let nextRequestId: string | undefined;
    if (!accepted) {
      const [delivery] = await tx.select().from(stageHandoffs).where(eq(stageHandoffs.id, request.reviewHandoffId));
      if (delivery) {
        await retireMemorySources(tx, 'handoff', [delivery.memoryOriginId ?? delivery.id], actor.userId, '返工复验已退回');
      }
      if (target.status === 'skipped') throw new AppError(409, 'stage_skipped',
        tLocale(locale, 'Restore the skipped stage first', '请先恢复已跳过的阶段'));
      const [next] = await createDispatchesTx(tx, fx, {
        reqRow, stages, fromStage: reviewer, actor, now, behalfSuffix: '',
        body: { kind: 'rework', gitRefs: [] },
        validatedItems: [{ target, markdownContent: `${body.note}

${summarize(request.markdownContent)}` }],
      });
      nextRequestId = next.handoffRow.id;
    }
    const boardStatus = await recomputeRequirementBoardStatus(tx, reqRow, now);
    const posted = await postRequirementTransitionTx(tx, fx, {
      reqRow, stages, actorUserId: actor.userId, actorDisplayName: actor.displayName, locale,
      content: body.note ? `${summary}

${body.note}` : summary,
      transitionPayload: {
        transitionKind: 'card_resolved', command: accepted ? 'accept_rework' : 'return_rework',
        requirementId: reqRow.id, requirementCode: reqRow.code, requirementTitle: reqRow.title,
        stageId: reviewer.id, stageName: reviewer.name, handoffId: request.id,
        previousBoardStatus: reqRow.boardStatus, nextBoardStatus: boardStatus,
        actorUserId: actor.userId, actorDisplayName: actor.displayName, summary, reason: body.note,
      },
    });
    // Multiple fixes may share one delivery. Only the final review completes its card.
    const outstanding = handoffs.some((h) => h.id !== request.id &&
      h.reviewHandoffId === request.reviewHandoffId && h.dispatchStatus === 'awaiting_review');
    if (!outstanding) {
      await resolveStageIncomingCardsTx(tx, fx, {
        reqRow, groupSessionId: posted.groupSessionId, stage: reviewer, allStages: stages,
        handoffIds: [request.reviewHandoffId], outcome: 'resolved',
        resolvedByUserId: actor.userId, resolvedByDisplayName: actor.displayName, now,
      });
      await tx.update(requirementNotifications).set({ readAt: now }).where(and(
        eq(requirementNotifications.handoffId, request.reviewHandoffId),
        eq(requirementNotifications.stageId, reviewer.id),
        eq(requirementNotifications.recipientUserId, actor.userId),
        sql`${requirementNotifications.readAt} IS NULL`,
      ));
    }
    if (accepted) {
      for (const recipientUserId of getStageAssigneeIds(target)) {
        if (recipientUserId === actor.userId) continue;
        await fx.notify({
          teamId: reqRow.teamId, recipientUserId,
          actorUserId: actor.userId, actorDisplayName: actor.displayName,
          requirementId: reqRow.id, requirementCode: reqRow.code, requirementTitle: reqRow.title,
          stageId: target.id, stageName: target.name, handoffId: request.id,
          kind: 'requirement_updated', title, body: body.note || summary,
          payload: { groupSessionId: posted.groupSessionId, groupMessageId: posted.message.id },
        });
      }
    }
    await writeAuditLog(tx, {
      teamId: reqRow.teamId, actorUserId: actor.userId, action: 'requirement.rework_reviewed',
      resourceType: 'requirement', resourceId: reqRow.id,
      metadata: { handoffId: request.id, reviewHandoffId: request.reviewHandoffId,
        decision: body.decision, nextRequestId },
    });
    fx.publish({
      teamId: reqRow.teamId, requirementId: reqRow.id, requirementCode: reqRow.code,
      sprintId: reqRow.sprintId, boardStatus, action: accepted ? 'card_resolved' : 'stage_rework',
      updatedAt: now,
    });
  });
  const requirement = (await loadRequirementById(ctx.db, params.requirementId))!;
  return { requirement, notifications };
}

export async function dispatchStageTasks(
  ctx: ServerContext,
  params: {
    requirementId: string;
    stageId: string;
    body: DispatchStageTasksRequest;
    actor: WorkflowActor;
  },
): Promise<{
  requirement: Requirement;
  handoffs: StageHandoff[];
  notifications: RequirementNotification[];
  syncMemoryIds: string[];
}> {
  const { actor, body } = params;
  const { locale } = actor;
  const kind = body.kind;

  const { result, notifications } = await runWorkflow(ctx, async (tx, fx) => {
    const reqRow = await lockRequirement(tx, params.requirementId, locale);
    const now = deliveryTimestamp(reqRow, body.expectedRequirementUpdatedAt, locale);
    const stages = await loadStageRows(tx, reqRow.id);
    const stageById = new Map(stages.map((s) => [s.id, s]));
    const fromStage = findStageOrThrow(stages, params.stageId, locale, [
      'Source stage not found',
      '源阶段不存在',
    ]);
    const ownership = await assertOrAnnotateStageOwnershipTx(tx, {
      reqRow,
      stage: fromStage,
      actor,
    });
    const transition = assertTransition('push_change', fromStage, locale);
    if (transition.changed) assertStageReady(stages, fromStage, locale);

    // Validate all targets up front
    const validatedItems: Array<{
      target: RequirementStageRow;
      markdownContent: string;
    }> = [];
    for (const item of body.items) {
      const target = stageById.get(item.toStageId);
      if (!target) {
        throw new AppError(
          404,
          'target_stage_not_found',
          tLocale(locale, 'Target stage not found', '目标阶段不存在'),
        );
      }
      if (target.id === fromStage.id) {
        throw new AppError(
          400,
          'cannot_dispatch_to_self',
          tLocale(
            locale,
            'Cannot dispatch a task to the same stage',
            '不能向当前阶段自己分发任务',
          ),
        );
      }
      if (target.status === 'skipped') {
        throw new AppError(
          409,
          'stage_cannot_receive_dispatch',
          tLocale(
            locale,
            `Skipped stage "${target.name}" cannot receive dispatched tasks`,
            `已跳过的阶段「${target.name}」不能接收分发任务`,
          ),
        );
      }
      validatedItems.push({
        target,
        markdownContent: item.markdownContent.trim(),
      });
    }

    await setStageStatus(tx, fromStage, transition, now, actor.userId);

    const insertedEntries = await createDispatchesTx(tx, fx, {
      reqRow, stages, fromStage, actor, body, validatedItems, now, behalfSuffix: ownership.behalfSuffix,
    });

    const boardStatus = await recomputeRequirementBoardStatus(tx, reqRow, now);
    const wsAction: WsRequirementUpdateAction =
      kind === 'rework'
        ? 'stage_rework'
        : kind === 'task_dispatch'
          ? 'task_dispatched'
          : 'contract_change_pushed';

    await writeAuditLog(tx, {
      teamId: reqRow.teamId,
      actorUserId: actor.userId,
      action: `requirement.${wsAction}`,
      resourceType: 'requirement',
      resourceId: reqRow.id,
      metadata: {
        code: reqRow.code,
        fromStageId: fromStage.id,
        targetStageIds: validatedItems.map((v) => v.target.id),
        handoffKind: kind,
        count: insertedEntries.length,
        ...(ownership.actedOnBehalfOf.length > 0
          ? { actedOnBehalfOf: ownership.actedOnBehalfOf }
          : {}),
      },
    });

    fx.publish({
      teamId: reqRow.teamId,
      requirementId: reqRow.id,
      requirementCode: reqRow.code,
      sprintId: reqRow.sprintId,
      boardStatus,
      action: wsAction,
      updatedAt: now,
    });

    return { reqRow, fromStage, insertedEntries };
  });

  const handoffs: StageHandoff[] = result.insertedEntries.map(
    ({ handoffRow, target }) =>
      serializeStageHandoff(
        handoffRow,
        {
          fromStageName: result.fromStage.name,
          toStageName: target.name,
          confirmedByDisplayName: actor.displayName,
          dispatchStatus: 'pending',
        },
      ),
  );

  const requirement = (await loadRequirementById(ctx.db, params.requirementId))!;
  return { requirement, handoffs, notifications, syncMemoryIds: [] };
}

// ------------------------------------------------------------
// Resolve a pending contract change (apply / ignore)
// ------------------------------------------------------------

export async function resolveChangeNotification(
  ctx: ServerContext,
  params: {
    notificationId: string;
    action: 'apply' | 'ignore';
    sessionId?: string | null;
    actor: WorkflowActor;
  },
): Promise<{
  notification: RequirementNotification;
  requirement: Requirement | null;
  stage: RequirementStage | null;
  handoff: StageHandoff | null;
  unreadCount: number;
}> {
  const { actor, action } = params;
  const { locale } = actor;

  const { result } = await runWorkflow(ctx, async (tx, fx) => {
    // Use the same lock order as card and stage commands.
    const [owner] = await tx
      .select({ requirementId: requirementNotifications.requirementId })
      .from(requirementNotifications)
      .where(and(
        eq(requirementNotifications.id, params.notificationId),
        eq(requirementNotifications.recipientUserId, actor.userId),
      ));
    const reqRow = owner?.requirementId
      ? await lockRequirement(tx, owner.requirementId, locale)
      : null;
    const [existing] = await tx
      .select()
      .from(requirementNotifications)
      .where(
        and(
          eq(requirementNotifications.id, params.notificationId),
          eq(requirementNotifications.recipientUserId, actor.userId),
        ),
      )
      .limit(1)
      .for('update');
    if (!existing) {
      throw new AppError(
        404,
        'notification_not_found',
        tLocale(locale, 'Notification not found', '通知不存在'),
      );
    }

    const now = new Date();
    const nextNotifStatus = action === 'apply' ? 'applied' : 'ignored';
    if (existing.payload?.cardResolved || existing.actionStatus === 'ignored') {
      if (existing.actionStatus === nextNotifStatus) {
        return { notifRow: existing, targetStageId: existing.stageId };
      }
      throw new AppError(409, 'card_already_closed',
        tLocale(locale, 'This item is already closed', '该事项已关闭'));
    }
    const notifChanged =
      existing.actionStatus !== nextNotifStatus ||
      (Boolean(params.sessionId) &&
        existing.payload?.appliedSessionId !== params.sessionId);

    const [notifRow] = await tx
      .update(requirementNotifications)
      .set({
        actionStatus: nextNotifStatus,
        actedAt: now,
        readAt: existing.readAt ?? now,
        payload: params.sessionId
          ? { ...(existing.payload ?? {}), appliedSessionId: params.sessionId }
          : (existing.payload ?? {}),
      })
      .where(eq(requirementNotifications.id, existing.id))
      .returning();

    const payloadToStageId =
      typeof existing.payload?.toStageId === 'string'
        ? existing.payload.toStageId
        : null;
    const payloadGroupMessageId =
      typeof existing.payload?.groupMessageId === 'string'
        ? existing.payload.groupMessageId
        : null;
    let targetStageId = existing.stageId ?? payloadToStageId;

    if (reqRow) {
      const stages = await loadStageRows(tx, reqRow.id);
      const target = targetStageId
        ? stages.find((s) => s.id === targetStageId)
        : undefined;
      targetStageId = target?.id ?? targetStageId;
      const previousBoardStatus = reqRow.boardStatus;
      const previousStageStatus = target?.status ?? null;

      if (action === 'apply' && target) {
        await assertOrAnnotateStageOwnershipTx(tx, { reqRow, stage: target, actor });
        const transition = assertTransition('apply_change', target, locale);
        if (transition.changed) assertStageReady(stages, target, locale);
        await setStageStatus(tx, target, transition, now, actor.userId);
      }
      const stageChanged = (target?.status ?? null) !== previousStageStatus;
      const boardStatus = await recomputeRequirementBoardStatus(
        tx, reqRow, now, stageChanged || notifChanged,
      );

      const { groupSessionId } = await ensureRequirementGroupSessionTx(tx, fx, {
        reqRow,
        stages,
        locale,
      });

      // Load linked workflow card so multi-target cards derive aggregate status cleanly
      let matchedCardRow: typeof messages.$inferSelect | undefined;
      if (payloadGroupMessageId) {
        [matchedCardRow] = await tx
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.id, payloadGroupMessageId),
              eq(messages.sessionId, groupSessionId),
              eq(messages.messageKind, 'workflow_card'),
            ),
          )
          .limit(1);
      } else if (existing.handoffId) {
        [matchedCardRow] = await tx
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.sessionId, groupSessionId),
              eq(messages.messageKind, 'workflow_card'),
              sql`${messages.cardPayload}->>'handoffId' = ${existing.handoffId}`,
            ),
          )
          .limit(1);
      }

      const cardUpdate = matchedCardRow?.cardPayload
        ? computePerRecipientCardUpdate(
            matchedCardRow.cardPayload,
            stages,
            targetStageId,
            actor.userId,
            action,
          )
        : null;
      const nextCardStatus =
        cardUpdate?.nextStatus ?? (action === 'apply' ? 'in_progress' : 'ignored');
      const updatedCards = matchedCardRow && cardUpdate
        ? await updateWorkflowCardsStatusTx(tx, fx, {
            reqRow,
            groupSessionId,
            match: { messageId: matchedCardRow.id },
            nextStatus: cardUpdate.nextStatus,
            recipientStatuses: cardUpdate.recipientStatuses,
            stageRecipientStatuses: cardUpdate.stageRecipientStatuses,
            resolvedCount: cardUpdate.resolvedCount,
            totalRecipients: cardUpdate.totalRecipients,
            resolvedByUserId: actor.userId,
            resolvedByDisplayName: actor.displayName,
            appliedSessionId: params.sessionId ?? null,
            now,
          })
        : [];

      const shouldEmit = notifChanged || stageChanged || updatedCards.length > 0;
      if (shouldEmit) {
        const progressSuffix =
          cardUpdate && cardUpdate.totalRecipients > 1
            ? ` (${cardUpdate.resolvedCount}/${cardUpdate.totalRecipients})`
            : '';
        const transitionText =
          action === 'apply'
            ? tLocale(
                locale,
                `${actor.displayName} accepted and started handling the workflow card${target ? ` for "${target.name}"` : ''}${progressSuffix}`,
                `${actor.displayName} 已接手处理协作卡片${target ? `（阶段「${target.name}」）` : ''}${progressSuffix}`,
              )
            : tLocale(
                locale,
                `${actor.displayName} ignored the workflow card${target ? ` for "${target.name}"` : ''}${progressSuffix}`,
                `${actor.displayName} 已忽略协作卡片${target ? `（阶段「${target.name}」）` : ''}${progressSuffix}`,
              );

        await postRequirementTransitionTx(tx, fx, {
          reqRow,
          stages,
          actorUserId: actor.userId,
          actorDisplayName: actor.displayName,
          content: transitionText,
          transitionPayload: {
            transitionKind: 'card_resolved',
            requirementId: reqRow.id,
            requirementCode: reqRow.code,
            requirementTitle: reqRow.title,
            stageId: target?.id ?? targetStageId ?? null,
            stageName: target?.name ?? null,
            command: action,
            previousStageStatus,
            nextStageStatus: target?.status ?? null,
            previousBoardStatus,
            nextBoardStatus: boardStatus,
            handoffId: existing.handoffId ?? null,
            cardMessageId: updatedCards[0]?.id ?? matchedCardRow?.id ?? payloadGroupMessageId ?? null,
            cardAction: action,
            actorUserId: actor.userId,
            actorDisplayName: actor.displayName,
            ...(cardUpdate && cardUpdate.totalRecipients > 0
              ? {
                  resolvedCount: cardUpdate.resolvedCount,
                  totalRecipients: cardUpdate.totalRecipients,
                }
              : {}),
            summary: transitionText,
          },
          locale,
        });

        await writeAuditLog(tx, {
          teamId: reqRow.teamId,
          actorUserId: actor.userId,
          action:
            action === 'apply'
              ? 'notification.contract_change_applied'
              : 'notification.contract_change_ignored',
          resourceType: 'requirement',
          resourceId: reqRow.id,
          metadata: {
            notificationId: existing.id,
            handoffId: existing.handoffId,
            stageId: targetStageId,
            sessionId: params.sessionId ?? null,
            boardStatus,
            action,
            nextCardStatus,
          },
        });

        fx.publish({
          teamId: reqRow.teamId,
          requirementId: reqRow.id,
          requirementCode: reqRow.code,
          sprintId: reqRow.sprintId,
          boardStatus,
          action:
            action === 'apply' ? 'contract_change_applied' : 'card_resolved',
          updatedAt: now,
        });
      }
    }

    return { notifRow, targetStageId };
  });

  const { notifRow, targetStageId } = result;
  let requirement: Requirement | null = null;
  let stage: RequirementStage | null = null;
  if (notifRow.requirementId) {
    requirement = await loadRequirementById(ctx.db, notifRow.requirementId);
    if (requirement) {
      stage = targetStageId
        ? (requirement.stages.find((s) => s.id === targetStageId) ?? null)
        : null;
    }
  }

  let handoff: StageHandoff | null = null;
  if (notifRow.handoffId) {
    const [handoffRow] = await ctx.db
      .select()
      .from(stageHandoffs)
      .where(eq(stageHandoffs.id, notifRow.handoffId))
      .limit(1);
    if (handoffRow) {
      const [confirmer] = await ctx.db
        .select({ displayName: users.displayName })
        .from(users)
        .where(eq(users.id, handoffRow.confirmedByUserId))
        .limit(1);
      const stageNames = new Map(
        (requirement?.stages ?? []).map((s) => [s.id, s.name]),
      );
      handoff = serializeStageHandoff(handoffRow, {
        fromStageName: stageNames.get(handoffRow.fromStageId) ?? null,
        toStageName: handoffRow.toStageId
          ? (stageNames.get(handoffRow.toStageId) ?? null)
          : null,
        confirmedByDisplayName: confirmer?.displayName ?? null,
      });
    }
  }

  const [[notification], unreadCount] = await Promise.all([
    hydrateNotificationRows(ctx.db, [notifRow]),
    getUnreadNotificationCount(ctx.db, actor.userId, notifRow.teamId),
  ]);

  return { notification, requirement, stage, handoff, unreadCount };
}

// ------------------------------------------------------------
// Resolve a workflow card directly from the Requirement Group Chat
// (unified closed-loop with requirement_notifications + stage state)
// ------------------------------------------------------------

export async function resolveGroupCardAction(
  ctx: ServerContext,
  params: {
    requirementId: string;
    messageId: string;
    action: 'apply' | 'ignore' | 'resolve';
    stageId?: string;
    sessionId?: string | null;
    note?: string | null;
    actor: WorkflowActor;
  },
): Promise<{
  message: Message;
  transitionMessage: Message | null;
  requirement: Requirement;
  stage: RequirementStage | null;
  handoff: StageHandoff | null;
  notifications: RequirementNotification[];
  unreadCount: number;
}> {
  const { actor, action } = params;
  const { locale } = actor;

  const { result, notifications } = await runWorkflow(ctx, async (tx, fx) => {
    const reqRow = await lockRequirement(tx, params.requirementId, locale);
    const stages = await loadStageRows(tx, reqRow.id);
    const { groupSessionId } = await ensureRequirementGroupSessionTx(tx, fx, {
      reqRow,
      stages,
      locale,
    });

    const [cardRow] = await tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.id, params.messageId),
          eq(messages.sessionId, groupSessionId),
          eq(messages.messageKind, 'workflow_card'),
        ),
      )
      .limit(1)
      .for('update');

    if (!cardRow || !cardRow.cardPayload) {
      throw new AppError(
        404,
        'workflow_card_not_found',
        tLocale(locale, 'Workflow card not found', '未找到对应的协作卡片'),
      );
    }

    const card = cardRow.cardPayload;
    if (card.cardKind === 'rework' && action === 'resolve') {
      throw new AppError(409, 'rework_requires_review', tLocale(locale,
        'Submit the fix through stage handoff for review',
        '请在阶段交接中提交修复，交由发起人复验'));
    }
    const now = new Date();
    const previousBoardStatus = reqRow.boardStatus;
    const statuses = getStageRecipientStatuses(card, stages);
    const isRecipient = card.targetUserIds.includes(actor.userId);
    const candidates = stages.filter((s) =>
      Object.hasOwn(statuses, s.id) && (!isRecipient || Object.hasOwn(statuses[s.id], actor.userId)),
    );
    const target = params.stageId
      ? candidates.find((s) => s.id === params.stageId)
      : candidates.length === 1 ? candidates[0] : undefined;
    if (params.stageId && !target) {
      throw new AppError(400, 'invalid_card_target',
        tLocale(locale, 'Select one of this card’s target stages', '请选择此卡片对应的目标阶段'));
    }
    if (!target && (isRecipient || action !== 'apply')) {
      throw new AppError(409, 'card_stage_required',
        tLocale(locale, 'Choose the target stage for this action', '请选择要处理的目标阶段'));
    }
    const targetStageId = target?.id ?? null;
    const previousStageStatus = target?.status ?? null;
    const handoffId = (target && card.handoffIdsByStage?.[target.id]) ?? card.handoffId ?? null;
    const current = target && isRecipient ? statuses[target.id][actor.userId] : card.status;
    if (current === 'resolved' || current === 'ignored') {
      if (action !== (current === 'resolved' ? 'resolve' : 'ignore')) {
        throw new AppError(409, 'card_already_closed',
          tLocale(locale, 'This item is already closed', '该事项已关闭'));
      }
      return {
        teamId: reqRow.teamId, message: serializeMessage(cardRow), transitionMessage: null,
        targetStageId, handoffId, changedNotifications: [],
      };
    }
    if (target) {
      await assertOrAnnotateStageOwnershipTx(tx, { reqRow, stage: target, actor });
      if (action === 'apply') {
        const transition = assertTransition('apply_change', target, locale);
        if (transition.changed) assertStageReady(stages, target, locale);
        await setStageStatus(tx, target, transition, now, actor.userId);
      }
    }

    const cardUpdate = computePerRecipientCardUpdate(card, stages, targetStageId, actor.userId, action);
    const linkCondition = card.notificationIds.length
      ? inArray(requirementNotifications.id, card.notificationIds)
      : handoffId ? eq(requirementNotifications.handoffId, handoffId) : undefined;
    // A multi-target card can have several notifications for the same person.
    // Only touch the selected target and never consume someone else's notification on apply.
    const changedNotifications = target && linkCondition && (isRecipient || action !== 'apply')
      ? await tx.update(requirementNotifications)
          .set({
            actionStatus: action === 'ignore' ? 'ignored' : 'applied',
            actedAt: now,
            readAt: sql`COALESCE(${requirementNotifications.readAt}, NOW())`,
            ...(action === 'resolve'
              ? { payload: sql`COALESCE(${requirementNotifications.payload}, '{}'::jsonb) || '{"cardResolved":true}'::jsonb` }
              : {}),
          })
          .where(and(
            eq(requirementNotifications.requirementId, reqRow.id),
            eq(requirementNotifications.stageId, target.id),
            linkCondition,
            isRecipient ? eq(requirementNotifications.recipientUserId, actor.userId) : undefined,
            inArray(requirementNotifications.actionStatus,
              action === 'apply' ? ['none', 'pending'] : ['none', 'pending', 'applied']),
            sql`(${requirementNotifications.payload}->>'cardResolved') IS DISTINCT FROM 'true'`,
          ))
          .returning()
      : [];

    const nextCardStatus = cardUpdate.nextStatus;
    const stageChanged = (target?.status ?? null) !== previousStageStatus;
    const isIdempotentNoOp =
      card.status === nextCardStatus &&
      !cardUpdate.changedRecipientStatus &&
      changedNotifications.length === 0 &&
      !stageChanged &&
      !params.note?.trim() &&
      (!params.sessionId || card.appliedSessionId === params.sessionId);

    const boardStatus = await recomputeRequirementBoardStatus(tx, reqRow, now, !isIdempotentNoOp);
    const [updatedCard] = await updateWorkflowCardsStatusTx(tx, fx, {
      reqRow,
      groupSessionId,
      match: { messageId: cardRow.id },
      nextStatus: nextCardStatus,
      recipientStatuses: cardUpdate.recipientStatuses,
      stageRecipientStatuses: cardUpdate.stageRecipientStatuses,
      resolvedCount: cardUpdate.resolvedCount,
      totalRecipients: cardUpdate.totalRecipients,
      resolvedByUserId: actor.userId,
      resolvedByDisplayName: actor.displayName,
      appliedSessionId: params.sessionId ?? null,
      resolutionNote: params.note?.trim() || null,
      now,
    });

    const finalCardMessage = updatedCard ?? serializeMessage(cardRow);
    let transitionMessage: Message | null = null;
    if (!isIdempotentNoOp) {
      const noteSuffix = params.note?.trim() ? `：${params.note.trim()}` : '';
      const progressSuffix =
        cardUpdate.totalRecipients > 1
          ? ` (${cardUpdate.resolvedCount}/${cardUpdate.totalRecipients})`
          : '';
      const transitionText =
        action === 'apply'
          ? tLocale(
              locale,
              `${actor.displayName} accepted "${card.title ?? card.cardKind}"${target ? ` (${target.name})` : ''}${progressSuffix}${noteSuffix}`,
              `${actor.displayName} 已接手处理「${card.title ?? card.cardKind}」${target ? `（${target.name}）` : ''}${progressSuffix}${noteSuffix}`,
            )
          : action === 'resolve'
            ? tLocale(
                locale,
                `${actor.displayName} marked "${card.title ?? card.cardKind}" resolved${progressSuffix}${noteSuffix}`,
                `${actor.displayName} 已将「${card.title ?? card.cardKind}」标记为已解决${progressSuffix}${noteSuffix}`,
              )
            : tLocale(
                locale,
                `${actor.displayName} ignored "${card.title ?? card.cardKind}"${progressSuffix}${noteSuffix}`,
                `${actor.displayName} 已忽略「${card.title ?? card.cardKind}」${progressSuffix}${noteSuffix}`,
              );

      const postedTransition = await postRequirementTransitionTx(tx, fx, {
        reqRow,
        stages,
        actorUserId: actor.userId,
        actorDisplayName: actor.displayName,
        content: transitionText,
        transitionPayload: {
          transitionKind: 'card_resolved',
          requirementId: reqRow.id,
          requirementCode: reqRow.code,
          requirementTitle: reqRow.title,
          stageId: target?.id ?? targetStageId,
          stageName: target?.name ?? card.toStageName ?? null,
          command: action,
          previousStageStatus,
          nextStageStatus: target?.status ?? null,
          previousBoardStatus,
          nextBoardStatus: boardStatus,
          handoffId,
          cardMessageId: cardRow.id,
          cardAction: action,
          actorUserId: actor.userId,
          actorDisplayName: actor.displayName,
          ...(cardUpdate.totalRecipients > 0
            ? {
                resolvedCount: cardUpdate.resolvedCount,
                totalRecipients: cardUpdate.totalRecipients,
              }
            : {}),
          summary: transitionText,
        },
        locale,
      });
      transitionMessage = postedTransition.message;

      await writeAuditLog(tx, {
        teamId: reqRow.teamId,
        actorUserId: actor.userId,
        action: `requirement.group_card_${action}`,
        resourceType: 'requirement',
        resourceId: reqRow.id,
        metadata: {
          messageId: cardRow.id,
          handoffId,
          stageId: target?.id ?? targetStageId,
          sessionId: params.sessionId ?? null,
          action,
          nextCardStatus,
          recipientStatuses: cardUpdate.recipientStatuses,
          resolvedCount: cardUpdate.resolvedCount,
          totalRecipients: cardUpdate.totalRecipients,
          boardStatus,
        },
      });

      fx.publish({
        teamId: reqRow.teamId,
        requirementId: reqRow.id,
        requirementCode: reqRow.code,
        sprintId: reqRow.sprintId,
        boardStatus,
        action: action === 'apply' ? 'contract_change_applied' : 'card_resolved',
        updatedAt: now,
      });
    }

    return {
      teamId: reqRow.teamId,
      message: finalCardMessage,
      transitionMessage,
      targetStageId: target?.id ?? targetStageId,
      handoffId,
      changedNotifications: changedNotifications.filter((n) => n.recipientUserId === actor.userId),
    };
  });

  const [requirement, unreadCount, updatedNotifications] = await Promise.all([
    loadRequirementById(ctx.db, params.requirementId),
    getUnreadNotificationCount(ctx.db, actor.userId, result.teamId),
    hydrateNotificationRows(ctx.db, result.changedNotifications),
  ]);
  const stage =
    result.targetStageId && requirement
      ? (requirement.stages.find((s) => s.id === result.targetStageId) ?? null)
      : null;

  let handoff: StageHandoff | null = null;
  if (result.handoffId && requirement) {
    const [handoffRow] = await ctx.db
      .select()
      .from(stageHandoffs)
      .where(eq(stageHandoffs.id, result.handoffId))
      .limit(1);
    if (handoffRow) {
      const [confirmer] = await ctx.db
        .select({ displayName: users.displayName })
        .from(users)
        .where(eq(users.id, handoffRow.confirmedByUserId))
        .limit(1);
      const stageNames = new Map(requirement.stages.map((s) => [s.id, s.name]));
      handoff = serializeStageHandoff(handoffRow, {
        fromStageName: stageNames.get(handoffRow.fromStageId) ?? null,
        toStageName: handoffRow.toStageId
          ? (stageNames.get(handoffRow.toStageId) ?? null)
          : null,
        confirmedByDisplayName: confirmer?.displayName ?? null,
      });
    }
  }

  return {
    message: result.message,
    transitionMessage: result.transitionMessage,
    requirement: requirement!,
    stage,
    handoff,
    notifications: [...notifications, ...updatedNotifications],
    unreadCount,
  };
}
