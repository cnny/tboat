// ============================================================
// Requirement Flow — single source of truth for stage transitions,
// available actions, handoff targets and pending-change detection.
//
// Both the server (command execution) and every client (button
// visibility / labels) MUST go through these helpers so the flow
// rules never drift apart again.
// ============================================================

import type { RequirementNotification } from './notifications.js';
import type {
  RequirementStage,
  RequirementStageStatus,
  StageHandoff,
} from './requirements.js';

// ------------------------------------------------------------
// Stage ordering
// ------------------------------------------------------------

type OrderableStage = {
  id: string;
  position?: number | null;
  createdAt?: string | Date | null;
};

function toTime(value: string | Date | null | undefined): number {
  if (!value) return 0;
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(t) ? 0 : t;
}

/** Canonical flat stage order: position → createdAt → id. */
export function orderStages<T extends OrderableStage>(
  stages: ReadonlyArray<T>,
): T[] {
  return [...stages].sort((a, b) => {
    const byPos = (a.position ?? 0) - (b.position ?? 0);
    if (byPos !== 0) return byPos;
    const byTime = toTime(a.createdAt) - toTime(b.createdAt);
    if (byTime !== 0) return byTime;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

// ------------------------------------------------------------
// Stage assignees (multi-assignee + legacy assigneeUserId compat)
// ------------------------------------------------------------

type StageWithAssignees = {
  assigneeUserId?: string | null;
  assigneeUserIds?: ReadonlyArray<string> | null;
};

/** Canonical deduplicated assignee IDs for a stage (supports multi-assignee & legacy single field). */
export function getStageAssigneeIds(
  stage: StageWithAssignees | null | undefined,
): string[] {
  if (!stage) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const uid of stage.assigneeUserIds ?? []) {
    if (typeof uid === 'string' && uid.trim().length > 0 && !seen.has(uid)) {
      seen.add(uid);
      out.push(uid);
    }
  }
  if (
    typeof stage.assigneeUserId === 'string' &&
    stage.assigneeUserId.trim().length > 0 &&
    !seen.has(stage.assigneeUserId)
  ) {
    seen.add(stage.assigneeUserId);
    out.push(stage.assigneeUserId);
  }
  return out;
}

/** True when `userId` is assigned to `stage` via either `assigneeUserIds` or legacy `assigneeUserId`. */
export function isStageAssignedToUser(
  stage: StageWithAssignees | null | undefined,
  userId: string | null | undefined,
): boolean {
  if (!userId || !stage) return false;
  return getStageAssigneeIds(stage).includes(userId);
}

// ------------------------------------------------------------
// Stage state machine
// ------------------------------------------------------------

export const STAGE_COMMANDS = [
  /** Begin working (pending|blocked → active). Also re-opens a done stage for back-compat of POST /start. */
  'start',
  /** Explicit re-open of a finished stage (done → active). */
  'reopen',
  /** Finish the stage with a handoff document (pending|active|blocked → done; done → done re-submits a new version). */
  'complete',
  /** Skip the stage (pending|active|blocked → skipped). */
  'skip',
  /** Bring a skipped stage back into the flow (skipped → pending). */
  'restore',
  /** Mark a stage blocked (pending|active → blocked). */
  'block',
  /** Resume a blocked stage (blocked → active). */
  'unblock',
  /** Source side of a contract change push (pending → active, active/blocked/done unchanged). */
  'push_change',
  /** Applying a change does not clear an unrelated blocker. */
  'apply_change',
] as const;
export type StageCommand = (typeof STAGE_COMMANDS)[number];

const STAGE_TRANSITIONS: Record<
  StageCommand,
  Partial<Record<RequirementStageStatus, RequirementStageStatus>>
> = {
  start: { pending: 'active', active: 'active', blocked: 'active', done: 'active' },
  reopen: { done: 'active', active: 'active' },
  complete: { pending: 'done', active: 'done', blocked: 'done', done: 'done' },
  skip: { pending: 'skipped', active: 'skipped', blocked: 'skipped', skipped: 'skipped' },
  restore: { skipped: 'pending' },
  block: { pending: 'blocked', active: 'blocked', blocked: 'blocked' },
  unblock: { blocked: 'active' },
  push_change: { pending: 'active', active: 'active', blocked: 'blocked', done: 'done' },
  apply_change: { pending: 'active', active: 'active', blocked: 'blocked', done: 'active' },
};

export interface StageTransition {
  command: StageCommand;
  allowed: boolean;
  from: RequirementStageStatus;
  to: RequirementStageStatus;
  /** True when the stage status actually changes. */
  changed: boolean;
}

export function resolveStageTransition(
  command: StageCommand,
  current: RequirementStageStatus | null | undefined,
): StageTransition {
  const from = current ?? 'pending';
  const to = STAGE_TRANSITIONS[command][from];
  if (!to) {
    return { command, allowed: false, from, to: from, changed: false };
  }
  return { command, allowed: true, from, to, changed: to !== from };
}

export function canApplyStageCommand(
  command: StageCommand,
  current: RequirementStageStatus | null | undefined,
): boolean {
  return resolveStageTransition(command, current).allowed;
}

// ------------------------------------------------------------
// Available actions (drives every button in every client)
// ------------------------------------------------------------

export type StageUiAction =
  | 'start'
  | 'complete'
  | 'block'
  | 'unblock'
  | 'dispatch'
  | 'rework'
  | 'push_change'
  | 'reopen'
  | 'skip'
  | 'restore';

export interface StageActionSet {
  /** Whether the stage is assigned to the viewing user. */
  isMine: boolean;
  /** The single most relevant action for this stage (big button), or null. */
  primary: StageUiAction | null;
  /** Secondary actions in display order (excludes `primary`). */
  secondary: StageUiAction[];
  /** Fast lookup. */
  can: Record<StageUiAction, boolean>;
}

/**
 * Semantic actions available on a stage. Raw status editing is NOT an action:
 * clients must only offer these buttons.
 */
export function deriveStageActions(
  stage: Pick<RequirementStage, 'status' | 'assigneeUserId'> & {
    assigneeUserIds?: ReadonlyArray<string> | null;
    id?: string;
  },
  userId: string | null | undefined,
  stages?: ReadonlyArray<TargetStage>,
): StageActionSet {
  const waiting = Boolean(stages && stage.id && getUnfinishedDependencies(stages, stage.id).length);
  const status = stage.status ?? 'pending';
  const canCollaborate =
    status === 'active' || status === 'blocked' || status === 'done';
  const can: Record<StageUiAction, boolean> = {
    start: !waiting && status === 'pending',
    complete: !waiting && (status === 'active' || status === 'blocked'),
    block: status === 'active' || status === 'pending',
    unblock: !waiting && status === 'blocked',
    dispatch: canCollaborate,
    rework: canCollaborate,
    push_change: canCollaborate,
    reopen: !waiting && status === 'done',
    skip: status === 'pending' || status === 'active' || status === 'blocked',
    restore: status === 'skipped',
  };

  const primary: StageUiAction | null =
    can.start
      ? 'start'
      : can.complete && status === 'active'
        ? 'complete'
        : can.unblock
          ? 'unblock'
          : status === 'skipped'
            ? 'restore'
            : null;

  const order: StageUiAction[] = [
    'start',
    'complete',
    'unblock',
    'block',
    'dispatch',
    'rework',
    'push_change',
    'reopen',
    'skip',
    'restore',
  ];
  const secondary = order.filter((a) => can[a] && a !== primary);

  return {
    isMine: isStageAssignedToUser(stage, userId),
    primary,
    secondary,
    can,
  };
}

// ------------------------------------------------------------
// Handoff / contract-change target selection
// ------------------------------------------------------------

type TargetStage = OrderableStage & {
  status?: RequirementStageStatus | null;
  dependsOnStageIds?: readonly string[];
};

/** Only explicitly configured dependencies are gates. Stage order by itself never is. */
export function getUnfinishedDependencies<T extends TargetStage>(
  stages: readonly T[], stageId: string,
): T[] {
  const ids = stages.find((stage) => stage.id === stageId)?.dependsOnStageIds;
  if (!ids?.length) return [];
  return orderStages(stages.filter((s) =>
    ids.includes(s.id) && s.status !== 'done' && s.status !== 'skipped',
  ));
}

export function isHandoffForStage(
  handoff: Pick<StageHandoff, 'fromStageId' | 'toStageId' | 'toStageIds' | 'handoffKind'>,
  stage: OrderableStage,
  stages: readonly OrderableStage[],
): boolean {
  if (handoff.fromStageId === stage.id) return false;
  if (handoff.toStageIds) return handoff.toStageIds.includes(stage.id);
  if (handoff.toStageId) return handoff.toStageId === stage.id;
  // Older records did not store an explicit audience for broadcasts.
  const source = stages.find((s) => s.id === handoff.fromStageId);
  return handoff.handoffKind === 'contract_change' ||
    Boolean(source && (source.position ?? 0) < (stage.position ?? 0));
}

type RequestRef = Pick<StageHandoff,
  'fromStageId' | 'toStageId' | 'handoffKind' | 'dispatchStatus' | 'createdAt' | 'openStageIds'
>;

export function getOpenStageRequests<T extends RequestRef>(
  handoffs: readonly T[], stageId: string,
): T[] {
  return handoffs.filter((h) =>
    h.handoffKind !== 'stage_complete' && h.fromStageId !== stageId &&
    (h.openStageIds ? h.openStageIds.includes(stageId) : h.toStageId === stageId) &&
    (!h.dispatchStatus || h.dispatchStatus === 'pending' || h.dispatchStatus === 'in_progress'),
  ).sort((a, b) => toTime(b.createdAt) - toTime(a.createdAt));
}

/**
 * Candidates for a `stage_complete` handoff: downstream stages that are still
 * open. Starting a target requires an explicit, validated continuation.
 */
export function getHandoffTargetCandidates<T extends TargetStage>(
  stages: ReadonlyArray<T>,
  fromStageId: string,
): T[] {
  const ordered = orderStages(stages);
  const from = ordered.find((s) => s.id === fromStageId);
  if (!from) return [];
  return ordered.filter(
    (s) =>
      s.id !== from.id &&
      (s.position ?? 0) > (from.position ?? 0) &&
      s.status !== 'skipped' &&
      s.status !== 'done',
  );
}

export function findDefaultHandoffTarget<T extends TargetStage>(
  stages: ReadonlyArray<T>,
  fromStageId: string,
): T | null {
  return getHandoffTargetCandidates(stages, fromStageId)[0] ?? null;
}

/** Candidates for a contract change or task dispatch: any other non-skipped stage. */
export function getContractChangeTargetCandidates<T extends TargetStage>(
  stages: ReadonlyArray<T>,
  fromStageId: string,
): T[] {
  return orderStages(stages).filter(
    (s) => s.id !== fromStageId && s.status !== 'skipped',
  );
}

export const getDispatchTargetCandidates = getContractChangeTargetCandidates;

/** Candidates for sending rework back upstream: earlier non-skipped stages. */
export function getReworkTargetCandidates<T extends TargetStage>(
  stages: ReadonlyArray<T>,
  fromStageId: string,
): T[] {
  const ordered = orderStages(stages);
  const from = ordered.find((s) => s.id === fromStageId);
  if (!from) return [];
  return ordered.filter(
    (s) =>
      s.id !== from.id &&
      (s.position ?? 0) < (from.position ?? 0) &&
      s.status !== 'skipped',
  );
}

/** Default rework target: nearest upstream non-skipped stage. */
export function findDefaultReworkTarget<T extends TargetStage>(
  stages: ReadonlyArray<T>,
  fromStageId: string,
): T | null {
  const upstream = getReworkTargetCandidates(stages, fromStageId);
  return upstream[upstream.length - 1] ?? null;
}

/**
 * Finds the stage that most recently dispatched an open task / rework to
 * `stageId`, so completing the fix naturally suggests replying back to it.
 */
export function findReplyBackStageId(
  handoffs: readonly RequestRef[],
  stageId: string,
): string | null {
  return getOpenStageRequests(handoffs, stageId)
    .find((h) => h.handoffKind !== 'contract_change')?.fromStageId ?? null;
}

export function getCompletionTargetCandidates<T extends TargetStage>(
  stages: readonly T[],
  fromStageId: string,
  handoffs: readonly RequestRef[] = [],
): { candidates: T[]; replyBackStageId: string | null } {
  const downstream = getHandoffTargetCandidates(stages, fromStageId);
  const requesters = new Set(getOpenStageRequests(handoffs, fromStageId)
    .filter((h) => h.handoffKind !== 'contract_change').map((h) => h.fromStageId));
  const replies = Array.from(requesters)
    .map((id) => stages.find((s) => s.id === id && s.status !== 'skipped'))
    .filter((stage): stage is T => Boolean(stage));
  return {
    candidates: [...replies, ...downstream.filter((s) => !requesters.has(s.id))],
    replyBackStageId: replies[0]?.id ?? null,
  };
}

/** A reply goes back to its requester. Otherwise notify explicit branches in parallel. */
export function findDefaultCompletionTargets<T extends TargetStage>(
  stages: readonly T[],
  fromStageId: string,
  handoffs: readonly (RequestRef & { id?: string })[] = [],
  replyToHandoffIds?: readonly string[],
): T[] {
  const open = getOpenStageRequests(handoffs, fromStageId);
  const selected = replyToHandoffIds !== undefined
    ? open.filter((h) => h.id && replyToHandoffIds.includes(h.id))
    : open.length === 1 ? open : [];
  const requesters = new Set(selected.filter((h) =>
    h.handoffKind !== 'contract_change').map((h) => h.fromStageId));
  if (requesters.size) return orderStages(stages).filter((s) =>
    s.status !== 'skipped' && requesters.has(s.id));
  const downstream = getHandoffTargetCandidates(stages, fromStageId);
  if (stages.some((s) => s.dependsOnStageIds?.length)) {
    return downstream.filter((s) => s.dependsOnStageIds?.includes(fromStageId));
  }
  return downstream.slice(0, 1);
}

export function findDefaultCompletionTarget<T extends TargetStage>(
  stages: readonly T[],
  fromStageId: string,
  handoffs?: readonly RequestRef[],
): T | null {
  return findDefaultCompletionTargets(stages, fromStageId, handoffs)[0] ?? null;
}

/** Both the workbench and the locked server transaction evaluate the same handoff. */
export function getSelfContinuation<T extends TargetStage & StageWithAssignees>(
  requirement: { stages: readonly T[]; latestHandoffs: readonly StageHandoff[] },
  stageId: string,
  userId?: string | null,
): T | null {
  const { stages, latestHandoffs } = requirement;
  const own = (s: T) => getStageAssigneeIds(s).length === 1 && isStageAssignedToUser(s, userId);
  const from = stages.find(s => s.id === stageId);
  if (!from || from.status !== 'active' || !own(from) || getUnfinishedDependencies(stages, stageId).length)
    return null;
  const targets = findDefaultCompletionTargets(stages, stageId, latestHandoffs, []);
  if (targets.length !== 1) return null;
  const [next] = targets;
  if (next.status !== 'pending' || !own(next) ||
      getUnfinishedDependencies(stages, next.id).some(stage => stage.id !== stageId)) return null;
  for (const id of [stageId, next.id]) {
    if (getOpenStageRequests(latestHandoffs, id).length ||
        latestHandoffs.some(h => h.dispatchStatus === 'awaiting_review' &&
          (h.fromStageId === id || h.toStageId === id))) return null;
  }
  return next;
}

/** Default contract change targets: immediate downstream stage, else every other stage. */
export function findDefaultContractChangeTargets<T extends TargetStage>(
  stages: ReadonlyArray<T>,
  fromStageId: string,
): T[] {
  const ordered = orderStages(stages);
  const from = ordered.find((s) => s.id === fromStageId);
  if (!from) return [];
  const candidates = getContractChangeTargetCandidates(ordered, fromStageId);
  const downstream = candidates.find(
    (s) => (s.position ?? 0) > (from.position ?? 0),
  );
  return downstream ? [downstream] : candidates;
}

// ------------------------------------------------------------
// Pending contract changes (one canonical rule)
// ------------------------------------------------------------

const ACTIONABLE_NOTIFICATION_KINDS = new Set([
  'contract_change',
  'task_dispatched',
  'stage_rework',
  'handoff_synced',
]);

/**
 * A notification that still needs an explicit apply / ignore decision
 * (dispatched task / bug fix, rework request, or contract change).
 * Legacy rows created before `action_status` existed (`none` + unread) are
 * treated as pending too.
 */
export function isPendingChangeNotification(
  n: Pick<RequirementNotification, 'kind' | 'actionStatus' | 'readAt'>,
): boolean {
  if (!ACTIONABLE_NOTIFICATION_KINDS.has(n.kind)) {
    return false;
  }
  const actionStatus = n.actionStatus ?? 'none';
  if (actionStatus === 'pending') return true;
  return (
    actionStatus === 'none' &&
    !n.readAt &&
    n.kind !== 'handoff_synced'
  );
}

export const isPendingActionableNotification = isPendingChangeNotification;

/**
 * Pending actionable items (dispatched tasks, rework, contract changes) for a
 * requirement addressed to `userId` (newest first).
 */
export function getPendingChangesForUser<
  N extends Pick<
    RequirementNotification,
    'kind' | 'actionStatus' | 'readAt' | 'requirementId' | 'recipientUserId' | 'createdAt'
  >,
>(
  notifications: ReadonlyArray<N> | null | undefined,
  requirementId: string,
  userId?: string | null,
): N[] {
  return (notifications ?? [])
    .filter(
      (n) =>
        n.requirementId === requirementId &&
        (!userId || n.recipientUserId === userId) &&
        isPendingChangeNotification(n),
    )
    .sort((a, b) => toTime(b.createdAt) - toTime(a.createdAt));
}

/** Pending actionable notifications scoped to one specific stage (for multi-stage users). */
export function getPendingActionableForStage<
  N extends Pick<
    RequirementNotification,
    'kind' | 'actionStatus' | 'readAt' | 'requirementId' | 'recipientUserId' | 'stageId' | 'createdAt'
  >,
>(
  notifications: ReadonlyArray<N> | null | undefined,
  requirementId: string,
  stageId: string,
  userId?: string | null,
): N[] {
  return getPendingChangesForUser(notifications, requirementId, userId).filter(
    (n) => !n.stageId || n.stageId === stageId,
  );
}
