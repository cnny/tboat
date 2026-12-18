import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, ArrowUpRight, CalendarClock, CalendarDays, ChevronRight, Clock3, FileText, GitPullRequest, History, Pause, Pencil, Play, Plus, ShieldCheck, Trash2 } from 'lucide-react'
import type { LocalSessionSummary, Project } from '../../shared/types'
import { scheduleRunLabels, type LocalSchedule, type ScheduleRun } from '../../shared/local-schedules'
import { useI18n } from '../i18n'
import { getPermissionModeMeta } from '../lib/utils'
import { EngineIcon } from './BrandMark'
import { useConfirm } from './ConfirmDialog'
import type { ScheduleEditorInput } from './ScheduleEditor'

interface Props {
  projects: Project[]
  sessions: LocalSessionSummary[]
  focusRun?: string
  onFocused: () => void
  macInset: boolean
  onBack: () => void
  onEditor: (params: ScheduleEditorInput) => void
  onOpenMessage: (sessionId: string, messageId?: string) => void
}

const iconButton = 'studio-action studio-action-icon'
const pad = (v: number) => String(v).padStart(2, '0')
const workdays = [1, 2, 3, 4, 5]

function describeTime(task: LocalSchedule, zh: boolean) {
  const { calendar, intervalMinutes: n } = task
  if (calendar) {
    const dayLabels = zh ? ['日', '一', '二', '三', '四', '五', '六'] : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    const days = [...workdays, 6, 0].filter(d => calendar.days.includes(d))
    const label = days.length === 7 ? (zh ? '每天' : 'Daily')
      : days.length === 5 && workdays.every(d => days.includes(d)) ? (zh ? '周一至周五' : 'Weekdays')
      : (zh ? '每周' : '') + days.map(d => dayLabels[d]).join(zh ? '、' : ', ')
    return label + ' ' + pad(calendar.hour) + ':' + pad(calendar.minute)
  }
  if (!n) return zh ? '仅一次' : 'Once'
  const scale = n % 1440 === 0 ? 1440 : n % 60 === 0 ? 60 : 1
  const unit = scale === 1440 ? (zh ? '天' : 'day') : scale === 60 ? (zh ? '小时' : 'hour') : (zh ? '分钟' : 'minute')
  return zh ? '每 ' + n / scale + ' ' + unit : 'Every ' + (n === scale ? unit : n / scale + ' ' + unit + 's')
}

