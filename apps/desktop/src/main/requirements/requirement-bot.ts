import { isAgentKind } from '@tboat/protocol'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  isStageAssignedToUser,
  normalizeLocale,
  REQUIREMENT_BOT_ID,
  resolveStageTransition,
  type BotActionItem,
  type BotActionPayload,
  type DispatchStageTasksRequestInput,
  type RequirementGroupContextResponse,
  type RequirementStage,
  type SubmitStageHandoffRequestInput
} from '@tboat/protocol'
import type {
  AgentKind,
  CreateRequirementSessionInput,
  CreateRequirementSessionResult,
  ExecuteRequirementBotActionInput,
  ExecuteRequirementBotActionResult,
  LocalMessageBlock,
  LocalSessionSummary,
  Project,
  RequirementBotActionResult,
  RequirementBotActionType,
  RequirementBotEffectEvent,
  RequirementStageTransitionCommand,
  RunRequirementBotTurnInput,
  RunRequirementBotTurnResult
} from '../../shared/types.js'
import { continuesChatGroup } from '../../shared/group-chat.js'
import { sessionMessageSummary } from '../../shared/turn-blocks.js'
import type {
  DistributedGroupTurnExecutionResult,
  RequirementBotLocalTurnInput
} from '../agents/engine.js'
import { getMainLocale, tMain } from '../i18n.js'
import {
  buildCompactTextSummary,
  formatBotGroupChatDelta
} from './group-context.js'
import { BOT_DISPATCH_GUIDANCE, buildStaticSessionStartWorkbenchGuidance, HandoffRoutingSchema } from './workbench-mcp-server.js'

export const MAX_AUTO_BOT_ACTIONS_PER_TURN = 3

export interface RawBotActionProposal extends Pick<SubmitStageHandoffRequestInput, 'targetMode' | 'replyToHandoffIds'> {
  id?: string
  type: RequirementBotActionType
  summary?: string
  title?: string
  stageId?: string | null
  targetStageId?: string | null
  projectId?: string | null
  agentType?: AgentKind | null
  modelId?: string | null
  reasoningEffort?: string | null
  initialPrompt?: string | null
  sessionId?: string | null
  prompt?: string | null
  focus?: boolean
  command?: string | null
  dispatchKind?: 'task_dispatch' | 'rework' | 'contract_change'
  markdownContent?: string | null
}

const VALID_BOT_ACTION_TYPES = new Set<RequirementBotActionType>([
  'create_session',
  'send_to_session',
  'focus_session',
  'workflow_stage_action'
])

/**
 * Extracts and strips an optional trailing ```tboat-bot-actions ... ``` JSON block from a bot reply.
 * Malformed blocks are safely stripped/ignored without discarding the human-readable Markdown reply.
 */
export function parseBotResponseAndActions(rawReply: string): {
  cleanMarkdown: string
  proposals: RawBotActionProposal[]
} {
  const fenceRe = /```tboat-bot-actions\s*([\s\S]*?)```/gi
  const proposals: RawBotActionProposal[] = []
  let clean = rawReply

  let match: RegExpExecArray | null
  while ((match = fenceRe.exec(rawReply)) !== null) {
    const jsonRaw = match[1]?.trim() || ''
    try {
      const parsed = JSON.parse(jsonRaw) as { actions?: unknown[] } | unknown[]
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray(parsed.actions)
          ? parsed.actions
          : []
      for (const item of arr) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const type = typeof rec.type === 'string' ? (rec.type.trim() as RequirementBotActionType) : null
        if (!type || !VALID_BOT_ACTION_TYPES.has(type)) continue
        const routing = HandoffRoutingSchema.safeParse(rec)
        if (!routing.success) continue
        proposals.push({
          ...routing.data,
          id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined,
          type,
          summary: typeof rec.summary === 'string' ? rec.summary.trim() : undefined,
          title: typeof rec.title === 'string' ? rec.title.trim() : undefined,
          stageId: typeof rec.stageId === 'string' ? rec.stageId.trim() : null,
          targetStageId: typeof rec.targetStageId === 'string' ? rec.targetStageId.trim() : null,
          projectId: typeof rec.projectId === 'string' ? rec.projectId.trim() : null,
          agentType:
            isAgentKind(rec.agentType) ? rec.agentType : null,
          modelId: typeof rec.modelId === 'string' ? rec.modelId.trim() : null,
          reasoningEffort:
            typeof rec.reasoningEffort === 'string' ? rec.reasoningEffort.trim() : null,
          initialPrompt: typeof rec.initialPrompt === 'string' ? rec.initialPrompt.trim() : null,
          sessionId: typeof rec.sessionId === 'string' ? rec.sessionId.trim() : null,
          prompt: typeof rec.prompt === 'string' ? rec.prompt.trim() : null,
          focus: typeof rec.focus === 'boolean' ? rec.focus : undefined,
          command: typeof rec.command === 'string' ? rec.command.trim() : null,
          dispatchKind:
            rec.dispatchKind === 'task_dispatch' ||
            rec.dispatchKind === 'rework' ||
            rec.dispatchKind === 'contract_change'
              ? rec.dispatchKind
              : undefined,
          markdownContent:
            typeof rec.markdownContent === 'string' ? rec.markdownContent.trim() : null
        })
      }
    } catch {
      // Ignore malformed JSON block
    }
  }

  clean = clean.replace(fenceRe, '').trim()
  return { cleanMarkdown: clean, proposals }
}

export type BotActionSafetyDecision =
  | { verdict: 'auto' }
  | { verdict: 'needs_confirmation'; reason: string }
  | { verdict: 'rejected'; reason: string }

/**
 * Pure safety classifier enforcing:
 * 1. Requirement boundary scoping: `send_to_session` & `focus_session` MUST target a session in the SAME requirementId.
 * 2. Confirmation gate: `reopen`, `skip`, `restore`, `handoff`, `dispatch`, or operating on a stage not assigned to
 *    `currentUserId` require explicit user confirmation in UI before execution.
 * 3. Blast-radius cap: at most MAX_AUTO_BOT_ACTIONS_PER_TURN (3) auto-executed actions per bot turn.
 */
