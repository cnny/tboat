import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, asc, desc, eq, gt, isNull, max, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ApprovalDecisionRequestSchema,
  CompleteJobRequestSchema,
  ConnectorHeartbeatRequestSchema,
  ConnectorRegisterRequestSchema,
  CreateNodeRegistrationCodeRequestSchema,
  FailJobRequestSchema,
  InstalledAgentInfoSchema,
  JobEventBatchRequestSchema,
  LeaseJobsRequestSchema,
  NodeWorkspaceSchema,
  RenewJobLeaseRequestSchema,
  UpdateNodeSettingsRequestSchema,
  canUserDispatchToNode,
  hasMinimumRole,
  type CanonicalRunEvent,
  type DispatchJob,
} from '@tboat/protocol';
import {
  messages,
  nodeDispatchJobs,
  nodeRegistrationCodes,
  nodes,
  runApprovals,
  runEvents,
  runs,
  sessions,
  teamMembers,
  teams,
  users,
} from '../db/schema.js';
import {
  AppError,
  assertTeamRole,
  requireNodeAuth,
  requireUserAuth,
  resolveTeamContext,
  writeAuditLog,
} from '../lib/auth.js';
import { assertQuotaForTeam } from '../lib/extensions.js';
import {
  generateRegistrationCode,
  generateToken,
  newId,
  sha256,
} from '../lib/crypto.js';
import { getRequestLocale, tLocale, tServer } from '../lib/i18n.js';
import {
  serializeApproval,
  serializeMessage,
  serializeNode,
  serializeRegistrationCode,
  serializeRun,
} from '../lib/serializers.js';
import type { ServerContext } from '../lib/context.js';
import { getNodeSkillManifest } from '../services/node-skills.js';
import { computeMemoryIndexVersionHash } from '../services/memory-sync.js';
import { insertSessionMessageWithSeq } from '../services/session-messages.js';
import { assertSessionAccess } from './sessions.js';

function mapRawJobRowToProtocol(row: Record<string, unknown>): DispatchJob {
  const createdAt =
    row.created_at instanceof Date
      ? row.created_at.toISOString()
      : String(row.created_at);
  const updatedAt =
    row.updated_at instanceof Date
      ? row.updated_at.toISOString()
      : String(row.updated_at);
  const leaseExpiresAt = row.lease_expires_at
    ? row.lease_expires_at instanceof Date
      ? row.lease_expires_at.toISOString()
      : String(row.lease_expires_at)
    : null;

  return {
    id: String(row.id),
    teamId: String(row.team_id),
    nodeId: String(row.node_id),
    type: row.type as DispatchJob['type'],
    status: row.status as DispatchJob['status'],
    payload: row.payload as never,
    leaseToken: row.lease_token ? String(row.lease_token) : null,
    leaseExpiresAt,
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 3),
    result: (row.result as Record<string, unknown> | null) ?? null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    createdAt,
    updatedAt,
  } as DispatchJob;
}

