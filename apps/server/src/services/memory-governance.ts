import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import {
  type MemoryContribution,
  type MemoryClassification,
  type Memory,
  generateShortMemoryId,
  normalizeGitRemote,
  normalizeMemoryScope,
  normalizeMemorySummary,
  resolveDeterministicMemoryScope,
  sanitizeKnowledgeText,
  scanKnowledgeSecrets,
  type MemoryRevisionAction,
  type MemoryStaleCheckResponse,
  type UpsertMemoryRequest,
  type UpsertMemoryResult,
} from '@tboat/protocol';
import type { Database, DbExecutor } from '../db/index.js';
import {
  departmentMembers,
  departments,
  memories,
  memoryEvidence,
  memoryRevisions,
  projects,
  sessionMembers,
  sessions,
} from '../db/schema.js';
import { AppError, getTeamSettings, writeAuditLog } from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';
import { newId, sha256 } from '../lib/crypto.js';
import { serializeMemory } from '../lib/serializers.js';
import {
  embedMemoryDocument,
  formatPgVector,
} from './embedding.js';

import { loadVocabulary } from './knowledge.js';
import { resolveWorkDepartment } from './work-department.js';
import { appliesToCheckout, GIT_CONDITION, gitRevision, resolveEvidence } from './memory-sources.js';
export { syncMemoryIndex } from './memory-sync.js';

type MemoryRow = typeof memories.$inferSelect;
type MemoryInsertValues = Omit<typeof memories.$inferInsert, 'id'>;

const SHORT_MEMORY_ID_MAX_ATTEMPTS = 5;

export async function insertMemoryWithShortId(
  db: DbExecutor,
  values: MemoryInsertValues,
): Promise<MemoryRow> {
  for (let attempt = 0; attempt < SHORT_MEMORY_ID_MAX_ATTEMPTS; attempt += 1) {
    const id = generateShortMemoryId('m');
    const [inserted] = await db
      .insert(memories)
      .values({ ...values, id })
      .onConflictDoNothing({ target: memories.id })
      .returning();
    if (inserted) return inserted;
  }
  throw new AppError(
    500,
    'memory_id_collision',
    'Failed to allocate a unique short memory ID after retries.',
  );
}

export function memoryAudienceFilter(userId: string, groupSessionId?: string | null) {
  return or(isNull(memories.audienceSessionId), and(
    groupSessionId ? eq(memories.audienceSessionId, groupSessionId) : undefined,
    sql`exists (select 1 from session_members sm join sessions s on s.id = sm.session_id
        where s.status = 'active' and s.team_id = ${memories.teamId} and sm.session_id = ${memories.audienceSessionId}
        and sm.user_id = ${userId} and sm.left_at is null)`,
  ));
}


export function normalizeRepoPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