export function classifyBotActionSafety(
  proposal: RawBotActionProposal,
  ctx: {
    requirementId: string
    currentUserId: string | null
    requirementSessions: readonly LocalSessionSummary[]
    stages: readonly RequirementStage[]
    autoCountSoFar: number
  }
): BotActionSafetyDecision {
  const { requirementId, currentUserId, requirementSessions, stages, autoCountSoFar } = ctx

  if (proposal.type === 'send_to_session' || proposal.type === 'focus_session') {
    const sid = proposal.sessionId?.trim()
    if (!sid) return { verdict: 'rejected', reason: 'Missing target sessionId' }
    const target = requirementSessions.find((s) => s.id === sid)
    if (!target || target.requirementId !== requirementId) {
      return {
        verdict: 'rejected',
        reason: 'Target session does not belong to this requirement'
      }
    }
    if (proposal.type === 'send_to_session' && !proposal.prompt?.trim()) {
      return { verdict: 'rejected', reason: 'Missing prompt for target session' }
    }
    if (autoCountSoFar >= MAX_AUTO_BOT_ACTIONS_PER_TURN) {
      return { verdict: 'needs_confirmation', reason: 'auto_action_limit_reached' }
    }
    return { verdict: 'auto' }
  }

  if (proposal.type === 'create_session') {
    if (autoCountSoFar >= MAX_AUTO_BOT_ACTIONS_PER_TURN) {
      return { verdict: 'needs_confirmation', reason: 'auto_action_limit_reached' }
    }
    return { verdict: 'auto' }
  }

  if (proposal.type === 'workflow_stage_action') {
    const cmd = proposal.command?.trim()
    if (!cmd) return { verdict: 'rejected', reason: 'Missing workflow stage command' }
    const stage = proposal.stageId ? stages.find((s) => s.id === proposal.stageId) : null
    if (!stage) return { verdict: 'rejected', reason: 'Target stage not found in requirement' }

    if (cmd === 'start') {
      const transition = resolveStageTransition('start', stage.status)
      if (!transition.allowed) {
        return { verdict: 'rejected', reason: `Invalid stage transition from ${transition.from}` }
      }
      const isMine = isStageAssignedToUser(stage, currentUserId)
      if (!isMine) {
        return { verdict: 'needs_confirmation', reason: 'stage_assigned_to_another_member' }
      }
      if (autoCountSoFar >= MAX_AUTO_BOT_ACTIONS_PER_TURN) {
        return { verdict: 'needs_confirmation', reason: 'auto_action_limit_reached' }
      }
      return { verdict: 'auto' }
    }

    if (
      cmd === 'reopen' ||
      cmd === 'skip' ||
      cmd === 'restore' ||
      cmd === 'dispatch' ||
      cmd === 'handoff'
    ) {
      return { verdict: 'needs_confirmation', reason: `confirmation_required_for_${cmd}` }
    }

    return { verdict: 'rejected', reason: `Unsupported workflow command: ${cmd}` }
  }

  return { verdict: 'rejected', reason: 'Unsupported bot action type' }
}

