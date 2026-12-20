import React, { useEffect, useMemo, useState } from 'react'
import { agentName } from '@tboat/protocol'
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleSlash,
  CircleStop,
  Clock,
  CornerDownLeft,
  Cpu,
  Folder,
  GitBranch,
  Loader2,
  ShieldAlert
} from 'lucide-react'
import type {
  AgentKind,
  AgentModelCatalog,
  ApprovalDecision,
  LocalMessage,
  LocalMessageBlock,
  LocalSession,
  NativeSubagent,
  ReasoningEffort,
  RespondAskQuestionInput
} from '../../shared/types'
import { isRunningOrPendingBlock } from '../../shared/turn-blocks'
import { getLocale, t, useI18n, type Locale } from '../i18n'
import {
  EFFORT_META,
  isOpaqueCiphertext,
  sanitizeSubagentText,
  SUBAGENT_NATIVE_ROOT_PREFIX_RE,
  summarizeToolActivity
} from '../lib/utils'
export { isOpaqueCiphertext, sanitizeSubagentText }
import { AssistantReplyBlocks, groupReply } from './AssistantReplyBlocks'
import { EngineIcon } from './BrandMark'
import { isPendingQuestion, QuestionPanel, type AskQuestionBlock } from './QuestionPanel'

export type ApprovalBlock = Extract<LocalMessageBlock, { type: 'approval' }>

export const SUBAGENT_STATUS_LABELS: Record<string, [string, string]> = {
  pendingInit: ['准备中', 'Starting'],
  starting: ['准备中', 'Starting'],
  running: ['执行中', 'Running'],
  interrupted: ['已中断', 'Interrupted'],
  completed: ['已完成', 'Completed'],
  end_turn: ['已完成', 'Completed'],
  errored: ['出错', 'Error'],
  error: ['出错', 'Error'],
  failed: ['失败', 'Failed'],
  shutdown: ['已关闭', 'Closed'],
  notFound: ['未找到', 'Not found'],
  idle: ['空闲', 'Idle'],
  requires_action: ['待确认', 'Needs input'],
  waiting_approval: ['待确认', 'Needs input'],
  waiting_parent: ['等待父 Agent', 'Waiting parent'],
  unknown: ['待确认', 'Unconfirmed'],
  max_tokens: ['达到用量限制', 'Token limit'],
  max_turn_requests: ['达到轮次限制', 'Turn limit'],
  refusal: ['已拒绝', 'Declined'],
  cancelled: ['已取消', 'Cancelled']
}

export function formatSubagentStatus(status: string | undefined, zh: boolean): string {
  const key = status || 'unknown'
  return SUBAGENT_STATUS_LABELS[key]?.[zh ? 0 : 1] || key
}

export function isSubagentRunningStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'pendingInit' || status === 'starting'
}

export function isSubagentNeedsInputStatus(status: string | undefined): boolean {
  return status === 'requires_action' || status === 'waiting_approval'
}

export function isSubagentActiveStatus(status: string | undefined): boolean {
  return (
    isSubagentRunningStatus(status) ||
    isSubagentNeedsInputStatus(status) ||
    status === 'waiting_parent'
  )
}

export function isSubagentErrorStatus(status: string | undefined): boolean {
  return status === 'errored' || status === 'error' || status === 'failed' || status === 'refusal'
}

export function isSubagentCompletedStatus(status: string | undefined): boolean {
  return status === 'completed' || status === 'end_turn'
}

export type SubagentWorkspaceMode = 'worktree' | 'shared'

export interface SubagentWorkspaceInfo {
  mode: SubagentWorkspaceMode
  branch: string | null
  workspacePath: string | null
}

export function resolveSubagentWorkspaceInfo(
  agent: NativeSubagent,
  childSession?: LocalSession | null,
  ownerSession?: LocalSession | null
): SubagentWorkspaceInfo {
  const workspacePath = childSession
    ? (childSession.workspacePath ?? childSession.worktreePath ?? null)
    : (agent.workspacePath ?? agent.cwd ?? ownerSession?.workspacePath ?? null)

  if (childSession) {
    const isolation = childSession.subagentMeta?.isolation
    if (isolation === 'shared') {
      return {
        mode: 'shared',
        branch: null,
        workspacePath
      }
    }
    const branch = childSession.personalWorktree?.branch ?? childSession.worktreeBranch ?? null
    const isWorktree = isolation
      ? isolation === 'worktree' || Boolean(childSession.personalWorktree)
      : Boolean(childSession.personalWorktree || childSession.worktreePath || branch)
    return {
      mode: isWorktree ? 'worktree' : 'shared',
      branch: isWorktree ? branch : null,
      workspacePath
    }
  }

  // Native subagent (no TBoat childSession): never inherit ownerSession's worktree branch into isolation mode.
  const branch = agent.worktreeBranch ?? null
  const isWorktree = Boolean(branch)
  return {
    mode: isWorktree ? 'worktree' : 'shared',
    branch,
    workspacePath
  }
}

export function isParentTurnLiveForMessage(
  session: Pick<LocalSession, 'status' | 'messages' | 'compactionStartedAt' | 'compactionAuto'> | null | undefined,
  message: Pick<LocalMessage, 'id' | 'blocks'> | null | undefined
): boolean {
  if (!session || !message) return false
  const latestMessage = session.messages.at(-1)
  if (!latestMessage || latestMessage.id !== message.id) return false
  const isCompacting = Boolean(session.compactionStartedAt && !session.compactionAuto)
  const isActiveTurn = session.status === 'running' && !isCompacting
  return isActiveTurn || message.blocks.some(isRunningOrPendingBlock)
}

