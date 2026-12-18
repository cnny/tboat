import { and, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import type {
  NotificationActionStatus,
  RequirementBoardStatus,
  RequirementNotification,
  RequirementNotificationKind,
  WsRequirementUpdateAction,
} from '@tboat/protocol';
import type { Database, DbExecutor } from '../db/index.js';
import {
  requirementNotifications,
  requirementStages,
  requirements,
  users,
} from '../db/schema.js';
import { newId } from '../lib/crypto.js';
import { serializeRequirementNotification } from '../lib/serializers.js';
import type { ServerContext } from '../lib/context.js';

export async function getUnreadNotificationCount(
  db: DbExecutor,
  userId: string,
  teamId?: string | null,
): Promise<number> {
  const conditions = [
    eq(requirementNotifications.recipientUserId, userId),
    isNull(requirementNotifications.readAt),
  ];
  if (teamId) {
    conditions.push(eq(requirementNotifications.teamId, teamId));
  }
  const [row] = await db
    .select({ cnt: sql<number>`count(*)::int` })
    .from(requirementNotifications)
    .where(and(...conditions));
  return Number(row?.cnt ?? 0);
}

export async function hydrateNotificationRows(
  db: DbExecutor,
  rows: Array<typeof requirementNotifications.$inferSelect>,
): Promise<RequirementNotification[]> {
  if (rows.length === 0) return [];

  const actorIds = Array.from(
    new Set(
      rows
        .map((r) => r.actorUserId)
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const reqIds = Array.from(
    new Set(
      rows
        .map((r) => r.requirementId)
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const stageIds = Array.from(
    new Set(
      rows.map((r) => r.stageId).filter((id): id is string => Boolean(id)),
    ),
  );

  const [actorRows, reqRows, stageRows] = await Promise.all([
    actorIds.length > 0
      ? db
          .select({ id: users.id, displayName: users.displayName })
          .from(users)
          .where(inArray(users.id, actorIds))
      : Promise.resolve([]),
    reqIds.length > 0
      ? db
          .select({
            id: requirements.id,
            code: requirements.code,
            title: requirements.title,
          })
          .from(requirements)
          .where(inArray(requirements.id, reqIds))
      : Promise.resolve([]),
    stageIds.length > 0
      ? db
          .select({ id: requirementStages.id, name: requirementStages.name })
          .from(requirementStages)
          .where(inArray(requirementStages.id, stageIds))
      : Promise.resolve([]),
  ]);

  const actorMap = new Map(actorRows.map((u) => [u.id, u.displayName]));
  const reqMap = new Map(reqRows.map((r) => [r.id, r]));
  const stageMap = new Map(stageRows.map((s) => [s.id, s.name]));

  return rows.map((row) => {
    const reqInfo = row.requirementId ? reqMap.get(row.requirementId) : undefined;
    return serializeRequirementNotification(row, {
      actorDisplayName: row.actorUserId
        ? (actorMap.get(row.actorUserId) ?? null)
        : null,
      requirementCode: reqInfo?.code ?? null,
      requirementTitle: reqInfo?.title ?? null,
      stageName: row.stageId ? (stageMap.get(row.stageId) ?? null) : null,
    });
  });
}

export async function listUserNotifications(
  db: Database,
  userId: string,
  options: {
    teamId?: string | null;
    unreadOnly?: boolean;
    includePendingActions?: boolean;
    since?: string;
    limit?: number;
  } = {},
): Promise<{
  notifications: RequirementNotification[];
  unreadCount: number;
  syncedAt: string;
}> {
  const conditions = [eq(requirementNotifications.recipientUserId, userId)];
  if (options.teamId) {
    conditions.push(eq(requirementNotifications.teamId, options.teamId));
  }
  if (options.unreadOnly) {
    if (options.includePendingActions) {
      conditions.push(
        or(
          isNull(requirementNotifications.readAt),
          eq(requirementNotifications.actionStatus, 'pending'),
        )!,
      );
    } else {
      conditions.push(isNull(requirementNotifications.readAt));
    }
  }
  if (options.since) {
    const sinceDate = new Date(options.since);
    if (!Number.isNaN(sinceDate.getTime())) {
      conditions.push(gte(requirementNotifications.createdAt, sinceDate));
    }
  }

  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const [rows, unreadCount] = await Promise.all([
    db
      .select()
      .from(requirementNotifications)
      .where(and(...conditions))
      .orderBy(desc(requirementNotifications.createdAt))
      .limit(limit),
    getUnreadNotificationCount(db, userId, options.teamId ?? null),
  ]);

  const notifications = await hydrateNotificationRows(db, rows);
  return {
    notifications,
    unreadCount,
    syncedAt: new Date().toISOString(),
  };
}

export interface CreateNotificationInput {
  id?: string;
  teamId: string;
  recipientUserId: string;
  actorUserId?: string | null;
  actorDisplayName?: string | null;
  requirementId?: string | null;
  requirementCode?: string | null;
  requirementTitle?: string | null;
  stageId?: string | null;
  stageName?: string | null;
  handoffId?: string | null;
  kind: RequirementNotificationKind;
  title: string;
  body?: string;
  payload?: Record<string, unknown>;
  actionStatus?: NotificationActionStatus;
}

export interface InsertedNotification {
  row: typeof requirementNotifications.$inferSelect;
  input: CreateNotificationInput;
}

/**
 * Inserts a notification row (usable inside a transaction). Call
 * `pushInsertedNotifications` AFTER the transaction commits so recipients never
 * receive a WebSocket event for a rolled-back write.
 */
export async function insertNotification(
  db: DbExecutor,
  input: CreateNotificationInput,
): Promise<InsertedNotification> {
  const [row] = await db
    .insert(requirementNotifications)
    .values({
      id: input.id ?? newId(),
      teamId: input.teamId,
      recipientUserId: input.recipientUserId,
      actorUserId: input.actorUserId ?? null,
      requirementId: input.requirementId ?? null,
      stageId: input.stageId ?? null,
      handoffId: input.handoffId ?? null,
      kind: input.kind,
      title: input.title,
      body: input.body ?? '',
      payload: input.payload ?? {},
      actionStatus: input.actionStatus ?? 'none',
    })
    .returning();
  return { row, input };
}

/** Serializes and pushes already-persisted notifications over PubSub (post-commit). */
export async function pushInsertedNotifications(
  ctx: ServerContext,
  entries: ReadonlyArray<InsertedNotification>,
): Promise<RequirementNotification[]> {
  const result: RequirementNotification[] = [];
  for (const { row, input } of entries) {
    const unreadCount = await getUnreadNotificationCount(
      ctx.db,
      input.recipientUserId,
      input.teamId,
    );

    let serialized: RequirementNotification;
    if (
      input.actorDisplayName !== undefined &&
      input.requirementCode !== undefined &&
      input.requirementTitle !== undefined &&
      input.stageName !== undefined
    ) {
      serialized = serializeRequirementNotification(row, {
        actorDisplayName: input.actorDisplayName,
        requirementCode: input.requirementCode,
        requirementTitle: input.requirementTitle,
        stageName: input.stageName,
      });
    } else {
      const [hydrated] = await hydrateNotificationRows(ctx.db, [row]);
      serialized = hydrated;
    }

    await ctx.pubsub.publishUserNotification(input.recipientUserId, {
      type: 'notification_created',
      notification: serialized,
      unreadCount,
    });
    result.push(serialized);
  }
  return result;
}

export async function publishRequirementUpdated(
  ctx: ServerContext,
  params: {
    teamId: string;
    requirementId: string;
    requirementCode?: string | null;
    sprintId?: string | null;
    boardStatus?: RequirementBoardStatus | null;
    action: WsRequirementUpdateAction;
    document?: { handoffId: string; authorId: string };
    updatedAt?: Date | string;
  },
): Promise<void> {
  const updatedAt =
    params.updatedAt instanceof Date
      ? params.updatedAt.toISOString()
      : (params.updatedAt ?? new Date().toISOString());

  await ctx.pubsub.publishTeamRequirementEvent(params.teamId, {
    type: 'requirement_updated',
    teamId: params.teamId,
    requirementId: params.requirementId,
    requirementCode: params.requirementCode ?? null,
    sprintId: params.sprintId ?? null,
    boardStatus: params.boardStatus ?? null,
    action: params.action,
    ...(params.document ? { document: params.document } : {}),
    updatedAt,
  });
}
