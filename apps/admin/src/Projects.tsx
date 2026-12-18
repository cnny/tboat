import { useState, type FormEvent, type ReactNode } from 'react'
import { ArrowLeft, ArrowUpRight, GitMerge, GitFork, Plus, RefreshCw, Search, Settings2 } from 'lucide-react'
import type {
  Department,
  DepartmentListResponse,
  Project,
  ProjectDirectoryEntry as Entry,
  Requirement,
  Skill,
  Sprint,
  TeamMember,
  Memory,
} from '@tboat/protocol'
import { api, useAdmin, useData, useMutation } from './api'
import { tr, number, intl } from './i18n'
import { Select, namedOptions, options } from './Select'
import { Empty, ErrorMessage, Loading, Modal, formatTime } from './ui'
import { Models, Trend, TokenAmount, today, type Report } from './Dashboard'
import { StageProgress, stateLabel } from './Research'
import { useCatalog } from './Catalog'
import './projects.css'

const link = (row: Entry) =>
  '#projects?' + (row.project ? 'id=' + row.project.id : 'repo=' + encodeURIComponent(row.gitRemote!))
const read = (form: FormData, key: string) => String(form.get(key) ?? '').trim()
const tokens = (row: Entry) => (row.monthlyTokens == null ? '—' : number(row.monthlyTokens))
function compactTime(iso: string) {
  const date = new Date(iso)
  return date.toLocaleString(intl, {
    dateStyle: 'short',
    timeStyle: 'short',
    hour12: false,
  })
}
const deptName = (row: Entry, departments: Department[]) =>
  departments.find((d) => d.id === row.project?.primaryDepartmentId)?.name ?? tr('noDept')

