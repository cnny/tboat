import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, TeamRoleSchema } from './common.js';
import { RegistrationPolicySchema } from './server-info.js';
import { TeamSkillSyncModeSchema } from './skill-bundles.js';

export const UserStatusSchema = z.enum(['active', 'disabled']);
export type UserStatus = z.infer<typeof UserStatusSchema>;

export const TeamStatusSchema = z.enum(['active', 'suspended']);
export type TeamStatus = z.infer<typeof TeamStatusSchema>;

export const MemberStatusSchema = z.enum([
  'pending',
  'active',
  'rejected',
  'disabled',
]);
export type MemberStatus = z.infer<typeof MemberStatusSchema>;

export const UserSchema = z.object({
  id: IdSchema,
  email: z.string().email(),
  displayName: z.string().min(1),
  avatarUrl: z.string().url().nullable().optional(),
  status: UserStatusSchema.optional(),
  emailVerifiedAt: IsoDateTimeSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type User = z.infer<typeof UserSchema>;

export const TeamSettingsSchema = z.object({
  /** When true, only stage assignees / requirement owner / creator / team admin may transition or hand off a stage */
  strictStageOwnership: z.boolean().default(false),
  /** Option C: when false (default), routine company-wide skills auto-publish with 1-click rollback; when true, company-wide skills require admin review */
  requireAdminReviewForCompanySkills: z.boolean().default(false),
  /** Corporate email domains preserved by the knowledge sanitizer (e.g. ["acme.com"]) */
  allowedEmailDomains: z.array(z.string().trim().min(1).max(255)).max(100).default([]),
  /** Admission policy for new employee self-registration */
  registrationPolicy: RegistrationPolicySchema.default('approval_required'),
  /** When true and allowedEmailDomains is non-empty, reject self-registration from non-matching domains */
  enforceEmailDomainForRegistration: z.boolean().default(false),
  /** Default team-wide skill sync mode: 'full' (docs + scripts) or 'docs_only' (strip scripts/executables) */
  skillSyncMode: TeamSkillSyncModeSchema.default('full'),
  /** When true (default), skills containing scripts/executables require explicit review before publish */
  requireAdminReviewForScriptSkills: z.boolean().default(true),
  /** Optional enterprise four-eyes mode: script skill reviewer must differ from draft author when multiple admins exist */
  requireSeparateScriptReviewer: z.boolean().default(false),
});
export type TeamSettings = z.infer<typeof TeamSettingsSchema>;

export const UpdateTeamSettingsRequestSchema = z.object({
  strictStageOwnership: z.boolean().optional(),
  requireAdminReviewForCompanySkills: z.boolean().optional(),
  allowedEmailDomains: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
  registrationPolicy: RegistrationPolicySchema.optional(),
  enforceEmailDomainForRegistration: z.boolean().optional(),
  skillSyncMode: TeamSkillSyncModeSchema.optional(),
  requireAdminReviewForScriptSkills: z.boolean().optional(),
  requireSeparateScriptReviewer: z.boolean().optional(),
});
export type UpdateTeamSettingsRequest = z.infer<
  typeof UpdateTeamSettingsRequestSchema
>;

export const TeamSettingsResponseSchema = z.object({
  teamId: IdSchema,
  settings: TeamSettingsSchema,
  strictStageOwnership: z.boolean().optional(),
});
export type TeamSettingsResponse = z.infer<typeof TeamSettingsResponseSchema>;

export const TeamSchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  slug: z.string().min(1),
  companyCode: z.string().min(1).optional(),
  status: TeamStatusSchema.optional(),
  settings: TeamSettingsSchema.optional(),
  strictStageOwnership: z.boolean().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Team = z.infer<typeof TeamSchema>;

export const TeamWithRoleSchema = TeamSchema.extend({
  role: TeamRoleSchema,
});
export type TeamWithRole = z.infer<typeof TeamWithRoleSchema>;

export const TeamMemberSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  userId: IdSchema,
  role: TeamRoleSchema,
  status: MemberStatusSchema.default('active'),
  email: z.string().email(),
  displayName: z.string().min(1),
  joinNote: z.string().nullable().optional(),
  invitedByUserId: IdSchema.nullable().optional(),
  reviewedByUserId: IdSchema.nullable().optional(),
  reviewedAt: IsoDateTimeSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
});
export type TeamMember = z.infer<typeof TeamMemberSchema>;

export const SetupFirstAdminRequestSchema = z.object({
  setupToken: z.string().trim().min(16).max(256),
  companyName: z.string().trim().min(2).max(100),
  companyCode: z.string().trim().min(3).max(32).optional(),
  displayName: z.string().trim().min(2).max(60),
  email: z.string().trim().email(),
  password: z.string().min(6).max(128),
});
export type SetupFirstAdminRequest = z.infer<
  typeof SetupFirstAdminRequestSchema
