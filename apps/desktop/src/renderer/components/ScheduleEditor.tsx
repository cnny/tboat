import { AGENT_KINDS, agentName } from '@tboat/protocol'
import { hasManagedAccounts } from '../../shared/agents'
import { useEffect, useState } from 'react'
import { ArrowRight, ChevronRight, Clock3, Sparkles, X } from 'lucide-react'
import type { AgentKind, AgentModelCatalog, AppSettings, LocalSessionSummary, PermissionMode, Project, ReasoningEffort } from '../../shared/types'
import { nextCalendarTime, type LocalSchedule, type ScheduleCalendar, type ScheduleContext, type ScheduleDraft, type ScheduleTarget, type StandaloneTarget } from '../../shared/local-schedules'
import { useI18n } from '../i18n'
import { getEffortMeta, getPermissionModeMeta, PERMISSION_MODE_ORDER } from '../lib/utils'
import { MotionModal } from './Motion'
import { StudioSelect, StudioSwitch, type StudioSelectOption } from './StudioControls'

export interface ScheduleEditorInput {
  description?: string
  projectId?: string
  task?: LocalSchedule
  sessionId?: string
  template?: { title: string; prompt: string; calendar: ScheduleCalendar }
}

interface Props {
  initial: ScheduleEditorInput
  spaceKey: string
  sessions: LocalSessionSummary[]
  projects: Project[]
  settings: AppSettings
  defaultAgent: AgentKind
  modelCatalog: Partial<Record<AgentKind, AgentModelCatalog>>
  onClose: () => void
  onSaved: () => void
}

const field = 'studio-control h-9 min-w-0 rounded-lg px-2.5 py-1.5 text-body-sm text-[var(--ink-primary)] outline-none disabled:opacity-60'
const row = 'flex flex-col gap-1.5 text-caption font-medium text-[var(--ink-secondary)]'
const pad = (n: number) => String(n).padStart(2, '0')
const localDate = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
const intervalUnit = (minutes: number) => minutes % 1440 === 0 ? 1440 : minutes % 60 === 0 ? 60 : 1
const weekdays = [1, 2, 3, 4, 5]
const allDays = [...weekdays, 6, 0]

type Frequency = 'daily' | 'weekdays' | 'weekly' | 'interval' | 'once'
function frequency(calendar?: ScheduleCalendar, minutes?: number): Frequency {
  if (!calendar) return minutes ? 'interval' : 'once'
  if (calendar.days.length === 7) return 'daily'
  if (calendar.days.length === 5 && weekdays.every(d => calendar.days.includes(d))) return 'weekdays'
  return 'weekly'
}

