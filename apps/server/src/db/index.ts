import postgres from 'postgres';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import {
  drizzle,
  type PostgresJsDatabase,
  type PostgresJsQueryResultHKT,
} from 'drizzle-orm/postgres-js';
import * as schema from './schema.js';

export type Database = PostgresJsDatabase<typeof schema>;

/** Either the root database handle or an open transaction. */
export type DbExecutor = PgDatabase<
  PostgresJsQueryResultHKT,
  typeof schema,
  ExtractTablesWithRelations<typeof schema>
>;

export type DbTransaction = Parameters<
  Parameters<Database['transaction']>[0]
>[0];

export interface DbCapabilities {
  pgvectorAvailable: boolean;
}

export interface DbHandle {
  sql: postgres.Sql;
  db: Database;
  close: () => Promise<void>;
}

export function createDatabase(databaseUrl: string): DbHandle {
  const sql = postgres(databaseUrl, {
    max: 15,
    idle_timeout: 20,
    connect_timeout: 10,
    onnotice: () => {
      // suppress NOTICE messages during idempotent CREATE TABLE IF NOT EXISTS
    },
  });
  const db = drizzle(sql, { schema });
  return {
    sql,
    db,
    close: async () => {
      await sql.end({ timeout: 5 });
    },
  };
}

