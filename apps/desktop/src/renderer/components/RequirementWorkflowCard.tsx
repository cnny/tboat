import React, { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleCheck,
  CircleMinus,
  FilePenLine,
  GitBranch,
  Loader2,
  MoreHorizontal,
  MoveRight,
  Quote,
  Reply,
  Send,
  Undo2,
  Workflow,
  XCircle
} from 'lucide-react'
import type {
  MentionTriageRecord,
  MentionTriageSuggestedAction
} from '../../shared/types'
import {
  getCardRecipientStageIds,
  RequirementBoardStatusSchema,
  RequirementStageStatusSchema
} from '@tboat/protocol'
import { useI18n } from '../i18n'
import {
  formatShortTime,
  getBoardStatusLabel,
  getStageStatusLabel,
  type RequirementTransitionPayload,
  type ServerMessage,
  type StageHandoffGitRef,
  type WorkflowCardKind,
  type WorkflowCardPayload
} from '../lib/utils'
import { MotionCollapse, PortalPopover } from './Motion'
import { PrivateMentionTriageTray } from './PrivateMentionTriageTray'
import {
  DispatchStatusBadge,
  getStageStatusTone,
  REQ_TONE_STYLES,
  StageGlyph
} from './RequirementFlowPrimitives'
import { RichMarkdown } from './RichMarkdown'
import { PropertyPillSelect } from './StudioControls'

export interface RequirementStatusTransitionRowProps {
  message: ServerMessage
  compact?: boolean
  replyAction?: React.ReactNode
}

function getStatusChange(payload: RequirementTransitionPayload | null | undefined) {
  if (!payload || payload.transitionKind === 'card_resolved') return null

  // A stage update can also update the board. Show the change to the stage itself.
  if (payload.nextStageStatus) {
    const from = RequirementStageStatusSchema.safeParse(payload.previousStageStatus).data
    const to = RequirementStageStatusSchema.safeParse(payload.nextStageStatus).data
    if (!payload.stageName || !from || !to) return null
    return {
      name: payload.stageName,
      previous: from !== to ? getStageStatusLabel(from) : null,
      current: getStageStatusLabel(to),
      status: to
    }
  }

  if (!payload.previousBoardStatus || !payload.nextBoardStatus) return null
  const from = RequirementBoardStatusSchema.safeParse(payload.previousBoardStatus).data
  const to = RequirementBoardStatusSchema.safeParse(payload.nextBoardStatus).data
  if (!from || !to || from === to) return null
  const status = to === 'in_progress' ? 'active' : to === 'todo' ? 'pending' : to
  return {
    name: payload.requirementCode,
    previous: getBoardStatusLabel(from),
    current: getBoardStatusLabel(to),
    status
  } as const
}

