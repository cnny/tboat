import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  normalizeLocale,
  type RequirementGroupContextResponse,
  type RequirementNotification
} from '@tboat/protocol'
import type {
  AppSettings,
  ExecuteMentionTriageActionInput,
  ExecuteMentionTriageActionResult,
  LocalSessionSummary,
  MentionTriageActionKind,
  MentionTriageEvent,
  MentionTriageRecord,
  MentionTriageSuggestedAction,
  Project,
  RequirementBotEffectEvent,
  TriggerMentionTriageInput
} from '../../shared/types.js'
import type {
  FastUtilityTurnInput,
  FastUtilityTurnResult,
  ForkedRequirementTriageTurnInput,
  ForkedRequirementTriageTurnResult
} from '../agents/engine.js'
import { tMain } from '../i18n.js'
import { normalizeSpaceKey, type SpaceManager } from '../spaces/manager.js'
import {
  extractJsonObject,
  formatRequirementGroupContextDelta,
  type RequirementGroupMessageLike
} from './group-context.js'

const STORE_FILENAME = 'mention-triage.json'
const MAX_STORED_RECORDS = 500
const MAX_RECORD_AGE_MS = 30 * 24 * 60 * 60 * 1000
const TRIAGE_TIMEOUT_MS = 15_000

function buildStaticTriageSystemPrompt(locale: string): string {
  const isZh = locale.toLowerCase().startsWith('zh')
  return [
    'You are a private local engineering triage assistant for the mentioned developer in TBoat.',
    'Analyze the incoming requirement workflow card / mention and propose 2 to 4 concrete, directly executable follow-up option tabs.',
    isZh
      ? 'Write ALL human-facing text (summary, impactAssessment, keyPoints, label, description, prompt, replyText) in concise Simplified Chinese.'
      : 'Write ALL human-facing text in concise English.',
    'Return ONLY valid JSON (no prose outside JSON, no tool calls) matching:',
    '{"summary":"1-2 sentences","impactAssessment":"scope/risk in 1 sentence","keyPoints":["bullet 1","bullet 2"],"urgency":"high"|"medium"|"low","suggestedActions":[{"id":"opt-1","kind":"dispatch_to_session"|"open_new_session_modal"|"start_stage_and_run"|"post_group_reply"|"acknowledge_or_ignore","label":"short tab label <=18 chars","description":"1 concise sentence","primary":true,"payload":{"sessionId":"<existing sessionId or null>","stageId":"<stageId or null>","recommendedProjectId":"<projectId or null>","suggestedTitle":"<short title or null>","prompt":"<concrete coding/analysis prompt for AI or null>","replyText":"<short reply to post in group chat or null>","cardAction":"apply"|"ignore"|"resolve"|null}}]}',
    'Rules:',
    '- Only use sessionId values from Existing Local Sessions, and recommendedProjectId values from Local Projects.',
    '- If an existing session already matches the target stage, prefer dispatch_to_session as the primary option.',
    '- Include an open_new_session_modal option if the task may belong to a separate repo/thread, plus a quick reply or acknowledge/ignore option.'
  ].join('\n')
}

const VALID_ACTION_KINDS = new Set<MentionTriageActionKind>([
  'dispatch_to_session',
  'open_new_session_modal',
  'start_stage_and_run',
  'post_group_reply',
  'acknowledge_or_ignore'
])

export function buildMentionTriageKey(
  requirementId: string,
  messageId: string,
  userId: string
): string {
  return `${requirementId}::${messageId}::${userId}`
}

export const FORMAL_WORKFLOW_TRIAGE_CARD_KINDS = new Set<MentionTriageRecord['cardKind']>([
  'task_dispatch',
  'rework',
  'contract_change',
  'handoff'
])

export function isFormalWorkflowCardKind(
  kind: unknown
): kind is 'task_dispatch' | 'rework' | 'contract_change' | 'handoff' {
  return (
    typeof kind === 'string' &&
    FORMAL_WORKFLOW_TRIAGE_CARD_KINDS.has(kind as MentionTriageRecord['cardKind'])
  )
}

export function resolveCardKindFromMessage(
  msg: Pick<RequirementGroupMessageLike, 'messageKind' | 'cardPayload'>
): MentionTriageRecord['cardKind'] {
  const ck = msg.cardPayload?.cardKind
  if (isFormalWorkflowCardKind(ck)) {
    return ck
  }
  return 'mention'
}

/**
 * Pure gating rule matching the locked cross-layer contract:
 * - ONLY formal system workflow cards (`task_dispatch`, `rework`, `contract_change`, `handoff`)
 *   may trigger private AI triage; plain human chat `@mention` messages NEVER trigger AI triage.
 * - Never trigger on `isUpdate: true`, `bot_reply`, `status_transition`, or plain `system`/`agent` messages.
 * - All 4 formal workflow card kinds (`task_dispatch | rework | contract_change | handoff`) allow triage
 *   whenever targeted at `currentUserId` — including solo self-handoff cards for solo multi-stage workflows.
 */
export function shouldAutoTriageRequirementMessage(params: {
  message: RequirementGroupMessageLike
  currentUserId: string | null | undefined
  mentionedMe?: boolean
  isUpdate?: boolean
}): boolean {
  const { message, currentUserId, mentionedMe, isUpdate } = params
  if (!currentUserId || isUpdate) return false

  const kind = message.messageKind || (message.authorType === 'system' ? 'system' : 'chat')
  if (kind === 'bot_reply' || kind === 'status_transition') return false
  if (message.authorType === 'agent') return false

  const isCard = kind === 'workflow_card' || Boolean(message.cardPayload)
  if (!isCard) return false

  const cardKind = resolveCardKindFromMessage(message)
  if (!isFormalWorkflowCardKind(cardKind)) return false

  const mentionedIds = new Set<string>([
    ...(Array.isArray(message.mentionedUserIds) ? message.mentionedUserIds : []),
    ...(Array.isArray(message.cardPayload?.targetUserIds) ? message.cardPayload!.targetUserIds! : [])
  ])
  const isTargeted = mentionedMe === true || mentionedIds.has(currentUserId)
  if (!isTargeted) return false

  return true
}

