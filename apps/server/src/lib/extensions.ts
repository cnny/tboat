import type { FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { normalizeServerBaseUrl } from '@tboat/protocol';
import type { ServerConfig } from '../config.js';
import type { Database, DbExecutor, DbTransaction } from '../db/index.js';
import type { ServerContext } from './context.js';
import { AppError } from './auth.js';
import { getServerStateWithTeam } from '../services/server-setup.js';

export const QUOTA_LOCK_NAMESPACE = 7281910;

export interface ResolvedTenant {
  teamId: string | null;
  companyCode: string | null;
  /** Path prefix: "" for root/subdomain hosting, "/acme" (no trailing slash) for path-prefix hosting */
  basePath: string;
  /** Full external base URL for this request without trailing slash, e.g. "https://acme.tboat.app" */
  publicBaseUrl: string;
  status: 'active' | 'suspended' | 'uninitialized';
}

export interface TenantResolver {
  resolve(
    req: FastifyRequest,
    ctx: ServerContext,
  ): Promise<ResolvedTenant | null>;
}

export type QuotaAction = 'member.activate' | 'node.register' | 'team.access';

export interface QuotaGuard {
  assertTenantActive?(
    ctx: ServerContext,
    tenant: ResolvedTenant,
  ): Promise<void>;
  assertAllowed(
    ctx: ServerContext,
    tenant: ResolvedTenant,
    action: QuotaAction,
    meta?: Record<string, unknown>,
    tx?: DbExecutor,
  ): Promise<void>;
}

export interface PublicBaseUrlResolver {
  resolveBaseUrl(
    req: FastifyRequest,
    tenant: ResolvedTenant | null,
    config: ServerConfig,
  ): string;
}

export interface ResolvedCookieOptions {
  name: string;
  path: string;
  httpOnly: true;
  sameSite: 'lax' | 'strict';
  secure: boolean;
  /** Explicitly unset so browser cookies stay Host-Only across subdomains */
  domain?: undefined;
}

export interface CookieScopeResolver {
  resolveCookieOptions(
    req: FastifyRequest,
    tenant: ResolvedTenant | null,
    config: ServerConfig,
  ): ResolvedCookieOptions;
}

export interface OriginPolicy {
  isAllowedOrigin(
    origin: string,
    req: FastifyRequest,
    tenant: ResolvedTenant | null,
    config: ServerConfig,
  ): boolean;
}

export interface TenantDbRunner {
  /** True when the runner applies DB-level isolation (e.g. PG RLS SET LOCAL ROLE + app.current_team_id) */
  readonly enforcesTenantScope?: boolean;
  runInTenantTx<T>(
    teamId: string,
    fn: (tx: DbTransaction) => Promise<T>,
  ): Promise<T>;
}

export interface ServerExtensions {
  tenantResolver: TenantResolver;
  quotaGuard: QuotaGuard;
  publicBaseUrlResolver: PublicBaseUrlResolver;
  cookieScopeResolver: CookieScopeResolver;
  originPolicy: OriginPolicy;
  tenantDbRunner: TenantDbRunner;
}

// ============================================================
// OSS Default Implementations
// ============================================================

export class SingleCompanyTenantResolver implements TenantResolver {
  async resolve(
    _req: FastifyRequest,
    ctx: ServerContext,
  ): Promise<ResolvedTenant | null> {
    if (ctx.config.deploymentMode !== 'single_company') {
      return null;
    }
    const normalized = normalizeServerBaseUrl(ctx.config.publicServerUrl);
    const state = await getServerStateWithTeam(ctx.db);
    if (!state.initialized || !state.team) {
      return {
        teamId: null,
        companyCode: null,
        basePath: normalized.basePath,
        publicBaseUrl: normalized.baseUrl,
        status: 'uninitialized',
      };
    }
    return {
      teamId: state.team.id,
      companyCode: state.team.companyCode ?? state.team.slug,
      basePath: normalized.basePath,
      publicBaseUrl: normalized.baseUrl,
      status: state.team.status === 'suspended' ? 'suspended' : 'active',
    };
  }
}

export class NoopQuotaGuard implements QuotaGuard {
  async assertTenantActive(
    _ctx: ServerContext,
    tenant: ResolvedTenant,
  ): Promise<void> {
    if (tenant.status === 'suspended') {
      throw new AppError(
        403,
        'tenant_suspended',
        'This company workspace is currently suspended',
      );
    }
  }

  async assertAllowed(
    ctx: ServerContext,
    tenant: ResolvedTenant,
    _action: QuotaAction,
    _meta?: Record<string, unknown>,
    _tx?: DbExecutor,
  ): Promise<void> {
    await this.assertTenantActive(ctx, tenant);
  }
}

function isLocalhostHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  return (
    lower === 'localhost' ||
    lower.startsWith('localhost:') ||
    lower === '127.0.0.1' ||
    lower.startsWith('127.0.0.1:') ||
    lower === '[::1]' ||
    lower.startsWith('[::1]:')
  );
}

