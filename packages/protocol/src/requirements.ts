import { z } from 'zod';
import {
  AgentKindSchema,
  IdSchema,
  IsoDateTimeSchema,
  parseNetworkGitRemote,
  QueryBooleanSchema,
} from './common.js';
import {
  RequirementNotificationSchema,
  type RequirementNotification,
} from './notifications.js';
import {
  getPendingChangesForUser,
  getUnfinishedDependencies,
  isHandoffForStage,
  isStageAssignedToUser,
  orderStages,
} from './requirement-flow.js';
import {
  MessageAuthorTypeSchema,
  MessageKindSchema,
  MessageSchema,
  SessionSchema,
  WorkflowCardKindSchema,
  WorkflowCardStatusSchema,
} from './sessions.js';
import { SkillSchema } from './skills.js';

// ============================================================
// Sprint (Iteration Cycle)
// ============================================================

export const SprintStatusSchema = z.enum(['planned', 'active', 'completed']);
export type SprintStatus = z.infer<typeof SprintStatusSchema>;

export const SprintDepartmentSchema = z.object({
  id: IdSchema,
  name: z.string(),
  isMember: z.boolean(),
});
export type SprintDepartment = z.infer<typeof SprintDepartmentSchema>;

export function soleDepartmentId(departments: readonly SprintDepartment[]): string | null {
  const mine = departments.filter((d) => d.isMember);
  return mine.length === 1 ? mine[0].id : null;
}

export const SprintSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  departmentId: IdSchema.nullable().optional(),
  name: z.string().min(1),
  goal: z.string().nullable().optional(),
  status: SprintStatusSchema.default('active'),
  archivedAt: IsoDateTimeSchema.nullable().optional(),
  startDate: z.string().nullable().optional(),
  endDate: z.string().nullable().optional(),
  createdByUserId: IdSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Sprint = z.infer<typeof SprintSchema>;

/** Sprints arrive newest first within each status. Only active cycles can be defaults. */
export function selectActiveSprint<T extends Pick<Sprint, 'status' | 'departmentId' | 'archivedAt'>>(
  sprints: readonly T[],
  departmentId: string | null,
): T | null {
  return sprints.find((s) => !s.archivedAt && s.status === 'active' && s.departmentId === departmentId)
    ?? sprints.find((s) => !s.archivedAt && s.status === 'active' && !s.departmentId)
    ?? null;
}

export const CreateSprintRequestSchema = z.object({
  departmentId: IdSchema.nullable().optional(),
  name: z.string().trim().min(1).max(120),
  goal: z.string().max(2000).nullable().optional(),
  status: SprintStatusSchema.default('active'),
  startDate: z.string().max(32).nullable().optional(),
  endDate: z.string().max(32).nullable().optional(),
});
export type CreateSprintRequest = z.infer<typeof CreateSprintRequestSchema>;
export type CreateSprintRequestInput = z.input<typeof CreateSprintRequestSchema>;

export const UpdateSprintRequestSchema = z.object({
  archived: z.boolean().optional(),
  departmentId: IdSchema.nullable().optional(),
  name: z.string().trim().min(1).max(120).optional(),
  goal: z.string().max(2000).nullable().optional(),
  status: SprintStatusSchema.optional(),
  startDate: z.string().max(32).nullable().optional(),
  endDate: z.string().max(32).nullable().optional(),
});
export type UpdateSprintRequest = z.infer<typeof UpdateSprintRequestSchema>;

// ============================================================
// Requirement, Flat Ordered Stages & Stage Handoffs
// (Intentionally decoupled from enterprise projects/repos:
//  local project bindings are managed per-user on Desktop.)
// Parallelism is emergent (several stages may be `active` at once);
// stage transitions are defined in ./requirement-flow.ts.
// ============================================================

/** Always derived from stage statuses (and canceled flag) via `deriveRequirementStatus`. */
export const RequirementBoardStatusSchema = z.enum([
  'todo',
  'in_progress',
  'blocked',
  'done',
  'canceled',
]);
export type RequirementBoardStatus = z.infer<
  typeof RequirementBoardStatusSchema
>;

export const RequirementPrioritySchema = z.enum([
  'low',
  'medium',
  'high',
  'urgent',
]);
export type RequirementPriority = z.infer<typeof RequirementPrioritySchema>;

const RequirementDueDateSchema = z.string().date().nullish();

export const RequirementStageStatusSchema = z.enum([
  'pending',
  'active',
  'blocked',
  'done',
  'skipped',
]);
export type RequirementStageStatus = z.infer<
  typeof RequirementStageStatusSchema
