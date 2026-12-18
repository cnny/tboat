import type { FastifyInstance } from 'fastify';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ApproveMemberRequestSchema,
  CreateTeamInviteRequestSchema,
  CreateTeamRequestSchema,
  DisableMemberRequestSchema,
  InviteTeamMemberRequestSchema,
  MemberStatusSchema,
  RejectMemberRequestSchema,
  TeamSettingsSchema,
  UpdateTeamMemberRoleRequestSchema,
  UpdateTeamSettingsRequestSchema,
  buildServerEndpoint,
  normalizeServerBaseUrl,
} from '@tboat/protocol';
import {
  auditLogs,
  authSessions,
  departmentMembers,
  departments,
  teamInvites,
  teamMembers,
  teams,
  users,
} from '../db/schema.js';
import {
  AppError,
  assertTeamRole,
  getTeamSettings,
  requireUserAuth,
  resolveTeamContext,
  resolveTeamSettings,
  revokeTeamMemberAccessTx,
  writeAuditLog,
} from '../lib/auth.js';
import { generateToken, hashPassword, newId, sha256 } from '../lib/crypto.js';
import { assertQuotaForTeam } from '../lib/extensions.js';
import { getRequestLocale, tLocale, tServer } from '../lib/i18n.js';
import type { ServerContext } from '../lib/context.js';
import { createTeamWithDefaultSprint } from '../services/bootstrap.js';

const MemberListQuerySchema = z.object({
  status: z.union([MemberStatusSchema, z.literal('all')]).default('active'),
});

function serializeTeamMember(
  member: typeof teamMembers.$inferSelect,
  user: typeof users.$inferSelect,
) {
  return {
    id: member.id,
    teamId: member.teamId,
    userId: member.userId,
    role: member.role,
    status: member.status,
    email: user.email,
    displayName: user.displayName,
    joinNote: member.joinNote ?? null,
    invitedByUserId: member.invitedByUserId ?? null,
    reviewedByUserId: member.reviewedByUserId ?? null,
    reviewedAt: member.reviewedAt?.toISOString() ?? null,
    createdAt: member.createdAt.toISOString(),
  };
}

function serializeTeamInvite(inv: typeof teamInvites.$inferSelect) {
  return {
    id: inv.id,
    teamId: inv.teamId,
    codePreview: inv.codePreview,
    email: inv.email ?? null,
    role: inv.role,
    requireApproval: inv.requireApproval,
    maxUses: inv.maxUses,
    usedCount: inv.usedCount,
    expiresAt: inv.expiresAt.toISOString(),
    createdByUserId: inv.createdByUserId ?? null,
    revokedAt: inv.revokedAt?.toISOString() ?? null,
    createdAt: inv.createdAt.toISOString(),
  };
}