export function formatSubagentWorkspaceLabel(
  info: SubagentWorkspaceInfo,
  locale: Locale = getLocale()
): string {
  if (info.mode === 'worktree') {
    return info.branch
      ? t('chat.subagent.workspace.worktreeWithBranch', { branch: info.branch }, locale)
      : t('chat.subagent.workspace.worktree', undefined, locale)
  }
  return t('chat.subagent.workspace.shared', undefined, locale)
}

export function formatSubagentWorkspaceHint(
  info: SubagentWorkspaceInfo,
  locale: Locale = getLocale()
): string {
  const base = t(
    info.mode === 'worktree' ? 'chat.subagent.workspace.worktreeHint' : 'chat.subagent.workspace.sharedHint',
    undefined,
    locale
  )
  return [base, info.branch, info.workspacePath].filter(Boolean).join('\n')
}

export function isSubagentActiveAfterParentTurn(
  status: string | undefined,
  parentTurnLive: boolean
): boolean {
  return !parentTurnLive && isSubagentActiveStatus(status)
}

export function formatBackgroundAfterParentLabel(
  status: string | undefined,
  locale: Locale = getLocale()
): string {
  if (isSubagentNeedsInputStatus(status)) {
    return t('chat.subagent.afterParent.needsInput', undefined, locale)
  }
  if (status === 'waiting_parent') {
    return t('chat.subagent.afterParent.waitingParent', undefined, locale)
  }
  return t('chat.subagent.afterParent.running', undefined, locale)
}

export interface SubagentModelInfo {
  engineKind: AgentKind | null
  engineLabel: string | null
  rawModelId: string | null
  modelDisplayName: string | null
  reasoningEffort: ReasoningEffort | null
  effortLabel: string | null
  compactLabel: string | null
  fullLabel: string | null
  hint: string | null
}

function isKnownReasoningEffort(value: string): value is ReasoningEffort {
  return Object.prototype.hasOwnProperty.call(EFFORT_META, value)
}

export function resolveSubagentModelInfo(
  agent: Pick<NativeSubagent, 'source' | 'agentType' | 'model' | 'reasoningEffort'>,
  childSession?: Pick<LocalSession, 'agentType' | 'modelId' | 'reasoningEffort'> | null,
  modelCatalog?: Partial<Record<AgentKind, AgentModelCatalog>>,
  parentSession?: Pick<LocalSession, 'agentType' | 'modelId' | 'reasoningEffort'> | null
): SubagentModelInfo {
  const engineKind: AgentKind | null =
    agent.agentType ??
    childSession?.agentType ??
    (agent.source !== 'tboat' ? parentSession?.agentType : undefined) ??
    null
  const engineLabel = engineKind ? agentName(engineKind) : null

  const candidateFromAgent = typeof agent.model === 'string' ? agent.model.trim() : ''
  const explicitAgentModel =
    candidateFromAgent && candidateFromAgent.toLowerCase() !== 'inherit' ? candidateFromAgent : ''
  const candidateFromChild =
    typeof childSession?.modelId === 'string' ? childSession.modelId.trim() : ''
  const canInheritParentModel =
    agent.source !== 'tboat' &&
    (!engineKind || !parentSession?.agentType || parentSession.agentType === engineKind)
  const inheritedParentModel =
    canInheritParentModel && typeof parentSession?.modelId === 'string'
      ? parentSession.modelId.trim()
      : ''
  const rawModelId = explicitAgentModel || candidateFromChild || inheritedParentModel || null

  let matchedDisplayName: string | null = null
  let variantEffort: ReasoningEffort | null = null
  const catalogModels = engineKind ? modelCatalog?.[engineKind]?.models ?? [] : []
  if (rawModelId && catalogModels.length > 0) {
    const exact =
      catalogModels.find((m) => m.id === rawModelId) ??
      catalogModels.find((m) => m.id.toLowerCase() === rawModelId.toLowerCase())
    if (exact) {
      matchedDisplayName = exact.displayName?.trim() || exact.id
    } else {
      const lowerRaw = rawModelId.toLowerCase()
      for (const m of catalogModels) {
        if (!m.variantMap) continue
        const variantEntry = Object.entries(m.variantMap).find(
          ([, variantId]) => variantId === rawModelId || variantId.toLowerCase() === lowerRaw
        )
        if (variantEntry) {
          matchedDisplayName = m.displayName?.trim() || m.id
          if (isKnownReasoningEffort(variantEntry[0])) {
            variantEffort = variantEntry[0]
          }
          break
        }
      }
    }
  }

  const modelDisplayName = matchedDisplayName || rawModelId
  const reasoningEffort: ReasoningEffort | null =
    childSession?.reasoningEffort ??
    agent.reasoningEffort ??
    variantEffort ??
    (!explicitAgentModel && !candidateFromChild && inheritedParentModel
      ? (parentSession?.reasoningEffort ?? null)
      : null)
  const effortLabel = reasoningEffort ? (EFFORT_META[reasoningEffort]?.label || reasoningEffort) : null
  const modelWithEffort = modelDisplayName
    ? effortLabel
      ? `${modelDisplayName} · ${effortLabel}`
      : modelDisplayName
    : null
  const compactLabel = modelWithEffort ?? engineLabel
  const redundantEngine = Boolean(
    engineLabel &&
      modelDisplayName &&
      modelDisplayName.toLowerCase().startsWith(engineLabel.toLowerCase())
  )
  const fullLabel = modelWithEffort
    ? engineLabel && !redundantEngine
      ? `${engineLabel} · ${modelWithEffort}`
      : modelWithEffort
    : engineLabel

  const modelHintPart =
    modelDisplayName && rawModelId && modelDisplayName !== rawModelId
      ? `${modelDisplayName} (${rawModelId})`
      : modelDisplayName
  const hintParts = [
    engineLabel && (!modelDisplayName || !redundantEngine) ? engineLabel : null,
    modelHintPart,
    effortLabel
  ].filter(Boolean)
  const hint = hintParts.length > 0 ? hintParts.join(' · ') : null

  return {
    engineKind,
    engineLabel,
    rawModelId,
    modelDisplayName,
    reasoningEffort,
    effortLabel,
    compactLabel,
    fullLabel,
    hint
  }
}