>;

export const RequirementStageAssigneeSchema = z.object({
  userId: IdSchema,
  displayName: z.string(),
});
export type RequirementStageAssignee = z.infer<
  typeof RequirementStageAssigneeSchema
>;

export const PrdLinkSchema = z.object({
  title: z.string().trim().min(1).max(200),
  url: z.string().trim().min(1).max(2000),
});
export type PrdLink = z.infer<typeof PrdLinkSchema>;

export const RequirementStageSchema = z.object({
  id: IdSchema,
  requirementId: IdSchema,
  teamId: IdSchema,
  name: z.string().min(1),
  position: z.number().int().nonnegative().default(0),
  dependsOnStageIds: z.array(IdSchema).optional(),
  /** @deprecated Always equal to `position` (flat stage model). */
  stepIndex: z.number().int().nonnegative().default(0),
  status: RequirementStageStatusSchema.default('pending'),
  blockedReason: z.string().max(1000).nullable().optional(),
  assigneeUserId: IdSchema.nullable().optional(),
  assigneeDisplayName: z.string().nullable().optional(),
  assigneeUserIds: z.array(IdSchema).default([]),
  assignees: z.array(RequirementStageAssigneeSchema).default([]),
  mandatorySkillIds: z.array(IdSchema).default([]),
  handoffPromptHint: z.string().nullable().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type RequirementStage = z.infer<typeof RequirementStageSchema>;

export type DerivedRequirementStatus =
  | 'todo'
  | 'in_progress'
  | 'blocked'
  | 'done'
  | 'canceled';

export function deriveRequirementStatus(
  stages: ReadonlyArray<{ status?: RequirementStageStatus | null }>,
  opts?: {
    canceled?: boolean;
    handoffs?: readonly Pick<StageHandoff, 'handoffKind' | 'dispatchStatus'>[];
  },
): DerivedRequirementStatus {
  if (opts?.canceled) {
    return 'canceled';
  }
  const effective = stages.filter((s) => s.status !== 'skipped');
  if (effective.length === 0) {
    return stages.length > 0 ? 'done' : 'todo';
  }
  if (effective.every((s) => s.status === 'done')) {
    const hasOpenRequests = opts?.handoffs?.some((h) =>
      (h.handoffKind === 'rework' || h.handoffKind === 'task_dispatch') && h.dispatchStatus &&
      h.dispatchStatus !== 'resolved' && h.dispatchStatus !== 'ignored',
    );
    return hasOpenRequests ? 'in_progress' : 'done';
  }
  if (
    effective.some((s) => s.status === 'blocked') &&
    !effective.some((s) => s.status === 'active')
  ) {
    return 'blocked';
  }
  if (effective.every((s) => (s.status ?? 'pending') === 'pending')) {
    return 'todo';
  }
  return 'in_progress';
}

export const StageHandoffKindSchema = z.enum([
  'stage_complete',
  'task_dispatch',
  'rework',
  'contract_change',
]);
export type StageHandoffKind = z.infer<typeof StageHandoffKindSchema>;

export const StageDispatchKindSchema = z.enum([
  'task_dispatch',
  'rework',
  'contract_change',
]);
export type StageDispatchKind = z.infer<typeof StageDispatchKindSchema>;

export const StageDispatchStatusSchema = z.enum([
  'awaiting_review',
  'pending',
  'in_progress',
  'resolved',
  'ignored',
]);
export type StageDispatchStatus = z.infer<typeof StageDispatchStatusSchema>;

const StageHandoffGitRemoteSchema = z
  .union([z.string().trim().max(500), z.null()])
  .optional()
  .transform((value, ctx) => {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    const parsed = parseNetworkGitRemote(value, { allowCanonical: true });
    if (!parsed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid network Git remote URL or canonical repository identifier',
      });
      return z.NEVER;
    }
    return parsed;
  });

export const StageHandoffGitRefSchema = z.object({
  branch: z.string().min(1),
  // Store only the network repository identifier, never local paths, URL credentials, or query strings.
  gitRemote: StageHandoffGitRemoteSchema,
  commitSha: z.string().nullable().optional(),
  changedFiles: z.array(z.string()).default([]),
});
export type StageHandoffGitRef = z.infer<typeof StageHandoffGitRefSchema>;

