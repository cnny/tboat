import React, { useRef, useState } from 'react'
import inputIcon from '@tboat/design-system/assets/icons/session/input.svg'
import replyIcon from '@tboat/design-system/assets/icons/session/reply.svg'
import runningIcon from '@tboat/design-system/assets/icons/session/running.svg'
import errorIcon from '@tboat/design-system/assets/icons/session/error.svg'
import interruptedIcon from '@tboat/design-system/assets/icons/session/interrupted.svg'
import {
  AlertTriangle,
  ArrowRight,
  Ban,
  Bell,
  Check,
  ChevronDown,
  CircleCheck,
  CirclePause,
  Clock,
  CornerUpLeft,
  Loader2,
  Play,
  RotateCcw,
  Send,
  SkipForward,
  Sparkles,
  XCircle
} from 'lucide-react'
import {
  deriveStageActions,
  getCompletionTargetCandidates,
  getPendingActionableForStage,
  getReworkTargetCandidates,
  getSelfContinuation,
  getUnfinishedDependencies,
  orderStages,
  type DerivedRequirementStatus,
  type MyRequirementPerspective,
  type MyRequirementTaskStatus,
  type Requirement,
  type RequirementNotification,
  type RequirementNotificationKind,
  type RequirementPriority,
  type RequirementStage,
  type RequirementStageStatus,
  type StageDispatchKind,
  type StageDispatchStatus,
  type StageHandoff
} from '@tboat/protocol'
import type { LocalSessionSummary, RequirementStageTransitionCommand } from '../../shared/types'
import { useI18n, type DesktopTranslationKey } from '../i18n'
import { formatStepNo } from '../lib/requirement-pipeline'
import { getPriorityMeta } from '../lib/utils'
import { PortalPopover } from './Motion'

export type ReqSemanticTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface ReqToneStyle {
  surface: string
  dot: string
  icon: string
  text: string
  rail: string
}

export const REQ_TONE_STYLES: Record<ReqSemanticTone, ReqToneStyle> = {
  neutral: {
    surface: 'border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 text-[var(--ink-secondary)]',
    dot: 'bg-[var(--ink-muted)]/60',
    icon: 'text-[var(--ink-muted)]',
    text: 'text-[var(--ink-secondary)]',
    rail: 'border-l-[3px] border-l-[var(--border-strong)]'
  },
  accent: {
    surface: 'border-[var(--border-active)] bg-[var(--accent-soft)]/70 text-[var(--accent-ink)]',
    dot: 'bg-[var(--accent)]',
    icon: 'text-[var(--accent-ink)]',
    text: 'font-medium text-[var(--accent-ink)]',
    rail: 'border-l-[3px] border-l-[var(--accent)]'
  },
  success: {
    surface: 'border-emerald-500/25 bg-emerald-500/[0.06] text-emerald-700 dark:text-emerald-300',
    dot: 'bg-emerald-500',
    icon: 'text-emerald-600 dark:text-emerald-400',
    text: 'text-emerald-700 dark:text-emerald-300',
    rail: 'border-l-[3px] border-l-emerald-500'
  },
  warning: {
    surface: 'border-amber-500/25 bg-amber-500/[0.06] text-amber-800 dark:text-amber-300',
    dot: 'bg-amber-500',
    icon: 'text-amber-600 dark:text-amber-400',
    text: 'font-medium text-amber-800 dark:text-amber-300',
    rail: 'border-l-[3px] border-l-amber-500'
  },
  danger: {
    surface: 'border-rose-500/25 bg-rose-500/[0.06] text-rose-700 dark:text-rose-300',
    dot: 'bg-rose-500',
    icon: 'text-rose-600 dark:text-rose-400',
    text: 'font-medium text-rose-700 dark:text-rose-300',
    rail: 'border-l-[3px] border-l-rose-500'
  }
}

export const REQUIREMENT_PRIORITY: Record<RequirementPriority, { code: string; text: string }> = {
  urgent: { code: 'P0', text: REQ_TONE_STYLES.danger.text },
  high: { code: 'P1', text: REQ_TONE_STYLES.warning.text },
  medium: { code: 'P2', text: 'text-[var(--ink-secondary)]' },
  low: { code: 'P3', text: 'text-[var(--ink-muted)]' }
}

export function RequirementPriorityLabel({ priority, className = '' }: {
  priority: RequirementPriority
  className?: string
}) {
  const { code, text } = REQUIREMENT_PRIORITY[priority]
  return (
    <span
      title={getPriorityMeta(priority).label}
      className={`shrink-0 font-mono text-micro font-semibold tabular-nums ${text} ${className}`}
    >
      {code}
    </span>
  )
}

export function getStageStatusTone(status: RequirementStageStatus): ReqSemanticTone {
  switch (status) {
    case 'blocked':
      return 'danger'
    case 'active':
      return 'accent'
    case 'done':
      return 'success'
    case 'skipped':
    case 'pending':
    default:
      return 'neutral'
  }
}

export type MyRequirementStatusKind =
  | 'change'
  | 'blocked'
  | 'in_progress'
  | 'done'
  | 'todo_ready'
  | 'todo'
  | 'skipped'

export interface MyRequirementStatusMeta {
  kind: MyRequirementStatusKind
  label: string
  badgeClass: string
  dotClass: string
  textClass: string
  tooltip?: string
}

type TranslateFn = (key: DesktopTranslationKey, params?: Record<string, string | number>) => string

