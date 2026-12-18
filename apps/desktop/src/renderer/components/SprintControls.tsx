import React, { useState } from 'react'
import { Archive, ArchiveRestore, Building2, Calendar, X } from 'lucide-react'
import { selectActiveSprint, type Sprint, type SprintDepartment, type SprintStatus } from '@tboat/protocol'
import { useI18n, type I18nContextValue } from '../i18n'
import { enterpriseApi } from '../lib/utils'
import { MotionModal } from './Motion'
import { PropertyPillSelect, type StudioSelectOption } from './StudioControls'

export function sprintStatusText(status: SprintStatus, t: I18nContextValue['t']) {
  return t(status === 'active' ? 'req.sprint.statusActive'
    : status === 'completed' ? 'req.sprint.statusCompleted' : 'req.sprint.statusPlanned')
}

export function requirementSprintOptions(
  sprints: Sprint[], departments: SprintDepartment[], departmentId: string | null, sprintId: string | null,
  t: I18nContextValue['t']
): StudioSelectOption[] {
  return [
    { value: '', label: t('req.board.noSprint') },
    ...sprints.filter(s => s.id === sprintId || (!s.archivedAt && s.status !== 'completed' &&
      (!s.departmentId || s.departmentId === departmentId))).map(s => ({
      value: s.id, label: s.name, disabled: !!s.archivedAt || s.status === 'completed',
      description: [s.departmentId ? departments.find(d => d.id === s.departmentId)?.name : t('req.sprint.shared'),
        s.archivedAt ? t('req.sprint.archived') : sprintStatusText(s.status, t), s.endDate].filter(Boolean).join(' · ')
    }))
  ]
}

export function RequirementScheduleFields({
  departments, sprints, departmentId, sprintId, dueDate, onChange, editing = false, sprintDisabled = false
}: {
  departments: SprintDepartment[]
  sprints: Sprint[]
  departmentId: string | null
  sprintId: string | null
  dueDate: string | null
  onChange: (schedule: { departmentId?: string | null; sprintId?: string | null; dueDate?: string | null }) => void
  editing?: boolean
  sprintDisabled?: boolean
}) {
  const { t } = useI18n()
  const current = sprints.find(s => s.id === sprintId)
  const choices = departments.filter(d => d.isMember || d.id === departmentId)
  const [typedDate, setTypedDate] = useState<string>()

  function commitDate(input: HTMLInputElement) {
    const next = input.value || null
    setTypedDate(undefined)
    if (input.validity.valid && next !== dueDate) onChange({ dueDate: next })
  }

  return <>
    {choices.length > 0 && (
      <PropertyPillSelect
        size="sm"
        value={departmentId ?? ''}
        ariaLabel={t('memories.scope.department')}
        leadingIcon={<Building2 className="size-3" />}
        options={[
          { value: '', label: t('req.sprint.noDepartment') },
          ...choices.map(d => ({ value: d.id, label: d.name, disabled: !d.isMember }))
        ]}
        onChange={id => {
          const next = id || null
          if (next === departmentId) return
          const keep = current && (!current.departmentId || current.departmentId === next)
          onChange({
            departmentId: next,
            sprintId: editing ? (keep ? sprintId : null) : selectActiveSprint(sprints, next)?.id ?? null
          })
        }}
      />
    )}
    <PropertyPillSelect
      size="sm"
      value={sprintId ?? ''}
      disabled={sprintDisabled}
      ariaLabel={t(editing ? 'req.sprint.move' : 'req.create.sprintLabel')}
      prefixLabel={editing && !sprintDisabled ? t('req.sprint.move') : undefined}
      leadingIcon={<Calendar className="size-3" />}
      options={requirementSprintOptions(sprints, departments, departmentId, sprintId, t)}
      onChange={id => onChange({ sprintId: id || null })}
    />
    <label className="studio-action studio-action-sm gap-1.5 focus-within:bg-[var(--bg-active)] hover:bg-[var(--bg-hover)]">
      <span className="text-[var(--ink-muted)]">{t('req.dueDate')}</span>
      <input type="date" value={typedDate ?? dueDate ?? ''} max="9999-12-31"
        onKeyDown={event => {
          // The native date input emits a valid year after each digit. Save typed edits together.
          if (!editing) return
          if (event.key === 'Enter') event.currentTarget.blur()
          else setTypedDate(event.currentTarget.value)
        }}
        onChange={event => {
          if (typedDate === undefined) commitDate(event.currentTarget)
          else setTypedDate(event.currentTarget.value)
        }}
        onBlur={event => {
          if (typedDate !== undefined) commitDate(event.currentTarget)
        }}
        className="bg-transparent text-[var(--ink-primary)] outline-none" />
    </label>
  </>
}