export const StageHandoffSchema = z.object({
  id: IdSchema,
  requirementId: IdSchema,
  teamId: IdSchema,
  fromStageId: IdSchema,
  fromStageName: z.string().nullable().optional(),
  toStageId: IdSchema.nullable().optional(),
  /** Explicit delivery scope. [] records a completion without recipients. */
  toStageIds: z.array(IdSchema).optional(),
  replyToHandoffIds: z.array(IdSchema).optional(),
  openStageIds: z.array(IdSchema).optional(),
  reviewHandoffId: IdSchema.nullable().optional(),
  reviewDecision: z.enum(['accept', 'return']).nullable().optional(),
  toStageName: z.string().nullable().optional(),
  version: z.number().int().positive().default(1),
  handoffKind: StageHandoffKindSchema.default('stage_complete'),
  /** Derived closed-loop status for `task_dispatch` / `rework` / `contract_change`. */
  dispatchStatus: StageDispatchStatusSchema.nullable().optional(),
  /** @deprecated Mirrors `handoffKind !== 'stage_complete'`. */
  syncOnly: z.boolean().default(false),
  markdownContent: z.string(),
  gitRefs: z.array(StageHandoffGitRefSchema).default([]),
  generatedByAgentKind: AgentKindSchema.nullable().optional(),
  confirmedByUserId: IdSchema,
  confirmedByDisplayName: z.string().nullable().optional(),
  syncMemoryId: IdSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
});
export type StageHandoff = z.infer<typeof StageHandoffSchema>;

export const RequirementSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  sprintId: IdSchema.nullable().optional(),
  dueDate: RequirementDueDateSchema,
  code: z.string().min(1),
  title: z.string().min(1),
  prdContent: z.string().default(''),
  prdLinks: z.array(PrdLinkSchema).default([]),
  boardStatus: RequirementBoardStatusSchema.default('todo'),
  priority: RequirementPrioritySchema.default('medium'),
  ownerUserId: IdSchema.nullable().optional(),
  ownerDisplayName: z.string().nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  groupSessionId: IdSchema.nullable().optional(),
  groupLatestMessageSeq: z.number().int().nonnegative().optional(),
  groupLatestMessageAt: IsoDateTimeSchema.nullable().optional(),
  isGroupMember: z.boolean().optional(),
  canceledAt: IsoDateTimeSchema.nullable().optional(),
  canceledReason: z.string().max(1000).nullable().optional(),
  archivedAt: IsoDateTimeSchema.nullable().optional(),
  position: z.number().int().nonnegative().default(0),
  stages: z.array(RequirementStageSchema).default([]),
  latestHandoffs: z.array(StageHandoffSchema).default([]),
  createdByUserId: IdSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Requirement = z.infer<typeof RequirementSchema>;

/**
 * Structured flow phase so every client renders the same summary text:
 * - `empty`:       no (non-skipped) stages
 * - `not_started`: every stage pending            → "后端未开始"
 * - `active`:      ≥1 stage active                → "后端进行中 · 前端进行中"
 * - `handed_off`:  none active, some done, some pending → "后端已完成 · 前端待开始"
 * - `done`:        every stage done               → "全部完成"
 */
export type RequirementFlowPhase =
  | 'empty'
  | 'not_started'
  | 'active'
  | 'blocked'
  | 'handed_off'
  | 'done'
  | 'canceled';

export interface RequirementFlowSummary {
  status: DerivedRequirementStatus;
  phase: RequirementFlowPhase;
  activeStages: RequirementStage[];
  blockedStages: RequirementStage[];
  completedStages: RequirementStage[];
  lastCompletedStage: RequirementStage | null;
  nextPendingStage: RequirementStage | null;
}

export function deriveRequirementFlowSummary(
  stages: ReadonlyArray<RequirementStage>,
  opts?: {
    canceled?: boolean;
    handoffs?: readonly Pick<StageHandoff, 'handoffKind' | 'dispatchStatus'>[];
  },
): RequirementFlowSummary {
  const ordered = orderStages(stages).filter((s) => s.status !== 'skipped');
  const activeStages = ordered.filter((s) => s.status === 'active');
  const blockedStages = ordered.filter((s) => s.status === 'blocked');
  const completedStages = ordered.filter((s) => s.status === 'done');
  const nextPendingStage =
    ordered.find((s) => (s.status ?? 'pending') === 'pending' &&
      !getUnfinishedDependencies(ordered, s.id).length) ?? null;
  const status = deriveRequirementStatus(stages, opts);

  let phase: RequirementFlowPhase;
  if (opts?.canceled) phase = 'canceled';
  else if (ordered.length === 0) phase = 'empty';
  else if (status === 'done') phase = 'done';
  else if (activeStages.length > 0) phase = 'active';
  else if (blockedStages.length > 0) phase = 'blocked';
  else if (completedStages.length === ordered.length) phase = 'active';
  else if (completedStages.length > 0) phase = 'handed_off';
  else phase = 'not_started';

  return {
    status,
    phase,
    activeStages,
    blockedStages,
    completedStages,
    lastCompletedStage: completedStages[completedStages.length - 1] ?? null,
    nextPendingStage,
  };
}

