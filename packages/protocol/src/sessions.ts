import { z } from 'zod';
import {
  AgentKindSchema,
  IdSchema,
  IsoDateTimeSchema,
  REQUIREMENT_BOT_ID,
  ReasoningEffortSchema,
  TeamRoleSchema,
} from './common.js';

export const SessionModeSchema = z.enum(['direct', 'group']);
export type SessionMode = z.infer<typeof SessionModeSchema>;

export const SessionKindSchema = z.enum(['standard', 'requirement_group']);
export type SessionKind = z.infer<typeof SessionKindSchema>;

export const SessionTriggerModeSchema = z.enum(['auto', 'mention_only']);
export type SessionTriggerMode = z.infer<typeof SessionTriggerModeSchema>;

export const SessionStatusSchema = z.enum(['active', 'archived']);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const SessionExecutionModeSchema = z.enum([
  'distributed_local',
  'node_dispatch',
]);
export type SessionExecutionMode = z.infer<typeof SessionExecutionModeSchema>;

export const SessionMemberLockReasonSchema = z.enum([
  'creator',
  'owner',
  'stage_assignee',
]);
export type SessionMemberLockReason = z.infer<
  typeof SessionMemberLockReasonSchema
>;

export const SessionMemberSchema = z.object({
  id: IdSchema,
  sessionId: IdSchema,
  userId: IdSchema,
  displayName: z.string().min(1),
  email: z.string().email(),
  role: TeamRoleSchema,
  locked: z.boolean().optional(),
  lockReason: SessionMemberLockReasonSchema.nullable().optional(),
  joinedAt: IsoDateTimeSchema,
  leftAt: IsoDateTimeSchema.nullable().optional(),
});
export type SessionMember = z.infer<typeof SessionMemberSchema>;

export const SessionMembershipIntervalSchema = z.object({
  id: IdSchema,
  sessionId: IdSchema,
  userId: IdSchema,
  joinedAt: IsoDateTimeSchema,
  leftAt: IsoDateTimeSchema.nullable().optional(),
});
export type SessionMembershipInterval = z.infer<
  typeof SessionMembershipIntervalSchema
>;

export const SessionSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  taskId: IdSchema.nullable().optional(),
  requirementId: IdSchema.nullable().optional(),
  requirementStageId: IdSchema.nullable().optional(),
  tabOrder: z.number().int().nonnegative().optional(),
  projectId: IdSchema.nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  title: z.string().min(1),
  mode: SessionModeSchema,
  sessionKind: SessionKindSchema.optional(),
  pinned: z.boolean().optional(),
  triggerMode: SessionTriggerModeSchema,
  executionMode: SessionExecutionModeSchema.optional(),
  status: SessionStatusSchema.default('active'),
  createdByUserId: IdSchema,
  activeNodeId: IdSchema.nullable().optional(),
  activeNodeName: z.string().nullable().optional(),
  activeAgentKind: AgentKindSchema,
  modelId: z.string().nullable().optional(),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  workspacePath: z.string().nullable().optional(),
  externalSessionRef: z.string().nullable().optional(),
  privateKnowledgeAllowed: z.boolean().default(true),
  latestMessageSeq: z.number().int().nonnegative().optional(),
  memberCount: z.number().int().nonnegative().optional(),
  members: z.array(SessionMemberSchema).optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Session = z.infer<typeof SessionSchema>;

