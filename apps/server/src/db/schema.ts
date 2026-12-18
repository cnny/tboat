import { sql } from 'drizzle-orm';
import {
  pgTable,
  text,
  date,
  timestamp,
  boolean,
  bigint,
  integer,
  doublePrecision,
  jsonb,
  uniqueIndex,
  index,
  primaryKey,
  foreignKey,
  customType,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import type {
  AgentKind,
  ApprovalStatus,
  BotActionPayload,
  DeterministicGateReport,
  DispatchJobStatus,
  DispatchJobType,
  InstalledAgentInfo,
  MemberStatus,
  MemoryCategory,
  MemoryConflictNote,
  MemoryRevisionAction,
  MemoryScope,
  MemorySourceType,
  MemoryStatus,
  MessageAuthorType,
  MessageKind,
  MessageMentionTarget,
  NodeKind,
  NodeStatus,
  NodeWorkspace,
  NotificationActionStatus,
  PrdLink,
  ProjectStatus,
  ReasoningEffort,
  RequirementBoardStatus,
  RequirementNotificationKind,
  RequirementPriority,
  RequirementStageStatus,
  RequirementTemplateStageDef,
  RequirementTransitionPayload,
  RunStatus,
  SessionExecutionMode,
  SessionKind,
  SessionMode,
  SessionStatus,
  SessionTriggerMode,
  SkillBundleFile,
  SkillDependencySpec,
  SkillEnforcementMode,
  SkillExtractionDecision,
  SkillLearning,
  SkillOutcome,
  SkillScope,
  SkillSigningPublicKey,
  SkillStatus,
  SkillSubSkillInfo,
  SkillSyncPolicyMode,
  SkillVersionStatus,
  SprintStatus,
  StageHandoffGitRef,
  StageHandoffKind,
  TeamRole,
  TeamSettings,
  TeamStatus,
  UserStatus,
  WorkflowCardPayload,
} from '@tboat/protocol';

const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array | string }>({
  dataType() {
    return 'bytea';
  },
  toDriver(value: Buffer): Buffer {
    return Buffer.isBuffer(value) ? value : Buffer.from(value);
  },
  fromDriver(value: Buffer | Uint8Array | string): Buffer {
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (typeof value === 'string') {
      if (value.startsWith('\\x') || value.startsWith('\\X')) {
        return Buffer.from(value.slice(2), 'hex');
      }
      return Buffer.from(value, 'utf8');
    }
    return Buffer.from(value as never);
  },
});

export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    tenantTeamId: text('tenant_team_id').references((): AnyPgColumn => teams.id, {
      onDelete: 'cascade',
    }),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    displayName: text('display_name').notNull(),
    avatarUrl: text('avatar_url'),
    status: text('status').$type<UserStatus>().notNull().default('active'),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('users_tenant_email_uidx')
      .on(table.tenantTeamId, table.email)
      .where(sql`${table.tenantTeamId} IS NOT NULL`),
    uniqueIndex('users_global_email_uidx')
      .on(table.email)
      .where(sql`${table.tenantTeamId} IS NULL`),
  ],
);

export const teams = pgTable(
  'teams',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    companyCode: text('company_code'),
    status: text('status').$type<TeamStatus>().notNull().default('active'),
    settings: jsonb('settings')
      .$type<Partial<TeamSettings>>()
      .notNull()
      .default({}),
    strictStageOwnership: boolean('strict_stage_ownership')
      .notNull()
      .default(false),
    defaultTemplatesSeeded: boolean('default_templates_seeded')
      .notNull()
      .default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('teams_company_code_uidx')
      .on(table.companyCode)
      .where(sql`${table.companyCode} IS NOT NULL`),
  ],
);

