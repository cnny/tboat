import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, QueryBooleanSchema } from './common.js';

// ============================================================
// Progressive Retrieval Constants & Summary Normalization
// ============================================================

export const MEMORY_SUMMARY_MAX_CHARS = 15;
export const MEMORY_SUMMARIES_MAX_LIMIT = 100;
export const MEMORY_GET_BATCH_MAX = 20;

// ============================================================
// Short Token-Efficient Memory IDs
// ============================================================

export const SHORT_MEMORY_ID_LENGTH = 6;
export const SHARED_MEMORY_ID_PREFIX = 'm';
export const PERSONAL_MEMORY_ID_PREFIX = 'p';
export type ShortMemoryIdPrefix =
  | typeof SHARED_MEMORY_ID_PREFIX
  | typeof PERSONAL_MEMORY_ID_PREFIX;

const SHORT_MEMORY_ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
const SHORT_MEMORY_ID_UNBIASED_LIMIT =
  Math.floor(256 / SHORT_MEMORY_ID_ALPHABET.length) *
  SHORT_MEMORY_ID_ALPHABET.length; // 252 = 7 * 36
const PERSONAL_MEMORY_ID_PATTERN = /^p[0-9a-z]{5,12}$/;

/**
 * Generates a short, token-efficient memory ID (`m` + 6 lowercase base36 chars for shared
 * memories, `p` + 6 lowercase base36 chars for personal memories; 36^6 ≈ 2.17B space).
 * Uses Web Crypto `getRandomValues` with rejection sampling for uniform distribution
 * across both browser and Node runtimes.
 */
export function generateShortMemoryId(
  prefix: ShortMemoryIdPrefix = SHARED_MEMORY_ID_PREFIX,
): string {
  const webCrypto = (
    globalThis as {
      crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array };
    }
  ).crypto;
  if (!webCrypto || typeof webCrypto.getRandomValues !== 'function') {
    throw new Error('Web Crypto getRandomValues is unavailable');
  }
  const bytes = new Uint8Array(16);
  let suffix = '';
  while (suffix.length < SHORT_MEMORY_ID_LENGTH) {
    webCrypto.getRandomValues(bytes);
    for (
      let i = 0;
      i < bytes.length && suffix.length < SHORT_MEMORY_ID_LENGTH;
      i += 1
    ) {
      const byte = bytes[i]!;
      if (byte < SHORT_MEMORY_ID_UNBIASED_LIMIT) {
        suffix +=
          SHORT_MEMORY_ID_ALPHABET[byte % SHORT_MEMORY_ID_ALPHABET.length]!;
      }
    }
  }
  return `${prefix}${suffix}`;
}

export function isPersonalMemoryId(id: string): boolean {
  return typeof id === 'string' && PERSONAL_MEMORY_ID_PATTERN.test(id.trim());
}

/**
 * Normalizes a concise memory summary to at most `maxChars` Unicode code points
 * (default 15, CJK/emoji-safe via `Array.from`). Falls back to `fallbackTitle`
 * when `summary` is omitted or blank.
 */
export function normalizeMemorySummary(
  summary?: string | null,
  fallbackTitle?: string | null,
  maxChars: number = MEMORY_SUMMARY_MAX_CHARS,
): string {
  const cap = Math.max(1, Math.floor(maxChars));
  const clean = (raw?: string | null): string => {
    if (!raw) return '';
    const collapsed = raw.replace(/\s+/g, ' ').trim();
    if (!collapsed) return '';
    return Array.from(collapsed).slice(0, cap).join('').trim();
  };
  return clean(summary) || clean(fallbackTitle);
}

// ============================================================
// 4-Layer Orthogonal Memory Scope
// ============================================================

export const CANONICAL_MEMORY_SCOPES = [
  'private',
  'project',
  'department',
  'company',
] as const;

export const MemoryScopeSchema = z.enum(CANONICAL_MEMORY_SCOPES);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemorySearchScopeFilterSchema = z.enum([
  'all',
  'private',
  'project',
  'department',
  'company',
]);
export type MemorySearchScopeFilter = z.infer<
  typeof MemorySearchScopeFilterSchema
>;

export function normalizeMemoryScope(
  raw: string | null | undefined,
  fallback: MemoryScope = 'company',
): MemoryScope {
  if (!raw) return fallback;
  const lowered = raw.trim().toLowerCase();
  if (
    lowered === 'private' ||
    lowered === 'project' ||
    lowered === 'department' ||
    lowered === 'company'
  ) {
    return lowered;
  }
  return fallback;
}

