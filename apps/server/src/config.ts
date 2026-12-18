import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  DEFAULT_UPDATE_MANIFEST_URL,
  type DeploymentMode,
} from '@tboat/protocol';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..', '..');

// Load .env from repo root first, then current working directory if different
dotenv.config({ path: path.join(repoRoot, '.env') });
dotenv.config();

export const DEFAULT_DEV_COOKIE_SECRET = 'tboat-dev-cookie-secret-change-me';

export interface ServerConfig {
  nodeEnv: string;
  host: string;
  port: number;
  deploymentMode: DeploymentMode;
  publicServerUrl: string;
  /** True when PUBLIC_SERVER_URL was explicitly provided via env or overrides */
  publicServerUrlExplicit: boolean;
  /** Optional explicit directory for pre-built Admin SPA static assets */
  adminDistDir: string | null;
  /** Optional explicit default team ID for legacy single-company DB upgrades */
  defaultTeamId: string | null;
  trustProxy: boolean | string | number;
  databaseUrl: string;
  redisUrl: string | null;
  cookieSecret: string;
  cookieName: string;
  cookieSecure: boolean;
  sessionTtlDays: number;
  nodeOfflineThresholdMs: number;
  minClientVersion: string;
  setupTokenTtlHours: number;
  initialAdminEmail: string | null;
  initialAdminPassword: string | null;
  initialAdminName: string | null;
  initialCompanyName: string | null;
  initialCompanyCode: string | null;
  authRateLimitEnabled: boolean;
  /** Optional explicit Ed25519 PKCS#8 PEM private key for Skill Bundle manifest signing */
  skillSigningPrivateKeyPem: string | null;
  /** Optional explicit keyId for the configured Ed25519 signing key */
  skillSigningKeyId: string | null;
  /** Whether opt-out static update manifest checks are enabled (default true; false in test env) */
  updateCheckEnabled: boolean;
  /** Static JSON manifest URL for release update checks (zero-telemetry GET) */
  updateManifestUrl: string;
}

function parseTrustProxy(raw: string | undefined): boolean | string | number {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'false') return false;
  if (trimmed.toLowerCase() === 'true') return true;
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  return trimmed;
}

function parseOptionalBool(raw: string | undefined): boolean | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return undefined;
}