export async function registerNodeRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  // List nodes for team (both team-scoped and active-team alias)
  const listNodesHandler = async (
    req: FastifyRequest,
    reply: FastifyReply,
    requestedTeamId?: string,
  ) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, requestedTeamId ?? null, req);

    const rows = await ctx.db
      .select({
        node: nodes,
        ownerDisplayName: users.displayName,
      })
      .from(nodes)
      .leftJoin(users, eq(nodes.ownerUserId, users.id))
      .where(and(eq(nodes.teamId, team.id), isNull(nodes.revokedAt)))
      .orderBy(desc(nodes.lastHeartbeatAt), desc(nodes.createdAt));

    return reply.send({
      nodes: rows.map((r) =>
        serializeNode(
          r.node,
          ctx.config.nodeOfflineThresholdMs,
          r.ownerDisplayName,
        ),
      ),
    });
  };

  app.get<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/nodes',
    (req, reply) => listNodesHandler(req, reply, req.params.teamId),
  );

  app.get<{ Querystring: { teamId?: string } }>(
    '/api/v1/nodes',
    (req, reply) => listNodesHandler(req, reply, req.query.teamId),
  );

  // Create one-time node registration code
  app.post<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/node-codes',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'member',
        tServer(locale, 'nodes.viewer_cannot_register'),
      );

      const body = CreateNodeRegistrationCodeRequestSchema.parse(req.body ?? {});
      if (body.kind === 'team_headless') {
        assertTeamRole(
          team,
          'admin',
          tServer(locale, 'nodes.admin_only_headless'),
        );
      }

      const code = generateRegistrationCode();
      const expiresAt = new Date(
        Date.now() + body.expiresInMinutes * 60 * 1000,
      );

      const [created] = await ctx.db
        .insert(nodeRegistrationCodes)
        .values({
          id: newId(),
          teamId: team.id,
          createdByUserId: auth.user.id,
          code,
          kind: body.kind,
          label: body.label?.trim() || null,
          expiresAt,
        })
        .returning();

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        action: 'node.registration_code_created',
        resourceType: 'node_registration_code',
        resourceId: created.id,
        metadata: { kind: body.kind, label: body.label ?? null },
      });

      const baseUrl = ctx.resolvePublicBaseUrl(req);
      const cliCommand = `npm run connector -- register --server ${baseUrl} --code ${code} --name "$(hostname)" --mode ${body.kind}`;

      return reply.code(201).send({
        registrationCode: serializeRegistrationCode(created),
        cliCommand,
      });
    },
  );

  app.get<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/node-codes',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'member',
        tLocale(
          locale,
          'Viewers cannot view node registration codes',
          '只读成员无法查看节点注册码',
        ),
      );

      const isAdmin = hasMinimumRole(team.role, 'admin');
      const rows = await ctx.db
        .select()
        .from(nodeRegistrationCodes)
        .where(
          isAdmin
            ? eq(nodeRegistrationCodes.teamId, team.id)
            : and(
                eq(nodeRegistrationCodes.teamId, team.id),
                eq(nodeRegistrationCodes.createdByUserId, auth.user.id),
              ),
        )
        .orderBy(desc(nodeRegistrationCodes.createdAt))
        .limit(20);

      return reply.send({
        codes: rows.map((row) => {
          const serialized = serializeRegistrationCode(row);
          // Never expose another user's plaintext registration code (even to admins)
          if (row.createdByUserId !== auth.user.id) {
            return { ...serialized, code: 'TB-****-****-****' };
          }
          return serialized;
        }),
      });
    },
  );

  app.delete<{ Params: { teamId: string; nodeId: string } }>(
    '/api/v1/teams/:teamId/nodes/:nodeId',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);

      const [node] = await ctx.db
        .select()
        .from(nodes)
        .where(
          and(eq(nodes.id, req.params.nodeId), eq(nodes.teamId, team.id)),
        )
        .limit(1);

      if (!node) {
        throw new AppError(
          404,
          'node_not_found',
          tServer(locale, 'nodes.not_found'),
        );
      }

      if (
        node.ownerUserId !== auth.user.id &&
        !hasMinimumRole(team.role, 'admin')
      ) {
        throw new AppError(
          403,
          'forbidden',
          tServer(locale, 'nodes.delete_forbidden'),
        );
      }

      await ctx.db.delete(nodes).where(eq(nodes.id, node.id));

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        action: 'node.deleted',
        resourceType: 'node',
        resourceId: node.id,
        metadata: { name: node.name },
      });

      return reply.send({ ok: true });
    },
  );

  app.patch<{ Params: { teamId: string; nodeId: string } }>(
    '/api/v1/teams/:teamId/nodes/:nodeId',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can update node sync settings',
          '仅团队管理员或所有者可以修改节点同步策略',
        ),
      );

      const body = UpdateNodeSettingsRequestSchema.parse(req.body ?? {});

      const [existing] = await ctx.db
        .select({
          node: nodes,
          ownerDisplayName: users.displayName,
        })
        .from(nodes)
        .leftJoin(users, eq(nodes.ownerUserId, users.id))
        .where(
          and(
            eq(nodes.id, req.params.nodeId),
            eq(nodes.teamId, team.id),
            isNull(nodes.revokedAt),
          ),
        )
        .limit(1);

      if (!existing) {
        throw new AppError(
          404,
          'node_not_found',
          tServer(locale, 'nodes.not_found'),
        );
      }

      const [updated] = await ctx.db
        .update(nodes)
        .set({
          ...(body.name !== undefined ? { name: body.name.trim() } : {}),
          ...(body.skillSyncMode !== undefined
            ? { skillSyncMode: body.skillSyncMode }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(nodes.id, existing.node.id))
        .returning();

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        action: 'node.settings_updated',
        resourceType: 'node',
        resourceId: updated.id,
        metadata: {
          name: updated.name,
          previousSkillSyncMode: existing.node.skillSyncMode,
          skillSyncMode: updated.skillSyncMode,
        },
      });

      if (
        body.skillSyncMode !== undefined &&
        body.skillSyncMode !== existing.node.skillSyncMode
      ) {
        const isUrgent = updated.skillSyncMode === 'docs_only';
        await ctx.db.execute(
          sql`SELECT tboat_notify_knowledge(${team.id}, 'skill', 'company', NULL, NULL, NULL, ${isUrgent})`,
        );
      }

      return reply.send({
        node: serializeNode(
          updated,
          ctx.config.nodeOfflineThresholdMs,
          existing.ownerDisplayName ?? null,
        ),
      });
    },
  );

  // Desktop App Zero-CLI Auto-Connect (idempotent personal node upsert by machineId)
  const AutoConnectNodeRequestSchema = z.object({
    machineId: z.string().min(1).max(200),
    name: z.string().min(1).max(120),
    hostname: z.string().max(255).optional(),
    platform: z.string().max(120).optional(),
    connectorVersion: z.string().max(64).optional(),
    workspaces: z.array(NodeWorkspaceSchema).optional(),
    installedAgents: z.array(InstalledAgentInfoSchema).optional(),
  });

  app.post<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/nodes/auto-connect',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'member',
        tServer(locale, 'nodes.viewer_cannot_auto_connect'),
      );

      const body = AutoConnectNodeRequestSchema.parse(req.body);
      const normalizedMachineId = body.machineId.trim();
      const nodeToken = generateToken('tbn', 36);
      const tokenHash = sha256(nodeToken);
      const now = new Date();

      const { nodeRow, created } = await ctx.db.transaction(async (tx) => {
        const existingRows = await tx
          .select()
          .from(nodes)
          .where(
            and(
              eq(nodes.teamId, team.id),
              eq(nodes.ownerUserId, auth.user.id),
              eq(nodes.kind, 'personal'),
              eq(nodes.machineId, normalizedMachineId),
            ),
          )
          .limit(1);

        if (existingRows.length > 0) {
          const existing = existingRows[0];
          if (existing.revokedAt) {
            await assertQuotaForTeam(
              ctx,
              req,
              team.id,
              'node.register',
              {
                userId: auth.user.id,
                kind: 'personal',
              },
              tx,
            );
          }
          const [updated] = await tx
            .update(nodes)
            .set({
              name: body.name.trim(),
              tokenHash,
              status: 'online',
              revokedAt: null,
              // A new connector session has not yet confirmed either local copy.
              syncedSkillCount: 0,
              expectedSkillManifestHash: null,
              appliedSkillManifestHash: null,
              appliedSkillManifestAt: null,
              expectedMemoryIndexHash: null,
              appliedMemoryIndexHash: null,
              appliedMemoryIndexAt: null,
              lastHeartbeatAt: now,
              updatedAt: now,
              ...(body.hostname !== undefined ? { hostname: body.hostname } : {}),
              ...(body.platform !== undefined ? { platform: body.platform } : {}),
              ...(body.connectorVersion !== undefined
                ? { connectorVersion: body.connectorVersion }
                : {}),
              ...(body.workspaces !== undefined
                ? { workspaces: body.workspaces }
                : {}),
              ...(body.installedAgents !== undefined
                ? { installedAgents: body.installedAgents }
                : {}),
            })
            .where(eq(nodes.id, existing.id))
            .returning();
          return { nodeRow: updated, created: false };
        }

        await assertQuotaForTeam(
          ctx,
          req,
          team.id,
          'node.register',
          {
            userId: auth.user.id,
            kind: 'personal',
          },
          tx,
        );
        const [inserted] = await tx
          .insert(nodes)
          .values({
            id: newId(),
            teamId: team.id,
            ownerUserId: auth.user.id,
            name: body.name.trim(),
            kind: 'personal',
            status: 'online',
            tokenHash,
            machineId: normalizedMachineId,
            hostname: body.hostname ?? null,
            platform: body.platform ?? null,
            connectorVersion: body.connectorVersion ?? 'desktop-embedded',
            installedAgents: body.installedAgents ?? [],
            workspaces: body.workspaces ?? [],
            syncedSkillCount: 0,
            lastHeartbeatAt: now,
          })
          .returning();
        return { nodeRow: inserted, created: true };
      });

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        actorNodeId: nodeRow.id,
        action: 'node.auto_connected',
        resourceType: 'node',
        resourceId: nodeRow.id,
        metadata: {
          machineId: normalizedMachineId,
          name: nodeRow.name,
          created,
          workspaceCount: (nodeRow.workspaces ?? []).length,
          agentCount: (nodeRow.installedAgents ?? []).length,
        },
      });

      const mcpGatewayUrl = `${ctx.resolvePublicBaseUrl(req)}/mcp`;
      return reply.code(200).send({
        node: serializeNode(
          nodeRow,
          ctx.config.nodeOfflineThresholdMs,
          auth.user.displayName,
        ),
        nodeToken,
        mcpGatewayUrl,
        teamId: team.id,
        created,
        skillSigningPublicKeys: ctx.skillSigning.getPublicKeys(),
      });
    },
  );

  // ============================================================
  // Connector Registration & Heartbeat
  // ============================================================

  app.post('/api/v1/connector/register', async (req, reply) => {
    const locale = getRequestLocale(req);
    const body = ConnectorRegisterRequestSchema.parse(req.body);
    const normalizedCode = body.code.trim().toUpperCase();

    const nodeToken = generateToken('tbn', 36);
    const nodeId = newId();
    const now = new Date();

    const { createdNode, ownerDisplayName } = await ctx.db.transaction(
      async (tx) => {
        const [regCode] = await tx
          .select()
          .from(nodeRegistrationCodes)
          .where(eq(nodeRegistrationCodes.code, normalizedCode))
          .limit(1);

        if (!regCode) {
          throw new AppError(
            404,
            'invalid_registration_code',
            tServer(locale, 'nodes.invalid_registration_code'),
          );
        }
        if (req.tenant?.teamId && regCode.teamId !== req.tenant.teamId) {
          throw new AppError(
            403,
            'tenant_mismatch',
            'Registration code does not belong to this company workspace',
          );
        }
        if (regCode.usedAt) {
          throw new AppError(
            409,
            'registration_code_used',
            tServer(locale, 'nodes.registration_code_used'),
          );
        }
        if (regCode.expiresAt.getTime() < now.getTime()) {
          throw new AppError(
            410,
            'registration_code_expired',
            tServer(locale, 'nodes.registration_code_expired'),
          );
        }
        if (body.kind && body.kind !== regCode.kind) {
          throw new AppError(
            403,
            'forbidden',
            tLocale(
              locale,
              'Node kind does not match registration code',
              '节点类型与注册码不匹配',
            ),
          );
        }

        const [teamRow] = await tx
          .select({ status: teams.status })
          .from(teams)
          .where(eq(teams.id, regCode.teamId))
          .limit(1);
        if (!teamRow || teamRow.status !== 'active') {
          throw new AppError(
            403,
            'tenant_suspended',
            tLocale(
              locale,
              'This company workspace is currently suspended',
              '当前企业空间已停用',
            ),
          );
        }

        const [creatorUser] = await tx
          .select({
            status: users.status,
            displayName: users.displayName,
          })
          .from(users)
          .where(eq(users.id, regCode.createdByUserId))
          .limit(1);
        const [creatorMember] = await tx
          .select({ id: teamMembers.id })
          .from(teamMembers)
          .where(
            and(
              eq(teamMembers.teamId, regCode.teamId),
              eq(teamMembers.userId, regCode.createdByUserId),
              eq(teamMembers.status, 'active'),
            ),
          )
          .limit(1);
        if (
          !creatorUser ||
          creatorUser.status !== 'active' ||
          !creatorMember
        ) {
          throw new AppError(
            403,
            'account_disabled',
            tLocale(
              locale,
              'Registration code creator is no longer an active team member',
              '该注册码创建者已停用或不在当前团队中',
            ),
          );
        }

        const effectiveKind = regCode.kind;
        await assertQuotaForTeam(
          ctx,
          req,
          regCode.teamId,
          'node.register',
          {
            userId: regCode.createdByUserId,
            kind: effectiveKind,
          },
          tx,
        );

        // Atomically claim the one-time registration code so concurrent callers cannot reuse it.
        const [claimed] = await tx
          .update(nodeRegistrationCodes)
          .set({ usedAt: now })
          .where(
            and(
              eq(nodeRegistrationCodes.id, regCode.id),
              isNull(nodeRegistrationCodes.usedAt),
              gt(nodeRegistrationCodes.expiresAt, now),
            ),
          )
          .returning({ id: nodeRegistrationCodes.id });

        if (!claimed) {
          throw new AppError(
            409,
            'registration_code_used',
            tServer(locale, 'nodes.registration_code_used'),
          );
        }

        const [inserted] = await tx
          .insert(nodes)
          .values({
            id: nodeId,
            teamId: regCode.teamId,
            ownerUserId: regCode.createdByUserId,
            name: body.name.trim(),
            kind: effectiveKind,
            status: 'online',
            tokenHash: sha256(nodeToken),
            hostname: body.hostname ?? null,
            platform: body.platform ?? null,
            connectorVersion: body.connectorVersion ?? null,
            installedAgents: body.installedAgents ?? [],
            workspaces: body.workspaces ?? [],
            syncedSkillCount: 0,
            lastHeartbeatAt: now,
          })
          .returning();

        await tx
          .update(nodeRegistrationCodes)
          .set({ usedByNodeId: nodeId })
          .where(eq(nodeRegistrationCodes.id, regCode.id));

        await writeAuditLog(tx, {
          teamId: inserted.teamId,
          actorUserId: inserted.ownerUserId,
          actorNodeId: inserted.id,
          action: 'node.registered',
          resourceType: 'node',
          resourceId: inserted.id,
          metadata: {
            name: inserted.name,
            kind: inserted.kind,
            agents: inserted.installedAgents,
          },
        });

        return {
          createdNode: inserted,
          ownerDisplayName: creatorUser.displayName,
        };
      },
    );

    return reply.code(201).send({
      node: serializeNode(
        createdNode,
        ctx.config.nodeOfflineThresholdMs,
        ownerDisplayName ?? null,
      ),
      nodeToken,
      teamId: createdNode.teamId,
      mcpUrl: `${ctx.resolvePublicBaseUrl(req)}/mcp`,
      skillSigningPublicKeys: ctx.skillSigning.getPublicKeys(),
    });
  });

  app.post('/api/v1/connector/heartbeat', async (req, reply) => {
    const { node } = await requireNodeAuth(req, ctx.db);
    const body = ConnectorHeartbeatRequestSchema.parse(req.body ?? {});
    const now = new Date();
    const nextStatus = body.status ?? 'online';

    const [{ manifestHash: mandatorySkillsVersionHash }, memoryIndexVersionHash] =
      await Promise.all([
        getNodeSkillManifest(ctx.db, node),
        computeMemoryIndexVersionHash(ctx, {
          teamId: node.teamId, userId: node.ownerUserId, privateAllowed: node.kind === 'personal',
        }),
      ]);

    // Only acknowledge a digest issued for this node. While a new revision is in
    // flight the node can still report the previously confirmed local revision.
    const skill = body.appliedSkillManifestHash;
    const memory = body.appliedMemoryIndexHash;
    const appliedSkill = skill && (skill === mandatorySkillsVersionHash || skill === node.appliedSkillManifestHash)
      ? skill : null;
    const appliedMemory = node.kind === 'personal' && memory &&
      (memory === memoryIndexVersionHash || memory === node.appliedMemoryIndexHash) ? memory : null;

    await ctx.db
      .update(nodes)
      .set({
        status: nextStatus,
        expectedSkillManifestHash: mandatorySkillsVersionHash,
        appliedSkillManifestHash: appliedSkill,
        appliedSkillManifestAt: appliedSkill
          ? sql`case when ${nodes.appliedSkillManifestHash} = ${appliedSkill} then ${nodes.appliedSkillManifestAt} else now() end`
          : null,
        expectedMemoryIndexHash: node.kind === 'personal' ? memoryIndexVersionHash : null,
        appliedMemoryIndexHash: appliedMemory,
        appliedMemoryIndexAt: appliedMemory
          ? sql`case when ${nodes.appliedMemoryIndexHash} = ${appliedMemory} then ${nodes.appliedMemoryIndexAt} else now() end`
          : null,
        lastHeartbeatAt: now,
        updatedAt: now,
        ...(body.installedAgents !== undefined
          ? { installedAgents: body.installedAgents }
          : {}),
        ...(body.workspaces !== undefined ? { workspaces: body.workspaces } : {}),
        ...(body.syncedSkillCount !== undefined
          ? { syncedSkillCount: body.syncedSkillCount }
          : {}),
        ...(body.connectorVersion !== undefined
          ? { connectorVersion: body.connectorVersion }
          : {}),
      })
      .where(and(eq(nodes.id, node.id), eq(nodes.tokenHash, node.tokenHash)));

    return reply.send({
      ok: true as const,
      serverTime: now.toISOString(),
      nodeStatus: nextStatus,
      mandatorySkillsVersionHash,
      memoryIndexVersionHash,
    });
  });

  // ============================================================
  // Connector Dispatch Lease Hub
  // ============================================================

  app.post('/api/v1/connector/jobs/lease', async (req, reply) => {
    const locale = getRequestLocale(req);
    const { node } = await requireNodeAuth(req, ctx.db);
    const body = LeaseJobsRequestSchema.parse(req.body ?? {});

    const leasedJobs: DispatchJob[] = [];
    const now = new Date();
    const leaseExpiresAt = new Date(
      now.getTime() + body.leaseDurationSeconds * 1000,
    );
    const leaseExpiredError = tServer(
      locale,
      'jobs.lease_expired_retries_exhausted',
    );

    await ctx.sql.begin(async (tx) => {
      // Keep node heartbeat fresh when leasing
      await tx`
        UPDATE nodes
        SET last_heartbeat_at = NOW(), status = 'online', updated_at = NOW()
        WHERE id = ${node.id}
      `;

      // Reclaim expired leases on this node
      await tx`
        UPDATE node_dispatch_jobs
        SET status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END,
            lease_token = NULL,
            lease_expires_at = NULL,
            error_message = CASE WHEN attempts < max_attempts THEN error_message ELSE ${leaseExpiredError} END,
            updated_at = NOW()
        WHERE node_id = ${node.id}
          AND status IN ('leased', 'running')
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at < NOW()
      `;

      const allowedTypes =
        body.jobTypes && body.jobTypes.length > 0
          ? body.jobTypes
          : ['agent_turn'];

      let attemptsRemaining = body.maxJobs + 10;
      while (leasedJobs.length < body.maxJobs && attemptsRemaining > 0) {
        attemptsRemaining -= 1;
        const rows = await tx`
          SELECT j.*
          FROM node_dispatch_jobs j
          WHERE j.node_id = ${node.id}
            AND j.status = 'queued'
            AND j.type IN ${tx(allowedTypes)}
            AND (
              j.type <> 'agent_turn'
              OR j.session_id IS NULL
              OR NOT EXISTS (
                SELECT 1
                FROM node_dispatch_jobs active
                WHERE active.session_id = j.session_id
                  AND active.type = 'agent_turn'
                  AND active.status IN ('leased', 'running')
              )
            )
          ORDER BY
            CASE WHEN j.type = 'agent_turn' THEN 0 ELSE 1 END ASC,
            j.created_at ASC
          LIMIT 1
          FOR UPDATE OF j SKIP LOCKED
        `;

        if (rows.length === 0) {
          break;
        }

        const candidate = rows[0];
        const candidatePayload = (candidate.payload ?? {}) as Record<
          string,
          unknown
        >;
        const requestedByUserId =
          typeof candidatePayload.requestedByUserId === 'string'
            ? candidatePayload.requestedByUserId
            : null;

        // Defense-in-depth compliance guard: personal nodes MUST NEVER execute another user's job
        if (
          node.kind === 'personal' &&
          requestedByUserId &&
          !canUserDispatchToNode(node, requestedByUserId)
        ) {
          await tx`
            UPDATE node_dispatch_jobs
            SET status = 'failed',
                error_message = 'compliance_blocked: personal_node_cross_user_forbidden',
                updated_at = NOW()
            WHERE id = ${String(candidate.id)}
          `;
          continue;
        }

        const leaseToken = generateToken('lease', 24);
        const updatedRows = await tx`
          UPDATE node_dispatch_jobs
          SET status = 'leased',
              lease_token = ${leaseToken},
              lease_expires_at = ${leaseExpiresAt.toISOString()}::timestamptz,
              attempts = attempts + 1,
              updated_at = NOW()
          WHERE id = ${String(candidate.id)}
          RETURNING *
        `;

        if (updatedRows.length > 0) {
          leasedJobs.push(
            mapRawJobRowToProtocol(updatedRows[0] as Record<string, unknown>),
          );
        }
      }
    });

    // Update linked runs & notify SSE subscribers
    for (const job of leasedJobs) {
      if (job.type === 'agent_turn') {
        const [updatedRun] = await ctx.db
          .update(runs)
          .set({
            status: 'running',
            startedAt: now,
          })
          .where(eq(runs.id, job.payload.runId))
          .returning();

        if (updatedRun) {
          await ctx.pubsub.publish(updatedRun.sessionId, {
            kind: 'run_status',
            run: serializeRun(updatedRun),
          });
        }
      }
    }

    return reply.send({ jobs: leasedJobs });
  });

  app.post<{ Params: { jobId: string } }>(
    '/api/v1/connector/jobs/:jobId/renew',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const { node } = await requireNodeAuth(req, ctx.db);
      const body = RenewJobLeaseRequestSchema.parse(req.body);

      const [job] = await ctx.db
        .select()
        .from(nodeDispatchJobs)
        .where(
          and(
            eq(nodeDispatchJobs.id, req.params.jobId),
            eq(nodeDispatchJobs.nodeId, node.id),
          ),
        )
        .limit(1);

      if (!job) {
        throw new AppError(
          404,
          'job_not_found',
          tServer(locale, 'jobs.not_found'),
        );
      }
      if (job.leaseToken !== body.leaseToken) {
        throw new AppError(
          409,
          'invalid_lease',
          tServer(locale, 'jobs.invalid_lease'),
        );
      }

      const nextExpiry = new Date(Date.now() + body.extendSeconds * 1000);
      await ctx.db
        .update(nodeDispatchJobs)
        .set({
          status: 'running',
          leaseExpiresAt: nextExpiry,
          updatedAt: new Date(),
        })
        .where(eq(nodeDispatchJobs.id, job.id));

      return reply.send({
        ok: true as const,
        leaseExpiresAt: nextExpiry.toISOString(),
      });
    },
  );

  app.post<{ Params: { jobId: string } }>(
    '/api/v1/connector/jobs/:jobId/events',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const { node } = await requireNodeAuth(req, ctx.db);
      const body = JobEventBatchRequestSchema.parse(req.body);

      const [job] = await ctx.db
        .select()
        .from(nodeDispatchJobs)
        .where(
          and(
            eq(nodeDispatchJobs.id, req.params.jobId),
            eq(nodeDispatchJobs.nodeId, node.id),
            eq(nodeDispatchJobs.teamId, node.teamId),
          ),
        )
        .limit(1);

      if (!job) {
        throw new AppError(
          404,
          'job_not_found',
          tServer(locale, 'jobs.not_found'),
        );
      }
      if (job.leaseToken !== body.leaseToken) {
        throw new AppError(
          409,
          'invalid_lease',
          tServer(locale, 'jobs.invalid_lease'),
        );
      }
      if (!job.runId || !job.sessionId) {
        throw new AppError(
          403,
          'forbidden',
          tLocale(
            locale,
            'Job is not bound to an active run/session',
            '该任务未绑定有效运行或会话',
          ),
        );
      }
      for (const rawEvent of body.events) {
        if (
          rawEvent.runId !== job.runId ||
          rawEvent.sessionId !== job.sessionId
        ) {
          throw new AppError(
            403,
            'forbidden',
            tLocale(
              locale,
              'Event runId/sessionId does not match leased job',
              '事件的 runId/sessionId 与租约任务不匹配',
            ),
          );
        }
      }

      // Mark job as running on first event batch
      if (job.status === 'leased') {
        await ctx.db
          .update(nodeDispatchJobs)
          .set({ status: 'running', updatedAt: new Date() })
          .where(
            and(
              eq(nodeDispatchJobs.id, job.id),
              eq(nodeDispatchJobs.teamId, node.teamId),
            ),
          );
      }

      const runId = job.runId;
      let nextSeq = 1;
      {
        const [maxRow] = await ctx.db
          .select({ maxSeq: max(runEvents.seq) })
          .from(runEvents)
          .where(
            and(
              eq(runEvents.runId, runId),
              eq(runEvents.teamId, node.teamId),
            ),
          );
        nextSeq = Number(maxRow?.maxSeq ?? 0) + 1;
      }

      let toolCallIncrement = 0;
      for (const rawEvent of body.events) {
        const seq = rawEvent.seq ?? nextSeq++;
        if (seq >= nextSeq) {
          nextSeq = seq + 1;
        }
        const event: CanonicalRunEvent = { ...rawEvent, seq };

        await ctx.db.insert(runEvents).values({
          id: newId(),
          teamId: node.teamId,
          runId: event.runId,
          sessionId: event.sessionId,
          seq,
          eventType: event.type,
          payload: event as unknown as Record<string, unknown>,
        });

        if (event.type === 'turn_started') {
          if (event.externalSessionRef) {
            await ctx.db
              .update(runs)
              .set({
                status: 'running',
                externalSessionRef: event.externalSessionRef,
              })
              .where(
                and(eq(runs.id, event.runId), eq(runs.teamId, node.teamId)),
              );
            await ctx.db
              .update(sessions)
              .set({
                externalSessionRef: event.externalSessionRef,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(sessions.id, event.sessionId),
                  eq(sessions.teamId, node.teamId),
                ),
              );
          }
        } else if (event.type === 'tool_call') {
          toolCallIncrement += 1;
        } else if (event.type === 'approval_request') {
          await ctx.db
            .insert(runApprovals)
            .values({
              approvalId: event.approvalId,
              teamId: node.teamId,
              runId: event.runId,
              sessionId: event.sessionId,
              jobId: job.id,
              nodeId: node.id,
              hostOwnerUserId: node.ownerUserId,
              actionType: event.actionType,
              summary: event.summary,
              command: event.command ?? null,
              filePath: event.filePath ?? null,
              riskLevel: event.riskLevel,
              status: 'pending',
            })
            .onConflictDoNothing();

          const [waitingRun] = await ctx.db
            .update(runs)
            .set({ status: 'waiting_approval' })
            .where(
              and(eq(runs.id, event.runId), eq(runs.teamId, node.teamId)),
            )
            .returning();

          if (waitingRun) {
            await ctx.pubsub.publish(event.sessionId, {
              kind: 'run_status',
              run: serializeRun(waitingRun),
            });
          }
        } else if (event.type === 'turn_completed') {
          await ctx.db
            .update(runs)
            .set({
              finalText: event.finalText,
              ...(event.externalSessionRef
                ? { externalSessionRef: event.externalSessionRef }
                : {}),
            })
            .where(
              and(eq(runs.id, event.runId), eq(runs.teamId, node.teamId)),
            );
          if (event.externalSessionRef) {
            await ctx.db
              .update(sessions)
              .set({
                externalSessionRef: event.externalSessionRef,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(sessions.id, event.sessionId),
                  eq(sessions.teamId, node.teamId),
                ),
              );
          }
        }

        await ctx.pubsub.publish(event.sessionId, {
          kind: 'run_event',
          event,
        });
      }

      if (toolCallIncrement > 0) {
        const [existingRun] = await ctx.db
          .select({ toolCallCount: runs.toolCallCount })
          .from(runs)
          .where(and(eq(runs.id, runId), eq(runs.teamId, node.teamId)))
          .limit(1);
        if (existingRun) {
          await ctx.db
            .update(runs)
            .set({
              toolCallCount: existingRun.toolCallCount + toolCallIncrement,
            })
            .where(and(eq(runs.id, runId), eq(runs.teamId, node.teamId)));
        }
      }

      return reply.send({
        ok: true as const,
        acceptedCount: body.events.length,
      });
    },
  );

  app.get<{ Params: { jobId: string; approvalId: string } }>(
    '/api/v1/connector/jobs/:jobId/approvals/:approvalId',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const { node } = await requireNodeAuth(req, ctx.db);
      const [approval] = await ctx.db
        .select()
        .from(runApprovals)
        .where(
          and(
            eq(runApprovals.approvalId, req.params.approvalId),
            eq(runApprovals.jobId, req.params.jobId),
            eq(runApprovals.nodeId, node.id),
          ),
        )
        .limit(1);

      if (!approval) {
        throw new AppError(
          404,
          'approval_not_found',
          tServer(locale, 'approvals.record_not_found'),
        );
      }

      return reply.send(serializeApproval(approval));
    },
  );

  app.post<{ Params: { jobId: string } }>(
    '/api/v1/connector/jobs/:jobId/complete',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const { node } = await requireNodeAuth(req, ctx.db);
      const body = CompleteJobRequestSchema.parse(req.body);

      const [job] = await ctx.db
        .select()
        .from(nodeDispatchJobs)
        .where(
          and(
            eq(nodeDispatchJobs.id, req.params.jobId),
            eq(nodeDispatchJobs.nodeId, node.id),
            eq(nodeDispatchJobs.teamId, node.teamId),
          ),
        )
        .limit(1);

      if (!job) {
        throw new AppError(
          404,
          'job_not_found',
          tServer(locale, 'jobs.not_found'),
        );
      }
      if (job.leaseToken !== body.leaseToken) {
        throw new AppError(
          409,
          'invalid_lease',
          tServer(locale, 'jobs.invalid_lease'),
        );
      }

      const now = new Date();
      const result = body.result ?? {};

      await ctx.db
        .update(nodeDispatchJobs)
        .set({
          status: 'completed',
          result,
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(nodeDispatchJobs.id, job.id),
            eq(nodeDispatchJobs.teamId, node.teamId),
          ),
        );

      if (job.type === 'agent_turn' && job.runId) {
        const [existingRun] = await ctx.db
          .select()
          .from(runs)
          .where(and(eq(runs.id, job.runId), eq(runs.teamId, node.teamId)))
          .limit(1);

        if (existingRun) {
          const finalText =
            typeof result.finalText === 'string' && result.finalText.length > 0
              ? result.finalText
              : existingRun.finalText ?? '';
          const externalSessionRef =
            typeof result.externalSessionRef === 'string' &&
            result.externalSessionRef.length > 0
              ? result.externalSessionRef
              : existingRun.externalSessionRef;
          const reportedToolCalls =
            typeof result.toolActivityCount === 'number'
              ? result.toolActivityCount
              : existingRun.toolCallCount;
          const totalToolCalls = Math.max(
            existingRun.toolCallCount,
            reportedToolCalls,
          );

          const [completedRun] = await ctx.db
            .update(runs)
            .set({
              status: 'completed',
              finalText,
              externalSessionRef: externalSessionRef ?? null,
              toolCallCount: totalToolCalls,
              completedAt: now,
            })
            .where(eq(runs.id, existingRun.id))
            .returning();

          if (externalSessionRef) {
            await ctx.db
              .update(sessions)
              .set({
                externalSessionRef,
                updatedAt: now,
              })
              .where(eq(sessions.id, existingRun.sessionId));
          } else {
            await ctx.db
              .update(sessions)
              .set({
                updatedAt: now,
              })
              .where(eq(sessions.id, existingRun.sessionId));
          }

          // Persist Agent message if not already created for this run
          const existingAgentMsgs = await ctx.db
            .select({ id: messages.id })
            .from(messages)
            .where(
              and(
                eq(messages.runId, existingRun.id),
                eq(messages.authorType, 'agent'),
              ),
            )
            .limit(1);

          if (existingAgentMsgs.length === 0 && finalText.trim().length > 0) {
            const { message: agentMsg } = await insertSessionMessageWithSeq(
              ctx,
              {
                sessionId: existingRun.sessionId,
                runId: existingRun.id,
                authorType: 'agent',
                authorDisplayName:
                  existingRun.agentKind === 'codex' ? 'Codex' : 'Antigravity',
                agentKind: existingRun.agentKind,
                sourceNodeId: node.id,
                content: finalText,
                mentions: [],
                metadata: {
                  toolCallCount: totalToolCalls,
                  nodeId: node.id,
                  nodeName: node.name,
                },
              },
            );

            await ctx.pubsub.publish(existingRun.sessionId, {
              kind: 'message_created',
              message: serializeMessage(agentMsg),
            });
          }

          await ctx.pubsub.publish(existingRun.sessionId, {
            kind: 'run_status',
            run: serializeRun(completedRun),
          });
        }
      }

      return reply.send({
        ok: true as const,
      });
    },
  );

  app.post<{ Params: { jobId: string } }>(
    '/api/v1/connector/jobs/:jobId/fail',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const { node } = await requireNodeAuth(req, ctx.db);
      const body = FailJobRequestSchema.parse(req.body);

      const [job] = await ctx.db
        .select()
        .from(nodeDispatchJobs)
        .where(
          and(
            eq(nodeDispatchJobs.id, req.params.jobId),
            eq(nodeDispatchJobs.nodeId, node.id),
            eq(nodeDispatchJobs.teamId, node.teamId),
          ),
        )
        .limit(1);

      if (!job) {
        throw new AppError(
          404,
          'job_not_found',
          tServer(locale, 'jobs.not_found'),
        );
      }
      if (job.leaseToken !== body.leaseToken) {
        throw new AppError(
          409,
          'invalid_lease',
          tServer(locale, 'jobs.invalid_lease'),
        );
      }

      const now = new Date();
      if (body.retryable && job.attempts < job.maxAttempts) {
        await ctx.db
          .update(nodeDispatchJobs)
          .set({
            status: 'queued',
            leaseToken: null,
            leaseExpiresAt: null,
            errorMessage: body.error,
            updatedAt: now,
          })
          .where(
            and(
              eq(nodeDispatchJobs.id, job.id),
              eq(nodeDispatchJobs.teamId, node.teamId),
            ),
          );

        return reply.send({ ok: true as const, requeued: true });
      }

      await ctx.db
        .update(nodeDispatchJobs)
        .set({
          status: 'failed',
          leaseToken: null,
          leaseExpiresAt: null,
          errorMessage: body.error,
          updatedAt: now,
        })
        .where(
          and(
            eq(nodeDispatchJobs.id, job.id),
            eq(nodeDispatchJobs.teamId, node.teamId),
          ),
        );

      if (job.type === 'agent_turn' && job.runId) {
        const [failedRun] = await ctx.db
          .update(runs)
          .set({
            status: 'failed',
            errorMessage: body.error,
            completedAt: now,
          })
          .where(and(eq(runs.id, job.runId), eq(runs.teamId, node.teamId)))
          .returning();

        if (failedRun) {
          await ctx.pubsub.publish(failedRun.sessionId, {
            kind: 'run_status',
            run: serializeRun(failedRun),
          });
        }
      }

      return reply.send({ ok: true as const, requeued: false });
    },
  );

  // ============================================================
  // Run Events & Host-Only Tool Approval Decisions
  // ============================================================

  app.get<{ Params: { runId: string } }>(
    '/api/v1/runs/:runId/events',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const [run] = await ctx.db
        .select()
        .from(runs)
        .where(eq(runs.id, req.params.runId))
        .limit(1);

      if (!run) {
        throw new AppError(
          404,
          'run_not_found',
          tServer(locale, 'runs.not_found'),
        );
      }
      resolveTeamContext(auth, run.teamId, req);
      await assertSessionAccess(
        ctx,
        run.sessionId,
        auth.user.id,
        new Set([run.teamId]),
        locale,
      );

      const eventsRows = await ctx.db
        .select()
        .from(runEvents)
        .where(
          and(eq(runEvents.runId, run.id), eq(runEvents.teamId, run.teamId)),
        )
        .orderBy(asc(runEvents.seq));

      const approvalRows = await ctx.db
        .select()
        .from(runApprovals)
        .where(
          and(
            eq(runApprovals.runId, run.id),
            eq(runApprovals.teamId, run.teamId),
          ),
        )
        .orderBy(asc(runApprovals.createdAt));

      return reply.send({
        run: serializeRun(run),
        events: eventsRows.map((e) => e.payload as CanonicalRunEvent),
        approvals: approvalRows.map(serializeApproval),
      });
    },
  );

  app.post<{ Params: { runId: string; approvalId: string } }>(
    '/api/v1/runs/:runId/approvals/:approvalId/decision',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const body = ApprovalDecisionRequestSchema.parse(req.body);

      const [approval] = await ctx.db
        .select()
        .from(runApprovals)
        .where(
          and(
            eq(runApprovals.approvalId, req.params.approvalId),
            eq(runApprovals.runId, req.params.runId),
          ),
        )
        .limit(1);

      if (!approval) {
        throw new AppError(
          404,
          'approval_not_found',
          tServer(locale, 'approvals.request_not_found'),
        );
      }

      const [node] = await ctx.db
        .select()
        .from(nodes)
        .where(eq(nodes.id, approval.nodeId))
        .limit(1);

      if (!node) {
        throw new AppError(
          404,
          'node_not_found',
          tServer(locale, 'nodes.execution_node_not_found'),
        );
      }

      const team = resolveTeamContext(auth, node.teamId, req);

      // Strict host-owner check for personal nodes!
      if (node.kind === 'personal') {
        if (node.ownerUserId !== auth.user.id) {
          throw new AppError(
            403,
            'host_owner_required',
            tServer(locale, 'approvals.host_owner_required'),
          );
        }
      } else if (
        node.ownerUserId !== auth.user.id &&
        !hasMinimumRole(team.role, 'admin')
      ) {
        throw new AppError(
          403,
          'forbidden',
          tServer(locale, 'approvals.headless_admin_required'),
        );
      }

      if (approval.status !== 'pending') {
        throw new AppError(
          409,
          'approval_already_decided',
          tServer(locale, 'approvals.already_decided'),
        );
      }

      const now = new Date();
      const [updatedApproval] = await ctx.db
        .update(runApprovals)
        .set({
          status: body.decision,
          decidedByUserId: auth.user.id,
          reason: body.reason?.trim() || null,
          decidedAt: now,
        })
        .where(eq(runApprovals.approvalId, approval.approvalId))
        .returning();

      const [updatedRun] = await ctx.db
        .update(runs)
        .set({ status: 'running' })
        .where(eq(runs.id, approval.runId))
        .returning();

      const [maxRow] = await ctx.db
        .select({ maxSeq: max(runEvents.seq) })
        .from(runEvents)
        .where(eq(runEvents.runId, approval.runId));
      const seq = Number(maxRow?.maxSeq ?? 0) + 1;

      const resolvedEvent: CanonicalRunEvent = {
        type: 'approval_resolved',
        runId: approval.runId,
        sessionId: approval.sessionId,
        seq,
        timestamp: now.toISOString(),
        approvalId: approval.approvalId,
        decision: body.decision,
        decidedByUserId: auth.user.id,
        reason: body.reason?.trim() || null,
      };

      await ctx.db.insert(runEvents).values({
        id: newId(),
        teamId: node.teamId,
        runId: approval.runId,
        sessionId: approval.sessionId,
        seq,
        eventType: 'approval_resolved',
        payload: resolvedEvent as unknown as Record<string, unknown>,
      });

      await ctx.pubsub.publish(approval.sessionId, {
        kind: 'run_event',
        event: resolvedEvent,
      });

      if (updatedRun) {
        await ctx.pubsub.publish(approval.sessionId, {
          kind: 'run_status',
          run: serializeRun(updatedRun),
        });
      }

      await writeAuditLog(ctx.db, {
        teamId: node.teamId,
        actorUserId: auth.user.id,
        action: `approval.${body.decision}`,
        resourceType: 'run_approval',
        resourceId: approval.approvalId,
        metadata: {
          runId: approval.runId,
          nodeId: node.id,
          actionType: approval.actionType,
          reason: body.reason ?? null,
        },
      });

      return reply.send({ approval: serializeApproval(updatedApproval) });
    },
  );
}