export function SprintEditor({ sprint, teamId, departments, defaultDepartmentId, onClose, onSaved }: {
  sprint: Sprint | null
  teamId: string
  departments: SprintDepartment[]
  defaultDepartmentId: string | null
  onClose: () => void
  onSaved: (sprint: Sprint) => Promise<void>
}) {
  const { t } = useI18n()
  const [departmentId, setDepartmentId] = useState((sprint ? sprint.departmentId : defaultDepartmentId) ?? '')
  const [status, setStatus] = useState<SprintStatus>(sprint?.status ?? 'planned')
  const [start, setStart] = useState(sprint?.startDate ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    void submit({
      name: form.get('name'), goal: form.get('goal') || null, status,
      departmentId: departmentId || null, startDate: start || null, endDate: form.get('end') || null
    })
  }
  async function submit(body: Record<string, unknown>) {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      const { sprint: result } = await enterpriseApi<{ sprint: Sprint }>(
        sprint ? 'PATCH' : 'POST',
        sprint ? '/api/v1/sprints/' + encodeURIComponent(sprint.id)
          : '/api/v1/teams/' + encodeURIComponent(teamId) + '/sprints',
        body
      )
      await onSaved(result)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('req.toast.updateFailed'))
      setSaving(false)
    }
  }
  return (
    <MotionModal open onClose={onClose} variant="dialog"
      panelClassName="studio-popover w-full max-w-[460px] rounded-2xl">
      <form onSubmit={save} className="flex flex-col gap-4 p-5 text-body-sm text-[var(--ink-primary)]">
        <div className="flex items-center justify-between">
          <h2 className="text-title-sm font-semibold">{t(sprint ? 'req.sprint.edit' : 'req.sprint.new')}</h2>
          <button type="button" onClick={onClose} aria-label={t('common.close')}><X className="size-4" /></button>
        </div>
        <input required autoFocus name="name" maxLength={120} defaultValue={sprint?.name}
          placeholder={t('req.sprint.name')} aria-label={t('req.sprint.name')}
          className="bg-transparent text-title font-medium outline-none" />
        <div className="flex flex-wrap gap-2">
          <PropertyPillSelect value={departmentId} onChange={setDepartmentId} align="left"
            ariaLabel={t('memories.scope.department')} leadingIcon={<Building2 className="size-3.5" />}
            options={[{ value: '', label: t('req.sprint.shared') },
              ...departments.map(d => ({ value: d.id, label: d.name }))]} />
          <PropertyPillSelect<SprintStatus> value={status} onChange={setStatus}
            options={(['planned', 'active', 'completed'] as const).map(value =>
              ({ value, label: sprintStatusText(value, t) }))} />
        </div>
        {status === 'completed' && sprint?.status !== 'completed' &&
          <p className="text-caption text-[var(--ink-secondary)]">{t('req.sprint.closing')}</p>}
        <div className="grid grid-cols-2 gap-4 text-caption text-[var(--ink-secondary)]">
          <label>{t('req.sprint.start')}
            <input type="date" value={start} onChange={e => setStart(e.target.value)}
              className="mt-1 block w-full rounded-lg bg-[var(--bg-recessed)] px-2 py-1.5 text-body-sm" />
          </label>
          <label>{t('req.sprint.end')}
            <input type="date" name="end" min={start} defaultValue={sprint?.endDate ?? ''}
              className="mt-1 block w-full rounded-lg bg-[var(--bg-recessed)] px-2 py-1.5 text-body-sm" />
          </label>
        </div>
        <textarea name="goal" rows={3} maxLength={2000} defaultValue={sprint?.goal ?? ''}
          placeholder={t('req.sprint.goal')} aria-label={t('req.sprint.goal')}
          className="resize-none bg-transparent outline-none" />
        {error && <p role="alert" className="text-caption text-rose-500">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          {sprint && (
            <button type="button" disabled={saving} className="studio-action me-auto"
              onClick={() => void submit({ archived: !sprint.archivedAt })}>
              {sprint.archivedAt ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
              {t(sprint.archivedAt ? 'req.sprint.restore' : 'req.sprint.archive')}
            </button>
          )}
          <button type="button" className="studio-action" onClick={onClose}>{t('common.cancel')}</button>
          <button disabled={saving} className="studio-action studio-action-accent">{t('common.save')}</button>
        </div>
      </form>
    </MotionModal>
  )
}