export function assertSafeServerConfig(config: ServerConfig): void {
  if (config.nodeEnv === 'production') {
    if (
      !config.cookieSecret ||
      config.cookieSecret === DEFAULT_DEV_COOKIE_SECRET ||
      config.cookieSecret.length < 32
    ) {
      throw new Error(
        'Refusing to start TBoat Server in production with default or weak COOKIE_SECRET (must be at least 32 characters).',
      );
    }
  }
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const nodeEnv = overrides.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const port = overrides.port ?? Number(process.env.PORT ?? 3100);
  const host = overrides.host ?? process.env.HOST ?? '0.0.0.0';
  const envPublicUrl = process.env.PUBLIC_SERVER_URL?.trim();
  const publicServerUrlExplicit =
    overrides.publicServerUrlExplicit ??
    Boolean(overrides.publicServerUrl || envPublicUrl);
  const publicServerUrl = (
    overrides.publicServerUrl ??
    envPublicUrl ??
    `http://localhost:${port}`
  ).replace(/\/+$/, '');

  const envDeploymentMode = process.env.TBOAT_DEPLOYMENT_MODE?.trim().toLowerCase();
  const deploymentMode: DeploymentMode =
    overrides.deploymentMode ??
    (envDeploymentMode === 'multi_tenant' ? 'multi_tenant' : 'single_company');

  const envCookieSecure = parseOptionalBool(process.env.COOKIE_SECURE);
  const cookieSecure =
    overrides.cookieSecure ??
    (envCookieSecure !== undefined
      ? envCookieSecure
      : publicServerUrl.toLowerCase().startsWith('https://'));

  const envRateLimit = parseOptionalBool(process.env.TBOAT_AUTH_RATE_LIMIT);
  const authRateLimitEnabled =
    overrides.authRateLimitEnabled ??
    (envRateLimit !== undefined ? envRateLimit : nodeEnv !== 'test');

  const envUpdateCheck = parseOptionalBool(process.env.TBOAT_UPDATE_CHECK_ENABLED);
  const updateCheckEnabled =
    overrides.updateCheckEnabled ??
    (envUpdateCheck !== undefined ? envUpdateCheck : nodeEnv !== 'test');

  const envUpdateManifestUrl = process.env.TBOAT_UPDATE_MANIFEST_URL?.trim();
  const updateManifestUrl =
    overrides.updateManifestUrl !== undefined
      ? overrides.updateManifestUrl.trim()
      : envUpdateManifestUrl || DEFAULT_UPDATE_MANIFEST_URL;

  const parsedTtlHours = Number(process.env.TBOAT_SETUP_TOKEN_TTL_HOURS ?? 24);
  const setupTokenTtlHours =
    overrides.setupTokenTtlHours ??
    (Number.isFinite(parsedTtlHours) && parsedTtlHours > 0 ? parsedTtlHours : 24);

  const rawSigningPem =
    overrides.skillSigningPrivateKeyPem !== undefined
      ? overrides.skillSigningPrivateKeyPem
      : process.env.TBOAT_SKILL_SIGNING_PRIVATE_KEY_PEM?.trim() || null;
  const skillSigningPrivateKeyPem = rawSigningPem
    ? rawSigningPem.includes('\\n') && !rawSigningPem.includes('\n')
      ? rawSigningPem.replace(/\\n/g, '\n')
      : rawSigningPem
    : null;
  const skillSigningKeyId =
    overrides.skillSigningKeyId !== undefined
      ? overrides.skillSigningKeyId
      : process.env.TBOAT_SKILL_SIGNING_KEY_ID?.trim() || null;

  return {
    nodeEnv,
    host,
    port,
    deploymentMode,
    publicServerUrl,
    publicServerUrlExplicit,
    adminDistDir:
      overrides.adminDistDir !== undefined
        ? overrides.adminDistDir
        : process.env.ADMIN_DIST_DIR?.trim() || null,
    defaultTeamId:
      overrides.defaultTeamId !== undefined
        ? overrides.defaultTeamId
        : process.env.TBOAT_DEFAULT_TEAM_ID?.trim() || null,
    trustProxy: overrides.trustProxy ?? parseTrustProxy(process.env.TRUST_PROXY),
    databaseUrl:
      overrides.databaseUrl ??
      process.env.DATABASE_URL ??
      'postgres://tboat:tboat@127.0.0.1:5432/tboat',
    redisUrl:
      overrides.redisUrl !== undefined
        ? overrides.redisUrl
        : process.env.REDIS_URL === ''
          ? null
          : (process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'),
    cookieSecret:
      overrides.cookieSecret ??
      process.env.COOKIE_SECRET ??
      DEFAULT_DEV_COOKIE_SECRET,
    cookieName: overrides.cookieName ?? 'tboat_session',
    cookieSecure,
    sessionTtlDays: overrides.sessionTtlDays ?? 30,
    nodeOfflineThresholdMs: overrides.nodeOfflineThresholdMs ?? 90_000,
    minClientVersion:
      overrides.minClientVersion ??
      process.env.TBOAT_MIN_CLIENT_VERSION?.trim() ??
      '0.1.0',
    setupTokenTtlHours,
    initialAdminEmail:
      overrides.initialAdminEmail !== undefined
        ? overrides.initialAdminEmail
        : process.env.TBOAT_INITIAL_ADMIN_EMAIL?.trim() || null,
    initialAdminPassword:
      overrides.initialAdminPassword !== undefined
        ? overrides.initialAdminPassword
        : process.env.TBOAT_INITIAL_ADMIN_PASSWORD || null,
    initialAdminName:
      overrides.initialAdminName !== undefined
        ? overrides.initialAdminName
        : process.env.TBOAT_INITIAL_ADMIN_NAME?.trim() || null,
    initialCompanyName:
      overrides.initialCompanyName !== undefined
        ? overrides.initialCompanyName
        : process.env.TBOAT_COMPANY_NAME?.trim() || null,
    initialCompanyCode:
      overrides.initialCompanyCode !== undefined
        ? overrides.initialCompanyCode
        : process.env.TBOAT_COMPANY_CODE?.trim().toLowerCase() || null,
    authRateLimitEnabled,
    skillSigningPrivateKeyPem,
    skillSigningKeyId,
    updateCheckEnabled,
    updateManifestUrl,
  };
}
