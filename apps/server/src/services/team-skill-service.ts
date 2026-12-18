import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import {
  KNOWLEDGE_SEARCH_MAX_LIMIT,
  SKILL_BUNDLE_ENTRY_PATH,
  SKILL_BUNDLE_MODE_REGULAR,
  SKILL_SLUG_REGEX,
  computeBundleHash,
  createLegacySingleFileBundle,
  hasMinimumRole,
  parseSkillRequiresFromFrontmatter,
  sanitizeKnowledgeText,
  scanKnowledgeSecrets,
  type AgentKind,
  type SecretFinding,
  type SkillBundleFile,
  type SkillEnforcementMode,
} from '@tboat/protocol';
import { skills, skillVersions } from '../db/schema.js';
import { runDeterministicGate } from '../governance/structure-gate.js';
import { getTeamSettings, writeAuditLog } from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';
import { newId, sha256 } from '../lib/crypto.js';
import { buildCompactLineDiff } from '../lib/text-diff.js';
import {
  EMBEDDING_DIMENSIONS,
  cosineSimilarity,
  embedMemoryDocument,
  embedText,
} from './embedding.js';
import { normalizeKnowledge } from './knowledge.js';
import { currentPublication, visibleSkillFilter } from './skill-access.js';
import {
  SkillBundleError,
  ensureBundleBlobsPersisted,
  hasFrontmatterRequiresKey,
  insertSkillVersionFiles,
  resolveVersionBundleSnapshot,
  sameSkillDependencies,
  validateRootSkillMarkdownContent,
  validateSkillRequires,
} from './skill-bundles.js';
import { computeSkillReviewReasons, lockSkillCatalog } from './skill-drafts.js';
import {
  countTeamDepartments,
  listActorDepartments,
  type ServiceToolOutcome,
  type TeamKnowledgeActorContext,
} from './team-memory-service.js';

export interface TeamSkillInput {
  action: string;
  query?: string;
  queries?: string[];
  id?: string;
  slug?: string;
  name?: string;
  description?: string;
  content?: string;
  oldText?: string;
  newText?: string;
  expectedVersion?: number;
  scope?: string;
  departmentId?: string;
  enforcementMode?: SkillEnforcementMode;
  targetAgents?: AgentKind[];
  domains?: string[];
  tags?: string[];
  actions?: string[];
  reason?: string;
  limit?: number;
  source?: 'autonomous' | 'pre_compact' | 'explicit';
}

const PRIVATE_LOCAL_ONLY_MSG =
  'Personal/private skills are stored locally on your device (<userData>/personal/personal-skills/) and are not uploaded to the team server.';

const DEFAULT_TARGET_AGENTS: AgentKind[] = ['codex', 'antigravity'];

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

function deriveSlug(name: string): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 64);
  if (ascii && SKILL_SLUG_REGEX.test(ascii)) {
    return ascii;
  }
  return `skill-${sha256(name).slice(0, 10)}`;
}

function externalScope(departmentId: string | null): 'department' | 'company' {
  return departmentId ? 'department' : 'company';
}

export async function computeSkillEmbedding(input: {
  name: string;
  description: string;
  content: string;
  domains?: string[];
  tags?: string[];
  actions?: string[];
}): Promise<number[]> {
  return embedMemoryDocument({
    title: `${input.name} — ${input.description}`,
    content: input.content,
    tags: [...(input.domains ?? []), ...(input.tags ?? []), ...(input.actions ?? [])],
  });
}

export async function backfillMissingSkillEmbeddings(
  ctx: ServerContext,
  limit = 100,
): Promise<number> {
  const missing = await ctx.db
    .select()
    .from(skills)
    .where(and(eq(skills.status, 'active'), isNull(skills.embeddingJson)))
    .limit(limit);

  let updated = 0;
  for (const row of missing) {
    const [ver] = await ctx.db
      .select()
      .from(skillVersions)
      .where(
        and(
          eq(skillVersions.skillId, row.id),
          eq(skillVersions.version, row.publishedVersion ?? row.currentVersion),
        ),
      )
      .limit(1);
    const vec = await computeSkillEmbedding({
      name: ver?.name ?? row.name,
      description: ver?.description ?? row.description,
      content: ver?.content ?? row.content ?? '',
      domains: ver?.learning?.domains ?? [],
      tags: ver?.learning?.tags ?? [],
      actions: ver?.learning?.actions ?? [],
    });
    await ctx.db
      .update(skills)
      .set({ embeddingJson: vec })
      .where(eq(skills.id, row.id));
    updated += 1;
  }
  return updated;
}

interface SanitizedAcc {
  findings: SecretFinding[];
  count: number;
  types: Set<string>;
}