export type MyRequirementTaskStatus = 'todo' | 'in_progress' | 'done';

export interface MyRequirementPerspective {
  isAssignedToMe: boolean;
  myStages: RequirementStage[];
  primaryStage: RequirementStage | null;
  myStatus: MyRequirementTaskStatus;
  hasPendingChange: boolean;
  pendingChangeNotifications: RequirementNotification[];
  hasUpstreamHandoff: boolean;
}

export function deriveMyRequirementPerspective(
  requirement: Pick<Requirement, 'id' | 'stages' | 'latestHandoffs'>,
  userId: string | null | undefined,
  notifications?: ReadonlyArray<RequirementNotification>,
): MyRequirementPerspective {
  const orderedStages = orderStages(requirement.stages ?? []);
  const myStages = userId
    ? orderedStages.filter((s) => isStageAssignedToUser(s, userId))
    : [];
  const isAssignedToMe = myStages.length > 0;

  // Canonical rule: pending contract changes addressed to me for this requirement.
  const pendingChangeNotifications = getPendingChangesForUser(
    notifications,
    requirement.id,
    userId,
  );
  const hasPendingChange = pendingChangeNotifications.length > 0;

  const review = requirement.latestHandoffs?.find(h => h.dispatchStatus === 'awaiting_review' &&
    myStages.some(s => s.id === h.fromStageId));
  const reviewStage = review && myStages.find(s => s.id === review.fromStageId);
  const pendingChangeStageId = pendingChangeNotifications[0]?.stageId;
  const changeStage = pendingChangeStageId
    ? myStages.find((s) => s.id === pendingChangeStageId)
    : undefined;
  const firstActive = myStages.find((s) => s.status === 'active');
  const firstBlocked = myStages.find((s) => s.status === 'blocked');
  const pending = myStages.filter((s) => (s.status ?? 'pending') === 'pending');
  const firstReady = pending.find((s) => !getUnfinishedDependencies(orderedStages, s.id).length);
  const doneStages = myStages.filter((s) => s.status === 'done');
  const lastDone =
    doneStages.length > 0 ? doneStages[doneStages.length - 1] : undefined;

  const primaryStage =
    reviewStage ??
    changeStage ??
    firstActive ??
    firstReady ??
    firstBlocked ??
    pending[0] ??
    lastDone ??
    myStages[0] ??
    null;

  const nonSkippedMyStages = myStages.filter((s) => s.status !== 'skipped');
  let myStatus: MyRequirementTaskStatus = 'todo';
  if (myStages.some((s) => s.status === 'active' || s.status === 'blocked')) {
    myStatus = 'in_progress';
  } else if (
    nonSkippedMyStages.length > 0 &&
    nonSkippedMyStages.every((s) => s.status === 'done')
  ) {
    myStatus = 'done';
  }

  const hasUpstreamHandoff = Boolean(
    primaryStage?.status === 'pending' &&
      !getUnfinishedDependencies(orderedStages, primaryStage.id).length &&
      (requirement.latestHandoffs ?? []).some((h) =>
        h.handoffKind === 'stage_complete' && isHandoffForStage(h, primaryStage, orderedStages),
      ),
  );

  return {
    isAssignedToMe,
    myStages,
    primaryStage,
    myStatus,
    hasPendingChange,
    pendingChangeNotifications,
    hasUpstreamHandoff,
  };
}

// ============================================================
// Requests & Responses
// ============================================================

export const RequirementStageInputSchema = z.object({
  dependsOnPositions: z.array(z.number().int().nonnegative()).max(29).optional(),
  id: IdSchema.optional(),
  name: z.string().trim().min(1).max(100),
  position: z.number().int().nonnegative().optional(),
  stepIndex: z.number().int().nonnegative().optional(),
  status: RequirementStageStatusSchema.optional(),
  blockedReason: z.string().max(1000).nullable().optional(),
  assigneeUserId: IdSchema.nullable().optional(),
  assigneeUserIds: z.array(IdSchema).max(20).optional(),
  mandatorySkillIds: z.array(IdSchema).optional(),
  handoffPromptHint: z.string().max(2000).nullable().optional(),
});
export type RequirementStageInput = z.infer<typeof RequirementStageInputSchema>;

