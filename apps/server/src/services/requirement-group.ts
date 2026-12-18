import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  DEFAULT_LOCALE,
  REQUIREMENT_BOT_HANDLE,
  REQUIREMENT_BOT_ID,
  getStageAssigneeIds,
  orderStages,
  type Locale,
  type Message,
  type MessageKind,
  type MessageMentionTarget,
  type Requirement,
  type RequirementGroupBotProfile,
  type RequirementGroupSearchHit,
  type RequirementStage,
  type RequirementTransitionPayload,
  type SearchRequirementGroupResponse,
  type SessionMemberLockReason,
  type StageHandoff,
  type WorkflowCardKind,
  type WorkflowCardPayload,
  type WorkflowCardStatus,
} from '@tboat/protocol';
import type { DbExecutor, DbTransaction } from '../db/index.js';
import {
  messages,
  requirementStages,
  requirements,
  sessionMembers,
  sessionMembershipIntervals,
  sessions,
  teamMembers,
  users,
} from '../db/schema.js';
import { AppError } from '../lib/auth.js';
import type { ServerContext } from '../lib/context.js';
import { newId } from '../lib/crypto.js';
import { tLocale } from '../lib/i18n.js';
import { serializeMessage } from '../lib/serializers.js';
import { cosineSimilarity, getEmbeddingProvider } from './embedding.js';
import { insertSessionMessageWithSeqTx } from './session-messages.js';
import { runWorkflow, type WorkflowEffects } from './workflow-tx.js';

type RequirementLike = Pick<
  typeof requirements.$inferSelect,
  | 'id'
  | 'teamId'
  | 'code'
  | 'title'
  | 'prdContent'
  | 'boardStatus'
  | 'priority'
  | 'ownerUserId'
  | 'groupSessionId'
  | 'createdByUserId'
>;

type StageLike = Pick<
  typeof requirementStages.$inferSelect,
  'id' | 'name' | 'status' | 'assigneeUserId' | 'position'
> & {
  assigneeUserIds?: ReadonlyArray<string> | null;
};

export function getRequirementBotProfile(
  locale: Locale = DEFAULT_LOCALE,
): RequirementGroupBotProfile {
  return {
    id: REQUIREMENT_BOT_ID,
    handle: REQUIREMENT_BOT_HANDLE,
    displayName: tLocale(locale, 'TBoat Assistant', 'TBoat 助手'),
    description: tLocale(
      locale,
      'Default requirement collaboration bot — runs on your local agent to answer questions, operate or create sessions under this requirement, and help drive workflow transitions.',
      '需求默认协作助手 —— 在你的本机 Agent 上运行，支持需求问答、操作或创建该需求下的开发会话，并协助推进阶段流转。',
    ),
    capabilities: [
      'qa_and_summary',
      'create_session',
      'send_to_session',
      'focus_session',
      'workflow_stage_action',
    ],
  };
}

