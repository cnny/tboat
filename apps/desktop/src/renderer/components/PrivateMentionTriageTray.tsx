import React, { useState } from 'react'
import {
  AlertCircle,
  Check,
  ChevronDown,
  Loader2,
  Lock,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  Reply,
  Sparkles,
  X
} from 'lucide-react'
import type {
  MentionTriageActionKind,
  MentionTriageRecord,
  MentionTriageSuggestedAction
} from '../../shared/types'
import { useI18n } from '../i18n'
import { MotionCollapse } from './Motion'
import { REQ_TONE_STYLES } from './RequirementFlowPrimitives'

export interface PrivateMentionTriageTrayProps {
  currentUserId: string | null
  isMentionedMe: boolean
  record: MentionTriageRecord | null
  onTriggerAnalysis: (force: boolean) => Promise<void>
  onExecuteAction: (
    record: MentionTriageRecord,
    action: MentionTriageSuggestedAction
  ) => Promise<void>
  onDismiss?: (record: MentionTriageRecord) => Promise<void>
  onFallbackCreateSession?: () => void
  onFallbackHandleInSession?: () => void
}

function getActionIcon(kind: MentionTriageActionKind): React.JSX.Element {
  switch (kind) {
    case 'open_new_session_modal':
      return <Plus strokeWidth={1.6} className="size-3.5 shrink-0" />
    case 'start_stage_and_run':
      return <Play strokeWidth={1.6} className="size-3.5 shrink-0" />
    case 'post_group_reply':
      return <Reply strokeWidth={1.6} className="size-3.5 shrink-0" />
    case 'acknowledge_or_ignore':
      return <Check strokeWidth={1.6} className="size-3.5 shrink-0" />
    case 'dispatch_to_session':
    default:
      return <MessageSquare strokeWidth={1.6} className="size-3.5 shrink-0" />
  }
}

