import { agentName, type Message } from '@tboat/protocol'
import type { AgentKind } from '../../shared/types.js'

export interface RequirementGroupMessageLike {
  id: string
  seq?: number
  authorType: 'human' | 'agent' | 'system'
  authorUserId?: string | null
  authorDisplayName?: string | null
  agentKind?: AgentKind | null
  invokedByUserId?: string | null
  invokedByDisplayName?: string | null
  compactSummary?: string | null
  content: string
  metadata?: Message['metadata']
  messageKind?: 'chat' | 'status_transition' | 'workflow_card' | 'bot_reply' | 'system' | string
  mentionedUserIds?: string[]
  mentionTargets?: Array<{
    kind: 'user' | 'bot'
    userId?: string | null
    displayName: string
    handle?: string | null
  }>
  transitionPayload?: Record<string, unknown> | null
  cardPayload?: {
    cardKind?: string
    status?: string
    handoffId?: string | null
    notificationIds?: string[]
    fromStageId?: string | null
    fromStageName?: string | null
    toStageId?: string | null
    toStageName?: string | null
    toStageIds?: string[]
    toStageNames?: string[]
    stageRecipientStatuses?: Record<string, Record<string, string>>
    handoffIdsByStage?: Record<string, string>
    targetUserIds?: string[]
    targetDisplayNames?: string[]
    version?: number | null
    markdownSummary?: string | null
    markdownContent?: string | null
    gitRefs?: Array<{
      branch?: string | null
      commitSha?: string | null
      changedFiles?: string[]
    }>
  } | null
  botAction?: {
    actions?: Array<{
      id?: string
      type?: string
      status?: string
      summary?: string
      sessionId?: string | null
      sessionTitle?: string | null
    }>
  } | null
  createdAt?: string
}

export interface FormatRequirementGroupDeltaOptions {
  afterSeq: number
  isFirstTurn: boolean
  requirementCode?: string | null
  maxMessages?: number
  maxTotalChars?: number
  xmlTag?: string
  /** Message IDs to exclude (e.g., triggering user message already passed as the prompt) */
  excludeMessageIds?: ReadonlySet<string>
  /** Message seqs to exclude (e.g., replyToSeq already passed as the prompt) */
  excludeSeqs?: ReadonlySet<number>
  /** Exclude bot_reply messages already authored by this user's local bot thread */
  excludeSelfBot?: { userId: string; maxSeq?: number } | null
}

