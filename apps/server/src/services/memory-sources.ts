import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { normalizeGitRemote } from '@tboat/protocol';
import type { DbExecutor } from '../db/index.js';
import { messages, requirements, sessionMembers, sessions, stageHandoffs } from '../db/schema.js';
import { AppError } from '../lib/auth.js';
import { sha256 } from '../lib/crypto.js';
import type { UpsertMemoryInput } from './memory-governance.js';

interface SourceContext {
  teamId: string;
  userId: string;
  requirementId: string;
  sessionId?: string | null;
}

function normalizeQuoteComparisonText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
}

export function evidenceBodyContainsQuote(body: string, quote: string): boolean {
  const normalizedQuote = normalizeQuoteComparisonText(quote);
  if (!normalizedQuote) return false;
  return normalizeQuoteComparisonText(body).includes(normalizedQuote);
}

// A code fact may be visible across the team while its applicability is limited
// to one checkout. Do not put a private remote or a source ID in the summary.
export const GIT_CONDITION = 'tboat.gitRevision';
export function gitRevision(remote?: string | null, commit?: string) {
  const repo = normalizeGitRemote(remote);
  return repo && commit ? sha256(JSON.stringify([repo, commit])) : undefined;
}
export function appliesToCheckout(memory: { conditions?: { key: string; value: string }[] }, revision?: string) {
  return !memory.conditions?.some(c => c.key === GIT_CONDITION && c.value !== revision);
}

export async function activeSession(db: DbExecutor, teamId: string, userId: string, id: string) {
  const [result] = await db.select({ session: sessions }).from(sessions)
    .innerJoin(sessionMembers, eq(sessions.id, sessionMembers.sessionId))
    .where(and(eq(sessions.teamId, teamId), eq(sessions.id, id), eq(sessions.status, 'active'),
      eq(sessionMembers.userId, userId), isNull(sessionMembers.leftAt))).for('share');
  if (!result) throw new AppError(403, 'forbidden', '无权使用该会话的知识');
  return result.session;
}

async function requirementSource(db: DbExecutor, input: SourceContext) {
  const [req] = await db.select().from(requirements).where(and(
    eq(requirements.teamId, input.teamId), eq(requirements.id, input.requirementId),
    isNull(requirements.canceledAt), isNull(requirements.archivedAt),
  )).for('share');
  if (!req?.groupSessionId) throw new AppError(403, 'forbidden', '当前需求没有可用的共享受众');
  const group = await activeSession(db, input.teamId, input.userId, req.groupSessionId);
  if (group.mode !== 'group' || group.requirementId !== req.id)
    throw new AppError(403, 'forbidden', '当前需求没有可用的共享受众');
  if (input.sessionId && input.sessionId !== req.groupSessionId) {
    const source = await activeSession(db, input.teamId, input.userId, input.sessionId);
    if (source.mode === 'group' || source.requirementId !== req.id)
      throw new AppError(403, 'forbidden', '当前会话未绑定该需求');
  }
  return req;
}

// One delivery may reply to separate reviews on different recipient rows.
const reviewReady = sql`not exists (
  select 1 from stage_handoffs delivery
  join stage_handoffs review on review.requirement_id = delivery.requirement_id
    and delivery.reply_to_handoff_ids @> jsonb_build_array(review.id)
  where delivery.requirement_id = ${stageHandoffs.requirementId}
    and coalesce(delivery.memory_origin_id, delivery.id) = coalesce(${stageHandoffs.memoryOriginId}, ${stageHandoffs.id})
    and review.handoff_kind = 'rework'
    and review.review_decision is distinct from 'accept'
)`;