export function getMyRequirementStatusMeta(
  input: {
    status: RequirementStageStatus | MyRequirementTaskStatus
    hasPendingChange?: boolean
    pendingKind?: RequirementNotificationKind | null
    hasUpstreamHandoff?: boolean
  },
  t: TranslateFn
): MyRequirementStatusMeta {
  if (input.hasPendingChange) {
    const isRework = input.pendingKind === 'stage_rework'
    const isTask = input.pendingKind === 'task_dispatched'
    const tone = REQ_TONE_STYLES[isRework ? 'danger' : 'warning']
    return {
      kind: 'change',
      label: isRework
        ? t('req.incoming.kindRework')
        : isTask
          ? t('req.myStatus.taskAlert')
          : t('req.myStatus.changeAlert'),
      badgeClass: tone.text,
      dotClass: tone.dot,
      textClass: tone.text
    }
  }

  if (input.status === 'blocked') {
    const tone = REQ_TONE_STYLES.danger
    return {
      kind: 'blocked',
      label: t('req.stageStatus.blocked'),
      badgeClass: tone.text,
      dotClass: tone.dot,
      textClass: tone.text
    }
  }

  if (input.status === 'active' || input.status === 'in_progress') {
    const tone = REQ_TONE_STYLES.accent
    return {
      kind: 'in_progress',
      label: t('req.myStatus.inProgress'),
      badgeClass: tone.text,
      dotClass: tone.dot,
      textClass: 'text-[var(--ink-secondary)]'
    }
  }

  if (input.status === 'done') {
    const tone = REQ_TONE_STYLES.success
    return {
      kind: 'done',
      label: t('req.myStatus.done'),
      badgeClass: tone.text,
      dotClass: tone.dot,
      textClass: 'text-[var(--ink-secondary)]'
    }
  }

  if (input.status === 'skipped') {
    return {
      kind: 'skipped',
      label: t('req.stageStatus.skipped'),
      badgeClass: 'text-[var(--ink-muted)]',
      dotClass: 'bg-[var(--ink-muted)]/45',
      textClass: 'text-[var(--ink-muted)]'
    }
  }

  if (input.hasUpstreamHandoff) {
    const tone = REQ_TONE_STYLES.warning
    return {
      kind: 'todo_ready',
      label: t('req.myStatus.todoReady'),
      badgeClass: tone.text,
      dotClass: tone.dot,
      textClass: tone.text,
      tooltip: t('req.myStatus.todoReady')
    }
  }

  const neutral = REQ_TONE_STYLES.neutral
  return {
    kind: 'todo',
    label: t('req.myStatus.todo'),
    badgeClass: neutral.text,
    dotClass: neutral.dot,
    textClass: neutral.text
  }
}

export function getMyPerspectiveStatusMeta(
  perspective: Pick<
    MyRequirementPerspective,
    'myStatus' | 'hasPendingChange' | 'hasUpstreamHandoff'
  > & {
    pendingChangeNotifications?: ReadonlyArray<Pick<RequirementNotification, 'kind'>>
  },
  t: TranslateFn
): MyRequirementStatusMeta {
  return getMyRequirementStatusMeta(
    {
      status: perspective.myStatus,
      hasPendingChange: perspective.hasPendingChange,
      pendingKind: perspective.pendingChangeNotifications?.[0]?.kind ?? null,
      hasUpstreamHandoff: perspective.hasUpstreamHandoff
    },
    t
  )
}

export interface StageGlyphProps {
  status: RequirementStageStatus
  hasPendingChange?: boolean
  size?: 'sm' | 'md'
}

export function StageGlyph({
  status,
  hasPendingChange = false,
  size = 'sm'
}: StageGlyphProps): React.JSX.Element {
  const dotSize = size === 'md' ? 'size-2' : 'size-1.5'
  const checkSize = size === 'md' ? 'size-3.5' : 'size-3'

  if (hasPendingChange) {
    return <span className={`${dotSize} shrink-0 rounded-full ${REQ_TONE_STYLES.warning.dot}`} />
  }
  if (status === 'done') {
    return (
      <Check
        strokeWidth={2.25}
        className={`${checkSize} shrink-0 ${REQ_TONE_STYLES.success.icon}`}
      />
    )
  }
  if (status === 'blocked') {
    return (
      <AlertTriangle
        strokeWidth={2}
        className={`${checkSize} shrink-0 ${REQ_TONE_STYLES.danger.icon}`}
      />
    )
  }
  if (status === 'active') {
    return <span className={`${dotSize} shrink-0 rounded-full ${REQ_TONE_STYLES.accent.dot}`} />
  }
  if (status === 'skipped') {
    return <span className="h-0.5 w-2 shrink-0 rounded-full bg-[var(--ink-muted)]/45" />
  }
  return (
    <span
      className={`${dotSize} shrink-0 rounded-full border border-[var(--ink-muted)]/65`}
    />
  )
}

export interface MyStatusPillProps {
  status: RequirementStageStatus | MyRequirementTaskStatus
  hasPendingChange?: boolean
  pendingKind?: RequirementNotificationKind | null
  hasUpstreamHandoff?: boolean
  stageName?: string
  formatLabel?: (label: string) => string
  variant?: 'badge' | 'inline'
  showGlyph?: boolean
  className?: string
  maxTextClassName?: string
}