export function SubagentModelBadge({
  info,
  showEngineName = false,
  className = ''
}: {
  info: SubagentModelInfo
  showEngineName?: boolean
  className?: string
}): React.JSX.Element | null {
  const label = showEngineName ? info.fullLabel : info.compactLabel
  if (!label) return null
  return (
    <span
      title={info.hint ?? label}
      className={`inline-flex min-w-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/80 px-1.5 py-0.5 text-micro leading-none text-[var(--ink-secondary)] ${className}`}
    >
      {info.engineKind ? (
        <EngineIcon kind={info.engineKind} size={11} />
      ) : (
        <Cpu strokeWidth={1.6} className="size-2.5 shrink-0 text-[var(--ink-muted)]" />
      )}
      <span className="truncate">{label}</span>
    </span>
  )
}

export function SubagentWorkspaceBadge({
  info,
  className = ''
}: {
  info: SubagentWorkspaceInfo
  className?: string
}): React.JSX.Element {
  const { locale } = useI18n()
  const isWorktree = info.mode === 'worktree'
  const label = formatSubagentWorkspaceLabel(info, locale)
  const hint = formatSubagentWorkspaceHint(info, locale)
  return (
    <span
      title={hint}
      className={`inline-flex min-w-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-micro leading-none ${
        isWorktree
          ? 'border-emerald-500/25 bg-emerald-500/[0.07] text-emerald-700 dark:text-emerald-300'
          : 'border-[var(--border-hairline)] bg-[var(--bg-subtle)]/80 text-[var(--ink-muted)]'
      } ${className}`}
    >
      {isWorktree ? (
        <GitBranch strokeWidth={1.6} className="size-2.5 shrink-0" />
      ) : (
        <Folder strokeWidth={1.6} className="size-2.5 shrink-0" />
      )}
      <span className="truncate">{label}</span>
    </span>
  )
}