const HAN_CHAR_GLOBAL_RE = /[\u4e00-\u9fff]/g;
const KANA_CHAR_GLOBAL_RE = /[\u3040-\u30ff]/g;
const LATIN_CHAR_GLOBAL_RE = /[A-Za-z]/g;
const FENCED_CODE_OR_URL_RE = /```[\s\S]*?```|`[^`\n]+`|https?:\/\/\S+/g;

function stripCodeAndUrls(text: string): string {
  return text.replace(FENCED_CODE_OR_URL_RE, ' ');
}

function detectScriptLocale(text: string, minMixedShare: number, minTitleHan = 2): Locale | null {
  const kanaCount = text.match(KANA_CHAR_GLOBAL_RE)?.length ?? 0;
  const hanCount = text.match(HAN_CHAR_GLOBAL_RE)?.length ?? 0;
  const latinCount = text.match(LATIN_CHAR_GLOBAL_RE)?.length ?? 0;

  const cjkTotal = kanaCount + hanCount;
  if (kanaCount >= 1 && cjkTotal > 0) {
    const kanaShareOfCjk = kanaCount / cjkTotal;
    const cjkWeightedShare =
      latinCount === 0 ? 1 : (cjkTotal * 2) / (cjkTotal * 2 + latinCount);
    if (
      (kanaCount >= 2 || hanCount <= 4) &&
      kanaShareOfCjk >= 0.15 &&
      cjkWeightedShare >= minMixedShare
    ) {
      return 'ja';
    }
  }

  if (hanCount >= 1) {
    if (latinCount === 0) {
      return 'zh-CN';
    }
    const hanWeightedShare = (hanCount * 2) / (hanCount * 2 + latinCount);
    if (hanCount >= minTitleHan && hanWeightedShare >= minMixedShare) {
      return 'zh-CN';
    }
  }

  return null;
}

export function inferLocaleFromRequirementContent(
  reqRow: Pick<RequirementLike, 'title' | 'prdContent'> & { locale?: Locale | null },
  stages: ReadonlyArray<Pick<StageLike, 'name'>> = [],
  explicitLocale?: Locale | null,
): Locale {
  if (explicitLocale) return explicitLocale;
  if (reqRow.locale) return reqRow.locale;

  const titleProse = stripCodeAndUrls(reqRow.title ?? '');
  const titleLocale = detectScriptLocale(titleProse, 0.4, 3);
  if (titleLocale) return titleLocale;

  const combinedProse = [
    titleProse,
    stripCodeAndUrls(reqRow.prdContent ?? ''),
    ...stages.map((s) => stripCodeAndUrls(s.name ?? '')),
  ].join(' ');

  return detectScriptLocale(combinedProse, 0.25, 2) ?? DEFAULT_LOCALE;
}

export function formatRequirementGroupInitMessage(params: {
  code: string;
  title: string;
  stageNames: ReadonlyArray<string>;
  memberNames: ReadonlyArray<string>;
  locale: Locale;
}): {
  authorDisplayName: string;
  content: string;
  compactSummary: string;
} {
  const { code, title, stageNames, memberNames, locale } = params;
  const bot = getRequirementBotProfile(locale);
  const isZh = locale === 'zh-CN' || locale === 'zh-TW';
  const sep = isZh ? '、' : ', ';
  const memberLabel = memberNames.filter(Boolean).join(sep) || '-';
  const stageFlow =
    stageNames.length > 0
      ? stageNames.join(' → ')
      : tLocale(locale, 'No stages yet', '暂未配置阶段');

  const content = tLocale(
    locale,
    `[${code}] Requirement group chat initialized for "${title}".\n- Stages: ${stageFlow}\n- Members: ${memberLabel}\n- Mention @${bot.handle} (${bot.displayName}) to ask about this requirement, operate sessions, or create a new session.`,
    `[${code}] 需求沟通已自动创建：「${title}」\n- 阶段流水线：${stageFlow}\n- 已同步成员：${memberLabel}\n- 支持 @${bot.displayName}（@${bot.handle}）进行需求问答、操作或创建本需求下的开发会话。`,
  );

  const compactSummary = tLocale(
    locale,
    `[${code}] Requirement group chat initialized (${stageFlow})`,
    `[${code}] 需求沟通已初始化（${stageFlow}）`,
  );

  return {
    authorDisplayName: tLocale(locale, 'TBoat System', 'TBoat 系统'),
    content,
    compactSummary,
  };
}

/**
 * Localizes the auto-generated `requirement_group_initialized` system banner
 * into the viewer's request locale so users never see English boilerplate in a
 * localized workbench (including requirements created or backfilled earlier).
 */
export function localizeRequirementGroupMessageForViewer(
  msg: Message,
  params: {
    requirement: Pick<Requirement, 'code' | 'title' | 'stages'>;
    memberNames: ReadonlyArray<string>;
    locale: Locale;
  },
): Message {
  if (
    msg.messageKind !== 'system' ||
    msg.metadata?.systemType !== 'requirement_group_initialized'
  ) {
    return msg;
  }

  const stageNames = orderStages(params.requirement.stages ?? []).map(
    (s) => s.name,
  );
  const localized = formatRequirementGroupInitMessage({
    code: params.requirement.code,
    title: params.requirement.title,
    stageNames,
    memberNames: params.memberNames,
    locale: params.locale,
  });

  return {
    ...msg,
    authorDisplayName: localized.authorDisplayName,
    content: localized.content,
    compactSummary: localized.compactSummary,
    ...(msg.transitionPayload
      ? {
          transitionPayload: {
            ...msg.transitionPayload,
            summary: localized.content,
          },
        }
      : {}),
  };
}

export function formatRequirementGroupTitle(
  req: Pick<RequirementLike, 'code' | 'title'>,
  locale: Locale = DEFAULT_LOCALE,
): string {
  const suffix = tLocale(locale, 'Group Chat', '需求沟通');
  return `[${req.code}] ${req.title} · ${suffix}`.slice(0, 200);
}

/**
 * Computes mandatory group chat members and their lock reason for a requirement:
 * creator > owner > stage_assignee (intersected with valid team members).
 */
export async function collectMandatoryRequirementMemberLockMap(
  db: DbExecutor,
  reqRow: Pick<RequirementLike, 'teamId' | 'createdByUserId' | 'ownerUserId'>,
  stages: ReadonlyArray<Pick<StageLike, 'assigneeUserId' | 'assigneeUserIds'>>,
): Promise<Map<string, SessionMemberLockReason>> {
  const candidateReasons = new Map<string, SessionMemberLockReason>();
  if (reqRow.createdByUserId) {
    candidateReasons.set(reqRow.createdByUserId, 'creator');
  }
  if (reqRow.ownerUserId && !candidateReasons.has(reqRow.ownerUserId)) {
    candidateReasons.set(reqRow.ownerUserId, 'owner');
  }
  for (const st of stages) {
    for (const uid of getStageAssigneeIds(st)) {
      if (!candidateReasons.has(uid)) {
        candidateReasons.set(uid, 'stage_assignee');
      }
    }
  }
  const list = Array.from(candidateReasons.keys());
  if (list.length === 0) return new Map();

  const validTeamRows = await db
    .select({ userId: teamMembers.userId })
    .from(teamMembers)
    .where(
      and(
        eq(teamMembers.teamId, reqRow.teamId),
        eq(teamMembers.status, 'active'),
        inArray(teamMembers.userId, list),
      ),
    );
  const validSet = new Set(validTeamRows.map((r) => r.userId));
  const result = new Map<string, SessionMemberLockReason>();
  // Preserve deterministic order (creator, owner, stage assignees)
  for (const id of list) {
    if (validSet.has(id)) {
      result.set(id, candidateReasons.get(id)!);
    }
  }
  return result;
}

/**
 * Computes mandatory group chat members for a requirement:
 * creator + owner + all stage assignees (intersected with valid team members).
 */
export async function collectMandatoryRequirementMemberIds(
  db: DbExecutor,
  reqRow: Pick<RequirementLike, 'teamId' | 'createdByUserId' | 'ownerUserId'>,
  stages: ReadonlyArray<Pick<StageLike, 'assigneeUserId' | 'assigneeUserIds'>>,
): Promise<string[]> {
  const lockMap = await collectMandatoryRequirementMemberLockMap(
    db,
    reqRow,
    stages,
  );
  return Array.from(lockMap.keys());
}

export async function loadActiveSessionMemberIds(
  db: DbExecutor,
  sessionId: string,
): Promise<string[]> {
  const rows = await db
    .select({ userId: sessionMembers.userId })
    .from(sessionMembers)
    .innerJoin(sessions, eq(sessionMembers.sessionId, sessions.id))
    .innerJoin(
      teamMembers,
      and(
        eq(teamMembers.teamId, sessions.teamId),
        eq(teamMembers.userId, sessionMembers.userId),
        eq(teamMembers.status, 'active'),
      ),
    )
    .where(
      and(
        eq(sessionMembers.sessionId, sessionId),
        isNull(sessionMembers.leftAt),
      ),
    );
  return rows.map((r) => r.userId);
}

async function loadUserDisplayNameMap(
  db: DbExecutor,
  userIds: ReadonlyArray<string>,
): Promise<Map<string, string>> {
  const unique = Array.from(new Set(userIds.filter(Boolean)));
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ id: users.id, displayName: users.displayName })
    .from(users)
    .where(inArray(users.id, unique));
  return new Map(rows.map((u) => [u.id, u.displayName]));
}

/**
 * Additively syncs mandatory requirement members into the requirement group chat.
 * Preserves manual invites and historical contributors (non-destructive).
 */
export async function syncRequirementGroupMembersTx(
  tx: DbTransaction,
  fx: WorkflowEffects | null,
  params: {
    groupSessionId: string;
    reqRow: RequirementLike;
    stages: ReadonlyArray<Pick<StageLike, 'assigneeUserId' | 'assigneeUserIds'>>;
    locale?: Locale;
    announceNewMembers?: boolean;
  },
): Promise<{ memberUserIds: string[]; addedUserIds: string[] }> {
  const locale =
    params.locale ?? inferLocaleFromRequirementContent(params.reqRow);
  const mandatoryIds = await collectMandatoryRequirementMemberIds(
    tx,
    params.reqRow,
    params.stages,
  );

  const existingRows = await tx
    .select()
    .from(sessionMembers)
    .where(eq(sessionMembers.sessionId, params.groupSessionId));
  const existingByUserId = new Map(existingRows.map((r) => [r.userId, r]));

  const now = new Date();
  const addedUserIds: string[] = [];

  for (const userId of mandatoryIds) {
    const existing = existingByUserId.get(userId);
    if (!existing) {
      await tx.insert(sessionMembers).values({
        id: newId(),
        teamId: params.reqRow.teamId,
        sessionId: params.groupSessionId,
        userId,
        joinedAt: now,
      });
      await tx.insert(sessionMembershipIntervals).values({
        id: newId(),
        teamId: params.reqRow.teamId,
        sessionId: params.groupSessionId,
        userId,
        joinedAt: now,
      });
      addedUserIds.push(userId);
    } else if (existing.leftAt) {
      await tx
        .update(sessionMembers)
        .set({ joinedAt: now, leftAt: null })
        .where(eq(sessionMembers.id, existing.id));
      await tx.insert(sessionMembershipIntervals).values({
        id: newId(),
        teamId: params.reqRow.teamId,
        sessionId: params.groupSessionId,
        userId,
        joinedAt: now,
      });
      addedUserIds.push(userId);
    }
  }

  const memberUserIds = await loadActiveSessionMemberIds(
    tx,
    params.groupSessionId,
  );

  if (addedUserIds.length > 0) {
    fx?.queueSessionUpdated(params.groupSessionId);

    if (params.announceNewMembers) {
      const nameMap = await loadUserDisplayNameMap(tx, addedUserIds);
      const sep = locale === 'zh-CN' || locale === 'zh-TW' ? '、' : ', ';
      const names = addedUserIds
        .map((id) => nameMap.get(id))
        .filter((n): n is string => Boolean(n))
        .join(sep);

      if (names) {
        const content = tLocale(
          locale,
          `Auto-synced requirement members into group chat: ${names}`,
          `已自动同步需求成员进群：${names}`,
        );
        const { message } = await insertSessionMessageWithSeqTx(tx, {
          sessionId: params.groupSessionId,
          authorType: 'system',
          authorDisplayName: tLocale(locale, 'TBoat System', 'TBoat 系统'),
          messageKind: 'system',
          content,
          compactSummary: content,
          mentions: [],
          mentionedUserIds: [],
          mentionTargets: [],
          metadata: {
            systemType: 'requirement_members_synced',
            requirementId: params.reqRow.id,
            addedUserIds,
          },
        });
        const serialized = serializeMessage(message);
        fx?.publishSessionEvent(params.groupSessionId, {
          kind: 'message_created',
          message: serialized,
        });
        fx?.publishGroupMessageWs({
          teamId: params.reqRow.teamId,
          requirementId: params.reqRow.id,
          requirementCode: params.reqRow.code,
          groupSessionId: params.groupSessionId,
          message: serialized,
          memberUserIds,
          mentionedUserIds: [],
          isUpdate: false,
        });
      }
    }
  }

  return { memberUserIds, addedUserIds };
}

/**
 * Ensures a requirement has its mandatory pinned `requirement_group` session
 * (`distributed_local`, `activeNodeId = null`, `privateKnowledgeAllowed = false`)
 * and syncs all requirement members inside the current transaction.
 */
export async function ensureRequirementGroupSessionTx(
  tx: DbTransaction,
  fx: WorkflowEffects | null,
  params: {
    reqRow: RequirementLike;
    stages?: ReadonlyArray<StageLike>;
    locale?: Locale;
    postWelcomeIfCreated?: boolean;
    announceNewMembers?: boolean;
  },
): Promise<{
  groupSessionId: string;
  created: boolean;
  memberUserIds: string[];
}> {
  const stages =
    params.stages ??
    orderStages(
      await tx
        .select({
          id: requirementStages.id,
          name: requirementStages.name,
          status: requirementStages.status,
          assigneeUserId: requirementStages.assigneeUserId,
          assigneeUserIds: requirementStages.assigneeUserIds,
          position: requirementStages.position,
        })
        .from(requirementStages)
        .where(eq(requirementStages.requirementId, params.reqRow.id)),
    );
  const locale =
    params.locale ?? inferLocaleFromRequirementContent(params.reqRow, stages);

  // 1. Check already-linked group_session_id
  if (params.reqRow.groupSessionId) {
    const [existingLinked] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.id, params.reqRow.groupSessionId))
      .limit(1);
    if (existingLinked) {
      const { memberUserIds } = await syncRequirementGroupMembersTx(tx, fx, {
        groupSessionId: existingLinked.id,
        reqRow: params.reqRow,
        stages,
        locale,
        announceNewMembers: params.announceNewMembers ?? false,
      });
      return {
        groupSessionId: existingLinked.id,
        created: false,
        memberUserIds,
      };
    }
  }

  // 2. Check existing requirement_group session by unique partial index
  const [existingByReq] = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.requirementId, params.reqRow.id),
        eq(sessions.sessionKind, 'requirement_group'),
      ),
    )
    .limit(1);

  if (existingByReq) {
    await tx
      .update(requirements)
      .set({ groupSessionId: existingByReq.id })
      .where(eq(requirements.id, params.reqRow.id));
    params.reqRow.groupSessionId = existingByReq.id;
    const { memberUserIds } = await syncRequirementGroupMembersTx(tx, fx, {
      groupSessionId: existingByReq.id,
      reqRow: params.reqRow,
      stages,
      locale,
      announceNewMembers: params.announceNewMembers ?? false,
    });
    return {
      groupSessionId: existingByReq.id,
      created: false,
      memberUserIds,
    };
  }

  // 3. Create new mandatory requirement group chat session (strict distributed_local)
  const sessionId = newId();
  const now = new Date();
  const title = formatRequirementGroupTitle(params.reqRow, locale);

  await tx.insert(sessions).values({
    id: sessionId,
    teamId: params.reqRow.teamId,
    requirementId: params.reqRow.id,
    requirementStageId: null,
    tabOrder: 0,
    title,
    mode: 'group',
    sessionKind: 'requirement_group',
    pinned: true,
    triggerMode: 'mention_only',
    executionMode: 'distributed_local',
    status: 'active',
    createdByUserId: params.reqRow.createdByUserId,
    activeNodeId: null,
    activeAgentKind: 'codex',
    privateKnowledgeAllowed: false,
    latestMessageSeq: 0,
    createdAt: now,
    updatedAt: now,
  });

  await tx
    .update(requirements)
    .set({ groupSessionId: sessionId })
    .where(eq(requirements.id, params.reqRow.id));
  params.reqRow.groupSessionId = sessionId;

  const { memberUserIds } = await syncRequirementGroupMembersTx(tx, fx, {
    groupSessionId: sessionId,
    reqRow: params.reqRow,
    stages,
    locale,
    announceNewMembers: false,
  });

  if (params.postWelcomeIfCreated !== false) {
    const nameMap = await loadUserDisplayNameMap(tx, memberUserIds);
    const memberNames = memberUserIds
      .map((id) => nameMap.get(id))
      .filter((n): n is string => Boolean(n));
    const stageNames = orderStages(stages).map((s) => s.name);
    const initMsg = formatRequirementGroupInitMessage({
      code: params.reqRow.code,
      title: params.reqRow.title,
      stageNames,
      memberNames,
      locale,
    });

    const transitionPayload: RequirementTransitionPayload = {
      transitionKind: 'requirement_created',
      requirementId: params.reqRow.id,
      requirementCode: params.reqRow.code,
      requirementTitle: params.reqRow.title,
      nextBoardStatus: params.reqRow.boardStatus,
      actorUserId: params.reqRow.createdByUserId,
      summary: initMsg.content,
    };

    const { message } = await insertSessionMessageWithSeqTx(tx, {
      sessionId,
      authorType: 'system',
      authorDisplayName: initMsg.authorDisplayName,
      messageKind: 'system',
      content: initMsg.content,
      compactSummary: initMsg.compactSummary,
      mentions: [],
      mentionedUserIds: [],
      mentionTargets: [],
      transitionPayload,
      metadata: {
        systemType: 'requirement_group_initialized',
        requirementId: params.reqRow.id,
        requirementCode: params.reqRow.code,
        locale,
      },
    });

    const serialized = serializeMessage(message);
    fx?.publishSessionEvent(sessionId, {
      kind: 'message_created',
      message: serialized,
    });
    fx?.queueSessionUpdated(sessionId);
  }

  return { groupSessionId: sessionId, created: true, memberUserIds };
}

/**
 * Lazy self-healing entry point outside an existing transaction (e.g. GET routes
 * or MCP calls on legacy requirements).
 */
export async function ensureRequirementGroupSession(
  ctx: ServerContext,
  requirementId: string,
  locale?: Locale,
): Promise<string | null> {
  const [quick] = await ctx.db
    .select({
      id: requirements.id,
      groupSessionId: requirements.groupSessionId,
    })
    .from(requirements)
    .where(eq(requirements.id, requirementId))
    .limit(1);
  if (!quick) return null;

  if (quick.groupSessionId) {
    const [sess] = await ctx.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.id, quick.groupSessionId))
      .limit(1);
    if (sess) return sess.id;
  }

  const { result } = await runWorkflow(ctx, async (tx, fx) => {
    const [locked] = await tx
      .select()
      .from(requirements)
      .where(eq(requirements.id, requirementId))
      .limit(1)
      .for('update');
    if (!locked) return null;
    const ensured = await ensureRequirementGroupSessionTx(tx, fx, {
      reqRow: locked,
      locale,
      postWelcomeIfCreated: true,
    });
    return ensured.groupSessionId;
  });
  return result;
}

/**
 * Startup non-fatal backfill for legacy requirements missing `group_session_id`,
 * plus one-time localization repair for previously startup-backfilled CJK
 * requirements that received default English boilerplate.
 */
export async function backfillRequirementGroupChats(
  ctx: ServerContext,
  limit = 200,
): Promise<number> {
  const missing = await ctx.db
    .select({ id: requirements.id })
    .from(requirements)
    .where(isNull(requirements.groupSessionId))
    .limit(limit);

  let createdCount = 0;
  for (const row of missing) {
    try {
      const id = await ensureRequirementGroupSession(ctx, row.id);
      if (id) createdCount++;
    } catch {
      // Non-fatal: lazy backfill will retry on next access
    }
  }

  // Repair previously startup-backfilled English init banners on CJK requirements
  // using structured metadata.systemType instead of fragile English LIKE matching.
  try {
    const initBannerRows = await ctx.db
      .select({
        messageId: messages.id,
        sessionId: messages.sessionId,
        messageContent: messages.content,
        messageMetadata: messages.metadata,
        requirementId: requirements.id,
        code: requirements.code,
        title: requirements.title,
        prdContent: requirements.prdContent,
        sessionTitle: sessions.title,
      })
      .from(messages)
      .innerJoin(sessions, eq(messages.sessionId, sessions.id))
      .innerJoin(requirements, eq(sessions.requirementId, requirements.id))
      .where(
        and(
          eq(sessions.sessionKind, 'requirement_group'),
          eq(messages.messageKind, 'system'),
          sql`${messages.metadata}->>'systemType' = 'requirement_group_initialized'`,
          sql`(${messages.metadata}->>'locale' IS NULL OR ${messages.metadata}->>'locale' = 'en')`,
        ),
      )
      .limit(limit);

    for (const item of initBannerRows) {
      const stageRows = orderStages(
        await ctx.db
          .select({
            id: requirementStages.id,
            name: requirementStages.name,
            position: requirementStages.position,
          })
          .from(requirementStages)
          .where(eq(requirementStages.requirementId, item.requirementId)),
      );
      const inferred = inferLocaleFromRequirementContent(
        { title: item.title, prdContent: item.prdContent },
        stageRows,
      );
      const existingMeta =
        item.messageMetadata && typeof item.messageMetadata === 'object'
          ? (item.messageMetadata as Record<string, unknown>)
          : {};
      const recordedLocale =
        typeof existingMeta.locale === 'string' ? existingMeta.locale : null;

      if (inferred !== 'zh-CN' && inferred !== 'zh-TW') {
        if (!recordedLocale) {
          await ctx.db
            .update(messages)
            .set({
              metadata: {
                ...existingMeta,
                systemType: 'requirement_group_initialized',
                locale: inferred,
              },
            })
            .where(eq(messages.id, item.messageId));
        }
        continue;
      }

      const memberIds = await loadActiveSessionMemberIds(ctx.db, item.sessionId);
      const nameMap = await loadUserDisplayNameMap(ctx.db, memberIds);
      const memberNames = memberIds
        .map((id) => nameMap.get(id))
        .filter((n): n is string => Boolean(n));
      const initMsg = formatRequirementGroupInitMessage({
        code: item.code,
        title: item.title,
        stageNames: stageRows.map((s) => s.name),
        memberNames,
        locale: inferred,
      });

      const needsContentRewrite =
        recordedLocale === 'en' ||
        (!recordedLocale &&
          item.messageContent !== initMsg.content &&
          !item.messageContent.includes('需求沟通已自动创建'));

      await ctx.db
        .update(messages)
        .set({
          ...(needsContentRewrite
            ? {
                authorDisplayName: initMsg.authorDisplayName,
                content: initMsg.content,
                compactSummary: initMsg.compactSummary,
                updatedAt: new Date(),
              }
            : {}),
          metadata: {
            ...existingMeta,
            systemType: 'requirement_group_initialized',
            locale: inferred,
          },
        })
        .where(eq(messages.id, item.messageId));

      const expectedEnTitle = formatRequirementGroupTitle(
        { code: item.code, title: item.title },
        'en',
      );
      if (
        item.sessionTitle === expectedEnTitle ||
        item.sessionTitle.endsWith(' · Group Chat')
      ) {
        await ctx.db
          .update(sessions)
          .set({
            title: formatRequirementGroupTitle(
              { code: item.code, title: item.title },
              inferred,
            ),
            updatedAt: new Date(),
          })
          .where(eq(sessions.id, item.sessionId));
      }
    }
  } catch {
    // Non-fatal
  }

  return createdCount;
}

/**
 * Posts a chronological `status_transition` message into the requirement's group chat
 * inside the caller's PostgreSQL transaction.
 */
export async function postRequirementTransitionTx(
  tx: DbTransaction,
  fx: WorkflowEffects,
  params: {
    reqRow: RequirementLike;
    stages?: ReadonlyArray<StageLike>;
    actorUserId?: string | null;
    actorDisplayName?: string | null;
    content: string;
    compactSummary?: string;
    transitionPayload: RequirementTransitionPayload;
    mentionedUserIds?: string[];
    locale?: Locale;
  },
): Promise<{ message: Message; groupSessionId: string; latestMessageSeq: number }> {
  const locale =
    params.locale ??
    inferLocaleFromRequirementContent(params.reqRow, params.stages ?? []);
  const { groupSessionId, memberUserIds } = await ensureRequirementGroupSessionTx(
    tx,
    fx,
    {
      reqRow: params.reqRow,
      stages: params.stages,
      locale,
    },
  );

  const mentionedUserIds = Array.from(
    new Set((params.mentionedUserIds ?? []).filter(Boolean)),
  );
  const nameMap = await loadUserDisplayNameMap(tx, mentionedUserIds);
  const mentionTargets: MessageMentionTarget[] = mentionedUserIds.map((uid) => ({
    kind: 'user',
    userId: uid,
    displayName: nameMap.get(uid) ?? uid,
  }));
  const mentions = mentionTargets.map((t) => `@${t.displayName}`);

  const { message, latestMessageSeq } = await insertSessionMessageWithSeqTx(tx, {
    sessionId: groupSessionId,
    authorType: 'system',
    authorUserId: params.actorUserId ?? null,
    authorDisplayName:
      params.actorDisplayName ?? tLocale(locale, 'TBoat System', 'TBoat 系统'),
    messageKind: 'status_transition',
    content: params.content,
    compactSummary: params.compactSummary ?? params.content.slice(0, 300),
    mentions,
    mentionedUserIds,
    mentionTargets,
    transitionPayload: params.transitionPayload,
    metadata: {
      requirementId: params.reqRow.id,
      requirementCode: params.reqRow.code,
      transitionKind: params.transitionPayload.transitionKind,
    },
  });

  const serialized = serializeMessage(message);
  fx.publishSessionEvent(groupSessionId, {
    kind: 'message_created',
    message: serialized,
  });
  // Status transitions never auto-trigger private AI triage (`mentionedMe: false`)
  fx.publishGroupMessageWs({
    teamId: params.reqRow.teamId,
    requirementId: params.reqRow.id,
    requirementCode: params.reqRow.code,
    groupSessionId,
    message: serialized,
    memberUserIds,
    mentionedUserIds: [],
    isUpdate: false,
  });

  return { message: serialized, groupSessionId, latestMessageSeq };
}

/**
 * Posts an interactive `workflow_card` message (handoff / task_dispatch / rework /
 * contract_change) into the requirement group chat, targeting assignee `userId`s
 * for private mention triage on Desktop.
 */
export async function postRequirementWorkflowCardTx(
  tx: DbTransaction,
  fx: WorkflowEffects,
  params: {
    reqRow: RequirementLike;
    stages?: ReadonlyArray<StageLike>;
    actorUserId: string;
    actorDisplayName: string;
    cardPayload: WorkflowCardPayload;
    mentionedUserIds: string[];
    content: string;
    compactSummary?: string;
    locale?: Locale;
  },
): Promise<{ message: Message; groupSessionId: string; latestMessageSeq: number }> {
  const locale =
    params.locale ??
    inferLocaleFromRequirementContent(params.reqRow, params.stages ?? []);
  const { groupSessionId, memberUserIds } = await ensureRequirementGroupSessionTx(
    tx,
    fx,
    {
      reqRow: params.reqRow,
      stages: params.stages,
      locale,
    },
  );

  const mentionedUserIds = Array.from(
    new Set(params.mentionedUserIds.filter(Boolean)),
  );
  const nameMap = await loadUserDisplayNameMap(tx, [
    ...mentionedUserIds,
    ...params.cardPayload.targetUserIds,
  ]);
  const targetDisplayNames =
    params.cardPayload.targetDisplayNames.length > 0
      ? params.cardPayload.targetDisplayNames
      : params.cardPayload.targetUserIds.map((id) => nameMap.get(id) ?? id);

  const normalizedPayload: WorkflowCardPayload = {
    ...params.cardPayload,
    stageRecipientStatuses: getStageRecipientStatuses(params.cardPayload, params.stages ?? []),
    targetDisplayNames,
  };

  const mentionTargets: MessageMentionTarget[] = mentionedUserIds.map((uid) => ({
    kind: 'user',
    userId: uid,
    displayName: nameMap.get(uid) ?? uid,
  }));
  const mentions = mentionTargets.map((t) => `@${t.displayName}`);

  const { message, latestMessageSeq } = await insertSessionMessageWithSeqTx(tx, {
    sessionId: groupSessionId,
    authorType: 'system',
    authorUserId: params.actorUserId,
    authorDisplayName: params.actorDisplayName,
    messageKind: 'workflow_card',
    content: params.content,
    compactSummary:
      params.compactSummary ??
      normalizedPayload.markdownSummary ??
      params.content.slice(0, 300),
    mentions,
    mentionedUserIds,
    mentionTargets,
    cardPayload: normalizedPayload,
    metadata: {
      requirementId: params.reqRow.id,
      requirementCode: params.reqRow.code,
      cardKind: normalizedPayload.cardKind,
      handoffId: normalizedPayload.handoffId ?? null,
    },
  });

  const serialized = serializeMessage(message);
  fx.publishSessionEvent(groupSessionId, {
    kind: 'message_created',
    message: serialized,
  });
  fx.publishGroupMessageWs({
    teamId: params.reqRow.teamId,
    requirementId: params.reqRow.id,
    requirementCode: params.reqRow.code,
    groupSessionId,
    message: serialized,
    memberUserIds,
    mentionedUserIds,
    isUpdate: false,
  });

  return { message: serialized, groupSessionId, latestMessageSeq };
}

/**
 * Updates `card_payload.status` in place for matching workflow cards in the
 * requirement group chat and emits `message_updated` (SSE) +
 * `requirement_group_message(isUpdate: true)` (WS) post-commit.
 */
export async function updateWorkflowCardsStatusTx(
  tx: DbTransaction,
  fx: WorkflowEffects,
  params: {
    reqRow: RequirementLike;
    groupSessionId: string;
    match: {
      messageId?: string;
      handoffId?: string;
      toStageId?: string;
      cardKinds?: WorkflowCardKind[];
      onlyOpen?: boolean;
    };
    nextStatus: WorkflowCardStatus;
    recipientStatuses?: Record<string, WorkflowCardStatus>;
    stageRecipientStatuses?: WorkflowCardPayload['stageRecipientStatuses'];
    resolvedCount?: number;
    totalRecipients?: number;
    resolvedByUserId?: string | null;
    resolvedByDisplayName?: string | null;
    appliedSessionId?: string | null;
    resolutionNote?: string | null;
    now?: Date;
  },
): Promise<Message[]> {
  const now = params.now ?? new Date();
  const conditions = [
    eq(messages.sessionId, params.groupSessionId),
    eq(messages.messageKind, 'workflow_card'),
  ];
  if (params.match.messageId) {
    conditions.push(eq(messages.id, params.match.messageId));
  }
  if (params.match.handoffId) {
    conditions.push(
      sql`${messages.cardPayload}->>'handoffId' = ${params.match.handoffId}`,
    );
  }
  if (params.match.toStageId) {
    conditions.push(
      sql`(${messages.cardPayload}->>'toStageId' = ${params.match.toStageId} OR (${messages.cardPayload}->'toStageIds') @> to_jsonb(ARRAY[${params.match.toStageId}]::text[]))`,
    );
  }

  const rows = await tx
    .select()
    .from(messages)
    .where(and(...conditions))
    .orderBy(asc(messages.seq));

  if (rows.length === 0) return [];

  const kindFilter = params.match.cardKinds
    ? new Set(params.match.cardKinds)
    : null;
  const openSet = new Set<WorkflowCardStatus>(['pending', 'in_progress']);
  const memberUserIds = await loadActiveSessionMemberIds(
    tx,
    params.groupSessionId,
  );
  const updatedMessages: Message[] = [];
  const acceptingStageId = params.nextStatus === 'in_progress' && params.match.toStageId;
  const acceptedHandoffIds: string[] = [];

  for (const row of rows) {
    const payload = row.cardPayload;
    if (!payload) continue;
    if (kindFilter && !kindFilter.has(payload.cardKind)) continue;
    if (params.match.onlyOpen && !openSet.has(payload.status)) continue;

    // A parallel stage may have already moved this shared card to in_progress.
    if (acceptingStageId && payload.cardKind === 'handoff') {
      const id = payload.handoffIdsByStage?.[acceptingStageId] ?? payload.handoffId;
      if (id) acceptedHandoffIds.push(id);
    }

    const recipientStatusesChanged =
      params.recipientStatuses !== undefined &&
      JSON.stringify(payload.recipientStatuses ?? {}) !==
        JSON.stringify(params.recipientStatuses);
    const stageRecipientsChanged =
      params.stageRecipientStatuses !== undefined &&
      JSON.stringify(payload.stageRecipientStatuses ?? {}) !==
        JSON.stringify(params.stageRecipientStatuses);
    if (
      payload.status === params.nextStatus &&
      !recipientStatusesChanged &&
      !stageRecipientsChanged &&
      (!params.appliedSessionId || payload.appliedSessionId === params.appliedSessionId) &&
      !params.resolutionNote
    ) {
      continue;
    }

    const isTerminal =
      params.nextStatus === 'resolved' || params.nextStatus === 'ignored';
    const nextPayload: WorkflowCardPayload = {
      ...payload,
      status: params.nextStatus,
      ...(params.recipientStatuses !== undefined
        ? { recipientStatuses: params.recipientStatuses }
        : {}),
      ...(params.stageRecipientStatuses !== undefined
        ? { stageRecipientStatuses: params.stageRecipientStatuses }
        : {}),
      ...(params.resolvedCount !== undefined
        ? { resolvedCount: params.resolvedCount }
        : {}),
      ...(params.totalRecipients !== undefined
        ? { totalRecipients: params.totalRecipients }
        : {}),
      ...(params.appliedSessionId
        ? { appliedSessionId: params.appliedSessionId }
        : {}),
      ...(params.resolutionNote
        ? { resolutionNote: params.resolutionNote }
        : {}),
      ...(isTerminal || params.nextStatus === 'in_progress'
        ? {
            resolvedByUserId:
              params.resolvedByUserId ?? payload.resolvedByUserId ?? null,
            resolvedByDisplayName:
              params.resolvedByDisplayName ??
              payload.resolvedByDisplayName ??
              null,
            resolvedAt: now.toISOString(),
          }
        : {}),
    };

    const [updatedRow] = await tx
      .update(messages)
      .set({
        cardPayload: nextPayload,
        updatedAt: now,
      })
      .where(eq(messages.id, row.id))
      .returning();

    const serialized = serializeMessage(updatedRow);
    updatedMessages.push(serialized);

    fx.publishSessionEvent(params.groupSessionId, {
      kind: 'message_updated',
      message: serialized,
    });
    fx.publishGroupMessageWs({
      teamId: params.reqRow.teamId,
      requirementId: params.reqRow.id,
      requirementCode: params.reqRow.code,
      groupSessionId: params.groupSessionId,
      message: serialized,
      memberUserIds,
      mentionedUserIds: [],
      isUpdate: true,
    });
  }

  if (acceptingStageId && params.resolvedByUserId) {
    await fx.markHandoffsRead(
      params.reqRow.teamId, acceptingStageId, params.resolvedByUserId, acceptedHandoffIds, now,
    );
  }
  return updatedMessages;
}

/**
 * Derives aggregate card status + progress counters from `recipientStatuses`
 * across `targetUserIds`.
 */
export function deriveAggregateCardStatusFromRecipients(
  targetUserIds: ReadonlyArray<string>,
  recipientStatuses: Readonly<Record<string, WorkflowCardStatus>>,
  fallbackStatus: WorkflowCardStatus,
): {
  nextStatus: WorkflowCardStatus;
  resolvedCount: number;
  totalRecipients: number;
} {
  const uniqueTargets = Array.from(new Set(targetUserIds.filter(Boolean)));
  if (uniqueTargets.length === 0) {
    return { nextStatus: fallbackStatus, resolvedCount: 0, totalRecipients: 0 };
  }
  const statuses = uniqueTargets.map((uid) => recipientStatuses[uid] ?? 'pending');
  const totalRecipients = uniqueTargets.length;
  const resolvedCount = statuses.filter(
    (s) => s === 'resolved' || s === 'ignored',
  ).length;

  let nextStatus: WorkflowCardStatus;
  if (statuses.every((s) => s === 'resolved' || s === 'ignored')) {
    nextStatus = statuses.every((s) => s === 'ignored') ? 'ignored' : 'resolved';
  } else if (statuses.some((s) => s === 'in_progress' || s === 'resolved')) {
    nextStatus = 'in_progress';
  } else {
    nextStatus = 'pending';
  }

  return { nextStatus, resolvedCount, totalRecipients };
}

/** Capture assignment at dispatch time. Existing cards use their saved recipients and stage list. */
export function getStageRecipientStatuses(
  card: WorkflowCardPayload,
  stages: ReadonlyArray<Pick<StageLike, 'id' | 'assigneeUserId' | 'assigneeUserIds'>>,
): NonNullable<WorkflowCardPayload['stageRecipientStatuses']> {
  if (card.stageRecipientStatuses) return card.stageRecipientStatuses;
  const ids = card.toStageIds?.length ? card.toStageIds : card.toStageId ? [card.toStageId] : [];
  const result: NonNullable<WorkflowCardPayload['stageRecipientStatuses']> = {};
  for (const id of ids) {
    const users = ids.length === 1
      ? card.targetUserIds
      : getStageAssigneeIds(stages.find((s) => s.id === id)).filter((uid) => card.targetUserIds.includes(uid));
    result[id] = Object.fromEntries(
      users.map((uid) => [uid, card.recipientStatuses?.[uid] ?? 'pending']),
    );
  }
  return result;
}

/** Apply a decision to one stage, then roll up first by person and then by card. */
export function updateCardStageRecipients(
  card: WorkflowCardPayload,
  statuses: NonNullable<WorkflowCardPayload['stageRecipientStatuses']>,
  stageId: string | null,
  userIds: string[],
  outcome: WorkflowCardStatus,
) {
  const stageRecipientStatuses = { ...statuses };
  const recipientStatuses = { ...card.recipientStatuses };
  let changedRecipientStatus = false;
  if (stageId) {
    const stageStatuses = { ...statuses[stageId] };
    stageRecipientStatuses[stageId] = stageStatuses;
    for (const uid of userIds) {
      const prev = stageStatuses[uid];
      if (!prev || prev === 'resolved' || prev === 'ignored' || prev === outcome) continue;
      stageStatuses[uid] = outcome;
      changedRecipientStatus = true;
      const userStages = Object.entries(stageRecipientStatuses)
        .filter(([, recipients]) => Object.hasOwn(recipients, uid))
        .map(([id, recipients]) => [id, recipients[uid]] as const);
      recipientStatuses[uid] = deriveAggregateCardStatusFromRecipients(
        userStages.map(([id]) => id), Object.fromEntries(userStages), outcome,
      ).nextStatus;
    }
  }
  return {
    stageRecipientStatuses,
    recipientStatuses,
    changedRecipientStatus,
    ...deriveAggregateCardStatusFromRecipients(card.targetUserIds, recipientStatuses, outcome),
  };
}

/** Close only the specified stage's share of each selected incoming card. */
export async function resolveStageIncomingCardsTx(
  tx: DbTransaction,
  fx: WorkflowEffects,
  params: {
    reqRow: RequirementLike;
    groupSessionId: string;
    stage: Pick<StageLike, 'id' | 'assigneeUserId' | 'assigneeUserIds'>;
    /** All remaining/current stages of this requirement (used to protect parallel open targets). */
    allStages: ReadonlyArray<
      Pick<StageLike, 'id' | 'status' | 'assigneeUserId' | 'assigneeUserIds'>
    >;
    /** Omitted for a whole-stage operation such as removal. */
    handoffIds?: string[];
    outcome: 'resolved' | 'ignored';
    resolvedByUserId: string;
    resolvedByDisplayName: string;
    now?: Date;
  },
): Promise<Message[]> {
  const now = params.now ?? new Date();
  const handoffIds = params.handoffIds && new Set(params.handoffIds);
  if (handoffIds?.size === 0) return [];
  const openIncomingCards = await tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, params.groupSessionId),
        eq(messages.messageKind, 'workflow_card'),
        sql`(${messages.cardPayload}->>'toStageId' = ${params.stage.id} OR (${messages.cardPayload}->'toStageIds') @> to_jsonb(ARRAY[${params.stage.id}]::text[]))`,
        sql`${messages.cardPayload}->>'status' IN ('pending', 'in_progress')`,
      ),
    )
    .orderBy(asc(messages.seq));

  if (openIncomingCards.length === 0) return [];

  const updatedAll: Message[] = [];
  for (const incoming of openIncomingCards) {
    const card = incoming.cardPayload;
    if (!card) continue;
    const handoffId = card.handoffIdsByStage?.[params.stage.id] ?? card.handoffId;
    if (handoffIds && (!handoffId || !handoffIds.has(handoffId))) continue;

    const statuses = getStageRecipientStatuses(card, [params.stage, ...params.allStages]);
    const recipients = Object.keys(statuses[params.stage.id] ?? {});
    if (card.targetUserIds.length === 0 && params.allStages.some((s) =>
      s.id !== params.stage.id && Object.hasOwn(statuses, s.id) &&
      s.status !== 'done' && s.status !== 'skipped'
    )) continue;
    const update = updateCardStageRecipients(
      card, statuses, params.stage.id, recipients, params.outcome,
    );
    if (!update.changedRecipientStatus && card.targetUserIds.length > 0) continue;

    const updated = await updateWorkflowCardsStatusTx(tx, fx, {
      reqRow: params.reqRow,
      groupSessionId: params.groupSessionId,
      match: { messageId: incoming.id },
      ...update,
      resolvedByUserId: params.resolvedByUserId,
      resolvedByDisplayName: params.resolvedByDisplayName,
      now,
    });
    updatedAll.push(...updated);
  }

  return updatedAll;
}

/**
 * Renders a compact, AI-ready Markdown snapshot combining mounted requirement
 * details (PRD, stage pipeline, recent handoffs) and chronological group chat
 * timeline (human chat, status transitions, workflow cards, compact bot replies).
 */
export function renderRequirementGroupContextMarkdown(params: {
  requirement: Requirement;
  stages?: ReadonlyArray<RequirementStage>;
  handoffs?: ReadonlyArray<StageHandoff>;
  messages: ReadonlyArray<Message>;
  maxPrdChars?: number;
  maxMessages?: number;
}): string {
  const { requirement } = params;
  const stages = orderStages(params.stages ?? requirement.stages ?? []);
  const handoffs = params.handoffs ?? requirement.latestHandoffs ?? [];
  const maxPrdChars = params.maxPrdChars ?? 8000;
  const maxMessages = params.maxMessages ?? 60;

  const lines: string[] = [];
  lines.push(`# ${requirement.code} ${requirement.title}`);
  lines.push('');
  lines.push(`- **Status**: ${requirement.boardStatus}`);
  lines.push(`- **Priority**: ${requirement.priority}`);
  if (requirement.ownerDisplayName) {
    lines.push(`- **Owner**: ${requirement.ownerDisplayName}`);
  }
  if (requirement.canceledAt) {
    lines.push(
      `- **Canceled**: ${requirement.canceledAt}${requirement.canceledReason ? ` (${requirement.canceledReason})` : ''}`,
    );
  }

  if (stages.length > 0) {
    lines.push('');
    lines.push('## Stage Pipeline');
    for (const s of stages) {
      const assigneeNames =
        s.assignees && s.assignees.length > 0
          ? s.assignees.map((a) => `@${a.displayName}`).join(', ')
          : s.assigneeDisplayName
            ? `@${s.assigneeDisplayName}`
            : '';
      const assignee = assigneeNames ? ` (${assigneeNames})` : '';
      const blockedNote =
        s.status === 'blocked' && s.blockedReason
          ? ` — blocked: ${s.blockedReason}`
          : '';
      lines.push(
        `- ${s.position + 1}. **${s.name}** [${s.status}]${assignee}${blockedNote}`,
      );
    }
  }

  const trimmedPrd = (requirement.prdContent ?? '').trim();
  if (trimmedPrd) {
    lines.push('');
    lines.push('## PRD');
    lines.push(
      trimmedPrd.length > maxPrdChars
        ? `${trimmedPrd.slice(0, maxPrdChars)}\n...(truncated)`
        : trimmedPrd,
    );
  }

  if (requirement.prdLinks.length > 0) {
    lines.push('');
    lines.push('## Reference Links');
    for (const link of requirement.prdLinks) {
      lines.push(`- [${link.title}](${link.url})`);
    }
  }

  if (handoffs.length > 0) {
    lines.push('');
    lines.push('## Recent Handoffs & Dispatches');
    for (const h of handoffs.slice(0, 12)) {
      const fromLabel = h.fromStageName ?? h.fromStageId;
      const toLabel = h.toStageName ?? h.toStageId ?? 'All';
      const statusTag = h.dispatchStatus ? ` · ${h.dispatchStatus}` : '';
      lines.push(
        `- **${fromLabel} → ${toLabel}** (${h.handoffKind} v${h.version}${statusTag}, by ${h.confirmedByDisplayName ?? h.confirmedByUserId}): ${h.markdownContent.replace(/\s+/g, ' ').trim().slice(0, 320)}`,
      );
    }
  }

  const tailMessages = params.messages.slice(-maxMessages);
  if (tailMessages.length > 0) {
    lines.push('');
    lines.push('## Requirement Group Chat Timeline');
    for (const m of tailMessages) {
      const seqLabel = m.seq !== undefined ? `#${m.seq}` : '#?';
      const kind = m.messageKind ?? 'chat';
      const author =
        m.authorDisplayName ??
        m.invokedByDisplayName ??
        m.authorType ??
        'system';

      if (kind === 'workflow_card' && m.cardPayload) {
        const c = m.cardPayload;
        const targets =
          c.targetDisplayNames.length > 0
            ? ` → ${c.targetDisplayNames.map((n) => `@${n}`).join(', ')}`
            : '';
        const body = (c.markdownSummary || c.markdownContent || m.content)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 500);
        lines.push(
          `- [${seqLabel} CARD:${c.cardKind}/${c.status}] ${author} (${c.fromStageName ?? ''} → ${c.toStageName ?? 'All'}${targets}): ${body}`,
        );
      } else if (kind === 'status_transition') {
        lines.push(
          `- [${seqLabel} TRANSITION] ${m.content.replace(/\s+/g, ' ').trim().slice(0, 300)}`,
        );
      } else if (kind === 'bot_reply') {
        const text = (m.compactSummary || m.content)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 600);
        const actionsCount = m.botAction?.actions?.length ?? 0;
        const actionSuffix =
          actionsCount > 0 ? ` [actions: ${actionsCount}]` : '';
        lines.push(
          `- [${seqLabel} BOT] ${author} (via ${m.invokedByDisplayName ?? 'user'}): ${text}${actionSuffix}`,
        );
      } else {
        const text = (m.compactSummary || m.content)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 600);
        lines.push(`- [${seqLabel} ${kind.toUpperCase()}] ${author}: ${text}`);
      }
    }
  }

  return lines.join('\n').trim();
}