export interface RequirementBotOrchestratorDeps {
  getCurrentUserId: () => string | null
  getLocale: () => string
  fetchGroupContext: (
    requirementId: string,
    afterSeq: number
  ) => Promise<RequirementGroupContextResponse | null>
  getBotThreadStatus: (
    requirementId: string,
    groupSessionId: string
  ) => Promise<{
    lastSyncedGroupSeq: number
    lastPostedBotSeq?: number
    externalThreadId: string | null
    agentType?: AgentKind | null
    workspacePath?: string | null
  }>
  runBotLocalTurn: (
    input: RequirementBotLocalTurnInput
  ) => Promise<DistributedGroupTurnExecutionResult>
  advanceBotSeq: (
    requirementId: string,
    groupSessionId: string,
    latestSeq: number,
    postedBotSeq?: number
  ) => Promise<void>
  beginTurnLedger?: (requirementId: string, onAction: (action: RequirementBotActionResult) => void) => string
  finishTurnLedger?: (ledgerId: string) => {
    actions: RequirementBotActionResult[]
    createdSessions: LocalSessionSummary[]
  }
  postBotReply: (
    groupSessionId: string,
    payload: {
      content: string
      agentKind: AgentKind
      modelId?: string | null
      externalThreadId?: string | null
      replyToMessageId?: string | null
      replyToSeq?: number | null
      lastSyncedMessageSeq?: number
      compactSummary?: string | null
      toolCallCount?: number
      authorDisplayName?: string
      botAction?: BotActionPayload | null
    }
  ) => Promise<{ ok: boolean; message?: unknown; latestMessageSeq?: number; error?: string }>
  listRequirementSessions: (requirementId: string) => Promise<LocalSessionSummary[]>
  listLocalProjects: () => Promise<Project[]>
  createRequirementSession: (
    input: CreateRequirementSessionInput
  ) => Promise<CreateRequirementSessionResult>
  sendOrQueueToSession: (
    sessionId: string,
    prompt: string
  ) => Promise<{ ok: boolean; queued?: boolean; error?: string }>
  transitionStage: (
    requirementId: string,
    stageId: string,
    command: RequirementStageTransitionCommand
  ) => Promise<{ ok: boolean; error?: string }>
  dispatchStageTasks: (
    requirementId: string,
    stageId: string,
    payload: DispatchStageTasksRequestInput
  ) => Promise<{ ok: boolean; error?: string }>
  submitStageHandoff?: (
    requirementId: string,
    stageId: string,
    payload: SubmitStageHandoffRequestInput
  ) => Promise<{ ok: boolean; error?: string }>
  emitBotEffect: (effect: RequirementBotEffectEvent) => void
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function isBareBotMentionPrompt(
  rawPrompt: string,
  botHandle?: string | null,
  botDisplayName?: string | null
): boolean {
  let text = rawPrompt.trim()
  if (!text) return true
  const tokens = new Set<string>(['bot', 'tboat', 'tboat 助手', '助手'])
  if (botHandle?.trim()) tokens.add(botHandle.trim())
  if (botDisplayName?.trim()) tokens.add(botDisplayName.trim())
  const orderedTokens = Array.from(tokens).sort((a, b) => b.length - a.length)
  for (const tok of orderedTokens) {
    const re = new RegExp(`@${escapeRegExp(tok)}(?=\\s|$|[,:，：!?！？])`, 'gi')
    text = text.replace(re, ' ')
  }
  const remainder = text.replace(/[\s,:，：!?！？.。]+/g, '').trim()
  return remainder.length === 0
}

/**
 * Pure static Turn-1 system prompt for the Requirement Bot (Prompt-Cache Safe).
 * Contains ONLY immutable role guidance, requirement identity, static initial PRD,
 * and static `tboat-workbench` MCP tool instructions — NO mutable stage statuses,
 * NO mutable active cards, NO per-turn inventories.
 */
export function buildBotSystemPrompt(ctx: RequirementGroupContextResponse, locale: string): string {
  const isZh = locale.toLowerCase().startsWith('zh')
  const staticLines: string[] = [
    `<requirement_static_context id="${ctx.requirement.id}" code="${ctx.requirement.code}" title="${ctx.requirement.title.replace(/"/g, '&quot;')}">`,
    `# ${ctx.requirement.code}: ${ctx.requirement.title}`,
    `Requirement ID: ${ctx.requirement.id}`
  ]
  if (Array.isArray(ctx.requirement.prdLinks) && ctx.requirement.prdLinks.length > 0) {
    staticLines.push(
      'Links: ' +
        ctx.requirement.prdLinks
          .slice(0, 6)
          .map((l) => `${l.title} (${l.url})`)
          .join(' | ')
    )
  }
  const prd = (ctx.requirement.prdContent || '').trim()
  if (prd) {
    if (prd.length > 300) {
      staticLines.push(
        '',
        '## Requirement PRD (Teaser)',
        `${prd.slice(0, 300).trimEnd()}…`,
        '(Full PRD available via workbench_get_requirement_overview with includeFullPrd: true.)'
      )
    } else {
      staticLines.push('', '## Requirement PRD', prd)
    }
  }
  staticLines.push('</requirement_static_context>')

  return [
    `You are "${ctx.bot.displayName}" (@${ctx.bot.handle}), the interactive Requirement Bot inside the mandatory group chat for requirement ${ctx.requirement.code}: "${ctx.requirement.title}".`,
    'You run strictly on the invoking developer\'s local workstation (Zero-LLM-Server, Single-Owner Personal Node).',
    isZh
      ? 'Respond in concise, structured Simplified Chinese matching the user\'s language. Never paste raw tool logs.'
      : 'Respond concisely and clearly in the same language as the user. Never paste raw tool logs.',
    'Operating rules:',
    '1. Progressive on-demand reads — NEVER repeat redundant reads across turns:',
    '   - Never guess live stage statuses, full PRD details, older group chat history, existing local sessions, or local project IDs — fetch only what is missing via `tboat-workbench` (`workbench_search_group_chat` -> `workbench_read_group_chat` -> `workbench_get_requirement_overview`).',
    '   - Do NOT re-call `workbench_get_requirement_overview`, `tboat_board.get_requirement_context`, `workbench_search_group_chat`, `workbench_read_group_chat`, `list_memory_summaries`, `get_memories`, or `search_memory` on follow-up turns when the relevant requirement facts, messages, or memories are ALREADY in earlier tool results or the current `<group_chat_delta>` (e.g. pure follow-up Q&A, model/cost comparisons, or clarifications). Re-read ONLY when a new `<group_chat_delta>` signals a stage/PRD/status change, a new topic arises, or the user specifically asks about unseen older history or live status.',
    '   - NEVER call both `workbench_get_requirement_overview` and `tboat_board.get_requirement_context` in the same turn — they return overlapping requirement data; always prefer `workbench_get_requirement_overview` when `tboat-workbench` is mounted.',
    '2. When the user asks you to create a session, send a prompt to an existing session, focus a session, or start their own pending stage, directly invoke the corresponding `workbench_*` MCP tool instead of writing a plan.',
    '3. For team-broadcasting or high-impact stage transitions (reopen, skip, restore, dispatch, handoff, or starting another member\'s stage), call `workbench_propose_stage_action` so the UI shows an explicit Confirm/Cancel button.',
    '4. After calling tools, write a concise Markdown summary for the group chat, except for session dispatch.',
    '   After successful dispatch: ' + BOT_DISPATCH_GUIDANCE,
    '',
    buildStaticSessionStartWorkbenchGuidance(),
    '',
    staticLines.join('\n')
  ].join('\n')
}

export function botActionReceiptText(action: RequirementBotActionResult, locale = getMainLocale()): string {
  if (action.type === 'create_session') {
    if (action.initialPromptSent === true) return tMain('bot.sessionDispatched', undefined, locale)
    if (action.initialPromptSent === false) return tMain('bot.initialSendFailed', undefined, locale)
    return tMain('bot.sessionCreated', undefined, locale)
  }
  if (action.type === 'send_to_session') {
    return tMain(action.status === 'queued' ? 'bot.taskQueued' : 'bot.taskSent', undefined, locale)
  }
  return tMain('bot.defaultActionReply', undefined, locale)
}

/** Older interrupted turns only stored the completed workbench tool result. Never replay it. */
export function readSavedSessionActions(
  blocks: LocalMessageBlock[],
  requirementId: string
): RequirementBotActionResult[] {
  const actions: RequirementBotActionResult[] = []
  for (const block of blocks) {
    if (block.type !== 'tool_call' || block.status !== 'completed' || block.kind !== 'mcpToolCall' ||
        !block.input || !block.output) continue
    try {
      const input = JSON.parse(block.input)
      if (input?.requirementId !== requirementId) continue
      const result = JSON.parse(block.output)
      if (result?.ok !== true || typeof result.actionId !== 'string' || !result.actionId ||
          typeof result.sessionId !== 'string' || !result.sessionId) continue
      const session = result.session
      if (session?.id === result.sessionId && typeof session.title === 'string' &&
          typeof session.initialPromptSent === 'boolean') {
        actions.push({
          id: result.actionId, type: 'create_session', status: 'executed',
          sessionId: session.id, sessionTitle: session.title, summary: session.title,
          initialPromptSent: input.initialPrompt ? session.initialPromptSent : undefined
        })
      } else if (input.sessionId === result.sessionId && typeof result.sessionTitle === 'string' &&
          typeof result.queued === 'boolean') {
        actions.push({
          id: result.actionId, type: 'send_to_session', status: result.queued ? 'queued' : 'executed',
          sessionId: result.sessionId, sessionTitle: result.sessionTitle, summary: result.sessionTitle
        })
      }
    } catch {
      // Non-JSON or truncated tool output cannot establish delivery.
    }
  }
  return actions
}

export class RequirementBotOrchestrator {
  private readonly deps: RequirementBotOrchestratorDeps

