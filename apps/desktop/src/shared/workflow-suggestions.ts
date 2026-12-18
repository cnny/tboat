import { z } from 'zod'
import {
  getCompletionTargetCandidates,
  getDispatchTargetCandidates,
  getReworkTargetCandidates,
  getSelfContinuation,
  RequirementStageStatusSchema,
  type Requirement,
  type RequirementStage
} from '@tboat/protocol'

const id = z.string().trim().min(1).max(200)
const title = z.string().trim().min(1).max(180)
const key = z.string().trim().min(1).max(160)
const kind = z.enum(['contract_change', 'task_dispatch', 'rework', 'handoff', 'continue'])

const finding = z.object({
  id: key.describe('Stable ID for this root cause or changed operation and recipient. Reuse on updates.'),
  targetStageId: id.nullable().describe('Actual stage from the overview. Use null when ownership is unknown.'),
  title,
  markdownContent: z.string().trim().min(1).max(12000)
    .describe('Complete shareable instructions, expected vs actual, evidence, verification level and next check.'),
  verified: z.boolean().describe('True only for a directly observed change or reproduced problem.'),
  evidence: z.string().trim().min(1).max(1000)
    .describe('Concrete before/after, file/line, test case or result and observed environment. Keep unchanged for the same evidence.')
}).strict()

const proposal = z.object({
  topicKey: key.describe('Stable subject such as API operation or test batch, independent of current results.'),
  kind,
  title,
  reason: z.string().trim().min(1).max(600),
  items: z.array(finding).min(1).max(30),
  replyToHandoffIds: z.array(id).max(30).default([])
}).strict()

export const WorkflowSuggestionInputSchema = z.object({
  requirementId: id,
  turnId: id.describe('Current turn ID from the active workflow context. Do not reuse an earlier turn.'),
  operation: z.enum(['upsert', 'resolve']),
  proposal: proposal.optional().describe('For upsert only. Full latest set of outstanding items for this subject.'),
  suggestionId: id.optional().describe('Include ID and revision to replace or resolve an existing card.'),
  revision: z.number().int().positive().optional(),
  resolvedItemIds: z.array(key).min(1).max(30).optional()
    .describe('For resolve only. Omit to resolve the whole card.')
}).strict()

export const WorkflowSuggestionSchema = proposal.extend({
  id,
  partial: z.boolean().optional(),
  requirementId: id,
  sourceStageId: id,
  sourceStageName: z.string(),
  sourceStageStatus: RequirementStageStatusSchema,
  sessionId: id,
  teamId: id,
  userId: id,
  revision: z.number().int().positive(),
  updatedAt: z.string().datetime({ offset: true }),
  requirementUpdatedAt: z.string().datetime({ offset: true }),
  items: z.array(finding.extend({
    targetStageName: z.string().nullable(),
    targetStageStatus: RequirementStageStatusSchema.nullable(),
    assigneeUserIds: z.array(id),
    assigneeNames: z.array(z.string())
  })).min(1).max(30)
})

export type WorkflowSuggestion = z.infer<typeof WorkflowSuggestionSchema>
export type WorkflowSuggestionItem = WorkflowSuggestion['items'][number]
export type WorkflowSuggestionInput = z.infer<typeof WorkflowSuggestionInputSchema>

export function getWorkflowSuggestionTargets(
  req: Requirement,
  sourceStageId: string,
  kind: WorkflowSuggestion['kind'],
  userId: string
): RequirementStage[] {
  if (kind === 'continue') {
    const next = getSelfContinuation(req, sourceStageId, userId)
    return next ? [next] : []
  }
  if (kind === 'handoff') {
    return getCompletionTargetCandidates(req.stages, sourceStageId, req.latestHandoffs).candidates
  }
  if (kind === 'rework') return getReworkTargetCandidates(req.stages, sourceStageId)
  return getDispatchTargetCandidates(req.stages, sourceStageId)
}