// ============================================================
// Zero-LLM Hybrid Group-Chat Search (Progressive Disclosure)
// ============================================================

const SEARCH_MAX_CANDIDATES = 500;
const SEARCH_SNIPPET_MAX_CHARS = 180;

function tokenizeSearchQuery(query: string): {
  fullQueryLower: string;
  wholeTokens: string[];
  cjkBigrams: string[];
} {
  const fullQueryLower = query.trim().toLowerCase();
  if (!fullQueryLower) {
    return { fullQueryLower: '', wholeTokens: [], cjkBigrams: [] };
  }

  const rawParts = fullQueryLower
    .split(/[\s,，。;；、/\\|:：()（）\[\]【】"'`!?！？]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const wholeTokens = Array.from(new Set(rawParts)).slice(0, 16);

  const cjkBigramsSet = new Set<string>();
  const cjkRuns = fullQueryLower.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      const chars = Array.from(run);
      for (let i = 0; i + 1 < chars.length; i += 1) {
        cjkBigramsSet.add(`${chars[i]}${chars[i + 1]}`);
        if (cjkBigramsSet.size >= 24) break;
      }
      if (cjkBigramsSet.size >= 24) break;
    }
  }

  return {
    fullQueryLower,
    wholeTokens,
    cjkBigrams: Array.from(cjkBigramsSet),
  };
}

function normalizeWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function buildCompactSearchSnippet(
  rawText: string,
  orderedMatchTerms: ReadonlyArray<string>,
  maxChars = SEARCH_SNIPPET_MAX_CHARS,
): string {
  const text = normalizeWhitespace(rawText);
  if (text.length <= maxChars) return text;

  const lower = text.toLowerCase();
  let matchIdx = -1;
  for (const term of orderedMatchTerms) {
    if (!term) continue;
    const idx = lower.indexOf(term);
    if (idx !== -1) {
      matchIdx = idx;
      break;
    }
  }

  if (matchIdx === -1) {
    return `${text.slice(0, maxChars - 3).trimEnd()}...`;
  }

  const lead = 48;
  let start = Math.max(0, matchIdx - lead);
  const needsPrefix = start > 0;
  const availableAfterPrefix = maxChars - (needsPrefix ? 3 : 0);
  let end = Math.min(text.length, start + availableAfterPrefix);
  const needsSuffix = end < text.length;
  if (needsSuffix) {
    end = Math.min(text.length, start + availableAfterPrefix - 3);
  }
  if (end === text.length && text.length > maxChars) {
    start = Math.max(0, text.length - (maxChars - 3));
  }

  const prefix = start > 0 ? '...' : '';
  const suffix = end < text.length ? '...' : '';
  const body = text.slice(start, end).trim();
  const combined = `${prefix}${body}${suffix}`;
  return combined.length <= maxChars
    ? combined
    : `${combined.slice(0, maxChars - 3).trimEnd()}...`;
}