function Records({ headers, children }: { headers: string[]; children: ReactNode }) {
  return (
    <div className="panel table-wrap">
      <table className="records project-table">
        <thead>
          <tr>
            {headers.map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  )
}

export function Projects({ query }: { query: URLSearchParams }) {
  const { teamId, role } = useAdmin()
  const owner = role === 'owner'
  const base = '/teams/' + teamId + '/projects'
  const directory = useData<{ projects: Entry[] }>(base + '/directory')
  const depts = useData<DepartmentListResponse>('/teams/' + teamId + '/departments')
  const [search, setSearch] = useState('')
  const [department, setDepartment] = useState('')
  const [archived, setArchived] = useState(false)
  const [editing, edit] = useState<Entry | 'new' | null>(null)
  const [merging, merge] = useState<Entry | null>(null)
  const departments = depts.data?.departments ?? []
  const entries = directory.data?.projects ?? []
  const id = query.get('id')
  const remote = query.get('repo')
  const current = entries.find((r) =>
    id
      ? r.project?.id === id
      : !!remote && (r.gitRemote === remote || r.project?.gitRemoteAliases.includes(remote)),
  )
  const rows = entries.filter(
    (row) =>
      (row.project?.status === 'archived') === archived &&
      (!department || (row.project?.primaryDepartmentId || 'none') === department) &&
      [row.name, row.gitRemote, ...(row.project?.gitRemoteAliases ?? [])]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  )
  const back = (
    <a className="project-back" href="#projects">
      <ArrowLeft size={15} />
      {tr('projects')}
    </a>
  )
  function saved(project?: Project) {
    edit(null)
    merge(null)
    const target = project ? '#projects?id=' + project.id : '#projects'
    if ((id || remote) && location.hash !== target) location.hash = target
    else {
      directory.reload()
      if (project) setArchived(project.status === 'archived')
    }
  }
  if (!directory.data && directory.loading) return <Loading />
  if (directory.error && !directory.data) return <ErrorMessage error={directory.error} />
  if ((id || remote) && !current)
    return (
      <div className="stack">
        {back}
        <Empty text={tr('unavailable')} />
      </div>
    )
  const destinations = entries.filter((r) => r !== current && r.project?.status !== 'archived' && r.gitRemote)
  return (
    <>
      <ErrorMessage error={directory.error || depts.error} />
      {current ? (
        <div className="stack project-detail">
          {back}
          <div className="toolbar project-title">
            <div>
              <h1>{current.name}</h1>
              <div className="row muted">
                {current.gitRemote && <bdi dir="ltr">{current.gitRemote}</bdi>}
                <span>{deptName(current, departments)}</span>
                {current.project?.status === 'archived' && <span className="badge">{tr('archived')}</span>}
              </div>
            </div>
            <div className="row">
              {!current.project && !!destinations.length && (
                <button onClick={() => merge(current)}>
                  <GitMerge size={15} />
                  {tr('mergeRepo')}
                </button>
              )}
              <button onClick={() => edit(current)} disabled={!depts.data}>
                <Settings2 size={15} />
                {tr('projectConfig')}
              </button>
            </div>
          </div>
          {current.project?.description && <p className="muted">{current.project.description}</p>}
          <ProjectDetail
            key={current.project?.gitRemoteAliases.join('\n')}
            row={current}
            edit={() => edit(current)}
          />
        </div>
      ) : (
        <>
          <h1>{tr('projects')}</h1>
          <div className="stack project-list">
            <div className="toolbar">
              <div className="row">
                <label className="find">
                  <Search size={16} />
                  <input
                    aria-label={tr('searchProject')}
                    placeholder={tr('searchProject')}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </label>
                <Select
                  aria-label={tr('department')}
                  value={department}
                  onChange={setDepartment}
                  options={[
                    { value: '', label: tr('allDepts') },
                    ...namedOptions(departments),
                    { value: 'none', label: tr('noDept') },
                  ]}
                />
                <div className="segments">
                  <button aria-pressed={!archived} onClick={() => setArchived(false)}>
                    {tr('current')}
                  </button>
                  <button aria-pressed={archived} onClick={() => setArchived(true)}>
                    {tr('archived')}
                  </button>
                </div>
              </div>
              <div className="row">
                <button
                  className="quiet"
                  aria-label={tr('refresh')}
                  title={tr('refresh')}
                  disabled={directory.loading}
                  onClick={directory.reload}
                >
                  <RefreshCw size={15} className={directory.loading ? 'spin' : ''} />
                </button>
                <button className="primary" onClick={() => edit('new')} disabled={!depts.data}>
                  <Plus size={16} />
                  {tr('newProject')}
                </button>
              </div>
            </div>
            {!rows.length ? (
              <Empty text={entries.length ? tr('noResults') : tr('emptyProjects')} />
            ) : (
              <Records
                headers={[
                  tr('project'),
                  tr('department'),
                  tr('monthMembers'),
                  ...(owner ? [tr('monthlyTokens')] : []),
                  tr('activeReqs'),
                  tr('projectMemories'),
                  tr('lastActivity'),
                  tr('actions'),
                ]}
              >
                {rows.map((row) => (
                  <tr key={link(row)}>
                    <td>
                      <a className="project-link" href={link(row)}>
                        <GitFork size={16} />
                        <span>
                          <strong>{row.name}</strong>
                          {row.gitRemote && (
                            <small dir="ltr" title={row.gitRemote}>
                              {row.gitRemote}
                            </small>
                          )}
                          <small className="project-subline">
                            {deptName(row, departments)}
                            {row.lastActiveAt && (
                              <>
                                {' '}
                                · {tr('lastActivity')} {compactTime(row.lastActiveAt)}
                              </>
                            )}
                          </small>
                        </span>
                      </a>
                    </td>
                    <td data-label={tr('department')}>{deptName(row, departments)}</td>
                    <td data-label={tr('monthMembers')}>{number(row.activeMemberIds.length)}</td>
                    {owner && (
                      <td data-label={tr('monthlyTokens')}>
                        <strong>{tokens(row)}</strong>
                      </td>
                    )}
                    <td data-label={tr('activeReqs')}>{number(row.inProgress)}</td>
                    <td data-label={tr('projectMemories')}>{number(row.memoryCount)}</td>
                    <td data-label={tr('lastActivity')}>{formatTime(row.lastActiveAt)}</td>
                    <td>
                      <button
                        className="quiet"
                        disabled={!depts.data}
                        onClick={() => edit(row)}
                        title={tr('projectConfig')}
                        aria-label={tr('projectConfig') + ' · ' + row.name}
                      >
                        <Settings2 size={16} />
                      </button>
                    </td>
                  </tr>
                ))}
              </Records>
            )}
          </div>
        </>
      )}
      {editing && (
        <ProjectEditor
          row={editing === 'new' ? null : editing}
          departments={departments}
          onClose={() => edit(null)}
          saved={saved}
        />
      )}
      {merging && (
        <MergeRepo source={merging} destinations={destinations} saved={saved} onClose={() => merge(null)} />
      )}
    </>
  )
}

type Save = { saved: (project?: Project) => void; onClose: () => void }
function ProjectEditor({
  row,
  departments,
  saved,
  onClose,
}: Save & { row: Entry | null; departments: Department[] }) {
  const { teamId } = useAdmin()
  const project = row?.project
  const m = useMutation()
  const url = project ? '/projects/' + project.id : '/teams/' + teamId + '/projects'
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    const body = {
      name: read(f, 'name'),
      gitRemote: read(f, 'gitRemote') || null,
      gitRemoteAliases: read(f, 'aliases')
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean),
      description: read(f, 'description') || null,
      defaultBranch: read(f, 'branch') || null,
      primaryDepartmentId: read(f, 'dept') || null,
      status: f.get('status'),
    }
    await m.run(async () => {
      const res = await api<{ project: Project }>(url, project ? 'PATCH' : 'POST', body)
      saved(res.project)
    }, tr('saved'))
  }
  async function remove() {
    if (
      project &&
      confirm(tr('deleteProject', { name: project.name })) &&
      (await m.run(() => api(url, 'DELETE'), tr('deleted')))
    )
      saved()
  }
  return (
    <Modal title={row ? tr('projectConfig') : tr('newProject')} onClose={onClose}>
      <form className="form-grid" onSubmit={save}>
        <label>
          {tr('name')}{' '}
          <input required autoFocus name="name" maxLength={120} defaultValue={row?.name.slice(0, 120)} />
        </label>
        <label>
          {tr('department')}{' '}
          <Select
            name="dept"
            defaultValue={project?.primaryDepartmentId ?? ''}
            options={[{ value: '', label: tr('unset') }, ...namedOptions(departments)]}
          />
        </label>
        <label className="wide">
          {tr('remote')}{' '}
          <input
            name="gitRemote"
            required={!project || Boolean(project.gitRemote)}
            maxLength={500}
            readOnly={!!row && !project}
            defaultValue={row?.gitRemote ?? ''}
            placeholder="git@github.com:org/project.git"
          />
          <small>{tr('autoMatch')}</small>
        </label>
        <label className="wide">
          {tr('aliases')}{' '}
          <textarea
            name="aliases"
            rows={3}
            defaultValue={project?.gitRemoteAliases.join('\n')}
            placeholder={tr('aliasHint')}
          />
        </label>
        <label>
          {tr('branch')}{' '}
          <input
            name="branch"
            maxLength={120}
            placeholder="main"
            defaultValue={project?.defaultBranch ?? ''}
          />
        </label>
        <label>
          {tr('status')}{' '}
          <Select
            name="status"
            defaultValue={project?.status ?? 'active'}
            options={options({ active: tr('active'), archived: tr('archived') })}
          />
        </label>
        <label className="wide">
          {tr('description')}{' '}
          <textarea name="description" defaultValue={project?.description ?? ''} maxLength={1000} />
        </label>
        <div className="wide">
          <ErrorMessage error={m.error} />
        </div>
        <div className="wide toolbar">
          {project && (
            <button className="danger" type="button" disabled={m.pending} onClick={remove}>
              {tr('delete')}
            </button>
          )}
          <button className="primary" disabled={m.pending}>
            {tr('save')}{' '}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function MergeRepo({
  source,
  destinations,
  onClose,
  saved,
}: Save & { source: Entry; destinations: Entry[] }) {
  const { teamId } = useAdmin()
  const [target, setTarget] = useState('')
  const m = useMutation()
  const destination = destinations.find((row) => link(row) === target)
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!destination || !source.gitRemote) return
    const project = destination.project
    const aliases = [...(project?.gitRemoteAliases ?? []), source.gitRemote]
    void m.run(async () => {
      const result = project
        ? await api<{ project: Project }>('/projects/' + project.id, 'PATCH', { gitRemoteAliases: aliases })
        : await api<{ project: Project }>('/teams/' + teamId + '/projects', 'POST', {
            name: destination.name.slice(0, 120),
            gitRemote: destination.gitRemote,
            gitRemoteAliases: aliases,
          })
      saved(result.project)
    }, tr('saved'))
  }
  return (
    <Modal title={tr('mergeRepo')} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <bdi dir="ltr">{source.gitRemote}</bdi>
        <label>
          {tr('linkProject')}
          <Select
            value={target}
            onChange={setTarget}
            options={[
              { value: '', label: tr('choose') },
              ...destinations.map((row) => ({
                value: link(row),
                label: row.name,
                description: row.gitRemote!,
              })),
            ]}
          />
        </label>
        <p className="muted">{tr('mergeRepoHint')}</p>
        <ErrorMessage error={m.error} />
        <button className="primary" disabled={!destination || m.pending}>
          {tr('mergeRepo')}
        </button>
      </form>
    </Modal>
  )
}

