import type { EnabledAgents } from '../../shared/types'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRight,
  ArrowUp,
  AtSign,
  Bot,
  Check,
  ChevronDown,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Layers,
  Loader2,
  Lock,
  LogOut,
  Paperclip,
  Search,
  Sparkles,
  Square,
  UserMinus,
  UserPlus,
  Users,
  X
} from 'lucide-react'
import { getCardRecipientStageIds, orderStages } from '@tboat/protocol'
import type {
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentModelCatalog,
  AiProviderStatus,
  AppSettings,
  ApprovalDecision,
  AvailableSkillItem,
  LocalAttachment,
  LocalMessageBlock,
  LocalSessionSummary,
  MentionTriageRecord,
  MentionTriageSuggestedAction,
  PermissionMode,
  PromptMentionRef,
  PromptSkillRef,
  ReasoningEffort,
  RequirementBotSessionSnapshot,
  RespondAskQuestionInput,
  ServiceTier,
  UpdateRequirementBotConfigInput
} from '../../shared/types'
import { useI18n } from '../i18n'
import {
  formatBytes,
  formatShortTime,
  REQUIREMENT_BOT_HANDLE,
  type BotActionItem,
  type MessageMentionTarget,
  type Requirement,
  type RequirementGroupBotProfile,
  type ServerMessage,
  type ServerSession,
  type ServerTeamMember
} from '../lib/utils'
import {
  isGroupMemberLocked,
  isMandatoryRequirementMember,
  resolveActiveGroupMentions,
  shouldAutoAskGroupBot
} from '../lib/group-mentions'
import type { FileLinkHandler } from '../../shared/file-link'
import { BotReplies, BotReply, type ApprovalBlock } from './BotReply'
import { GroupMessageLines, useGroupReply } from './GroupReply'
import { MessageToggleContext } from './CollapsibleMessageText'
import { isAtBottom, MessageNavigator } from './MessageNavigator'
import { groupChatThreads, botTriggerId } from '../lib/group-replies'
import { isPendingQuestion, QuestionPanel, type AskQuestionBlock } from './QuestionPanel'
import {
  COMPOSER_SUBMIT_CLASS,
  COMPOSER_TEXTAREA_CLASS,
  COMPOSER_TOOL_CLASS,
  CompactionStatus,
  ComposerControls,
  chatWidthClass,
  shouldSubmitComposer,
  useComposerAttachments,
  useComposerHeight,
  type ComposerPopoverId
} from './ComposerControls'
import {
  appendMention,
  detectMentionTrigger,
  MentionChips,
  MentionMenu,
  useMentionMenu,
  type MemberMentionItem,
  type MentionMenuItem
} from './ComposerMenus'
import { MotionCollapse, PortalPopover } from './Motion'
import { REQ_TONE_STYLES, StageGlyph } from './RequirementFlowPrimitives'
import {
  RequirementStatusTransitionRow,
  RequirementWorkflowCard
} from './RequirementWorkflowCard'
import { RichMarkdown } from './RichMarkdown'

export interface RequirementGroupMessageSendExtras {
  askBotExplicit?: boolean
  replyToMessageId?: string
  attachments?: LocalAttachment[]
  skills?: PromptSkillRef[]
  mentions?: PromptMentionRef[]
}

export interface GroupChatScrollPosition {
  scrollTop: number
  messageId?: string
  offset: number
}

export interface RequirementGroupChatPaneProps {
  scrollPositions: Map<string, GroupChatScrollPosition>
  settings: AppSettings
  requirement: Requirement
  groupSession: ServerSession | null
  botProfile: RequirementGroupBotProfile | null
  messages: ServerMessage[]
  loading: boolean
  currentUserId: string | null
  teamMembers?: ServerTeamMember[]
  highlightMessageId?: string | null
  unreadMentionMessageIds?: string[]
  draftPrefill?: { nonce: number; text: string; append?: boolean } | null
  onConsumeDraftPrefill?: () => void
  triageByMessageId: Record<string, MentionTriageRecord>
  autoTriageEnabled?: boolean
  // Full Agent Workbench Bot Session & Streaming Controls (v2.1)
  botSession: RequirementBotSessionSnapshot | null
  botLiveBlocks: LocalMessageBlock[]
  botPendingApproval: ApprovalBlock | null
  botPendingQuestion: AskQuestionBlock | null
  botRunning: boolean
  activeBotReplyIds?: string[]
  providers: AiProviderStatus[]
  enabledAgents?: EnabledAgents
  modelCatalog: Partial<Record<AgentKind, AgentModelCatalog>>
  capability?: AgentCapabilitiesSnapshot
  sessions: LocalSessionSummary[]
  showUsageMetrics?: boolean
  defaultAgentType: AgentKind
  defaultModelId: string | null
  defaultEffort: ReasoningEffort | null
  defaultServiceTier: ServiceTier
  defaultPermissionMode: PermissionMode
  onSwitchBotConfig: (patch: UpdateRequirementBotConfigInput['patch']) => Promise<void>
  onRefreshCatalog: () => Promise<void>
  onCompactBotSession: () => Promise<void>
  onAbortBotTurn: () => Promise<void>
  onFileLink: FileLinkHandler
  onRevealBrowser: () => void
  onRespondBotApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>
  onRespondBotQuestion: (questionId: string, answers: RespondAskQuestionInput) => Promise<void>
  onOpenProviderSettings?: (kind?: AgentKind) => void
  onSendMessage: (
    content: string,
    mentionedUserIds: string[],
    mentionTargets: MessageMentionTarget[],
    extras?: RequirementGroupMessageSendExtras
  ) => Promise<void>
  onExecuteBotAction: (
    messageId: string,
    action: BotActionItem,
    cancel?: boolean
  ) => Promise<void>
  onCardAction: (
    message: ServerMessage,
    action: 'apply' | 'ignore' | 'resolve',
    stageId: string
  ) => Promise<void>
  onTriggerTriage: (message: ServerMessage, force: boolean) => Promise<void>
  onExecuteTriageAction: (
    record: MentionTriageRecord,
    action: MentionTriageSuggestedAction
  ) => Promise<void>
  onDismissTriage: (record: MentionTriageRecord) => Promise<void>
  requirementTabs: LocalSessionSummary[]
  onJumpToSession: (sessionId: string) => void
  onOpenNewSessionModal: (opts?: {
    initialPrompt?: string | null
    suggestedTitle?: string | null
    stageId?: string | null
  }) => void
  onQuoteToSession: (markdown: string) => void
  onOpenRequirementInspector: () => void
  onAddGroupMembers?: (groupSessionId: string, userIds: string[]) => Promise<void>
  onRemoveGroupMember?: (groupSessionId: string, userId: string) => Promise<void>
}

type GroupMentionItem = MemberMentionItem | MentionMenuItem

const FORMAL_WORKFLOW_TRIAGE_CARD_KINDS = new Set<MentionTriageRecord['cardKind']>([
  'task_dispatch',
  'rework',
  'contract_change',
  'handoff'
])

function getInitialChar(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return '?'
  return Array.from(trimmed)[0]?.toUpperCase() || '?'
}

