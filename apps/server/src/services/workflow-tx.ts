import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import {
  getStageAssigneeIds,
  type Message,
  type RequirementNotification,
  type SessionMember,
  type SessionMemberLockReason,
  type SessionSseEvent,
} from '@tboat/protocol';
import type { DbTransaction } from '../db/index.js';
import {
  nodes,
  requirementNotifications,
  requirementStages,
  requirements,
  sessionMembers,
  sessions,
  teamMembers,
  users,
} from '../db/schema.js';
import type { ServerContext } from '../lib/context.js';
import { serializeSession } from '../lib/serializers.js';
import {
  getUnreadNotificationCount,
  insertNotification,
  publishRequirementUpdated,
  pushInsertedNotifications,
  type CreateNotificationInput,
  type InsertedNotification,
} from './notifications.js';

async function loadSessionUpdatedSseEvent(
  ctx: ServerContext,
  sessionId: string,
): Promise<SessionSseEvent | null> {
  const [sessionRow] = await ctx.db
    .select()
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!sessionRow) return null;

  const memberRows = await ctx.db
    .select({
      sm: sessionMembers,
      user: users,
      tmRole: teamMembers.role,
    })
    .from(sessionMembers)
    .innerJoin(users, eq(sessionMembers.userId, users.id))
    .innerJoin(
      teamMembers,
      and(
        eq(teamMembers.teamId, sessionRow.teamId),
        eq(teamMembers.userId, sessionMembers.userId),
      ),
    )
    .where(
      and(
        eq(sessionMembers.sessionId, sessionRow.id),
        isNull(sessionMembers.leftAt),
      ),
    )
    .orderBy(asc(sessionMembers.joinedAt));

  let lockMap: Map<string, SessionMemberLockReason> | null = null;
  if (
    sessionRow.sessionKind === 'requirement_group' &&
    sessionRow.requirementId
  ) {
    const [[reqRow], stageRows] = await Promise.all([
      ctx.db
        .select({
          createdByUserId: requirements.createdByUserId,
          ownerUserId: requirements.ownerUserId,
        })
        .from(requirements)
        .where(eq(requirements.id, sessionRow.requirementId))
        .limit(1),
      ctx.db
        .select({
          assigneeUserId: requirementStages.assigneeUserId,
          assigneeUserIds: requirementStages.assigneeUserIds,
        })
        .from(requirementStages)
        .where(eq(requirementStages.requirementId, sessionRow.requirementId)),
    ]);
    if (reqRow) {
      lockMap = new Map<string, SessionMemberLockReason>();
      if (reqRow.createdByUserId) {
        lockMap.set(reqRow.createdByUserId, 'creator');
      }
      if (reqRow.ownerUserId && !lockMap.has(reqRow.ownerUserId)) {
        lockMap.set(reqRow.ownerUserId, 'owner');
      }
      for (const st of stageRows) {
        for (const uid of getStageAssigneeIds(st)) {
          if (!lockMap.has(uid)) {
            lockMap.set(uid, 'stage_assignee');
          }
        }
      }
    }
  }

  const members: SessionMember[] = memberRows.map((r) => {
    const lockReason = lockMap ? (lockMap.get(r.sm.userId) ?? null) : undefined;
    return {
      id: r.sm.id,
      sessionId: r.sm.sessionId,
      userId: r.sm.userId,
      displayName: r.user.displayName,
      email: r.user.email,
      role: r.tmRole ?? 'member',
      ...(lockMap
        ? { locked: lockReason !== null, lockReason: lockReason ?? null }
        : {}),
      joinedAt: r.sm.joinedAt.toISOString(),
      leftAt: r.sm.leftAt ? r.sm.leftAt.toISOString() : null,
    };
  });

  let activeNodeName: string | null = null;
  if (sessionRow.activeNodeId) {
    const [nodeRow] = await ctx.db
      .select({ name: nodes.name })
      .from(nodes)
      .where(eq(nodes.id, sessionRow.activeNodeId))
      .limit(1);
    activeNodeName = nodeRow?.name ?? null;
  }

  return {
    kind: 'session_updated',
    session: serializeSession(sessionRow, {
      activeNodeName,
      memberCount: members.length,
      members,
    }),
  };
}

type RequirementEvent = Parameters<typeof publishRequirementUpdated>[1];

export interface QueuedSessionSseEvent {
  sessionId: string;
  event: SessionSseEvent;
}

export interface QueuedGroupMessageWsBroadcast {
  teamId: string;
  requirementId: string;
  requirementCode?: string | null;
  groupSessionId: string;
  message: Message;
  memberUserIds: string[];
  mentionedUserIds: string[];
  isUpdate?: boolean;
}

/**
 * Side effects collected during a transaction. Notifications and group chat
 * messages are inserted inside the transaction (atomic with the state change)
 * and only pushed over WebSocket / SSE / PubSub after a successful commit.
 */