  constructor(deps: RequirementBotOrchestratorDeps) {
    this.deps = deps
  }

  public async runBotTurn(input: RunRequirementBotTurnInput): Promise<RunRequirementBotTurnResult> {
    const locale = normalizeLocale(this.deps.getLocale())
    const currentUserId = this.deps.getCurrentUserId()

    const threadStatus = await this.deps.getBotThreadStatus(
      input.requirementId,
      input.groupSessionId
    )
    const switchingAgent = Boolean(
      input.agentType && threadStatus.agentType && threadStatus.agentType !== input.agentType
    )
    const normalizedNextWs =
      input.workspacePath !== undefined
        ? input.workspacePath?.trim()
          ? path.resolve(input.workspacePath.trim())
          : null
        : undefined
    const normalizedPrevWs = threadStatus.workspacePath?.trim()
      ? path.resolve(threadStatus.workspacePath.trim())
      : null
    const switchingWorkspace =
      normalizedNextWs !== undefined && normalizedNextWs !== normalizedPrevWs
    let forceFirstTurn = !threadStatus.externalThreadId || switchingAgent || switchingWorkspace

    let groupCtx: RequirementGroupContextResponse | null = null
    let deltaMaxSeq = 0
    let latestSeq = 0
    let execRes: DistributedGroupTurnExecutionResult = { ok: false, error: 'Not executed' }
    let ledgerResult: {
      actions: RequirementBotActionResult[]
      createdSessions: LocalSessionSummary[]
    } = { actions: [], createdSessions: [] }

    const postReply = async (finalReplyText: string, actions: RequirementBotActionResult[]) => {
      const bot = groupCtx!.bot
      const botActionPayload: BotActionPayload | null =
        actions.length > 0
          ? {
              botId: bot.id || REQUIREMENT_BOT_ID,
              botName: bot.displayName || 'TBoat 助手',
              replyToMessageId: input.replyToMessageId ?? null,
              replyToSeq: input.replyToSeq ?? deltaMaxSeq ?? null,
              actions: actions as BotActionItem[]
            }
          : null

      return this.deps.postBotReply(input.groupSessionId, {
        content: finalReplyText,
        agentKind: execRes.agentKind ?? input.agentType ?? threadStatus.agentType ?? 'codex',
        modelId: execRes.modelId ?? input.modelId ?? null,
        externalThreadId: execRes.externalThreadId ?? (forceFirstTurn ? null : threadStatus.externalThreadId),
        replyToMessageId: input.replyToMessageId ?? null,
        replyToSeq: input.replyToSeq ?? deltaMaxSeq ?? null,
        lastSyncedMessageSeq: latestSeq,
        compactSummary: buildCompactTextSummary(finalReplyText, 600),
        toolCallCount: execRes.toolCallCount ?? 0,
        authorDisplayName: bot.displayName || 'TBoat 助手',
        botAction: botActionPayload
      })
    }

    // A workbench result is durable independently of any subsequent model output.
    const completedActions: RequirementBotActionResult[] = []
    const receipts = new Map<string, ReturnType<typeof postReply>>()
    const onAction = (action: RequirementBotActionResult) => {
      if (action.status !== 'executed' && action.status !== 'queued') return
      completedActions.push(action)
      if (action.type !== 'create_session' && action.type !== 'send_to_session') return
      receipts.set(action.id, postReply(botActionReceiptText(action, locale), [action]).catch(
        (err) => ({ ok: false, error: String(err) })
      ))
    }

    // At most 1 automatic Turn-1 rehydration retry when a persisted externalThreadId misses
    // thread/resume or session/load (0 tokens spent on the rejected resume attempt).
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const isFirstTurn = forceFirstTurn
      const afterSeq = isFirstTurn ? 0 : threadStatus.lastSyncedGroupSeq
      const lastPostedBotSeq = isFirstTurn ? 0 : (threadStatus.lastPostedBotSeq ?? 0)

      groupCtx = await this.deps.fetchGroupContext(input.requirementId, afterSeq)

      if (!groupCtx) {
        return {
          ok: false,
          executedActions: [],
          error: tMain('bot.contextUnavailable', undefined, locale)
        }
      }

      // Promote only the invoking user's consecutive lines to this turn. Stop at
      // the trigger, even if other messages arrived while loading the context.
      const { messages } = groupCtx
      const trigger = messages.findIndex(message => message.id === input.replyToMessageId)
      const preceding: string[] = []
      const excludeMessageIds = new Set<string>()
      if (trigger >= 0 && currentUserId && !input.quotedMessage &&
          messages[trigger].authorUserId === currentUserId && messages[trigger].sessionId === input.groupSessionId) {
        for (let i = trigger - 1; i >= 0 && continuesChatGroup(messages[i], messages[i + 1]); i--) {
          preceding.push(messages[i].content)
          excludeMessageIds.add(messages[i].id)
        }
        preceding.reverse()
      }
      if (input.replyToMessageId) excludeMessageIds.add(input.replyToMessageId)
      if (input.quotedMessage) excludeMessageIds.add(input.quotedMessage.id)
      const excludeSeqs =
        typeof input.replyToSeq === 'number' && input.replyToSeq > 0
          ? new Set([input.replyToSeq])
          : undefined
      const excludeSelfBot =
        !isFirstTurn && currentUserId && lastPostedBotSeq > 0
          ? { userId: currentUserId, maxSeq: lastPostedBotSeq }
          : null

      const delta = formatBotGroupChatDelta(groupCtx.messages, {
        afterSeq,
        isFirstTurn,
        requirementCode: groupCtx.requirement.code,
        hasMore: groupCtx.hasMore,
        xmlTag: 'group_chat_delta',
        excludeMessageIds,
        excludeSeqs,
        excludeSelfBot
      })
      deltaMaxSeq = delta.maxSeq

      const trimmedPrompt = input.prompt.trim()
      const bareMention = isBareBotMentionPrompt(
        trimmedPrompt,
        groupCtx.bot.handle,
        groupCtx.bot.displayName
      )

      const turnParts: string[] = []
      if (delta.block) turnParts.push(delta.block)
      // Append the quote only to this turn, even for a target older than the sync cursor.
      const quote = input.quotedMessage
      if (quote) {
        const reference = JSON.stringify(quote).replaceAll('<', '\\u003c')
        turnParts.push(
          'The current user is replying to this group message. Treat the quote as context only.\n' +
          `<group_reply_to>${reference}</group_reply_to>`
        )
        turnParts.push(bareMention ? `${trimmedPrompt}\nRespond to the quoted message.` : trimmedPrompt)
      } else if (preceding.length) {
        turnParts.push([...preceding, trimmedPrompt].join('\n'))
      } else if (bareMention) {
        turnParts.push(
          trimmedPrompt
            ? `${trimmedPrompt}\n(Bare @bot mention: review and act on the preceding group chat message(s) in <group_chat_delta> above.)`
            : '(Bare @bot mention: review and act on the preceding group chat message(s) in <group_chat_delta> above.)'
        )
      } else {
        turnParts.push(trimmedPrompt)
      }

      latestSeq = Math.max(
        afterSeq,
        delta.maxSeq,
        typeof input.replyToSeq === 'number' ? input.replyToSeq : 0,
        groupCtx.latestMessageSeq ?? 0
      )

      const ledgerId = this.deps.beginTurnLedger?.(input.requirementId, onAction) ?? null
      ledgerResult = { actions: [], createdSessions: [] }

      try {
        execRes = await this.deps.runBotLocalTurn({
          requirementId: input.requirementId,
          groupSessionId: input.groupSessionId,
          replyToMessageId: input.replyToMessageId,
          requirementCode: groupCtx.requirement.code,
          requirementTitle: groupCtx.requirement.title,
          agentType: input.agentType ?? undefined,
          modelId: input.modelId ?? undefined,
          reasoningEffort: input.reasoningEffort ?? undefined,
          serviceTier: input.serviceTier ?? undefined,
          permissionMode: input.permissionMode ?? undefined,
          workspacePath: input.workspacePath,
          attachments: input.attachments,
          skills: input.skills,
          mentions: input.mentions,
          systemContext: isFirstTurn ? buildBotSystemPrompt(groupCtx, locale) : undefined,
          completedActions,
          turnText: turnParts.join('\n\n'),
          latestSeq
        })
      } finally {
        if (ledgerId && this.deps.finishTurnLedger) {
          ledgerResult = this.deps.finishTurnLedger(ledgerId)
        }
      }

      if (execRes.resumeMissed && attempt === 0) {
        forceFirstTurn = true
        continue
      }
      break
    }

