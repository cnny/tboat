import { useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, ChevronDown, X } from 'lucide-react'
import {
  getUnfinishedDependencies, isStageAssignedToUser, orderStages,
  type Requirement, type RequirementBoardStatus
} from '@tboat/protocol'
import { useI18n } from '../../i18n'
import { enterpriseApi, getPriorityMeta } from '../../lib/utils'
import { getReviewRequests } from '../ReviewRequests'
import { StudioSectionHeader, StudioSegmented } from '../StudioControls'

type OpenRequirement = (req: Requirement, stageId?: string) => void
type StageGroup = 'ready' | 'waiting' | 'active' | 'blocked' | 'done'
type Filter = { kind: 'board'; value: RequirementBoardStatus } | { kind: 'stage'; value: StageGroup }

const boardGroups: RequirementBoardStatus[] = ['done', 'in_progress', 'todo', 'blocked', 'canceled']
const stageGroups: StageGroup[] = ['blocked', 'active', 'ready', 'waiting', 'done']
const priority = { urgent: 0, high: 1, medium: 2, low: 3 }

function progressFor(req: Requirement, userId: string) {
  const stages = orderStages(req.stages)
  const assigned = stages.flatMap(stage => {
    if (req.boardStatus === 'canceled' || stage.status === 'skipped' || !isStageAssignedToUser(stage, userId)) return []
    const pending = stage.status === 'pending' ? getUnfinishedDependencies(stages, stage.id) : []
    const group: StageGroup = stage.status === 'pending'
      ? pending.length ? 'waiting' : 'ready'
      : stage.status
    return [{ stage, group, pending }]
  })
  const review = getReviewRequests(req, userId)[0]
  const completed = stages.filter(stage => stage.status === 'done').length
  const total = stages.filter(stage => stage.status !== 'skipped').length
  const rank = review ? -1 : req.boardStatus === 'canceled' ? stageGroups.length + 1 :
    Math.min(stageGroups.length, ...assigned.map(item => stageGroups.indexOf(item.group)))
  return { req, assigned, review, completed, total, rank }
}

function DetailList({ items, filter, onReset }: {
  items: React.ReactNode[]
  filter?: string
  onReset: () => void
}) {
  const { t, intlLocale } = useI18n()
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="mt-5">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 className="text-body-sm font-medium text-[var(--ink-primary)]">
          {t('settings.profile.details')} <span className="ml-1 text-caption text-[var(--ink-muted)]">{items.length.toLocaleString(intlLocale)}</span>
        </h3>
        {filter && (
          <button className="studio-action studio-action-accent" onClick={onReset} title={t('req.board.clearFilters')}>
            {filter}<X className="size-3" />
          </button>
        )}
      </div>
      {expanded ? items : items.slice(0, 5)}
      {items.length > 5 && (
        <button className="studio-action mt-2" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
          {expanded ? t('req.card.collapseContent') : t('settings.profile.showAll')}
          <ChevronDown className={`size-3.5 ${expanded ? 'rotate-180' : ''}`} />
        </button>
      )}
    </div>
  )
}

function RequirementRow({ req, stageId, onOpen, detail, children }: {
  req: Requirement
  stageId?: string
  onOpen?: OpenRequirement
  detail: string
  children: React.ReactNode
}) {
  const meta = getPriorityMeta(req.priority)
  const Row = onOpen ? 'button' : 'div'
  return (
    <Row className="profile-req-row" onClick={onOpen && (() => onOpen(req, stageId))}>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="shrink-0 text-micro">{req.code}</span>
          <span className="truncate text-body-sm font-medium text-[var(--ink-primary)]" title={req.title}>{req.title}</span>
          <span className={`shrink-0 rounded px-1.5 text-micro ${meta.tone}`}>{meta.label}</span>
        </div>
        <div className="mt-1 truncate" title={detail}>{detail}</div>
      </div>
      {children}
      {onOpen && <ArrowUpRight className="size-3.5 shrink-0" strokeWidth={1.5} />}
    </Row>
  )
}

