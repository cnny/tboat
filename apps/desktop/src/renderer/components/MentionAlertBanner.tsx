import React from 'react'
import { ArrowRight, AtSign, X } from 'lucide-react'
import { useI18n } from '../i18n'
import { formatShortTime } from '../lib/utils'

export interface MentionAlertItem {
  id: string
  notificationId?: string | null
  requirementId: string
  requirementCode?: string | null
  requirementTitle?: string | null
  groupSessionId?: string | null
  groupMessageId?: string | null
  senderName: string
  excerpt: string
  createdAt: string
}

export interface MentionAlertBannerProps {
  alerts: MentionAlertItem[]
  onOpen: (alert: MentionAlertItem) => void
  onDismiss: (alert: MentionAlertItem) => void
  onDismissAll?: () => void
}

export function MentionAlertBanner({
  alerts,
  onOpen,
  onDismiss,
  onDismissAll
}: MentionAlertBannerProps): React.JSX.Element | null {
  const { t } = useI18n()

  if (alerts.length === 0) return null
  const current = alerts[0]!
  const remaining = alerts.length - 1

  return (
    <div
      data-testid="mention-alert-banner"
      role="alert"
      aria-live="assertive"
      className="chat-notice pointer-events-none fixed top-12 z-50 flex max-w-[400px] flex-col items-end transition-[right] duration-[260ms] ease-[cubic-bezier(0.22,1,0.36,1)]"
    >
      <div className="studio-popover animate-toast-in pointer-events-auto relative w-[352px] max-w-[calc(100vw-32px)] overflow-hidden rounded-xl">
        <button
          type="button"
          data-testid="mention-alert-view-btn"
          onClick={() => onOpen(current)}
          className="group flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
        >
          <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-[var(--accent-soft)] text-[var(--accent-ink)]">
            <AtSign strokeWidth={1.6} className="size-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 pr-6">
              <span className="truncate text-body font-semibold text-[var(--ink-primary)]">
                {current.senderName}
              </span>
              <span className="sr-only">{t('mentionAlert.title')}</span>
              <span className="text-micro text-[var(--ink-muted)] tabular-nums">{formatShortTime(current.createdAt)}</span>
            </span>
            {current.excerpt && (
              <span className="mt-1 line-clamp-3 text-body-sm leading-relaxed text-[var(--ink-primary)] [overflow-wrap:anywhere]">
                {current.excerpt}
              </span>
            )}
            <span className="mt-2.5 flex items-center gap-2 text-caption">
              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[var(--ink-muted)]">
                {current.requirementCode && <span className="shrink-0 tabular-nums">{current.requirementCode}</span>}
                <span className="truncate">{current.requirementTitle}</span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1 font-medium text-[var(--accent-ink)]">
                {t('mentionAlert.view')}
                <ArrowRight strokeWidth={1.6} className="size-3.5" />
              </span>
            </span>
          </span>
        </button>
        <button
          type="button"
          data-testid="mention-alert-dismiss-btn"
          onClick={() => onDismiss(current)}
          aria-label={t('mentionAlert.dismiss')}
          title={t('mentionAlert.dismiss')}
          className="studio-action studio-action-icon absolute top-2.5 right-2.5"
        >
          <X strokeWidth={1.5} className="size-3.5" />
        </button>
        {remaining > 0 && (
          <div className="mx-4 flex items-center justify-between border-t border-[var(--border-hairline)] py-1.5 text-caption text-[var(--ink-muted)]">
            <span>{t('mentionAlert.moreCount', { count: remaining })}</span>
            {onDismissAll && (
              <button type="button" onClick={onDismissAll} className="studio-action -mr-2">
                {t('mentionAlert.dismissAll')}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
