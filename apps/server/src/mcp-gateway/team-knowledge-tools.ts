import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  KNOWLEDGE_SEARCH_MAX_LIMIT,
  MEMORY_GET_BATCH_MAX,
  MEMORY_SUMMARIES_MAX_LIMIT,
  MEMORY_SUMMARY_MAX_CHARS,
  MemoryCategorySchema,
} from '@tboat/protocol';
import {
  executeTeamMemoryAction,
  type TeamKnowledgeActorContext,
} from '../services/team-memory-service.js';
import { executeTeamSkillAction } from '../services/team-skill-service.js';

export type TeamKnowledgeToolContext = TeamKnowledgeActorContext;

function toToolResult(outcome: { isError: boolean; data: Record<string, unknown> }) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(outcome.data),
      },
    ],
    ...(outcome.isError ? { isError: true } : {}),
  };
}

export const TEAM_MEMORY_MCP_INSTRUCTIONS =
  'For lookup, check the Turn-1 Knowledge Network (scope -> tags), call list_memory_summaries({ scope, tags: [...] }) with 1+ relevant tags picked from the Knowledge Network (full-scope listing without tags is disabled; use search_memory for fuzzy or untagged lookup), then batch all needed IDs into ONE get_memories({ ids: [...] }) call. Shared team memory stores durable, cross-task knowledge useful to other teammates weeks later — save proactively with a <=15-char summary and 1+ concise tags so entries stay discoverable in the Knowledge Network (search once first to avoid duplicates), and skip single-component edits, unmerged local previews/WIP ("仅本地验证"/"本地预览"), and routine debug noise.';

export const LIST_MEMORY_SUMMARIES_TOOL_DESCRIPTION =
  'Primary lookup step 1: list concise <=15-char summaries and IDs (max 100, without full content) for one shared scope (project/department/company) filtered by 1+ required tags picked from the Turn-1 Knowledge Network (matches both tags and domains; full-scope listing without tags is disabled — use search_memory for untagged/fuzzy lookup). Next, batch all relevant IDs in one get_memories({ ids: [...] }) call.';

export const GET_MEMORIES_TOOL_DESCRIPTION =
  'Primary lookup step 2: batch-fetch full memory details (content, version, tags, domains, conditions) for 1..20 memory IDs in a single call. Always pass all needed IDs together in ids: [...] rather than calling one-by-one.';

export const SEARCH_MEMORY_TOOL_DESCRIPTION =
  'Fallback hybrid search across shared team business rules, code/service/DB-table mappings, cross-module contracts, conventions, decisions, and stable codebase/API pitfalls when no tag clearly matches or for exact keyword/path lookup. Example: {queries:["refund policy", "退款规则"]}.';

export const SAVE_MEMORY_TOOL_DESCRIPTION =
  'Save durable, cross-task shared team memory (project/department/company) useful to other teammates weeks later: business rules/metric definitions, code/service/DB-table mappings and cross-module contracts, env/build/deploy/auth conventions, confirmed decisions, and stable real-world traps in the existing codebase, toolchain, or external APIs. Always include a concise <=15-char summary and 1+ concise tags so the memory stays discoverable in the Knowledge Network. Skip single-file/component bugfixes, CSS/layout/DOM/timer tweaks, unmerged/local-preview/WIP findings ("仅本地验证"/"本地预览"), session logs, generic public library docs, secrets, and PII. Search first to avoid duplicates.';

export const UPDATE_MEMORY_TOOL_DESCRIPTION =
  'Update an existing shared memory (patch, replace, flag_conflict, or mark_stale) using id and expectedVersion from get_memories or search_memory. Apply patch/replace for verified, durable team-wide changes (skip unmerged/local-preview/WIP tweaks); use mark_stale when obsolete or flag_conflict to dispute a policy.';

const conditionSchema = z.object({
  key: z.string().min(1).max(80).describe('Condition dimension (e.g. "env", "channel", "region").'),
  value: z.string().min(1).max(500).describe('Applicable condition value (e.g. "production").'),
});

