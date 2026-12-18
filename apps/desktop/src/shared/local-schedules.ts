import type { AgentKind, PermissionMode, ReasoningEffort, ServiceTier } from './types.js'

export interface StandaloneTarget {
  kind: 'standalone'
  projectId: string | null
  /** Start each run in a fresh checkout of the project's committed HEAD. */
  worktree?: boolean
  agent: AgentKind
  model: string | null
  effort: ReasoningEffort | null
  tier: ServiceTier
  permission: PermissionMode
}

export type ScheduleTarget = StandaloneTarget | { kind: 'chat'; sessionId: string }

// Local calendar time. Sunday = 0, matching Date.getDay().
export interface ScheduleCalendar {
  days: number[]
  hour: number
  minute: number
}

export function nextCalendarTime(calendar: ScheduleCalendar, after: number): number {
  const base = new Date(after)
  for (let offset = 0; offset <= 7; offset++) {
    const next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset, calendar.hour, calendar.minute)
    if (calendar.days.includes(next.getDay()) && next.getTime() > after) return next.getTime()
  }
  throw new RangeError('Invalid calendar schedule')
}

export interface ScheduleContent {
  title: string
  prompt: string
  start: number
  intervalMinutes: number
  calendar?: ScheduleCalendar
}

export interface ScheduleDraft extends ScheduleContent {
  target: ScheduleTarget
  binding: string
}

export type ScheduleSuggestion =
  | { kind: 'clarify'; question: string }
  | { kind: 'draft'; content: ScheduleContent }

export interface ScheduleContext {
  agent: AgentKind
  effort?: ReasoningEffort | null
  tier?: ServiceTier
  account: string | null
  workspace: string
  additionalDirectories?: string[]
  permission: PermissionMode
  model: string | null
  binding: string | null
}

export interface ScheduleRun {
  id?: string
  unread?: boolean
  due: number
  sessionId?: string
  worktreeBranch?: string
  manual?: boolean
  error?: string
  state: 'running' | 'finished' | 'failed' | 'interrupted' | 'offline' | 'busy' | 'space' | 'changed' | 'missing'
  messageId?: string
}

export interface LocalSchedule {
  id: string
  sessionId: string | null
  standalone?: StandaloneTarget
  calendar?: ScheduleCalendar
  title: string
  prompt: string
  context: ScheduleContext
  next: number | null
  intervalMinutes: number
  paused: boolean
  cancelled: boolean
  runs: ScheduleRun[]
}

export type ScheduleQuery =
  | { action: 'list'; summary?: boolean }
  | { action: 'read'; runIds: string[] }
  | { action: 'preview'; target: ScheduleTarget }
  | { action: 'suggest'; target: ScheduleTarget; binding: string; description: string; current?: ScheduleContent }
  | { action: 'create'; draft: ScheduleDraft }
  | { action: 'update'; id: string; draft: ScheduleDraft }
  | { action: 'run' | 'pause' | 'resume' | 'cancel' | 'delete'; id: string }

export interface ScheduleSnapshot {
  spaceKey: string
  unread: number
  context?: ScheduleContext
  suggestion?: ScheduleSuggestion
  tasks: LocalSchedule[]
}

export interface ScheduleChange {
  spaceKey: string
  unread: number
  sessionId?: string
  outcome?: { id: string; state: ScheduleRun['state'] }
}

export type ScheduleEvent = ScheduleChange | { spaceKey: string; openRun: string }

export function scheduleRunLabels(zh: boolean): Record<ScheduleRun['state'], string> {
  return zh ? {
    running: '运行中', finished: '已完成', failed: '执行失败', interrupted: '已中断',
    offline: '已跳过 · 离线或错过时间', busy: '已跳过 · 对话忙碌', changed: '已跳过 · 账号或配置变更',
    space: '已跳过 · 所属空间未登录', missing: '已停止 · 对话或目录不可用'
  } : {
    running: 'Running', finished: 'Completed', failed: 'Failed', interrupted: 'Interrupted',
    offline: 'Skipped · offline or missed', busy: 'Skipped · chat busy', changed: 'Skipped · account or settings changed',
    space: 'Skipped · workspace signed out', missing: 'Stopped · missing chat or folder'
  }
}