export function buildDeterministicTriageFallback(params: {
  cardKind: MentionTriageRecord['cardKind']
  requirementCode?: string | null
  requirementTitle?: string | null
  stageId?: string | null
  stageName?: string | null
  messageContent: string
  existingSessions: LocalSessionSummary[]
  recommendedProjectId?: string | null
  locale?: string
}): Pick<
  MentionTriageRecord,
  'summary' | 'impactAssessment' | 'keyPoints' | 'urgency' | 'suggestedActions'
> {
  const {
    cardKind,
    requirementCode,
    requirementTitle,
    stageId,
    stageName,
    messageContent,
    existingSessions,
    recommendedProjectId,
    locale
  } = params

  const reqLabel = requirementCode || requirementTitle || ''
  const targetSession =
    existingSessions.find((s) => s.sessionRole !== 'requirement_bot' &&
      (s.requirementStageId ?? null) === (stageId ?? null)) ?? null
  const snippet = messageContent.trim().replace(/\s+/g, ' ').slice(0, 180)
  const urgency: MentionTriageRecord['urgency'] =
    cardKind === 'rework' || cardKind === 'contract_change'
      ? 'high'
      : cardKind === 'task_dispatch' || cardKind === 'handoff'
        ? 'medium'
        : 'low'

  const promptSeed = [
    reqLabel ? `[${reqLabel}${stageName ? ` · ${stageName}` : ''}]` : '',
    messageContent.trim().slice(0, 1500)
  ]
    .filter(Boolean)
    .join('\n\n')

  const normalizedLocale = locale ? normalizeLocale(locale) : undefined

  const actions: MentionTriageSuggestedAction[] = []

  if (targetSession) {
    actions.push({
      id: 'dispatch-existing-session',
      kind: 'dispatch_to_session',
      label: tMain('triage.action.dispatchExisting', { title: targetSession.title }, normalizedLocale),
      description: tMain('triage.action.dispatchExistingDesc', undefined, normalizedLocale),
      primary: true,
      payload: {
        sessionId: targetSession.id,
        sessionTitle: targetSession.title,
        stageId: stageId ?? targetSession.requirementStageId ?? null,
        stageName: stageName ?? null,
        prompt: promptSeed,
        cardAction: cardKind !== 'mention' ? 'apply' : null
      }
    })
  } else if (stageId && cardKind !== 'mention') {
    actions.push({
      id: 'start-stage-and-run',
      kind: 'start_stage_and_run',
      label: tMain('triage.action.startStageAndRun', { stage: stageName || reqLabel }, normalizedLocale),
      description: tMain('triage.action.startStageAndRunDesc', undefined, normalizedLocale),
      primary: true,
      payload: {
        stageId,
        stageName: stageName ?? null,
        recommendedProjectId: recommendedProjectId ?? null,
        suggestedTitle: stageName ? `${stageName} · ${requirementTitle || reqLabel}`.slice(0, 36) : null,
        prompt: promptSeed,
        cardAction: 'apply'
      }
    })
  }

  actions.push({
    id: 'open-new-session',
    kind: 'open_new_session_modal',
    label: tMain('triage.action.openNewSession', undefined, normalizedLocale),
    description: tMain('triage.action.openNewSessionDesc', undefined, normalizedLocale),
    primary: actions.length === 0,
    payload: {
      stageId: stageId ?? null,
      stageName: stageName ?? null,
      recommendedProjectId: recommendedProjectId ?? null,
      suggestedTitle: stageName ? `${stageName} · ${requirementTitle || reqLabel}`.slice(0, 36) : null,
      prompt: promptSeed
    }
  })

  actions.push({
    id: 'post-quick-reply',
    kind: 'post_group_reply',
    label: tMain('triage.action.postReply', undefined, normalizedLocale),
    description: tMain('triage.action.postReplyDesc', undefined, normalizedLocale),
    payload: {
      replyText: tMain('triage.defaultAckReply', undefined, normalizedLocale)
    }
  })

  if (cardKind !== 'mention') {
    actions.push({
      id: 'ignore-card',
      kind: 'acknowledge_or_ignore',
      label: tMain('triage.action.ignoreCard', undefined, normalizedLocale),
      description: tMain('triage.action.ignoreCardDesc', undefined, normalizedLocale),
      payload: {
        stageId: stageId ?? null,
        cardAction: 'ignore'
      }
    })
  } else {
    actions.push({
      id: 'dismiss-mention',
      kind: 'acknowledge_or_ignore',
      label: tMain('triage.action.acknowledge', undefined, normalizedLocale),
      description: tMain('triage.action.acknowledgeDesc', undefined, normalizedLocale),
      payload: {}
    })
  }

  return {
    summary: snippet || tMain('triage.fallbackSummary', undefined, normalizedLocale),
    impactAssessment: tMain(`triage.impact.${cardKind}`, undefined, normalizedLocale),
    keyPoints: snippet ? [snippet] : [],
    urgency,
    suggestedActions: actions
  }
}

export function parseMentionTriageAiResponse(
  rawText: string,
  ctx: {
    existingSessions: LocalSessionSummary[]
    projects: Project[]
    defaultStageId?: string | null
    defaultStageName?: string | null
    cardKind: MentionTriageRecord['cardKind']
  }
): Pick<
  MentionTriageRecord,
  'summary' | 'impactAssessment' | 'keyPoints' | 'urgency' | 'suggestedActions'