export const CreateSessionRequestSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  teamId: IdSchema.optional(),
  taskId: IdSchema.nullable().optional(),
  requirementId: IdSchema.nullable().optional(),
  requirementStageId: IdSchema.nullable().optional(),
  tabOrder: z.number().int().nonnegative().optional(),
  projectId: IdSchema.nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  activeNodeId: IdSchema.nullable().optional(),
  activeAgentKind: AgentKindSchema.default('codex'),
  modelId: z.string().max(120).nullable().optional(),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  workspacePath: z.string().max(1000).optional(),
  mode: SessionModeSchema.default('direct'),
  triggerMode: SessionTriggerModeSchema.optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const UpdateSessionRequestSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  triggerMode: SessionTriggerModeSchema.optional(),
  status: SessionStatusSchema.optional(),
  requirementId: IdSchema.nullable().optional(),
  requirementStageId: IdSchema.nullable().optional(),
  tabOrder: z.number().int().nonnegative().optional(),
  projectId: IdSchema.nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  modelId: z.string().max(120).nullable().optional(),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
});
export type UpdateSessionRequest = z.infer<typeof UpdateSessionRequestSchema>;

export const AddSessionMembersRequestSchema = z.object({
  userIds: z.array(IdSchema).min(1),
  triggerMode: SessionTriggerModeSchema.optional(),
});
export type AddSessionMembersRequest = z.infer<
  typeof AddSessionMembersRequestSchema
>;

export const MessageAuthorTypeSchema = z.enum(['human', 'agent', 'system']);
export type MessageAuthorType = z.infer<typeof MessageAuthorTypeSchema>;

export const MessageKindSchema = z.enum([
  'chat',
  'status_transition',
  'workflow_card',
  'bot_reply',
  'system',
]);
export type MessageKind = z.infer<typeof MessageKindSchema>;

export const MessageMentionTargetSchema = z.object({
  kind: z.enum(['user', 'bot']),
  userId: IdSchema.nullable().optional(),
  displayName: z.string().min(1),
  handle: z.string().nullable().optional(),
});
export type MessageMentionTarget = z.infer<typeof MessageMentionTargetSchema>;

export const RequirementTransitionKindSchema = z.enum([
  'requirement_created',
  'stage_started',
  'stage_reopened',
  'stage_completed',
  'stage_skipped',
  'stage_restored',
  'stage_blocked',
  'stage_unblocked',
  'stage_status_changed',
  'prd_updated',
  'stages_updated',
  'card_resolved',
  'requirement_updated',
  'requirement_canceled',
  'requirement_reopened',
]);
export type RequirementTransitionKind = z.infer<
  typeof RequirementTransitionKindSchema
>;

export const RequirementTransitionPayloadSchema = z.object({
  transitionKind: RequirementTransitionKindSchema,
  requirementId: IdSchema,
  requirementCode: z.string().min(1),
  requirementTitle: z.string().optional(),
  stageId: IdSchema.nullable().optional(),
  stageName: z.string().nullable().optional(),
  command: z.string().nullable().optional(),
  previousStageStatus: z.string().nullable().optional(),
  nextStageStatus: z.string().nullable().optional(),
  previousBoardStatus: z.string().nullable().optional(),
  nextBoardStatus: z.string().nullable().optional(),
  handoffId: IdSchema.nullable().optional(),
  cardMessageId: IdSchema.nullable().optional(),
  cardAction: z.enum(['apply', 'ignore', 'resolve']).nullable().optional(),
  actorUserId: IdSchema.nullable().optional(),
  actorDisplayName: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  actedOnBehalfOf: z.array(z.string()).optional(),
  resolvedCount: z.number().int().nonnegative().optional(),
  totalRecipients: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
});
export type RequirementTransitionPayload = z.infer<
  typeof RequirementTransitionPayloadSchema
>;

export const WorkflowCardKindSchema = z.enum([
  'handoff',
  'task_dispatch',
  'rework',
  'contract_change',
]);
export type WorkflowCardKind = z.infer<typeof WorkflowCardKindSchema>;

export const WorkflowCardStatusSchema = z.enum([
  'pending',
  'in_progress',
  'resolved',
  'ignored',
]);
export type WorkflowCardStatus = z.infer<typeof WorkflowCardStatusSchema>;

export const WorkflowCardGitRefSchema = z.object({
  branch: z.string().min(1),
  commitSha: z.string().nullable().optional(),
  changedFiles: z.array(z.string()).default([]),
});
export type WorkflowCardGitRef = z.infer<typeof WorkflowCardGitRefSchema>;

