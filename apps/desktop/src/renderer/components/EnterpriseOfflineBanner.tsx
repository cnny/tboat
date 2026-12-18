import React from 'react'
import { RefreshCw, WifiOff } from 'lucide-react'
import { useI18n } from '../i18n'

export interface EnterpriseOfflineBannerProps {
  retrying?: boolean
  offlineReason?: string | null
  onRetry: () => void
}

export function EnterpriseOfflineBanner({
  retrying = false,
  offlineReason,
  onRetry
}: EnterpriseOfflineBannerProps): React.JSX.Element {
  const { t } = useI18n()

  return (
    <div
      role="status"
      aria-live="polite"
      title={offlineReason || undefined}
      className="flex shrink-0 items-center justify-between gap-3 border-b border-amber-500/25 bg-amber-500/10 px-4 py-2 text-caption text-amber-900 dark:text-amber-200"
    >
      <div className="flex min-w-0 items-center gap-2">
        <WifiOff strokeWidth={1.75} className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
        <span className="truncate font-medium">
          {t('enterprise.offline.bannerMessage')}
        </span>
      </div>
      <button
        type="button"
        disabled={retrying}
        onClick={onRetry}
        className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-amber-500/35 bg-[var(--bg-canvas)]/80 px-2.5 text-micro font-medium text-amber-900 transition-colors hover:bg-[var(--bg-canvas)] disabled:opacity-50 dark:text-amber-200"
      >
        <RefreshCw strokeWidth={1.6} className={`size-3 ${retrying ? 'animate-spin' : ''}`} />
        <span>
          {retrying ? t('enterprise.offline.retryingBtn') : t('enterprise.offline.retryBtn')}
        </span>
      </button>
    </div>
  )
}