type Tab = 'projectSummary' | 'projectMembers' | 'relatedReqs' | 'projectKnowledge'

function ProjectDetail({ row, edit }: { row: Entry; edit: () => void }) {
  const { teamId, role } = useAdmin()
  const [tab, setTab] = useState<Tab>('projectSummary')
  const end = today(),
    start = end.slice(0, 8) + '01'
  const owner = role === 'owner'
  const params = new URLSearchParams({ start, end, repo: row.gitRemote ?? '' })
  const report = useData<Report>(owner && row.gitRemote ? '/teams/' + teamId + '/usage?' + params : null)
  const current = report.data?.rows.filter((r) => r.day >= start) ?? []
  const related = tab === 'relatedReqs' || tab === 'projectKnowledge'
  const reqs = useData<{ requirements: Requirement[] }>(
    related && row.requirementIds.length ? '/teams/' + teamId + '/requirements?includeArchived=true' : null,
  )
  const ids = new Set(row.requirementIds)
  const work = reqs.data?.requirements.filter((r) => ids.has(r.id)) ?? []
  const loading = tab === 'projectSummary' || tab === 'projectMembers' ? report.loading : reqs.loading
  return (
    <>
      <div className="project-tabs">
        {(['projectSummary', 'projectMembers', 'relatedReqs', 'projectKnowledge'] as const).map((k) => (
          <button key={k} aria-pressed={tab === k} onClick={() => setTab(k)}>
            {tr(k)}
          </button>
        ))}
      </div>
      <ErrorMessage error={related ? reqs.error : report.error} />
      {loading ? (
        <Loading />
      ) : tab === 'projectSummary' ? (
        <>
          <section className="kpis">
            {owner && (
              <div>
                <span>{tr('monthlyTokens')}</span>
                <b>{tokens(row)}</b>
              </div>
            )}
            <div>
              <span>{tr('monthMembers')}</span>
              <b>{number(row.activeMemberIds.length)}</b>
            </div>
            <div>
              <span>{tr('activeReqs')}</span>
              <b>{number(row.inProgress)}</b>
            </div>
            <div>
              <span>{tr('projectMemories')}</span>
              <b>{number(row.memoryCount)}</b>
            </div>
          </section>
          {owner && row.gitRemote && (
            <>
              <div className="toolbar">
                <h2>
                  {tr('month')} · {tr('usage')}
                </h2>
                <a href={'#usage?repo=' + encodeURIComponent(row.gitRemote)}>
                  {tr('runDetails')} <ArrowUpRight size={14} />
                </a>
              </div>
              <div className="figures">
                <Trend rows={current} start={start} end={end} />
                <Models rows={current} />
              </div>
            </>
          )}
          <dl className="project-meta">
            <dt>{tr('lastActivity')}</dt>
            <dd>{formatTime(row.lastActiveAt)}</dd>
            <dt>{tr('branch')}</dt>
            <dd>{row.project?.defaultBranch || '—'}</dd>
            <dt>{tr('aliases')}</dt>
            <dd>
              {row.project?.gitRemoteAliases.length
                ? row.project.gitRemoteAliases.map((alias) => (
                    <div dir="ltr" key={alias}>
                      {alias}
                    </div>
                  ))
                : '—'}
            </dd>
          </dl>
        </>
      ) : tab === 'projectMembers' ? (
        <ProjectMembers row={row} rows={current} />
      ) : tab === 'relatedReqs' ? (
        <RelatedRequirements work={work} />
      ) : (
        <ProjectKnowledge row={row} work={work} edit={edit} />
      )}
    </>
  )
}