/**
 * Retrieval weighting across orthogonal layers:
 * project (1.3x) > department (1.1x) > company (1.0x) > private (1.0x, direct sessions only)
 */
export const MEMORY_SCOPE_WEIGHTS: Record<MemoryScope, number> = {
  project: 1.3,
  department: 1.1,
  company: 1.0,
  private: 1.0,
};

// ============================================================
// Governance Enums
// ============================================================

export const MemoryCategorySchema = z.enum([
  'architecture',
  'pitfall',
  'domain_rule',
  'convention',
  'environment',
  'decision',
  'general',
]);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const MemoryStatusSchema = z.enum([
  'active',
  'conflicted',
  'stale',
  'superseded',
  'archived',
]);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

export const MemorySourceTypeSchema = z.enum([
  'mcp_hot',
  'native_watcher',
  'compact_hook',
  'task_done',
  'requirement_handoff',
  'manual',
  'auto_promoted',
]);
export type MemorySourceType = z.infer<typeof MemorySourceTypeSchema>;
// Older entries keep their provenance on reads. File-watcher submissions
// must fail validation instead of being stripped and treated as manual edits.
const writeSource = {
  sourceType: MemorySourceTypeSchema.exclude(['native_watcher']),
  nativeSource: z.null().optional(),
  originKey: z.never().optional(),
};

export const MemoryUpsertActionSchema = z.enum([
  'created',
  'updated',
  'merged',
  'corroborated',
  'conflicted',
  'unchanged',
  'blocked_secret',
  'kept_private',
]);
export type MemoryUpsertAction = z.infer<typeof MemoryUpsertActionSchema>;

export const MemoryRevisionActionSchema = z.enum([
  'created',
  'updated',
  'merged',
  'corroborated',
  'promoted',
  'marked_stale',
  'superseded',
  'archived',
  'restored',
  'rolled_back',
  'conflicted',
  'flagged_conflict',
  'resolved_conflict',
  'locked',
  'unlocked',
  'classified',
  'withdrawn',
]);
export type MemoryRevisionAction = z.infer<typeof MemoryRevisionActionSchema>;

export const MemoryConflictNoteSchema = z.object({
  authorUserId: IdSchema,
  authorName: z.string().trim().min(1).max(120).optional(),
  claim: z.string().trim().min(1).max(2000),
  reason: z.string().trim().max(1000).optional(),
  createdAt: IsoDateTimeSchema,
});
export type MemoryConflictNote = z.infer<typeof MemoryConflictNoteSchema>;

// ============================================================
// Deterministic Scope Resolution
// ============================================================

export interface MemoryScopeResolutionInput {
  requestedScope?: MemoryScope | null;
  workspaceBound?: boolean;
  projectId?: string | null;
  departmentId?: string | null;
  sessionMode?: 'direct' | 'group' | null;
  taskId?: string | null;
  requirementId?: string | null;
  privateKnowledgeAllowed?: boolean;
}

export interface MemoryScopeResolutionResult {
  scope: MemoryScope;
  projectId: string | null;
  departmentId: string | null;
  forcedPrivate: boolean;
  reason: string;
}

/**
 * Deterministic scope routing rules (zero LLM guessing):
 * 1. Unbound / scratch workspace -> hard-locked `private` (unless explicitly scoped to a bound project/dept/task).
 * 2. Explicit valid scope request honors scope + binding constraints.
 * 3. Implicit auto-extraction:
 *    - Bound project repo / project group / board task with projectId -> `project`
 *    - Department group / department space -> `department`
 *    - Otherwise -> hard-locked `private` (safe by default; never leaks personal context into shared layers).
 */