const SCHEMA_STATEMENTS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    avatar_url TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    email_verified_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ`,

  `CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    company_code TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    settings JSONB NOT NULL DEFAULT '{}'::jsonb,
    strict_stage_ownership BOOLEAN NOT NULL DEFAULT FALSE,
    default_templates_seeded BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE teams ADD COLUMN IF NOT EXISTS company_code TEXT`,
  `ALTER TABLE teams ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'`,
  `ALTER TABLE teams ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}'::jsonb`,
  `ALTER TABLE teams ADD COLUMN IF NOT EXISTS strict_stage_ownership BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE teams ADD COLUMN IF NOT EXISTS default_templates_seeded BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE teams DROP COLUMN IF EXISTS auto_skill_extract_enabled`,

  `CREATE TABLE IF NOT EXISTS server_state (
    id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    default_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
    setup_token_hash TEXT,
    setup_token_expires_at TIMESTAMPTZ,
    setup_completed_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE server_state ADD COLUMN IF NOT EXISTS skill_signing_key_id TEXT`,
  `ALTER TABLE server_state ADD COLUMN IF NOT EXISTS skill_signing_public_key_pem TEXT`,
  `ALTER TABLE server_state ADD COLUMN IF NOT EXISTS skill_signing_private_key_enc TEXT`,
  `ALTER TABLE server_state ADD COLUMN IF NOT EXISTS skill_signing_retired_public_keys JSONB NOT NULL DEFAULT '[]'::jsonb`,

  `CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    active_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS auth_sessions_user_id_idx ON auth_sessions(user_id)`,

  `CREATE TABLE IF NOT EXISTS team_members (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    join_note TEXT,
    invited_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'`,
  `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS join_note TEXT`,
  `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS invited_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL`,
  `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL`,
  `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ`,
  `CREATE UNIQUE INDEX IF NOT EXISTS team_members_team_user_uidx ON team_members(team_id, user_id)`,
  `CREATE INDEX IF NOT EXISTS team_members_team_status_idx ON team_members(team_id, status)`,

  `CREATE TABLE IF NOT EXISTS team_invites (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    code_preview TEXT NOT NULL,
    email TEXT,
    role TEXT NOT NULL DEFAULT 'member',
    require_approval BOOLEAN NOT NULL DEFAULT FALSE,
    max_uses INTEGER NOT NULL DEFAULT 1,
    used_count INTEGER NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS team_invites_team_idx ON team_invites(team_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS departments (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    description TEXT,
    created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS departments_team_slug_uidx ON departments(team_id, slug)`,
  `CREATE INDEX IF NOT EXISTS departments_team_idx ON departments(team_id)`,
  `ALTER TABLE departments ADD COLUMN IF NOT EXISTS skill_sync_mode TEXT NOT NULL DEFAULT 'inherit'`,

  `CREATE TABLE IF NOT EXISTS department_members (
    id TEXT PRIMARY KEY,
    department_id TEXT NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS dept_members_dept_user_uidx ON department_members(department_id, user_id)`,
  `CREATE INDEX IF NOT EXISTS dept_members_team_user_idx ON department_members(team_id, user_id)`,

  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    description TEXT,
    git_remote TEXT,
    git_remote_aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
    default_branch TEXT,
    primary_department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS projects_team_slug_uidx ON projects(team_id, slug)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS projects_team_git_remote_uidx ON projects(team_id, git_remote) WHERE git_remote IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS projects_team_idx ON projects(team_id)`,

  `CREATE TABLE IF NOT EXISTS project_members (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS project_members_proj_user_uidx ON project_members(project_id, user_id)`,
  `CREATE INDEX IF NOT EXISTS project_members_team_user_idx ON project_members(team_id, user_id)`,

  `CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'personal',
    status TEXT NOT NULL DEFAULT 'online',
    token_hash TEXT NOT NULL UNIQUE,
    machine_id TEXT,
    hostname TEXT,
    platform TEXT,
    connector_version TEXT,
    installed_agents JSONB NOT NULL DEFAULT '[]'::jsonb,
    workspaces JSONB NOT NULL DEFAULT '[]'::jsonb,
    synced_skill_count INTEGER NOT NULL DEFAULT 0,
    last_heartbeat_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE nodes ADD COLUMN IF NOT EXISTS machine_id TEXT`,
  `ALTER TABLE nodes ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ`,
  `ALTER TABLE nodes ADD COLUMN IF NOT EXISTS skill_sync_mode TEXT NOT NULL DEFAULT 'inherit'`,
  `ALTER TABLE nodes
    ADD COLUMN IF NOT EXISTS expected_skill_manifest_hash TEXT,
    ADD COLUMN IF NOT EXISTS applied_skill_manifest_hash TEXT,
    ADD COLUMN IF NOT EXISTS applied_skill_manifest_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS expected_memory_index_hash TEXT,
    ADD COLUMN IF NOT EXISTS applied_memory_index_hash TEXT,
    ADD COLUMN IF NOT EXISTS applied_memory_index_at TIMESTAMPTZ`,
  `CREATE INDEX IF NOT EXISTS nodes_team_id_idx ON nodes(team_id)`,
  `CREATE INDEX IF NOT EXISTS nodes_team_owner_machine_idx ON nodes(team_id, owner_user_id, machine_id)`,

  `CREATE TABLE IF NOT EXISTS node_registration_codes (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL DEFAULT 'personal',
    label TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    used_by_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS node_reg_codes_team_idx ON node_registration_codes(team_id)`,

  // Idempotently clean up legacy 5-stage Kanban tables & foreign keys (if present in existing DBs)
  `DROP TABLE IF EXISTS task_transitions CASCADE`,
  `DROP TABLE IF EXISTS tasks CASCADE`,
  `DROP TABLE IF EXISTS board_stages CASCADE`,
  `DROP TABLE IF EXISTS boards CASCADE`,

  `CREATE TABLE IF NOT EXISTS sprints (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    goal TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    start_date TEXT,
    end_date TEXT,
    created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE sprints ADD COLUMN IF NOT EXISTS department_id TEXT REFERENCES departments(id) ON DELETE RESTRICT`,
  `ALTER TABLE sprints ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`,
  `CREATE INDEX IF NOT EXISTS sprints_team_status_idx ON sprints(team_id, status)`,

  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    task_id TEXT,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'direct',
    session_kind TEXT NOT NULL DEFAULT 'standard',
    pinned BOOLEAN NOT NULL DEFAULT FALSE,
    trigger_mode TEXT NOT NULL DEFAULT 'auto',
    execution_mode TEXT NOT NULL DEFAULT 'node_dispatch',
    status TEXT NOT NULL DEFAULT 'active',
    created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    active_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
    active_agent_kind TEXT NOT NULL DEFAULT 'codex',
    model_id TEXT,
    reasoning_effort TEXT,
    workspace_path TEXT,
    external_session_ref TEXT,
    private_knowledge_allowed BOOLEAN NOT NULL DEFAULT TRUE,
    latest_message_seq INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,

  `CREATE TABLE IF NOT EXISTS requirements (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    sprint_id TEXT REFERENCES sprints(id) ON DELETE SET NULL,
    due_date DATE,
    code TEXT NOT NULL,
    title TEXT NOT NULL,
    prd_content TEXT NOT NULL DEFAULT '',
    prd_links JSONB NOT NULL DEFAULT '[]'::jsonb,
    board_status TEXT NOT NULL DEFAULT 'todo',
    priority TEXT NOT NULL DEFAULT 'medium',
    owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
    group_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    canceled_at TIMESTAMPTZ,
    canceled_reason TEXT,
    archived_at TIMESTAMPTZ,
    position INTEGER NOT NULL DEFAULT 0,
    created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE requirements ADD COLUMN IF NOT EXISTS due_date DATE`,
  `ALTER TABLE requirements ADD COLUMN IF NOT EXISTS canceled_at TIMESTAMPTZ`,
  `ALTER TABLE requirements ADD COLUMN IF NOT EXISTS canceled_reason TEXT`,
  `ALTER TABLE requirements ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`,
  `CREATE UNIQUE INDEX IF NOT EXISTS requirements_team_code_uidx ON requirements(team_id, code)`,
  `CREATE INDEX IF NOT EXISTS requirements_team_sprint_idx ON requirements(team_id, sprint_id, board_status)`,

  `CREATE TABLE IF NOT EXISTS requirement_stages (
    id TEXT PRIMARY KEY,
    requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    step_index INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    blocked_reason TEXT,
    assignee_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    assignee_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    mandatory_skill_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    handoff_prompt_hint TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE requirement_stages ADD COLUMN IF NOT EXISTS blocked_reason TEXT`,
  `ALTER TABLE requirement_stages ADD COLUMN IF NOT EXISTS depends_on_stage_ids JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE requirement_stages ADD COLUMN IF NOT EXISTS assignee_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `UPDATE requirement_stages
   SET assignee_user_ids = jsonb_build_array(assignee_user_id)
   WHERE assignee_user_id IS NOT NULL
     AND jsonb_array_length(assignee_user_ids) = 0`,
  `DO $$
  BEGIN
    IF NOT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'requirement_stages'
        AND column_name = 'step_index'
    ) THEN
      ALTER TABLE requirement_stages ADD COLUMN step_index INTEGER NOT NULL DEFAULT 0;
      UPDATE requirement_stages rs
      SET step_index = rs.position
      WHERE rs.requirement_id IN (
        SELECT requirement_id
        FROM requirement_stages
        GROUP BY requirement_id
        HAVING COUNT(*) > 1 AND BOOL_AND(step_index = 0)
      );
    END IF;
  END $$`,
  `CREATE INDEX IF NOT EXISTS req_stages_req_pos_idx ON requirement_stages(requirement_id, position)`,
  `CREATE INDEX IF NOT EXISTS req_stages_req_step_idx ON requirement_stages(requirement_id, step_index, position)`,
  `CREATE INDEX IF NOT EXISTS req_stages_assignee_idx ON requirement_stages(team_id, assignee_user_id, status)`,

  `CREATE TABLE IF NOT EXISTS requirement_templates (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    stages JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS req_templates_team_idx ON requirement_templates(team_id, updated_at DESC)`,

  // Reconcile historical requirements.board_status with derived stage status (todo | in_progress | blocked | done | canceled)
  `UPDATE requirements r
  SET board_status = CASE
    WHEN r.canceled_at IS NOT NULL THEN 'canceled'
    WHEN NOT EXISTS (
      SELECT 1 FROM requirement_stages rs
      WHERE rs.requirement_id = r.id
    ) THEN 'todo'
    WHEN NOT EXISTS (
      SELECT 1 FROM requirement_stages rs
      WHERE rs.requirement_id = r.id AND rs.status <> 'skipped'
    ) THEN 'done'
    WHEN NOT EXISTS (
      SELECT 1 FROM requirement_stages rs
      WHERE rs.requirement_id = r.id AND rs.status <> 'skipped' AND rs.status <> 'done'
    ) THEN 'done'
    WHEN EXISTS (
      SELECT 1 FROM requirement_stages rs
      WHERE rs.requirement_id = r.id AND rs.status = 'blocked'
    ) AND NOT EXISTS (
      SELECT 1 FROM requirement_stages rs
      WHERE rs.requirement_id = r.id AND rs.status = 'active'
    ) THEN 'blocked'
    WHEN NOT EXISTS (
      SELECT 1 FROM requirement_stages rs
      WHERE rs.requirement_id = r.id AND rs.status <> 'skipped' AND rs.status <> 'pending'
    ) THEN 'todo'
    ELSE 'in_progress'
  END
  WHERE r.board_status IS DISTINCT FROM CASE
    WHEN r.canceled_at IS NOT NULL THEN 'canceled'
    WHEN NOT EXISTS (
      SELECT 1 FROM requirement_stages rs
      WHERE rs.requirement_id = r.id
    ) THEN 'todo'
    WHEN NOT EXISTS (
      SELECT 1 FROM requirement_stages rs
      WHERE rs.requirement_id = r.id AND rs.status <> 'skipped'
    ) THEN 'done'
    WHEN NOT EXISTS (
      SELECT 1 FROM requirement_stages rs
      WHERE rs.requirement_id = r.id AND rs.status <> 'skipped' AND rs.status <> 'done'
    ) THEN 'done'
    WHEN EXISTS (
      SELECT 1 FROM requirement_stages rs
      WHERE rs.requirement_id = r.id AND rs.status = 'blocked'
    ) AND NOT EXISTS (
      SELECT 1 FROM requirement_stages rs
      WHERE rs.requirement_id = r.id AND rs.status = 'active'
    ) THEN 'blocked'
    WHEN NOT EXISTS (
      SELECT 1 FROM requirement_stages rs
      WHERE rs.requirement_id = r.id AND rs.status <> 'skipped' AND rs.status <> 'pending'
    ) THEN 'todo'
    ELSE 'in_progress'
  END`,

  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS requirement_id TEXT REFERENCES requirements(id) ON DELETE SET NULL`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS requirement_stage_id TEXT REFERENCES requirement_stages(id) ON DELETE SET NULL`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS tab_order INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS department_id TEXT REFERENCES departments(id) ON DELETE SET NULL`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS execution_mode TEXT NOT NULL DEFAULT 'node_dispatch'`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS latest_message_seq INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS session_kind TEXT NOT NULL DEFAULT 'standard'`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model_id TEXT`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS reasoning_effort TEXT`,
  `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS workspace_explicit BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE sessions DROP COLUMN IF EXISTS handoff_summary`,
  `UPDATE sessions SET execution_mode = 'distributed_local', active_node_id = NULL WHERE mode = 'group' AND (execution_mode <> 'distributed_local' OR active_node_id IS NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS sessions_team_id_idx ON sessions(team_id)`,
  `CREATE INDEX IF NOT EXISTS sessions_task_id_idx ON sessions(task_id)`,
  `CREATE INDEX IF NOT EXISTS sessions_requirement_id_idx ON sessions(requirement_id)`,
  `CREATE INDEX IF NOT EXISTS sessions_requirement_stage_id_idx ON sessions(requirement_stage_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sessions_req_group_uidx ON sessions(requirement_id) WHERE session_kind = 'requirement_group' AND requirement_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS session_members (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    left_at TIMESTAMPTZ
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS session_members_session_user_uidx ON session_members(session_id, user_id)`,

  `CREATE TABLE IF NOT EXISTS session_membership_intervals (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    left_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS session_intervals_session_idx ON session_membership_intervals(session_id)`,

  `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    agent_kind TEXT NOT NULL,
    triggered_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    external_session_ref TEXT,
    final_text TEXT,
    error_message TEXT,
    tool_call_count INTEGER NOT NULL DEFAULT 0,
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS runs_session_id_idx ON runs(session_id)`,
  `CREATE INDEX IF NOT EXISTS runs_node_id_idx ON runs(node_id)`,

  `CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL DEFAULT 0,
    run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    author_type TEXT NOT NULL,
    author_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    author_display_name TEXT,
    author_role TEXT,
    agent_kind TEXT,
    invoked_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    invoked_by_display_name TEXT,
    source_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
    compact_summary TEXT,
    content TEXT NOT NULL,
    mentions JSONB NOT NULL DEFAULT '[]'::jsonb,
    message_kind TEXT NOT NULL DEFAULT 'chat',
    mentioned_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    mention_targets JSONB NOT NULL DEFAULT '[]'::jsonb,
    transition_payload JSONB,
    card_payload JSONB,
    bot_action JSONB,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS seq INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS invoked_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS invoked_by_display_name TEXT`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS source_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS compact_summary TEXT`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS message_kind TEXT NOT NULL DEFAULT 'chat'`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS mentioned_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS mention_targets JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS transition_payload JSONB`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS card_payload JSONB`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS bot_action JSONB`,
  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
  `CREATE INDEX IF NOT EXISTS messages_session_created_idx ON messages(session_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS messages_session_seq_idx ON messages(session_id, seq)`,
  `CREATE INDEX IF NOT EXISTS messages_session_kind_seq_idx ON messages(session_id, message_kind, seq)`,
  `CREATE INDEX IF NOT EXISTS messages_card_handoff_idx ON messages((card_payload->>'handoffId')) WHERE card_payload IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS run_events (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS run_events_run_seq_idx ON run_events(run_id, seq)`,

  `CREATE TABLE IF NOT EXISTS run_approvals (
    approval_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    job_id TEXT NOT NULL,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    host_owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    action_type TEXT NOT NULL,
    summary TEXT NOT NULL,
    command TEXT,
    file_path TEXT,
    risk_level TEXT NOT NULL DEFAULT 'medium',
    status TEXT NOT NULL DEFAULT 'pending',
    decided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    decided_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS run_approvals_run_idx ON run_approvals(run_id)`,
  `CREATE INDEX IF NOT EXISTS run_approvals_session_idx ON run_approvals(session_id)`,

  `CREATE TABLE IF NOT EXISTS node_dispatch_jobs (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    payload JSONB NOT NULL,
    lease_token TEXT,
    lease_expires_at TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    result JSONB,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS dispatch_jobs_node_status_idx ON node_dispatch_jobs(node_id, status)`,
  `CREATE INDEX IF NOT EXISTS dispatch_jobs_session_idx ON node_dispatch_jobs(session_id)`,

  `CREATE TABLE IF NOT EXISTS token_usage_events (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    git_remote TEXT,
    requirement_id TEXT REFERENCES requirements(id) ON DELETE SET NULL,
    run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    agent_kind TEXT NOT NULL,
    model_id TEXT,
    source TEXT NOT NULL,
    is_background BOOLEAN NOT NULL,
    input_tokens BIGINT,
    output_tokens BIGINT,
    cached_tokens BIGINT,
    reasoning_tokens BIGINT,
    total_tokens BIGINT,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE token_usage_events ADD COLUMN IF NOT EXISTS node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL`,
  `CREATE INDEX IF NOT EXISTS token_usage_team_time_idx ON token_usage_events(team_id, occurred_at)`,

  `CREATE TABLE IF NOT EXISTS knowledge_terms (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('domain','tag')),
    name TEXT NOT NULL,
    aliases JSONB NOT NULL DEFAULT '[]',
    department_ids JSONB NOT NULL DEFAULT '[]',
    project_ids JSONB NOT NULL DEFAULT '[]'
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS knowledge_terms_name_idx ON knowledge_terms(team_id,kind,name)`,
  `CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'team',
    enforcement_mode TEXT NOT NULL DEFAULT 'optional',
    target_agents JSONB NOT NULL DEFAULT '["codex","antigravity"]'::jsonb,
    status TEXT NOT NULL DEFAULT 'active',
    current_version INTEGER NOT NULL DEFAULT 0,
    published_version INTEGER,
    content_hash TEXT,
    content TEXT,
    use_count INTEGER NOT NULL DEFAULT 0,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE skills ADD COLUMN IF NOT EXISTS department_id TEXT REFERENCES departments(id) ON DELETE RESTRICT`,
  `ALTER TABLE skills ADD COLUMN IF NOT EXISTS embedding_json JSONB`,
  `ALTER TABLE skills ADD COLUMN IF NOT EXISTS urgent_sync_at TIMESTAMPTZ`,
  `ALTER TABLE skills ADD COLUMN IF NOT EXISTS bundle_hash TEXT`,
  `ALTER TABLE skills ADD COLUMN IF NOT EXISTS file_count INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE skills ADD COLUMN IF NOT EXISTS total_size_bytes INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE skills ADD COLUMN IF NOT EXISTS contains_scripts BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE skills ADD COLUMN IF NOT EXISTS script_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE skills ADD COLUMN IF NOT EXISTS sub_skills JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE skills ADD COLUMN IF NOT EXISTS requires JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `DO $$
   BEGIN
     IF EXISTS (
       SELECT 1
       FROM pg_indexes
       WHERE schemaname = current_schema()
         AND tablename = 'skills'
         AND indexname = 'skills_team_slug_uidx'
         AND indexdef NOT ILIKE '%WHERE%status%active%'
     ) THEN
       DROP INDEX skills_team_slug_uidx;
     END IF;
   END $$`,
  `CREATE UNIQUE INDEX IF NOT EXISTS skills_team_slug_uidx ON skills(team_id, slug) WHERE status = 'active'`,
  `CREATE INDEX IF NOT EXISTS skills_team_scope_idx ON skills(team_id, scope)`,

  `CREATE TABLE IF NOT EXISTS skill_versions (
    id TEXT PRIMARY KEY,
    skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    base_version INTEGER,
    status TEXT NOT NULL DEFAULT 'draft',
    decision TEXT NOT NULL DEFAULT 'create',
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    target_agents JSONB NOT NULL DEFAULT '["codex","antigravity"]'::jsonb,
    enforcement_mode TEXT NOT NULL DEFAULT 'optional',
    source_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    source_task_id TEXT,
    source_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
    merged_skill_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    rejection_reason TEXT,
    change_summary TEXT,
    gate_report JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at TIMESTAMPTZ
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS skill_versions_skill_ver_uidx ON skill_versions(skill_id, version)`,
  `CREATE INDEX IF NOT EXISTS skill_versions_status_idx ON skill_versions(status)`,
  `ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS learning JSONB`,
  `ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS bundle_hash TEXT`,
  `ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS bundle_files JSONB`,
  `ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS file_count INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS total_size_bytes INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS contains_scripts BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS script_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS sub_skills JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS requires JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `CREATE TABLE IF NOT EXISTS skill_blobs (
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    mime_type TEXT,
    is_text BOOLEAN NOT NULL DEFAULT TRUE,
    content BYTEA NOT NULL,
    created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (team_id, sha256)
  )`,
  `CREATE INDEX IF NOT EXISTS skill_blobs_team_created_idx ON skill_blobs(team_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS skill_version_files (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    skill_version_id TEXT NOT NULL REFERENCES skill_versions(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    mode INTEGER NOT NULL DEFAULT 420,
    is_executable BOOLEAN NOT NULL DEFAULT FALSE,
    is_script BOOLEAN NOT NULL DEFAULT FALSE,
    mime_type TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT skill_version_files_team_sha_fkey FOREIGN KEY (team_id, sha256)
      REFERENCES skill_blobs(team_id, sha256) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED
  )`,
  `DO $$
  DECLARE
    fk_rec RECORD;
    needs_recreate BOOLEAN := FALSE;
  BEGIN
    FOR fk_rec IN
      SELECT c.conname, c.confdeltype, c.condeferrable, c.condeferred
      FROM pg_constraint c
      WHERE c.conrelid = 'skill_version_files'::regclass
        AND c.confrelid = 'skill_blobs'::regclass
        AND c.contype = 'f'
    LOOP
      IF fk_rec.confdeltype <> 'a' OR NOT fk_rec.condeferrable OR NOT fk_rec.condeferred THEN
        EXECUTE format('ALTER TABLE skill_version_files DROP CONSTRAINT %I', fk_rec.conname);
        needs_recreate := TRUE;
      END IF;
    END LOOP;
    IF needs_recreate OR NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'skill_version_files'::regclass
        AND confrelid = 'skill_blobs'::regclass
        AND contype = 'f'
    ) THEN
      ALTER TABLE skill_version_files
        ADD CONSTRAINT skill_version_files_team_sha_fkey
        FOREIGN KEY (team_id, sha256) REFERENCES skill_blobs(team_id, sha256)
        ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED;
    END IF;
  END $$`,
  `CREATE UNIQUE INDEX IF NOT EXISTS skill_version_files_ver_path_uidx ON skill_version_files(skill_version_id, path)`,
  `CREATE INDEX IF NOT EXISTS skill_version_files_team_sha_idx ON skill_version_files(team_id, sha256)`,
  `CREATE TABLE IF NOT EXISTS skill_usages (
    id TEXT PRIMARY KEY,
    skill_version_id TEXT NOT NULL REFERENCES skill_versions(id) ON DELETE CASCADE,
    actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    context_key TEXT NOT NULL,
    outcome TEXT,
    summary TEXT,
    read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    applied_at TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS skill_usages_version_idx ON skill_usages(skill_version_id, applied_at)`,
  `DROP TABLE IF EXISTS skill_generation_jobs`,

  `CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    scope TEXT NOT NULL DEFAULT 'company',
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
    category TEXT NOT NULL DEFAULT 'general',
    status TEXT NOT NULL DEFAULT 'active',
    title TEXT NOT NULL,
    summary TEXT,
    content TEXT NOT NULL,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    confidence DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    corroboration_count INTEGER NOT NULL DEFAULT 1,
    related_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
    superseded_by_id TEXT REFERENCES memories(id) ON DELETE SET NULL,
    version INTEGER NOT NULL DEFAULT 1,
    auto_extracted BOOLEAN NOT NULL DEFAULT FALSE,
    source_type TEXT NOT NULL DEFAULT 'manual',
    promoted_from_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    source_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    source_task_id TEXT,
    source_requirement_id TEXT REFERENCES requirements(id) ON DELETE SET NULL,
    source_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
    last_verified_at TIMESTAMPTZ,
    embedding_json JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE memories ALTER COLUMN scope SET DEFAULT 'company'`,
  `UPDATE memories SET scope = 'company' WHERE scope = 'team'`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS native_source TEXT`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS department_id TEXT REFERENCES departments(id) ON DELETE SET NULL`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'general'`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS confidence DOUBLE PRECISION NOT NULL DEFAULT 0.5`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS corroboration_count INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS related_paths JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS superseded_by_id TEXT REFERENCES memories(id) ON DELETE SET NULL`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS auto_extracted BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS source_type TEXT NOT NULL DEFAULT 'manual'`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS promoted_from_ids JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS source_requirement_id TEXT REFERENCES requirements(id) ON DELETE SET NULL`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS source_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS locked BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS conflict_note JSONB`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS summary TEXT`,
  `ALTER TABLE memories ADD COLUMN IF NOT EXISTS embedding_json JSONB`,
  `CREATE INDEX IF NOT EXISTS memories_team_scope_idx ON memories(team_id, scope)`,
  `CREATE INDEX IF NOT EXISTS memories_team_scope_status_idx ON memories(team_id, scope, status)`,
  `CREATE INDEX IF NOT EXISTS memories_project_idx ON memories(team_id, project_id) WHERE project_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS memories_department_idx ON memories(team_id, department_id) WHERE department_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS memories_source_req_idx ON memories(source_requirement_id) WHERE source_requirement_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS memories_updated_at_idx ON memories(team_id, updated_at)`,
  `CREATE INDEX IF NOT EXISTS memories_tags_gin_idx ON memories USING gin (tags)`,

  `CREATE TABLE IF NOT EXISTS stage_handoffs (
    id TEXT PRIMARY KEY,
    requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    from_stage_id TEXT NOT NULL REFERENCES requirement_stages(id) ON DELETE CASCADE,
    to_stage_id TEXT REFERENCES requirement_stages(id) ON DELETE SET NULL,
    version INTEGER NOT NULL DEFAULT 1,
    handoff_kind TEXT NOT NULL DEFAULT 'stage_complete',
    sync_only BOOLEAN NOT NULL DEFAULT FALSE,
    markdown_content TEXT NOT NULL,
    git_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
    generated_by_agent_kind TEXT,
    confirmed_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sync_memory_id TEXT REFERENCES memories(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE stage_handoffs ADD COLUMN IF NOT EXISTS handoff_kind TEXT NOT NULL DEFAULT 'stage_complete'`,
  `ALTER TABLE stage_handoffs ADD COLUMN IF NOT EXISTS to_stage_ids JSONB`,
  `ALTER TABLE stage_handoffs ADD COLUMN IF NOT EXISTS reply_to_handoff_ids JSONB`,
  `ALTER TABLE stage_handoffs ADD COLUMN IF NOT EXISTS review_decision TEXT`,
  `CREATE INDEX IF NOT EXISTS stage_handoffs_req_idx ON stage_handoffs(requirement_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS requirement_notifications (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    requirement_id TEXT REFERENCES requirements(id) ON DELETE CASCADE,
    stage_id TEXT REFERENCES requirement_stages(id) ON DELETE SET NULL,
    handoff_id TEXT REFERENCES stage_handoffs(id) ON DELETE SET NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    action_status TEXT NOT NULL DEFAULT 'none',
    acted_at TIMESTAMPTZ,
    read_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE requirement_notifications ADD COLUMN IF NOT EXISTS action_status TEXT NOT NULL DEFAULT 'none'`,
  `ALTER TABLE requirement_notifications ADD COLUMN IF NOT EXISTS acted_at TIMESTAMPTZ`,
  // Flat stage model: step_index is a deprecated mirror of position
  `UPDATE requirement_stages SET step_index = position WHERE step_index IS DISTINCT FROM position`,
  `CREATE INDEX IF NOT EXISTS req_notif_recipient_team_idx ON requirement_notifications(recipient_user_id, team_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS req_notif_unread_idx ON requirement_notifications(recipient_user_id, team_id) WHERE read_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS req_notif_pending_action_idx ON requirement_notifications(recipient_user_id, team_id) WHERE action_status = 'pending'`,

  `CREATE TABLE IF NOT EXISTS memory_revisions (
    id TEXT PRIMARY KEY,
    memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    summary TEXT,
    content TEXT NOT NULL,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    related_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'active',
    confidence DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    corroboration_count INTEGER NOT NULL DEFAULT 1,
    change_action TEXT NOT NULL,
    change_reason TEXT,
    actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    source_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS memory_revisions_memory_ver_idx ON memory_revisions(memory_id, version DESC)`,
  `ALTER TABLE memory_revisions ADD COLUMN IF NOT EXISTS summary TEXT`,

  ...['memories', 'memory_revisions'].map((table) => `ALTER TABLE ${table}
    ADD COLUMN IF NOT EXISTS domains JSONB NOT NULL DEFAULT '[]',
    ADD COLUMN IF NOT EXISTS aliases JSONB NOT NULL DEFAULT '[]',
    ADD COLUMN IF NOT EXISTS conditions JSONB NOT NULL DEFAULT '[]',
    ADD COLUMN IF NOT EXISTS fact_kind TEXT NOT NULL DEFAULT 'experience',
    ADD COLUMN IF NOT EXISTS valid_from TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS valid_until TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS parent_memory_id TEXT,
    ADD COLUMN IF NOT EXISTS audience_session_id TEXT,
    ADD COLUMN IF NOT EXISTS concept_ids JSONB NOT NULL DEFAULT '{}'`),
  // Previous watchers appended an origin marker to business tags. Preserve its provenance.
  `UPDATE memories SET
    native_source = CASE WHEN tags ? 'codex-native' THEN 'codex_memories' ELSE 'antigravity_knowledge' END,
    tags = tags - 'codex-native' - 'antigravity-native',
    concept_ids = concept_ids - 'tag:codex-native' - 'tag:antigravity-native',
    embedding_json = NULL, updated_at = NOW()
    WHERE source_type='native_watcher' AND native_source IS NULL
      AND (tags ? 'codex-native' OR tags ? 'antigravity-native')`,
  `ALTER TABLE stage_handoffs ADD COLUMN IF NOT EXISTS memory_origin_id TEXT,
    ADD COLUMN IF NOT EXISTS memory_retired_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS memory_evidence (
    id TEXT PRIMARY KEY,
    memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    memory_version INTEGER NOT NULL,
    actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    origin TEXT NOT NULL,
    kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    version TEXT,
    locator TEXT,
    quote TEXT NOT NULL,
    relation TEXT NOT NULL,
    verified BOOLEAN NOT NULL DEFAULT FALSE,
    withdrawn_at TIMESTAMPTZ,
    retired_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS memory_evidence_origin_idx ON memory_evidence(memory_id, origin, version)`,
  `CREATE INDEX IF NOT EXISTS memory_evidence_lookup_idx ON memory_evidence(kind, source_id)`,

  `CREATE TABLE IF NOT EXISTS memory_corroborations (
    id TEXT PRIMARY KEY,
    memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    session_id TEXT,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    department_id TEXT REFERENCES departments(id) ON DELETE SET NULL,
    source_type TEXT NOT NULL DEFAULT 'mcp_hot',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS memory_corrob_memory_idx ON memory_corroborations(memory_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS memory_corrob_dedup_uidx ON memory_corroborations(memory_id, COALESCE(user_id, ''), COALESCE(session_id, ''))`,

  // Backfill monotonic seq for historical messages and distributed_local for unbound group sessions
  `WITH numbered AS (
    SELECT id, session_id,
           ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at ASC, id ASC) AS rn
    FROM messages
    WHERE seq = 0
  )
  UPDATE messages m
  SET seq = n.rn
  FROM numbered n
  WHERE m.id = n.id`,
  `UPDATE sessions s
  SET latest_message_seq = COALESCE((SELECT MAX(seq) FROM messages m WHERE m.session_id = s.id), 0)
  WHERE s.latest_message_seq = 0`,
  `UPDATE sessions
  SET execution_mode = 'distributed_local'
  WHERE mode = 'group' AND execution_mode = 'node_dispatch' AND active_node_id IS NULL`,

  `CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    actor_node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS audit_logs_team_created_idx ON audit_logs(team_id, created_at)`,

  // PostgreSQL delivers NOTIFY only on commit and folds equal payloads within a
  // transaction. Route to the current audience, never send record IDs or text.
  `CREATE INDEX IF NOT EXISTS memories_audience_idx ON memories(audience_session_id)
    WHERE audience_session_id IS NOT NULL`,
  `DROP FUNCTION IF EXISTS tboat_notify_knowledge(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT)`,
  `CREATE OR REPLACE FUNCTION tboat_notify_knowledge(
    team TEXT, resource TEXT, visibility TEXT, owner_id TEXT, dept TEXT, audience TEXT, urgent BOOLEAN DEFAULT FALSE
  ) RETURNS VOID LANGUAGE plpgsql AS $$
  BEGIN
    PERFORM pg_notify(
      'tboat_knowledge',
      json_build_array(team, member.user_id, resource, CASE WHEN urgent THEN '1' ELSE '0' END)::text
    )
    FROM team_members member
    WHERE member.team_id = team
      AND member.status = 'active'
      AND (visibility <> 'private' OR member.user_id = owner_id)
      AND (
        (visibility <> 'department' AND dept IS NULL)
        OR member.role IN ('owner', 'admin')
        OR EXISTS (
          SELECT 1 FROM department_members dm WHERE dm.department_id = dept
            AND dm.team_id = team AND dm.user_id = member.user_id
        )
      )
      AND (audience IS NULL OR EXISTS (
        SELECT 1 FROM session_members sm WHERE sm.session_id = audience
          AND sm.user_id = member.user_id AND sm.left_at IS NULL
      ));
  END $$`,
  `CREATE OR REPLACE FUNCTION tboat_knowledge_changed() RETURNS TRIGGER LANGUAGE plpgsql AS $$
  DECLARE
    item RECORD;
    parent_skill RECORD;
    team TEXT;
    is_urgent BOOLEAN := FALSE;
  BEGIN
    IF TG_OP = 'DELETE' THEN item := OLD; ELSE item := NEW; END IF;
    IF TG_TABLE_NAME = 'memories' THEN
      IF TG_OP = 'UPDATE' AND
        (OLD.scope, OLD.owner_user_id, OLD.department_id, OLD.audience_session_id) IS DISTINCT FROM
        (NEW.scope, NEW.owner_user_id, NEW.department_id, NEW.audience_session_id) THEN
        PERFORM tboat_notify_knowledge(OLD.team_id, 'memory', OLD.scope, OLD.owner_user_id,
          OLD.department_id, OLD.audience_session_id, FALSE);
      END IF;
      PERFORM tboat_notify_knowledge(item.team_id, 'memory', item.scope, item.owner_user_id,
        item.department_id, item.audience_session_id, FALSE);
      -- A changed answer can affect the executable Skill manifest even when
      -- its published version did not change. Notify only the Skill audience.
      IF TG_OP <> 'INSERT' OR item.superseded_by_id IS NOT NULL THEN
        PERFORM tboat_notify_knowledge(item.team_id, 'skill', 'team', NULL, dept.department_id, NULL, FALSE)
        FROM (
          SELECT DISTINCT s.department_id
          FROM skills s JOIN skill_versions v ON v.skill_id = s.id AND v.version = s.published_version
          WHERE s.team_id = item.team_id AND s.scope = 'team' AND s.status = 'active'
            AND (v.learning->'memoryIds') ?| ARRAY[item.id, item.superseded_by_id]
        ) dept;
      END IF;
    ELSIF TG_TABLE_NAME = 'skills' THEN
      IF TG_OP = 'UPDATE' AND
        (OLD.current_version, OLD.published_version, OLD.status, OLD.name, OLD.description, OLD.enforcement_mode, OLD.target_agents, OLD.urgent_sync_at, OLD.bundle_hash, OLD.contains_scripts)
        IS NOT DISTINCT FROM
        (NEW.current_version, NEW.published_version, NEW.status, NEW.name, NEW.description, NEW.enforcement_mode, NEW.target_agents, NEW.urgent_sync_at, NEW.bundle_hash, NEW.contains_scripts)
        THEN RETURN NULL;
      END IF;
      is_urgent := (
        TG_OP = 'UPDATE'
        AND (
          NEW.urgent_sync_at IS DISTINCT FROM OLD.urgent_sync_at
          OR (OLD.status = 'active' AND NEW.status IN ('deprecated', 'archived'))
        )
      );
      IF item.published_version IS NULL THEN
        -- Unpublished draft-only skill: notify admins/owners and the author directly.
        PERFORM pg_notify(
          'tboat_knowledge',
          json_build_array(item.team_id, member.user_id, 'skill', CASE WHEN is_urgent THEN '1' ELSE '0' END)::text
        )
        FROM team_members member
        WHERE member.team_id = item.team_id
          AND member.status = 'active'
          AND (member.role IN ('owner', 'admin') OR member.user_id = item.owner_user_id);
      ELSE
        PERFORM tboat_notify_knowledge(item.team_id, 'skill', item.scope, item.owner_user_id, item.department_id, NULL, is_urgent);
      END IF;
    ELSIF TG_TABLE_NAME = 'skill_versions' THEN
      SELECT s.team_id, s.owner_user_id, s.scope, s.department_id INTO parent_skill
      FROM skills s WHERE s.id = item.skill_id LIMIT 1;
      IF FOUND THEN
        PERFORM pg_notify(
          'tboat_knowledge',
          json_build_array(parent_skill.team_id, member.user_id, 'skill', '0')::text
        )
        FROM team_members member
        WHERE member.team_id = parent_skill.team_id
          AND member.status = 'active'
          AND (
            member.role IN ('owner', 'admin')
            OR member.user_id = item.created_by_user_id
            OR member.user_id = parent_skill.owner_user_id
          );
      END IF;
    ELSIF TG_TABLE_NAME = 'session_members' THEN
      SELECT m.team_id INTO team FROM memories m WHERE m.audience_session_id = item.session_id LIMIT 1;
      IF FOUND THEN
        PERFORM pg_notify('tboat_knowledge', json_build_array(team, item.user_id, 'memory', '0')::text);
      END IF;
    ELSIF TG_TABLE_NAME = 'sessions' THEN
      IF EXISTS (SELECT 1 FROM memories m WHERE m.audience_session_id = item.id) THEN
        PERFORM tboat_notify_knowledge(item.team_id, 'memory', 'company', NULL, NULL, item.id, FALSE);
      END IF;
    ELSIF TG_TABLE_NAME = 'knowledge_terms' THEN
      PERFORM tboat_notify_knowledge(item.team_id, 'both', 'company', NULL, NULL, NULL, FALSE);
    ELSE
      -- Include the departing member, even when the membership row is gone.
      PERFORM pg_notify('tboat_knowledge', json_build_array(item.team_id, item.user_id, 'both', '0')::text);
    END IF;
    RETURN NULL;
  END $$`,
  `CREATE OR REPLACE TRIGGER knowledge_memories AFTER INSERT OR DELETE OR UPDATE OF
    version, status, scope, owner_user_id, department_id, project_id, audience_session_id, parent_memory_id,
    superseded_by_id, valid_from, valid_until, locked, conflict_note
    ON memories FOR EACH ROW EXECUTE FUNCTION tboat_knowledge_changed()`,
  `CREATE OR REPLACE TRIGGER knowledge_skills AFTER INSERT OR DELETE OR UPDATE OF
    current_version, published_version, status, name, description, enforcement_mode, target_agents, urgent_sync_at, bundle_hash, contains_scripts
    ON skills FOR EACH ROW EXECUTE FUNCTION tboat_knowledge_changed()`,
  `CREATE OR REPLACE TRIGGER knowledge_skill_versions AFTER INSERT OR UPDATE OF status
    ON skill_versions FOR EACH ROW EXECUTE FUNCTION tboat_knowledge_changed()`,
  `CREATE OR REPLACE TRIGGER knowledge_departments AFTER INSERT OR DELETE
    ON department_members FOR EACH ROW EXECUTE FUNCTION tboat_knowledge_changed()`,
  `CREATE OR REPLACE TRIGGER knowledge_teams AFTER INSERT OR DELETE OR UPDATE OF status
    ON team_members FOR EACH ROW EXECUTE FUNCTION tboat_knowledge_changed()`,
  `CREATE OR REPLACE TRIGGER knowledge_groups AFTER INSERT OR DELETE OR UPDATE OF left_at
    ON session_members FOR EACH ROW EXECUTE FUNCTION tboat_knowledge_changed()`,
  `CREATE OR REPLACE TRIGGER knowledge_sessions AFTER UPDATE OF status ON sessions
    FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION tboat_knowledge_changed()`,
  `CREATE OR REPLACE TRIGGER knowledge_terms_changed AFTER INSERT OR DELETE OR UPDATE
    ON knowledge_terms FOR EACH ROW EXECUTE FUNCTION tboat_knowledge_changed()`,

  // ============================================================
  // Phase 2: Multi-Tenant Readiness & Child-Table team_id Backfill
  // ============================================================

  // 1. teams.company_code normalized backfill (idempotent, avoids reserved words, invalid lengths, and collisions)
  `DO $$
  DECLARE
    rec RECORD;
    candidate TEXT;
    suffix TEXT;
    reserved CONSTANT TEXT[] := ARRAY[
      'www','api','app','admin','mcp','auth','login','logout','setup',
      'console','cloud','billing','pay','status','health','metrics',
      'docs','help','support','blog','mail','smtp','imap','ftp',
      'static','assets','cdn','files','media','ws','wss','sse',
      'tboat','system','root','internal','operator','public','private',
      'well-known','test','staging','dev','prod','demo','sandbox'
    ];
  BEGIN
    FOR rec IN SELECT id, slug FROM teams WHERE company_code IS NULL ORDER BY created_at ASC, id ASC LOOP
      candidate := lower(regexp_replace(coalesce(rec.slug, ''), '[^a-z0-9-]+', '-', 'g'));
      candidate := regexp_replace(candidate, '-{2,}', '-', 'g');
      candidate := regexp_replace(candidate, '^-+|-+$', '', 'g');
      candidate := left(candidate, 32);
      candidate := regexp_replace(candidate, '-+$', '', 'g');
      suffix := substr(md5(rec.id), 1, 6);

      IF length(candidate) < 3
         OR candidate !~ '^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$'
         OR position('--' in candidate) > 0
         OR candidate = ANY(reserved) THEN
        candidate := coalesce(nullif(left(regexp_replace(candidate, '[^a-z0-9]', '', 'g'), 20), ''), 'org') || '-' || suffix;
      END IF;

      WHILE EXISTS (SELECT 1 FROM teams t WHERE t.company_code = candidate AND t.id <> rec.id) LOOP
        candidate := coalesce(nullif(left(regexp_replace(candidate, '[^a-z0-9]', '', 'g'), 18), ''), 'org') || '-' || substr(md5(rec.id || candidate), 1, 6);
      END LOOP;

      UPDATE teams SET company_code = candidate WHERE id = rec.id AND company_code IS NULL;
    END LOOP;
  END $$`,
  `CREATE UNIQUE INDEX IF NOT EXISTS teams_company_code_uidx ON teams(company_code) WHERE company_code IS NOT NULL`,

  // 2. auth_sessions.tenant_team_id (prioritize active team memberships)
  `ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS tenant_team_id TEXT REFERENCES teams(id) ON DELETE CASCADE`,
  `UPDATE auth_sessions s
     SET tenant_team_id = COALESCE(
       s.active_team_id,
       (SELECT tm.team_id FROM team_members tm
         WHERE tm.user_id = s.user_id
         ORDER BY (tm.status = 'active') DESC, tm.created_at ASC
         LIMIT 1),
       (SELECT default_team_id FROM server_state WHERE id = 1)
     )
   WHERE s.tenant_team_id IS NULL`,
  `CREATE INDEX IF NOT EXISTS auth_sessions_tenant_user_idx ON auth_sessions(tenant_team_id, user_id)`,

  // 3. users.tenant_team_id + evolve global UNIQUE(email) -> tenant-scoped UNIQUE(tenant_team_id, email)
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS tenant_team_id TEXT REFERENCES teams(id) ON DELETE CASCADE`,
  `ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_key`,
  `ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_unique`,
  `DROP INDEX IF EXISTS users_email_unique`,
  `WITH candidate_tenants AS (
     SELECT
       u.id,
       u.email,
       COALESCE(
         (SELECT default_team_id FROM server_state WHERE id = 1),
         (SELECT tm.team_id FROM team_members tm
           WHERE tm.user_id = u.id
           ORDER BY (tm.status = 'active') DESC, tm.created_at ASC
           LIMIT 1)
       ) AS target_team_id
     FROM users u
     WHERE u.tenant_team_id IS NULL
   )
   UPDATE users u
      SET tenant_team_id = c.target_team_id
     FROM candidate_tenants c
    WHERE u.id = c.id
      AND c.target_team_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM users u2
         WHERE u2.tenant_team_id = c.target_team_id
           AND u2.email = u.email
           AND u2.id <> u.id
      )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS users_tenant_email_uidx ON users(tenant_team_id, email) WHERE tenant_team_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS users_global_email_uidx ON users(email) WHERE tenant_team_id IS NULL`,

  // 4. Backfill team_id + indexes across all 8 remaining child tables
  `ALTER TABLE session_members ADD COLUMN IF NOT EXISTS team_id TEXT REFERENCES teams(id) ON DELETE CASCADE`,
  `UPDATE session_members t SET team_id = p.team_id FROM sessions p WHERE t.session_id = p.id AND t.team_id IS NULL`,
  `CREATE INDEX IF NOT EXISTS session_members_team_id_idx ON session_members(team_id)`,

  `ALTER TABLE session_membership_intervals ADD COLUMN IF NOT EXISTS team_id TEXT REFERENCES teams(id) ON DELETE CASCADE`,
  `UPDATE session_membership_intervals t SET team_id = p.team_id FROM sessions p WHERE t.session_id = p.id AND t.team_id IS NULL`,
  `CREATE INDEX IF NOT EXISTS session_intervals_team_id_idx ON session_membership_intervals(team_id)`,

  `ALTER TABLE messages ADD COLUMN IF NOT EXISTS team_id TEXT REFERENCES teams(id) ON DELETE CASCADE`,
  `UPDATE messages t SET team_id = p.team_id FROM sessions p WHERE t.session_id = p.id AND t.team_id IS NULL`,
  `CREATE INDEX IF NOT EXISTS messages_team_id_idx ON messages(team_id)`,

  `ALTER TABLE run_events ADD COLUMN IF NOT EXISTS team_id TEXT REFERENCES teams(id) ON DELETE CASCADE`,
  `UPDATE run_events t SET team_id = p.team_id FROM sessions p WHERE t.session_id = p.id AND t.team_id IS NULL`,
  `CREATE INDEX IF NOT EXISTS run_events_team_id_idx ON run_events(team_id)`,

  `ALTER TABLE run_approvals ADD COLUMN IF NOT EXISTS team_id TEXT REFERENCES teams(id) ON DELETE CASCADE`,
  `UPDATE run_approvals t SET team_id = p.team_id FROM sessions p WHERE t.session_id = p.id AND t.team_id IS NULL`,
  `CREATE INDEX IF NOT EXISTS run_approvals_team_id_idx ON run_approvals(team_id)`,

  `ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS team_id TEXT REFERENCES teams(id) ON DELETE CASCADE`,
  `UPDATE skill_versions t SET team_id = p.team_id FROM skills p WHERE t.skill_id = p.id AND t.team_id IS NULL`,
  `CREATE INDEX IF NOT EXISTS skill_versions_team_id_idx ON skill_versions(team_id)`,

  `ALTER TABLE skill_usages ADD COLUMN IF NOT EXISTS team_id TEXT REFERENCES teams(id) ON DELETE CASCADE`,
  `UPDATE skill_usages t SET team_id = p.team_id FROM skill_versions p WHERE t.skill_version_id = p.id AND t.team_id IS NULL`,
  `CREATE INDEX IF NOT EXISTS skill_usages_team_id_idx ON skill_usages(team_id)`,

  `ALTER TABLE memory_evidence ADD COLUMN IF NOT EXISTS team_id TEXT REFERENCES teams(id) ON DELETE CASCADE`,
  `UPDATE memory_evidence t SET team_id = p.team_id FROM memories p WHERE t.memory_id = p.id AND t.team_id IS NULL`,
  `CREATE INDEX IF NOT EXISTS memory_evidence_team_id_idx ON memory_evidence(team_id)`,
];

export const SCHEMA_MIGRATION_LOCK_ID = 7281900;

export async function ensureSchema(
  sql: postgres.Sql,
): Promise<DbCapabilities> {
  // Serialize concurrent multi-replica schema migrations on a dedicated connection
  // using a PostgreSQL session advisory lock so DDL/triggers/extensions never race.
  const conn = await sql.reserve();
  let locked = false;
  try {
    await conn`SELECT pg_advisory_lock(${SCHEMA_MIGRATION_LOCK_ID})`;
    locked = true;

    for (const statement of SCHEMA_STATEMENTS) {
      await conn.unsafe(statement);
    }

    let pgvectorAvailable = false;
    try {
      await conn.unsafe('CREATE EXTENSION IF NOT EXISTS vector');
      await conn.unsafe(
        'ALTER TABLE memories ADD COLUMN IF NOT EXISTS embedding vector(384)',
      );
      await conn.unsafe(
        'CREATE INDEX IF NOT EXISTS memories_embedding_hnsw_idx ON memories USING hnsw (embedding vector_cosine_ops)',
      );
      pgvectorAvailable = true;
    } catch (err) {
      if (process.env.NODE_ENV !== 'test') {
        console.warn(
          '[tboat-server] pgvector extension unavailable; falling back to JSONB vector similarity:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    return { pgvectorAvailable };
  } finally {
    if (locked) {
      await conn`SELECT pg_advisory_unlock(${SCHEMA_MIGRATION_LOCK_ID})`.catch(
        () => {},
      );
    }
    conn.release();
  }
}

export { schema };
