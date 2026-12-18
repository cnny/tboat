import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, TeamRoleSchema } from './common.js';
import { SkillSyncPolicyModeSchema } from './skill-bundles.js';

// ============================================================
// Departments (Single-Layer, Optional, Flat, Many-to-Many)
// ============================================================

export const DepartmentSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().nullable().optional(),
  skillSyncMode: SkillSyncPolicyModeSchema.optional(),
  memberCount: z.number().int().nonnegative().optional(),
  createdByUserId: IdSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Department = z.infer<typeof DepartmentSchema>;

export const DepartmentMemberSchema = z.object({
  id: IdSchema,
  departmentId: IdSchema,
  teamId: IdSchema,
  userId: IdSchema,
  email: z.string().email().optional(),
  displayName: z.string().min(1).optional(),
  role: TeamRoleSchema.optional(),
  joinedAt: IsoDateTimeSchema,
});
export type DepartmentMember = z.infer<typeof DepartmentMemberSchema>;

export const CreateDepartmentRequestSchema = z.object({
  name: z.string().min(1).max(100),
  slug: z.string().min(2).max(80).optional(),
  description: z.string().max(500).nullable().optional(),
  skillSyncMode: SkillSyncPolicyModeSchema.optional(),
});
export type CreateDepartmentRequest = z.infer<
  typeof CreateDepartmentRequestSchema
>;

export const UpdateDepartmentRequestSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  slug: z.string().min(2).max(80).optional(),
  description: z.string().max(500).nullable().optional(),
  skillSyncMode: SkillSyncPolicyModeSchema.optional(),
});
export type UpdateDepartmentRequest = z.infer<
  typeof UpdateDepartmentRequestSchema
>;

export const AddDepartmentMembersRequestSchema = z.object({
  userIds: z.array(IdSchema).min(1),
});
export type AddDepartmentMembersRequest = z.infer<
  typeof AddDepartmentMembersRequestSchema
>;

export const DepartmentListResponseSchema = z.object({
  departments: z.array(DepartmentSchema),
});
export type DepartmentListResponse = z.infer<
  typeof DepartmentListResponseSchema
>;

export const DepartmentDetailResponseSchema = z.object({
  department: DepartmentSchema,
  members: z.array(DepartmentMemberSchema),
});
export type DepartmentDetailResponse = z.infer<
  typeof DepartmentDetailResponseSchema
>;

// ============================================================
// Enterprise Projects (Independent of Departments, Git-Remote Mapped)
// ============================================================

export const ProjectStatusSchema = z.enum(['active', 'archived']);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const ProjectSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().nullable().optional(),
  /** Canonical normalized git remote, e.g. `github.com/org/repo` */
  gitRemote: z.string().nullable().optional(),
  /** Optional additional normalized git remote aliases */
  gitRemoteAliases: z.array(z.string()).default([]),
  defaultBranch: z.string().nullable().optional(),
  /** Work context for existing department members. Never grants project or department access. */
  primaryDepartmentId: IdSchema.nullable().optional(),
  status: ProjectStatusSchema.default('active'),
  createdByUserId: IdSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Project = z.infer<typeof ProjectSchema>;

/** Team management view. Observing a repository does not grant a project knowledge scope. */
export interface ProjectDirectoryEntry {
  project: Project | null;
  name: string;
  gitRemote: string | null;
  lastActiveAt: string | null;
  monthlyTokens?: number | null;
  activeMemberIds: string[];
  nodes: { id: string; name: string; owner: string; lastHeartbeatAt: string | null }[];
  requirementIds: string[];
  inProgress: number;
  memoryCount: number;
}

export const CreateProjectRequestSchema = z.object({
  status: ProjectStatusSchema.optional(),
  name: z.string().min(1).max(120),
  slug: z.string().min(2).max(80).optional(),
  description: z.string().max(1000).nullable().optional(),
  gitRemote: z.string().max(500).nullable().optional(),
  gitRemoteAliases: z.array(z.string().min(1).max(500)).max(20).optional(),
  defaultBranch: z.string().max(120).nullable().optional(),
  primaryDepartmentId: IdSchema.nullable().optional(),
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

export const UpdateProjectRequestSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  slug: z.string().min(2).max(80).optional(),
  description: z.string().max(1000).nullable().optional(),
  gitRemote: z.string().max(500).nullable().optional(),
  gitRemoteAliases: z.array(z.string().min(1).max(500)).max(20).optional(),
  defaultBranch: z.string().max(120).nullable().optional(),
  primaryDepartmentId: IdSchema.nullable().optional(),
  status: ProjectStatusSchema.optional(),
});
export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequestSchema>;

export const ResolveProjectRequestSchema = z.object({
  gitRemote: z.string().min(1).max(500),
  workspaceName: z.string().min(1).max(120).optional(),
  autoCreate: z.boolean().default(false),
});
export type ResolveProjectRequest = z.infer<typeof ResolveProjectRequestSchema>;

export const ResolveProjectResponseSchema = z.object({
  project: ProjectSchema.nullable(),
  normalizedGitRemote: z.string(),
  created: z.boolean().default(false),
});
export type ResolveProjectResponse = z.infer<
  typeof ResolveProjectResponseSchema
>;

export const ProjectListResponseSchema = z.object({
  projects: z.array(ProjectSchema),
});
export type ProjectListResponse = z.infer<typeof ProjectListResponseSchema>;
