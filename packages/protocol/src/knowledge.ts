import { z } from 'zod';
import { IdSchema } from './common.js';
import {
  MemoryKnowledgeNetworkSchema,
  type MemoryKnowledgeNetwork,
} from './memories.js';

export const KNOWLEDGE_SEARCH_MAX_LIMIT = 100;

const term = z.string().trim().min(1).max(80);

export const WorkKnowledgeProjectSchema = z.object({
  id: IdSchema,
  name: z.string(),
  gitRemote: z.string().nullable().optional(),
});
export type WorkKnowledgeProject = z.infer<typeof WorkKnowledgeProjectSchema>;

/** Effective context of one authorized work session, separate from user preferences. */
export const WorkKnowledgeSchema = z.object({
  projectId: IdSchema.nullable(),
  projectName: z.string().nullable(),
  departmentId: IdSchema.nullable(),
  departmentName: z.string().nullable(),
  domain: term.nullable(),
  projects: z.array(WorkKnowledgeProjectSchema).optional(),
  departments: z.array(z.object({ id: IdSchema, name: z.string() })).optional(),
  knownDomains: z.array(term).optional(),
  memoryNetwork: MemoryKnowledgeNetworkSchema.optional(),
  skills: z.array(z.object({
    id: IdSchema, name: z.string(),
    domains: z.array(term).optional(), tags: z.array(term).optional(), actions: z.array(term).optional(),
  })),
});
export type WorkKnowledge = z.infer<typeof WorkKnowledgeSchema>;
export const KnowledgeTermSchema = z.object({
  kind: z.enum(['domain', 'tag']),
  name: term,
  aliases: z.array(term).max(40).default([]),
  departmentIds: z.array(IdSchema).max(100).default([]),
  projectIds: z.array(IdSchema).max(200).default([]),
}).strict();

export type KnowledgeCatalog = {
  departments: { id: string; name: string }[];
  domains: Array<Omit<z.infer<typeof KnowledgeTermSchema>, 'kind'> & { id: string }>;
  tags: { id: string; name: string; aliases: string[] }[];
  discovered?: { domains: string[]; tags: string[] };
  coverage?: {
    memories: { total: number; classified: number };
    skills: { total: number; classified: number; reads: number; applied: number; succeeded: number; corrected: number };
  };
};

export const KnowledgeClassificationSchema = z.object({
  kind: z.enum(['memory', 'skill']),
  id: IdSchema,
  version: z.number().int().positive(),
  domains: z.array(term).min(1).max(12),
  tags: z.array(term.max(50)).min(1).max(20),
  actions: z.array(term).max(12).default([]),
}).strict();
export const KnowledgeUpdateSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('domain'), domain: term }),
  z.object({ kind: z.literal('memory_search'), domain: term.nullable(),
    hits: z.array(z.object({ memory: z.object({ id: IdSchema, title: z.string() }) })) }),
  z.object({ kind: z.literal('read'), id: IdSchema, name: z.string(), usageId: IdSchema, domain: term.optional() }),
  z.object({ kind: z.literal('applied'), usageId: IdSchema, outcome: z.string() }),
]);

// One latest visible change per item. Inactive items have no executable content.
export type KnowledgeChange = {
  kind: 'memory' | 'skill';
  id: string;
  title: string;
  version: number;
  scope: 'company' | 'department' | 'project' | 'team';
  departmentId: string | null;
  state: 'published' | 'updated' | 'unavailable' | 'conflicted';
  updatedAt: string;
};

export interface FormatMemoryKnowledgeNetworkOptions {
  maxChars?: number;
  maxTagsPerScope?: number;
}

/**
 * Formats a `MemoryKnowledgeNetwork` into a compact, deterministic Turn-1 prompt block:
 * ```text
 * Knowledge Network (scope -> tags):
 * - personal (N): tag1, tag2
 * - project · <name> (N): tag1, tag2
 * - department · <name> (N): tag1, tag2
 * - company (N): tag1, tag2
 * ```
 */
export function formatMemoryKnowledgeNetwork(
  network: MemoryKnowledgeNetwork | null | undefined,
  options: FormatMemoryKnowledgeNetworkOptions = {},
): string {
  const buckets = (network?.scopes ?? []).filter((b) => b.totalCount > 0);
  if (buckets.length === 0) return '';

  const maxChars = Math.max(80, Math.floor(options.maxChars ?? 1500));
  const maxTagsPerScope = Math.max(1, Math.floor(options.maxTagsPerScope ?? 35));
  const header = 'Knowledge Network (scope -> tags):';
  const lines: string[] = [header];
  let currentLength = header.length;

  for (let idx = 0; idx < buckets.length; idx += 1) {
    const bucket = buckets[idx]!;
    const seen = new Set<string>();
    const dedupedTags: string[] = [];
    for (const raw of bucket.tags) {
      const cleaned = raw.trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      dedupedTags.push(cleaned);
    }

    const label =
      bucket.scope === 'project' || bucket.scope === 'department'
        ? bucket.name?.trim() || bucket.id?.trim()
          ? `${bucket.scope} · ${bucket.name?.trim() || bucket.id?.trim()}`
          : bucket.scope
        : bucket.scope;
    const prefix = `- ${label} (${bucket.totalCount}): `;

    let line: string;
    if (dedupedTags.length === 0) {
      line = `${prefix}(untagged — use search_memory)`;
    } else {
      const shown = dedupedTags.slice(0, maxTagsPerScope);
      const omitted = dedupedTags.length - shown.length;
      line =
        omitted > 0
          ? `${prefix}${shown.join(', ')}, (+${omitted} more)`
          : `${prefix}${shown.join(', ')}`;
    }

    const remainingScopes = buckets.length - idx;
    const moreScopesFooter = remainingScopes > 0 ? `\n(+${remainingScopes} more)` : '';
    const candidateLength = currentLength + 1 + line.length;

    if (candidateLength <= maxChars) {
      lines.push(line);
      currentLength = candidateLength;
      continue;
    }

    // Try trimming the current bucket's tag list to fit cleanly within maxChars.
    const availableForLine = maxChars - currentLength - 1;
    if (dedupedTags.length > 0 && availableForLine >= prefix.length + 12) {
      const fitted: string[] = [];
      let used = prefix.length;
      for (let t = 0; t < Math.min(dedupedTags.length, maxTagsPerScope); t += 1) {
        const tag = dedupedTags[t]!;
        const remainingAfter = dedupedTags.length - (t + 1);
        const suffix = remainingAfter > 0 ? `, (+${remainingAfter} more)` : '';
        const sep = fitted.length > 0 ? ', ' : '';
        if (used + sep.length + tag.length + suffix.length > availableForLine) {
          break;
        }
        fitted.push(tag);
        used += sep.length + tag.length;
      }
      if (fitted.length > 0) {
        const omitted = dedupedTags.length - fitted.length;
        const trimmedLine =
          omitted > 0
            ? `${prefix}${fitted.join(', ')}, (+${omitted} more)`
            : `${prefix}${fitted.join(', ')}`;
        lines.push(trimmedLine);
        currentLength += 1 + trimmedLine.length;
        const afterRemaining = buckets.length - (idx + 1);
        if (afterRemaining > 0 && currentLength + 1 + `(+${afterRemaining} more)`.length <= maxChars) {
          lines.push(`(+${afterRemaining} more)`);
        }
        break;
      }
    }

    if (lines.length > 1 && currentLength + moreScopesFooter.length <= maxChars) {
      lines.push(`(+${remainingScopes} more)`);
    }
    break;
  }

  return lines.join('\n');
}
