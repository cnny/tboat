import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Bot,
  Check,
  Circle,
  Clock,
  CornerDownLeft,
  Download,
  ExternalLink,
  GitCompare,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  CircleStop,
  X
} from 'lucide-react'
import type { FileLinkHandler } from '../../shared/file-link'
import type {
  AgentKind,
  AgentModelCatalog,
  AppSettings,
  ApprovalDecision,
  GeneratedImageBlock,
  LocalAttachment,
  LocalMessage,
  LocalSession,
  NativeSubagent,
  PlanStep,
  RespondAskQuestionInput
} from '../../shared/types'
import { useI18n } from '../i18n'
import { CollapsibleMessageText } from './CollapsibleMessageText'
import { formatShortTime, sanitizeSubagentText } from '../lib/utils'
import { AssistantReplyBlocks, groupReply } from './AssistantReplyBlocks'
import { MotionModal } from './Motion'
import { WorktreeReview } from './PersonalWorktree'
import { isPendingQuestion, QuestionPanel } from './QuestionPanel'
import { ChatMediaContext } from './RichMarkdown'
import {
  formatSubagentStatus,
  getSubagentPendingPrompts,
  isParentTurnLiveForMessage,
  isSubagentActiveAfterParentTurn,
  isSubagentActiveStatus,
  isSubagentRunningStatus,
  resolveEffectiveSubagentStatus,
  resolveSubagentModelInfo,
  resolveSubagentWorkspaceInfo,
  SubagentAfterParentBadge,
  SubagentList,
  SubagentModelBadge,
  subagentDisplayTitle,
  SubagentStatusIcon,
  SubagentWorkspaceBadge,
  WaitingParentCallout
} from './SubagentList'

type SubagentLightboxImage = LocalAttachment & { generatedSessionId?: string }

function SubagentSaveImageButton({
  sessionId,
  filePath,
  overlay = false
}: {
  sessionId: string
  filePath: string
  overlay?: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const [failed, setFailed] = useState(false)
  const label = t(failed ? 'chat.image.saveFailed' : 'chat.image.saveAs')
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className={
        overlay
          ? `absolute top-3 right-3 flex items-center gap-1.5 rounded-full bg-black/60 p-2 text-caption text-white transition-opacity hover:bg-black/75 ${
              failed ? '' : 'opacity-0 group-hover/image:opacity-100 focus-visible:opacity-100'
            }`
          : 'studio-press inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]'
      }
      onClick={async () => {
        setFailed(false)
        try {
          await window.tboat.agent.saveGeneratedImage(sessionId, filePath)
        } catch {
          setFailed(true)
        }
      }}
    >
      <Download strokeWidth={1.5} className={overlay ? 'size-4' : 'size-3'} />
      {(!overlay || failed) && label}
    </button>
  )
}

