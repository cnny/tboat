import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  assertTeamRole,
  requireUserAuth,
  resolveTeamContext,
} from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';
import { getRequestLocale } from '../lib/i18n.js';

const UpdateStatusQuerySchema = z.object({
  teamId: z.string().min(1).optional(),
  desktopVersion: z.string().min(1).max(64).optional(),
  connectorVersion: z.string().min(1).max(64).optional(),
  platform: z.string().min(1).max(64).optional(),
  refresh: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .optional()
    .transform((value) => value === true || value === 'true' || value === '1'),
});

export async function registerSystemRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  app.get('/api/v1/system/update-status', async (req, reply) => {
    const locale = getRequestLocale(req);
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const query = UpdateStatusQuerySchema.parse(req.query ?? {});
    const team = resolveTeamContext(auth, query.teamId, req, locale);
    assertTeamRole(team, 'admin', undefined, locale);

    const status = await ctx.updateChecker.getUpdateStatus({
      desktopVersion: query.desktopVersion,
      connectorVersion: query.connectorVersion,
      platformKey: query.platform,
      forceRefresh: query.refresh,
    });

    return reply.send(status);
  });
}
