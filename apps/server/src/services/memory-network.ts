import { and, eq, gt, inArray, ne, or } from 'drizzle-orm';
import type { MemoryKnowledgeNetwork, MemoryNetworkBucket } from '@tboat/protocol';
import { memories } from '../db/schema.js';
import type { ServerContext } from '../lib/context.js';
import { memoryEffectiveAt } from './knowledge.js';
import { visibleMemoryFilter } from './memory-search.js';
import { loadProjectNameMap } from './project-resolver.js';
import { listActorDepartments } from './team-memory-service.js';

export interface BuildMemoryNetworkParams {
  teamId: string;
  userId: string;
  inGroup?: boolean;
  groupSessionId?: string | null;
  projectId?: string | null;
  workspaceProjectIds?: string[];
  departmentId?: string | null;
  maxTagsPerScope?: number;
}

interface TagAccumulator {
  display: string;
  count: number;
  latestMs: number;
}

interface BucketAccumulator {
  scope: 'project' | 'department' | 'company';
  id?: string;
  totalCount: number;
  tags: Map<string, TagAccumulator>;
}

/**
 * Aggregates the actor's authorized shared `scope -> tags` knowledge network.
 * Folds BOTH `tags` and `domains` (deduped case-insensitively per row) so legacy
 * memories classified only by `domains` remain discoverable.
 *
 * Enforces `visibleMemoryFilter`, active/effective status, non-private/non-handoff
 * boundaries, live `department_members` membership, and strict Group Bot intersection.
 */
export async function buildMemoryKnowledgeNetwork(
  ctx: ServerContext,
  params: BuildMemoryNetworkParams,
): Promise<MemoryKnowledgeNetwork> {
  const inGroup = Boolean(params.inGroup);
  const now = new Date();
  const maxTagsPerScope = Math.max(1, Math.min(params.maxTagsPerScope ?? 40, 100));

  const visible = await visibleMemoryFilter(ctx, {
    teamId: params.teamId,
    userId: params.userId,
    scope: 'all',
    privateAllowed: false,
    groupSessionId: inGroup ? (params.groupSessionId ?? null) : null,
    projectId: inGroup ? (params.projectId ?? null) : null,
    departmentId: inGroup ? (params.departmentId ?? null) : null,
    task: true,
    allProjects: !inGroup,
  });

  const rows = await ctx.db
    .select({
      scope: memories.scope,
      projectId: memories.projectId,
      departmentId: memories.departmentId,
      tags: memories.tags,
      domains: memories.domains,
      updatedAt: memories.updatedAt,
    })
    .from(memories)
    .where(
      and(
        visible,
        ne(memories.scope, 'private'),
        ne(memories.sourceType, 'requirement_handoff'),
        memoryEffectiveAt(now),
        or(
          inArray(memories.status, ['active', 'conflicted']),
          and(eq(memories.status, 'superseded'), gt(memories.validUntil, now)),
        ),
      ),
    );

  if (rows.length === 0) {
    return { scopes: [] };
  }

  const buckets = new Map<string, BucketAccumulator>();
  const projectIds = new Set<string>();

  for (const row of rows) {
    if (row.scope === 'private') continue;
    let bucketKey: string;
    let scope: 'project' | 'department' | 'company';
    let id: string | undefined;

    if (row.scope === 'project') {
      if (!row.projectId) continue;
      scope = 'project';
      id = row.projectId;
      bucketKey = `project:${row.projectId}`;
      projectIds.add(row.projectId);
    } else if (row.scope === 'department') {
      if (!row.departmentId) continue;
      scope = 'department';
      id = row.departmentId;
      bucketKey = `department:${row.departmentId}`;
    } else {
      scope = 'company';
      bucketKey = 'company';
    }

    let acc = buckets.get(bucketKey);
    if (!acc) {
      acc = { scope, id, totalCount: 0, tags: new Map() };
      buckets.set(bucketKey, acc);
    }
    acc.totalCount += 1;

    // Fold both `tags` and `domains`, deduped case-insensitively per memory row.
    const rowSeen = new Set<string>();
    const updatedMs = row.updatedAt.getTime();
    for (const raw of [...(row.tags ?? []), ...(row.domains ?? [])]) {
      const cleaned = raw.trim();
      if (!cleaned) continue;
      const lower = cleaned.toLowerCase();
      if (rowSeen.has(lower)) continue;
      rowSeen.add(lower);

      const existing = acc.tags.get(lower);
      if (existing) {
        existing.count += 1;
        if (updatedMs > existing.latestMs) {
          existing.latestMs = updatedMs;
        }
      } else {
        acc.tags.set(lower, { display: cleaned, count: 1, latestMs: updatedMs });
      }
    }
  }

  const [projectNameById, actorDepts] = await Promise.all([
    projectIds.size > 0
      ? loadProjectNameMap(ctx, params.teamId, Array.from(projectIds))
      : Promise.resolve(new Map<string, string>()),
    listActorDepartments(ctx, params.teamId, params.userId),
  ]);
  const deptNameById = new Map(actorDepts.map((d) => [d.id, d.name]));

  const finalizeTags = (tagMap: Map<string, TagAccumulator>): string[] =>
    Array.from(tagMap.values())
      .sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count;
        if (b.latestMs !== a.latestMs) return b.latestMs - a.latestMs;
        return a.display.localeCompare(b.display);
      })
      .slice(0, maxTagsPerScope)
      .map((entry) => entry.display);

  const projectPriority = new Map<string, number>();
  let nextPrio = 0;
  if (params.projectId) {
    projectPriority.set(params.projectId, nextPrio++);
  }
  for (const wsProjId of params.workspaceProjectIds ?? []) {
    if (!projectPriority.has(wsProjId)) {
      projectPriority.set(wsProjId, nextPrio++);
    }
  }

  const projectBuckets: MemoryNetworkBucket[] = [];
  const deptBuckets: MemoryNetworkBucket[] = [];
  let companyBucket: MemoryNetworkBucket | null = null;

  for (const acc of buckets.values()) {
    if (acc.totalCount <= 0) continue;
    const tags = finalizeTags(acc.tags);
    if (acc.scope === 'project' && acc.id) {
      projectBuckets.push({
        scope: 'project',
        id: acc.id,
        name: projectNameById.get(acc.id),
        totalCount: acc.totalCount,
        tags,
      });
    } else if (acc.scope === 'department' && acc.id) {
      deptBuckets.push({
        scope: 'department',
        id: acc.id,
        name: deptNameById.get(acc.id),
        totalCount: acc.totalCount,
        tags,
      });
    } else if (acc.scope === 'company') {
      companyBucket = {
        scope: 'company',
        totalCount: acc.totalCount,
        tags,
      };
    }
  }

  projectBuckets.sort((a, b) => {
    const ap = a.id ? (projectPriority.get(a.id) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    const bp = b.id ? (projectPriority.get(b.id) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    if (ap !== bp) return ap - bp;
    if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
    return (a.name ?? a.id ?? '').localeCompare(b.name ?? b.id ?? '');
  });

  deptBuckets.sort((a, b) => {
    const aBound = params.departmentId && a.id === params.departmentId ? 0 : 1;
    const bBound = params.departmentId && b.id === params.departmentId ? 0 : 1;
    if (aBound !== bBound) return aBound - bBound;
    if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
    return (a.name ?? a.id ?? '').localeCompare(b.name ?? b.id ?? '');
  });

  const scopes: MemoryNetworkBucket[] = [
    ...projectBuckets,
    ...deptBuckets,
    ...(companyBucket ? [companyBucket] : []),
  ];

  return { scopes };
}