export function PrivateMentionTriageTray({
  currentUserId,
  isMentionedMe,
  record,
  onTriggerAnalysis,
  onExecuteAction,
  onDismiss,
  onFallbackCreateSession,
  onFallbackHandleInSession
}: PrivateMentionTriageTrayProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [collapsed, setCollapsed] = useState(false)
  const [retriggering, setRetriggering] = useState(false)
  const [executingId, setExecutingId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  // Strict privacy gate: NEVER render to anyone other than the mentioned user
  if (!isMentionedMe || !currentUserId) return null
  if (record && record.userId !== currentUserId) return null
  if (record?.status === 'dismissed') return null

  const status = record?.status ?? 'pending'
  const isAnalyzing = status === 'running' || retriggering

  const handleRunTrigger = async (force: boolean) => {
    if (isAnalyzing) return
    setActionError(null)
    setRetriggering(true)
    try {
      await onTriggerAnalysis(force)
    } finally {
      setRetriggering(false)
    }
  }

  const handleRunAction = async (action: MentionTriageSuggestedAction) => {
    if (!record || executingId) return
    setActionError(null)
    setExecutingId(action.id)
    try {
      await onExecuteAction(record, action)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('req.aiTriage.actionFailed'))
    } finally {
      setExecutingId(null)
    }
  }

  return (
    <div
      data-testid="private-mention-triage-tray"
      className="border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/85 px-3.5 py-2.5"
    >
      {/* Privacy Header */}
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className="flex min-w-0 items-center gap-1.5 text-left"
        >
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-micro font-medium text-[var(--accent-ink)]">
            <Lock strokeWidth={1.6} className="size-2.5" />
            <Sparkles strokeWidth={1.6} className="size-2.5" />
            <span>{t('req.aiTriage.privateLabel')}</span>
          </span>
          {record?.generatedByModelId && status === 'ready' && (
            <span className="hidden truncate font-mono text-micro text-[var(--ink-muted)] sm:inline">
              {record.generatedByModelId}
            </span>
          )}
          <ChevronDown
            strokeWidth={1.5}
            className={`size-3 shrink-0 text-[var(--ink-muted)] transition-transform duration-150 ${
              collapsed ? '-rotate-90' : ''
            }`}
          />
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {status !== 'pending' && (
            <button
              type="button"
              disabled={isAnalyzing}
              onClick={() => void handleRunTrigger(true)}
              title={t('req.aiTriage.refresh')}
              aria-label={t('req.aiTriage.refresh')}
              className="flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
            >
              <RefreshCw
                strokeWidth={1.5}
                className={`size-3 ${isAnalyzing ? 'animate-spin' : ''}`}
              />
            </button>
          )}
          {record && onDismiss && (
            <button
              type="button"
              onClick={() => void onDismiss(record)}
              title={t('req.aiTriage.dismiss')}
              aria-label={t('req.aiTriage.dismiss')}
              className="flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              <X strokeWidth={1.5} className="size-3" />
            </button>
          )}
        </div>
      </div>

      <MotionCollapse open={!collapsed}>
        <div className="mt-2 space-y-2">
          {/* State 1: Pending (backlog or manual trigger) */}
          {!isAnalyzing && status === 'pending' && (
            <div className="flex flex-wrap items-center justify-between gap-2 py-0.5">
              <span className="text-caption text-[var(--ink-secondary)]">
                {t('req.aiTriage.pending')}
              </span>
              <button
                type="button"
                onClick={() => void handleRunTrigger(false)}
                className="studio-action studio-action-accent"
              >
                <Sparkles strokeWidth={1.6} className="size-3" />
                <span>{t('req.aiTriage.runNow')}</span>
              </button>
            </div>
          )}

          {/* State 2: Analyzing */}
          {isAnalyzing && (
            <div className="flex items-center gap-2 py-1 text-caption text-[var(--ink-secondary)]">
              <Loader2 strokeWidth={1.5} className="size-3.5 shrink-0 animate-spin text-[var(--accent-ink)]" />
              <span className="tboat-shimmer-text">{t('req.aiTriage.analyzing')}</span>
            </div>
          )}

          {/* State 3: Failed + Fallback options */}
          {!isAnalyzing && status === 'failed' && (
            <div className={`space-y-2 rounded-xl border px-3 py-2 ${REQ_TONE_STYLES.danger.surface}`}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 text-caption">
                  <AlertCircle strokeWidth={1.5} className="size-3.5 shrink-0" />
                  <span className="truncate">
                    {record?.error || t('req.aiTriage.failed')}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleRunTrigger(true)}
                  className="shrink-0 rounded-md px-2 py-1 text-micro font-medium text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  {t('req.aiTriage.retry')}
                </button>
              </div>
              {(onFallbackHandleInSession || onFallbackCreateSession) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {onFallbackHandleInSession && (
                    <button
                      type="button"
                      onClick={onFallbackHandleInSession}
                      className="studio-action"
                    >
                      <MessageSquare strokeWidth={1.5} className="size-3" />
                      <span>{t('req.aiTriage.fallbackHandleCurrent')}</span>
                    </button>
                  )}
                  {onFallbackCreateSession && (
                    <button
                      type="button"
                      onClick={onFallbackCreateSession}
                      className="studio-action"
                    >
                      <Plus strokeWidth={1.5} className="size-3" />
                      <span>{t('req.aiTriage.fallbackCreateSession')}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* State 4: Ready — Summary + Clickable Option Tabs */}
          {!isAnalyzing && status === 'ready' && record && (
            <div className="space-y-2.5">
              {record.summary && (
                <p className="text-caption leading-relaxed text-[var(--ink-primary)]">
                  {record.summary}
                </p>
              )}

              {record.keyPoints && record.keyPoints.length > 0 && (
                <ul className="space-y-1 pl-1">
                  {record.keyPoints.slice(0, 4).map((pt, i) => (
                    <li
                      key={i}
                      className="flex items-start gap-1.5 text-micro leading-relaxed text-[var(--ink-secondary)]"
                    >
                      <span className="mt-1.5 size-1 shrink-0 rounded-full bg-[var(--ink-muted)]" />
                      <span>{pt}</span>
                    </li>
                  ))}
                </ul>
              )}

              {/* Option Tabs */}
              {record.suggestedActions.length > 0 && (
                <div
                  role="tablist"
                  aria-label={t('req.aiTriage.privateLabel')}
                  className="flex flex-wrap gap-1.5 pt-0.5"
                >
                  {record.suggestedActions.map((action) => {
                    const isExecuted = record.executedActionIds.includes(action.id)
                    const isBusy = executingId === action.id
                    const isPrimary = Boolean(action.primary) && !isExecuted
                    return (
                      <button
                        key={action.id}
                        type="button"
                        role="tab"
                        aria-selected={isExecuted}
                        disabled={Boolean(executingId)}
                        title={action.description || action.label}
                        onClick={() => void handleRunAction(action)}
                        className={`studio-action h-auto min-h-[30px] max-w-full py-1 text-left ${isExecuted ? REQ_TONE_STYLES.success.text : isPrimary ? 'studio-action-accent' : ''}`}
                      >
                        {isBusy ? (
                          <Loader2 strokeWidth={1.6} className="size-3.5 shrink-0 animate-spin" />
                        ) : isExecuted ? (
                          <Check strokeWidth={2} className="size-3.5 shrink-0" />
                        ) : (
                          getActionIcon(action.kind)
                        )}
                        <span className="truncate">{action.label}</span>
                        {isPrimary && (
                          <span className="shrink-0 rounded-full bg-[var(--accent-fg)]/18 px-1.5 py-0.5 text-micro text-[var(--accent-fg)]">
                            {t('req.aiTriage.recommendedTag')}
                          </span>
                        )}
                        {isExecuted && (
                          <span className="shrink-0 text-micro opacity-85">
                            · {t('req.aiTriage.executedTag')}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              )}

              {actionError && (
                <div className={`text-micro ${REQ_TONE_STYLES.danger.text}`}>{actionError}</div>
              )}
            </div>
          )}
        </div>
      </MotionCollapse>
    </div>
  )
}
