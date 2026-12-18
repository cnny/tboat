import { sql as drizzleSql } from 'drizzle-orm';
import type postgres from 'postgres';
import type { Database, DbTransaction } from './index.js';
import type { TenantDbRunner } from '../lib/extensions.js';
import {
  extractPostgresTxClient,
  getActiveTenantTx,
  runWithTenantTxStore,
} from './tenant-context.js';

export const RLS_MIGRATION_LOCK_ID = 7281902;

/**
 * All domain tables partitioned by `team_id` (including the 8 backfilled child tables).
 */
export const TEAM_ID_RLS_TABLES: ReadonlyArray<string> = [
  'team_members',
  'team_invites',
  'departments',
  'department_members',
  'projects',
  'project_members',
  'nodes',
  'node_registration_codes',
  'sprints',
  'requirements',
  'requirement_stages',
  'requirement_templates',
  'stage_handoffs',
  'requirement_notifications',
  'sessions',
  'session_members',
  'session_membership_intervals',
  'runs',
  'messages',
  'run_events',
  'run_approvals',
  'node_dispatch_jobs',
  'token_usage_events',
  'knowledge_terms',
  'skills',
  'skill_versions',
  'skill_blobs',
  'skill_version_files',
  'skill_usages',
  'memories',
  'memory_revisions',
  'memory_evidence',
  'memory_corroborations',
  'audit_logs',
];

/**
 * Tables partitioned by `tenant_team_id`.
 */
export const TENANT_TEAM_ID_RLS_TABLES: ReadonlyArray<string> = [
  'users',
  'auth_sessions',
];

const RLS_POLICY_NAME = 'tboat_tenant_isolation';

function assertSafeIdentifier(ident: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(ident)) {
    throw new Error(`Unsafe SQL identifier for RLS policy: ${ident}`);
  }
  return ident;
}

/**
 * Idempotently provisions a non-superuser `NOBYPASSRLS` runtime role (default
 * `tboat_app`), grants DML on all tables & sequences in `public` (plus default
 * privileges for future tables), and grants role membership to `CURRENT_USER`
 * so tenant transactions can execute `SET LOCAL ROLE <roleName>`.
 */
export async function ensureRlsRuntimeRole(
  pgSql: postgres.Sql,
  roleName = 'tboat_app',
): Promise<void> {
  const safeRole = assertSafeIdentifier(roleName);
  await pgSql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${RLS_MIGRATION_LOCK_ID})`;
    await tx.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${safeRole}') THEN
          CREATE ROLE ${safeRole} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        ELSE
          ALTER ROLE ${safeRole} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        END IF;
        IF current_user <> '${safeRole}' THEN
          EXECUTE format('GRANT %I TO %I', '${safeRole}', current_user);
        END IF;
      END $$;
    `);
    await tx.unsafe(`GRANT USAGE ON SCHEMA public TO ${safeRole}`);
    await tx.unsafe(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${safeRole}`,
    );
    await tx.unsafe(
      `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${safeRole}`,
    );
    await tx.unsafe(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${safeRole}`,
    );
    await tx.unsafe(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${safeRole}`,
    );
  });
}

/**
 * Atomically enables Row-Level Security and applies **fail-closed** tenant
 * isolation policies on all 35 tenant-scoped tables inside a single
 * advisory-locked transaction (zero DROP->CREATE DENY-ALL window).
 *
 * Uses `ENABLE ROW LEVEL SECURITY` (without `FORCE`), so:
 * - Table-owner / control-plane / migration connections bypass RLS cleanly.
 * - Any transaction running under a `NOSUPERUSER NOBYPASSRLS` runtime role
 *   (e.g. `tboat_app`) is STRICTLY isolated and fails closed (0 rows / write
 *   rejected) whenever `app.current_team_id` is unset or mismatched.
 */
export async function ensureTenantRlsPolicies(
  pgSql: postgres.Sql,
): Promise<void> {
  await pgSql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${RLS_MIGRATION_LOCK_ID})`;

    const applyPolicy = async (table: string, column: string) => {
      const safeTable = assertSafeIdentifier(table);
      const safeColumn = assertSafeIdentifier(column);
      await tx.unsafe(`ALTER TABLE ${safeTable} ENABLE ROW LEVEL SECURITY`);
      await tx.unsafe(`ALTER TABLE ${safeTable} NO FORCE ROW LEVEL SECURITY`);
      await tx.unsafe(
        `DROP POLICY IF EXISTS ${RLS_POLICY_NAME} ON ${safeTable}`,
      );
      await tx.unsafe(`
        CREATE POLICY ${RLS_POLICY_NAME} ON ${safeTable}
        USING (${safeColumn} = nullif(current_setting('app.current_team_id', true), ''))
        WITH CHECK (${safeColumn} = nullif(current_setting('app.current_team_id', true), ''))
      `);
    };

    for (const table of TEAM_ID_RLS_TABLES) {
      await applyPolicy(table, 'team_id');
    }
    for (const table of TENANT_TEAM_ID_RLS_TABLES) {
      await applyPolicy(table, 'tenant_team_id');
    }
    await applyPolicy('teams', 'id');
  });
}