export const ListMemorySummariesArgsShape = {
  scope: z
    .enum(['project', 'department', 'company'])
    .describe('Required single shared scope to browse: "project", "department", or "company".'),
  tags: z
    .array(z.string().trim().min(1).max(80))
    .min(1)
    .max(50)
    .describe(
      'Required 1..50 tags/domains picked from the Turn-1 Knowledge Network (full-scope fetch without tags is disallowed).',
    ),
  matchMode: z
    .enum(['any', 'all'])
    .optional()
    .describe('Multi-tag matching mode: "any" (OR, ranked by matched-tag count, default) or "all" (AND).'),
  projectId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional registered Git project ID or name for scope="project".'),
  departmentId: z
    .string()
    .min(1)
    .optional()
    .describe('Optional department ID filter for scope="department".'),
  includeStale: z.boolean().optional().describe('Include stale/expired memories when true.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MEMORY_SUMMARIES_MAX_LIMIT)
    .optional()
    .describe(`Max summaries to return (default ${MEMORY_SUMMARIES_MAX_LIMIT}, hard cap ${MEMORY_SUMMARIES_MAX_LIMIT}).`),
};

export const GetMemoriesArgsShape = {
  ids: z
    .array(z.string().trim().min(1))
    .min(1)
    .max(MEMORY_GET_BATCH_MAX)
    .describe(
      `Required 1..${MEMORY_GET_BATCH_MAX} memory IDs to fetch in one batch call (e.g. ["m7k2p9x", "m3a8q1c"]).`,
    ),
};

export const SearchMemoryArgsShape = {
  query: z.string().max(300).optional().describe('Single search query.'),
  queries: z
    .array(z.string().min(1).max(300))
    .max(5)
    .optional()
    .describe('1-5 parallel search queries (e.g. English + Chinese terms).'),
  scope: z
    .enum(['all', 'project', 'department', 'company'])
    .optional()
    .describe('Shared memory scope filter (default "all").'),
  projectId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional registered Git project ID or name for scope="project".'),
  departmentId: z.string().min(1).optional().describe('Optional department ID filter.'),
  includeStale: z.boolean().optional().describe('Include stale/expired memories when true.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(KNOWLEDGE_SEARCH_MAX_LIMIT)
    .optional()
    .describe('Max results to return (default 8).'),
};

export const SaveMemoryArgsShape = {
  title: z.string().min(1).max(200).describe('Concise topic title (<=200 chars).'),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      `Ultra-concise summary (<=${MEMORY_SUMMARY_MAX_CHARS} chars / 15字以内) shown in list_memory_summaries; auto-clamped to ${MEMORY_SUMMARY_MAX_CHARS} chars or derived from title if omitted.`,
    ),
  content: z
    .string()
    .min(1)
    .max(20000)
    .describe(
      'Self-contained, reusable rule, mapping, contract, decision, or codebase/API constraint.',
    ),
  scope: z
    .enum(['project', 'department', 'company'])
    .optional()
    .describe(
      'Shared audience: "project" (durable repo-level knowledge for a registered Git repo), "department" (team/domain rule), or "company" (org-wide policy/business definition).',
    ),
  projectId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'Registered Git project ID or name for scope="project" (auto-bound in a single-repo workspace; pass explicitly across multiple repos).',
    ),
  departmentId: z
    .string()
    .min(1)
    .optional()
    .describe('Target department ID for scope="department" when belonging to multiple departments.'),
  domains: z
    .array(z.string().min(1).max(80))
    .max(12)
    .optional()
    .describe('Business or technical domains (e.g. ["billing", "auth"]).'),
  tags: z
    .array(z.string().min(1).max(50))
    .max(20)
    .optional()
    .describe(
      '1+ concise reusable topic keywords (strongly recommended so the memory stays discoverable in the Knowledge Network).',
    ),
  conditions: z
    .array(conditionSchema)
    .max(24)
    .optional()
    .describe('Applicability boundaries when the fact applies only under specific conditions.'),
  validUntil: z
    .string()
    .nullable()
    .optional()
    .describe('Optional ISO-8601 expiry timestamp for time-bounded policies or transitions.'),
  category: MemoryCategorySchema.optional().describe(
    'Knowledge category: domain_rule (business definition/policy), architecture (code/table map, invariant, contract), decision (confirmed choice), convention (team standard), environment (build/deploy/auth setup), pitfall (stable codebase/toolchain/API trap rather than a single-component fix), or general.',
  ),
  factKind: z
    .enum(['rule', 'implementation', 'observation', 'experience'])
    .optional()
    .describe(
      'Epistemic type: "rule" (policy/convention), "implementation" (existing system/code/schema behavior), "experience" (reusable engineering/toolchain lesson), or "observation" (verified environment/runtime fact).',
    ),
  relatedPaths: z
    .array(z.string().min(1).max(300))
    .max(50)
    .optional()
    .describe('Repo-relative paths of stable files or configs this memory relates to.'),
  source: z
    .enum(['autonomous', 'pre_compact', 'explicit'])
    .optional()
    .describe(
      'Origin: "autonomous" (same-turn capture), "pre_compact" (compaction extraction of unsaved durable team facts; skip if none), or "explicit" (user requested).',
    ),
};

