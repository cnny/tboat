import { z } from 'zod';
import {
  AgentKindSchema,
  IdSchema,
  IsoDateTimeSchema,
  SKILL_SLUG_REGEX,
} from './common.js';
import {
  SKILL_BUNDLE_ENTRY_PATH,
  SKILL_BUNDLE_MAX_FILES,
  SKILL_BUNDLE_MAX_REQUIRES,
  Sha256HexSchema,
  SkillBundleFileInputSchema,
  SkillBundleFileSchema,
  SkillDependencySpecSchema,
  SkillManifestSignatureSchema,
  SkillSubSkillInfoSchema,
} from './skill-bundles.js';

export const SkillScopeSchema = z.enum(['team', 'private']);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

export const SkillEnforcementModeSchema = z.enum(['optional', 'mandatory']);
export type SkillEnforcementMode = z.infer<typeof SkillEnforcementModeSchema>;

export const SkillStatusSchema = z.enum(['active', 'deprecated', 'archived']);
export type SkillStatus = z.infer<typeof SkillStatusSchema>;

export const SkillVersionStatusSchema = z.enum([
  'draft',
  'published',
  'rejected',
  'superseded',
]);
export type SkillVersionStatus = z.infer<typeof SkillVersionStatusSchema>;

export const SkillExtractionDecisionSchema = z.enum([
  'none',
  'create',
  'update',
  'merge',
]);
export type SkillExtractionDecision = z.infer<typeof SkillExtractionDecisionSchema>;

export const SecretFindingSchema = z.object({
  ruleId: z.string().min(1),
  label: z.string().min(1),
  filePath: z.string().min(1).optional(),
  line: z.number().int().positive().optional(),
  snippet: z.string(),
});
export type SecretFinding = z.infer<typeof SecretFindingSchema>;

export const GateCheckItemSchema = z.object({
  checkId: z.string().min(1),
  passed: z.boolean(),
  message: z.string(),
});
export type GateCheckItem = z.infer<typeof GateCheckItemSchema>;

export const DeterministicGateReportSchema = z.object({
  passed: z.boolean(),
  secretScanPassed: z.boolean(),
  structureGatePassed: z.boolean(),
  secretFindings: z.array(SecretFindingSchema).default([]),
  structureChecks: z.array(GateCheckItemSchema).default([]),
  checkedAt: IsoDateTimeSchema,
});
export type DeterministicGateReport = z.infer<typeof DeterministicGateReportSchema>;

const topic = z.string().trim().min(1).max(80);
const skillClassification = {
  departmentId: IdSchema.nullish(),
  domains: z.array(topic).max(12).optional(),
  tags: z.array(topic).max(20).optional(),
  actions: z.array(topic).max(12).optional(),
};
export const SkillLearningInputSchema = z.object({
  domains: z.array(topic).max(12),
  tags: z.array(topic).max(20),
  actions: skillClassification.actions,
  memoryIds: z.array(IdSchema).max(12),
  reason: z.string().trim().min(1).max(1000),
  trigger: z.enum(['reusable_workflow', 'correction', 'execution_failure', 'knowledge_change', 'improvement', 'overlap']),
  feedbackIds: z.array(IdSchema).max(12),
  mergeVersions: z.record(IdSchema, z.number().int().positive()),
});
export const SkillLearningSchema = SkillLearningInputSchema.extend({
  // Set by the server from the applicable answers, never supplied by the model.
  memoryFingerprints: z.record(IdSchema, z.string()).optional(),
});
export type SkillLearning = z.infer<typeof SkillLearningSchema>;

export const SkillProposalSchema = z.object({
  decision: z.enum(['create', 'update', 'merge']),
  scope: SkillScopeSchema,
  departmentId: IdSchema.nullish(),
  slug: z.string().regex(SKILL_SLUG_REGEX),
  name: z.string().trim().min(2).max(200),
  description: z.string().trim().min(5).max(600),
  content: z.string().min(60).max(60000),
  targetSkillId: IdSchema.optional(),
  baseVersion: z.number().int().positive().optional(),
  mergeSourceSkillIds: z.array(IdSchema).max(12).default([]),
  learning: SkillLearningInputSchema.extend({
    domains: z.array(topic).min(1).max(12).describe('Business or technical areas where this workflow applies'),
    tags: z.array(topic).min(1).max(20).describe('Specific subjects, tools or components'),
    actions: z.array(topic).min(1).max(12).describe('Tasks this workflow performs'),
  }),
});
export type SkillProposal = z.infer<typeof SkillProposalSchema>;

