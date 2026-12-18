import { and, asc, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { selectActiveSprint, type Locale, type SprintDepartment } from '@tboat/protocol';
import type { DbExecutor } from '../db/index.js';
import { departmentMembers, departments, sprints } from '../db/schema.js';
import { AppError } from '../lib/auth.js';
import { tLocale } from '../lib/i18n.js';
import { resolveWorkDepartmentForWrite } from './work-department.js';

export async function listSprintDepartments(
  db: DbExecutor, teamId: string, userId: string,
): Promise<SprintDepartment[]> {
  return db.select({
    id: departments.id,
    name: departments.name,
    isMember: sql<boolean>`${departmentMembers.userId} is not null`,
  }).from(departments).leftJoin(departmentMembers, and(
    eq(departmentMembers.departmentId, departments.id),
    eq(departmentMembers.teamId, teamId),
    eq(departmentMembers.userId, userId),
  )).where(eq(departments.teamId, teamId)).orderBy(asc(departments.name));
}

export async function assertSprintDepartment(
  db: DbExecutor, teamId: string, departmentId: string | null | undefined, locale: Locale,
) {
  if (!departmentId) return;
  const [row] = await db.select({ id: departments.id }).from(departments)
    .where(and(eq(departments.teamId, teamId), eq(departments.id, departmentId)));
  if (!row) throw new AppError(404, 'department_not_found',
    tLocale(locale, 'Department not found in this team', '该团队下不存在指定部门'));
}

interface Schedule {
  departmentId: string | null;
  sprintId: string | null;
}

export async function resolveRequirementSchedule(
  db: DbExecutor,
  input: Partial<Schedule> & { teamId: string; userId: string; projectId?: string | null },
  locale: Locale,
  existing?: Schedule,
): Promise<Schedule> {
  const { teamId, userId, projectId } = input;
  const sprintId = input.sprintId === undefined ? existing?.sprintId : input.sprintId;
  if (existing && sprintId === existing.sprintId &&
      (input.departmentId === undefined || input.departmentId === existing.departmentId)) {
    return { departmentId: existing.departmentId, sprintId };
  }

  const [target] = sprintId ? await db.select().from(sprints)
    .where(and(eq(sprints.id, sprintId), eq(sprints.teamId, teamId))).for('share') : [];
  if (sprintId && !target) throw new AppError(404, 'sprint_not_found',
    tLocale(locale, 'Sprint not found in this team', '该团队下不存在指定迭代周期'));
  if (target?.archivedAt && sprintId !== existing?.sprintId) {
    throw new AppError(409, 'sprint_archived',
      tLocale(locale, 'This sprint is archived', '该迭代已归档，不能再加入需求'));
  }
  if (target?.status === 'completed' && sprintId !== existing?.sprintId) {
    throw new AppError(409, 'sprint_completed',
      tLocale(locale, 'This sprint has already ended', '该迭代已结束，不能再加入需求'));
  }

  const departmentId = existing && input.departmentId === undefined
    ? existing.departmentId
    : await resolveWorkDepartmentForWrite(db, {
        teamId, userId, projectId,
        departmentId: input.departmentId === undefined && !projectId
          ? target?.departmentId ?? undefined : input.departmentId,
      }, locale);
  if (target?.departmentId && target.departmentId !== departmentId) {
    throw new AppError(409, 'sprint_department_mismatch',
      tLocale(locale, 'The requirement and sprint must belong to the same department',
        '需求与部门迭代归属不一致，请选择同部门迭代或团队共用迭代'));
  }
  if (sprintId !== undefined) return { departmentId, sprintId };

  // Only new requirements without an explicit schedule use the current cycle.
  const active = await db.select({ id: sprints.id, departmentId: sprints.departmentId, status: sprints.status })
    .from(sprints).where(and(
      eq(sprints.teamId, teamId), eq(sprints.status, 'active'), isNull(sprints.archivedAt),
      or(isNull(sprints.departmentId), departmentId ? eq(sprints.departmentId, departmentId) : undefined),
    )).orderBy(desc(sprints.createdAt)).for('share');
  return { departmentId, sprintId: selectActiveSprint(active, departmentId)?.id ?? null };
}