export const UpdateMemoryArgsShape = {
  id: z.string().min(1).describe('Target shared memory ID from get_memories or search_memory.'),
  expectedVersion: z
    .number()
    .int()
    .positive()
    .describe('Current version from get_memories or search_memory (required for optimistic concurrency).'),
  action: z
    .enum(['patch', 'replace', 'flag_conflict', 'mark_stale'])
    .describe(
      '"patch" (targeted oldText->newText edit), "replace" (full content rewrite), "flag_conflict" (record dispute note), or "mark_stale" (flag outdated memory).',
    ),
  oldText: z.string().min(1).optional().describe('Exact unique substring to replace when action="patch".'),
  newText: z.string().optional().describe('Replacement text when action="patch".'),
  content: z
    .string()
    .min(1)
    .max(20000)
    .optional()
    .describe('Full updated reusable content when action="replace".'),
  title: z.string().min(1).max(200).optional().describe('Optional updated topic title.'),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(`Optional updated concise summary (<=${MEMORY_SUMMARY_MAX_CHARS} chars / 15字以内).`),
  claim: z.string().min(1).max(2000).optional().describe('Disputed statement or correction when action="flag_conflict".'),
  reason: z.string().max(1000).optional().describe('Brief reason for this update, conflict flag, or staleness mark.'),
  domains: z.array(z.string().min(1).max(80)).max(12).optional().describe('Updated business/technical domains.'),
  tags: z.array(z.string().min(1).max(50)).max(20).optional().describe('Updated topic keywords.'),
  conditions: z.array(conditionSchema).max(24).optional().describe('Updated applicability boundaries.'),
  relatedPaths: z.array(z.string().min(1).max(300)).max(50).optional().describe('Updated repo-relative paths.'),
  validUntil: z.string().nullable().optional().describe('Updated ISO-8601 expiry timestamp, or null to clear.'),
  category: MemoryCategorySchema.optional().describe('Updated knowledge category.'),
  factKind: z
    .enum(['rule', 'implementation', 'observation', 'experience'])
    .optional()
    .describe('Updated epistemic type: rule | implementation | observation | experience.'),
  source: z
    .enum(['autonomous', 'pre_compact', 'explicit'])
    .optional()
    .describe('Origin: autonomous | pre_compact | explicit.'),
};

export const SearchSkillArgsShape = {
  query: z.string().max(300).optional(),
  queries: z.array(z.string().min(1).max(300)).max(5).optional(),
  scope: z.enum(['all', 'department', 'company']).optional(),
  departmentId: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(KNOWLEDGE_SEARCH_MAX_LIMIT).optional(),
};

export const ReadSkillArgsShape = {
  slug: z.string().min(1).max(80).optional(),
  id: z.string().min(1).optional(),
};

export const SaveSkillArgsShape = {
  name: z.string().min(1).max(200),
  description: z.string().min(1).max(600),
  content: z.string().min(1).max(60000),
  slug: z.string().min(1).max(80).optional(),
  scope: z.enum(['department', 'company']).optional(),
  departmentId: z.string().min(1).optional(),
  domains: z.array(z.string().min(1).max(80)).max(12).optional(),
  tags: z.array(z.string().min(1).max(50)).max(20).optional(),
  actions: z.array(z.string().min(1).max(80)).max(12).optional(),
  enforcementMode: z.enum(['optional', 'mandatory']).optional(),
  targetAgents: z.array(z.enum(['codex', 'antigravity'])).min(1).optional(),
  reason: z.string().max(1000).optional(),
  source: z.enum(['autonomous', 'pre_compact', 'explicit']).optional(),
};