export const WorkflowCardPayloadSchema = z.object({
  cardKind: WorkflowCardKindSchema,
  status: WorkflowCardStatusSchema.default('pending'),
  requirementId: IdSchema,
  requirementCode: z.string().min(1),
  requirementTitle: z.string().optional(),
  handoffId: IdSchema.nullable().optional(),
  notificationIds: z.array(IdSchema).default([]),
  fromStageId: IdSchema.nullable().optional(),
  fromStageName: z.string().nullable().optional(),
  toStageId: IdSchema.nullable().optional(),
  toStageName: z.string().nullable().optional(),
  toStageIds: z.array(IdSchema).optional(),
  toStageNames: z.array(z.string()).optional(),
  targetUserIds: z.array(IdSchema).default([]),
  targetDisplayNames: z.array(z.string()).default([]),
  /** One recipient can own several targets on a single parallel handoff. */
  stageRecipientStatuses: z.record(z.string(), z.record(z.string(), WorkflowCardStatusSchema)).optional(),
  handoffIdsByStage: z.record(z.string(), IdSchema).optional(),
  recipientStatuses: z.record(z.string(), WorkflowCardStatusSchema).optional(),
  resolvedCount: z.number().int().nonnegative().optional(),
  totalRecipients: z.number().int().nonnegative().optional(),
  version: z.number().int().positive().nullable().optional(),
  title: z.string().optional(),
  markdownSummary: z.string().default(''),
  markdownContent: z.string().default(''),
  gitRefs: z.array(WorkflowCardGitRefSchema).default([]),
  resolvedByUserId: IdSchema.nullable().optional(),
  resolvedByDisplayName: z.string().nullable().optional(),
  resolvedAt: IsoDateTimeSchema.nullable().optional(),
  appliedSessionId: IdSchema.nullable().optional(),
  resolutionNote: z.string().nullable().optional(),
});
export type WorkflowCardPayload = z.infer<typeof WorkflowCardPayloadSchema>;

/** Targets owned by the viewer at dispatch time, even if assignments later change. */
export function getCardRecipientStageIds(card: WorkflowCardPayload, userId: string): string[] {
  const ids = card.toStageIds?.length ? card.toStageIds : card.toStageId ? [card.toStageId] : [];
  return ids.filter((id) => card.stageRecipientStatuses
    ? Object.hasOwn(card.stageRecipientStatuses[id] ?? {}, userId)
    : card.targetUserIds.includes(userId));
}

export const BotActionTypeSchema = z.enum([
  'create_session',
  'send_to_session',
  'focus_session',
  'workflow_stage_action',
]);
export type BotActionType = z.infer<typeof BotActionTypeSchema>;

export const BotActionStatusSchema = z.enum([
  'executed',
  'queued',
  'needs_confirmation',
  'failed',
  'cancelled',
]);
export type BotActionStatus = z.infer<typeof BotActionStatusSchema>;

export const BotActionItemSchema = z.object({
  id: IdSchema,
  type: BotActionTypeSchema,
  status: BotActionStatusSchema,
  summary: z.string(),
  sessionId: z.string().nullable().optional(),
  sessionTitle: z.string().nullable().optional(),
  stageId: IdSchema.nullable().optional(),
  stageName: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  confirmationPayload: z.record(z.unknown()).nullable().optional(),
});
export type BotActionItem = z.infer<typeof BotActionItemSchema>;

export const BotActionPayloadSchema = z.object({
  botId: z.string().default(REQUIREMENT_BOT_ID),
  botName: z.string().default('TBoat 助手'),
  replyToMessageId: IdSchema.nullable().optional(),
  replyToSeq: z.number().int().nonnegative().nullable().optional(),
  actions: z.array(BotActionItemSchema).default([]),
});
export type BotActionPayload = z.infer<typeof BotActionPayloadSchema>;

