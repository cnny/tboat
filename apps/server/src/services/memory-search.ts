import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import {
  MEMORY_SCOPE_WEIGHTS,
  normalizeMemoryScope,
  type MemoryCategory,
  type MemoryScope,
  type MemorySearchHit,
  type MemorySearchResult,
  type MemorySearchScopeFilter,
  type MemorySourceType,
  type MemoryStatus,
} from '@tboat/protocol';
import { memories, memoryEvidence } from '../db/schema.js';
import type { ServerContext } from '../lib/context.js';
import { domainCondition, loadVocabulary, memoryEffectiveAt, unique } from './knowledge.js';
import { GIT_CONDITION } from './memory-sources.js';
import { serializeMemory } from '../lib/serializers.js';
import {
  EMBEDDING_DIMENSIONS,
  cosineSimilarity,
  embedMemoryDocument,
  embedText,
  formatPgVector,
  getEmbeddingProvider,
} from './embedding.js';
import {
  getUserDepartmentIds,
  memoryAudienceFilter,
  resolveProjectIdByGitRemote,
} from './memory-governance.js';

export const MEMORY_SEARCH_THRESHOLDS = {
  minPureVectorDeterministic: 0.35,
  minPureVectorOnnx: 0.32,
  minBaseRelevance: 0.2,
} as const;

const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g;
const MIXED_SCRIPT_SEGMENT_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+|[A-Za-z0-9][A-Za-z0-9_.+-]*/g;

