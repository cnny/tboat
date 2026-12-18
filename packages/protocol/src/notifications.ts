import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, QueryBooleanSchema } from './common.js';
import { MessageSchema, SessionMemberSchema } from './sessions.js';

export const RequirementNotificationKindSchema = z.enum([
  'stage_assigned',
  'stage_activated',
  'handoff_received',
  'handoff_synced',
  'contract_change',
  'task_dispatched',
  'stage_rework',
  'requirement_updated',
  'group_mention',
]);
export type RequirementNotificationKind = z.infer<
  typeof RequirementNotificationKindSchema
>;

export const NotificationActionStatusSchema = z.enum([
  'none',
  'pending',
  'applied',
  'ignored',
]);
export type NotificationActionStatus = z.infer<
  typeof NotificationActionStatusSchema
>;

export const RequirementNotificationSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  recipientUserId: IdSchema,
  actorUserId: IdSchema.nullable().optional(),
  actorDisplayName: z.string().nullable().optional(),
  requirementId: IdSchema.nullable().optional(),
  requirementCode: z.string().nullable().optional(),
  requirementTitle: z.string().nullable().optional(),
  stageId: IdSchema.nullable().optional(),
  stageName: z.string().nullable().optional(),
  handoffId: IdSchema.nullable().optional(),
  kind: RequirementNotificationKindSchema,
  title: z.string().min(1),
  body: z.string().default(''),
  payload: z.record(z.unknown()).default({}),
  actionStatus: NotificationActionStatusSchema.default('none'),
  actedAt: IsoDateTimeSchema.nullable().optional(),
  readAt: IsoDateTimeSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
});
export type RequirementNotification = z.infer<
  typeof RequirementNotificationSchema
>;

export const NotificationListQuerySchema = z.object({
  teamId: IdSchema.optional(),
  unreadOnly: QueryBooleanSchema.optional(),
  since: IsoDateTimeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type NotificationListQuery = z.infer<typeof NotificationListQuerySchema>;

export const NotificationListResponseSchema = z.object({
  notifications: z.array(RequirementNotificationSchema),
  unreadCount: z.number().int().nonnegative(),
  syncedAt: IsoDateTimeSchema,
});
export type NotificationListResponse = z.infer<
  typeof NotificationListResponseSchema
>;

export const MarkNotificationReadResponseSchema = z.object({
  notification: RequirementNotificationSchema,
  unreadCount: z.number().int().nonnegative(),
});
export type MarkNotificationReadResponse = z.infer<
  typeof MarkNotificationReadResponseSchema
>;

export const MarkAllNotificationsReadRequestSchema = z.object({
  teamId: IdSchema.optional(),
});
export type MarkAllNotificationsReadRequest = z.infer<
  typeof MarkAllNotificationsReadRequestSchema
>;

export const MarkAllNotificationsReadResponseSchema = z.object({
  ok: z.literal(true),
  markedCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
});
export type MarkAllNotificationsReadResponse = z.infer<
  typeof MarkAllNotificationsReadResponseSchema
>;

export const ResolveNotificationActionRequestSchema = z.object({
  action: z.enum(['apply', 'ignore']),
  sessionId: IdSchema.nullable().optional(),
});
export type ResolveNotificationActionRequest = z.infer<
  typeof ResolveNotificationActionRequestSchema
>;
export type ResolveNotificationActionRequestInput = z.input<
  typeof ResolveNotificationActionRequestSchema
>;

export const WsRequirementUpdateActionSchema = z.enum([
  'created',
  'updated',
  'deleted',
  'stages_updated',
  'stage_started',
  'stage_blocked',
  'stage_unblocked',
  'handoff_submitted',
  'handoff_synced',
  'contract_change_pushed',
  'contract_change_applied',
  'task_dispatched',
  'stage_rework',
  'stage_skipped',
  'stage_restored',
  'card_resolved',
  'requirement_canceled',
  'requirement_reopened',
]);
export type WsRequirementUpdateAction = z.infer<
  typeof WsRequirementUpdateActionSchema
>;

// Transient presence for an existing human message. No model output is shared.
const BotReplyActivitySchema = z.object({
  type: z.literal('requirement_bot_activity'),
  replyToMessageId: IdSchema,
  running: z.boolean(),
});

export const WsNotificationEventSchema = z.discriminatedUnion('type', [
  BotReplyActivitySchema.extend({ teamId: IdSchema }),
  z.object({
    type: z.literal('knowledge_changed'),
    teamId: IdSchema,
    resource: z.enum(['memory', 'skill', 'both']),
    urgent: z.boolean().optional(),
    action: z.string().optional(),
  }),
  z.object({
    type: z.literal('notification_created'),
    notification: RequirementNotificationSchema,
    unreadCount: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('sprint_updated'),
    teamId: IdSchema,
    sprintId: IdSchema,
  }),
  z.object({
    type: z.literal('requirement_updated'),
    teamId: IdSchema,
    requirementId: IdSchema,
    requirementCode: z.string().nullable().optional(),
    sprintId: IdSchema.nullable().optional(),
    boardStatus: z
      .enum(['todo', 'in_progress', 'blocked', 'done', 'canceled'])
      .nullable()
      .optional(),
    action: WsRequirementUpdateActionSchema,
    document: z.object({ handoffId: IdSchema, authorId: IdSchema }).optional(),
    updatedAt: IsoDateTimeSchema,
  }),
  z.object({
    type: z.literal('requirement_group_message'),
    teamId: IdSchema,
    requirementId: IdSchema,
    requirementCode: z.string().nullable().optional(),
    groupSessionId: IdSchema,
    message: MessageSchema,
    mentionedMe: z.boolean().default(false),
    isUpdate: z.boolean().default(false),
  }),
  z.object({
    type: z.literal('requirement_group_members_updated'),
    teamId: IdSchema,
    requirementId: IdSchema,
    groupSessionId: IdSchema,
    members: z.array(SessionMemberSchema),
    addedUserIds: z.array(IdSchema).default([]),
    removedUserIds: z.array(IdSchema).default([]),
    actorUserId: IdSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal('notifications_read'),
    teamId: IdSchema,
    notificationIds: z.array(IdSchema).default([]),
    all: z.boolean().default(false),
    unreadCount: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('pong'),
    timestamp: IsoDateTimeSchema,
  }),
  z.object({
    type: z.literal('session_revoked'),
    teamId: IdSchema,
    reason: z.string().optional(),
  }),
]);
export type WsNotificationEvent = z.infer<typeof WsNotificationEventSchema>;

export const WsNotificationClientMessageSchema = z.discriminatedUnion('type', [
  BotReplyActivitySchema,
  z.object({
    type: z.literal('ping'),
  }),
  z.object({
    type: z.literal('subscribe'),
    teamId: IdSchema,
  }),
]);
export type WsNotificationClientMessage = z.infer<
  typeof WsNotificationClientMessageSchema
>;