export function normalizeUniqueStrings(
  values: readonly string[] | undefined,
  normalizer?: (v: string) => string,
): string[] {
  if (!values || values.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    const cleaned = normalizer ? normalizer(item) : item.trim();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

export async function getUserDepartmentIds(
  db: DbExecutor,
  teamId: string,
  userId: string,
): Promise<string[]> {
  const rows = await db
    .select({ departmentId: departmentMembers.departmentId })
    .from(departmentMembers)
    .where(
      and(
        eq(departmentMembers.teamId, teamId),
        eq(departmentMembers.userId, userId),
      ),
    );
  return rows.map((r) => r.departmentId);
}

export async function resolveProjectIdByGitRemote(
  db: DbExecutor,
  teamId: string,
  rawGitRemote: string | null | undefined,
): Promise<string | null> {
  const normalized = normalizeGitRemote(rawGitRemote);
  if (!normalized) return null;

  const direct = await db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(eq(projects.teamId, teamId), eq(projects.gitRemote, normalized)),
    )
    .limit(1);
  if (direct.length > 0) {
    return direct[0].id;
  }

  const allTeamProjects = await db
    .select({ id: projects.id, aliases: projects.gitRemoteAliases })
    .from(projects)
    .where(eq(projects.teamId, teamId));
  const aliasMatch = allTeamProjects.find((p) =>
    (p.aliases ?? []).includes(normalized),
  );
  return aliasMatch?.id ?? null;
}

export async function syncMemoryPgVector(
  ctx: ServerContext,
  memoryId: string,
  vector: readonly number[],
): Promise<void> {
  if (!ctx.capabilities.pgvectorAvailable) return;
  try {
    const formatted = formatPgVector(vector);
    await ctx.sql`
      UPDATE memories
      SET embedding = ${formatted}::vector
      WHERE id = ${memoryId}
    `;
  } catch {
    // Graceful no-op if pgvector column is unavailable at runtime
  }
}

export async function recordMemoryRevision(
  db: DbExecutor,
  memoryRow: typeof memories.$inferSelect,
  changeAction: MemoryRevisionAction,
  actorUserId?: string | null,
  changeReason?: string | null,
  sourceSessionId?: string | null,
): Promise<void> {
  await db.insert(memoryRevisions).values({
    id: newId(),
    memoryId: memoryRow.id,
    teamId: memoryRow.teamId,
    version: memoryRow.version,
    title: memoryRow.title,
    summary: memoryRow.summary ?? null,
    content: memoryRow.content,
    ...classificationSnapshot(memoryRow),
    tags: memoryRow.tags ?? [],
    relatedPaths: memoryRow.relatedPaths ?? [],
    status: memoryRow.status,
    confidence: memoryRow.confidence,
    corroborationCount: memoryRow.corroborationCount,
    changeAction,
    changeReason: changeReason ?? null,
    actorUserId: actorUserId ?? null,
    sourceSessionId: sourceSessionId ?? memoryRow.sourceSessionId ?? null,
  });
}

export async function backfillMissingMemoryEmbeddings(
  ctx: ServerContext,
  limit = 100,
): Promise<number> {
  const missing = await ctx.db
    .select()
    .from(memories)
    .where(isNull(memories.embeddingJson))
    .limit(limit);

  let updatedCount = 0;
  for (const row of missing) {
    const vec = await embedMemoryDocument({
      title: row.title,
      content: row.content,
      tags: row.tags ?? [],
      relatedPaths: row.relatedPaths ?? [],
    });
    await ctx.db
      .update(memories)
      .set({ embeddingJson: vec })
      .where(eq(memories.id, row.id));
    await syncMemoryPgVector(ctx, row.id, vec);
    updatedCount += 1;
  }
  return updatedCount;
}

export function canAccessMemoryRow(
  row: typeof memories.$inferSelect,
  params: {
    teamId: string;
    userId: string;
    privateAllowed: boolean;
    userDepartmentIds: ReadonlySet<string>;
    isAdmin?: boolean;
  },
): boolean {
  if (row.teamId !== params.teamId) return false;
  const scope = normalizeMemoryScope(row.scope, 'company');
  if (scope === 'private') {
    return params.privateAllowed && row.ownerUserId === params.userId;
  }
  if (scope === 'department') {
    if (!row.departmentId) return false;
    return (
      params.userDepartmentIds.has(row.departmentId) || Boolean(params.isAdmin)
    );
  }
  if (scope === 'project' && !row.projectId) return false;
  // `project` and `company` are orthogonal and visible to team members
  return true;
}

export async function checkStaleMemories(
  ctx: ServerContext,
  params: {
    teamId: string;
    actorUserId: string;
    privateAllowed?: boolean;
    groupSessionId?: string | null;
    isAdmin?: boolean;
    projectId?: string | null;
    gitRemote?: string | null;
    changedPaths: string[];
    deletedPaths?: string[];
    markStale?: boolean;
    reason?: string;
  },
): Promise<MemoryStaleCheckResponse> {
  let resolvedProjectId = params.projectId?.trim() || null;
  if (!resolvedProjectId && params.gitRemote) {
    resolvedProjectId = await resolveProjectIdByGitRemote(
      ctx.db,
      params.teamId,
      params.gitRemote,
    );
  }

  const changedNorm = normalizeUniqueStrings(
    params.changedPaths,
    normalizeRepoPath,
  );
  const deletedNorm = new Set(
    normalizeUniqueStrings(params.deletedPaths, normalizeRepoPath),
  );
  if (changedNorm.length === 0) {
    return { affectedMemoryIds: [], markedStaleCount: 0 };
  }

  const conditions = [
    eq(memories.teamId, params.teamId),
    eq(memories.status, 'active'),
    params.privateAllowed === false && !params.groupSessionId
      ? isNull(memories.audienceSessionId) : memoryAudienceFilter(params.actorUserId, params.groupSessionId),
    params.isAdmin ? undefined : eq(memories.ownerUserId, params.actorUserId),
  ];
  if (resolvedProjectId) {
    conditions.push(eq(memories.projectId, resolvedProjectId));
  }

  const activeRows = await ctx.db
    .select()
    .from(memories)
    .where(and(...conditions));

  // Strictly restrict stale-check scanning & mutation to memories visible to the caller
  const userDeptIds = new Set(
    await getUserDepartmentIds(ctx.db, params.teamId, params.actorUserId),
  );
  const visibleRows = activeRows.filter((row) =>
    canAccessMemoryRow(row, {
      teamId: params.teamId,
      userId: params.actorUserId,
      privateAllowed: params.privateAllowed ?? true,
      userDepartmentIds: userDeptIds,
      isAdmin: params.isAdmin ?? false,
    }),
  );

  const pathMatches = (memPath: string, changedPath: string): boolean =>
    memPath === changedPath ||
    memPath.startsWith(`${changedPath}/`) ||
    changedPath.startsWith(`${memPath}/`);

  const affectedMemoryIds: string[] = [];
  let markedStaleCount = 0;

  for (const row of visibleRows) {
    // Locked official memories cannot be marked stale by non-admin stale-check calls.
    if (row.locked && !params.isAdmin) continue;
    const relPaths = (row.relatedPaths ?? [])
      .map(normalizeRepoPath)
      .filter(Boolean);
    if (relPaths.length === 0) continue;

    const matchedChanged: string[] = [];
    let hitDeleted = false;

    for (const mp of relPaths) {
      for (const cp of changedNorm) {
        if (pathMatches(mp, cp)) {
          matchedChanged.push(cp);
          if (deletedNorm.has(cp)) {
            hitDeleted = true;
          }
        }
      }
    }

    if (matchedChanged.length === 0) continue;
    affectedMemoryIds.push(row.id);

    if (params.markStale !== false || hitDeleted) {
      await ctx.db.transaction(tx => updateFact(tx, row, { status: 'stale' }, params.actorUserId, 'marked_stale',
        params.reason ?? `Related paths changed: ${Array.from(new Set(matchedChanged)).slice(0, 5).join(', ')}`));
      markedStaleCount += 1;
    }
  }

  return { affectedMemoryIds, markedStaleCount };
}

export type UpsertMemoryInput = Partial<UpsertMemoryRequest> & Pick<MemoryContribution, 'title' | 'content' | 'publication'> & {
  teamId: string;
  actorUserId: string;
  actorNodeId?: string | null;
  isAdmin: boolean;
  privateKnowledgeAllowed?: boolean;
  sessionMode?: 'direct' | 'group' | null;
  localSessionId?: string | null;
  sessionContext?: { id: string | null; mode: 'group' | 'direct'; requirementId: string | null } | null;
  // Internal host confirmation. Never accept this field in the model or HTTP contribution schema.
  trustedEvidence?: {
    kind: 'commit' | 'document'; id: string; version: string; quote: string; locator?: string; gitRemote?: string;
  };
};

export function classificationSnapshot(row: MemoryRow) {
  const { domains, aliases, conceptIds, conditions, factKind, validFrom, validUntil, parentMemoryId, audienceSessionId } = row;
  return { domains, aliases, conceptIds, conditions, factKind, validFrom, validUntil, parentMemoryId, audienceSessionId };
}

export function classify(input: MemoryClassification, tags: string[], teamId: string, previous?: MemoryRow) {
  const domains = normalizeUniqueStrings(input.domains ?? previous?.domains).sort();
  const conditions = [...(input.conditions ?? previous?.conditions ?? [])].sort((a, b) => a.key.localeCompare(b.key));
  const aliases = (input.aliases ?? previous?.aliases ?? []).filter(a => tags.includes(a.tag) || domains.includes(a.tag));
  const conceptIds: Record<string, string> = {};
  for (const name of domains) {
    const key = 'domain:' + name;
    conceptIds[key] = previous?.conceptIds[key] ?? sha256(JSON.stringify([teamId, key]));
  }
  for (const name of tags) {
    const key = 'tag:' + name;
    conceptIds[key] = sha256(JSON.stringify([teamId, domains, key]));
  }
  for (const pair of aliases) {
    const prefix = tags.includes(pair.tag) ? 'tag:' : 'domain:';
    conceptIds[prefix + pair.alias] = conceptIds[prefix + pair.tag];
  }
  const validFrom = input.validFrom === undefined ? previous?.validFrom ?? null : input.validFrom ? new Date(input.validFrom) : null;
  const validUntil = input.validUntil === undefined ? previous?.validUntil ?? null : input.validUntil ? new Date(input.validUntil) : null;
  if (validFrom && validUntil && validUntil <= validFrom)
    throw new AppError(422, 'invalid_interval', '生效时间须早于失效时间');
  return { domains, aliases, conceptIds, conditions, validFrom, validUntil, factKind: input.factKind ?? previous?.factKind ?? 'experience' as const };
}

export async function serializeMemoryWithEvidence(db: DbExecutor, row: MemoryRow): Promise<Memory> {
  const previous = db.select({ id: memories.id }).from(memories).where(and(
    eq(memories.teamId, row.teamId), eq(memories.supersededById, row.id), inArray(memories.status, ['superseded', 'archived']),
    eq(memories.scope, row.scope),
    row.scope === 'private' && row.ownerUserId ? eq(memories.ownerUserId, row.ownerUserId) : undefined,
    row.departmentId ? eq(memories.departmentId, row.departmentId) : isNull(memories.departmentId),
    row.projectId ? eq(memories.projectId, row.projectId) : isNull(memories.projectId),
    row.audienceSessionId ? eq(memories.audienceSessionId, row.audienceSessionId) : isNull(memories.audienceSessionId),
  ));
  const evidence = await db.select().from(memoryEvidence)
    .where(or(eq(memoryEvidence.memoryId, row.id), inArray(memoryEvidence.memoryId, previous)))
    .orderBy(desc(memoryEvidence.createdAt));
  return {
    ...serializeMemory(row),
    evidence: evidence.map(({ memoryId, id, sourceId, version, kind, locator, quote, relation, memoryVersion, verified, withdrawnAt, retiredAt }) => ({
      id, sourceId, version, kind, locator, quote, relation, memoryVersion, verified,
      withdrawnAt: withdrawnAt?.toISOString() ?? null,
      retiredAt: retiredAt?.toISOString() ?? (memoryId === row.id ? null : row.validFrom?.toISOString() ?? row.updatedAt.toISOString()),
    })),
  };
}

export const versionConflict = () => new AppError(409, 'version_conflict', '知识版本已经变化，请重新读取后再比较');

export async function invalidateDerived(db: DbExecutor, sourceId: string, actor: string, evidenceId?: string) {
  const dependents = await db.select().from(memories).where(and(
    inArray(memories.status, ['active', 'conflicted']),
    sql`${memories.promotedFromIds} @> ${JSON.stringify([sourceId])}::jsonb`,
  )).orderBy(memories.id).for('update');
  if (!dependents.length) return;
  // retainPreviousAnswer moves evidence to the historical row before revision.
  // Receipts on the shared side contain only the hash of the original evidence ID.
  const receipts = evidenceId ? [sha256(evidenceId)] : (await db.select({ id: memoryEvidence.id })
    .from(memoryEvidence).innerJoin(memories, eq(memories.id, memoryEvidence.memoryId))
    .where(or(eq(memories.id, sourceId), eq(memories.supersededById, sourceId)))).map(e => sha256(e.id));
  for (const row of dependents) {
    if (row.sourceType === 'auto_promoted') {
      const removed = await db.update(memoryEvidence).set({ retiredAt: new Date() }).where(and(
        currentEvidence(row.id), eq(memoryEvidence.kind, 'memory'), inArray(memoryEvidence.sourceId, receipts),
      )).returning({ id: memoryEvidence.id });
      if (!removed.length) continue;
      const remaining = await db.select().from(memoryEvidence).where(currentEvidence(row.id));
      const support = new Set(remaining.filter(e => e.relation !== 'conflict').map(e => e.origin));
      if (support.size) {
        const status = remaining.some(e => e.relation === 'conflict') ? 'conflicted' : 'active';
        await updateFact(db, row, { status, corroborationCount: support.size }, actor,
          row.status !== status ? 'restored' : 'withdrawn', '一项来源失效，保留其余独立依据');
        continue;
      }
    }
    await updateFact(db, row, { status: 'stale', corroborationCount: 0, confidence: 0 },
      actor, 'marked_stale', '引用的来源已经变化');
  }
}

export async function updateFact(db: DbExecutor, row: MemoryRow, patch: Partial<MemoryRow>,
  actor: string, action: MemoryRevisionAction, reason: string | null, sessionId?: string | null) {
  const [result] = await db.update(memories).set({ ...patch, updatedAt: new Date(), version: row.version + 1 })
    .where(and(eq(memories.id, row.id), eq(memories.version, row.version))).returning();
  if (!result) throw versionConflict();
  await recordMemoryRevision(db, result, action, actor, reason, sessionId);
  if (result.content !== row.content || result.title !== row.title || result.status !== row.status ||
      result.scope !== row.scope || result.projectId !== row.projectId || result.departmentId !== row.departmentId ||
      result.validFrom?.getTime() !== row.validFrom?.getTime() || result.validUntil?.getTime() !== row.validUntil?.getTime() ||
      JSON.stringify(result.conditions) !== JSON.stringify(row.conditions)) {
    await invalidateDerived(db, row.id, actor);
  }
  return result;
}

export async function retainPreviousAnswer(db: DbExecutor, row: MemoryRow, until: Date) {
  if (row.validFrom && until <= row.validFrom)
    throw new AppError(409, 'invalid_interval', '新版本不能覆盖已有生效区间的起点，请核实时间');
  const { id: _prevId, ...restRow } = row;
  const history = await insertMemoryWithShortId(db, {
    ...restRow,
    status: 'superseded',
    supersededById: row.id,
    validUntil: row.status === 'conflicted' || row.status === 'stale'
      ? row.updatedAt < until ? row.updatedAt : until
      : row.validUntil && row.validUntil < until ? row.validUntil : until,
    updatedAt: new Date(),
  });
  // Keep evidence bound to the historical answer. A new value needs its own support.
  await db.update(memoryEvidence).set({ memoryId: history.id })
    .where(eq(memoryEvidence.memoryId, row.id));
  return history;
}

const currentEvidence = (memoryId: string) => and(
  eq(memoryEvidence.memoryId, memoryId), isNull(memoryEvidence.withdrawnAt), isNull(memoryEvidence.retiredAt),
);

export async function recordManualEvidence(db: DbExecutor, row: MemoryRow, actor: string) {
  await db.update(memoryEvidence).set({ retiredAt: new Date() }).where(currentEvidence(row.id));
  await db.insert(memoryEvidence).values({
    id: newId(), teamId: row.teamId, memoryId: row.id, memoryVersion: row.version, actorUserId: actor, kind: 'manual',
    sourceId: row.id, origin: sha256('manual:' + row.id), version: String(row.version),
    quote: row.content.slice(0, 2000), relation: row.version === 1 ? 'create' : 'replace', verified: true,
  });
}

async function resolveBinding(db: DbExecutor, input: UpsertMemoryInput, source: Awaited<ReturnType<typeof resolveEvidence>>) {
  const { teamId, actorUserId } = input;
  // Metadata-only contributions inherit the existing audience. No new fact or source is published.
  if (input.relation === 'classify' && input.targetMemoryId && !input.evidence) {
    const [row] = await db.select().from(memories).where(and(
      eq(memories.teamId, teamId), eq(memories.id, input.targetMemoryId),
      source.audienceSessionId ? eq(memories.audienceSessionId, source.audienceSessionId) : isNull(memories.audienceSessionId),
    ));
    if (!row || (input.sessionContext && row.projectId && row.projectId !== input.projectId) ||
        !canAccessMemoryRow(row, { teamId, userId: actorUserId, privateAllowed: input.privateKnowledgeAllowed !== false,
          userDepartmentIds: new Set(await getUserDepartmentIds(db, teamId, actorUserId)), isAdmin: !input.sessionContext && input.isAdmin }))
      throw new AppError(403, 'forbidden', '当前会话无权整理这条知识');
    return { scope: row.scope, projectId: row.projectId, departmentId: row.departmentId,
      audienceSessionId: row.audienceSessionId, forcedPrivate: false };
  }
  let projectId = input.projectId || await resolveProjectIdByGitRemote(db, teamId, input.gitRemote);
  if (projectId) {
    const [project] = await db.select({ id: projects.id }).from(projects)
      .where(and(eq(projects.teamId, teamId), eq(projects.id, projectId)));
    if (!project) throw new AppError(404, 'project_not_found', '项目不存在');
  }
  const departmentId = input.departmentId ?? null;
  if (departmentId) {
    const [dept] = await db.select({ id: departments.id }).from(departments)
      .where(and(eq(departments.teamId, teamId), eq(departments.id, departmentId)));
    if (!dept || (!input.isAdmin && !(await getUserDepartmentIds(db, teamId, actorUserId)).includes(departmentId)))
      throw new AppError(403, 'forbidden', '不能写入该部门');
  }
  if (input.scope === 'private') {
    throw new AppError(
      400,
      'private_local_only',
      'Personal/private memories are stored locally on your device and are not uploaded to the team server.',
    );
  }
  const privateOnly = source.privateSource;
  if (privateOnly) {
    throw new AppError(
      400,
      'private_local_only',
      'Personal/private memories are stored locally on your device and are not uploaded to the team server.',
    );
  }
  const requestedScope = input.scope;
  const binding = resolveDeterministicMemoryScope({
    requestedScope, projectId, departmentId, workspaceBound: input.workspaceBound,
  });
  if (source.audienceSessionId) {
    // Group content can never outlive its audience, including requirements without a repository.
    return { scope: 'company' as const, projectId: null, departmentId: null,
      audienceSessionId: source.audienceSessionId, forcedPrivate: false };
  }
  if (binding.scope === 'private') {
    throw new AppError(
      400,
      'private_local_only',
      'Personal/private memories are stored locally on your device and are not uploaded to the team server.',
    );
  }
  return { ...binding, audienceSessionId: null };
}

type ResolvedEvidence = Awaited<ReturnType<typeof resolveEvidence>>;

async function publicationProject(db: DbExecutor, input: UpsertMemoryInput,
  source: NonNullable<ResolvedEvidence['publicationSource']>) {
  const ids = new Set<string>();
  if (source.projectId) ids.add(source.projectId);
  if (source.requirementId) {
    if (input.sessionContext?.requirementId === source.requirementId && input.projectId) ids.add(input.projectId);
    const bound = await db.select({ projectId: sessions.projectId }).from(sessions)
      .innerJoin(sessionMembers, eq(sessionMembers.sessionId, sessions.id))
      .where(and(eq(sessions.teamId, input.teamId), eq(sessions.requirementId, source.requirementId),
        eq(sessions.status, 'active'), eq(sessionMembers.userId, input.actorUserId), isNull(sessionMembers.leftAt)));
    for (const row of bound) if (row.projectId) ids.add(row.projectId);
  }
  if (ids.size > 1 || (!ids.size && !source.remotes.length)) return null;
  // Explicit bindings and every supplied Git remote must agree on one active team project.
  const registered = await db.select({ id: projects.id, remote: projects.gitRemote, aliases: projects.gitRemoteAliases })
    .from(projects).where(and(eq(projects.teamId, input.teamId), eq(projects.status, 'active'),
      source.remotes.length ? undefined : inArray(projects.id, [...ids])));
  for (const remote of new Set(source.remotes)) {
    const matches = registered.filter(p => p.remote === remote || p.aliases.includes(remote));
    if (matches.length !== 1) return null;
    ids.add(matches[0].id);
  }
  return ids.size === 1 ? registered.find(p => ids.has(p.id))?.id ?? null : null;
}

type PublicationResult = NonNullable<UpsertMemoryResult['publication']>;

const VERBATIM_COPY_MIN_CHARS = 80;
const VERBATIM_COPY_QUOTE_RATIO = 0.7;

// Block only obvious local-file links, embedded-credential URLs (non-placeholder),
// and loopback/RFC1918 private-network URLs with explicit ports.
// Ordinary documentation links (https://..., www....), Markdown links, and code like `arr[i](x)` are allowed.
const UNSAFE_PUBLICATION_URL_RE =
  /\b(?:file:\/\/\S|(?:https?|ws|wss|ftp|sftp|ssh|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqp):\/\/[^\s/@<>"{}$]+:[^\s/@<>"{}$]+@[^\s/]+|(?:https?|ws|wss|ftp|ssh|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqp):\/\/(?:[^\s/@]+@)?(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}):\d{2,5}(?:[/?#]|\b))/i;

function normalizeForVerbatimCheck(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
}

export function evaluatePublishConclusionSafety(params: {
  fields: ReadonlyArray<string>;
  content: string;
  privateRefs: ReadonlyArray<string | null | undefined>;
  sourceBody?: string;
  evidenceQuote?: string;
  rowScope: string;
  rowContent: string;
  privateSource: boolean;
}): string | null {
  const { fields, content, privateRefs, sourceBody, evidenceQuote, rowScope, rowContent, privateSource } = params;

  if (scanKnowledgeSecrets(fields.join('\n')).length > 0) {
    return 'blocked_secret';
  }

  if (
    fields.some((field) =>
      privateRefs.some((ref) => Boolean(ref) && (field === ref || (ref!.length >= 8 && field.includes(ref!)))),
    )
  ) {
    return 'private_ref_leak';
  }

  if (fields.some((field) => UNSAFE_PUBLICATION_URL_RE.test(field))) {
    return 'unsafe_internal_url';
  }

  const normSummary = normalizeForVerbatimCheck(content);
  if (normSummary.length >= VERBATIM_COPY_MIN_CHARS) {
    const normBody = sourceBody ? normalizeForVerbatimCheck(sourceBody) : '';
    if (normBody && normBody.includes(normSummary)) {
      return 'verbatim_source_copy';
    }

    const normQuote = evidenceQuote ? normalizeForVerbatimCheck(evidenceQuote) : '';
    if (normQuote.length >= VERBATIM_COPY_MIN_CHARS) {
      if (
        normQuote.includes(normSummary) ||
        (normSummary.includes(normQuote) && normQuote.length / normSummary.length >= VERBATIM_COPY_QUOTE_RATIO)
      ) {
        return 'verbatim_source_copy';
      }
    }

    if (rowScope === 'private' || privateSource) {
      const normRow = normalizeForVerbatimCheck(rowContent);
      if (
        normRow.length >= VERBATIM_COPY_MIN_CHARS &&
        (normSummary === normRow ||
          (normRow.includes(normSummary) && normSummary.length / normRow.length >= VERBATIM_COPY_QUOTE_RATIO) ||
          (normSummary.includes(normRow) && normRow.length / normSummary.length >= VERBATIM_COPY_QUOTE_RATIO))
      ) {
        return 'verbatim_source_copy';
      }
    }
  }

  return null;
}

async function publishConclusion(db: DbExecutor, input: UpsertMemoryInput, row: MemoryRow, source: ResolvedEvidence,
  evidenceId: string, terms: { domains: string[]; tags: string[] }, pgvector: boolean): Promise<PublicationResult> {
  const skip = (reason: string): PublicationResult => ({ status: 'skipped', reason });
  const result = (status: PublicationResult['status'], shared: MemoryRow): PublicationResult =>
    ({ status, memoryId: shared.id, version: shared.version });
  const target = source.publicationSource;
  const proposal = input.publication;
  if (!proposal) return skip('not_requested');
  if (!source.evidence.verified) return skip('unverified_source');
  if (!target || input.sourceType !== 'mcp_hot') return skip('source_not_authorized');
  if (row.status !== 'active') return skip('source_inactive');
  if (!terms.domains.length || !terms.tags.length) return skip('missing_classification');
  const { scope, title, content, targetMemoryId, expectedVersion } = proposal;
  let conflict = proposal.relation === 'conflict';
  if (Boolean(targetMemoryId) !== Boolean(expectedVersion) || (proposal.relation && !targetMemoryId))
    return skip('missing_target_version');
  const { teamId, actorUserId } = input;
  const metadata = classify({ domains: terms.domains, conditions: input.conditions, factKind: row.factKind,
    validFrom: row.validFrom?.toISOString(), validUntil: row.validUntil?.toISOString() }, terms.tags, teamId);
  // Only the separately supplied summary and its explicit public classification can cross audiences.
  const fields = [title, content, ...terms.domains, ...terms.tags, ...metadata.conditions.flatMap(c => [c.key, c.value])];
  const privateRefs = [source.evidence.sourceId, input.sourceSessionId, input.sourceRequirementId, row.audienceSessionId];
  if (JSON.stringify(metadata.conditions) !== JSON.stringify(row.conditions)) return skip('different_conditions');
  const safetySkipReason = evaluatePublishConclusionSafety({
    fields,
    content,
    privateRefs,
    sourceBody: source.body,
    evidenceQuote: source.evidence.quote,
    rowScope: row.scope,
    rowContent: row.content,
    privateSource: Boolean(source.privateSource),
  });
  if (safetySkipReason) return skip(safetySkipReason);
  if (metadata.conditions.some(c => c.key === GIT_CONDITION)) return skip('reserved_condition');
  if (input.trustedEvidence?.kind === 'commit') {
    const revision = gitRevision(input.trustedEvidence.gitRemote, input.trustedEvidence.version);
    if (!revision || metadata.conditions.length >= 24) return skip('missing_revision_context');
    metadata.conditions.push({ key: GIT_CONDITION, value: revision });
    metadata.conditions.sort((a, b) => a.key.localeCompare(b.key));
  }
  let projectId: string | null = null;
  let departmentId: string | null = null;
  if (scope === 'company') {
    if (!input.isAdmin) return skip('company_forbidden');
  } else if (scope === 'department') {
    const bound = target.requirementId && input.sessionContext?.requirementId === target.requirementId
      ? input.departmentId : null;
    const candidate = target.departmentId ?? bound;
    if (!candidate || (input.sessionContext && candidate !== input.departmentId)) return skip('department_unbound');
    departmentId = await resolveWorkDepartment(db, { teamId, userId: actorUserId, departmentId: candidate });
    if (!departmentId) return skip('department_forbidden');
  } else {
    projectId = await publicationProject(db, input, target);
    if (!projectId) return skip('project_unbound');
  }

  const audience = and(eq(memories.teamId, teamId), eq(memories.scope, scope), isNull(memories.audienceSessionId),
    eq(memories.sourceType, 'auto_promoted'),
    projectId ? eq(memories.projectId, projectId) : isNull(memories.projectId),
    departmentId ? eq(memories.departmentId, departmentId) : isNull(memories.departmentId));
  const derivedFrom = (id: string) => sql`${memories.promotedFromIds} @> ${JSON.stringify([id])}::jsonb`;
  let parentMemoryId: string | null = null;
  if (row.parentMemoryId) {
    const [parent] = await db.select({ id: memories.id }).from(memories)
      .where(and(audience, eq(memories.status, 'active'), derivedFrom(row.parentMemoryId))).limit(1);
    if (!parent) return skip('missing_shared_parent');
    parentMemoryId = parent.id;
  }
  // Identical answers in different conversations must serialize before either inserts.
  // The model may point to an existing answer, but never override its conditions or scope.
  const identity = JSON.stringify([teamId, scope, projectId, departmentId, parentMemoryId, row.factKind, content]);
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${identity}, 0))`);
  const [linked] = await db.select().from(memories).where(and(eq(memories.teamId, teamId),
    eq(memories.sourceType, 'auto_promoted'), inArray(memories.status, ['active', 'conflicted', 'stale']),
    derivedFrom(row.id))).orderBy(desc(memories.updatedAt)).limit(1).for('update');
  if (linked && (linked.scope !== scope || linked.departmentId !== departmentId || linked.projectId !== projectId ||
      linked.audienceSessionId || linked.parentMemoryId !== parentMemoryId)) return skip('different_audience');
  if (linked?.status === 'conflicted') return skip('unresolved_conflict');
  const sameContext = and(audience, eq(memories.factKind, row.factKind), eq(memories.category, row.category),
    eq(memories.conditions, metadata.conditions), eq(memories.domains, metadata.domains),
    parentMemoryId ? eq(memories.parentMemoryId, parentMemoryId) : isNull(memories.parentMemoryId));
  const [matched] = await db.select().from(memories).where(and(sameContext,
    targetMemoryId ? eq(memories.id, targetMemoryId) : and(eq(memories.content, content),
      inArray(memories.status, ['active', 'conflicted']),
      row.validFrom ? eq(memories.validFrom, row.validFrom) : isNull(memories.validFrom),
      row.validUntil ? eq(memories.validUntil, row.validUntil) : isNull(memories.validUntil)),
  )).limit(1).for('update');
  if (targetMemoryId && (!matched || matched.version !== expectedVersion)) return skip('target_changed');
  if (linked?.status === 'active' && matched && linked.id !== matched.id) return skip('different_target');
  const existing = matched ?? linked;
  if (existing && existing.status !== 'active' && existing.status !== 'stale') return skip('target_inactive');

  // Do not expose an original source ID, quote or locator to the wider audience.
  // The receipt identifies one proof for revocation, the origin counts independent sources.
  const receipt = sha256(evidenceId);
  const origin = sha256('shared:' + source.evidence.origin);
  let shared: MemoryRow;
  let action: PublicationResult['status'];
  if (existing) {
    const sameFact = existing.factKind === row.factKind && existing.category === row.category &&
      JSON.stringify(existing.conditions) === JSON.stringify(metadata.conditions) &&
      JSON.stringify(existing.domains) === JSON.stringify(metadata.domains);
    if (!sameFact) return skip('different_context');
    const proofs = await db.select().from(memoryEvidence).where(eq(memoryEvidence.memoryId, existing.id));
    const sameProof = proofs.find(e => e.sourceId === receipt);
    if (sameProof?.withdrawnAt || sameProof?.retiredAt) return skip('source_retired');
    const live = proofs.filter(e => !e.retiredAt && !e.withdrawnAt);
    if (existing.status === 'stale') {
      // Reuse the stale ID only for a verified revision of its own source.
      if (existing.id !== linked?.id || live.length || conflict || !source.evidence.verified ||
          proofs.some(e => e.withdrawnAt)) return skip('needs_review');
      const since = row.validFrom ?? new Date();
      if (existing.validFrom && since <= existing.validFrom) return skip('invalid_interval');
      await retainPreviousAnswer(db, existing, since);
      const document = { title, summary: normalizeMemorySummary(undefined, title), content, tags: terms.tags };
      shared = await updateFact(db, existing, {
        ...document, ...metadata, status: 'active', validFrom: since, confidence: row.confidence,
        promotedFromIds: [row.id], corroborationCount: 1, lastVerifiedAt: null,
        embeddingJson: await embedMemoryDocument(document),
      }, actorUserId, 'updated', '原始依据已重新核实');
      action = 'updated';
    } else {
      // A verified replacement can contradict the other independent sources still
      // supporting the old answer. Do not overwrite those sources or silently keep
      // using the old value in their overlapping interval.
      const overlap = (!row.validFrom || !existing.validUntil || row.validFrom < existing.validUntil) &&
        (!existing.validFrom || !row.validUntil || existing.validFrom < row.validUntil);
      if (input.relation === 'replace' && linked?.id === existing.id && source.evidence.verified &&
          existing.content !== content && overlap) conflict = true;
      if (!overlap || (!conflict && (row.validFrom?.getTime() !== existing.validFrom?.getTime() ||
          row.validUntil?.getTime() !== existing.validUntil?.getTime()))) return skip('different_interval');
      if (conflict ? existing.content === content : existing.content !== content) return skip('answer_mismatch');
      if (sameProof || live.some(e => e.origin === origin)) return result('unchanged', existing);
      const promotedFromIds = [...new Set([...existing.promotedFromIds, row.id])];
      action = conflict ? 'conflicted' : 'corroborated';
      shared = await updateFact(db, existing, conflict ? { status: 'conflicted', promotedFromIds } : {
        promotedFromIds, corroborationCount: new Set([...live.map(e => e.origin), origin]).size,
      }, actorUserId, action, conflict ? '核实来源的结论不一致' : '独立来源印证相同结论');
    }
  } else {
    const document = { title, summary: normalizeMemorySummary(undefined, title), content, tags: terms.tags };
    shared = await insertMemoryWithShortId(db, {
      ...document, ...metadata, teamId, scope, projectId, departmentId, parentMemoryId, ownerUserId: actorUserId,
      category: row.category, autoExtracted: true, sourceType: 'auto_promoted', promotedFromIds: [row.id],
      confidence: row.confidence, embeddingJson: await embedMemoryDocument(document),
    });
    await recordMemoryRevision(db, shared, 'promoted', actorUserId);
    action = 'created';
  }
  await db.insert(memoryEvidence).values({
    id: newId(), teamId, memoryId: shared.id, memoryVersion: shared.version, actorUserId, origin,
    kind: 'memory', sourceId: receipt, version: String(row.version), quote: '', relation: conflict ? 'conflict' : 'promoted',
    verified: source.evidence.verified,
  });
  if (pgvector && (action === 'created' || action === 'updated') && shared.embeddingJson)
    await db.execute(sql`update memories set embedding = ${formatPgVector(shared.embeddingJson)}::vector where id = ${shared.id}`);
  return result(action, shared);
}

export async function upsertMemory(ctx: ServerContext, input: UpsertMemoryInput): Promise<UpsertMemoryResult> {
  const rawTitle = input.title.trim(), rawContent = input.content.trim();
  if (!rawTitle || !rawContent) throw new AppError(422, 'empty_memory', '标题和结论不能为空');

  const teamSettings = await getTeamSettings(ctx.db, input.teamId);
  const sanitizeOpts = { allowedEmailDomains: teamSettings.allowedEmailDomains };
  const l0Findings: ReturnType<typeof scanKnowledgeSecrets> = [];
  const sanitizeText = (value: string): string => {
    const res = sanitizeKnowledgeText(value, sanitizeOpts);
    if (res.blocked) {
      l0Findings.push(...res.secretFindings);
      return value;
    }
    return res.text;
  };

  const title = sanitizeText(rawTitle).trim();
  const sanitizedSummary =
    input.summary !== undefined && input.summary !== null && input.summary.trim()
      ? sanitizeText(input.summary.trim()).trim()
      : undefined;
  const content = sanitizeText(rawContent).trim();
  const sanitizedTags = input.tags?.map((t) => sanitizeText(t).trim()).filter(Boolean);
  const sanitizedDomains = input.domains?.map((d) => sanitizeText(d).trim()).filter(Boolean);
  const sanitizedPaths = input.relatedPaths?.map((p) => sanitizeText(p).trim()).filter(Boolean);
  const sanitizedAliases = input.aliases?.map((a) => ({
    ...a,
    tag: sanitizeText(a.tag).trim(),
    alias: sanitizeText(a.alias).trim(),
  }));
  const sanitizedConditions = input.conditions?.map((c) => ({
    key: sanitizeText(c.key).trim(),
    value: sanitizeText(c.value).trim(),
  }));
  const sanitizedPublication = input.publication
    ? {
        ...input.publication,
        title: sanitizeText(input.publication.title).trim(),
        content: sanitizeText(input.publication.content).trim(),
      }
    : undefined;

  const extraSecretFindings = scanKnowledgeSecrets(
    [input.evidence?.quote, input.evidence?.locator, input.evidence?.id].filter(Boolean).join('\n'),
  );
  const findings = [...l0Findings, ...extraSecretFindings];
  if (findings.length) {
    await writeAuditLog(ctx.db, {
      teamId: input.teamId, actorUserId: input.actorUserId, action: 'memory.upsert_blocked_secret',
      resourceType: 'memory', metadata: { findingCount: findings.length },
    });
    return { action: 'blocked_secret', memory: null, promotedMemoryIds: [], secretFindingCount: findings.length,
      publication: input.publication ? { status: 'skipped', reason: 'blocked_secret' } : undefined };
  }

  input = {
    ...input,
    title,
    ...(sanitizedSummary !== undefined ? { summary: sanitizedSummary } : {}),
    content,
    ...(sanitizedTags !== undefined ? { tags: sanitizedTags } : {}),
    ...(sanitizedDomains !== undefined ? { domains: sanitizedDomains } : {}),
    ...(sanitizedPaths !== undefined ? { relatedPaths: sanitizedPaths } : {}),
    ...(sanitizedAliases !== undefined ? { aliases: sanitizedAliases } : {}),
    ...(sanitizedConditions !== undefined ? { conditions: sanitizedConditions } : {}),
    ...(sanitizedPublication !== undefined ? { publication: sanitizedPublication } : {}),
  };

  // Ignore repeated inline spaces when matching a replay, not indentation or line breaks.
  const identityText = content.replace(/(?<=\S) {2,}(?=\S)/g, ' ');
  const actor = input.actorUserId;
  const teamId = input.teamId;
  const sourceType = input.sourceType ?? 'mcp_hot';
  const category = input.category ?? 'general';
  const now = new Date();
  const result = await ctx.db.transaction(async (tx) => {
    const vocab = await loadVocabulary(tx, teamId);
    const source = await resolveEvidence(tx, input);
    const proof = source.evidence;
    if (!input.evidence) proof.version = sha256(identityText);
    const bind = await resolveBinding(tx, input, source);
    const { scope, projectId, departmentId, audienceSessionId } = bind;
    const where = and(eq(memories.teamId, teamId), eq(memories.scope, scope),
      projectId ? eq(memories.projectId, projectId) : undefined,
      departmentId ? eq(memories.departmentId, departmentId) : undefined,
      scope === 'private' ? eq(memories.ownerUserId, actor) : undefined,
      audienceSessionId ? eq(memories.audienceSessionId, audienceSessionId) : isNull(memories.audienceSessionId),
      sourceType === 'requirement_handoff' ? eq(memories.sourceType, sourceType) : ne(memories.sourceType, 'requirement_handoff'));
    // A model reading a public fact only knows its public ID. Resolve that ID
    // back to exactly one of the caller's own contributions for this source.
    // The normal source lock, version checks and publication rules still apply.
    const revision = input.publication?.relation === 'replace' ? input.publication : undefined;
    if (revision) {
      if (!revision.targetMemoryId || !revision.expectedVersion || !source.publicationSource || !proof.verified)
        throw new AppError(422, 'missing_revision_basis', '修订需指定公有知识、当前版本并核实原始依据');
      const [shared] = await tx.select({ ids: memories.promotedFromIds }).from(memories).where(and(
        eq(memories.teamId, teamId), eq(memories.id, revision.targetMemoryId),
        eq(memories.version, revision.expectedVersion), eq(memories.scope, revision.scope),
        eq(memories.sourceType, 'auto_promoted'), inArray(memories.status, ['active', 'stale']),
        isNull(memories.audienceSessionId)));
      if (!shared?.ids.length) throw versionConflict();
      const originals = await tx.select({ id: memories.id, version: memories.version }).from(memories)
        .where(and(where, inArray(memories.id, shared.ids), eq(memories.ownerUserId, actor),
          eq(memories.sourceType, 'mcp_hot'), inArray(memories.status, ['active', 'stale']),
          inArray(memories.id, tx.select({ id: memoryEvidence.memoryId }).from(memoryEvidence).where(and(
            eq(memoryEvidence.actorUserId, actor), eq(memoryEvidence.origin, proof.origin),
            eq(memoryEvidence.verified, true), isNull(memoryEvidence.withdrawnAt)))))).limit(2);
      const original = originals[0];
      if (originals.length !== 1 || (input.targetMemoryId && input.targetMemoryId !== original.id) ||
          (input.expectedVersion && input.expectedVersion !== original.version)) throw versionConflict();
      input = { ...input, targetMemoryId: original.id, expectedVersion: original.version, relation: 'replace' };
    }
    const metadata = classify(input, input.tags ?? [], teamId);
    let relation = input.relation ?? (input.targetMemoryId ? 'replace' : 'create');
    if (relation !== 'create' && !input.targetMemoryId)
      throw new AppError(422, 'missing_target', '请先读取需要比较的知识');
    // Serialize equal writes, including the first write when no row exists yet.
    const key = JSON.stringify([teamId, scope, projectId, departmentId, audienceSessionId,
      input.targetMemoryId ?? [category, title, identityText]]);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    let target: MemoryRow | undefined;
    if (input.targetMemoryId) {
      [target] = await tx.select().from(memories).where(and(where, eq(memories.id, input.targetMemoryId))).for('update');
      if (!target) throw new AppError(403, 'forbidden', '当前来源无权修改这条知识');
      if (target.locked && !input.isAdmin && !['corroborate', 'exception'].includes(relation)) {
        throw new AppError(403, 'memory_locked', 'Locked official memories can only be modified by team admins.');
      }
      if (target.ownerUserId !== actor && !input.isAdmin && !['corroborate', 'conflict', 'exception'].includes(relation)) {
        // An authorized member may reconcile a revised PRD with a fact from that same PRD.
        const [prior] = proof.kind === 'requirement' && proof.verified && relation !== 'duplicate'
          ? await tx.select().from(memoryEvidence).where(and(eq(memoryEvidence.memoryId, target.id),
              eq(memoryEvidence.origin, proof.origin), isNull(memoryEvidence.withdrawnAt))).limit(1)
          : [];
        if (!prior) throw new AppError(403, 'forbidden', '仅作者、管理员或同一需求的新版本可更新该结论');
      }
      if (input.evidence && !proof.verified && ['supplement', 'replace', 'duplicate'].includes(relation)) {
        const [confirmed] = await tx.select().from(memoryEvidence).where(and(currentEvidence(target.id),
          eq(memoryEvidence.verified, true))).limit(1);
        if (confirmed) throw new AppError(409, 'unverified_source', '尚未核对原文的来源不能覆盖已有依据');
      }
      if (target.status === 'archived' || target.status === 'superseded' || target.status === 'conflicted' ||
          target.version !== input.expectedVersion) throw versionConflict();
      if (relation === 'create') throw new AppError(422, 'invalid_relation', '创建新知识不能指定更新目标');
      if (input.factKind && input.factKind !== target.factKind && relation !== 'classify')
        throw new AppError(422, 'different_fact_kind', '规则、实现和观察需要分开记录');
      if (relation === 'exception' && (!input.conditions?.length ||
          JSON.stringify(metadata.conditions) === JSON.stringify(target.conditions)))
        throw new AppError(422, 'missing_conditions', '例外必须指明不同的适用条件');
      if (['replace', 'supplement', 'corroborate', 'conflict'].includes(relation) && input.conditions &&
          JSON.stringify(metadata.conditions) !== JSON.stringify(target.conditions))
        throw new AppError(422, 'different_conditions', '适用条件不同，请单独记录');
    } else {
      // Exact structured equality is safe without a model. Similarity never decides a mutation.
      [target] = await tx.select().from(memories).where(and(where, eq(memories.status, 'active'),
        eq(memories.title, title),
        sql`regexp_replace(${memories.content}, '(?<=[^[:space:]]) {2,}(?=[^[:space:]])', ' ', 'g') = ${identityText}`,
        eq(memories.category, category),
        eq(memories.factKind, metadata.factKind), eq(memories.conditions, metadata.conditions),
        metadata.validFrom ? eq(memories.validFrom, metadata.validFrom) : isNull(memories.validFrom),
        metadata.validUntil ? eq(memories.validUntil, metadata.validUntil) : isNull(memories.validUntil),
      )).limit(1).for('update');
      if (target) relation = 'corroborate';
    }
    let base = target;
    if (relation === 'exception') {
      // A replay points to the same exception, never to a second copy or to the parent rule.
      [base] = await tx.select().from(memories).where(and(where, eq(memories.status, 'active'),
        eq(memories.parentMemoryId, target!.id), eq(memories.conditions, metadata.conditions),
        eq(memories.title, title), eq(memories.content, content),
        metadata.validFrom ? eq(memories.validFrom, metadata.validFrom) : isNull(memories.validFrom),
        metadata.validUntil ? eq(memories.validUntil, metadata.validUntil) : isNull(memories.validUntil),
      )).limit(1).for('update');
      if (base) relation = 'corroborate';
    }
    const response = async (row: MemoryRow, action: UpsertMemoryResult['action'],
      evidenceId?: string | null): Promise<UpsertMemoryResult> => {
      const saved: UpsertMemoryResult = {
        action, memory: serializeMemory(row), evidenceId, matchedMemoryId: base?.id ?? null, promotedMemoryIds: [],
      };
      if (input.publication && evidenceId) {
        const terms = vocab.normalize({ domains: input.domains ?? [], tags: input.tags ?? [] });
        const publication = await publishConclusion(tx, input, row, source, evidenceId, terms, ctx.capabilities.pgvectorAvailable);
        if (revision && (publication.status === 'skipped' || publication.memoryId !== revision.targetMemoryId))
          throw new AppError(409, 'revision_not_applied', publication.reason ?? '原始依据与公有知识不匹配');
        saved.publication = publication;
        if (publication.memoryId && publication.status !== 'conflicted') saved.promotedMemoryIds.push(publication.memoryId);
      } else if (input.publication || sourceType === 'mcp_hot') {
        saved.publication = { status: 'skipped', reason: input.publication ? 'missing_evidence' : 'not_requested' };
      }
      return saved;
    };
    let reusedEvidenceId: string | undefined;
    let verifiedNow = false;
    if (base && relation !== 'duplicate' && (relation !== 'classify' || input.evidence)) {
      const [seen] = await tx.select().from(memoryEvidence).where(and(
        eq(memoryEvidence.memoryId, base.id), eq(memoryEvidence.origin, proof.origin), eq(memoryEvidence.version, proof.version),
      ));
      if (seen?.withdrawnAt || seen?.retiredAt)
        throw new AppError(409, 'source_retired', '该版本的出处已失效');
      // An explicit version-checked correction may reinterpret the same source.
      // retainPreviousAnswer moves the prior receipt into history before insertion.
      const correction = relation === 'replace' && input.targetMemoryId === base.id &&
        seen?.actorUserId === actor && proof.verified && base.content !== content;
      if (seen && !correction) {
        if (!input.publication && !input.trustedEvidence && relation !== 'classify')
          return response(base, relation === 'corroborate' ? 'corroborated' : 'unchanged', seen.id);
        // Reuse the receipt only after checking this actor's exact original evidence.
        if (seen.actorUserId !== actor || seen.quote !== proof.quote || seen.locator !== proof.locator ||
            (relation !== 'classify' && base.content !== content))
          throw new AppError(409, 'source_changed', '补交共享必须引用本人原先提交的同一条事实及其出处');
        verifiedNow = !seen.verified && proof.verified;
        if (verifiedNow) await tx.update(memoryEvidence).set({ verified: true }).where(eq(memoryEvidence.id, seen.id));
        if (base.ownerUserId !== actor && !input.isAdmin)
          return response(base, 'unchanged', seen.id);
        reusedEvidenceId = seen.id;
        relation = 'classify';
      }
    }
    const classificationOnly = relation === 'classify';
    const preserve = ['corroborate', 'conflict', 'classify'].includes(relation);
    const mergeTerms = base && relation !== 'conflict';
    const originalTags = [...(mergeTerms ? base.tags : []), ...input.tags ?? []];
    const normalized = vocab.normalize({ tags: originalTags, domains: [...(mergeTerms ? base.domains : []), ...input.domains ?? []] });
    const tags = normalized.tags.slice(0, 20);
    const relatedPaths = classificationOnly ? base!.relatedPaths :
      normalizeUniqueStrings([...(base?.relatedPaths ?? []), ...input.relatedPaths ?? []], normalizeRepoPath);
    const fields = classify({
      ...input,
      domains: normalized.domains.slice(0, 12),
      aliases: [...(mergeTerms ? base.aliases : []), ...input.aliases ?? []]
        .map(a => ({ ...a, tag: vocab.resolve(originalTags.includes(a.tag) ? 'tag' : 'domain', a.tag)?.name ?? a.tag }))
        .filter((a, i, all) => all.findIndex(b => a.tag === b.tag && a.alias === b.alias) === i).slice(0, 40),
      ...(preserve && base ? { validFrom: base.validFrom?.toISOString() ?? null,
        validUntil: base.validUntil?.toISOString() ?? null, conditions: base.conditions, factKind: base.factKind } : {}),
    }, tags, teamId, base);
    const summary =
      preserve && base
        ? normalizeMemorySummary(base.summary, base.title)
        : normalizeMemorySummary(
            sanitizedSummary !== undefined ? sanitizedSummary : base?.summary,
            preserve && base ? base.title : title,
          );
    const document = { title: preserve && base ? base.title : title, summary, content: preserve && base ? base.content : content,
      tags, relatedPaths };
    if (classificationOnly && base && !verifiedNow &&
        JSON.stringify([tags, fields.domains, fields.aliases, Object.entries(fields.conceptIds).sort()]) ===
        JSON.stringify([base.tags, base.domains, base.aliases, Object.entries(base.conceptIds).sort()]))
      return response(base, 'unchanged', reusedEvidenceId);
    const embeddingJson = await embedMemoryDocument(document);
    let row: MemoryRow;
    let action: UpsertMemoryResult['action'];
    if (!base) {
      const created = await insertMemoryWithShortId(tx, {
        ...document, ...fields, embeddingJson, teamId, scope, projectId, departmentId,
        audienceSessionId, parentMemoryId: relation === 'exception' ? target!.id : null,
        ownerUserId: actor, category, sourceType, status: 'active', autoExtracted: input.autoExtracted ?? true,
        sourceNodeId: input.actorNodeId, sourceSessionId: input.sourceSessionId,
        sourceRequirementId: input.sourceRequirementId, sourceTaskId: input.sourceTaskId,
        confidence: input.confidence ?? (input.autoExtracted === false ? 0.85 : 0.5),
      });
      row = created;
      await recordMemoryRevision(tx, row, 'created', actor, relation, input.sourceSessionId);
      action = bind.forcedPrivate ? 'kept_private' : 'created';
    } else {
      const patch: Partial<MemoryRow> = { ...document, ...fields, embeddingJson };
      if (relation === 'replace') {
        // Replacing a source invalidates its shared receipt in this transaction.
        // Check the caller's shared version before that change, while it is locked.
        if (input.publication && (input.publication.targetMemoryId || input.trustedEvidence?.kind === 'commit')) {
          const [derived] = await tx.select().from(memories).where(and(eq(memories.teamId, teamId),
            eq(memories.sourceType, 'auto_promoted'), inArray(memories.status, ['active', 'stale', 'conflicted']),
            sql`${memories.promotedFromIds} @> ${JSON.stringify([base.id])}::jsonb`))
            .orderBy(desc(memories.updatedAt)).limit(1).for('update');
          if (derived && !appliesToCheckout(derived,
            gitRevision(input.trustedEvidence?.gitRemote, input.trustedEvidence?.version)))
            throw new AppError(409, 'different_checkout', '另一版本的实现应单独记录，不能覆盖原提交的适用结论');
          if (input.publication.targetMemoryId) {
            if (!derived || derived.id !== input.publication.targetMemoryId ||
                derived.version !== input.publication.expectedVersion) throw versionConflict();
            input = { ...input, publication: { ...input.publication, targetMemoryId: undefined, expectedVersion: undefined, relation: undefined } };
          }
        }
        const effective = input.validFrom ? new Date(input.validFrom) : now;
        if (fields.validUntil && fields.validUntil <= effective)
          throw new AppError(422, 'invalid_interval', '失效时间须晚于新版本生效时间');
        await retainPreviousAnswer(tx, base, effective);
        Object.assign(patch, { validFrom: effective, status: 'active', corroborationCount: 1,
          lastVerifiedAt: null, confidence: proof.verified ? 0.8 : 0.5 });
      }
      if (relation === 'duplicate') {
        if (!input.duplicateMemoryId || input.duplicateMemoryId === base.id)
          throw new AppError(422, 'invalid_duplicate', '需要不同的重复记录');
        const [other] = await tx.select().from(memories)
          .where(and(where, eq(memories.id, input.duplicateMemoryId))).for('update');
        if (!other || (other.ownerUserId !== actor && !input.isAdmin)) throw new AppError(403, 'forbidden', '无法合并该记录');
        if (other.locked && !input.isAdmin) {
          throw new AppError(403, 'memory_locked', 'Locked official memories cannot be superseded or merged by non-admins.');
        }
        if (other.status !== 'active' || input.duplicateVersion !== other.version ||
            other.parentMemoryId !== base.parentMemoryId ||
            other.factKind !== base.factKind || JSON.stringify(other.conditions) !== JSON.stringify(base.conditions) ||
            other.validFrom?.getTime() !== base.validFrom?.getTime() || other.validUntil?.getTime() !== base.validUntil?.getTime())
          throw versionConflict();
        if (base.sourceType === 'auto_promoted' || other.sourceType === 'auto_promoted') {
          if (base.sourceType !== other.sourceType)
            throw new AppError(422, 'different_provenance', '共享摘要不能与原始记录直接合并');
          patch.promotedFromIds = [...new Set([...base.promotedFromIds, ...other.promotedFromIds])];
        }
        const combinedTags = normalizeUniqueStrings([...tags, ...other.tags]);
        const combinedDomains = normalizeUniqueStrings([...fields.domains, ...other.domains]);
        const combinedAliases = [...fields.aliases,
          ...other.aliases.filter(a => !fields.aliases.some(b => a.tag === b.tag && a.alias === b.alias))];
        const paths = normalizeUniqueStrings([...relatedPaths, ...other.relatedPaths]);
        if (combinedTags.length > 20 || combinedDomains.length > 12 || combinedAliases.length > 40 || paths.length > 50)
          throw new AppError(422, 'lossy_merge', '合并会丢失分类或出处，请先整理重复信息');
        Object.assign(patch, classify({ domains: combinedDomains, aliases: combinedAliases }, combinedTags, teamId, base),
          { tags: combinedTags, relatedPaths: paths,
            embeddingJson: await embedMemoryDocument({ title, content, tags: combinedTags, relatedPaths: paths }) });
        // Invalidate dependencies while the original receipts are still addressable.
        await invalidateDerived(tx, other.id, actor);
        // Move the original evidence IDs so their contributors can still revoke them.
        await tx.update(memoryEvidence).set({ memoryId: base.id, memoryVersion: base.version + 1 })
          .where(and(currentEvidence(other.id), sql`not exists (select 1 from memory_evidence e where
            e.memory_id = ${base.id} and e.origin = ${memoryEvidence.origin} and e.version is not distinct from ${memoryEvidence.version})`));
        await updateFact(tx, other, { status: 'superseded', supersededById: base.id, validUntil: null }, actor, 'superseded', base.id);
        await tx.update(memories).set({ parentMemoryId: base.id, updatedAt: now }).where(eq(memories.parentMemoryId, other.id));
      }
      if (relation === 'conflict') patch.status = 'conflicted';
      if (base.status === 'stale' && proof.verified && !base.corroborationCount &&
          (relation === 'corroborate' || relation === 'supplement')) patch.status = 'active';
      if (relation === 'corroborate' || relation === 'duplicate' || relation === 'supplement') {
        const sources = await tx.select({ origin: memoryEvidence.origin }).from(memoryEvidence).where(currentEvidence(base.id));
        const origins = new Set(sources.map(e => e.origin));
        if (relation !== 'duplicate') origins.add(proof.origin);
        patch.corroborationCount = Math.max(1, origins.size);
        if (patch.corroborationCount > base.corroborationCount) patch.confidence = Math.min(1, base.confidence + 0.08);
      }
      const change = relation === 'conflict' ? 'conflicted' : relation === 'corroborate' ? 'corroborated'
        : classificationOnly ? 'classified' : relation === 'replace' ? 'updated' : 'merged';
      row = await updateFact(tx, base, relation === 'conflict' ? { status: 'conflicted' } : patch, actor, change, relation, input.sourceSessionId);
      action = change === 'classified' ? 'updated' : change;
    }
    let evidenceId: string | null = reusedEvidenceId ?? null;
    if (!classificationOnly && relation !== 'duplicate') {
      const [record] = await tx.insert(memoryEvidence).values({
        ...proof, id: newId(), teamId, actorUserId: actor, memoryId: row.id, memoryVersion: row.version, relation,
      }).returning();
      evidenceId = record.id;
    }
    if (ctx.capabilities.pgvectorAvailable && row.embeddingJson) {
      await tx.execute(sql`update memories set embedding = ${formatPgVector(row.embeddingJson)}::vector where id = ${row.id}`);
    }
    await writeAuditLog(tx, { teamId, actorUserId: actor, action: 'memory.upserted', resourceType: 'memory',
      resourceId: row.id, metadata: { action, relation, version: row.version, evidenceId } });
    return response(row, action, evidenceId);
  });
  return result;
}

// Remove only this contribution. A supporting source is not ownership of the answer.
async function retireProof(db: DbExecutor, row: MemoryRow, evidence: typeof memoryEvidence.$inferSelect,
  actor: string, reason: string, withdrawn: boolean) {
  const [removed] = await db.update(memoryEvidence)
    .set(withdrawn ? { withdrawnAt: new Date() } : { retiredAt: new Date() })
    .where(and(eq(memoryEvidence.id, evidence.id), currentEvidence(row.id))).returning();
  if (!removed) return;
  const remaining = await db.select().from(memoryEvidence).where(currentEvidence(row.id));
  const support = new Set(remaining.filter(r => r.relation !== 'conflict').map(r => r.origin));
  const status = row.status === 'archived' || (row.status === 'superseded' && !support.size) ? 'archived'
    : !support.size || evidence.relation === 'supplement' || remaining.some(r => r.relation === 'supplement')
      ? 'stale' : remaining.some(r => r.relation === 'conflict') ? 'conflicted'
      : row.status === 'conflicted' ? 'active' : row.status;
  await updateFact(db, row, {
    status, corroborationCount: support.size, confidence: support.size ? Math.min(row.confidence, 0.8) : 0,
  }, actor, withdrawn ? 'withdrawn' : 'marked_stale', reason);
  if (row.status === 'active' && status === 'active') await invalidateDerived(db, row.id, actor, evidence.id);
}

export async function withdrawEvidence(ctx: ServerContext, teamId: string, userId: string, memoryId: string,
  evidenceId: string, action: 'private' | 'delete', isAdmin = false) {
  await ctx.db.transaction(async tx => {
    const [source] = await tx.select().from(memoryEvidence).where(and(
      eq(memoryEvidence.id, evidenceId), eq(memoryEvidence.actorUserId, userId),
      isNull(memoryEvidence.withdrawnAt), isNull(memoryEvidence.retiredAt),
    ));
    if (!source) throw new AppError(404, 'source_not_found', '未找到该出处');
    const [row] = await tx.select().from(memories).where(and(
      eq(memories.id, source.memoryId), eq(memories.teamId, teamId), memoryAudienceFilter(userId),
      or(eq(memories.id, memoryId), eq(memories.supersededById, memoryId),
        sql`exists (select 1 from memories merged where merged.id = ${memoryId}
          and merged.team_id = ${teamId} and merged.status = 'superseded'
          and merged.superseded_by_id = ${memories.id})`),
    )).for('update');
    if (!row || !canAccessMemoryRow(row, {
      teamId, userId, privateAllowed: true, userDepartmentIds: new Set(await getUserDepartmentIds(tx, teamId, userId)),
      isAdmin,
    })) throw new AppError(403, 'forbidden', '无法撤回该来源');
    if (row.locked && !isAdmin) {
      throw new AppError(
        403,
        'memory_locked',
        'Locked official memories can only be modified by admins',
      );
    }
    if (action === 'private') {
      throw new AppError(
        400,
        'private_local_only',
        'Personal/private memories are stored locally on your device and cannot be created on the team server.',
      );
    }
    await retireProof(tx, row, source, userId, '来源已由贡献者撤回', true);
  });
}

export async function retireMemorySources(db: DbExecutor, kind: 'requirement' | 'handoff',
  sourceIds: string[], actor: string, reason: string) {
  if (!sourceIds.length) return;
  const affected = await db.select().from(memoryEvidence).where(and(
    eq(memoryEvidence.kind, kind), inArray(memoryEvidence.sourceId, sourceIds),
    isNull(memoryEvidence.withdrawnAt), isNull(memoryEvidence.retiredAt),
  )).orderBy(memoryEvidence.memoryId);
  for (const evidence of affected) {
    const [row] = await db.select().from(memories).where(eq(memories.id, evidence.memoryId)).for('update');
    if (row && row.status !== 'superseded' && row.status !== 'archived')
      await retireProof(db, row, evidence, actor, reason, false);
  }
}