function sanitizeText(
  value: string,
  allowedEmailDomains: string[],
  acc: SanitizedAcc,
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

function sanitizeList(
  values: string[] | undefined,
  allowedEmailDomains: string[],
  acc: SanitizedAcc,
): string[] {
  if (!values?.length) return [];
  return values.map((v) => sanitizeText(v, allowedEmailDomains, acc).trim()).filter(Boolean);
}

function skillVisibilityActor(actor: TeamKnowledgeActorContext) {
  return {
    teamId: actor.auth.teamId,
    userId: actor.auth.userId,
    privateAllowed: false,
    groupSessionId: actor.groupSessionId,
    groupDepartmentId: actor.inGroup ? actor.sessionContext?.departmentId ?? null : null,
    allowDepartmentSkills: !actor.inGroup,
    manageDepartments: false,
  };
}

function buildTeamSkillVisibilityFilter(actor: TeamKnowledgeActorContext) {
  const { auth, inGroup, sessionContext } = actor;
  if (inGroup) {
    return visibleSkillFilter({
      teamId: auth.teamId,
      userId: auth.userId,
      privateAllowed: false,
      groupSessionId: actor.groupSessionId,
      groupDepartmentId: sessionContext?.departmentId ?? null,
    });
  }
  // Direct session: company skills + user's own department skills (NEVER private!)
  return and(
    eq(skills.teamId, auth.teamId),
    eq(skills.scope, 'team'),
    sql`(${skills.departmentId} IS NULL OR EXISTS (
      SELECT 1 FROM department_members dm
      WHERE dm.team_id = ${auth.teamId}
        AND dm.user_id = ${auth.userId}
        AND dm.department_id = ${skills.departmentId}
    ))`,
  )!;
}

async function resolveSkillWriteScope(
  actor: TeamKnowledgeActorContext,
  input: TeamSkillInput,
): Promise<
  | { ok: true; departmentId: string | null }
  | { ok: false; outcome: ServiceToolOutcome }
> {
  const { ctx, auth, inGroup, sessionContext, workDepartment } = actor;
  const rawScope = input.scope?.trim().toLowerCase();
  if (rawScope === 'private' || rawScope === 'personal') {
    return { ok: false, outcome: fail('private_local_only', PRIVATE_LOCAL_ONLY_MSG) };
  }
  if (rawScope && !['department', 'company', 'team'].includes(rawScope)) {
    return {
      ok: false,
      outcome: fail(
        'invalid_scope',
        `Unsupported skill scope "${input.scope}". Use "department" or "company".`,
      ),
    };
  }

  if (rawScope === 'company' || rawScope === 'team') {
    return { ok: true, departmentId: null };
  }

  const userDepts = await listActorDepartments(ctx, auth.teamId, auth.userId);
  const teamDeptCount =
    userDepts.length > 0 ? userDepts.length : await countTeamDepartments(ctx, auth.teamId);

  if (inGroup) {
    const groupDept = sessionContext?.departmentId ?? null;
    const groupDeptAllowed = groupDept !== null && userDepts.some((d) => d.id === groupDept);
    if (rawScope === 'department') {
      if (!groupDept) {
        return {
          ok: false,
          outcome: fail(
            'department_required',
            'This group session has no bound department. Use scope="company" instead.',
          ),
        };
      }
      if (!groupDeptAllowed) {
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
            'Group bot can only write skills for the requirement/group bound department.',
          ),
        };
      }
      return { ok: true, departmentId: groupDept };
    }
    return { ok: true, departmentId: groupDeptAllowed ? groupDept : null };
  }

  // 0-department small team defaults seamlessly to company-wide skill
  if (teamDeptCount === 0 || userDepts.length === 0) {
    return { ok: true, departmentId: null };
  }

  if (input.departmentId) {
    const matched = userDepts.find((d) => d.id === input.departmentId);
    if (!matched) {
      return {
        ok: false,
        outcome: fail(
          'department_forbidden',
          'You can only create department skills for a department you belong to.',
          { availableDepartments: userDepts },
        ),
      };
    }
    return { ok: true, departmentId: matched.id };
  }

  if (workDepartment && userDepts.some((d) => d.id === workDepartment)) {
    return { ok: true, departmentId: workDepartment };
  }
  if (userDepts.length === 1) {
    return { ok: true, departmentId: userDepts[0]!.id };
  }

  return {
    ok: false,
    outcome: fail(
      'department_required',
      'You belong to multiple departments. Specify departmentId from availableDepartments, or use scope="company".',
      { availableDepartments: userDepts },
    ),
  };
}

function scoreSkillLexical(
  row: {
    slug: string;
    name: string;
    description: string;
    content: string;
    domains: string[];
    tags: string[];
    actions: string[];
  },
  query: string,
): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const tokens = Array.from(
    new Set(q.split(/[\s,，。;；、/\\|]+/).filter((t) => t.length > 0)),
  );
  const fields = {
    slug: row.slug.toLowerCase(),
    name: row.name.toLowerCase(),
    desc: row.description.toLowerCase(),
    labels: [...row.domains, ...row.tags, ...row.actions].map((s) => s.toLowerCase()),
    content: row.content.toLowerCase(),
  };

  let raw = 0;
  if (fields.slug === q || fields.name === q) raw += 12;
  if (fields.name.includes(q) || fields.slug.includes(q)) raw += 7;
  if (fields.desc.includes(q)) raw += 5;
  if (fields.content.includes(q)) raw += 3;

  for (const tok of tokens) {
    if (fields.slug.includes(tok) || fields.name.includes(tok)) raw += 3;
    if (fields.labels.some((l) => l === tok)) raw += 4;
    else if (fields.labels.some((l) => l.includes(tok))) raw += 2;
    if (fields.desc.includes(tok)) raw += 2;
    if (fields.content.includes(tok)) raw += 1;
  }
  return Math.min(1, raw / 14);
}