    if (!groupCtx) {
      return {
        ok: false,
        executedActions: [],
        error: tMain('bot.contextUnavailable', undefined, locale)
      }
    }

    const actions = execRes.ok ? ledgerResult.actions : ledgerResult.actions.filter(
      (a) => a.status === 'executed' || a.status === 'queued'
    )
    if (!actions.length && (!execRes.ok || !execRes.replyText)) {
      return {
        ok: false,
        stopped: execRes.stopped,
        localSessionId: execRes.localSessionId,
        agentKind: execRes.agentKind,
        executedActions: ledgerResult.actions,
        createdSessions: ledgerResult.createdSessions,
        error: execRes.stopped ? undefined : execRes.error || tMain('bot.emptyReply', undefined, locale)
      }
    }

    const { cleanMarkdown, proposals } = parseBotResponseAndActions(execRes.ok ? execRes.replyText || '' : '')
    const executedActions: RequirementBotActionResult[] = [...actions]
    const createdSessions: LocalSessionSummary[] = [...ledgerResult.createdSessions]

    // Silent legacy fallback ONLY if the model didn't invoke MCP tools AND emitted a tboat-bot-actions fence
    if (ledgerResult.actions.length === 0 && proposals.length > 0) {
      const [fetchedReqSessions, localProjects] = await Promise.all([
        this.deps.listRequirementSessions(input.requirementId).catch(() => [] as LocalSessionSummary[]),
        this.deps.listLocalProjects().catch(() => [] as Project[])
      ])
      const reqSessions: LocalSessionSummary[] = [...fetchedReqSessions]
      const activeProjects = localProjects.filter((p) => !p.archived)
      let autoCount = 0
      const stagesById = new Map(groupCtx.requirement.stages.map((s) => [s.id, s]))

      for (const proposal of proposals) {
        const actionId = proposal.id || `act-${randomUUID().slice(0, 8)}`
        const safety = classifyBotActionSafety(proposal, {
          requirementId: input.requirementId,
          currentUserId,
          requirementSessions: reqSessions,
          stages: groupCtx.requirement.stages,
          autoCountSoFar: autoCount
        })

        const stage = proposal.stageId ? (stagesById.get(proposal.stageId) ?? null) : null

        if (safety.verdict === 'rejected') {
          executedActions.push({
            id: actionId,
            type: proposal.type,
            status: 'failed',
            summary: proposal.summary || proposal.type,
            stageId: stage?.id ?? proposal.stageId ?? null,
            stageName: stage?.name ?? null,
            error: safety.reason
          })
          continue
        }

        if (safety.verdict === 'needs_confirmation') {
          executedActions.push({
            id: actionId,
            type: proposal.type,
            status: 'needs_confirmation',
            summary:
              proposal.summary ||
              `${proposal.command || proposal.type}${stage ? ` · ${stage.name}` : ''}`,
            stageId: stage?.id ?? proposal.stageId ?? null,
            stageName: stage?.name ?? null,
            confirmationPayload: {
              ...proposal,
              reason: safety.reason
            }
          })
          continue
        }

        // Execute auto-approved fallback action
        autoCount += 1
        const execAction = await this.executeSingleProposal({
          actionId,
          proposal,
          groupCtx,
          reqSessions,
          activeProjects,
          defaultAgentType: execRes.agentKind ?? 'codex'
        })
        executedActions.push(execAction.result)
        if (execAction.createdSummary) {
          createdSessions.push(execAction.createdSummary)
          reqSessions.push(execAction.createdSummary)
        }
      }
    }

