import type { FastifyInstance } from 'fastify';
import { and, eq, gte, isNull } from 'drizzle-orm';
import { ConnectorUsageReportSchema, DesktopUsageReportSchema } from '@tboat/protocol';
import {
  nodeDispatchJobs,
  nodes,
  requirements,
  runs,
  sessions,
  tokenUsageEvents,
} from '../db/schema.js';
import { AppError, requireNodeAuth, requireUserAuth, resolveTeamContext } from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';

// Replayed reports belong to their execution date. A fast client clock must not
// create future consumption on the dashboard.
function executionTime(occurredAt?: string): Date {
  const now = Date.now();
  return new Date(occurredAt ? Math.min(Date.parse(occurredAt), now) : now);
}

export async function registerUsageRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  app.post('/api/v1/usage', async (req) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, null, req);
    const report = DesktopUsageReportSchema.parse(req.body);
    // A delayed report can outlive its device binding. Never infer a node from the user alone.
    const [device] = report.nodeId && report.gitRemote
      ? await ctx.db.select({ id: nodes.id }).from(nodes).where(and(
          eq(nodes.id, report.nodeId), eq(nodes.teamId, team.id),
          eq(nodes.ownerUserId, auth.user.id), isNull(nodes.revokedAt),
        ))
      : [];
    const [requirement] = report.requirementId
      ? await ctx.db
          .select({ id: requirements.id })
          .from(requirements)
          .where(and(eq(requirements.teamId, team.id), eq(requirements.id, report.requirementId)))
      : [];

    await ctx.db
      .insert(tokenUsageEvents)
      .values({
        id: `desktop:${team.id}:${auth.user.id}:${report.eventId}`,
        teamId: team.id,
        userId: auth.user.id,
        nodeId: device?.id ?? null,
        gitRemote: report.gitRemote,
        requirementId: requirement?.id ?? null,
        source: 'desktop',
        occurredAt: executionTime(report.occurredAt),
        agentKind: report.agentKind,
        modelId: report.modelId,
        isBackground: report.isBackground,
        ...report.usage,
      })
      .onConflictDoNothing();
    return { ok: true };
  });

  app.post('/api/v1/connector/usage', async (req) => {
    const { node } = await requireNodeAuth(req, ctx.db);
    const report = ConnectorUsageReportSchema.parse(req.body);
    // Each actual execution has its own lease attempt. A repeat delivery of that attempt
    // must be idempotent even if the job has already completed and released its lease.
    const [run] = await ctx.db
      .select({
        runId: runs.id,
        userId: runs.triggeredByUserId,
        agentKind: runs.agentKind,
        requirementId: sessions.requirementId,
        workspaceExplicit: sessions.workspaceExplicit,
      })
      .from(nodeDispatchJobs)
      .innerJoin(runs, eq(runs.id, nodeDispatchJobs.runId))
      .innerJoin(sessions, eq(sessions.id, runs.sessionId))
      .where(
        and(
          eq(nodeDispatchJobs.id, report.jobId),
          eq(nodeDispatchJobs.nodeId, node.id),
          eq(nodeDispatchJobs.teamId, node.teamId),
          gte(nodeDispatchJobs.attempts, report.attempt),
          eq(runs.nodeId, node.id),
          eq(runs.teamId, node.teamId),
          eq(sessions.teamId, node.teamId),
        ),
      );
    if (!run) throw new AppError(404, 'job_not_found', 'Unknown execution attempt');

    await ctx.db
      .insert(tokenUsageEvents)
      .values({
        id: `connector:${report.jobId}:${report.attempt}`,
        teamId: node.teamId,
        runId: run.runId,
        nodeId: node.id,
        userId: run.userId,
        agentKind: run.agentKind,
        requirementId: run.requirementId,
        source: 'connector',
        occurredAt: executionTime(report.occurredAt),
        gitRemote: run.workspaceExplicit ? report.gitRemote : null,
        isBackground: !run.userId,
        ...report.usage,
      })
      .onConflictDoNothing();
    return { ok: true };
  });
}