export const CreateRequirementRequestSchema = z.object({
  sprintId: IdSchema.nullable().optional(),
  dueDate: RequirementDueDateSchema,
  title: z.string().trim().min(1).max(200),
  prdContent: z.string().max(100000).default(''),
  prdLinks: z.array(PrdLinkSchema).max(30).default([]),
  priority: RequirementPrioritySchema.default('medium'),
  ownerUserId: IdSchema.nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  position: z.number().int().nonnegative().optional(),
  stages: z.array(RequirementStageInputSchema).max(30).optional(),
});
export type CreateRequirementRequest = z.infer<
  typeof CreateRequirementRequestSchema
>;
export type CreateRequirementRequestInput = z.input<
  typeof CreateRequirementRequestSchema
>;

export const UpdateRequirementRequestSchema = z.object({
  sprintId: IdSchema.nullable().optional(),
  dueDate: RequirementDueDateSchema,
  title: z.string().trim().min(1).max(200).optional(),
  prdContent: z.string().max(100000).optional(),
  prdLinks: z.array(PrdLinkSchema).max(30).optional(),
  priority: RequirementPrioritySchema.optional(),
  ownerUserId: IdSchema.nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  position: z.number().int().nonnegative().optional(),
  archived: z.boolean().optional(),
  stages: z.array(RequirementStageInputSchema).max(30).optional(),
});
export type UpdateRequirementRequest = z.infer<
  typeof UpdateRequirementRequestSchema
>;

export const StageTransitionRequestSchema = z.object({
  command: z
    .enum(['start', 'reopen', 'skip', 'restore', 'block', 'unblock'])
    .optional(),
  reason: z.string().trim().max(1000).nullable().optional(),
});
export type StageTransitionRequest = z.infer<
  typeof StageTransitionRequestSchema
>;

export const CancelRequirementRequestSchema = z.object({
  reason: z.string().trim().max(1000).nullable().optional(),
});
export type CancelRequirementRequest = z.infer<
  typeof CancelRequirementRequestSchema
>;

export const UpsertRequirementStagesRequestSchema = z.object({
  stages: z.array(RequirementStageInputSchema).min(1).max(30),
});
export type UpsertRequirementStagesRequest = z.infer<
  typeof UpsertRequirementStagesRequestSchema
>;

export const RequirementListQuerySchema = z.object({
  sprintId: IdSchema.optional(),
  boardStatus: RequirementBoardStatusSchema.optional(),
  assigneeUserId: IdSchema.optional(),
  mine: QueryBooleanSchema.optional(),
  includeArchived: QueryBooleanSchema.optional(),
  search: z.string().max(200).optional(),
});
export type RequirementListQuery = z.infer<typeof RequirementListQuerySchema>;

export const RequirementStageContextResponseSchema = z.object({
  requirement: RequirementSchema,
  stage: RequirementStageSchema,
  upstreamHandoffs: z.array(StageHandoffSchema).default([]),
  allHandoffs: z.array(StageHandoffSchema).default([]),
  mandatorySkills: z.array(SkillSchema).default([]),
  sessions: z.array(SessionSchema).default([]),
  groupSession: SessionSchema.nullable().optional(),
  groupMessages: z.array(MessageSchema).optional(),
  groupLatestMessageSeq: z.number().int().nonnegative().optional(),
  renderedContextMarkdown: z.string().default(''),
});
export type RequirementStageContextResponse = z.infer<
  typeof RequirementStageContextResponseSchema
>;

export const RequirementGroupBotProfileSchema = z.object({
  id: z.string().min(1),
  handle: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string().default(''),
  capabilities: z.array(z.string()).default([]),
});
export type RequirementGroupBotProfile = z.infer<
  typeof RequirementGroupBotProfileSchema
>;

export const RequirementGroupContextQuerySchema = z.object({
  afterSeq: z.coerce.number().int().nonnegative().optional(),
  beforeSeq: z.coerce.number().int().positive().optional(),
  aroundSeq: z.coerce.number().int().positive().optional(),
  window: z.coerce.number().int().min(1).max(20).optional(),
  messageIds: z.string().max(2000).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  compact: QueryBooleanSchema.optional(),
  includeContextMarkdown: QueryBooleanSchema.optional(),
});
export type RequirementGroupContextQuery = z.infer<
  typeof RequirementGroupContextQuerySchema