export function MyStatusPill({
  status,
  hasPendingChange = false,
  pendingKind = null,
  hasUpstreamHandoff = false,
  stageName,
  formatLabel,
  variant = 'badge',
  showGlyph = true,
  className = '',
  maxTextClassName
}: MyStatusPillProps): React.JSX.Element {
  const { t } = useI18n()
  const meta = getMyRequirementStatusMeta(
    { status, hasPendingChange, pendingKind, hasUpstreamHandoff },
    t
  )
  const rawText = stageName ? `${stageName} · ${meta.label}` : meta.label
  const displayText = formatLabel ? formatLabel(rawText) : rawText
  const effectiveStageStatus: RequirementStageStatus =
    status === 'in_progress' ? 'active' : status === 'todo' ? 'pending' : status

  if (variant === 'inline') {
    return (
      <span
        title={meta.tooltip || displayText}
        className={`inline-flex shrink-0 items-center gap-1.5 text-micro ${meta.textClass} ${className}`}
      >
        {showGlyph && <StageGlyph status={effectiveStageStatus} hasPendingChange={hasPendingChange} />}
        <span className={maxTextClassName ? `${maxTextClassName} truncate` : 'truncate'}>
          {displayText}
        </span>
      </span>
    )
  }

  return (
    <span
      title={meta.tooltip || displayText}
      className={`studio-meta shrink-0 font-medium ${meta.badgeClass} ${className}`}
    >
      {showGlyph && <span className={`size-1.5 shrink-0 rounded-full ${meta.dotClass}`} />}
      <span className={maxTextClassName ? `${maxTextClassName} truncate` : 'truncate'}>
        {displayText}
      </span>
    </span>
  )
}

// ============================================================
// Dispatch Kind & Closed-Loop Status Badges
// ============================================================

export function DispatchKindBadge({
  kind
}: {
  kind: StageDispatchKind | 'stage_complete'
}): React.JSX.Element | null {
  const { t } = useI18n()
  if (kind === 'rework') {
    return (
      <span
        className={`studio-meta shrink-0 font-medium ${REQ_TONE_STYLES.danger.text}`}
      >
        {t('req.incoming.kindRework')}
      </span>
    )
  }
  if (kind === 'task_dispatch') {
    return (
      <span
        className={`studio-meta shrink-0 font-medium ${REQ_TONE_STYLES.warning.text}`}
      >
        {t('req.incoming.kindTask')}
      </span>
    )
  }
  if (kind === 'contract_change') {
    return (
      <span
        className={`studio-meta shrink-0 font-medium ${REQ_TONE_STYLES.accent.text}`}
      >
        {t('req.incoming.kindChange')}
      </span>
    )
  }
  return null
}

type SessionState = Pick<LocalSessionSummary, 'status' | 'backgroundTaskCount' | 'interrupted' | 'hasPendingPrompt'>
const activityPriority = ['input', 'reply', 'running', 'error', 'interrupted', 'background'] as const
const activityIcons = {
  input: inputIcon, reply: replyIcon, running: runningIcon, error: errorIcon, interrupted: interruptedIcon
}
export type SessionActivity = typeof activityPriority[number] | null

export function sessionActivity(tab: SessionState, unread = 0): SessionActivity {
  if (tab.status === 'waiting_approval' || tab.hasPendingPrompt) return 'input'
  if (unread > 0) return 'reply'
  if (tab.status === 'running' && tab.backgroundTaskCount) return 'background'
  if (tab.status === 'running' || tab.status === 'error') return tab.status
  return tab.interrupted ? 'interrupted' : null
}

export function topActivity(activities: SessionActivity[]): SessionActivity {
  return activityPriority.find(activity => activities.includes(activity)) ?? null
}

export function RequirementSessionStatus({ tab, showIdle = false }: {
  tab: SessionState
  showIdle?: boolean
}) {
  return <SessionActivityBadge activity={sessionActivity(tab)} showIdle={showIdle} />
}

export function SessionActivityBadge({ activity, showIdle = false, variant = 'badge' }: {
  activity: SessionActivity
  showIdle?: boolean
  variant?: 'badge' | 'icon' | 'label'
}) {
  const { t, locale } = useI18n()
  const zh = locale.startsWith('zh')
  const style = 'inline-flex shrink-0 items-center gap-1 text-micro font-medium'
  const status = (icon: React.ReactNode, label: string, color: string, title = label) => variant === 'icon' && activity ? (
    activity === 'background'
      ? <span className="shrink-0 text-[var(--ink-muted)]" title={title} aria-label={title}>{icon}</span>
      : <img src={activityIcons[activity]} alt={title} title={title} draggable={false} className="size-3.5 shrink-0" />
  ) : variant === 'label' ? (
    <span className="shrink-0" aria-label={title}>{label}</span>
  ) : (
    <span className={style + ' ' + color} title={title} aria-label={title}>
      {icon}<span>{label}</span>
    </span>
  )
  if (activity === 'input') {
    return status(<CirclePause className="size-3.5" />,
      zh ? '待处理' : 'Needs input', 'text-amber-700 dark:text-amber-300', zh ? '待用户处理' : 'Needs input')
  }
  if (activity === 'reply') {
    return status(<CircleCheck className="size-3.5 fill-blue-600 text-white dark:fill-blue-400 dark:text-slate-950" />,
      zh ? '待查看' : 'New reply', 'text-blue-700 dark:text-blue-300', zh ? 'AI 回复待查看' : 'Unread AI reply')
  }
  if (activity === 'running') {
    return status(<Loader2 className="size-3.5 motion-safe:animate-spin" />,
      zh ? '进行中' : t('statusBar.running'), 'text-emerald-700 dark:text-emerald-300')
  }
  if (activity === 'background') {
    return status(<Clock className="size-3.5" />, zh ? '后台' : 'Background',
      'text-[var(--ink-muted)]', zh ? '后台任务运行中' : 'Background task running')
  }
  if (activity === 'error' || activity === 'interrupted') {
    return status(<AlertTriangle className="size-3" />,
      activity === 'error' ? (zh ? '出错' : 'Error') : (zh ? '已中断' : 'Interrupted'),
      'text-rose-700 dark:text-rose-300')
  }
  return showIdle ? <span className="shrink-0 text-micro text-[var(--ink-muted)]">{t('statusBar.ready')}</span> : null
}

