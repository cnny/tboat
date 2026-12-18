import { extractAgentMentions } from '@tboat/protocol'
import {
  extractGroupMentions,
  REQUIREMENT_BOT_HANDLE,
  type MessageMentionTarget,
  type Requirement,
  type ServerSessionMember
} from './utils'

export type MandatoryMemberLockReason = 'creator' | 'owner' | 'stage_assignee'

export function getMandatoryMemberLockReason(
  requirement: Requirement | null | undefined,
  userId: string | null | undefined
): MandatoryMemberLockReason | null {
  if (!requirement || !userId) return null
  if (requirement.createdByUserId && requirement.createdByUserId === userId) {
    return 'creator'
  }
  if (requirement.ownerUserId && requirement.ownerUserId === userId) {
    return 'owner'
  }
  for (const stage of requirement.stages ?? []) {
    if (stage.assigneeUserId === userId) return 'stage_assignee'
    if (Array.isArray(stage.assigneeUserIds) && stage.assigneeUserIds.includes(userId)) {
      return 'stage_assignee'
    }
  }
  return null
}

export function isMandatoryRequirementMember(
  requirement: Requirement | null | undefined,
  userId: string | null | undefined
): boolean {
  return getMandatoryMemberLockReason(requirement, userId) !== null
}

export function isGroupMemberLocked(
  requirement: Requirement | null | undefined,
  member: Pick<ServerSessionMember, 'userId' | 'locked' | 'lockReason'>
): { locked: boolean; reason: MandatoryMemberLockReason | null } {
  const derivedReason = getMandatoryMemberLockReason(requirement, member.userId)
  const reason = member.lockReason ?? derivedReason
  return {
    locked: Boolean(member.locked) || derivedReason !== null,
    reason
  }
}

const LEADING_DISALLOWED_RE = /[A-Za-z0-9._-]/
const ASCII_IDENT_CHAR_RE = /[A-Za-z0-9._-]/
const ASCII_STRICT_TRAILING_RE = /[A-Za-z0-9_]/
const CJK_BOT_TRAILING_ALLOWED_RE =
  /[\s@,:;!?."'()[\]{}<>/\\|~+=，。！？：；、（）【】《》「」『』-]/

function hasValidMentionBoundaries(
  content: string,
  start: number,
  end: number,
  options?: { strictCjkTrailing?: boolean }
): boolean {
  if (start > 0 && LEADING_DISALLOWED_RE.test(content[start - 1]!)) {
    return false
  }
  if (end < content.length) {
    const lastChar = content[end - 1]!
    const nextChar = content[end]!
    if (ASCII_IDENT_CHAR_RE.test(lastChar)) {
      // Disallow continuing ASCII identifiers (e.g. `@Li` must not match `@Lin`, `@Li2`, `@Li_dev`,
      // `@Li.wang`, `@Li-san`), while allowing CJK/Chinese immediately after (`@Li的接口文档`)
      // and trailing sentence punctuation (`Ask @Li.`).
      if (ASCII_STRICT_TRAILING_RE.test(nextChar)) {
        return false
      }
      if (
        (nextChar === '.' || nextChar === '-') &&
        end + 1 < content.length &&
        ASCII_STRICT_TRAILING_RE.test(content[end + 1]!)
      ) {
        return false
      }
    } else if (options?.strictCjkTrailing && !CJK_BOT_TRAILING_ALLOWED_RE.test(nextChar)) {
      return false
    }
  }
  return true
}

function findBoundaryMatches(
  contentLower: string,
  contentRaw: string,
  tokenLower: string,
  options?: { strictCjkTrailing?: boolean }
): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  if (!tokenLower) return spans
  let idx = 0
  while (idx <= contentLower.length - tokenLower.length) {
    const found = contentLower.indexOf(tokenLower, idx)
    if (found < 0) break
    const end = found + tokenLower.length
    if (hasValidMentionBoundaries(contentRaw, found, end, options)) {
      spans.push([found, end])
    }
    idx = found + 1
  }
  return spans
}

function maskConsumedSpans(content: string, spans: Array<[number, number]>): string {
  if (spans.length === 0) return content
  const sorted = [...spans].sort((a, b) => a[0] - b[0])
  let out = ''
  let cursor = 0
  for (const [start, end] of sorted) {
    const s = Math.max(cursor, start)
    if (s > cursor) out += content.slice(cursor, s)
    if (end > s) {
      out += ' '.repeat(end - s)
      cursor = end
    }
  }
  if (cursor < content.length) out += content.slice(cursor)
  return out
}

export function hasGroupMention(content: string, token: string): boolean {
  return findBoundaryMatches(content.toLowerCase(), content, token.toLowerCase()).length > 0
}

export function shouldAutoAskGroupBot(params: {
  askBotExplicit: boolean
  hasAttachments: boolean
  hasSkills: boolean
  hasPromptMentions: boolean
  hasHumanMentions: boolean
  hasBotMention: boolean
}): boolean {
  if (params.askBotExplicit || params.hasSkills || params.hasPromptMentions) {
    return true
  }
  if (params.hasAttachments) {
    // Only auto-route plain file/image attachments to the bot when the user has not
    // explicitly addressed human teammates (unless the bot was also mentioned).
    return params.hasBotMention || !params.hasHumanMentions
  }
  return false
}