>;

export const SearchRequirementGroupQuerySchema = z.object({
  q: z.string().max(400).optional(),
  kinds: z.string().max(200).optional(),
  cardKinds: z.string().max(200).optional(),
  author: z.string().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(20).optional(),
});
export type SearchRequirementGroupQuery = z.infer<
  typeof SearchRequirementGroupQuerySchema
>;

export const RequirementGroupSearchHitSchema = z.object({
  messageId: IdSchema,
  seq: z.number().int().nonnegative(),
  messageKind: MessageKindSchema,
  cardKind: WorkflowCardKindSchema.nullable().optional(),
  cardStatus: WorkflowCardStatusSchema.nullable().optional(),
  authorType: MessageAuthorTypeSchema,
  authorDisplayName: z.string().nullable().optional(),
  createdAt: IsoDateTimeSchema,
  snippet: z.string(),
  score: z.number(),
  matchReasons: z.array(z.string()).optional(),
});
export type RequirementGroupSearchHit = z.infer<
  typeof RequirementGroupSearchHitSchema
>;

export const SearchRequirementGroupResponseSchema = z.object({
  requirementId: IdSchema,
  requirementCode: z.string().min(1),
  groupSessionId: IdSchema,
  totalMessages: z.number().int().nonnegative(),
  latestMessageSeq: z.number().int().nonnegative(),
  hits: z.array(RequirementGroupSearchHitSchema),
});
export type SearchRequirementGroupResponse = z.infer<
  typeof SearchRequirementGroupResponseSchema
>;

export const RequirementGroupContextResponseSchema = z.object({
  requirement: RequirementSchema,
  groupSession: SessionSchema,
  bot: RequirementGroupBotProfileSchema,
  messages: z.array(MessageSchema),
  latestMessageSeq: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  activeCards: z.array(MessageSchema).default([]),
  sessions: z.array(SessionSchema).default([]),
  renderedContextMarkdown: z.string().default(''),
});
export type RequirementGroupContextResponse = z.infer<
  typeof RequirementGroupContextResponseSchema
>;

export const ResolveGroupCardActionRequestSchema = z.object({
  stageId: IdSchema.optional(),
  action: z.enum(['apply', 'ignore', 'resolve']),
  sessionId: IdSchema.nullable().optional(),
  note: z.string().max(4000).optional(),
});
export type ResolveGroupCardActionRequest = z.infer<
  typeof ResolveGroupCardActionRequestSchema
>;
export type ResolveGroupCardActionRequestInput = z.input<
  typeof ResolveGroupCardActionRequestSchema
>;

export const ResolveGroupCardActionResponseSchema = z.object({
  message: MessageSchema,
  transitionMessage: MessageSchema.nullable().optional(),
  requirement: RequirementSchema,
  stage: RequirementStageSchema.nullable().optional(),
  handoff: StageHandoffSchema.nullable().optional(),
  notifications: z.array(RequirementNotificationSchema).default([]),
  unreadCount: z.number().int().nonnegative(),
});
export type ResolveGroupCardActionResponse = z.infer<
  typeof ResolveGroupCardActionResponseSchema
>;

export const ReviewReworkRequestSchema = z.object({
  decision: z.enum(['accept', 'return']),
  note: z.string().trim().max(4000).optional(),
}).refine((value) => value.decision !== 'return' || Boolean(value.note), { path: ['note'] });
export type ReviewReworkRequest = z.infer<typeof ReviewReworkRequestSchema>;

// Legacy clients may still send true. A handoff never writes to memory.
const syncToMemory = z.boolean().default(false).transform(() => false as const);

export const SubmitStageHandoffRequestSchema = z.object({
  /** Confirm a suggestion against the requirement snapshot reviewed by the sender. */
  expectedRequirementUpdatedAt: IsoDateTimeSchema.optional(),
  /** Finish and start the uniquely eligible next stage owned by this same person. */
  continueToStageId: IdSchema.optional(),
  targetMode: z.enum(['auto', 'none', 'selected']).optional(),
  /** Omit for an unambiguous single reply. [] explicitly closes no requests. */
  replyToHandoffIds: z.array(IdSchema).max(100).optional(),
  /** `stage_complete`: the stage to notify. Only an explicit continuation starts it. */
  toStageId: IdSchema.nullable().optional(),
  /** `contract_change`: one or more stages that must apply / ignore the change. */
  toStageIds: z.array(IdSchema).max(30).optional(),
  handoffKind: StageHandoffKindSchema.optional(),
  /** @deprecated Use `handoffKind: 'contract_change'`. */
  syncOnly: z.boolean().default(false),
  markdownContent: z.string().trim().min(1).max(100000),
  gitRefs: z.array(StageHandoffGitRefSchema).max(50).default([]),
  generatedByAgentKind: AgentKindSchema.nullable().optional(),
  syncToMemory,
});