export function RequirementStatusTransitionRow({
  message,
  compact = false,
  replyAction
}: RequirementStatusTransitionRowProps): React.JSX.Element {
  const { t, locale } = useI18n()
  const payload = message.transitionPayload
  const change = getStatusChange(payload)
  const time = (
    <time dateTime={message.createdAt} className="shrink-0 font-mono text-micro text-[var(--ink-muted)] tabular-nums">
      {formatShortTime(message.createdAt)}
    </time>
  )

  if (!change) {
    const status = payload?.nextStageStatus && RequirementStageStatusSchema.safeParse(payload.nextStageStatus).data
    return (
      <div data-message-id={message.id} className="animate-fade-up flex items-center justify-center gap-1">
        <div className={compact ? 'max-w-full truncate text-micro text-[var(--ink-muted)]' : 'studio-meta max-w-[92%] gap-2 py-1.5 text-caption'}>
          {!compact && status && <StageGlyph status={status} />}
          <span className="truncate">{payload?.summary || message.content}</span>
          {!compact && time}
        </div>
        {replyAction}
      </div>
    )
  }

  const tone = REQ_TONE_STYLES[change.status === 'canceled' ? 'neutral' : getStageStatusTone(change.status)]
  const actor = payload?.actorDisplayName || message.authorDisplayName
  const delegates = payload?.actedOnBehalfOf
  const onBehalf = delegates?.length
    ? t('req.groupChat.onBehalfOf', { names: new Intl.ListFormat(locale).format(delegates) })
    : null

  return (
    <div
      data-message-id={message.id}
      data-status-change
      className={`animate-fade-up @container flex flex-col items-center gap-1 text-caption text-[var(--ink-muted)] ${compact ? '' : '[&+[data-status-change]]:mt-[calc(0.5rem-var(--msg-stack-gap))]'}`}
    >
      <div className="flex w-full flex-wrap items-center justify-center gap-x-3 gap-y-1 @min-[360px]:grid @min-[360px]:grid-cols-[1fr_auto_1fr]">
        <span className="min-w-0 text-center text-body-sm font-medium text-[var(--ink-primary)] [overflow-wrap:anywhere] @min-[360px]:text-end">
          {change.name}
        </span>
        <span className="inline-flex items-center gap-1.5">
          {change.previous && (
            <>
              <span>{change.previous}</span>
              <ArrowRight aria-hidden strokeWidth={1.75} className="size-4 shrink-0 rtl:rotate-180" />
            </>
          )}
          <span className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 font-medium ${tone.surface}`}>
            {change.status === 'canceled' ? <XCircle className="size-3" /> : <StageGlyph status={change.status} />}
            {change.current}
          </span>
        </span>
        <span className="inline-flex min-w-0 items-center gap-2 text-micro">
          {actor && <span className="truncate" title={actor}>{actor}</span>}
          {time}
          {replyAction}
        </span>
      </div>
      {(onBehalf || payload?.reason) && (
        <div className="max-w-[36rem] text-center [overflow-wrap:anywhere]">
          {[onBehalf, payload?.reason].filter(Boolean).join(' · ')}
        </div>
      )}
    </div>
  )
}

export interface RequirementWorkflowCardProps {
  message: ServerMessage
  currentUserId: string | null
  highlighted?: boolean
  triageRecord?: MentionTriageRecord | null
  onCardAction?: (
    message: ServerMessage,
    action: 'apply' | 'ignore' | 'resolve',
    stageId: string
  ) => Promise<void>
  onQuoteToSession?: (markdown: string) => void
  onReplyToCard?: () => void
  onInspectGitRef?: (ref: StageHandoffGitRef, card: WorkflowCardPayload) => void
  onTriggerTriage?: (message: ServerMessage, force: boolean) => Promise<void>
  onExecuteTriageAction?: (
    record: MentionTriageRecord,
    action: MentionTriageSuggestedAction
  ) => Promise<void>
  onDismissTriage?: (record: MentionTriageRecord) => Promise<void>
  onFallbackCreateSession?: (message: ServerMessage) => void
}

const cardKinds = {
  handoff: { label: 'req.card.kindHandoff', icon: Workflow, tone: REQ_TONE_STYLES.success },
  task_dispatch: { label: 'req.card.kindTask', icon: Send, tone: REQ_TONE_STYLES.accent },
  rework: { label: 'req.card.kindRework', icon: Undo2, tone: REQ_TONE_STYLES.danger },
  contract_change: { label: 'req.card.kindChange', icon: FilePenLine, tone: REQ_TONE_STYLES.warning }
} as const satisfies Record<WorkflowCardKind, unknown>

function CardStatusActions({ rework, busy, onAction }: {
  rework: boolean
  busy: 'apply' | 'resolve' | 'ignore' | null
  onAction: (action: 'resolve' | 'ignore') => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const label = t('req.workbench.moreActions')
  const close = () => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }
  const choose = (action: 'resolve' | 'ignore') => {
    close()
    onAction(action)
  }

  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        title={label}
        aria-expanded={open}
        disabled={Boolean(busy)}
        onClick={() => setOpen(!open)}
        className="studio-action studio-action-icon size-8"
      >
        {busy && busy !== 'apply' ? <Loader2 className="size-4 animate-spin" /> : <MoreHorizontal className="size-4.5" />}
      </button>
      <PortalPopover
        open={open}
        onClose={close}
        anchorRef={trigger}
        align="right"
        minWidth={148}
        className="rounded-xl p-1"
      >
        <div
          className="flex flex-col"
          onBlur={e => {
            if (e.relatedTarget !== trigger.current && !e.currentTarget.contains(e.relatedTarget)) setOpen(false)
          }}
        >
          {!rework && (
            <button
              type="button"
              autoFocus
              onClick={() => choose('resolve')}
              className="studio-action h-8 justify-start gap-2 text-body-sm"
            >
              <CircleCheck strokeWidth={1.6} className="size-4" />
              {t('req.card.markResolved')}
            </button>
          )}
          <button
            type="button"
            autoFocus={rework}
            onClick={() => choose('ignore')}
            className="studio-action h-8 justify-start gap-2 text-body-sm"
          >
            <CircleMinus strokeWidth={1.6} className="size-4" />
            {t('req.card.markIgnored')}
          </button>
        </div>
      </PortalPopover>
    </>
  )
}

export function RequirementWorkflowCard({
  message,
  currentUserId,
  highlighted = false,
  triageRecord = null,
  onCardAction,
  onQuoteToSession,
  onReplyToCard,
  onInspectGitRef,
  onTriggerTriage,
  onExecuteTriageAction,
  onDismissTriage,
  onFallbackCreateSession
}: RequirementWorkflowCardProps): React.JSX.Element | null {
  const { t, locale } = useI18n()
  const card = message.cardPayload
  if (!card) return null

  const isMentionedMe = Boolean(
    currentUserId &&
      ((message.mentionedUserIds ?? []).includes(currentUserId) ||
        (card.targetUserIds ?? []).includes(currentUserId))
  )

  const isClosed = card.status === 'resolved' || card.status === 'ignored'
  const myRecipientStatus = currentUserId ? card.recipientStatuses?.[currentUserId] : undefined
  const isMySliceClosed =
    myRecipientStatus === 'resolved' || myRecipientStatus === 'ignored' || isClosed
  const totalRecipients = card.totalRecipients ?? card.targetUserIds?.length ?? 0
  const resolvedCount =
    card.resolvedCount ??
    (card.recipientStatuses
      ? Object.values(card.recipientStatuses).filter(
          (st) => st === 'resolved' || st === 'ignored'
        ).length
      : isClosed
        ? totalRecipients
        : 0)
  const myStageIds = currentUserId ? getCardRecipientStageIds(card, currentUserId) : []
  const openStageIds = myStageIds.filter((id) => {
    const status = currentUserId ? card.stageRecipientStatuses?.[id]?.[currentUserId] : null
    return status !== 'resolved' && status !== 'ignored'
  })
  const [selectedStage, setSelectedStage] = useState('')
  const actionStageId = openStageIds.includes(selectedStage) ? selectedStage : openStageIds[0]
  const stageName = (id: string) =>
    card.toStageNames?.[card.toStageIds?.indexOf(id) ?? -1] ?? card.toStageName ?? id
  // AI suggestions are scoped to a message. Multi-stage recipients choose a stage explicitly.
  const hasTriageTray = Boolean(
    myStageIds.length === 1 && isMentionedMe && !isMySliceClosed && onTriggerTriage && onExecuteTriageAction
  )

  const [expanded, setExpanded] = useState<boolean>(!isMySliceClosed || highlighted)
  const [busyAction, setBusyAction] = useState<'apply' | 'ignore' | 'resolve' | null>(null)

  useEffect(() => {
    if (highlighted) setExpanded(true)
  }, [highlighted])

  const { icon: KindIcon, label, tone } = cardKinds[card.cardKind]
  const kindLabel = t(label)
  const kindTone = isClosed ? REQ_TONE_STYLES.neutral : tone
  const canAct = isMentionedMe && !isMySliceClosed && Boolean(actionStageId && onCardAction)

  const bodyMarkdown = (card.markdownContent || card.markdownSummary || message.content || '').trim()
  const mentionNames: Array<{ userId?: string | null; displayName: string }> =
    message.mentionTargets && message.mentionTargets.length > 0
      ? message.mentionTargets
          .filter((mt) => mt.kind === 'user')
          .map((mt) => ({ userId: mt.userId, displayName: mt.displayName }))
      : (card.targetDisplayNames ?? []).map((name, idx) => ({
          userId: card.targetUserIds?.[idx] ?? null,
          displayName: name
        }))

  const handleAction = async (action: 'apply' | 'ignore' | 'resolve') => {
    if (!onCardAction || busyAction || !actionStageId) return
    setBusyAction(action)
    try {
      await onCardAction(message, action, actionStageId)
    } finally {
      setBusyAction(null)
    }
  }

  const targetStageLabel =
    card.toStageNames && card.toStageNames.length > 1
      ? card.toStageNames.join(' / ')
      : card.toStageName || ''

  const sourceStage = card.fromStageName || message.authorDisplayName || card.requirementCode
  const hasQuote = Boolean(onQuoteToSession && bodyMarkdown)
  const hasFooter = Boolean(onReplyToCard || hasQuote || canAct)
  const selectLabel = locale.startsWith('zh') ? '处理阶段' : 'Target stage'

  return (
    <article
      data-message-id={message.id}
      data-testid={`workflow-card-${card.cardKind}`}
      className={`animate-fade-up @container min-w-0 overflow-hidden rounded-2xl border shadow-sm ${
        highlighted
          ? 'border-[var(--border-active)] bg-[var(--accent-soft)] ring-2 ring-[var(--accent-ring)]'
          : 'border-[var(--border-hairline)] bg-[var(--bg-elevated)]'
      }`}
    >
      <header className="flex items-start gap-3 px-[var(--card-pad)] pt-[var(--card-pad)]">
        <span
          aria-hidden
          className={`hidden size-10 shrink-0 place-items-center rounded-2xl @min-[400px]:grid ${kindTone.surface}`}
        >
          <KindIcon strokeWidth={1.7} className="size-5" />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <h3 className="min-w-0 text-body font-semibold text-[var(--ink-primary)] [overflow-wrap:anywhere] @min-[400px]:text-title-sm">
              {sourceStage}
              {targetStageLabel && (
                <>
                  <MoveRight aria-hidden strokeWidth={1.5} className="mx-2 inline size-5 align-[-0.3em] text-[var(--ink-muted)] rtl:rotate-180" />
                  {targetStageLabel}
                </>
              )}
            </h3>
            <div className="-me-1.5 -mt-1 flex shrink-0 items-center gap-2">
              <DispatchStatusBadge status={card.status} />
              <button
                type="button"
                aria-expanded={expanded}
                aria-label={expanded ? t('req.card.collapseContent') : t('req.card.expandContent')}
                onClick={() => setExpanded(v => !v)}
                className="studio-action-icon flex items-center justify-center rounded-md hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                <ChevronDown strokeWidth={1.7} className={`size-4 transition-transform duration-150 ${expanded ? '' : '-rotate-90 rtl:rotate-90'}`} />
              </button>
            </div>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-[var(--ink-muted)] [overflow-wrap:anywhere]">
            <span className={`inline-flex items-center gap-1 font-medium ${kindTone.text}`}>
              <KindIcon aria-hidden strokeWidth={1.7} className="size-3.5 @min-[400px]:hidden" />
              {kindLabel}
            </span>
            {typeof card.version === 'number' && <span className="font-mono text-micro">v{card.version}</span>}
            {message.authorDisplayName && card.fromStageName && (
              <span className="text-[var(--ink-secondary)]">
                <span aria-hidden className="me-2 text-[var(--ink-muted)]">·</span>
                {message.authorDisplayName}
              </span>
            )}
            {mentionNames.map((target, idx) => {
              const isMe = currentUserId && target.userId === currentUserId
              const status = target.userId ? card.recipientStatuses?.[target.userId] : undefined
              const done = status === 'resolved' || status === 'ignored'
              return (
                <span
                  key={`${target.userId ?? target.displayName}-${idx}`}
                  className={`inline-flex min-w-0 items-center gap-0.5 ${
                    done ? 'text-[var(--ink-muted)]' : isMe ? 'font-medium text-[var(--accent-ink)]' : 'text-[var(--ink-secondary)]'
                  }`}
                >
                  <span className={status === 'ignored' ? 'line-through' : ''}>@{target.displayName}</span>
                  {status === 'resolved' && <Check aria-hidden strokeWidth={2} className="size-3 shrink-0" />}
                </span>
              )
            })}
            {totalRecipients > 1 && (
              <span className="tabular-nums">
                {t('req.card.recipientProgress', { resolved: resolvedCount, total: totalRecipients })}
              </span>
            )}
            <span className="inline-flex items-baseline gap-2 text-micro tabular-nums @min-[540px]:ms-auto @min-[540px]:me-7">
              {typeof message.seq === 'number' && message.seq > 0 && <span className="font-mono">#{message.seq}</span>}
              <time dateTime={message.createdAt}>{formatShortTime(message.createdAt)}</time>
            </span>
          </div>
        </div>
      </header>

      {!expanded && bodyMarkdown && (
        <p className="mx-[var(--card-pad)] mt-2 truncate text-body-sm text-[var(--ink-secondary)]">
          <ReactMarkdown allowedElements={['strong', 'em', 'code']} unwrapDisallowed>
            {card.markdownSummary || bodyMarkdown}
          </ReactMarkdown>
        </p>
      )}

      <MotionCollapse open={expanded} className={expanded && hasFooter ? 'mb-2.5' : 'mb-[var(--card-pad)]'}>
        <div inert={!expanded} className="px-[var(--card-pad)]">
          {bodyMarkdown && (
            <div className="mt-3 max-h-60 overflow-y-auto">
              <RichMarkdown content={bodyMarkdown} />
            </div>
          )}

          {card.gitRefs && card.gitRefs.length > 0 && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2 text-micro text-[var(--ink-muted)]">
              {card.gitRefs.map((ref, idx) => {
                const tooltip = ref.changedFiles?.length
                  ? `${t('req.card.inspectGitRefHint')}\n${ref.changedFiles.slice(0, 8).join('\n')}`
                  : t('req.card.inspectGitRefHint')
                return onInspectGitRef ? (
                  <button
                    key={`${ref.branch}-${idx}`}
                    type="button"
                    title={`${ref.branch}\n${tooltip}`}
                    onClick={() => onInspectGitRef(ref, card)}
                    className="studio-action studio-action-sm max-w-full bg-[var(--bg-subtle)]/65 font-mono"
                  >
                    <GitBranch strokeWidth={1.5} className="size-3 shrink-0" />
                    <span className="truncate">{ref.branch}</span>
                    {ref.commitSha && <span className="shrink-0 opacity-75">@{ref.commitSha.slice(0, 7)}</span>}
                    {ref.changedFiles && ref.changedFiles.length > 0 && (
                      <span className="shrink-0 tabular-nums opacity-75">({ref.changedFiles.length})</span>
                    )}
                  </button>
                ) : (
                  <span
                    key={`${ref.branch}-${idx}`}
                    title={ref.branch}
                    className="studio-meta max-w-full font-mono text-[var(--ink-secondary)]"
                  >
                    <GitBranch strokeWidth={1.5} className="size-3 shrink-0" />
                    <span className="truncate">{ref.branch}</span>
                    {ref.commitSha && <span className="shrink-0 opacity-75">@{ref.commitSha.slice(0, 7)}</span>}
                    {ref.changedFiles && ref.changedFiles.length > 0 && (
                      <span className="shrink-0 tabular-nums opacity-75">({ref.changedFiles.length})</span>
                    )}
                  </span>
                )
              })}
            </div>
          )}
          {isClosed && card.resolvedByDisplayName ? (
            <p className="mt-2 text-caption text-[var(--ink-muted)]">
              {t('req.card.resolvedBy', { name: card.resolvedByDisplayName })}
              {card.resolvedAt ? ` · ${formatShortTime(card.resolvedAt)}` : ''}
            </p>
          ) : isMySliceClosed && !isClosed ? (
            <p className={`mt-2 text-caption ${REQ_TONE_STYLES.success.text}`}>{t('req.card.mySliceDone')}</p>
          ) : canAct && card.cardKind === 'rework' ? (
            <p className="mt-2 text-caption text-[var(--ink-secondary)]">
              {locale.startsWith('zh') ? '请通过阶段交接提交修复，等待复验' : 'Submit the fix for review in stage handoff'}
            </p>
          ) : null}

          {hasFooter && (
            <footer className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-[var(--border-hairline)] pt-2.5 @min-[21rem]:flex-nowrap">
              {(onReplyToCard || hasQuote) && (
                <div className="-ms-2 flex shrink-0 items-center gap-0.5">
                  {onReplyToCard && (
                    <button
                      type="button"
                      title={t('req.card.replyToCard')}
                      aria-label={t('req.card.replyToCard')}
                      onClick={onReplyToCard}
                      className="studio-action size-8 p-0 @min-[540px]:w-auto @min-[540px]:px-2"
                    >
                      <Reply strokeWidth={1.7} className="size-4 rtl:rotate-180" />
                      <span className="hidden @min-[540px]:inline">{t('req.card.replyToCard')}</span>
                    </button>
                  )}

                  {onQuoteToSession && bodyMarkdown && (
                    <button
                      type="button"
                      title={t('req.card.quoteToSession')}
                      aria-label={t('req.card.quoteToSession')}
                      onClick={() =>
                        onQuoteToSession(
                          `> [${card.requirementCode}] ${kindLabel} (${card.fromStageName || ''}${
                            targetStageLabel ? ` → ${targetStageLabel}` : ''
                          }):\n\n${bodyMarkdown}`
                        )
                      }
                      className="studio-action size-8 p-0 @min-[540px]:w-auto @min-[540px]:px-2"
                    >
                      <Quote strokeWidth={1.7} className="size-3.5" />
                      <span className="hidden @min-[540px]:inline">{t('req.card.quoteToSession')}</span>
                    </button>
                  )}
                </div>
              )}
              {canAct && (
                <div className="ms-auto -me-1.5 flex min-w-0 flex-wrap items-center justify-end gap-1.5 @min-[21rem]:flex-nowrap">
                  {myStageIds.length > 1 && (
                    <PropertyPillSelect
                      ariaLabel={selectLabel}
                      value={actionStageId}
                      options={openStageIds.map(id => ({ value: id, label: stageName(id) }))}
                      onChange={setSelectedStage}
                      disabled={Boolean(busyAction)}
                      className="me-0.5 h-8 min-w-16 max-w-40! gap-2 rounded-lg border border-[var(--border-control)] px-2.5"
                    />
                  )}
                  <button
                    type="button"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleAction('apply')}
                    className="studio-primary studio-press inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-lg px-3 text-caption font-medium disabled:opacity-50"
                  >
                    {t('req.card.handleInSession')}
                    {busyAction === 'apply'
                      ? <Loader2 className="size-3.5 animate-spin" />
                      : <ArrowUpRight strokeWidth={1.9} className="hidden size-3.5 @min-[22.5rem]:block rtl:-rotate-90" />}
                  </button>
                  <CardStatusActions rework={card.cardKind === 'rework'} busy={busyAction} onAction={handleAction} />
                </div>
              )}
            </footer>
          )}
        </div>
      </MotionCollapse>

      {/* Private-to-Mentioned-User Local AI Analysis & Option Tabs */}
      {hasTriageTray && (
        <PrivateMentionTriageTray
          currentUserId={currentUserId}
          isMentionedMe={isMentionedMe}
          record={triageRecord}
          onTriggerAnalysis={(force) => onTriggerTriage!(message, force)}
          onExecuteAction={onExecuteTriageAction!}
          onDismiss={onDismissTriage}
          onFallbackHandleInSession={
            !isMySliceClosed && onCardAction ? () => void handleAction('apply') : undefined
          }
          onFallbackCreateSession={
            onFallbackCreateSession && actionStageId
              ? () => onFallbackCreateSession({
                  ...message,
                  cardPayload: { ...card, toStageId: actionStageId, toStageName: stageName(actionStageId) }
                })
              : undefined
          }
        />
      )}
    </article>
  )
}
