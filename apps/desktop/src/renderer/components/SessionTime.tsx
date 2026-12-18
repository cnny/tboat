import React, { useEffect, useReducer } from 'react'
import { useI18n } from '../i18n'
import { formatDateTime, formatRelativeTime } from '../lib/utils'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

export function SessionTime({ at }: { at?: string | null }): React.JSX.Element {
  const { locale, t } = useI18n()
  const [, refresh] = useReducer(n => n + 1, 0)
  const date = at ? new Date(at) : null
  const now = new Date()
  const age = date ? Math.max(0, now.getTime() - date.getTime()) : Infinity
  const unit = age < HOUR ? MINUTE : HOUR
  const nextChange = date && age < 24 * HOUR
    ? date.getTime() + (Math.floor(age / unit) + 1) * unit
    : null

  useEffect(() => {
    if (nextChange === null) return
    const timer = window.setTimeout(refresh, nextChange - Date.now())
    return () => window.clearTimeout(timer)
  }, [nextChange])

  const className = 'shrink-0 text-micro font-normal tabular-nums text-[var(--ink-muted)]'
  if (!at || !date) return <span className={className}>—</span>
  const label = age < 24 * HOUR
    ? age < MINUTE ? t('time.justNow') : formatRelativeTime(at)
    : date.toLocaleDateString(locale, {
        year: date.getFullYear() !== now.getFullYear() ? '2-digit' : undefined,
        month: '2-digit',
        day: '2-digit'
      })
  return <time className={className} dateTime={at} title={formatDateTime(at)}>{label}</time>
}
