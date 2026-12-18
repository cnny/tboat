import { and, asc, eq, gt, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { visibleSkillFilter } from './skill-access.js';
import type { KnowledgeCatalog } from '@tboat/protocol';
import { departmentMembers, departments, knowledgeTerms, memories, skills, skillUsages, skillVersions } from '../db/schema.js';
import type { DbExecutor } from '../db/index.js';

type Labels = { domains?: string[]; tags?: string[]; actions?: string[] };
type Term = typeof knowledgeTerms.$inferSelect;
export const unique = (items: string[]) => [...new Set(items.map(x => x.trim()).filter(Boolean))];

// Only resolve explicitly structured fields. Text in a prompt never assigns a domain.
export function vocabulary(rows: Term[]) {
  const terms = new Map<string, Term>();
  for (const row of rows) {
    for (const label of [row.name, ...row.aliases]) {
      terms.set(row.kind + ':' + label.toLowerCase(), row);
    }
  }
  function resolve(kind: Term['kind'], label: string) {
    return terms.get(kind + ':' + label.trim().toLowerCase());
  }
  function variants(kind: Term['kind'], label: string) {
    const term = resolve(kind, label);
    return term ? [term.name, ...term.aliases] : [label.trim()];
  }
  function normalize(input: Labels) {
    return {
      domains: unique((input.domains ?? []).map(x => resolve('domain', x)?.name ?? x)),
      tags: unique((input.tags ?? []).map(x => resolve('tag', x)?.name ?? x)),
      actions: unique(input.actions ?? []),
    };
  }
  return { resolve, variants, normalize };
}

export async function loadVocabulary(db: DbExecutor, teamId: string) {
  return vocabulary(await db.select().from(knowledgeTerms).where(eq(knowledgeTerms.teamId, teamId)));
}

export async function normalizeKnowledge(db: DbExecutor, teamId: string, input: Labels) {
  return (await loadVocabulary(db, teamId)).normalize(input);
}

export function domainCondition(names: string[], includeUnclassified = false) {
  const match = sql`exists (select 1 from jsonb_array_elements_text(${memories.domains}) as d(label)
    where lower(d.label) in (${sql.join(names.map(name => sql`${name.toLowerCase()}`), sql`, `)}))`;
  return includeUnclassified ? or(match, sql`jsonb_array_length(${memories.domains}) = 0`) : match;
}

export function memoryEffectiveAt(at: Date, historical = false) {
  return and(
    or(
      lte(memories.validFrom, at),
      and(isNull(memories.validFrom), historical ? lte(memories.createdAt, at) : undefined),
    ),
    or(isNull(memories.validUntil), gt(memories.validUntil, at)),
  );
}

export const sharedActiveMemory = and(isNull(memories.audienceSessionId), ne(memories.scope, 'private'),
  ne(memories.sourceType, 'requirement_handoff'), eq(memories.status, 'active'));
export const memoryClassified = sql`jsonb_array_length(${memories.domains}) > 0 and jsonb_array_length(${memories.tags}) > 0`;
export const skillClassified = sql`coalesce(jsonb_array_length(${skillVersions.learning}->'domains'),0) > 0
  and coalesce(jsonb_array_length(${skillVersions.learning}->'tags'),0) > 0
  and coalesce(jsonb_array_length(${skillVersions.learning}->'actions'),0) > 0`;

async function coverage(db: DbExecutor, teamId: string) {
  const teamSkills = and(eq(skills.teamId, teamId), eq(skills.scope, 'team'));
  const u = skillUsages;
  const [[m], [s], [usage]] = await Promise.all([
    db.select({ total: sql<number>`count(*)::int`, classified: sql<number>`count(*) filter(where ${memoryClassified})::int` })
      .from(memories).where(and(eq(memories.teamId, teamId), sharedActiveMemory, memoryEffectiveAt(new Date()))),
    db.select({ total: sql<number>`count(*)::int`, classified: sql<number>`count(*) filter(where ${skillClassified})::int` })
      .from(skills).innerJoin(skillVersions, and(eq(skills.id, skillVersions.skillId),
        eq(skills.publishedVersion, skillVersions.version))).where(and(teamSkills, eq(skills.status, 'active'))),
    db.select({ reads: sql<number>`count(*)::int`, applied: sql<number>`count(${u.appliedAt})::int`,
      succeeded: sql<number>`count(*) filter(where ${u.outcome}='succeeded')::int`,
      corrected: sql<number>`count(*) filter(where ${u.outcome}='corrected')::int` })
      .from(u).innerJoin(skillVersions, eq(u.skillVersionId, skillVersions.id))
      .innerJoin(skills, eq(skills.id, skillVersions.skillId)).where(teamSkills),
  ]);
  return { memories: m!, skills: { ...s!, ...usage! } };
}

// List observed labels without moving any knowledge into a broader scope.
// Group-only content, private notes, drafts and raw handoffs never become suggestions.
async function discoverTerms(db: DbExecutor, teamId: string, userId: string, manage: boolean, ids: string[], rows: Term[]) {
  const audience = and(eq(memories.teamId, teamId), sharedActiveMemory,
    manage ? undefined : or(ne(memories.scope, 'department'), inArray(memories.departmentId, ids)));
  const visible = visibleSkillFilter({ teamId, userId, privateAllowed: true, allowDepartmentSkills: true, manageDepartments: manage });
  const words = await db.execute<{ kind: 'domain' | 'tag'; label: string }>(sql`
    with sources as (
      select ${memories.domains} as domains, ${memories.tags} as tags from ${memories} where ${audience}
      union all
      select ${skillVersions.learning}->'domains', ${skillVersions.learning}->'tags'
      from ${skills} join ${skillVersions} on ${skills.id}=${skillVersions.skillId}
        and ${skillVersions.version}=${skills.publishedVersion}
      where ${visible} and ${skills.scope}='team' and ${skills.status}='active'
    )
    select distinct 'domain' as kind, jsonb_array_elements_text(domains) as label from sources
    union select distinct 'tag', jsonb_array_elements_text(tags) from sources
    order by label`);
  const vocab = vocabulary(rows);
  const result: NonNullable<KnowledgeCatalog['discovered']> = { domains: [], tags: [] };
  for (const { kind, label } of words) {
    if (!vocab.resolve(kind, label)) result[kind === 'domain' ? 'domains' : 'tags'].push(label);
  }
  return result;
}

export async function knowledgeCatalog(db: DbExecutor, teamId: string, userId: string, manage = false, discover = true): Promise<KnowledgeCatalog> {
  const [depts, rows, stats] = await Promise.all([
    db.select({ id: departments.id, name: departments.name }).from(departments)
      .where(and(eq(departments.teamId, teamId), manage ? undefined :
        inArray(departments.id, db.select({ id: departmentMembers.departmentId }).from(departmentMembers)
          .where(and(eq(departmentMembers.teamId, teamId), eq(departmentMembers.userId, userId))))))
      .orderBy(asc(departments.name)),
    db.select().from(knowledgeTerms).where(eq(knowledgeTerms.teamId, teamId)).orderBy(asc(knowledgeTerms.name)),
    manage ? coverage(db, teamId) : undefined,
  ]);
  const ids = new Set(depts.map(d => d.id));
  const result: KnowledgeCatalog = { departments: depts, domains: [], tags: [], coverage: stats };
  for (const { kind, teamId: _, ...term } of rows) {
    if (kind === 'tag') result.tags.push({ id: term.id, name: term.name, aliases: term.aliases });
    else if (manage || !term.departmentIds.length || term.departmentIds.some(id => ids.has(id))) {
      result.domains.push({ ...term, departmentIds: term.departmentIds.filter(id => ids.has(id)) });
    }
  }
  if (discover) result.discovered = await discoverTerms(db, teamId, userId, manage, [...ids], rows);
  return result;
}