function SubagentGeneratedImage({
  sessionId,
  block,
  onViewImage
}: {
  sessionId: string
  block: Pick<GeneratedImageBlock, 'path' | 'status'>
  onViewImage: (image: SubagentLightboxImage) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [image, setImage] = useState<LocalAttachment | null>()
  useEffect(() => {
    if (block.status !== 'completed') return
    if (!block.path) {
      setImage(null)
      return
    }
    let active = true
    void window.tboat.agent.previewGeneratedImage(sessionId, block.path).then(
      (result) => {
        if (active) setImage(result)
      },
      () => {
        if (active) setImage(null)
      }
    )
    return () => {
      active = false
    }
  }, [sessionId, block.path, block.status])

  if (block.status === 'failed' || image === null) {
    return (
      <span role="status" className="flex items-center gap-2 py-2 text-caption text-[var(--ink-muted)]">
        <ImageIcon className="size-4" />
        {t(block.status === 'failed' ? 'chat.image.failed' : 'chat.lightbox.cannotPreview')}
      </span>
    )
  }
  if (!image) {
    return (
      <span role="status" className="flex items-center gap-2 py-2 text-caption text-[var(--ink-secondary)]">
        <Loader2 className="size-4 animate-spin" />
        <span className="tboat-shimmer-text">
          {t(block.status === 'running' ? 'chat.image.generating' : 'inspector.files.loadingPreview')}
        </span>
      </span>
    )
  }
  return (
    <span className="group/image relative block w-fit max-w-full py-1">
      <button
        type="button"
        className="block max-w-full cursor-zoom-in overflow-hidden rounded-2xl"
        title={t('chat.chip.previewImage')}
        onClick={() => onViewImage({ ...image, generatedSessionId: sessionId })}
      >
        <img
          src={image.previewDataUrl}
          alt={t('chat.image.generated')}
          onError={() => setImage(null)}
          className="block max-h-[360px] max-w-full object-contain"
        />
      </button>
      <SubagentSaveImageButton sessionId={sessionId} filePath={image.path} overlay />
    </span>
  )
}

export interface SubagentInspectorEntry {
  agent: NativeSubagent
  parentMessageId: string
  childSession?: LocalSession | null
  ownerSessionId?: string | null
  depth?: number
}

export interface SubagentInspectorPanelProps {
  parentSessionId: string | null
  parentSession?: Pick<LocalSession, 'agentType' | 'modelId' | 'reasoningEffort'> | null
  entries: SubagentInspectorEntry[]
  subagentSessionsById?: Record<string, LocalSession>
  modelCatalog?: Partial<Record<AgentKind, AgentModelCatalog>>
  selectedEntry: SubagentInspectorEntry | null
  historyTime?: string
  parentTurnLive?: boolean
  onReturnToLatest?: () => void
  onSelectSubagent: (subagentId: string) => void
  settings: AppSettings
  onFileLink?: FileLinkHandler
  onInspectFile?: (path: string) => void
  onRespondApproval: (
    approvalId: string,
    decision: ApprovalDecision,
    targetSessionId?: string
  ) => Promise<void>
  onRespondAskQuestion: (
    questionId: string,
    input: RespondAskQuestionInput,
    targetSessionId?: string
  ) => Promise<void>
  onReplySubagentQuestion?: (
    questionId: string,
    answer: string,
    parentSessionId?: string
  ) => Promise<boolean | void>
  onCancelSubagent: (subagentId: string, parentSessionId?: string) => Promise<void>
  onPromoteSubagent: (childSessionId: string) => Promise<void>
  onSendToSubagent: (childSessionId: string, prompt: string) => Promise<boolean>
  onRemoveQueuedSubagentMessage?: (childSessionId: string, queueId: string) => Promise<void>
  onSubagentWorktreeRemoved?: (childSessionId: string) => void
}

function PlanStepsMiniStrip({ steps, zh }: { steps: PlanStep[]; zh: boolean }): React.JSX.Element {
  const done = steps.filter((s) => s.status === 'completed').length
  return (
    <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 px-3 py-2 text-caption">
      <div className="mb-1.5 flex items-center justify-between gap-2 text-micro font-medium text-[var(--ink-secondary)]">
        <span className="inline-flex items-center gap-1.5">
          <ListChecks strokeWidth={1.6} className="size-3.5 text-[var(--ink-muted)]" />
          {zh ? '执行计划' : 'Plan'}
        </span>
        <span className="tabular-nums text-[var(--ink-muted)]">
          {done}/{steps.length}
        </span>
      </div>
      <div className="space-y-1">
        {steps.map((step, i) => (
          <div key={step.id || i} className="flex items-start gap-2 text-micro leading-relaxed">
            {step.status === 'completed' ? (
              <Check strokeWidth={2} className="mt-0.5 size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
            ) : step.status === 'in_progress' ? (
              <Loader2 strokeWidth={1.8} className="mt-0.5 size-3 shrink-0 animate-spin text-[var(--accent-ink)]" />
            ) : (
              <Circle strokeWidth={1.6} className="mt-0.5 size-3 shrink-0 text-[var(--ink-muted)]" />
            )}
            <span
              className={
                step.status === 'completed'
                  ? 'text-[var(--ink-muted)] line-through'
                  : step.status === 'in_progress'
                    ? 'font-medium text-[var(--ink-primary)]'
                    : 'text-[var(--ink-secondary)]'
              }
            >
              {step.content}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

function ChildUserBubble({ msg }: { msg: LocalMessage }): React.JSX.Element | null {
  const text =
    msg.text?.trim() ||
    msg.blocks
      .filter((b): b is Extract<LocalMessage['blocks'][number], { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim()
  if (!text) return null
  return (
    <div className="flex justify-end">
      <div className="max-w-[88%] rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-caption leading-relaxed whitespace-pre-wrap break-words text-[var(--ink-primary)]">
        {msg.automated ? text : <CollapsibleMessageText>{text}</CollapsibleMessageText>}
      </div>
    </div>
  )
}

export function SubagentTabs({
  entries,
  selectedId,
  onSelect,
  modelCatalog,
  parentSession
}: {
  entries: SubagentInspectorEntry[]
  selectedId?: string
  onSelect?: (id: string) => void
  modelCatalog?: Partial<Record<AgentKind, AgentModelCatalog>>
  parentSession?: Pick<LocalSession, 'agentType' | 'modelId' | 'reasoningEffort'> | null
}): React.JSX.Element {
  const zh = useI18n().locale.startsWith('zh')
  const selectedTab = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    selectedTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selectedId])

  return (
    <div
      role="tablist"
      aria-label={zh ? '子 Agent 列表' : 'Subagents'}
      className="flex max-h-24 min-w-0 flex-wrap gap-1 overflow-y-auto"
    >
      {entries.map(({ agent, childSession, depth }, index) => {
        const status = resolveEffectiveSubagentStatus(agent, childSession)
        const prompts = getSubagentPendingPrompts(agent, childSession)
        const pending = prompts.pendingApprovals.length + prompts.pendingQuestions.length ||
          (agent.pendingApprovalCount ?? 0) + (agent.pendingQuestionCount ?? 0)
        const active = agent.id === selectedId
        const title =
          sanitizeSubagentText(agent.title).trim() ||
          agent.role ||
          childSession?.title ||
          sanitizeSubagentText(agent.description).trim() ||
          (zh ? `子任务 ${index + 1}` : `Task ${index + 1}`)
        const name = subagentDisplayTitle(agent, title)
        const modelInfo = resolveSubagentModelInfo(agent, childSession, modelCatalog, parentSession)
        const tabTooltip = [title, modelInfo.fullLabel, formatSubagentStatus(status, zh)]
          .filter(Boolean)
          .join(' · ')
        return (
          <button
            key={agent.id}
            ref={active ? selectedTab : undefined}
            type="button"
            role="tab"
            aria-selected={active}
            aria-label={[name, modelInfo.compactLabel, formatSubagentStatus(status, zh)].filter(Boolean).join(' · ')}
            onClick={() => onSelect?.(agent.id)}
            title={tabTooltip}
            data-active={active}
            className="inspector-tab max-w-[min(13rem,100%)]"
          >
            <SubagentStatusIcon status={status} />
            {depth && depth > 1 && <span className="text-micro text-[var(--ink-muted)]">L{depth}</span>}
            <span className="truncate">{name}</span>
            {pending > 0 && (
              <span className="text-caption font-medium text-amber-700 tabular-nums dark:text-amber-300">
                {pending}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}

export function SubagentInspectorPanel({
  parentSessionId,
  parentSession,
  entries,
  subagentSessionsById,
  modelCatalog,
  selectedEntry: effectiveEntry,
  historyTime,
  parentTurnLive,
  onReturnToLatest,
  onSelectSubagent,
  settings,
  onFileLink,
  onInspectFile,
  onRespondApproval,
  onRespondAskQuestion,
  onReplySubagentQuestion,
  onCancelSubagent,
  onPromoteSubagent,
  onSendToSubagent,
  onRemoveQueuedSubagentMessage,
  onSubagentWorktreeRemoved
}: SubagentInspectorPanelProps): React.JSX.Element {
  const { t, locale } = useI18n()
  const zh = locale.startsWith('zh')
  const [cancellingById, setCancellingById] = useState<Record<string, boolean>>({})
  const [promotingById, setPromotingById] = useState<Record<string, boolean>>({})
  const [sendingById, setSendingById] = useState<Record<string, boolean>>({})
  const [removingQueueId, setRemovingQueueId] = useState<string | null>(null)
  const [worktreeReviewOpen, setWorktreeReviewOpen] = useState(false)
  const [draftsById, setDraftsById] = useState<Record<string, string>>({})
  const [lightboxImage, setLightboxImage] = useState<SubagentLightboxImage | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const selectedId = effectiveEntry?.agent.id ?? null

  useEffect(() => {
    stickToBottomRef.current = true
    setWorktreeReviewOpen(false)
  }, [selectedId])

  const agent = effectiveEntry?.agent ?? null
  const childSession = effectiveEntry?.childSession ?? null
  const isTboat = agent?.source === 'tboat'
  const childSessionId = isTboat ? (agent?.childSessionId || childSession?.id || null) : null
  const status = agent ? resolveEffectiveSubagentStatus(agent, childSession) : 'unknown'
  const isRunning = isSubagentRunningStatus(status)
  const isActive = isSubagentActiveStatus(status)
  const isWaitingParent = status === 'waiting_parent' || Boolean(agent?.pendingParentQuestion)
  const effectiveOwnerSessionId = effectiveEntry?.ownerSessionId || parentSessionId || null
  const ownerSession =
    effectiveOwnerSessionId && effectiveOwnerSessionId !== parentSessionId
      ? (subagentSessionsById?.[effectiveOwnerSessionId] ?? null)
      : null
  const effectiveParentSessionId = childSession?.subagentMeta?.parentSessionId || effectiveOwnerSessionId || null
  const targetSessionId = isTboat
    ? (childSessionId || agent?.id || undefined)
    : (effectiveOwnerSessionId ?? undefined)
  const imageSessionId = childSession?.id ?? effectiveOwnerSessionId ?? null

  // Direct pending questions only: nested native subagents render their own QuestionPanel inline inside nested SubagentList.
  const directPendingQuestions = useMemo(() => {
    if (!agent) return []
    if (isTboat && childSession) {
      return childSession.messages.flatMap((m) => m.blocks).filter(isPendingQuestion)
    }
    return (agent.blocks ?? []).filter(isPendingQuestion)
  }, [agent, isTboat, childSession])

  const nativeSyntheticMsg = useMemo<LocalMessage | null>(() => {
    if (!agent || isTboat || !agent.blocks?.length) return null
    return {
      id: `subagent-trace-${agent.id}`,
      role: 'assistant',
      createdAt: agent.startedAt || agent.updatedAt || '',
      blocks: agent.blocks
    }
  }, [agent, isTboat])

  const nativeReply = useMemo(
    () => (nativeSyntheticMsg ? groupReply(nativeSyntheticMsg, isRunning) : null),
    [nativeSyntheticMsg, isRunning]
  )

  const planSteps = useMemo<PlanStep[]>(() => {
    if (isTboat && childSession?.planSteps?.length) return childSession.planSteps
    return agent?.planSteps ?? []
  }, [isTboat, childSession?.planSteps, agent?.planSteps])

  // Auto-follow bottom while live unless user scrolled up
  const traceFingerprint = useMemo(() => {
    if (!agent) return ''
    if (isTboat && childSession) {
      const last = childSession.messages.at(-1)
      const lastBlock = last?.blocks.at(-1)
      const nestedCount = (last?.subagents ?? []).reduce((sum, s) => sum + (s.blocks?.length ?? 0), 0)
      const tailLen =
        lastBlock?.type === 'text' || lastBlock?.type === 'thinking'
          ? lastBlock.text.length
          : lastBlock?.type === 'tool_call'
            ? (lastBlock.output?.length ?? 0)
            : 0
      return `tboat:${childSession.messages.length}:${last?.blocks.length ?? 0}:${last?.corrections?.length ?? 0}:${nestedCount}:${tailLen}:${childSession.status}:${childSession.queuedMessages.length}`
    }
    const lastBlock = agent.blocks?.at(-1)
    const tailLen =
      lastBlock?.type === 'text' || lastBlock?.type === 'thinking'
        ? lastBlock.text.length
        : lastBlock?.type === 'tool_call'
          ? (lastBlock.output?.length ?? 0)
          : 0
    return `native:${agent.blocks?.length ?? 0}:${tailLen}:${agent.status ?? ''}:${agent.message?.length ?? 0}`
  }, [agent, isTboat, childSession])

  useEffect(() => {
    if (!stickToBottomRef.current) return
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [traceFingerprint, selectedId])

  if (!effectiveEntry || !agent) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-caption text-[var(--ink-muted)]">
        <Bot strokeWidth={1.4} className="size-7 opacity-45" />
        <p>{zh ? '当前会话暂无子 Agent 运行记录。' : 'No subagents in this session yet.'}</p>
      </div>
    )
  }

  const cleanTitle = sanitizeSubagentText(agent.title).trim()
  const cleanDescription = sanitizeSubagentText(agent.description).trim()
  const cleanMessage = sanitizeSubagentText(agent.message).trim()
  const roleLabel =
    agent.role && agent.role !== subagentDisplayTitle(agent, cleanTitle || agent.role)
      ? agent.role
      : null
  const modelInfo = resolveSubagentModelInfo(
    agent,
    childSession,
    modelCatalog,
    ownerSession ?? parentSession
  )
  const workspaceInfo = resolveSubagentWorkspaceInfo(agent, childSession, ownerSession)
  const workspacePath = workspaceInfo.workspacePath
  const effectiveParentTurnLive = ownerSession
    ? isParentTurnLiveForMessage(
        ownerSession,
        ownerSession.messages.find((m) => m.id === effectiveEntry.parentMessageId) ?? null
      )
    : parentTurnLive !== undefined
      ? parentTurnLive
      : !historyTime
  const activeAfterParent = isSubagentActiveAfterParentTurn(status, effectiveParentTurnLive)
  const reviewWorktreeSession = isTboat
    ? (childSession?.personalWorktree ? childSession : null)
    : (ownerSession?.personalWorktree ? ownerSession : null)
  const errorText = sanitizeSubagentText(agent.error).trim() || sanitizeSubagentText(childSession?.lastError).trim() || null
  const parentQuestionText =
    sanitizeSubagentText(agent.pendingParentQuestion?.question).trim() || cleanMessage

  const draft = selectedId ? (draftsById[selectedId] ?? '') : ''
  const setCurrentDraft = (value: string) => {
    if (!selectedId) return
    setDraftsById((prev) => ({ ...prev, [selectedId]: value }))
  }
  const cancelling = Boolean(selectedId && cancellingById[selectedId])
  const promoting = Boolean(childSessionId && promotingById[childSessionId])
  const sending = Boolean(childSessionId && sendingById[childSessionId])

  const handleSubagentFileLink: FileLinkHandler | undefined = onFileLink
    ? (target, action) =>
        onFileLink(
          workspacePath && !target.workspacePath ? { ...target, workspacePath } : target,
          action
        )
    : undefined

  const handleSubagentInspectFile = (path: string) => {
    if (reviewWorktreeSession) {
      setWorktreeReviewOpen(true)
      return
    }
    onInspectFile?.(path)
  }

  const renderSubagentCorrection = (input: LocalMessage) => {
    const correctionText =
      input.text?.trim() ||
      input.blocks
        .filter((b): b is Extract<LocalMessage['blocks'][number], { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim()
    if (!correctionText && !input.attachments?.length) return null
    return (
      <div key={input.id} className="flex flex-col items-end py-1">
        <div className="max-w-[88%] space-y-1">
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-3 py-2 text-caption leading-relaxed whitespace-pre-wrap break-words text-[var(--ink-primary)]">
            {correctionText ? <CollapsibleMessageText>{correctionText}</CollapsibleMessageText>
              : input.attachments?.map((a) => a.name).join(', ')}
          </div>
          <div className="text-right text-micro text-[var(--ink-muted)]">
            {zh ? '本轮补充' : 'Steered'} · {formatShortTime(input.createdAt)}
          </div>
        </div>
      </div>
    )
  }

  const handleStop = async () => {
    const subId = agent.id
    if (cancellingById[subId]) return
    setCancellingById((prev) => ({ ...prev, [subId]: true }))
    try {
      await onCancelSubagent(subId, effectiveParentSessionId ?? undefined)
    } finally {
      setCancellingById((prev) => {
        const next = { ...prev }
        delete next[subId]
        return next
      })
    }
  }

  const handlePromote = async () => {
    if (!childSessionId || promotingById[childSessionId]) return
    const targetId = childSessionId
    setPromotingById((prev) => ({ ...prev, [targetId]: true }))
    try {
      await onPromoteSubagent(targetId)
    } finally {
      setPromotingById((prev) => {
        const next = { ...prev }
        delete next[targetId]
        return next
      })
    }
  }

  const handleSendFollowUp = async () => {
    const trimmed = draft.trim()
    if (!childSessionId || !selectedId || !trimmed || sendingById[childSessionId]) return
    const targetChildId = childSessionId
    const targetSubId = selectedId
    setSendingById((prev) => ({ ...prev, [targetChildId]: true }))
    try {
      const ok = await onSendToSubagent(targetChildId, trimmed)
      if (ok) {
        setDraftsById((prev) => ({ ...prev, [targetSubId]: '' }))
        stickToBottomRef.current = true
      }
    } finally {
      setSendingById((prev) => {
        const next = { ...prev }
        delete next[targetChildId]
        return next
      })
    }
  }

  const handleRemoveQueued = async (queueId: string) => {
    if (!childSessionId || removingQueueId === queueId) return
    setRemovingQueueId(queueId)
    try {
      if (onRemoveQueuedSubagentMessage) {
        await onRemoveQueuedSubagentMessage(childSessionId, queueId)
      } else {
        await window.tboat?.agent?.removeQueuedMessage?.(childSessionId, queueId)
      }
    } finally {
      setRemovingQueueId((cur) => (cur === queueId ? null : cur))
    }
  }

  const handleScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    stickToBottomRef.current = distanceFromBottom < 48
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {historyTime && (
        <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-2 text-caption text-[var(--ink-muted)]">
          <span>{zh ? '历史回复' : 'Earlier reply'} · {formatShortTime(historyTime)}</span>
          <button type="button" onClick={onReturnToLatest}
            className="text-[var(--accent-ink)] hover:underline">
            {zh ? '返回本轮' : 'Back to latest'}
          </button>
        </div>
      )}
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5 text-caption text-[var(--ink-muted)]">
        <div className="flex min-w-0 flex-1 basis-40 flex-wrap items-center gap-2">
          {activeAfterParent ? (
            <>
              <span className="sr-only">{formatSubagentStatus(status, zh)}</span>
              <SubagentAfterParentBadge status={status} />
            </>
          ) : (
            <span className="shrink-0 text-[var(--ink-secondary)]">
              {formatSubagentStatus(status, zh)}
            </span>
          )}
          {roleLabel && <span title={roleLabel} className="truncate">· {roleLabel}</span>}
          <SubagentModelBadge info={modelInfo} showEngineName className="max-w-72" />
          <SubagentWorkspaceBadge
            info={workspaceInfo}
            className={workspaceInfo.mode === 'worktree' ? 'max-w-52' : 'shrink-0'}
          />
        </div>
        {isActive && (
          <button
            type="button"
            disabled={cancelling}
            onClick={() => void handleStop()}
            className="studio-action studio-action-sm hover:text-rose-600 dark:hover:text-rose-400"
          >
            {cancelling ? (
              <Loader2 strokeWidth={1.6} className="size-3.5 animate-spin" />
            ) : (
              <CircleStop strokeWidth={1.6} className="size-3.5" />
            )}
            <span>{zh ? '停止' : 'Stop'}</span>
          </button>
        )}
        {isTboat && childSession?.personalWorktree && (
          <button
            type="button"
            onClick={() => setWorktreeReviewOpen(true)}
            className="studio-action studio-action-sm studio-action-accent"
          >
            <GitCompare strokeWidth={1.6} className="size-3" />
            <span>{zh ? '对比 / 合入改动' : 'Compare / Apply'}</span>
          </button>
        )}

        {isTboat && childSessionId && (
          <button
            type="button"
            disabled={promoting}
            onClick={() => void handlePromote()}
            className="studio-action studio-action-sm"
          >
            {promoting ? (
              <Loader2 strokeWidth={1.6} className="size-3 animate-spin" />
            ) : (
              <ExternalLink strokeWidth={1.6} className="size-3" />
            )}
            <span>{zh ? '在侧边栏打开' : 'Open standalone'}</span>
          </button>
        )}
      </div>

      {/* Live Trace Viewport */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto px-4 pt-1 pb-4 text-body-sm"
      >
        {planSteps.length > 0 && <PlanStepsMiniStrip steps={planSteps} zh={zh} />}

        {isTboat ? (
          childSession ? (
            childSession.messages.length > 0 ? (
              <div className="space-y-3">
                {childSession.messages.map((msg, idx) => {
                  if (msg.role === 'user') {
                    return <ChildUserBubble key={msg.id} msg={msg} />
                  }
                  if (msg.role === 'system') {
                    const sysText = msg.text || msg.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
                    if (!sysText.trim()) return null
                    return (
                      <div key={msg.id} className="rounded-lg bg-[var(--bg-subtle)]/70 px-3 py-2 text-micro text-[var(--ink-muted)]">
                        {sysText}
                      </div>
                    )
                  }
                  if (
                    msg.blocks.length > 0 &&
                    msg.blocks.every(isPendingQuestion) &&
                    !msg.corrections?.length &&
                    !msg.subagents?.length
                  ) {
                    return null
                  }
                  const isLastMsg = idx === childSession.messages.length - 1
                  const isActiveTurn = isLastMsg && childSession.status === 'running'
                  const { items, settled, showProgress } = groupReply(msg, isActiveTurn)
                  return (
                    <div key={msg.id} className="space-y-1.5">
                      {msg.subagents?.length ? (
                        <SubagentList
                          agents={msg.subagents}
                          live={!settled}
                          parentSessionId={childSession.id}
                          parentSession={childSession}
                          subagentSessionsById={subagentSessionsById}
                          modelCatalog={modelCatalog}
                          onInspectSubagent={onSelectSubagent}
                          canInspectSubagent={(nestedAgent) =>
                            entries.some(
                              (e) =>
                                e.agent.id === nestedAgent.id ||
                                (Boolean(nestedAgent.childSessionId) &&
                                  e.agent.childSessionId === nestedAgent.childSessionId)
                            )
                          }
                          onCancelSubagent={onCancelSubagent}
                          onRespondApproval={onRespondApproval}
                          onRespondAskQuestion={onRespondAskQuestion}
                          onReplySubagentQuestion={onReplySubagentQuestion}
                        />
                      ) : null}
                      <ChatMediaContext.Provider
                        value={{
                          sessionId: imageSessionId,
                          renderImage: (filePath) => {
                            if (!imageSessionId || msg.blocks.some((b) => b.type === 'generated_image' && b.path === filePath)) return null
                            return (
                              <SubagentGeneratedImage
                                key={filePath}
                                sessionId={imageSessionId}
                                block={{ status: 'completed', path: filePath }}
                                onViewImage={setLightboxImage}
                              />
                            )
                          }
                        }}
                      >
                        <AssistantReplyBlocks
                          items={items}
                          showProgress={showProgress}
                          expandThinkingByDefault={settings.expandThinkingByDefault}
                          expandToolsByDefault={settings.expandToolsByDefault}
                          onFileLink={handleSubagentFileLink}
                          onInspectFile={handleSubagentInspectFile}
                          onRespondApproval={(approvalId, decision) =>
                            onRespondApproval(approvalId, decision, childSession.id)
                          }
                          renderImage={(block) =>
                            imageSessionId ? (
                              <SubagentGeneratedImage
                                key={block.id}
                                sessionId={imageSessionId}
                                block={block}
                                onViewImage={setLightboxImage}
                              />
                            ) : null
                          }
                          renderCorrection={renderSubagentCorrection}
                        />
                      </ChatMediaContext.Provider>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="flex items-center gap-2 py-4 text-caption text-[var(--ink-muted)]">
                {isRunning && <Loader2 strokeWidth={1.6} className="size-3.5 animate-spin" />}
                <span>{cleanDescription || (zh ? '等待子 Agent 输出…' : 'Waiting for subagent output…')}</span>
              </div>
            )
          ) : (
            <div className="space-y-2 py-2 text-caption text-[var(--ink-secondary)]">
              <div className="flex items-center gap-2 text-[var(--ink-muted)]">
                <Loader2 strokeWidth={1.6} className="size-3.5 animate-spin" />
                <span>{zh ? '正在加载子 Agent 轨迹…' : 'Loading subagent trace…'}</span>
              </div>
              {cleanDescription && (
                <p className="leading-relaxed whitespace-pre-wrap break-words text-[var(--ink-muted)]">
                  {cleanDescription}
                </p>
              )}
              {cleanMessage && (
                <p className="whitespace-pre-wrap break-words text-[var(--ink-primary)]">
                  {cleanMessage}
                </p>
              )}
            </div>
          )
        ) : (
          <div className="space-y-3">
            {cleanDescription && (
              <div className="text-caption leading-relaxed whitespace-pre-wrap break-words text-[var(--ink-muted)]">
                {cleanDescription}
              </div>
            )}

            {nativeReply ? (
              <ChatMediaContext.Provider
                value={{
                  sessionId: imageSessionId,
                  renderImage: (filePath) => {
                    if (!imageSessionId || agent.blocks?.some((b) => b.type === 'generated_image' && b.path === filePath)) return null
                    return (
                      <SubagentGeneratedImage
                        key={filePath}
                        sessionId={imageSessionId}
                        block={{ status: 'completed', path: filePath }}
                        onViewImage={setLightboxImage}
                      />
                    )
                  }
                }}
              >
                <AssistantReplyBlocks
                  items={nativeReply.items}
                  showProgress={nativeReply.showProgress}
                  expandThinkingByDefault={settings.expandThinkingByDefault}
                  expandToolsByDefault={settings.expandToolsByDefault}
                  onFileLink={handleSubagentFileLink}
                  onInspectFile={handleSubagentInspectFile}
                  onRespondApproval={(approvalId, decision) =>
                    onRespondApproval(approvalId, decision, effectiveOwnerSessionId ?? undefined)
                  }
                  renderImage={(block) =>
                    imageSessionId ? (
                      <SubagentGeneratedImage
                        key={block.id}
                        sessionId={imageSessionId}
                        block={block}
                        onViewImage={setLightboxImage}
                      />
                    ) : null
                  }
                />
              </ChatMediaContext.Provider>
            ) : (
              <div className="space-y-2 text-caption">
                {cleanMessage ? (
                  <p className="whitespace-pre-wrap break-words text-[var(--ink-primary)]">
                    {cleanMessage}
                  </p>
                ) : isRunning ? (
                  <div className="flex items-center gap-2 py-2 text-[var(--ink-muted)]">
                    <Loader2 strokeWidth={1.6} className="size-3.5 animate-spin text-[var(--accent-ink)]" />
                    <span>{zh ? '子 Agent 正在执行…' : 'Subagent is running…'}</span>
                  </div>
                ) : (
                  <p className="text-[var(--ink-muted)]">
                    {zh ? '暂无详细轨迹块。' : 'No trace blocks reported yet.'}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {errorText && (
          <div className="flex items-start gap-2 rounded-lg border border-rose-500/25 bg-rose-500/5 px-3 py-2 text-caption text-rose-700 dark:text-rose-300">
            <AlertCircle strokeWidth={1.6} className="mt-0.5 size-3.5 shrink-0" />
            <span className="whitespace-pre-wrap break-words">{errorText}</span>
          </div>
        )}
      </div>

      {/* Pending Parent Question Callout Dock (waiting_parent / subagent_ask_parent) */}
      {isWaitingParent && parentQuestionText.trim() && (
        <div className="shrink-0 border-t border-sky-500/25 bg-sky-500/[0.04] p-2.5">
          <WaitingParentCallout
            question={parentQuestionText}
            questionId={agent.pendingParentQuestion?.questionId}
            options={agent.pendingParentQuestion?.options}
            parentSessionId={effectiveParentSessionId}
            onReply={onReplySubagentQuestion}
          />
        </div>
      )}

      {/* Pending Interactive Questions Dock (direct questions only; nested subagent questions render inline) */}
      {directPendingQuestions.length > 0 && (
        <div className="shrink-0 border-t border-amber-500/25 bg-amber-500/[0.04]">
          <QuestionPanel
            key={agent.id}
            questions={directPendingQuestions}
            onRespond={(questionId, input) =>
              onRespondAskQuestion(questionId, input, targetSessionId)
            }
          />
        </div>
      )}

      {/* Follow-up / Steer Composer (TBoat-managed child sessions only) */}
      {isTboat && childSessionId && (
        <div className="shrink-0 space-y-1.5 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)]/70 p-2.5">
          {childSession?.queuedMessages && childSession.queuedMessages.length > 0 && (
            <div className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 px-2.5 py-1.5">
              <div className="flex items-center gap-1.5 text-micro font-medium text-[var(--ink-muted)]">
                <Clock strokeWidth={1.6} className="size-3 shrink-0" />
                <span>
                  {zh
                    ? `排队中 (${childSession.queuedMessages.length})`
                    : `Queued (${childSession.queuedMessages.length})`}
                </span>
              </div>
              <div className="space-y-1">
                {childSession.queuedMessages.map((q) => (
                  <div
                    key={q.id}
                    className="flex items-center justify-between gap-2 rounded-md bg-[var(--bg-surface)] px-2 py-1 text-micro text-[var(--ink-secondary)]"
                  >
                    <span className="min-w-0 flex-1 truncate" title={q.text}>
                      {q.text}
                    </span>
                    <button
                      type="button"
                      disabled={removingQueueId === q.id}
                      onClick={() => void handleRemoveQueued(q.id)}
                      title={zh ? '移除排队消息' : 'Remove queued message'}
                      aria-label={zh ? '移除排队消息' : 'Remove queued message'}
                      className="shrink-0 rounded p-0.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-rose-600 disabled:opacity-40"
                    >
                      {removingQueueId === q.id ? (
                        <Loader2 strokeWidth={1.6} className="size-3 animate-spin" />
                      ) : (
                        <X strokeWidth={1.6} className="size-3" />
                      )}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-end gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1.5 focus-within:border-[var(--accent)]/50">
            <textarea
              rows={1}
              value={draft}
              disabled={sending}
              aria-label={
                isRunning
                  ? (zh ? '向子 Agent 发送补充指示或纠偏' : 'Steer or send follow-up to subagent')
                  : (zh ? '向子 Agent 发送后续消息' : 'Send a follow-up message to subagent')
              }
              onChange={(e) => setCurrentDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void handleSendFollowUp()
                }
              }}
              placeholder={
                isRunning
                  ? (zh ? '补充指示或实时纠偏…' : 'Steer or send follow-up…')
                  : (zh ? '向该子 Agent 发送后续消息…' : 'Send a follow-up to this subagent…')
              }
              className="max-h-24 min-h-[28px] flex-1 resize-none bg-transparent py-1 text-caption leading-5 text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />
            <button
              type="button"
              disabled={sending || !draft.trim()}
              onClick={() => void handleSendFollowUp()}
              title={zh ? '发送 (Enter)' : 'Send (Enter)'}
              aria-label={zh ? '发送' : 'Send'}
              className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent)] text-[var(--accent-fg)] transition-opacity disabled:opacity-35"
            >
              {sending ? (
                <Loader2 strokeWidth={1.8} className="size-3.5 animate-spin" />
              ) : (
                <CornerDownLeft strokeWidth={1.8} className="size-3.5" />
              )}
            </button>
          </div>
        </div>
      )}

      {/* Worktree Compare / Apply Modal */}
      {worktreeReviewOpen && reviewWorktreeSession?.personalWorktree && (
        <WorktreeReview
          key={reviewWorktreeSession.id}
          session={reviewWorktreeSession}
          onClose={() => setWorktreeReviewOpen(false)}
          onRemoved={() => {
            setWorktreeReviewOpen(false)
            onSubagentWorktreeRemoved?.(reviewWorktreeSession.id)
          }}
        />
      )}

      {/* Generated Image Lightbox Modal */}
      <MotionModal
        open={Boolean(lightboxImage)}
        onClose={() => setLightboxImage(null)}
        variant="lightbox"
        panelClassName="studio-popover flex max-h-[90vh] max-w-[88vw] flex-col overflow-hidden rounded-2xl"
      >
        {lightboxImage && (
          <>
            <div className="flex items-center justify-between gap-4 border-b border-[var(--border-hairline)] px-4 py-2.5">
              <span className="truncate text-caption font-medium text-[var(--ink-primary)]">
                {lightboxImage.generatedSessionId ? t('chat.image.generated') : lightboxImage.name}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                {lightboxImage.generatedSessionId && (
                  <SubagentSaveImageButton
                    sessionId={lightboxImage.generatedSessionId}
                    filePath={lightboxImage.path}
                  />
                )}
                {lightboxImage.path && (
                  <button
                    type="button"
                    onClick={() => void window.tboat?.workspace.openInFinder(lightboxImage.path)}
                    className="studio-press inline-flex items-center gap-1 rounded-md px-2 py-1 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
                  >
                    <ExternalLink strokeWidth={1.5} className="size-3" />
                    {t('chat.lightbox.revealInFinder')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setLightboxImage(null)}
                  className="studio-press rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  <X strokeWidth={1.5} className="size-4" />
                </button>
              </div>
            </div>
            <div className="overflow-auto bg-black/20 p-4">
              {lightboxImage.previewDataUrl ? (
                <img
                  src={lightboxImage.previewDataUrl}
                  alt={lightboxImage.name}
                  className="max-h-[76vh] max-w-full rounded-lg object-contain"
                />
              ) : (
                <div className="p-8 text-caption text-[var(--ink-muted)]">
                  {t('chat.lightbox.cannotPreview')}
                </div>
              )}
            </div>
          </>
        )}
      </MotionModal>
    </div>
  )
}