async function handleSearch(
  actor: TeamKnowledgeActorContext,
  input: TeamSkillInput,
): Promise<ServiceToolOutcome> {
  const { ctx } = actor;
  const rawScope = input.scope?.trim().toLowerCase();
  if (rawScope === 'private' || rawScope === 'personal') {
    return fail('private_local_only', PRIVATE_LOCAL_ONLY_MSG);
  }

  const queries = Array.from(
    new Set(
      [...(input.queries ?? []), ...(input.query ? [input.query] : [])]
        .map((q) => q.trim())
        .filter(Boolean),
    ),
  ).slice(0, 5);
  const limit = Math.min(Math.max(input.limit ?? 10, 1), KNOWLEDGE_SEARCH_MAX_LIMIT);

  const rows = await ctx.db
    .select({
      skill: skills,
      version: skillVersions,
    })
    .from(skills)
    .innerJoin(skillVersions, currentPublication)
    .where(
      and(
        buildTeamSkillVisibilityFilter(actor),
        eq(skills.status, 'active'),
        rawScope === 'company' || rawScope === 'team' ? isNull(skills.departmentId) : undefined,
        rawScope === 'department' ? isNotNull(skills.departmentId) : undefined,
        rawScope !== 'company' && rawScope !== 'team' && input.departmentId
          ? eq(skills.departmentId, input.departmentId)
          : undefined,
      ),
    )
    .orderBy(desc(skills.useCount), desc(skills.updatedAt))
    .limit(120);

  if (queries.length === 0) {
    const sliced = rows.slice(0, limit);
    return ok({
      ok: true,
      kind: 'skill',
      action: 'search',
      total: sliced.length,
      skills: sliced.map(({ skill, version }) => ({
        id: skill.id,
        slug: skill.slug,
        name: version.name,
        description: version.description,
        scope: externalScope(skill.departmentId),
        departmentId: skill.departmentId,
        version: version.version,
        currentVersion: skill.currentVersion,
        enforcementMode: version.enforcementMode,
        targetAgents: version.targetAgents,
        domains: version.learning?.domains ?? [],
        tags: version.learning?.tags ?? [],
        actions: version.learning?.actions ?? [],
        useCount: skill.useCount,
      })),
    });
  }

  const queryVecs = await Promise.all(queries.map((q) => embedText(q)));
  const scored: Array<{
    score: number;
    vectorScore: number;
    lexicalScore: number;
    skill: typeof skills.$inferSelect;
    version: typeof skillVersions.$inferSelect;
  }> = [];

  for (const { skill, version } of rows) {
    let vec = skill.embeddingJson;
    if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
      vec = await computeSkillEmbedding({
        name: version.name,
        description: version.description,
        content: version.content,
        domains: version.learning?.domains ?? [],
        tags: version.learning?.tags ?? [],
        actions: version.learning?.actions ?? [],
      });
      // Lazy backfill so future searches are instant
      await ctx.db
        .update(skills)
        .set({ embeddingJson: vec })
        .where(eq(skills.id, skill.id));
    }

    let bestScore = 0;
    let bestVec = 0;
    let bestLex = 0;
    for (let i = 0; i < queries.length; i += 1) {
      const lex = scoreSkillLexical(
        {
          slug: skill.slug,
          name: version.name,
          description: version.description,
          content: version.content,
          domains: version.learning?.domains ?? [],
          tags: version.learning?.tags ?? [],
          actions: version.learning?.actions ?? [],
        },
        queries[i]!,
      );
      const sim = Math.max(0, cosineSimilarity(queryVecs[i]!, vec));
      const combined = 0.55 * sim + 0.45 * lex;
      if (combined > bestScore) {
        bestScore = combined;
        bestVec = sim;
        bestLex = lex;
      }
    }

    if (bestLex === 0 && bestVec < 0.2) continue;
    scored.push({ score: bestScore, vectorScore: bestVec, lexicalScore: bestLex, skill, version });
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, limit);

  return ok({
    ok: true,
    kind: 'skill',
    action: 'search',
    queries,
    total: top.length,
    skills: top.map(({ skill, version, score, vectorScore, lexicalScore }) => ({
      id: skill.id,
      slug: skill.slug,
      name: version.name,
      description: version.description,
      scope: externalScope(skill.departmentId),
      departmentId: skill.departmentId,
      version: version.version,
      currentVersion: skill.currentVersion,
      enforcementMode: version.enforcementMode,
      targetAgents: version.targetAgents,
      domains: version.learning?.domains ?? [],
      tags: version.learning?.tags ?? [],
      actions: version.learning?.actions ?? [],
      bundleHash: version.bundleHash ?? skill.bundleHash ?? null,
      fileCount: version.fileCount ?? 1,
      containsScripts: Boolean(version.containsScripts),
      scriptCount: version.scriptCount ?? 0,
      subSkills: version.subSkills ?? [],
      requires: version.requires ?? [],
      useCount: skill.useCount,
      score: Number(score.toFixed(4)),
      vectorScore: Number(vectorScore.toFixed(4)),
      lexicalScore: Number(lexicalScore.toFixed(4)),
    })),
  });
}

