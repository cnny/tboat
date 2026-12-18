import { useEffect, useState } from 'react'
import { Building2, CircleUserRound } from 'lucide-react'
import type { Requirement } from '@tboat/protocol'
import { ProfileRequirements } from './ProfileRequirements'
import { getServerStorageKey } from '../../../shared/enterprise-urls'
import type { TboatAuthState } from '../../../shared/types'
import { useI18n } from '../../i18n'
import { enterpriseApi, getRoleLabel } from '../../lib/utils'
import { AccountAvatar } from '../AccountAvatar'
import { StudioSectionHeader } from '../StudioControls'

interface UsageDay {
  day: string
  total: number | null
  executions: number
  missing: number
}

// The API returns a continuous Shanghai calendar. Keep these date-only labels in UTC
// so a different desktop timezone cannot shift a cell into the previous day.
function TokenCalendar({ days }: { days: UsageDay[] }) {
  const { t, intlLocale } = useI18n()
  const [selected, setSelected] = useState(days.length - 1)
  const current = days[selected]
  const firstDate = new Date(days[0].day)
  const firstWeekday = (firstDate.getUTCDay() + 6) % 7
  const peak = Math.max(...days.map(d => d.total ?? 0))
  const month = new Intl.DateTimeFormat(intlLocale, { month: 'short', timeZone: 'UTC' })
  const weekday = new Intl.DateTimeFormat(intlLocale, { weekday: 'short', timeZone: 'UTC' })
  const date = new Intl.DateTimeFormat(intlLocale, { dateStyle: 'medium', timeZone: 'UTC' })
  const value = current.total == null ? '—' : current.total.toLocaleString(intlLocale)
  const details = [
    date.format(new Date(current.day)),
    `${value} Token`,
    current.missing ? t('enterpriseModal.usage.missing', { count: current.missing }) : ''
  ].filter(Boolean).join(' · ')

  return (
    <div className="profile-calendar">
      <div
        className="token-grid"
        role="slider"
        tabIndex={0}
        aria-label={t('settings.profile.usage')}
        aria-valuemin={1}
        aria-valuemax={days.length}
        aria-valuenow={selected + 1}
        aria-valuetext={details}
        onKeyDown={event => {
          const moves: Record<string, number> = {
            ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1,
            Home: -days.length, End: days.length
          }
          if (moves[event.key] == null) return
          event.preventDefault()
          setSelected(index => Math.min(days.length - 1, Math.max(0, index + moves[event.key])))
        }}
      >
        {[0, 2, 4].map(row => (
          <span className="token-weekday" key={row} style={{ gridRow: row + 2, gridColumn: 1 }}>
            {weekday.format(firstDate.getTime() + (row - firstWeekday) * 86400000)}
          </span>
        ))}
        {days.map(({ day }, index) => {
          const column = 2 + Math.floor((index + firstWeekday) / 7)
          if (!day.endsWith('-01') || column > 52) return null
          return (
            <span className="token-month" key={day} style={{ gridRow: 1, gridColumn: `${column} / span 3` }}>
              {month.format(new Date(day))}
            </span>
          )
        })}
        {days.map(({ day, total }, index) => {
          const position = index + firstWeekday
          const level = total == null ? 'missing' : total === 0 ? 0 : Math.ceil(4 * Math.sqrt(total / peak))
          return (
            <span
              key={day}
              data-level={level}
              data-selected={index === selected}
              style={{ gridRow: 2 + position % 7, gridColumn: 2 + Math.floor(position / 7) }}
              onPointerEnter={() => setSelected(index)}
            />
          )
        })}
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-caption text-[var(--ink-muted)]">
        <span className="tabular-nums">{details}</span>
        <div className="flex items-center gap-1 text-micro">
          {t('settings.profile.less')}
          {[0, 1, 2, 3, 4].map(level => <span key={level} data-level={level} className="size-2.5" />)}
          {t('settings.profile.more')}
        </div>
      </div>
    </div>
  )
}

