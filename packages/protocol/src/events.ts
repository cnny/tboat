import { z } from 'zod';
import { AgentKindSchema, IdSchema, IsoDateTimeSchema } from './common.js';
import { MessageSchema, RunSchema, SessionSchema } from './sessions.js';

const RunEventBaseSchema = z.object({
  runId: IdSchema,
  sessionId: IdSchema,
  seq: z.number().int().nonnegative().optional(),
  timestamp: IsoDateTimeSchema,
});

export const TurnStartedEventSchema = RunEventBaseSchema.extend({
  type: z.literal('turn_started'),
  nodeId: IdSchema.optional(),
  agentKind: AgentKindSchema,
  externalSessionRef: z.string().nullable().optional(),
});
export type TurnStartedEvent = z.infer<typeof TurnStartedEventSchema>;

export const ThinkingEventSchema = RunEventBaseSchema.extend({
  type: z.literal('thinking'),
  text: z.string(),
});
export type ThinkingEvent = z.infer<typeof ThinkingEventSchema>;

export const TextDeltaEventSchema = RunEventBaseSchema.extend({
  type: z.literal('text_delta'),
  delta: z.string(),
});
export type TextDeltaEvent = z.infer<typeof TextDeltaEventSchema>;

export const ToolCallEventSchema = RunEventBaseSchema.extend({
  type: z.literal('tool_call'),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  args: z.unknown().optional(),
  summary: z.string().optional(),
});
export type ToolCallEvent = z.infer<typeof ToolCallEventSchema>;

export const ToolResultEventSchema = RunEventBaseSchema.extend({
  type: z.literal('tool_result'),
  toolCallId: z.string().min(1),
  toolName: z.string().optional(),
  ok: z.boolean(),
  output: z.string().optional(),
  summary: z.string().optional(),
});
export type ToolResultEvent = z.infer<typeof ToolResultEventSchema>;

export const ApprovalRequestEventSchema = RunEventBaseSchema.extend({
  type: z.literal('approval_request'),
  approvalId: IdSchema,
  actionType: z.string().min(1),
  summary: z.string().min(1),
  command: z.string().nullable().optional(),
  filePath: z.string().nullable().optional(),
  riskLevel: z.enum(['low', 'medium', 'high']).default('medium'),
});
export type ApprovalRequestEvent = z.infer<typeof ApprovalRequestEventSchema>;

export const ApprovalResolvedEventSchema = RunEventBaseSchema.extend({
  type: z.literal('approval_resolved'),
  approvalId: IdSchema,
  decision: z.enum(['approved', 'denied']),
  decidedByUserId: IdSchema.nullable().optional(),
  reason: z.string().nullable().optional(),
});
export type ApprovalResolvedEvent = z.infer<typeof ApprovalResolvedEventSchema>;

export const DiffFileEntrySchema = z.object({
  path: z.string().min(1),
  status: z.enum(['added', 'modified', 'deleted', 'renamed']),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
});
export type DiffFileEntry = z.infer<typeof DiffFileEntrySchema>;

export const DiffSummaryEventSchema = RunEventBaseSchema.extend({
  type: z.literal('diff_summary'),
  files: z.array(DiffFileEntrySchema).default([]),
  summary: z.string().optional(),
});
export type DiffSummaryEvent = z.infer<typeof DiffSummaryEventSchema>;

export const SubagentSummarySchema = z.object({
  id: z.string().min(1),
  source: z.enum(['native', 'tboat']).optional(),
  parentSubagentId: z.string().min(1).nullable().optional(),
  agentKind: AgentKindSchema.optional(),
  title: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  role: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  cwd: z.string().nullable().optional(),
  status: z.string().min(1).optional(),
  message: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  startedAt: IsoDateTimeSchema.optional(),
  updatedAt: IsoDateTimeSchema.optional(),
});
export type SubagentSummary = z.infer<typeof SubagentSummarySchema>;

export const SubagentUpdatedEventSchema = RunEventBaseSchema.extend({
  type: z.literal('subagent_updated'),
  agent: SubagentSummarySchema,
});
export type SubagentUpdatedEvent = z.infer<typeof SubagentUpdatedEventSchema>;

export const TurnCompletedEventSchema = RunEventBaseSchema.extend({
  type: z.literal('turn_completed'),
  finalText: z.string(),
  externalSessionRef: z.string().nullable().optional(),
  toolActivityCount: z.number().int().nonnegative().default(0),
  durationMs: z.number().int().nonnegative().optional(),
});
export type TurnCompletedEvent = z.infer<typeof TurnCompletedEventSchema>;

export const TurnFailedEventSchema = RunEventBaseSchema.extend({
  type: z.literal('turn_failed'),
  error: z.string().min(1),
  code: z.string().optional(),
  recoverable: z.boolean().default(false),
});
export type TurnFailedEvent = z.infer<typeof TurnFailedEventSchema>;

export const CanonicalRunEventSchema = z.discriminatedUnion('type', [
  TurnStartedEventSchema,
  ThinkingEventSchema,
  TextDeltaEventSchema,
  ToolCallEventSchema,
  ToolResultEventSchema,
  ApprovalRequestEventSchema,
  ApprovalResolvedEventSchema,
  DiffSummaryEventSchema,
  SubagentUpdatedEventSchema,
  TurnCompletedEventSchema,
  TurnFailedEventSchema,
]);
export type CanonicalRunEvent = z.infer<typeof CanonicalRunEventSchema>;
export type CanonicalRunEventType = CanonicalRunEvent['type'];

export const SessionSseEventSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('message_created'),
    message: MessageSchema,
  }),
  z.object({
    kind: z.literal('message_updated'),
    message: MessageSchema,
  }),
  z.object({
    kind: z.literal('run_event'),
    event: CanonicalRunEventSchema,
  }),
  z.object({
    kind: z.literal('run_status'),
    run: RunSchema,
  }),
  z.object({
    kind: z.literal('session_updated'),
    session: SessionSchema,
  }),
  z.object({
    kind: z.literal('presence'),
    sessionId: IdSchema,
    onlineUserIds: z.array(IdSchema),
  }),
  z.object({
    kind: z.literal('heartbeat'),
    timestamp: IsoDateTimeSchema,
  }),
]);
export type SessionSseEvent = z.infer<typeof SessionSseEventSchema>;
