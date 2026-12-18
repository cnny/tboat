import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { agentName } from '@tboat/protocol'
import { agentEnabled, configuredAgents, hasManagedAccounts, isDedicatedProvider } from '../../shared/agents'
import {
  AlertCircle,
  AlertTriangle,
  Clock,
  Coins,
  Gauge,
  Loader2,
  RefreshCw,
  SlidersHorizontal
} from 'lucide-react'
import type {
  AgentAccountsState,
  AgentKind,
  EnabledAgents,
  AgentProvider,
  ProviderAccountsSnapshot,
  ProviderQuotaSnapshot,
  QuotaBucket,
  QuotaDisplayMode,
  QuotaExtraUsage,
  QuotaSummaryState,
  QuotaWindow
} from '../../shared/types'
import { useI18n } from '../i18n'
import { formatRelativeTime } from '../lib/utils'
import { QuotaAccountSwitcher } from './AccountSwitcherSection'
import { EngineIcon } from './BrandMark'
import { PortalPopover } from './Motion'
import { StudioSegmented } from './StudioControls'

export function hasQuotaDetails(kind: AgentKind, quota: QuotaSummaryState | null): boolean {
  const snapshot = quota?.providers[kind]
  return isDedicatedProvider(kind) || Boolean(snapshot?.source || hasQuotaMetrics(snapshot) || snapshot?.extraUsage)
}

function enabledQuotaProviders(enabled: EnabledAgents | undefined, quota: QuotaSummaryState | null): AgentKind[] {
  return configuredAgents(enabled).filter(kind => agentEnabled(enabled, kind) && hasQuotaDetails(kind, quota))
}

export function clampQuotaPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

export function getDisplayQuotaPercent(usedPercent: number, mode: QuotaDisplayMode): number {
  const used = clampQuotaPercent(usedPercent)
  return mode === 'remaining' ? 100 - used : used
}

export type QuotaSeverity = 'healthy' | 'warning' | 'urgent'

export function getQuotaSeverity(usedPercent: number): QuotaSeverity {
  const used = clampQuotaPercent(usedPercent)
  if (used >= 90) return 'urgent'
  if (used >= 80) return 'warning'
  return 'healthy'
}

function getSeverityDotClass(severity: QuotaSeverity): string {
  if (severity === 'urgent') return 'bg-rose-500'
  if (severity === 'warning') return 'bg-amber-500'
  return 'bg-emerald-500'
}

function getSeverityBarClass(severity: QuotaSeverity): string {
  if (severity === 'urgent') return 'bg-rose-500'
  if (severity === 'warning') return 'bg-amber-500'
  return 'bg-emerald-600 dark:bg-emerald-500'
}

function getSeverityTextClass(severity: QuotaSeverity, neutralHealthy = false): string {
  if (severity === 'urgent') return 'text-rose-600 dark:text-rose-400'
  if (severity === 'warning') return 'text-amber-600 dark:text-amber-400'
  return neutralHealthy ? 'text-[var(--ink-secondary)]' : 'text-[var(--ink-primary)]'
}

function getProviderShortName(provider: AgentKind): string {
  switch (provider) {
    case 'antigravity': return 'Agy'
    case 'claude': return 'Claude'
    case 'copilot': return 'Copilot'
    case 'kimi': return 'Kimi'
    default: return agentName(provider)
  }
}

function formatSourceLabel(source: ProviderQuotaSnapshot['source']): string | null {
  switch (source) {
    case 'rpc':
      return 'RPC'
    case 'oauth':
      return 'OAuth'
    case 'cli':
      return 'CLI'
    case 'live-session':
      return 'Live'
    default:
      return null
  }
}

function formatWindowShortTag(windowMinutes?: number | null): string {
  if (!windowMinutes || !Number.isFinite(windowMinutes) || windowMinutes <= 0) return ''
  if (windowMinutes >= 1440 && windowMinutes % 1440 === 0) {
    return `${Math.round(windowMinutes / 1440)}d`
  }
  if (windowMinutes >= 60 && windowMinutes % 60 === 0) {
    return `${Math.round(windowMinutes / 60)}h`
  }
  if (windowMinutes >= 1440) {
    return `${Math.round(windowMinutes / 1440)}d`
  }
  if (windowMinutes >= 60) {
    return `${Math.round(windowMinutes / 60)}h`
  }
  return `${Math.round(windowMinutes)}m`
}

function formatResetClock(resetsAt: number | null | undefined, intlLocale: string, now: number): string | null {
  if (!resetsAt || !Number.isFinite(resetsAt)) return null
  const date = new Date(resetsAt)
  if (Number.isNaN(date.getTime())) return null
  const diffMs = resetsAt - now
  if (diffMs > 24 * 60 * 60 * 1000) {
    return date.toLocaleString(intlLocale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    })
  }
  return date.toLocaleTimeString(intlLocale, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
}

function formatCurrencyOrCredits(
  amount: number,
  unit?: QuotaExtraUsage['unit'],
  currencyCode?: string | null,
  intlLocale?: string
): string {
  if (unit === 'currency' && currencyCode) {
    try {
      return new Intl.NumberFormat(intlLocale, {
        style: 'currency',
        currency: currencyCode,
        maximumFractionDigits: 2
      }).format(amount)
    } catch {
      return `${currencyCode} ${amount.toFixed(2)}`
    }
  }
  if (Number.isInteger(amount)) return String(amount)
  return amount.toFixed(2)
}