export class DefaultPublicBaseUrlResolver implements PublicBaseUrlResolver {
  resolveBaseUrl(
    req: FastifyRequest,
    tenant: ResolvedTenant | null,
    config: ServerConfig,
  ): string {
    const configured = normalizeServerBaseUrl(config.publicServerUrl);
    if (
      !config.publicServerUrlExplicit &&
      config.trustProxy &&
      req.host &&
      !isLocalhostHost(req.host)
    ) {
      return `${req.protocol}://${req.host}${configured.basePath}`.replace(/\/+$/, '');
    }
    if (tenant?.publicBaseUrl) {
      return tenant.publicBaseUrl.replace(/\/+$/, '');
    }
    return configured.baseUrl;
  }
}

export class DefaultCookieScopeResolver implements CookieScopeResolver {
  resolveCookieOptions(
    _req: FastifyRequest,
    tenant: ResolvedTenant | null,
    config: ServerConfig,
  ): ResolvedCookieOptions {
    const rawBasePath = tenant?.basePath?.replace(/\/+$/, '') ?? '';
    const path = rawBasePath ? `${rawBasePath}/` : '/';
    return {
      name: config.cookieName,
      path,
      httpOnly: true,
      sameSite: 'lax',
      secure: config.cookieSecure,
      domain: undefined,
    };
  }
}

export class DefaultOriginPolicy implements OriginPolicy {
  isAllowedOrigin(
    origin: string,
    req: FastifyRequest,
    tenant: ResolvedTenant | null,
    config: ServerConfig,
  ): boolean {
    const normalizedOrigin = origin.trim().toLowerCase();
    if (!normalizedOrigin) return false;

    const baseUrl = tenant?.publicBaseUrl || config.publicServerUrl;
    try {
      const expectedPublicOrigin = new URL(baseUrl).origin.toLowerCase();
      if (normalizedOrigin === expectedPublicOrigin) {
        return true;
      }
    } catch {
      // Ignore malformed configured URL
    }

    if (req.host) {
      const selfOrigin = `${req.protocol}://${req.host}`.toLowerCase();
      if (normalizedOrigin === selfOrigin) {
        return true;
      }
    }

    return false;
  }
}

export class DefaultTenantDbRunner implements TenantDbRunner {
  readonly enforcesTenantScope = false;

  constructor(private readonly db: Database) {}

  async runInTenantTx<T>(
    _teamId: string,
    fn: (tx: DbTransaction) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(fn);
  }
}

export function createDefaultExtensions(db: Database): ServerExtensions {
  return {
    tenantResolver: new SingleCompanyTenantResolver(),
    quotaGuard: new NoopQuotaGuard(),
    publicBaseUrlResolver: new DefaultPublicBaseUrlResolver(),
    cookieScopeResolver: new DefaultCookieScopeResolver(),
    originPolicy: new DefaultOriginPolicy(),
    tenantDbRunner: new DefaultTenantDbRunner(db),
  };
}

export async function assertQuotaForTeam(
  ctx: ServerContext,
  req: FastifyRequest,
  teamId: string,
  action: QuotaAction,
  meta?: Record<string, unknown>,
  tx?: DbExecutor,
): Promise<void> {
  const tenant: ResolvedTenant =
    req.tenant && req.tenant.teamId === teamId
      ? req.tenant
      : {
          teamId,
          companyCode: req.tenant?.companyCode ?? null,
          basePath: req.tenant?.basePath ?? '',
          publicBaseUrl: ctx.resolvePublicBaseUrl(req),
          status: 'active',
        };
  if (tx) {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${QUOTA_LOCK_NAMESPACE}, hashtext(${teamId}))`,
    );
  }
  await ctx.extensions.quotaGuard.assertAllowed(ctx, tenant, action, meta, tx);
}