async function locateActiveSkill(
  actor: TeamKnowledgeActorContext,
  input: { id?: string; slug?: string },
) {
  const { ctx, auth } = actor;
  const id = input.id?.trim();
  const slug = input.slug?.trim();
  if (!id && !slug) return null;

  const [row] = await ctx.db
    .select()
    .from(skills)
    .where(
      and(
        eq(skills.teamId, auth.teamId),
        eq(skills.status, 'active'),
        id ? eq(skills.id, id) : eq(skills.slug, slug!),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function canAccessSkillRow(
  actor: TeamKnowledgeActorContext,
  skill: typeof skills.$inferSelect,
): Promise<{ allowed: boolean; error?: string; message?: string }> {
  if (skill.scope === 'private') {
    return { allowed: false, error: 'private_local_only', message: PRIVATE_LOCAL_ONLY_MSG };
  }
  if (!skill.departmentId) {
    return { allowed: true };
  }
  const userDepts = await listActorDepartments(actor.ctx, actor.auth.teamId, actor.auth.userId);
  if (!userDepts.some((d) => d.id === skill.departmentId)) {
    return {
      allowed: false,
      error: 'department_forbidden',
      message: 'You do not belong to the department owning this skill.',
    };
  }
  if (actor.inGroup && actor.sessionContext?.departmentId !== skill.departmentId) {
    return {
      allowed: false,
      error: 'department_forbidden',
      message: 'Group session cannot access skills outside the requirement department.',
    };
  }
  return { allowed: true };
}

async function handleRead(
  actor: TeamKnowledgeActorContext,
  input: TeamSkillInput,
): Promise<ServiceToolOutcome> {
  const { ctx, auth, role } = actor;
  if (!input.id?.trim() && !input.slug?.trim()) {
    return fail('missing_identifier', 'Provide id or slug for action="read".');
  }

  const skill = await locateActiveSkill(actor, input);
  if (!skill) {
    return fail('skill_not_found', 'Active skill not found.');
  }
  const access = await canAccessSkillRow(actor, skill);
  if (!access.allowed) {
    return fail(access.error!, access.message!);
  }

  const isAdmin = hasMinimumRole(role, 'admin');
  const [latestVer] = await ctx.db
    .select()
    .from(skillVersions)
    .where(
      and(
        eq(skillVersions.skillId, skill.id),
        eq(skillVersions.version, skill.currentVersion),
      ),
    )
    .limit(1);
  const [publishedVer] = skill.publishedVersion
    ? await ctx.db
        .select()
        .from(skillVersions)
        .where(
          and(
            eq(skillVersions.skillId, skill.id),
            eq(skillVersions.version, skill.publishedVersion),
          ),
        )
        .limit(1)
    : [];

  // Keep read & patch/edit versions consistent:
  // If latest version is a pending draft visible to its author or admin, return latest version so
  // subsequent patch(expectedVersion) aligns seamlessly; otherwise return published version.
  const canSeeLatestDraft =
    latestVer?.status === 'draft' &&
    (isAdmin || latestVer.createdByUserId === auth.userId || skill.ownerUserId === auth.userId);

  const activeVer = canSeeLatestDraft ? latestVer : publishedVer ?? (canSeeLatestDraft ? latestVer : null);
  if (!activeVer) {
    return fail('skill_not_published', 'This skill has no published version visible to you.');
  }

  if (publishedVer && activeVer.version === publishedVer.version) {
    await ctx.db
      .update(skills)
      .set({ useCount: sql`${skills.useCount} + 1`, lastUsedAt: new Date() })
      .where(eq(skills.id, skill.id));
  }

  return ok({
    ok: true,
    kind: 'skill',
    action: 'read',
    id: skill.id,
    slug: skill.slug,
    name: activeVer.name,
    description: activeVer.description,
    content: activeVer.content,
    scope: externalScope(skill.departmentId),
    departmentId: skill.departmentId,
    version: activeVer.version,
    currentVersion: skill.currentVersion,
    publishedVersion: skill.publishedVersion,
    status: activeVer.status,
    hasPendingDraft: latestVer?.status === 'draft',
    enforcementMode: activeVer.enforcementMode,
    targetAgents: activeVer.targetAgents,
    domains: activeVer.learning?.domains ?? [],
    tags: activeVer.learning?.tags ?? [],
    actions: activeVer.learning?.actions ?? [],
    bundleHash: activeVer.bundleHash ?? createLegacySingleFileBundle(activeVer.content, activeVer.contentHash).bundleHash,
    fileCount: activeVer.fileCount ?? 1,
    containsScripts: Boolean(activeVer.containsScripts),
    scriptCount: activeVer.scriptCount ?? 0,
    subSkills: activeVer.subSkills ?? [],
    requires: activeVer.requires ?? [],
  });
}

async function handleCreate(
  actor: TeamKnowledgeActorContext,
  input: TeamSkillInput,
): Promise<ServiceToolOutcome> {
  const { ctx, auth, role, sessionContext, selectedDomain } = actor;
  if (!hasMinimumRole(role, 'member')) {
    return fail('forbidden', 'Viewers cannot create team skills.');
  }

  const rawName = input.name?.trim() ?? '';
  const rawDesc = input.description?.trim() ?? '';
  const rawContent = input.content?.trim() ?? '';
  if (!rawName || !rawDesc || !rawContent) {
    return fail('missing_fields', 'name, description, and content are required for action="create".');
  }

  const resolvedScope = await resolveSkillWriteScope(actor, input);
  if (!resolvedScope.ok) return resolvedScope.outcome;

  const teamSettings = await getTeamSettings(ctx.db, auth.teamId);
  const acc: SanitizedAcc = { findings: [], count: 0, types: new Set() };
  const name = sanitizeText(rawName, teamSettings.allowedEmailDomains, acc).trim();
  const description = sanitizeText(rawDesc, teamSettings.allowedEmailDomains, acc).trim();
  const content = sanitizeText(rawContent, teamSettings.allowedEmailDomains, acc).trim();
  const domainsInput = sanitizeList(input.domains, teamSettings.allowedEmailDomains, acc);
  const sanitizedSelectedDomain = selectedDomain
    ? sanitizeText(selectedDomain, teamSettings.allowedEmailDomains, acc).trim()
    : '';
  if (
    sanitizedSelectedDomain &&
    !domainsInput.some((d) => d.toLowerCase() === sanitizedSelectedDomain.toLowerCase())
  ) {
    domainsInput.push(sanitizedSelectedDomain);
  }
  const tagsInput = sanitizeList(input.tags, teamSettings.allowedEmailDomains, acc);
  const actionsInput = sanitizeList(input.actions, teamSettings.allowedEmailDomains, acc);
  const sanitizedReason = input.reason?.trim()
    ? sanitizeText(input.reason.trim(), teamSettings.allowedEmailDomains, acc).trim()
    : '';

  if (acc.findings.length > 0) {
    return fail(
      'secret_scan_failed',
      'Blocked sensitive credentials, prompt-injection patterns, or invisible control characters.',
      { findings: acc.findings },
    );
  }

  const slug = (input.slug?.trim().toLowerCase() || deriveSlug(name)).slice(0, 64);
  if (!SKILL_SLUG_REGEX.test(slug)) {
    return fail(
      'invalid_slug',
      `Slug "${slug}" must be lowercase kebab-case matching ${SKILL_SLUG_REGEX.source}.`,
    );
  }
  const slugFindings = scanKnowledgeSecrets(slug, { mode: 'plain' });
  if (slugFindings.length > 0) {
    return fail(
      'secret_scan_failed',
      'Blocked sensitive credentials, prompt-injection patterns, or invisible control characters.',
      { findings: slugFindings },
    );
  }

  // Name, description, and content already passed `sanitizeKnowledgeText` above;
  // skip redundant L0 secret re-scanning inside the deterministic structure gate.
  const gateReport = runDeterministicGate(
    { slug, name, description, content },
    actor.locale,
    { precomputedSecretFindings: [] },
  );
  if (!gateReport.passed) {
    return fail(
      gateReport.secretScanPassed ? 'structure_gate_failed' : 'secret_scan_failed',
      gateReport.secretScanPassed
        ? 'Skill content failed structure checks (needs heading, actionable steps, and >= 60 chars).'
        : 'Skill content failed secret scan.',
      { gateReport },
    );
  }

  const enforcementMode: SkillEnforcementMode = input.enforcementMode ?? 'optional';
  const targetAgents: AgentKind[] =
    input.targetAgents?.length ? Array.from(new Set(input.targetAgents)) : DEFAULT_TARGET_AGENTS;
  const isAdmin = hasMinimumRole(role, 'admin');
  const reviewReasons = computeSkillReviewReasons({
    content,
    enforcementMode,
    departmentId: resolvedScope.departmentId,
    isAdmin,
    requireAdminReviewForCompanySkills: teamSettings.requireAdminReviewForCompanySkills,
    source: input.source,
  });
  const shouldPublish = reviewReasons.length === 0;
  const labels = await normalizeKnowledge(ctx.db, auth.teamId, {
    domains: domainsInput,
    tags: tagsInput,
    actions: actionsInput,
  });
  const learning = {
    ...labels,
    memoryIds: [] as string[],
    feedbackIds: [] as string[],
    mergeVersions: {} as Record<string, number>,
    trigger: 'reusable_workflow' as const,
    reason: sanitizedReason || `Created via tboat-skill (${input.source ?? 'autonomous'})`,
  };
  const parsedRequires = parseSkillRequiresFromFrontmatter(content);
  if (parsedRequires.invalid.length > 0) {
    return fail(
      'bundle_validation_failed',
      `Invalid requires declaration(s) in SKILL.md frontmatter: ${parsedRequires.invalid.join(', ')}`,
    );
  }
  let validatedRoot: ReturnType<typeof validateRootSkillMarkdownContent>;
  try {
    validatedRoot = validateRootSkillMarkdownContent(content);
  } catch (err) {
    if (err instanceof SkillBundleError) {
      return fail(err.errorCode, err.message, err.payload);
    }
    throw err;
  }
  const { contentBuf, contentHash, rootFile } = validatedRoot;
  const bundleHash = computeBundleHash([rootFile]);
  const embeddingJson = await computeSkillEmbedding({
    name,
    description,
    content,
    domains: labels.domains,
    tags: labels.tags,
    actions: labels.actions,
  });
  const now = new Date();

  try {
    const txResult = await ctx.db.transaction(async (tx) => {
      await lockSkillCatalog(tx, auth.teamId);

      // Check ONLY active skills (partial unique index WHERE status = 'active' allows reusing deprecated slugs!)
      const [existingActive] = await tx
        .select({ id: skills.id, slug: skills.slug, currentVersion: skills.currentVersion })
        .from(skills)
        .where(
          and(
            eq(skills.teamId, auth.teamId),
            eq(skills.slug, slug),
            eq(skills.status, 'active'),
          ),
        )
        .limit(1);

      if (existingActive) {
        return { conflict: existingActive } as const;
      }

      await validateSkillRequires(tx, {
        teamId: auth.teamId,
        skillSlug: slug,
        skillScope: 'team',
        departmentId: resolvedScope.departmentId,
        actorUserId: auth.userId,
        requires: parsedRequires.requires,
        mode: shouldPublish ? 'publish' : 'draft',
      });

      await ensureBundleBlobsPersisted(
        tx,
        auth.teamId,
        auth.userId,
        new Map([[contentHash, { content: contentBuf, isText: true, mimeType: 'text/markdown' }]]),
      );

      const [createdSkill] = await tx
        .insert(skills)
        .values({
          id: newId(),
          teamId: auth.teamId,
          ownerUserId: auth.userId,
          scope: 'team',
          departmentId: resolvedScope.departmentId,
          slug,
          name,
          description,
          enforcementMode,
          targetAgents,
          status: 'active',
          currentVersion: 1,
          publishedVersion: shouldPublish ? 1 : null,
          content: shouldPublish ? content : null,
          contentHash: shouldPublish ? contentHash : null,
          bundleHash: shouldPublish ? bundleHash : null,
          fileCount: 1,
          totalSizeBytes: shouldPublish ? contentBuf.byteLength : 0,
          containsScripts: false,
          scriptCount: 0,
          subSkills: [],
          requires: shouldPublish ? parsedRequires.requires : [],
          embeddingJson,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const [createdVersion] = await tx
        .insert(skillVersions)
        .values({
          id: newId(),
          teamId: auth.teamId,
          skillId: createdSkill.id,
          version: 1,
          baseVersion: 0,
          decision: 'create',
          status: shouldPublish ? 'published' : 'draft',
          name,
          description,
          content,
          contentHash,
          bundleHash,
          bundleFiles: [rootFile],
          fileCount: 1,
          totalSizeBytes: contentBuf.byteLength,
          containsScripts: false,
          scriptCount: 0,
          subSkills: [],
          requires: parsedRequires.requires,
          targetAgents,
          enforcementMode,
          sourceSessionId: sessionContext?.id ?? null,
          sourceNodeId: auth.nodeId ?? null,
          mergedSkillIds: [],
          createdByUserId: auth.userId,
          reviewedByUserId: shouldPublish ? auth.userId : null,
          publishedAt: shouldPublish ? now : null,
          changeSummary: sanitizedReason || 'Created via tboat-skill',
          gateReport,
          learning,
          createdAt: now,
        })
        .returning();

      await insertSkillVersionFiles(tx, auth.teamId, createdVersion.id, [rootFile]);

      await writeAuditLog(tx, {
        teamId: auth.teamId,
        actorUserId: auth.userId,
        actorNodeId: auth.nodeId,
        action: shouldPublish ? 'skill.created_and_published' : 'skill.draft_created',
        resourceType: 'skill',
        resourceId: createdSkill.id,
        metadata: {
          slug: createdSkill.slug,
          scope: externalScope(createdSkill.departmentId),
          departmentId: createdSkill.departmentId,
          enforcementMode,
          version: 1,
          status: createdVersion.status,
          reviewReasons,
        },
      });

      return { conflict: null, skill: createdSkill, version: createdVersion } as const;
    });

    if (txResult.conflict) {
      return fail(
        'slug_already_exists',
        `Active skill "${slug}" already exists (v${txResult.conflict.currentVersion}). Use action="patch" or action="edit" with expectedVersion.`,
        { existingSkillId: txResult.conflict.id, currentVersion: txResult.conflict.currentVersion },
      );
    }

    return ok({
      ok: true,
      kind: 'skill',
      action: 'create',
      id: txResult.skill.id,
      slug: txResult.skill.slug,
      name: txResult.version.name,
      version: txResult.version.version,
      previousVersion: null,
      scope: externalScope(txResult.skill.departmentId),
      departmentId: txResult.skill.departmentId,
      status: txResult.version.status,
      targetAgents: txResult.version.targetAgents,
      undoable: true,
      ...(reviewReasons.length > 0 ? { reviewReasons } : {}),
      piiGeneralized: { count: acc.count, types: Array.from(acc.types) },
    });
  } catch (err) {
    if (err instanceof SkillBundleError) {
      return fail(err.errorCode, err.message, err.payload);
    }
    throw err;
  }
}

async function handleUpdateSkill(
  actor: TeamKnowledgeActorContext,
  input: TeamSkillInput,
  action: 'patch' | 'edit' | 'mark_deprecated',
): Promise<ServiceToolOutcome> {
  const { ctx, auth, role, sessionContext } = actor;
  if (!hasMinimumRole(role, 'member')) {
    return fail('forbidden', 'Viewers cannot modify team skills.');
  }
  if (!input.id?.trim() && !input.slug?.trim()) {
    return fail('missing_identifier', `Provide id or slug for action="${action}".`);
  }
  if (
    typeof input.expectedVersion !== 'number' ||
    !Number.isInteger(input.expectedVersion) ||
    input.expectedVersion < 1
  ) {
    return fail(
      'expected_version_required',
      `expectedVersion (positive integer) is mandatory for action="${action}". Call action="read" first.`,
    );
  }

  const skill = await locateActiveSkill(actor, input);
  if (!skill) {
    return fail('skill_not_found', 'Active skill not found.');
  }
  const access = await canAccessSkillRow(actor, skill);
  if (!access.allowed) {
    return fail(access.error!, access.message!);
  }

  const isAdmin = hasMinimumRole(role, 'admin');

  if (action === 'mark_deprecated') {
    const authorCanDeprecate =
      skill.ownerUserId === auth.userId && skill.enforcementMode === 'optional';
    if (!isAdmin && !authorCanDeprecate) {
      return fail(
        'forbidden',
        'Only team admins or the author of an optional skill may deprecate it.',
      );
    }

    const teamSettings = await getTeamSettings(ctx.db, auth.teamId);
    const reasonAcc: SanitizedAcc = { findings: [], count: 0, types: new Set() };
    const sanitizedReason = input.reason?.trim()
      ? sanitizeText(input.reason.trim(), teamSettings.allowedEmailDomains, reasonAcc).trim()
      : '';
    if (reasonAcc.findings.length > 0) {
      return fail(
        'secret_scan_failed',
        'Blocked sensitive credentials, prompt-injection patterns, or invisible control characters.',
        { findings: reasonAcc.findings },
      );
    }

    const txOutcome = await ctx.db.transaction(async (tx) => {
      await lockSkillCatalog(tx, auth.teamId);
      const [fresh] = await tx
        .select()
        .from(skills)
        .where(and(eq(skills.id, skill.id), eq(skills.status, 'active')))
        .for('update');
      if (!fresh) return { error: 'skill_not_found' as const };
      const [latest] = await tx
        .select()
        .from(skillVersions)
        .where(and(eq(skillVersions.skillId, fresh.id), eq(skillVersions.version, fresh.currentVersion)))
        .limit(1);
      const canManageDraft =
        isAdmin || latest?.createdByUserId === auth.userId || fresh.ownerUserId === auth.userId;
      if (fresh.publishedVersion === null && !canManageDraft) {
        return { error: 'skill_not_found' as const };
      }
      if (latest?.status === 'draft' && !canManageDraft) {
        return { error: 'pending_draft_conflict' as const };
      }
      if (input.expectedVersion !== fresh.currentVersion) {
        const [expected] = await tx
          .select()
          .from(skillVersions)
          .where(and(eq(skillVersions.skillId, fresh.id), eq(skillVersions.version, input.expectedVersion!)))
          .limit(1);
        return {
          error: 'version_conflict' as const,
          currentVersion: fresh.currentVersion,
          latestContent: latest?.content ?? fresh.content ?? '',
          expectedContent: expected?.content ?? null,
        };
      }

      const now = new Date();
      // Supersede any pending draft versions so deprecated skills never leave orphan review queue items.
      await tx
        .update(skillVersions)
        .set({ status: 'superseded' })
        .where(and(eq(skillVersions.skillId, fresh.id), eq(skillVersions.status, 'draft')));

      const [deprecated] = await tx
        .update(skills)
        .set({ status: 'deprecated', urgentSyncAt: now, updatedAt: now })
        .where(eq(skills.id, fresh.id))
        .returning();

      await writeAuditLog(tx, {
        teamId: auth.teamId,
        actorUserId: auth.userId,
        actorNodeId: auth.nodeId,
        action: 'skill.deprecated',
        resourceType: 'skill',
        resourceId: fresh.id,
        metadata: {
          slug: fresh.slug,
          scope: externalScope(fresh.departmentId),
          reason: sanitizedReason || 'Deprecated via tboat-skill',
        },
      });
      return { error: null, skill: deprecated };
    });

    if (txOutcome.error === 'skill_not_found') {
      return fail('skill_not_found', 'Active skill not found.');
    }
    if (txOutcome.error === 'pending_draft_conflict') {
      return fail(
        'pending_draft_conflict',
        'A pending draft by another author is awaiting admin review; wait for review before deprecating this skill.',
      );
    }
    if (txOutcome.error === 'version_conflict') {
      return fail(
        'version_conflict',
        `Version conflict: expected v${input.expectedVersion}, current version is v${txOutcome.currentVersion}.`,
        {
          currentVersion: txOutcome.currentVersion,
          latestContent: txOutcome.latestContent,
          diffSinceExpected: buildCompactLineDiff(
            txOutcome.expectedContent,
            txOutcome.latestContent,
          ),
        },
      );
    }

    return ok({
      ok: true,
      kind: 'skill',
      action: 'mark_deprecated',
      id: txOutcome.skill.id,
      slug: txOutcome.skill.slug,
      name: txOutcome.skill.name,
      version: txOutcome.skill.currentVersion,
      previousVersion: txOutcome.skill.currentVersion,
      scope: externalScope(txOutcome.skill.departmentId),
      departmentId: txOutcome.skill.departmentId,
      status: 'deprecated',
      undoable: true,
    });
  }

  // patch | edit
  const teamSettings = await getTeamSettings(ctx.db, auth.teamId);

  return ctx.db.transaction(async (tx) => {
    await lockSkillCatalog(tx, auth.teamId);
    const [fresh] = await tx
      .select()
      .from(skills)
      .where(and(eq(skills.id, skill.id), eq(skills.status, 'active')))
      .for('update');
    if (!fresh) {
      return fail('skill_not_found', 'Active skill not found.');
    }

    const [latestVer] = await tx
      .select()
      .from(skillVersions)
      .where(
        and(
          eq(skillVersions.skillId, fresh.id),
          eq(skillVersions.version, fresh.currentVersion),
        ),
      )
      .limit(1);
    if (!latestVer) {
      return fail('skill_version_not_found', 'Current skill version not found.');
    }

    // Prevent non-author non-admins from leaking, overwriting, or auto-publishing another user's pending draft.
    const canManageDraft =
      isAdmin ||
      latestVer.createdByUserId === auth.userId ||
      fresh.ownerUserId === auth.userId;
    if (fresh.publishedVersion === null && !canManageDraft) {
      return fail('skill_not_found', 'Active skill not found.');
    }
    if (latestVer.status === 'draft' && !canManageDraft) {
      return fail(
        'pending_draft_conflict',
        'A pending draft by another author is awaiting admin review; wait for review before editing this skill.',
      );
    }

    if (input.expectedVersion !== fresh.currentVersion) {
      const [expectedVer] = await tx
        .select({ content: skillVersions.content })
        .from(skillVersions)
        .where(
          and(
            eq(skillVersions.skillId, fresh.id),
            eq(skillVersions.version, input.expectedVersion!),
          ),
        )
        .limit(1);
      return fail(
        'version_conflict',
        `Version conflict: expected v${input.expectedVersion}, current version is v${fresh.currentVersion}. Merge against latestContent and retry.`,
        {
          id: fresh.id,
          slug: fresh.slug,
          currentVersion: fresh.currentVersion,
          latestContent: latestVer.content,
          diffSinceExpected: buildCompactLineDiff(
            expectedVer?.content ?? null,
            latestVer.content,
          ),
        },
      );
    }

    let nextRawContent = latestVer.content;
    if (action === 'patch') {
      if (input.oldText !== undefined) {
        if (input.newText === undefined) {
          return fail('missing_new_text', 'newText is required when oldText is provided.');
        }
        const matches = countOccurrences(latestVer.content, input.oldText);
        if (matches === 0) {
          return fail('old_text_not_found', 'oldText was not found in latest skill content.', {
            currentVersion: fresh.currentVersion,
            latestContent: latestVer.content,
          });
        }
        if (matches > 1) {
          return fail(
            'old_text_ambiguous',
            `oldText matched ${matches} places; provide more surrounding context.`,
          );
        }
        nextRawContent = latestVer.content.replace(input.oldText, () => input.newText!);
      } else if (
        input.name === undefined &&
        input.description === undefined &&
        input.domains === undefined &&
        input.tags === undefined &&
        input.actions === undefined
      ) {
        return fail('missing_patch_fields', 'Provide oldText/newText or metadata fields to patch.');
      }
    } else {
      if (!input.content?.trim()) {
        return fail('missing_content', 'content is required for action="edit".');
      }
      nextRawContent = input.content.trim();
    }

    const acc: SanitizedAcc = { findings: [], count: 0, types: new Set() };
    const nextName = sanitizeText(
      input.name?.trim() ?? latestVer.name,
      teamSettings.allowedEmailDomains,
      acc,
    ).trim();
    const nextDescription = sanitizeText(
      input.description?.trim() ?? latestVer.description,
      teamSettings.allowedEmailDomains,
      acc,
    ).trim();
    const nextContent = sanitizeText(
      nextRawContent,
      teamSettings.allowedEmailDomains,
      acc,
    ).trim();
    const nextDomains =
      input.domains !== undefined
        ? sanitizeList(input.domains, teamSettings.allowedEmailDomains, acc)
        : latestVer.learning?.domains ?? [];
    const nextTags =
      input.tags !== undefined
        ? sanitizeList(input.tags, teamSettings.allowedEmailDomains, acc)
        : latestVer.learning?.tags ?? [];
    const nextActions =
      input.actions !== undefined
        ? sanitizeList(input.actions, teamSettings.allowedEmailDomains, acc)
        : latestVer.learning?.actions ?? [];
    const sanitizedReason = input.reason?.trim()
      ? sanitizeText(input.reason.trim(), teamSettings.allowedEmailDomains, acc).trim()
      : '';

    if (acc.findings.length > 0) {
      return fail(
        'secret_scan_failed',
        'Blocked sensitive credentials, prompt-injection patterns, or invisible control characters.',
        { findings: acc.findings },
      );
    }

    // Fields already passed `sanitizeKnowledgeText` above; skip redundant L0 re-scanning.
    const gateReport = runDeterministicGate(
      { slug: fresh.slug, name: nextName, description: nextDescription, content: nextContent },
      actor.locale,
      { precomputedSecretFindings: [] },
    );
    if (!gateReport.passed) {
      return fail(
        gateReport.secretScanPassed ? 'structure_gate_failed' : 'secret_scan_failed',
        gateReport.secretScanPassed
          ? 'Updated skill content failed structure gate checks.'
          : 'Updated skill content failed secret scan.',
        { gateReport },
      );
    }

    const effectiveCurrentEnforcement: SkillEnforcementMode =
      fresh.enforcementMode === 'mandatory' || latestVer.enforcementMode === 'mandatory'
        ? 'mandatory'
        : latestVer.enforcementMode;
    if (!isAdmin && effectiveCurrentEnforcement === 'mandatory' && input.enforcementMode === 'optional') {
      return fail(
        'forbidden',
        'Only team admins can downgrade a mandatory skill to optional.',
      );
    }
    const nextEnforcement: SkillEnforcementMode = input.enforcementMode ?? effectiveCurrentEnforcement;
    const nextTargetAgents = input.targetAgents?.length
      ? Array.from(new Set(input.targetAgents))
      : latestVer.targetAgents.length
        ? latestVer.targetAgents
        : DEFAULT_TARGET_AGENTS;

    const prevBundle = resolveVersionBundleSnapshot(latestVer);
    const otherBundleFiles = prevBundle.files.filter((f) => f.path !== SKILL_BUNDLE_ENTRY_PATH);
    const otherBundleSizeBytes = otherBundleFiles.reduce((accSize, f) => accSize + f.size, 0);
    let validatedRoot: ReturnType<typeof validateRootSkillMarkdownContent>;
    try {
      validatedRoot = validateRootSkillMarkdownContent(nextContent, otherBundleSizeBytes);
    } catch (err) {
      if (err instanceof SkillBundleError) {
        return fail(err.errorCode, err.message, err.payload);
      }
      throw err;
    }

    const parsedNextRequires = parseSkillRequiresFromFrontmatter(nextContent);
    if (parsedNextRequires.invalid.length > 0) {
      return fail(
        'bundle_validation_failed',
        `Invalid requires declaration(s) in SKILL.md frontmatter: ${parsedNextRequires.invalid.join(', ')}`,
      );
    }
    const prevFrontmatterHasRequires = hasFrontmatterRequiresKey(latestVer.content);
    const nextFrontmatterHasRequires = hasFrontmatterRequiresKey(nextContent);
    const frontmatterRequiresChanged =
      prevFrontmatterHasRequires !== nextFrontmatterHasRequires ||
      !sameSkillDependencies(
        parseSkillRequiresFromFrontmatter(latestVer.content).requires,
        parsedNextRequires.requires,
      );
    const effectiveRequires = frontmatterRequiresChanged
      ? parsedNextRequires.requires
      : prevBundle.requires;

    const reviewReasons = computeSkillReviewReasons({
      content: nextContent,
      enforcementMode: nextEnforcement,
      departmentId: fresh.departmentId,
      isAdmin,
      requireAdminReviewForCompanySkills: teamSettings.requireAdminReviewForCompanySkills,
      source: input.source,
      containsScripts: prevBundle.containsScripts,
      scriptCount: prevBundle.scriptCount,
      requireAdminReviewForScriptSkills: teamSettings.requireAdminReviewForScriptSkills,
    });
    const shouldPublish = reviewReasons.length === 0;
    try {
      await validateSkillRequires(tx, {
        teamId: auth.teamId,
        skillSlug: fresh.slug,
        skillScope: fresh.scope,
        departmentId: fresh.departmentId,
        actorUserId: auth.userId,
        requires: effectiveRequires,
        mode: shouldPublish ? 'publish' : 'draft',
      });
    } catch (err) {
      if (err instanceof SkillBundleError) {
        return fail(err.errorCode, err.message, err.payload);
      }
      throw err;
    }

    const labels = await normalizeKnowledge(tx, auth.teamId, {
      domains: nextDomains,
      tags: nextTags,
      actions: nextActions,
    });
    const learning = {
      ...(latestVer.learning ?? {
        memoryIds: [],
        feedbackIds: [],
        mergeVersions: {},
        trigger: 'improvement' as const,
        reason: sanitizedReason || `${action} via tboat-skill`,
      }),
      ...labels,
      reason: sanitizedReason || latestVer.learning?.reason || `${action} via tboat-skill`,
    };
    const {
      contentBuf: nextContentBuf,
      contentHash,
      rootFile: updatedRootFile,
    } = validatedRoot;
    const nextBundleFiles: SkillBundleFile[] = [
      updatedRootFile,
      ...otherBundleFiles,
    ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const nextBundleHash = computeBundleHash(nextBundleFiles);
    const nextTotalSizeBytes = nextBundleFiles.reduce((accSize, f) => accSize + f.size, 0);

    await ensureBundleBlobsPersisted(
      tx,
      auth.teamId,
      auth.userId,
      new Map([[contentHash, { content: nextContentBuf, isText: true, mimeType: 'text/markdown' }]]),
    );

    const embeddingJson = await computeSkillEmbedding({
      name: nextName,
      description: nextDescription,
      content: nextContent,
      domains: labels.domains,
      tags: labels.tags,
      actions: labels.actions,
    });
    const now = new Date();
    const nextVersion = fresh.currentVersion + 1;

    // Rolling draft: atomically supersede any prior pending draft so drafts never deadlock!
    await tx
      .update(skillVersions)
      .set({ status: 'superseded' })
      .where(and(eq(skillVersions.skillId, fresh.id), eq(skillVersions.status, 'draft')));

    if (shouldPublish) {
      await tx
        .update(skillVersions)
        .set({ status: 'superseded' })
        .where(and(eq(skillVersions.skillId, fresh.id), eq(skillVersions.status, 'published')));
    }

    const [createdVer] = await tx
      .insert(skillVersions)
      .values({
        id: newId(),
        teamId: auth.teamId,
        skillId: fresh.id,
        version: nextVersion,
        baseVersion: fresh.currentVersion,
        decision: 'update',
        status: shouldPublish ? 'published' : 'draft',
        name: nextName,
        description: nextDescription,
        content: nextContent,
        contentHash,
        bundleHash: nextBundleHash,
        bundleFiles: nextBundleFiles,
        fileCount: nextBundleFiles.length,
        totalSizeBytes: nextTotalSizeBytes,
        containsScripts: prevBundle.containsScripts,
        scriptCount: prevBundle.scriptCount,
        subSkills: prevBundle.subSkills,
        requires: effectiveRequires,
        targetAgents: nextTargetAgents,
        enforcementMode: nextEnforcement,
        sourceSessionId: sessionContext?.id ?? null,
        sourceNodeId: auth.nodeId ?? null,
        mergedSkillIds: [],
        createdByUserId: auth.userId,
        reviewedByUserId: shouldPublish ? auth.userId : null,
        publishedAt: shouldPublish ? now : null,
        changeSummary: sanitizedReason || `${action} via tboat-skill`,
        gateReport,
        learning,
        createdAt: now,
      })
      .returning();

    await insertSkillVersionFiles(tx, auth.teamId, createdVer.id, nextBundleFiles);

    const [updatedSkill] = await tx
      .update(skills)
      .set({
        currentVersion: nextVersion,
        updatedAt: now,
        ...(shouldPublish
          ? {
              name: nextName,
              description: nextDescription,
              content: nextContent,
              contentHash,
              bundleHash: nextBundleHash,
              fileCount: nextBundleFiles.length,
              totalSizeBytes: nextTotalSizeBytes,
              containsScripts: prevBundle.containsScripts,
              scriptCount: prevBundle.scriptCount,
              subSkills: prevBundle.subSkills,
              requires: effectiveRequires,
              enforcementMode: nextEnforcement,
              targetAgents: nextTargetAgents,
              publishedVersion: nextVersion,
              embeddingJson,
              urgentSyncAt: null,
            }
          : {}),
      })
      .where(eq(skills.id, fresh.id))
      .returning();

    await writeAuditLog(tx, {
      teamId: auth.teamId,
      actorUserId: auth.userId,
      actorNodeId: auth.nodeId,
      action: shouldPublish ? `skill.${action}_published` : `skill.${action}_draft`,
      resourceType: 'skill',
      resourceId: fresh.id,
      metadata: {
        slug: fresh.slug,
        scope: externalScope(fresh.departmentId),
        enforcementMode: nextEnforcement,
        version: nextVersion,
        previousVersion: fresh.currentVersion,
        status: createdVer.status,
        reviewReasons,
      },
    });

    return ok({
      ok: true,
      kind: 'skill',
      action,
      id: updatedSkill.id,
      slug: updatedSkill.slug,
      name: createdVer.name,
      version: createdVer.version,
      previousVersion: fresh.currentVersion,
      scope: externalScope(updatedSkill.departmentId),
      departmentId: updatedSkill.departmentId,
      status: createdVer.status,
      targetAgents: createdVer.targetAgents,
      undoable: true,
      ...(reviewReasons.length > 0 ? { reviewReasons } : {}),
      piiGeneralized: { count: acc.count, types: Array.from(acc.types) },
    });
  });
}

export async function executeTeamSkillAction(
  actor: TeamKnowledgeActorContext,
  input: TeamSkillInput,
): Promise<ServiceToolOutcome> {
  const action = input.action.trim().toLowerCase();
  if (action === 'delete' || action === 'remove') {
    return fail(
      'hard_delete_removed',
      'MCP hard deletion is removed. Use action="mark_deprecated" or deprecate/rollback in the UI.',
    );
  }
  switch (action) {
    case 'search':
      return handleSearch(actor, input);
    case 'read':
      return handleRead(actor, input);
    case 'create':
      return handleCreate(actor, input);
    case 'patch':
    case 'edit':
    case 'mark_deprecated':
      return handleUpdateSkill(actor, input, action);
    default:
      return fail(
        'invalid_action',
        `Unsupported skill action "${input.action}". Use search, read, create, patch, edit, or mark_deprecated.`,
      );
  }
}

export { skillVisibilityActor };