function getSummaryUsedPercent(snapshot: ProviderQuotaSnapshot | null | undefined): number | null {
  if (!snapshot) return null
  const overall = snapshot.buckets?.find(b => !b.disabled && (
    (snapshot.provider === 'qoder' && b.id === 'total') || (snapshot.provider === 'cursor' && b.id === 'plan')
  ))
  if (overall) return clampQuotaPercent(overall.usedPercent)
  const values: number[] = []
  if (snapshot.session && Number.isFinite(snapshot.session.usedPercent)) {
    values.push(clampQuotaPercent(snapshot.session.usedPercent))
  }
  if (snapshot.weekly && Number.isFinite(snapshot.weekly.usedPercent)) {
    values.push(clampQuotaPercent(snapshot.weekly.usedPercent))
  }
  // AGY selects its summary windows in the main process. Other model pools
  // have independent limits and must not override the selected windows.
  if (snapshot.provider !== 'antigravity' && snapshot.buckets?.length) {
    for (const bucket of snapshot.buckets) {
      if (!bucket.disabled && Number.isFinite(bucket.usedPercent)) {
        values.push(clampQuotaPercent(bucket.usedPercent))
      }
    }
  }
  if (values.length === 0) return snapshot.extraUsage?.spentPercent ?? null
  return Math.max(...values)
}

function quotaWindowSummary(snapshot: ProviderQuotaSnapshot | null | undefined, mode: QuotaDisplayMode) {
  const windows = [snapshot?.session, snapshot?.weekly].flatMap((window, index) => {
    if (!window) return []
    const tag = formatWindowShortTag(window.windowMinutes) || (index === 0 ? '5h' : '7d')
    return [{ label: window.label, text: `${tag} ${getDisplayQuotaPercent(window.usedPercent, mode)}%` }]
  })
  const label = windows[0]?.label
  return {
    label: label && windows.every(window => window.label === label) ? label : null,
    text: windows.map(window => window.text).join(' · ')
  }
}

function hasQuotaMetrics(snapshot: ProviderQuotaSnapshot | null | undefined): boolean {
  if (!snapshot) return false
  return Boolean(snapshot.session || snapshot.weekly || (snapshot.buckets && snapshot.buckets.length > 0))
}

function useResetCountdownFormatter() {
  const { t, intlLocale } = useI18n()
  return (resetsAt: number | null | undefined, now: number): { countdown: string | null; clock: string | null } => {
    if (!resetsAt || !Number.isFinite(resetsAt)) {
      return { countdown: null, clock: null }
    }
    const diffMs = resetsAt - now
    const clock = formatResetClock(resetsAt, intlLocale, now)
    if (diffMs <= 0) {
      return { countdown: t('quota.resetNow'), clock }
    }
    const totalMinutes = Math.ceil(diffMs / 60_000)
    if (totalMinutes < 60) {
      return { countdown: t('quota.resetInMinutes', { minutes: totalMinutes }), clock }
    }
    const totalHours = Math.floor(totalMinutes / 60)
    const remMinutes = totalMinutes % 60
    if (totalHours < 24) {
      const countdown =
        remMinutes > 0
          ? t('quota.resetInHoursMinutes', { hours: totalHours, minutes: remMinutes })
          : t('quota.resetInHours', { hours: totalHours })
      return { countdown, clock }
    }
    const days = Math.floor(totalHours / 24)
    const remHours = totalHours % 24
    const countdown =
      remHours > 0
        ? t('quota.resetInDaysHours', { days, hours: remHours })
        : t('quota.resetInDays', { days })
    return { countdown, clock }
  }
}

// ─── Reusable Quota Progress Bar Row ────────────────────────────────────────

function QuotaWindowBar({
  title,
  shortTag,
  window,
  displayMode,
  now
}: {
  title: string
  shortTag?: string
  window: QuotaWindow
  displayMode: QuotaDisplayMode
  now: number
}): React.JSX.Element {
  const { t } = useI18n()
  const formatReset = useResetCountdownFormatter()
  const severity = getQuotaSeverity(window.usedPercent)
  const shownPercent = getDisplayQuotaPercent(window.usedPercent, displayMode)
  const { countdown, clock } = formatReset(window.resetsAt, now)
  const tag = shortTag || formatWindowShortTag(window.windowMinutes)

  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-micro">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium text-[var(--ink-secondary)]">
            {window.label || title}
          </span>
          {tag && (
            <span className="studio-meta shrink-0 font-mono tabular-nums">
              {tag}
            </span>
          )}
        </div>
        <div className={`shrink-0 font-mono font-medium tabular-nums ${getSeverityTextClass(severity)}`}>
          {shownPercent}%
          <span className="ml-1 font-sans text-micro font-normal text-[var(--ink-muted)]">
            {displayMode === 'remaining' ? t('quota.mode.remainingShort') : t('quota.mode.usedShort')}
          </span>
        </div>
      </div>

      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]">
        <div
          className={`h-full rounded-full transition-[width] duration-200 ${getSeverityBarClass(severity)}`}
          style={{ width: `${shownPercent}%` }}
        />
      </div>

      {(countdown || window.resetDescription) && (
        <div className="flex items-center justify-between gap-2 text-micro text-[var(--ink-muted)] tabular-nums">
          <span className="inline-flex min-w-0 items-center gap-1 truncate">
            <Clock strokeWidth={1.5} className="size-2.5 shrink-0 opacity-80" />
            <span className="truncate">
              {countdown
                ? t('quota.resetsIn', { countdown })
                : window.resetDescription}
            </span>
          </span>
          {clock && <span className="shrink-0 font-mono opacity-85">{clock}</span>}
        </div>
      )}
    </div>
  )
}