function Progress({ requirements, userId, onOpen }: {
  requirements: Requirement[]
  userId: string
  onOpen?: OpenRequirement
}) {
  const { t, intlLocale } = useI18n()
  const [filter, setFilter] = useState<Filter>()
  const rows = useMemo(() => requirements.map(req => progressFor(req, userId)).sort((a, b) => {
    return a.rank - b.rank || priority[a.req.priority] - priority[b.req.priority] ||
      b.req.updatedAt.localeCompare(a.req.updatedAt)
  }), [requirements, userId])
  const stages = rows.flatMap(row => row.assigned)
  const counts = boardGroups.map(value => ({
    value, count: rows.filter(row => row.req.boardStatus === value).length
  }))
  const eligible = rows.filter(row => row.req.boardStatus !== 'canceled').length
  const done = rows.filter(row => row.req.boardStatus === 'done').length
  const rate = eligible ? (done / eligible).toLocaleString(intlLocale, { style: 'percent' }) : '—'
  let offset = 0
  const arcs = counts.filter(item => item.count && item.value !== 'canceled').map(({ value, count }) => {
    const start = offset
    offset += count * 100 / eligible
    return `var(--req-${value}) ${start}% ${offset}%`
  })
  const stageLabel = (group: StageGroup) => group === 'ready' || group === 'waiting'
    ? t(`settings.profile.${group}`) : t(`req.stageStatus.${group}`)
  const filterName = filter?.kind === 'stage'
    ? `${t('settings.profile.stages')} · ${stageLabel(filter.value)}`
    : filter && t(`req.boardStatus.${filter.value}`)
  const filtered = rows.filter(({ req, assigned }) => !filter || (filter.kind === 'board'
    ? req.boardStatus === filter.value : assigned.some(item => item.group === filter.value)))
  const clear = () => setFilter(undefined)

  return (
    <>
      <div className="profile-progress">
        <div className="profile-board">
          <div className="profile-ring" style={{ background: arcs.length ? `conic-gradient(${arcs.join(',')})` : undefined }}>
            <div><strong>{rate}</strong>{t('settings.profile.rate')}</div>
          </div>
          <div className="min-w-0 flex-1">
            {counts.map(({ value, count }) => {
              const selected = filter?.kind === 'board' && filter.value === value
              return (
                <button key={value} className="profile-breakdown" disabled={!count} aria-pressed={selected}
                  onClick={() => setFilter(selected ? undefined : { kind: 'board', value })}>
                  <span className="size-2 rounded-full" style={{ background: `var(--req-${value})` }} />
                  <span className="flex-1">{t(`req.boardStatus.${value}`)}</span>
                  <b>{count.toLocaleString(intlLocale)}</b>
                </button>
              )
            })}
          </div>
        </div>
        <div>
          <div className="mb-1 flex items-center justify-between gap-2 px-1.5 font-medium text-[var(--ink-primary)]">
            {t('settings.profile.stages')}
            <span className="tabular-nums">{stages.length.toLocaleString(intlLocale)}</span>
          </div>
          {stageGroups.map(value => {
            const count = stages.filter(item => item.group === value).length
            const selected = filter?.kind === 'stage' && filter.value === value
            return (
              <button key={value} className="profile-breakdown" disabled={!count} aria-pressed={selected}
                onClick={() => setFilter(selected ? undefined : { kind: 'stage', value })}>
                <span className="w-1/3">{stageLabel(value)}</span>
                <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--bg-active)]">
                  <span className="block h-full rounded-full" style={{
                    background: `var(--req-${value})`, width: `${count * 100 / (stages.length || 1)}%`
                  }} />
                </span>
                <b>{count.toLocaleString(intlLocale)}</b>
              </button>
            )
          })}
        </div>
      </div>
      <p className="mt-2 text-micro">{t('settings.profile.exclusions')}</p>
      <DetailList key={filterName} filter={filterName} onReset={clear} items={filtered.map(row => {
        const { req, assigned, review, completed, total } = row
        const matches = filter?.kind === 'stage' ? assigned.filter(item => item.group === filter.value) : assigned
        const detail = matches.map(({ stage, group, pending }) => [
          stage.name, stageLabel(group), stage.blockedReason || pending.map(s => s.name).join(' / ')
        ].filter(Boolean).join(' · ')).join('  /  ')
        const reviewLabel = review ? t('req.boardStatus.review') : ''
        return (
          <RequirementRow key={req.id} req={req} onOpen={onOpen}
            stageId={filter?.kind === 'stage' ? matches[0].stage.id : review?.fromStageId}
            detail={[reviewLabel, detail || req.canceledReason || t(`req.boardStatus.${req.boardStatus}`)].filter(Boolean).join(' · ')}>
            <span className="text-right">
              <span className="flex items-center justify-end gap-1.5">
                <span className="size-1.5 rounded-full" style={{ background: `var(--req-${req.boardStatus})` }} />
                {t(`req.boardStatus.${req.boardStatus}`)}
              </span>
              {total > 0 && <span className="mt-1 block text-micro">{t('req.inspector.progress')} {completed}/{total}</span>}
            </span>
          </RequirementRow>
        )
      })} />
    </>
  )
}