export function SchedulesView({ projects, sessions, focusRun, onFocused, macInset, onBack, onEditor, onOpenMessage }: Props) {
  const { locale, t } = useI18n()
  const confirm = useConfirm()
  const zh = locale.startsWith('zh')
  const [tasks, setTasks] = useState<LocalSchedule[]>()
  const [history, setHistory] = useState(Boolean(focusRun))
  const [expanded, setExpanded] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const refresh = useCallback(async () => {
    try {
      const data = await window.tboat.agent.schedules({ action: 'list' })
      setTasks(data.tasks)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])
  useEffect(() => {
    void refresh()
    return window.tboat.agent.onSchedulesChanged(() => void refresh())
  }, [refresh])
  const act = async (task: LocalSchedule, action: 'run' | 'pause' | 'resume' | 'delete') => {
    if (action === 'delete') {
      const confirmed = await confirm({
        title: zh ? '删除定时任务' : 'Delete scheduled task',
        details: task.title,
        description: zh ? '执行记录会一并删除，已生成的对话会保留。' : 'This also deletes the run history. Existing chats will be kept.',
        confirmLabel: t('common.delete'),
        danger: true
      })
      if (!confirmed) return
    }
    setBusy(true)
    setError('')
    try {
      const data = await window.tboat.agent.schedules({ action, id: task.id })
      setTasks(data.tasks)
      if (action === 'run') setExpanded(task.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  const time = (ms: number) => new Date(ms).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
  const runLabel = scheduleRunLabels(zh)
  const unreadIds = (tasks ?? []).flatMap(task => task.runs.flatMap(run => run.id && run.unread ? [run.id] : []))
  const markRead = useCallback((runIds: string[]) => {
    void window.tboat.agent.schedules({ action: 'read', runIds }).catch(err => {
      setError(err instanceof Error ? err.message : String(err))
    })
  }, [])
  useEffect(() => {
    if (!focusRun) return
    if (!history) { setHistory(true); return }
    if (!tasks) return
    const row = document.getElementById('scheduled-run-' + focusRun)
    if (row) {
      row.focus({ preventScroll: true })
      row.scrollIntoView({ block: 'center' })
      markRead([focusRun])
    }
    onFocused()
  }, [focusRun, history, tasks, markRead, onFocused])
  function runRow(task: LocalSchedule, run: ScheduleRun, index: number) {
    const id = run.sessionId ?? (run.messageId ? task.sessionId : null)
    const canOpen = id && sessions.some(s => s.id === id)
    const color = run.state === 'finished' ? 'text-emerald-600 dark:text-emerald-400'
      : run.state === 'running' ? 'text-[var(--accent-ink)]' : 'text-amber-700 dark:text-amber-400'
    return <div key={run.id ?? task.id + '-' + run.due + '-' + index} tabIndex={-1}
      id={run.id ? 'scheduled-run-' + run.id : undefined}
      className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3 text-caption outline-none focus:bg-[var(--bg-active)]">
      {run.unread && <span className="size-1.5 rounded-full bg-rose-500" aria-label={zh ? '未读' : 'Unread'} />}
      <div className="min-w-0 flex-1">
        {history && <p className="mb-1 truncate text-body-sm font-medium">{task.title}</p>}
        <p className="text-[var(--ink-muted)]">{time(run.due)} · {run.manual ? (zh ? '手动' : 'Manual') : (zh ? '定时' : 'Scheduled')}</p>
        {run.worktreeBranch && <p className="mt-1 truncate font-mono text-[var(--ink-secondary)]" title={run.worktreeBranch}>{run.worktreeBranch}</p>}
        {run.error && <p className="mt-1 break-words text-rose-600">{run.error}</p>}
      </div>
      <span className={color}>{runLabel[run.state]}</span>
      {run.unread && run.id && <button type="button" className="studio-action" onClick={() => markRead([run.id!])}>
        {zh ? '标为已读' : 'Mark read'}
      </button>}
      {id && <button disabled={!canOpen} className="studio-action studio-action-accent" onClick={() => {
        if (run.id && run.unread) markRead([run.id])
        onOpenMessage(id, run.messageId)
      }}>
        {canOpen ? (zh ? '查看对话' : 'Open chat') : (zh ? '对话不可用' : 'Chat unavailable')}<ArrowUpRight size={14}/>
      </button>}
    </div>
  }
  const templates = [
    { icon: GitPullRequest, title: zh ? '每日代码检查' : 'Daily code review',
      desc: zh ? '检查最近提交，找出可能引起回归的改动。' : 'Review recent commits for regressions.',
      prompt: zh ? '检查当前项目最近 24 小时的 Git 提交，按风险列出可能的回归、相关文件和建议验证步骤。没有新提交时简要说明。只读检查，不修改文件。'
        : 'Review Git commits from the last 24 hours for likely regressions. List files and verification steps by risk. Report when no commits were found. Do not modify files.',
      calendar: { days: [...workdays, 6, 0], hour: 9, minute: 0 } },
    { icon: ShieldCheck, title: zh ? '工作日测试巡检' : 'Weekday test check',
      desc: zh ? '运行项目已有检查，汇总失败原因。' : 'Run existing checks and summarize failures.',
      prompt: zh ? '按项目说明运行已有的本地测试，汇总通过数、失败项和可能原因。不要改动源码、安装依赖或访问生产环境，无法运行时说明原因。'
        : 'Run existing local tests according to project instructions. Summarize passes, failures and likely causes. Do not edit source, install dependencies, or access production. Explain any blockers.',
      calendar: { days: workdays, hour: 10, minute: 0 } },
    { icon: FileText, title: zh ? '每周进展汇总' : 'Weekly progress report',
      desc: zh ? '整理本周已完成的工作和待跟进事项。' : 'Summarize completed work and follow-ups.',
      prompt: zh ? '只读查看当前项目本周的提交与变更，按功能整理已完成的工作、仍需确认的问题和下周建议。附上关键提交作为依据，结果只返回到对话。'
        : 'Review this week’s changes without modifying files. Summarize completed work by feature, open questions and next steps. Cite relevant commits and report only in the chat.',
      calendar: { days: [5], hour: 17, minute: 0 } }
  ]
  const runs = history ? (tasks ?? []).flatMap(task => task.runs.map(run => ({ task, run }))).sort((a, b) => b.run.due - a.run.due) : []
  const actionLabel = zh ? '新建定时任务' : 'New scheduled task'
  return <section className="flex h-full min-w-0 flex-1 flex-col bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
    <header className={'titlebar-drag flex h-[var(--chrome-header-h)] shrink-0 items-center gap-2 border-b border-[var(--border-hairline)] pr-5 ' + (macInset ? 'pl-20' : 'pl-3')}>
      <button type="button" className={iconButton + ' titlebar-no-drag'} onClick={onBack}
        aria-label={zh ? '返回对话' : 'Back to chat'}><ArrowLeft size={16}/></button>
      <span className="text-body-sm font-medium">{zh ? '定时任务' : 'Scheduled tasks'}</span>
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-[940px] px-[clamp(20px,5vw,64px)] py-10">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-1">
            {[false, true].map(h => <button type="button" key={String(h)} aria-pressed={h === history}
              className="studio-action h-8 px-3 text-body-sm"
              onClick={() => setHistory(h)}>
              {h ? <History size={15}/> : <CalendarDays size={15}/>}
              {h ? (zh ? '运行记录' : 'Runs') : (zh ? '任务列表' : 'Tasks')}
              {h && unreadIds.length > 0 && <span className="text-caption text-[var(--accent-ink)]">{unreadIds.length}</span>}
            </button>)}
          </div>
          {history && unreadIds.length > 0 && <button type="button" className="studio-action ml-auto" onClick={() => markRead(unreadIds)}>
            {zh ? '全部标为已读' : 'Mark all read'}
          </button>}
          <button type="button" onClick={() => { setHistory(false); onEditor({}) }} className="studio-action studio-action-accent"><Plus size={14}/>{actionLabel}</button>
        </div>
        {error && <p role="alert" className="mt-4 break-words text-body-sm text-rose-600">{error}</p>}
        {!tasks && !error && <p className="py-12 text-center text-body-sm text-[var(--ink-muted)]">{zh ? '正在加载…' : 'Loading…'}</p>}
        {tasks && (history ? <div className="mt-6 divide-y divide-[var(--border-hairline)]">
          {!runs.length && <p className="py-16 text-center text-body-sm text-[var(--ink-muted)]">{zh ? '任务运行后，可在这里查看结果。' : 'Completed runs will appear here.'}</p>}
          {runs.map(({ task, run }, index) => runRow(task, run, index))}
        </div> : !tasks.length ? (
          <div className="pt-[clamp(40px,8vh,96px)]">
            <CalendarClock className="mb-5 text-[var(--accent-ink)]" size={34} strokeWidth={1.5}/>
            <h1 className="text-[24px] font-semibold tracking-tight">{zh ? '创建第一个定时任务' : 'Create your first scheduled task'}</h1>
            <p className="mt-2 max-w-[580px] text-body leading-relaxed text-[var(--ink-secondary)]">
              {zh ? '每次运行可以新开对话，也可以继续已有对话。选择示例后，你可以修改指令和时间。'
                : 'Start from scratch or use an example. Run in a fresh chat each time or continue an existing one.'}
            </p>
            <div className="mt-8 grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,192px),1fr))]">
              {templates.map(({ icon: Icon, ...template }) => <button type="button" key={template.title}
                onClick={() => onEditor({ template })}
                className="studio-control flex flex-col items-start gap-2 rounded-xl p-4 text-left hover:!border-[var(--accent)]">
                <div className="mb-3 flex w-full items-center justify-between text-[var(--ink-muted)]"><Icon size={19} strokeWidth={1.55}/><ArrowUpRight size={14}/></div>
                <span className="text-body-sm font-semibold">{template.title}</span>
                <span className="text-caption leading-relaxed text-[var(--ink-secondary)]">{template.desc}</span>
              </button>)}
            </div>
          </div>
        ) : <div className="mt-6 divide-y divide-[var(--border-hairline)]">
          {tasks.map(task => {
            const running = task.runs.some(r => r.state === 'running')
            const opened = task.id === expanded
            const status = task.cancelled ? (zh ? '已取消' : 'Cancelled') : task.paused ? (zh ? '已暂停' : 'Paused')
              : task.next ? (zh ? '下次 ' : 'Next ') + time(task.next) : (zh ? '已结束' : 'Ended')
            const location = task.standalone
              ? (projects.find(p => p.id === task.standalone?.projectId)?.name || (task.standalone.projectId ? task.context.workspace : zh ? '不绑定项目' : 'No project'))
              : sessions.find(s => s.id === task.sessionId)?.title || (zh ? '原对话不可用' : 'Chat unavailable')
            const label = task.paused ? (zh ? '恢复' : 'Resume') : (zh ? '暂停' : 'Pause')
            const edit = zh ? '编辑' : 'Edit'
            const remove = zh ? '删除' : 'Delete'
            return <article key={task.id} className="py-4">
              <div className="flex flex-wrap items-center gap-3">
                <button type="button" className="flex min-w-[min(100%,220px)] flex-1 items-start gap-3 text-left" aria-expanded={opened}
                  onClick={() => setExpanded(opened ? null : task.id)}>
                  <ChevronRight size={15} className={'mt-1 shrink-0 text-[var(--ink-muted)] ' + (opened ? 'rotate-90' : '')}/>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2">
                      {task.runs.some(run => run.unread) && <span className="size-1.5 shrink-0 rounded-full bg-rose-500" aria-label={zh ? '未读' : 'Unread'} />}
                      <span className="truncate text-body font-semibold">{task.title}</span>
                      {task.runs[0] && <span className="truncate text-caption text-[var(--accent-ink)]">{zh ? '最近一次 · ' : 'Latest · '}{runLabel[task.runs[0].state]}</span>}
                    </div>
                    <div className="flex items-center gap-1.5 text-caption text-[var(--ink-secondary)]">
                      <EngineIcon kind={task.context.agent} size={13}/>
                      <span className="truncate">{task.standalone ? (zh ? '新对话' : 'New chat') : (zh ? '跟进' : 'Follow-up')}
                        {task.standalone?.worktree && (zh ? ' · 独立工作树' : ' · Worktree')} · {location}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 text-caption text-[var(--ink-muted)]">
                      <span className="inline-flex items-center gap-1"><Clock3 size={12}/>{describeTime(task, zh)}</span>
                      <span>{status}</span>
                    </div>
                  </div>
                </button>
                <div className="ml-auto flex shrink-0 items-center gap-1">
                  <button type="button" disabled={busy || running} className="studio-action studio-action-accent"
                    onClick={() => void act(task, 'run')}><Play size={12} fill="currentColor"/>{zh ? '立即运行' : 'Run now'}</button>
                  {task.next !== null && <button type="button" className={iconButton} title={label} aria-label={label} disabled={busy}
                    onClick={() => void act(task, task.paused ? 'resume' : 'pause')}>
                    {task.paused ? <Play size={15}/> : <Pause size={15}/>}
                  </button>}
                  <button type="button" className={iconButton} title={edit} aria-label={edit}
                    disabled={busy || running} onClick={() => onEditor({ task })}><Pencil size={15}/></button>
                  <button type="button" className={iconButton + ' hover:text-rose-600 dark:hover:text-rose-400'} title={remove} aria-label={remove}
                    disabled={busy || running} onClick={() => void act(task, 'delete')}><Trash2 size={15}/></button>
                </div>
              </div>
              {opened && <div className="ml-7 mt-3 rounded-xl bg-[var(--bg-subtle)]/60 px-4 py-3">
                <p className="whitespace-pre-wrap break-words text-body-sm leading-relaxed">{task.prompt}</p>
                <p className="mt-2 break-words text-caption text-[var(--ink-secondary)]">
                  {[task.context.account, task.context.model, getPermissionModeMeta(task.context.permission).label].filter(Boolean).join(' · ')}
                </p>
                <p className="mt-1 break-all text-caption text-[var(--ink-muted)]">{task.context.workspace}</p>
                {!!task.runs.length && <div className="mt-3 max-h-56 divide-y divide-[var(--border-hairline)] overflow-y-auto border-t border-[var(--border-hairline)]">
                  {task.runs.map((run, i) => runRow(task, run, i))}
                </div>}
              </div>}
            </article>
          })}
        </div>)}
        {!!tasks?.length && !history && <p className="mt-6 text-caption text-[var(--ink-muted)]">
          {zh ? '按本机时间执行，切换空间后仍会运行。请保持 TBoat 在线并登录原账号，错过的任务不会补跑。'
            : 'Runs continue across spaces. Keep TBoat online and signed in. Missed runs are skipped.'}
        </p>}
      </div>
    </div>
  </section>
}
