import crypto from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import {
  DEFAULT_LOCALE,
  buildServerEndpoint,
  normalizeServerBaseUrl,
  validateCompanyCode,
  type Locale,
  type SetupFirstAdminRequest,
} from '@tboat/protocol';
import type { ServerConfig } from '../config.js';
import type { Database } from '../db/index.js';
import { serverState, teams, users } from '../db/schema.js';
import { AppError, writeAuditLog } from '../lib/auth.js';
import { generateToken, hashPassword, newId, sha256 } from '../lib/crypto.js';
import { tLocale, tServer } from '../lib/i18n.js';
import { createTeamWithDefaultSprint } from './bootstrap.js';

export const SERVER_SETUP_LOCK_ID = 7281901;

export interface SingleCompanyInitResult {
  initialized: boolean;
  defaultTeamId: string | null;
  /** Only populated in-process when a brand-new setup token was minted during startup. */
  generatedSetupToken: string | null;
}

export interface ServerStateWithTeam {
  initialized: boolean;
  defaultTeamId: string | null;
  team: typeof teams.$inferSelect | null;
}

function timingSafeHexEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function formatSetupBanner(
  publicServerUrl: string,
  setupToken: string,
  expiresAt: Date,
): string {
  const baseUrl = normalizeServerBaseUrl(publicServerUrl).baseUrl;
  const adminSetupUrl = `${buildServerEndpoint(baseUrl, '/admin/')}#/setup?token=${encodeURIComponent(setupToken)}`;
  return [
    '====================================================================',
    '  TBoat Single-Company First-Time Admin Setup Required',
    `  Setup Token : ${setupToken}`,
    `  Admin URL   : ${adminSetupUrl}`,
    `  Expires At  : ${expiresAt.toISOString()}`,
    '  (Keep this token private; rotate via `npm run server:reset-setup-token --workspace=@tboat/server`)',
    '====================================================================',
  ].join('\n');
}

export async function getServerStateWithTeam(
  db: Database,
): Promise<ServerStateWithTeam> {
  const [state] = await db
    .select()
    .from(serverState)
    .where(eq(serverState.id, 1))
    .limit(1);

  if (!state?.setupCompletedAt || !state.defaultTeamId) {
    return {
      initialized: false,
      defaultTeamId: null,
      team: null,
    };
  }

  const [team] = await db
    .select()
    .from(teams)
    .where(eq(teams.id, state.defaultTeamId))
    .limit(1);

  if (!team) {
    return {
      initialized: false,
      defaultTeamId: null,
      team: null,
    };
  }

  return {
    initialized: true,
    defaultTeamId: team.id,
    team,
  };
}

/**
 * Idempotently initializes single-company server_state on boot:
 * 1. If server_state is already completed, returns the defaultTeamId.
 * 2. If an existing upgraded DB already contains teams, backfills server_state with the earliest team.
 * 3. If TBOAT_INITIAL_ADMIN_EMAIL + PASSWORD are configured, atomically pre-seeds the company + Owner.
 * 4. Otherwise generates (or preserves an unexpired) 256-bit one-time setupToken (stored hashed in DB)
 *    and prints it to stdout only.
 */
