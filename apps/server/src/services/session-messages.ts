import { eq, sql } from 'drizzle-orm';
import type { DbExecutor } from '../db/index.js';
import { messages, sessions } from '../db/schema.js';
import type { ServerContext } from '../lib/context.js';
import { newId } from '../lib/crypto.js';

export type InsertSessionMessageValues = Omit<
  typeof messages.$inferInsert,
  'id' | 'seq'
> & { id?: string };

/**
 * Atomically increments `sessions.latest_message_seq` and inserts a message row
 * inside an existing transaction (or executor). Use this inside `runWorkflow`
 * so requirement workflow writes and group chat messages commit atomically.
 */
export async function insertSessionMessageWithSeqTx(
  tx: DbExecutor,
  values: InsertSessionMessageValues,
): Promise<{
  message: typeof messages.$inferSelect;
  latestMessageSeq: number;
}> {
  const now = new Date();
  const [updatedSession] = await tx
    .update(sessions)
    .set({
      latestMessageSeq: sql`${sessions.latestMessageSeq} + 1`,
      updatedAt: now,
    })
    .where(eq(sessions.id, values.sessionId))
    .returning({
      latestMessageSeq: sessions.latestMessageSeq,
      teamId: sessions.teamId,
    });

  const nextSeq = updatedSession?.latestMessageSeq ?? 1;
  const resolvedTeamId = values.teamId ?? updatedSession?.teamId ?? null;
  const [created] = await tx
    .insert(messages)
    .values({
      ...values,
      id: values.id ?? newId(),
      teamId: resolvedTeamId,
      seq: nextSeq,
      createdAt: values.createdAt ?? now,
      updatedAt: values.updatedAt ?? now,
    })
    .returning();

  return {
    message: created,
    latestMessageSeq: nextSeq,
  };
}

export async function insertSessionMessageWithSeq(
  ctx: ServerContext,
  values: InsertSessionMessageValues,
): Promise<{
  message: typeof messages.$inferSelect;
  latestMessageSeq: number;
}> {
  return ctx.db.transaction(async (tx) =>
    insertSessionMessageWithSeqTx(tx, values),
  );
}