> | null {
  const parsed = extractJsonObject(rawText)
  if (!parsed) return null

  const summary =
    typeof parsed.summary === 'string' && parsed.summary.trim()
      ? parsed.summary.trim().slice(0, 400)
      : ''
  if (!summary) return null

  const impactAssessment =
    typeof parsed.impactAssessment === 'string'
      ? parsed.impactAssessment.trim().slice(0, 400)
      : ''
  const keyPoints = Array.isArray(parsed.keyPoints)
    ? parsed.keyPoints
        .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        .map((k) => k.trim().slice(0, 200))
        .slice(0, 4)
    : []
  const urgency: MentionTriageRecord['urgency'] =
    parsed.urgency === 'high' || parsed.urgency === 'medium' || parsed.urgency === 'low'
      ? parsed.urgency
      : 'medium'

  const sessionById = new Map(ctx.existingSessions
    .filter((s) => s.sessionRole !== 'requirement_bot' &&
      (s.requirementStageId ?? null) === (ctx.defaultStageId ?? null))
    .map((s) => [s.id, s]))
  const projectById = new Map(ctx.projects.map((p) => [p.id, p]))
  const rawActions = Array.isArray(parsed.suggestedActions) ? parsed.suggestedActions : []
  const suggestedActions: MentionTriageSuggestedAction[] = []
  const seenIds = new Set<string>()

  for (let i = 0; i < rawActions.length && suggestedActions.length < 4; i++) {
    const raw = rawActions[i]
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    const kind = typeof rec.kind === 'string' ? (rec.kind.trim() as MentionTriageActionKind) : null
    if (!kind || !VALID_ACTION_KINDS.has(kind)) continue

    const label = typeof rec.label === 'string' ? rec.label.trim().slice(0, 60) : ''
    if (!label) continue
    const description =
      typeof rec.description === 'string' ? rec.description.trim().slice(0, 180) : ''
    const rawId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim().slice(0, 48) : `opt-${i + 1}`
    const id = seenIds.has(rawId) ? `${rawId}-${i + 1}` : rawId
    seenIds.add(id)

    const p = (rec.payload && typeof rec.payload === 'object' ? rec.payload : {}) as Record<
      string,
      unknown
    >
    const sessionIdRaw = typeof p.sessionId === 'string' ? p.sessionId.trim() : null
    const validSession = sessionIdRaw ? (sessionById.get(sessionIdRaw) ?? null) : null
    // Never substitute an arbitrary tab for an unavailable or unrelated session.
    const finalKind: MentionTriageActionKind = kind === 'dispatch_to_session' && !validSession
      ? 'open_new_session_modal' : kind
    const resolvedSession = finalKind === 'dispatch_to_session' ? validSession : null

    const projIdRaw =
      typeof p.recommendedProjectId === 'string' ? p.recommendedProjectId.trim() : null
    const validProjectId = projIdRaw && projectById.has(projIdRaw) ? projIdRaw : null

    const cardActionRaw =
      p.cardAction === 'apply' || p.cardAction === 'ignore' || p.cardAction === 'resolve'
        ? p.cardAction
        : null

    if (ctx.cardKind === 'rework' && cardActionRaw === 'resolve') continue
    suggestedActions.push({
      id,
      kind: finalKind,
      label,
      description,
      primary: Boolean(rec.primary) && suggestedActions.length === 0,
      payload: {
        sessionId: resolvedSession?.id ?? null,
        sessionTitle: resolvedSession?.title ?? null,
        stageId: ctx.defaultStageId ?? null,
        stageName: ctx.defaultStageName ?? null,
        recommendedProjectId: validProjectId,
        suggestedTitle:
          typeof p.suggestedTitle === 'string' && p.suggestedTitle.trim()
            ? p.suggestedTitle.trim().slice(0, 48)
            : null,
        prompt:
          typeof p.prompt === 'string' && p.prompt.trim() ? p.prompt.trim().slice(0, 3000) : null,
        replyText:
          typeof p.replyText === 'string' && p.replyText.trim()
            ? p.replyText.trim().slice(0, 1500)
            : null,
        cardAction:
          ctx.cardKind !== 'mention' &&
          (finalKind === 'dispatch_to_session' || finalKind === 'start_stage_and_run')
            ? 'apply'
            : cardActionRaw
      }
    })
  }

  if (suggestedActions.length === 0) return null
  if (!suggestedActions.some((a) => a.primary)) {
    suggestedActions[0]!.primary = true
  }

  return {
    summary,
    impactAssessment,
    keyPoints,
    urgency,
    suggestedActions
  }
}

export interface MentionTriageManagerDeps {
  spaceManager: SpaceManager
  getCurrentUserId: () => string | null
  getSettings: () => AppSettings
  listProjects: () => Promise<Project[]>
  listRequirementSessions: (requirementId: string) => Promise<LocalSessionSummary[]>
  getStageBindings: () => Promise<Record<string, { localProjectId: string | null }>>
  runFastUtilityTurn: (input: FastUtilityTurnInput) => Promise<FastUtilityTurnResult>
  runForkedRequirementTriageTurn?: (
    input: ForkedRequirementTriageTurnInput
  ) => Promise<ForkedRequirementTriageTurnResult>
  fetchRequirementGroupContext?: (
    requirementId: string
  ) => Promise<RequirementGroupContextResponse | null>
  resolveGroupCardAction?: (
    requirementId: string,
    messageId: string,
    payload: { action: 'apply' | 'ignore' | 'resolve'; stageId?: string; sessionId?: string | null; note?: string }
  ) => Promise<{ ok: boolean; error?: string }>
  startStage?: (requirementId: string, stageId: string) => Promise<{ ok: boolean; error?: string }>
  sendToSession?: (
    sessionId: string,
    prompt: string
  ) => Promise<{ ok: boolean; queued?: boolean; error?: string }>
  createAndRunSession?: (params: {
    requirementId: string
    requirementCode?: string | null
    requirementTitle?: string | null
    groupSessionId: string
    stageId?: string | null
    stageName?: string | null
    projectId?: string | null
    title?: string | null
    prompt?: string | null
  }) => Promise<{ ok: boolean; sessionId?: string; error?: string }>
  postGroupReply?: (groupSessionId: string, content: string) => Promise<{ ok: boolean; error?: string }>
  emitTriageEvent: (event: MentionTriageEvent) => void
  emitBotEffect: (effect: RequirementBotEffectEvent) => void
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tmp = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  )
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  await rename(tmp, filePath)
}

export class MentionTriageManager {
  private readonly deps: MentionTriageManagerDeps
  private readonly recordsBySpace = new Map<string, Map<string, MentionTriageRecord>>()
  private readonly loadedSpaces = new Set<string>()
  private queueTail: Promise<unknown> = Promise.resolve()

  constructor(deps: MentionTriageManagerDeps) {
    this.deps = deps
  }

  private resolveSpaceKey(): string {
    return normalizeSpaceKey(
      this.deps.spaceManager.getEnterpriseSpaceKey() ?? this.deps.spaceManager.getActiveSpaceKey()
    )
  }

  private storeFilePath(spaceKey: string): string {
    return path.join(this.deps.spaceManager.getPaths(normalizeSpaceKey(spaceKey)).rootDir, STORE_FILENAME)
  }