export const UpdateSkillArgsShape = {
  slug: z.string().min(1).max(80).optional(),
  id: z.string().min(1).optional(),
  expectedVersion: z.number().int().positive(),
  action: z.enum(['patch', 'edit', 'mark_deprecated']),
  oldText: z.string().min(1).optional(),
  newText: z.string().optional(),
  content: z.string().min(1).max(60000).optional(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().min(1).max(600).optional(),
  reason: z.string().max(1000).optional(),
  domains: z.array(z.string().min(1).max(80)).max(12).optional(),
  tags: z.array(z.string().min(1).max(50)).max(20).optional(),
  actions: z.array(z.string().min(1).max(80)).max(12).optional(),
  enforcementMode: z.enum(['optional', 'mandatory']).optional(),
  targetAgents: z.array(z.enum(['codex', 'antigravity'])).min(1).optional(),
  source: z.enum(['autonomous', 'pre_compact', 'explicit']).optional(),
};

/**
 * Option A `tboat-memory` MCP tools: 5 crisp verb tools backed by `executeTeamMemoryAction`.
 */
export function registerTeamMemoryMcpTools(
  server: McpServer,
  toolCtx: TeamKnowledgeToolContext,
): void {
  server.tool(
    'list_memory_summaries',
    LIST_MEMORY_SUMMARIES_TOOL_DESCRIPTION,
    ListMemorySummariesArgsShape,
    async (args) =>
      toToolResult(await executeTeamMemoryAction(toolCtx, { action: 'list_summaries', ...args })),
  );

  server.tool(
    'get_memories',
    GET_MEMORIES_TOOL_DESCRIPTION,
    GetMemoriesArgsShape,
    async (args) =>
      toToolResult(await executeTeamMemoryAction(toolCtx, { action: 'get', ...args })),
  );

  server.tool(
    'search_memory',
    SEARCH_MEMORY_TOOL_DESCRIPTION,
    SearchMemoryArgsShape,
    async (args) => toToolResult(await executeTeamMemoryAction(toolCtx, { action: 'search', ...args })),
  );

  server.tool(
    'save_memory',
    SAVE_MEMORY_TOOL_DESCRIPTION,
    SaveMemoryArgsShape,
    async (args) => toToolResult(await executeTeamMemoryAction(toolCtx, { action: 'add', ...args })),
  );

  server.tool(
    'update_memory',
    UPDATE_MEMORY_TOOL_DESCRIPTION,
    UpdateMemoryArgsShape,
    async (args) => toToolResult(await executeTeamMemoryAction(toolCtx, args)),
  );
}

/**
 * Option A `tboat-skill` MCP tools: 4 crisp verb tools backed by `executeTeamSkillAction`.
 */
export function registerTeamSkillMcpTools(
  server: McpServer,
  toolCtx: TeamKnowledgeToolContext,
): void {
  server.tool(
    'search_skill',
    'Search shared reusable team SOPs, checklists & runbooks. Example: {query:"release verification"}.',
    SearchSkillArgsShape,
    async (args) => toToolResult(await executeTeamSkillAction(toolCtx, { action: 'search', ...args })),
  );

  server.tool(
    'read_skill',
    'Read full SKILL.md content and current version by slug or id. Example: {slug:"staging-release-verify"}.',
    ReadSkillArgsShape,
    async (args) => toToolResult(await executeTeamSkillAction(toolCtx, { action: 'read', ...args })),
  );

  server.tool(
    'save_skill',
    'Create a new shared reusable team skill (department or company). Search first. Minimal call: {name, description, content}.',
    SaveSkillArgsShape,
    async (args) => toToolResult(await executeTeamSkillAction(toolCtx, { action: 'create', ...args })),
  );

  server.tool(
    'update_skill',
    'Update or deprecate an existing shared skill (patch, edit, or mark_deprecated). Requires slug or id and expectedVersion.',
    UpdateSkillArgsShape,
    async (args) => toToolResult(await executeTeamSkillAction(toolCtx, args)),
  );
}

export function registerTeamKnowledgeMcpTools(
  server: McpServer,
  toolCtx: TeamKnowledgeToolContext,
): void {
  registerTeamMemoryMcpTools(server, toolCtx);
  registerTeamSkillMcpTools(server, toolCtx);
}