export function RequirementGroupChatPane({
  scrollPositions,
  settings,
  requirement,
  groupSession,
  botProfile,
  messages,
  loading,
  currentUserId,
  teamMembers = [],
  highlightMessageId = null,
  unreadMentionMessageIds = [],
  draftPrefill = null,
  onConsumeDraftPrefill,
  triageByMessageId,
  autoTriageEnabled = true,
  botSession,
  botLiveBlocks,
  botPendingApproval,
  botPendingQuestion,
  botRunning,
  activeBotReplyIds = [],
  providers,
  enabledAgents,
  modelCatalog,
  capability,
  sessions,
  showUsageMetrics = true,
  defaultAgentType,
  defaultModelId,
  defaultEffort,
  defaultServiceTier,
  defaultPermissionMode,
  onSwitchBotConfig,
  onRefreshCatalog,
  onCompactBotSession,
  onAbortBotTurn,
  onFileLink,
  onRevealBrowser,
  onRespondBotApproval,
  onRespondBotQuestion,
  onOpenProviderSettings,
  onSendMessage,
  onExecuteBotAction,
  onCardAction,
  onTriggerTriage,
  onExecuteTriageAction,
  onDismissTriage,
  requirementTabs,
  onJumpToSession,
  onOpenNewSessionModal,
  onQuoteToSession,
  onOpenRequirementInspector,
  onAddGroupMembers,
  onRemoveGroupMember
}: RequirementGroupChatPaneProps): React.JSX.Element {
  const { t, locale } = useI18n()

  const { attachments, setAttachments, handlePickFiles, handlePaste, handleDrop } = useComposerAttachments()
  const [selectedSkills, setSelectedSkills] = useState<PromptSkillRef[]>([])
  const [selectedMentions, setSelectedMentions] = useState<PromptMentionRef[]>([])
  const [composerPopover, setComposerPopover] = useState<ComposerPopoverId>(null)
  const [sending, setSending] = useState(false)
  const [contextExpanded, setContextExpanded] = useState(false)
  const [rosterOpen, setRosterOpen] = useState(false)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [inviteSearch, setInviteSearch] = useState('')
  const [selectedInviteIds, setSelectedInviteIds] = useState<string[]>([])
  const [invitingMembers, setInvitingMembers] = useState(false)
  const [confirmRemoveUserId, setConfirmRemoveUserId] = useState<string | null>(null)
  const [removingUserId, setRemovingUserId] = useState<string | null>(null)
  const [confirmLeave, setConfirmLeave] = useState(false)
  const [leavingGroup, setLeavingGroup] = useState(false)
  const [localHighlightMsgId, setLocalHighlightMsgId] = useState<string | null>(null)
  const [visitedMentionIds, setVisitedMentionIds] = useState<string[]>([])
  const [scrolledUpMentionIds, setScrolledUpMentionIds] = useState<string[]>([])
  const prevMessageIdsRef = useRef<Set<string>>(new Set())
  const localHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // @mention autocomplete state
  const [mentionTrigger, setMentionTrigger] = useState<ReturnType<typeof detectMentionTrigger>>(null)
  const mentionQuery = mentionTrigger?.query ?? null
  const [mentionActiveIdx, setMentionActiveIdx] = useState<number>(0)

  // /skill autocomplete state
  const [skillQuery, setSkillQuery] = useState<string | null>(null)
  const [skillStartPos, setSkillStartPos] = useState<number>(0)
  const [skillActiveIdx, setSkillActiveIdx] = useState<number>(0)

  const [busyBotActionKey, setBusyBotActionKey] = useState<string | null>(null)
  const [visibilityTick, setVisibilityTick] = useState(0)

  const rosterBtnRef = useRef<HTMLButtonElement | null>(null)
  const composerDockRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const streamRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const followBottom = useRef(false)
  const pickedMentionsRef = useRef<Map<string, MessageMentionTarget>>(new Map())
  const chatMaxWidthClass = chatWidthClass(settings.chatWidth)

  // Foreground-only auto-triage guards (compliant with vendor ToS: never runs in background)
  const triggeredTriageIdsRef = useRef<Set<string>>(new Set())
  const triagingInFlightRef = useRef<boolean>(false)

  const botDisplayName = botProfile?.displayName || t('req.groupChat.botName')
  const botHandle = botProfile?.handle || REQUIREMENT_BOT_HANDLE
  const effectiveBotAgent = botSession?.agentType ?? defaultAgentType
  const effectiveBotModelId = botSession ? botSession.modelId : defaultModelId
  const effectiveBotEffort = botSession ? botSession.reasoningEffort : defaultEffort
  const effectiveBotTier = botSession?.serviceTier ?? defaultServiceTier
  const effectiveBotPermission = botSession?.permissionMode ?? defaultPermissionMode

  const orderedStages = useMemo(
    () => orderStages(requirement.stages ?? []),
    [requirement.stages]
  )
  const doneStagesCount = useMemo(
    () => orderedStages.filter((s) => s.status === 'done' || s.status === 'skipped').length,
    [orderedStages]
  )
  const handoffCount = requirement.latestHandoffs?.length ?? 0

  const stageNamesByUserId = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const s of orderedStages) {
      if (!s.assigneeUserId) continue
      const arr = map.get(s.assigneeUserId) ?? []
      arr.push(s.name)
      map.set(s.assigneeUserId, arr)
    }
    return map
  }, [orderedStages])

  const members = useMemo(() => groupSession?.members ?? [], [groupSession?.members])
  const memberUserIdSet = useMemo(() => new Set(members.map((m) => m.userId)), [members])
  const hasLoadedMembers = Boolean(groupSession && Array.isArray(groupSession.members))
  const isCurrentUserMember = useMemo(() => {
    if (!hasLoadedMembers || !currentUserId) return true
    return (
      memberUserIdSet.has(currentUserId) ||
      isMandatoryRequirementMember(requirement, currentUserId)
    )
  }, [hasLoadedMembers, currentUserId, memberUserIdSet, requirement])
  const myGroupMember = useMemo(
    () => (currentUserId ? members.find((m) => m.userId === currentUserId) ?? null : null),
    [currentUserId, members]
  )
  const isCurrentUserViewer = myGroupMember?.role === 'viewer'
  const canManageGroupMembers = isCurrentUserMember && !isCurrentUserViewer
  const canComposeMessage = isCurrentUserMember && !isCurrentUserViewer
  const groupReply = useGroupReply(canComposeMessage, messages, streamRef, textareaRef, currentUserId, members)
  const { text: draft, setText: setDraft } = groupReply
  useComposerHeight(textareaRef, draft)
  const isMeLocked = useMemo(() => {
    if (!currentUserId) return false
    if (myGroupMember) return isGroupMemberLocked(requirement, myGroupMember).locked
    return isMandatoryRequirementMember(requirement, currentUserId)
  }, [currentUserId, myGroupMember, requirement])
  const invitableTeamMembers = useMemo(() => {
    const q = inviteSearch.trim().toLowerCase()
    return teamMembers.filter((tm) => {
      if (memberUserIdSet.has(tm.userId)) return false
      if (!q) return true
      return (
        tm.displayName.toLowerCase().includes(q) ||
        tm.email.toLowerCase().includes(q)
      )
    })
  }, [teamMembers, memberUserIdSet, inviteSearch])

  const mentionMenu = useMentionMenu({
    query: mentionQuery,
    agentType: effectiveBotAgent,
    capability,
    workspacePath: botSession?.workspacePath ?? null,
    sessions,
    currentSessionId: botSession?.sessionId ?? null
  })
  const { category, onSelectCategory, items: contextItems } = mentionMenu

  const mentionOptions = useMemo<MemberMentionItem[]>(() => {
    const opts: MemberMentionItem[] = [
      {
        key: 'bot',
        kind: 'bot',
        displayName: botDisplayName,
        handle: botHandle,
        subtitle: t('req.groupChat.botCapabilityHint')
      }
    ]
    for (const m of members) {
      const stages = stageNamesByUserId.get(m.userId)
      opts.push({
        key: `user:${m.userId}`,
        kind: 'user',
        userId: m.userId,
        displayName: m.displayName,
        handle: m.displayName,
        initial: getInitialChar(m.displayName),
        subtitle: stages?.length ? stages.join(' · ') : m.email
      })
    }
    return opts
  }, [botDisplayName, botHandle, members, stageNamesByUserId, t])

  const filteredMentions = useMemo<GroupMentionItem[]>(() => {
    if (mentionQuery === null) return []
    if (category !== 'all' && category !== 'member') return contextItems
    const q = mentionQuery.trim().toLowerCase()
    const people = !q ? mentionOptions : mentionOptions.filter(
      (opt) =>
        opt.displayName.toLowerCase().includes(q) ||
        opt.handle.toLowerCase().includes(q) ||
        (opt.subtitle?.toLowerCase().includes(q) ?? false) ||
        (opt.kind === 'bot' && ('bot'.includes(q) || 'tboat'.includes(q) || '助手'.includes(q)))
    )
    // Keep other categories within reach even in a large group.
    return category === 'member' ? people : [...people.slice(0, 5), ...contextItems]
  }, [category, contextItems, mentionOptions, mentionQuery])

  const filteredSkills = useMemo(() => {
    if (skillQuery === null) return []
    const q = skillQuery.trim().toLowerCase()
    const list = (capability?.skills ?? []).filter(
      (sk) => !selectedSkills.some((picked) => picked.slug === sk.slug)
    )
    if (!q) return list.slice(0, 24)
    return list
      .filter(
        (sk) =>
          sk.slug.toLowerCase().includes(q) ||
          sk.name.toLowerCase().includes(q) ||
          sk.description.toLowerCase().includes(q)
      )
      .slice(0, 24)
  }, [capability, selectedSkills, skillQuery])

  useEffect(() => {
    setMentionActiveIdx(0)
    if (mentionQuery === null) onSelectCategory('all')
  }, [mentionQuery, category, onSelectCategory])

  useEffect(() => {
    setSkillActiveIdx(0)
  }, [skillQuery, filteredSkills.length])

  // Track window foreground visibility so foreground-only auto-triage runs only when visible
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        setVisibilityTick((n) => n + 1)
      }
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  const lastAppliedDraftPrefillNonceRef = useRef<number | null>(null)
  const onConsumeDraftPrefillRef = useRef(onConsumeDraftPrefill)
  onConsumeDraftPrefillRef.current = onConsumeDraftPrefill

  // Apply prefilled reply text strictly once per nonce (e.g. fallback if post_group_reply fails)
  useEffect(() => {
    if (!draftPrefill?.text) return
    if (draftPrefill.nonce === lastAppliedDraftPrefillNonceRef.current) return
    lastAppliedDraftPrefillNonceRef.current = draftPrefill.nonce
    setDraft(previous => draftPrefill.append && previous.trimEnd()
      ? `${previous.trimEnd()}\n\n${draftPrefill.text}`
      : draftPrefill.text)
    onConsumeDraftPrefillRef.current?.()
    requestAnimationFrame(() => {
      textareaRef.current?.focus()
    })
  }, [draftPrefill])

  const orderedMessages = useMemo(() => {
    return [...messages].sort((a, b) => {
      const sa = typeof a.seq === 'number' ? a.seq : 0
      const sb = typeof b.seq === 'number' ? b.seq : 0
      if (sa !== sb) return sa - sb
      return a.createdAt.localeCompare(b.createdAt)
    })
  }, [messages])

  const threads = useMemo(() => groupChatThreads(orderedMessages), [orderedMessages])

  // A single turn can publish several receipts. Attach the local process once and
  // show only actions that are missing from the shared conversation.
  const publishedReplies = useMemo(() => {
    const byTrigger = new Map<string, { firstId: string; actionIds: Set<string> }>()
    for (const msg of orderedMessages) {
      if (!currentUserId || msg.invokedByUserId !== currentUserId || msg.authorType !== 'agent') continue
      const trigger = botTriggerId(msg)
      if (!trigger) continue
      const entry = byTrigger.get(trigger) ?? { firstId: msg.id, actionIds: new Set<string>() }
      for (const action of msg.botAction?.actions ?? []) entry.actionIds.add(action.id)
      byTrigger.set(trigger, entry)
    }
    return byTrigger
  }, [orderedMessages, currentUserId])

  // Foreground-only compliant auto-triage trigger: runs strictly when user is actively viewing this pane
  useEffect(() => {
    if (!autoTriageEnabled || !currentUserId) return
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    if (triagingInFlightRef.current) return

    const nextPending = orderedMessages.find((msg) => {
      if (triggeredTriageIdsRef.current.has(msg.id)) return false
      const isWorkflowCard = msg.messageKind === 'workflow_card' || Boolean(msg.cardPayload)
      const card = msg.cardPayload
      if (!isWorkflowCard || !card || !FORMAL_WORKFLOW_TRIAGE_CARD_KINDS.has(card.cardKind)) {
        return false
      }
      const myRecipientStatus = card.recipientStatuses?.[currentUserId]
      if (
        card.status === 'resolved' ||
        card.status === 'ignored' ||
        myRecipientStatus === 'resolved' ||
        myRecipientStatus === 'ignored'
      ) {
        return false
      }
      const isMentionedMe = Boolean(
        (msg.mentionedUserIds ?? []).includes(currentUserId) ||
          (card.targetUserIds ?? []).includes(currentUserId)
      )
      if (!isMentionedMe || getCardRecipientStageIds(card, currentUserId).length !== 1) return false
      const rec = triageByMessageId[msg.id]
      return (
        rec?.status === 'pending' &&
        rec.userId === currentUserId &&
        FORMAL_WORKFLOW_TRIAGE_CARD_KINDS.has(rec.cardKind)
      )
    })

    if (!nextPending) return
    triggeredTriageIdsRef.current.add(nextPending.id)
    triagingInFlightRef.current = true
    void onTriggerTriage(nextPending, false)
      .catch(() => undefined)
      .finally(() => {
        triagingInFlightRef.current = false
        setVisibilityTick((n) => n + 1)
      })
  }, [
    autoTriageEnabled,
    currentUserId,
    requirement.id,
    orderedMessages,
    triageByMessageId,
    visibilityTick,
    onTriggerTriage
  ])

  const updateDraftWithTriggerScan = useCallback((value: string, caret: number) => {
    setDraft(value)
    const before = value.slice(0, caret)

    const mention = detectMentionTrigger(before)
    setMentionTrigger(mention)
    if (mention) {
      setSkillQuery(null)
      return
    }

    const slashMatch = /(?:^|[，。！？；：、（）【】\s])\/([^\s/]{0,32})$/.exec(before)
    if (slashMatch) {
      const query = slashMatch[1] ?? ''
      setSkillQuery(query)
      setSkillStartPos(before.length - query.length - 1)
      return
    }
    setSkillQuery(null)
  }, [])

  const insertMentionOption = (item: GroupMentionItem) => {
    if (!mentionTrigger) return
    const before = draft.slice(0, mentionTrigger.startIndex)
    const after = draft.slice(mentionTrigger.endIndex)
    let prefix = before
    if ('mention' in item) {
      setSelectedMentions((prev) => appendMention(prev, item.mention))
    } else {
      const token = `@${item.handle}`
      // The group parser expects @bot at a token boundary, including after Chinese text.
      if (item.kind === 'bot' && before && !/\s$/.test(before)) prefix += ' '
      prefix += `${token} `
      pickedMentionsRef.current.set(token.toLowerCase(), {
        kind: item.kind,
        userId: item.userId ?? null,
        displayName: item.displayName,
        handle: item.handle
      })
    }
    setDraft(prefix + after)
    setMentionTrigger(null)
    requestAnimationFrame(() => {
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(prefix.length, prefix.length)
    })
  }

  const pickBotWorkspace = async () => {
    const result = await window.tboat.workspace.pickFolder()
    if (!result.canceled && result.path) await onSwitchBotConfig({ workspacePath: result.path })
    textareaRef.current?.focus()
  }

  const insertSkillOption = useCallback(
    (skill: AvailableSkillItem) => {
      const el = textareaRef.current
      const caret = el?.selectionStart ?? draft.length
      const before = draft.slice(0, skillQuery !== null ? skillStartPos : caret)
      const after = draft.slice(caret)
      const next = `${before}${after}`

      setSelectedSkills((prev) =>
        prev.some((s) => s.slug === skill.slug)
          ? prev
          : [
              ...prev,
              {
                slug: skill.slug,
                name: skill.name,
                path: skill.path,
                source: skill.source
              }
            ]
      )
      setDraft(next)
      setSkillQuery(null)
      requestAnimationFrame(() => {
        if (el) {
          el.focus()
          el.setSelectionRange(before.length, before.length)
        }
      })
    },
    [draft, skillQuery, skillStartPos]
  )

  const resolveMentionsForContent = useCallback(
    (content: string): { mentionedUserIds: string[]; mentionTargets: MessageMentionTarget[] } =>
      resolveActiveGroupMentions(
        content,
        members,
        { displayName: botDisplayName, handle: botHandle },
        pickedMentionsRef.current,
        groupReply.authorId
      ),
    [botDisplayName, botHandle, members, groupReply.authorId]
  )

  const handleSubmit = async (askBotExplicit = false) => {
    if (!canComposeMessage) return
    const raw = draft.trim()
    const hasExtras = attachments.length > 0 || selectedSkills.length > 0
    if ((!raw && !askBotExplicit && !hasExtras) || sending) return

    const rawResolved = raw ? resolveMentionsForContent(raw) : null
    const rawHasBotMention = Boolean(rawResolved?.mentionTargets.some((target) => target.kind === 'bot'))
    const rawHasHumanMention = Boolean(rawResolved && rawResolved.mentionedUserIds.length > 0)
    const effectiveAskBot = shouldAutoAskGroupBot({
      askBotExplicit,
      hasAttachments: attachments.length > 0,
      hasSkills: selectedSkills.length > 0,
      hasPromptMentions: selectedMentions.length > 0,
      hasHumanMentions: rawHasHumanMention,
      hasBotMention: rawHasBotMention
    })
    const text =
      effectiveAskBot && raw && !rawHasBotMention
        ? `@${botHandle} ${raw}`
        : effectiveAskBot && !raw && groupReply.target && !hasExtras
          ? `@${botHandle}`
        : effectiveAskBot && !raw
          ? `@${botHandle} ${
              selectedSkills.length > 0
                ? t('chat.defaultSkillPrompt')
                : t('req.groupChat.botCapabilityHint')
            }`
          : raw

    const { mentionedUserIds, mentionTargets } =
      text === raw && rawResolved ? rawResolved : resolveMentionsForContent(text)
    const sendAttachments = attachments.length > 0 ? [...attachments] : undefined
    const sendSkills = selectedSkills.length > 0 ? [...selectedSkills] : undefined
    const sendMentions = selectedMentions.length > 0 ? selectedMentions : undefined

    groupReply.clear()
    setAttachments([])
    setSelectedSkills([])
    setSelectedMentions([])
    setMentionTrigger(null)
    setSkillQuery(null)
    pickedMentionsRef.current.clear()
    setSending(true)
    try {
      await onSendMessage(text, mentionedUserIds, mentionTargets, {
        askBotExplicit: effectiveAskBot,
        replyToMessageId: groupReply.target?.id,
        attachments: sendAttachments,
        skills: sendSkills,
        mentions: sendMentions
      })
    } catch {
      groupReply.restore()
      if (sendAttachments) setAttachments(sendAttachments)
      if (sendSkills) setSelectedSkills(sendSkills)
      if (sendMentions) setSelectedMentions(sendMentions)
    } finally {
      setSending(false)
    }
  }

  const handleBotActionClick = async (
    messageId: string,
    action: BotActionItem,
    cancel = false
  ) => {
    const key = `${messageId}:${action.id}`
    if (busyBotActionKey) return
    setBusyBotActionKey(key)
    try {
      await onExecuteBotAction(messageId, action, cancel)
    } finally {
      setBusyBotActionKey(null)
    }
  }

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionTrigger && e.key === 'Escape') {
      e.preventDefault()
      setMentionTrigger(null)
      return
    }
    if (mentionTrigger && filteredMentions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setMentionActiveIdx((i) => (i + 1) % filteredMentions.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setMentionActiveIdx((i) => (i - 1 + filteredMentions.length) % filteredMentions.length)
        return
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault()
        const target = filteredMentions[mentionActiveIdx] ?? filteredMentions[0]
        if (target) insertMentionOption(target)
        return
      }
    }

    if (skillQuery !== null && filteredSkills.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSkillActiveIdx((i) => (i + 1) % filteredSkills.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSkillActiveIdx((i) => (i - 1 + filteredSkills.length) % filteredSkills.length)
        return
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault()
        const target = filteredSkills[skillActiveIdx] ?? filteredSkills[0]
        if (target) insertSkillOption(target)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setSkillQuery(null)
        return
      }
    }

    if (e.key === 'Escape' && groupReply.target && !e.nativeEvent.isComposing) {
      e.preventDefault()
      e.stopPropagation()
      groupReply.select(null)
      return
    }
    if (shouldSubmitComposer(e, settings.sendKey)) {
      e.preventDefault()
      void handleSubmit(false)
    }
  }

  const renderBotActionStatusChip = (status: BotActionItem['status']): React.JSX.Element => {
    switch (status) {
      case 'executed':
        return (
          <span className={`studio-meta font-medium ${REQ_TONE_STYLES.success.text}`}>
            <Check strokeWidth={2} className="size-2.5" />
            {t('req.groupChat.botActionExecuted')}
          </span>
        )
      case 'queued':
        return (
          <span className={`studio-meta ${REQ_TONE_STYLES.warning.text}`}>
            {t('req.groupChat.botActionQueued')}
          </span>
        )
      case 'needs_confirmation':
        return (
          <span className={`studio-meta ${REQ_TONE_STYLES.accent.text}`}>
            {t('req.groupChat.botActionNeedsConfirm')}
          </span>
        )
      case 'failed':
        return (
          <span className={`studio-meta ${REQ_TONE_STYLES.danger.text}`}>
            {t('req.groupChat.botActionFailed')}
          </span>
        )
      case 'cancelled':
      default:
        return (
          <span className="studio-meta">
            {t('req.groupChat.botActionCancelled')}
          </span>
        )
    }
  }

  const renderBotActions = (messageId: string, actions: BotActionItem[], canConfirm: boolean) => actions.length > 0 && (
    <div className="divide-y divide-[var(--border-hairline)] pl-1 pt-0.5">
      {actions.map((act) => {
        const busy = busyBotActionKey === `${messageId}:${act.id}`
        const targetTab = act.sessionId && requirementTabs.find((tab) => tab.id === act.sessionId)
        return (
          <div
            key={act.id}
            className="flex flex-wrap items-center justify-between gap-2 py-2"
          >
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              {renderBotActionStatusChip(act.status)}
              <span className="truncate text-caption text-[var(--ink-primary)]">
                {act.summary}
              </span>
              {act.error && (
                <span className={`text-micro ${REQ_TONE_STYLES.danger.text}`}>
                  ({act.error})
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {targetTab && (
                <button
                  type="button"
                  onClick={() => onJumpToSession(targetTab.id)}
                  className="studio-action studio-action-accent"
                >
                  <span>{t('req.groupChat.jumpToSession')}</span>
                  <ArrowRight strokeWidth={1.6} className="size-3" />
                </button>
              )}

              {act.status === 'needs_confirmation' && canConfirm && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleBotActionClick(messageId, act, false)}
                    className="studio-press studio-primary inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-caption font-medium disabled:opacity-40"
                  >
                    {busy && (
                      <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                    )}
                    <span>{t('req.groupChat.botActionConfirm')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleBotActionClick(messageId, act, true)}
                    className="inline-flex h-7 items-center rounded-lg px-2 text-caption text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
                  >
                    {t('req.groupChat.botActionCancel')}
                  </button>
                </>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )

  const renderPublishedReply = (reply: ServerMessage) => {
    const mine = Boolean(currentUserId && reply.invokedByUserId === currentUserId)
    const triggerId = botTriggerId(reply)
    const process = mine && triggerId && publishedReplies.get(triggerId)?.firstId === reply.id
      ? botSession?.processByReplyToMessageId[triggerId]
      : undefined
    return (
      <BotReply
        key={reply.id}
        message={reply}
        replyAction={groupReply.action(reply)}
        botDisplayName={reply.botAction?.botName || reply.authorDisplayName || botDisplayName}
        highlighted={effectiveHighlightMsgId === reply.id}
        blocks={process?.blocks}
        durationMs={process?.durationMs}
        showUsageMetrics={showUsageMetrics}
        onRespondApproval={mine ? onRespondBotApproval : undefined}
        onFileLink={mine ? onFileLink : undefined}
        onRevealBrowser={mine ? onRevealBrowser : undefined}
      >
        {renderBotActions(reply.id, reply.botAction?.actions ?? [], mine)}
      </BotReply>
    )
  }

  const renderLocalBotRecord = (triggerId: string) => {
    if (!botSession) return null
    const process = botSession.processByReplyToMessageId[triggerId]
    if (!process) return null
    const published = publishedReplies.get(triggerId)
    const missing = process.localReceipts?.filter(({ action }) => !published?.actionIds.has(action.id)) ?? []
    if (!missing.length && (!process.timeoutNotice || published)) return null
    const content = [...new Set(missing.map(r => r.content)), process.timeoutNotice].filter(Boolean).join(' ')
    return (
      <BotReply
        botDisplayName={`${botDisplayName} · ${t('memories.scope.private')}`}
        agentType={botSession.agentType}
        blocks={[...(!published ? process.blocks : []), { type: 'text', id: triggerId, text: content }]}
        durationMs={process.durationMs}
        showUsageMetrics={showUsageMetrics}
        onRespondApproval={onRespondBotApproval}
        onFileLink={onFileLink}
        onRevealBrowser={onRevealBrowser}
      >
        {renderBotActions(triggerId, missing.map(r => r.action), false)}
      </BotReply>
    )
  }

  const pendingQuestions = botLiveBlocks.filter(isPendingQuestion)
  if (botPendingQuestion && !botLiveBlocks.some(b => b.type === 'ask_question' && b.questionId === botPendingQuestion.questionId)) {
    pendingQuestions.push(botPendingQuestion)
  }
  const hasLiveBotTurn = botRunning || botLiveBlocks.some(b => !isPendingQuestion(b)) || Boolean(botPendingApproval)
  const canSendMessage = Boolean(draft.trim() || attachments.length > 0 || selectedSkills.length > 0)
  const liveTriggerId = orderedMessages.find(msg =>
    msg.authorType === 'human' && msg.authorUserId === currentUserId && activeBotReplyIds.includes(msg.id)
  )?.id ?? (hasLiveBotTurn && (botSession?.status === 'running' || botSession?.status === 'waiting_approval')
    ? botSession.activeMessage?.botReplyToMessageId : undefined)
  const liveBotReply = hasLiveBotTurn && !botSession?.compactionStartedAt && (
    <BotReply
      botDisplayName={botDisplayName}
      agentType={effectiveBotAgent}
      running={botRunning}
      blocks={botLiveBlocks}
      durationMs={botRunning ? null : botSession?.lastTurnDurationMs}
      showUsageMetrics={showUsageMetrics}
      pendingApproval={botPendingApproval}
      onRespondApproval={onRespondBotApproval}
      onFileLink={onFileLink}
      onRevealBrowser={onRevealBrowser}
    />
  )

  const firstMessageId = orderedMessages[0]?.id
  const hasContent = Boolean(firstMessageId) || (hasLiveBotTurn && !loading)
  const autoScroll = settings.autoScrollToBottom

  // A refresh can drop the oldest rows before the pane unmounts. Record the
  // visible message while it is still at the user's chosen position.
  const rememberPosition = useCallback(() => {
    const stream = streamRef.current
    const content = contentRef.current
    if (!stream || !content) return
    followBottom.current = isAtBottom(stream)
    if (autoScroll && followBottom.current) {
      scrollPositions.delete(requirement.id)
      return
    }
    const top = stream.getBoundingClientRect().top
    const row = Array.from(content.children).find(el => el.getBoundingClientRect().bottom > top)
    scrollPositions.set(requirement.id, {
      scrollTop: stream.scrollTop,
      messageId: row?.getAttribute('data-message-id') ?? undefined,
      offset: row ? row.getBoundingClientRect().top - top : 0
    })
  }, [requirement.id, scrollPositions, autoScroll])

  useLayoutEffect(() => {
    const stream = streamRef.current
    const content = contentRef.current
    if (!hasContent || !stream || !content) return

    // Existing rows should appear in place. Only newly arriving rows animate.
    for (const row of content.children) {
      for (const animation of row.getAnimations()) animation.finish()
    }
    const saved = scrollPositions.get(requirement.id)
    const anchor = saved?.messageId
      ? content.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(saved.messageId)}"]`)
      : null
    stream.scrollTop = anchor && saved
      ? stream.scrollTop + anchor.getBoundingClientRect().top - stream.getBoundingClientRect().top - saved.offset
      : saved?.scrollTop ?? stream.scrollHeight
    rememberPosition()

    const observer = autoScroll ? new ResizeObserver(() => {
      if (followBottom.current) stream.scrollTop = stream.scrollHeight
    }) : null
    observer?.observe(stream)
    observer?.observe(content)

    return () => observer?.disconnect()
  }, [requirement.id, scrollPositions, hasContent, firstMessageId, autoScroll, rememberPosition])

  // The prompt and its activity can arrive in separate frames, before the previous
  // scroll event fires. Keep a reader already at the bottom attached across both.
  useLayoutEffect(() => {
    const stream = streamRef.current
    if (stream && autoScroll && followBottom.current) stream.scrollTop = stream.scrollHeight
  }, [threads, activeBotReplyIds, autoScroll])

  const jumpTarget = orderedMessages.find(msg => msg.id === highlightMessageId)?.id
  useLayoutEffect(() => {
    if (!jumpTarget) return
    const stream = streamRef.current!
    const target = stream.querySelector(`[data-message-id="${CSS.escape(jumpTarget)}"]`)
    target?.scrollIntoView({ behavior: 'instant', block: 'center' })
    rememberPosition()
  }, [jumpTarget, rememberPosition])

  // Reset roster invite/confirm UI whenever popover closes or requirement switches
  useEffect(() => {
    if (!rosterOpen) {
      setInviteOpen(false)
      setInviteSearch('')
      setSelectedInviteIds([])
      setConfirmRemoveUserId(null)
      setConfirmLeave(false)
    }
  }, [rosterOpen, requirement.id])

  useEffect(() => {
    return () => {
      if (localHighlightTimerRef.current) {
        clearTimeout(localHighlightTimerRef.current)
      }
    }
  }, [])

  // Track newly arriving @me messages while the user is scrolled up reading earlier messages
  useEffect(() => {
    if (!currentUserId) return
    const prevIds = prevMessageIdsRef.current
    const isInitial = prevIds.size === 0
    const nextIds = new Set<string>()
    const newlyArrivedMentions: string[] = []
    for (const msg of orderedMessages) {
      nextIds.add(msg.id)
      if (
        !isInitial &&
        !prevIds.has(msg.id) &&
        msg.authorUserId !== currentUserId &&
        (msg.mentionedUserIds ?? []).includes(currentUserId) &&
        !followBottom.current
      ) {
        newlyArrivedMentions.push(msg.id)
      }
    }
    prevMessageIdsRef.current = nextIds
    if (newlyArrivedMentions.length > 0) {
      setScrolledUpMentionIds((prev) => [
        ...prev,
        ...newlyArrivedMentions.filter((id) => !prev.includes(id))
      ])
    }
  }, [orderedMessages, currentUserId])

  const effectiveHighlightMsgId = localHighlightMsgId || highlightMessageId
  const pendingJumpMentionIds = useMemo(() => {
    if (!currentUserId) return []
    const visited = new Set(visitedMentionIds)
    const msgMap = new Map(orderedMessages.map((m) => [m.id, m]))
    const orderedIds: string[] = []
    const seen = new Set<string>()
    for (const id of [...unreadMentionMessageIds, ...scrolledUpMentionIds]) {
      if (seen.has(id) || visited.has(id)) continue
      const msg = msgMap.get(id)
      if (!msg || msg.authorUserId === currentUserId) continue
      seen.add(id)
      orderedIds.push(id)
    }
    return orderedIds
  }, [currentUserId, orderedMessages, unreadMentionMessageIds, scrolledUpMentionIds, visitedMentionIds])

  const handleJumpToNextMention = useCallback(() => {
    const targetId = pendingJumpMentionIds[0]
    if (!targetId) return
    const stream = streamRef.current
    const target = stream?.querySelector(`[data-message-id="${CSS.escape(targetId)}"]`)
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      rememberPosition()
    }
    setLocalHighlightMsgId(targetId)
    if (localHighlightTimerRef.current) clearTimeout(localHighlightTimerRef.current)
    localHighlightTimerRef.current = setTimeout(() => {
      setLocalHighlightMsgId((cur) => (cur === targetId ? null : cur))
    }, 2600)
    setVisitedMentionIds((prev) => (prev.includes(targetId) ? prev : [...prev, targetId]))
    setScrolledUpMentionIds((prev) => prev.filter((id) => id !== targetId))
  }, [pendingJumpMentionIds, rememberPosition])

  const handleDismissJumpMentions = useCallback(() => {
    setVisitedMentionIds((prev) => Array.from(new Set([...prev, ...pendingJumpMentionIds])))
    setScrolledUpMentionIds([])
  }, [pendingJumpMentionIds])

  const handleConfirmInvite = async () => {
    if (!groupSession || !onAddGroupMembers || selectedInviteIds.length === 0 || invitingMembers) {
      return
    }
    setInvitingMembers(true)
    try {
      await onAddGroupMembers(groupSession.id, selectedInviteIds)
      setSelectedInviteIds([])
      setInviteSearch('')
      setInviteOpen(false)
    } catch {
      // Error toast already shown by parent callback
    } finally {
      setInvitingMembers(false)
    }
  }

  const handleConfirmRemove = async (targetUserId: string) => {
    if (!groupSession || !onRemoveGroupMember || removingUserId) return
    setRemovingUserId(targetUserId)
    try {
      await onRemoveGroupMember(groupSession.id, targetUserId)
      setConfirmRemoveUserId(null)
    } catch {
      // Error toast already shown by parent callback
    } finally {
      setRemovingUserId(null)
    }
  }

  const handleConfirmLeaveGroup = async () => {
    if (!groupSession || !onRemoveGroupMember || !currentUserId || leavingGroup) return
    setLeavingGroup(true)
    try {
      await onRemoveGroupMember(groupSession.id, currentUserId)
      setConfirmLeave(false)
      setRosterOpen(false)
    } catch {
      // Error toast already shown by parent callback
    } finally {
      setLeavingGroup(false)
    }
  }

  return (
    <div
      data-testid="requirement-group-chat-pane"
      onDrop={handleDrop}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]"
    >
      {/* Compact Sub-Header: Member Roster + Default Bot + Mounted PRD Context Strip */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-4 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          {/* Roster Popover Trigger */}
          <div className="relative">
            <button
              ref={rosterBtnRef}
              type="button"
              onClick={() => setRosterOpen((v) => !v)}
              className="inline-flex h-7 items-center gap-2 rounded-md px-2 text-caption text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              <span className="flex items-center -space-x-1">
                <span
                  title={botDisplayName}
                  className="flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--accent-soft)] text-[var(--accent-ink)] ring-2 ring-[var(--bg-canvas)] select-none"
                >
                  <Bot strokeWidth={1.75} className="size-3" />
                </span>
                {members.slice(0, 4).map((m) => (
                  <span
                    key={m.userId}
                    title={m.displayName}
                    className="flex size-5 shrink-0 items-center justify-center overflow-hidden whitespace-nowrap rounded-full bg-[var(--bg-subtle)] text-micro leading-none font-medium text-[var(--ink-secondary)] ring-2 ring-[var(--bg-canvas)] select-none"
                  >
                    {getInitialChar(m.displayName)}
                  </span>
                ))}
              </span>
              <span className="tabular-nums">
                {t('req.groupChat.membersCount', {
                  count: members.length || groupSession?.memberCount || 1
                })}
              </span>
              <span className="studio-meta font-medium text-[var(--accent-ink)]">
                @{botHandle}
              </span>
            </button>

            <PortalPopover
              open={rosterOpen}
              onClose={() => setRosterOpen(false)}
              anchorRef={rosterBtnRef}
              side="bottom"
              align="left"
              sideOffset={6}
              className="w-80 rounded-xl p-1.5"
            >
              <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                <span className="text-micro font-medium text-[var(--ink-muted)]">
                  {t('req.groupChat.rosterTitle')}
                </span>
                {onAddGroupMembers && groupSession && canManageGroupMembers && (
                  <button
                    type="button"
                    data-testid="group-roster-invite-toggle"
                    onClick={() => {
                      setInviteOpen((v) => !v)
                      setConfirmRemoveUserId(null)
                      setConfirmLeave(false)
                    }}
                    className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-micro font-medium transition-colors ${
                      inviteOpen
                        ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                        : 'text-[var(--accent-ink)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <UserPlus strokeWidth={1.6} className="size-3" />
                    <span>{t('req.groupChat.inviteBtn')}</span>
                  </button>
                )}
              </div>

              {/* Inline Searchable Invite Picker */}
              {inviteOpen && onAddGroupMembers && groupSession && canManageGroupMembers && (
                <div className="mx-1 mb-1.5 space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-recessed)] p-2">
                  <div className="flex items-center gap-1.5 rounded-md border border-[var(--border-control)] bg-[var(--bg-elevated)] px-2 py-1">
                    <Search strokeWidth={1.5} className="size-3 shrink-0 text-[var(--ink-muted)]" />
                    <input
                      type="text"
                      value={inviteSearch}
                      onChange={(e) => setInviteSearch(e.target.value)}
                      placeholder={t('req.groupChat.inviteSearchPlaceholder')}
                      className="min-w-0 flex-1 bg-transparent text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
                    />
                  </div>
                  <div className="max-h-36 space-y-0.5 overflow-y-auto">
                    {invitableTeamMembers.length === 0 ? (
                      <div className="px-2 py-2.5 text-center text-micro text-[var(--ink-muted)]">
                        {t('req.groupChat.inviteEmpty')}
                      </div>
                    ) : (
                      invitableTeamMembers.map((tm) => {
                        const checked = selectedInviteIds.includes(tm.userId)
                        return (
                          <button
                            key={tm.userId}
                            type="button"
                            onClick={() =>
                              setSelectedInviteIds((prev) =>
                                prev.includes(tm.userId)
                                  ? prev.filter((id) => id !== tm.userId)
                                  : [...prev, tm.userId]
                              )
                            }
                            className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors ${
                              checked
                                ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                                : 'text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]'
                            }`}
                          >
                            <span
                              className={`flex size-4 shrink-0 items-center justify-center rounded border ${
                                checked
                                  ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                                  : 'border-[var(--border-strong)] bg-[var(--bg-elevated)]'
                              }`}
                            >
                              {checked && <Check strokeWidth={2.4} className="size-2.5" />}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-caption font-medium">{tm.displayName}</div>
                              <div className="truncate text-micro text-[var(--ink-muted)]">{tm.email}</div>
                            </div>
                          </button>
                        )
                      })
                    )}
                  </div>
                  {selectedInviteIds.length > 0 && (
                    <button
                      type="button"
                      disabled={invitingMembers}
                      onClick={() => void handleConfirmInvite()}
                      className="studio-press studio-primary flex h-7 w-full items-center justify-center gap-1.5 rounded-lg text-caption font-medium disabled:opacity-45"
                    >
                      {invitingMembers && <Loader2 strokeWidth={1.6} className="size-3 animate-spin" />}
                      <span>{t('req.groupChat.inviteConfirm', { count: selectedInviteIds.length })}</span>
                    </button>
                  )}
                </div>
              )}

              {/* Bot row */}
              <button
                type="button"
                disabled={!canComposeMessage}
                onClick={() => {
                  if (!canComposeMessage) return
                  setRosterOpen(false)
                  const prefix = `@${botHandle} `
                  setDraft((prev) => (prev.startsWith(prefix) ? prev : `${prefix}${prev}`))
                  textareaRef.current?.focus()
                }}
                className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-55"
              >
                <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[var(--accent-ink)]">
                  <Bot strokeWidth={1.7} className="size-3.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-caption font-medium text-[var(--ink-primary)]">
                      {botDisplayName}
                    </span>
                    <span className="studio-meta text-[var(--accent-ink)]">
                      {t('req.groupChat.botBadge')}
                    </span>
                  </div>
                  <p className="mt-0.5 text-micro leading-snug text-[var(--ink-muted)]">
                    {t('req.groupChat.botCapabilityHint')}
                  </p>
                </div>
              </button>

              <div className="my-1 h-px bg-[var(--border-hairline)]" />

              <div className="max-h-56 space-y-0.5 overflow-y-auto">
                {members.map((m) => {
                  const stages = stageNamesByUserId.get(m.userId)
                  const { locked } = isGroupMemberLocked(requirement, m)
                  const isSelf = m.userId === currentUserId
                  const canKick =
                    !locked &&
                    !isSelf &&
                    Boolean(onRemoveGroupMember && groupSession && canManageGroupMembers)
                  const confirmingKick = confirmRemoveUserId === m.userId
                  const busyKick = removingUserId === m.userId
                  return (
                    <div
                      key={m.userId}
                      className="flex items-center justify-between gap-1.5 rounded-lg px-1.5 py-1 transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <button
                        type="button"
                        disabled={!canComposeMessage}
                        onClick={() => {
                          if (!canComposeMessage) return
                          setRosterOpen(false)
                          const token = `@${m.displayName}`
                          pickedMentionsRef.current.set(token.toLowerCase(), {
                            kind: 'user',
                            userId: m.userId,
                            displayName: m.displayName,
                            handle: m.displayName
                          })
                          setDraft(
                            (prev) => `${prev}${prev && !prev.endsWith(' ') ? ' ' : ''}${token} `
                          )
                          textareaRef.current?.focus()
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-0.5 text-left disabled:opacity-60"
                      >
                        <span className="flex size-6 shrink-0 items-center justify-center overflow-hidden whitespace-nowrap rounded-full bg-[var(--bg-subtle)] text-micro leading-none font-medium text-[var(--ink-secondary)] select-none">
                          {getInitialChar(m.displayName)}
                        </span>
                        <div className="min-w-0">
                          <div className="truncate text-caption font-medium text-[var(--ink-primary)]">
                            {m.displayName}
                            {isSelf ? ` (${t('common.me')})` : ''}
                          </div>
                          {stages && stages.length > 0 && (
                            <div className="truncate text-micro text-[var(--ink-muted)]">
                              {stages.join(' · ')}
                            </div>
                          )}
                        </div>
                      </button>

                      <div className="flex shrink-0 items-center gap-1 pr-1">
                        {locked ? (
                          <span
                            title={t('req.groupChat.memberLockedTooltip')}
                            aria-label={t('req.groupChat.memberLockedTooltip')}
                            className="flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)]"
                          >
                            <Lock strokeWidth={1.6} className="size-3" />
                          </span>
                        ) : canKick ? (
                          confirmingKick ? (
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                disabled={busyKick}
                                onClick={() => void handleConfirmRemove(m.userId)}
                                className="inline-flex h-6 items-center gap-1 rounded-md bg-rose-600 px-2 text-micro font-medium text-white transition-colors hover:bg-rose-700 disabled:opacity-50"
                              >
                                {busyKick && <Loader2 strokeWidth={1.6} className="size-2.5 animate-spin" />}
                                <span>{t('req.groupChat.removeMemberConfirm')}</span>
                              </button>
                              <button
                                type="button"
                                disabled={busyKick}
                                onClick={() => setConfirmRemoveUserId(null)}
                                aria-label={t('common.cancel')}
                                className="flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
                              >
                                <X strokeWidth={1.6} className="size-3" />
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmRemoveUserId(m.userId)
                                setConfirmLeave(false)
                              }}
                              title={t('req.groupChat.removeMember')}
                              aria-label={t('req.groupChat.removeMember')}
                              className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-micro text-[var(--ink-muted)] transition-colors hover:bg-rose-500/12 hover:text-rose-600 dark:hover:text-rose-400"
                            >
                              <UserMinus strokeWidth={1.5} className="size-3" />
                              <span>{t('req.groupChat.removeMember')}</span>
                            </button>
                          )
                        ) : null}
                      </div>
                    </div>
                  )
                })}
              </div>

              {/* Leave Group Footer */}
              {groupSession && myGroupMember && onRemoveGroupMember && (
                <>
                  <div className="my-1.5 h-px bg-[var(--border-hairline)]" />
                  {isMeLocked ? (
                    <div className="flex items-center gap-1.5 px-2.5 py-1.5 text-micro text-[var(--ink-muted)]">
                      <Lock strokeWidth={1.5} className="size-3 shrink-0" />
                      <span>{t('req.groupChat.cannotLeaveHint')}</span>
                    </div>
                  ) : confirmLeave ? (
                    <div className="flex items-center justify-between gap-1.5 px-1.5 py-1">
                      <button
                        type="button"
                        disabled={leavingGroup}
                        onClick={() => void handleConfirmLeaveGroup()}
                        className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-lg bg-rose-600 px-2.5 text-caption font-medium text-white transition-colors hover:bg-rose-700 disabled:opacity-50"
                      >
                        {leavingGroup && <Loader2 strokeWidth={1.6} className="size-3 animate-spin" />}
                        <span>{t('req.groupChat.leaveGroupConfirm')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={leavingGroup}
                        onClick={() => setConfirmLeave(false)}
                        className="inline-flex h-7 items-center rounded-lg px-2.5 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
                      >
                        {t('common.cancel')}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      data-testid="group-roster-leave-btn"
                      onClick={() => {
                        setConfirmLeave(true)
                        setConfirmRemoveUserId(null)
                      }}
                      className="flex w-full items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-caption font-medium text-rose-600 transition-colors hover:bg-rose-500/10 dark:text-rose-400"
                    >
                      <LogOut strokeWidth={1.6} className="size-3.5" />
                      <span>{t('req.groupChat.leaveGroup')}</span>
                    </button>
                  )}
                </>
              )}
            </PortalPopover>
          </div>

          <span className="h-3.5 w-px bg-[var(--border-hairline)]" />

          {/* Mounted Requirement Context Strip Toggle */}
          <button
            type="button"
            onClick={() => setContextExpanded((v) => !v)}
            className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-caption text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <FileText strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
            <span className="tabular-nums">
              {t('req.groupChat.contextStripSummary', {
                done: doneStagesCount,
                total: orderedStages.length,
                handoffs: handoffCount
              })}
            </span>
            <ChevronDown
              strokeWidth={1.5}
              className={`size-3 text-[var(--ink-muted)] transition-transform duration-150 ${
                contextExpanded ? 'rotate-180' : ''
              }`}
            />
          </button>
        </div>

        {/* Collapsible Mounted Requirement Digest */}
        <MotionCollapse open={contextExpanded}>
          <div className="studio-inset mt-2 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)]/70 pb-2">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                {orderedStages.map((s) => (
                  <span
                    key={s.id}
                    className="studio-meta text-[var(--ink-secondary)]"
                  >
                    <StageGlyph status={s.status} size="sm" />
                    <span>{s.name}</span>
                    {s.assigneeDisplayName && (
                      <span className="text-[var(--ink-muted)]">· {s.assigneeDisplayName}</span>
                    )}
                  </span>
                ))}
              </div>
              <button
                type="button"
                onClick={onOpenRequirementInspector}
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-micro font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-soft)]"
              >
                <ExternalLink strokeWidth={1.5} className="size-3" />
                <span>{t('req.groupChat.contextStripInspector')}</span>
              </button>
            </div>
            <div className="mt-2 max-h-36 overflow-y-auto text-caption leading-relaxed text-[var(--ink-primary)]">
              {requirement.prdContent?.trim() ? (
                <RichMarkdown content={requirement.prdContent} />
              ) : (
                <span className="text-[var(--ink-muted)]">{t('req.board.noPrdYet')}</span>
              )}
            </div>
          </div>
        </MotionCollapse>
      </div>

      {/* Message Stream */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {pendingJumpMentionIds.length > 0 && (
          <div className="pointer-events-none absolute top-3 right-5 z-20 flex items-center gap-1">
            <div className="studio-popover animate-pop-in pointer-events-auto inline-flex items-center overflow-hidden rounded-lg p-0.5">
              <button
                type="button"
                data-testid="group-chat-jump-mention-pill"
                onClick={handleJumpToNextMention}
                className="studio-action studio-action-accent"
              >
                <AtSign strokeWidth={1.6} className="size-3.5" />
                <span>
                  {pendingJumpMentionIds.length > 1
                    ? t('req.groupChat.jumpToMentionCount', { count: pendingJumpMentionIds.length })
                    : t('req.groupChat.jumpToMention')}
                </span>
              </button>
              <button
                type="button"
                onClick={handleDismissJumpMentions}
                aria-label={t('mentionAlert.dismiss')}
                className="studio-action studio-action-icon size-6"
              >
                <X strokeWidth={2} className="size-3" />
              </button>
            </div>
          </div>
        )}
      <div
        ref={streamRef}
        onScroll={rememberPosition}
        className="min-h-0 flex-1 overflow-y-auto py-[var(--chat-pad-y)] pr-6 pl-11"
      >
        {loading && orderedMessages.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-14 text-body-sm text-[var(--ink-muted)]">
            <Loader2 strokeWidth={1.5} className="size-4 animate-spin" />
            <span>{t('req.groupChat.loading')}</span>
          </div>
        ) : (
          <div ref={contentRef} className={`mx-auto flex flex-col gap-[var(--msg-stack-gap)] ${chatMaxWidthClass}`}>
            {orderedMessages.length === 0 && !hasLiveBotTurn && (
              <div className="flex flex-col items-center justify-center py-14 text-center">
                <div className="mb-3 flex size-10 items-center justify-center text-[var(--accent-ink)]">
                  <Users strokeWidth={1.5} className="size-5" />
                </div>
                <div className="text-body font-medium text-[var(--ink-primary)]">
                  {t('req.groupChat.emptyTitle')}
                </div>
                <p className="mt-1 max-w-[440px] text-body-sm leading-relaxed text-[var(--ink-muted)]">
                  {t('req.groupChat.emptyDesc')}
                </p>
              </div>
            )}

            {threads.map(({ message: msg, parts, replies }) => {
              const kind =
                msg.messageKind ||
                (msg.cardPayload
                  ? 'workflow_card'
                  : msg.transitionPayload
                    ? 'status_transition'
                    : msg.authorType === 'system'
                      ? 'system'
                      : msg.authorType === 'agent'
                        ? 'bot_reply'
                        : 'chat')

              if (kind === 'status_transition') {
                return <RequirementStatusTransitionRow key={msg.id} message={msg} replyAction={groupReply.action(msg)} />
              }

              if (kind === 'workflow_card' && msg.cardPayload) {
                return (
                  <RequirementWorkflowCard
                    key={msg.id}
                    message={msg}
                    currentUserId={currentUserId}
                    highlighted={highlightMessageId === msg.id}
                    triageRecord={triageByMessageId[msg.id] ?? null}
                    onCardAction={onCardAction}
                    onQuoteToSession={onQuoteToSession}
                    onReplyToCard={canComposeMessage ? () => groupReply.select(msg) : undefined}
                    onInspectGitRef={(ref, card) => {
                      const lines = [
                        `> [${card.requirementCode}] Git Ref: \`${ref.branch}\`${
                          ref.commitSha ? ` @ \`${ref.commitSha.slice(0, 7)}\`` : ''
                        }`,
                        ...(ref.changedFiles?.length
                          ? [
                              '',
                              ...ref.changedFiles.slice(0, 25).map((f) => `- \`${f}\``),
                              ...(ref.changedFiles.length > 25
                                ? [`- ... (+${ref.changedFiles.length - 25} more)`]
                                : [])
                            ]
                          : [])
                      ]
                      onQuoteToSession(lines.join('\n'))
                    }}
                    onTriggerTriage={onTriggerTriage}
                    onExecuteTriageAction={onExecuteTriageAction}
                    onDismissTriage={onDismissTriage}
                    onFallbackCreateSession={(cardMsg) =>
                      onOpenNewSessionModal({
                        stageId: cardMsg.cardPayload?.toStageId ?? null,
                        suggestedTitle: cardMsg.cardPayload?.toStageName
                          ? `${cardMsg.cardPayload.toStageName} · ${cardMsg.cardPayload.cardKind}`
                          : null,
                        initialPrompt: cardMsg.cardPayload?.markdownContent || cardMsg.content
                      })
                    }
                  />
                )
              }

              if (kind === 'system' || msg.authorType === 'system') {
                return (
                  <div
                    key={msg.id}
                    data-message-id={msg.id}
                    className="animate-fade-up flex items-center justify-center gap-1"
                  >
                    <span className="max-w-[620px] py-1 text-center text-caption text-[var(--ink-muted)]">
                      {msg.content}
                    </span>
                    {groupReply.action(msg)}
                  </div>
                )
              }

              if (kind === 'bot_reply' || msg.authorType === 'agent') {
                return renderPublishedReply(msg)
              }

              // Human message
              const isMe = Boolean(currentUserId && msg.authorUserId === currentUserId)
              const isMentionedMe = Boolean(currentUserId && !isMe &&
                parts.some(part => part.mentionedUserIds?.includes(currentUserId)))
              const author = msg.authorDisplayName || t('req.groupChat.memberFallback')
              const triggerId = parts.at(-1)!.id
              const localRecord = isMe && renderLocalBotRecord(triggerId)
              const activity = isMe && liveTriggerId === triggerId && liveBotReply
                ? liveBotReply
                : activeBotReplyIds.includes(triggerId) && <BotReply botDisplayName={botDisplayName} running />
              const hasReplies = Boolean(replies.length || localRecord || activity)

              return (
                <div
                  key={msg.id}
                  data-message-id={msg.id}
                  data-nav-author={author}
                  data-nav-preview={parts.map(part => part.content).join('\n').slice(0, 160)}
                  data-nav-reply={replies[0]?.content.slice(0, 240) ?? ''}
                  data-mentioned-me={isMentionedMe ? 'true' : undefined}
                  className={`relative flex max-w-[82%] items-start gap-2.5 ${isMe
                    ? 'animate-msg-user self-end'
                    : 'animate-msg-assistant self-start'}`}
                >
                  {!isMe && (
                    <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-[var(--bg-subtle)] text-body-sm font-medium text-[var(--ink-secondary)] select-none">
                      {getInitialChar(author)}
                    </span>
                  )}
                  <div className={`min-w-0 ${isMe ? 'flex flex-col items-end' : ''}`}>
                    <div className="mb-1 flex min-w-0 items-baseline gap-2">
                      {isMe && groupReply.action(msg)}
                      {!isMe && <span className="truncate text-body-sm font-medium text-[var(--ink-primary)]">{author}</span>}
                      <time dateTime={msg.createdAt} className="shrink-0 text-micro text-[var(--ink-muted)] tabular-nums">{formatShortTime(msg.createdAt)}</time>
                      {!isMe && groupReply.action(msg)}
                      {isMentionedMe && <span className="sr-only">{t('req.groupChat.mentionedYouBadge')}</span>}
                    </div>
                    <div className={`min-w-0 max-w-full text-[var(--ink-primary)] [overflow-wrap:anywhere] ${isMe
                      ? 'rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-4 py-2.5'
                      : ''}`}>
                      {groupReply.quote(msg)}
                      <MessageToggleContext.Provider value={rememberPosition}>
                        <GroupMessageLines parts={parts} members={members} botHandle={botHandle}
                          currentUserId={currentUserId} highlightId={effectiveHighlightMsgId} replyAction={groupReply.action} />
                      </MessageToggleContext.Provider>
                      {hasReplies && (
                        <BotReplies parentId={triggerId}>
                          {replies.map(renderPublishedReply)}
                          {localRecord}
                          {activity}
                        </BotReplies>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}

            {liveTriggerId && !orderedMessages.some(msg => msg.id === liveTriggerId) && liveBotReply}

            <div />
          </div>
        )}
      </div>
      <MessageNavigator streamRef={streamRef} messages={threads} />
      </div>

      {/* Bottom Full Agent Workbench Composer */}
      <div className="shrink-0 px-6 pt-2 pb-4">
        <div className={`relative mx-auto w-full ${chatMaxWidthClass}`}>
          {!isCurrentUserMember && (
            <div
              data-testid="group-chat-non-member-banner"
              className="mb-2 flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-caption text-amber-800 dark:text-amber-200"
            >
              <Lock strokeWidth={1.6} className="size-3.5 shrink-0" />
              <span>{t('req.groupChat.nonMemberReadOnly')}</span>
            </div>
          )}
          {botSession?.compactionStartedAt && <CompactionStatus startedAt={botSession.compactionStartedAt} />}
          <PortalPopover
            open={mentionTrigger !== null}
            onClose={() => setMentionTrigger(null)}
            anchorRef={composerDockRef}
            side="top"
            align="stretch"
            sideOffset={8}
            className="overflow-hidden rounded-xl"
          >
            <MentionMenu
              {...mentionMenu}
              showMembers
              items={filteredMentions}
              selectedIndex={mentionActiveIdx}
              onHoverIndex={setMentionActiveIdx}
              onSelect={insertMentionOption}
              onPickFolder={botRunning ? undefined : pickBotWorkspace}
            />
          </PortalPopover>

          {/* /skill Autocomplete Popover */}
          {skillQuery !== null && (
            <div
              role="listbox"
              aria-label={t('req.groupChat.skillsHeader')}
              className="studio-popover animate-pop-in absolute bottom-full left-0 z-40 mb-2 w-80 max-w-[92vw] overflow-hidden rounded-xl p-1.5"
            >
              <div className="flex items-center justify-between px-2.5 py-1 text-micro font-medium text-[var(--ink-muted)]">
                <span>{t('req.groupChat.skillsHeader')}</span>
                <button
                  type="button"
                  onClick={() => setSkillQuery(null)}
                  className="rounded p-0.5 hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  <X strokeWidth={1.5} className="size-3" />
                </button>
              </div>
              {filteredSkills.length === 0 ? (
                <div className="px-2.5 py-3 text-center text-caption text-[var(--ink-muted)]">
                  {t('req.groupChat.skillsEmpty')}
                </div>
              ) : (
                <div className="max-h-56 space-y-0.5 overflow-y-auto">
                  {filteredSkills.map((sk, idx) => {
                    const active = idx === skillActiveIdx
                    return (
                      <button
                        key={sk.slug}
                        type="button"
                        role="option"
                        aria-selected={active}
                        onMouseDown={(e) => {
                          e.preventDefault()
                          insertSkillOption(sk)
                        }}
                        className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                          active
                            ? 'studio-nav-active'
                            : 'text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <Layers
                          strokeWidth={1.5}
                          className="mt-0.5 size-3.5 shrink-0 text-[var(--accent-ink)]"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-mono text-caption font-medium">
                              /{sk.slug}
                            </span>
                            <span className="truncate text-micro text-[var(--ink-muted)]">
                              {sk.name}
                            </span>
                          </div>
                          {sk.description && (
                            <div className="line-clamp-1 text-micro text-[var(--ink-muted)]">
                              {sk.description}
                            </div>
                          )}
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* Composer Floating Dock */}
          <div ref={composerDockRef} className="studio-composer">
            {pendingQuestions.length > 0 && (
              <QuestionPanel key={requirement.id} questions={pendingQuestions} onRespond={onRespondBotQuestion} />
            )}
            {groupReply.draft && <div className="px-3.5 pt-2.5">{groupReply.draft}</div>}
            {(selectedSkills.length > 0 || selectedMentions.length > 0 || attachments.length > 0) && (
              <div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-2.5">
                {selectedSkills.map((sk) => (
                  <span
                    key={`sk-${sk.slug}`}
                    className="animate-chip-in inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-caption font-medium text-[var(--accent-ink)]"
                  >
                    <span>/{sk.slug}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedSkills((prev) => prev.filter((item) => item.slug !== sk.slug))
                      }
                      className="rounded p-0.5 opacity-75 hover:opacity-100"
                    >
                      <X strokeWidth={1.5} className="size-3" />
                    </button>
                  </span>
                ))}

                <MentionChips mentions={selectedMentions} onChange={setSelectedMentions} />

                {attachments.map((att) => (
                  <span
                    key={att.id}
                    className="animate-chip-in inline-flex items-center gap-1.5 rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-caption text-[var(--ink-secondary)]"
                  >
                    {att.kind === 'image' && att.previewDataUrl ? (
                      <img
                        src={att.previewDataUrl}
                        alt={att.name}
                        className="size-4.5 rounded object-cover"
                      />
                    ) : att.kind === 'image' ? (
                      <ImageIcon strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
                    ) : (
                      <FileText strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
                    )}
                    <span className="max-w-[140px] truncate">{att.name}</span>
                    {att.size ? (
                      <span className="font-mono text-micro tabular-nums text-[var(--ink-muted)]">
                        {formatBytes(att.size)}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      onClick={() =>
                        setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                      }
                      className="rounded p-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                    >
                      <X strokeWidth={1.5} className="size-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <textarea
              ref={textareaRef}
              rows={2}
              value={draft}
              disabled={!canComposeMessage}
              onChange={(e) => updateDraftWithTriggerScan(e.target.value, e.target.selectionStart)}
              onClick={(e) =>
                updateDraftWithTriggerScan(e.currentTarget.value, e.currentTarget.selectionStart)
              }
              onKeyUp={(e) => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                  updateDraftWithTriggerScan(e.currentTarget.value, e.currentTarget.selectionStart)
                }
              }}
              onPaste={(e) => void handlePaste(e)}
              onKeyDown={handleComposerKeyDown}
              placeholder={
                isCurrentUserMember
                  ? t('req.groupChat.composerPlaceholder')
                  : t('req.groupChat.nonMemberReadOnly')
              }
              className={`${COMPOSER_TEXTAREA_CLASS} disabled:cursor-not-allowed disabled:opacity-55`}
            />

            {/* Full Agent Workbench Controls Deck + Tools + Ask @bot / Stop / Send */}
            <div className="composer-toolbar flex items-center gap-2 px-3 pt-1 pb-2.5">
              <ComposerControls
                agentType={effectiveBotAgent}
                modelId={effectiveBotModelId}
                reasoningEffort={effectiveBotEffort}
                serviceTier={effectiveBotTier}
                permissionMode={effectiveBotPermission}
                usage={botSession?.usage ?? null}
                showUsageMetrics={showUsageMetrics}
                providers={providers}
                enabledAgents={enabledAgents}
                modelCatalog={modelCatalog}
                openPopover={composerPopover}
                onOpenPopoverChange={setComposerPopover}
                onSwitchConfig={onSwitchBotConfig}
                onRefreshCatalog={onRefreshCatalog}
                compactDisabled={botRunning}
                onCompact={onCompactBotSession}
                onOpenProviderSettings={onOpenProviderSettings}
              />

              <div className="composer-actions flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  disabled={!canComposeMessage || botRunning || sending}
                  onClick={() => void handleSubmit(true)}
                  title={t('req.groupChat.askBotBtn')}
                  aria-label={t('req.groupChat.askBotBtn')}
                  className="composer-live studio-action studio-action-accent ml-0.5"
                >
                  <Sparkles strokeWidth={1.6} className="size-3" />
                  <span>{t('req.groupChat.askBotBtn')}</span>
                </button>

                {botRunning && (
                  <button
                    type="button"
                    onClick={() => void onAbortBotTurn()}
                    title={t('req.groupChat.stopBotTitle')}
                    aria-label={t('req.groupChat.stopBotTitle')}
                    className={COMPOSER_SUBMIT_CLASS}
                  >
                    <Square strokeWidth={1.5} className="size-3 fill-current" />
                  </button>
                )}

                <button
                  type="button"
                  disabled={!canComposeMessage}
                  onClick={() => void handlePickFiles()}
                  title={t('req.groupChat.attachFilesTitle')}
                  aria-label={t('req.groupChat.attachFilesTitle')}
                  className={COMPOSER_TOOL_CLASS}
                >
                  <Paperclip strokeWidth={1.5} className="size-3.5" />
                </button>

                <button
                  type="button"
                  disabled={!canComposeMessage || !canSendMessage || sending}
                  onClick={() => void handleSubmit(false)}
                  aria-label={t('req.groupChat.send')}
                  title={t('chat.composer.sendTitle', { sendKey: settings.sendKey === 'cmd_enter' ? '⌘ Enter' : 'Enter' })}
                  className={COMPOSER_SUBMIT_CLASS}
                >
                  {sending ? (
                    <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
                  ) : (
                    <ArrowUp strokeWidth={1.75} className="size-4" />
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