function TokenStats({ days }: { days: UsageDay[] }) {
  const { t, intlLocale } = useI18n()
  const month = days[days.length - 1].day.slice(0, 7)
  const total = (period: UsageDay[]) => {
    if (period.some(day => day.executions) && !period.some(day => day.executions && day.total != null)) return '—'
    return period.reduce((sum, day) => sum + (day.total ?? 0), 0).toLocaleString(intlLocale)
  }
  const metrics = [
    [t('settings.profile.total'), total(days)],
    [t('settings.profile.month'), total(days.filter(day => day.day.startsWith(month)))],
    [t('settings.profile.activeDays'), days.filter(day => day.executions > 0).length.toLocaleString(intlLocale)],
    [t('settings.profile.executions'), days.reduce((sum, day) => sum + day.executions, 0).toLocaleString(intlLocale)]
  ]

  return (
    <>
      <dl className="profile-counts profile-usage mt-2">
        {metrics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
      <TokenCalendar days={days} />
    </>
  )
}

function ProfileUsage({ teamId }: { teamId: string }) {
  const { t, intlLocale } = useI18n()
  const [days, setDays] = useState<UsageDay[] | null>()
  const missing = days?.reduce((sum, day) => sum + day.missing, 0) ?? 0

  useEffect(() => {
    let active = true
    const team = `/api/v1/teams/${encodeURIComponent(teamId)}`
    void enterpriseApi<{ days: UsageDay[] }>('GET', `${team}/usage/me/daily`)
      .then(result => { if (active) setDays(result.days) })
      .catch(() => { if (active) setDays(null) })
    return () => { active = false }
  }, [teamId])

  return (
    <>
      <div className="profile-heading">
        <StudioSectionHeader title={t('settings.profile.usage')} />
        <span>
          {t('settings.profile.period')} · UTC+8
          {missing > 0 && ` · ${t('enterpriseModal.usage.missing', { count: missing.toLocaleString(intlLocale) })}`}
        </span>
      </div>
      {days ? <TokenStats days={days} /> : <p>{days === null ? t('settings.profile.unavailable') : '…'}</p>}
    </>
  )
}

export function ProfileTab({ authState, onOpenEnterprise, onOpenRequirement }: {
  onOpenRequirement?: (req: Requirement, stageId?: string) => void
  authState: TboatAuthState | null
  onOpenEnterprise: () => void
}) {
  const { t } = useI18n()
  if (!authState?.authenticated || !authState.user) {
    return (
      <div className="flex flex-col items-center gap-4 py-16 text-body-sm text-[var(--ink-secondary)]">
        <CircleUserRound size={40} strokeWidth={1.25} />
        <p>{t('settings.profile.signInHint')}</p>
        <button type="button" className="studio-action studio-action-accent" onClick={onOpenEnterprise}>
          {t('sidebar.connectEnterprise')}
        </button>
      </div>
    )
  }
  const { user, activeTeamId, teams, serverUrl } = authState
  const team = teams.find(team => team.id === activeTeamId)

  return (
    <div className="profile-page text-caption text-[var(--ink-muted)]">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 py-2">
        <AccountAvatar user={user} className="size-14 text-kpi" />
        <div className="min-w-0 flex-1 basis-40">
          <h2 className="truncate text-kpi font-semibold text-[var(--ink-primary)]" title={user.displayName}>{user.displayName}</h2>
          <p className="mt-1 truncate text-body-sm" title={user.email}>{user.email}</p>
        </div>
        {team && (
          <div className="flex min-w-0 max-w-full items-center gap-2 text-body-sm">
            <Building2 className="size-4 shrink-0" strokeWidth={1.5} />
            <span className="truncate font-medium text-[var(--ink-primary)]" title={team.name}>{team.name}</span>
            <span className="shrink-0">· {getRoleLabel(team.role)}</span>
          </div>
        )}
      </div>
      {activeTeamId ? (
        <div key={`${getServerStorageKey(serverUrl)}:${user.id}:${activeTeamId}`}>
          <ProfileUsage teamId={activeTeamId} />
          <ProfileRequirements teamId={activeTeamId} userId={user.id} onOpenRequirement={onOpenRequirement} />
        </div>
      ) : (
        <button type="button" className="studio-action" onClick={onOpenEnterprise}>{t('sidebar.manageEnterprise')}</button>
      )}
    </div>
  )
}