export function resolveDeterministicMemoryScope(
  input: MemoryScopeResolutionInput,
): MemoryScopeResolutionResult {
  const projectId = input.projectId?.trim() || null;
  const departmentId = input.departmentId?.trim() || null;
  const taskId = input.taskId?.trim() || null;
  const requirementId = input.requirementId?.trim() || null;

  // Hard lock: unbound/scratch local workspace with no enterprise binding stays strictly private.
  if (
    input.workspaceBound === false &&
    !projectId &&
    !departmentId &&
    !taskId &&
    !requirementId
  ) {
    return {
      scope: 'private',
      projectId: null,
      departmentId: null,
      forcedPrivate: true,
      reason: 'unbound_workspace_locked_private',
    };
  }

  if (input.requestedScope) {
    const normalized = normalizeMemoryScope(input.requestedScope, 'private');

    if (normalized === 'private') {
      return {
        scope: 'private',
        projectId: null,
        departmentId: null,
        forcedPrivate: false,
        reason: 'explicit_private',
      };
    }

    if (normalized === 'project') {
      if (projectId) {
        return {
          scope: 'project',
          projectId,
          departmentId: null,
          forcedPrivate: false,
          reason: 'explicit_project',
        };
      }
      return {
        scope: 'private',
        projectId: null,
        departmentId: null,
        forcedPrivate: true,
        reason: 'missing_project_binding_locked_private',
      };
    }

    if (normalized === 'department') {
      if (departmentId) {
        return {
          scope: 'department',
          projectId: null,
          departmentId,
          forcedPrivate: false,
          reason: 'explicit_department',
        };
      }
      return {
        scope: 'private',
        projectId: null,
        departmentId: null,
        forcedPrivate: true,
        reason: 'missing_department_binding_locked_private',
      };
    }

    // normalized === 'company'
    return {
      scope: 'company',
      projectId: null,
      departmentId: null,
      forcedPrivate: false,
      reason: 'explicit_company',
    };
  }

  // Implicit scope resolution based on structural context
  if (projectId) {
    return {
      scope: 'project',
      projectId,
      departmentId: null,
      forcedPrivate: false,
      reason: 'bound_project_context',
    };
  }

  if (departmentId) {
    return {
      scope: 'department',
      projectId: null,
      departmentId,
      forcedPrivate: false,
      reason: 'department_context',
    };
  }

  return {
    scope: 'private',
    projectId: null,
    departmentId: null,
    forcedPrivate: true,
    reason: 'no_shared_context_locked_private',
  };
}

// ============================================================
// Core Memory Entity & Revisions
// ============================================================

const term = z.string().trim().min(1).max(80);
const instant = z.string().datetime({ offset: true });
export const MemoryClassificationSchema = z.object({
  domains: z.array(term).max(12).optional(),
  aliases: z.array(z.object({ tag: term, alias: term })).max(40).optional(),
  conditions: z.array(z.object({ key: term, value: z.string().trim().min(1).max(500) })).max(24).optional(),
  factKind: z.enum(['rule', 'implementation', 'observation', 'experience']).optional(),
  validFrom: instant.nullable().optional(),
  validUntil: instant.nullable().optional(),
});
export type MemoryClassification = z.infer<typeof MemoryClassificationSchema>;

export const MemoryEvidenceInputSchema = z.object({
  kind: z.enum(['handoff', 'message', 'requirement', 'commit', 'document', 'session']),
  id: z.string().trim().min(1).max(500),
  version: z.string().trim().min(1).max(200).optional(),
  locator: z.string().trim().max(500).optional(),
  quote: z.string().trim().min(1).max(2000),
});
export const MemoryRelationSchema = z.enum([
  'create', 'corroborate', 'supplement', 'replace', 'exception', 'conflict', 'duplicate', 'classify',
]);
export type MemoryRelation = z.infer<typeof MemoryRelationSchema>;

const decisions = {
  relation: MemoryRelationSchema.optional(),
  expectedVersion: z.number().int().positive().optional(),
  duplicateMemoryId: IdSchema.optional(),
  duplicateVersion: z.number().int().positive().optional(),
  evidence: MemoryEvidenceInputSchema.optional(),
};

export const MemoryContributionSchema = MemoryClassificationSchema.extend({
  domains: z.array(term).max(12).optional().describe('Required for a new fact. Reuse the established business or technical domain when applicable.'),
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(20000),
  category: MemoryCategorySchema.optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(20).optional().describe('Required for a new fact. Specific topics within the domain, distinct from audience and evidence.'),
  relatedPaths: z.array(z.string().min(1).max(500)).max(50).optional(),
  targetMemoryId: IdSchema.optional(),
  publication: z.object({
    scope: z.enum(['project', 'department', 'company']),
    title: z.string().trim().min(1).max(200),
    content: z.string().trim().min(1).max(4000),
    targetMemoryId: IdSchema.optional().describe('For an existing shared fact, use its ID and expectedVersion. Keep the shared answer verbatim when corroborating it.'),
    expectedVersion: z.number().int().positive().optional(),
    relation: z.enum(['corroborate', 'conflict', 'replace']).optional().describe('Use replace for a verified revision of your own original source with targetMemoryId and expectedVersion. Other conflicting sources use conflict.'),
  }).strict().optional().describe('Only an explicitly shareable business conclusion. Choose one bound audience and paraphrase without the source text, private details or links.'),
  ...decisions,
});
export type MemoryContribution = z.infer<typeof MemoryContributionSchema>;