export const SkillOutcomeSchema = z.enum(['succeeded', 'failed', 'corrected', 'unverified']);
export type SkillOutcome = z.infer<typeof SkillOutcomeSchema>;
export const SkillOutcomeReportSchema = z.object({
  usageId: IdSchema,
  outcome: SkillOutcomeSchema,
  summary: z.string().trim().min(1).max(600),
});
export type SkillOutcomeReport = z.infer<typeof SkillOutcomeReportSchema>;
const count = z.number().int().nonnegative();
export const SkillInsightsSchema = z.object({
  version: z.number().int().positive(),
  uses: count,
  successful: count,
  failures: count,
  corrections: count,
  unverified: count,
  lastAppliedAt: IsoDateTimeSchema.nullable(),
  needsReview: z.boolean(),
  changedMemoryIds: z.array(IdSchema),
});
export type SkillInsights = z.infer<typeof SkillInsightsSchema>;

export const SkillVersionSchema = z.object({
  learning: SkillLearningSchema.nullish(),
  insights: SkillInsightsSchema.optional(),
  id: IdSchema,
  skillId: IdSchema,
  version: z.number().int().positive(),
  baseVersion: z.number().int().nonnegative().nullable().optional(),
  status: SkillVersionStatusSchema,
  decision: SkillExtractionDecisionSchema.default('create'),
  name: z.string().min(1),
  description: z.string(),
  content: z.string(),
  contentHash: z.string().min(1),
  entry: z.literal(SKILL_BUNDLE_ENTRY_PATH).optional(),
  bundleHash: Sha256HexSchema.nullable().optional(),
  bundleFiles: z.array(SkillBundleFileSchema).nullable().optional(),
  fileCount: z.number().int().positive().optional(),
  totalSize: z.number().int().nonnegative().optional(),
  containsScripts: z.boolean().optional(),
  scriptCount: z.number().int().nonnegative().optional(),
  subSkills: z.array(SkillSubSkillInfoSchema).optional(),
  requires: z.array(SkillDependencySpecSchema).optional(),
  targetAgents: z.array(AgentKindSchema).default(['codex', 'antigravity']),
  enforcementMode: SkillEnforcementModeSchema.default('optional'),
  sourceSessionId: IdSchema.nullable().optional(),
  sourceTaskId: IdSchema.nullable().optional(),
  sourceNodeId: IdSchema.nullable().optional(),
  mergedSkillIds: z.array(IdSchema).default([]),
  createdByUserId: IdSchema.nullable().optional(),
  reviewedByUserId: IdSchema.nullable().optional(),
  rejectionReason: z.string().nullable().optional(),
  changeSummary: z.string().nullable().optional(),
  gateReport: DeterministicGateReportSchema,
  createdAt: IsoDateTimeSchema,
  publishedAt: IsoDateTimeSchema.nullable().optional(),
});
export type SkillVersion = z.infer<typeof SkillVersionSchema>;