function extractSearchableParts(row: typeof messages.$inferSelect): {
  primaryMeta: string;
  displayBody: string;
  docText: string;
} {
  const card = row.cardPayload;
  const transition = row.transitionPayload;
  const botAction = row.botAction;

  const metaParts: string[] = [];
  if (row.authorDisplayName) metaParts.push(row.authorDisplayName);
  if (row.invokedByDisplayName) metaParts.push(row.invokedByDisplayName);
  if (card) {
    metaParts.push(card.cardKind);
    if (card.title) metaParts.push(card.title);
    if (card.fromStageName) metaParts.push(card.fromStageName);
    if (card.toStageName) metaParts.push(card.toStageName);
    if (card.targetDisplayNames?.length) {
      metaParts.push(card.targetDisplayNames.join(' '));
    }
    if (card.gitRefs?.length) {
      for (const ref of card.gitRefs.slice(0, 8)) {
        metaParts.push(ref.branch);
        if (ref.changedFiles?.length) {
          metaParts.push(ref.changedFiles.slice(0, 12).join(' '));
        }
      }
    }
  }
  if (transition) {
    metaParts.push(transition.transitionKind);
    if (transition.stageName) metaParts.push(transition.stageName);
    if (transition.command) metaParts.push(transition.command);
  }
  if (botAction?.actions?.length) {
    for (const act of botAction.actions.slice(0, 6)) {
      metaParts.push(act.summary);
      if (act.sessionTitle) metaParts.push(act.sessionTitle);
      if (act.stageName) metaParts.push(act.stageName);
    }
  }

  const primaryMeta = normalizeWhitespace(metaParts.join(' '));
  let displayBody = '';
  if (card) {
    const titlePrefix = card.title ? `${card.title}: ` : '';
    const detail = card.markdownContent || card.markdownSummary || row.content;
    displayBody = `${titlePrefix}${detail}`;
  } else if (transition?.summary) {
    displayBody = transition.summary;
  } else if (row.messageKind === 'bot_reply') {
    displayBody = row.content || row.compactSummary || '';
  } else {
    displayBody = row.content || row.compactSummary || '';
  }

  const docText = normalizeWhitespace(`${primaryMeta}\n${displayBody}`).slice(
    0,
    1800,
  );
  return { primaryMeta, displayBody, docText };
}