export interface FormattedGroupDeltaResult {
  block: string
  maxSeq: number
  count: number
  includedMessageIds: string[]
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced ? fenced[1]!.trim() : trimmed
  const first = candidate.indexOf('{')
  const last = candidate.lastIndexOf('}')
  if (first === -1 || last <= first) return null
  try {
    const parsed = JSON.parse(candidate.slice(first, last + 1)) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export function buildCompactTextSummary(text: string, maxLen = 600): string {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (normalized.length <= maxLen) return normalized
  const firstPara = normalized.split(/\n{2,}/)[0]?.trim() || ''
  if (firstPara.length >= 120 && firstPara.length <= maxLen) return firstPara
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`
}

function formatWorkflowCardEntry(msg: RequirementGroupMessageLike): string {
  const seqLabel = typeof msg.seq === 'number' ? `#${msg.seq}` : '#?'
  const card = msg.cardPayload
  const cardKind = card?.cardKind || 'handoff'
  const route =
    card?.fromStageName && card?.toStageName
      ? `${card.fromStageName} -> ${card.toStageName}`
      : card?.fromStageName || card?.toStageName || ''
  const targets =
    Array.isArray(card?.targetDisplayNames) && card.targetDisplayNames.length > 0
      ? card.targetDisplayNames.map((n) => `@${n}`).join(' ')
      : ''
  const status = card?.status || 'pending'
  const headerParts = [
    `[${seqLabel} Card:${cardKind}`,
    route ? route : null,
    targets ? `targets=${targets}` : null,
    `status=${status}]`
  ].filter(Boolean)

  const lines: string[] = [headerParts.join(' | ')]
  if (Array.isArray(card?.gitRefs) && card.gitRefs.length > 0) {
    const gitBits = card.gitRefs
      .slice(0, 3)
      .map((ref) => {
        const filesCount = Array.isArray(ref.changedFiles) ? ref.changedFiles.length : 0
        const branchStr = ref.branch ? `${ref.branch}${ref.commitSha ? `@${ref.commitSha.slice(0, 8)}` : ''}` : ''
        return [branchStr, filesCount > 0 ? `${filesCount} files` : ''].filter(Boolean).join(' ')
      })
      .filter(Boolean)
    if (gitBits.length > 0) {
      lines.push(`  Git: ${gitBits.join('; ')}`)
    }
  }
  const body = (card?.markdownContent || card?.markdownSummary || msg.content || '').trim()
  if (body) {
    lines.push(body.slice(0, 1600))
  }
  return lines.join('\n')
}

function replyHint(msg: RequirementGroupMessageLike): string {
  const target = msg.authorType === 'human' && msg.metadata?.replyTo
  if (!target) return ''
  const label = target.seq ? `#${target.seq}` : target.id
  const excerpt = target.content.replace(/\s+/g, ' ').slice(0, 100)
  return ` (reply to ${label} by ${target.authorDisplayName || target.authorType}, ${JSON.stringify(excerpt)})`
}

function formatSingleRequirementGroupMessage(msg: RequirementGroupMessageLike): string | null {
  const seqLabel = typeof msg.seq === 'number' ? `#${msg.seq}` : '#?'
  const kind = msg.messageKind || (msg.authorType === 'system' ? 'system' : 'chat')

  // 1. Rich Workflow Cards (handoff / task_dispatch / rework / contract_change)
  if (kind === 'workflow_card' || msg.cardPayload) {
    return formatWorkflowCardEntry(msg)
  }

  // 2. Chronological Status Transitions
  if (kind === 'status_transition') {
    const summary = (msg.content || '').trim().slice(0, 600)
    if (!summary) return null
    return `[${seqLabel} Transition] ${summary}`
  }

  // 3. Plain system notices (skip noisy join/leave chatter unless non-empty mount summary)
  if (msg.authorType === 'system' || kind === 'system') {
    return null
  }

  // 4. Human messages
  if (msg.authorType === 'human') {
    const body = (msg.content || '').trim().slice(0, 1200)
    if (!body) return null
    const who = msg.authorDisplayName?.trim() || 'Teammate'
    return `[${seqLabel}] ${who}${replyHint(msg)}: ${body}`
  }

  // 5. Bot / Agent replies (compact conclusions + action audit ONLY; never thinking/tool logs)
  if (msg.authorType === 'agent' || kind === 'bot_reply') {
    const compact = (msg.compactSummary?.trim() || msg.content?.trim() || '').slice(0, 600)
    const actions = Array.isArray(msg.botAction?.actions) ? msg.botAction.actions : []
    const actionSummary =
      actions.length > 0
        ? ` [Actions: ${actions
            .slice(0, 5)
            .map((a) => `${a.type || 'action'}:${a.status || 'ok'}${a.summary ? `(${a.summary.slice(0, 80)})` : ''}`)
            .join('; ')}]`
        : ''
    if (!compact && !actionSummary) return null
    const label =
      kind === 'bot_reply'
        ? msg.authorDisplayName?.trim() || 'Requirement Bot'
        : agentName(msg.agentKind ?? 'codex')
    const invoker = msg.invokedByDisplayName?.trim()
    const who = invoker ? `${label} (by ${invoker})` : label
    return `[${seqLabel}] ${who}: ${compact}${actionSummary}`
  }

  return null
}

/**
 * Formats requirement group chat messages incrementally (`seq > afterSeq`) with strict compact filtering:
 * - Includes human chat, chronological status transitions, rich workflow cards, and compact bot/agent replies.
 * - Excludes raw thinking chains, raw tool call logs, private triage records, and noisy system chatter.
 * - Bounds both message count and total character length to keep context lean & prompt-cache friendly.
 */
export function formatRequirementGroupContextDelta(
  messages: readonly RequirementGroupMessageLike[],
  options: FormatRequirementGroupDeltaOptions
): FormattedGroupDeltaResult {
  const afterSeq = Math.max(0, Math.floor(options.afterSeq || 0))
  const maxMessages = options.maxMessages ?? (options.isFirstTurn ? 25 : 40)
  const maxTotalChars = options.maxTotalChars ?? 8000
  const xmlTag = options.xmlTag ?? 'requirement_group_chat_reference'

  const ordered = [...messages]
    .filter((m) => (typeof m.seq === 'number' ? m.seq > afterSeq : true))
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))