export const SkillSchema = z.object({
  // Catalog availability is evaluated against the published version and its dependencies.
  available: z.boolean().optional(),
  learning: SkillLearningSchema.nullish(),
  insights: SkillInsightsSchema.optional(),
  id: IdSchema,
  teamId: IdSchema,
  departmentId: IdSchema.nullish(),
  ownerUserId: IdSchema.nullable().optional(),
  slug: z.string().regex(SKILL_SLUG_REGEX),
  name: z.string().min(1),
  description: z.string(),
  scope: SkillScopeSchema,
  enforcementMode: SkillEnforcementModeSchema,
  targetAgents: z.array(AgentKindSchema).default(['codex', 'antigravity']),
  status: SkillStatusSchema,
  currentVersion: z.number().int().nonnegative(),
  publishedVersion: z.number().int().positive().nullable().optional(),
  latestVersionStatus: SkillVersionStatusSchema.nullable().optional(),
  contentHash: z.string().nullable().optional(),
  content: z.string().nullable().optional(),
  bundleHash: Sha256HexSchema.nullable().optional(),
  fileCount: z.number().int().positive().optional(),
  totalSize: z.number().int().nonnegative().optional(),
  containsScripts: z.boolean().optional(),
  scriptCount: z.number().int().nonnegative().optional(),
  subSkills: z.array(SkillSubSkillInfoSchema).optional(),
  requires: z.array(SkillDependencySpecSchema).optional(),
  useCount: z.number().int().nonnegative().default(0),
  lastUsedAt: IsoDateTimeSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Skill = z.infer<typeof SkillSchema>;

export const SkillManifestEntrySchema = z.object({
  skillId: IdSchema,
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  scope: SkillScopeSchema,
  ...skillClassification,
  enforcementMode: SkillEnforcementModeSchema,
  targetAgents: z.array(AgentKindSchema),
  status: SkillStatusSchema,
  version: z.number().int().positive(),
  contentHash: z.string().min(1),
  entry: z.literal(SKILL_BUNDLE_ENTRY_PATH).optional(),
  bundleHash: Sha256HexSchema.nullable().optional(),
  files: z.array(SkillBundleFileSchema).optional(),
  fileCount: z.number().int().positive().optional(),
  totalSize: z.number().int().nonnegative().optional(),
  containsScripts: z.boolean().optional(),
  scriptCount: z.number().int().nonnegative().optional(),
  subSkills: z.array(SkillSubSkillInfoSchema).optional(),
  requires: z.array(SkillDependencySpecSchema).optional(),
  effectiveDocsOnly: z.boolean().optional(),
  dependencyTargetAgents: z.array(AgentKindSchema).optional(),
  missingDependencies: z.array(z.string().min(1)).optional(),
  bundleSignature: SkillManifestSignatureSchema.nullable().optional(),
  urgent: z.boolean().optional(),
  urgentSyncAt: IsoDateTimeSchema.nullable().optional(),
  updatedAt: IsoDateTimeSchema,
});
export type SkillManifestEntry = z.infer<typeof SkillManifestEntrySchema>;

export const SkillManifestResponseSchema = z.object({
  teamId: IdSchema,
  generatedAt: IsoDateTimeSchema,
  manifestHash: z.string().min(1),
  docsOnly: z.boolean().optional(),
  signature: SkillManifestSignatureSchema.nullable().optional(),
  skills: z.array(SkillManifestEntrySchema),
});
export type SkillManifestResponse = z.infer<typeof SkillManifestResponseSchema>;

export const SkillContentPayloadSchema = z.object({
  skillId: IdSchema,
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  scope: SkillScopeSchema.optional(),
  departmentId: IdSchema.nullish(),
  version: z.number().int().positive(),
  content: z.string(),
  contentHash: z.string().min(1),
  entry: z.literal(SKILL_BUNDLE_ENTRY_PATH).optional(),
  bundleHash: Sha256HexSchema.nullable().optional(),
  files: z.array(SkillBundleFileSchema).optional(),
  fileCount: z.number().int().positive().optional(),
  totalSize: z.number().int().nonnegative().optional(),
  containsScripts: z.boolean().optional(),
  scriptCount: z.number().int().nonnegative().optional(),
  subSkills: z.array(SkillSubSkillInfoSchema).optional(),
  requires: z.array(SkillDependencySpecSchema).optional(),
  effectiveDocsOnly: z.boolean().optional(),
  signature: SkillManifestSignatureSchema.nullable().optional(),
  enforcementMode: SkillEnforcementModeSchema,
  targetAgents: z.array(AgentKindSchema),
  status: SkillStatusSchema,
  updatedAt: IsoDateTimeSchema,
});
export type SkillContentPayload = z.infer<typeof SkillContentPayloadSchema>;

export const SkillDraftSubmitPayloadSchema = z.object({
  ...skillClassification,
  learning: SkillLearningSchema.optional(),
  decision: z.enum(['create', 'update', 'merge']),
  scope: SkillScopeSchema.default('team'),
  targetSkillId: IdSchema.nullable().optional(),
  baseVersion: z.number().int().nonnegative().nullable().optional(),
  mergeSourceSkillIds: z.array(IdSchema).default([]),
  slug: z.string().regex(SKILL_SLUG_REGEX),
  name: z.string().min(1).max(200),
  description: z.string().min(1).max(600),
  content: z.string().min(1),
  bundleFiles: z.array(SkillBundleFileInputSchema).min(1).max(SKILL_BUNDLE_MAX_FILES).optional(),
  bundleHash: Sha256HexSchema.optional(),
  requires: z.array(SkillDependencySpecSchema).max(SKILL_BUNDLE_MAX_REQUIRES).optional(),
  publishImmediately: z.boolean().optional(),
  targetAgents: z.array(AgentKindSchema).min(1).default(['codex', 'antigravity']),
  enforcementMode: SkillEnforcementModeSchema.default('optional'),
  changeSummary: z.string().max(1000).nullable().optional(),
  sourceSessionId: IdSchema.nullable().optional(),
  sourceTaskId: IdSchema.nullable().optional(),
  sourceOrigin: z
    .enum(['manual', 'hot_session'])
    .optional(),
});
export type SkillDraftSubmitPayload = z.infer<typeof SkillDraftSubmitPayloadSchema>;

export const SkillVersionConflictResponseSchema = z.object({
  error: z.literal('version_conflict'),
  message: z.string().optional(),
  latestSkill: z.object({
    id: IdSchema,
    slug: z.string().min(1),
    name: z.string().optional(),
    version: z.number().int().nonnegative(),
    content: z.string(),
    contentHash: z.string().min(1),
  }),
});
export type SkillVersionConflictResponse = z.infer<
  typeof SkillVersionConflictResponseSchema
>;

export const CreateSkillRequestSchema = z.object({
  ...skillClassification,
  slug: z.string().regex(SKILL_SLUG_REGEX),
  name: z.string().min(1).max(200),
  description: z.string().min(1).max(600),
  content: z.string().min(1),
  bundleFiles: z.array(SkillBundleFileInputSchema).min(1).max(SKILL_BUNDLE_MAX_FILES).optional(),
  bundleHash: Sha256HexSchema.optional(),
  requires: z.array(SkillDependencySpecSchema).max(SKILL_BUNDLE_MAX_REQUIRES).optional(),
  scope: SkillScopeSchema.default('team'),
  enforcementMode: SkillEnforcementModeSchema.default('optional'),
  targetAgents: z.array(AgentKindSchema).min(1).default(['codex', 'antigravity']),
  changeSummary: z.string().max(1000).nullable().optional(),
  publishImmediately: z.boolean().default(false),
});
export type CreateSkillRequest = z.infer<typeof CreateSkillRequestSchema>;

export const UpdateSkillSettingsRequestSchema = z.object({
  scope: SkillScopeSchema.optional(),
  departmentId: IdSchema.nullish(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().min(1).max(600).optional(),
  enforcementMode: SkillEnforcementModeSchema.optional(),
  targetAgents: z.array(AgentKindSchema).min(1).optional(),
  status: SkillStatusSchema.optional(),
});
export type UpdateSkillSettingsRequest = z.infer<typeof UpdateSkillSettingsRequestSchema>;

export const RejectSkillVersionRequestSchema = z.object({
  reason: z.string().min(1).max(1000),
});
export type RejectSkillVersionRequest = z.infer<typeof RejectSkillVersionRequestSchema>;

export const RollbackSkillRequestSchema = z.object({
  targetVersion: z.number().int().positive().optional(),
  reason: z.string().max(500).optional(),
});
export type RollbackSkillRequest = z.infer<typeof RollbackSkillRequestSchema>;

export * from './skill-bundles.js';
