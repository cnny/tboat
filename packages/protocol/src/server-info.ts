import { z } from 'zod';
import { IdSchema } from './common.js';
import { SkillSigningPublicKeySchema } from './skill-bundles.js';

export const CURRENT_PROTOCOL_VERSION = 2;

export const SERVER_CAPABILITIES = [
  'server_info',
  'single_company_bootstrap',
  'member_approval',
  'invite_links',
  'tenant_pinning',
  'multi_tenant',
  'skill_bundles',
  'requirement_board',
  'team_memory',
  'notifications_ws',
  'update_status',
] as const;

export const ServerCapabilitySchema = z.enum(SERVER_CAPABILITIES);
export type ServerCapability = z.infer<typeof ServerCapabilitySchema>;

export const DeploymentModeSchema = z.enum(['single_company', 'multi_tenant']);
export type DeploymentMode = z.infer<typeof DeploymentModeSchema>;

export const RegistrationPolicySchema = z.enum([
  'approval_required',
  'invite_only',
  'open',
  'disabled',
]);
export type RegistrationPolicy = z.infer<typeof RegistrationPolicySchema>;

export const ServerInfoCompanySchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  companyCode: z.string().min(1),
});
export type ServerInfoCompany = z.infer<typeof ServerInfoCompanySchema>;

export const ServerInfoEndpointsSchema = z.object({
  api: z.string().url(),
  admin: z.string().url(),
  mcp: z.string().url(),
});
export type ServerInfoEndpoints = z.infer<typeof ServerInfoEndpointsSchema>;

export const ServerInfoRegistrationSchema = z.object({
  policy: RegistrationPolicySchema,
  requireInviteCode: z.boolean(),
  allowedEmailDomains: z.array(z.string()),
  enforceEmailDomainForRegistration: z.boolean(),
});
export type ServerInfoRegistration = z.infer<
  typeof ServerInfoRegistrationSchema
>;

export const ServerInfoResponseSchema = z
  .object({
    canonicalUrl: z.string().url(),
    mode: DeploymentModeSchema,
    initialized: z.boolean(),
    companyName: z.string().nullable(),
    company: ServerInfoCompanySchema.nullable(),
    serverVersion: z.string().min(1),
    protocolVersion: z.number().int().positive(),
    minClientVersion: z.string().min(1),
    // Accept string capabilities so older clients ignore unknown future entries gracefully.
    capabilities: z.array(z.string().min(1)),
    endpoints: ServerInfoEndpointsSchema,
    registration: ServerInfoRegistrationSchema,
    skillSigningKeys: z.array(SkillSigningPublicKeySchema).optional(),
  })
  .passthrough();
export type ServerInfoResponse = z.infer<typeof ServerInfoResponseSchema>;