export function SubagentAfterParentBadge({
  status,
  className = ''
}: {
  status: string
  className?: string
}): React.JSX.Element {
  const { locale } = useI18n()
  const isSky = status === 'waiting_parent' && !isSubagentNeedsInputStatus(status)
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-micro font-medium leading-none ${
        isSky
          ? 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300'
          : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
      } ${className}`}
    >
      <Clock strokeWidth={1.7} className="size-2.5 shrink-0" />
      <span>{formatBackgroundAfterParentLabel(status, locale)}</span>
    </span>
  )
}

export function isPendingApprovalBlock(block: LocalMessageBlock): block is ApprovalBlock {
  return block.type === 'approval' && block.status === 'pending'
}

export function getSubagentAllBlocks(
  agent: NativeSubagent,
  childSession?: LocalSession | null
): LocalMessageBlock[] {
  if (agent.source === 'tboat' && childSession) {
    return childSession.messages.flatMap((m) => [
      ...m.blocks,
      ...(m.subagents?.flatMap((nested) => nested.blocks ?? []) ?? [])
    ])
  }
  return agent.blocks ?? []
}

export function getSubagentPendingPrompts(
  agent: NativeSubagent,
  childSession?: LocalSession | null
): {
  pendingApprovals: ApprovalBlock[]
  pendingQuestions: AskQuestionBlock[]
} {
  const blocks = getSubagentAllBlocks(agent, childSession)
  const pendingApprovals = blocks.filter(isPendingApprovalBlock)
  const pendingQuestions = blocks.filter(isPendingQuestion)
  return { pendingApprovals, pendingQuestions }
}

export function resolveEffectiveSubagentStatus(
  agent: NativeSubagent,
  childSession?: LocalSession | null
): string {
  const { pendingApprovals, pendingQuestions } = getSubagentPendingPrompts(agent, childSession)
  if (
    pendingApprovals.length > 0 ||
    pendingQuestions.length > 0 ||
    (agent.pendingApprovalCount ?? 0) > 0 ||
    (agent.pendingQuestionCount ?? 0) > 0
  ) {
    return 'requires_action'
  }
  if (agent.source === 'tboat' && childSession) {
    if (childSession.status === 'waiting_approval') return 'requires_action'
    if (agent.status === 'waiting_parent' || agent.pendingParentQuestion) return 'waiting_parent'
    if (childSession.status === 'running') return 'running'
    if (childSession.status === 'error') return 'errored'
    if (
      agent.status &&
      agent.status !== 'running' &&
      agent.status !== 'pendingInit' &&
      agent.status !== 'starting' &&
      agent.status !== 'requires_action' &&
      agent.status !== 'waiting_approval'
    ) {
      return agent.status
    }
    return childSession.messages.length > 0 ? 'completed' : (agent.status || 'idle')
  }
  if (agent.pendingParentQuestion) return 'waiting_parent'
  return agent.status || 'unknown'
}

const SUBAGENT_PREVIEW_MAX_LENGTH = 120

function firstNonEmptyLine(
  text: string | null | undefined,
  maxLen = SUBAGENT_PREVIEW_MAX_LENGTH
): string {
  if (!text) return ''
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean)
  if (!line) return ''
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line
}

export function getSubagentLivePreview(
  agent: NativeSubagent,
  childSession: LocalSession | null | undefined,
  zh: boolean
): string {
  const { pendingApprovals, pendingQuestions } = getSubagentPendingPrompts(agent, childSession)
  if (pendingApprovals.length > 0) {
    const first = pendingApprovals[0]!
    const detail = first.title || first.summary
    return zh ? `等待审批：${detail}` : `Needs approval: ${detail}`
  }
  if (pendingQuestions.length > 0) {
    const first = pendingQuestions[0]!
    const detail = first.question || first.title
    return zh ? `等待回复：${detail}` : `Needs answer: ${detail}`
  }

  const effectiveStatus = resolveEffectiveSubagentStatus(agent, childSession)
  const cleanMessage = sanitizeSubagentText(agent.message)
  const cleanDescription = sanitizeSubagentText(agent.description)
  const parentQuestionText =
    sanitizeSubagentText(agent.pendingParentQuestion?.question) || cleanMessage
  if ((effectiveStatus === 'waiting_parent' || Boolean(agent.pendingParentQuestion)) && parentQuestionText) {
    const clipped = firstNonEmptyLine(parentQuestionText)
    if (clipped) {
      return zh ? `询问父 Agent：${clipped}` : `Asking parent: ${clipped}`
    }
  }

  const blocks = getSubagentAllBlocks(agent, childSession)
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const b = blocks[i]!
    if (b.type === 'tool_call' && b.status === 'running') {
      const { verb, target } = summarizeToolActivity(b.name, b.title, b.kind, b.input)
      return target ? `${verb} · ${target}` : verb
    }
  }
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const b = blocks[i]!
    if (b.type === 'text') {
      const cleanBlockText = sanitizeSubagentText(b.text)
      if (cleanBlockText.trim()) {
        const lines = cleanBlockText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
        const tail = lines[lines.length - 1]
        if (tail) {
          return tail.length > SUBAGENT_PREVIEW_MAX_LENGTH
            ? `${tail.slice(0, SUBAGENT_PREVIEW_MAX_LENGTH - 1)}…`
            : tail
        }
      }
    }
    if (b.type === 'tool_call') {
      const { verb, target } = summarizeToolActivity(b.name, b.title, b.kind, b.input)
      return target ? `${verb} · ${target}` : verb
    }
    if (b.type === 'thinking' && !b.done) {
      return firstNonEmptyLine(sanitizeSubagentText(b.text)) || (zh ? '正在思考…' : 'Thinking…')
    }
  }

  const cleanError = sanitizeSubagentText(agent.error)
  if (cleanError) return firstNonEmptyLine(cleanError)
  const cleanSessionError = sanitizeSubagentText(childSession?.lastError)
  if (cleanSessionError) return firstNonEmptyLine(cleanSessionError)
  if (cleanMessage) return firstNonEmptyLine(cleanMessage)
  if (cleanDescription) return firstNonEmptyLine(cleanDescription)
  return ''
}

export function SubagentStatusIcon({
  status,
  className = 'size-3.5'
}: {
  status: string
  className?: string
}): React.JSX.Element {
  if (isSubagentNeedsInputStatus(status)) {
    return <ShieldAlert strokeWidth={1.75} className={`${className} shrink-0 text-amber-500`} />
  }
  if (status === 'waiting_parent') {
    return <Clock strokeWidth={1.75} className={`${className} shrink-0 text-sky-600 dark:text-sky-400`} />
  }
  if (isSubagentRunningStatus(status)) {
    return <Loader2 strokeWidth={1.75} className={`${className} shrink-0 animate-spin text-[var(--accent-ink)]`} />
  }
  if (isSubagentCompletedStatus(status)) {
    return <CheckCircle2 strokeWidth={1.75} className={`${className} shrink-0 text-emerald-600 dark:text-emerald-400`} />
  }
  if (isSubagentErrorStatus(status)) {
    return <AlertCircle strokeWidth={1.75} className={`${className} shrink-0 text-rose-500`} />
  }
  return <CircleSlash strokeWidth={1.6} className={`${className} shrink-0 text-[var(--ink-muted)]`} />
}

export function subagentDisplayTitle(agent: NativeSubagent, fallback: string): string {
  const cleanTitle = sanitizeSubagentText(agent.title).replace(SUBAGENT_NATIVE_ROOT_PREFIX_RE, '').trim()
  return agent.source === 'native' && agent.agentType === 'codex'
    ? cleanTitle || fallback
    : fallback
}

export function WaitingParentCallout({
  question,
  questionId,
  options,
  parentSessionId,
  onReply,
  compact = false
}: {
  question: string
  questionId?: string | null
  options?: string[]
  parentSessionId?: string | null
  onReply?: (
    questionId: string,
    answer: string,
    parentSessionId?: string
  ) => Promise<boolean | void>
  compact?: boolean
}): React.JSX.Element | null {
  const zh = useI18n().locale.startsWith('zh')
  const [replyDraft, setReplyDraft] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [activeOption, setActiveOption] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const trimmedQuestion = question.trim()
  if (!trimmedQuestion) return null

  const canReply = Boolean(questionId && (onReply || (parentSessionId && window.tboat?.agent?.replySubagentQuestion)))

  const submitAnswer = async (answer: string, chosenOpt?: string) => {
    const trimmed = answer.trim()
    if (!trimmed || !questionId || !canReply || submitting) return
    setSubmitting(true)
    setActiveOption(chosenOpt ?? null)
    setError(null)
    try {
      if (onReply) {
        const res = await onReply(questionId, trimmed, parentSessionId ?? undefined)
        if (res !== false) {
          setReplyDraft('')
        }
      } else if (parentSessionId && window.tboat?.agent?.replySubagentQuestion) {
        const res = await window.tboat.agent.replySubagentQuestion(parentSessionId, questionId, trimmed)
        if (res.ok) {
          setReplyDraft('')
        } else {
          setError(res.error || (zh ? '回复失败' : 'Failed to reply'))
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
      setActiveOption(null)
    }
  }

  return (
    <div
      className={`${
        compact ? 'py-1' : 'rounded-lg border border-sky-500/30 bg-sky-500/[0.06] px-3 py-2.5'
      } space-y-2 text-caption`}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-1.5 text-micro font-medium text-sky-700 dark:text-sky-300">
        <Clock strokeWidth={1.75} className="size-3 shrink-0" />
        <span>
          {canReply
            ? (zh ? '等待父 Agent 回复（可直接人工回复）' : 'Waiting for parent reply (or reply directly)')
            : (zh ? '等待父 Agent 回复' : 'Waiting for parent agent reply')}
        </span>
      </div>

      <p className="whitespace-pre-wrap break-words text-caption leading-relaxed text-[var(--ink-primary)]">
        {trimmedQuestion}
      </p>

      {canReply && options && options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {options.map((opt, idx) => (
            <button
              key={`${idx}-${opt}`}
              type="button"
              disabled={submitting}
              onClick={() => void submitAnswer(opt, opt)}
              className="inline-flex items-center gap-1 rounded-md border border-sky-500/35 bg-[var(--bg-surface)] px-2 py-1 text-micro font-medium text-sky-700 transition-colors hover:bg-sky-500/15 disabled:opacity-45 dark:text-sky-300"
            >
              {submitting && activeOption === opt && (
                <Loader2 strokeWidth={1.8} className="size-3 animate-spin" />
              )}
              <span>{opt}</span>
            </button>
          ))}
        </div>
      )}

      {canReply && (
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            value={replyDraft}
            disabled={submitting}
            onChange={(e) => setReplyDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void submitAnswer(replyDraft)
              }
            }}
            aria-label={zh ? '回复子 Agent 的提问' : 'Reply to subagent question'}
            placeholder={zh ? '直接回复以解除等待…' : 'Reply directly to unblock…'}
            className="h-7 min-w-0 flex-1 rounded-md border border-sky-500/30 bg-[var(--bg-surface)] px-2 text-micro text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-sky-500 focus:outline-none disabled:opacity-50"
          />
          <button
            type="button"
            disabled={submitting || !replyDraft.trim()}
            onClick={() => void submitAnswer(replyDraft)}
            title={zh ? '发送回复' : 'Send reply'}
            aria-label={zh ? '发送回复' : 'Send reply'}
            className="flex h-7 shrink-0 items-center justify-center gap-1 rounded-md bg-sky-600 px-2 text-micro font-medium text-white transition-opacity hover:bg-sky-700 disabled:opacity-35"
          >
            {submitting && !activeOption ? (
              <Loader2 strokeWidth={1.8} className="size-3 animate-spin" />
            ) : (
              <CornerDownLeft strokeWidth={1.8} className="size-3" />
            )}
            <span>{zh ? '回复' : 'Reply'}</span>
          </button>
        </div>
      )}

      {error && (
        <p className="text-micro text-rose-600 dark:text-rose-400">{error}</p>
      )}
    </div>
  )
}

export interface SubagentListProps {
  agents: NativeSubagent[]
  live: boolean
  parentSessionId?: string | null
  parentSession?: Pick<LocalSession, 'agentType' | 'modelId' | 'reasoningEffort'> | null
  subagentSessionsById?: Record<string, LocalSession>
  modelCatalog?: Partial<Record<AgentKind, AgentModelCatalog>>
  onInspectSubagent?: (subagentId: string) => void
  canInspectSubagent?: (agent: NativeSubagent) => boolean
  onCancelSubagent?: (subagentId: string, parentSessionId?: string) => Promise<void> | void
  onRespondApproval?: (
    approvalId: string,
    decision: ApprovalDecision,
    targetSessionId?: string
  ) => Promise<void>
  onRespondAskQuestion?: (
    questionId: string,
    input: RespondAskQuestionInput,
    targetSessionId?: string
  ) => Promise<void>
  onReplySubagentQuestion?: (
    questionId: string,
    answer: string,
    parentSessionId?: string
  ) => Promise<boolean | void>
}

function SubagentCard({
  agent,
  index,
  parentTurnLive,
  parentSessionId,
  parentSession,
  childSession,
  modelCatalog,
  onInspectSubagent,
  canInspectSubagent,
  onCancelSubagent,
  onRespondApproval,
  onRespondAskQuestion,
  onReplySubagentQuestion
}: {
  agent: NativeSubagent
  index: number
  parentTurnLive: boolean
  parentSessionId?: string | null
  parentSession?: Pick<LocalSession, 'agentType' | 'modelId' | 'reasoningEffort'> | null
  childSession?: LocalSession | null
  modelCatalog?: Partial<Record<AgentKind, AgentModelCatalog>>
  onInspectSubagent?: (subagentId: string) => void
  canInspectSubagent?: (agent: NativeSubagent) => boolean
  onCancelSubagent?: SubagentListProps['onCancelSubagent']
  onRespondApproval?: SubagentListProps['onRespondApproval']
  onRespondAskQuestion?: SubagentListProps['onRespondAskQuestion']
  onReplySubagentQuestion?: SubagentListProps['onReplySubagentQuestion']
}): React.JSX.Element {
  const { locale } = useI18n()
  const zh = locale.startsWith('zh')
  const [cancelling, setCancelling] = useState(false)
  const [fallbackExpanded, setFallbackExpanded] = useState(false)

  const status = resolveEffectiveSubagentStatus(agent, childSession)
  const isActive = isSubagentActiveStatus(status)
  const activeAfterParent = isSubagentActiveAfterParentTurn(status, parentTurnLive)
  const needsInput = isSubagentNeedsInputStatus(status)
  const isWaitingParent = status === 'waiting_parent' || Boolean(agent.pendingParentQuestion)
  const isTboat = agent.source === 'tboat'
  const targetSessionId = isTboat
    ? (agent.childSessionId || childSession?.id || agent.id)
    : (parentSessionId ?? undefined)
  const effectiveParentSessionId = childSession?.subagentMeta?.parentSessionId || parentSessionId || null
  const cleanTitle = sanitizeSubagentText(agent.title).trim()
  const cleanDescription = sanitizeSubagentText(agent.description).trim()
  const cleanMessage = sanitizeSubagentText(agent.message).trim()
  const parentQuestionText =
    sanitizeSubagentText(agent.pendingParentQuestion?.question).trim() || cleanMessage

  const { pendingApprovals, pendingQuestions } = useMemo(
    () => getSubagentPendingPrompts(agent, childSession),
    [agent, childSession]
  )
  const pendingApprovalItems = useMemo(
    () => (pendingApprovals.length > 0 ? groupReply({ blocks: pendingApprovals }, false).items : []),
    [pendingApprovals]
  )
  const preview = useMemo(
    () => getSubagentLivePreview(agent, childSession, zh),
    [agent, childSession, zh]
  )

  const title =
    cleanTitle ||
    agent.role ||
    childSession?.title ||
    cleanDescription ||
    `${zh ? '子任务 ' : 'Task '}${index + 1}`
  const displayTitle = subagentDisplayTitle(agent, title)
  const roleLabel = agent.role && agent.role !== displayTitle ? agent.role : null
  const modelInfo = resolveSubagentModelInfo(agent, childSession, modelCatalog, parentSession)
  const workspaceInfo = resolveSubagentWorkspaceInfo(agent, childSession)
  const titleHint = [
    title,
    roleLabel,
    modelInfo.hint ?? modelInfo.fullLabel,
    formatSubagentWorkspaceLabel(workspaceInfo, locale)
  ]
    .filter(Boolean)
    .join('\n')

  const handleStop = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!onCancelSubagent || cancelling) return
    setCancelling(true)
    try {
      await onCancelSubagent(agent.id, effectiveParentSessionId ?? undefined)
    } finally {
      setCancelling(false)
    }
  }

  const canInspect = Boolean(onInspectSubagent && (!canInspectSubagent || canInspectSubagent(agent)))

  const handlePrimaryClick = () => {
    if (canInspect && onInspectSubagent) {
      onInspectSubagent(agent.id)
    } else {
      setFallbackExpanded((prev) => !prev)
    }
  }

  const statusLabel = formatSubagentStatus(status, zh)
  const statusColor = needsInput
    ? 'text-amber-700 dark:text-amber-300'
    : isWaitingParent
      ? 'text-sky-700 dark:text-sky-300'
      : isSubagentErrorStatus(status)
        ? 'text-rose-600 dark:text-rose-400'
        : 'text-[var(--ink-muted)]'
  const traceLabel = zh ? '查看轨迹' : 'Inspect trace'
  const canStop = isActive && onCancelSubagent
  const hasInlinePrompt =
    (pendingApprovals.length > 0 && onRespondApproval) ||
    (pendingQuestions.length > 0 && onRespondAskQuestion)
  const showParentQuestion = isWaitingParent && parentQuestionText.trim()

  return (
    <div>
      <div className="relative">
        <button
          type="button"
          onClick={handlePrimaryClick}
          title={canInspect ? traceLabel : undefined}
          aria-expanded={canInspect ? undefined : fallbackExpanded}
          className="@container group/row flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-md text-start transition-colors hover:bg-[var(--bg-hover)]"
        >
          <span title={statusLabel} className="flex h-6 shrink-0 items-center">
            <SubagentStatusIcon status={status} />
          </span>
          <span className={`min-w-0 flex-1 ${canStop ? 'me-6' : ''}`}>
            <span className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-0.5 text-body-sm">
              <span title={titleHint} className="truncate font-medium text-[var(--ink-primary)]">
                {displayTitle}
              </span>
              {activeAfterParent ? (
                <>
                  <span className="sr-only">{statusLabel}</span>
                  <SubagentAfterParentBadge status={status} />
                </>
              ) : (
                <span className={status === 'running' || isSubagentCompletedStatus(status)
                  ? 'sr-only'
                  : `shrink-0 text-caption ${statusColor}`
                }>
                  {statusLabel}
                </span>
              )}
              {roleLabel && (
                <span title={roleLabel} className="hidden max-w-32 truncate text-caption text-[var(--ink-muted)] @sm:inline">
                  {roleLabel}
                </span>
              )}
              <SubagentModelBadge info={modelInfo} className="max-w-52" />
              <SubagentWorkspaceBadge
                info={workspaceInfo}
                className={workspaceInfo.mode === 'worktree' ? 'max-w-44' : 'shrink-0'}
              />
            </span>
            {preview && preview !== title && !hasInlinePrompt && !showParentQuestion && (
              <span title={preview} className="block truncate pb-0.5 text-caption text-[var(--ink-muted)]">
                {preview}
              </span>
            )}
          </span>
          {canInspect && <span className="sr-only">{traceLabel}</span>}
          <ChevronRight
            aria-hidden
            strokeWidth={1.5}
            className={`me-1 mt-1 size-4 shrink-0 text-[var(--ink-muted)] transition-[color,transform] group-hover/row:text-[var(--ink-primary)] ${
              !canInspect && fallbackExpanded ? 'rotate-90' : 'rtl:rotate-180'
            }`}
          />
        </button>
        {canStop && (
          <button
            type="button"
            disabled={cancelling}
            onClick={handleStop}
            title={zh ? '停止子 Agent' : 'Stop subagent'}
            aria-label={zh ? '停止子 Agent' : 'Stop subagent'}
            className="studio-action studio-action-icon absolute end-6 top-0 size-6 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
          >
            {cancelling ? (
              <Loader2 strokeWidth={1.6} className="size-3.5 animate-spin" />
            ) : (
              <CircleStop strokeWidth={1.6} className="size-4" />
            )}
          </button>
        )}
      </div>

      {hasInlinePrompt && (
        <div className="ms-5 space-y-2">
          {pendingApprovals.length > 0 && onRespondApproval && (
            <AssistantReplyBlocks
              items={pendingApprovalItems}
              showProgress={false}
              onRespondApproval={(approvalId, decision) =>
                onRespondApproval(approvalId, decision, targetSessionId)
              }
            />
          )}
          {pendingQuestions.length > 0 && onRespondAskQuestion && (
            <QuestionPanel
              questions={pendingQuestions}
              onRespond={(questionId, input) =>
                onRespondAskQuestion(questionId, input, targetSessionId)
              }
            />
          )}
        </div>
      )}

      {/* Inline waiting_parent question callout with clickable options & direct human reply */}
      {showParentQuestion && (
        <div className="ms-5">
          <WaitingParentCallout
            compact
            question={parentQuestionText}
            questionId={agent.pendingParentQuestion?.questionId}
            options={agent.pendingParentQuestion?.options}
            parentSessionId={effectiveParentSessionId}
            onReply={onReplySubagentQuestion}
          />
        </div>
      )}

      {!canInspect && fallbackExpanded && (
        <div className="mt-2 ml-5 max-h-72 space-y-2 overflow-auto rounded-lg bg-[var(--bg-subtle)]/60 p-2.5 text-caption text-[var(--ink-secondary)]">
          <div className="font-mono text-micro text-[var(--ink-muted)]">
            {[modelInfo.hint ?? modelInfo.fullLabel, agent.id].filter(Boolean).join(' · ')}
          </div>
          {cleanDescription && <p className="whitespace-pre-wrap break-words">{cleanDescription}</p>}
          {agent.blocks?.length ? (
            <AssistantReplyBlocks
              items={groupReply({ blocks: agent.blocks }, isSubagentRunningStatus(status)).items}
              showProgress={isSubagentRunningStatus(status)}
              onRespondApproval={(approvalId, decision) =>
                onRespondApproval ? onRespondApproval(approvalId, decision, targetSessionId) : Promise.resolve()
              }
            />
          ) : (
            cleanMessage && (
              <p className="whitespace-pre-wrap break-words text-[var(--ink-primary)]">{cleanMessage}</p>
            )
          )}
        </div>
      )}
    </div>
  )
}

export function SubagentList({
  agents,
  live,
  parentSessionId,
  parentSession,
  subagentSessionsById,
  modelCatalog,
  onInspectSubagent,
  canInspectSubagent,
  onCancelSubagent,
  onRespondApproval,
  onRespondAskQuestion,
  onReplySubagentQuestion
}: SubagentListProps): React.JSX.Element {
  const { locale, t: tr } = useI18n()
  const zh = locale.startsWith('zh')
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null)

  const { runningCount, pendingCount, waitingParentCount, settledCount, completedCount, errorCount } =
    useMemo(() => {
      let running = 0
      let pending = 0
      let waitingParent = 0
      let settled = 0
      let completed = 0
      let errored = 0
      for (const agent of agents) {
        const childSession =
          (agent.childSessionId ? subagentSessionsById?.[agent.childSessionId] : undefined) ??
          subagentSessionsById?.[agent.id]
        const status = resolveEffectiveSubagentStatus(agent, childSession)
        const prompts = getSubagentPendingPrompts(agent, childSession)
        const promptCount =
          prompts.pendingApprovals.length +
          prompts.pendingQuestions.length ||
          (agent.pendingApprovalCount ?? 0) + (agent.pendingQuestionCount ?? 0)
        pending += promptCount
        if (isSubagentRunningStatus(status)) running += 1
        if (status === 'waiting_parent' || Boolean(agent.pendingParentQuestion)) waitingParent += 1
        const isActiveCard =
          isSubagentActiveStatus(status) || promptCount > 0 || Boolean(agent.pendingParentQuestion)
        if (!isActiveCard) {
          settled += 1
          if (isSubagentCompletedStatus(status)) completed += 1
          else if (isSubagentErrorStatus(status)) errored += 1
        }
      }
      return {
        runningCount: running,
        pendingCount: pending,
        waitingParentCount: waitingParent,
        settledCount: settled,
        completedCount: completed,
        errorCount: errored
      }
    }, [agents, subagentSessionsById])

  const hasActive = runningCount > 0 || pendingCount > 0 || waitingParentCount > 0
  const canCollapse = !hasActive && settledCount >= 4

  useEffect(() => {
    if (hasActive) {
      setUserCollapsed(null)
    }
  }, [hasActive])

  const collapsed = canCollapse ? (userCollapsed ?? !live) : false

  return (
    <div className="min-w-0 text-caption text-[var(--ink-muted)]">
      <div
        className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1 tabular-nums"
        title={!live && !hasActive ? (zh ? '本轮最后上报的状态' : 'Last reported this turn') : undefined}
      >
        <span className="inline-flex items-center gap-1.5 text-body-sm text-[var(--ink-secondary)]">
          <Bot strokeWidth={1.5} className="size-4" />
          {zh ? `${agents.length} 个子 Agent` : `${agents.length} ${agents.length === 1 ? 'subagent' : 'subagents'}`}
        </span>
        {runningCount > 0 && <span>· {zh ? `${runningCount} 个执行中` : `${runningCount} running`}</span>}
        {pendingCount > 0 && (
          <span className="text-amber-700 dark:text-amber-300">
            · {zh ? `${pendingCount} 项待确认` : `${pendingCount} awaiting input`}
          </span>
        )}
        {waitingParentCount > 0 && (
          <span className="text-sky-700 dark:text-sky-300">
            · {zh ? `${waitingParentCount} 个待回复` : `${waitingParentCount} awaiting reply`}
          </span>
        )}
        {!live && hasActive && (
          <span
            className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-micro font-medium leading-none ${
              runningCount > 0 || pendingCount > 0
                ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                : 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300'
            }`}
          >
            <Clock strokeWidth={1.7} className="size-2.5 shrink-0" />
            <span>{tr('chat.subagent.afterParent.summaryBanner')}</span>
          </span>
        )}
        {collapsed && completedCount > 0 && (
          <span>· {zh ? `${completedCount} 个已完成` : `${completedCount} completed`}</span>
        )}
        {collapsed && errorCount > 0 && (
          <span className="text-rose-600 dark:text-rose-400">
            · {zh ? `${errorCount} 个出错` : `${errorCount} errored`}
          </span>
        )}
        {canCollapse && (
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={() => setUserCollapsed(!collapsed)}
            className="studio-action h-6 gap-1 px-1"
          >
            {collapsed ? (zh ? '展开' : 'Expand') : (zh ? '收起' : 'Collapse')}
            <ChevronDown strokeWidth={1.5} className={`size-3.5 ${collapsed ? '' : 'rotate-180'}`} />
          </button>
        )}
      </div>

      {!collapsed && (
        <div className="group-bot-replies mt-0">
          {agents.map((agent, index) => {
            const childSession =
              (agent.childSessionId ? subagentSessionsById?.[agent.childSessionId] : undefined) ??
              subagentSessionsById?.[agent.id]
            return (
              <SubagentCard
                key={agent.id}
                agent={agent}
                index={index}
                parentTurnLive={live}
                parentSessionId={parentSessionId}
                parentSession={parentSession}
                childSession={childSession}
                modelCatalog={modelCatalog}
                onInspectSubagent={onInspectSubagent}
                canInspectSubagent={canInspectSubagent}
                onCancelSubagent={onCancelSubagent}
                onRespondApproval={onRespondApproval}
                onRespondAskQuestion={onRespondAskQuestion}
                onReplySubagentQuestion={onReplySubagentQuestion}
              />
            )
          })}
        </div>
      )}
    </div>
  )
}