/** One level of public group content, retained even when the original leaves the history window. */
export const GroupReplyReferenceSchema = z.object({
  id: IdSchema,
  seq: z.number().int().nonnegative().optional(),
  authorType: MessageAuthorTypeSchema,
  authorDisplayName: z.string().nullable().optional(),
  content: z.string(),
});
export type GroupReplyReference = z.infer<typeof GroupReplyReferenceSchema>;

export const MessageSchema = z.object({
  id: IdSchema,
  sessionId: IdSchema,
  /** Monotonic per-session sequence number (1, 2, 3, ...) used for distributed group chat delta cursors */
  seq: z.number().int().nonnegative().optional(),
  runId: IdSchema.nullable().optional(),
  authorType: MessageAuthorTypeSchema,
  authorUserId: IdSchema.nullable().optional(),
  authorDisplayName: z.string().nullable().optional(),
  authorRole: TeamRoleSchema.nullable().optional(),
  agentKind: AgentKindSchema.nullable().optional(),
  /** For distributed local agent replies: user whose local Desktop agent produced this reply */
  invokedByUserId: IdSchema.nullable().optional(),
  invokedByDisplayName: z.string().nullable().optional(),
  sourceNodeId: IdSchema.nullable().optional(),
  compactSummary: z.string().nullable().optional(),
  content: z.string(),
  mentions: z.array(z.string()).default([]),
  messageKind: MessageKindSchema.optional(),
  mentionedUserIds: z.array(IdSchema).optional(),
  mentionTargets: z.array(MessageMentionTargetSchema).optional(),
  transitionPayload: RequirementTransitionPayloadSchema.nullable().optional(),
  cardPayload: WorkflowCardPayloadSchema.nullable().optional(),
  botAction: BotActionPayloadSchema.nullable().optional(),
  metadata: z.object({
    replyTo: GroupReplyReferenceSchema.optional(),
  }).catchall(z.unknown()).default({}),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema.optional(),
});
export type Message = z.infer<typeof MessageSchema>;

export function groupReplyReference(
  message: Pick<Message, 'id' | 'seq' | 'authorType' | 'authorDisplayName' | 'content' | 'cardPayload' | 'botAction'>,
): GroupReplyReference {
  const text = (message.cardPayload?.markdownContent || message.cardPayload?.markdownSummary || message.content).trim();
  return {
    id: message.id,
    seq: message.seq,
    authorType: message.authorType,
    authorDisplayName: message.botAction?.botName || message.authorDisplayName,
    content: text.length > 1200 ? `${text.slice(0, 1199).trimEnd()}…` : text,
  };
}

export const PostMessageRequestSchema = z.object({
  content: z.string().min(1).max(50000),
  replyToMessageId: IdSchema.optional(),
  agentKind: AgentKindSchema.optional(),
  mentionedUserIds: z.array(IdSchema).max(50).optional(),
  mentionTargets: z.array(MessageMentionTargetSchema).max(50).optional(),
});
export type PostMessageRequest = z.infer<typeof PostMessageRequestSchema>;

/**
 * Distributed Group Chat: each member's local Desktop executes their OWN local agent
 * on their persistent thread (appending only delta messages > lastSyncedMessageSeq)
 * and posts ONLY the compact reply (no thinking/tool logs) back to the group.
 */
export const PostAgentReplyRequestSchema = z.object({
  content: z.string().min(1).max(50000),
  agentKind: AgentKindSchema,
  modelId: z.string().max(120).nullable().optional(),
  nodeId: IdSchema.nullable().optional(),
  externalThreadId: z.string().max(255).nullable().optional(),
  replyToSeq: z.number().int().nonnegative().nullable().optional(),
  replyToMessageId: IdSchema.nullable().optional(),
  lastSyncedMessageSeq: z.number().int().nonnegative().optional(),
  compactSummary: z.string().max(4000).nullable().optional(),
  toolCallCount: z.number().int().nonnegative().optional(),
  messageKind: z.enum(['chat', 'bot_reply']).optional(),
  authorDisplayName: z.string().trim().min(1).max(120).optional(),
  mentionedUserIds: z.array(IdSchema).max(50).optional(),
  mentionTargets: z.array(MessageMentionTargetSchema).max(50).optional(),
  botAction: BotActionPayloadSchema.nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
});
export type PostAgentReplyRequest = z.infer<typeof PostAgentReplyRequestSchema>;

