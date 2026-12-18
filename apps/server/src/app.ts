import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import websocket from '@fastify/websocket';
import { ZodError } from 'zod';
import { CURRENT_PROTOCOL_VERSION } from '@tboat/protocol';
import { assertSafeServerConfig, loadConfig, type ServerConfig } from './config.js';
import {
  createDatabase,
  ensureSchema,
  type Database,
  type DbHandle,
} from './db/index.js';
import {
  createTenantAwareDbProxy,
  createTenantAwareSqlProxy,
} from './db/tenant-context.js';
import { AppError } from './lib/auth.js';
import type { ServerContext } from './lib/context.js';
import { getRequestLocale, tServer } from './lib/i18n.js';
import { SessionEventBus } from './lib/pubsub.js';
import { SlidingWindowRateLimiter } from './lib/rate-limit.js';
import {
  createDefaultExtensions,
  type CookieScopeResolver,
  type OriginPolicy,
  type PublicBaseUrlResolver,
  type QuotaGuard,
  type ServerExtensions,
  type TenantDbRunner,
  type TenantResolver,
} from './lib/extensions.js';
import { registerAuthRoutes } from './routes/auth.js';
import {
  SERVER_VERSION,
  registerServerInfoRoutes,
} from './routes/server-info.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerUsageRoutes } from './routes/usage.js';
import { registerReportRoutes } from './routes/reports.js';
import { registerTeamRoutes } from './routes/teams.js';
import { registerDepartmentRoutes } from './routes/departments.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerNodeRoutes } from './routes/nodes.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { registerSprintRoutes } from './routes/sprints.js';
import { registerRequirementRoutes } from './routes/requirements.js';
import { registerRequirementTemplateRoutes } from './routes/requirement-templates.js';
import { registerNotificationRoutes } from './routes/notifications.js';
import { registerSkillRoutes } from './routes/skills.js';
import { registerKnowledgeRoutes } from './routes/knowledge.js';
import { registerMemoryRoutes } from './routes/memories.js';
import { registerMcpGateway } from './mcp-gateway/index.js';
import { backfillMissingMemoryEmbeddings } from './services/memory-governance.js';
import { backfillMissingSkillEmbeddings } from './services/team-skill-service.js';
import { backfillRequirementGroupChats } from './services/requirement-group.js';
import { SkillBundleError } from './services/skill-bundles.js';
import { initializeSkillSigning } from './services/skill-signing.js';
import { UpdateChecker } from './services/update-checker.js';
import {
  getServerStateWithTeam,
  initializeSingleCompanyState,
} from './services/server-setup.js';

export interface BuildServerOptions {
  config?: Partial<ServerConfig>;
  dbHandle?: DbHandle;
  ensureDbSchema?: boolean;
  logger?: boolean;
  /** Optional explicit directory for pre-built Admin SPA static assets */
  adminDistDir?: string;
  /** Path prefixes exempted from tenant resolution & tenant RLS wrapping (e.g. host control plane prefixes) */
  tenantExemptPrefixes?: string[];
  /** Open-Core neutral extension points (OSS provides zero-config defaults for all) */
  extensions?: Partial<ServerExtensions>;
  tenantResolver?: TenantResolver;
  quotaGuard?: QuotaGuard;
  publicBaseUrlResolver?: PublicBaseUrlResolver;
  cookieScopeResolver?: CookieScopeResolver;
  originPolicy?: OriginPolicy;
  tenantDbRunner?: TenantDbRunner;
  /** Optional factory to build a TenantDbRunner bound to the server's raw Drizzle Database (avoids creating a second DB pool). */
  createTenantDbRunner?: (rawDb: Database) => TenantDbRunner;
  /** Optional host-provided routes (e.g. Cloud control plane) registered on the same Fastify instance */
  extraRoutes?: (app: FastifyInstance, ctx: ServerContext) => Promise<void> | void;
  /** Optional custom UpdateChecker or fetch implementation for static release manifest checks */
  updateChecker?: UpdateChecker;
  updateCheckFetch?: typeof fetch;
}

export interface BuiltServer {
  app: FastifyInstance;
  ctx: ServerContext;
  /** In-process one-time setup token minted on a fresh single-company boot (never sent over HTTP). */
  initialSetupToken?: string;
}

