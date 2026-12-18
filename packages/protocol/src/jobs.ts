import { z } from 'zod';
import { AgentKindSchema, IdSchema, IsoDateTimeSchema } from './common.js';
import { CanonicalRunEventSchema } from './events.js';
import { SessionModeSchema } from './sessions.js';

export const DispatchJobTypeSchema = z.enum(['agent_turn']);
export type DispatchJobType = z.infer<typeof DispatchJobTypeSchema>;

export const DispatchJobStatusSchema = z.enum([
  'queued',
  'leased',
  'running',
  'completed',
  'failed',
  'cancelled',
]);
export type DispatchJobStatus = z.infer<typeof DispatchJobStatusSchema>;

export const MandatorySkillRefSchema = z.object({
  id: IdSchema,
  slug: z.string().min(1),
  name: z.string().min(1),
  version: z.number().int().positive(),
  contentHash: z.string().min(1),
  bundleHash: z.string().nullable().optional(),
});
export type MandatorySkillRef = z.infer<typeof MandatorySkillRefSchema>;

export const AgentTurnJobPayloadSchema = z.object({
  runId: IdSchema,
  sessionId: IdSchema,
  teamId: IdSchema,
  taskId: IdSchema.nullable().optional(),
  requirementId: IdSchema.nullable().optional(),
  requirementStageId: IdSchema.nullable().optional(),
  projectId: IdSchema.nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  requestedByUserId: IdSchema.nullable().optional(),
  agentKind: AgentKindSchema,
  workspacePath: z.string().min(1),
  workspaceExplicit: z.boolean().optional(),
  externalSessionRef: z.string().nullable().optional(),
  sessionMode: SessionModeSchema,
  prompt: z.string().min(1),
  mandatorySkills: z.array(MandatorySkillRefSchema).default([]),
  stageName: z.string().nullable().optional(),
  mcpGatewayUrl: z.string().url(),
  mcpAuthToken: z.string().min(1),
  privateKnowledgeAllowed: z.boolean().default(false),
});
export type AgentTurnJobPayload = z.infer<typeof AgentTurnJobPayloadSchema>;

const DispatchJobBaseSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  nodeId: IdSchema,
  status: DispatchJobStatusSchema,
  leaseToken: z.string().nullable().optional(),
  leaseExpiresAt: IsoDateTimeSchema.nullable().optional(),
  attempts: z.number().int().nonnegative().default(0),
  maxAttempts: z.number().int().positive().default(3),
  result: z.record(z.unknown()).nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});

export const AgentTurnDispatchJobSchema = DispatchJobBaseSchema.extend({
  type: z.literal('agent_turn'),
  payload: AgentTurnJobPayloadSchema,
});
export type AgentTurnDispatchJob = z.infer<typeof AgentTurnDispatchJobSchema>;

export const DispatchJobSchema = AgentTurnDispatchJobSchema;
export type DispatchJob = AgentTurnDispatchJob;

export const LeaseJobsRequestSchema = z.object({
  maxJobs: z.number().int().min(1).max(5).default(1),
  jobTypes: z.array(DispatchJobTypeSchema).optional(),
  leaseDurationSeconds: z.number().int().min(15).max(600).default(60),
});
export type LeaseJobsRequest = z.infer<typeof LeaseJobsRequestSchema>;

export const LeaseJobsResponseSchema = z.object({
  jobs: z.array(DispatchJobSchema),
});
export type LeaseJobsResponse = z.infer<typeof LeaseJobsResponseSchema>;

export const RenewJobLeaseRequestSchema = z.object({
  leaseToken: z.string().min(1),
  extendSeconds: z.number().int().min(15).max(600).default(60),
});
export type RenewJobLeaseRequest = z.infer<typeof RenewJobLeaseRequestSchema>;

export const RenewJobLeaseResponseSchema = z.object({
  ok: z.literal(true),
  leaseExpiresAt: IsoDateTimeSchema,
});
export type RenewJobLeaseResponse = z.infer<typeof RenewJobLeaseResponseSchema>;

export const JobEventBatchRequestSchema = z.object({
  leaseToken: z.string().min(1),
  events: z.array(CanonicalRunEventSchema).min(1).max(200),
});
export type JobEventBatchRequest = z.infer<typeof JobEventBatchRequestSchema>;

export const JobEventBatchResponseSchema = z.object({
  ok: z.literal(true),
  acceptedCount: z.number().int().nonnegative(),
});
export type JobEventBatchResponse = z.infer<typeof JobEventBatchResponseSchema>;

export const CompleteJobRequestSchema = z.object({
  leaseToken: z.string().min(1),
  result: z.record(z.unknown()).optional(),
});
export type CompleteJobRequest = z.infer<typeof CompleteJobRequestSchema>;

export const FailJobRequestSchema = z.object({
  leaseToken: z.string().min(1),
  error: z.string().min(1),
  retryable: z.boolean().default(false),
});
export type FailJobRequest = z.infer<typeof FailJobRequestSchema>;
