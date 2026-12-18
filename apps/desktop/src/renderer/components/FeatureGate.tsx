import React, { useState } from 'react'
import { ArrowUpCircle, MessageSquare, RefreshCw, WifiOff } from 'lucide-react'
import type { FeatureAccessResult, FeatureRequirement, TboatFeatureId } from '@tboat/protocol'
import type { TboatAuthState } from '../../shared/types'
import { useI18n } from '../i18n'
import { useFeatureAccess } from '../hooks/useFeatureAccess'
import { InkStage } from './InkStage'

export interface FeatureUnavailableCardProps {
  access: FeatureAccessResult
  authState: TboatAuthState | null | undefined
  onRetryConnection?: () => Promise<void> | void
  onBackToLocalChat?: () => void
  secondaryAction?: {
    label: string
    onClick: () => void
  }
  compact?: boolean
}

export function FeatureUnavailableCard({
  access,
  authState,
  onRetryConnection,
  onBackToLocalChat,
  secondaryAction,
  compact = false
}: FeatureUnavailableCardProps): React.JSX.Element {
  const { t } = useI18n()
  const [retrying, setRetrying] = useState(false)

  const isOffline = access.reason === 'offline_degraded'
  const isLegacy = access.reason === 'legacy_server'
  const serverVersion = authState?.serverInfo?.serverVersion
    ? `v${authState.serverInfo.serverVersion.replace(/^v/i, '')}`
    : 'v1'
  const minVersion = access.minServerVersionHint
    ? `v${access.minServerVersionHint.replace(/^v/i, '')}`
    : 'v0.1.0'

  const handleRetry = async () => {
    setRetrying(true)
    try {
      if (onRetryConnection) {
        await onRetryConnection()
      } else {
        await window.tboat?.enterprise?.retryConnection?.()
      }
    } finally {
      setRetrying(false)
    }
  }

  const content = (
    <div
      className={`flex flex-col items-center text-center ${
        compact ? 'max-w-[400px] py-6 px-4' : 'ink-access-copy max-w-[480px]'
      }`}
    >
      <div
        className={`mb-4 flex items-center justify-center rounded-2xl border shadow-sm ${
          compact ? 'size-11' : 'size-14'
        } ${
          isOffline
            ? 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400'
            : 'border-[var(--border-control)] bg-[var(--bg-elevated)] text-[var(--accent-ink)]'
        }`}
      >
        {isOffline ? (
          <WifiOff strokeWidth={1.6} className={compact ? 'size-5' : 'size-6'} />
        ) : (
          <ArrowUpCircle strokeWidth={1.6} className={compact ? 'size-5' : 'size-6'} />
        )}
      </div>

      <h2
        className={`font-display font-semibold tracking-[-0.02em] text-[var(--ink-primary)] ${
          compact ? 'text-title-sm' : 'text-display'
        }`}
      >
        {isOffline ? t('enterprise.offline.cardTitle') : t('enterprise.capability.upgradeTitle')}
      </h2>

      <p className="mt-2 max-w-[46ch] text-body leading-relaxed text-[var(--ink-secondary)]">
        {isOffline
          ? t('enterprise.offline.cardDesc')
          : isLegacy
            ? t('enterprise.capability.legacyDesc')
            : t('enterprise.capability.upgradeDesc', { serverVersion, minVersion })}
      </p>

      {!isOffline && access.missingCapabilities.length > 0 && (
        <div className="mt-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-1 font-mono text-micro text-[var(--ink-muted)]">
          {t('enterprise.capability.missingList', {
            capabilities: access.missingCapabilities.join(', ')
          })}
        </div>
      )}

      <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
        {isOffline && (
          <button
            type="button"
            disabled={retrying}
            onClick={() => void handleRetry()}
            className="studio-press studio-primary inline-flex h-9 items-center gap-1.5 rounded-xl px-4 text-body-sm font-medium disabled:opacity-50"
          >
            <RefreshCw strokeWidth={1.6} className={`size-3.5 ${retrying ? 'animate-spin' : ''}`} />
            <span>
              {retrying ? t('enterprise.offline.retryingBtn') : t('enterprise.offline.retryBtn')}
            </span>
          </button>
        )}

        {onBackToLocalChat && (
          <button
            type="button"
            onClick={onBackToLocalChat}
            className="studio-action h-9 rounded-xl px-4 text-body-sm"
          >
            <MessageSquare strokeWidth={1.6} className="size-3.5" />
            <span>{t('enterprise.offline.backToLocalChat')}</span>
          </button>
        )}

        {secondaryAction && (
          <button
            type="button"
            onClick={secondaryAction.onClick}
            className="studio-action h-9 rounded-xl px-4 text-body-sm"
          >
            <span>{secondaryAction.label}</span>
          </button>
        )}
      </div>
    </div>
  )

  if (compact) {
    return (
      <div className="flex w-full items-center justify-center rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)]/70">
        {content}
      </div>
    )
  }

  return <InkStage>{content}</InkStage>
}

export interface FeatureGateProps {
  feature: TboatFeatureId | FeatureRequirement
  authState: TboatAuthState | null | undefined
  isPersonalSpace?: boolean
  fallback?: React.ReactNode | ((access: FeatureAccessResult) => React.ReactNode)
  onRetryConnection?: () => Promise<void> | void
  onBackToLocalChat?: () => void
  secondaryAction?: {
    label: string
    onClick: () => void
  }
  compact?: boolean
  children: React.ReactNode
}

export function FeatureGate({
  feature,
  authState,
  isPersonalSpace = false,
  fallback,
  onRetryConnection,
  onBackToLocalChat,
  secondaryAction,
  compact = false,
  children
}: FeatureGateProps): React.JSX.Element {
  const access = useFeatureAccess(feature, authState, { isPersonalSpace })

  if (access.enabled) {
    return <>{children}</>
  }

  if (fallback !== undefined) {
    return <>{typeof fallback === 'function' ? fallback(access) : fallback}</>
  }

  return (
    <FeatureUnavailableCard
      access={access}
      authState={authState}
      onRetryConnection={onRetryConnection}
      onBackToLocalChat={onBackToLocalChat}
      secondaryAction={secondaryAction}
      compact={compact}
    />
  )
}
