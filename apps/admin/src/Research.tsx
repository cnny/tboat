import { DateField } from './DateField'
import { Select, namedOptions, options } from './Select'
import { tr, date, joinNames, number } from './i18n'
import { useState, type FormEvent } from 'react'
import {
  getStageAssigneeIds,
  selectActiveSprint,
  soleDepartmentId,
  type SprintDepartment,
  type Requirement,
  type RequirementTemplate,
  type RequirementTemplateStageDef,
  type Skill,
  type Sprint,
  type TeamMember,
} from '@tboat/protocol'
import { Archive, ArrowDown, ArrowUp, ChevronDown, ChevronRight, Plus, X } from 'lucide-react'
import { api, useAdmin, useData, useMutation } from './api'
import { Loading, Empty, ErrorMessage, Modal, formatTime } from './ui'
import './research.css'

export const stateLabel = () => ({
  todo: tr('todo'),
  in_progress: tr('progress'),
  blocked: tr('blocked'),
  done: tr('done'),
  canceled: tr('canceled'),
})
const stageLabel = () => ({
  pending: tr('todo'),
  active: tr('progress'),
  blocked: tr('blocked'),
  done: tr('done'),
  skipped: tr('skipped'),
})
const priorityLabel = () => ({ low: tr('low'), medium: tr('medium'), high: tr('high'), urgent: tr('urgent') })
const sprintLabel = () => ({ active: tr('progress'), planned: tr('planned'), completed: tr('completed') })
const field = (form: FormData, name: string) => String(form.get(name) ?? '').trim()
type Page = 'requirements' | 'sprints' | 'workload' | 'templates'

export function Research({
  page,
  status,
  requirementId,
}: {
  page: Page
  status: string | null
  requirementId: string | null
}) {
  const { teamId } = useAdmin()
  const req = useData<{ requirements: Requirement[] }>(
    page === 'templates'
      ? null
      : '/teams/' + teamId + '/requirements' + (page === 'requirements' ? '?includeArchived=true' : ''),
  )
  const sprints = useData<{ sprints: Sprint[]; sprintDepartments: SprintDepartment[] }>(
    page !== 'templates' ? '/teams/' + teamId + '/sprints' : null,
  )
  const members = useData<{ members: TeamMember[] }>(
    page !== 'sprints' ? '/teams/' + teamId + '/members' : null,
  )
  const error = req.error || sprints.error || members.error
  if (error) return <ErrorMessage error={error} />
  if (members.loading && !members.data) return <Loading />
  if (page === 'templates') return <Templates members={members.data?.members ?? []} />
  if (!req.data || !sprints.data) return <Loading />
  const data = {
    requirements: req.data.requirements,
    sprints: sprints.data.sprints,
    departments: sprints.data.sprintDepartments,
  }
  if (page === 'sprints')
    return (
      <Sprints
        {...data}
        reload={() => {
          sprints.reload()
          req.reload()
        }}
      />
    )
  return (
    <Requirements
      key={page}
      {...data}
      members={members.data?.members ?? []}
      workload={page === 'workload'}
      selected={data.requirements.find((r) => r.id === requirementId)}
      initialStatus={status && Object.hasOwn(stateLabel(), status) ? status : ''}
      reload={req.reload}
    />
  )
}

type Board = {
  requirements: Requirement[]
  sprints: Sprint[]
  departments: SprintDepartment[]
  reload: () => void
}
type Member = { members: TeamMember[] }

export function StageProgress({ done, total }: { done: number; total: number }) {
  return (
    <div className="progress">
      <progress value={done} max={total || 1} />
      {number(done)} / {number(total)}
    </div>
  )
}