function ProjectMembers({ row, rows }: { row: Entry; rows: Report['rows'] }) {
  const { teamId, role } = useAdmin()
  const owner = role === 'owner'
  const members = useData<{ members: TeamMember[] }>(
    row.activeMemberIds.length ? '/teams/' + teamId + '/members' : null,
  )
  const names = new Map(members.data?.members.map((m) => [m.userId, m.displayName]))
  return (
    <>
      <h2>{tr('monthMembers')}</h2>
      <ErrorMessage error={members.error} />
      {members.loading ? (
        <Loading />
      ) : !row.activeMemberIds.length ? (
        <Empty text={tr('empty')} />
      ) : (
        <Records headers={[tr('member'), ...(owner ? [tr('runs'), tr('monthlyTokens')] : [])]}>
          {row.activeMemberIds.map((id) => {
            const usage = rows.filter((r) => r.userId === id)
            return (
              <tr key={id}>
                <td>{names.get(id) || usage[0]?.employee || tr('unknown')}</td>
                {owner && (
                  <>
                    <td data-label={tr('runs')}>{number(usage.reduce((n, v) => n + v.executions, 0))}</td>
                    <td data-label={tr('monthlyTokens')}>
                      <TokenAmount rows={usage} />
                    </td>
                  </>
                )}
              </tr>
            )
          })}
        </Records>
      )}
      <h2>{tr('nodes')}</h2>
      {!row.nodes.length ? (
        <Empty text={tr('noProjectNodes')} />
      ) : (
        <Records headers={[tr('node'), tr('assignee'), tr('lastSeen')]}>
          {row.nodes.map((n) => (
            <tr key={n.id}>
              <td>{n.name}</td>
              <td data-label={tr('assignee')}>{n.owner}</td>
              <td data-label={tr('lastSeen')}>{formatTime(n.lastHeartbeatAt)}</td>
            </tr>
          ))}
        </Records>
      )}
    </>
  )
}