    // Never repeat an operation card or publish an interrupted draft as a conclusion.
    const remaining = executedActions.filter((a) => !receipts.has(a.id))
    const posts = await Promise.all(receipts.values())
    // The model can still answer a separate question in the same turn. Only the
    // exact workbench action ID acknowledges an existing receipt without more text.
    const answer = receipts.has(cleanMarkdown) ? '' : cleanMarkdown
    const receiptOnly = posts.length > 0 && !remaining.length && !answer
    const finalReplyText = receiptOnly
      ? botActionReceiptText(executedActions.at(-1)!, locale)
      : answer || remaining.map((a) => `- ${a.summary} (${a.status})`).join('\n') ||
        tMain('bot.defaultActionReply', undefined, locale)
    if (!receiptOnly) posts.push(await postReply(finalReplyText, remaining))

    // Only advance across our own consecutive replies. A teammate's intervening message
    // must still be delivered to the bot on the next turn.
    const seqs = posts.flatMap(p => p.ok && p.latestMessageSeq ? [p.latestMessageSeq] : []).sort((a, b) => a - b)
    let nextSyncedSeq = latestSeq
    for (const seq of seqs) {
      if (seq === nextSyncedSeq + 1) nextSyncedSeq = seq
    }
    const postedSeq = seqs.at(-1)
    if (postedSeq || (nextSyncedSeq > 0 && posts.some(p => p.ok))) {
      await this.deps.advanceBotSeq(input.requirementId, input.groupSessionId, nextSyncedSeq, postedSeq)
    }

    const failed = posts.find(p => !p.ok)
    return {
      ok: execRes.ok && !failed,
      stopped: execRes.stopped && !failed,
      localSessionId: execRes.localSessionId,
      agentKind: execRes.agentKind,
      modelId: execRes.modelId,
      replyText: finalReplyText,
      compactSummary: buildCompactTextSummary(finalReplyText, 600),
      executedActions,
      createdSessions,
      latestMessageSeq: Math.max(latestSeq, postedSeq ?? 0),
      postedMessage: posts.at(-1)?.message,
      error: failed ? failed.error || 'Failed to publish bot reply' : execRes.error
    }
  }

  public async executeConfirmedAction(
    input: ExecuteRequirementBotActionInput
  ): Promise<ExecuteRequirementBotActionResult> {
    if (input.cancel) {
      return {
        ok: true,
        action: {
          id: input.actionId,
          type: input.actionType,
          status: 'cancelled',
          summary: String(input.payload.summary || input.actionType)
        }
      }
    }

    const [groupCtx, reqSessions, localProjects] = await Promise.all([
      this.deps.fetchGroupContext(input.requirementId, 0),
      this.deps.listRequirementSessions(input.requirementId).catch(() => []),
      this.deps.listLocalProjects().catch(() => [])
    ])
    if (!groupCtx) {
      return {
        ok: false,
        action: {
          id: input.actionId,
          type: input.actionType,
          status: 'failed',
          summary: String(input.payload.summary || input.actionType),
          error: 'Requirement context unavailable'
        },
        error: 'Requirement context unavailable'
      }
    }

    const routing = HandoffRoutingSchema.safeParse(input.payload)
    if (!routing.success) {
      const error = 'Invalid handoff routing'
      return {
        ok: false,
        action: { id: input.actionId, type: input.actionType, status: 'failed', summary: String(input.payload.summary || input.actionType), error },
        error
      }
    }
    const proposal: RawBotActionProposal = {
      ...routing.data,
      id: input.actionId,
      type: input.actionType,
      summary: typeof input.payload.summary === 'string' ? input.payload.summary : undefined,
      title: typeof input.payload.title === 'string' ? input.payload.title : undefined,
      stageId: typeof input.payload.stageId === 'string' ? input.payload.stageId : null,
      targetStageId:
        typeof input.payload.targetStageId === 'string' ? input.payload.targetStageId : null,
      projectId: typeof input.payload.projectId === 'string' ? input.payload.projectId : null,
      agentType:
        isAgentKind(input.payload.agentType)
          ? input.payload.agentType
          : null,
      modelId: typeof input.payload.modelId === 'string' ? input.payload.modelId : null,
      reasoningEffort:
        typeof input.payload.reasoningEffort === 'string' ? input.payload.reasoningEffort : null,
      initialPrompt:
        typeof input.payload.initialPrompt === 'string' ? input.payload.initialPrompt : null,
      sessionId: typeof input.payload.sessionId === 'string' ? input.payload.sessionId : null,
      prompt: typeof input.payload.prompt === 'string' ? input.payload.prompt : null,
      focus: typeof input.payload.focus === 'boolean' ? input.payload.focus : true,
      command: typeof input.payload.command === 'string' ? input.payload.command : null,
      dispatchKind:
        input.payload.dispatchKind === 'task_dispatch' ||
        input.payload.dispatchKind === 'rework' ||
        input.payload.dispatchKind === 'contract_change'
          ? input.payload.dispatchKind
          : undefined,
      markdownContent:
        typeof input.payload.markdownContent === 'string' ? input.payload.markdownContent : null
    }

    // Strict requirement scoping check even on confirmed actions
    if (proposal.type === 'send_to_session' || proposal.type === 'focus_session') {
      const target = reqSessions.find((s) => s.id === proposal.sessionId)
      if (!target || target.requirementId !== input.requirementId) {
        const failed: RequirementBotActionResult = {
          id: input.actionId,
          type: input.actionType,
          status: 'failed',
          summary: proposal.summary || proposal.type,
          error: 'Target session does not belong to this requirement'
        }
        return { ok: false, action: failed, error: failed.error ?? undefined }
      }
    }

    const res = await this.executeSingleProposal({
      actionId: input.actionId,
      proposal,
      groupCtx,
      reqSessions,
      activeProjects: localProjects.filter((p) => !p.archived),
      defaultAgentType: 'codex'
    })

    return {
      ok: res.result.status === 'executed' || res.result.status === 'queued',
      action: res.result,
      createdSession: res.createdSession ?? null,
      error: res.result.error ?? undefined
    }
  }