export class WorkflowEffects {
  private readonly notifications: InsertedNotification[] = [];
  private readonly reads: { teamId: string; recipientUserId: string; notificationIds: string[] }[] = [];
  private readonly events: RequirementEvent[] = [];
  private readonly sessionEvents: QueuedSessionSseEvent[] = [];
  private readonly groupMessageBroadcasts: QueuedGroupMessageWsBroadcast[] = [];
  private readonly sessionRefreshIds = new Set<string>();

  constructor(private readonly tx: DbTransaction) {}

  async notify(input: CreateNotificationInput): Promise<InsertedNotification> {
    const inserted = await insertNotification(this.tx, input);
    this.notifications.push(inserted);
    return inserted;
  }

  async markHandoffsRead(
    teamId: string, stageId: string, recipientUserId: string, handoffIds: string[], now: Date,
  ): Promise<void> {
    if (!handoffIds.length) return;
    const rows = await this.tx.update(requirementNotifications).set({ readAt: now })
      .where(and(
        eq(requirementNotifications.teamId, teamId),
        eq(requirementNotifications.stageId, stageId),
        eq(requirementNotifications.recipientUserId, recipientUserId),
        eq(requirementNotifications.kind, 'handoff_received'),
        inArray(requirementNotifications.handoffId, handoffIds),
        isNull(requirementNotifications.readAt),
      )).returning({ id: requirementNotifications.id });
    if (rows.length) this.reads.push({ teamId, recipientUserId, notificationIds: rows.map(row => row.id) });
  }

  publish(event: RequirementEvent): void {
    this.events.push(event);
  }

  publishSessionEvent(sessionId: string, event: SessionSseEvent): void {
    this.sessionEvents.push({ sessionId, event });
  }

  queueSessionUpdated(sessionId: string): void {
    this.sessionRefreshIds.add(sessionId);
  }

  publishGroupMessageWs(broadcast: QueuedGroupMessageWsBroadcast): void {
    this.groupMessageBroadcasts.push(broadcast);
  }

  async flush(
    ctx: ServerContext,
    loadSessionForSse?: (
      ctx: ServerContext,
      sessionId: string,
    ) => Promise<SessionSseEvent | null>,
  ): Promise<RequirementNotification[]> {
    const pushed = await pushInsertedNotifications(ctx, this.notifications);

    for (const { teamId, recipientUserId, notificationIds } of this.reads) {
      await ctx.pubsub.publishUserNotification(recipientUserId, {
        type: 'notifications_read',
        teamId,
        notificationIds,
        all: false,
        unreadCount: await getUnreadNotificationCount(ctx.db, recipientUserId, teamId),
      });
    }

    for (const item of this.sessionEvents) {
      await ctx.pubsub.publish(item.sessionId, item.event);
    }

    const sessionLoader = loadSessionForSse ?? loadSessionUpdatedSseEvent;
    for (const sessionId of this.sessionRefreshIds) {
      const ev = await sessionLoader(ctx, sessionId);
      if (ev) {
        await ctx.pubsub.publish(sessionId, ev);
      }
    }

    for (const broadcast of this.groupMessageBroadcasts) {
      const mentionedSet = new Set(broadcast.mentionedUserIds);
      const recipients = new Set([
        ...broadcast.memberUserIds,
        ...broadcast.mentionedUserIds,
      ]);
      for (const recipientUserId of recipients) {
        await ctx.pubsub.publishUserNotification(recipientUserId, {
          type: 'requirement_group_message',
          teamId: broadcast.teamId,
          requirementId: broadcast.requirementId,
          requirementCode: broadcast.requirementCode ?? null,
          groupSessionId: broadcast.groupSessionId,
          message: broadcast.message,
          mentionedMe: mentionedSet.has(recipientUserId),
          isUpdate: Boolean(broadcast.isUpdate),
        });
      }
    }

    for (const event of this.events) {
      await publishRequirementUpdated(ctx, event);
    }

    return pushed;
  }
}

/**
 * Runs `fn` in a single PostgreSQL transaction and flushes collected effects
 * after commit. Returns the callback result and the pushed notifications.
 */
export async function runWorkflow<T>(
  ctx: ServerContext,
  fn: (tx: DbTransaction, effects: WorkflowEffects) => Promise<T>,
  loadSessionForSse?: (
    ctx: ServerContext,
    sessionId: string,
  ) => Promise<SessionSseEvent | null>,
): Promise<{ result: T; notifications: RequirementNotification[] }> {
  let effects: WorkflowEffects | null = null;
  const result = await ctx.db.transaction(async (tx) => {
    effects = new WorkflowEffects(tx);
    return fn(tx, effects);
  });
  const notifications = effects
    ? await (effects as WorkflowEffects).flush(ctx, loadSessionForSse)
    : [];
  return { result, notifications };
}