function RelatedRequirements({ work }: { work: Requirement[] }) {
  const { teamId } = useAdmin()
  const sprints = useData<{ sprints: Sprint[] }>(
    work.some((r) => r.sprintId) ? '/teams/' + teamId + '/sprints' : null,
  )
  return (
    <>
      <ErrorMessage error={sprints.error} />
      {!work.length ? (
        <Empty text={tr('empty')} />
      ) : (
        <Records
          headers={[tr('requirement'), tr('sprint'), tr('assignee'), tr('status'), tr('stageProgress')]}
        >
          {work.map((r) => (
            <tr key={r.id}>
              <td>
                <a href={'#requirements?id=' + r.id}>
                  {r.code} · {r.title}
                </a>
                {r.archivedAt && <small>{tr('archived')}</small>}
              </td>
              <td data-label={tr('sprint')}>
                {sprints.data?.sprints.find((s) => s.id === r.sprintId)?.name || tr('noSprint')}
              </td>
              <td data-label={tr('assignee')}>{r.ownerDisplayName || tr('unassigned')}</td>
              <td data-label={tr('status')}>
                <span className="badge" data-status={r.boardStatus}>
                  {stateLabel()[r.boardStatus]}
                </span>
              </td>
              <td data-label={tr('stageProgress')}>
                <StageProgress
                  done={r.stages.filter((s) => s.status === 'done').length}
                  total={r.stages.length}
                />
              </td>
            </tr>
          ))}
        </Records>
      )}
    </>
  )
}

