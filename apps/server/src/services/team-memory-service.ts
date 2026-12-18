import { and, asc, desc, eq, gt, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import {
  KNOWLEDGE_SEARCH_MAX_LIMIT,
  MEMORY_GET_BATCH_MAX,
  MEMORY_SUMMARIES_MAX_LIMIT,
  hasMinimumRole,
  normalizeMemorySummary,
  sanitizeKnowledgeText,
  type Locale,
  type MemoryCategory,
  type MemoryConflictNote,
  type MemorySearchHit,
  type MemorySourceType,
  type SecretFinding,
} from '@tboat/protocol';
import {
  departmentMembers,
  departments,
  memories,
  memoryEvidence,
  memoryRevisions,
  teamMembers,
  users,
} from '../db/schema.js';
import { AppError, getTeamSettings, writeAuditLog, type McpAuthContext } from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';
import { newId, sha256 } from '../lib/crypto.js';
import { buildCompactLineDiff } from '../lib/text-diff.js';
import { embedMemoryDocument } from './embedding.js';
import { loadVocabulary, memoryEffectiveAt, normalizeKnowledge } from './knowledge.js';
import {
  classify,
  insertMemoryWithShortId,
  memoryAudienceFilter,
  normalizeRepoPath,
  normalizeUniqueStrings,
  recordMemoryRevision,
  syncMemoryPgVector,
  updateFact,
} from './memory-governance.js';
import { searchMemoriesHybrid, visibleMemoryFilter } from './memory-search.js';
import {
  listTeamGitProjects,
  loadProjectNameMap,
  resolveTeamGitProjectBySelector,
  type ProjectOption,
} from './project-resolver.js';

export interface TeamKnowledgeActorContext {
  ctx: ServerContext;
  auth: McpAuthContext;
  role: typeof teamMembers.$inferSelect.role;
  locale: Locale;
  inGroup: boolean;
  groupSessionId: string | null;
  sessionContext: {
    id: string | null;
    requirementId: string | null;
    mode: 'direct' | 'group';
    projectId: string | null;
    workspaceProjectIds?: string[];
    departmentId: string | null;
    privateKnowledgeAllowed: boolean;
  } | null;
  workDepartment: string | null;
  selectedDomain: string | null;
}

export interface ServiceToolOutcome {
  isError: boolean;
  data: Record<string, unknown>;
}

export interface DepartmentOption {
  id: string;
  name: string;
}

export interface TeamMemoryInput {
  action: string;
  query?: string;
  queries?: string[];
  id?: string;
  ids?: string[];
  scope?: string;
  projectId?: string;
  departmentId?: string;
  title?: string;
  summary?: string;
  content?: string;
  oldText?: string;
  newText?: string;
  expectedVersion?: number;
  claim?: string;
  reason?: string;
  category?: MemoryCategory;
  factKind?: 'rule' | 'implementation' | 'observation' | 'experience';
  domains?: string[];
  tags?: string[];
  matchMode?: 'any' | 'all';
  conditions?: Array<{ key: string; value: string }>;
  relatedPaths?: string[];
  validUntil?: string | null;
  includeStale?: boolean;
  limit?: number;
  source?: 'autonomous' | 'pre_compact' | 'explicit';
}

const PRIVATE_LOCAL_ONLY_MSG =
  'Personal/private memories are stored locally on your device (scope="personal") and are never uploaded to the enterprise server.';

function ok(data: Record<string, unknown>): ServiceToolOutcome {
  return { isError: false, data };
}

function fail(
  error: string,
  message: string,
  extra: Record<string, unknown> = {},
): ServiceToolOutcome {
  return { isError: true, data: { error, message, ...extra } };
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function mapSourceType(source?: 'autonomous' | 'pre_compact' | 'explicit'): MemorySourceType {
  if (source === 'pre_compact') return 'compact_hook';
  if (source === 'explicit') return 'manual';
  return 'mcp_hot';
}

export async function listActorDepartments(
  ctx: ServerContext,
  teamId: string,
  userId: string,
): Promise<DepartmentOption[]> {
  return ctx.db
    .select({ id: departments.id, name: departments.name })
    .from(departmentMembers)
    .innerJoin(departments, eq(departments.id, departmentMembers.departmentId))
    .where(
      and(
        eq(departmentMembers.teamId, teamId),
        eq(departmentMembers.userId, userId),
        eq(departments.teamId, teamId),
      ),
    )
    .orderBy(asc(departments.name));
}

export async function countTeamDepartments(
  ctx: ServerContext,
  teamId: string,
): Promise<number> {
  const [row] = await ctx.db
    .select({ count: sql<number>`count(*)::int` })
    .from(departments)
    .where(eq(departments.teamId, teamId));
  return row?.count ?? 0;
}

interface SanitizedAccumulator {
  findings: SecretFinding[];
  count: number;
  types: Set<string>;
}

function createAccumulator(): SanitizedAccumulator {
  return { findings: [], count: 0, types: new Set() };
}

function sanitizeField(
  value: string,
  allowedEmailDomains: string[],
  acc: SanitizedAccumulator,
): string {
  const res = sanitizeKnowledgeText(value, { allowedEmailDomains });
  if (res.blocked) {
    acc.findings.push(...res.secretFindings);
    return value;
  }
  acc.count += res.generalizedCount;
  for (const t of res.generalizedTypes) acc.types.add(t);
  return res.text;
}

function sanitizeStringArray(
  values: string[] | undefined,
  allowedEmailDomains: string[],
  acc: SanitizedAccumulator,
): string[] {
  if (!values?.length) return [];
  return values
    .map((v) => sanitizeField(v, allowedEmailDomains, acc).trim())
    .filter(Boolean);
}

function parseValidUntil(raw: string | null | undefined): Date | null | undefined | 'invalid' {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return 'invalid';
  return parsed;
}

async function listPrioritizedTeamGitProjects(
  ctx: ServerContext,
  teamId: string,
  preferredIds?: string[],
): Promise<ProjectOption[]> {
  const all = await listTeamGitProjects(ctx, teamId, 24);
  if (!preferredIds?.length) return all;
  const order = new Map(preferredIds.map((id, idx) => [id, idx]));
  return [...all].sort((a, b) => {
    const ai = order.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const bi = order.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    return ai !== bi ? ai - bi : a.name.localeCompare(b.name);
  });
}

async function resolveMemoryWriteScope(
  actor: TeamKnowledgeActorContext,
  input: TeamMemoryInput,
): Promise<
  | {
      ok: true;
      scope: 'project' | 'department' | 'company';
      projectId: string | null;
      projectName: string | null;
      departmentId: string | null;
    }
  | { ok: false; outcome: ServiceToolOutcome }
> {
  const { ctx, auth, inGroup, sessionContext, workDepartment } = actor;
  const rawScope = input.scope?.trim().toLowerCase();

  if (rawScope === 'private' || rawScope === 'personal') {
    return { ok: false, outcome: fail('private_local_only', PRIVATE_LOCAL_ONLY_MSG) };
  }
  if (rawScope && !['project', 'department', 'company'].includes(rawScope)) {
    return {
      ok: false,
      outcome: fail(
        'invalid_scope',
        `Unsupported scope "${input.scope}". Use "project", "department", or "company".`,
      ),
    };
  }

  const verifiedProjectId = sessionContext?.projectId ?? null;
  const workspaceProjectIds = sessionContext?.workspaceProjectIds ?? [];
  const requestedProjectSelector = input.projectId?.trim() || null;

  const resolveProjectTarget = async (
    selector: string | null,
  ): Promise<
    | { ok: true; project: ProjectOption }
    | { ok: false; outcome: ServiceToolOutcome }
  > => {
    if (inGroup) {
      if (!verifiedProjectId) {
        return {
          ok: false,
          outcome: fail(
            'project_binding_required',
            'Project scope requires an active registered Git repository workspace. Use scope="department" or scope="company" with domains/tags instead.',
          ),
        };
      }
      const boundProject = await resolveTeamGitProjectBySelector(ctx, auth.teamId, verifiedProjectId);
      if (!boundProject) {
        return {
          ok: false,
          outcome: fail(
            'project_binding_required',
            'Project scope requires an active registered Git repository workspace. Use scope="department" or scope="company" with domains/tags instead.',
          ),
        };
      }
      if (selector) {
        const matched = await resolveTeamGitProjectBySelector(ctx, auth.teamId, selector);
        if (!matched || matched.id !== boundProject.id) {
          return {
            ok: false,
            outcome: fail(
              'project_forbidden',
              'Group session can only write project memories to its bound Git repository.',
            ),
          };
        }
      }
      return { ok: true, project: boundProject };
    }

    // Direct session: allow explicit active Git project selector in current team, or default to bound Git repo.
    if (selector) {
      const matched = await resolveTeamGitProjectBySelector(ctx, auth.teamId, selector);
      if (!matched) {
        const availableProjects = await listPrioritizedTeamGitProjects(
          ctx,
          auth.teamId,
          workspaceProjectIds,
        );
        return {
          ok: false,
          outcome: fail(
            'project_forbidden',
            'Project must be an active registered Git repository in your current team.',
            { availableProjects },
          ),
        };
      }
      return { ok: true, project: matched };
    }

    const defaultProjectId =
      verifiedProjectId ?? (workspaceProjectIds.length === 1 ? workspaceProjectIds[0]! : null);
    if (defaultProjectId) {
      const matched = await resolveTeamGitProjectBySelector(ctx, auth.teamId, defaultProjectId);
      if (matched) {
        return { ok: true, project: matched };
      }
    }

    const availableProjects = await listPrioritizedTeamGitProjects(
      ctx,
      auth.teamId,
      workspaceProjectIds,
    );
    if (availableProjects.length > 0) {
      const msg =
        workspaceProjectIds.length > 1
          ? 'Multiple Git repositories are attached to this workspace. Specify projectId from availableProjects.'
          : 'No single Git repository is bound to this workspace. Specify projectId from availableProjects, or use scope="department" or scope="company".';
      return {
        ok: false,
        outcome: fail('project_required', msg, { availableProjects }),
      };
    }

    return {
      ok: false,
      outcome: fail(
        'project_binding_required',
        'Project scope requires an active registered Git repository workspace. Use scope="department" or scope="company" with domains/tags instead.',
      ),
    };
  };

  if (requestedProjectSelector && (rawScope === 'department' || rawScope === 'company')) {
    return {
      ok: false,
      outcome: fail(
        'invalid_scope',
        `projectId cannot be combined with scope="${rawScope}". Use scope="project" or omit projectId.`,
      ),
    };
  }

  const userDepts = await listActorDepartments(ctx, auth.teamId, auth.userId);
  const teamDeptCount = userDepts.length > 0 ? userDepts.length : await countTeamDepartments(ctx, auth.teamId);

  // Explicit scope='project': Git-repo bound (auto-binds active repo or accepts explicit active Git projectId)
  if (rawScope === 'project') {
    const resolvedProj = await resolveProjectTarget(requestedProjectSelector);
    if (!resolvedProj.ok) return resolvedProj;
    return {
      ok: true,
      scope: 'project',
      projectId: resolvedProj.project.id,
      projectName: resolvedProj.project.name,
      departmentId: null,
    };
  }

  // Explicit scope='company': open to all team members (unlocked collaborative policy)
  if (rawScope === 'company') {
    return { ok: true, scope: 'company', projectId: null, projectName: null, departmentId: null };
  }

  // Explicit scope='department'
  if (rawScope === 'department') {
    if (inGroup) {
      const groupDept = sessionContext?.departmentId ?? null;
      if (!groupDept) {
        return {
          ok: false,
          outcome: fail(
            'department_required',
            'This group session is not bound to a department. Use scope="company" instead.',
          ),
        };
      }
      if (!userDepts.some((d) => d.id === groupDept)) {
        return {
          ok: false,
          outcome: fail(
            'department_forbidden',
            'You are not a member of the department bound to this group session.',
            { availableDepartments: userDepts },
          ),
        };
      }
      if (input.departmentId && input.departmentId !== groupDept) {
        return {
          ok: false,
          outcome: fail(
            'department_forbidden',
            'Group bot can only write to the requirement/group bound department.',
          ),
        };
      }
      return { ok: true, scope: 'department', projectId: null, projectName: null, departmentId: groupDept };
    }

    if (teamDeptCount === 0) {
      // 0-department small teams default seamlessly to company scope so members never deadlock.
      return { ok: true, scope: 'company', projectId: null, projectName: null, departmentId: null };
    }

    if (input.departmentId) {
      const matched = userDepts.find((d) => d.id === input.departmentId);
      if (!matched) {
        return {
          ok: false,
          outcome: fail(
            'department_forbidden',
            'You can only write department memories to a department you belong to.',
            { availableDepartments: userDepts },
          ),
        };
      }
      return { ok: true, scope: 'department', projectId: null, projectName: null, departmentId: matched.id };
    }

    if (workDepartment && userDepts.some((d) => d.id === workDepartment)) {
      return { ok: true, scope: 'department', projectId: null, projectName: null, departmentId: workDepartment };
    }
    if (userDepts.length === 1) {
      return { ok: true, scope: 'department', projectId: null, projectName: null, departmentId: userDepts[0]!.id };
    }
    if (userDepts.length > 1) {
      return {
        ok: false,
        outcome: fail(
          'department_required',
          'You belong to multiple departments. Specify departmentId from availableDepartments.',
          { availableDepartments: userDepts },
        ),
      };
    }
    return { ok: true, scope: 'company', projectId: null, projectName: null, departmentId: null };
  }

  // Implicit scope resolution (when scope is omitted):
  // 1. Explicit projectId passed -> project
  if (requestedProjectSelector) {
    const resolvedProj = await resolveProjectTarget(requestedProjectSelector);
    if (!resolvedProj.ok) return resolvedProj;
    return {
      ok: true,
      scope: 'project',
      projectId: resolvedProj.project.id,
      projectName: resolvedProj.project.name,
      departmentId: null,
    };
  }
  // 2. Active verified Git repo -> project
  if (verifiedProjectId) {
    const bound = await resolveTeamGitProjectBySelector(ctx, auth.teamId, verifiedProjectId);
    if (bound) {
      return {
        ok: true,
        scope: 'project',
        projectId: bound.id,
        projectName: bound.name,
        departmentId: null,
      };
    }
  }
  // 3. Group without project -> requirement's department if caller belongs to it, else company
  if (inGroup) {
    if (sessionContext?.departmentId && userDepts.some((d) => d.id === sessionContext.departmentId)) {
      return {
        ok: true,
        scope: 'department',
        projectId: null,
        projectName: null,
        departmentId: sessionContext.departmentId,
      };
    }
    return { ok: true, scope: 'company', projectId: null, projectName: null, departmentId: null };
  }
  // 4. Explicit departmentId passed -> department
  if (input.departmentId) {
    const matched = userDepts.find((d) => d.id === input.departmentId);
    if (!matched) {
      return {
        ok: false,
        outcome: fail(
          'department_forbidden',
          'You can only write department memories to a department you belong to.',
          { availableDepartments: userDepts },
        ),
      };
    }
    return { ok: true, scope: 'department', projectId: null, projectName: null, departmentId: matched.id };
  }
  // 5. 0-dept teams / users with 0 depts -> company
  if (teamDeptCount === 0 || userDepts.length === 0) {
    return { ok: true, scope: 'company', projectId: null, projectName: null, departmentId: null };
  }
  // 6. 1-dept user (or bound workDepartment) -> auto-bind department
  if (workDepartment && userDepts.some((d) => d.id === workDepartment)) {
    return { ok: true, scope: 'department', projectId: null, projectName: null, departmentId: workDepartment };
  }
  if (userDepts.length === 1) {
    return { ok: true, scope: 'department', projectId: null, projectName: null, departmentId: userDepts[0]!.id };
  }
  // 7. Multi-dept user with no project and no explicit scope/department -> ask disambiguation
  return {
    ok: false,
    outcome: fail(
      'department_required',
      'Multiple departments available. Specify scope="department" with departmentId, or scope="company".',
      { availableDepartments: userDepts },
    ),
  };
}

function projectSlimMemoryHit(
  memory: MemorySearchHit['memory'],
  projectNameById?: Map<string, string>,
): Record<string, unknown> {
  const item: Record<string, unknown> = {
    id: memory.id,
    version: memory.version,
    scope: memory.scope,
    title: memory.title,
    content: memory.content,
  };
  if (memory.projectId) {
    item.projectId = memory.projectId;
    const projectName = projectNameById?.get(memory.projectId);
    if (projectName) {
      item.projectName = projectName;
    }
  }
  if (memory.status !== 'active') {
    item.status = memory.status;
  }
  if (memory.conflictNote != null) {
    item.conflictNote = memory.conflictNote;
  }
  if (Array.isArray(memory.conditions) && memory.conditions.length > 0) {
    item.conditions = memory.conditions;
  }
  if (memory.validUntil != null) {
    item.validUntil = memory.validUntil;
  }
  if (memory.locked) {
    item.locked = true;
  }
  return item;
}

async function handleSearch(
  actor: TeamKnowledgeActorContext,
  input: TeamMemoryInput,
): Promise<ServiceToolOutcome> {
  const { ctx, auth, inGroup, groupSessionId, sessionContext, workDepartment, selectedDomain } = actor;
  const rawScope = input.scope?.trim().toLowerCase();
  if (rawScope === 'private' || rawScope === 'personal') {
    return fail('private_local_only', PRIVATE_LOCAL_ONLY_MSG);
  }
  const scopeFilter =
    rawScope === 'project' || rawScope === 'department' || rawScope === 'company' || rawScope === 'all'
      ? rawScope
      : 'all';

  const queryList = [
    ...(input.queries ?? []),
    ...(input.query ? [input.query] : []),
  ]
    .map((q) => q.trim())
    .filter(Boolean);
  const uniqueQueries = Array.from(new Set(queryList)).slice(0, 5);
  if (uniqueQueries.length === 0) {
    return fail('missing_query', 'Provide query or queries[] for action="search".');
  }

  const limit = Math.min(Math.max(input.limit ?? 8, 1), KNOWLEDGE_SEARCH_MAX_LIMIT);
  const requestedProjectSelector = input.projectId?.trim() || null;
  let effectiveProjectId: string | null = sessionContext?.projectId ?? null;
  if (requestedProjectSelector) {
    if (inGroup) {
      const boundProject = sessionContext?.projectId
        ? await resolveTeamGitProjectBySelector(ctx, auth.teamId, sessionContext.projectId)
        : null;
      const requested = await resolveTeamGitProjectBySelector(ctx, auth.teamId, requestedProjectSelector);
      if (!boundProject || !requested || requested.id !== boundProject.id) {
        return fail(
          'project_forbidden',
          'Group session can only search project memories for its bound Git repository.',
        );
      }
      effectiveProjectId = boundProject.id;
    } else {
      const matched = await resolveTeamGitProjectBySelector(ctx, auth.teamId, requestedProjectSelector);
      if (!matched) {
        const availableProjects = await listPrioritizedTeamGitProjects(
          ctx,
          auth.teamId,
          sessionContext?.workspaceProjectIds,
        );
        return fail(
          'project_not_found',
          `Project "${requestedProjectSelector}" was not found among active Git projects in your team.`,
          { availableProjects },
        );
      }
      effectiveProjectId = matched.id;
    }
  }
  const effectiveDepartmentId = inGroup
    ? sessionContext?.departmentId ?? null
    : input.departmentId ?? (scopeFilter === 'department' ? workDepartment : null);

  const merged = new Map<string, MemorySearchHit>();

  for (const q of uniqueQueries) {
    const res = await searchMemoriesHybrid(ctx, {
      teamId: auth.teamId,
      userId: auth.userId,
      privateAllowed: false,
      groupSessionId,
      scope: scopeFilter,
      projectId: effectiveProjectId,
      departmentId: effectiveDepartmentId,
      domain: input.domains?.[0] ?? selectedDomain ?? undefined,
      includeUnclassified: true,
      category: input.category,
      includeStale: Boolean(input.includeStale),
      includeMetadata: false,
      query: q,
      limit,
      task: true,
      allProjects: !inGroup && !effectiveProjectId,
    });

    for (const hit of res.hits) {
      if (hit.memory.scope === 'private') continue;
      const existing = merged.get(hit.memory.id);
      if (!existing || hit.score > existing.score) {
        merged.set(hit.memory.id, hit);
      }
    }
  }

  const ranked = Array.from(merged.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  const projectNameById = await loadProjectNameMap(
    ctx,
    auth.teamId,
    ranked.map((hit) => hit.memory.projectId).filter((id): id is string => Boolean(id)),
  );

  return ok({
    ok: true,
    total: ranked.length,
    hits: ranked.map((hit) => projectSlimMemoryHit(hit.memory, projectNameById)),
  });
}

async function handleListSummaries(
  actor: TeamKnowledgeActorContext,
  input: TeamMemoryInput,
): Promise<ServiceToolOutcome> {
  const { ctx, auth, inGroup, groupSessionId, sessionContext } = actor;
  const rawScope = input.scope?.trim().toLowerCase();
  if (rawScope === 'private' || rawScope === 'personal') {
    return fail('private_local_only', PRIVATE_LOCAL_ONLY_MSG);
  }
  if (rawScope !== 'project' && rawScope !== 'department' && rawScope !== 'company') {
    return fail(
      'invalid_scope',
      'scope is required for list_memory_summaries and must be "project", "department", or "company".',
    );
  }

  const dedupedTags: string[] = [];
  const seenTagKeys = new Set<string>();
  for (const raw of input.tags ?? []) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seenTagKeys.has(key)) continue;
    seenTagKeys.add(key);
    dedupedTags.push(cleaned);
  }

  if (dedupedTags.length === 0) {
    return fail(
      'tags_required',
      'At least 1 tag is required. Pick relevant tags from the Turn-1 Knowledge Network (full-scope listing without tags is disabled).',
    );
  }

  let effectiveProjectId: string | null = null;
  let effectiveDepartmentId: string | null = null;

  if (rawScope === 'project') {
    const requestedProjectSelector = input.projectId?.trim() || null;
    if (requestedProjectSelector) {
      if (inGroup) {
        const boundProject = sessionContext?.projectId
          ? await resolveTeamGitProjectBySelector(ctx, auth.teamId, sessionContext.projectId)
          : null;
        const requested = await resolveTeamGitProjectBySelector(ctx, auth.teamId, requestedProjectSelector);
        if (!boundProject || !requested || requested.id !== boundProject.id) {
          return fail(
            'project_forbidden',
            'Group session can only browse project memories for its bound Git repository.',
          );
        }
        effectiveProjectId = boundProject.id;
      } else {
        const matched = await resolveTeamGitProjectBySelector(ctx, auth.teamId, requestedProjectSelector);
        if (!matched) {
          const availableProjects = await listPrioritizedTeamGitProjects(
            ctx,
            auth.teamId,
            sessionContext?.workspaceProjectIds,
          );
          return fail(
            'project_not_found',
            `Project "${requestedProjectSelector}" was not found among active Git projects in your team.`,
            { availableProjects },
          );
        }
        effectiveProjectId = matched.id;
      }
    } else {
      effectiveProjectId = sessionContext?.projectId ?? null;
    }
  } else if (rawScope === 'department') {
    const requestedDeptId = input.departmentId?.trim() || null;
    if (inGroup) {
      const boundDept = sessionContext?.departmentId ?? null;
      if (requestedDeptId && requestedDeptId !== boundDept) {
        return fail(
          'department_forbidden',
          'Group session can only browse memories for its bound department.',
        );
      }
      effectiveDepartmentId = boundDept;
    } else if (requestedDeptId) {
      const userDepts = await listActorDepartments(ctx, auth.teamId, auth.userId);
      if (!userDepts.some((d) => d.id === requestedDeptId)) {
        return fail(
          'department_forbidden',
          'You do not belong to the requested department.',
          { availableDepartments: userDepts },
        );
      }
      effectiveDepartmentId = requestedDeptId;
    }
  }

  const limit = Math.min(
    Math.max(Math.floor(input.limit ?? MEMORY_SUMMARIES_MAX_LIMIT), 1),
    MEMORY_SUMMARIES_MAX_LIMIT,
  );
  const matchMode: 'any' | 'all' = input.matchMode === 'all' ? 'all' : 'any';

  const groupMatches = [];
  if (dedupedTags.length > 0) {
    const vocab = await loadVocabulary(ctx.db, auth.teamId);
    for (const tag of dedupedTags) {
      const variants = Array.from(
        new Set(
          [...vocab.variants('tag', tag), ...vocab.variants('domain', tag)]
            .map((v) => v.trim().toLowerCase())
            .filter(Boolean),
        ),
      );
      if (variants.length === 0) continue;
      const variantSql = sql.join(variants.map((v) => sql`${v}`), sql`, `);
      groupMatches.push(
        sql`(
          exists (select 1 from jsonb_array_elements_text(${memories.tags}) as t(val) where lower(t.val) in (${variantSql}))
          or exists (select 1 from jsonb_array_elements_text(${memories.domains}) as d(val) where lower(d.val) in (${variantSql}))
        )`,
      );
    }
  }

  const tagFilter =
    groupMatches.length === 0
      ? undefined
      : matchMode === 'all'
        ? and(...groupMatches)
        : or(...groupMatches);
  const matchedCountSql =
    groupMatches.length === 0
      ? null
      : sql<number>`(${sql.join(
          groupMatches.map((cond) => sql`case when ${cond} then 1 else 0 end`),
          sql` + `,
        )})`;

  const now = new Date();
  const statuses: Array<'active' | 'conflicted' | 'stale'> = input.includeStale
    ? ['active', 'conflicted', 'stale']
    : ['active', 'conflicted'];
  const visible = await visibleMemoryFilter(ctx, {
    teamId: auth.teamId,
    userId: auth.userId,
    privateAllowed: false,
    groupSessionId,
    scope: rawScope,
    projectId: effectiveProjectId,
    departmentId: effectiveDepartmentId,
    task: true,
    allProjects: !inGroup && rawScope === 'project' && !effectiveProjectId,
  });

  const rows = await ctx.db
    .select({
      id: memories.id,
      projectId: memories.projectId,
      title: memories.title,
      summary: memories.summary,
      tags: memories.tags,
      domains: memories.domains,
      status: memories.status,
      totalCount: sql<number>`count(*) over()::int`,
    })
    .from(memories)
    .where(
      and(
        visible,
        ne(memories.scope, 'private'),
        ne(memories.sourceType, 'requirement_handoff'),
        or(
          inArray(memories.status, statuses),
          and(eq(memories.status, 'superseded'), gt(memories.validUntil, now)),
        ),
        input.includeStale
          ? or(lte(memories.validFrom, now), isNull(memories.validFrom))
          : memoryEffectiveAt(now),
        tagFilter,
      ),
    )
    .orderBy(
      ...(matchedCountSql ? [desc(matchedCountSql)] : []),
      desc(memories.updatedAt),
      asc(memories.id),
    )
    .limit(limit);

  const projectIdsToLoad = [
    ...rows.map((r) => r.projectId).filter((id): id is string => Boolean(id)),
    ...(rawScope === 'project' && effectiveProjectId ? [effectiveProjectId] : []),
  ];
  const projectNameById = await loadProjectNameMap(ctx, auth.teamId, projectIdsToLoad);

  const distinctProjectIds =
    rawScope === 'project'
      ? new Set(rows.map((r) => r.projectId ?? ''))
      : new Set<string>();
  const singleProjectId =
    rawScope === 'project'
      ? rows.length > 0
        ? distinctProjectIds.size === 1
          ? rows[0]?.projectId ?? null
          : null
        : effectiveProjectId
      : null;
  const hoistedProjectName = singleProjectId
    ? projectNameById.get(singleProjectId)
    : undefined;
  const includePerItemProjectName =
    rawScope === 'project' && distinctProjectIds.size > 1;

  const total = rows[0]?.totalCount ?? 0;
  const items = rows.map((row) => {
    const mergedTags: string[] = [];
    const seen = new Set<string>();
    for (const raw of [...(row.tags ?? []), ...(row.domains ?? [])]) {
      const cleaned = raw.trim();
      if (!cleaned) continue;
      const lower = cleaned.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      mergedTags.push(cleaned);
    }

    const item: Record<string, unknown> = {
      id: row.id,
      summary: normalizeMemorySummary(row.summary, row.title),
    };
    if (mergedTags.length > 0) {
      item.tags = mergedTags;
    }
    if (includePerItemProjectName && row.projectId) {
      const projectName = projectNameById.get(row.projectId);
      if (projectName) {
        item.projectName = projectName;
      }
    }
    if (row.status !== 'active') {
      item.status = row.status;
    }
    return item;
  });

  return ok({
    ok: true,
    scope: rawScope,
    ...(hoistedProjectName ? { projectName: hoistedProjectName } : {}),
    total,
    truncated: total > items.length,
    items,
  });
}

async function handleGetMemories(
  actor: TeamKnowledgeActorContext,
  input: TeamMemoryInput,
): Promise<ServiceToolOutcome> {
  const { ctx, auth, inGroup, groupSessionId, sessionContext } = actor;
  const rawScope = input.scope?.trim().toLowerCase();
  if (rawScope === 'private' || rawScope === 'personal') {
    return fail('private_local_only', PRIVATE_LOCAL_ONLY_MSG);
  }

  const rawIds = [...(input.ids ?? []), ...(input.id ? [input.id] : [])];
  const requestedIds: string[] = [];
  const seenIds = new Set<string>();
  for (const raw of rawIds) {
    const trimmed = raw.trim();
    if (!trimmed || seenIds.has(trimmed)) continue;
    seenIds.add(trimmed);
    requestedIds.push(trimmed);
  }

  if (requestedIds.length === 0) {
    return fail('missing_ids', 'Provide ids[] (1..20 memory IDs) for get_memories.');
  }
  if (requestedIds.length > MEMORY_GET_BATCH_MAX) {
    return fail(
      'too_many_ids',
      `At most ${MEMORY_GET_BATCH_MAX} memory IDs may be fetched per get_memories call.`,
    );
  }

  const now = new Date();
  const rows = await ctx.db
    .select()
    .from(memories)
    .where(
      and(
        eq(memories.teamId, auth.teamId),
        inArray(memories.id, requestedIds),
        ne(memories.scope, 'private'),
        ne(memories.sourceType, 'requirement_handoff'),
        ne(memories.status, 'archived'),
        inGroup
          ? memoryAudienceFilter(auth.userId, groupSessionId)
          : isNull(memories.audienceSessionId),
      ),
    );

  const hasDeptRow = rows.some((r) => r.scope === 'department');
  const allowedDeptIds = hasDeptRow
    ? new Set((await listActorDepartments(ctx, auth.teamId, auth.userId)).map((d) => d.id))
    : new Set<string>();

  const authorizedById = new Map<string, typeof memories.$inferSelect>();
  for (const row of rows) {
    if (row.scope === 'private') continue;
    if (row.status === 'superseded' && (!row.validUntil || row.validUntil <= now)) {
      continue;
    }
    if (row.validFrom && row.validFrom > now) {
      continue;
    }
    if (row.scope === 'department') {
      if (!row.departmentId || !allowedDeptIds.has(row.departmentId)) continue;
      if (inGroup && (!sessionContext?.departmentId || row.departmentId !== sessionContext.departmentId)) {
        continue;
      }
    } else if (row.scope === 'project' && inGroup) {
      if (!sessionContext?.projectId || row.projectId !== sessionContext.projectId) {
        continue;
      }
    }
    authorizedById.set(row.id, row);
  }

  const orderedAuthorized: Array<typeof memories.$inferSelect> = [];
  const notFoundIds: string[] = [];
  for (const id of requestedIds) {
    const found = authorizedById.get(id);
    if (found) {
      orderedAuthorized.push(found);
    } else {
      // Never distinguish unauthorized vs nonexistent IDs (prevents IDOR existence oracle).
      notFoundIds.push(id);
    }
  }

  const projectNameById = await loadProjectNameMap(
    ctx,
    auth.teamId,
    orderedAuthorized.map((r) => r.projectId).filter((id): id is string => Boolean(id)),
  );

  const serialized = orderedAuthorized.map((row) => {
    const item: Record<string, unknown> = {
      id: row.id,
      version: row.version,
      scope: row.scope,
      title: row.title,
      summary: normalizeMemorySummary(row.summary, row.title),
      content: row.content,
      category: row.category,
      factKind: row.factKind,
      tags: row.tags ?? [],
      domains: row.domains ?? [],
      updatedAt: row.updatedAt.toISOString(),
    };
    if (row.projectId) {
      item.projectId = row.projectId;
      const projectName = projectNameById.get(row.projectId);
      if (projectName) {
        item.projectName = projectName;
      }
    }
    if (row.departmentId) {
      item.departmentId = row.departmentId;
    }
    if (Array.isArray(row.conditions) && row.conditions.length > 0) {
      item.conditions = row.conditions;
    }
    if (row.validUntil) {
      item.validUntil = row.validUntil.toISOString();
    }
    if (row.status !== 'active') {
      item.status = row.status;
    }
    if (row.locked) {
      item.locked = true;
    }
    if (row.conflictNote != null) {
      item.conflictNote = row.conflictNote;
    }
    if (Array.isArray(row.relatedPaths) && row.relatedPaths.length > 0) {
      item.relatedPaths = row.relatedPaths;
    }
    return item;
  });

  return ok({
    ok: true,
    memories: serialized,
    ...(notFoundIds.length > 0 ? { notFoundIds } : {}),
  });
}

async function handleAdd(
  actor: TeamKnowledgeActorContext,
  input: TeamMemoryInput,
): Promise<ServiceToolOutcome> {
  const { ctx, auth, role, sessionContext, selectedDomain } = actor;
  if (!hasMinimumRole(role, 'member')) {
    return fail('forbidden', 'Viewers cannot add team memories.');
  }

  const rawTitle = input.title?.trim() ?? '';
  const rawContent = input.content?.trim() ?? '';
  if (!rawTitle || !rawContent) {
    return fail('missing_fields', 'title and content are required for action="add".');
  }

  const validUntilParsed = parseValidUntil(input.validUntil);
  if (validUntilParsed === 'invalid') {
    return fail('invalid_valid_until', 'validUntil must be a valid ISO-8601 datetime string.');
  }

  const resolved = await resolveMemoryWriteScope(actor, input);
  if (!resolved.ok) return resolved.outcome;

  const teamSettings = await getTeamSettings(ctx.db, auth.teamId);
  const acc = createAccumulator();
  const title = sanitizeField(rawTitle, teamSettings.allowedEmailDomains, acc).trim();
  const sanitizedSummaryInput = input.summary?.trim()
    ? sanitizeField(input.summary.trim(), teamSettings.allowedEmailDomains, acc).trim()
    : '';
  const summary = normalizeMemorySummary(sanitizedSummaryInput, title);
  const content = sanitizeField(rawContent, teamSettings.allowedEmailDomains, acc).trim();
  const rawTags = sanitizeStringArray(input.tags, teamSettings.allowedEmailDomains, acc);
  const rawDomainsInput = sanitizeStringArray(input.domains, teamSettings.allowedEmailDomains, acc);
  const sanitizedSelectedDomain = selectedDomain
    ? sanitizeField(selectedDomain, teamSettings.allowedEmailDomains, acc).trim()
    : '';
  if (
    sanitizedSelectedDomain &&
    !rawDomainsInput.some((d) => d.toLowerCase() === sanitizedSelectedDomain.toLowerCase())
  ) {
    rawDomainsInput.push(sanitizedSelectedDomain);
  }
  const sanitizedReason = input.reason?.trim()
    ? sanitizeField(input.reason.trim(), teamSettings.allowedEmailDomains, acc).trim()
    : '';
  const conditions = (input.conditions ?? []).map((c) => ({
    key: sanitizeField(c.key, teamSettings.allowedEmailDomains, acc).trim(),
    value: sanitizeField(c.value, teamSettings.allowedEmailDomains, acc).trim(),
  })).filter((c) => c.key && c.value);
  const relatedPaths = normalizeUniqueStrings(
    sanitizeStringArray(input.relatedPaths, teamSettings.allowedEmailDomains, acc),
    normalizeRepoPath,
  );

  if (acc.findings.length > 0) {
    return fail(
      'secret_scan_failed',
      'Blocked sensitive credentials, prompt-injection patterns, or invisible control characters.',
      { findings: acc.findings },
    );
  }

  const labels = await normalizeKnowledge(ctx.db, auth.teamId, {
    domains: rawDomainsInput,
    tags: rawTags,
  });
  const classified = classify(
    {
      domains: labels.domains,
      conditions,
      factKind: input.factKind ?? 'experience',
      validUntil: validUntilParsed ? validUntilParsed.toISOString() : null,
    },
    labels.tags,
    auth.teamId,
  );
  const vec = await embedMemoryDocument({
    title,
    content,
    tags: labels.tags,
    relatedPaths,
  });
  const now = new Date();
  const sourceType = mapSourceType(input.source);

  const created = await ctx.db.transaction(async (tx) => {
    const row = await insertMemoryWithShortId(tx, {
      teamId: auth.teamId,
      ownerUserId: auth.userId,
      scope: resolved.scope,
      projectId: resolved.projectId,
      departmentId: resolved.departmentId,
      audienceSessionId: null, // Shared memories NEVER write audienceSessionId!
      category: input.category ?? 'general',
      status: 'active',
      title,
      summary,
      content,
      tags: labels.tags,
      relatedPaths,
      ...classified,
      confidence: 0.75,
      corroborationCount: 1,
      version: 1,
      locked: false,
      conflictNote: null,
      autoExtracted: input.source !== 'explicit',
      sourceType,
      sourceSessionId: sessionContext?.id ?? null,
      sourceRequirementId: sessionContext?.requirementId ?? null,
      sourceNodeId: auth.nodeId ?? null,
      lastVerifiedAt: now,
      embeddingJson: vec,
      createdAt: now,
      updatedAt: now,
    });

    await recordMemoryRevision(
      tx,
      row,
      'created',
      auth.userId,
      sanitizedReason || `Added via tboat-memory (${input.source ?? 'autonomous'})`,
      sessionContext?.id ?? null,
    );

    await tx.insert(memoryEvidence).values({
      id: newId(),
      teamId: auth.teamId,
      memoryId: row.id,
      memoryVersion: 1,
      actorUserId: auth.userId,
      kind: 'session',
      sourceId: sessionContext?.id ?? auth.localBinding?.localSessionId ?? row.id,
      origin: sha256(`team_memory:${row.id}:1`),
      version: '1',
      quote: content.slice(0, 2000),
      relation: 'create',
      verified: true,
    });

    await writeAuditLog(tx, {
      teamId: auth.teamId,
      actorUserId: auth.userId,
      actorNodeId: auth.nodeId,
      action: 'memory.created',
      resourceType: 'memory',
      resourceId: row.id,
      metadata: {
        scope: row.scope,
        projectId: row.projectId,
        projectName: resolved.projectName,
        departmentId: row.departmentId,
        title: row.title,
        version: row.version,
        source: input.source ?? 'autonomous',
      },
    });

    return row;
  });

  await syncMemoryPgVector(ctx, created.id, vec);

  return ok({
    ok: true,
    kind: 'memory',
    action: 'add',
    id: created.id,
    version: created.version,
    previousVersion: null,
    title: created.title,
    summary: normalizeMemorySummary(created.summary, created.title),
    scope: created.scope,
    projectId: created.projectId,
    ...(resolved.projectName ? { projectName: resolved.projectName } : {}),
    departmentId: created.departmentId,
    status: created.status,
    validUntil: created.validUntil?.toISOString() ?? null,
    undoable: true,
    piiGeneralized: { count: acc.count, types: Array.from(acc.types) },
  });
}

async function buildMemoryVersionConflict(
  ctx: ServerContext,
  memoryId: string,
  expectedVersion: number,
  fallbackRow?: typeof memories.$inferSelect,
): Promise<ServiceToolOutcome> {
  const [latest] = await ctx.db
    .select()
    .from(memories)
    .where(eq(memories.id, memoryId))
    .limit(1);
  const current = latest ?? fallbackRow;
  if (!current) {
    return fail('memory_not_found', 'Memory not found in current team.');
  }
  const [expectedRev] = await ctx.db
    .select({ content: memoryRevisions.content })
    .from(memoryRevisions)
    .where(
      and(
        eq(memoryRevisions.memoryId, current.id),
        eq(memoryRevisions.version, expectedVersion),
      ),
    )
    .limit(1);
  return fail(
    'version_conflict',
    `Version conflict: expected v${expectedVersion}, current version is v${current.version}. Merge against latestContent and retry.`,
    {
      id: current.id,
      currentVersion: current.version,
      latestTitle: current.title,
      latestContent: current.content,
      diffSinceExpected: buildCompactLineDiff(expectedRev?.content ?? null, current.content),
    },
  );
}

async function handleMutateExisting(
  actor: TeamKnowledgeActorContext,
  input: TeamMemoryInput,
  action: 'patch' | 'replace' | 'flag_conflict' | 'mark_stale',
): Promise<ServiceToolOutcome> {
  const { ctx, auth, role, inGroup, sessionContext } = actor;
  if (!hasMinimumRole(role, 'member')) {
    return fail('forbidden', 'Viewers cannot modify team memories.');
  }

  const memoryId = input.id?.trim();
  if (!memoryId) {
    return fail('missing_id', `id is required for action="${action}".`);
  }
  if (
    typeof input.expectedVersion !== 'number' ||
    !Number.isInteger(input.expectedVersion) ||
    input.expectedVersion < 1
  ) {
    return fail(
      'expected_version_required',
      `expectedVersion (positive integer) is mandatory for action="${action}". Search or read the latest version first.`,
    );
  }

  const [row] = await ctx.db
    .select()
    .from(memories)
    .where(
      and(
        eq(memories.id, memoryId),
        eq(memories.teamId, auth.teamId),
        memoryAudienceFilter(auth.userId, actor.groupSessionId),
      ),
    )
    .limit(1);

  if (!row) {
    return fail('memory_not_found', 'Memory not found in current team.');
  }
  if (row.scope === 'private') {
    return fail('private_local_only', PRIVATE_LOCAL_ONLY_MSG);
  }
  if (row.status === 'archived' || row.status === 'superseded') {
    return fail('memory_not_editable', `Cannot ${action} a ${row.status} memory.`);
  }

  const isAdmin = hasMinimumRole(role, 'admin');

  // Scope access check (always verify live department membership, even in group sessions)
  if (row.scope === 'department') {
    const userDepts = await listActorDepartments(ctx, auth.teamId, auth.userId);
    if (!row.departmentId || !userDepts.some((d) => d.id === row.departmentId)) {
      return fail(
        'department_forbidden',
        'You do not belong to the department owning this memory.',
      );
    }
    if (inGroup && (!sessionContext?.departmentId || row.departmentId !== sessionContext.departmentId)) {
      return fail('department_forbidden', 'Group session cannot access another department memory.');
    }
  } else if (row.scope === 'project' && inGroup) {
    if (!sessionContext?.projectId || row.projectId !== sessionContext.projectId) {
      return fail('project_forbidden', 'Group session can only edit memories for its bound Git project.');
    }
  }

  // Locked official policy protection (non-admin cannot patch/replace/mark_stale, MAY flag_conflict)
  if (row.locked && !isAdmin && action !== 'flag_conflict') {
    return fail(
      'memory_locked',
      'This memory is locked by an administrator as an official policy. Use action="flag_conflict" to record a non-blocking dispute note for admin review.',
      { id: row.id, version: row.version, suggestedAction: 'flag_conflict' },
    );
  }

  // Optimistic concurrency check with compact line diff
  if (input.expectedVersion !== row.version) {
    return buildMemoryVersionConflict(ctx, row.id, input.expectedVersion, row);
  }

  const teamSettings = await getTeamSettings(ctx.db, auth.teamId);
  const acc = createAccumulator();

  if (action === 'flag_conflict') {
    const rawClaim = (input.claim ?? input.content ?? input.reason ?? '').trim();
    if (!rawClaim) {
      return fail('missing_claim', 'claim is required for action="flag_conflict".');
    }
    const sanitizedClaim = sanitizeField(rawClaim, teamSettings.allowedEmailDomains, acc).trim();
    const sanitizedReason = input.reason?.trim()
      ? sanitizeField(input.reason.trim(), teamSettings.allowedEmailDomains, acc).trim()
      : undefined;
    if (acc.findings.length > 0) {
      return fail('secret_scan_failed', 'Blocked sensitive or unsafe content in conflict note.', {
        findings: acc.findings,
      });
    }

    const [authorRow] = await ctx.db
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, auth.userId))
      .limit(1);

    const conflictNote: MemoryConflictNote = {
      authorUserId: auth.userId,
      authorName: authorRow?.displayName,
      claim: sanitizedClaim.slice(0, 2000),
      ...(sanitizedReason ? { reason: sanitizedReason.slice(0, 1000) } : {}),
      createdAt: new Date().toISOString(),
    };

    const updated = await ctx.db.transaction(async (tx) => {
      const next = await updateFact(
        tx,
        row,
        { conflictNote }, // Non-blocking: keeps status='active', increments version & notifies!
        auth.userId,
        'flagged_conflict',
        sanitizedReason ?? sanitizedClaim.slice(0, 500),
        sessionContext?.id ?? null,
      );
      await writeAuditLog(tx, {
        teamId: auth.teamId,
        actorUserId: auth.userId,
        actorNodeId: auth.nodeId,
        action: 'memory.conflict_flagged',
        resourceType: 'memory',
        resourceId: next.id,
        metadata: { version: next.version, scope: next.scope, title: next.title },
      });
      return next;
    });

    return ok({
      ok: true,
      kind: 'memory',
      action: 'flag_conflict',
      id: updated.id,
      version: updated.version,
      previousVersion: row.version,
      title: updated.title,
      scope: updated.scope,
      status: updated.status,
      conflictNote: updated.conflictNote,
      undoable: true,
    });
  }

  if (action === 'mark_stale') {
    const reasonText = input.reason?.trim()
      ? sanitizeField(input.reason.trim(), teamSettings.allowedEmailDomains, acc).trim()
      : 'Marked stale via tboat-memory';
    if (acc.findings.length > 0) {
      return fail('secret_scan_failed', 'Blocked sensitive or unsafe content in stale reason.', {
        findings: acc.findings,
      });
    }

    const updated = await ctx.db.transaction(async (tx) => {
      const next = await updateFact(
        tx,
        row,
        { status: 'stale' },
        auth.userId,
        'marked_stale',
        reasonText,
        sessionContext?.id ?? null,
      );
      await writeAuditLog(tx, {
        teamId: auth.teamId,
        actorUserId: auth.userId,
        actorNodeId: auth.nodeId,
        action: 'memory.marked_stale',
        resourceType: 'memory',
        resourceId: next.id,
        metadata: { version: next.version, scope: next.scope, title: next.title },
      });
      return next;
    });

    return ok({
      ok: true,
      kind: 'memory',
      action: 'mark_stale',
      id: updated.id,
      version: updated.version,
      previousVersion: row.version,
      title: updated.title,
      scope: updated.scope,
      status: updated.status,
      undoable: true,
    });
  }

  // action === 'patch' | 'replace'
  const validUntilParsed = parseValidUntil(input.validUntil);
  if (validUntilParsed === 'invalid') {
    return fail('invalid_valid_until', 'validUntil must be a valid ISO-8601 datetime string.');
  }

  let nextContent = row.content;
  if (action === 'patch') {
    if (input.oldText !== undefined) {
      if (input.newText === undefined) {
        return fail('missing_new_text', 'newText is required when oldText is provided.');
      }
      const matches = countOccurrences(row.content, input.oldText);
      if (matches === 0) {
        return fail('old_text_not_found', 'oldText was not found in current memory content.', {
          currentVersion: row.version,
          latestContent: row.content,
        });
      }
      if (matches > 1) {
        return fail(
          'old_text_ambiguous',
          `oldText matched ${matches} places; provide more surrounding context.`,
        );
      }
      nextContent = row.content.replace(input.oldText, () => input.newText!);
    } else if (
      input.title === undefined &&
      input.summary === undefined &&
      input.tags === undefined &&
      input.domains === undefined &&
      input.conditions === undefined &&
      input.validUntil === undefined &&
      input.category === undefined &&
      input.factKind === undefined &&
      input.relatedPaths === undefined
    ) {
      return fail('missing_patch_fields', 'Provide oldText/newText or metadata fields to patch.');
    }
  } else {
    // replace
    if (!input.content?.trim()) {
      return fail('missing_content', 'content is required for action="replace".');
    }
    nextContent = input.content.trim();
  }

  const nextTitle = sanitizeField(
    input.title?.trim() ?? row.title,
    teamSettings.allowedEmailDomains,
    acc,
  ).trim();
  const sanitizedSummaryInput =
    input.summary !== undefined
      ? sanitizeField(input.summary.trim(), teamSettings.allowedEmailDomains, acc).trim()
      : undefined;
  const previousDefaultSummary = normalizeMemorySummary(undefined, row.title);
  const nextSummary =
    sanitizedSummaryInput !== undefined
      ? normalizeMemorySummary(sanitizedSummaryInput, nextTitle)
      : row.summary && row.summary !== previousDefaultSummary
        ? normalizeMemorySummary(row.summary, nextTitle)
        : normalizeMemorySummary(undefined, nextTitle);
  nextContent = sanitizeField(nextContent, teamSettings.allowedEmailDomains, acc).trim();

  const rawTags =
    input.tags !== undefined
      ? sanitizeStringArray(input.tags, teamSettings.allowedEmailDomains, acc)
      : row.tags;
  const rawDomains =
    input.domains !== undefined
      ? sanitizeStringArray(input.domains, teamSettings.allowedEmailDomains, acc)
      : row.domains;
  const nextConditions =
    input.conditions !== undefined
      ? input.conditions
          .map((c) => ({
            key: sanitizeField(c.key, teamSettings.allowedEmailDomains, acc).trim(),
            value: sanitizeField(c.value, teamSettings.allowedEmailDomains, acc).trim(),
          }))
          .filter((c) => c.key && c.value)
      : row.conditions;
  const nextPaths =
    input.relatedPaths !== undefined
      ? normalizeUniqueStrings(
          sanitizeStringArray(input.relatedPaths, teamSettings.allowedEmailDomains, acc),
          normalizeRepoPath,
        )
      : row.relatedPaths;
  const sanitizedReason = input.reason?.trim()
    ? sanitizeField(input.reason.trim(), teamSettings.allowedEmailDomains, acc).trim()
    : '';

  if (acc.findings.length > 0) {
    return fail(
      'secret_scan_failed',
      'Blocked sensitive credentials, prompt-injection patterns, or invisible control characters.',
      { findings: acc.findings },
    );
  }

  const labels = await normalizeKnowledge(ctx.db, auth.teamId, {
    domains: rawDomains,
    tags: rawTags,
  });
  const classified = classify(
    {
      domains: labels.domains,
      conditions: nextConditions,
      factKind: input.factKind ?? row.factKind,
      validUntil:
        validUntilParsed === undefined
          ? undefined
          : validUntilParsed
            ? validUntilParsed.toISOString()
            : null,
    },
    labels.tags,
    auth.teamId,
    row,
  );
  const vec = await embedMemoryDocument({
    title: nextTitle,
    content: nextContent,
    tags: labels.tags,
    relatedPaths: nextPaths,
  });
  const now = new Date();

  const updated = await ctx.db.transaction(async (tx) => {
    const next = await updateFact(
      tx,
      row,
      {
        ...classified,
        title: nextTitle,
        summary: nextSummary,
        content: nextContent,
        tags: labels.tags,
        relatedPaths: nextPaths,
        category: input.category ?? row.category,
        status: row.status === 'stale' ? 'active' : row.status,
        audienceSessionId: row.audienceSessionId,
        lastVerifiedAt: now,
        embeddingJson: vec,
      },
      auth.userId,
      'updated',
      sanitizedReason || `${action} via tboat-memory`,
      sessionContext?.id ?? null,
    );

    if (nextContent !== row.content) {
      await tx.insert(memoryEvidence).values({
        id: newId(),
        teamId: auth.teamId,
        memoryId: next.id,
        memoryVersion: next.version,
        actorUserId: auth.userId,
        kind: 'session',
        sourceId: sessionContext?.id ?? auth.localBinding?.localSessionId ?? next.id,
        origin: sha256(`team_memory:${next.id}:${next.version}`),
        version: String(next.version),
        quote: nextContent.slice(0, 2000),
        relation: 'replace',
        verified: true,
      });
    }

    await writeAuditLog(tx, {
      teamId: auth.teamId,
      actorUserId: auth.userId,
      actorNodeId: auth.nodeId,
      action: `memory.${action}`,
      resourceType: 'memory',
      resourceId: next.id,
      metadata: {
        scope: next.scope,
        title: next.title,
        version: next.version,
        previousVersion: row.version,
      },
    });
    return next;
  });

  await syncMemoryPgVector(ctx, updated.id, vec);

  const updatedProjectName = updated.projectId
    ? (await loadProjectNameMap(ctx, auth.teamId, [updated.projectId])).get(updated.projectId) ?? null
    : null;

  return ok({
    ok: true,
    kind: 'memory',
    action,
    id: updated.id,
    version: updated.version,
    previousVersion: row.version,
    title: updated.title,
    summary: normalizeMemorySummary(updated.summary, updated.title),
    scope: updated.scope,
    projectId: updated.projectId,
    ...(updatedProjectName ? { projectName: updatedProjectName } : {}),
    departmentId: updated.departmentId,
    status: updated.status,
    validUntil: updated.validUntil?.toISOString() ?? null,
    undoable: true,
    piiGeneralized: { count: acc.count, types: Array.from(acc.types) },
  });
}

