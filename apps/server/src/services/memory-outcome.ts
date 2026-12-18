import { createHmac, timingSafeEqual } from 'node:crypto';
import { and, eq, or, sql } from 'drizzle-orm';
import { auditLogs } from '../db/schema.js';
import { AppError, type McpAuthContext } from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';
import { sha256 } from '../lib/crypto.js';

type Fact = { id: string; version: number };
type Outcome = 'applied' | 'verified' | 'corrected';

function usageKey(auth: McpAuthContext, memory: Fact) {
  const local = auth.localBinding?.localSessionId;
  if (!auth.sessionId && !local) throw new AppError(403, 'invalid_receipt', '缺少知识使用会话');
  return sha256(JSON.stringify(['memory.outcome', auth.teamId, auth.userId, auth.sessionId, local,
    memory.id, memory.version]));
}

// Only the gateway issues receipts, after checking current access to a shared fact.
export function memoryReceipt(ctx: ServerContext, auth: McpAuthContext, memory: Fact): string {
  return createHmac('sha256', ctx.config.cookieSecret)
    .update(JSON.stringify(['memory-receipt', auth.nodeId, usageKey(auth, memory)])).digest('hex');
}

export async function reportMemoryOutcome(ctx: ServerContext, auth: McpAuthContext, memory: Fact,
  args: { receipt: string; outcome: Outcome }) {
  const expected = Buffer.from(memoryReceipt(ctx, auth, memory));
  const received = Buffer.from(args.receipt);
  if (expected.length !== received.length || !timingSafeEqual(expected, received))
    throw new AppError(403, 'invalid_receipt', '回执与当前会话或知识版本不匹配');

  // One observation per employee, session and version. Feedback is never evidence.
  const id = usageKey(auth, memory);
  const metadata = { version: memory.version, outcome: args.outcome };
  const previous = sql`${auditLogs.metadata}->>'outcome'`;
  const [changed] = await ctx.db.insert(auditLogs).values({
    id, teamId: auth.teamId, actorUserId: auth.userId, actorNodeId: auth.nodeId,
    action: 'memory.outcome', resourceType: 'memory', resourceId: memory.id, metadata,
  }).onConflictDoUpdate({
    target: auditLogs.id, set: { metadata, actorNodeId: auth.nodeId, createdAt: sql`now()` },
    setWhere: args.outcome === 'corrected' ? sql`${previous} <> 'corrected'`
      : args.outcome === 'verified' ? sql`${previous} = 'applied'` : sql`false`,
  }).returning({ metadata: auditLogs.metadata });
  const stored = changed ?? (await ctx.db.select({ metadata: auditLogs.metadata }).from(auditLogs)
    .where(eq(auditLogs.id, id)))[0];
  return { memoryId: memory.id, version: memory.version, outcome: stored.metadata.outcome as Outcome, changed: !!changed };
}

export async function correctedMemoryIds(ctx: ServerContext, teamId: string, items: Fact[]): Promise<Set<string>> {
  if (!items.length) return new Set();
  const rows = await ctx.db.selectDistinct({ id: auditLogs.resourceId }).from(auditLogs).where(and(
    eq(auditLogs.teamId, teamId), eq(auditLogs.action, 'memory.outcome'), eq(auditLogs.resourceType, 'memory'),
    sql`${auditLogs.metadata}->>'outcome' = 'corrected'`,
    or(...items.map(({ id, version }) => and(eq(auditLogs.resourceId, id),
      sql`${auditLogs.metadata}->>'version' = ${String(version)}`))),
  ));
  return new Set(rows.flatMap(row => row.id ? [row.id] : []));
}

// Count only the last outcome for each employee/session observation of this exact version.
export async function memoryUsage(ctx: ServerContext, teamId: string, memory: Fact) {
  const count = (outcome: Outcome) =>
    sql<number>`count(*) filter (where ${auditLogs.metadata}->>'outcome' = ${outcome})::int`;
  const [usage] = await ctx.db.select({
    applied: count('applied'), verified: count('verified'), corrected: count('corrected'),
  }).from(auditLogs).where(and(
    eq(auditLogs.teamId, teamId), eq(auditLogs.action, 'memory.outcome'), eq(auditLogs.resourceType, 'memory'),
    eq(auditLogs.resourceId, memory.id), sql`${auditLogs.metadata}->>'version' = ${String(memory.version)}`,
  ));
  return usage;
}
