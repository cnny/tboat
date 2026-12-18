import type { FastifyInstance } from 'fastify';
import { and, eq, isNull } from 'drizzle-orm';
import {
  MarkAllNotificationsReadRequestSchema,
  NotificationListQuerySchema,
  ResolveNotificationActionRequestSchema,
  WsNotificationClientMessageSchema,
  WsNotificationEventSchema,
  type WsNotificationEvent,
} from '@tboat/protocol';
import {
  messages,
  requirementNotifications,
  sessions,
  teamMembers,
} from '../db/schema.js';
import {
  AppError,
  assertTeamRole,
  authenticateUserToken,
  extractUserToken,
  requireUserAuth,
  resolveTeamContext,
} from '../lib/auth.js';
import { getRequestLocale, tLocale } from '../lib/i18n.js';
import type { ServerContext } from '../lib/context.js';
import {
  getUnreadNotificationCount,
  hydrateNotificationRows,
  listUserNotifications,
} from '../services/notifications.js';
import { resolveChangeNotification } from '../services/requirement-workflow.js';
import { loadActiveSessionMemberIds } from '../services/requirement-group.js';

export async function registerNotificationRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
): Promise<void> {
  const changes = await ctx.sql.listen('tboat_knowledge', (payload) => {
    try {
      const [teamId, userId, resource, urgentRaw, action] = JSON.parse(payload);
      const urgent = urgentRaw === '1' || urgentRaw === true || urgentRaw === 1 ? true : undefined;
      const event = WsNotificationEventSchema.safeParse({
        type: 'knowledge_changed',
        teamId,
        resource,
        ...(urgent ? { urgent: true } : {}),
        ...(typeof action === 'string' && action.length > 0 ? { action } : {}),
      });
      if (typeof userId === 'string' && event.success && event.data.type === 'knowledge_changed') {
        ctx.pubsub.deliverKnowledgeChange(userId, event.data);
      }
    } catch {
      // Ignore invalid database notifications.
    }
  });
  app.addHook('preClose', async () => { await changes.unlisten(); });

  // Each turn is owned by its invoking socket. Replay only live turns on reconnect.
  const activeReplies = new Map<string, {
    owner: symbol;
    teamId: string;
    sessionId: string;
    recipients: string[];
  }>();

  // 1. Real-time WebSocket notification & requirement update stream
  app.get<{ Querystring: { token?: string; teamId?: string } }>(
    '/api/v1/ws/notifications',
    { websocket: true },
    async (socket, req) => {
      let closed = false;
      let ready = false;
      let activeTeamId: string | null = null;
      let userUnsub: (() => Promise<void>) | null = null;
      let teamUnsub: (() => Promise<void>) | null = null;
      let heartbeat: NodeJS.Timeout | null = null;
      const pendingMessages: string[] = [];
      const owner = Symbol();
      const sending = new Set<string>();
      const finishReply = (replyToMessageId: string) => {
        sending.delete(replyToMessageId);
        const turn = activeReplies.get(replyToMessageId);
        if (turn?.owner !== owner) return;
        activeReplies.delete(replyToMessageId);
        for (const id of turn.recipients) {
          void ctx.pubsub.publishUserNotification(id, {
            type: 'requirement_bot_activity', teamId: turn.teamId, replyToMessageId, running: false,
          });
        }
      };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        for (const id of sending) finishReply(id);
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        if (userUnsub) {
          const fn = userUnsub;
          userUnsub = null;
          void fn();
        }
        if (teamUnsub) {
          const fn = teamUnsub;
          teamUnsub = null;
          void fn();
        }
      };

      const sendJson = (event: WsNotificationEvent) => {
        if (closed || socket.readyState !== socket.OPEN) return;
        try {
          socket.send(JSON.stringify(event));
        } catch {
          // Ignore send error on closing socket
        }
      };

      let handleClientMessage: ((text: string) => void) | null = null;

      // Attach socket listeners SYNCHRONOUSLY before any `await` so early frames sent
      // immediately upon client `open` (e.g. ping / subscribe) are never dropped.
      socket.on('message', (rawData) => {
        const text =
          typeof rawData === 'string'
            ? rawData
            : Buffer.isBuffer(rawData)
              ? rawData.toString('utf8')
              : Array.isArray(rawData)
                ? Buffer.concat(rawData).toString('utf8')
                : Buffer.from(rawData).toString('utf8');
        if (ready && handleClientMessage) {
          handleClientMessage(text);
        } else if (pendingMessages.length < 32) {
          pendingMessages.push(text);
        }
      });
      socket.on('close', cleanup);
      socket.on('error', cleanup);

      const locale = getRequestLocale(req);
      const resolvedTenant =
        req.tenant !== undefined
          ? req.tenant
          : await ctx.extensions.tenantResolver.resolve(req, ctx);
      req.tenant = resolvedTenant;

      if (resolvedTenant === null && ctx.hasCustomTenantResolver) {
        socket.close(4404, 'Tenant not found');
        return;
      }
      if (resolvedTenant && resolvedTenant.status === 'suspended') {
        socket.close(4403, 'Tenant suspended');
        return;
      }
      if (resolvedTenant && resolvedTenant.status === 'active') {
        try {
          if (ctx.extensions.quotaGuard.assertTenantActive) {
            await ctx.extensions.quotaGuard.assertTenantActive(ctx, resolvedTenant);
          } else {
            await ctx.extensions.quotaGuard.assertAllowed(
              ctx,
              resolvedTenant,
              'team.access',
            );
          }
        } catch {
          socket.close(4403, 'Tenant unavailable');
          return;
        }
      }

      const cookieOpts = ctx.resolveCookieOptions(req);
      req.cookieNameOverride = cookieOpts.name;

      const queryToken =
        typeof req.query?.token === 'string' && req.query.token.trim().length > 0
          ? req.query.token.trim()
          : null;
      // Strict per-tenant cookie binding: never fall back to the global cookieName
      // when CookieScopeResolver requires a host/tenant-scoped cookie.
      const cookieToken = req.cookies?.[cookieOpts.name] ?? null;
      const usingCookieAuth = !queryToken && Boolean(cookieToken);

      if (usingCookieAuth && req.headers.origin) {
        const origin = req.headers.origin;
        if (
          !ctx.extensions.originPolicy.isAllowedOrigin(
            origin,
            req,
            resolvedTenant ?? null,
            ctx.config,
          )
        ) {
          socket.close(4403, 'Invalid origin');
          return;
        }
      }

      const token = queryToken ?? extractUserToken(req, cookieOpts.name);

      if (!token) {
        socket.close(4401, 'Unauthorized');
        return;
      }

      const pinnedTeamId =
        resolvedTenant?.teamId ??
        (ctx.config.deploymentMode === 'single_company'
          ? (req.defaultTeamId ?? (await ctx.getDefaultTeamId()))
          : null);
      const pinnedRlsTeamId =
        resolvedTenant?.teamId &&
        resolvedTenant.status === 'active' &&
        ctx.extensions.tenantDbRunner.enforcesTenantScope
          ? resolvedTenant.teamId
          : null;
      const runScoped = <T>(fn: () => Promise<T>): Promise<T> =>
        pinnedRlsTeamId
          ? ctx.extensions.tenantDbRunner.runInTenantTx(pinnedRlsTeamId, fn)
          : fn();

      let auth;
      try {
        auth = await runScoped(() =>
          authenticateUserToken(token, ctx.db, locale, {
            pinnedTeamId,
          }),
        );
      } catch {
        socket.close(4401, 'Invalid or expired token');
        return;
      }

      if (closed) return;

      const requestedTeamId =
        typeof req.query?.teamId === 'string' && req.query.teamId.trim().length > 0
          ? req.query.teamId.trim()
          : null;
      if (pinnedTeamId && requestedTeamId && requestedTeamId !== pinnedTeamId) {
        socket.close(4403, 'Forbidden teamId');
        return;
      }
      const initialTeamId =
        pinnedTeamId ?? requestedTeamId ?? auth.activeTeamId ?? auth.teams[0]?.id ?? null;

      if (initialTeamId && !auth.teams.some((t) => t.id === initialTeamId)) {
        socket.close(4403, 'Forbidden teamId');
        return;
      }

      activeTeamId = initialTeamId;

      userUnsub = await ctx.pubsub.subscribeUserNotifications(
        auth.user.id,
        (event) => {
          if (event.type === 'session_revoked') {
            if (!activeTeamId || event.teamId === activeTeamId) {
              // Emit the JSON session_revoked frame BEFORE closing with 4403
              // so desktop/web clients can immediately display the reason & clear session state.
              sendJson(event);
              try {
                socket.close(4403, event.reason ?? 'Session revoked');
              } catch {
                // Ignore close errors
              }
              cleanup();
            }
            return;
          }
          if ((event.type === 'knowledge_changed' || event.type === 'requirement_bot_activity') &&
            event.teamId !== activeTeamId) return;
          if (activeTeamId) {
            if (
              event.type === 'notification_created' &&
              event.notification.teamId !== activeTeamId
            ) {
              return;
            }
            if (
              (event.type === 'requirement_group_message' ||
                event.type === 'requirement_group_members_updated' ||
                event.type === 'notifications_read') &&
              event.teamId !== activeTeamId
            ) {
              return;
            }
          }
          sendJson(event);
        },
      );

      if (closed) {
        cleanup();
        return;
      }

      const startReply = async (replyToMessageId: string) => {
        const teamId = activeTeamId;
        if (!teamId || closed || sending.has(replyToMessageId)) return;
        const result = await runScoped(async () => {
          const [trigger] = await ctx.db
            .select({ sessionId: messages.sessionId })
            .from(messages)
            .innerJoin(sessions, eq(sessions.id, messages.sessionId))
            .where(
              and(
                eq(messages.id, replyToMessageId),
                eq(messages.authorType, 'human'),
                eq(messages.authorUserId, auth.user.id),
                eq(sessions.teamId, teamId),
                eq(sessions.sessionKind, 'requirement_group'),
              ),
            )
            .limit(1);
          if (!trigger) return null;
          const members = await loadActiveSessionMemberIds(
            ctx.db,
            trigger.sessionId,
          );
          return { sessionId: trigger.sessionId, members };
        });
        if (!result) return;
        const { sessionId: triggerSessionId, members } = result;
        if (closed || activeTeamId !== teamId || !members.includes(auth.user.id))
          return;
        const recipients = members.filter((id) => id !== auth.user.id);
        activeReplies.set(replyToMessageId, {
          owner,
          teamId,
          sessionId: triggerSessionId,
          recipients,
        });
        sending.add(replyToMessageId);
        for (const id of recipients) {
          void ctx.pubsub.publishUserNotification(id, {
            type: 'requirement_bot_activity',
            teamId,
            replyToMessageId,
            running: true,
          });
        }
      };

      const subscribeTeam = async (teamId: string | null) => {
        if (activeTeamId !== teamId) {
          for (const id of sending) finishReply(id);
        }
        if (teamUnsub) {
          const prev = teamUnsub;
          teamUnsub = null;
          await prev();
        }
        activeTeamId = teamId;
        if (teamId && !closed) {
          teamUnsub = await ctx.pubsub.subscribeTeamRequirementEvents(
            teamId,
            (event) => {
              sendJson(event);
            },
          );
          for (const [replyToMessageId, turn] of activeReplies) {
            if (teamId !== turn.teamId || !turn.recipients.includes(auth.user.id))
              continue;
            const members = await runScoped(() =>
              loadActiveSessionMemberIds(ctx.db, turn.sessionId),
            );
            if (
              activeReplies.get(replyToMessageId) === turn &&
              members.includes(auth.user.id)
            ) {
              sendJson({
                type: 'requirement_bot_activity',
                teamId,
                replyToMessageId,
                running: true,
              });
            }
          }
        }
      };

      await subscribeTeam(activeTeamId);

      if (closed) {
        cleanup();
        return;
      }

      // A fast failure can send stop before the start membership query completes.
      let activityQueue = Promise.resolve();
      handleClientMessage = (text: string) => {
        try {
          const parsed = WsNotificationClientMessageSchema.safeParse(
            JSON.parse(text),
          );
          if (!parsed.success) return;

          const msg = parsed.data;
          if (msg.type === 'ping') {
            sendJson({
              type: 'pong',
              timestamp: new Date().toISOString(),
            });
          } else if (msg.type === 'requirement_bot_activity') {
            activityQueue = activityQueue.then(() => msg.running
              ? startReply(msg.replyToMessageId)
              : finishReply(msg.replyToMessageId)
            ).catch(err => req.log.warn({ err }, 'Unable to update bot activity'));
          } else if (msg.type === 'subscribe') {
            void (async () => {
              try {
                if (pinnedTeamId && msg.teamId !== pinnedTeamId) {
                  return;
                }
                const [membership] = await runScoped(() =>
                  ctx.db
                    .select({ id: teamMembers.id })
                    .from(teamMembers)
                    .where(
                      and(
                        eq(teamMembers.teamId, msg.teamId),
                        eq(teamMembers.userId, auth.user.id),
                        eq(teamMembers.status, 'active'),
                      ),
                    )
                    .limit(1),
                );
                if (!membership || closed) return;
                if (msg.teamId !== activeTeamId) await subscribeTeam(msg.teamId);
                if (!closed) {
                  sendJson({
                    type: 'pong',
                    timestamp: new Date().toISOString(),
                  });
                }
              } catch {
                // Ignore transient DB errors on subscribe frame
              }
            })();
          }
        } catch {
          // Ignore malformed client frames
        }
      };

      ready = true;
      for (const queued of pendingMessages.splice(0, pendingMessages.length)) {
        handleClientMessage(queued);
      }

      // Protocol-level WebSocket ping heartbeat (keeps proxies/NAT alive)
      heartbeat = setInterval(() => {
        if (closed || socket.readyState !== socket.OPEN) return;
        try {
          socket.ping();
        } catch {
          // Ignore
        }
      }, 25_000);
    },
  );

  // 2. Async notification pull (startup / reconnect / focus catch-up)
  app.get('/api/v1/notifications', async (req, reply) => {
    const auth = await requireUserAuth(req, ctx.db, ctx.config);
    const query = NotificationListQuerySchema.parse(req.query ?? {});

    let scopedTeamId: string | null = null;
    if (query.teamId) {
      const team = resolveTeamContext(auth, query.teamId, req);
      scopedTeamId = team.id;
    } else if (auth.activeTeamId) {
      scopedTeamId = auth.activeTeamId;
    }

    const result = await listUserNotifications(ctx.db, auth.user.id, {
      teamId: scopedTeamId,
      unreadOnly: query.unreadOnly,
      since: query.since,
      limit: query.limit,
    });

    return reply.send(result);
  });

  // 3. Mark single notification as read
  app.post<{ Params: { id: string } }>(
    '/api/v1/notifications/:id/read',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);

      const [existing] = await ctx.db
        .select()
        .from(requirementNotifications)
        .where(
          and(
            eq(requirementNotifications.id, req.params.id),
            eq(requirementNotifications.recipientUserId, auth.user.id),
          ),
        )
        .limit(1);

      if (!existing) {
        throw new AppError(
          404,
          'notification_not_found',
          tLocale(locale, 'Notification not found', '通知不存在'),
        );
      }

      resolveTeamContext(auth, existing.teamId, req);

      const row = existing.readAt
        ? existing
        : (
            await ctx.db
              .update(requirementNotifications)
              .set({ readAt: new Date() })
              .where(eq(requirementNotifications.id, existing.id))
              .returning()
          )[0];

      const [[notification], unreadCount] = await Promise.all([
        hydrateNotificationRows(ctx.db, [row]),
        getUnreadNotificationCount(ctx.db, auth.user.id, row.teamId),
      ]);

      await ctx.pubsub.publishUserNotification(auth.user.id, {
        type: 'notifications_read',
        teamId: row.teamId,
        notificationIds: [row.id],
        all: false,
        unreadCount,
      });

      return reply.send({
        notification,
        unreadCount,
      });
    },
  );

  // 4. Mark all notifications as read (optional teamId via body or query)
  app.post<{ Querystring: { teamId?: string } }>(
    '/api/v1/notifications/read-all',
    async (req, reply) => {
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const body = MarkAllNotificationsReadRequestSchema.parse(req.body ?? {});
      const requestedTeamId = body.teamId ?? req.query?.teamId ?? null;

      let scopedTeamId: string | null = null;
      if (requestedTeamId) {
        const team = resolveTeamContext(auth, requestedTeamId, req);
        scopedTeamId = team.id;
      } else if (auth.activeTeamId) {
        scopedTeamId = auth.activeTeamId;
      }

      const conditions = [
        eq(requirementNotifications.recipientUserId, auth.user.id),
        isNull(requirementNotifications.readAt),
      ];
      if (scopedTeamId) {
        conditions.push(eq(requirementNotifications.teamId, scopedTeamId));
      }

      const updated = await ctx.db
        .update(requirementNotifications)
        .set({ readAt: new Date() })
        .where(and(...conditions))
        .returning({
          id: requirementNotifications.id,
          teamId: requirementNotifications.teamId,
        });

      const unreadCount = await getUnreadNotificationCount(
        ctx.db,
        auth.user.id,
        scopedTeamId,
      );

      if (scopedTeamId) {
        await ctx.pubsub.publishUserNotification(auth.user.id, {
          type: 'notifications_read',
          teamId: scopedTeamId,
          notificationIds: updated.map((r) => r.id),
          all: true,
          unreadCount,
        });
      } else {
        const byTeam = new Map<string, string[]>();
        for (const r of updated) {
          const list = byTeam.get(r.teamId) ?? [];
          list.push(r.id);
          byTeam.set(r.teamId, list);
        }
        for (const [tid, ids] of byTeam) {
          const teamUnread = await getUnreadNotificationCount(
            ctx.db,
            auth.user.id,
            tid,
          );
          await ctx.pubsub.publishUserNotification(auth.user.id, {
            type: 'notifications_read',
            teamId: tid,
            notificationIds: ids,
            all: true,
            unreadCount: teamUnread,
          });
        }
      }

      return reply.send({
        ok: true as const,
        markedCount: updated.length,
        unreadCount,
      });
    },
  );

  // 5. Resolve actionable notification (contract_change apply / ignore)
  app.post<{ Params: { id: string } }>(
    '/api/v1/notifications/:id/action',
    async (req, reply) => {
      const locale = getRequestLocale(req);
      const auth = await requireUserAuth(req, ctx.db, ctx.config);
      const body = ResolveNotificationActionRequestSchema.parse(req.body ?? {});

      const [existing] = await ctx.db
        .select({ teamId: requirementNotifications.teamId })
        .from(requirementNotifications)
        .where(
          and(
            eq(requirementNotifications.id, req.params.id),
            eq(requirementNotifications.recipientUserId, auth.user.id),
          ),
        )
        .limit(1);
      if (!existing) {
        throw new AppError(
          404,
          'notification_not_found',
          tLocale(locale, 'Notification not found', '通知不存在'),
        );
      }

      resolveTeamContext(auth, existing.teamId, req);

      const team = resolveTeamContext(auth, existing.teamId, req);
      if (body.action === 'apply') {
        assertTeamRole(
          team,
          'member',
          tLocale(
            locale,
            'Viewers do not have permission to apply requirement changes',
            '查看者无权应用需求变更',
          ),
          locale,
        );
      }

      const result = await resolveChangeNotification(ctx, {
        notificationId: req.params.id,
        action: body.action,
        sessionId: body.sessionId ?? null,
        actor: {
          userId: auth.user.id,
          displayName: auth.user.displayName,
          role: team.role,
          locale,
        },
      });
      return reply.send(result);
    },
  );
}