export async function executeTeamMemoryAction(
  actor: TeamKnowledgeActorContext,
  input: TeamMemoryInput,
): Promise<ServiceToolOutcome> {
  const action = input.action.trim().toLowerCase();
  if (action === 'remove' || action === 'delete') {
    return fail(
      'hard_delete_removed',
      'MCP hard deletion is removed. Use action="mark_stale" to flag outdated memories, or archive/rollback in the UI.',
    );
  }
  switch (action) {
    case 'search':
      return handleSearch(actor, input);
    case 'list_summaries':
      return handleListSummaries(actor, input);
    case 'get':
      return handleGetMemories(actor, input);
    case 'add':
      try {
        return await handleAdd(actor, input);
      } catch (err) {
        if (err instanceof AppError) {
          return fail(err.errorCode, err.message);
        }
        throw err;
      }
    case 'patch':
    case 'replace':
    case 'flag_conflict':
    case 'mark_stale':
      try {
        return await handleMutateExisting(actor, input, action);
      } catch (err) {
        if (err instanceof AppError) {
          if (
            err.errorCode === 'version_conflict' &&
            input.id &&
            typeof input.expectedVersion === 'number'
          ) {
            return buildMemoryVersionConflict(actor.ctx, input.id.trim(), input.expectedVersion);
          }
          return fail(err.errorCode, err.message);
        }
        throw err;
      }
    default:
      return fail(
        'invalid_action',
        `Unsupported memory action "${input.action}". Use search, list_summaries, get, add, patch, replace, flag_conflict, or mark_stale.`,
      );
  }
}
