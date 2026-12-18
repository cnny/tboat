import { z } from 'zod';
import { AgentKindSchema, IdSchema, IsoDateTimeSchema } from './common.js';
import {
  SkillSigningPublicKeySchema,
  SkillSyncPolicyModeSchema,
} from './skill-bundles.js';

export const NodeKindSchema = z.enum(['personal', 'team_headless']);
export type NodeKind = z.infer<typeof NodeKindSchema>;

export const NodeStatusSchema = z.enum(['online', 'offline', 'degraded']);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

export const InstalledAgentInfoSchema = z.object({
  kind: AgentKindSchema,
  available: z.boolean(),
  version: z.string().nullable().optional(),
  binaryPath: z.string().nullable().optional(),
  supportsChat: z.boolean().default(true),
});
export type InstalledAgentInfo = z.infer<typeof InstalledAgentInfoSchema>;

export const NodeWorkspaceSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1).optional(),
  gitBranch: z.string().nullable().optional(),
  gitRemote: z.string().nullable().optional(),
  projectId: IdSchema.nullable().optional(),
  hasAgentsMd: z.boolean().optional(),
});
export type NodeWorkspace = z.infer<typeof NodeWorkspaceSchema>;

const KnowledgeDigestSchema = z.string().regex(/^[a-f0-9]{64}$/).nullable().optional();

export const NodeSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  ownerUserId: IdSchema,
  ownerDisplayName: z.string().nullable().optional(),
  name: z.string().min(1),
  kind: NodeKindSchema,
  status: NodeStatusSchema,
  hostname: z.string().nullable().optional(),
  platform: z.string().nullable().optional(),
  connectorVersion: z.string().nullable().optional(),
  installedAgents: z.array(InstalledAgentInfoSchema).default([]),
  workspaces: z.array(NodeWorkspaceSchema).default([]),
  syncedSkillCount: z.number().int().nonnegative().default(0),
  skillSyncMode: SkillSyncPolicyModeSchema.optional(),
  expectedSkillManifestHash: KnowledgeDigestSchema,
  appliedSkillManifestHash: KnowledgeDigestSchema,
  appliedSkillManifestAt: IsoDateTimeSchema.nullable().optional(),
  expectedMemoryIndexHash: KnowledgeDigestSchema,
  appliedMemoryIndexHash: KnowledgeDigestSchema,
  appliedMemoryIndexAt: IsoDateTimeSchema.nullable().optional(),
  lastHeartbeatAt: IsoDateTimeSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Node = z.infer<typeof NodeSchema>;

/**
 * Compliance guard: personal BYOS subscription nodes MUST ONLY execute jobs
 * triggered by their own `ownerUserId`. Only `team_headless` nodes may run
 * shared/team-dispatched jobs across users.
 */
export function canUserDispatchToNode(
  node: Pick<Node, 'kind' | 'ownerUserId'>,
  actorUserId: string,
): boolean {
  if (node.kind === 'team_headless') {
    return true;
  }
  return node.ownerUserId === actorUserId;
}

export const AutoConnectNodeRequestSchema = z.object({
  machineId: z.string().min(1).max(200),
  name: z.string().min(1).max(120),
  hostname: z.string().max(255).optional(),
  platform: z.string().max(120).optional(),
  connectorVersion: z.string().max(64).optional(),
  workspaces: z.array(NodeWorkspaceSchema).optional(),
  installedAgents: z.array(InstalledAgentInfoSchema).optional(),
});
export type AutoConnectNodeRequest = z.infer<
  typeof AutoConnectNodeRequestSchema
>;

export const AutoConnectNodeResponseSchema = z.object({
  node: NodeSchema,
  nodeToken: z.string().min(16),
  mcpGatewayUrl: z.string().url(),
  teamId: IdSchema,
  created: z.boolean(),
  skillSigningPublicKeys: z.array(SkillSigningPublicKeySchema).optional(),
});
export type AutoConnectNodeResponse = z.infer<
  typeof AutoConnectNodeResponseSchema
>;

export const UpdateNodeSettingsRequestSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  skillSyncMode: SkillSyncPolicyModeSchema.optional(),
});
export type UpdateNodeSettingsRequest = z.infer<
  typeof UpdateNodeSettingsRequestSchema
>;

export const CreateNodeRegistrationCodeRequestSchema = z.object({
  kind: NodeKindSchema.default('personal'),
  label: z.string().max(120).optional(),
  expiresInMinutes: z.number().int().min(5).max(1440).default(30),
});
export type CreateNodeRegistrationCodeRequest = z.infer<
  typeof CreateNodeRegistrationCodeRequestSchema
>;

export const NodeRegistrationCodeSchema = z.object({
  id: IdSchema,
  teamId: IdSchema,
  createdByUserId: IdSchema,
  code: z.string().min(6),
  kind: NodeKindSchema,
  label: z.string().nullable().optional(),
  expiresAt: IsoDateTimeSchema,
  usedAt: IsoDateTimeSchema.nullable().optional(),
  usedByNodeId: IdSchema.nullable().optional(),
  createdAt: IsoDateTimeSchema,
});
export type NodeRegistrationCode = z.infer<typeof NodeRegistrationCodeSchema>;

export const ConnectorRegisterRequestSchema = z.object({
  code: z.string().min(4),
  name: z.string().min(1).max(120),
  kind: NodeKindSchema.optional(),
  hostname: z.string().max(255).optional(),
  platform: z.string().max(120).optional(),
  connectorVersion: z.string().max(64).optional(),
  installedAgents: z.array(InstalledAgentInfoSchema).default([]),
  workspaces: z.array(NodeWorkspaceSchema).default([]),
});
export type ConnectorRegisterRequest = z.infer<typeof ConnectorRegisterRequestSchema>;

export const ConnectorRegisterResponseSchema = z.object({
  node: NodeSchema,
  nodeToken: z.string().min(16),
  teamId: IdSchema,
  mcpUrl: z.string().url(),
  skillSigningPublicKeys: z.array(SkillSigningPublicKeySchema).optional(),
});
export type ConnectorRegisterResponse = z.infer<typeof ConnectorRegisterResponseSchema>;

export const ConnectorHeartbeatRequestSchema = z.object({
  installedAgents: z.array(InstalledAgentInfoSchema).optional(),
  workspaces: z.array(NodeWorkspaceSchema).optional(),
  syncedSkillCount: z.number().int().nonnegative().optional(),
  appliedSkillManifestHash: KnowledgeDigestSchema,
  appliedMemoryIndexHash: KnowledgeDigestSchema,
  connectorVersion: z.string().max(64).optional(),
  activeJobIds: z.array(IdSchema).optional(),
  status: NodeStatusSchema.optional(),
});
export type ConnectorHeartbeatRequest = z.infer<typeof ConnectorHeartbeatRequestSchema>;

export const ConnectorHeartbeatResponseSchema = z.object({
  ok: z.literal(true),
  serverTime: IsoDateTimeSchema,
  nodeStatus: NodeStatusSchema,
  mandatorySkillsVersionHash: z.string().nullable().optional(),
  memoryIndexVersionHash: z.string().nullable().optional(),
});
export type ConnectorHeartbeatResponse = z.infer<typeof ConnectorHeartbeatResponseSchema>;