function Sprints({ requirements, sprints, departments, reload }: Board) {
  const { teamId } = useAdmin()
  const [edit, setEdit] = useState<Sprint | 'new' | null>(null)
  const mutation = useMutation()
  const sprint = edit === 'new' ? null : edit
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const payload = {
      name: field(form, 'name'),
      departmentId: field(form, 'department') || null,
      goal: field(form, 'goal') || null,
      status: field(form, 'status'),
      startDate: field(form, 'startDate') || null,
      endDate: field(form, 'endDate') || null,
    }
    const ok = await mutation.run(
      () =>
        sprint
          ? api('/sprints/' + sprint.id, 'PATCH', payload)
          : api('/teams/' + teamId + '/sprints', 'POST', payload),
      tr('saved'),
    )
    if (ok) {
      setEdit(null)
      reload()
    }
  }
  async function remove(s: Sprint) {
    if (!confirm(tr('deleteSprint', { name: s.name }))) return
    if (await mutation.run(() => api('/sprints/' + s.id, 'DELETE'), tr('deleted'))) reload()
  }
  const [archiveOpen, setArchiveOpen] = useState(false)
  const current = sprints.filter((s) => !s.archivedAt)
  const archived = sprints.filter((s) => s.archivedAt)
  async function toggleArchive(s: Sprint) {
    const ok = await mutation.run(
      () => api('/sprints/' + s.id, 'PATCH', { archived: !s.archivedAt }),
      s.archivedAt ? tr('restored') : tr('archived'),
    )
    if (ok) reload()
  }
  function renderSprintRow(s: Sprint) {
    const rows = requirements.filter((r) => r.sprintId === s.id)
    return (
      <tr key={s.id}>
        <td>
          <strong>{s.name}</strong>
          {s.goal && <div className="muted rd-caption">{s.goal}</div>}
        </td>
        <td data-label={tr('department')}>
          {departments.find((d) => d.id === s.departmentId)?.name || tr('teamWide')}
        </td>
        <td data-label={tr('period')}>
          {s.startDate ? date(s.startDate) : '—'} – {s.endDate ? date(s.endDate) : '—'}
        </td>
        <td data-label={tr('status')}>
          <span className="badge" data-status={s.status}>
            {sprintLabel()[s.status]}
          </span>
        </td>
        <td data-label={tr('completion')}>
          <StageProgress done={rows.filter((r) => r.boardStatus === 'done').length} total={rows.length} />
        </td>
        <td>
          <div className="row">
            <button
              onClick={() => {
                setStartDate(s.startDate || '')
                setEdit(s)
              }}
            >
              {tr('edit')}{' '}
            </button>
            <button disabled={mutation.pending} onClick={() => toggleArchive(s)}>
              {s.archivedAt ? tr('restore') : tr('archive')}
            </button>
            <button className="danger" disabled={mutation.pending} onClick={() => remove(s)}>
              {tr('delete')}{' '}
            </button>
          </div>
        </td>
      </tr>
    )
  }
  const [startDate, setStartDate] = useState('')
  return (
    <div className="stack">
      <div className="toolbar">
        <span className="muted">
          {tr('sprints')} · {number(current.length)}
        </span>
        <button
          className="primary"
          onClick={() => {
            setStartDate('')
            setEdit('new')
          }}
        >
          <Plus size={16} />
          {tr('newSprint')}{' '}
        </button>
      </div>
      {!edit && <ErrorMessage error={mutation.error} />}
      {!sprints.length ? (
        <Empty text={tr('empty')} />
      ) : (
        <div className="panel table-wrap">
          <table className="records">
            <thead>
              <tr>
                <th>{tr('sprint')}</th>
                <th>{tr('department')}</th>
                <th>{tr('period')}</th>
                <th>{tr('status')}</th>
                <th>{tr('completion')}</th>
                <th>{tr('actions')}</th>
              </tr>
            </thead>
            <tbody>
              {current.map(renderSprintRow)}
              {archived.length > 0 && (
                <tr>
                  <td colSpan={6} className="rd-archives">
                    <button aria-expanded={archiveOpen} onClick={() => setArchiveOpen((open) => !open)}>
                      <Archive size={16} />
                      {tr('archivedSprints')} <span className="muted">{number(archived.length)}</span>
                      {archiveOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    </button>
                  </td>
                </tr>
              )}
              {archiveOpen && archived.map(renderSprintRow)}
            </tbody>
          </table>
        </div>
      )}
      {edit && (
        <Modal title={sprint ? tr('editSprint') : tr('newSprint')} onClose={() => setEdit(null)}>
          <form className="form-grid" onSubmit={save}>
            <label className="wide">
              {tr('name')} <input required maxLength={120} name="name" defaultValue={sprint?.name} />
            </label>
            <label>
              {tr('start')}{' '}
              <DateField label={tr('start')} name="startDate" value={startDate} onChange={setStartDate} />
            </label>
            <label>
              {tr('end')}{' '}
              <DateField
                label={tr('end')}
                name="endDate"
                min={startDate}
                defaultValue={sprint?.endDate || ''}
              />
            </label>
            <label>
              {tr('department')}{' '}
              <Select
                name="department"
                defaultValue={sprint?.departmentId ?? ''}
                options={[{ value: '', label: tr('teamWide') }, ...namedOptions(departments)]}
              />
            </label>
            <label>
              {tr('status')}{' '}
              <Select
                name="status"
                defaultValue={sprint?.status || 'planned'}
                options={options(sprintLabel())}
              />
            </label>
            <label className="wide">
              {tr('goal')} <textarea name="goal" maxLength={2000} defaultValue={sprint?.goal || ''} />
            </label>
            <div className="wide">
              <ErrorMessage error={mutation.error} />
            </div>
            <button className="primary wide" disabled={mutation.pending}>
              {tr('save')}{' '}
            </button>
          </form>
        </Modal>
      )}
    </div>
  )
}