export interface SearchRequirementGroupMessagesInput {
  teamId: string;
  requirementId: string;
  query?: string;
  kinds?: MessageKind[];
  cardKinds?: WorkflowCardKind[];
  author?: string;
  limit?: number;
  locale?: Locale;
}

/**
 * Zero-LLM hybrid lexical + local 384d semantic search over a requirement's
 * group chat messages. Enforces team ownership of the requirement and returns
 * compact <=180-char snippets so callers can progressively disclose full
 * message windows on demand.
 */
export async function searchRequirementGroupMessages(
  db: DbExecutor,
  params: SearchRequirementGroupMessagesInput,
): Promise<SearchRequirementGroupResponse> {
  const locale = params.locale ?? DEFAULT_LOCALE;
  const limit = Math.min(Math.max(params.limit ?? 8, 1), 20);

  const [reqRow] = await db
    .select({
      id: requirements.id,
      teamId: requirements.teamId,
      code: requirements.code,
      title: requirements.title,
      groupSessionId: requirements.groupSessionId,
    })
    .from(requirements)
    .where(
      and(
        eq(requirements.id, params.requirementId),
        eq(requirements.teamId, params.teamId),
      ),
    )
    .limit(1);

  if (!reqRow) {
    throw new AppError(
      404,
      'requirement_not_found',
      tLocale(locale, 'Requirement not found', '需求不存在'),
    );
  }

  if (!reqRow.groupSessionId) {
    return {
      requirementId: reqRow.id,
      requirementCode: reqRow.code,
      groupSessionId: '',
      totalMessages: 0,
      latestMessageSeq: 0,
      hits: [],
    };
  }

  const [[groupSessionRow], [countRow]] = await Promise.all([
    db
      .select({
        id: sessions.id,
        latestMessageSeq: sessions.latestMessageSeq,
      })
      .from(sessions)
      .where(eq(sessions.id, reqRow.groupSessionId))
      .limit(1),
    db
      .select({ cnt: sql<number>`count(*)::int` })
      .from(messages)
      .where(eq(messages.sessionId, reqRow.groupSessionId)),
  ]);

  const totalMessages = Number(countRow?.cnt ?? 0);
  const latestMessageSeq = Number(groupSessionRow?.latestMessageSeq ?? 0);
  if (totalMessages === 0) {
    return {
      requirementId: reqRow.id,
      requirementCode: reqRow.code,
      groupSessionId: reqRow.groupSessionId,
      totalMessages: 0,
      latestMessageSeq,
      hits: [],
    };
  }

  const conditions = [eq(messages.sessionId, reqRow.groupSessionId)];
  const kindsFilter = params.kinds && params.kinds.length > 0 ? params.kinds : null;
  const cardKindsFilter =
    params.cardKinds && params.cardKinds.length > 0 ? params.cardKinds : null;

  if (cardKindsFilter) {
    if (kindsFilter && !kindsFilter.includes('workflow_card')) {
      return {
        requirementId: reqRow.id,
        requirementCode: reqRow.code,
        groupSessionId: reqRow.groupSessionId,
        totalMessages,
        latestMessageSeq,
        hits: [],
      };
    }
    conditions.push(eq(messages.messageKind, 'workflow_card'));
  } else if (kindsFilter) {
    conditions.push(inArray(messages.messageKind, kindsFilter));
  }

  const rawRows = await db
    .select()
    .from(messages)
    .where(and(...conditions))
    .orderBy(desc(messages.seq), desc(messages.createdAt))
    .limit(SEARCH_MAX_CANDIDATES);

  const authorNeedle = params.author?.trim().toLowerCase() ?? '';
  const cardKindSet = cardKindsFilter ? new Set(cardKindsFilter) : null;

  const candidates = rawRows.filter((row) => {
    if (cardKindSet) {
      const ck = row.cardPayload?.cardKind;
      if (!ck || !cardKindSet.has(ck)) return false;
    }
    if (authorNeedle) {
      const displayMatch = (row.authorDisplayName ?? '')
        .toLowerCase()
        .includes(authorNeedle);
      const invokerMatch = (row.invokedByDisplayName ?? '')
        .toLowerCase()
        .includes(authorNeedle);
      const idMatch =
        row.authorUserId?.toLowerCase() === authorNeedle ||
        row.invokedByUserId?.toLowerCase() === authorNeedle;
      if (!displayMatch && !invokerMatch && !idMatch) return false;
    }
    return true;
  });

  if (candidates.length === 0) {
    return {
      requirementId: reqRow.id,
      requirementCode: reqRow.code,
      groupSessionId: reqRow.groupSessionId,
      totalMessages,
      latestMessageSeq,
      hits: [],
    };
  }

  const trimmedQuery = (params.query ?? '').trim();

  // Mode 1: Empty query -> return latest filtered items (newest seq first)
  if (!trimmedQuery) {
    const reasonsBase: string[] = ['recent'];
    if (kindsFilter) reasonsBase.push('kind_filter');
    if (cardKindsFilter) reasonsBase.push('card_kind_filter');
    if (authorNeedle) reasonsBase.push('author_filter');

    const hits: RequirementGroupSearchHit[] = candidates
      .slice(0, limit)
      .map((row, idx) => {
        const { displayBody } = extractSearchableParts(row);
        const preferred =
          row.cardPayload?.markdownSummary ||
          row.transitionPayload?.summary ||
          row.compactSummary ||
          displayBody;
        const snippet = buildCompactSearchSnippet(
          row.cardPayload?.title
            ? `${row.cardPayload.title} — ${preferred}`
            : preferred,
          [],
        );
        return {
          messageId: row.id,
          seq: row.seq,
          messageKind: row.messageKind ?? 'chat',
          cardKind: row.cardPayload?.cardKind ?? null,
          cardStatus: row.cardPayload?.status ?? null,
          authorType: row.authorType,
          authorDisplayName: row.authorDisplayName ?? null,
          createdAt: row.createdAt.toISOString(),
          snippet,
          score: Number(Math.max(0.01, 1 - idx * 0.01).toFixed(4)),
          matchReasons: [...reasonsBase],
        };
      });

    return {
      requirementId: reqRow.id,
      requirementCode: reqRow.code,
      groupSessionId: reqRow.groupSessionId,
      totalMessages,
      latestMessageSeq,
      hits,
    };
  }

  // Mode 2: Hybrid lexical + local 384d semantic scoring
  const { fullQueryLower, wholeTokens, cjkBigrams } =
    tokenizeSearchQuery(trimmedQuery);
  const extracted = candidates.map((row) => ({
    row,
    ...extractSearchableParts(row),
  }));

  const provider = getEmbeddingProvider();
  const [queryVec, ...docVecs] = await provider.embedBatch([
    trimmedQuery,
    ...extracted.map((e) => e.docText),
  ]);

  const scored: Array<{ hit: RequirementGroupSearchHit; sortSeq: number }> = [];

  for (let i = 0; i < extracted.length; i += 1) {
    const { row, primaryMeta, displayBody } = extracted[i];
    const metaLower = primaryMeta.toLowerCase();
    const bodyLower = displayBody.toLowerCase();
    const combinedLower = `${metaLower} ${bodyLower}`;

    let lexicalScore = 0;
    const matchReasons: string[] = [];
    const matchedTerms: string[] = [];

    if (fullQueryLower.length >= 2) {
      if (metaLower.includes(fullQueryLower)) {
        lexicalScore += 0.45;
        matchReasons.push('exact_title_match');
        matchedTerms.push(fullQueryLower);
      } else if (bodyLower.includes(fullQueryLower)) {
        lexicalScore += 0.35;
        matchReasons.push('exact_phrase');
        matchedTerms.push(fullQueryLower);
      }
    }

    if (wholeTokens.length > 0) {
      let tokenHits = 0;
      let metaHits = 0;
      for (const tok of wholeTokens) {
        const inMeta = metaLower.includes(tok);
        const inBody = bodyLower.includes(tok);
        if (inMeta || inBody) {
          tokenHits += 1;
          matchedTerms.push(tok);
          if (inMeta) metaHits += 1;
        }
      }
      if (tokenHits > 0) {
        lexicalScore += 0.4 * (tokenHits / wholeTokens.length);
        matchReasons.push('token_match');
      }
      if (metaHits > 0) {
        lexicalScore += 0.15 * (metaHits / wholeTokens.length);
        matchReasons.push('metadata_match');
      }
    }

    if (cjkBigrams.length > 0) {
      let bigramHits = 0;
      for (const bg of cjkBigrams) {
        if (combinedLower.includes(bg)) {
          bigramHits += 1;
          matchedTerms.push(bg);
        }
      }
      if (bigramHits > 0) {
        lexicalScore += 0.22 * (bigramHits / cjkBigrams.length);
        if (!matchReasons.includes('token_match')) {
          matchReasons.push('cjk_overlap');
        }
      }
    }

    lexicalScore = Math.min(1, lexicalScore);

    const semanticScore = Math.max(0, cosineSimilarity(queryVec, docVecs[i] ?? []));
    if (semanticScore >= 0.25) {
      matchReasons.push('semantic_match');
    }

    // Filter out unrelated noise
    if (lexicalScore === 0 && semanticScore < 0.18) {
      continue;
    }

    const kind = row.messageKind ?? 'chat';
    let structuralBoost = 0;
    if (kind === 'workflow_card') {
      structuralBoost = 0.08;
      matchReasons.push('workflow_card');
    } else if (kind === 'status_transition') {
      structuralBoost = 0.04;
      matchReasons.push('status_transition');
    }

    const recencyTiebreaker =
      latestMessageSeq > 0 ? 0.03 * (row.seq / latestMessageSeq) : 0;

    const totalScore = Number(
      (
        0.55 * lexicalScore +
        0.35 * semanticScore +
        structuralBoost +
        recencyTiebreaker
      ).toFixed(4),
    );

    // Order terms longest-first so snippet centers on the strongest matched phrase
    const snippetTerms = Array.from(new Set(matchedTerms)).sort(
      (a, b) => b.length - a.length,
    );
    const snippet = buildCompactSearchSnippet(displayBody, snippetTerms);

    scored.push({
      sortSeq: row.seq,
      hit: {
        messageId: row.id,
        seq: row.seq,
        messageKind: kind,
        cardKind: row.cardPayload?.cardKind ?? null,
        cardStatus: row.cardPayload?.status ?? null,
        authorType: row.authorType,
        authorDisplayName: row.authorDisplayName ?? null,
        createdAt: row.createdAt.toISOString(),
        snippet,
        score: totalScore,
        matchReasons: Array.from(new Set(matchReasons)),
      },
    });
  }

  scored.sort((a, b) => {
    if (b.hit.score !== a.hit.score) return b.hit.score - a.hit.score;
    return b.sortSeq - a.sortSeq;
  });

  return {
    requirementId: reqRow.id,
    requirementCode: reqRow.code,
    groupSessionId: reqRow.groupSessionId,
    totalMessages,
    latestMessageSeq,
    hits: scored.slice(0, limit).map((s) => s.hit),
  };
}