export async function initializeSingleCompanyState(
  db: Database,
  config: ServerConfig,
): Promise<SingleCompanyInitResult> {
  if (config.deploymentMode !== 'single_company') {
    return { initialized: true, defaultTeamId: null, generatedSetupToken: null };
  }

  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SERVER_SETUP_LOCK_ID})`);

    const [existingState] = await tx
      .select()
      .from(serverState)
      .where(eq(serverState.id, 1))
      .limit(1);

    if (existingState?.setupCompletedAt && existingState.defaultTeamId) {
      return {
        initialized: true,
        defaultTeamId: existingState.defaultTeamId,
        generatedSetupToken: null,
        setupTokenExpiresAt: null as Date | null,
      };
    }

    // Legacy upgrade backfill: if teams already exist in the database, bind TBOAT_DEFAULT_TEAM_ID
    // (if explicitly configured and present) or the earliest team, and align tenant_team_id cleanly.
    let legacyTeam: { id: string } | undefined;
    if (config.defaultTeamId) {
      [legacyTeam] = await tx
        .select({ id: teams.id })
        .from(teams)
        .where(eq(teams.id, config.defaultTeamId))
        .limit(1);
    }
    if (!legacyTeam) {
      [legacyTeam] = await tx
        .select({ id: teams.id })
        .from(teams)
        .orderBy(asc(teams.createdAt))
        .limit(1);
    }

    const now = new Date();
    if (legacyTeam) {
      await tx
        .insert(serverState)
        .values({
          id: 1,
          defaultTeamId: legacyTeam.id,
          setupTokenHash: null,
          setupTokenExpiresAt: null,
          setupCompletedAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: serverState.id,
          set: {
            defaultTeamId: legacyTeam.id,
            setupTokenHash: null,
            setupTokenExpiresAt: null,
            setupCompletedAt: now,
            updatedAt: now,
          },
        });

      // Align legacy active members of the bound single-company team so their users/sessions
      // are never locked out even if they previously belonged to multiple teams.
      await tx.execute(sql`
        UPDATE users u
           SET tenant_team_id = ${legacyTeam.id}
         WHERE EXISTS (
                 SELECT 1 FROM team_members tm
                  WHERE tm.user_id = u.id
                    AND tm.team_id = ${legacyTeam.id}
                    AND tm.status = 'active'
               )
           AND (u.tenant_team_id IS NULL OR u.tenant_team_id <> ${legacyTeam.id})
           AND NOT EXISTS (
                 SELECT 1 FROM users u2
                  WHERE u2.tenant_team_id = ${legacyTeam.id}
                    AND u2.email = u.email
                    AND u2.id <> u.id
               )
      `);
      await tx.execute(sql`
        UPDATE auth_sessions s
           SET tenant_team_id = ${legacyTeam.id},
               active_team_id = ${legacyTeam.id}
         WHERE EXISTS (
                 SELECT 1 FROM team_members tm
                  WHERE tm.user_id = s.user_id
                    AND tm.team_id = ${legacyTeam.id}
                    AND tm.status = 'active'
               )
           AND (s.tenant_team_id IS NULL OR s.tenant_team_id <> ${legacyTeam.id})
      `);

      return {
        initialized: true,
        defaultTeamId: legacyTeam.id,
        generatedSetupToken: null,
        setupTokenExpiresAt: null as Date | null,
      };
    }

    // Non-interactive env pre-seed when both email & password are provided.
    if (config.initialAdminEmail && config.initialAdminPassword) {
      const normalizedEmail = config.initialAdminEmail.trim().toLowerCase();
      if (config.initialAdminPassword.length < 6) {
        throw new Error(
          'TBOAT_INITIAL_ADMIN_PASSWORD must be at least 6 characters long.',
        );
      }
      if (config.initialCompanyCode) {
        const checked = validateCompanyCode(config.initialCompanyCode);
        if (!checked.valid) {
          throw new Error(
            `Invalid TBOAT_COMPANY_CODE "${config.initialCompanyCode}": ${checked.reason}`,
          );
        }
      }
      const userId = newId();
      const displayName =
        (config.initialAdminName && config.initialAdminName.trim().length >= 2
          ? config.initialAdminName.trim()
          : 'Admin');
      const companyName =
        (config.initialCompanyName && config.initialCompanyName.trim().length >= 2
          ? config.initialCompanyName.trim()
          : 'Default Team');

      const passwordHash = await hashPassword(config.initialAdminPassword);
      await tx.insert(users).values({
        id: userId,
        email: normalizedEmail,
        passwordHash,
        displayName,
        status: 'active',
      });

      const { team } = await createTeamWithDefaultSprint(tx, {
        ownerUserId: userId,
        teamName: companyName,
        companyCode: config.initialCompanyCode ?? undefined,
        seedWelcomeData: true,
        locale: DEFAULT_LOCALE,
      });

      await tx
        .update(users)
        .set({ tenantTeamId: team.id, updatedAt: now })
        .where(eq(users.id, userId));

      await tx
        .insert(serverState)
        .values({
          id: 1,
          defaultTeamId: team.id,
          setupTokenHash: null,
          setupTokenExpiresAt: null,
          setupCompletedAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: serverState.id,
          set: {
            defaultTeamId: team.id,
            setupTokenHash: null,
            setupTokenExpiresAt: null,
            setupCompletedAt: now,
            updatedAt: now,
          },
        });

      await writeAuditLog(tx, {
        teamId: team.id,
        actorUserId: userId,
        action: 'team.bootstrap',
        resourceType: 'team',
        resourceId: team.id,
        metadata: {
          teamName: team.name,
          companyCode: team.companyCode,
          method: 'env_preseed',
        },
      });

      return {
        initialized: true,
        defaultTeamId: team.id,
        generatedSetupToken: null,
        setupTokenExpiresAt: null as Date | null,
      };
    }

    // Standard cold start: reuse an unexpired setup token if already present; else mint a fresh 256-bit token.
    if (
      existingState?.setupTokenHash &&
      existingState.setupTokenExpiresAt &&
      existingState.setupTokenExpiresAt.getTime() > now.getTime()
    ) {
      return {
        initialized: false,
        defaultTeamId: null,
        generatedSetupToken: null,
        setupTokenExpiresAt: existingState.setupTokenExpiresAt,
      };
    }

    const setupToken = generateToken('tbsetup', 32);
    const expiresAt = new Date(
      now.getTime() + config.setupTokenTtlHours * 60 * 60 * 1000,
    );

    await tx
      .insert(serverState)
      .values({
        id: 1,
        defaultTeamId: null,
        setupTokenHash: sha256(setupToken),
        setupTokenExpiresAt: expiresAt,
        setupCompletedAt: null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: serverState.id,
        set: {
          setupTokenHash: sha256(setupToken),
          setupTokenExpiresAt: expiresAt,
          updatedAt: now,
        },
      });

    return {
      initialized: false,
      defaultTeamId: null,
      generatedSetupToken: setupToken,
      setupTokenExpiresAt: expiresAt,
    };
  });

  if (result.generatedSetupToken && result.setupTokenExpiresAt && config.nodeEnv !== 'test') {
    console.log(
      formatSetupBanner(
        config.publicServerUrl,
        result.generatedSetupToken,
        result.setupTokenExpiresAt,
      ),
    );
  }

  return {
    initialized: result.initialized,
    defaultTeamId: result.defaultTeamId,
    generatedSetupToken: result.generatedSetupToken,
  };
}

export async function completeInitialSetup(
  db: Database,
  config: ServerConfig,
  input: SetupFirstAdminRequest,
  locale: Locale = DEFAULT_LOCALE,
): Promise<{
  user: typeof users.$inferSelect;
  team: typeof teams.$inferSelect;
}> {
  if (config.deploymentMode !== 'single_company') {
    throw new AppError(
      403,
      'setup_not_allowed',
      tLocale(
        locale,
        'Single-company initial setup is disabled in multi-tenant mode',
        '多租户模式下不支持单企业初始化接口',
      ),
    );
  }

  let validatedCode: string | undefined;
  if (input.companyCode) {
    const check = validateCompanyCode(input.companyCode);
    if (!check.valid) {
      throw new AppError(
        400,
        'invalid_company_code',
        tLocale(
          locale,
          'Company code must be 3-32 lowercase alphanumeric characters or hyphens and not a reserved word',
          '企业编码必须为 3~32 位小写字母、数字或连字符，且不能使用系统保留字',
        ),
        { reason: check.reason },
      );
    }
    validatedCode = check.code;
  }

  const normalizedEmail = input.email.trim().toLowerCase();
  const providedHash = sha256(input.setupToken.trim());

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SERVER_SETUP_LOCK_ID})`);

    const [state] = await tx
      .select()
      .from(serverState)
      .where(eq(serverState.id, 1))
      .limit(1);

    const [existingTeam] = await tx
      .select({ id: teams.id })
      .from(teams)
      .limit(1);

    if (state?.setupCompletedAt || existingTeam) {
      throw new AppError(
        409,
        'already_initialized',
        tLocale(
          locale,
          'This TBoat server has already been initialized',
          '该 TBoat 服务端已完成初始化，无法重复初始化',
        ),
      );
    }

    if (!state?.setupTokenHash) {
      throw new AppError(
        403,
        'invalid_setup_token',
        tLocale(
          locale,
          'Invalid setup token',
          '初始化令牌无效',
        ),
      );
    }

    if (!timingSafeHexEquals(providedHash, state.setupTokenHash)) {
      throw new AppError(
        403,
        'invalid_setup_token',
        tLocale(
          locale,
          'Invalid setup token',
          '初始化令牌无效',
        ),
      );
    }

    const now = new Date();
    if (
      state.setupTokenExpiresAt &&
      state.setupTokenExpiresAt.getTime() < now.getTime()
    ) {
      throw new AppError(
        410,
        'setup_token_expired',
        tLocale(
          locale,
          'Setup token has expired. Please run the reset-setup-token CLI command on the server.',
          '初始化令牌已过期，请在服务端执行重置令牌命令后重试',
        ),
      );
    }

    const existingUser = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, normalizedEmail))
      .limit(1);
    if (existingUser.length > 0) {
      throw new AppError(
        409,
        'email_exists',
        tServer(locale, 'auth.email_exists'),
      );
    }

    const userId = newId();
    const passwordHash = await hashPassword(input.password);
    const [createdUser] = await tx
      .insert(users)
      .values({
        id: userId,
        email: normalizedEmail,
        passwordHash,
        displayName: input.displayName.trim(),
        status: 'active',
      })
      .returning();

    const { team } = await createTeamWithDefaultSprint(tx, {
      ownerUserId: userId,
      teamName: input.companyName.trim(),
      companyCode: validatedCode,
      seedWelcomeData: true,
      locale,
    });

    await tx
      .update(users)
      .set({ tenantTeamId: team.id, updatedAt: now })
      .where(eq(users.id, userId));
    createdUser.tenantTeamId = team.id;

    await tx
      .update(serverState)
      .set({
        defaultTeamId: team.id,
        setupTokenHash: null,
        setupTokenExpiresAt: null,
        setupCompletedAt: now,
        updatedAt: now,
      })
      .where(eq(serverState.id, 1));

    await writeAuditLog(tx, {
      teamId: team.id,
      actorUserId: userId,
      action: 'team.bootstrap',
      resourceType: 'team',
      resourceId: team.id,
      metadata: {
        teamName: team.name,
        companyCode: team.companyCode,
        method: 'setup_token',
      },
    });

    return { user: createdUser, team };
  });
}

