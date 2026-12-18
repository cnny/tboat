import type { FastifyInstance } from 'fastify';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  LoginRequestSchema,
  RegisterRequestSchema,
  SetupFirstAdminRequestSchema,
  type MemberStatus,
  type TeamRole,
} from '@tboat/protocol';
import {
  authSessions,
  teamInvites,
  teamMembers,
  teams,
  users,
} from '../db/schema.js';
import {
  AppError,
  createUserAuthSession,
  extractUserToken,
  getPinnedTeamId,
  getUserTeams,
  requireUserAuth,
  resolveTeamSettings,
  serializeUser,
  writeAuditLog,
} from '../lib/auth.js';
import {
  hashPassword,
  newId,
  sha256,
  verifyPassword,
} from '../lib/crypto.js';
import { assertQuotaForTeam } from '../lib/extensions.js';
import { getRequestLocale, tLocale, tServer } from '../lib/i18n.js';
import type { ServerContext } from '../lib/context.js';
import { AUTH_RATE_LIMITS } from '../lib/rate-limit.js';
import {
  completeInitialSetup,
  getServerStateWithTeam,
} from '../services/server-setup.js';

const ActiveTeamRequestSchema = z.object({
  teamId: z.string().min(1),
});

// Constant scrypt hash used for dummy password verification when an email is unknown
// so login latency does not leak whether an email exists.
const DUMMY_PASSWORD_HASH =
  'scrypt$16384$8$1$000102030405060708090a0b0c0d0e0f$' + '00'.repeat(64);

function extractEmailDomain(normalizedEmail: string): string {
  const atIdx = normalizedEmail.lastIndexOf('@');
  return atIdx >= 0 ? normalizedEmail.slice(atIdx + 1).toLowerCase() : '';
}