function QuotaBucketRow({
  bucket,
  displayMode,
  now
}: {
  bucket: QuotaBucket
  displayMode: QuotaDisplayMode
  now: number
}): React.JSX.Element {
  const { t } = useI18n()
  const formatReset = useResetCountdownFormatter()
  const severity = getQuotaSeverity(bucket.usedPercent)
  const shownPercent = getDisplayQuotaPercent(bucket.usedPercent, displayMode)
  const { countdown, clock } = formatReset(bucket.resetsAt, now)

  return (
    <div
      className={`space-y-1 py-1.5 ${
        bucket.disabled ? 'opacity-55' : ''
      }`}
    >
      <div className="flex items-center justify-between gap-2 text-micro">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={`size-1.5 shrink-0 rounded-full ${
              bucket.disabled ? 'bg-[var(--ink-muted)]/50' : getSeverityDotClass(severity)
            }`}
          />
          <span className="truncate font-medium text-[var(--ink-primary)]" title={bucket.name}>
            {bucket.name}
          </span>
          {(bucket.windowName || bucket.group) && (
            <span className="shrink-0 truncate text-micro text-[var(--ink-muted)]">
              {bucket.windowName || bucket.group}
            </span>
          )}
        </div>
        {bucket.disabled ? (
          <span className="shrink-0 text-micro text-[var(--ink-muted)]">
            {t('quota.buckets.disabled')}
          </span>
        ) : (
          <span className={`shrink-0 font-mono font-medium tabular-nums ${getSeverityTextClass(severity)}`}>
            {shownPercent}%
          </span>
        )}
      </div>

      {!bucket.disabled && (
        <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]">
          <div
            className={`h-full rounded-full transition-[width] duration-200 ${getSeverityBarClass(severity)}`}
            style={{ width: `${shownPercent}%` }}
          />
        </div>
      )}

      {countdown && !bucket.disabled && (
        <div className="flex items-center justify-between gap-2 text-micro text-[var(--ink-muted)] tabular-nums">
          <span className="truncate">{t('quota.resetsIn', { countdown })}</span>
          {clock && <span className="shrink-0 font-mono opacity-85">{clock}</span>}
        </div>
      )}
    </div>
  )
}

function QuotaProgress({ percent, severity, compact = false }: {
  percent: number
  severity: QuotaSeverity
  compact?: boolean
}): React.JSX.Element {
  return (
    <span className={`block overflow-hidden rounded-full ${compact ? 'h-1 bg-[var(--border-hairline)]' : 'h-1.5 flex-1 bg-[var(--bg-subtle)]'}`}>
      <span
        className={`block h-full rounded-full transition-[width] duration-200 ${severity === 'healthy' ? 'bg-[var(--accent)]' : getSeverityBarClass(severity)}`}
        style={{ width: `${percent}%` }}
      />
    </span>
  )
}

