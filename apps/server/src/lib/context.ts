import type { FastifyRequest } from 'fastify';
import type postgres from 'postgres';
import type { ServerConfig } from '../config.js';
import type { Database, DbCapabilities } from '../db/index.js';
import type {
  ResolvedCookieOptions,
  ServerExtensions,
} from './extensions.js';
import type { SessionEventBus } from './pubsub.js';
import type { SlidingWindowRateLimiter } from './rate-limit.js';
import type { SkillSigningService } from '../services/skill-signing.js';
import type { UpdateChecker } from '../services/update-checker.js';

export interface ServerContext {
  config: ServerConfig;
  db: Database;
  sql: postgres.Sql;
  pubsub: SessionEventBus;
  capabilities: DbCapabilities;
  authRateLimiter: SlidingWindowRateLimiter;
  skillSigning: SkillSigningService;
  updateChecker: UpdateChecker;
  extensions: ServerExtensions;
  /** Whether a custom TenantResolver was supplied by the host shell (e.g. Cloud) */
  hasCustomTenantResolver: boolean;
  /** Resolves external base URL for this request (delegates to extensions.publicBaseUrlResolver) */
  resolvePublicBaseUrl: (req: FastifyRequest) => string;
  /** Resolves cookie scoping options for this request (delegates to extensions.cookieScopeResolver) */
  resolveCookieOptions: (req: FastifyRequest) => ResolvedCookieOptions;
  /** Cached single-company default team id (null before setup or in multi_tenant mode). */
  getDefaultTeamId: () => Promise<string | null>;
  setDefaultTeamId: (teamId: string | null) => void;
}