const knowledgeFields = {
  conceptIds: z.record(IdSchema).optional(),
  ...MemoryClassificationSchema.shape,
  parentMemoryId: IdSchema.nullable().optional(),
  audienceSessionId: IdSchema.nullable().optional(),
  locked: z.boolean().optional(),
  conflictNote: MemoryConflictNoteSchema.nullable().optional(),
};
export const MemoryEvidenceSchema = z.object({
  id: IdSchema, kind: z.string(), sourceId: IdSchema, version: z.string().nullable(),
  locator: z.string().nullable(), quote: z.string(), relation: z.string(),
  memoryVersion: z.number().int(), withdrawnAt: IsoDateTimeSchema.nullable(),
  verified: z.boolean(), retiredAt: IsoDateTimeSchema.nullable().optional(),
});
export type MemoryEvidence = z.infer<typeof MemoryEvidenceSchema>;

export const MemorySchema = z.object({
  usage: z.object({
    applied: z.number().int().nonnegative(),
    verified: z.number().int().nonnegative(),
    corrected: z.number().int().nonnegative(),
  }).optional(),
  referenceOnly: z.boolean().optional(),
  exceptions: z.array(z.object({
    id: IdSchema, version: z.number().int().positive(), status: MemoryStatusSchema,
    conditions: MemoryClassificationSchema.shape.conditions,
  })).optional(),
  moreExceptions: z.boolean().optional(),
  evidence: z.array(MemoryEvidenceSchema).optional(),
  ...knowledgeFields,
  id: IdSchema,
  teamId: IdSchema,
  ownerUserId: IdSchema.nullable().optional(),
  scope: MemoryScopeSchema,
  projectId: IdSchema.nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  category: MemoryCategorySchema.default('general'),
  status: MemoryStatusSchema.default('active'),
  title: z.string().min(1),
  summary: z.string().max(200).nullable().optional(),
  content: z.string().min(1),
  tags: z.array(z.string()).default([]),
  confidence: z.number().min(0).max(1).default(0.5),
  corroborationCount: z.number().int().min(0).default(1),
  relatedPaths: z.array(z.string()).default([]),
  supersededById: IdSchema.nullable().optional(),
  version: z.number().int().min(1).default(1),
  autoExtracted: z.boolean().default(false),
  sourceType: MemorySourceTypeSchema.default('manual'),
  nativeSource: z.enum(['codex_memories', 'antigravity_knowledge']).nullish(),
  promotedFromIds: z.array(IdSchema).default([]),
  sourceSessionId: IdSchema.nullable().optional(),
  sourceTaskId: IdSchema.nullable().optional(),
  sourceRequirementId: IdSchema.nullable().optional(),
  sourceNodeId: IdSchema.nullable().optional(),
  lastVerifiedAt: IsoDateTimeSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Memory = z.infer<typeof MemorySchema>;

export const MemoryRevisionSchema = z.object({
  ...knowledgeFields,
  id: IdSchema,
  memoryId: IdSchema,
  teamId: IdSchema,
  version: z.number().int().min(1),
  title: z.string().min(1),
  summary: z.string().max(200).nullable().optional(),
  content: z.string().min(1),
  tags: z.array(z.string()).default([]),
  relatedPaths: z.array(z.string()).default([]),
  status: MemoryStatusSchema,
  confidence: z.number().min(0).max(1),
  corroborationCount: z.number().int().min(0),
  changeAction: MemoryRevisionActionSchema,
  changeReason: z.string().nullable().optional(),
  actorUserId: IdSchema.nullable().optional(),
  actorDisplayName: z.string().nullable().optional(),
  sourceSessionId: IdSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
});
export type MemoryRevision = z.infer<typeof MemoryRevisionSchema>;

export const MemoryRevisionsResponseSchema = z.object({
  memoryId: IdSchema,
  revisions: z.array(MemoryRevisionSchema),
});
export type MemoryRevisionsResponse = z.infer<
  typeof MemoryRevisionsResponseSchema
>;

// ============================================================
// CRUD, Upsert (Retrieve-before-Write), Verify & Promote Requests
// ============================================================

export const CreateMemoryRequestSchema = MemoryClassificationSchema.extend({
  ...writeSource,
  scope: MemoryScopeSchema.default('company'),
  projectId: IdSchema.nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  category: MemoryCategorySchema.optional(),
  title: z.string().min(1).max(200),
  summary: z.string().max(200).nullable().optional(),
  content: z.string().min(1).max(20000),
  tags: z.array(z.string().min(1).max(50)).max(20).default([]),
  confidence: z.number().min(0).max(1).optional(),
  relatedPaths: z.array(z.string().min(1).max(500)).max(50).optional(),
  autoExtracted: z.boolean().optional(),
  sourceType: writeSource.sourceType.optional(),
  sourceSessionId: IdSchema.nullable().optional(),
  sourceTaskId: IdSchema.nullable().optional(),
  sourceRequirementId: IdSchema.nullable().optional(),
  sourceNodeId: IdSchema.nullable().optional(),
});
export type CreateMemoryRequest = z.infer<typeof CreateMemoryRequestSchema>;
export type CreateMemoryRequestInput = z.input<typeof CreateMemoryRequestSchema>;

export const UpdateMemoryRequestSchema = MemoryClassificationSchema.extend({
  title: z.string().min(1).max(200).optional(),
  summary: z.string().max(200).nullable().optional(),
  content: z.string().min(1).max(20000).optional(),
  tags: z.array(z.string().min(1).max(50)).max(20).optional(),
  scope: MemoryScopeSchema.optional(),
  projectId: IdSchema.nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  category: MemoryCategorySchema.optional(),
  status: MemoryStatusSchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
  relatedPaths: z.array(z.string().min(1).max(500)).max(50).optional(),
  supersededById: IdSchema.nullable().optional(),
  locked: z.boolean().optional(),
  clearConflict: z.boolean().optional(),
  expectedVersion: z.number().int().min(1).optional(),
  changeReason: z.string().max(500).optional(),
});
export type UpdateMemoryRequest = z.infer<typeof UpdateMemoryRequestSchema>;
export type UpdateMemoryRequestInput = z.input<typeof UpdateMemoryRequestSchema>;

export const MemoryRollbackRequestSchema = z.object({
  targetVersion: z.number().int().positive().optional(),
  reason: z.string().max(500).optional(),
});
export type MemoryRollbackRequest = z.infer<typeof MemoryRollbackRequestSchema>;

export const UpsertMemoryRequestSchema = MemoryClassificationSchema.extend({
  ...decisions,
  ...writeSource,
  scope: MemoryScopeSchema.optional(),
  projectId: IdSchema.nullable().optional(),
  gitRemote: z.string().max(500).nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  workspaceBound: z.boolean().optional(),
  category: MemoryCategorySchema.default('general'),
  title: z.string().min(1).max(200),
  summary: z.string().max(200).nullable().optional(),
  content: z.string().min(1).max(20000),
  tags: z.array(z.string().min(1).max(50)).max(20).default([]),
  relatedPaths: z.array(z.string().min(1).max(500)).max(50).default([]),
  confidence: z.number().min(0).max(1).optional(),
  autoExtracted: z.boolean().default(false),
  sourceType: writeSource.sourceType.default('manual'),
  sourceSessionId: IdSchema.nullable().optional(),
  sourceTaskId: IdSchema.nullable().optional(),
  sourceRequirementId: IdSchema.nullable().optional(),
  sourceNodeId: IdSchema.nullable().optional(),
  targetMemoryId: IdSchema.nullable().optional(),
  dedupThreshold: z.number().min(0.5).max(0.99).optional(),
  embedding: z.array(z.number()).max(2048).optional(),
});
export type UpsertMemoryRequest = z.infer<typeof UpsertMemoryRequestSchema>;
export type UpsertMemoryRequestInput = z.input<typeof UpsertMemoryRequestSchema>;

export const UpsertMemoryResultSchema = z.object({
  publication: z.object({
    status: z.enum(['created', 'updated', 'corroborated', 'conflicted', 'unchanged', 'skipped']),
    reason: z.string().optional(),
    memoryId: IdSchema.optional(),
    version: z.number().int().positive().optional(),
  }).optional(),
  evidenceId: IdSchema.nullable().optional(),
  action: MemoryUpsertActionSchema,
  memory: MemorySchema.nullable(),
  matchedMemoryId: IdSchema.nullable().optional(),
  similarity: z.number().min(0).max(1).nullable().optional(),
  promotedMemoryIds: z.array(IdSchema).default([]),
  reason: z.string().nullable().optional(),
  secretFindingCount: z.number().int().nonnegative().optional(),
});
export type UpsertMemoryResult = z.infer<typeof UpsertMemoryResultSchema>;

export const MemoryVerifyRequestSchema = z.object({
  status: z.enum(['active', 'stale', 'archived']).optional(),
  confidenceDelta: z.number().min(-0.5).max(0.5).optional(),
  reason: z.string().max(500).optional(),
});
export type MemoryVerifyRequest = z.infer<typeof MemoryVerifyRequestSchema>;

export const MemoryPromoteRequestSchema = z.object({
  targetScope: z.enum(['department', 'company']),
  targetDepartmentId: IdSchema.nullable().optional(),
  reason: z.string().max(500).optional(),
});
export type MemoryPromoteRequest = z.infer<typeof MemoryPromoteRequestSchema>;

export const MemoryStaleCheckRequestSchema = z.object({
  projectId: IdSchema.nullable().optional(),
  gitRemote: z.string().max(500).nullable().optional(),
  /** Repo-relative paths that were modified, renamed, or deleted */
  changedPaths: z.array(z.string().min(1).max(500)).min(1).max(500),
  /** Subset of changedPaths that were deleted */
  deletedPaths: z.array(z.string().min(1).max(500)).max(500).default([]),
  markStale: z.boolean().default(true),
});
export type MemoryStaleCheckRequest = z.infer<
  typeof MemoryStaleCheckRequestSchema
>;

export const MemoryStaleCheckResponseSchema = z.object({
  affectedMemoryIds: z.array(IdSchema),
  markedStaleCount: z.number().int().nonnegative(),
});
export type MemoryStaleCheckResponse = z.infer<
  typeof MemoryStaleCheckResponseSchema
>;

// ============================================================
// List, Hybrid Search, and Incremental Delta Sync Index
// ============================================================

export const MemoryListQuerySchema = z.object({
  review: z.enum(['stale_or_expired', 'expired', 'has_conflict', 'locked']).optional(),
  sharedOnly: QueryBooleanSchema.optional(),
  unclassified: QueryBooleanSchema.default(false),
  manage: QueryBooleanSchema.default(false),
  domain: term.optional(),
  teamId: IdSchema.optional(),
  scope: MemorySearchScopeFilterSchema.optional(),
  projectId: IdSchema.optional(),
  departmentId: IdSchema.optional(),
  category: MemoryCategorySchema.optional(),
  status: MemoryStatusSchema.optional(),
  sourceType: MemorySourceTypeSchema.optional(),
  includeStale: QueryBooleanSchema.default(false),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
export type MemoryListQuery = z.infer<typeof MemoryListQuerySchema>;

export const MemorySearchQuerySchema = z.object({
  sharedOnly: QueryBooleanSchema.optional(),
  manage: QueryBooleanSchema.default(false),
  domain: term.optional(),
  asOf: instant.optional(),
  groupSessionId: IdSchema.optional(),
  requirementId: IdSchema.optional(),
  q: z.string().min(1).max(300),
  scope: MemorySearchScopeFilterSchema.default('all'),
  projectId: IdSchema.nullable().optional(),
  gitRemote: z.string().max(500).nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  departmentIds: z.union([z.string(), z.array(IdSchema)]).optional(),
  category: MemoryCategorySchema.optional(),
  status: MemoryStatusSchema.optional(),
  sourceType: MemorySourceTypeSchema.optional(),
  includeStale: QueryBooleanSchema.default(false),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
export type MemorySearchQuery = z.infer<typeof MemorySearchQuerySchema>;
export type MemorySearchQueryInput = z.input<typeof MemorySearchQuerySchema>;

export const MemorySearchHitSchema = z.object({
  memory: MemorySchema,
  score: z.number(),
  vectorScore: z.number().optional(),
  lexicalScore: z.number().optional(),
  scopeWeight: z.number().optional(),
  snippet: z.string(),
  matchedTerms: z.array(z.string()).default([]),
});
export type MemorySearchHit = z.infer<typeof MemorySearchHitSchema>;

export const MemorySearchResultSchema = z.object({
  query: z.string(),
  hits: z.array(MemorySearchHitSchema),
  total: z.number().int().nonnegative(),
  searchMode: z.enum(['hybrid', 'vector', 'lexical']).optional(),
});
export type MemorySearchResult = z.infer<typeof MemorySearchResultSchema>;

export const MemoryIndexEntrySchema = z.object({
  ...knowledgeFields,
  id: IdSchema,
  scope: MemoryScopeSchema,
  projectId: IdSchema.nullable().optional(),
  departmentId: IdSchema.nullable().optional(),
  category: MemoryCategorySchema.default('general'),
  status: MemoryStatusSchema.default('active'),
  sourceType: MemorySourceTypeSchema.optional(),
  title: z.string().min(1),
  summary: z.string().max(400),
  shortSummary: z.string().max(32).optional(),
  tags: z.array(z.string()).default([]),
  relatedPaths: z.array(z.string()).default([]),
  confidence: z.number().min(0).max(1).default(0.5),
  corroborationCount: z.number().int().min(0).default(1),
  version: z.number().int().min(1).default(1),
  updatedAt: IsoDateTimeSchema,
});
export type MemoryIndexEntry = z.infer<typeof MemoryIndexEntrySchema>;

export const MemorySyncQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).optional(),
  since: IsoDateTimeSchema.optional(),
  projectId: IdSchema.nullable().optional(),
  gitRemote: z.string().max(500).nullable().optional(),
  departmentIds: z.union([z.string(), z.array(IdSchema)]).optional(),
  sourceType: MemorySourceTypeSchema.optional(),
  includePrivate: QueryBooleanSchema.default(true),
  topK: z.coerce.number().int().min(1).max(50).default(12),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export type MemorySyncQuery = z.infer<typeof MemorySyncQuerySchema>;

export const MemorySyncResponseSchema = z.object({
  visibleIds: z.array(IdSchema).optional(),
  teamId: IdSchema,
  serverTime: IsoDateTimeSchema,
  nextCursor: IsoDateTimeSchema,
  indexHash: z.string().min(1),
  entries: z.array(MemoryIndexEntrySchema),
  deletedIds: z.array(IdSchema).default([]),
  sessionStartTopK: z.array(MemoryIndexEntrySchema).default([]),
  hasMore: z.boolean().default(false),
});
export type MemorySyncResponse = z.infer<typeof MemorySyncResponseSchema>;

// ============================================================
// Progressive Retrieval: Knowledge Network, Summaries & Batch Get
// ============================================================

export const MemoryNetworkScopeSchema = z.enum([
  'personal',
  'project',
  'department',
  'company',
]);
export type MemoryNetworkScope = z.infer<typeof MemoryNetworkScopeSchema>;

export const MemoryNetworkTagEntrySchema = z.object({
  tag: z.string().trim().min(1).max(80),
  count: z.number().int().nonnegative(),
});
export type MemoryNetworkTagEntry = z.infer<typeof MemoryNetworkTagEntrySchema>;

export const MemoryNetworkBucketSchema = z.object({
  scope: MemoryNetworkScopeSchema,
  id: IdSchema.optional(),
  name: z.string().optional(),
  totalCount: z.number().int().nonnegative(),
  tags: z.array(z.string().trim().min(1).max(80)),
});
export type MemoryNetworkBucket = z.infer<typeof MemoryNetworkBucketSchema>;

export const MemoryKnowledgeNetworkSchema = z.object({
  scopes: z.array(MemoryNetworkBucketSchema),
});
export type MemoryKnowledgeNetwork = z.infer<typeof MemoryKnowledgeNetworkSchema>;

export const ListMemorySummariesRequestSchema = z.object({
  scope: MemoryNetworkScopeSchema,
  tags: z.array(z.string().trim().min(1).max(80)).min(1).max(50),
  matchMode: z.enum(['any', 'all']).optional(),
  projectId: z.string().trim().min(1).max(200).optional(),
  departmentId: z.string().min(1).optional(),
  includeStale: z.boolean().optional(),
  limit: z.number().int().min(1).max(MEMORY_SUMMARIES_MAX_LIMIT).optional(),
});
export type ListMemorySummariesRequest = z.infer<
  typeof ListMemorySummariesRequestSchema
>;

export const MemorySummaryItemSchema = z.object({
  id: IdSchema,
  summary: z.string(),
  tags: z.array(z.string()).optional(),
  projectName: z.string().optional(),
  status: MemoryStatusSchema.optional(),
});
export type MemorySummaryItem = z.infer<typeof MemorySummaryItemSchema>;

export const ListMemorySummariesResponseSchema = z.object({
  ok: z.literal(true),
  scope: MemoryNetworkScopeSchema,
  projectName: z.string().optional(),
  total: z.number().int().nonnegative(),
  truncated: z.boolean(),
  items: z.array(MemorySummaryItemSchema),
});
export type ListMemorySummariesResponse = z.infer<
  typeof ListMemorySummariesResponseSchema
>;

export const GetMemoriesRequestSchema = z.object({
  ids: z.array(z.string().trim().min(1)).min(1).max(MEMORY_GET_BATCH_MAX),
  scope: MemoryNetworkScopeSchema.optional(),
});
export type GetMemoriesRequest = z.infer<typeof GetMemoriesRequestSchema>;

export const GetMemoryDetailItemSchema = z.object({
  id: IdSchema,
  version: z.number().int().positive(),
  scope: MemoryNetworkScopeSchema,
  title: z.string(),
  summary: z.string(),
  content: z.string(),
  category: MemoryCategorySchema.optional(),
  factKind: z.enum(['rule', 'implementation', 'observation', 'experience']).optional(),
  tags: z.array(z.string()).default([]),
  domains: z.array(z.string()).optional(),
  projectId: IdSchema.nullable().optional(),
  projectName: z.string().optional(),
  departmentId: IdSchema.nullable().optional(),
  conditions: MemoryClassificationSchema.shape.conditions,
  validUntil: IsoDateTimeSchema.nullable().optional(),
  status: MemoryStatusSchema.optional(),
  locked: z.boolean().optional(),
  conflictNote: MemoryConflictNoteSchema.nullable().optional(),
  relatedPaths: z.array(z.string()).optional(),
  updatedAt: IsoDateTimeSchema.optional(),
});
export type GetMemoryDetailItem = z.infer<typeof GetMemoryDetailItemSchema>;

export const GetMemoriesResponseSchema = z.object({
  ok: z.literal(true),
  memories: z.array(GetMemoryDetailItemSchema),
  notFoundIds: z.array(z.string()).optional(),
});
export type GetMemoriesResponse = z.infer<typeof GetMemoriesResponseSchema>;

// Both the automatic desktop context and the MCP results use the same bounded evidence view.
export function memoryForTask(entry: Pick<Memory,
  'id' | 'version' | 'scope' | 'audienceSessionId' | 'projectId' | 'status' | 'factKind' | 'parentMemoryId' |
  'exceptions' | 'moreExceptions' |
  'referenceOnly' | 'validFrom' | 'validUntil' | 'conditions' | 'domains' | 'tags' | 'aliases' | 'title' | 'content' | 'evidence'>) {
  return {
    id: entry.id, version: entry.version, scope: entry.scope,
    audienceSessionId: entry.audienceSessionId, projectId: entry.projectId,
    status: entry.status, factKind: entry.factKind, parentMemoryId: entry.parentMemoryId,
    exceptions: entry.exceptions, moreExceptions: entry.moreExceptions,
    referenceOnly: entry.referenceOnly,
    validFrom: entry.validFrom, validUntil: entry.validUntil,
    conditions: entry.conditions, domains: entry.domains, tags: entry.tags, aliases: entry.aliases,
    title: entry.title, content: entry.content.slice(0, 600),
    truncated: entry.content.length > 600 || undefined,
    warning: entry.status === 'conflicted' ? '矛盾待核实，不得作为事实'
      : entry.status === 'stale' || entry.status === 'archived' ? '已失效，不得作为当前事实'
      : entry.referenceOnly ? '仅其他项目参考，不能当作本项目事实'
        : !entry.evidence?.some(e => e.verified && e.relation !== 'conflict' && !e.withdrawnAt && !e.retiredAt)
          ? '出处待核实，仅作线索'
          : entry.conditions?.length || entry.parentMemoryId || entry.exceptions?.length
            ? '先核对适用条件和例外。条件不明时不得直接套用。' : undefined,
    sources: entry.evidence?.filter((e) => !e.withdrawnAt && !e.retiredAt).slice(0, 3).map(
      ({ kind, sourceId, version, locator, verified }) => ({ kind, sourceId, version, locator, verified })
    )
  };
}