function isEmailDomainAllowed(
  normalizedEmail: string,
  allowedDomains: string[],
): boolean {
  const domain = extractEmailDomain(normalizedEmail);
  if (!domain) return false;
  return allowedDomains.some(
    (allowed) => allowed.trim().toLowerCase().replace(/^@+/, '') === domain,
  );
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  app.post('/api/v1/auth/setup', async (req, reply) => {
    ctx.authRateLimiter.check(req, reply, AUTH_RATE_LIMITS.setup);
    const locale = getRequestLocale(req);
    const body = SetupFirstAdminRequestSchema.parse(req.body);

    const { user: createdUser, team } = await completeInitialSetup(
      ctx.db,
      ctx.config,
      body,
      locale,
    );
    ctx.setDefaultTeamId(team.id);

    const userTeams = await getUserTeams(ctx.db, createdUser.id, {
      pinnedTeamId: team.id,
    });

    const { token } = await createUserAuthSession(
      ctx.db,
      ctx.config,
      reply,
      createdUser.id,
      team.id,
      {
        tenantTeamId: team.id,
        cookieOptions: ctx.resolveCookieOptions(req),
      },
    );

    return reply.code(201).send({
      user: serializeUser(createdUser),
      teams: userTeams,
      activeTeamId: team.id,
      token,
    });
  });

  app.post('/api/v1/auth/register', async (req, reply) => {
    ctx.authRateLimiter.check(req, reply, AUTH_RATE_LIMITS.register);
    const locale = getRequestLocale(req);
    const body = RegisterRequestSchema.parse(req.body);
    const normalizedEmail = body.email.trim().toLowerCase();
    const displayName = body.displayName.trim();
    const joinNote = body.joinNote?.trim() || null;
    const rawInviteCode = body.inviteCode?.trim() || null;

    // Resolve target tenant: single_company default team OR multi_tenant resolved tenant
    let targetTeam: typeof teams.$inferSelect | null = null;
    if (ctx.config.deploymentMode === 'single_company') {
      const state = await getServerStateWithTeam(ctx.db);
      if (!state.initialized || !state.team) {
        throw new AppError(
          409,
          'server_not_initialized',
          tLocale(
            locale,
            'This server has not completed initial administrator setup yet',
            '当前企业服务尚未完成首次管理员初始化',
          ),
        );
      }
      targetTeam = state.team;
    } else if (req.tenant?.teamId) {
      const [row] = await ctx.db
        .select()
        .from(teams)
        .where(eq(teams.id, req.tenant.teamId))
        .limit(1);
      if (!row) {
        throw new AppError(
          404,
          'tenant_not_found',
          tLocale(locale, 'Company workspace not found', '企业工作空间不存在'),
        );
      }
      targetTeam = row;
    }

    // Unified tenant-scoped registration (shared identically by OSS single_company & Cloud multi_tenant!)
    if (targetTeam) {
      if (targetTeam.status !== 'active') {
        throw new AppError(
          403,
          'tenant_suspended',
          tLocale(
            locale,
            'This company workspace is currently suspended',
            '当前企业工作空间已暂停服务',
          ),
        );
      }

      const settings = resolveTeamSettings(targetTeam);
      const now = new Date();

      let matchedInvite: typeof teamInvites.$inferSelect | null = null;
      if (rawInviteCode) {
        const [inv] = await ctx.db
          .select()
          .from(teamInvites)
          .where(
            and(
              eq(teamInvites.tokenHash, sha256(rawInviteCode)),
              eq(teamInvites.teamId, targetTeam.id),
            ),
          )
          .limit(1);

        if (!inv || inv.revokedAt !== null || inv.usedCount >= inv.maxUses) {
          throw new AppError(
            403,
            'invalid_invite_code',
            tLocale(
              locale,
              'Invite code is invalid, revoked, or has reached its usage limit',
              '邀请码无效、已吊销或已达到使用次数上限',
            ),
          );
        }
        if (inv.expiresAt.getTime() < now.getTime()) {
          throw new AppError(
            410,
            'invite_expired',
            tLocale(locale, 'This invite code has expired', '该邀请码已过期'),
          );
        }
        if (inv.email && inv.email.trim().toLowerCase() !== normalizedEmail) {
          throw new AppError(
            403,
            'invalid_invite_code',
            tLocale(
              locale,
              'This invite code is bound to a different email address',
              '该邀请码已绑定其他邮箱，无法使用',
            ),
          );
        }
        matchedInvite = inv;
      }

      if (!matchedInvite) {
        if (settings.registrationPolicy === 'disabled') {
          throw new AppError(
            403,
            'registration_disabled',
            tLocale(
              locale,
              'Self-registration is disabled for this company. Please contact an administrator.',
              '当前企业已关闭自助注册，请联系管理员邀请加入',
            ),
          );
        }
        if (settings.registrationPolicy === 'invite_only') {
          throw new AppError(
            403,
            'invite_required',
            tLocale(
              locale,
              'An invite code is required to join this company',
              '加入当前企业需要提供有效的邀请码',
            ),
          );
        }
        if (
          settings.enforceEmailDomainForRegistration &&
          settings.allowedEmailDomains.length > 0 &&
          !isEmailDomainAllowed(normalizedEmail, settings.allowedEmailDomains)
        ) {
          throw new AppError(
            403,
            'email_domain_not_allowed',
            tLocale(
              locale,
              'Only approved corporate email domains may register for this company',
              '仅允许使用企业白名单邮箱域名注册',
            ),
            { allowedEmailDomains: settings.allowedEmailDomains },
          );
        }
      }

      const memberRole: TeamRole = matchedInvite ? matchedInvite.role : 'member';
      const memberStatus: MemberStatus = matchedInvite
        ? matchedInvite.requireApproval
          ? 'pending'
          : 'active'
        : settings.registrationPolicy === 'open'
          ? 'active'
          : 'pending';

      const passwordHash = await hashPassword(body.password);
      const userId = newId();
      const tenantTeamId = targetTeam.id;

      const createdUser = await ctx.db.transaction(async (tx) => {
        if (memberStatus === 'active') {
          await assertQuotaForTeam(
            ctx,
            req,
            tenantTeamId,
            'member.activate',
            {
              email: normalizedEmail,
              via: matchedInvite ? 'invite' : 'register',
            },
            tx,
          );
        }

        const existing = await tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.tenantTeamId, tenantTeamId),
              eq(users.email, normalizedEmail),
            ),
          )
          .limit(1);

        if (existing.length > 0) {
          throw new AppError(
            409,
            'email_exists',
            tServer(locale, 'auth.email_exists'),
          );
        }

        if (matchedInvite) {
          const consumed = await tx
            .update(teamInvites)
            .set({ usedCount: sql`${teamInvites.usedCount} + 1` })
            .where(
              and(
                eq(teamInvites.id, matchedInvite.id),
                isNull(teamInvites.revokedAt),
                gt(teamInvites.expiresAt, new Date()),
                lt(teamInvites.usedCount, teamInvites.maxUses),
              ),
            )
            .returning({ id: teamInvites.id });

          if (consumed.length === 0) {
            throw new AppError(
              403,
              'invalid_invite_code',
              tLocale(
                locale,
                'Invite code is no longer valid or has reached its usage limit',
                '邀请码已失效或达到使用次数上限',
              ),
            );
          }
        }

        const [insertedUser] = await tx
          .insert(users)
          .values({
            id: userId,
            tenantTeamId,
            email: normalizedEmail,
            passwordHash,
            displayName,
            status: 'active',
          })
          .returning();

        await tx.insert(teamMembers).values({
          id: newId(),
          teamId: tenantTeamId,
          userId,
          role: memberRole,
          status: memberStatus,
          joinNote,
          invitedByUserId: matchedInvite?.createdByUserId ?? null,
        });

        await writeAuditLog(tx, {
          teamId: tenantTeamId,
          actorUserId: userId,
          action:
            memberStatus === 'active'
              ? 'team.member_registered'
              : 'team.member_join_requested',
          resourceType: 'team_member',
          resourceId: userId,
          metadata: {
            email: normalizedEmail,
            displayName,
            role: memberRole,
            status: memberStatus,
            viaInvite: Boolean(matchedInvite),
            inviteId: matchedInvite?.id ?? null,
          },
        });

        return insertedUser;
      });

      if (memberStatus === 'pending') {
        return reply.code(202).send({
          status: 'pending_approval' as const,
          companyName: targetTeam.name,
          message: tLocale(
            locale,
            'Your registration request has been submitted and is awaiting administrator approval.',
            '您的加入申请已提交，正在等待企业管理员审核。',
          ),
          user: {
            id: createdUser.id,
            email: createdUser.email,
            displayName: createdUser.displayName,
          },
          teams: [],
          activeTeamId: null,
          token: null,
        });
      }

      const userTeams = await getUserTeams(ctx.db, userId, {
        pinnedTeamId: tenantTeamId,
      });
      const { token } = await createUserAuthSession(
        ctx.db,
        ctx.config,
        reply,
        userId,
        tenantTeamId,
        {
          tenantTeamId,
          cookieOptions: ctx.resolveCookieOptions(req),
        },
      );

      return reply.code(201).send({
        status: 'active' as const,
        user: serializeUser(createdUser),
        teams: userTeams,
        activeTeamId: tenantTeamId,
        token,
      });
    }

    // Unpinned multi_tenant mode (no custom TenantResolver):
    // Ignore deprecated teamName; users are global (tenantTeamId = null) unless joining via invite.
    const now = new Date();
    let matchedInvite: typeof teamInvites.$inferSelect | null = null;
    if (rawInviteCode) {
      const [inv] = await ctx.db
        .select()
        .from(teamInvites)
        .where(eq(teamInvites.tokenHash, sha256(rawInviteCode)))
        .limit(1);

      if (!inv || inv.revokedAt !== null || inv.usedCount >= inv.maxUses) {
        throw new AppError(
          403,
          'invalid_invite_code',
          tLocale(
            locale,
            'Invite code is invalid, revoked, or has reached its usage limit',
            '邀请码无效、已吊销或已达到使用次数上限',
          ),
        );
      }
      if (inv.expiresAt.getTime() < now.getTime()) {
        throw new AppError(
          410,
          'invite_expired',
          tLocale(locale, 'This invite code has expired', '该邀请码已过期'),
        );
      }
      if (inv.email && inv.email.trim().toLowerCase() !== normalizedEmail) {
        throw new AppError(
          403,
          'invalid_invite_code',
          tLocale(
            locale,
            'This invite code is bound to a different email address',
            '该邀请码已绑定其他邮箱，无法使用',
          ),
        );
      }
      matchedInvite = inv;
    }

    const passwordHash = await hashPassword(body.password);
    const userId = newId();
    const memberStatus: MemberStatus = matchedInvite
      ? matchedInvite.requireApproval
        ? 'pending'
        : 'active'
      : 'active';

    const createdUser = await ctx.db.transaction(async (tx) => {
      if (matchedInvite && memberStatus === 'active') {
        await assertQuotaForTeam(
          ctx,
          req,
          matchedInvite.teamId,
          'member.activate',
          {
            email: normalizedEmail,
            via: 'invite',
          },
          tx,
        );
      }

      const existing = await tx
        .select({ id: users.id })
        .from(users)
        .where(
          matchedInvite
            ? and(
                eq(users.tenantTeamId, matchedInvite.teamId),
                eq(users.email, normalizedEmail),
              )
            : and(isNull(users.tenantTeamId), eq(users.email, normalizedEmail)),
        )
        .limit(1);

      if (existing.length > 0) {
        throw new AppError(
          409,
          'email_exists',
          tServer(locale, 'auth.email_exists'),
        );
      }

      if (matchedInvite) {
        const consumed = await tx
          .update(teamInvites)
          .set({ usedCount: sql`${teamInvites.usedCount} + 1` })
          .where(
            and(
              eq(teamInvites.id, matchedInvite.id),
              isNull(teamInvites.revokedAt),
              gt(teamInvites.expiresAt, new Date()),
              lt(teamInvites.usedCount, teamInvites.maxUses),
            ),
          )
          .returning({ id: teamInvites.id });

        if (consumed.length === 0) {
          throw new AppError(
            403,
            'invalid_invite_code',
            tLocale(
              locale,
              'Invite code is no longer valid or has reached its usage limit',
              '邀请码已失效或达到使用次数上限',
            ),
          );
        }
      }

      const [inserted] = await tx
        .insert(users)
        .values({
          id: userId,
          tenantTeamId: matchedInvite?.teamId ?? null,
          email: normalizedEmail,
          passwordHash,
          displayName,
          status: 'active',
        })
        .returning();

      if (matchedInvite) {
        await tx.insert(teamMembers).values({
          id: newId(),
          teamId: matchedInvite.teamId,
          userId,
          role: matchedInvite.role,
          status: memberStatus,
          joinNote,
          invitedByUserId: matchedInvite.createdByUserId ?? null,
        });
      }

      return inserted;
    });

    if (matchedInvite && memberStatus === 'pending') {
      const [invTeam] = await ctx.db
        .select({ name: teams.name })
        .from(teams)
        .where(eq(teams.id, matchedInvite.teamId))
        .limit(1);
      return reply.code(202).send({
        status: 'pending_approval' as const,
        companyName: invTeam?.name ?? null,
        message: tLocale(
          locale,
          'Your registration request has been submitted and is awaiting administrator approval.',
          '您的加入申请已提交，正在等待企业管理员审核。',
        ),
        user: {
          id: createdUser.id,
          email: createdUser.email,
          displayName: createdUser.displayName,
        },
        teams: [],
        activeTeamId: null,
        token: null,
      });
    }

    const userTeams = await getUserTeams(ctx.db, userId);
    const activeTeamId = userTeams[0]?.id ?? null;

    const { token } = await createUserAuthSession(
      ctx.db,
      ctx.config,
      reply,
      userId,
      activeTeamId,
      {
        tenantTeamId: matchedInvite?.teamId ?? activeTeamId,
        cookieOptions: ctx.resolveCookieOptions(req),
      },
    );

    return reply.code(201).send({
      status: 'active' as const,
      user: serializeUser(createdUser),
      teams: userTeams,
      activeTeamId,
      token,
    });
  });

  app.post('/api/v1/auth/login', async (req, reply) => {
    ctx.authRateLimiter.check(req, reply, AUTH_RATE_LIMITS.login);
    const locale = getRequestLocale(req);
    const body = LoginRequestSchema.parse(req.body);
    const normalizedEmail = body.email.trim().toLowerCase();

    let targetTeam: typeof teams.$inferSelect | null = null;
    if (ctx.config.deploymentMode === 'single_company') {
      const state = await getServerStateWithTeam(ctx.db);
      if (!state.initialized || !state.team) {
        throw new AppError(
          409,
          'server_not_initialized',
          tLocale(
            locale,
            'This server has not completed initial administrator setup yet',
            '当前企业服务尚未完成首次管理员初始化',
          ),
        );
      }
      targetTeam = state.team;
    } else if (req.tenant?.teamId) {
      const [row] = await ctx.db
        .select()
        .from(teams)
        .where(eq(teams.id, req.tenant.teamId))
        .limit(1);
      if (!row) {
        throw new AppError(
          404,
          'tenant_not_found',
          tLocale(locale, 'Company workspace not found', '企业工作空间不存在'),
        );
      }
      targetTeam = row;
    }

    if (targetTeam && targetTeam.status !== 'active') {
      throw new AppError(
        403,
        'tenant_suspended',
        tLocale(
          locale,
          'This company workspace is currently suspended',
          '当前企业工作空间已暂停服务',
        ),
      );
    }

    // Tenant-scoped email lookup when targetTeam is known; safe fallback to legacy tenantTeamId=null rows
    // only if they hold a membership in targetTeam.
    let userRow: typeof users.$inferSelect | undefined;
    if (targetTeam) {
      userRow = (
        await ctx.db
          .select()
          .from(users)
          .where(
            and(
              eq(users.tenantTeamId, targetTeam.id),
              eq(users.email, normalizedEmail),
            ),
          )
          .limit(1)
      )[0];

      if (!userRow) {
        const legacyRows = await ctx.db
          .select({ user: users })
          .from(users)
          .innerJoin(
            teamMembers,
            and(
              eq(teamMembers.userId, users.id),
              eq(teamMembers.teamId, targetTeam.id),
            ),
          )
          .where(
            and(isNull(users.tenantTeamId), eq(users.email, normalizedEmail)),
          )
          .limit(1);
        userRow = legacyRows[0]?.user;
      }
    } else {
      // Unpinned multi_tenant login strictly scopes to global (tenantTeamId IS NULL) accounts
      // and never selects an arbitrary tenant-owned account across companies.
      userRow = (
        await ctx.db
          .select()
          .from(users)
          .where(
            and(isNull(users.tenantTeamId), eq(users.email, normalizedEmail)),
          )
          .limit(1)
      )[0];
    }

    if (!userRow) {
      // Equalize scrypt work factor when email is not found to eliminate timing oracle
      await verifyPassword(body.password, DUMMY_PASSWORD_HASH).catch(() => false);
      throw new AppError(
        401,
        'invalid_credentials',
        tServer(locale, 'auth.invalid_credentials'),
      );
    }

    // Always verify password BEFORE revealing membership/account status (prevents unauthenticated enumeration)
    const ok = await verifyPassword(body.password, userRow.passwordHash);
    if (!ok) {
      throw new AppError(
        401,
        'invalid_credentials',
        tServer(locale, 'auth.invalid_credentials'),
      );
    }

    if (userRow.status !== 'active') {
      throw new AppError(
        403,
        'account_disabled',
        tLocale(
          locale,
          'Your account has been disabled by an administrator',
          '您的账号已被管理员停用',
        ),
      );
    }

    const pinnedTeamId = targetTeam?.id ?? null;
    if (targetTeam) {
      const [membership] = await ctx.db
        .select({ status: teamMembers.status })
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.teamId, targetTeam.id),
            eq(teamMembers.userId, userRow.id),
          ),
        )
        .limit(1);

      if (!membership || membership.status === 'disabled') {
        throw new AppError(
          403,
          'account_disabled',
          tLocale(
            locale,
            'Your account is disabled or no longer a member of this company',
            '您的账号已被停用或不再属于当前企业',
          ),
        );
      }
      if (membership.status === 'pending') {
        throw new AppError(
          403,
          'membership_pending',
          tLocale(
            locale,
            'Your membership request is pending administrator approval',
            '您的加入申请正在等待管理员审核',
          ),
          {
            status: 'pending',
            companyName: targetTeam.name,
            email: userRow.email,
            displayName: userRow.displayName,
          },
        );
      }
      if (membership.status === 'rejected') {
        throw new AppError(
          403,
          'membership_rejected',
          tLocale(
            locale,
            'Your membership request was rejected by an administrator',
            '您的加入申请已被管理员拒绝',
          ),
          {
            status: 'rejected',
            companyName: targetTeam.name,
          },
        );
      }
    }

    const userTeams = await getUserTeams(ctx.db, userRow.id, { pinnedTeamId });

    if (!targetTeam && userTeams.length === 0) {
      const anyMemberships = await ctx.db
        .select({ status: teamMembers.status, teamName: teams.name })
        .from(teamMembers)
        .innerJoin(teams, eq(teamMembers.teamId, teams.id))
        .where(eq(teamMembers.userId, userRow.id));

      if (anyMemberships.length > 0) {
        const pending = anyMemberships.find((m) => m.status === 'pending');
        if (pending) {
          throw new AppError(
            403,
            'membership_pending',
            tLocale(
              locale,
              'Your membership request is pending administrator approval',
              '您的加入申请正在等待管理员审核',
            ),
            {
              status: 'pending',
              companyName: pending.teamName,
              email: userRow.email,
              displayName: userRow.displayName,
            },
          );
        }
        const rejected = anyMemberships.find((m) => m.status === 'rejected');
        if (rejected) {
          throw new AppError(
            403,
            'membership_rejected',
            tLocale(
              locale,
              'Your membership request was rejected by an administrator',
              '您的加入申请已被管理员拒绝',
            ),
          );
        }
        throw new AppError(
          403,
          'account_disabled',
          tLocale(
            locale,
            'Your membership has been disabled by an administrator',
            '您的成员权限已被管理员停用',
          ),
        );
      }
    }

    const activeTeamId = pinnedTeamId ?? userTeams[0]?.id ?? null;

    const { token } = await createUserAuthSession(
      ctx.db,
      ctx.config,
      reply,
      userRow.id,
      activeTeamId,
      {
        tenantTeamId: pinnedTeamId ?? activeTeamId,
        cookieOptions: ctx.resolveCookieOptions(req),
      },
    );

    return reply.send({
      user: serializeUser(userRow),
      teams: userTeams,
      activeTeamId,
      token,
    });
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    const cookieOpts = ctx.resolveCookieOptions(req);
    const token = extractUserToken(req, cookieOpts.name);
    if (token) {
      await ctx.db
        .delete(authSessions)
        .where(eq(authSessions.tokenHash, sha256(token)));
    }
    reply.clearCookie(cookieOpts.name, {
      path: cookieOpts.path,
      httpOnly: true,
      sameSite: cookieOpts.sameSite,
      secure: cookieOpts.secure,
    });
    return reply.send({ ok: true });
  });

  app.get('/api/v1/auth/me', async (req, reply) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    return reply.send({
      user: auth.user,
      teams: auth.teams,
      activeTeamId: auth.activeTeamId,
    });
  });

  app.post('/api/v1/auth/active-team', async (req, reply) => {
    const locale = getRequestLocale(req);
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const body = ActiveTeamRequestSchema.parse(req.body);
    const pinnedTeamId = getPinnedTeamId(req);

    if (pinnedTeamId && body.teamId !== pinnedTeamId) {
      throw new AppError(
        403,
        'tenant_mismatch',
        tLocale(
          locale,
          'Cannot switch outside the active company tenant context',
          '不能切换至当前企业上下文之外的团队',
        ),
      );
    }

    const hasAccess = auth.teams.some((t) => t.id === body.teamId);
    if (!hasAccess) {
      throw new AppError(
        403,
        'forbidden',
        tServer(locale, 'auth.not_team_member'),
      );
    }

    await ctx.db
      .update(authSessions)
      .set({ activeTeamId: body.teamId })
      .where(eq(authSessions.id, auth.authSessionId));

    return reply.send({
      user: auth.user,
      teams: auth.teams,
      activeTeamId: body.teamId,
    });
  });
}