function ProjectKnowledge({ row, work, edit }: { row: Entry; work: Requirement[]; edit: () => void }) {
  const { teamId } = useAdmin()
  const id = row.project?.id
  const catalog = useCatalog()
  const skills = useData<{ skills: Skill[] }>('/skills?scope=team&manage=1&status=active&teamId=' + teamId)
  const memories = useData<{ memories: Memory[] }>(
    id && row.memoryCount
      ? '/memories?scope=project&sharedOnly=true&status=active&manage=1&limit=5&teamId=' +
          teamId +
          '&projectId=' +
          id
      : null,
  )
  const domains = catalog.data?.domains.filter((d) => id && d.projectIds.includes(id)) ?? []
  const domainLabels = new Set(domains.flatMap((d) => [d.name, ...d.aliases]).map((s) => s.toLowerCase()))
  const required = new Set(work.flatMap((r) => r.stages.flatMap((s) => s.mandatorySkillIds)))
  const linked =
    skills.data?.skills.filter(
      (s) =>
        s.publishedVersion &&
        (required.has(s.id) || s.learning?.domains.some((d) => domainLabels.has(d.toLowerCase()))),
    ) ?? []
  if (catalog.loading || skills.loading || memories.loading) return <Loading />
  return (
    <>
      <ErrorMessage error={catalog.error || skills.error || memories.error} />
      <div className="toolbar">
        <h2>
          {tr('projectMemories')} · {number(row.memoryCount)}
        </h2>
        {id ? (
          <a href={'#memories?projectId=' + id}>{tr('manage')} ↗</a>
        ) : (
          <button onClick={edit}>{tr('projectConfig')}</button>
        )}
      </div>
      {!id && <p className="muted">{tr('projectSetupHint')}</p>}
      {memories.data?.memories.map((m) => (
        <div key={m.id} className="project-line">
          <strong>{m.title}</strong>
          <small>{formatTime(m.updatedAt)}</small>
        </div>
      ))}
      <div className="toolbar">
        <h2>{tr('domain')}</h2>
        <a href="#catalog">{tr('catalog')} ↗</a>
      </div>
      <div className="row">
        {domains.length
          ? domains.map((d) => (
              <span key={d.id} className="badge">
                {d.name}
              </span>
            ))
          : '—'}
      </div>
      <h2>{tr('relatedSkills')}</h2>
      {linked.length ? (
        linked.map((s) => (
          <div className="project-line" key={s.id}>
            <a href={'#skills?skillId=' + s.id}>{s.name} ↗</a>
            <small>
              {required.has(s.id) ? tr('requirement') : tr('domain')} · v{number(s.publishedVersion!)}
            </small>
          </div>
        ))
      ) : (
        <Empty text={tr('empty')} />
      )}
    </>
  )
}
