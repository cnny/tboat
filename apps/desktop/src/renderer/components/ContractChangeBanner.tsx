import React, { useMemo, useState } from 'react'
import {
  AlertCircle,
  ArrowRight,
  CornerUpLeft,
  Loader2,
  Send,
  X
} from 'lucide-react'
import { getPendingChangesForUser } from '@tboat/protocol'
import { useI18n } from '../i18n'
import { REQ_TONE_STYLES } from './RequirementFlowPrimitives'
import type {
  Requirement,
  RequirementNotification,
  RequirementStage,
  RequirementStageContextResponse,
  StageHandoff
} from '../lib/utils'

export interface ContractChangeBannerProps {
  requirement: Requirement
  myStage: RequirementStage | null
  currentUserId?: string | null
  notifications: RequirementNotification[]
  stageContext: RequirementStageContextResponse | null
  onGoToGroupChat?: (highlightMessageId?: string | null) => void
  onIgnore?: (notification: RequirementNotification) => Promise<void>
}

export function ContractChangeBanner({
  requirement,
  currentUserId = null,
  notifications,
  stageContext,
  onGoToGroupChat,
  onIgnore
}: ContractChangeBannerProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [ignoring, setIgnoring] = useState(false)

  const pendingNotifications = useMemo(
    () => getPendingChangesForUser(notifications, requirement.id, currentUserId),
    [notifications, requirement.id, currentUserId]
  )

  const currentNotif = pendingNotifications[0] ?? null

  const summaryInfo = useMemo(() => {
    if (!currentNotif) return null
    const payload = (currentNotif.payload ?? {}) as Record<string, unknown>
    const ctxSameReq = stageContext?.requirement?.id === requirement.id
    const handoffPool: StageHandoff[] = [
      ...(ctxSameReq ? (stageContext?.allHandoffs ?? []) : []),
      ...(ctxSameReq ? (stageContext?.upstreamHandoffs ?? []) : []),
      ...(requirement.latestHandoffs ?? [])
    ]
    const matchedHandoff = currentNotif.handoffId
      ? handoffPool.find((h) => h.id === currentNotif.handoffId)
      : undefined
    const payloadFromStageId =
      typeof payload.fromStageId === 'string' ? payload.fromStageId : null
    const fromStageName =
      (typeof payload.fromStageName === 'string' && payload.fromStageName.trim()) ||
      matchedHandoff?.fromStageName ||
      (payloadFromStageId
        ? requirement.stages.find((s) => s.id === payloadFromStageId)?.name
        : null) ||
      currentNotif.actorDisplayName ||
      t('req.workbench.upstreamStage')
    const groupMessageId =
      typeof payload.groupMessageId === 'string' ? payload.groupMessageId : null

    return { fromStageName, groupMessageId }
  }, [currentNotif, requirement, stageContext, t])

  if (!currentNotif || !summaryInfo) return null

  const isRework = currentNotif.kind === 'stage_rework'
  const isTask = currentNotif.kind === 'task_dispatched'

  const kindLabel = isRework
    ? t('req.card.kindRework')
    : isTask
      ? t('req.card.kindTask')
      : t('req.card.kindChange')

  const tone = REQ_TONE_STYLES[isRework ? 'danger' : 'warning']
  const toneBar = tone.surface
  const toneIcon = tone.icon

  const noticeText =
    pendingNotifications.length > 1
      ? t('req.card.slimNoticeMulti', { count: pendingNotifications.length })
      : t('req.card.slimNoticeSingle', {
          kind: kindLabel,
          stage: summaryInfo.fromStageName
        })

  const handleIgnoreClick = async () => {
    if (!onIgnore || ignoring) return
    setIgnoring(true)
    try {
      await onIgnore(currentNotif)
    } finally {
      setIgnoring(false)
    }
  }

  return (
    <div
      data-testid="slim-group-card-notice"
      className={`flex h-9 shrink-0 items-center justify-between gap-2 border-b px-3.5 ${toneBar}`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {isRework ? (
          <CornerUpLeft strokeWidth={1.7} className={`size-3.5 shrink-0 ${toneIcon}`} />
        ) : isTask ? (
          <Send strokeWidth={1.7} className={`size-3.5 shrink-0 ${toneIcon}`} />
        ) : (
          <AlertCircle strokeWidth={1.7} className={`size-3.5 shrink-0 ${toneIcon}`} />
        )}
        <span className={`studio-meta shrink-0 font-medium ${tone.text}`}>
          {kindLabel}
        </span>
        <span className="truncate text-caption text-[var(--ink-primary)]">{noticeText}</span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {onGoToGroupChat && (
          <button
            type="button"
            onClick={() => onGoToGroupChat(summaryInfo.groupMessageId)}
            className="studio-press inline-flex h-6 items-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2.5 text-micro font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent)] hover:text-[var(--accent-fg)]"
          >
            <span>{t('req.card.goToGroupChat')}</span>
            <ArrowRight strokeWidth={1.6} className="size-3" />
          </button>
        )}
        {onIgnore && pendingNotifications.length === 1 && (
          <button
            type="button"
            disabled={ignoring}
            onClick={() => void handleIgnoreClick()}
            title={t('req.change.ignore')}
            aria-label={t('req.change.ignore')}
            className="flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
          >
            {ignoring ? (
              <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
            ) : (
              <X strokeWidth={1.5} className="size-3.5" />
            )}
          </button>
        )}
      </div>
    </div>
  )
}