  const sliced = ordered.slice(-maxMessages)
  let maxSeq = afterSeq
  const entries: Array<{ seq: number; id: string; text: string }> = []

  for (const msg of sliced) {
    const seq = typeof msg.seq === 'number' ? msg.seq : 0
    if (seq > maxSeq) maxSeq = seq
    if (options.excludeMessageIds?.has(msg.id)) continue
    if (seq > 0 && options.excludeSeqs?.has(seq)) continue
    if (
      options.excludeSelfBot &&
      (msg.messageKind === 'bot_reply' || msg.authorType === 'agent') &&
      msg.invokedByUserId === options.excludeSelfBot.userId &&
      (typeof options.excludeSelfBot.maxSeq !== 'number' ||
        (seq > 0 && seq <= options.excludeSelfBot.maxSeq))
    ) {
      continue
    }
    const formatted = formatSingleRequirementGroupMessage(msg)
    if (formatted) {
      entries.push({ seq, id: msg.id, text: formatted })
    }
  }

  if (entries.length === 0) {
    return { block: '', maxSeq, count: 0, includedMessageIds: [] }
  }

  // Keep the most recent entries that fit within maxTotalChars
  const kept: typeof entries = []
  let usedChars = 0
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i]!
    const cost = item.text.length + 1
    if (kept.length > 0 && usedChars + cost > maxTotalChars) {
      break
    }
    kept.push(item)
    usedChars += cost
  }
  kept.reverse()

  const fromSeq = kept[0]?.seq || afterSeq + 1
  const reqAttr = options.requirementCode ? ` requirement="${options.requirementCode}"` : ''
  const block = `<${xmlTag}${reqAttr} from_seq="${fromSeq}" to_seq="${maxSeq}">\n${kept
    .map((k) => k.text)
    .join('\n')}\n</${xmlTag}>`

  return {
    block,
    maxSeq,
    count: kept.length,
    includedMessageIds: kept.map((k) => k.id)
  }
}

export interface FormatBotGroupDeltaOptions {
  afterSeq: number
  isFirstTurn: boolean
  requirementCode?: string | null
  hasMore?: boolean
  xmlTag?: string
  excludeMessageIds?: ReadonlySet<string>
  excludeSeqs?: ReadonlySet<number>
  excludeSelfBot?: { userId: string; maxSeq?: number } | null
}

export interface FormattedBotGroupDeltaResult extends FormattedGroupDeltaResult {
  compressedBurst: boolean
  earlierRangeEndSeq: number | null
}

function formatSingleLineIndexHint(msg: RequirementGroupMessageLike): string {
  const seqLabel = typeof msg.seq === 'number' ? `#${msg.seq}` : '#?'
  const kind = msg.cardPayload?.cardKind
    ? `card:${msg.cardPayload.cardKind}`
    : msg.messageKind || (msg.authorType === 'system' ? 'system' : 'chat')
  const author =
    msg.authorDisplayName?.trim() ||
    (msg.authorType === 'agent' ? 'Bot' : msg.authorType === 'system' ? 'System' : 'Teammate')
  const raw =
    msg.cardPayload?.markdownSummary ||
    msg.compactSummary ||
    msg.cardPayload?.markdownContent ||
    msg.content ||
    ''
  const flat = raw.replace(/\s+/g, ' ').trim()
  const preview = flat.length > 80 ? `${flat.slice(0, 79).trimEnd()}…` : flat
  return `${seqLabel} [${author}/${kind}]${replyHint(msg)}: ${preview}`
}

/**
 * Razor-lean group chat delta formatter for `@bot` (Progressive Disclosure + Prompt Cache safe):
 * - Turn 1: caps recent history to at most 6 compact messages (<=1,800 chars) and appends a 1-line
 *   index pointer for earlier messages `#1..#K` so `@bot` retrieves older context on demand via MCP.
 * - Turn 2+ (<=8 new messages): compact delta capped to 2,000 chars.
 * - Turn 2+ burst (>8 new messages): older burst items compressed to 1-line index hints
 *   (`#seq [author/kind]: 80-char preview`) + full compact text ONLY for the latest 5 messages.
 */
