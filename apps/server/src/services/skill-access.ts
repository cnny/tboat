import { and, eq, exists, isNull, or, sql } from 'drizzle-orm';
import type { DbExecutor } from '../db/index.js';
import { departmentMembers, memories, skills, skillVersions } from '../db/schema.js';
import { AppError } from '../lib/auth.js';

// Keep the original JSON.stringify fingerprint, including ordered conditions and
// UTC milliseconds. The same expression signs proposals and checks every delivery.
// Extra evidence, aliases and classification edits do not change an answer.
export const skillAnswerFingerprint = sql<string>`encode(sha256(convert_to(array_to_json(array[
  to_json(${memories.title}), to_json(${memories.content}), to_json(${memories.factKind}),
  array_to_json(array(
    select format('{"key":%s,"value":%s}', to_json(c->>'key'), to_json(c->>'value'))::json
    from jsonb_array_elements(${memories.conditions}) with ordinality as conditions(c, ord) order by ord
  )),
  to_json(${memories.scope}), to_json(${memories.departmentId}), to_json(${memories.projectId}),
  to_json(to_char(${memories.validFrom} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  to_json(to_char(${memories.validUntil} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
])::text, 'UTF8')), 'hex')`;

export const supportedAnswer = sql`${memories.audienceSessionId} is null
  and (${memories.validFrom} is null or ${memories.validFrom} <= now())
  and (${memories.validUntil} is null or ${memories.validUntil} > now())
  and exists (select 1 from memory_evidence e where e.memory_id = ${memories.id}
    and e.verified and e.withdrawn_at is null and e.retired_at is null and e.relation <> 'conflict')`;

// A version remains visible to its editors for repair, but not to executing
// agents after any referenced answer disappears, changes audience, or expires.
export const skillDependenciesValid = sql<boolean>`(${skills.scope} <> 'team' or not exists (
  select 1 from jsonb_array_elements_text(${skillVersions.learning}->'memoryIds') ref(id)
  where not exists (
    select 1 from ${memories} where ${memories.teamId} = ${skills.teamId}
      and ((${memories.id} = ref.id and ${memories.status} = 'active')
        or (${memories.supersededById} = ref.id and ${memories.status} = 'superseded'
          and ${memories.validUntil} > now()))
      and (${supportedAnswer})
      and (${memories.scope} = 'company'
        or (${memories.scope} = 'project' and ${memories.projectId} is not null)
        or (${memories.scope} = 'department' and ${memories.departmentId} = ${skills.departmentId}))
      and ${skillAnswerFingerprint} = (${skillVersions.learning}->'memoryFingerprints'->>ref.id)
  )
))`;

export function skillDependencyChanged() {
  return new AppError(409, 'skill_dependency_changed', 'Skill 引用的知识已变化、失效或超出当前范围，请核对依据后修订');
}

export async function checkSkillDependencies(db: DbExecutor, versionId: string) {
  const [version] = await db.select({ valid: skillDependenciesValid }).from(skillVersions)
    .innerJoin(skills, eq(skills.id, skillVersions.skillId))
    .where(eq(skillVersions.id, versionId));
  if (!version?.valid) throw skillDependencyChanged();
}

export const publishedVersion = and(
  eq(skillVersions.skillId, skills.id),
  eq(skillVersions.version, skills.publishedVersion),
  eq(skillVersions.status, 'published'),
);

export const currentPublication = and(publishedVersion, skillDependenciesValid);

export function activePublishedSkill(db: DbExecutor) {
  return and(
    eq(skills.status, 'active'),
    exists(db.select({ id: skillVersions.id }).from(skillVersions).where(currentPublication)),
  );
}

export function sharedSkillFilter(teamId: string) {
  return and(eq(skills.teamId, teamId), eq(skills.scope, 'team'), isNull(skills.departmentId));
}

export function skillDepartmentFilter(departmentId?: string | null) {
  return departmentId ? eq(skills.departmentId, departmentId) : isNull(skills.departmentId);
}

// An admin can manage a department's catalog in the web UI. Model requests always
// use the actual employee's membership, even for administrators.
export function visibleSkillFilter(actor: {
  teamId: string;
  userId: string;
  privateAllowed: boolean;
  groupSessionId?: string | null;
  groupDepartmentId?: string | null;
  allowDepartmentSkills?: boolean;
  manageDepartments?: boolean;
}) {
  const personal = actor.privateAllowed && !actor.groupSessionId;
  const department = actor.groupSessionId
    ? actor.groupDepartmentId
      ? or(
          isNull(skills.departmentId),
          and(
            eq(skills.departmentId, actor.groupDepartmentId),
            sql`exists (
              select 1 from ${departmentMembers}
              where ${departmentMembers.teamId} = ${actor.teamId}
                and ${departmentMembers.userId} = ${actor.userId}
                and ${departmentMembers.departmentId} = ${skills.departmentId}
            )`,
          ),
        )
      : isNull(skills.departmentId)
    : personal && actor.manageDepartments
      ? undefined
      : personal && actor.allowDepartmentSkills
        ? or(isNull(skills.departmentId), sql`exists (
            select 1 from ${departmentMembers}
            where ${departmentMembers.teamId} = ${actor.teamId}
              and ${departmentMembers.userId} = ${actor.userId}
              and ${departmentMembers.departmentId} = ${skills.departmentId}
          )`)
        : isNull(skills.departmentId);
  return and(
    eq(skills.teamId, actor.teamId),
    or(
      and(eq(skills.scope, 'team'), department),
      personal ? and(eq(skills.scope, 'private'), eq(skills.ownerUserId, actor.userId)) : undefined,
    ),
  )!;
}
