import React from 'react'
import { ArrowRightLeft, AtSign, Bell, CheckCheck, CircleAlert, RefreshCw, UserRound, X } from 'lucide-react'
import { isPendingChangeNotification } from '@tboat/protocol'
import type { EnterpriseNotificationStatus } from '../../shared/types'
import { useI18n } from '../i18n'
import { formatShortTime, type RequirementNotification } from '../lib/utils'
import { PortalPopover } from './Motion'

interface NotificationCenterPopoverProps {
  open: boolean
  onClose: () => void
  notifications: RequirementNotification[]
  unreadCount: number
  status: EnterpriseNotificationStatus | null
  syncing?: boolean
  onSyncNow: () => Promise<void>
  onMarkAllRead: () => Promise<void>
  onClickNotification: (notification: RequirementNotification) => Promise<void>
}

export function NotificationCenterPopover({
  open,
  onClose,
  notifications,
  unreadCount,
  status,
  syncing = false,
  onSyncNow,
  onMarkAllRead,
  onClickNotification
}: NotificationCenterPopoverProps): React.JSX.Element | null {
  const { t } = useI18n()

  return (
    <PortalPopover
      open={open}
      onClose={onClose}
      side="top"
      align="left"
      role="dialog"
      ariaLabel={t('notif.title')}
      ignoreOutsideClickSelector="[data-notif-trigger]"
      fixedPosition={{
        bottom: 'calc(var(--chrome-statusbar-h) + 12px)',
        left: 'calc(var(--chrome-rail-w) + 8px)'
      }}
      className="flex max-h-[min(500px,calc(100vh-80px))] w-[384px] max-w-[calc(100vw-var(--chrome-rail-w)-20px)] flex-col overflow-hidden rounded-xl"
    >
      <div className="flex shrink-0 items-center gap-2 px-4 pt-3 pb-2">
        <span className="text-title-sm font-semibold text-[var(--ink-primary)]">{t('notif.title')}</span>
        {unreadCount > 0 && (
          <span className="text-body-sm text-[var(--ink-secondary)] tabular-nums">{unreadCount}</span>
        )}
        <span
          title={status?.connected ? t('notif.wsConnected') : status?.connecting ? t('notif.wsConnecting') : t('notif.wsOffline')}
          className={`size-1.5 shrink-0 rounded-full ${status?.connected ? 'bg-emerald-500' : status?.connecting ? 'bg-amber-500' : 'bg-[var(--ink-muted)]'}`}
        />
        <div className="ml-auto -mr-1.5 flex items-center">
          {unreadCount > 0 && (
            <button type="button" onClick={() => void onMarkAllRead()} title={t('notif.markAllRead')} className="studio-action">
              <CheckCheck strokeWidth={1.5} className="size-3.5" />
              {t('notif.markAllRead')}
            </button>
          )}
          <button type="button" onClick={() => void onSyncNow()} disabled={syncing}
            title={t('notif.syncNow')} className="studio-action studio-action-icon">
            <RefreshCw strokeWidth={1.5} className={`size-3.5 ${syncing ? 'animate-spin' : ''}`} />
          </button>
          <button type="button" onClick={onClose} aria-label={t('common.close')} className="studio-action studio-action-icon">
            <X strokeWidth={1.5} className="size-4" />
          </button>
        </div>
      </div>

      <div className="min-h-0 overflow-y-auto px-1.5 pb-1.5">
        {notifications.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-10 text-body-sm text-[var(--ink-muted)]">
            <Bell strokeWidth={1.5} className="size-5" />
            {t('notif.empty')}
          </div>
        ) : notifications.map((item) => {
          const isUnread = !item.readAt
          const pending = isPendingChangeNotification(item)
          const mention = item.kind === 'group_mention'
          const Icon = mention ? AtSign : pending ? CircleAlert
            : item.kind === 'handoff_received' || item.kind === 'handoff_synced' ? ArrowRightLeft
            : item.kind === 'stage_assigned' ? UserRound : Bell
          const context = item.kind === 'stage_assigned' && item.body
            ? ''
            : [mention && item.requirementCode, item.requirementTitle].filter(Boolean).join(' · ')
          return (
            <button
              key={item.id}
              type="button"
              title={item.title}
              onClick={() => {
                void onClickNotification(item)
                onClose()
              }}
              className="flex w-full items-start gap-3 rounded-lg px-2.5 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]"
            >
              <span className={`relative mt-0.5 grid size-8 shrink-0 place-items-center rounded-full ${isUnread
                ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                : 'bg-[var(--bg-subtle)] text-[var(--ink-muted)]'}`}>
                <Icon strokeWidth={1.55} className="size-4" />
                {isUnread && <span aria-label={t('notif.unreadDot')} className="absolute top-0 right-0 size-1.5 rounded-full bg-[var(--accent)] ring-2 ring-[var(--bg-elevated)]" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className={`line-clamp-2 min-w-0 flex-1 text-body-sm [overflow-wrap:anywhere] ${pending || isUnread
                    ? 'font-semibold text-[var(--ink-primary)]'
                    : 'font-medium text-[var(--ink-secondary)]'}`}>
                    {mention && item.actorDisplayName ? item.actorDisplayName : item.title}
                  </span>
                  <span className="shrink-0 text-micro text-[var(--ink-muted)] tabular-nums">
                    {formatShortTime(item.createdAt)}
                  </span>
                </span>
                {item.body && (
                  <span className="mt-0.5 line-clamp-2 text-body-sm text-[var(--ink-secondary)] [overflow-wrap:anywhere]">
                    {item.body}
                  </span>
                )}
                {(context || pending) && (
                  <span className="mt-1 flex items-center gap-2 text-caption text-[var(--ink-muted)]">
                    <span className="truncate">{context}</span>
                    {pending && (
                      <span className="shrink-0 font-medium text-[var(--accent-ink)]">
                        {item.kind === 'stage_rework' ? t('req.incoming.kindRework')
                          : item.kind === 'task_dispatched' ? t('req.incoming.kindTask')
                          : t('req.myStatus.changeAlert')}
                      </span>
                    )}
                  </span>
                )}
              </span>
            </button>
          )
        })}
      </div>
    </PortalPopover>
  )
}