export const serverState = pgTable('server_state', {
  id: integer('id').primaryKey().default(1),
  defaultTeamId: text('default_team_id').references(() => teams.id, {
    onDelete: 'set null',
  }),
  setupTokenHash: text('setup_token_hash'),
  setupTokenExpiresAt: timestamp('setup_token_expires_at', { withTimezone: true }),
  setupCompletedAt: timestamp('setup_completed_at', { withTimezone: true }),
  skillSigningKeyId: text('skill_signing_key_id'),
  skillSigningPublicKeyPem: text('skill_signing_public_key_pem'),
  skillSigningPrivateKeyEnc: text('skill_signing_private_key_enc'),
  skillSigningRetiredPublicKeys: jsonb('skill_signing_retired_public_keys')
    .$type<SkillSigningPublicKey[]>()
    .notNull()
    .default([]),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tenantTeamId: text('tenant_team_id').references(() => teams.id, {
      onDelete: 'cascade',
    }),
    tokenHash: text('token_hash').notNull().unique(),
    activeTeamId: text('active_team_id').references(() => teams.id, {
      onDelete: 'set null',
    }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('auth_sessions_user_id_idx').on(table.userId),
    index('auth_sessions_tenant_user_idx').on(table.tenantTeamId, table.userId),
  ],
);

export const teamMembers = pgTable(
  'team_members',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').$type<TeamRole>().notNull(),
    status: text('status').$type<MemberStatus>().notNull().default('active'),
    joinNote: text('join_note'),
    invitedByUserId: text('invited_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    reviewedByUserId: text('reviewed_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('team_members_team_user_uidx').on(table.teamId, table.userId),
    index('team_members_team_status_idx').on(table.teamId, table.status),
  ],
);

export const teamInvites = pgTable(
  'team_invites',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    codePreview: text('code_preview').notNull(),
    email: text('email'),
    role: text('role').$type<TeamRole>().notNull().default('member'),
    requireApproval: boolean('require_approval').notNull().default(false),
    maxUses: integer('max_uses').notNull().default(1),
    usedCount: integer('used_count').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdByUserId: text('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('team_invites_team_idx').on(table.teamId, table.createdAt),
  ],
);

export const departments = pgTable(
  'departments',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    description: text('description'),
    skillSyncMode: text('skill_sync_mode')
      .$type<SkillSyncPolicyMode>()
      .notNull()
      .default('inherit'),
    createdByUserId: text('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('departments_team_slug_uidx').on(table.teamId, table.slug),
    index('departments_team_idx').on(table.teamId),
  ],
);

export const departmentMembers = pgTable(
  'department_members',
  {
    id: text('id').primaryKey(),
    departmentId: text('department_id')
      .notNull()
      .references(() => departments.id, { onDelete: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('dept_members_dept_user_uidx').on(
      table.departmentId,
      table.userId,
    ),
    index('dept_members_team_user_idx').on(table.teamId, table.userId),
  ],
);

export const projects = pgTable(
  'projects',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    description: text('description'),
    gitRemote: text('git_remote'),
    gitRemoteAliases: jsonb('git_remote_aliases')
      .$type<string[]>()
      .notNull()
      .default([]),
    defaultBranch: text('default_branch'),
    primaryDepartmentId: text('primary_department_id').references(
      () => departments.id,
      { onDelete: 'set null' },
    ),
    status: text('status').$type<ProjectStatus>().notNull().default('active'),
    createdByUserId: text('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('projects_team_slug_uidx').on(table.teamId, table.slug),
    index('projects_team_idx').on(table.teamId),
    uniqueIndex('projects_team_git_remote_uidx')
      .on(table.teamId, table.gitRemote)
      .where(sql`${table.gitRemote} IS NOT NULL`),
  ],
);

export const projectMembers = pgTable(
  'project_members',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('project_members_proj_user_uidx').on(
      table.projectId,
      table.userId,
    ),
    index('project_members_team_user_idx').on(table.teamId, table.userId),
  ],
);

export const nodes = pgTable(
  'nodes',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind').$type<NodeKind>().notNull().default('personal'),
    status: text('status').$type<NodeStatus>().notNull().default('online'),
    tokenHash: text('token_hash').notNull().unique(),
    machineId: text('machine_id'),
    hostname: text('hostname'),
    platform: text('platform'),
    connectorVersion: text('connector_version'),
    installedAgents: jsonb('installed_agents')
      .$type<InstalledAgentInfo[]>()
      .notNull()
      .default([]),
    workspaces: jsonb('workspaces')
      .$type<NodeWorkspace[]>()
      .notNull()
      .default([]),
    syncedSkillCount: integer('synced_skill_count').notNull().default(0),
    skillSyncMode: text('skill_sync_mode')
      .$type<SkillSyncPolicyMode>()
      .notNull()
      .default('inherit'),
    expectedSkillManifestHash: text('expected_skill_manifest_hash'),
    appliedSkillManifestHash: text('applied_skill_manifest_hash'),
    appliedSkillManifestAt: timestamp('applied_skill_manifest_at', { withTimezone: true }),
    expectedMemoryIndexHash: text('expected_memory_index_hash'),
    appliedMemoryIndexHash: text('applied_memory_index_hash'),
    appliedMemoryIndexAt: timestamp('applied_memory_index_at', { withTimezone: true }),
    lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('nodes_team_id_idx').on(table.teamId),
    index('nodes_team_owner_machine_idx').on(
      table.teamId,
      table.ownerUserId,
      table.machineId,
    ),
  ],
);

export const nodeRegistrationCodes = pgTable(
  'node_registration_codes',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    createdByUserId: text('created_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    code: text('code').notNull().unique(),
    kind: text('kind').$type<NodeKind>().notNull().default('personal'),
    label: text('label'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    usedByNodeId: text('used_by_node_id').references(() => nodes.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('node_reg_codes_team_idx').on(table.teamId)],
);

export const sprints = pgTable(
  'sprints',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    departmentId: text('department_id').references(() => departments.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    goal: text('goal'),
    status: text('status').$type<SprintStatus>().notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    startDate: text('start_date'),
    endDate: text('end_date'),
    createdByUserId: text('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('sprints_team_status_idx').on(table.teamId, table.status)],
);

export const requirements = pgTable(
  'requirements',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    sprintId: text('sprint_id').references(() => sprints.id, {
      onDelete: 'set null',
    }),
    dueDate: date('due_date'),
    code: text('code').notNull(),
    title: text('title').notNull(),
    prdContent: text('prd_content').notNull().default(''),
    prdLinks: jsonb('prd_links').$type<PrdLink[]>().notNull().default([]),
    boardStatus: text('board_status')
      .$type<RequirementBoardStatus>()
      .notNull()
      .default('todo'),
    priority: text('priority')
      .$type<RequirementPriority>()
      .notNull()
      .default('medium'),
    ownerUserId: text('owner_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    departmentId: text('department_id').references(() => departments.id, {
      onDelete: 'set null',
    }),
    groupSessionId: text('group_session_id').references(
      (): AnyPgColumn => sessions.id,
      { onDelete: 'set null' },
    ),
    canceledAt: timestamp('canceled_at', { withTimezone: true }),
    canceledReason: text('canceled_reason'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    position: integer('position').notNull().default(0),
    createdByUserId: text('created_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('requirements_team_code_uidx').on(table.teamId, table.code),
    index('requirements_team_sprint_idx').on(
      table.teamId,
      table.sprintId,
      table.boardStatus,
    ),
  ],
);

export const requirementStages = pgTable(
  'requirement_stages',
  {
    id: text('id').primaryKey(),
    requirementId: text('requirement_id')
      .notNull()
      .references(() => requirements.id, { onDelete: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    position: integer('position').notNull().default(0),
    stepIndex: integer('step_index').notNull().default(0),
    status: text('status')
      .$type<RequirementStageStatus>()
      .notNull()
      .default('pending'),
    blockedReason: text('blocked_reason'),
    assigneeUserId: text('assignee_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    assigneeUserIds: jsonb('assignee_user_ids')
      .$type<string[]>()
      .notNull()
      .default([]),
    mandatorySkillIds: jsonb('mandatory_skill_ids')
      .$type<string[]>()
      .notNull()
      .default([]),
    dependsOnStageIds: jsonb('depends_on_stage_ids').$type<string[]>().notNull().default([]),
    handoffPromptHint: text('handoff_prompt_hint'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('req_stages_req_pos_idx').on(table.requirementId, table.position),
    index('req_stages_req_step_idx').on(
      table.requirementId,
      table.stepIndex,
      table.position,
    ),
    index('req_stages_assignee_idx').on(
      table.teamId,
      table.assigneeUserId,
      table.status,
    ),
  ],
);

export const requirementTemplates = pgTable(
  'requirement_templates',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    stages: jsonb('stages')
      .$type<RequirementTemplateStageDef[]>()
      .notNull()
      .default([]),
    createdByUserId: text('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('req_templates_team_idx').on(table.teamId, table.updatedAt),
  ],
);

export const stageHandoffs = pgTable(
  'stage_handoffs',
  {
    id: text('id').primaryKey(),
    requirementId: text('requirement_id')
      .notNull()
      .references(() => requirements.id, { onDelete: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    fromStageId: text('from_stage_id')
      .notNull()
      .references(() => requirementStages.id, { onDelete: 'cascade' }),
    toStageId: text('to_stage_id').references(() => requirementStages.id, {
      onDelete: 'set null',
    }),
    version: integer('version').notNull().default(1),
    toStageIds: jsonb('to_stage_ids').$type<string[]>(),
    replyToHandoffIds: jsonb('reply_to_handoff_ids').$type<string[]>(),
    memoryOriginId: text('memory_origin_id'),
    memoryRetiredAt: timestamp('memory_retired_at', { withTimezone: true }),
    reviewDecision: text('review_decision').$type<'accept' | 'return'>(),
    handoffKind: text('handoff_kind')
      .$type<StageHandoffKind>()
      .notNull()
      .default('stage_complete'),
    syncOnly: boolean('sync_only').notNull().default(false),
    markdownContent: text('markdown_content').notNull(),
    gitRefs: jsonb('git_refs')
      .$type<StageHandoffGitRef[]>()
      .notNull()
      .default([]),
    generatedByAgentKind: text('generated_by_agent_kind').$type<AgentKind | null>(),
    confirmedByUserId: text('confirmed_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    syncMemoryId: text('sync_memory_id').references(
      (): AnyPgColumn => memories.id,
      { onDelete: 'set null' },
    ),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('stage_handoffs_req_idx').on(table.requirementId, table.createdAt),
  ],
);

export const requirementNotifications = pgTable(
  'requirement_notifications',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    recipientUserId: text('recipient_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    actorUserId: text('actor_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    requirementId: text('requirement_id').references(() => requirements.id, {
      onDelete: 'cascade',
    }),
    stageId: text('stage_id').references(() => requirementStages.id, {
      onDelete: 'set null',
    }),
    handoffId: text('handoff_id').references(() => stageHandoffs.id, {
      onDelete: 'set null',
    }),
    kind: text('kind').$type<RequirementNotificationKind>().notNull(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    payload: jsonb('payload')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    actionStatus: text('action_status')
      .$type<NotificationActionStatus>()
      .notNull()
      .default('none'),
    actedAt: timestamp('acted_at', { withTimezone: true }),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('req_notif_recipient_team_idx').on(
      table.recipientUserId,
      table.teamId,
      table.createdAt,
    ),
    index('req_notif_unread_idx')
      .on(table.recipientUserId, table.teamId)
      .where(sql`${table.readAt} IS NULL`),
    index('req_notif_pending_action_idx')
      .on(table.recipientUserId, table.teamId)
      .where(sql`${table.actionStatus} = 'pending'`),
  ],
);

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    taskId: text('task_id'),
    requirementId: text('requirement_id').references(
      (): AnyPgColumn => requirements.id,
      { onDelete: 'set null' },
    ),
    requirementStageId: text('requirement_stage_id').references(
      (): AnyPgColumn => requirementStages.id,
      { onDelete: 'set null' },
    ),
    tabOrder: integer('tab_order').notNull().default(0),
    projectId: text('project_id').references(() => projects.id, {
      onDelete: 'set null',
    }),
    departmentId: text('department_id').references(() => departments.id, {
      onDelete: 'set null',
    }),
    title: text('title').notNull(),
    mode: text('mode').$type<SessionMode>().notNull().default('direct'),
    sessionKind: text('session_kind')
      .$type<SessionKind>()
      .notNull()
      .default('standard'),
    pinned: boolean('pinned').notNull().default(false),
    triggerMode: text('trigger_mode')
      .$type<SessionTriggerMode>()
      .notNull()
      .default('auto'),
    executionMode: text('execution_mode')
      .$type<SessionExecutionMode>()
      .notNull()
      .default('node_dispatch'),
    status: text('status').$type<SessionStatus>().notNull().default('active'),
    createdByUserId: text('created_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    activeNodeId: text('active_node_id').references(() => nodes.id, {
      onDelete: 'set null',
    }),
    activeAgentKind: text('active_agent_kind')
      .$type<AgentKind>()
      .notNull()
      .default('codex'),
    modelId: text('model_id'),
    reasoningEffort: text('reasoning_effort').$type<ReasoningEffort | null>(),
    workspacePath: text('workspace_path'),
    workspaceExplicit: boolean('workspace_explicit').notNull().default(false),
    externalSessionRef: text('external_session_ref'),
    privateKnowledgeAllowed: boolean('private_knowledge_allowed')
      .notNull()
      .default(true),
    latestMessageSeq: integer('latest_message_seq').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('sessions_team_id_idx').on(table.teamId),
    index('sessions_task_id_idx').on(table.taskId),
    index('sessions_requirement_id_idx').on(table.requirementId),
    index('sessions_requirement_stage_id_idx').on(table.requirementStageId),
  ],
);

export const sessionMembers = pgTable(
  'session_members',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
    leftAt: timestamp('left_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('session_members_session_user_uidx').on(
      table.sessionId,
      table.userId,
    ),
    index('session_members_team_id_idx').on(table.teamId),
  ],
);

export const sessionMembershipIntervals = pgTable(
  'session_membership_intervals',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
    leftAt: timestamp('left_at', { withTimezone: true }),
  },
  (table) => [
    index('session_intervals_session_idx').on(table.sessionId),
    index('session_intervals_team_id_idx').on(table.teamId),
  ],
);

export const runs = pgTable(
  'runs',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    nodeId: text('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    agentKind: text('agent_kind').$type<AgentKind>().notNull(),
    triggeredByUserId: text('triggered_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    status: text('status').$type<RunStatus>().notNull().default('queued'),
    externalSessionRef: text('external_session_ref'),
    finalText: text('final_text'),
    errorMessage: text('error_message'),
    toolCallCount: integer('tool_call_count').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('runs_session_id_idx').on(table.sessionId),
    index('runs_node_id_idx').on(table.nodeId),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull().default(0),
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    authorType: text('author_type').$type<MessageAuthorType>().notNull(),
    authorUserId: text('author_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    authorDisplayName: text('author_display_name'),
    authorRole: text('author_role').$type<TeamRole | null>(),
    agentKind: text('agent_kind').$type<AgentKind | null>(),
    invokedByUserId: text('invoked_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    invokedByDisplayName: text('invoked_by_display_name'),
    sourceNodeId: text('source_node_id').references(() => nodes.id, {
      onDelete: 'set null',
    }),
    compactSummary: text('compact_summary'),
    content: text('content').notNull(),
    mentions: jsonb('mentions').$type<string[]>().notNull().default([]),
    messageKind: text('message_kind')
      .$type<MessageKind>()
      .notNull()
      .default('chat'),
    mentionedUserIds: jsonb('mentioned_user_ids')
      .$type<string[]>()
      .notNull()
      .default([]),
    mentionTargets: jsonb('mention_targets')
      .$type<MessageMentionTarget[]>()
      .notNull()
      .default([]),
    transitionPayload: jsonb('transition_payload').$type<
      RequirementTransitionPayload | null
    >(),
    cardPayload: jsonb('card_payload').$type<WorkflowCardPayload | null>(),
    botAction: jsonb('bot_action').$type<BotActionPayload | null>(),
    metadata: jsonb('metadata')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('messages_session_created_idx').on(table.sessionId, table.createdAt),
    index('messages_session_seq_idx').on(table.sessionId, table.seq),
    index('messages_session_kind_seq_idx').on(
      table.sessionId,
      table.messageKind,
      table.seq,
    ),
    index('messages_team_id_idx').on(table.teamId),
  ],
);

export const runEvents = pgTable(
  'run_events',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('run_events_run_seq_idx').on(table.runId, table.seq),
    index('run_events_team_id_idx').on(table.teamId),
  ],
);

export const runApprovals = pgTable(
  'run_approvals',
  {
    approvalId: text('approval_id').primaryKey(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    jobId: text('job_id').notNull(),
    nodeId: text('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    hostOwnerUserId: text('host_owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    actionType: text('action_type').notNull(),
    summary: text('summary').notNull(),
    command: text('command'),
    filePath: text('file_path'),
    riskLevel: text('risk_level')
      .$type<'low' | 'medium' | 'high'>()
      .notNull()
      .default('medium'),
    status: text('status').$type<ApprovalStatus>().notNull().default('pending'),
    decidedByUserId: text('decided_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (table) => [
    index('run_approvals_run_idx').on(table.runId),
    index('run_approvals_session_idx').on(table.sessionId),
    index('run_approvals_team_id_idx').on(table.teamId),
  ],
);

export const nodeDispatchJobs = pgTable(
  'node_dispatch_jobs',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    nodeId: text('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    type: text('type').$type<DispatchJobType>().notNull(),
    status: text('status').$type<DispatchJobStatus>().notNull().default('queued'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    leaseToken: text('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    result: jsonb('result').$type<Record<string, unknown> | null>(),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('dispatch_jobs_node_status_idx').on(table.nodeId, table.status),
    index('dispatch_jobs_session_idx').on(table.sessionId),
  ],
);

export const tokenUsageEvents = pgTable(
  'token_usage_events',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    nodeId: text('node_id').references(() => nodes.id, { onDelete: 'set null' }),
    gitRemote: text('git_remote'),
    requirementId: text('requirement_id').references(() => requirements.id, { onDelete: 'set null' }),
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    agentKind: text('agent_kind').$type<AgentKind>().notNull(),
    modelId: text('model_id'),
    source: text('source').$type<'desktop' | 'connector'>().notNull(),
    isBackground: boolean('is_background').notNull(),
    inputTokens: bigint('input_tokens', { mode: 'number' }),
    outputTokens: bigint('output_tokens', { mode: 'number' }),
    cachedTokens: bigint('cached_tokens', { mode: 'number' }),
    reasoningTokens: bigint('reasoning_tokens', { mode: 'number' }),
    totalTokens: bigint('total_tokens', { mode: 'number' }),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('token_usage_team_time_idx').on(table.teamId, table.occurredAt)],
);

export const knowledgeTerms = pgTable('knowledge_terms', {
  id: text('id').primaryKey(),
  teamId: text('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
  kind: text('kind').$type<'domain' | 'tag'>().notNull(),
  name: text('name').notNull(),
  aliases: jsonb('aliases').$type<string[]>().notNull().default([]),
  departmentIds: jsonb('department_ids').$type<string[]>().notNull().default([]),
  projectIds: jsonb('project_ids').$type<string[]>().notNull().default([]),
}, t => [uniqueIndex('knowledge_terms_name_idx').on(t.teamId, t.kind, t.name)]);

export const skills = pgTable(
  'skills',
  {
    departmentId: text('department_id').references(() => departments.id, { onDelete: 'restrict' }),
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    ownerUserId: text('owner_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    scope: text('scope').$type<SkillScope>().notNull().default('team'),
    enforcementMode: text('enforcement_mode')
      .$type<SkillEnforcementMode>()
      .notNull()
      .default('optional'),
    targetAgents: jsonb('target_agents')
      .$type<AgentKind[]>()
      .notNull()
      .default(['codex', 'antigravity']),
    status: text('status').$type<SkillStatus>().notNull().default('active'),
    currentVersion: integer('current_version').notNull().default(0),
    publishedVersion: integer('published_version'),
    contentHash: text('content_hash'),
    content: text('content'),
    bundleHash: text('bundle_hash'),
    fileCount: integer('file_count').notNull().default(1),
    totalSizeBytes: integer('total_size_bytes').notNull().default(0),
    containsScripts: boolean('contains_scripts').notNull().default(false),
    scriptCount: integer('script_count').notNull().default(0),
    subSkills: jsonb('sub_skills').$type<SkillSubSkillInfo[]>().notNull().default([]),
    requires: jsonb('requires').$type<SkillDependencySpec[]>().notNull().default([]),
    useCount: integer('use_count').notNull().default(0),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    embeddingJson: jsonb('embedding_json').$type<number[] | null>(),
    urgentSyncAt: timestamp('urgent_sync_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('skills_team_slug_uidx')
      .on(table.teamId, table.slug)
      .where(sql`${table.status} = 'active'`),
    index('skills_team_scope_idx').on(table.teamId, table.scope),
  ],
);

export const skillVersions = pgTable(
  'skill_versions',
  {
    learning: jsonb('learning').$type<SkillLearning>(),
    id: text('id').primaryKey(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    skillId: text('skill_id')
      .notNull()
      .references(() => skills.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    baseVersion: integer('base_version'),
    status: text('status')
      .$type<SkillVersionStatus>()
      .notNull()
      .default('draft'),
    decision: text('decision')
      .$type<SkillExtractionDecision>()
      .notNull()
      .default('create'),
    name: text('name').notNull(),
    description: text('description').notNull(),
    content: text('content').notNull(),
    contentHash: text('content_hash').notNull(),
    bundleHash: text('bundle_hash'),
    bundleFiles: jsonb('bundle_files').$type<SkillBundleFile[] | null>(),
    fileCount: integer('file_count').notNull().default(1),
    totalSizeBytes: integer('total_size_bytes').notNull().default(0),
    containsScripts: boolean('contains_scripts').notNull().default(false),
    scriptCount: integer('script_count').notNull().default(0),
    subSkills: jsonb('sub_skills').$type<SkillSubSkillInfo[]>().notNull().default([]),
    requires: jsonb('requires').$type<SkillDependencySpec[]>().notNull().default([]),
    targetAgents: jsonb('target_agents')
      .$type<AgentKind[]>()
      .notNull()
      .default(['codex', 'antigravity']),
    enforcementMode: text('enforcement_mode')
      .$type<SkillEnforcementMode>()
      .notNull()
      .default('optional'),
    sourceSessionId: text('source_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    sourceTaskId: text('source_task_id'),
    sourceNodeId: text('source_node_id').references(() => nodes.id, {
      onDelete: 'set null',
    }),
    mergedSkillIds: jsonb('merged_skill_ids')
      .$type<string[]>()
      .notNull()
      .default([]),
    createdByUserId: text('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    reviewedByUserId: text('reviewed_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    rejectionReason: text('rejection_reason'),
    changeSummary: text('change_summary'),
    gateReport: jsonb('gate_report').$type<DeterministicGateReport>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('skill_versions_skill_ver_uidx').on(table.skillId, table.version),
    index('skill_versions_status_idx').on(table.status),
    index('skill_versions_team_id_idx').on(table.teamId),
  ],
);

export const skillBlobs = pgTable(
  'skill_blobs',
  {
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    sha256: text('sha256').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    mimeType: text('mime_type'),
    isText: boolean('is_text').notNull().default(true),
    content: bytea('content').notNull(),
    createdByUserId: text('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.sha256] }),
    index('skill_blobs_team_created_idx').on(table.teamId, table.createdAt),
  ],
);

export const skillVersionFiles = pgTable(
  'skill_version_files',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    skillVersionId: text('skill_version_id')
      .notNull()
      .references(() => skillVersions.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    sha256: text('sha256').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    mode: integer('mode').notNull().default(420),
    isExecutable: boolean('is_executable').notNull().default(false),
    isScript: boolean('is_script').notNull().default(false),
    mimeType: text('mime_type'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('skill_version_files_ver_path_uidx').on(table.skillVersionId, table.path),
    index('skill_version_files_team_sha_idx').on(table.teamId, table.sha256),
    foreignKey({
      name: 'skill_version_files_team_sha_fkey',
      columns: [table.teamId, table.sha256],
      foreignColumns: [skillBlobs.teamId, skillBlobs.sha256],
    }).onDelete('no action'),
  ],
);

function knowledgeColumns() {
  return {
    domains: jsonb('domains').$type<string[]>().notNull().default([]),
    aliases: jsonb('aliases').$type<{ tag: string; alias: string }[]>().notNull().default([]),
    conditions: jsonb('conditions').$type<{ key: string; value: string }[]>().notNull().default([]),
    factKind: text('fact_kind').$type<'rule' | 'implementation' | 'observation' | 'experience'>().notNull().default('experience'),
    validFrom: timestamp('valid_from', { withTimezone: true }),
    validUntil: timestamp('valid_until', { withTimezone: true }),
    parentMemoryId: text('parent_memory_id'),
    audienceSessionId: text('audience_session_id'),
    conceptIds: jsonb('concept_ids').$type<Record<string, string>>().notNull().default({}),
  };
}

export const skillUsages = pgTable('skill_usages', {
  id: text('id').primaryKey(),
  teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
  skillVersionId: text('skill_version_id').notNull().references(() => skillVersions.id, { onDelete: 'cascade' }),
  actorUserId: text('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  contextKey: text('context_key').notNull(),
  outcome: text('outcome').$type<SkillOutcome>(),
  summary: text('summary'),
  readAt: timestamp('read_at', { withTimezone: true }).defaultNow().notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }),
}, t => [
  index('skill_usages_version_idx').on(t.skillVersionId, t.appliedAt),
  index('skill_usages_team_id_idx').on(t.teamId),
]);

export const memories = pgTable(
  'memories',
  {
    ...knowledgeColumns(),
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    ownerUserId: text('owner_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    scope: text('scope').$type<MemoryScope>().notNull().default('company'),
    projectId: text('project_id').references(() => projects.id, {
      onDelete: 'set null',
    }),
    departmentId: text('department_id').references(() => departments.id, {
      onDelete: 'set null',
    }),
    category: text('category')
      .$type<MemoryCategory>()
      .notNull()
      .default('general'),
    status: text('status').$type<MemoryStatus>().notNull().default('active'),
    title: text('title').notNull(),
    summary: text('summary'),
    content: text('content').notNull(),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    confidence: doublePrecision('confidence').notNull().default(0.5),
    corroborationCount: integer('corroboration_count').notNull().default(1),
    relatedPaths: jsonb('related_paths').$type<string[]>().notNull().default([]),
    supersededById: text('superseded_by_id').references(
      (): AnyPgColumn => memories.id,
      { onDelete: 'set null' },
    ),
    version: integer('version').notNull().default(1),
    autoExtracted: boolean('auto_extracted').notNull().default(false),
    nativeSource: text('native_source').$type<'codex_memories' | 'antigravity_knowledge'>(),
    sourceType: text('source_type')
      .$type<MemorySourceType>()
      .notNull()
      .default('manual'),
    promotedFromIds: jsonb('promoted_from_ids')
      .$type<string[]>()
      .notNull()
      .default([]),
    sourceSessionId: text('source_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    sourceTaskId: text('source_task_id'),
    sourceRequirementId: text('source_requirement_id').references(
      (): AnyPgColumn => requirements.id,
      { onDelete: 'set null' },
    ),
    sourceNodeId: text('source_node_id').references(() => nodes.id, {
      onDelete: 'set null',
    }),
    lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
    locked: boolean('locked').notNull().default(false),
    conflictNote: jsonb('conflict_note').$type<MemoryConflictNote | null>(),
    embeddingJson: jsonb('embedding_json').$type<number[] | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('memories_team_scope_idx').on(table.teamId, table.scope),
    index('memories_team_scope_status_idx').on(
      table.teamId,
      table.scope,
      table.status,
    ),
    index('memories_updated_at_idx').on(table.teamId, table.updatedAt),
  ],
);

export const memoryRevisions = pgTable(
  'memory_revisions',
  {
    ...knowledgeColumns(),
    id: text('id').primaryKey(),
    memoryId: text('memory_id')
      .notNull()
      .references(() => memories.id, { onDelete: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    title: text('title').notNull(),
    summary: text('summary'),
    content: text('content').notNull(),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    relatedPaths: jsonb('related_paths').$type<string[]>().notNull().default([]),
    status: text('status').$type<MemoryStatus>().notNull().default('active'),
    confidence: doublePrecision('confidence').notNull().default(0.5),
    corroborationCount: integer('corroboration_count').notNull().default(1),
    changeAction: text('change_action').$type<MemoryRevisionAction>().notNull(),
    changeReason: text('change_reason'),
    actorUserId: text('actor_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    sourceSessionId: text('source_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('memory_revisions_memory_ver_idx').on(table.memoryId, table.version),
  ],
);

export const memoryEvidence = pgTable('memory_evidence', {
  id: text('id').primaryKey(),
  teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
  memoryId: text('memory_id').notNull().references(() => memories.id, { onDelete: 'cascade' }),
  memoryVersion: integer('memory_version').notNull(),
  actorUserId: text('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  origin: text('origin').notNull(),
  kind: text('kind').notNull(),
  sourceId: text('source_id').notNull(),
  version: text('version'),
  locator: text('locator'),
  quote: text('quote').notNull(),
  relation: text('relation').notNull(),
  verified: boolean('verified').notNull().default(false),
  withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex('memory_evidence_origin_idx').on(t.memoryId, t.origin, t.version),
  index('memory_evidence_lookup_idx').on(t.kind, t.sourceId),
  index('memory_evidence_team_id_idx').on(t.teamId),
]);

export const memoryCorroborations = pgTable(
  'memory_corroborations',
  {
    id: text('id').primaryKey(),
    memoryId: text('memory_id')
      .notNull()
      .references(() => memories.id, { onDelete: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    sessionId: text('session_id'),
    projectId: text('project_id').references(() => projects.id, {
      onDelete: 'set null',
    }),
    departmentId: text('department_id').references(() => departments.id, {
      onDelete: 'set null',
    }),
    sourceType: text('source_type')
      .$type<MemorySourceType>()
      .notNull()
      .default('mcp_hot'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('memory_corrob_memory_idx').on(table.memoryId)],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    actorUserId: text('actor_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    actorNodeId: text('actor_node_id').references(() => nodes.id, {
      onDelete: 'set null',
    }),
    action: text('action').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id'),
    metadata: jsonb('metadata')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('audit_logs_team_created_idx').on(table.teamId, table.createdAt)],
);
