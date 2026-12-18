import { appliesToCheckout } from './memory-sources.js';
import { and, eq, getTableColumns, gt, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { DEFAULT_LOCALE, SkillLearningInputSchema, scanKnowledgeSecrets } from '@tboat/protocol';
import type {
  Skill, SkillInsights, SkillOutcomeReport, SkillVersion,
} from '@tboat/protocol';
import { memories, memoryEvidence, skills, skillUsages, skillVersions } from '../db/schema.js';
import { AppError } from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';
import { newId } from '../lib/crypto.js';
import { serializeMemory } from '../lib/serializers.js';
import { visibleMemoryFilter } from './memory-search.js';
import {
  publishedVersion, skillAnswerFingerprint, skillDependenciesValid,
  skillDependencyChanged, supportedAnswer, visibleSkillFilter,
} from './skill-access.js';
import { skillVersionConflict, submitSkillDraft } from './skill-drafts.js';

type Answer = typeof memories.$inferSelect & { fingerprint: string };
type Version = Pick<SkillVersion, 'id' | 'version' | 'learning'>;

export interface SkillContext {
  teamId: string;
  userId: string;
  contextKey: string;
  groupSessionId: string | null;
  projectId: string | null;
  privateAllowed: boolean;
  allowDepartmentSkills?: boolean;
  allProjects?: boolean;
  nodeId?: string | null;
}

// A future replacement keeps the stable ID. Until its effective date, the historical
// answer covering today is still the one to use. No withdrawn or unverified claims.
async function answersFor(ctx: ServerContext, ids: string[], actor?: SkillContext) {
  const answers = new Map<string, Answer>();
  if (!ids.length) return answers;
  const now = new Date();
  const visible = actor ? await visibleMemoryFilter(ctx, { ...actor, task: true }) : undefined;
  const rows = await ctx.db.select({ ...getTableColumns(memories), fingerprint: skillAnswerFingerprint })
    .from(memories).where(and(
      visible, supportedAnswer,
      or(and(inArray(memories.id, ids), eq(memories.status, 'active')),
        and(inArray(memories.supersededById, ids), eq(memories.status, 'superseded'), gt(memories.validUntil, now))),
    ));
  for (const row of rows) {
    const key = row.status === 'superseded' ? row.supersededById! : row.id;
    if (!answers.has(key) || row.status === 'active') answers.set(key, row);
  }
  return answers;
}

async function insightsFor(ctx: ServerContext, versions: Version[]) {
  const byId = new Map<string, SkillInsights>();
  if (!versions.length) return byId;
  const u = skillUsages;
  const ids = [...new Set(versions.flatMap(v => v.learning?.memoryIds ?? []))];
  const [answers, stats] = await Promise.all([
    answersFor(ctx, ids),
    ctx.db.select({
      id: u.skillVersionId,
      uses: sql<number>`count(*)::int`,
      successful: sql<number>`count(*) filter (where ${u.outcome} = 'succeeded')::int`,
      failures: sql<number>`count(*) filter (where ${u.outcome} = 'failed')::int`,
      corrections: sql<number>`count(*) filter (where ${u.outcome} = 'corrected')::int`,
      unverified: sql<number>`count(*) filter (where ${u.outcome} = 'unverified')::int`,
      last: sql<Date>`max(${u.appliedAt})`.mapWith(u.appliedAt),
    }).from(u).where(and(inArray(u.skillVersionId, versions.map(v => v.id)), isNotNull(u.outcome)))
      .groupBy(u.skillVersionId),
  ]);
  const results = new Map(stats.map(s => [s.id, s]));
  for (const v of versions) {
    const s = results.get(v.id);
    const changedMemoryIds = (v.learning?.memoryIds ?? []).filter(id => {
      const row = answers.get(id);
      return !row || row.fingerprint !== v.learning?.memoryFingerprints?.[id];
    });
    byId.set(v.id, {
      version: v.version, uses: s?.uses ?? 0, successful: s?.successful ?? 0, failures: s?.failures ?? 0,
      corrections: s?.corrections ?? 0, unverified: s?.unverified ?? 0, lastAppliedAt: s?.last?.toISOString() ?? null,
      changedMemoryIds, needsReview: Boolean(changedMemoryIds.length || s?.failures || s?.corrections),
    });
  }
  return byId;
}

export async function attachVersionInsights(ctx: ServerContext, versions: SkillVersion[]): Promise<SkillVersion[]> {
  const info = await insightsFor(ctx, versions);
  return versions.map(v => ({ ...v, insights: info.get(v.id) }));
}

export async function attachSkillInsights(ctx: ServerContext, list: Skill[]): Promise<Skill[]> {
  const ids = list.filter(s => s.publishedVersion).map(s => s.id);
  if (!ids.length) return list;
  const v = skillVersions;
  const versions = await ctx.db.select({ skillId: v.skillId, id: v.id, version: v.version, learning: v.learning })
    .from(v).innerJoin(skills, and(eq(skills.id, v.skillId), eq(skills.publishedVersion, v.version)))
    .where(inArray(v.skillId, ids));
  const bySkill = new Map(versions.map(item => [item.skillId, item]));
  const info = await insightsFor(ctx, versions);
  return list.map(s => {
    const version = bySkill.get(s.id);
    return version && version.version === s.publishedVersion
      ? { ...s, learning: version.learning, insights: info.get(version.id) } : s;
  });
}

export async function readSkillContext(ctx: ServerContext, actor: SkillContext, skill: Skill, revision?: string) {
  const [v] = await ctx.db.select({
    id: skillVersions.id, learning: skillVersions.learning, valid: skillDependenciesValid,
  }).from(skills).innerJoin(skillVersions, publishedVersion).where(and(
      eq(skills.id, skill.id), eq(skillVersions.version, skill.publishedVersion!),
      eq(skills.status, 'active'), visibleSkillFilter(actor),
    ));
  if (!v) throw new AppError(409, 'version_conflict', '请重新读取已发布的版本');
  if (!v.valid) throw skillDependencyChanged();
  const ids = v.learning?.memoryIds ?? [];
  const u = skillUsages;
  const [answers, feedback] = await Promise.all([
    answersFor(ctx, ids, actor),
    ctx.db.select({ feedbackId: u.id, outcome: u.outcome, summary: u.summary }).from(u)
      .where(and(eq(u.skillVersionId, v.id), eq(u.actorUserId, actor.userId),
        eq(u.contextKey, actor.contextKey), isNotNull(u.outcome)))
      .orderBy(sql`${u.appliedAt} desc`).limit(5),
  ]);
  if (skill.scope === 'team' && ids.some(id => !answers.has(id) ||
      answers.get(id)!.fingerprint !== v.learning?.memoryFingerprints?.[id])) throw skillDependencyChanged();
  if ([...answers.values()].some(row => !appliesToCheckout(row, revision)))
    throw new AppError(409, 'checkout_mismatch', '请提供当前仓库与提交，不能跨版本套用流程');
  const evidence = answers.size ? await ctx.db.select({
    memoryId: memoryEvidence.memoryId, kind: memoryEvidence.kind, sourceId: memoryEvidence.sourceId,
    version: memoryEvidence.version, locator: memoryEvidence.locator,
  }).from(memoryEvidence).where(and(
    inArray(memoryEvidence.memoryId, [...answers.values()].map(a => a.id)),
    eq(memoryEvidence.verified, true), isNull(memoryEvidence.withdrawnAt), isNull(memoryEvidence.retiredAt),
    ne(memoryEvidence.relation, 'conflict'),
  )) : [];
  const usageId = newId();
  await ctx.db.insert(u).values({ id: usageId, teamId: actor.teamId, skillVersionId: v.id,
    actorUserId: actor.userId, contextKey: actor.contextKey });
  return {
    usageId, feedback,
    memories: [...answers].map(([referenceId, row]) => ({
      referenceId, ...serializeMemory(row),
      sources: evidence.filter(e => e.memoryId === row.id).slice(0, 3),
    })),
    unavailableMemoryIds: ids.filter(id => !answers.has(id)),
  };
}

export async function reportSkillOutcome(ctx: ServerContext, actor: SkillContext, report: SkillOutcomeReport) {
  if (scanKnowledgeSecrets(report.summary).length) throw new AppError(422, 'secret_scan_failed', '请移除反馈中的敏感信息');
  const u = skillUsages;
  const [event] = await ctx.db.update(u).set({
    outcome: report.outcome, summary: report.summary, appliedAt: sql`coalesce(${u.appliedAt}, now())`,
  }).where(and(eq(u.id, report.usageId), eq(u.actorUserId, actor.userId), eq(u.contextKey, actor.contextKey),
    // A usage receipt from before a department transfer does not retain access.
    inArray(u.skillVersionId, ctx.db.select({ id: skillVersions.id }).from(skillVersions)
      .innerJoin(skills, eq(skillVersions.skillId, skills.id)).where(visibleSkillFilter(actor))),
    // Replaying a report never counts twice. A later user correction supersedes the first assessment.
    report.outcome === 'corrected' ? undefined :
      or(isNull(u.outcome), eq(u.outcome, 'unverified'), eq(u.outcome, report.outcome)),
  )).returning({ feedbackId: u.id, outcome: u.outcome });
  if (!event) throw new AppError(409, 'invalid_usage', '仅可在原工作会话报告已读取的版本，已纠正的结果不能覆盖');
  return event;
}

// The model supplies labels only. Fetch the instructions, audience and provenance
// from the published version, then reuse the normal draft and review path.
export async function classifySkill(ctx: ServerContext, actor: SkillContext, input: {
  id: string; version: number; domains: string[]; tags: string[]; actions: string[];
}) {
  const [row] = await ctx.db.select({ skill: skills, published: skillVersions })
    .from(skills).innerJoin(skillVersions, and(
      eq(skillVersions.skillId, skills.id), eq(skillVersions.version, skills.publishedVersion),
    )).where(and(
      visibleSkillFilter(actor), eq(skills.id, input.id), eq(skills.status, 'active'),
      eq(skillVersions.status, 'published'),
    ));
  if (!row) throw new AppError(404, 'skill_not_found', '未找到当前可用的 Skill');
  const { skill, published } = row;
  if (published.version !== input.version) throw skillVersionConflict();
  const fields = SkillLearningInputSchema.pick({ domains: true, tags: true, actions: true }).parse(input);
  const previous = published.learning;
  const labels = {
    domains: previous?.domains.length ? previous.domains : fields.domains,
    tags: previous?.tags.length ? previous.tags : fields.tags,
    actions: previous?.actions?.length ? previous.actions : fields.actions ?? [],
  };
  if (!(['domains', 'tags', 'actions'] as const).some(key => !previous?.[key]?.length && labels[key].length))
    return { skillId: skill.id, version: published.version, status: published.status, unchanged: true };

  const changeSummary = '补充缺失的业务分类';
  const result = await submitSkillDraft(ctx, {
    teamId: actor.teamId, actorUserId: actor.userId, actorNodeId: actor.nodeId ?? null,
    locale: DEFAULT_LOCALE, automatic: true, classificationOnly: true,
    body: {
      targetSkillId: skill.id, baseVersion: skill.currentVersion, decision: 'update', mergeSourceSkillIds: [],
      scope: skill.scope, departmentId: skill.departmentId, slug: skill.slug, name: skill.name,
      description: skill.description, content: published.content, targetAgents: skill.targetAgents,
      enforcementMode: skill.enforcementMode, changeSummary,
      sourceSessionId: published.sourceSessionId, sourceTaskId: published.sourceTaskId,
      learning: {
        ...(previous ?? { trigger: 'improvement', reason: changeSummary, memoryIds: [], feedbackIds: [], mergeVersions: {} }),
        ...labels,
      },
    },
  });
  const body = result.body as { error?: string; message?: string; version?: SkillVersion };
  if (!body.version) throw new AppError(result.statusCode, body.error ?? 'invalid_skill', body.message ?? '分类未提交');
  return { skillId: skill.id, version: body.version.version, status: body.version.status, unchanged: result.statusCode === 200 };
}