interface Activity {
  requirementId: string
  submissions: number
  tokens: number | null
  missing: number
}

interface Week {
  start: string
  end: string
  items: Activity[]
}

function summarize(items: Activity[]) {
  return {
    submissions: items.reduce((sum, item) => sum + item.submissions, 0),
    tokens: items.some(item => item.tokens != null) ? items.reduce((sum, item) => sum + (item.tokens ?? 0), 0) : null,
    missing: items.reduce((sum, item) => sum + item.missing, 0)
  }
}

function Deliveries({ requirements, weeks, onOpen }: {
  requirements: Requirement[]
  weeks: Week[]
  onOpen?: OpenRequirement
}) {
  const { t, intlLocale } = useI18n()
  const [selected, setSelected] = useState<number>()
  const date = new Intl.DateTimeFormat(intlLocale, { month: 'numeric', day: 'numeric', timeZone: 'UTC' })
  const byId = new Map(requirements.map(req => [req.id, req]))
  const periods = weeks.map(({ start, end, items }) => {
    const mine = items.filter(item => byId.has(item.requirementId))
    return {
      start: date.format(new Date(start)), end: date.format(new Date(end)),
      items: mine, count: summarize(mine).submissions
    }
  })
  const peak = Math.max(1, ...periods.map(period => period.count))
  const range = selected === undefined ? periods : [periods[selected]]
  const items = range.flatMap(period => period.items)
  const grouped = new Map<string, Activity[]>()
  for (const item of items) {
    const group = grouped.get(item.requirementId) ?? []
    group.push(item)
    grouped.set(item.requirementId, group)
  }
  const rows = [...grouped].map(([id, entries]) => ({ req: byId.get(id)!, ...summarize(entries) }))
    .sort((a, b) => b.submissions - a.submissions || (b.tokens ?? 0) - (a.tokens ?? 0))
  const { submissions, missing, tokens } = summarize(items)
  const periodLabel = `${range[0].start} – ${range[range.length - 1].end}`
  const amount = (value: number | null) => value?.toLocaleString(intlLocale) ?? '—'

  return (
    <>
      <dl className="profile-counts profile-activity">
        <div><dt>{t('settings.profile.submissions')}</dt><dd>{amount(submissions)}</dd></div>
        <div><dt>{t('settings.profile.delivered')}</dt><dd>{amount(rows.filter(row => row.submissions > 0).length)}</dd></div>
        <div><dt>{t('settings.profile.linkedTokens')}</dt><dd>{amount(tokens)}</dd></div>
      </dl>
      <div className="profile-trend" role="group" aria-label={t('settings.profile.submissions')}>
        {periods.map(({ start, end, count }, index) => (
          <button key={start} type="button" aria-pressed={selected === index}
            title={`${start} – ${end} · ${t('settings.profile.submissions')} ${amount(count)}`}
            onClick={() => setSelected(selected === index ? undefined : index)}>
            <span>{amount(count)}</span>
            <span className="profile-week" style={{ height: `${Math.max(2, 58 * count / peak)}px` }} />
            <span>{start}</span>
          </button>
        ))}
      </div>
      <div className="mt-2 flex flex-wrap justify-between gap-1 text-micro">
        <span>{periodLabel} · UTC+8 · {t('settings.profile.weekly')}</span>
        {missing > 0 && <span>{t('enterpriseModal.usage.missing', { count: amount(missing) })}</span>}
      </div>
      <DetailList key={periodLabel} filter={selected === undefined ? undefined : periodLabel} onReset={() => setSelected(undefined)}
        items={rows.map(({ req, submissions, tokens, missing }) => (
          <RequirementRow key={req.id} req={req} onOpen={onOpen}
            detail={[t(`req.boardStatus.${req.boardStatus}`), missing && t('enterpriseModal.usage.missing', { count: amount(missing) })].filter(Boolean).join(' · ')}>
            <div className="text-right">
              <span className="text-[var(--ink-primary)]">{t('settings.profile.submissions')} {amount(submissions)}</span>
              <div className="mt-1">{amount(tokens)} Token</div>
            </div>
          </RequirementRow>
        ))} />
      {!rows.length && <p className="py-4 text-center">{t('settings.profile.noActivity')}</p>}
    </>
  )
}