function overlapsConsumed(start: number, end: number, consumed: Array<[number, number]>): boolean {
  for (const [cs, ce] of consumed) {
    if (start < ce && end > cs) return true
  }
  return false
}

/**
 * Strictly resolves `@mention` targets against ACTIVE group members (+ optional bot).
 * Uses longest-first, boundary-aware span matching so `@Li` never false-matches `@Lin` or `@Linda`.
 */
export function resolveActiveGroupMentions(
  content: string,
  activeMembers: ServerSessionMember[],
  bot?: { displayName: string; handle: string } | null,
  pickedMentions?: Map<string, MessageMentionTarget>,
  replyAuthorId?: string
): { mentionedUserIds: string[]; mentionTargets: MessageMentionTarget[] } {
  const lower = content.toLowerCase()
  const userIdSet = new Set<string>()
  const targets: MessageMentionTarget[] = []
  const seenKeys = new Set<string>()
  const consumedSpans: Array<[number, number]> = []

  const activeByUserId = new Map<string, ServerSessionMember>()
  for (const m of activeMembers) {
    if (m.userId) activeByUserId.set(m.userId, m)
  }

  // Group active members by trimmed lowercase displayName; sort tokens longest-first.
  const membersByToken = new Map<string, ServerSessionMember[]>()
  for (const m of activeMembers) {
    const name = m.displayName.trim()
    if (!name) continue
    const tokenLower = `@${name.toLowerCase()}`
    const arr = membersByToken.get(tokenLower) ?? []
    arr.push(m)
    membersByToken.set(tokenLower, arr)
  }

  // Match active human members BEFORE generic bot keywords (longest-first, boundary-aware)
  // so human names such as `助手小王` or `助手` win over generic bot keywords unless the user
  // explicitly picked the bot for that token.
  const sortedTokens = Array.from(membersByToken.keys()).sort((a, b) => b.length - a.length)

  for (const tokenLower of sortedTokens) {
    const picked = pickedMentions?.get(tokenLower)
    if (picked?.kind === 'bot' && bot) {
      const botSpans = findBoundaryMatches(lower, content, tokenLower, { strictCjkTrailing: true })
      const freshBotSpans = botSpans.filter(([s, e]) => !overlapsConsumed(s, e, consumedSpans))
      if (freshBotSpans.length > 0) {
        for (const span of freshBotSpans) consumedSpans.push(span)
        if (!seenKeys.has('bot')) {
          seenKeys.add('bot')
          targets.push({
            kind: 'bot',
            displayName: bot.displayName,
            handle: bot.handle
          })
        }
      }
      continue
    }

    const rawSpans = findBoundaryMatches(lower, content, tokenLower)
    const freshSpans = rawSpans.filter(([s, e]) => !overlapsConsumed(s, e, consumedSpans))
    if (freshSpans.length === 0) continue

    for (const span of freshSpans) consumedSpans.push(span)

    const candidates = membersByToken.get(tokenLower) ?? []
    const pickedMember =
      candidates.find((member) => member.userId === replyAuthorId) ??
      (picked && picked.kind === 'user' && picked.userId
        ? activeByUserId.get(picked.userId)
        : undefined)

    const matchedMembers = pickedMember ? [pickedMember] : candidates
    for (const member of matchedMembers) {
      const key = `user:${member.userId}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      userIdSet.add(member.userId)
      targets.push({
        kind: 'user',
        userId: member.userId,
        displayName: member.displayName,
        handle: member.displayName
      })
    }
  }

  // Evaluate bot/agent mentions only against text outside consumed human mention spans.
  if (bot && !seenKeys.has('bot')) {
    const remaining = maskConsumedSpans(content, consumedSpans)
    const parsed = extractGroupMentions(remaining)
    const remainingLower = remaining.toLowerCase()
    const explicitPickedBotMatched =
      Boolean(pickedMentions) &&
      Array.from(pickedMentions!.entries()).some(
        ([tokenLower, target]) =>
          target.kind === 'bot' &&
          findBoundaryMatches(remainingLower, remaining, tokenLower, {
            strictCjkTrailing: true
          }).length > 0
      )
    if (parsed.botMentioned || parsed.agentMentioned || explicitPickedBotMatched) {
      seenKeys.add('bot')
      targets.push({
        kind: 'bot',
        displayName: bot.displayName,
        handle: bot.handle
      })
    }
  }

  return {
    mentionedUserIds: Array.from(userIdSet),
    mentionTargets: targets
  }
}

export interface MentionSegment {
  text: string
  kind: 'text' | 'mention_me' | 'mention_user' | 'mention_bot'
  userId?: string | null
}

const BOT_HANDLE_TOKENS = [
  'tboat-assistant',
  'tboat-bot',
  'tboat_bot',
  'tboat 助手',
  'tboat助手',
  '需求助手',
  'tboat',
  'agent',
  'bot',
  'agy',
  '助手'
]

/**
 * Splits group chat human message text into styled inline segments for `@DisplayName` and `@bot`.
 * Highlights `@currentUser` separately as `mention_me`.
 */
export function tokenizeGroupMessageMentions(
  content: string,
  options: {
    members: ServerSessionMember[]
    botHandle?: string | null
    currentUserId?: string | null
    mentionTargets?: MessageMentionTarget[]
  }
): MentionSegment[] {
  if (!content) return []

  type Candidate = {
    tokenLower: string
    kind: 'mention_me' | 'mention_user' | 'mention_bot'
    userId?: string | null
    strictCjkTrailing?: boolean
  }

  const candidateMap = new Map<string, Candidate>()

  const registerUser = (displayName: string, userId?: string | null) => {
    const trimmed = displayName.trim()
    if (!trimmed) return
    const tokenLower = `@${trimmed.toLowerCase()}`
    const isMe = Boolean(options.currentUserId && userId && userId === options.currentUserId)
    const existing = candidateMap.get(tokenLower)
    if (!existing || existing.kind === 'mention_bot' || (isMe && existing.kind !== 'mention_me')) {
      candidateMap.set(tokenLower, {
        tokenLower,
        kind: isMe ? 'mention_me' : 'mention_user',
        userId: userId ?? null
      })
    }
  }

  // 1. Register explicit human targets first (preserves highlight even if member later left)
  const explicitHumanTokens = new Set<string>()
  for (const target of options.mentionTargets ?? []) {
    if (target.kind !== 'bot') {
      registerUser(target.displayName, target.userId)
      if (target.displayName?.trim()) {
        explicitHumanTokens.add(`@${target.displayName.trim().toLowerCase()}`)
      }
      if (target.handle && target.handle !== target.displayName) {
        registerUser(target.handle, target.userId)
      }
      if (target.handle?.trim()) {
        explicitHumanTokens.add(`@${target.handle.trim().toLowerCase()}`)
      }
    }
  }

  // 2. Register active human members (wins over generic bot keywords)
  for (const member of options.members) {
    registerUser(member.displayName, member.userId)
  }

  // 3. Register explicit bot targets from mentionTargets (without overwriting explicit human targets)
  for (const target of options.mentionTargets ?? []) {
    if (target.kind === 'bot') {
      const handle = (target.handle || target.displayName || '').trim()
      if (handle) {
        const tokenLower = `@${handle.toLowerCase()}`
        if (!explicitHumanTokens.has(tokenLower)) {
          candidateMap.set(tokenLower, {
            tokenLower,
            kind: 'mention_bot',
            strictCjkTrailing: true
          })
        }
      }
      if (target.displayName?.trim()) {
        const tokenLower = `@${target.displayName.trim().toLowerCase()}`
        if (!explicitHumanTokens.has(tokenLower)) {
          candidateMap.set(tokenLower, {
            tokenLower,
            kind: 'mention_bot',
            strictCjkTrailing: true
          })
        }
      }
    }
  }

  // 4. Register generic bot/agent keywords at lowest priority (never override human members)
  const botHandles = new Set<string>(BOT_HANDLE_TOKENS)
  for (const mention of extractAgentMentions(content).rawMentions) {
    botHandles.add(mention.slice(1).toLowerCase())
  }
  botHandles.add((options.botHandle || REQUIREMENT_BOT_HANDLE).toLowerCase())
  for (const h of botHandles) {
    const tokenLower = `@${h}`
    if (!candidateMap.has(tokenLower)) {
      candidateMap.set(tokenLower, {
        tokenLower,
        kind: 'mention_bot',
        strictCjkTrailing: true
      })
    }
  }

  const candidates = Array.from(candidateMap.values()).sort((a, b) => {
    if (b.tokenLower.length !== a.tokenLower.length) {
      return b.tokenLower.length - a.tokenLower.length
    }
    const aBot = a.kind === 'mention_bot' ? 1 : 0
    const bBot = b.kind === 'mention_bot' ? 1 : 0
    return aBot - bBot
  })

  const lower = content.toLowerCase()
  const matches: Array<{ start: number; end: number; candidate: Candidate }> = []
  const consumed: Array<[number, number]> = []

  for (const cand of candidates) {
    const spans = findBoundaryMatches(lower, content, cand.tokenLower, {
      strictCjkTrailing: cand.strictCjkTrailing
    })
    for (const [start, end] of spans) {
      if (overlapsConsumed(start, end, consumed)) continue
      consumed.push([start, end])
      matches.push({ start, end, candidate: cand })
    }
  }

  if (matches.length === 0) {
    return [{ text: content, kind: 'text' }]
  }

  matches.sort((a, b) => a.start - b.start)
  const segments: MentionSegment[] = []
  let cursor = 0
  for (const m of matches) {
    if (m.start > cursor) {
      segments.push({ text: content.slice(cursor, m.start), kind: 'text' })
    }
    segments.push({
      text: content.slice(m.start, m.end),
      kind: m.candidate.kind,
      userId: m.candidate.userId
    })
    cursor = m.end
  }
  if (cursor < content.length) {
    segments.push({ text: content.slice(cursor), kind: 'text' })
  }
  return segments
}