  private async ensureSpaceLoaded(spaceKey: string): Promise<Map<string, MentionTriageRecord>> {
    const normalized = normalizeSpaceKey(spaceKey)
    if (this.loadedSpaces.has(normalized)) {
      return this.recordsBySpace.get(normalized)!
    }
    const map = new Map<string, MentionTriageRecord>()
    let prunedLegacy = false
    try {
      const raw = await readFile(this.storeFilePath(normalized), 'utf8')
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        const nowMs = Date.now()
        for (const item of parsed) {
          if (item && typeof item === 'object' && typeof item.key === 'string') {
            const rec = item as MentionTriageRecord
            // Prune legacy plain-mention records (only formal workflow cards support AI triage)
            if (!isFormalWorkflowCardKind(rec.cardKind)) {
              prunedLegacy = true
              continue
            }
            const ageMs = nowMs - Date.parse(rec.updatedAt || rec.createdAt || '')
            if (Number.isFinite(ageMs) && ageMs > MAX_RECORD_AGE_MS) continue
            // Reset crashed 'running' state from prior app close to 'pending'
            if (rec.status === 'running') rec.status = 'pending'
            map.set(rec.key, rec)
          }
        }
      }
    } catch {
      // Fresh store
    }
    this.recordsBySpace.set(normalized, map)
    this.loadedSpaces.add(normalized)
    if (prunedLegacy) {
      await this.persistSpace(normalized).catch(() => undefined)
    }
    return map
  }

  private async persistSpace(spaceKey: string): Promise<void> {
    const normalized = normalizeSpaceKey(spaceKey)
    const map = this.recordsBySpace.get(normalized)
    if (!map) return
    // Prune oldest records beyond cap
    const sorted = Array.from(map.values()).sort((a, b) =>
      (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt)
    )
    const kept = sorted.slice(0, MAX_STORED_RECORDS)
    if (kept.length !== map.size) {
      map.clear()
      for (const r of kept) map.set(r.key, r)
    }
    await atomicWriteJson(this.storeFilePath(normalized), kept).catch(() => undefined)
  }

  private findDuplicateRecord(
    map: Map<string, MentionTriageRecord>,
    params: {
      key: string
      requirementId: string
      userId: string
      handoffId?: string | null
      notificationId?: string | null
    }
  ): MentionTriageRecord | null {
    const direct = map.get(params.key)
    if (direct) return direct
    for (const rec of map.values()) {
      if (rec.userId !== params.userId || rec.requirementId !== params.requirementId) continue
      if (params.handoffId && rec.handoffId && rec.handoffId === params.handoffId) return rec
      if (params.notificationId && rec.notificationId && rec.notificationId === params.notificationId) {
        return rec
      }
    }
    return null
  }

  public async listRecords(options?: {
    requirementId?: string | null
    groupSessionId?: string | null
  }): Promise<MentionTriageRecord[]> {
    const userId = this.deps.getCurrentUserId()
    if (!userId) return []
    const spaceKey = this.resolveSpaceKey()
    const map = await this.ensureSpaceLoaded(spaceKey)
    return Array.from(map.values())
      .filter((r) => {
        if (r.userId !== userId) return false
        if (!isFormalWorkflowCardKind(r.cardKind)) return false
        if (options?.requirementId && r.requirementId !== options.requirementId) return false
        if (options?.groupSessionId && r.groupSessionId !== options.groupSessionId) return false
        return true
      })
      .sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt))
      .map((r) => structuredClone(r))
  }

  public async dismissRecord(key: string): Promise<{ ok: boolean }> {
    const spaceKey = this.resolveSpaceKey()
    const map = await this.ensureSpaceLoaded(spaceKey)
    const rec = map.get(key)
    if (!rec) return { ok: false }
    rec.status = 'dismissed'
    rec.updatedAt = new Date().toISOString()
    await this.persistSpace(spaceKey)
    this.deps.emitTriageEvent({ kind: 'dismissed', record: structuredClone(rec) })
    return { ok: true }
  }

  /**
   * Called when WS `requirement_group_message` or SSE `message_created` arrives.
   * Deduplicates strictly by (requirementId, messageId, userId) + handoffId/notificationId.
   */
  public async ingestIncomingMessage(params: {
    requirementId: string
    requirementCode?: string | null
    requirementTitle?: string | null
    groupSessionId: string
    message: RequirementGroupMessageLike
    mentionedMe?: boolean
    isUpdate?: boolean
  }): Promise<void> {
    const currentUserId = this.deps.getCurrentUserId()
    const cardStatus = params.message.cardPayload?.status
    // Closed-loop cleanup: when a card resolves or is ignored (via WS or SSE update),
    // auto-dismiss any matching local private triage record so `@` badges clear immediately.
    if (
      currentUserId &&
      params.isUpdate &&
      (cardStatus === 'resolved' || cardStatus === 'ignored')
    ) {
      const spaceKey = this.resolveSpaceKey()
      const map = await this.ensureSpaceLoaded(spaceKey)
      const key = buildMentionTriageKey(params.requirementId, params.message.id, currentUserId)
      const existing = this.findDuplicateRecord(map, {
        key,
        requirementId: params.requirementId,
        userId: currentUserId,
        handoffId: params.message.cardPayload?.handoffId ?? null,
        notificationId: params.message.cardPayload?.notificationIds?.[0] ?? null
      })
      if (existing && existing.status !== 'dismissed') {
        existing.status = 'dismissed'
        existing.updatedAt = new Date().toISOString()
        await this.persistSpace(spaceKey)
        this.deps.emitTriageEvent({ kind: 'dismissed', record: structuredClone(existing) })
      }
      return
    }
    if (
      !shouldAutoTriageRequirementMessage({
        message: params.message,
        currentUserId,
        mentionedMe: params.mentionedMe,
        isUpdate: params.isUpdate
      })
    ) {
      return
    }
    const card = params.message.cardPayload
    const targets = card?.toStageIds?.filter((id) =>
      currentUserId && card.stageRecipientStatuses?.[id]?.[currentUserId])
    if (targets && targets.length > 1) return
    const stageId = targets?.[0] ?? card?.toStageId
    const triggerInput: TriggerMentionTriageInput = {
      requirementId: params.requirementId,
      requirementCode: params.requirementCode ?? null,
      requirementTitle: params.requirementTitle ?? null,
      groupSessionId: params.groupSessionId,
      messageId: params.message.id,
      messageSeq: typeof params.message.seq === 'number' ? params.message.seq : null,
      notificationId: card?.notificationIds?.length === 1 ? card.notificationIds[0] : null,
      handoffId: (stageId && card?.handoffIdsByStage?.[stageId]) ?? card?.handoffId ?? null,
      cardKind: resolveCardKindFromMessage(params.message),
      messageContent: card?.markdownContent || card?.markdownSummary || params.message.content,
      stageId: stageId ?? null,
      stageName: (stageId && card?.toStageNames?.[card.toStageIds?.indexOf(stageId) ?? -1])
        ?? card?.toStageName ?? null,
      gitRefs: card?.gitRefs ?? [],
      force: false,
      interactive: false
    }

    // Strict Vendor ToS compliance: NEVER auto-invoke Codex/Antigravity CLI from background WS/SSE events.
    // Record immediately with instant 0-token deterministic suggestedActions; AI enrichment runs only on
    // explicit interactive foreground request from the renderer when the user opens/clicks the mention.
    await this.recordPendingWithDeterministicActions(triggerInput)
  }

  /**
   * Offline catch-up on startup / reconnect / window focus sync:
   * Strict Vendor ToS compliance: NEVER invokes Codex/Antigravity CLI in the background.
   * Records every unprocessed actionable mention as `status: 'pending'` with instant 0-token
   * deterministic suggestedActions ready for immediate use or explicit foreground AI analysis.
   */
  public async ingestSyncBacklog(notifications: readonly RequirementNotification[]): Promise<void> {
    const currentUserId = this.deps.getCurrentUserId()
    if (!currentUserId || notifications.length === 0) return

    const spaceKey = this.resolveSpaceKey()
    const map = await this.ensureSpaceLoaded(spaceKey)

    const actionable = notifications
      .filter((n) => {
        if (n.recipientUserId !== currentUserId) return false
        if (!n.requirementId) return false
        const payload = (n.payload ?? {}) as Record<string, unknown>
        const groupSessionId =
          typeof payload.groupSessionId === 'string' ? payload.groupSessionId : null
        const groupMessageId =
          typeof payload.groupMessageId === 'string' ? payload.groupMessageId : null
        if (!groupSessionId || !groupMessageId) return false
        const isActionableKind =
          n.kind === 'task_dispatched' ||
          n.kind === 'stage_rework' ||
          n.kind === 'contract_change' ||
          n.kind === 'handoff_received'
        if (!isActionableKind) return false
        if (n.actionStatus === 'applied' || n.actionStatus === 'ignored') return false
        const key = buildMentionTriageKey(n.requirementId, groupMessageId, currentUserId)
        const dup = this.findDuplicateRecord(map, {
          key,
          requirementId: n.requirementId,
          userId: currentUserId,
          handoffId: n.handoffId ?? null,
          notificationId: n.id
        })
        return !dup
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))

    for (const notif of actionable) {
      const payload = (notif.payload ?? {}) as Record<string, unknown>
      const groupSessionId = String(payload.groupSessionId)
      const groupMessageId = String(payload.groupMessageId)
      const groupMessageSeq =
        typeof payload.groupMessageSeq === 'number' ? payload.groupMessageSeq : null
      const cardKind: MentionTriageRecord['cardKind'] =
        notif.kind === 'task_dispatched'
          ? 'task_dispatch'
          : notif.kind === 'stage_rework'
            ? 'rework'
            : notif.kind === 'contract_change'
              ? 'contract_change'
              : notif.kind === 'handoff_received'
                ? 'handoff'
                : 'mention'
      if (!isFormalWorkflowCardKind(cardKind)) continue

      const triggerInput: TriggerMentionTriageInput = {
        requirementId: notif.requirementId!,
        requirementCode: notif.requirementCode ?? null,
        requirementTitle: notif.requirementTitle ?? null,
        groupSessionId,
        messageId: groupMessageId,
        messageSeq: groupMessageSeq,
        notificationId: notif.id,
        handoffId: notif.handoffId ?? null,
        cardKind,
        messageContent: notif.body || notif.title,
        stageId: notif.stageId ?? null,
        stageName: notif.stageName ?? null,
        force: false,
        interactive: false
      }

      await this.recordPendingWithDeterministicActions(triggerInput)
    }
  }

  private async recordPendingWithDeterministicActions(
    input: TriggerMentionTriageInput
  ): Promise<MentionTriageRecord | null> {
    if (!isFormalWorkflowCardKind(input.cardKind)) return null
    const userId = this.deps.getCurrentUserId()
    if (!userId) return null
    const spaceKey = this.resolveSpaceKey()
    const map = await this.ensureSpaceLoaded(spaceKey)
    const key = buildMentionTriageKey(input.requirementId, input.messageId, userId)
    const existing = this.findDuplicateRecord(map, {
      key,
      requirementId: input.requirementId,
      userId,
      handoffId: input.handoffId ?? null,
      notificationId: input.notificationId ?? null
    })
    if (existing) return existing

    const [sessions, stageBindings] = await Promise.all([
      this.deps.listRequirementSessions(input.requirementId).catch(() => [] as LocalSessionSummary[]),
      this.deps.getStageBindings().catch(() => ({}) as Record<string, { localProjectId: string | null }>)
    ])
    const existingSessions = sessions.filter((s) =>
      s.sessionRole !== 'requirement_bot' && (s.requirementStageId ?? null) === (input.stageId ?? null))
    const stageBinding = input.stageId ? stageBindings[input.stageId] : undefined
    const recommendedProjectId =
      stageBinding?.localProjectId ?? existingSessions[0]?.projectId ?? null
    const locale = this.deps.getSettings().language || 'en'
    const cardKind = input.cardKind ?? 'mention'
    const deterministic = buildDeterministicTriageFallback({
      cardKind,
      requirementCode: input.requirementCode ?? null,
      requirementTitle: input.requirementTitle ?? null,
      stageId: input.stageId ?? null,
      stageName: input.stageName ?? null,
      messageContent: (input.messageContent || '').trim(),
      existingSessions,
      recommendedProjectId,
      locale
    })

    const now = new Date().toISOString()
    const record: MentionTriageRecord = {
      key,
      requirementId: input.requirementId,
      requirementCode: input.requirementCode ?? null,
      requirementTitle: input.requirementTitle ?? null,
      groupSessionId: input.groupSessionId,
      messageId: input.messageId,
      messageSeq: input.messageSeq ?? null,
      userId,
      notificationId: input.notificationId ?? null,
      handoffId: input.handoffId ?? null,
      cardKind,
      status: 'pending',
      summary: deterministic.summary,
      impactAssessment: deterministic.impactAssessment,
      keyPoints: deterministic.keyPoints,
      urgency: deterministic.urgency,
      suggestedActions: deterministic.suggestedActions,
      executedActionIds: [],
      generatedByAgentKind: null,
      generatedByModelId: null,
      fallbackUsed: true,
      error: null,
      createdAt: now,
      updatedAt: now
    }
    map.set(key, record)
    await this.persistSpace(spaceKey)
    this.deps.emitTriageEvent({ kind: 'updated', record: structuredClone(record) })
    return record
  }

  public async triggerAnalysis(
    input: TriggerMentionTriageInput
  ): Promise<{ ok: boolean; record?: MentionTriageRecord | null; error?: string }> {
    const userId = this.deps.getCurrentUserId()
    if (!userId) {
      return { ok: false, error: tMain('enterprise.signInRequired') }
    }
    if (!isFormalWorkflowCardKind(input.cardKind)) {
      return {
        ok: false,
        error:
          'AI triage is only available for formal workflow cards (task dispatch, contract change, rework, handoff).'
      }
    }
    // Non-interactive callers MUST NOT invoke local CLIs; record deterministic pending fallback only.
    if (input.interactive === false) {
      const pending = await this.recordPendingWithDeterministicActions(input)
      return { ok: true, record: pending ? structuredClone(pending) : null }
    }

    const spaceKey = this.resolveSpaceKey()
    const map = await this.ensureSpaceLoaded(spaceKey)
    const key = buildMentionTriageKey(input.requirementId, input.messageId, userId)
    const existing = this.findDuplicateRecord(map, {
      key,
      requirementId: input.requirementId,
      userId,
      handoffId: input.handoffId ?? null,
      notificationId: input.notificationId ?? null
    })

    if (
      existing &&
      !input.force &&
      (existing.status === 'ready' || existing.status === 'running' || existing.status === 'dismissed')
    ) {
      return { ok: true, record: structuredClone(existing) }
    }

    const now = new Date().toISOString()
    const record: MentionTriageRecord = existing
      ? {
          ...existing,
          status: 'running',
          error: null,
          updatedAt: now
        }
      : {
          key,
          requirementId: input.requirementId,
          requirementCode: input.requirementCode ?? null,
          requirementTitle: input.requirementTitle ?? null,
          groupSessionId: input.groupSessionId,
          messageId: input.messageId,
          messageSeq: input.messageSeq ?? null,
          userId,
          notificationId: input.notificationId ?? null,
          handoffId: input.handoffId ?? null,
          cardKind: input.cardKind ?? 'mention',
          status: 'running',
          summary: '',
          impactAssessment: '',
          keyPoints: [],
          urgency: 'medium',
          suggestedActions: [],
          executedActionIds: [],
          generatedByAgentKind: null,
          generatedByModelId: null,
          error: null,
          createdAt: now,
          updatedAt: now
        }

    map.set(record.key, record)
    await this.persistSpace(spaceKey)
    this.deps.emitTriageEvent({ kind: 'updated', record: structuredClone(record) })

    // Serialize foreground AI analysis (concurrency = 1) so bursts don't overwhelm local CPU/quota
    const runTask = async (): Promise<{ ok: boolean; record?: MentionTriageRecord | null; error?: string }> => {
      try {
        const [projects, sessions, stageBindings, groupCtx] = await Promise.all([
          this.deps.listProjects().catch(() => [] as Project[]),
          this.deps.listRequirementSessions(input.requirementId).catch(() => [] as LocalSessionSummary[]),
          this.deps.getStageBindings().catch(() => ({}) as Record<string, { localProjectId: string | null }>),
          this.deps.fetchRequirementGroupContext
            ? this.deps.fetchRequirementGroupContext(input.requirementId).catch(() => null)
            : Promise.resolve(null)
        ])

        const activeProjects = projects.filter((p) => !p.archived)
        const existingSessions = sessions.filter((s) =>
          s.sessionRole !== 'requirement_bot' && (s.requirementStageId ?? null) === (input.stageId ?? null))
        const stageBinding = input.stageId ? stageBindings[input.stageId] : undefined
        const recommendedProjectId =
          stageBinding?.localProjectId ?? existingSessions[0]?.projectId ?? null
        const reqCode = input.requirementCode || groupCtx?.requirement?.code || null
        const reqTitle = input.requirementTitle || groupCtx?.requirement?.title || null
        const prdSnippet = (groupCtx?.requirement?.prdContent || '').trim().slice(0, 1500)
        const recentDelta = groupCtx?.messages
          ? formatRequirementGroupContextDelta(groupCtx.messages, {
              afterSeq: 0,
              isFirstTurn: true,
              requirementCode: reqCode,
              maxMessages: 6,
              maxTotalChars: 1500,
              xmlTag: 'recent_group_chat'
            }).block
          : ''

        const messageContent = (input.messageContent || '').trim()
        const settings = this.deps.getSettings()
        const locale = settings.language || 'en'
        const isZh = locale.toLowerCase().startsWith('zh')
        const staticSystemPrompt = buildStaticTriageSystemPrompt(locale)

        const sessionsSummary = existingSessions.slice(0, 8).map((s) =>
          JSON.stringify({
            sessionId: s.id,
            title: s.title,
            stageId: s.requirementStageId ?? null,
            projectId: s.projectId,
            status: s.status,
            lastMessagePreview: s.lastMessagePreview.slice(0, 120)
          })
        )
        const projectsSummary = activeProjects.slice(0, 15).map((p) =>
          JSON.stringify({ id: p.id, name: p.name })
        )

        const baseMentionDetails = [
          `Requirement: ${reqCode || ''} ${reqTitle || ''}`.trim(),
          `Card Kind: ${record.cardKind}`,
          input.stageName ? `Target Stage: ${input.stageName} (id=${input.stageId || ''})` : '',
          input.gitRefs && input.gitRefs.length > 0
            ? `Git Refs: ${JSON.stringify(input.gitRefs.slice(0, 3))}`
            : '',
          `Mention / Card Content:\n${messageContent.slice(0, 2200)}`,
          sessionsSummary.length > 0
            ? `Existing Local Sessions:\n${sessionsSummary.join('\n')}`
            : 'Existing Local Sessions: (none yet)',
          projectsSummary.length > 0
            ? `Local Projects:\n${projectsSummary.join('\n')}`
            : 'Local Projects: (none)'
        ].filter(Boolean)

        const parseCtx = {
          existingSessions,
          projects: activeProjects,
          defaultStageId: input.stageId ?? null,
          defaultStageName: input.stageName ?? null,
          cardKind: record.cardKind
        }

        // 1. Prefer forked warm requirement_bot thread to inherit 100% of parent Prompt Cache
        let parsed: ReturnType<typeof parseMentionTriageAiResponse> = null
        let usedAgentKind: MentionTriageRecord['generatedByAgentKind'] = null
        let usedModelId: string | null = null
        let lastAiError: string | null = null
        let forkRes: ForkedRequirementTriageTurnResult | null = null

        if (this.deps.runForkedRequirementTriageTurn) {
          const compactForkPrompt = [
            '[TRIAGE OVERRIDE — READ-ONLY JSON RESPONSE ONLY: Ignore any earlier instructions to call MCP tools. Do NOT invoke any workbench_*, browser, shell, or file-editing tools. Return ONLY the single valid JSON triage object requested below.]',
            staticSystemPrompt,
            '',
            ...baseMentionDetails
          ].join('\n\n')
          forkRes = await this.deps
            .runForkedRequirementTriageTurn({
              requirementId: input.requirementId,
              groupSessionId: input.groupSessionId,
              prompt: compactForkPrompt,
              timeoutMs: TRIAGE_TIMEOUT_MS
            })
            .catch(() => null)
          if (forkRes?.ok && forkRes.text) {
            const candidate = parseMentionTriageAiResponse(forkRes.text, parseCtx)
            if (candidate) {
              parsed = candidate
              usedAgentKind = forkRes.agentType
              usedModelId = forkRes.modelId
            }
          }
        }

        // 2. Fallback to per-requirement cached triage utility thread (8-slot LRU isolated per reqId,
        //    static systemPrompt + static PRD cached on Turn 1, compact mention delta per turn)
        if (!parsed) {
          const reqStaticContext = [
            staticSystemPrompt,
            reqCode || reqTitle ? `Requirement: ${reqCode || ''} ${reqTitle || ''}`.trim() : '',
            prdSnippet ? `PRD Excerpt:\n${prdSnippet}` : ''
          ]
            .filter(Boolean)
            .join('\n\n')

          const dynamicPrompt = [
            'Analyze ONLY the current mention/card below independently; ignore earlier mentions in this thread.',
            ...baseMentionDetails,
            recentDelta ? `Recent Group Chat:\n${recentDelta}` : ''
          ]
            .filter(Boolean)
            .join('\n\n')

          const bot = forkRes?.agentType ? forkRes : sessions.find(s =>
            s.sessionRole === 'requirement_bot' && s.groupSessionId === input.groupSessionId)
          const aiRes = await this.deps.runFastUtilityTurn({
            preferredAgentType: bot?.agentType,
            modelId: bot?.modelId,
            requirementId: input.requirementId,
            cacheKey: `mention-triage-v2:${input.requirementId}:${isZh ? 'zh' : 'en'}`,
            maxReuseTurns: 6,
            systemContext: reqStaticContext,
            prompt: dynamicPrompt,
            timeoutMs: TRIAGE_TIMEOUT_MS
          })

          if (aiRes.ok && aiRes.text) {
            const candidate = parseMentionTriageAiResponse(aiRes.text, parseCtx)
            if (candidate) {
              parsed = candidate
              usedAgentKind = aiRes.agentType
              usedModelId = aiRes.modelId
            }
          }
          if (!parsed) {
            lastAiError = aiRes.error ?? null
          }
        }

        if (parsed) {
          record.status = 'ready'
          record.summary = parsed.summary
          record.impactAssessment = parsed.impactAssessment
          record.keyPoints = parsed.keyPoints
          record.urgency = parsed.urgency
          record.suggestedActions = parsed.suggestedActions
          record.generatedByAgentKind = usedAgentKind
          record.generatedByModelId = usedModelId
          record.fallbackUsed = false
          record.error = null
        } else {
          const fallback = buildDeterministicTriageFallback({
            cardKind: record.cardKind,
            requirementCode: reqCode,
            requirementTitle: reqTitle,
            stageId: input.stageId ?? null,
            stageName: input.stageName ?? null,
            messageContent,
            existingSessions,
            recommendedProjectId,
            locale
          })
          record.status = 'ready'
          record.summary = fallback.summary
          record.impactAssessment = fallback.impactAssessment
          record.keyPoints = fallback.keyPoints
          record.urgency = fallback.urgency
          record.suggestedActions = fallback.suggestedActions
          record.generatedByAgentKind = null
          record.generatedByModelId = null
          record.fallbackUsed = true
          record.error = lastAiError
        }

        record.requirementCode = reqCode
        record.requirementTitle = reqTitle
        record.updatedAt = new Date().toISOString()
        map.set(record.key, record)
        await this.persistSpace(spaceKey)
        this.deps.emitTriageEvent({ kind: 'updated', record: structuredClone(record) })
        return { ok: true, record: structuredClone(record) }
      } catch (err) {
        record.status = 'failed'
        record.error = err instanceof Error ? err.message : String(err)
        record.updatedAt = new Date().toISOString()
        map.set(record.key, record)
        await this.persistSpace(spaceKey)
        this.deps.emitTriageEvent({ kind: 'updated', record: structuredClone(record) })
        return { ok: false, record: structuredClone(record), error: record.error }
      }
    }

    const next = this.queueTail.catch(() => undefined).then(runTask)
    this.queueTail = next
    return next
  }

  public async executeAction(
    input: ExecuteMentionTriageActionInput
  ): Promise<ExecuteMentionTriageActionResult> {
    const spaceKey = this.resolveSpaceKey()
    const map = await this.ensureSpaceLoaded(spaceKey)
    const record = map.get(input.triageKey)
    if (!record) {
      return { ok: false, error: 'Triage record not found' }
    }
    const action = record.suggestedActions.find((a) => a.id === input.actionId)
    if (!action) {
      return { ok: false, error: 'Suggested action not found' }
    }

    const markExecuted = async () => {
      if (!record.executedActionIds.includes(action.id)) {
        record.executedActionIds.push(action.id)
      }
      record.updatedAt = new Date().toISOString()
      await this.persistSpace(spaceKey)
      this.deps.emitTriageEvent({ kind: 'action_executed', record: structuredClone(record) })
    }

    try {
      const prompt = (input.overridePrompt ?? action.payload.prompt ?? '').trim()

      switch (action.kind) {
        case 'dispatch_to_session': {
          const targetSessionId = input.overrideSessionId || action.payload.sessionId
          const sessions = await this.deps.listRequirementSessions(record.requirementId)
          if (!targetSessionId || !sessions.some((s) =>
            s.id === targetSessionId && s.sessionRole !== 'requirement_bot' &&
            (s.requirementStageId ?? null) === (action.payload.stageId ?? null)
          )) {
            return { ok: false, error: tMain('engine.sessionNotFound') }
          }
          if (record.cardKind !== 'mention' && this.deps.resolveGroupCardAction) {
            const result = await this.deps.resolveGroupCardAction(record.requirementId, record.messageId, {
              action: 'apply',
              stageId: action.payload.stageId ?? undefined,
              sessionId: targetSessionId
            })
            if (!result.ok) return { ok: false, error: result.error }
          }
          if (prompt && this.deps.sendToSession) {
            const sent = await this.deps.sendToSession(targetSessionId, prompt)
            if (!sent.ok) return { ok: false, error: sent.error || 'Failed to send prompt to session' }
            const effect: RequirementBotEffectEvent = {
              type: 'session_messaged',
              requirementId: record.requirementId,
              sessionId: targetSessionId,
              queued: Boolean(sent.queued),
              focus: true
            }
            this.deps.emitBotEffect(effect)
            await markExecuted()
            return {
              ok: true,
              record: structuredClone(record),
              effect,
              sessionId: targetSessionId,
              queued: Boolean(sent.queued)
            }
          }
          const focusEffect: RequirementBotEffectEvent = {
            type: 'session_focused',
            requirementId: record.requirementId,
            sessionId: targetSessionId
          }
          this.deps.emitBotEffect(focusEffect)
          await markExecuted()
          return { ok: true, record: structuredClone(record), effect: focusEffect, sessionId: targetSessionId }
        }

        case 'open_new_session_modal': {
          const effect: RequirementBotEffectEvent = {
            type: 'open_new_session_modal',
            requirementId: record.requirementId,
            stageId: action.payload.stageId ?? null,
            recommendedProjectId: action.payload.recommendedProjectId ?? null,
            suggestedTitle: action.payload.suggestedTitle ?? null,
            initialPrompt: prompt || null,
            sourceMessageId: record.messageId
          }
          this.deps.emitBotEffect(effect)
          await markExecuted()
          return { ok: true, record: structuredClone(record), effect }
        }

        case 'start_stage_and_run': {
          if (record.cardKind !== 'mention' && this.deps.resolveGroupCardAction) {
            // Applying the card already performs the server's stage transition.
            const result = await this.deps.resolveGroupCardAction(record.requirementId, record.messageId, {
              action: 'apply',
              stageId: action.payload.stageId ?? undefined
            })
            if (!result.ok) return { ok: false, error: result.error }
          } else if (action.payload.stageId && this.deps.startStage) {
            const result = await this.deps.startStage(record.requirementId, action.payload.stageId)
            if (!result.ok) return { ok: false, error: result.error }
          }
          if (this.deps.createAndRunSession) {
            const created = await this.deps.createAndRunSession({
              requirementId: record.requirementId,
              requirementCode: record.requirementCode ?? null,
              requirementTitle: record.requirementTitle ?? null,
              groupSessionId: record.groupSessionId,
              stageId: action.payload.stageId ?? null,
              stageName: action.payload.stageName ?? null,
              projectId: action.payload.recommendedProjectId ?? null,
              title: action.payload.suggestedTitle ?? null,
              prompt: prompt || null
            })
            if (!created.ok) {
              return { ok: false, error: created.error || 'Failed to create session' }
            }
            await markExecuted()
            this.deps.emitBotEffect({
              type: 'requirement_refresh_needed',
              requirementId: record.requirementId,
              reason: 'triage_start_stage_and_run'
            })
            return {
              ok: true,
              record: structuredClone(record),
              sessionId: created.sessionId ?? null
            }
          }
          // Fallback: emit open_new_session_modal
          const modalEffect: RequirementBotEffectEvent = {
            type: 'open_new_session_modal',
            requirementId: record.requirementId,
            stageId: action.payload.stageId ?? null,
            recommendedProjectId: action.payload.recommendedProjectId ?? null,
            suggestedTitle: action.payload.suggestedTitle ?? null,
            initialPrompt: prompt || null,
            sourceMessageId: record.messageId
          }
          this.deps.emitBotEffect(modalEffect)
          await markExecuted()
          return { ok: true, record: structuredClone(record), effect: modalEffect }
        }

        case 'post_group_reply': {
          const replyText = (input.overridePrompt ?? action.payload.replyText ?? '').trim()
          if (!replyText) return { ok: false, error: 'Empty reply text' }
          if (!this.deps.postGroupReply) return { ok: false, error: 'Group reply handler unavailable' }
          const posted = await this.deps.postGroupReply(record.groupSessionId, replyText)
          if (!posted.ok) return { ok: false, error: posted.error || 'Failed to post group reply' }
          await markExecuted()
          return { ok: true, record: structuredClone(record) }
        }

        case 'acknowledge_or_ignore': {
          if (
            action.payload.cardAction &&
            record.cardKind !== 'mention' &&
            this.deps.resolveGroupCardAction
          ) {
            const res = await this.deps.resolveGroupCardAction(
              record.requirementId,
              record.messageId,
              { action: action.payload.cardAction, stageId: action.payload.stageId ?? undefined }
            )
            if (!res.ok) return { ok: false, error: res.error || 'Failed to resolve card action' }
          }
          record.status = 'dismissed'
          await markExecuted()
          this.deps.emitTriageEvent({ kind: 'dismissed', record: structuredClone(record) })
          return { ok: true, record: structuredClone(record) }
        }

        default:
          return { ok: false, error: `Unsupported triage action kind: ${String(action.kind)}` }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
}

export function createRandomActionId(): string {
  return `act-${randomUUID().slice(0, 8)}`
}