export function ProfileRequirements({ teamId, userId, onOpenRequirement }: {
  teamId: string
  userId: string
  onOpenRequirement?: OpenRequirement
}) {
  const { t, intlLocale } = useI18n()
  const [tab, setTab] = useState<'progress' | 'deliveries'>('progress')
  const [requirements, setRequirements] = useState<Requirement[] | null>()
  const [weeks, setWeeks] = useState<Week[] | null>()
  const team = `/api/v1/teams/${encodeURIComponent(teamId)}`

  useEffect(() => {
    let active = true
    void enterpriseApi<{ requirements: Requirement[] }>('GET', `${team}/requirements?mine=true`)
      .then(result => { if (active) setRequirements(result.requirements) })
      .catch(() => { if (active) setRequirements(null) })
    return () => { active = false }
  }, [team])

  useEffect(() => {
    if (tab !== 'deliveries') return
    let active = true
    void enterpriseApi<{ weeks: Week[] }>('GET', `${team}/usage/me/requirements`)
      .then(result => { if (active) setWeeks(result.weeks) })
      .catch(() => { if (active) setWeeks(null) })
    return () => { active = false }
  }, [team, tab])

  return (
    <section className="profile-requirements">
      <div className="profile-heading">
        <StudioSectionHeader title={t('sidebar.myRequirements')} />
        {!!requirements?.length && (
          <StudioSegmented value={tab} onChange={setTab} options={[
            { value: 'progress', label: t('settings.profile.progress') },
            { value: 'deliveries', label: t('settings.profile.deliveries') }
          ]} />
        )}
      </div>
      {requirements && requirements.length > 0 && (
        <p className="mb-3">{t('settings.profile.requirements', { count: requirements.length.toLocaleString(intlLocale) })}</p>
      )}
      {!requirements ? <p>{requirements === null ? t('settings.profile.unavailable') : '…'}</p>
        : !requirements.length ? <p className="py-4 text-center">{t('req.board.emptyTitle')}</p>
        : tab === 'progress' ? <Progress requirements={requirements} userId={userId} onOpen={onOpenRequirement} />
        : weeks ? <Deliveries requirements={requirements} weeks={weeks} onOpen={onOpenRequirement} />
        : <p>{weeks === null ? t('settings.profile.unavailable') : '…'}</p>}
    </section>
  )
}