export async function resolveEvidence(db: DbExecutor, input: UpsertMemoryInput) {
  const ref = input.evidence;
  let audienceSessionId: string | null = null;
  let kind: string = ref?.kind ?? input.sourceType ?? 'manual';
  let sourceId = ref?.id ?? input.sourceSessionId ?? input.localSessionId ?? input.actorUserId;
  let version = ref?.version ?? sha256(input.content);
  let verified = !ref && kind === 'manual' && input.autoExtracted === false;
  let body: string | undefined;
  let publicationSource: {
    requirementId?: string; departmentId?: string | null; projectId?: string | null; remotes: string[];
  } | null = null;
  const sessionId = input.sourceSessionId;
  const session = sessionId ? await activeSession(db, input.teamId, input.actorUserId, sessionId) : null;
  if (session?.mode === 'group') audienceSessionId = session.id;
  if (input.sessionMode === 'group' && !audienceSessionId)
    throw new AppError(403, 'forbidden', '群聊写入缺少受众绑定');
  if (ref?.kind === 'handoff' || ref?.kind === 'requirement') {
    if (!input.sourceRequirementId) throw new AppError(403, 'forbidden', '缺少需求绑定');
    const req = await requirementSource(db, {
      teamId: input.teamId, userId: input.actorUserId, requirementId: input.sourceRequirementId, sessionId,
    });
    audienceSessionId = req.groupSessionId;
    if (ref.kind === 'handoff') {
      const [row] = await db.select().from(stageHandoffs).where(and(
        eq(stageHandoffs.id, ref.id), eq(stageHandoffs.requirementId, req.id),
        isNull(stageHandoffs.memoryRetiredAt),
        inArray(stageHandoffs.handoffKind, ['stage_complete', 'contract_change']), reviewReady,
      )).for('share');
      if (!row) throw new AppError(409, 'source_changed', '交接已退回或尚未复验');
      body = row.markdownContent;
      sourceId = row.memoryOriginId ?? row.id;
      version = String(row.version);
      if (row.confirmedByUserId === input.actorUserId && ref.version === version) {
        publicationSource = { requirementId: req.id, departmentId: req.departmentId,
          remotes: row.gitRefs.flatMap(ref => ref.gitRemote ? [ref.gitRemote] : []) };
      }
    } else {
      if (req.id !== ref.id) throw new AppError(403, 'forbidden', 'PRD 与需求不匹配');
      body = req.prdContent;
      version = sha256(body);
      if (req.ownerUserId === input.actorUserId && ref.version === version)
        publicationSource = { requirementId: req.id, departmentId: req.departmentId, remotes: [] };
    }
  } else if ((ref?.kind === 'commit' || ref?.kind === 'document') && input.trustedEvidence) {
    const trusted = input.trustedEvidence;
    if (trusted.kind !== ref.kind || trusted.id !== ref.id || !trusted.version.trim() ||
        (ref.version && trusted.version !== ref.version) || trusted.locator !== ref.locator || trusted.quote !== ref.quote)
      throw new AppError(409, 'source_changed', '宿主核实的原文、定位或版本不匹配');
    version = trusted.version;
    verified = true;
    // Verification alone never grants publishing rights to a group or arbitrary HTTP caller.
    if (!sessionId && input.localSessionId && input.privateKnowledgeAllowed &&
        input.sessionContext?.mode === 'direct' && !input.sessionContext.id) {
      publicationSource = {
        projectId: input.projectId, departmentId: input.departmentId,
        remotes: trusted.gitRemote ? [normalizeGitRemote(trusted.gitRemote)] : [],
      };
    }
  } else if (ref?.kind === 'message') {
    if (!session) throw new AppError(403, 'forbidden', '没有绑定原始会话');
    const [row] = await db.select().from(messages).where(and(
      eq(messages.sessionId, session.id), eq(messages.id, ref.id),
    ));
    if (!row) throw new AppError(403, 'forbidden', '无法访问引用的原始消息');
    body = row.content;
    version = row.updatedAt.toISOString();
  } else if (ref?.kind === 'session') {
    if (!sessionId && !input.localSessionId) throw new AppError(403, 'forbidden', '缺少会话绑定');
    sourceId = sessionId ?? input.localSessionId!;
    // A session binding proves who contributed, never the quoted fact.
    // Keep it private until a verifiable source is supplied.
  }
  if (body !== undefined && ref) {
    if ((ref.version && ref.version !== version) || !evidenceBodyContainsQuote(body, ref.quote))
      throw new AppError(409, 'source_changed', '原文或版本不匹配，请重新提炼');
    verified = true;
  }
  // One source, even when forwarded to several recipients, counts only once.
  const origin = sha256(JSON.stringify([kind, sourceId]));
  return {
    publicationSource, body,
    audienceSessionId, privateSource: (session?.mode === 'direct' && ref?.kind === 'message') ||
      (!audienceSessionId && (ref?.kind === 'session' || input.sessionContext?.mode === 'direct' ||
        (!ref && input.localSessionId))),
    evidence: {
      kind, sourceId, origin, version, verified,
      locator: ref?.locator ?? null, quote: ref?.quote ?? input.content.slice(0, 2000),
    },
  };
}