function PopoverQuotaMeters({
  snapshot,
  displayMode,
  now
}: {
  snapshot: ProviderQuotaSnapshot
  displayMode: QuotaDisplayMode
  now: number
}): React.JSX.Element {
  const { t } = useI18n()
  const formatReset = useResetCountdownFormatter()
  const { provider, session, weekly, buckets } = snapshot
  // Antigravity's session and weekly windows are previews of its model pools.
  const showWindows = provider !== 'antigravity' || !buckets?.length

  if (provider === 'antigravity' && buckets?.length && buckets.every(b => b.group && b.windowMinutes)) {
    const groups = new Map<string, QuotaBucket[]>()
    for (const bucket of buckets) {
      const group = bucket.group!
      if (!groups.has(group)) groups.set(group, [])
      groups.get(group)!.push(bucket)
    }
    return (
      <div className="space-y-3">
        {Array.from(groups, ([group, limits]) => (
          <div key={group} className="space-y-1">
            <div className="truncate text-body-sm font-medium" title={group}>{group}</div>
            {limits.sort((a, b) => a.windowMinutes! - b.windowMinutes!).map(bucket => {
              const { countdown, clock } = formatReset(bucket.resetsAt, now)
              const reset = countdown ? t('quota.resetsIn', { countdown }) : ''
              const percent = getDisplayQuotaPercent(bucket.usedPercent, displayMode)
              const severity = getQuotaSeverity(bucket.usedPercent)
              return (
                <div key={bucket.id} className="flex items-center gap-2 text-caption tabular-nums" title={bucket.name}>
                  <span className="w-5 shrink-0 text-[var(--ink-muted)]">{formatWindowShortTag(bucket.windowMinutes)}</span>
                  {bucket.disabled ? (
                    <span className="text-[var(--ink-muted)]">{t('quota.buckets.disabled')}</span>
                  ) : (
                    <>
                      <QuotaProgress percent={percent} severity={severity} />
                      <span className={`w-9 text-end font-semibold ${getSeverityTextClass(severity)}`}>{percent}%</span>
                      <span className="w-[7.5rem] truncate text-end text-[var(--ink-muted)]" title={clock || reset}>
                        {reset}
                      </span>
                    </>
                  )}
                </div>
              )
            })}
          </div>
        ))}
      </div>
    )
  }

  function meter(key: string, label: string, tag: string, value: QuotaWindow | QuotaBucket) {
    const { countdown, clock } = formatReset(value.resetsAt, now)
    const reset = countdown
      ? t('quota.resetsIn', { countdown })
      : 'resetDescription' in value ? value.resetDescription : null
    const disabled = 'disabled' in value && value.disabled
    const severity = getQuotaSeverity(value.usedPercent)
    const percent = getDisplayQuotaPercent(value.usedPercent, displayMode)

    return (
      <div key={key} className="space-y-0.5">
        <div className="flex items-baseline gap-2 text-caption">
          <span className="min-w-0 truncate font-medium" title={label}>{label}</span>
          {tag && <span className="shrink-0 text-[var(--ink-muted)] tabular-nums">{tag}</span>}
          <span
            className="ms-auto truncate text-[var(--ink-muted)] tabular-nums"
            title={clock ?? reset ?? undefined}
          >
            {disabled ? t('quota.buckets.disabled') : reset}
          </span>
        </div>
        {!disabled && (
          <div className="flex items-center gap-3">
            <QuotaProgress percent={percent} severity={severity} />
            <span className={`w-11 text-end text-body font-semibold tabular-nums ${getSeverityTextClass(severity)}`}>
              {percent}%
            </span>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {showWindows && session && meter(
        'session', session.label || t('quota.window.session'), formatWindowShortTag(session.windowMinutes) || '5h', session
      )}
      {showWindows && weekly && meter(
        'weekly', weekly.label || t('quota.window.weekly'), formatWindowShortTag(weekly.windowMinutes) || '7d', weekly
      )}
      {buckets?.map(bucket => {
        const tag = formatWindowShortTag(bucket.windowMinutes) || bucket.windowName || bucket.group || ''
        const label = bucket.group && bucket.name === `${bucket.group} · ${tag}` ? bucket.group : bucket.name
        return meter(`pool-${bucket.id}`, label, tag, bucket)
      })}
    </div>
  )
}

// ─── Shared Provider Quota Card (Popover + ProvidersTab) ───────────────────

export interface ProviderQuotaCardProps {
  provider: AgentKind
  snapshot: ProviderQuotaSnapshot | null | undefined
  accountsSnapshot?: ProviderAccountsSnapshot | null
  displayMode: QuotaDisplayMode
  refreshing?: boolean
  switchingAccount?: boolean
  variant?: 'popover' | 'embedded'
  onRefresh?: (provider: AgentKind) => void
  onSelectAccount?: (provider: AgentProvider, accountId: string) => Promise<void>
  onOpenProvidersSettings?: () => void
}

export function ProviderQuotaCard({
  provider,
  snapshot,
  accountsSnapshot,
  displayMode,
  refreshing = false,
  switchingAccount = false,
  variant = 'popover',
  onRefresh,
  onSelectAccount,
  onOpenProvidersSettings
}: ProviderQuotaCardProps): React.JSX.Element {
  const { t, intlLocale } = useI18n()
  const [now, setNow] = useState(() => Date.now())
  const formatReset = useResetCountdownFormatter()

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const isFetching = refreshing || snapshot?.status === 'fetching'
  const hasMetrics = hasQuotaMetrics(snapshot)
  const sourceLabel = formatSourceLabel(snapshot?.source ?? null)
  const updatedIso = snapshot?.updatedAt ? new Date(snapshot.updatedAt).toISOString() : null
  const retryCountdown =
    snapshot?.retryAtMs && snapshot.retryAtMs > now
      ? formatReset(snapshot.retryAtMs, now).countdown
      : null

  const failureMessage = useMemo(() => {
    if (!snapshot) return null
    switch (snapshot.failureKind) {
      case 'missing-credentials':
        return t('quota.error.missingCredentials')
      case 'stale-token':
        return t('quota.error.staleToken')
      case 'cli-unavailable':
        return t('quota.error.cliUnavailable')
      case 'rate-limited':
        return retryCountdown
          ? t('quota.error.rateLimitedRetry', { countdown: retryCountdown })
          : t('quota.error.rateLimited')
      case 'usage-unavailable':
        return t('quota.error.usageUnavailable')
      default:
        return snapshot.error || null
    }
  }, [snapshot, retryCountdown, t])

  const showCredentialsCta =
    variant === 'popover' &&
    Boolean(onOpenProvidersSettings) &&
    (snapshot?.failureKind === 'missing-credentials' ||
      snapshot?.failureKind === 'stale-token' ||
      snapshot?.failureKind === 'cli-unavailable')

  const extraUsage = snapshot?.extraUsage
  const extraSpendPercent =
    extraUsage && extraUsage.spentPercent != null
      ? clampQuotaPercent(extraUsage.spentPercent)
      : extraUsage && extraUsage.spent != null && extraUsage.spendLimit && extraUsage.spendLimit > 0
        ? clampQuotaPercent((extraUsage.spent / extraUsage.spendLimit) * 100)
        : null

  const showSwitcher = variant === 'popover' && hasManagedAccounts(provider) &&
    !!accountsSnapshot && !!onSelectAccount && !!onOpenProvidersSettings
  const accountLabel = accountsSnapshot?.accounts.find(account => account.active)?.label || snapshot?.accountLabel
  const plan = snapshot?.planType

  return (
    <div className={variant === 'embedded' ? 'space-y-2.5 py-1' : 'space-y-4 px-5 py-4'}>
      {/* Header Row */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {variant === 'popover' ? (
            <div className="flex min-w-0 items-center gap-2" title={[agentName(provider), plan, sourceLabel].filter(Boolean).join(' · ')}>
              <EngineIcon kind={provider} size={21} />
              <span className="truncate text-title-sm font-semibold">{agentName(provider)}</span>
            </div>
          ) : (
            <>
              <Gauge strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
              <span className="text-caption font-medium text-[var(--ink-primary)]">
                {t('quota.card.sectionTitle')}
              </span>
              {plan && <span className="studio-meta font-medium text-[var(--ink-secondary)]">{plan}</span>}
              {sourceLabel && <span className="studio-meta font-mono">{sourceLabel}</span>}
            </>
          )}
          {!showSwitcher && accountLabel && (
            <span className="max-w-[140px] truncate text-micro text-[var(--ink-muted)]" title={accountLabel}>
              {accountLabel}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {updatedIso && (variant === 'embedded' || onRefresh) && (
            <span className="text-micro text-[var(--ink-muted)] tabular-nums">
              {formatRelativeTime(updatedIso)}
            </span>
          )}
          {onRefresh && (
            <button
              type="button"
              disabled={isFetching}
              onClick={() => onRefresh(provider)}
              title={t('quota.action.refreshProvider', { name: agentName(provider) })}
              aria-label={t('quota.action.refreshProvider', { name: agentName(provider) })}
              className="flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors duration-100 hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-45"
            >
              <RefreshCw strokeWidth={1.5} className={`size-3 ${isFetching ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>
      </div>

      {/* Stale Notice (shown alongside retained bars) */}
      {snapshot?.stale && hasMetrics && (
        <div className="flex items-start gap-1.5 text-micro text-amber-700 dark:text-amber-400">
          <AlertTriangle strokeWidth={1.5} className="mt-0.5 size-3 shrink-0" />
          <div className="min-w-0 flex-1 leading-snug">
            <span>{t('quota.status.stale')}</span>
            {failureMessage && <span className="ml-1 opacity-85">· {failureMessage}</span>}
          </div>
        </div>
      )}

      {/* Main Window Progress Bars */}
      {hasMetrics && variant === 'popover' && snapshot && (
        <PopoverQuotaMeters snapshot={snapshot} displayMode={displayMode} now={now} />
      )}
      {hasMetrics && variant === 'embedded' && (
        <div className="space-y-2.5">
          {snapshot?.session && (
            <QuotaWindowBar
              title={t('quota.window.session')}
              shortTag={formatWindowShortTag(snapshot.session.windowMinutes) || '5h'}
              window={snapshot.session}
              displayMode={displayMode}
              now={now}
            />
          )}
          {snapshot?.weekly && (
            <QuotaWindowBar
              title={t('quota.window.weekly')}
              shortTag={formatWindowShortTag(snapshot.weekly.windowMinutes) || '7d'}
              window={snapshot.weekly}
              displayMode={displayMode}
              now={now}
            />
          )}

          {/* Model pools and account limits */}
          {snapshot?.buckets && snapshot.buckets.length > 0 && (
            <div className="space-y-1.5 pt-0.5">
              {isDedicatedProvider(provider) && (
                <div className="flex items-center justify-between text-micro font-medium text-[var(--ink-muted)]">
                  <span>{t('quota.buckets.title')}</span>
                  <span className="font-mono tabular-nums">{snapshot.buckets.length}</span>
                </div>
              )}
              <div className="grid grid-cols-1 gap-1.5">
                {snapshot.buckets.map((bucket) => (
                  <QuotaBucketRow
                    key={bucket.id}
                    bucket={bucket}
                    displayMode={displayMode}
                    now={now}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Extra Usage / Credits Row */}
      {extraUsage && (
        <div className="space-y-1 border-t border-[var(--border-hairline)] pt-2 text-micro">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink-secondary)]">
              <Coins strokeWidth={1.5} className="size-3 text-[var(--ink-muted)]" />
              <span>{t('quota.extraUsage.title')}</span>
            </span>
            <span className="font-mono tabular-nums text-[var(--ink-primary)]">
              {extraUsage.spent != null && extraUsage.spendLimit != null
                ? `${formatCurrencyOrCredits(extraUsage.spent, extraUsage.unit, extraUsage.currencyCode, intlLocale)} / ${formatCurrencyOrCredits(extraUsage.spendLimit, extraUsage.unit, extraUsage.currencyCode, intlLocale)}`
                : extraUsage.balance != null
                  ? `${t('quota.extraUsage.balance')} ${formatCurrencyOrCredits(extraUsage.balance, extraUsage.unit, extraUsage.currencyCode, intlLocale)}`
                  : extraUsage.enabled
                    ? t('quota.extraUsage.enabled')
                    : t('quota.extraUsage.disabled')}
            </span>
          </div>
          {extraSpendPercent != null && (
            <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]">
              <div
                className={`h-full rounded-full ${getSeverityBarClass(getQuotaSeverity(extraSpendPercent))}`}
                style={{ width: `${extraSpendPercent}%` }}
              />
            </div>
          )}
          {!extraUsage.enabled && extraUsage.disabledReason && (
            <div className="text-micro text-[var(--ink-muted)]">{extraUsage.disabledReason}</div>
          )}
        </div>
      )}

      {/* Empty / Fetching / Error / Unavailable States (when no metrics cached) */}
      {!hasMetrics && !extraUsage && (
        <div className="flex flex-col gap-2 py-0.5">
          {isFetching ? (
            <div className="flex items-center gap-1.5 text-micro text-[var(--ink-muted)]">
              <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
              <span>{t('quota.status.fetching')}</span>
            </div>
          ) : snapshot?.status === 'error' || failureMessage ? (
            <div className="flex items-start gap-1.5 text-micro text-rose-700 dark:text-rose-300">
              <AlertCircle strokeWidth={1.5} className="mt-0.5 size-3 shrink-0" />
              <span className="min-w-0 flex-1 leading-snug">
                {failureMessage || t('quota.status.error')}
              </span>
            </div>
          ) : (
            <div className="text-micro text-[var(--ink-muted)]">
              {t('quota.status.unavailable')}
            </div>
          )}

          {showCredentialsCta && onOpenProvidersSettings && (
            <div>
              <button
                type="button"
                onClick={onOpenProvidersSettings}
                className="studio-action studio-action-sm"
              >
                <SlidersHorizontal strokeWidth={1.5} className="size-3" />
                <span>{t('quota.action.configureProvider')}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {showSwitcher && (
        <QuotaAccountSwitcher
          provider={provider}
          snapshot={accountsSnapshot}
          accountLabel={accountLabel}
          displayMode={displayMode}
          switching={switchingAccount}
          onSelectAccount={onSelectAccount}
          onOpenManageAccounts={onOpenProvidersSettings}
        />
      )}
    </div>
  )
}

// ─── StatusBar Compact Quota Pills ─────────────────────────────────────────

export interface QuotaStatusPillsProps {
  activeAgent?: AgentKind
  quota: QuotaSummaryState | null
  displayMode: QuotaDisplayMode
  enabledAgents?: EnabledAgents
  popoverOpen: boolean
  onTogglePopover: () => void
  triggerRef?: React.RefObject<HTMLButtonElement | null>
}

export function QuotaStatusPills({
  activeAgent,
  quota,
  displayMode,
  enabledAgents,
  popoverOpen,
  onTogglePopover,
  triggerRef
}: QuotaStatusPillsProps): React.JSX.Element | null {
  const { t, intlLocale } = useI18n()
  const activeProviders = enabledQuotaProviders(enabledAgents, quota)
  const [width, setWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    const resize = () => setWidth(window.innerWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])

  if (activeProviders.length === 0) return null

  const items = activeProviders.map((provider) => {
    const snap = quota?.providers?.[provider] ?? null
    const peak = getSummaryUsedPercent(snap)
    const severity: QuotaSeverity | null = peak !== null ? getQuotaSeverity(peak) : null
    const isInitialFetching = snap?.status === 'fetching' && peak === null

    const windows = quotaWindowSummary(snap, displayMode)
    let summary = windows.text
    if (!summary && peak !== null) {
      summary = `${getDisplayQuotaPercent(peak, displayMode)}%`
    } else if (!summary && snap?.extraUsage?.balance != null) {
      const { balance, unit, currencyCode } = snap.extraUsage
      summary = formatCurrencyOrCredits(balance, unit, currencyCode, intlLocale)
    }

    return {
      provider,
      snap,
      peak,
      severity,
      isInitialFetching,
      summary,
      label: provider === 'antigravity' ? windows.label : null
    }
  })

  const ready = items.filter(item => item.summary || item.isInitialFetching)
  const compact = ready.length > 2 || width < 900
  const capacity = Math.max(1, Math.floor((width * 0.4 - 30) / 70))
  if (ready.length > capacity) {
    const current = ready.findIndex(item => item.provider === activeAgent)
    if (current >= capacity) ready.unshift(...ready.splice(current, 1))
  }
  const visibleItems = ready.slice(0, capacity)
  const hiddenCount = ready.length - visibleItems.length
  const tooltip = [
    t('quota.statusBar.tooltip'),
    ...ready.map(item => [agentName(item.provider), item.label, item.summary].filter(Boolean).join(' '))
  ].join('\n')

  return (
    <button
      ref={triggerRef}
      type="button"
      onClick={onTogglePopover}
      aria-expanded={popoverOpen}
      aria-haspopup="dialog"
      title={tooltip}
      aria-label={tooltip}
      className={`flex h-[18px] shrink-0 items-center gap-2 rounded-[5px] px-1.5 text-micro tabular-nums transition-colors duration-100 ${
        popoverOpen
          ? 'bg-[var(--bg-active)] text-[var(--ink-primary)]'
          : 'hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
      }`}
    >
      {visibleItems.length > 0 ? (
        visibleItems.map((item, idx) => {
          const dotClass = item.snap?.stale
            ? item.severity && item.severity !== 'healthy'
              ? getSeverityDotClass(item.severity)
              : 'bg-amber-500'
            : item.severity
              ? getSeverityDotClass(item.severity)
              : 'bg-[var(--ink-muted)]/55'
          const textClass =
            item.severity && item.severity !== 'healthy'
              ? getSeverityTextClass(item.severity)
              : 'text-[var(--ink-secondary)]'

          return (
            <span key={item.provider} className="inline-flex items-center gap-1 whitespace-nowrap">
              {idx > 0 && <span className="mr-0.5 text-[var(--border-strong)]">|</span>}
              {item.isInitialFetching ? (
                <Loader2 strokeWidth={1.5} className="size-2.5 animate-spin text-[var(--ink-muted)]" />
              ) : (
                <span className={`size-1.5 shrink-0 rounded-full ${dotClass}`} />
              )}
              {compact ? <EngineIcon kind={item.provider} size={14} /> : (
                <span className="max-w-24 truncate text-[var(--ink-muted)]">{getProviderShortName(item.provider)}</span>
              )}
              <span className={`font-mono ${textClass}`}>
                {compact && item.peak !== null ? `${getDisplayQuotaPercent(item.peak, displayMode)}%` : item.summary || '…'}
              </span>
            </span>
          )
        })
      ) : (
        <span className="inline-flex items-center gap-1 text-[var(--ink-muted)]">
          <Gauge strokeWidth={1.5} className="size-3" />
          <span>{t('quota.statusBar.fallbackLabel')}</span>
        </span>
      )}
      {hiddenCount > 0 && <span>+{hiddenCount}</span>}
    </button>
  )
}

// ─── Floating Quota Popover (Anchored above StatusBar) ─────────────────────

export interface QuotaPopoverProps {
  open: boolean
  onClose: () => void
  activeAgent?: AgentKind
  quota: QuotaSummaryState | null
  accountsState?: AgentAccountsState | null
  switchingAccountFor?: Partial<Record<AgentProvider, boolean>>
  displayMode: QuotaDisplayMode
  enabledAgents?: EnabledAgents
  refreshingProviders?: Partial<Record<AgentKind | 'all', boolean>>
  onChangeDisplayMode: (mode: QuotaDisplayMode) => void
  onRefresh: (provider?: AgentKind) => void | Promise<void>
  onSelectAccount?: (provider: AgentProvider, accountId: string) => Promise<void>
  onOpenProvidersSettings: () => void
  anchorRef?: React.RefObject<HTMLElement | null>
}

export function QuotaPopover({
  open,
  onClose,
  anchorRef,
  onOpenProvidersSettings,
  ...props
}: QuotaPopoverProps): React.JSX.Element | null {
  const { t } = useI18n()
  const providers = enabledQuotaProviders(props.enabledAgents, props.quota)
  if (!providers.length) return null

  return (
    <PortalPopover
      open={open}
      onClose={onClose}
      anchorRef={anchorRef}
      fixedPosition={anchorRef ? undefined : { right: 12, bottom: 'calc(var(--chrome-statusbar-h) + 6px)' }}
      side="top"
      align="right"
      sideOffset={10}
      viewportMargin={10}
      role="dialog"
      ariaLabel={t('quota.popover.title')}
      className={`flex max-h-[calc(100vh-64px)] max-w-[calc(100vw-20px)] flex-col overflow-hidden rounded-xl text-[var(--ink-primary)] select-none ${
        providers.length > 1 ? 'w-[36rem]' : 'w-[23.5rem]'
      }`}
    >
      <QuotaPanel
        {...props}
        providers={providers}
        onOpenProvidersSettings={() => {
          onClose()
          onOpenProvidersSettings()
        }}
      />
    </PortalPopover>
  )
}

function QuotaPanel({
  providers,
  activeAgent,
  quota,
  accountsState,
  switchingAccountFor,
  displayMode,
  refreshingProviders,
  onChangeDisplayMode,
  onRefresh,
  onSelectAccount,
  onOpenProvidersSettings
}: Omit<QuotaPopoverProps, 'open' | 'onClose' | 'anchorRef' | 'enabledAgents'> & {
  providers: AgentKind[]
}): React.JSX.Element {
  const { t, intlLocale } = useI18n()
  const [viewed, setViewed] = useState(activeAgent)
  const provider = viewed && providers.includes(viewed) ? viewed : providers[0]!
  const selectedRef = useRef<HTMLButtonElement>(null)
  const multiple = providers.length > 1
  const isRefreshingAll = Boolean(refreshingProviders?.all) || providers.some(
    kind => refreshingProviders?.[kind] || quota?.providers[kind]?.status === 'fetching'
  )
  const updatedAt = multiple ? quota?.updatedAt : quota?.providers[provider]?.updatedAt
  const updated = updatedAt
    ? t('quota.popover.updatedAt', { time: formatRelativeTime(new Date(updatedAt).toISOString()) })
    : null
  const refreshLabel = multiple ? t('quota.action.refreshAll') : t('quota.action.refreshProvider', { name: agentName(provider) })

  useLayoutEffect(() => {
    selectedRef.current?.scrollIntoView({ block: 'nearest' })
  }, [provider])

  return (
    <>
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-4 py-2.5">
        <h2 className="truncate text-title-sm font-semibold">{t('quota.popover.title')}</h2>
        <div role="group" aria-label={t('quota.mode.ariaLabel')} className="flex">
          <StudioSegmented<QuotaDisplayMode>
            value={displayMode}
            onChange={onChangeDisplayMode}
            options={[
              { value: 'used', label: t('quota.mode.used') },
              { value: 'remaining', label: t('quota.mode.remaining') }
            ]}
          />
        </div>
      </div>

      <div className={`flex min-h-0 ${multiple ? 'h-[min(21.5rem,58vh)]' : 'max-h-[65vh]'}`}>
        {multiple && (
          <div className="w-[11.75rem] shrink-0 space-y-1 overflow-y-auto overscroll-contain border-e border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-2">
            {providers.map(kind => {
              const snapshot = quota?.providers[kind]
              const selected = kind === provider
              const used = getSummaryUsedPercent(snapshot)
              const windows = kind === 'antigravity' ? quotaWindowSummary(snapshot, displayMode) : null
              const percent = used != null ? getDisplayQuotaPercent(used, displayMode) : null
              const severity = used != null ? getQuotaSeverity(used) : null
              const extra = snapshot?.extraUsage
              const balance = extra?.balance != null
                ? formatCurrencyOrCredits(extra.balance, extra.unit, extra.currencyCode, intlLocale)
                : null
              const fetching = snapshot?.status === 'fetching' || refreshingProviders?.[kind] || refreshingProviders?.all
              return (
                <button
                  key={kind}
                  ref={selected ? selectedRef : undefined}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setViewed(kind)}
                  title={agentName(kind)}
                  className={`flex min-h-12 w-full scroll-m-2 items-center gap-2 rounded-lg px-2 py-2 text-start transition-colors ${
                    selected
                      ? 'bg-[var(--bg-active)] text-[var(--ink-primary)]'
                      : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <EngineIcon kind={kind} size={18} />
                  <span className={`min-w-0 flex-1 ${windows?.text ? 'space-y-0.5' : 'space-y-1.5'}`}>
                    <span className="flex items-center justify-between gap-1.5">
                      <span className={`truncate text-body-sm ${selected ? 'font-semibold' : 'font-medium'}`}>
                        {agentName(kind)}
                      </span>
                      {fetching ? (
                        <Loader2 aria-label={t('quota.status.fetching')} className="size-3.5 shrink-0 animate-spin" />
                      ) : snapshot?.stale || snapshot?.status === 'error' ? (
                        <AlertTriangle
                          aria-label={t(snapshot.stale ? 'quota.status.stale' : 'quota.status.error')}
                          className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                        />
                      ) : percent == null && !balance ? <span className="text-[var(--ink-muted)]">—</span> : null}
                      {!windows?.text && percent != null && severity && (
                        <span className={`shrink-0 text-caption font-medium tabular-nums ${getSeverityTextClass(severity)}`}>
                          {percent}%
                        </span>
                      )}
                    </span>
                    {windows?.text ? (
                      <span className="block text-micro tabular-nums">
                        {windows.label && <span className="block truncate text-[var(--ink-muted)]" title={windows.label}>{windows.label}</span>}
                        <span className={`block font-medium ${severity ? getSeverityTextClass(severity) : ''}`}>{windows.text}</span>
                      </span>
                    ) : percent != null && severity ? (
                      <QuotaProgress percent={percent} severity={severity} compact />
                    ) : balance && (
                      <span className="block truncate text-caption text-[var(--ink-muted)] tabular-nums" title={balance}>{balance}</span>
                    )}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        <div key={provider} className="min-w-0 flex-1 overflow-y-auto overscroll-contain select-text">
          <ProviderQuotaCard
            provider={provider}
            snapshot={quota?.providers[provider]}
            accountsSnapshot={hasManagedAccounts(provider) ? accountsState?.providers[provider] : undefined}
            displayMode={displayMode}
            refreshing={Boolean(refreshingProviders?.[provider] || refreshingProviders?.all)}
            switchingAccount={hasManagedAccounts(provider) && switchingAccountFor?.[provider]}
            variant="popover"
            onRefresh={multiple ? onRefresh : undefined}
            onSelectAccount={onSelectAccount}
            onOpenProvidersSettings={onOpenProvidersSettings}
          />
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-hairline)] px-2.5 py-1.5">
        <button
          type="button"
          disabled={isRefreshingAll}
          onClick={() => void onRefresh(multiple ? undefined : provider)}
          title={multiple && updated ? updated : refreshLabel}
          aria-label={refreshLabel}
          className="studio-action min-w-0 text-[var(--ink-muted)]"
        >
          <RefreshCw strokeWidth={1.6} className={`size-3.5 shrink-0 ${isRefreshingAll ? 'animate-spin' : ''}`} />
          <span className="truncate tabular-nums">
            {multiple ? refreshLabel : updated ?? refreshLabel}
          </span>
        </button>
        <button type="button" onClick={onOpenProvidersSettings} className="studio-action shrink-0">
          <SlidersHorizontal strokeWidth={1.6} className="size-3.5" />
          {t('quota.popover.manageProviders')}
        </button>
      </div>
    </>
  )
}
