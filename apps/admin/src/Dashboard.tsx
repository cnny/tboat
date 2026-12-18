import { DateField } from './DateField'
import { Select } from './Select'
import { tr, number, date } from './i18n'
import { useState } from 'react'
import { ArrowUpRight, RefreshCw } from 'lucide-react'
import type { DepartmentListResponse } from '@tboat/protocol'
import { useAdmin, useData } from './api'
import { Loading, Empty, ErrorMessage, Modal, formatTime } from './ui'
import './dashboard.css'

type Dimensions = {
  userId: string | null
  employee: string | null
  repo: string | null
  project: string | null
  agent: string
  model: string | null
  background: boolean
  requirementId: string | null
  requirement: string | null
  status: string | null
}
type Counts = { total: number | null; input: number | null; output: number | null }
type Summary = Dimensions & Counts & { day: string; executions: number; missing: number }
type Entry = Dimensions &
  Counts & {
    id: string
    source: string
    occurredAt: string
    cached: number | null
    reasoning: number | null
    gitRemote: string | null
  }
type Person = { userId: string; employee: string; email: string; departments: string[] }
export type Report = { rows: Summary[]; members: Person[]; delivery: { status: string; count: number }[] }
type Target = { name: string; user?: string; repo?: string }
type Filters = {
  user?: string
  repo?: string
  department?: string
  model?: string
  agent?: string
  source?: string
}

const dayMs = 86400000
const dateAt = (epoch: number) => new Date(epoch).toISOString().slice(0, 10)
export const today = () => dateAt(Date.now() + 8 * 60 * 60 * 1000)
const shift = (date: string, delta: number) => dateAt(Date.parse(date) + delta * dayMs)
const precise = (n?: number | null) => (n == null ? '—' : number(n))
const short = (n: number) => number(n, { notation: 'compact', maximumFractionDigits: 2 })
const ratio = (part: number, whole: number) =>
  whole ? number(part / whole, { style: 'percent', maximumFractionDigits: 1 }) : '—'
const engine = (agent: string) => (agent === 'codex' ? 'Codex' : 'Antigravity')
const label = (r: Dimensions) => engine(r.agent) + (r.model ? ' · ' + r.model : '')
const statusName = (): Record<string, string> => ({
  todo: tr('todo'),
  in_progress: tr('progress'),
  blocked: tr('blocked'),
  done: tr('done'),
  canceled: tr('canceled'),
})
const metric = (rows: Summary[], key: 'total' | 'executions' | 'missing' | 'input' | 'output' = 'total') =>
  rows.reduce((n, r) => n + (r[key] ?? 0), 0)
function grouped(rows: Summary[], key: (row: Summary) => string) {
  const groups = new Map<string, Summary[]>()
  for (const r of rows) {
    const id = key(r)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id)!.push(r)
  }
  return [...groups].sort((a, b) => metric(b[1]) - metric(a[1]))
}

export function TokenAmount({ rows }: { rows: Summary[] }) {
  return <>{!rows.length || rows.every((r) => r.total === null) ? '—' : precise(metric(rows))}</>
}

export function Trend({ rows, start, end }: { rows: Summary[]; start: string; end: string }) {
  const byDay = new Map(grouped(rows, (r) => r.day))
  const [focus, setFocus] = useState('')
  const days = Array.from({ length: 1 + Math.round((Date.parse(end) - Date.parse(start)) / dayMs) }, (_, i) =>
    shift(start, i),
  )
  const values = days.map((d) => metric(byDay.get(d) ?? []))
  const peak = Math.max(...values, 1)
  const current = days.includes(focus) ? focus : ([...days].reverse().find((day) => byDay.has(day)) ?? end)
  const day = byDay.get(current) ?? []
  const step = Math.max(1, Math.ceil(days.length / 6))
  return (
    <div className="panel trend">
      <div className="toolbar">
        <h2>{tr('daily')}</h2>
        <span className="muted" aria-live="polite">
          {date(current, { month: 'short', day: 'numeric' })} · <TokenAmount rows={day} /> Token
        </span>
      </div>
      {rows.length ? (
        <div className="bars" dir="ltr" aria-label={tr('daily')}>
          {days.map((d, i) => (
            <button
              key={d}
              className={current === d ? 'focus' : ''}
              onMouseEnter={() => setFocus(d)}
              onFocus={() => setFocus(d)}
              onClick={() => setFocus(d)}
              aria-label={
                d +
                ' · ' +
                (byDay.get(d)?.some((r) => r.total !== null) ? precise(values[i]) + ' Token' : tr('empty'))
              }
            >
              <i style={{ height: (100 * values[i]) / peak + '%' }} />
              {i % step === 0 && <small>{date(d, { month: 'numeric', day: 'numeric' })}</small>}
            </button>
          ))}
        </div>
      ) : (
        <Empty text={tr('empty')} />
      )}
    </div>
  )
}

