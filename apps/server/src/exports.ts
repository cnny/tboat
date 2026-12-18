// Non-executing library entrypoint for @tboat/server.
// External hosts (e.g. private Cloud SaaS shells) import this module to assemble
// buildServer(...) with custom Open-Core extensions without triggering src/index.ts.

export {
  buildServer,
  type BuildServerOptions,
  type BuiltServer,
} from './app.js';

export {
  DEFAULT_DEV_COOKIE_SECRET,
  assertSafeServerConfig,
  loadConfig,
  type ServerConfig,
} from './config.js';

export {
  createDatabase,
  ensureSchema,
  schema,
  type Database,
  type DbCapabilities,
  type DbExecutor,
  type DbHandle,
  type DbTransaction,
} from './db/index.js';

export * as dbSchema from './db/schema.js';

export {
  RLS_MIGRATION_LOCK_ID,
  TEAM_ID_RLS_TABLES,
  TENANT_TEAM_ID_RLS_TABLES,
  createRlsTenantDbRunner,
  ensureRlsRuntimeRole,
  ensureTenantRlsPolicies,
  withTenantRlsContext,
} from './db/rls.js';

export {
  createTenantAwareDbProxy,
  createTenantAwareSqlProxy,
  getActiveTenantTx,
  runWithTenantTxStore,
  tenantTxStorage,
  type ActiveTenantTxStore,
} from './db/tenant-context.js';

export {
  DefaultCookieScopeResolver,
  DefaultOriginPolicy,
  DefaultPublicBaseUrlResolver,
  DefaultTenantDbRunner,
  NoopQuotaGuard,
  QUOTA_LOCK_NAMESPACE,
  SingleCompanyTenantResolver,
  assertQuotaForTeam,
  createDefaultExtensions,
  type CookieScopeResolver,
  type OriginPolicy,
  type PublicBaseUrlResolver,
  type QuotaAction,
  type QuotaGuard,
  type ResolvedCookieOptions,
  type ResolvedTenant,
  type ServerExtensions,
  type TenantDbRunner,
  type TenantResolver,
} from './lib/extensions.js';

export {
  AppError,
  assertTeamRole,
  authenticateUserToken,
  createScopedMcpToken,
  createUserAuthSession,
  extractBearerToken,
  extractUserToken,
  getTeamSettings,
  getUserTeams,
  requireNodeAuth,
  requireUserAuth,
  resolveMcpAuth,
  resolveTeamContext,
  resolveTeamSettings,
  resolveUserOrNodeTeamAuth,
  revokeTeamMemberAccessTx,
  serializeUser,
  verifyScopedMcpToken,
  writeAuditLog,
  type AuthUserContext,
  type LocalMcpBinding,
  type McpAuthContext,
  type NodeAuthContext,
  type UserOrNodeTeamAuth,
} from './lib/auth.js';

export type { ServerContext } from './lib/context.js';
export { SessionEventBus } from './lib/pubsub.js';
export {
  AUTH_RATE_LIMITS,
  SlidingWindowRateLimiter,
  type RateLimitRule,
} from './lib/rate-limit.js';

export {
  generateRegistrationCode,
  generateToken,
  hashPassword,
  newId,
  sha256,
  slugify,
  verifyPassword,
} from './lib/crypto.js';

export {
  createDefaultSprintForTeam,
  createTeamWithDefaultSprint,
  ensureStarterRequirementTemplatesSeeded,
  seedStarterRequirementTemplatesTx,
} from './services/bootstrap.js';

export {
  SERVER_SETUP_LOCK_ID,
  completeInitialSetup,
  getServerStateWithTeam,
  initializeSingleCompanyState,
  resetSetupToken,
  type ServerStateWithTeam,
  type SingleCompanyInitResult,
} from './services/server-setup.js';

export {
  DEFAULT_UPDATE_CACHE_TTL_MS,
  DEFAULT_UPDATE_CHECK_TIMEOUT_MS,
  UpdateChecker,
  type UpdateCheckStatus,
  type UpdateCheckerOptions,
  type UpdateStatusQueryOptions,
  type UpdateStatusResponse,
} from './services/update-checker.js';