/** Resolve the effective handoff kind (handles the legacy `syncOnly` alias). */
export function resolveHandoffKind(
  body: Pick<SubmitStageHandoffRequestInput, 'handoffKind' | 'syncOnly'>,
): StageHandoffKind {
  if (body.handoffKind) return body.handoffKind;
  return body.syncOnly ? 'contract_change' : 'stage_complete';
}

export const DispatchStageTaskItemSchema = z.object({
  toStageId: IdSchema,
  markdownContent: z.string().trim().min(1).max(100000),
});
export type DispatchStageTaskItem = z.infer<typeof DispatchStageTaskItemSchema>;

export const DispatchStageTasksRequestSchema = z.object({
  expectedRequirementUpdatedAt: IsoDateTimeSchema.optional(),
  kind: StageDispatchKindSchema.default('task_dispatch'),
  items: z.array(DispatchStageTaskItemSchema).min(1).max(30),
  gitRefs: z.array(StageHandoffGitRefSchema).max(50).default([]),
  generatedByAgentKind: AgentKindSchema.nullable().optional(),
  syncToMemory,
});
export type DispatchStageTasksRequest = z.infer<
  typeof DispatchStageTasksRequestSchema
>;
export type DispatchStageTasksRequestInput = z.input<
  typeof DispatchStageTasksRequestSchema
> & { syncToMemory?: false };

export const DispatchStageTasksResponseSchema = z.object({
  requirement: RequirementSchema,
  handoffs: z.array(StageHandoffSchema),
  notifications: z.array(RequirementNotificationSchema).default([]),
  syncMemoryIds: z.array(IdSchema).default([]),
});
export type DispatchStageTasksResponse = z.infer<
  typeof DispatchStageTasksResponseSchema
>;
export type SubmitStageHandoffRequest = z.infer<
  typeof SubmitStageHandoffRequestSchema
>;
export type SubmitStageHandoffRequestInput = z.input<
  typeof SubmitStageHandoffRequestSchema
> & { syncToMemory?: false };

export const SubmitStageHandoffResponseSchema = z.object({
  requirement: RequirementSchema,
  handoff: StageHandoffSchema,
  handoffs: z.array(StageHandoffSchema).optional(),
  notifications: z.array(RequirementNotificationSchema).default([]),
  syncMemoryId: IdSchema.nullable().optional(),
});
export type SubmitStageHandoffResponse = z.infer<
  typeof SubmitStageHandoffResponseSchema
>;

export const UpdateRequirementStageStatusRequestSchema = z.object({
  status: RequirementStageStatusSchema,
});
export type UpdateRequirementStageStatusRequest = z.infer<
  typeof UpdateRequirementStageStatusRequestSchema
>;

export const StartRequirementStageResponseSchema = z.object({
  requirement: RequirementSchema,
  stage: RequirementStageSchema,
  notifications: z.array(RequirementNotificationSchema).default([]),
});
export type StartRequirementStageResponse = z.infer<
  typeof StartRequirementStageResponseSchema
>;

export const ResolveNotificationActionResponseSchema = z.object({
  notification: RequirementNotificationSchema,
  requirement: RequirementSchema.nullable().optional(),
  stage: RequirementStageSchema.nullable().optional(),
  handoff: StageHandoffSchema.nullable().optional(),
  unreadCount: z.number().int().nonnegative(),
});
export type ResolveNotificationActionResponse = z.infer<
  typeof ResolveNotificationActionResponseSchema
>;

export const PromoteSessionToRequirementRequestSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  departmentId: IdSchema.nullable().optional(),
  sprintId: IdSchema.nullable().optional(),
  dueDate: RequirementDueDateSchema,
  prdContent: z.string().max(100000).optional(),
  prdLinks: z.array(PrdLinkSchema).max(30).optional(),
  priority: RequirementPrioritySchema.default('medium'),
  currentStageName: z.string().trim().min(1).max(100).default('开发'),
  nextStageName: z.string().trim().min(1).max(100).default('验收'),
  nextAssigneeUserId: IdSchema.nullable().optional(),
  handoffMarkdown: z.string().max(100000).optional(),
  gitRefs: z.array(StageHandoffGitRefSchema).max(50).default([]),
  /**
   * Status of the promoted (current) stage:
   * - `done`   → finished, next stage receives a normal handoff (`handoff_received`)
   * - `active` → I keep working; next stage receives a contract change to apply
   */
  currentStageStatus: z.enum(['active', 'done']).optional(),
  /** @deprecated Use `currentStageStatus: 'active'`. */
  syncOnly: z.boolean().default(false),
  generatedByAgentKind: AgentKindSchema.nullable().optional(),
});
export type PromoteSessionToRequirementRequest = z.infer<
  typeof PromoteSessionToRequirementRequestSchema