export function formatBotGroupChatDelta(
  messages: readonly RequirementGroupMessageLike[],
  options: FormatBotGroupDeltaOptions
): FormattedBotGroupDeltaResult {
  const afterSeq = Math.max(0, Math.floor(options.afterSeq || 0))
  const xmlTag = options.xmlTag ?? 'group_chat_delta'
  const reqAttr = options.requirementCode ? ` requirement="${options.requirementCode}"` : ''

  const ordered = [...messages]
    .filter((m) => (typeof m.seq === 'number' ? m.seq > afterSeq : true))
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))

  let maxSeq = afterSeq
  const eligible: Array<{ msg: RequirementGroupMessageLike; seq: number; id: string; text: string }> = []

  for (const msg of ordered) {
    const seq = typeof msg.seq === 'number' ? msg.seq : 0
    if (seq > maxSeq) maxSeq = seq
    if (options.excludeMessageIds?.has(msg.id)) continue
    if (seq > 0 && options.excludeSeqs?.has(seq)) continue
    if (
      options.excludeSelfBot &&
      (msg.messageKind === 'bot_reply' || msg.authorType === 'agent') &&
      msg.invokedByUserId === options.excludeSelfBot.userId &&
      (typeof options.excludeSelfBot.maxSeq !== 'number' ||
        (seq > 0 && seq <= options.excludeSelfBot.maxSeq))
    ) {
      continue
    }
    const formatted = formatSingleRequirementGroupMessage(msg)
    if (formatted) {
      eligible.push({ msg, seq, id: msg.id, text: formatted })
    }
  }

  if (eligible.length === 0) {
    return {
      block: '',
      maxSeq,
      count: 0,
      includedMessageIds: [],
      compressedBurst: false,
      earlierRangeEndSeq: null
    }
  }

  // Turn 1: cap to last 6 compact messages (<= 1,800 chars) + earlier-index hint if #1..#K exist
  if (options.isFirstTurn) {
    const TURN1_MAX_MESSAGES = 6
    const TURN1_MAX_CHARS = 1_800
    const tail = eligible.slice(-TURN1_MAX_MESSAGES)
    const kept: typeof eligible = []
    let usedChars = 0
    for (let i = tail.length - 1; i >= 0; i--) {
      const item = tail[i]!
      const clippedText =
        item.text.length > 600 ? `${item.text.slice(0, 599).trimEnd()}…` : item.text
      const cost = clippedText.length + 1
      if (kept.length > 0 && usedChars + cost > TURN1_MAX_CHARS) break
      kept.push({ ...item, text: clippedText })
      usedChars += cost
    }
    kept.reverse()

    const fromSeq = kept[0]?.seq || 1
    const hasEarlier =
      fromSeq > 1 && (eligible.length > kept.length || ordered.length > kept.length || Boolean(options.hasMore))
    const earlierRangeEndSeq = hasEarlier ? fromSeq - 1 : null
    const lines: string[] = []
    if (earlierRangeEndSeq && earlierRangeEndSeq >= 1) {
      lines.push(
        `(Earlier messages #1..#${earlierRangeEndSeq} are indexed — call workbench_search_group_chat or workbench_read_group_chat if needed.)`
      )
    }
    for (const k of kept) lines.push(k.text)
    const block = `<${xmlTag}${reqAttr} from_seq="${fromSeq}" to_seq="${maxSeq}">\n${lines.join('\n')}\n</${xmlTag}>`
    return {
      block,
      maxSeq,
      count: kept.length,
      includedMessageIds: kept.map((k) => k.id),
      compressedBurst: false,
      earlierRangeEndSeq
    }
  }

  // Turn 2+ burst (> 8 new messages): 1-line index hints for older items + full compact text for latest 5
  const BURST_THRESHOLD = 8
  const BURST_FULL_TAIL = 5
  const TURN2_MAX_CHARS = 2_000

  if (eligible.length > BURST_THRESHOLD) {
    const olderAll = eligible.slice(0, -BURST_FULL_TAIL)
    const latestTail = eligible.slice(-BURST_FULL_TAIL)
    const olderShown = olderAll.slice(-20)
    const omittedCount = olderAll.length - olderShown.length

    const lines: string[] = [
      `(Burst of ${eligible.length} new messages compressed: older items shown as 1-line index hints; call workbench_read_group_chat(aroundSeq) or workbench_search_group_chat for full details.)`
    ]
    if (omittedCount > 0) {
      const firstOmittedSeq = olderAll[0]?.seq || afterSeq + 1
      const lastOmittedSeq = olderAll[omittedCount - 1]?.seq || firstOmittedSeq
      lines.push(
        `(Older burst #${firstOmittedSeq}..#${lastOmittedSeq} omitted — use workbench_search_group_chat to inspect.)`
      )
    }
    for (const item of olderShown) {
      lines.push(formatSingleLineIndexHint(item.msg))
    }

    const keptFull: typeof eligible = []
    let usedChars = 0
    for (let i = latestTail.length - 1; i >= 0; i--) {
      const item = latestTail[i]!
      const clipped =
        item.text.length > 600 ? `${item.text.slice(0, 599).trimEnd()}…` : item.text
      const cost = clipped.length + 1
      if (keptFull.length > 0 && usedChars + cost > TURN2_MAX_CHARS) break
      keptFull.push({ ...item, text: clipped })
      usedChars += cost
    }
    keptFull.reverse()
    for (const k of keptFull) lines.push(k.text)

    const fromSeq = eligible[0]?.seq || afterSeq + 1
    const block = `<${xmlTag}${reqAttr} from_seq="${fromSeq}" to_seq="${maxSeq}" compressed_burst="true">\n${lines.join('\n')}\n</${xmlTag}>`
    return {
      block,
      maxSeq,
      count: eligible.length,
      includedMessageIds: eligible.map((e) => e.id),
      compressedBurst: true,
      earlierRangeEndSeq: null
    }
  }

  // Turn 2+ normal delta (<= 8 new messages, capped at 2,000 chars)
  const kept: typeof eligible = []
  let usedChars = 0
  for (let i = eligible.length - 1; i >= 0; i--) {
    const item = eligible[i]!
    const cost = item.text.length + 1
    if (kept.length > 0 && usedChars + cost > TURN2_MAX_CHARS) break
    kept.push(item)
    usedChars += cost
  }
  kept.reverse()
  const fromSeq = kept[0]?.seq || afterSeq + 1
  const block = `<${xmlTag}${reqAttr} from_seq="${fromSeq}" to_seq="${maxSeq}">\n${kept
    .map((k) => k.text)
    .join('\n')}\n</${xmlTag}>`
  return {
    block,
    maxSeq,
    count: kept.length,
    includedMessageIds: kept.map((k) => k.id),
    compressedBurst: false,
    earlierRangeEndSeq: null
  }
}