export function RequirementUnread({ count = 0, mention = false }: { count?: number; mention?: boolean }) {
  const { t } = useI18n()
  return <>
    {mention && <span className="shrink-0 text-caption font-semibold text-amber-700 dark:text-amber-300"
      title={t('sidebar.mentionAlertTooltip')} aria-label={t('sidebar.mentionAlertTooltip')}>@</span>}
    {count > 0 && <span title={t('notif.unreadDot') + ' · ' + count} aria-label={t('notif.unreadDot') + ' · ' + count}
      className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-rose-600 px-1 text-micro font-semibold text-white tabular-nums">
      {count > 99 ? '99+' : count}
    </span>}
  </>
}

export function RequirementBoardStatusBadge({
  status,
  className = ''
}: {
  status: DerivedRequirementStatus
  className?: string
}): React.JSX.Element | null {
  const { t } = useI18n()
  if (status === 'blocked') {
    return (
      <span
        className={`inline-flex shrink-0 items-center gap-1 text-micro ${REQ_TONE_STYLES.danger.text} ${className}`}
      >
        <AlertTriangle strokeWidth={1.8} className="size-3 shrink-0" />
        <span>{t('req.boardStatus.blocked')}</span>
      </span>
    )
  }
  if (status === 'canceled') {
    return (
      <span
        className={`inline-flex shrink-0 items-center gap-1 text-micro font-medium text-[var(--ink-muted)] ${className}`}
      >
        <XCircle strokeWidth={1.7} className="size-3 shrink-0" />
        <span>{t('req.boardStatus.canceled')}</span>
      </span>
    )
  }
  return null
}

// ============================================================
// Board and inspector reuse the same commands and block reason dialog as the workbench.
// ============================================================

export interface StageActionMenuProps {
  requirement: Requirement
  stage: RequirementStage
  currentUserId: string | null
  busyStageId?: string | null
  disabled?: boolean
  onTransitionStage: (
    stageId: string,
    command: RequirementStageTransitionCommand,
    reason?: string
  ) => Promise<void>
  onCompleteStage: (stageId: string) => void
}

export function StageActionMenu({
  requirement,
  stage,
  currentUserId,
  busyStageId,
  disabled,
  onTransitionStage,
  onCompleteStage
}: StageActionMenuProps): React.JSX.Element {
  return (
    <StageActionBar
      compact
      disabled={disabled}
      stage={stage}
      allStages={requirement.stages}
      allHandoffs={requirement.latestHandoffs}
      currentUserId={currentUserId}
      requirementCanceled={Boolean(requirement.canceledAt)}
      busyStageId={busyStageId}
      onStart={(id) => onTransitionStage(id, 'start')}
      onReopen={(id) => onTransitionStage(id, 'reopen')}
      onSkip={(id) => onTransitionStage(id, 'skip')}
      onRestore={(id) => onTransitionStage(id, 'restore')}
      onBlock={(id, reason) => onTransitionStage(id, 'block', reason)}
      onUnblock={(id) => onTransitionStage(id, 'unblock')}
      onComplete={onCompleteStage}
    />
  )
}

export function DispatchStatusBadge({
  status,
  reviewDecision
}: {
  status: StageDispatchStatus | null | undefined
  reviewDecision?: StageHandoff['reviewDecision']
}): React.JSX.Element | null {
  const { t, locale } = useI18n()
  if (!status) return null
  if (reviewDecision) {
    const zh = locale === 'zh-CN' || locale === 'zh-TW'
    return (
      <span className={`studio-meta shrink-0 font-medium ${reviewDecision === 'return'
        ? REQ_TONE_STYLES.warning.text : REQ_TONE_STYLES.success.text}`}>
        {reviewDecision === 'return' ? (zh ? '已退回' : 'Returned') : (zh ? '复验通过' : 'Accepted')}
      </span>
    )
  }
  switch (status) {
    case 'pending':
      return (
        <span
          className={`studio-meta shrink-0 font-medium ${REQ_TONE_STYLES.warning.text}`}
        >
          <span className={`size-1.5 rounded-full ${REQ_TONE_STYLES.warning.dot}`} />
          {t('req.dispatch.statusPending')}
        </span>
      )
    case 'in_progress':
      return (
        <span
          className={`studio-meta shrink-0 font-medium ${REQ_TONE_STYLES.accent.text}`}
        >
          <span className={`size-1.5 rounded-full ${REQ_TONE_STYLES.accent.dot}`} />
          {t('req.dispatch.statusInProgress')}
        </span>
      )
    case 'awaiting_review':
      return (
        <span className={`studio-meta shrink-0 font-medium ${REQ_TONE_STYLES.warning.text}`}>
          {locale === 'zh-CN' ? '待复验' : 'Awaiting review'}
        </span>
      )
    case 'resolved':
      return (
        <span
          className={`studio-meta shrink-0 font-medium ${REQ_TONE_STYLES.success.text}`}
        >
          <Check strokeWidth={2.25} className="size-2.5" />
          {t('req.dispatch.statusResolved')}
        </span>
      )
    case 'ignored':
      return (
        <span className="studio-meta shrink-0 font-medium">
          {t('req.dispatch.statusIgnored')}
        </span>
      )
  }
}

// ============================================================
// Multi-Stage Switcher for users assigned to >=2 stages on one requirement
// ============================================================

export interface MyStageSwitcherProps {
  requirementId: string
  allStages: ReadonlyArray<RequirementStage>
  myStages: ReadonlyArray<RequirementStage>
  focusedStage: RequirementStage
  currentUserId: string | null
  notifications: ReadonlyArray<RequirementNotification>
  hasUpstreamHandoff?: boolean
  onSelectStage: (stageId: string) => void
}