export async function registerTeamRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  app.get('/api/v1/teams', async (req, reply) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    return reply.send({ teams: auth.teams, activeTeamId: auth.activeTeamId });
  });

  app.post('/api/v1/teams', async (req, reply) => {
    const locale = getRequestLocale(req);
    const auth = await requireUserAuth(req, ctx.db, ctx.config);

    if (ctx.config.deploymentMode === 'single_company') {
      throw new AppError(
        403,
        'single_company_mode',
        tLocale(
          locale,
          'Creating additional teams is disabled in single-company OSS mode',
          '单企业开源模式下不允许创建额外团队',
        ),
      );
    }

    if (req.tenant?.teamId) {
      throw new AppError(
        403,
        'tenant_mismatch',
        tLocale(
          locale,
          'Creating additional teams inside a pinned tenant workspace is not allowed',
          '不能在当前租户工作空间内创建其他企业团队',
        ),
      );
    }

    const body = CreateTeamRequestSchema.parse(req.body);

    const { team, sprint } = await createTeamWithDefaultSprint(ctx.db, {
      ownerUserId: auth.user.id,
      teamName: body.name.trim(),
      slug: body.slug,
      seedWelcomeData: false,
      locale,
    });

    await ctx.db
      .update(authSessions)
      .set({ activeTeamId: team.id })
      .where(eq(authSessions.id, auth.authSessionId));

    await writeAuditLog(ctx.db, {
      teamId: team.id,
      actorUserId: auth.user.id,
      action: 'team.create',
      resourceType: 'team',
      resourceId: team.id,
      metadata: { name: team.name, defaultSprintId: sprint.id },
    });

    const teamSettings = resolveTeamSettings(team);
    return reply.code(201).send({
      team: {
        id: team.id,
        name: team.name,
        slug: team.slug,
        companyCode: team.companyCode ?? team.slug,
        status: team.status,
        settings: teamSettings,
        role: 'owner' as const,
        createdAt: team.createdAt.toISOString(),
        updatedAt: team.updatedAt.toISOString(),
      },
    });
  });

  app.get<{
    Params: { teamId: string };
    Querystring: { status?: string };
  }>('/api/v1/teams/:teamId/members', async (req, reply) => {
    const locale = getRequestLocale(req);
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, req.params.teamId, req);
    const query = MemberListQuerySchema.parse(req.query ?? {});

    if (query.status !== 'active') {
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can view non-active member applications',
          '仅管理员或所有者可查看待审批或停用成员列表',
        ),
      );
    }

    const whereCond =
      query.status === 'all'
        ? eq(teamMembers.teamId, team.id)
        : and(
            eq(teamMembers.teamId, team.id),
            eq(teamMembers.status, query.status),
          );

    const rows = await ctx.db
      .select({
        member: teamMembers,
        user: users,
      })
      .from(teamMembers)
      .innerJoin(users, eq(teamMembers.userId, users.id))
      .where(whereCond)
      .orderBy(desc(teamMembers.createdAt));

    return reply.send({
      members: rows.map((r) => serializeTeamMember(r.member, r.user)),
    });
  });

  app.post<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/members',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tServer(locale, 'teams.admin_only_invite'),
      );

      const body = InviteTeamMemberRequestSchema.parse(req.body);
      if (body.role === 'owner' && team.role !== 'owner') {
        throw new AppError(
          403,
          'forbidden',
          tServer(locale, 'teams.owner_only_grant_owner'),
        );
      }

      const normalizedEmail = body.email.trim().toLowerCase();
      const shouldPinUserTenant = Boolean(
        req.tenant?.teamId || ctx.config.deploymentMode === 'single_company',
      );
      const tempPassword = body.password || generateToken('pwd', 12);
      const generatedPassword = !body.password ? tempPassword : undefined;
      const prehashedPassword = await hashPassword(tempPassword);

      const { membership, targetUser, createdNewUser } = await ctx.db.transaction(
        async (tx) => {
          await assertQuotaForTeam(
            ctx,
            req,
            team.id,
            'member.activate',
            {
              email: normalizedEmail,
              via: 'admin_add',
            },
            tx,
          );

          let resolvedUser = (
            await tx
              .select()
              .from(users)
              .where(
                and(
                  eq(users.tenantTeamId, team.id),
                  eq(users.email, normalizedEmail),
                ),
              )
              .limit(1)
          )[0];

          // In unpinned multi_tenant mode (no custom TenantResolver), also check global users (tenantTeamId IS NULL)
          if (!resolvedUser && !req.tenant?.teamId) {
            resolvedUser = (
              await tx
                .select()
                .from(users)
                .where(
                  and(
                    isNull(users.tenantTeamId),
                    eq(users.email, normalizedEmail),
                  ),
                )
                .limit(1)
            )[0];
          }

          let wasCreated = false;
          if (!resolvedUser) {
            if (body.existingOnly) {
              throw new AppError(
                404,
                'account_not_found',
                tLocale(
                  locale,
                  'This email is not registered yet; please provide an initial password',
                  '该邮箱尚未注册，请设置新账号初始密码',
                ),
              );
            }
            const displayName =
              body.displayName?.trim() ||
              normalizedEmail.split('@')[0] ||
              tServer(locale, 'teams.default_member_name');
            const [inserted] = await tx
              .insert(users)
              .values({
                id: newId(),
                tenantTeamId: shouldPinUserTenant ? team.id : null,
                email: normalizedEmail,
                passwordHash: prehashedPassword,
                displayName,
                status: 'active',
              })
              .returning();
            resolvedUser = inserted;
            wasCreated = true;
          }

          const existingMembership = await tx
            .select()
            .from(teamMembers)
            .where(
              and(
                eq(teamMembers.teamId, team.id),
                eq(teamMembers.userId, resolvedUser.id),
              ),
            )
            .limit(1);

          if (existingMembership.length > 0) {
            throw new AppError(
              409,
              'member_exists',
              tServer(locale, 'teams.member_exists'),
            );
          }

          const [createdMembership] = await tx
            .insert(teamMembers)
            .values({
              id: newId(),
              teamId: team.id,
              userId: resolvedUser.id,
              role: body.role,
              status: 'active',
              invitedByUserId: auth.user.id,
              reviewedByUserId: auth.user.id,
              reviewedAt: new Date(),
            })
            .returning();

          await writeAuditLog(tx, {
            teamId: team.id,
            actorUserId: auth.user.id,
            action: 'team.member_added',
            resourceType: 'team_member',
            resourceId: resolvedUser.id,
            metadata: {
              email: resolvedUser.email,
              role: body.role,
              createdNewUser: wasCreated,
            },
          });

          return {
            membership: createdMembership,
            targetUser: resolvedUser,
            createdNewUser: wasCreated,
          };
        },
      );

      return reply.code(201).send({
        member: serializeTeamMember(membership, targetUser),
        createdNewUser,
        ...(createdNewUser && generatedPassword ? { generatedPassword } : {}),
      });
    },
  );

  // Approve a pending (or previously rejected) member application
  app.post<{ Params: { teamId: string; userId: string } }>(
    '/api/v1/teams/:teamId/members/:userId/approve',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can approve members',
          '仅管理员或所有者可以审批成员加入申请',
        ),
      );

      const body = ApproveMemberRequestSchema.parse(req.body ?? {});

      const [targetRow] = await ctx.db
        .select({ member: teamMembers, user: users })
        .from(teamMembers)
        .innerJoin(users, eq(teamMembers.userId, users.id))
        .where(
          and(
            eq(teamMembers.teamId, team.id),
            eq(teamMembers.userId, req.params.userId),
          ),
        )
        .limit(1);

      if (!targetRow) {
        throw new AppError(
          404,
          'member_not_found',
          tServer(locale, 'teams.member_not_found'),
        );
      }

      if (targetRow.member.status === 'disabled') {
        throw new AppError(
          400,
          'member_disabled',
          tLocale(
            locale,
            'Member is currently disabled. Use the enable action instead.',
            '该成员处于停用状态，请使用「重新启用」操作',
          ),
        );
      }

      const nextRole = body.role ?? targetRow.member.role;
      const now = new Date();

      const updated = await ctx.db.transaction(async (tx) => {
        if (targetRow.member.status !== 'active') {
          await assertQuotaForTeam(
            ctx,
            req,
            team.id,
            'member.activate',
            {
              userId: targetRow.user.id,
              via: 'approve',
            },
            tx,
          );
        }

        const [row] = await tx
          .update(teamMembers)
          .set({
            status: 'active',
            role: nextRole,
            reviewedByUserId: auth.user.id,
            reviewedAt: now,
          })
          .where(eq(teamMembers.id, targetRow.member.id))
          .returning();

        if (body.departmentIds && body.departmentIds.length > 0) {
          const uniqueDeptIds = Array.from(new Set(body.departmentIds));
          const validDepts = await tx
            .select({ id: departments.id })
            .from(departments)
            .where(
              and(
                eq(departments.teamId, team.id),
                inArray(departments.id, uniqueDeptIds),
              ),
            );
          for (const d of validDepts) {
            await tx
              .insert(departmentMembers)
              .values({
                id: newId(),
                departmentId: d.id,
                teamId: team.id,
                userId: targetRow.user.id,
              })
              .onConflictDoNothing();
          }
        }

        await writeAuditLog(tx, {
          teamId: team.id,
          actorUserId: auth.user.id,
          action: 'team.member_approved',
          resourceType: 'team_member',
          resourceId: targetRow.user.id,
          metadata: {
            previousStatus: targetRow.member.status,
            role: nextRole,
            departmentIds: body.departmentIds ?? [],
          },
        });

        return row;
      });

      return reply.send({
        member: serializeTeamMember(updated, targetRow.user),
      });
    },
  );

  // Reject a pending member application
  app.post<{ Params: { teamId: string; userId: string } }>(
    '/api/v1/teams/:teamId/members/:userId/reject',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can reject member applications',
          '仅管理员或所有者可以拒绝成员加入申请',
        ),
      );

      const body = RejectMemberRequestSchema.parse(req.body ?? {});

      const [targetRow] = await ctx.db
        .select({ member: teamMembers, user: users })
        .from(teamMembers)
        .innerJoin(users, eq(teamMembers.userId, users.id))
        .where(
          and(
            eq(teamMembers.teamId, team.id),
            eq(teamMembers.userId, req.params.userId),
          ),
        )
        .limit(1);

      if (!targetRow) {
        throw new AppError(
          404,
          'member_not_found',
          tServer(locale, 'teams.member_not_found'),
        );
      }

      if (
        targetRow.member.role === 'owner' ||
        targetRow.member.status === 'active'
      ) {
        throw new AppError(
          400,
          'cannot_reject_active_member',
          tLocale(
            locale,
            'Active members cannot be rejected. Disable or remove them instead.',
            '已激活成员无法拒绝，请改用停用或移除操作',
          ),
        );
      }

      const now = new Date();
      const [updated] = await ctx.db
        .update(teamMembers)
        .set({
          status: 'rejected',
          reviewedByUserId: auth.user.id,
          reviewedAt: now,
        })
        .where(eq(teamMembers.id, targetRow.member.id))
        .returning();

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        action: 'team.member_rejected',
        resourceType: 'team_member',
        resourceId: targetRow.user.id,
        metadata: {
          previousStatus: targetRow.member.status,
          reason: body.reason ?? null,
        },
      });

      return reply.send({
        member: serializeTeamMember(updated, targetRow.user),
      });
    },
  );

  // Disable an active member and atomically revoke sessions, nodes, and live WebSockets
  app.post<{ Params: { teamId: string; userId: string } }>(
    '/api/v1/teams/:teamId/members/:userId/disable',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can disable members',
          '仅管理员或所有者可以停用成员',
        ),
      );

      const body = DisableMemberRequestSchema.parse(req.body ?? {});

      const [targetRow] = await ctx.db
        .select({ member: teamMembers, user: users })
        .from(teamMembers)
        .innerJoin(users, eq(teamMembers.userId, users.id))
        .where(
          and(
            eq(teamMembers.teamId, team.id),
            eq(teamMembers.userId, req.params.userId),
          ),
        )
        .limit(1);

      if (!targetRow) {
        throw new AppError(
          404,
          'member_not_found',
          tServer(locale, 'teams.member_not_found'),
        );
      }

      if (targetRow.member.role === 'owner') {
        if (team.role !== 'owner') {
          throw new AppError(
            403,
            'forbidden',
            tServer(locale, 'teams.cannot_remove_owner'),
          );
        }
        const activeOwners = await ctx.db
          .select({ id: teamMembers.id })
          .from(teamMembers)
          .where(
            and(
              eq(teamMembers.teamId, team.id),
              eq(teamMembers.role, 'owner'),
              eq(teamMembers.status, 'active'),
            ),
          );
        if (
          targetRow.member.status === 'active' &&
          activeOwners.length <= 1
        ) {
          throw new AppError(
            400,
            'last_owner',
            tServer(locale, 'teams.last_owner'),
          );
        }
      }

      const now = new Date();
      const updated = await ctx.db.transaction(async (tx) => {
        const [row] = await tx
          .update(teamMembers)
          .set({
            status: 'disabled',
            reviewedByUserId: auth.user.id,
            reviewedAt: now,
          })
          .where(eq(teamMembers.id, targetRow.member.id))
          .returning();

        await revokeTeamMemberAccessTx(tx, {
          teamId: team.id,
          userId: targetRow.user.id,
          revokeAllUserSessions: ctx.config.deploymentMode === 'single_company',
          now,
        });

        await writeAuditLog(tx, {
          teamId: team.id,
          actorUserId: auth.user.id,
          action: 'team.member_disabled',
          resourceType: 'team_member',
          resourceId: targetRow.user.id,
          metadata: {
            previousStatus: targetRow.member.status,
            reason: body.reason ?? null,
          },
        });

        return row;
      });

      await ctx.pubsub.publishUserNotification(targetRow.user.id, {
        type: 'session_revoked',
        teamId: team.id,
        reason: body.reason ?? 'member_disabled',
      });

      return reply.send({
        member: serializeTeamMember(updated, targetRow.user),
      });
    },
  );

  // Re-enable a disabled member
  app.post<{ Params: { teamId: string; userId: string } }>(
    '/api/v1/teams/:teamId/members/:userId/enable',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can enable members',
          '仅管理员或所有者可以启用成员',
        ),
      );

      const [targetRow] = await ctx.db
        .select({ member: teamMembers, user: users })
        .from(teamMembers)
        .innerJoin(users, eq(teamMembers.userId, users.id))
        .where(
          and(
            eq(teamMembers.teamId, team.id),
            eq(teamMembers.userId, req.params.userId),
          ),
        )
        .limit(1);

      if (!targetRow) {
        throw new AppError(
          404,
          'member_not_found',
          tServer(locale, 'teams.member_not_found'),
        );
      }

      const now = new Date();
      const updated = await ctx.db.transaction(async (tx) => {
        if (targetRow.member.status !== 'active') {
          await assertQuotaForTeam(
            ctx,
            req,
            team.id,
            'member.activate',
            {
              userId: targetRow.user.id,
              via: 'enable',
            },
            tx,
          );
        }

        if (targetRow.user.status !== 'active') {
          await tx
            .update(users)
            .set({ status: 'active', updatedAt: now })
            .where(eq(users.id, targetRow.user.id));
        }

        const [row] = await tx
          .update(teamMembers)
          .set({
            status: 'active',
            reviewedByUserId: auth.user.id,
            reviewedAt: now,
          })
          .where(eq(teamMembers.id, targetRow.member.id))
          .returning();

        await writeAuditLog(tx, {
          teamId: team.id,
          actorUserId: auth.user.id,
          action: 'team.member_enabled',
          resourceType: 'team_member',
          resourceId: targetRow.user.id,
          metadata: { previousStatus: targetRow.member.status },
        });

        return row;
      });

      return reply.send({
        member: serializeTeamMember(updated, {
          ...targetRow.user,
          status: 'active',
        }),
      });
    },
  );

  app.patch<{ Params: { teamId: string; userId: string } }>(
    '/api/v1/teams/:teamId/members/:userId',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tServer(locale, 'teams.admin_only_update_role'),
      );

      const body = UpdateTeamMemberRoleRequestSchema.parse(req.body);
      if (body.role === 'owner' && team.role !== 'owner') {
        throw new AppError(
          403,
          'forbidden',
          tServer(locale, 'teams.owner_only_grant_owner'),
        );
      }

      const targetRows = await ctx.db
        .select({
          member: teamMembers,
          user: users,
        })
        .from(teamMembers)
        .innerJoin(users, eq(teamMembers.userId, users.id))
        .where(
          and(
            eq(teamMembers.teamId, team.id),
            eq(teamMembers.userId, req.params.userId),
          ),
        )
        .limit(1);

      if (targetRows.length === 0) {
        throw new AppError(
          404,
          'member_not_found',
          tServer(locale, 'teams.member_not_found'),
        );
      }

      const currentTarget = targetRows[0];
      if (currentTarget.member.role === 'owner' && body.role !== 'owner') {
        if (team.role !== 'owner') {
          throw new AppError(
            403,
            'forbidden',
            tServer(locale, 'teams.cannot_demote_owner'),
          );
        }
        const owners = await ctx.db
          .select({ id: teamMembers.id })
          .from(teamMembers)
          .where(
            and(
              eq(teamMembers.teamId, team.id),
              eq(teamMembers.role, 'owner'),
              eq(teamMembers.status, 'active'),
            ),
          );
        if (owners.length <= 1) {
          throw new AppError(
            400,
            'last_owner',
            tServer(locale, 'teams.last_owner'),
          );
        }
      }

      const [updated] = await ctx.db
        .update(teamMembers)
        .set({ role: body.role })
        .where(eq(teamMembers.id, currentTarget.member.id))
        .returning();

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        action: 'team.member_role_updated',
        resourceType: 'team_member',
        resourceId: currentTarget.user.id,
        metadata: {
          fromRole: currentTarget.member.role,
          toRole: body.role,
        },
      });

      return reply.send({
        member: serializeTeamMember(updated, currentTarget.user),
      });
    },
  );

  app.delete<{ Params: { teamId: string; userId: string } }>(
    '/api/v1/teams/:teamId/members/:userId',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tServer(locale, 'teams.admin_only_remove'),
      );

      const [target] = await ctx.db
        .select()
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.teamId, team.id),
            eq(teamMembers.userId, req.params.userId),
          ),
        )
        .limit(1);

      if (!target) {
        throw new AppError(
          404,
          'member_not_found',
          tServer(locale, 'teams.member_not_found'),
        );
      }

      if (target.role === 'owner') {
        if (team.role !== 'owner') {
          throw new AppError(
            403,
            'forbidden',
            tServer(locale, 'teams.cannot_remove_owner'),
          );
        }
        const owners = await ctx.db
          .select({ id: teamMembers.id })
          .from(teamMembers)
          .where(
            and(
              eq(teamMembers.teamId, team.id),
              eq(teamMembers.role, 'owner'),
              eq(teamMembers.status, 'active'),
            ),
          );
        if (target.status === 'active' && owners.length <= 1) {
          throw new AppError(
            400,
            'last_owner',
            tServer(locale, 'teams.last_owner'),
          );
        }
      }

      await ctx.db.transaction(async (tx) => {
        await revokeTeamMemberAccessTx(tx, {
          teamId: team.id,
          userId: target.userId,
          revokeAllUserSessions: ctx.config.deploymentMode === 'single_company',
        });
        await tx.delete(teamMembers).where(eq(teamMembers.id, target.id));
      });

      await ctx.pubsub.publishUserNotification(target.userId, {
        type: 'session_revoked',
        teamId: team.id,
        reason: 'member_removed',
      });

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        action: 'team.member_removed',
        resourceType: 'team_member',
        resourceId: target.userId,
      });

      return reply.send({ ok: true });
    },
  );

  // ============================================================
  // Team Invite Links / Invite Codes (Admin+)
  // ============================================================

  app.get<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/invites',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can manage invites',
          '仅管理员或所有者可以管理邀请码',
        ),
      );

      const rows = await ctx.db
        .select()
        .from(teamInvites)
        .where(eq(teamInvites.teamId, team.id))
        .orderBy(desc(teamInvites.createdAt))
        .limit(200);

      return reply.send({
        invites: rows.map(serializeTeamInvite),
      });
    },
  );

  app.post<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/invites',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can create invites',
          '仅管理员或所有者可以生成邀请码',
        ),
      );

      const body = CreateTeamInviteRequestSchema.parse(req.body ?? {});
      const inviteCode = generateToken('tbi', 18);
      const codePreview = `${inviteCode.slice(0, 8)}...${inviteCode.slice(-4)}`;
      const normalizedEmail = body.email ? body.email.trim().toLowerCase() : null;
      const expiresAt = new Date(
        Date.now() + body.expiresInHours * 60 * 60 * 1000,
      );

      const [created] = await ctx.db
        .insert(teamInvites)
        .values({
          id: newId(),
          teamId: team.id,
          tokenHash: sha256(inviteCode),
          codePreview,
          email: normalizedEmail,
          role: body.role,
          requireApproval: body.requireApproval,
          maxUses: normalizedEmail ? 1 : body.maxUses,
          usedCount: 0,
          expiresAt,
          createdByUserId: auth.user.id,
        })
        .returning();

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        action: 'team.invite_created',
        resourceType: 'team_invite',
        resourceId: created.id,
        metadata: {
          codePreview,
          email: normalizedEmail,
          role: body.role,
          maxUses: created.maxUses,
          requireApproval: body.requireApproval,
          expiresAt: expiresAt.toISOString(),
        },
      });

      const baseUrl = normalizeServerBaseUrl(ctx.resolvePublicBaseUrl(req)).baseUrl;
      const inviteUrl = `${buildServerEndpoint(baseUrl, '/admin/')}#/join?invite=${encodeURIComponent(inviteCode)}`;

      return reply.code(201).send({
        invite: serializeTeamInvite(created),
        inviteCode,
        inviteUrl,
      });
    },
  );

  app.delete<{ Params: { teamId: string; inviteId: string } }>(
    '/api/v1/teams/:teamId/invites/:inviteId',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can revoke invites',
          '仅管理员或所有者可以吊销邀请码',
        ),
      );

      const [updated] = await ctx.db
        .update(teamInvites)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(teamInvites.id, req.params.inviteId),
            eq(teamInvites.teamId, team.id),
          ),
        )
        .returning();

      if (!updated) {
        throw new AppError(
          404,
          'invite_not_found',
          tLocale(locale, 'Invite not found', '邀请码不存在'),
        );
      }

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        action: 'team.invite_revoked',
        resourceType: 'team_invite',
        resourceId: updated.id,
        metadata: { codePreview: updated.codePreview },
      });

      return reply.send({ ok: true });
    },
  );

  app.get<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/settings',
    async (req, reply) => {
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      const settings = await getTeamSettings(ctx.db, team.id);
      return reply.send({
        teamId: team.id,
        settings,
        strictStageOwnership: settings.strictStageOwnership,
      });
    },
  );

  app.patch<{ Params: { teamId: string } }>(
    '/api/v1/teams/:teamId/settings',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const team = resolveTeamContext(auth, req.params.teamId, req);
      assertTeamRole(
        team,
        'admin',
        tLocale(
          locale,
          'Only team admins or owners can update team settings',
          '仅团队管理员或所有者可以修改团队设置',
        ),
      );

      const body = UpdateTeamSettingsRequestSchema.parse(req.body ?? {});
      const normalizedDomains =
        body.allowedEmailDomains !== undefined
          ? Array.from(
              new Set(
                body.allowedEmailDomains
                  .map((d) =>
                    d.trim().toLowerCase().replace(/^[@.]+/, '').replace(/\.+$/, ''),
                  )
                  .filter((d) => d.includes('.')),
              ),
            )
          : undefined;
      const current = await getTeamSettings(ctx.db, team.id);
      const nextSettings = TeamSettingsSchema.parse({
        ...current,
        ...body,
        ...(normalizedDomains !== undefined
          ? { allowedEmailDomains: normalizedDomains }
          : {}),
      });

      await ctx.db
        .update(teams)
        .set({
          settings: nextSettings,
          strictStageOwnership: nextSettings.strictStageOwnership,
          updatedAt: new Date(),
        })
        .where(eq(teams.id, team.id));

      await writeAuditLog(ctx.db, {
        teamId: team.id,
        actorUserId: auth.user.id,
        action: 'team.settings_updated',
        resourceType: 'team',
        resourceId: team.id,
        metadata: nextSettings as unknown as Record<string, unknown>,
      });

      const switchedToDocsOnly =
        body.skillSyncMode === 'docs_only' &&
        current.skillSyncMode !== 'docs_only';
      await ctx.db.execute(
        sql`SELECT tboat_notify_knowledge(${team.id}, 'both', 'company', NULL, NULL, NULL, ${switchedToDocsOnly})`,
      );

      return reply.send({
        teamId: team.id,
        settings: nextSettings,
        strictStageOwnership: nextSettings.strictStageOwnership,
      });
    },
  );

  app.get<{
    Params: { teamId: string };
    Querystring: { limit?: string };
  }>('/api/v1/teams/:teamId/audit-logs', async (req, reply) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const team = resolveTeamContext(auth, req.params.teamId, req);
    assertTeamRole(team, 'admin');
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 200);

    const rows = await ctx.db
      .select({
        log: auditLogs,
        actorDisplayName: users.displayName,
      })
      .from(auditLogs)
      .leftJoin(users, eq(auditLogs.actorUserId, users.id))
      .where(eq(auditLogs.teamId, team.id))
      .orderBy(desc(auditLogs.createdAt))
      .limit(limit);

    return reply.send({
      logs: rows
        .filter(
          (r) =>
            (r.log.metadata as Record<string, unknown> | null)?.scope !==
            'private',
        )
        .map((r) => {
          const meta = {
            ...((r.log.metadata ?? {}) as Record<string, unknown>),
          };
          if (meta.scope === 'private') {
            delete meta.title;
            delete meta.slug;
          }
          return {
            id: r.log.id,
            teamId: r.log.teamId,
            actorUserId: r.log.actorUserId,
            actorDisplayName: r.actorDisplayName ?? null,
            actorNodeId: r.log.actorNodeId,
            action: r.log.action,
            resourceType: r.log.resourceType,
            resourceId: r.log.resourceId,
            metadata: meta,
            createdAt: r.log.createdAt.toISOString(),
          };
        }),
    });
  });
}