export function Models({ rows }: { rows: Summary[] }) {
  const list = grouped(rows, label)
  const total = metric(rows)
  return (
    <div className="panel models">
      <h2>{tr('modelMix')}</h2>
      {!list.length ? (
        <Empty text={tr('empty')} />
      ) : (
        list.map(([name, items]) => (
          <div key={name}>
            <div className="toolbar">
              <span>{name}</span>
              <strong>{ratio(metric(items), total)}</strong>
            </div>
            <div className="track">
              <i style={{ width: (total ? (100 * metric(items)) / total : 0) + '%' }} />
            </div>
            <small>
              <TokenAmount rows={items} /> Token · {tr('runs')} · {precise(metric(items, 'executions'))}
            </small>
          </div>
        ))
      )}
    </div>
  )
}

function Details({ path, target, onClose }: { path: string; target: Target; onClose: () => void }) {
  const [offset, setOffset] = useState(0)
  const list = useData<{ rows: Entry[]; more: boolean }>(path + '&details=1&offset=' + offset)
  return (
    <Modal title={target.name + ' · ' + tr('runDetails')} onClose={onClose}>
      <div className="stack">
        <ErrorMessage error={list.error} />
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {[
                  tr('time'),
                  tr('member'),
                  tr('repo'),
                  tr('source'),
                  tr('model'),
                  tr('input'),
                  tr('output'),
                  tr('cache'),
                  tr('reasoning'),
                  tr('tokens'),
                ].map((s) => (
                  <th key={s}>{s}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {list.data?.rows.map((r) => (
                <tr key={r.id}>
                  <td>{formatTime(r.occurredAt)}</td>
                  <td>{r.employee ?? tr('unknown')}</td>
                  <td>
                    {r.gitRemote || tr('unknown')}
                    <small>{r.requirement}</small>
                  </td>
                  <td>
                    {r.background ? tr('automatic') : tr('manual')}
                    <small>{r.source}</small>
                  </td>
                  <td>{label(r)}</td>
                  <td>{precise(r.input)}</td>
                  <td>{precise(r.output)}</td>
                  <td>{precise(r.cached)}</td>
                  <td>{precise(r.reasoning)}</td>
                  <td>{r.total === null ? tr('missing') : precise(r.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.loading ? <Loading /> : list.data?.rows.length === 0 ? <Empty text={tr('empty')} /> : null}
        <div className="toolbar">
          <span className="muted">{tr('page', { n: precise(offset / 50 + 1) })}</span>
          <div className="row">
            <button disabled={!offset || list.loading} onClick={() => setOffset(offset - 50)}>
              {tr('prev')}{' '}
            </button>
            <button disabled={!list.data?.more || list.loading} onClick={() => setOffset(offset + 50)}>
              {tr('next')}{' '}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

function Matrix({
  rows,
  members,
  open,
}: {
  rows: Summary[]
  members: Person[]
  open: (target: Target) => void
}) {
  const repos = grouped(rows, (r) => r.repo ?? '')
  const users = new Map(grouped(rows, (r) => r.userId ?? ''))
  for (const person of members) if (!users.has(person.userId)) users.set(person.userId, [])
  const names = new Map(members.map((m) => [m.userId, m.employee]))
  const project = (key: string, items: Summary[]) => items[0].project || key || tr('unknown')
  const amount = (list: Summary[], target: Target) =>
    !list.length ? (
      '—'
    ) : (
      <button
        className={'amount' + (list.some((r) => r.missing) ? ' partial' : '')}
        onClick={() => open(target)}
        title={target.name + ' · ' + tr('missingRuns') + ' ' + precise(metric(list, 'missing'))}
      >
        {list.every((r) => r.total === null) ? tr('missing') : precise(metric(list))}
      </button>
    )
  return (
    <section className="panel matrix">
      <div className="toolbar">
        <h2>{tr('matrix')}</h2>
        <span className="muted">{tr('drill')}</span>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{tr('member')}</th>
              {repos.map(([k, list]) => (
                <th key={k} title={k}>
                  {project(k, list)}
                </th>
              ))}
              <th>{tr('total')}</th>
              <th>{tr('missingRuns')}</th>
            </tr>
          </thead>
          <tbody>
            {[...users].map(([id, items]) => {
              const employee = names.get(id) || items[0]?.employee || tr('unknown')
              const byRepo = new Map(grouped(items, (r) => r.repo ?? ''))
              return (
                <tr key={id}>
                  <td>
                    <strong>{employee}</strong>
                  </td>
                  {repos.map(([k, list]) => (
                    <td key={k}>
                      {amount(byRepo.get(k) ?? [], {
                        name: employee + ' · ' + project(k, list),
                        user: id,
                        repo: k,
                      })}
                    </td>
                  ))}
                  <td>{amount(items, { name: employee, user: id })}</td>
                  <td>{precise(metric(items, 'missing'))}</td>
                </tr>
              )
            })}
          </tbody>
          <tfoot>
            <tr>
              <td>{tr('total')}</td>
              {repos.map(([k, list]) => (
                <td key={k}>{amount(list, { name: project(k, list), repo: k })}</td>
              ))}
              <td>{amount(rows, { name: tr('team') })}</td>
              <td>{precise(metric(rows, 'missing'))}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      {!rows.length && <Empty text={tr('noResults')} />}
    </section>
  )
}

const choices = () => [
  ['today', tr('today')],
  ['week', tr('week')],
  ['month', tr('month')],
  ['30', tr('thirty')],
  ['custom', tr('custom')],
]
export function Dashboard({ page, repo }: { page: 'usage' | 'overview'; repo: string | null }) {
  const { teamId } = useAdmin()
  const [period, setPeriod] = useState('month')
  const [customStart, setStart] = useState(shift(today(), -6))
  const [customEnd, setEnd] = useState(today())
  const [filters, setFilters] = useState<Filters>(repo ? { repo } : {})
  const [target, open] = useState<Target | null>(null)
  const end = period === 'custom' ? customEnd : today()
  const start =
    period === 'custom'
      ? customStart
      : period === 'today'
        ? end
        : period === 'month'
          ? end.slice(0, 8) + '01'
          : shift(end, period === 'week' ? -6 : -29)
  const valid = start && end && start <= end && Date.parse(end) - Date.parse(start) < 366 * dayMs
  const path = '/teams/' + teamId + '/usage?start=' + start + '&end=' + end
  const report = useData<Report>(valid ? path : null)
  const departments = useData<DepartmentListResponse>('/teams/' + teamId + '/departments')
  const data = report.data
  const all = data?.rows ?? []
  const people = new Map(data?.members.map((m) => [m.userId, m.employee]))
  const repos = new Map<string, string>()
  if (repo) repos.set(repo, repo)
  const models = new Map<string, string>()
  for (const r of all) {
    people.set(r.userId ?? '', r.employee ?? tr('unknown'))
    repos.set(r.repo ?? '', r.project || r.repo || tr('unknown'))
    models.set(JSON.stringify([r.agent, r.model ?? '']), label(r))
  }
  const members =
    data?.members.filter(
      (m) =>
        (!filters.department || m.departments.includes(filters.department)) &&
        (filters.user === undefined || filters.user === m.userId),
    ) ?? []
  const ids = new Set(members.map((m) => m.userId))
  const filtered = all.filter(
    (r) =>
      (!filters.department || ids.has(r.userId ?? '')) &&
      (filters.user === undefined || filters.user === (r.userId ?? '')) &&
      (filters.repo === undefined || filters.repo === (r.repo ?? '')) &&
      (!filters.agent || (filters.agent === r.agent && (r.model ?? '') === filters.model)) &&
      (!filters.source || r.background === (filters.source === 'auto')),
  )
  const current = filtered.filter((r) => r.day >= start)
  const previous = filtered.filter((r) => r.day < start)
  const sum = metric(current)
  const old = metric(previous)
  const missing = metric(current, 'missing')
  const active = new Set(current.flatMap((r) => (r.userId ? [r.userId] : []))).size
  const metrics = grouped(
    current.filter((r) => r.requirementId),
    (r) => r.requirementId!,
  )
  const select = (
    name: string,
    items: Map<string, string>,
    value: string | undefined,
    change: (v: string | undefined) => void,
    className = '',
  ) => (
    <Select
      aria-label={name}
      value={value ?? '*'}
      className={value !== undefined ? 'filtered ' + className : ''}
      onChange={(next) => change(next === '*' ? undefined : next)}
      options={[{ value: '*', label: name }, ...Array.from(items, ([value, label]) => ({ value, label }))]}
    />
  )
  function detailsPath(target: Target) {
    const params = new URLSearchParams()
    const { name, ...dims } = target
    for (const [key, value] of Object.entries({ ...filters, ...dims }))
      if (value !== undefined) params.set(key, value)
    return path + '&' + params
  }
  return (
    <div className="stack report">
      <div className="toolbar">
        <div className="row">
          <div className="segments">
            {choices().map(([id, text]) => (
              <button
                key={id}
                aria-pressed={period === id}
                onClick={() => {
                  setPeriod(id)
                  setFilters({})
                }}
              >
                {text}
              </button>
            ))}
          </div>
          {period === 'custom' ? (
            <div className="date-range">
              <DateField
                label={tr('start')}
                value={customStart}
                max={customEnd}
                onChange={(next) => {
                  setStart(next)
                  setFilters({})
                }}
              />
              –
              <DateField
                label={tr('end')}
                value={customEnd}
                min={customStart}
                max={today()}
                onChange={(next) => {
                  setEnd(next)
                  setFilters({})
                }}
              />
            </div>
          ) : (
            <span className="muted">{start === end ? date(start) : date(start) + ' – ' + date(end)}</span>
          )}
        </div>
        <button disabled={report.loading || !valid} onClick={report.reload}>
          <RefreshCw size={14} className={report.loading ? 'spin' : undefined} />
          {tr('refresh')}{' '}
        </button>
      </div>
      <div className="row filters">
        {select(
          tr('allDepts'),
          new Map(departments.data?.departments.map((d) => [d.id, d.name])),
          filters.department,
          (v) => setFilters({ ...filters, department: v }),
        )}
        {select(tr('allMembers'), people, filters.user, (v) => setFilters({ ...filters, user: v }))}
        {select(
          tr('allProjects'),
          repos,
          filters.repo,
          (v) => setFilters({ ...filters, repo: v }),
          'project-filter',
        )}
        {select(
          tr('allModels'),
          models,
          filters.agent ? JSON.stringify([filters.agent, filters.model]) : undefined,
          (v) => {
            const [agent, model] = v ? JSON.parse(v) : []
            setFilters({ ...filters, agent, model })
          },
        )}
        {select(
          tr('allSources'),
          new Map([
            ['manual', tr('manual')],
            ['auto', tr('automatic')],
          ]),
          filters.source,
          (v) => setFilters({ ...filters, source: v }),
        )}
        {Object.values(filters).some((v) => v !== undefined) && (
          <button className="quiet" onClick={() => setFilters({})}>
            {tr('reset')}{' '}
          </button>
        )}
      </div>
      <ErrorMessage error={!valid ? tr('invalidRange') : report.error || departments.error} />
      {report.loading && !data && <Loading />}
      {data && (
        <>
          <section className="panel kpis">
            <div>
              <span>{tr('tokens')}</span>
              <b title={precise(sum)}>{current.some((r) => r.total !== null) ? short(sum) : '—'}</b>
              <small>
                {old && current.some((r) => r.total !== null)
                  ? tr('compare') +
                    ' ' +
                    number((sum - old) / old, {
                      style: 'percent',
                      signDisplay: 'exceptZero',
                      maximumFractionDigits: 1,
                    })
                  : tr('noPrior')}
              </small>
            </div>
            <div>
              <span>{tr('activeMembers')}</span>
              <b>{precise(active)}</b>
              <small>
                {tr('runs')} · {precise(metric(current, 'executions'))}
              </small>
            </div>
            <div>
              <span>{tr('unknownShare')}</span>
              <b>{ratio(metric(current.filter((r) => !r.repo)), sum)}</b>
              <small>{short(metric(current.filter((r) => !r.repo)))} Token</small>
            </div>
            <div>
              <span>{tr('unreported')}</span>
              <b className={missing ? 'warn' : ''}>{precise(missing)}</b>
              <button
                className="quiet link"
                disabled={!current.length}
                onClick={() => open({ name: tr('selection') })}
              >
                {tr('runDetails')} <ArrowUpRight size={13} />
              </button>
            </div>
          </section>
          {page === 'overview' && (
            <div className="figures">
              <Trend rows={current} start={start} end={end} />
              <Models rows={current} />
            </div>
          )}
          <Matrix rows={current} members={members} open={open} />
          {page === 'usage' && (
            <div className="figures">
              <Models rows={current} />
              <div className="panel stack">
                <h2>{tr('breakdown')}</h2>
                {(['input', 'output'] as const).map((k) => (
                  <div key={k} className="toolbar">
                    <span>{k === 'input' ? tr('input') : tr('output')}</span>
                    <strong>{current.some((r) => r[k] !== null) ? precise(metric(current, k)) : '—'}</strong>
                  </div>
                ))}
                {[false, true].map((b) => (
                  <div key={String(b)} className="toolbar">
                    <span>{b ? tr('automatic') : tr('manual')}</span>
                    <strong>
                      <TokenAmount rows={current.filter((r) => r.background === b)} />
                    </strong>
                  </div>
                ))}
                <small>{tr('usageHint')}</small>
              </div>
            </div>
          )}
          {page === 'overview' && (
            <section className="panel toolbar delivery">
              <h2>{tr('teamReqs')}</h2>
              <div className="row">
                {['todo', 'in_progress', 'blocked', 'done', 'canceled'].map((key) => (
                  <a className="badge" data-status={key} key={key} href={'#requirements?status=' + key}>
                    {statusName()[key]} · {precise(data.delivery.find((v) => v.status === key)?.count ?? 0)}
                  </a>
                ))}
                <a href="#requirements">{tr('requirements')} ↗</a>
              </div>
            </section>
          )}
          {!!metrics.length && (
            <section className="panel stack">
              <h2>{tr('reqUsage')}</h2>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>{tr('requirement')}</th>
                      <th>{tr('status')}</th>
                      <th>{tr('people')}</th>
                      <th>{tr('tokens')}</th>
                      <th>{tr('missingRuns')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {metrics.map(([key, rows]) => (
                      <tr key={key}>
                        <td>{rows[0].requirement}</td>
                        <td>{statusName()[rows[0].status ?? '']}</td>
                        <td>{precise(new Set(rows.flatMap((r) => (r.userId ? [r.userId] : []))).size)}</td>
                        <td>
                          <TokenAmount rows={rows} />
                        </td>
                        <td>{precise(metric(rows, 'missing'))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
          <small>{tr('reportHint')}</small>
        </>
      )}
      {target && <Details path={detailsPath(target)} target={target} onClose={() => open(null)} />}
    </div>
  )
}
