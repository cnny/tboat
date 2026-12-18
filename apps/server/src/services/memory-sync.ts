import { and, asc, desc, eq, gt, inArray, ne, or, sql } from 'drizzle-orm';
import {
  MEMORY_SCOPE_WEIGHTS,
  type MemorySourceType,
  type MemorySyncResponse,
} from '@tboat/protocol';
import { departmentMembers, memories, sessionMembers, sessions, teamMembers } from '../db/schema.js';
import type { ServerContext } from '../lib/context.js';
import { serializeMemoryIndexEntry } from '../lib/serializers.js';
import { domainCondition, loadVocabulary } from './knowledge.js';
import { memoryEffectiveAt } from './knowledge.js';
import { visibleMemoryFilter, type MemoryVisibility } from './memory-search.js';

const activeAt = (now: Date) => or(
  eq(memories.status, 'active'),
  and(eq(memories.status, 'superseded'), gt(memories.validUntil, now)),
);

// The connector heartbeat describes the user's complete index, even when the
// latest HTTP sync fetched just one project. A scoped MCP call stays scoped.
export async function computeMemoryIndexVersionHash(ctx: ServerContext, actor: MemoryVisibility, now = new Date()) {
  const visible = await visibleMemoryFilter(ctx, actor);
  const [row] = await ctx.db.select({
    digest: sql<string>`encode(sha256(convert_to(coalesce(json_agg(json_build_array(
      ${memories.id}, ${memories.version}, ${memories.status}, ${memories.parentMemoryId},
      ${memories.locked}, (${memories.conflictNote} IS NOT NULL)
    ) order by ${memories.id})::text, '[]'), 'UTF8')), 'hex')`,
  }).from(memories).where(and(
    visible, memoryEffectiveAt(now), or(activeAt(now), eq(memories.status, 'stale')),
    sql`exists (select 1 from ${teamMembers} where ${teamMembers.teamId} = ${actor.teamId}
      and ${teamMembers.userId} = ${actor.userId} and ${teamMembers.status} = 'active')`,
  ));
  return row.digest;
}

export async function syncMemoryIndex(
  ctx: ServerContext,
  params: {
    teamId: string;
    userId: string;
    since?: string;
    projectId?: string | null;
    gitRemote?: string | null;
    departmentIds?: string[];
    departmentId?: string | null;
    domain?: string;
    includeUnclassified?: boolean;
    sourceType?: MemorySourceType;
    includePrivate?: boolean;
    privateAllowed?: boolean;
    topK?: number;
    offset?: number;
    limit?: number;
    isAdmin?: boolean;
    groupSessionId?: string | null;
    task?: boolean;
    allProjects?: boolean;
  },
): Promise<MemorySyncResponse> {
  const now = new Date();
  const since = params.since ? new Date(params.since) : null;
  const limit = Math.min(Math.max(params.limit ?? 200, 1), 500);
  const topK = Math.min(Math.max(params.topK ?? 12, 1), 50);
  const offset = params.offset ?? 0;
  const access = {
    ...params,
    privateAllowed: (params.includePrivate ?? true) && (params.privateAllowed ?? true),
    // Administrators can explicitly inspect departments, never preload all of them.
    isAdmin: params.isAdmin && Boolean(params.departmentIds?.length),
  };
  const visible = await visibleMemoryFilter(ctx, access);
  const effective = activeAt(now);
  const current = and(
    visible,
    params.domain ? domainCondition((await loadVocabulary(ctx.db, params.teamId))
      .variants('domain', params.domain), params.includeUnclassified) : undefined,
    memoryEffectiveAt(now),
    or(effective, eq(memories.status, 'stale')),
    params.sourceType ? eq(memories.sourceType, params.sourceType) : undefined,
  );

  // Changes to membership or effectiveness can surface previously unchanged facts.
  const changed = since && or(
    gt(memories.updatedAt, since),
    gt(memories.validFrom, since),
    inArray(memories.audienceSessionId, ctx.db.select({ id: sessionMembers.sessionId })
      .from(sessionMembers)
      .innerJoin(sessions, eq(sessions.id, sessionMembers.sessionId))
      .where(and(
        eq(sessions.teamId, params.teamId),
        eq(sessionMembers.userId, params.userId),
        or(gt(sessionMembers.joinedAt, since), gt(sessions.updatedAt, since)),
      ))),
    inArray(memories.departmentId, ctx.db.select({ id: departmentMembers.departmentId })
      .from(departmentMembers)
      .where(and(
        eq(departmentMembers.teamId, params.teamId),
        eq(departmentMembers.userId, params.userId),
        gt(departmentMembers.joinedAt, since),
      ))),
  );
  const rows = await ctx.db.select().from(memories)
    .where(and(current, changed ?? undefined))
    .orderBy(asc(memories.updatedAt), asc(memories.id))
    .offset(offset)
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const entries = rows.slice(0, limit).map(serializeMemoryIndexEntry);
  const response: MemorySyncResponse = {
    teamId: params.teamId,
    serverTime: now.toISOString(),
    nextCursor: now.toISOString(),
    indexHash: await computeMemoryIndexVersionHash(ctx, params.task ? access : {
      teamId: params.teamId, userId: params.userId, privateAllowed: access.privateAllowed,
    }, now),
    entries,
    hasMore,
    deletedIds: [],
    sessionStartTopK: [],
  };
  // Metadata belongs to the first page. Desktop applies the cursor only after
  // consuming every page with the original "since" value.
  if (offset) return response;

  if (!params.task) {
    const index = await ctx.db.select({ id: memories.id }).from(memories).where(current);
    response.visibleIds = index.map((row) => row.id);
  }
  if (since) {
    const retired = await ctx.db.select({ id: memories.id }).from(memories)
      .where(and(visible, inArray(memories.status, ['archived', 'superseded', 'conflicted']),
        gt(memories.updatedAt, since)));
    const retained = new Set(response.visibleIds);
    response.deletedIds = retired.map((row) => row.id).filter((id) => !retained.has(id));
  }
  const rank = sql`(CASE ${memories.scope}
      WHEN 'project' THEN ${MEMORY_SCOPE_WEIGHTS.project}::float
      WHEN 'department' THEN ${MEMORY_SCOPE_WEIGHTS.department}::float
      ELSE 1 END) * (0.6 + 0.4 * ${memories.confidence})
      * (1 + LEAST(0.15, (${memories.corroborationCount} - 1) * 0.05))
      * (0.7 + 0.3 / (1 + GREATEST(0, EXTRACT(EPOCH FROM (now() - ${memories.updatedAt}))) / 5184000))
      * (CASE WHEN ${memories.locked} = FALSE AND COALESCE(${memories.lastVerifiedAt}, ${memories.updatedAt}) < now() - interval '90 days' THEN 0.78 ELSE 1.0 END)`;
  const ranked = await ctx.db.select().from(memories)
    .where(and(current, effective, ne(memories.sourceType, 'requirement_handoff')))
    .orderBy(desc(rank), desc(memories.updatedAt), asc(memories.id))
    .limit(topK);
  response.sessionStartTopK = ranked.map(serializeMemoryIndexEntry);
  return response;
}