export interface MountedRequirementBriefInput {
  code: string
  title: string
  boardStatus?: string
  prdContent?: string | null
  prdLinks?: Array<{ title: string; url: string }>
  stages?: Array<{
    id: string
    name: string
    status: string
    assigneeDisplayName?: string | null
  }>
  activeStageName?: string | null
  activeCards?: Array<{
    cardKind?: string
    status?: string
    fromStageName?: string | null
    toStageName?: string | null
    markdownSummary?: string | null
  }>
}

export function buildMountedRequirementHeader(input: MountedRequirementBriefInput): string {
  const lines: string[] = [
    `<requirement_mounted_context code="${input.code}" status="${input.boardStatus ?? 'todo'}">`,
    `# ${input.code}: ${input.title}`
  ]
  if (input.activeStageName) {
    lines.push(`Current Focused Stage: ${input.activeStageName}`)
  }
  if (Array.isArray(input.stages) && input.stages.length > 0) {
    lines.push(
      'Stages: ' +
        input.stages
          .map(
            (s) =>
              `${s.name} [${s.status}${s.assigneeDisplayName ? `, ${s.assigneeDisplayName}` : ''}]`
          )
          .join(' -> ')
    )
  }
  if (Array.isArray(input.prdLinks) && input.prdLinks.length > 0) {
    lines.push(
      'Links: ' +
        input.prdLinks
          .slice(0, 8)
          .map((l) => `${l.title} (${l.url})`)
          .join(' | ')
    )
  }
  const prd = (input.prdContent || '').trim()
  if (prd) {
    lines.push('', '## Requirement PRD', prd.slice(0, 5000))
  }
  if (Array.isArray(input.activeCards) && input.activeCards.length > 0) {
    lines.push('', '## Active Unresolved Workflow Cards')
    for (const c of input.activeCards.slice(0, 6)) {
      const route =
        c.fromStageName && c.toStageName
          ? `${c.fromStageName} -> ${c.toStageName}`
          : c.fromStageName || c.toStageName || ''
      lines.push(
        `- [${c.cardKind || 'card'} | ${c.status || 'pending'}${route ? ` | ${route}` : ''}] ${(c.markdownSummary || '').slice(0, 220)}`
      )
    }
  }
  lines.push('</requirement_mounted_context>')
  return lines.join('\n')
}