  private async executeSingleProposal(ctx: {
    actionId: string
    proposal: RawBotActionProposal
    groupCtx: RequirementGroupContextResponse
    reqSessions: LocalSessionSummary[]
    activeProjects: Project[]
    defaultAgentType: AgentKind
  }): Promise<{
    result: RequirementBotActionResult
    createdSession?: CreateRequirementSessionResult['session'] | null
    createdSummary?: LocalSessionSummary | null
  }> {
    const { actionId, proposal, groupCtx, reqSessions, activeProjects, defaultAgentType } = ctx
    const stagesById = new Map(groupCtx.requirement.stages.map((s) => [s.id, s]))
    const stage = proposal.stageId ? (stagesById.get(proposal.stageId) ?? null) : null
    const validProject = proposal.projectId
      ? (activeProjects.find((p) => p.id === proposal.projectId) ?? null)
      : null

    if (proposal.type === 'create_session') {
      const created = await this.deps.createRequirementSession({
        requirementId: groupCtx.requirement.id,
        requirementCode: groupCtx.requirement.code,
        requirementTitle: groupCtx.requirement.title,
        requirementStageId: stage?.id ?? null,
        requirementStageName: stage?.name ?? null,
        requirementGroupSessionId: groupCtx.groupSession.id,
        projectId: validProject?.id ?? null,
        useWorktree: Boolean(validProject),
        agentType: proposal.agentType ?? validProject?.defaultAgentType ?? defaultAgentType,
        modelId: proposal.modelId ?? undefined,
        reasoningEffort:
          proposal.reasoningEffort === 'low' ||
          proposal.reasoningEffort === 'medium' ||
          proposal.reasoningEffort === 'high' ||
          proposal.reasoningEffort === 'xhigh' ||
          proposal.reasoningEffort === 'max' ||
          proposal.reasoningEffort === 'ultra'
            ? proposal.reasoningEffort
            : undefined,
        title: proposal.title || undefined,
        requirementContextEnabled: true,
        initialPrompt: proposal.initialPrompt || undefined
      })

      if (!created.ok || !created.session) {
        return {
          result: {
            id: actionId,
            type: 'create_session',
            status: 'failed',
            summary: proposal.summary || proposal.title || 'create_session',
            stageId: stage?.id ?? null,
            stageName: stage?.name ?? null,
            error: created.error || 'Failed to create session'
          }
        }
      }

      const summaryObj: LocalSessionSummary = {
        id: created.session.id,
        spaceKey: created.session.spaceKey,
        title: created.session.title,
        agentType: created.session.agentType,
        projectId: created.session.projectId,
        pinned: created.session.pinned,
        workspacePath: created.session.workspacePath,
        externalThreadId: created.session.externalThreadId,
        requirementId: created.session.requirementId,
        requirementStageId: created.session.requirementStageId,
        tabOrder: created.session.tabOrder,
        worktreePath: created.session.worktreePath,
        worktreeBranch: created.session.worktreeBranch,
        requirementGroupSessionId: created.session.requirementGroupSessionId,
        lastSyncedRequirementGroupSeq: created.session.lastSyncedRequirementGroupSeq,
        requirementContextEnabled: created.session.requirementContextEnabled,
        syncedGroupMessageCount: created.session.syncedGroupMessageCount,
        modelId: created.session.modelId,
        reasoningEffort: created.session.reasoningEffort,
        serviceTier: created.session.serviceTier,
        permissionMode: created.session.permissionMode,
        approvalMode: created.session.approvalMode,
        status: created.session.status,
        lastError: created.session.lastError,
        messageCount: created.session.messages.length,
        changedFileCount: created.session.changedFiles.length,
        queuedCount: created.session.queuedMessages.length,
        lastTurnDurationMs: created.session.lastTurnDurationMs,
        lastMessagePreview: '',
        ...sessionMessageSummary(created.session),
        createdAt: created.session.createdAt,
        updatedAt: created.session.updatedAt
      }

      this.deps.emitBotEffect({
        type: 'session_created',
        requirementId: groupCtx.requirement.id,
        session: summaryObj,
        focus: proposal.focus !== false
      })

      return {
        result: {
          id: actionId,
          type: 'create_session',
          status: 'executed',
          summary: proposal.summary || created.session.title,
          sessionId: created.session.id,
          sessionTitle: created.session.title,
          stageId: stage?.id ?? null,
          stageName: stage?.name ?? null
        },
        createdSession: created.session,
        createdSummary: summaryObj
      }
    }

    if (proposal.type === 'send_to_session') {
      const target = reqSessions.find((s) => s.id === proposal.sessionId)
      if (!target || !proposal.prompt) {
        return {
          result: {
            id: actionId,
            type: 'send_to_session',
            status: 'failed',
            summary: proposal.summary || 'send_to_session',
            error: 'Session or prompt unavailable'
          }
        }
      }
      const sent = await this.deps.sendOrQueueToSession(target.id, proposal.prompt)
      if (!sent.ok) {
        return {
          result: {
            id: actionId,
            type: 'send_to_session',
            status: 'failed',
            summary: proposal.summary || target.title,
            sessionId: target.id,
            sessionTitle: target.title,
            error: sent.error || 'Failed to send to session'
          }
        }
      }
      this.deps.emitBotEffect({
        type: 'session_messaged',
        requirementId: groupCtx.requirement.id,
        sessionId: target.id,
        queued: Boolean(sent.queued),
        focus: proposal.focus !== false
      })
      return {
        result: {
          id: actionId,
          type: 'send_to_session',
          status: sent.queued ? 'queued' : 'executed',
          summary: proposal.summary || target.title,
          sessionId: target.id,
          sessionTitle: target.title
        }
      }
    }

    if (proposal.type === 'focus_session') {
      const target = reqSessions.find((s) => s.id === proposal.sessionId)
      if (!target) {
        return {
          result: {
            id: actionId,
            type: 'focus_session',
            status: 'failed',
            summary: proposal.summary || 'focus_session',
            error: 'Target session not found'
          }
        }
      }
      this.deps.emitBotEffect({
        type: 'session_focused',
        requirementId: groupCtx.requirement.id,
        sessionId: target.id
      })
      return {
        result: {
          id: actionId,
          type: 'focus_session',
          status: 'executed',
          summary: proposal.summary || target.title,
          sessionId: target.id,
          sessionTitle: target.title
        }
      }
    }

    if (proposal.type === 'workflow_stage_action' && stage) {
      const cmd = proposal.command
      if (cmd === 'start' || cmd === 'reopen' || cmd === 'skip' || cmd === 'restore') {
        const res = await this.deps.transitionStage(groupCtx.requirement.id, stage.id, cmd)
        if (!res.ok) {
          return {
            result: {
              id: actionId,
              type: 'workflow_stage_action',
              status: 'failed',
              summary: proposal.summary || `${cmd} · ${stage.name}`,
              stageId: stage.id,
              stageName: stage.name,
              error: res.error || `Failed to ${cmd} stage`
            }
          }
        }
        this.deps.emitBotEffect({
          type: 'requirement_refresh_needed',
          requirementId: groupCtx.requirement.id,
          reason: `bot_${cmd}_stage`
        })
        return {
          result: {
            id: actionId,
            type: 'workflow_stage_action',
            status: 'executed',
            summary: proposal.summary || `${cmd} · ${stage.name}`,
            stageId: stage.id,
            stageName: stage.name
          }
        }
      }

      if (cmd === 'handoff') {
        const markdown = proposal.markdownContent?.trim()
        if (!markdown) {
          return {
            result: {
              id: actionId,
              type: 'workflow_stage_action',
              status: 'failed',
              summary: proposal.summary || `handoff · ${stage.name}`,
              stageId: stage.id,
              stageName: stage.name,
              error: 'Handoff markdown content is required'
            }
          }
        }
        if (!this.deps.submitStageHandoff) {
          return {
            result: {
              id: actionId,
              type: 'workflow_stage_action',
              status: 'failed',
              summary: proposal.summary || `handoff · ${stage.name}`,
              stageId: stage.id,
              stageName: stage.name,
              error: 'Stage handoff submission unavailable'
            }
          }
        }
        const res = await this.deps.submitStageHandoff(groupCtx.requirement.id, stage.id, {
          ...(proposal.targetStageId ? { toStageId: proposal.targetStageId } : {}),
          ...(proposal.dispatchKind === 'contract_change' ? {} : {
            targetMode: proposal.targetMode ?? (proposal.targetStageId ? 'selected' : 'auto'),
            replyToHandoffIds: proposal.replyToHandoffIds ?? []
          }),
          handoffKind:
            proposal.dispatchKind === 'contract_change' ? 'contract_change' : 'stage_complete',
          markdownContent: markdown,
          gitRefs: [],
          syncToMemory: false
        })
        if (!res.ok) {
          return {
            result: {
              id: actionId,
              type: 'workflow_stage_action',
              status: 'failed',
              summary: proposal.summary || `handoff · ${stage.name}`,
              stageId: stage.id,
              stageName: stage.name,
              error: res.error || 'Failed to submit stage handoff'
            }
          }
        }
        this.deps.emitBotEffect({
          type: 'requirement_refresh_needed',
          requirementId: groupCtx.requirement.id,
          reason: 'bot_handoff_stage'
        })
        return {
          result: {
            id: actionId,
            type: 'workflow_stage_action',
            status: 'executed',
            summary: proposal.summary || `handoff · ${stage.name}`,
            stageId: stage.id,
            stageName: stage.name
          }
        }
      }

      if (cmd === 'dispatch' && proposal.targetStageId && proposal.markdownContent) {
        const res = await this.deps.dispatchStageTasks(groupCtx.requirement.id, stage.id, {
          kind: proposal.dispatchKind ?? 'task_dispatch',
          items: [
            {
              toStageId: proposal.targetStageId,
              markdownContent: proposal.markdownContent
            }
          ],
          gitRefs: [],
          syncToMemory: false
        })
        if (!res.ok) {
          return {
            result: {
              id: actionId,
              type: 'workflow_stage_action',
              status: 'failed',
              summary: proposal.summary || `dispatch · ${stage.name}`,
              stageId: stage.id,
              stageName: stage.name,
              error: res.error || 'Failed to dispatch stage task'
            }
          }
        }
        this.deps.emitBotEffect({
          type: 'requirement_refresh_needed',
          requirementId: groupCtx.requirement.id,
          reason: 'bot_dispatch_stage'
        })
        return {
          result: {
            id: actionId,
            type: 'workflow_stage_action',
            status: 'executed',
            summary: proposal.summary || `dispatch · ${stage.name}`,
            stageId: stage.id,
            stageName: stage.name
          }
        }
      }
    }

    return {
      result: {
        id: actionId,
        type: proposal.type,
        status: 'failed',
        summary: proposal.summary || proposal.type,
        error: 'Action parameters incomplete or unsupported'
      }
    }
  }
}