export async function buildServer(
  options: BuildServerOptions = {},
): Promise<BuiltServer> {
  const config = loadConfig(options.config);
  assertSafeServerConfig(config);
  const ownsDb = !options.dbHandle;
  const dbHandle = options.dbHandle ?? createDatabase(config.databaseUrl);

  let capabilities = { pgvectorAvailable: false };
  if (options.ensureDbSchema !== false) {
    capabilities = await ensureSchema(dbHandle.sql);
  }

  let cachedDefaultTeamId: string | null = null;
  let initialSetupToken: string | undefined;
  if (config.deploymentMode === 'single_company') {
    const initResult = await initializeSingleCompanyState(dbHandle.db, config);
    cachedDefaultTeamId = initResult.defaultTeamId;
    if (initResult.generatedSetupToken) {
      initialSetupToken = initResult.generatedSetupToken;
    }
  }

  const pubsub = new SessionEventBus(config.redisUrl);
  await pubsub.init();

  const authRateLimiter = new SlidingWindowRateLimiter(
    config.authRateLimitEnabled,
  );

  const skillSigning = await initializeSkillSigning(dbHandle.db, config);
  const updateChecker =
    options.updateChecker ??
    new UpdateChecker({
      enabled: config.updateCheckEnabled,
      manifestUrl: config.updateManifestUrl,
      currentServerVersion: SERVER_VERSION,
      fetchImpl: options.updateCheckFetch,
    });

  const defaultExtensions = createDefaultExtensions(dbHandle.db);
  const extensions: ServerExtensions = {
    tenantResolver:
      options.extensions?.tenantResolver ??
      options.tenantResolver ??
      defaultExtensions.tenantResolver,
    quotaGuard:
      options.extensions?.quotaGuard ??
      options.quotaGuard ??
      defaultExtensions.quotaGuard,
    publicBaseUrlResolver:
      options.extensions?.publicBaseUrlResolver ??
      options.publicBaseUrlResolver ??
      defaultExtensions.publicBaseUrlResolver,
    cookieScopeResolver:
      options.extensions?.cookieScopeResolver ??
      options.cookieScopeResolver ??
      defaultExtensions.cookieScopeResolver,
    originPolicy:
      options.extensions?.originPolicy ??
      options.originPolicy ??
      defaultExtensions.originPolicy,
    tenantDbRunner:
      options.createTenantDbRunner?.(dbHandle.db) ??
      options.extensions?.tenantDbRunner ??
      options.tenantDbRunner ??
      defaultExtensions.tenantDbRunner,
  };
  const hasCustomTenantResolver = Boolean(
    options.extensions?.tenantResolver || options.tenantResolver,
  );
  const tenantExemptPrefixes = (options.tenantExemptPrefixes ?? [])
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => (p.startsWith('/') ? p : `/${p}`));

  const isExemptPath = (url: string): boolean => {
    const pathname = url.split('?', 1)[0] ?? url;
    for (const prefix of tenantExemptPrefixes) {
      const normalizedPrefix = prefix.replace(/\/+$/, '');
      if (
        pathname === normalizedPrefix ||
        pathname.startsWith(`${normalizedPrefix}/`)
      ) {
        return true;
      }
    }
    return false;
  };

  const tenantAwareDb = createTenantAwareDbProxy(dbHandle.db);
  const tenantAwareSql = createTenantAwareSqlProxy(dbHandle.sql);

  const ctx: ServerContext = {
    config,
    db: tenantAwareDb,
    sql: tenantAwareSql,
    pubsub,
    capabilities,
    authRateLimiter,
    skillSigning,
    updateChecker,
    extensions,
    hasCustomTenantResolver,
    resolvePublicBaseUrl: (req) =>
      extensions.publicBaseUrlResolver.resolveBaseUrl(
        req,
        req.tenant ?? null,
        config,
      ),
    resolveCookieOptions: (req) =>
      extensions.cookieScopeResolver.resolveCookieOptions(
        req,
        req.tenant ?? null,
        config,
      ),
    getDefaultTeamId: async () => {
      if (config.deploymentMode !== 'single_company') return null;
      if (cachedDefaultTeamId) return cachedDefaultTeamId;
      const state = await getServerStateWithTeam(dbHandle.db);
      cachedDefaultTeamId = state.defaultTeamId;
      return cachedDefaultTeamId;
    },
    setDefaultTeamId: (teamId: string | null) => {
      cachedDefaultTeamId = teamId;
    },
  };

  if (options.ensureDbSchema !== false) {
    await backfillMissingMemoryEmbeddings(ctx, 100).catch(() => {
      // Non-fatal startup backfill
    });
    await backfillMissingSkillEmbeddings(ctx, 100).catch(() => {
      // Non-fatal startup backfill
    });
    await backfillRequirementGroupChats(ctx, 200).catch(() => {
      // Non-fatal startup backfill for legacy requirements
    });
  }

  const trustProxy =
    typeof config.trustProxy === 'number'
      ? (_address: string, hop: number) => hop <= (config.trustProxy as number)
      : config.trustProxy;

  const app = Fastify({
    logger: options.logger ?? config.nodeEnv !== 'test',
    bodyLimit: 10 * 1024 * 1024,
    trustProxy,
  });

  // Fastify 5 rejects application/octet-stream & application/zip with 415 unless explicitly parsed.
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer' },
    (_req, body, done) => done(null, body),
  );
  app.addContentTypeParser(
    'application/zip',
    { parseAs: 'buffer' },
    (_req, body, done) => done(null, body),
  );

  await app.register(cookie, {
    secret: config.cookieSecret,
  });

  // Resolve tenant context early so CORS, CSRF Origin, Cookies, Admin SPA, and all auth paths
  // share a single verified tenant binding.
  app.addHook('onRequest', async (req, reply) => {
    const pathname = req.url.split('?', 1)[0] ?? req.url;
    const isHealth = pathname === '/api/v1/health';
    const isExempt = isExemptPath(req.url);
    const isApi = pathname.startsWith('/api/');
    const isMcp = pathname === '/mcp' || pathname.startsWith('/mcp/');
    const isAdminOrRoot =
      pathname === '/' ||
      pathname === '/admin' ||
      pathname.startsWith('/admin/');
    const isServerInfo = req.method === 'GET' && pathname === '/api/v1/server-info';

    if (isHealth || isExempt) {
      req.tenant = null;
      req.defaultTeamId = null;
      reply.header('Cache-Control', 'no-store');
      if (isApi) {
        reply.header('X-TBoat-Protocol-Version', String(CURRENT_PROTOCOL_VERSION));
      }
      return;
    }

    if (!isApi && !isMcp && !isAdminOrRoot) return;

    const tenant = await extensions.tenantResolver.resolve(req, ctx);
    req.tenant = tenant;
    req.defaultTeamId = tenant?.teamId ?? null;
    const cookieOpts = ctx.resolveCookieOptions(req);
    req.cookieNameOverride = cookieOpts.name;

    if (isApi || isMcp) {
      reply.header('Cache-Control', 'no-store');
      if (isApi) {
        reply.header('X-TBoat-Protocol-Version', String(CURRENT_PROTOCOL_VERSION));
      }
    }

    const isWsUpgrade =
      req.method === 'GET' &&
      pathname.startsWith('/api/v1/ws/') &&
      typeof req.headers.upgrade === 'string' &&
      req.headers.upgrade.toLowerCase() === 'websocket' &&
      typeof req.headers.connection === 'string' &&
      req.headers.connection
        .toLowerCase()
        .split(',')
        .some((token) => token.trim() === 'upgrade');

    if (req.method === 'OPTIONS' || isWsUpgrade) {
      return;
    }

    if (tenant === null && hasCustomTenantResolver) {
      return reply.code(404).send({
        error: 'tenant_not_found',
        message: 'Company workspace not found',
      });
    }

    // For suspended tenants, allow static Admin SPA shell to render the suspended notice,
    // while denying ALL API (including /api/v1/server-info) and MCP endpoints so company
    // metadata (companyName / allowedEmailDomains) is never leaked.
    if (tenant && tenant.status === 'suspended' && (isApi || isMcp)) {
      return reply.code(403).send({
        error: 'tenant_suspended',
        message: 'This company workspace is currently suspended',
      });
    }

    if (tenant && tenant.status === 'active' && (isApi || isMcp) && !isServerInfo) {
      if (extensions.quotaGuard.assertTenantActive) {
        await extensions.quotaGuard.assertTenantActive(ctx, tenant);
      } else {
        await extensions.quotaGuard.assertAllowed(ctx, tenant, 'team.access');
      }
    }
  });

  // Transparently wrap tenant-scoped HTTP route handlers in extensions.tenantDbRunner.runInTenantTx
  // when a DB-level isolation runner (e.g. PG RLS with SET LOCAL ROLE tboat_app) is active.
  const shouldWrapRouteInTenantTx = (routeUrl: string): boolean => {
    if (routeUrl === '/api/v1/health' || routeUrl === '/api/v1/auth/setup') {
      return false;
    }
    if (
      routeUrl === '/' ||
      routeUrl === '/admin' ||
      routeUrl.startsWith('/admin/') ||
      routeUrl === '/mcp' ||
      routeUrl.startsWith('/mcp/') ||
      routeUrl.startsWith('/api/v1/ws/') ||
      routeUrl === '/api/v1/sessions/:id/stream' ||
      routeUrl === '/api/v1/sessions/:id/events'
    ) {
      return false;
    }
    if (isExemptPath(routeUrl)) {
      return false;
    }
    return routeUrl.startsWith('/api/');
  };

  app.addHook('onRoute', (routeOptions) => {
    if (
      !extensions.tenantDbRunner.enforcesTenantScope ||
      !shouldWrapRouteInTenantTx(routeOptions.url)
    ) {
      return;
    }
    const methods = Array.isArray(routeOptions.method)
      ? routeOptions.method
      : [routeOptions.method];
    if (methods.every((m) => m === 'OPTIONS')) {
      return;
    }
    const originalHandler = routeOptions.handler;
    routeOptions.handler = async function wrappedTenantRlsHandler(req, reply) {
      const teamId = req.tenant?.teamId ?? null;
      if (!teamId || req.tenant?.status !== 'active') {
        if (hasCustomTenantResolver) {
          if (!teamId) {
            return reply.code(404).send({
              error: 'tenant_not_found',
              message: 'Company workspace not found',
            });
          }
          return reply.code(403).send({
            error: 'tenant_suspended',
            message: 'This company workspace is currently suspended',
          });
        }
        return originalHandler.call(this, req, reply);
      }

      let hasDeferredSend = false;
      let deferredPayload: unknown;
      const originalSend = reply.send.bind(reply);
      const hasOwnThen = Object.prototype.hasOwnProperty.call(reply, 'then');
      const originalThen = hasOwnThen
        ? (reply as unknown as { then?: unknown }).then
        : undefined;

      // Buffer reply.send() until the tenant transaction COMMITs so the client
      // never receives a 2xx response before PG commits (and commit failures
      // still produce an error response). Shadow Reply.prototype.then so
      // `return reply.send(...)` inside async handlers resolves immediately
      // instead of waiting on `eos(reply.raw)` before COMMIT.
      reply.send = ((payload?: unknown) => {
        if (!reply.sent) {
          hasDeferredSend = true;
          deferredPayload = payload;
          (reply as unknown as { then?: unknown }).then = undefined;
          return reply;
        }
        return originalSend(payload);
      }) as typeof reply.send;

      let handlerResult: unknown;
      try {
        handlerResult = await extensions.tenantDbRunner.runInTenantTx(
          teamId,
          async () => {
            const res = await originalHandler.call(this, req, reply);
            return res === reply ? undefined : res;
          },
        );
      } finally {
        reply.send = originalSend;
        if (hasOwnThen) {
          (reply as unknown as { then?: unknown }).then = originalThen;
        } else {
          delete (reply as unknown as { then?: unknown }).then;
        }
      }

      if (reply.sent) {
        return reply;
      }
      if (hasDeferredSend) {
        return originalSend(deferredPayload);
      }
      return handlerResult;
    };
  });

  await app.register(cors, {
    delegator: (req, callback) => {
      const origin = req.headers.origin;
      const allowed =
        typeof origin === 'string' &&
        extensions.originPolicy.isAllowedOrigin(
          origin,
          req,
          req.tenant ?? null,
          config,
        );
      callback(null, {
        origin: allowed ? origin : false,
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      });
    },
  });

  // Browser management uses same-origin cookies. Native clients send bearer tokens.
  // Enforce CSRF Origin checks across /api/* and /mcp* using the active OriginPolicy.
  app.addHook('onRequest', async (req, reply) => {
    const pathname = req.url.split('?', 1)[0] ?? req.url;
    const isApi = pathname.startsWith('/api/');
    const isMcp = pathname === '/mcp' || pathname.startsWith('/mcp/');
    if (!isApi && !isMcp) return;

    const origin = req.headers.origin;
    const cookieOpts = ctx.resolveCookieOptions(req);
    const hasCookieAuth = Boolean(req.cookies?.[cookieOpts.name]);

    if (
      origin &&
      !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      !extensions.originPolicy.isAllowedOrigin(
        origin,
        req,
        req.tenant ?? null,
        config,
      ) &&
      (hasCookieAuth || pathname.startsWith('/api/v1/auth/'))
    ) {
      return reply
        .code(403)
        .send({ error: 'invalid_origin', message: '请从管理台所在站点访问' });
    }
  });

  const adminDistRoot =
    options.adminDistDir ??
    config.adminDistDir ??
    fileURLToPath(new URL('../../admin/dist/', import.meta.url));

  await app.register(fastifyStatic, {
    root: adminDistRoot,
    prefix: '/admin',
    decorateReply: false,
    redirect: true,
    setHeaders(res) {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('X-Content-Type-Options', 'nosniff');
    },
  });

  app.get('/', async (_req, reply) => {
    return reply.redirect('/admin/', 302);
  });

  await app.register(websocket, {
    options: {
      maxPayload: 1024 * 1024,
    },
  });

  app.setErrorHandler((err, req, reply) => {
    const locale = getRequestLocale(req);

    if (err instanceof SkillBundleError) {
      return reply.code(err.statusCode).send({
        error: err.errorCode,
        message: err.message,
        ...err.payload,
      });
    }

    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({
        error: err.errorCode,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      });
    }

    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'validation_error',
        message: err.issues
          .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
          .join('; '),
        details: err.issues,
      });
    }

    const statusCode =
      typeof (err as { statusCode?: number }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    if (statusCode >= 500) {
      app.log.error(err);
    }
    const sanitizedMessage =
      statusCode >= 500 && config.nodeEnv === 'production'
        ? tServer(locale, 'error.internal')
        : err instanceof Error
          ? err.message
          : tServer(locale, 'error.internal');
    return reply.code(statusCode).send({
      error: statusCode >= 500 ? 'internal_error' : 'request_error',
      message: sanitizedMessage,
    });
  });

  app.get('/api/v1/health', async (_req, reply) => {
    await ctx.sql`SELECT 1`;
    return reply.send({
      ok: true,
      service: 'tboat-server',
      zeroLlmServer: true,
      db: 'ok',
      pgvectorAvailable: ctx.capabilities.pgvectorAvailable,
      pubsub: ctx.pubsub.mode,
      time: new Date().toISOString(),
    });
  });

  await registerServerInfoRoutes(app, ctx);
  await registerSystemRoutes(app, ctx);
  await registerAuthRoutes(app, ctx);
  await registerUsageRoutes(app, ctx);
  await registerReportRoutes(app, ctx);
  await registerTeamRoutes(app, ctx);
  await registerDepartmentRoutes(app, ctx);
  await registerProjectRoutes(app, ctx);
  await registerNodeRoutes(app, ctx);
  await registerSessionRoutes(app, ctx);
  await registerSprintRoutes(app, ctx);
  await registerRequirementRoutes(app, ctx);
  await registerRequirementTemplateRoutes(app, ctx);
  await registerNotificationRoutes(app, ctx);
  await registerSkillRoutes(app, ctx);
  await registerMemoryRoutes(app, ctx);
  await registerKnowledgeRoutes(app, ctx);
  await registerMcpGateway(app, ctx);
  if (options.extraRoutes) {
    await options.extraRoutes(app, ctx);
  }

  app.setNotFoundHandler((req, reply) => {
    const locale = getRequestLocale(req);
    return reply.code(404).send({
      error: 'not_found',
      message: tServer(locale, 'error.route_not_found', {
        method: req.method,
        url: req.url,
      }),
    });
  });

  app.addHook('onClose', async () => {
    await pubsub.close();
    if (ownsDb) {
      await dbHandle.close();
    }
  });

  return { app, ctx, ...(initialSetupToken ? { initialSetupToken } : {}) };
}