export async function resetSetupToken(
  db: Database,
  config: ServerConfig,
): Promise<{ setupToken: string; expiresAt: Date; adminSetupUrl: string }> {
  if (config.deploymentMode !== 'single_company') {
    throw new AppError(
      403,
      'setup_not_allowed',
      'reset-setup-token is only supported in single_company mode',
    );
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SERVER_SETUP_LOCK_ID})`);

    const [state] = await tx
      .select()
      .from(serverState)
      .where(eq(serverState.id, 1))
      .limit(1);

    const [existingTeam] = await tx
      .select({ id: teams.id })
      .from(teams)
      .limit(1);

    if (state?.setupCompletedAt || existingTeam) {
      throw new AppError(
        409,
        'already_initialized',
        'Server is already initialized; setup token cannot be reset',
      );
    }

    const now = new Date();
    const setupToken = generateToken('tbsetup', 32);
    const expiresAt = new Date(
      now.getTime() + config.setupTokenTtlHours * 60 * 60 * 1000,
    );

    await tx
      .insert(serverState)
      .values({
        id: 1,
        defaultTeamId: null,
        setupTokenHash: sha256(setupToken),
        setupTokenExpiresAt: expiresAt,
        setupCompletedAt: null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: serverState.id,
        set: {
          setupTokenHash: sha256(setupToken),
          setupTokenExpiresAt: expiresAt,
          updatedAt: now,
        },
      });

    const baseUrl = normalizeServerBaseUrl(config.publicServerUrl).baseUrl;
    const adminSetupUrl = `${buildServerEndpoint(baseUrl, '/admin/')}#/setup?token=${encodeURIComponent(setupToken)}`;
    return { setupToken, expiresAt, adminSetupUrl };
  });
}