export function tokenizeQuery(query: string): string[] {
  const cleaned = query.trim();
  if (!cleaned) return [];
  const rawTokens = cleaned
    .split(/[\s,，。;；、/\\|()（）\[\]【】"'`!?！？]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const expanded: string[] = [];
  for (const token of rawTokens) {
    expanded.push(token);
    // Split mixed Latin+CJK compounds without spaces (e.g. "PostgreSQL连接池", "DB配置")
    // so both the Latin identifier and the CJK term participate in lexical recall.
    const segments = token.match(MIXED_SCRIPT_SEGMENT_RE);
    if (segments && segments.length > 1) {
      for (const seg of segments) {
        if (seg.length > 0 && seg !== token) {
          expanded.push(seg);
        }
      }
    }
  }
  // Keep single-character tokens (e.g. "A" in "A 方案") instead of dropping them;
  // word-boundary matching and downweighted scoring prevent noise matches.
  return Array.from(new Set(expanded)).slice(0, 16);
}

export function extractCjkBigrams(
  query: string,
  excludeLower: ReadonlySet<string> = new Set(),
): string[] {
  const bigrams = new Set<string>();
  const runs = query.match(CJK_RUN_RE);
  if (!runs) return [];
  for (const run of runs) {
    const chars = Array.from(run);
    if (chars.length < 2) continue;
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const bg = `${chars[i]}${chars[i + 1]}`;
      if (!excludeLower.has(bg.toLowerCase())) {
        bigrams.add(bg);
        if (bigrams.size >= 24) return Array.from(bigrams);
      }
    }
  }
  return Array.from(bigrams);
}

// Keep short identifiers separate from surrounding Latin words. Underscores,
// punctuation and adjacent CJK text are valid boundaries for a code.
function shortIdentifier(term: string) {
  return /^[a-z0-9]{1,3}$/i.test(term);
}

function literal(term: string, whole = shortIdentifier(term)) {
  const left = whole && /^[a-z0-9]/i.test(term);
  const right = whole && /[a-z0-9]$/i.test(term);
  const text = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundarySource =
    (left ? '(?<![A-Za-z0-9])' : '') + text + (right ? '(?![A-Za-z0-9])' : '');
  // Match short acronyms case-insensitively with word boundaries so "DB"/"API"/"SQL"
  // recall lowercase "db"/"api"/"sql"; exact case only adds a ranking boost.
  const pattern = new RegExp(boundarySource, 'gi');
  const exactCasePattern =
    whole && /[A-Z]/.test(term) ? new RegExp(boundarySource, 'g') : null;
  const postgres =
    (left ? '(^|[^A-Za-z0-9])' : '') + text + (right ? '([^A-Za-z0-9]|$)' : '');
  return {
    term: term.toLowerCase(),
    isSingleChar: term.length === 1,
    pattern,
    exactCasePattern,
    postgres,
  };
}

type SearchTerm = ReturnType<typeof literal>;

function buildSnippet(
  content: string,
  terms: SearchTerm[],
  cjkBigrams: readonly string[] = [],
): string {
  let bestIndex = -1;
  for (const { pattern } of terms) {
    const idx = content.search(pattern);
    if (idx !== -1 && (bestIndex === -1 || idx < bestIndex)) {
      bestIndex = idx;
    }
  }
  if (bestIndex === -1) {
    for (const bg of cjkBigrams) {
      const idx = content.indexOf(bg);
      if (idx !== -1 && (bestIndex === -1 || idx < bestIndex)) {
        bestIndex = idx;
      }
    }
  }
  if (bestIndex === -1) {
    return content.slice(0, 180) + (content.length > 180 ? '...' : '');
  }
  const start = Math.max(0, bestIndex - 50);
  const end = Math.min(content.length, bestIndex + 140);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < content.length ? '...' : '';
  return `${prefix}${content.slice(start, end)}${suffix}`;
}

function scoreLexicalRow(
  row: typeof memories.$inferSelect,
  fullQuery: RegExp,
  terms: SearchTerm[],
  cjkBigrams: readonly string[],
  matchedConcepts: ReadonlyMap<string, string>,
): { exactLabel: boolean; lexicalScore: number; matchedTerms: string[] } {
  const tagsLower = (row.tags ?? []).map((t) => t.toLowerCase());
  const labels = [
    ...row.domains,
    ...row.aliases.flatMap(({ tag, alias }) => [tag, alias]),
    ...row.conditions.map(({ value }) => value),
  ].map((s) => s.toLowerCase());

  let rawScore = 0;
  let exactLabel = false;
  const matchedTerms: string[] = [];

  if (row.title.search(fullQuery) >= 0) {
    rawScore += 10;
  }
  if (row.content.search(fullQuery) >= 0) {
    rawScore += 5;
  }

  for (const { term, isSingleChar, pattern, exactCasePattern } of terms) {
    const weight = isSingleChar ? 0.5 : 1;
    let termHit = false;
    if (row.title.search(pattern) >= 0) {
      rawScore += 3 * weight;
      termHit = true;
    }
    if (tagsLower.includes(term) || labels.includes(term)) {
      exactLabel = true;
      rawScore += 6;
      termHit = true;
    } else if (tagsLower.some(tag => tag.search(pattern) >= 0) || labels.some(label => label.search(pattern) >= 0)) {
      rawScore += 2 * weight;
      termHit = true;
    }
    if (row.relatedPaths.some(p => p.search(pattern) >= 0)) {
      rawScore += 2 * weight;
      termHit = true;
    }
    const count = row.content.match(pattern)?.length ?? 0;
    if (count) {
      rawScore += Math.min(count, isSingleChar ? 2 : 5) * weight;
      termHit = true;
    }
    if (
      termHit &&
      exactCasePattern &&
      (row.title.search(exactCasePattern) >= 0 || row.content.search(exactCasePattern) >= 0)
    ) {
      rawScore += isSingleChar ? 0.5 : 1;
    }
    if (termHit) {
      matchedTerms.push(term);
    }
  }

  if (cjkBigrams.length > 0) {
    let bigramHits = 0;
    let titleOrLabelBigramHits = 0;
    const matchedBigrams: string[] = [];
    for (const bg of cjkBigrams) {
      const inTitleOrLabel =
        row.title.includes(bg) ||
        tagsLower.some((tag) => tag.includes(bg)) ||
        labels.some((label) => label.includes(bg));
      const inContent = row.content.includes(bg);
      if (inTitleOrLabel || inContent) {
        bigramHits += 1;
        if (inTitleOrLabel) titleOrLabelBigramHits += 1;
        matchedBigrams.push(bg);
      }
    }
    // Require multi-bigram evidence on longer CJK queries so a single incidental
    // common bigram (e.g. "使用" / "建议") cannot turn an unrelated query into a hit.
    const sufficientBigramEvidence =
      bigramHits >= 2 ||
      (bigramHits === 1 && cjkBigrams.length <= 3) ||
      (titleOrLabelBigramHits >= 1 && cjkBigrams.length <= 4);
    if (sufficientBigramEvidence) {
      const coverage = bigramHits / cjkBigrams.length;
      rawScore += 6 * coverage + Math.min(titleOrLabelBigramHits, 3) * 1.5;
      for (const bg of matchedBigrams) {
        if (!matchedTerms.includes(bg)) {
          matchedTerms.push(bg);
        }
      }
    }
  }

  for (const id of new Set(Object.values(row.conceptIds))) {
    const matched = matchedConcepts.get(id);
    if (matched) exactLabel = true;
    if (matched && !matchedTerms.includes(matched)) {
      matchedTerms.push(matched);
      rawScore += 6;
    }
  }
  const lexicalScore = Math.min(1, rawScore / 15);
  return { exactLabel, lexicalScore, matchedTerms };
}

export interface MemoryVisibility {
  teamId: string;
  userId: string;
  scope?: MemorySearchScopeFilter | 'team';
  privateAllowed: boolean;
  projectId?: string | null;
  gitRemote?: string | null;
  departmentId?: string | null;
  departmentIds?: string[];
  isAdmin?: boolean;
  groupSessionId?: string | null;
  task?: boolean;
  allProjects?: boolean;
}

export interface HybridMemorySearchParams extends MemoryVisibility {
  sharedOnly?: boolean;
  revision?: string;
  query: string;
  category?: MemoryCategory;
  status?: MemoryStatus;
  sourceType?: MemorySourceType;
  includeStale?: boolean;
  includeMetadata?: boolean;
  limit: number;
  domain?: string;
  includeUnclassified?: boolean;
  tags?: string[];
  vocab?: Awaited<ReturnType<typeof loadVocabulary>>;
  asOf?: string;
}

// Narrow the already authorized audience before paginating or ranking candidates.
export function memoryCollectionFilter({ sharedOnly }: { sharedOnly?: boolean }) {
  return sharedOnly ? and(ne(memories.scope, 'private'), isNull(memories.audienceSessionId),
    ne(memories.sourceType, 'requirement_handoff')) : undefined;
}

// Both automatic recall and the desktop index must enforce the same audience
// before selecting candidates, including when an alias is used for the query.
export async function visibleMemoryFilter(ctx: ServerContext, params: MemoryVisibility) {
  const scope = !params.scope || params.scope === 'all'
    ? 'all'
    : normalizeMemoryScope(params.scope, 'company');
  let resolvedProjectId = params.projectId?.trim() || null;
  if (!resolvedProjectId && params.gitRemote) {
    resolvedProjectId = await resolveProjectIdByGitRemote(
      ctx.db,
      params.teamId,
      params.gitRemote,
    );
  }

  const branches = [];
  const group = Boolean(params.groupSessionId);
  if (scope === 'all' || scope === 'company') branches.push(and(eq(memories.scope, 'company'),
    scope === 'company' ? isNull(memories.audienceSessionId) : undefined));
  if (scope === 'all' || scope === 'project') {
    const project = resolvedProjectId ? eq(memories.projectId, resolvedProjectId) : undefined;
    const groupSource = params.groupSessionId
      ? eq(memories.audienceSessionId, params.groupSessionId) : undefined;
    if (group) {
      // Group Bot strict intersection: only requirement's bound Git projectId (or current groupSessionId).
      if (project || groupSource) {
        branches.push(and(eq(memories.scope, 'project'), isNotNull(memories.projectId), or(project, groupSource)));
      }
    } else if (project || !params.task || params.allProjects) {
      branches.push(and(eq(memories.scope, 'project'), isNotNull(memories.projectId), project));
    }
  }
  if (scope === 'all' || scope === 'department') {
    if (group) {
      // Group Bot strict intersection: ONLY the requirement's bound departmentId INTERSECTED with live department_members!
      const groupDeptId = params.departmentId?.trim() || null;
      if (groupDeptId) {
        const allowed = await getUserDepartmentIds(ctx.db, params.teamId, params.userId);
        if (allowed.includes(groupDeptId)) {
          branches.push(and(
            eq(memories.scope, 'department'),
            eq(memories.departmentId, groupDeptId),
          ));
        }
      }
    } else {
      const requested = [params.departmentId, ...(params.departmentIds ?? [])]
        .map((id) => id?.trim()).filter((id): id is string => !!id);
      const admin = params.isAdmin && !params.task;
      const allowed = admin ? requested : await getUserDepartmentIds(ctx.db, params.teamId, params.userId);
      const ids = requested.length ? requested.filter((id) => allowed.includes(id)) : allowed;
      if (ids.length || (admin && !requested.length)) {
        branches.push(and(
          eq(memories.scope, 'department'), isNotNull(memories.departmentId),
          ids.length ? inArray(memories.departmentId, ids) : undefined,
        ));
      }
    }
  }
  if (!group && params.privateAllowed && (scope === 'all' || scope === 'private')) {
    branches.push(and(eq(memories.scope, 'private'), eq(memories.ownerUserId, params.userId)));
  }
  return and(
    eq(memories.teamId, params.teamId),
    or(...branches) ?? sql`false`,
    !params.privateAllowed && !group
      ? isNull(memories.audienceSessionId)
      : memoryAudienceFilter(params.userId, params.groupSessionId),
  );
}

async function attachEvidence(ctx: ServerContext, hits: MemorySearchHit[]) {
  if (!hits.length) return;
  const byId = new Map(hits.map(({ memory }) => [memory.id, memory]));
  const e = memoryEvidence;
  const proofs = ctx.db.select({
    memoryId: e.memoryId,
    id: e.id,
    kind: e.kind,
    sourceId: e.sourceId,
    version: e.version,
    locator: e.locator,
    quote: sql<string>`left(${e.quote}, 320)`.as('excerpt'),
    relation: e.relation,
    memoryVersion: e.memoryVersion,
    verified: e.verified,
    rank: sql<number>`row_number() over (partition by ${e.memoryId}
      order by ${e.verified} desc, ${e.createdAt} desc, ${e.id})`.as('proof_rank'),
  }).from(e).where(and(
    inArray(e.memoryId, [...byId.keys()]),
    isNull(e.withdrawnAt),
    isNull(e.retiredAt),
  )).as('proofs');
  const rows = await ctx.db.select().from(proofs).where(lte(proofs.rank, 3)).orderBy(proofs.rank);
  for (const { memoryId, rank: _rank, ...proof } of rows) {
    const memory = byId.get(memoryId);
    if (memory && proof.memoryVersion <= memory.version) {
      (memory.evidence ??= []).push({ ...proof, withdrawnAt: null });
    }
  }
}

export async function searchMemoriesHybrid(
  ctx: ServerContext,
  params: HybridMemorySearchParams,
): Promise<MemorySearchResult> {
  const trimmedQuery = params.query.trim();
  const vocab = params.vocab ?? await loadVocabulary(ctx.db, params.teamId);
  const expanded = [...(params.tags ?? []), trimmedQuery]
    .flatMap(label => [...vocab.variants('tag', label), ...vocab.variants('domain', label)]);
  const terms = unique([...tokenizeQuery(trimmedQuery), ...expanded])
    .filter((value, index, all) => all.findIndex(item => item.toLowerCase() === value.toLowerCase()) === index)
    .slice(0, 40).map(term => literal(term));
  const termLowerSet = new Set(terms.map((t) => t.term));
  const cjkBigrams = extractCjkBigrams(trimmedQuery, termLowerSet);
  if (!terms.length && !cjkBigrams.length) return { query: params.query, hits: [], total: 0, searchMode: 'hybrid' };
  const fullQueryLower = trimmedQuery.toLowerCase();
  const fullQuery = literal(trimmedQuery).pattern;
  const asOf = params.asOf ? new Date(params.asOf) : new Date();
  // A scheduled replacement keeps its predecessor in force until its exclusive end.
  const statuses: MemoryStatus[] = ['active', 'conflicted'];
  if (params.includeStale) statuses.push('stale');
  const primary = await visibleMemoryFilter(ctx, params);
  const domains = params.domain ? vocab.variants('domain', params.domain) : [];
  const domain = domains.length ? domainCondition(domains) : undefined;
  // During work a legacy note can lack classification. Require an explicit
  // occurrence of the domain in that note, without assigning it a new label.
  const unclassified = domain && (params.task || params.includeUnclassified)
    ? and(sql`jsonb_array_length(${memories.domains}) = 0`, or(...domains.map(name => {
        const { postgres } = literal(name, true);
        return or(sql`${memories.title} ~* ${postgres}`, sql`${memories.content} ~* ${postgres}`,
          sql`${memories.tags}::text ~* ${postgres}`, sql`${memories.aliases}::text ~* ${postgres}`);
      })))
    : undefined;
  const localAudience = and(primary, or(domain, unclassified));
  // Other projects are team-readable but never establish a fact about this
  // project. Only a directly matched concept with live evidence may be suggested.
  const relatedProject = params.task && params.projectId && !params.groupSessionId &&
    (!params.scope || params.scope === 'all') && params.privateAllowed
    ? and(
        eq(memories.teamId, params.teamId),
        domain,
        eq(memories.scope, 'project'),
        ne(memories.projectId, params.projectId),
        isNull(memories.audienceSessionId),
        eq(memories.status, 'active'),
        sql`EXISTS (SELECT 1 FROM memory_evidence e
          WHERE e.memory_id = ${memories.id} AND e.verified
            AND e.withdrawn_at IS NULL AND e.retired_at IS NULL)`,
      )
    : undefined;
  const conditions = [
    memoryCollectionFilter(params),
    params.status
      ? eq(memories.status, params.status)
      : or(
          inArray(memories.status, statuses),
          and(eq(memories.status, 'superseded'), gt(memories.validUntil, asOf)),
        ),
    params.status && params.status !== 'active' && !params.asOf
      ? undefined
      : params.includeStale && !params.asOf
        ? or(lte(memories.validFrom, asOf), isNull(memories.validFrom))
        : memoryEffectiveAt(asOf, !!params.asOf),
    params.revision ? sql`NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${memories.conditions}) c
      WHERE c->>'key' = ${GIT_CONDITION} AND c->>'value' <> ${params.revision})` : undefined,
    params.task ? ne(memories.sourceType, 'requirement_handoff') : undefined,
    params.category ? eq(memories.category, params.category) : undefined,
    params.sourceType ? eq(memories.sourceType, params.sourceType) : undefined,
  ];

  const baseConditions = [localAudience, ...conditions];

  // Expand only the matched tag/domain's stable concept ID. A memory may refer
  // to several concepts and the same label may also exist in unrelated domains.
  const mappings = await ctx.db.select({ concepts: memories.conceptIds }).from(memories)
    .where(and(or(localAudience, relatedProject), ...conditions,
      inArray(memories.status, ['active', 'superseded']), sql`EXISTS (
      SELECT 1 FROM jsonb_each_text(${memories.conceptIds}) AS label
      WHERE strpos(${fullQueryLower}, lower(substr(label.key, strpos(label.key, ':') + 1))) > 0
    )`));
  const matchedConcepts = new Map<string, string>();
  for (const { concepts } of mappings) {
    for (const [key, id] of Object.entries(concepts)) {
      const label = key.slice(key.indexOf(':') + 1).toLowerCase();
      if (label && fullQueryLower.search(literal(label).pattern) >= 0) matchedConcepts.set(id, label);
    }
  }
  const conceptMatch = matchedConcepts.size ? sql`EXISTS (
    SELECT 1 FROM jsonb_each_text(${memories.conceptIds}) AS item
    WHERE item.value IN (SELECT jsonb_array_elements_text(${JSON.stringify([...matchedConcepts.keys()])}::jsonb))
  )` : undefined;
  const queryVec = await embedText(trimmedQuery);
  const termConditions = terms.map(({ postgres }) => or(
    sql`${memories.title} ~* ${postgres}`,
    sql`${memories.content} ~* ${postgres}`,
    sql`${memories.tags}::text ~* ${postgres}`,
    sql`${memories.domains}::text ~* ${postgres}`,
    sql`${memories.aliases}::text ~* ${postgres}`,
    sql`${memories.conditions}::text ~* ${postgres}`,
    sql`${memories.relatedPaths}::text ~* ${postgres}`,
  ));
  const cjkBigramConditions = cjkBigrams.map((bg) => or(
    sql`strpos(${memories.title}, ${bg}) > 0`,
    sql`strpos(${memories.content}, ${bg}) > 0`,
    sql`strpos(${memories.tags}::text, ${bg}) > 0`,
    sql`strpos(${memories.domains}::text, ${bg}) > 0`,
    sql`strpos(${memories.aliases}::text, ${bg}) > 0`,
  ));
  // Lexical retrieval always covers the entire visible collection, including
  // old decisions on deployments without the optional pgvector extension.
  const [lexicalRows, vectorRows, references] = await Promise.all([
    ctx.db.select().from(memories)
      .where(and(...baseConditions, or(conceptMatch, ...termConditions, ...cjkBigramConditions)))
      .orderBy(...(conceptMatch ? [desc(conceptMatch)] : []), desc(memories.updatedAt), memories.id)
      .limit(Math.max(params.limit * 6, 60)),
    ctx.capabilities.pgvectorAvailable
      ? ctx.db.select().from(memories)
          .where(and(...baseConditions, sql`embedding IS NOT NULL`))
          .orderBy(sql`embedding <=> ${formatPgVector(queryVec)}::vector`)
          .limit(Math.max(params.limit * 8, 80))
      : ctx.db.select().from(memories)
          .where(and(...baseConditions))
          .orderBy(desc(memories.updatedAt), memories.id)
          .limit(500),
    relatedProject && (conceptMatch || params.domain)
      ? ctx.db.select().from(memories)
          .where(and(relatedProject, ...conditions, params.domain ? undefined : conceptMatch))
          .orderBy(desc(memories.updatedAt), memories.id)
          .limit(20)
      : [],
  ]);
  const minPureVectorScore =
    getEmbeddingProvider().name === 'local-onnx-384d'
      ? MEMORY_SEARCH_THRESHOLDS.minPureVectorOnnx
      : MEMORY_SEARCH_THRESHOLDS.minPureVectorDeterministic;
  const hasQueryVector = queryVec.some((v) => v !== 0);
  const referenceIds = new Set(references.map(({ id }) => id));
  const candidates = new Map([...lexicalRows, ...vectorRows, ...references].map((row) => [row.id, row]));
  const hits: MemorySearchHit[] = [];
  const classifiedMatches = new Set<string>();
  const isShortIdQuery = shortIdentifier(trimmedQuery);
  for (const row of candidates.values()) {
    const { exactLabel, lexicalScore, matchedTerms } = scoreLexicalRow(
      row,
      fullQuery,
      terms,
      cjkBigrams,
      matchedConcepts,
    );
    // Hash embeddings for short identifiers have no subword features. A
    // vector collision is not evidence that the identifier occurs in the row.
    if (!lexicalScore && (isShortIdQuery || (domain && !row.domains.length))) continue;

    const rowVec =
      Array.isArray(row.embeddingJson) &&
      row.embeddingJson.length === EMBEDDING_DIMENSIONS
        ? row.embeddingJson
        : await embedMemoryDocument({
            title: row.title,
            content: row.content,
            tags: row.tags ?? [],
            relatedPaths: row.relatedPaths ?? [],
          });

    const vectorScore = Math.max(0, cosineSimilarity(queryVec, rowVec));

    // 1. Pure-vector fallback requires a strong similarity floor to reject hash/CJK-unigram collisions.
    if (lexicalScore === 0 && vectorScore < minPureVectorScore) {
      continue;
    }

    // 2. Evaluate base relevance before stale/expired/decay/reference penalties so legitimate
    //    includeStale or referenceOnly matches are not unfairly dropped, while weak incidental
    //    lexical hits with near-zero relevance are filtered out. Exact label matches remain allowed.
    //    For short identifier queries (e.g. "DB", "API", "SQL", "JWT"), a word-boundary lexical hit
    //    is already high-precision evidence even when a 1-token hash vector has low cosine on long rows.
    const baseRelevance = !hasQueryVector
      ? lexicalScore
      : isShortIdQuery
        ? Math.max(lexicalScore, 0.35 * vectorScore + 0.65 * lexicalScore)
        : 0.65 * vectorScore + 0.35 * lexicalScore;
    if (!exactLabel && baseRelevance < MEMORY_SEARCH_THRESHOLDS.minBaseRelevance) {
      continue;
    }

    const canonicalScope = normalizeMemoryScope(row.scope, 'company');
    const referenceOnly = referenceIds.has(row.id);
    if (!referenceOnly && (exactLabel || (domain && row.domains.length))) classifiedMatches.add(row.id);
    const scopeWeight = referenceOnly ? 0.5 : MEMORY_SCOPE_WEIGHTS[canonicalScope];
    const clampedConf = Math.max(0, Math.min(1, Number(row.confidence ?? 0.5)));
    const confidenceFactor = 0.75 + 0.25 * clampedConf;
    const corroborationBoost =
      1 + Math.min(0.15, Math.max(0, (row.corroborationCount ?? 1) - 1) * 0.05);
    const stalePenalty = row.status === 'stale' ? 0.5 : 1.0;
    const expiredPenalty =
      row.validUntil && row.validUntil.getTime() <= asOf.getTime() ? 0.5 : 1.0;
    const lastTouchedMs = (row.lastVerifiedAt ?? row.updatedAt).getTime();
    const ageDays = Math.max(0, (asOf.getTime() - lastTouchedMs) / 86_400_000);
    const decayPenalty = !row.locked && ageDays > 90 ? 0.8 : 1.0;

    const finalScore =
      baseRelevance *
      scopeWeight *
      confidenceFactor *
      corroborationBoost *
      stalePenalty *
      expiredPenalty *
      decayPenalty;

    if (finalScore <= 0) continue;

    hits.push({
      memory: referenceOnly ? { ...serializeMemory(row), referenceOnly: true } : serializeMemory(row),
      score: Number(finalScore.toFixed(4)),
      vectorScore: Number(vectorScore.toFixed(4)),
      lexicalScore: Number(lexicalScore.toFixed(4)),
      scopeWeight,
      snippet: buildSnippet(row.content, terms, cjkBigrams),
      matchedTerms,
    });
  }

  hits.sort((a, b) => {
    const priority = Number(classifiedMatches.has(b.memory.id)) - Number(classifiedMatches.has(a.memory.id));
    if (priority) return priority;
    if (b.score !== a.score) return b.score - a.score;
    return b.memory.updatedAt.localeCompare(a.memory.updatedAt);
  });

  const suggestion = hits.find((hit) => referenceIds.has(hit.memory.id));
  const selected = hits.filter((hit) => !referenceIds.has(hit.memory.id) || hit === suggestion)
    .slice(0, params.limit);
  if (params.includeMetadata !== false) {
    await attachEvidence(ctx, selected);
    // Exceptions can use entirely different vocabulary. Surface their conditions with
    // the parent even if they did not make the ranked list. Never expand its audience.
    const parents = new Map(selected.filter(hit => !hit.memory.referenceOnly).map(hit => [hit.memory.id, hit.memory]));
    if (params.task && parents.size) {
      const exceptions = ctx.db.select({
        parent: memories.parentMemoryId, id: memories.id, version: memories.version,
        status: memories.status, conditions: memories.conditions,
        rank: sql<number>`row_number() over (partition by ${memories.parentMemoryId}
          order by ${memories.updatedAt} desc, ${memories.id})`.as('exception_rank'),
      }).from(memories).where(and(
        primary, memoryCollectionFilter(params), inArray(memories.parentMemoryId, [...parents.keys()]),
        memoryEffectiveAt(asOf, !!params.asOf),
        or(inArray(memories.status, ['active', 'conflicted']),
          and(eq(memories.status, 'superseded'), gt(memories.validUntil, asOf))),
        ne(memories.sourceType, 'requirement_handoff'),
      )).as('exceptions');
      for (const { parent, rank, ...exception } of await ctx.db.select().from(exceptions)
        .where(lte(exceptions.rank, 4)).orderBy(exceptions.rank)) {
        const hit = parent && parents.get(parent);
        if (!hit) continue;
        if (rank > 3) hit.moreExceptions = true;
        else (hit.exceptions ??= []).push(exception);
      }
    }
  }
  return {
    query: params.query,
    hits: selected,
    total: hits.length,
    searchMode: 'hybrid',
  };
}
