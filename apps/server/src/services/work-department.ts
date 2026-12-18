import type { Locale } from '@tboat/protocol';
import { and, eq } from 'drizzle-orm';
import type { DbExecutor } from '../db/index.js';
import { departmentMembers, departments, projects } from '../db/schema.js';
import { AppError } from '../lib/auth.js';
import { tLocale } from '../lib/i18n.js';

interface WorkDepartmentInput {
  teamId: string;
  userId: string;
  projectId?: string | null;
  departmentId?: string | null;
}

export async function resolveWorkDepartment(
  db: DbExecutor,
  { teamId, userId, projectId, departmentId }: WorkDepartmentInput,
): Promise<string | null> {
  if (departmentId === null) return null;
  let candidate = departmentId;
  if (candidate === undefined && projectId) {
    const [project] = await db
      .select({ primaryDepartmentId: projects.primaryDepartmentId })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.teamId, teamId), eq(projects.status, 'active')))
      .limit(1);
    if (!project) return null;
    candidate = project.primaryDepartmentId ?? undefined;
  }

  // A department outside the employee's memberships must not fall back to their own.
  const matches = await db
    .select({ id: departments.id })
    .from(departmentMembers)
    .innerJoin(departments, eq(departments.id, departmentMembers.departmentId))
    .where(and(
      eq(departmentMembers.teamId, teamId),
      eq(departmentMembers.userId, userId),
      eq(departments.teamId, teamId),
      candidate === undefined ? undefined : eq(departments.id, candidate),
    ))
    .limit(2);
  return matches.length === 1 ? matches[0].id : null;
}

export async function resolveWorkDepartmentForWrite(
  db: DbExecutor,
  input: WorkDepartmentInput,
  locale: Locale,
): Promise<string | null> {
  const resolved = await resolveWorkDepartment(db, input);
  if (input.departmentId != null && !resolved) {
    throw new AppError(
      403,
      'department_forbidden',
      tLocale(locale, 'Select a department you belong to in this team', '只能选择本人在当前团队所属的部门'),
    );
  }
  return resolved;
}
