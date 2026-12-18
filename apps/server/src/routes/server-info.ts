import { createRequire } from 'node:module';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import {
  CURRENT_PROTOCOL_VERSION,
  TeamSettingsSchema,
  buildServerEndpoint,
  normalizeServerBaseUrl,
  type ServerCapability,
  type ServerInfoResponse,
} from '@tboat/protocol';
import { teams } from '../db/schema.js';
import type { ServerContext } from '../lib/context.js';
import { resolveTeamSettings } from '../lib/auth.js';
import { getServerStateWithTeam } from '../services/server-setup.js';

const require = createRequire(import.meta.url);
const pkg = require('../../package.json') as { version?: string };
export const SERVER_VERSION =
  typeof pkg?.version === 'string' && pkg.version.trim().length > 0
    ? pkg.version.trim()
    : '0.1.0';

export async function registerServerInfoRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  app.get('/api/v1/server-info', async (req, reply) => {
    const resolvedBase = ctx.resolvePublicBaseUrl(req);
    const normalized = normalizeServerBaseUrl(resolvedBase);
    const canonicalUrl = normalized.baseUrl;
    const endpoints = {
      api: buildServerEndpoint(canonicalUrl, '/api/v1'),
      admin: buildServerEndpoint(canonicalUrl, '/admin/'),
      mcp: buildServerEndpoint(canonicalUrl, '/mcp'),
    };

    const capabilities: ServerCapability[] = [
      'server_info',
      ...(ctx.config.deploymentMode === 'single_company'
        ? (['single_company_bootstrap'] as const)
        : (['multi_tenant'] as const)),
      'member_approval',
      'invite_links',
      'tenant_pinning',
      'skill_bundles',
      'requirement_board',
      'team_memory',
      'notifications_ws',
      'update_status',
    ];

    let resolvedTeam: typeof teams.$inferSelect | null = null;
    let initialized = false;

    if (req.tenant?.teamId) {
      const [row] = await ctx.db
        .select()
        .from(teams)
        .where(eq(teams.id, req.tenant.teamId))
        .limit(1);
      if (row) {
        resolvedTeam = row;
        initialized = true;
      }
    } else if (ctx.config.deploymentMode === 'single_company') {
      const state = await getServerStateWithTeam(ctx.db);
      resolvedTeam = state.team;
      initialized = state.initialized;
    } else {
      initialized = true;
    }

    if (resolvedTeam && resolvedTeam.status === 'suspended') {
      return reply.code(403).send({
        error: 'tenant_suspended',
        message: 'This company workspace is currently suspended',
      });
    }

    const settings = resolvedTeam
      ? resolveTeamSettings(resolvedTeam)
      : TeamSettingsSchema.parse({});

    const registrationPolicy =
      resolvedTeam || ctx.config.deploymentMode === 'single_company'
        ? settings.registrationPolicy
        : 'open';

    const response: ServerInfoResponse = {
      canonicalUrl,
      mode: ctx.config.deploymentMode,
      initialized,
      companyName: resolvedTeam?.name ?? null,
      company: resolvedTeam
        ? {
            id: resolvedTeam.id,
            name: resolvedTeam.name,
            companyCode: resolvedTeam.companyCode ?? resolvedTeam.slug,
          }
        : null,
      serverVersion: SERVER_VERSION,
      protocolVersion: CURRENT_PROTOCOL_VERSION,
      minClientVersion: ctx.config.minClientVersion,
      capabilities,
      endpoints,
      registration: {
        policy: registrationPolicy,
        requireInviteCode: registrationPolicy === 'invite_only',
        allowedEmailDomains: settings.allowedEmailDomains,
        enforceEmailDomainForRegistration:
          settings.enforceEmailDomainForRegistration,
      },
      skillSigningKeys: ctx.skillSigning.getPublicKeys(),
    };

    return reply.send(response);
  });
}