export const PostAgentReplyResponseSchema = z.object({
  message: MessageSchema,
  latestMessageSeq: z.number().int().nonnegative(),
});
export type PostAgentReplyResponse = z.infer<
  typeof PostAgentReplyResponseSchema
>;

export const SessionMessagesQuerySchema = z.object({
  afterSeq: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export type SessionMessagesQuery = z.infer<typeof SessionMessagesQuerySchema>;

export const SessionMessagesResponseSchema = z.object({
  messages: z.array(MessageSchema),
  latestMessageSeq: z.number().int().nonnegative().optional(),
  hasMore: z.boolean().optional(),
});
export type SessionMessagesResponse = z.infer<
  typeof SessionMessagesResponseSchema
>;

export const GroupLocalThreadStateSchema = z.object({
  sessionId: IdSchema,
  teamId: IdSchema,
  agentKind: AgentKindSchema,
  externalThreadId: z.string().nullable().optional(),
  workspacePath: z.string().nullable().optional(),
  projectId: IdSchema.nullable().optional(),
  lastSyncedMessageSeq: z.number().int().nonnegative().default(0),
  updatedAt: IsoDateTimeSchema,
});
export type GroupLocalThreadState = z.infer<typeof GroupLocalThreadStateSchema>;

export const RunStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'cancelled',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunSchema = z.object({
  id: IdSchema,
  sessionId: IdSchema,
  teamId: IdSchema,
  nodeId: IdSchema,
  agentKind: AgentKindSchema,
  triggeredByUserId: IdSchema.nullable().optional(),
  status: RunStatusSchema,
  externalSessionRef: z.string().nullable().optional(),
  finalText: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  toolCallCount: z.number().int().nonnegative().default(0),
  startedAt: IsoDateTimeSchema.nullable().optional(),
  completedAt: IsoDateTimeSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
});
export type Run = z.infer<typeof RunSchema>;

export const PostMessageResponseSchema = z.object({
  message: MessageSchema,
  latestMessageSeq: z.number().int().nonnegative().optional(),
  executionMode: SessionExecutionModeSchema.optional(),
  triggered: z.boolean(),
  botMentioned: z.boolean().optional(),
  run: RunSchema.nullable(),
  jobId: IdSchema.nullable(),
  warning: z.string().optional(),
  code: z.string().optional(),
});
export type PostMessageResponse = z.infer<typeof PostMessageResponseSchema>;

export const ApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'denied',
  'expired',
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalDecisionRequestSchema = z.object({
  decision: z.enum(['approved', 'denied']),
  reason: z.string().max(1000).optional(),
});
export type ApprovalDecisionRequest = z.infer<
  typeof ApprovalDecisionRequestSchema
>;

export const ApprovalRecordSchema = z.object({
  approvalId: IdSchema,
  runId: IdSchema,
  sessionId: IdSchema,
  jobId: IdSchema,
  nodeId: IdSchema,
  hostOwnerUserId: IdSchema,
  actionType: z.string().min(1),
  summary: z.string().min(1),
  command: z.string().nullable().optional(),
  filePath: z.string().nullable().optional(),
  riskLevel: z.enum(['low', 'medium', 'high']).default('medium'),
  status: ApprovalStatusSchema,
  decidedByUserId: IdSchema.nullable().optional(),
  reason: z.string().nullable().optional(),
  createdAt: IsoDateTimeSchema,
  decidedAt: IsoDateTimeSchema.nullable().optional(),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;