/**
 * Executes `fn` inside a PostgreSQL transaction with transaction-local
 * `app.current_team_id` configured via `set_config(..., true)`.
 */
export async function withTenantRlsContext<T>(
  pgSql: postgres.Sql,
  teamId: string,
  fn: (tx: postgres.TransactionSql) => Promise<T>,
  options?: { role?: string },
): Promise<T> {
  if (!teamId.trim()) {
    throw new Error('withTenantRlsContext requires a non-empty teamId');
  }
  const result = await pgSql.begin(async (tx) => {
    if (options?.role) {
      const safeRole = assertSafeIdentifier(options.role);
      await tx.unsafe(`SET LOCAL ROLE ${safeRole}`);
    }
    await tx.unsafe(
      `SELECT set_config('app.current_team_id', $1, true)`,
      [teamId],
    );
    return fn(tx);
  });
  return result as T;
}

/**
 * Drizzle-compatible `TenantDbRunner` that binds `SET LOCAL ROLE` +
 * `app.current_team_id` and populates `tenantTxStorage` so every `ctx.db` and
 * `ctx.sql` query inside the request transparently executes inside the
 * fail-closed RLS transaction.
 */
export function createRlsTenantDbRunner(
  rawDb: Database,
  options?: { role?: string },
): TenantDbRunner {
  const safeRole = options?.role ? assertSafeIdentifier(options.role) : null;

  return {
    enforcesTenantScope: true,
    async runInTenantTx<T>(
      teamId: string,
      fn: (tx: DbTransaction) => Promise<T>,
    ): Promise<T> {
      if (!teamId.trim()) {
        throw new Error('runInTenantTx requires a non-empty teamId');
      }

      const active = getActiveTenantTx();
      if (active) {
        if (active.teamId !== teamId) {
          throw new Error(
            `Cross-tenant nested transaction denied (active=${active.teamId}, requested=${teamId})`,
          );
        }
        return active.db.transaction(async (innerTx) => {
          const innerSql = extractPostgresTxClient(innerTx) ?? active.sql;
          return runWithTenantTxStore(
            { teamId, db: innerTx, sql: innerSql },
            () => fn(innerTx),
          );
        });
      }

      return rawDb.transaction(async (tx) => {
        if (safeRole) {
          await tx.execute(drizzleSql.raw(`SET LOCAL ROLE ${safeRole}`));
        }
        await tx.execute(
          drizzleSql`SELECT set_config('app.current_team_id', ${teamId}, true)`,
        );
        const txSql = extractPostgresTxClient(tx);
        return runWithTenantTxStore({ teamId, db: tx, sql: txSql }, () =>
          fn(tx),
        );
      });
    },
  };
}