export function ScheduleEditor({ initial, spaceKey, sessions, projects, settings, defaultAgent, modelCatalog, onClose, onSaved }: Props) {
  const { locale } = useI18n()
  const zh = locale.startsWith('zh')
  const { task, sessionId, template } = initial
  const choices = sessions.filter(s => s.spaceKey === spaceKey && !s.groupSessionId && s.sessionRole !== 'requirement_bot')
  const available = projects.filter(p => !p.archived && (!p.spaceKey || p.spaceKey === spaceKey))
  const agents: AgentKind[] = (['codex', 'antigravity'] as const).filter(a => settings.enabledAgents[a] !== false)
  function standalone(project?: Project, selected?: AgentKind): StandaloneTarget {
    const agent = selected ?? (project?.defaultAgentType && agents.includes(project.defaultAgentType) ? project.defaultAgentType : defaultAgent)
    const useProjectModel = project && (!project.defaultAgentType || project.defaultAgentType === agent)
    const catalog = modelCatalog[agent]
    const model = (useProjectModel && project.defaultModelId) || settings.defaultModelByAgent[agent] || catalog?.defaultModelId || null
    const option = catalog?.models.find(m => m.id === model)
    const preferred = (useProjectModel && project.defaultReasoningEffort) || settings.defaultEffortByAgent[agent]
    return {
      kind: 'standalone', projectId: project?.id ?? null, agent, model,
      effort: preferred && (!option || option.efforts.includes(preferred)) ? preferred : option?.defaultEffort ?? null,
      permission: project?.defaultPermissionMode ?? settings.defaultPermissionMode,
      tier: option?.supportsFastTier === false ? 'default' : settings.defaultServiceTier
    }
  }
  const [target, setTarget] = useState<ScheduleTarget>(() => {
    if (task?.standalone) return task.standalone
    const chat = task?.sessionId ?? sessionId
    if (chat) return { kind: 'chat', sessionId: chat }
    const folders = available.filter(p => p.folderPath)
    return standalone(template && folders.length === 1 ? folders[0] : available.find(p => p.id === initial.projectId))
  })
  const [title, setTitle] = useState(task?.title ?? template?.title ?? '')
  const [prompt, setPrompt] = useState(task?.prompt ?? template?.prompt ?? '')
  const calendar = task?.calendar ?? template?.calendar
  const [cadence, setCadence] = useState<Frequency>(() => task || calendar ? frequency(calendar, task?.intervalMinutes) : sessionId ? 'once' : 'daily')
  const [clock, setClock] = useState(calendar ? pad(calendar.hour) + ':' + pad(calendar.minute) : '09:00')
  const [days, setDays] = useState<number[]>(calendar && cadence === 'weekly' ? calendar.days : [1])
  const [start, setStart] = useState(() => localDate(new Date(task?.next && task.next > Date.now() ? task.next : Date.now() + 15 * 60000)))
  const minutes = task?.intervalMinutes || 60
  const unit = intervalUnit(minutes)
  const [scale, setScale] = useState<number>(unit)
  const [amount, setAmount] = useState(String(minutes / unit))
  const [description, setDescription] = useState(initial.description ?? '')
  const [drafting, setDrafting] = useState(false)
  const [draftHint, setDraftHint] = useState('')
  const [busy, setBusy] = useState(false)
  const [modelsOpen, setModelsOpen] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<{ target: ScheduleTarget; context: ScheduleContext }>()
  const context = preview?.target === target ? preview.context : undefined
  useEffect(() => {
    let current = true
    setError('')
    window.tboat.agent.schedules({ action: 'preview', target }).then(({ context }) => {
      if (current && context) setPreview({ target, context })
    }).catch(() => {
      if (current) setError(target.kind === 'standalone' && target.worktree
        ? (zh ? '独立工作树需要有提交记录的本地 Git 项目。' : 'Choose a local Git project with a commit for worktree runs.')
        : (zh ? '无法使用这个执行位置，请重新选择。' : 'Choose an available project or chat.'))
    })
    return () => { current = false }
  }, [target, zh])

  const [hour, minute] = clock.split(':').map(Number)
  const recurring = cadence !== 'once' && cadence !== 'interval'
  const selectedDays = cadence === 'daily' ? allDays : cadence === 'weekdays' ? weekdays : days
  const rule = recurring && clock && selectedDays.length ? { days: selectedDays, hour, minute } : undefined
  const next = rule ? nextCalendarTime(rule, Date.now()) : recurring ? NaN : new Date(start).getTime()
  const interval = cadence === 'interval' ? Number(amount) * scale : 0
  const valid = next > Date.now() && (cadence !== 'interval' || (Number.isInteger(interval) && interval > 0 && interval <= 525600))
  const agentReady = context?.binding && agents.includes(context.agent) && !busy && !drafting
  const enabled = agentReady && title.trim() && prompt.trim() && valid && !description.trim()
  const generate = async () => {
    if (!agentReady || !context?.binding || !description.trim()) return
    setDrafting(true)
    setError('')
    setDraftHint('')
    try {
      const { suggestion } = await window.tboat.agent.schedules({
        action: 'suggest', description, target, binding: context.binding,
        current: valid && (title.trim() || prompt.trim())
          ? { title, prompt, start: next, intervalMinutes: interval, calendar: rule }
          : undefined
      })
      if (!suggestion) return
      if (suggestion.kind === 'clarify') {
        setDraftHint(suggestion.question)
        return
      }
      const content = suggestion.content
      setTitle(content.title)
      setPrompt(content.prompt)
      setCadence(frequency(content.calendar, content.intervalMinutes))
      if (content.calendar) {
        setClock(pad(content.calendar.hour) + ':' + pad(content.calendar.minute))
        setDays(content.calendar.days)
      } else {
        setStart(localDate(new Date(content.start)))
        if (content.intervalMinutes) {
          const unit = intervalUnit(content.intervalMinutes)
          setAmount(String(content.intervalMinutes / unit))
          setScale(unit)
        }
      }
      setDescription('')
      setDraftHint(zh ? '已填入草稿，请确认下方内容和时间。' : 'Draft ready. Review the instructions and time below.')
    } catch (e) {
      setDraftHint(e instanceof Error ? e.message : String(e))
    } finally {
      setDrafting(false)
    }
  }
  const save = async () => {
    if (!enabled || !context?.binding) return
    const draft: ScheduleDraft = {
      title: title.trim(), prompt: prompt.trim(), target, binding: context.binding, start: next, intervalMinutes: interval, calendar: rule
    }
    setBusy(true)
    try {
      await window.tboat.agent.schedules(task ? { action: 'update', id: task.id, draft } : { action: 'create', draft })
      onSaved()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }
  const models = target.kind === 'standalone' ? modelCatalog[target.agent]?.models ?? [] : []
  const model = target.kind === 'standalone' ? models.find(m => m.id === target.model) : undefined
  const frequencies: StudioSelectOption<Frequency>[] = [
    { value: 'daily', label: zh ? '每天' : 'Daily' },
    { value: 'weekdays', label: zh ? '工作日（周一至周五）' : 'Weekdays' },
    { value: 'weekly', label: zh ? '每周' : 'Weekly' },
    { value: 'interval', label: zh ? '按间隔' : 'Interval' },
    { value: 'once', label: zh ? '仅一次' : 'Once' }
  ]
  const labels = zh ? ['日', '一', '二', '三', '四', '五', '六'] : ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return <MotionModal open onClose={onClose} panelClassName="studio-popover flex max-h-[90vh] w-[min(600px,94vw)] flex-col overflow-hidden rounded-2xl text-[var(--ink-primary)]">
    <header className="flex shrink-0 items-center justify-between px-6 pb-2 pt-5">
      <h2 className="text-[16px] font-semibold">{task ? (zh ? '编辑定时任务' : 'Edit schedule') :
        sessionId ? (zh ? '安排定时跟进' : 'Schedule a follow-up') : (zh ? '新建定时任务' : 'New scheduled task')}</h2>
      <button type="button" className="rounded-lg p-1.5 hover:bg-[var(--bg-hover)]" onClick={onClose} aria-label={zh ? '关闭' : 'Close'}><X size={16}/></button>
    </header>
    <form className="flex min-h-0 flex-col" onSubmit={e => { e.preventDefault(); void save() }}>
      <div className="min-h-0 space-y-3 overflow-y-auto px-6 pb-4 pt-2">
        <div>
          <div className="studio-control flex items-center gap-2 rounded-xl px-3 py-1.5 focus-within:border-[var(--accent)]">
            <Sparkles size={15} className="shrink-0 text-[var(--accent-ink)]"/>
            <input autoFocus={initial.description !== undefined || !title} className="min-w-0 flex-1 bg-transparent py-1.5 text-body-sm outline-none"
              aria-label={zh ? '用一句话创建或修改任务' : 'Describe a task or change'}
              placeholder={task || title
                ? (zh ? '用一句话修改，例如改为每周五下午四点' : 'Describe a change, e.g. move to Fridays at 4 pm')
                : (zh ? '用一句话创建，例如每个工作日早上九点检查新提交' : 'Describe a task, e.g. review new commits weekdays at 9 am')}
              disabled={drafting || busy} value={description}
              onChange={e => { setDescription(e.target.value); setDraftHint('') }}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void generate()
                }
              }}/>
            <button type="button" className="shrink-0 rounded-lg px-2 py-1 text-caption font-medium text-[var(--accent-ink)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              disabled={!agentReady || !description.trim()} onClick={() => void generate()}>
              {drafting ? (zh ? '生成中…' : 'Drafting…') : (zh ? '生成草稿' : 'Draft')}
            </button>
          </div>
          {draftHint && <p role="status" className="mt-1.5 break-words text-caption text-[var(--accent-ink)]">{draftHint}</p>}
        </div>
        <fieldset className="min-w-0 space-y-3 disabled:opacity-60" disabled={drafting || busy}>
        <label className={row}>{zh ? '任务名称' : 'Name'}
          <input className={field} required value={title} onChange={e => setTitle(e.target.value)}
            placeholder={zh ? '例如，每日代码检查' : 'Daily code review'} />
        </label>
        <label className={row}>{zh ? '任务指令' : 'Instructions'}
          <textarea required rows={3} className={field + ' !h-auto min-h-20 resize-y leading-relaxed'} value={prompt} onChange={e => setPrompt(e.target.value)}
            placeholder={zh ? '告诉 Agent 要检查什么、如何处理、需要返回哪些结果…' : 'Describe the work and what the agent should report…'} />
        </label>
        <div className="flex flex-wrap items-end gap-2">
          <label className={row + ' min-w-[116px] flex-1'}>{zh ? '执行频率' : 'Frequency'}
            <StudioSelect<Frequency> size="md" align="left" value={cadence} options={frequencies} onChange={setCadence} />
          </label>
          {cadence === 'interval' && <>
            <label className={row + ' w-20'}>{zh ? '每隔' : 'Every'}
              <input className={field} required type="number" min="1" max={Math.floor(525600 / scale)} step="1" value={amount} onChange={e => setAmount(e.target.value)}/>
            </label>
            <StudioSelect size="md" align="left" ariaLabel={zh ? '间隔单位' : 'Unit'} value={String(scale)}
              onChange={value => setScale(Number(value))}
              options={[
                { value: '1', label: zh ? '分钟' : 'Minutes' },
                { value: '60', label: zh ? '小时' : 'Hours' },
                { value: '1440', label: zh ? '天' : 'Days' }
              ]} />
          </>}
          <label className={row + ' min-w-[150px] flex-1'}>{cadence === 'interval' ? (zh ? '首次执行' : 'First run') : (zh ? '执行时间' : 'Time')}
            {recurring
              ? <input className={field} required type="time" value={clock} onChange={e => setClock(e.target.value)}/>
              : <input className={field} required type="datetime-local" value={start} onChange={e => setStart(e.target.value)}/>}
          </label>
        </div>
        {cadence === 'weekly' && <div className="flex gap-1.5">
          {allDays.map(d => <button key={d} type="button" aria-pressed={days.includes(d)}
            className={'flex-1 rounded-lg py-1.5 text-caption ' + (days.includes(d) ? 'bg-[var(--accent)] text-[var(--accent-fg)]' : 'studio-control')}
            onClick={() => setDays(days.includes(d) ? days.filter(day => day !== d) : [...days, d])}>{zh ? '周' + labels[d] : labels[d]}</button>)}
        </div>}
        <div className="flex items-center gap-1.5 text-caption text-[var(--ink-muted)]">
          <Clock3 size={13}/>{valid ? <>
            {zh ? '下次执行' : 'Next run'} <span>{new Date(next).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}</span> · {timezone}
          </> : <span className="text-rose-600">{recurring ? (zh ? '请选择日期和时间' : 'Choose a day and time') : (zh ? '请设置有效的未来时间和间隔' : 'Choose a valid future time and interval')}</span>}
        </div>
        <div className="grid grid-cols-2 gap-3 border-t border-[var(--border-hairline)] pt-4">
          <label className={row}>{zh ? '运行方式' : 'Run in'}
            <StudioSelect size="md" align="left" value={target.kind}
              onChange={kind => setTarget(kind === 'standalone' ? standalone() : { kind: 'chat', sessionId: sessionId ?? choices[0].id })}
              options={[
                { value: 'standalone', label: zh ? '每次新建对话' : 'New chat each run' },
                { value: 'chat', label: zh ? '继续已有对话' : 'Existing chat', disabled: !choices.length }
              ]} />
          </label>
          {target.kind === 'chat'
            ? <label className={row}>{zh ? '跟进对话' : 'Chat'}
                <StudioSelect size="md" align="left" value={target.sessionId} onChange={sessionId => setTarget({ kind: 'chat', sessionId })}
                  options={[
                    ...(!choices.some(s => s.id === target.sessionId)
                      ? [{ value: target.sessionId, label: zh ? '对话不可用' : 'Chat unavailable', disabled: true }] : []),
                    ...choices.map(s => ({ value: s.id, label: `${s.title} · ${agentName(s.agentType)}` }))
                  ]} />
              </label>
            : <label className={row}>{zh ? '项目' : 'Project'}
                <StudioSelect size="md" align="left" value={target.projectId ?? ''}
                  onChange={id => setTarget({ ...target, projectId: id || null })}
                  options={[
                    { value: '', label: zh ? '不绑定项目' : 'No project' },
                    ...(target.projectId && !available.some(p => p.id === target.projectId)
                      ? [{ value: target.projectId, label: zh ? '项目不可用' : 'Project unavailable', disabled: true }] : []),
                    ...available.map(p => ({ value: p.id, label: p.name }))
                  ]} />
              </label>}
        </div>
        {template && target.kind === 'standalone' && !available.find(p => p.id === target.projectId)?.folderPath &&
          <p className="text-caption text-[var(--accent-ink)]">{zh ? '示例需要读取项目文件，请选择带本地目录的项目。' : 'Select a project with a local folder for this example.'}</p>}
        {target.kind === 'standalone' && <div className="grid grid-cols-2 gap-x-3 gap-y-2">
          {(target.worktree || available.find(p => p.id === target.projectId)?.folderPath) && (
            <div className="col-span-2 flex items-center justify-between gap-3">
              <div>
                <p className="text-body-sm font-medium">{zh ? '每次使用独立工作树' : 'New Git worktree each run'}</p>
                <p className="mt-0.5 text-caption text-[var(--ink-muted)]">
                  {zh ? '从当前提交新建分支，不带入未提交的改动。运行后可在对话中比较与合入。'
                    : 'Branch from HEAD without local edits. Review and apply changes from the run’s chat.'}
                </p>
              </div>
              <StudioSwitch ariaLabel={zh ? '每次使用独立工作树' : 'New Git worktree each run'}
                checked={Boolean(target.worktree)} onChange={worktree => setTarget({ ...target, worktree })} />
            </div>
          )}
          <label className={row}>Agent
            <StudioSelect<AgentKind> size="md" align="left" value={target.agent}
              onChange={agent => {
                const next = standalone(available.find(p => p.id === target.projectId), agent)
                setTarget({ ...next, permission: target.permission, worktree: target.worktree })
              }}
              options={AGENT_KINDS.map(value => ({
                value, label: agentName(value), disabled: !agents.includes(value)
              }))} />
          </label>
          <label className={row}>{zh ? '运行权限' : 'Permissions'}
            <StudioSelect<PermissionMode> size="md" align="left" value={target.permission}
              onChange={permission => setTarget({ ...target, permission })}
              options={PERMISSION_MODE_ORDER.map(value => ({ value, label: getPermissionModeMeta(value).label }))} />
          </label>
          <button type="button" aria-expanded={modelsOpen} onClick={() => setModelsOpen(!modelsOpen)}
            className="col-span-2 flex min-w-0 items-center gap-1.5 py-1 text-left text-caption text-[var(--ink-secondary)] hover:text-[var(--accent-ink)]">
            <ChevronRight size={14} className={'shrink-0 ' + (modelsOpen ? 'rotate-90' : '')} />
            <span className="shrink-0">{zh ? '模型与推理' : 'Model and reasoning'}</span>
            <span className="truncate text-[var(--ink-muted)]">{[model?.displayName || target.model || (zh ? 'Agent 默认' : 'Agent default'),
              target.effort && getEffortMeta(target.effort).label, target.tier === 'priority' && (zh ? '快速' : 'Fast')].filter(Boolean).join(' · ')}</span>
          </button>
          {modelsOpen && <>
          <label className={row}>{zh ? '模型' : 'Model'}
            <StudioSelect size="md" align="left" value={target.model ?? ''}
              onChange={value => {
                const id = value || null
                const m = models.find(m => m.id === id)
                setTarget({ ...target, model: id, effort: target.effort && m?.efforts.includes(target.effort) ? target.effort : m?.defaultEffort ?? null,
                  tier: m?.supportsFastTier ? settings.defaultServiceTier : 'default' })
              }}
              options={[
                { value: '', label: zh ? 'Agent 默认模型' : 'Agent default' },
                ...(target.model && !model ? [{ value: target.model, label: target.model }] : []),
                ...models.map(m => ({ value: m.id, label: m.displayName || m.id }))
              ]} />
          </label>
          <label className={row}>{zh ? '推理强度' : 'Reasoning effort'}
            <StudioSelect<ReasoningEffort | ''> size="md" align="left" value={target.effort ?? ''} disabled={!model?.efforts.length}
              onChange={value => setTarget({ ...target, effort: value || null })}
              options={[
                { value: '', label: zh ? '模型默认' : 'Default' },
                ...(target.effort && !model?.efforts.includes(target.effort)
                  ? [{ value: target.effort, label: getEffortMeta(target.effort).label }] : []),
                ...(model?.efforts ?? []).map(value => ({ value, label: getEffortMeta(value).label }))
              ]} />
          </label>
          </>}
        </div>}
        </fieldset>
        {context && <div className="space-y-1 break-words text-caption text-[var(--ink-secondary)]">
          <p>{[agentName(context.agent), context.account,
            ...(target.kind === 'chat' ? [context.model, context.effort && getEffortMeta(context.effort).label, getPermissionModeMeta(context.permission).label] : [])].filter(Boolean).join(' · ')}</p>
          <p className="break-all text-[var(--ink-muted)]">{[context.workspace, ...context.additionalDirectories ?? []].join(' · ')}</p>
        </div>}
      </div>
      {(error || (context && !context.binding)) && <p role="alert" className="shrink-0 break-words px-6 pb-3 text-caption text-rose-600">
        {error || (context && !hasManagedAccounts(context.agent)
          ? (zh ? '定时任务需要绑定账号，请选择已绑定账号的内置供应商。' : 'Scheduled tasks require a linked account. Choose a built-in provider with a linked account.')
          : (zh ? '请先登录该 Agent，或选择已登录的 Agent。' : 'Sign in to this agent or choose a signed-in agent.'))}
      </p>}
      <footer className="flex shrink-0 items-center gap-2 border-t border-[var(--border-hairline)] px-6 py-4">
        <p className="mr-auto max-w-[310px] text-caption text-[var(--ink-muted)]">
          {zh ? '切换空间后仍会运行。请保持本机在线、TBoat 运行及原账号登录。' :
            'Keep TBoat online and signed in. Runs continue when you switch spaces.'}
        </p>
        <button type="button" className="shrink-0 rounded-lg px-3 py-2 text-body-sm hover:bg-[var(--bg-hover)]" onClick={onClose}>{zh ? '取消' : 'Cancel'}</button>
        <button className="studio-primary inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3.5 py-2 text-body-sm disabled:opacity-40" disabled={!enabled} type="submit">
          {task ? (zh ? '保存更改' : 'Save') : (zh ? '创建任务' : 'Create task')}<ArrowRight size={14}/>
        </button>
      </footer>
    </form>
  </MotionModal>
}