export function MyStageSwitcher({
  requirementId,
  allStages,
  myStages,
  focusedStage,
  currentUserId,
  notifications,
  hasUpstreamHandoff = false,
  onSelectStage
}: MyStageSwitcherProps): React.JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const orderedAll = orderStages(allStages)
  const orderedMine = orderStages(myStages)
  const stepIndexById = new Map(orderedAll.map((s, idx) => [s.id, idx]))

  const focusedPending = getPendingActionableForStage(
    notifications,
    requirementId,
    focusedStage.id,
    currentUserId
  )
  const focusedHasPending = focusedPending.length > 0

  if (orderedMine.length <= 1) {
    return (
      <MyStatusPill
        status={focusedStage.status}
        hasPendingChange={focusedHasPending}
        pendingKind={focusedPending[0]?.kind ?? null}
        hasUpstreamHandoff={hasUpstreamHandoff}
        stageName={focusedStage.name}
        variant="inline"
        className="hidden sm:inline-flex"
        maxTextClassName="max-w-[180px]"
      />
    )
  }

  const focusedIdx = Math.max(
    0,
    orderedMine.findIndex((s) => s.id === focusedStage.id)
  )
  const otherPendingCount = orderedMine
    .filter((s) => s.id !== focusedStage.id)
    .reduce(
      (sum, s) =>
        sum +
        getPendingActionableForStage(notifications, requirementId, s.id, currentUserId).length,
      0
    )

  return (
    <div className="stage-switcher relative hidden shrink-0 sm:block">
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={t('req.workbench.myStagesMenuTitle')}
        className="studio-action"
      >
        <StageGlyph status={focusedStage.status} hasPendingChange={focusedHasPending} />
        <span className="font-mono text-micro text-[var(--ink-muted)] tabular-nums">
          {formatStepNo((stepIndexById.get(focusedStage.id) ?? 0) + 1)}
        </span>
        <span className="max-w-[100px] truncate font-medium">{focusedStage.name}</span>
        <span className="text-micro text-[var(--ink-muted)] tabular-nums">
          {t('req.workbench.myStagesCount', {
            index: focusedIdx + 1,
            total: orderedMine.length
          })}
        </span>
        {otherPendingCount > 0 && (
          <span
            className={`inline-flex items-center gap-0.5 text-micro tabular-nums ${REQ_TONE_STYLES.warning.text}`}
            title={t('req.change.pendingCount', { count: otherPendingCount })}
          >
            <Bell className="size-3" />
            {otherPendingCount}
          </span>
        )}
        <ChevronDown
          strokeWidth={1.5}
          className={`size-3 shrink-0 opacity-60 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      <PortalPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        side="bottom"
        align="left"
        sideOffset={6}
        className="w-72 rounded-xl p-1.5"
      >
        <div className="px-2 py-1 text-micro font-medium text-[var(--ink-muted)]">
          {t('req.workbench.myStagesMenuTitle')}
        </div>
        <div className="mt-0.5 space-y-0.5">
          {orderedMine.map((st) => {
            const isSelected = st.id === focusedStage.id
            const pending = getPendingActionableForStage(
              notifications,
              requirementId,
              st.id,
              currentUserId
            )
            return (
              <button
                key={st.id}
                type="button"
                onClick={() => {
                  setOpen(false)
                  onSelectStage(st.id)
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                  isSelected
                    ? 'bg-[var(--bg-active)] text-[var(--ink-primary)]'
                    : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <StageGlyph status={st.status} hasPendingChange={pending.length > 0} size="md" />
                  <span className="font-mono text-micro text-[var(--ink-muted)] tabular-nums">
                    {formatStepNo((stepIndexById.get(st.id) ?? 0) + 1)}
                  </span>
                  <span className="truncate text-caption font-medium">{st.name}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {pending.length > 0 ? (
                    <span
                      className={`studio-meta font-medium tabular-nums ${REQ_TONE_STYLES.warning.text}`}
                    >
                      {t('req.change.pendingCount', { count: pending.length })}
                    </span>
                  ) : (
                    <MyStatusPill status={st.status} variant="badge" showGlyph={false} />
                  )}
                  {isSelected && <Check strokeWidth={1.75} className="size-3 text-[var(--accent-ink)]" />}
                </div>
              </button>
            )
          })}
        </div>
      </PortalPopover>
    </div>
  )
}

// ============================================================
// Streamlined 2-Button Workbench Action Bar (Primary + Collaborate ▾)
// ============================================================

export interface StageActionBarProps {
  compact?: boolean
  disabled?: boolean
  stage: Pick<RequirementStage, 'id' | 'name' | 'status' | 'assigneeUserId' | 'blockedReason'> & {
    assigneeUserIds?: ReadonlyArray<string>
  }
  allStages: ReadonlyArray<RequirementStage>
  allHandoffs?: ReadonlyArray<StageHandoff>
  hasUpstreamHandoff?: boolean
  currentUserId: string | null
  busyStageId?: string | null
  requirementCanceled?: boolean
  onStart?: (stageId: string) => Promise<void> | void
  onComplete?: (stageId: string) => void
  onContinue?: (stageId: string) => void
  onDispatch?: (kind: StageDispatchKind, stageId: string) => void
  onBlock?: (stageId: string, reason?: string) => Promise<void> | void
  onUnblock?: (stageId: string) => Promise<void> | void
  onReopen?: (stageId: string) => Promise<void> | void
  onSkip?: (stageId: string) => Promise<void> | void
  onRestore?: (stageId: string) => Promise<void> | void
  onCancelRequirement?: (reason?: string) => Promise<void> | void
  onReopenRequirement?: () => Promise<void> | void
}

export function StageActionBar({
  compact = false,
  disabled = false,
  stage,
  allStages,
  allHandoffs = [],
  hasUpstreamHandoff = false,
  currentUserId,
  busyStageId = null,
  requirementCanceled = false,
  onStart,
  onComplete,
  onContinue,
  onDispatch,
  onBlock,
  onUnblock,
  onReopen,
  onSkip,
  onRestore,
  onCancelRequirement,
  onReopenRequirement
}: StageActionBarProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [menuOpen, setMenuOpen] = useState(false)
  const [inlineReasonMode, setInlineReasonMode] = useState<'block' | 'cancel' | null>(null)
  const [reasonDraft, setReasonDraft] = useState('')
  const [submittingReason, setSubmittingReason] = useState(false)
  const menuBtnRef = useRef<HTMLButtonElement | null>(null)

  const actions = deriveStageActions(stage, currentUserId, allStages)
  const waitingFor = getUnfinishedDependencies(allStages, stage.id)
  const waitingLabel = waitingFor.length
    ? t('req.workbench.waitingFor', { name: waitingFor.map((s) => s.name).join(', ') })
    : ''
  const { candidates: completionCandidates, replyBackStageId } = getCompletionTargetCandidates(
    allStages,
    stage.id,
    allHandoffs
  )
  const replyBackStage = replyBackStageId
    ? allStages.find((s) => s.id === replyBackStageId) ?? null
    : null
  const hasOtherStages = allStages.some((s) => s.id !== stage.id && s.status !== 'skipped')
  const hasUpstreamStages = getReworkTargetCandidates(allStages, stage.id).length > 0

  const isBusyThis = busyStageId === stage.id
  const anyBusy = disabled || Boolean(busyStageId) || submittingReason

  const continuation = !requirementCanceled && onContinue
    ? getSelfContinuation({ stages: allStages, latestHandoffs: allHandoffs }, stage.id, currentUserId)
    : null
  const completeLabel = replyBackStage
    ? t('req.workbench.replyBackComplete', { stage: replyBackStage.name })
    : completionCandidates.length > 0
      ? t('req.workbench.completeAndHandoff')
      : t('req.workbench.completeFinalStage')

  const closeMenu = () => {
    setMenuOpen(false)
    setInlineReasonMode(null)
    setReasonDraft('')
  }

  const handleConfirmInlineReason = async () => {
    if (submittingReason) return
    const trimmed = reasonDraft.trim() || undefined
    setSubmittingReason(true)
    try {
      if (inlineReasonMode === 'block' && onBlock) {
        await onBlock(stage.id, trimmed)
      } else if (inlineReasonMode === 'cancel' && onCancelRequirement) {
        await onCancelRequirement(trimmed)
      }
      closeMenu()
    } finally {
      setSubmittingReason(false)
    }
  }

  const collabGroup: Array<{
    key: string
    label: string
    icon: React.ReactNode
    onClick: () => void
  }> = []

  if (!requirementCanceled && actions.can.push_change && hasOtherStages && onDispatch) {
    collabGroup.push({
      key: 'contract_change',
      label: t('req.workbench.pushContractChange'),
      icon: <Bell strokeWidth={1.5} className={`size-3.5 ${REQ_TONE_STYLES.warning.icon}`} />,
      onClick: () => {
        closeMenu()
        onDispatch('contract_change', stage.id)
      }
    })
  }
  if (!requirementCanceled && actions.can.dispatch && hasOtherStages && onDispatch) {
    collabGroup.push({
      key: 'task_dispatch',
      label: t('req.workbench.dispatchTasks'),
      icon: <Send strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
      onClick: () => {
        closeMenu()
        onDispatch('task_dispatch', stage.id)
      }
    })
  }
  if (!requirementCanceled && actions.can.rework && hasUpstreamStages && onDispatch) {
    collabGroup.push({
      key: 'rework',
      label: t('req.workbench.sendRework'),
      icon: <CornerUpLeft strokeWidth={1.5} className={`size-3.5 ${REQ_TONE_STYLES.danger.icon}`} />,
      onClick: () => {
        closeMenu()
        onDispatch('rework', stage.id)
      }
    })
  }

  const lifecycleGroup: Array<{
    key: string
    label: string
    icon: React.ReactNode
    danger?: boolean
    onClick: () => void
  }> = []

  if (compact && !requirementCanceled && actions.can.start && onStart) {
    lifecycleGroup.push({
      key: 'start',
      label: t('req.workbench.startMyStage'),
      icon: <Play strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
      onClick: () => {
        closeMenu()
        void onStart(stage.id)
      }
    })
  }
  if (!requirementCanceled && actions.can.block && onBlock) {
    lifecycleGroup.push({
      key: 'block',
      label: t('req.workbench.markBlocked'),
      icon: <AlertTriangle strokeWidth={1.5} className={`size-3.5 ${REQ_TONE_STYLES.danger.icon}`} />,
      onClick: () => {
        setInlineReasonMode('block')
        setReasonDraft('')
      }
    })
  }
  if (!requirementCanceled && actions.can.unblock && onUnblock) {
    lifecycleGroup.push({
      key: 'unblock',
      label: t('req.workbench.unblockStage'),
      icon: <Play strokeWidth={1.5} className={`size-3.5 ${REQ_TONE_STYLES.success.icon}`} />,
      onClick: () => {
        closeMenu()
        void onUnblock(stage.id)
      }
    })
  }
  if (compact && actions.can.complete && stage.status === 'active' && continuation && onContinue) {
    lifecycleGroup.push({
      key: 'continue',
      label: t('req.workbench.completeAndContinue', { stage: continuation.name }),
      icon: <ArrowRight strokeWidth={1.5} className="size-3.5" />,
      onClick: () => {
        closeMenu()
        onContinue(stage.id)
      }
    })
  }
  if (!requirementCanceled && actions.can.complete && (compact || stage.status === 'blocked' || continuation) && onComplete) {
    lifecycleGroup.push({
      key: 'complete',
      label: completeLabel,
      icon: <Check strokeWidth={1.6} className="size-3.5 text-[var(--ink-secondary)]" />,
      onClick: () => {
        closeMenu()
        onComplete(stage.id)
      }
    })
  }
  if (!requirementCanceled && actions.can.reopen && onReopen) {
    lifecycleGroup.push({
      key: 'reopen',
      label: t('req.workbench.reopenMyStage'),
      icon: <RotateCcw strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />,
      onClick: () => {
        closeMenu()
        void onReopen(stage.id)
      }
    })
  }
  if (!requirementCanceled && actions.can.skip && onSkip) {
    lifecycleGroup.push({
      key: 'skip',
      label: t('req.workbench.skipStage'),
      icon: <SkipForward strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />,
      onClick: () => {
        closeMenu()
        void onSkip(stage.id)
      }
    })
  }
  if (!requirementCanceled && actions.can.restore && onRestore) {
    lifecycleGroup.push({
      key: 'restore',
      label: t('req.workbench.restoreStage'),
      icon: <RotateCcw strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />,
      onClick: () => {
        closeMenu()
        void onRestore(stage.id)
      }
    })
  }

  const reqGroup: Array<{
    key: string
    label: string
    icon: React.ReactNode
    danger?: boolean
    onClick: () => void
  }> = []

  if (requirementCanceled && onReopenRequirement) {
    reqGroup.push({
      key: 'reopen_req',
      label: t('req.workbench.reopenRequirement'),
      icon: <RotateCcw strokeWidth={1.5} className={`size-3.5 ${REQ_TONE_STYLES.success.icon}`} />,
      onClick: () => {
        closeMenu()
        void onReopenRequirement()
      }
    })
  } else if (!requirementCanceled && onCancelRequirement) {
    reqGroup.push({
      key: 'cancel_req',
      label: t('req.workbench.cancelRequirement'),
      icon: <Ban strokeWidth={1.5} className={`size-3.5 ${REQ_TONE_STYLES.danger.icon}`} />,
      danger: true,
      onClick: () => {
        setInlineReasonMode('cancel')
        setReasonDraft('')
      }
    })
  }

  const hasCollaborateMenu =
    collabGroup.length > 0 || lifecycleGroup.length > 0 || reqGroup.length > 0
  const showWaiting = waitingLabel && (stage.status === 'pending' || stage.status === 'active' || stage.status === 'blocked')
  const statusLabel = t(`req.stageStatus.${stage.status}`)
  const tone = REQ_TONE_STYLES[getStageStatusTone(stage.status)]

  return (
    <div className="flex items-center gap-1.5">
      {/* Primary CTA Button (1 dynamic button by requirement/stage status) */}
      {compact ? null : requirementCanceled && onReopenRequirement ? (
        <button
          type="button"
          disabled={anyBusy}
          onClick={() => void onReopenRequirement()}
          className="studio-action studio-action-accent"
        >
          <RotateCcw strokeWidth={1.75} className="size-3" />
          <span>{t('req.workbench.reopenRequirement')}</span>
        </button>
      ) : showWaiting ? (
        <span className="max-w-44 truncate text-caption text-[var(--ink-secondary)]" title={waitingLabel}>
          {waitingLabel}
        </span>
      ) : actions.can.unblock && onUnblock ? (
        <button
          type="button"
          disabled={anyBusy}
          onClick={() => void onUnblock(stage.id)}
          className="studio-action studio-action-danger"
        >
          {isBusyThis ? (
            <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
          ) : (
            <Play fill="currentColor" className="size-3" />
          )}
          <span>{t('req.workbench.unblockStage')}</span>
        </button>
      ) : actions.can.start && onStart ? (
        <button
          type="button"
          disabled={anyBusy}
          onClick={() => void onStart(stage.id)}
          className="studio-action studio-action-accent"
        >
          {isBusyThis ? (
            <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
          ) : (
            <Play fill="currentColor" className="size-3" />
          )}
          <span>
            {hasUpstreamHandoff
              ? t('req.workbench.takeoverStart')
              : t('req.workbench.startMyStage')}
          </span>
        </button>
      ) : stage.status === 'active' && actions.can.complete && onComplete ? (
        <button
          type="button"
          disabled={anyBusy}
          onClick={() => continuation && onContinue ? onContinue(stage.id) : onComplete(stage.id)}
          className="studio-action studio-action-accent"
        >
          <span className="max-w-56 truncate">
            {continuation
              ? t('req.workbench.completeAndContinue', { stage: continuation.name })
              : completeLabel}
          </span>
          {completionCandidates.length > 0 ? (
            <ArrowRight strokeWidth={1.75} className="size-3" />
          ) : (
            <Check strokeWidth={2} className="size-3" />
          )}
        </button>
      ) : actions.can.restore && onRestore ? (
        <button
          type="button"
          disabled={anyBusy}
          onClick={() => void onRestore(stage.id)}
          className="studio-action studio-action-accent"
        >
          {isBusyThis ? (
            <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
          ) : (
            <RotateCcw strokeWidth={1.75} className="size-3" />
          )}
          <span>{t('req.workbench.restoreStage')}</span>
        </button>
      ) : stage.status === 'done' ? (
        <span
          className={`inline-flex h-7 items-center gap-1 px-2 text-caption font-medium ${REQ_TONE_STYLES.success.text}`}
        >
          <Check strokeWidth={2} className="size-3" />
          <span>{t('req.workbench.myStageDoneBadge')}</span>
        </span>
      ) : null}

      {/* Secondary Button: Collaborate ▾ Popover Menu */}
      {(hasCollaborateMenu || compact) && (
        <div className="relative shrink-0">
          {compact ? (
            <button
              ref={menuBtnRef}
              type="button"
              disabled={anyBusy || !hasCollaborateMenu}
              title={showWaiting ? waitingLabel : statusLabel}
              aria-label={`${stage.name} · ${statusLabel}`}
              aria-expanded={menuOpen}
              onClick={() => menuOpen ? closeMenu() : setMenuOpen(true)}
              className={`studio-action studio-action-sm h-5 px-1.5 font-medium disabled:opacity-65 ${tone.text}`}
            >
              {isBusyThis ? <Loader2 className="size-3 animate-spin" /> : <StageGlyph status={stage.status} size="sm" />}
              {statusLabel}
              {hasCollaborateMenu && <ChevronDown strokeWidth={1.5} className="size-2.5 opacity-60" />}
            </button>
          ) : (
            <button
              ref={menuBtnRef}
              type="button"
              disabled={anyBusy}
              aria-expanded={menuOpen}
              onClick={() => menuOpen ? closeMenu() : setMenuOpen(true)}
              data-testid="req-collaborate-menu-btn"
              className="studio-action"
            >
              <Sparkles strokeWidth={1.5} className="size-3" />
              <span>{t('req.workbench.collaborateBtn')}</span>
              <ChevronDown
                strokeWidth={1.5}
                className={`size-3 opacity-65 transition-transform duration-150 ${
                  menuOpen ? 'rotate-180' : ''
                }`}
              />
            </button>
          )}

          <PortalPopover
            open={menuOpen && !disabled && hasCollaborateMenu}
            onClose={closeMenu}
            anchorRef={menuBtnRef}
            side="bottom"
            align="right"
            sideOffset={6}
            className={inlineReasonMode ? 'w-64 rounded-xl p-2.5' : 'w-48 rounded-xl p-1'}
          >
            {inlineReasonMode ? (
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-caption font-medium text-[var(--ink-primary)]">
                  {inlineReasonMode === 'block' ? (
                    <AlertTriangle strokeWidth={1.6} className={`size-3.5 ${REQ_TONE_STYLES.danger.icon}`} />
                  ) : (
                    <Ban strokeWidth={1.6} className={`size-3.5 ${REQ_TONE_STYLES.danger.icon}`} />
                  )}
                  <span>
                    {inlineReasonMode === 'block'
                      ? t('req.workbench.blockReasonTitle')
                      : t('req.workbench.cancelReasonTitle')}
                  </span>
                </div>
                <textarea
                  rows={2}
                  autoFocus
                  value={reasonDraft}
                  onChange={(e) => setReasonDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault()
                      void handleConfirmInlineReason()
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      setInlineReasonMode(null)
                    }
                  }}
                  placeholder={
                    inlineReasonMode === 'block'
                      ? t('req.workbench.blockReasonPlaceholder')
                      : t('req.workbench.cancelReasonPlaceholder')
                  }
                  className="w-full resize-none rounded-lg border border-[var(--border-control)] bg-[var(--bg-card)] px-2.5 py-1.5 text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
                />
                <div className="flex items-center justify-end gap-1.5">
                  <button
                    type="button"
                    disabled={submittingReason}
                    onClick={() => setInlineReasonMode(null)}
                    className="h-6 rounded-md px-2 text-micro text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    disabled={submittingReason}
                    onClick={() => void handleConfirmInlineReason()}
                    className="inline-flex h-6 items-center gap-1 rounded-md bg-rose-600 px-2.5 text-micro font-medium text-white hover:opacity-90 disabled:opacity-45"
                  >
                    {submittingReason && <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />}
                    <span>{t('common.confirm')}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div>
                {showWaiting && (
                  <div className="break-words px-2.5 py-1.5 text-micro text-[var(--ink-muted)]">
                    {waitingLabel}
                  </div>
                )}
                {collabGroup.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={item.onClick}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    {item.icon}
                    <span>{item.label}</span>
                  </button>
                ))}
                {collabGroup.length > 0 && lifecycleGroup.length > 0 && (
                  <div className="my-1 h-px bg-[var(--border-hairline)]" />
                )}
                {lifecycleGroup.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={item.onClick}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption transition-colors hover:bg-[var(--bg-hover)] ${
                      item.danger
                        ? REQ_TONE_STYLES.danger.text
                        : 'text-[var(--ink-primary)]'
                    }`}
                  >
                    {item.icon}
                    <span>{item.label}</span>
                  </button>
                ))}
                {(collabGroup.length > 0 || lifecycleGroup.length > 0) && reqGroup.length > 0 && (
                  <div className="my-1 h-px bg-[var(--border-hairline)]" />
                )}
                {reqGroup.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={item.onClick}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption transition-colors hover:bg-[var(--bg-hover)] ${
                      item.danger
                        ? REQ_TONE_STYLES.danger.text
                        : 'text-[var(--ink-primary)]'
                    }`}
                  >
                    {item.icon}
                    <span>{item.label}</span>
                  </button>
                ))}
              </div>
            )}
          </PortalPopover>
        </div>
      )}
    </div>
  )
}