>;
export const SetupRequestSchema = SetupFirstAdminRequestSchema;
export type SetupRequest = SetupFirstAdminRequest;

export const SetupResponseSchema = z.object({
  user: UserSchema,
  teams: z.array(TeamWithRoleSchema),
  activeTeamId: IdSchema,
  token: z.string().min(1),
});
export type SetupResponse = z.infer<typeof SetupResponseSchema>;

export const RegisterRequestSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(6).max(128),
  displayName: z.string().trim().min(2).max(60),
  joinNote: z.string().trim().max(200).optional(),
  inviteCode: z.string().trim().min(1).max(128).optional(),
  teamName: z.string().trim().min(1).max(100).optional(),
});
export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;

export const RegisterActiveResponseSchema = z.object({
  status: z.literal('active'),
  user: UserSchema,
  teams: z.array(TeamWithRoleSchema),
  activeTeamId: IdSchema.nullable(),
  token: z.string().min(1),
});
export type RegisterActiveResponse = z.infer<
  typeof RegisterActiveResponseSchema
>;

export const RegisterPendingResponseSchema = z.object({
  status: z.literal('pending_approval'),
  companyName: z.string().nullable(),
  message: z.string().optional(),
  user: z.object({
    id: IdSchema,
    email: z.string().email(),
    displayName: z.string().min(1),
  }),
  teams: z.array(TeamWithRoleSchema),
  activeTeamId: z.null(),
  token: z.null(),
});
export type RegisterPendingResponse = z.infer<
  typeof RegisterPendingResponseSchema
>;

export const RegisterResponseSchema = z.discriminatedUnion('status', [
  RegisterActiveResponseSchema,
  RegisterPendingResponseSchema,
]);
export type RegisterResponse = z.infer<typeof RegisterResponseSchema>;

export const LoginRequestSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const AuthMeResponseSchema = z.object({
  user: UserSchema,
  teams: z.array(TeamWithRoleSchema),
  activeTeamId: IdSchema.nullable(),
});
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;

export const CreateTeamRequestSchema = z.object({
  name: z.string().trim().min(1).max(100),
  slug: z.string().trim().min(2).max(80).optional(),
});
export type CreateTeamRequest = z.infer<typeof CreateTeamRequestSchema>;

export const InviteTeamMemberRequestSchema = z.object({
  existingOnly: z.boolean().optional(),
  email: z.string().trim().email(),
  displayName: z.string().trim().min(1).max(100).optional(),
  password: z.string().min(6).max(128).optional(),
  role: TeamRoleSchema.default('member'),
});
export type InviteTeamMemberRequest = z.infer<typeof InviteTeamMemberRequestSchema>;

export const UpdateTeamMemberRoleRequestSchema = z.object({
  role: TeamRoleSchema,
});
export type UpdateTeamMemberRoleRequest = z.infer<typeof UpdateTeamMemberRoleRequestSchema>;

export const ApproveMemberRequestSchema = z.object({
  role: z.enum(['admin', 'member', 'viewer']).optional(),
  departmentIds: z.array(IdSchema).max(50).optional(),
});
export type ApproveMemberRequest = z.infer<typeof ApproveMemberRequestSchema>;

export const RejectMemberRequestSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});
export type RejectMemberRequest = z.infer<typeof RejectMemberRequestSchema>;

export const DisableMemberRequestSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});
export type DisableMemberRequest = z.infer<typeof DisableMemberRequestSchema>;

export const TeamInviteSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  codePreview: z.string().min(1),
  email: z.string().email().nullable(),
  role: TeamRoleSchema,
  requireApproval: z.boolean(),
  maxUses: z.number().int().positive(),
  usedCount: z.number().int().nonnegative(),
  expiresAt: IsoDateTimeSchema,
  createdByUserId: IdSchema.nullable(),
  revokedAt: IsoDateTimeSchema.nullable(),
  createdAt: IsoDateTimeSchema,
});
export type TeamInvite = z.infer<typeof TeamInviteSchema>;

export const CreateTeamInviteRequestSchema = z.object({
  email: z.string().trim().email().optional(),
  role: z.enum(['admin', 'member', 'viewer']).default('member'),
  maxUses: z.number().int().min(1).max(100).default(1),
  expiresInHours: z.number().int().min(1).max(720).default(72),
  requireApproval: z.boolean().default(false),
});
export type CreateTeamInviteRequest = z.infer<
  typeof CreateTeamInviteRequestSchema
>;

export const CreateTeamInviteResponseSchema = z.object({
  invite: TeamInviteSchema,
  inviteCode: z.string().min(1),
  inviteUrl: z.string().url(),
});
export type CreateTeamInviteResponse = z.infer<
  typeof CreateTeamInviteResponseSchema
>;