>;
export type PromoteSessionToRequirementRequestInput = z.input<
  typeof PromoteSessionToRequirementRequestSchema
>;

export const PromoteSessionToRequirementResponseSchema = z.object({
  requirement: RequirementSchema,
  session: SessionSchema,
  handoff: StageHandoffSchema.nullable().optional(),
  notifications: z.array(RequirementNotificationSchema).default([]),
});
export type PromoteSessionToRequirementResponse = z.infer<
  typeof PromoteSessionToRequirementResponseSchema
>;

export const RequirementSyncQuerySchema = z.object({
  since: IsoDateTimeSchema.optional(),
  sprintId: IdSchema.optional(),
  includeArchived: QueryBooleanSchema.optional(),
});
export type RequirementSyncQuery = z.infer<typeof RequirementSyncQuerySchema>;

export const RequirementSyncResponseSchema = z.object({
  syncedAt: IsoDateTimeSchema,
  sprintDepartments: z.array(SprintDepartmentSchema).default([]),
  activeSprint: SprintSchema.nullable(),
  sprints: z.array(SprintSchema),
  requirements: z.array(RequirementSchema),
  myRequirements: z.array(RequirementSchema),
  unreadNotifications: z.array(RequirementNotificationSchema),
  unreadCount: z.number().int().nonnegative(),
});
export type RequirementSyncResponse = z.infer<
  typeof RequirementSyncResponseSchema
>;

// ============================================================
// Requirement Flow Templates (Editable Starter Templates + Custom)
// ============================================================

export const RequirementTemplateStageDefSchema = z.object({
  assigneeFromOwner: z.boolean().optional(),
  dependsOnPositions: z.array(z.number().int().nonnegative()).max(29).optional(),
  name: z.string().trim().min(1).max(120),
  stepIndex: z.number().int().nonnegative().default(0),
  assigneeUserId: IdSchema.nullable().optional(),
  assigneeUserIds: z.array(IdSchema).max(20).optional(),
  mandatorySkillIds: z.array(IdSchema).default([]),
  handoffPromptHint: z.string().max(1000).nullable().optional(),
});
export type RequirementTemplateStageDef = z.infer<
  typeof RequirementTemplateStageDefSchema
>;
export type RequirementTemplateStageDefInput = z.input<
  typeof RequirementTemplateStageDefSchema
>;

export const RequirementTemplateSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  name: z.string().min(1).max(120),
  description: z.string().max(2000).nullable().optional(),
  stages: z.array(RequirementTemplateStageDefSchema).default([]),
  createdByUserId: IdSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type RequirementTemplate = z.infer<typeof RequirementTemplateSchema>;

export const CreateRequirementTemplateRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).nullable().optional(),
  stages: z.array(RequirementTemplateStageDefSchema).min(1).max(30),
});
export type CreateRequirementTemplateRequest = z.infer<
  typeof CreateRequirementTemplateRequestSchema
>;
export type CreateRequirementTemplateRequestInput = z.input<
  typeof CreateRequirementTemplateRequestSchema
>;

export const UpdateRequirementTemplateRequestSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  stages: z.array(RequirementTemplateStageDefSchema).min(1).max(30).optional(),
});
export type UpdateRequirementTemplateRequest = z.infer<
  typeof UpdateRequirementTemplateRequestSchema
>;
export type UpdateRequirementTemplateRequestInput = z.input<
  typeof UpdateRequirementTemplateRequestSchema
>;

export const RequirementTemplateResponseSchema = z.object({
  template: RequirementTemplateSchema,
});
export type RequirementTemplateResponse = z.infer<
  typeof RequirementTemplateResponseSchema
>;

export const RequirementTemplateListResponseSchema = z.object({
  templates: z.array(RequirementTemplateSchema),
});
export type RequirementTemplateListResponse = z.infer<
  typeof RequirementTemplateListResponseSchema
>;