function Requirements({
  requirements,
  sprints,
  departments,
  members,
  workload,
  initialStatus,
  selected,
  reload,
}: Board & Member & { workload: boolean; initialStatus: string; selected?: Requirement }) {
  const [department, setDepartment] = useState('')
  const [sprint, setSprint] = useState('')
  const [status, setStatus] = useState(initialStatus)
  const [archived, setArchived] = useState(!!selected?.archivedAt)
  const [editing, setEditing] = useState(false)
  const mutation = useMutation()
  function close() {
    setOpen(null)
    setEditing(false)
  }
  async function archive(item: Requirement) {
    if (
      await mutation.run(
        () => api('/requirements/' + item.id, 'PATCH', { archived: !item.archivedAt }),
        item.archivedAt ? tr('restored') : tr('archived'),
      )
    ) {
      close()
      reload()
    }
  }
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState<Requirement | 'new' | null>(selected ?? null)
  const results = requirements.filter(
    (r) =>
      Boolean(r.archivedAt) === archived &&
      (!department || (r.departmentId || 'none') === department) &&
      (!sprint || (r.sprintId || 'none') === sprint) &&
      (!status || r.boardStatus === status) &&
      (r.code + ' ' + r.title + ' ' + (r.ownerDisplayName || ''))
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  )
  return (
    <div className="stack">
      <div className="toolbar">
        <div className="row">
          <input
            type="search"
            aria-label={tr('searchReq')}
            placeholder={tr('searchReq')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {departments.length > 0 && (
            <Select
              aria-label={tr('allDepts')}
              value={department}
              onChange={(next) => {
                setDepartment(next)
                if (sprints.find((s) => s.id === sprint)?.departmentId) setSprint('')
              }}
              options={[
                { value: '', label: tr('allDepts') },
                ...namedOptions(departments),
                { value: 'none', label: tr('noDept') },
              ]}
            />
          )}
          <Select
            aria-label={tr('allSprints')}
            value={sprint}
            onChange={setSprint}
            options={[
              { value: '', label: tr('allSprints') },
              { value: 'none', label: tr('noSprint') },
              ...sprints
                .filter((s) => !department || !s.departmentId || s.departmentId === department)
                .map((s) => ({
                  value: s.id,
                  label:
                    (s.archivedAt ? tr('archived') + ' · ' : '') +
                    s.name +
                    ' · ' +
                    (departments.find((d) => d.id === s.departmentId)?.name || tr('teamWide')),
                })),
            ]}
          />
          {!workload && (
            <Select
              aria-label={tr('status')}
              value={status}
              onChange={setStatus}
              options={[{ value: '', label: tr('allStatuses') }, ...options(stateLabel())]}
            />
          )}
        </div>
        {!workload && (
          <button className="primary" onClick={() => setOpen('new')}>
            <Plus size={16} />
            {tr('newReq')}{' '}
          </button>
        )}
      </div>
      {!workload && (
        <div className="segments">
          <button aria-pressed={!archived} onClick={() => setArchived(false)}>
            {tr('current')}
          </button>
          <button aria-pressed={archived} onClick={() => setArchived(true)}>
            {tr('archived')}
          </button>
        </div>
      )}
      {workload ? (
        <Workload requirements={results} members={members} onOpen={setOpen} />
      ) : !results.length ? (
        <Empty text={tr('noResults')} />
      ) : (
        <div className="panel table-wrap">
          <table className="records">
            <thead>
              <tr>
                <th>{tr('requirement')}</th>
                <th>{tr('assignee')}</th>
                <th>{tr('department')}</th>
                <th>{tr('sprint')}</th>
                <th>{tr('priority')}</th>
                <th>{tr('status')}</th>
                <th>{tr('stageProgress')}</th>
              </tr>
            </thead>
            <tbody>
              {results.map((r) => {
                const stages = r.stages.filter((s) => s.status !== 'skipped')
                return (
                  <tr key={r.id}>
                    <td>
                      <button className="quiet rd-name" onClick={() => setOpen(r)}>
                        {r.code} · {r.title}
                      </button>
                    </td>
                    <td data-label={tr('assignee')}>{r.ownerDisplayName || tr('unassigned')}</td>
                    <td data-label={tr('department')}>
                      {departments.find((d) => d.id === r.departmentId)?.name || tr('noDept')}
                    </td>
                    <td data-label={tr('sprint')}>
                      {sprints.find((s) => s.id === r.sprintId)?.name || tr('noSprint')}
                    </td>
                    <td data-label={tr('priority')}>{priorityLabel()[r.priority]}</td>
                    <td data-label={tr('status')}>
                      <span className="badge" data-status={r.boardStatus}>
                        {stateLabel()[r.boardStatus]}
                      </span>
                    </td>
                    <td data-label={tr('stageProgress')}>
                      <StageProgress
                        done={stages.filter((s) => s.status === 'done').length}
                        total={stages.length}
                      />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {open && (
        <Modal title={open === 'new' ? tr('newReq') : open.code + ' · ' + open.title} onClose={close}>
          {open === 'new' || editing ? (
            <FlowForm
              members={members}
              requirement={open === 'new' ? undefined : open}
              sprints={sprints}
              sprintId={sprint}
              departments={departments}
              departmentFilter={department}
              saved={() => {
                close()
                setArchived(false)
                setSearch('')
                setStatus('')
                setSprint('')
                setDepartment('')
                reload()
              }}
            />
          ) : (
            <div className="stack">
              <div className="row">
                <span className="badge">{stateLabel()[open.boardStatus]}</span>
                <span>{open.ownerDisplayName || tr('unassigned')}</span>
                <span className="muted">{formatTime(open.updatedAt)}</span>
              </div>
              <ErrorMessage error={mutation.error} />
              <div className="row">
                {!open.archivedAt && (
                  <button className="primary" onClick={() => setEditing(true)}>
                    {tr('editReq')}
                  </button>
                )}
                <button disabled={mutation.pending} onClick={() => archive(open)}>
                  {open.archivedAt ? tr('restore') : tr('archive')}
                </button>
              </div>
              <div className="rd-content">{open.prdContent || tr('noPrd')}</div>
              {open.prdLinks.map((l, i) => (
                <div key={i} className="rd-content">
                  {/^https?:\/\//i.test(l.url) ? (
                    <a href={l.url} target="_blank" rel="noopener noreferrer">
                      {l.title} ↗
                    </a>
                  ) : (
                    l.title + ' · ' + l.url
                  )}
                </div>
              ))}
              <h3>{tr('stages')}</h3>
              {open.stages.map((s) => (
                <div key={s.id} className="rd-stage">
                  <div className="row">
                    <span className="badge" data-status={s.status}>
                      {stageLabel()[s.status]}
                    </span>
                    <strong>{s.name}</strong>
                    <span className="muted">
                      {joinNames(s.assignees.map((a) => a.displayName)) ||
                        s.assigneeDisplayName ||
                        tr('unassigned')}
                    </span>
                  </div>
                  {s.blockedReason && <div className="rd-content">{s.blockedReason}</div>}
                </div>
              ))}
              {!open.stages.length && <span className="muted">{tr('noStages')}</span>}
            </div>
          )}
        </Modal>
      )}
    </div>
  )
}

function Workload({
  requirements,
  members,
  onOpen,
}: Member & { requirements: Requirement[]; onOpen: (r: Requirement) => void }) {
  const rows = new Map<
    string,
    { name: string; pending: number; active: number; blocked: number; work: Set<Requirement> }
  >()
  function add(id: string, name?: string | null) {
    let row = rows.get(id)
    if (!row) {
      row = { name: name || tr('unassigned'), pending: 0, active: 0, blocked: 0, work: new Set() }
      rows.set(id, row)
    }
    return row
  }
  for (const m of members) add(m.userId, m.displayName)
  for (const r of requirements) {
    if (r.boardStatus === 'done' || r.boardStatus === 'canceled') continue
    const stages = r.stages.filter((s) => s.status !== 'done' && s.status !== 'skipped')
    if (!stages.length) {
      const owner = add(r.ownerUserId || '', r.ownerDisplayName)
      owner.pending++
      owner.work.add(r)
    }
    for (const stage of stages) {
      const ids = getStageAssigneeIds(stage)
      for (const id of ids.length ? ids : ['']) {
        const row = add(id, stage.assignees.find((a) => a.userId === id)?.displayName)
        if (stage.status === 'done' || stage.status === 'skipped') continue
        row[stage.status]++
        row.work.add(r)
      }
    }
  }
  return (
    <div className="stack">
      <span className="muted">{tr('workloadHint')}</span>
      <div className="panel table-wrap">
        <table className="records">
          <thead>
            <tr>
              <th>{tr('member')}</th>
              <th>{tr('countReq')}</th>
              <th>{tr('todo')}</th>
              <th>{tr('progress')}</th>
              <th>{tr('blocked')}</th>
              <th>{tr('requirement')}</th>
            </tr>
          </thead>
          <tbody>
            {[...rows.entries()]
              .sort((a, b) => b[1].work.size - a[1].work.size)
              .map(([id, w]) => (
                <tr key={id}>
                  <td>{w.name}</td>
                  <td data-label={tr('countReq')}>{number(w.work.size)}</td>
                  <td data-label={tr('todo')}>{number(w.pending)}</td>
                  <td data-label={tr('progress')}>{number(w.active)}</td>
                  <td data-label={tr('blocked')}>{number(w.blocked)}</td>
                  <td data-label={tr('requirement')}>
                    <div className="row">
                      {[...w.work].map((r) => (
                        <button className="quiet rd-name" key={r.id} onClick={() => onOpen(r)}>
                          {r.code} · {r.title}
                        </button>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function Templates({ members }: Member) {
  const { teamId } = useAdmin()
  const list = useData<{ templates: RequirementTemplate[] }>('/teams/' + teamId + '/requirement-templates')
  const [edit, setEdit] = useState<RequirementTemplate | 'new' | null>(null)
  const mutation = useMutation()
  async function remove(t: RequirementTemplate) {
    if (!confirm(tr('deleteTemplate', { name: t.name }))) return
    if (await mutation.run(() => api('/requirement-templates/' + t.id, 'DELETE'), tr('deleted')))
      list.reload()
  }
  return (
    <div className="stack">
      <div className="toolbar">
        <span className="muted">{tr('templateHint')}</span>
        <button className="primary" onClick={() => setEdit('new')}>
          <Plus size={16} />
          {tr('newTemplate')}{' '}
        </button>
      </div>
      <ErrorMessage error={list.error || mutation.error} />
      {list.loading ? (
        <Loading />
      ) : !list.data?.templates.length ? (
        <Empty text={tr('empty')} />
      ) : (
        <div className="panel table-wrap">
          <table className="records">
            <thead>
              <tr>
                <th>{tr('template')}</th>
                <th>{tr('stages')}</th>
                <th>{tr('modified')}</th>
                <th>{tr('actions')}</th>
              </tr>
            </thead>
            <tbody>
              {list.data.templates.map((t) => (
                <tr key={t.id}>
                  <td>
                    <strong>{t.name}</strong>
                    <div className="muted rd-caption">{t.description}</div>
                  </td>
                  <td data-label={tr('stages')}>
                    <div className="row">
                      {t.stages.map((s, i) => (
                        <span className="badge" key={i}>
                          {i + 1}. {s.name}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td data-label={tr('modified')}>{formatTime(t.updatedAt)}</td>
                  <td>
                    <div className="row">
                      <button onClick={() => setEdit(t)}>{tr('edit')}</button>
                      <button className="danger" disabled={mutation.pending} onClick={() => remove(t)}>
                        {tr('delete')}{' '}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && (
        <Modal title={edit === 'new' ? tr('newTemplate') : tr('editTemplate')} onClose={() => setEdit(null)}>
          <FlowForm
            members={members}
            template={edit}
            saved={() => {
              setEdit(null)
              list.reload()
            }}
          />
        </Modal>
      )}
    </div>
  )
}

type Stage = {
  key: number
  name: string
  owners: string[]
  fromOwner: boolean
  dependencies: number[]
  skills: string[]
  hint: string
}

function stagesFrom(template?: RequirementTemplate, forRequirement = false): Stage[] {
  if (!template)
    return [
      {
        key: 0,
        name: tr('development'),
        owners: [],
        fromOwner: true,
        dependencies: [],
        skills: [],
        hint: '',
      },
    ]
  return [...template.stages]
    .sort((a, b) => a.stepIndex - b.stepIndex)
    .map((s, i) => {
      const owners = getStageAssigneeIds(s)
      return {
        key: i,
        name: s.name,
        owners,
        fromOwner: !owners.length && (!!s.assigneeFromOwner || (forRequirement && i === 0)),
        dependencies: s.dependsOnPositions || [],
        skills: s.mandatorySkillIds,
        hint: s.handoffPromptHint || '',
      }
    })
}

function Choices<T extends string | number>({
  label,
  items,
  value,
  change,
}: {
  label: string
  items: { id: T; name: string }[]
  value: T[]
  change: (v: T[]) => void
}) {
  if (!items.length && !value.length) return null
  const itemsById = new Map(items.map((item) => [item.id, item.name]))
  for (const id of value) if (!itemsById.has(id)) itemsById.set(id, tr('unavailable'))
  return (
    <details className="rd-choices">
      <summary>
        {label} · {value.length ? joinNames(value.map((v) => itemsById.get(v)!)) : tr('unset')}
      </summary>
      <div className="row">
        {[...itemsById].map(([id, name]) => (
          <label key={id}>
            <input
              type="checkbox"
              checked={value.includes(id)}
              onChange={(e) => change(e.target.checked ? [...value, id] : value.filter((v) => v !== id))}
            />
            {name}
          </label>
        ))}
      </div>
    </details>
  )
}

function FlowForm({
  members,
  template,
  requirement,
  sprints = [],
  sprintId,
  departments = [],
  departmentFilter,
  saved,
}: Member & {
  template?: RequirementTemplate | 'new'
  requirement?: Requirement
  sprints?: Sprint[]
  sprintId?: string
  departments?: SprintDepartment[]
  departmentFilter?: string
  saved: () => void
}) {
  const { teamId, userId } = useAdmin()
  const edit = template === 'new' ? undefined : template
  const mine = departments.filter((d) => d.isMember || d.id === requirement?.departmentId)
  const selectedSprint = sprints.find((s) => s.id === sprintId)
  const preferred = selectedSprint?.departmentId || departmentFilter || soleDepartmentId(departments)
  const [departmentId, setDepartmentId] = useState(
    requirement ? (requirement.departmentId ?? '') : (mine.find((d) => d.id === preferred)?.id ?? ''),
  )
  const [schedule, setSchedule] = useState(() => {
    if (requirement) return requirement.sprintId ?? ''
    if (!sprintId) return selectActiveSprint(sprints, departmentId || null)?.id ?? ''
    return selectedSprint &&
      !selectedSprint.archivedAt &&
      selectedSprint.status !== 'completed' &&
      (!selectedSprint.departmentId || selectedSprint.departmentId === departmentId)
      ? selectedSprint.id
      : ''
  })
  const templates = useData<{ templates: RequirementTemplate[] }>(
    !template && !requirement ? '/teams/' + teamId + '/requirement-templates' : null,
  )
  const skills = useData<{ skills: Skill[] }>(
    requirement ? null : '/skills?teamId=' + teamId + '&scope=team&status=active&manage=1',
  )
  const [links, setLinks] = useState(() => requirement?.prdLinks || [])
  const [stages, setStages] = useState(() => stagesFrom(edit))
  const mutation = useMutation()
  const patch = (stage: Stage, changes: Partial<Stage>) =>
    setStages(stages.map((s) => (s.key === stage.key ? { ...stage, ...changes } : s)))
  function move(index: number, to: number) {
    const copy = [...stages]
    copy.splice(to, 0, ...copy.splice(index, 1))
    setStages(copy)
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    const owner = field(f, 'owner')
    const rows: RequirementTemplateStageDef[] = stages.map((s, i) => ({
      name: s.name.trim(),
      stepIndex: i,
      mandatorySkillIds: s.skills,
      handoffPromptHint: s.hint.trim() || null,
      assigneeFromOwner: template ? s.fromOwner : undefined,
      assigneeUserIds: s.fromOwner ? (template ? [] : [owner]) : s.owners,
      dependsOnPositions: s.dependencies.map((k) => stages.findIndex((other) => other.key === k)),
    }))
    const name = field(f, 'title'),
      description = field(f, 'description')
    const ok = await mutation.run(
      () => {
        if (template) {
          const body = { name, description: description || null, stages: rows }
          return edit
            ? api('/requirement-templates/' + edit.id, 'PATCH', body)
            : api('/teams/' + teamId + '/requirement-templates', 'POST', body)
        }
        const fields = {
          title: name,
          prdContent: description,
          prdLinks: links,
          ownerUserId: owner || null,
          priority: field(f, 'priority'),
          ...(requirement && (requirement.departmentId ?? '') === departmentId
            ? {}
            : { departmentId: departmentId || null }),
          sprintId: schedule || null,
        }
        if (requirement) return api('/requirements/' + requirement.id, 'PATCH', fields)
        return api('/teams/' + teamId + '/requirements', 'POST', {
          ...fields,
          stages: rows.map((s, position) => ({ ...s, position })),
        })
      },
      template || requirement ? tr('saved') : tr('created'),
    )
    if (ok) saved()
  }
  return (
    <form className="form-grid" onSubmit={submit}>
      <label className="wide">
        {template ? tr('name') : tr('title')}
        <input
          name="title"
          required
          maxLength={template ? 120 : 200}
          defaultValue={requirement?.title ?? edit?.name}
        />
      </label>
      <label className="wide">
        {template ? tr('description') : tr('prd')}
        <textarea
          name="description"
          maxLength={template ? 2000 : 100000}
          defaultValue={requirement?.prdContent ?? edit?.description ?? ''}
        />
      </label>
      {!template && (
        <>
          <label>
            {tr('assignee')}{' '}
            <Select
              name="owner"
              required={!requirement}
              defaultValue={requirement ? (requirement.ownerUserId ?? '') : userId}
              options={[
                ...(requirement ? [{ value: '', label: tr('unassigned') }] : []),
                ...members.map((m) => ({ value: m.userId, label: m.displayName })),
              ]}
            />
          </label>
          <label>
            {tr('priority')}{' '}
            <Select
              name="priority"
              defaultValue={requirement?.priority ?? 'medium'}
              options={options(priorityLabel())}
            />
          </label>
          {mine.length > 0 && (
            <label>
              {tr('department')}{' '}
              <Select
                value={departmentId}
                onChange={(next) => {
                  setDepartmentId(next)
                  setSchedule(selectActiveSprint(sprints, next || null)?.id ?? '')
                }}
                options={[{ value: '', label: tr('noDept') }, ...namedOptions(mine)]}
              />
            </label>
          )}
          <label>
            {tr('sprint')}{' '}
            <Select
              value={schedule}
              onChange={setSchedule}
              options={[
                { value: '', label: tr('noSprint') },
                ...sprints
                  .filter(
                    (s) =>
                      (s.id === requirement?.sprintId || (!s.archivedAt && s.status !== 'completed')) &&
                      (!s.departmentId || s.departmentId === departmentId),
                  )
                  .map((s) => ({
                    value: s.id,
                    label: [
                      s.name,
                      s.departmentId ? tr('department') : tr('teamWide'),
                      sprintLabel()[s.status],
                    ].join(' · '),
                  })),
              ]}
            />
          </label>
          {!requirement && (
            <label>
              {tr('applyTemplate')}{' '}
              <Select
                defaultValue=""
                onChange={(next) =>
                  setStages(
                    stagesFrom(
                      templates.data?.templates.find((t) => t.id === next),
                      true,
                    ),
                  )
                }
                options={[
                  { value: '', label: tr('custom') },
                  ...namedOptions(templates.data?.templates ?? []),
                ]}
              />
            </label>
          )}
          <div className="wide stack">
            {links.map((link, i) => (
              <div className="rd-step" key={i}>
                <input
                  required
                  aria-label={tr('linkTitle')}
                  placeholder={tr('linkTitle')}
                  maxLength={200}
                  value={link.title}
                  onChange={(e) =>
                    setLinks(links.map((v, j) => (i === j ? { ...v, title: e.target.value } : v)))
                  }
                />
                <input
                  required
                  aria-label="URL"
                  placeholder="https://"
                  maxLength={2000}
                  value={link.url}
                  onChange={(e) =>
                    setLinks(links.map((v, j) => (i === j ? { ...v, url: e.target.value } : v)))
                  }
                />
                <button
                  type="button"
                  aria-label={tr('remove')}
                  onClick={() => setLinks(links.filter((_, j) => i !== j))}
                >
                  <X size={14} />
                </button>
              </div>
            ))}
            <button
              type="button"
              disabled={links.length >= 30}
              onClick={() => setLinks([...links, { title: '', url: '' }])}
            >
              <Plus size={15} />
              {tr('addLink')}
            </button>
          </div>
        </>
      )}
      <div className="wide stack">
        {!requirement && (
          <>
            <ErrorMessage error={skills.error || templates.error} />
            <h3>{tr('stages')}</h3>
            {stages.map((s, i) => (
              <div className="rd-stage" key={s.key}>
                <div className="rd-step">
                  <strong>{i + 1}</strong>
                  <input
                    aria-label={tr('stageName') + ' ' + (i + 1)}
                    value={s.name}
                    placeholder={tr('stageName')}
                    maxLength={100}
                    required
                    onChange={(e) => patch(s, { name: e.target.value })}
                  />
                  <button
                    type="button"
                    aria-label={tr('moveUp')}
                    disabled={!i || s.dependencies.includes(stages[i - 1].key)}
                    onClick={() => move(i, i - 1)}
                  >
                    <ArrowUp size={14} />
                  </button>
                  <button
                    type="button"
                    aria-label={tr('moveDown')}
                    disabled={i === stages.length - 1 || stages[i + 1].dependencies.includes(s.key)}
                    onClick={() => move(i, i + 1)}
                  >
                    <ArrowDown size={14} />
                  </button>
                  <button
                    type="button"
                    aria-label={tr('deleteStage')}
                    disabled={stages.length === 1}
                    onClick={() =>
                      setStages(
                        stages
                          .filter((a) => a.key !== s.key)
                          .map((a) => ({ ...a, dependencies: a.dependencies.filter((k) => k !== s.key) })),
                      )
                    }
                  >
                    <X size={14} />
                  </button>
                </div>
                <label className="rd-inline">
                  <input
                    type="checkbox"
                    checked={s.fromOwner}
                    onChange={(e) => patch(s, { fromOwner: e.target.checked })}
                  />
                  {tr('fromOwner')}{' '}
                </label>
                {!s.fromOwner && (
                  <Choices
                    label={tr('assignees')}
                    items={members.map((m) => ({ id: m.userId, name: m.displayName }))}
                    value={s.owners}
                    change={(owners) => patch(s, { owners })}
                  />
                )}
                <Choices
                  label={tr('dependencies')}
                  items={stages
                    .slice(0, i)
                    .map((a, index) => ({ id: a.key, name: index + 1 + '. ' + a.name }))}
                  value={s.dependencies}
                  change={(dependencies) => patch(s, { dependencies })}
                />
                <Choices
                  label={tr('requiredSkills')}
                  items={(skills.data?.skills || [])
                    .filter((item) => item.publishedVersion && !item.departmentId)
                    .map((item) => ({ id: item.id, name: item.name }))}
                  value={s.skills}
                  change={(skills) => patch(s, { skills })}
                />
                <input
                  aria-label={tr('handoff') + ' ' + (i + 1)}
                  value={s.hint}
                  maxLength={1000}
                  placeholder={tr('handoff')}
                  onChange={(e) => patch(s, { hint: e.target.value })}
                />
              </div>
            ))}
            <button
              type="button"
              disabled={stages.length >= 30}
              onClick={() =>
                setStages([
                  ...stages,
                  {
                    key: Math.max(...stages.map((s) => s.key)) + 1,
                    name: '',
                    owners: [],
                    fromOwner: false,
                    dependencies: [],
                    skills: [],
                    hint: '',
                  },
                ])
              }
            >
              <Plus size={15} />
              {tr('addStage')}{' '}
            </button>
          </>
        )}
        <ErrorMessage error={mutation.error} />
        <button className="primary" disabled={mutation.pending}>
          {template || requirement ? tr('save') : tr('create')}
        </button>
      </div>
    </form>
  )
}
