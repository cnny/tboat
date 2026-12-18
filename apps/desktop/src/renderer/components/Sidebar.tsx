import React, { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowDownWideNarrow,
  ArrowLeft,
  ArrowRightLeft,
  Ban,
  BellDot,
  Building2,
  CalendarDays,
  CalendarSync,
  Check,
  ChevronRight,
  ChevronDown,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDot,
  Copy,
  Download,
  Folder,
  FolderOpen,
  FolderPlus,
  GitFork,
  Hash,
  Inbox,
  Kanban,
  MailCheck,
  MessageSquare,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings2,
  Trash2,
  User,
  Users,
  X
} from 'lucide-react'
import type {
  LocalSessionSummary,
  Project,
  SpaceKind,
  StageProjectBinding,
  TboatAuthState,
  TboatSpaceState
} from '../../shared/types'
import {
  agentName,
  deriveMyRequirementPerspective,
  type SprintDepartment,
  type MyRequirementPerspective
} from '@tboat/protocol'
import { useI18n } from '../i18n'
import { deriveRequirementFlowSummary, formatRequirementFlowText, getRequirementDerivedStatus } from '../lib/requirement-pipeline'
import { copyText, PRIORITY_RANK, sortSessions, type Requirement, type RequirementConversation, type RequirementNotification, type Sprint } from '../lib/utils'
import { TBoatAppIcon } from './BrandMark'
import { MotionCollapse, PortalPopover } from './Motion'
import { renderProjectIcon } from './ProjectModal'
import {
  getMyPerspectiveStatusMeta, getStageStatusTone, REQ_TONE_STYLES, RequirementPriorityLabel, RequirementUnread,
  sessionActivity, SessionActivityBadge, topActivity,
  type SessionActivity
} from './RequirementFlowPrimitives'
import { getReviewRequests } from './ReviewRequests'
import { SessionTime } from './SessionTime'
import { requirementSprintOptions, sprintStatusText } from './SprintControls'
import { PropertyPillSelect } from './StudioControls'
import { useToast } from './Toast'

const DEFAULT_SIDEBAR_WIDTH = 248
const MIN_SIDEBAR_WIDTH = 200
const MAX_SIDEBAR_WIDTH = 380
const SESSION_LIST_LIMIT = 10

interface SidebarProps {
  navigation: React.ReactNode
  tools: React.ReactNode
  isEnterpriseSpace: boolean
  isMac: boolean
  width?: number
  onWidthChange?: (nextWidth: number) => void
  sidebarCollapsed: boolean
  onToggleSidebar: () => void
  onOpenCommandPalette: () => void
  projects: Project[]
  onCreateProject: () => void
  onEditProject: (project: Project) => void
  onCreateSessionInProject: (project: Project) => void
  sessions: LocalSessionSummary[]
  activeSessionId: string | null
  onSelectSession: (id: string) => void
  onRenameSession: (id: string, title: string) => void
  onTogglePinSession: (id: string, pinned: boolean) => void
  onForkSession: (id: string) => void
  onExportSession: (id: string) => void
  onDeleteSession: (id: string) => void
  onMoveSessionToEnterprise?: (id: string) => void
  onPromoteSessionToRequirement?: (id: string) => void
  spaceState: TboatSpaceState | null
  onSwitchSpace: (kind: SpaceKind) => void
  onSwitchTeam?: (teamId: string) => void
  onOpenEnterprise?: () => void
  authState: TboatAuthState | null
  // Enterprise requirement workbench
  sprints: Sprint[]
  departments: SprintDepartment[]
  onMoveRequirement: (id: string, sprintId: string | null) => void
  activeSprint?: Sprint | null
  requirements: Requirement[]
  activeRequirementId?: string | null
  activeReqTabKind: 'group_chat' | 'session'
  requirementTabsByReqId: ReadonlyMap<string, LocalSessionSummary[]>
  conversationsByReqId: ReadonlyMap<string, RequirementConversation[]>
  unreadRepliesBySessionId: Record<string, number>
  unreadRequirementIds?: Set<string>
  mentionRequirementIds?: Set<string>
  unreadNotifications?: RequirementNotification[]
  stageProjectBindings?: Record<string, StageProjectBinding>
  onSelectRequirement?: (requirement: Requirement) => void
  onSelectRequirementGroup: (requirement: Requirement) => void
  onMarkRead: (sessionIds: string[], group?: { id: string; seq: number }) => void
  onCreateRequirementSession: (requirement: Requirement, stageId: string | null) => void
  onOpenRequirementBoard: (requirementId?: string) => void
}

type MenuTarget = { kind: 'session' | 'requirement' | 'group'; id: string }
type RowMenu = MenuTarget & { anchorEl?: HTMLElement; point?: { x: number; y: number }; selectSprint?: boolean }
type MenuAction = {
  key?: string
  icon: typeof Plus
  label: string
  detail?: string
  run: () => void
  divider?: boolean
  danger?: boolean
  disabledReason?: string
}

const requirementStates = {
  todo: [Circle, 'text-[var(--ink-muted)]'],
  in_progress: [CircleDot, 'text-sky-700 dark:text-sky-300'],
  blocked: [CircleAlert, 'text-rose-700 dark:text-rose-300'],
  done: [CircleCheck, 'text-emerald-700 dark:text-emerald-300'],
  canceled: [Ban, 'text-[var(--ink-muted)]']
} as const

type RequirementState = keyof typeof requirementStates
const stateOrder: RequirementState[] = ['in_progress', 'blocked', 'todo', 'done', 'canceled']
const workbenchSortModes = ['default', 'priority', 'activity', 'deadline', 'created'] as const
type WorkbenchSort = typeof workbenchSortModes[number]

interface SidebarRequirement {
  req: Requirement
  conversations: RequirementConversation[]
  lastActivity: number
  perspective: MyRequirementPerspective
  status: RequirementState
  review: boolean
  mention: boolean
  groupUnread: number
  activity: SessionActivity
  notification: boolean
}

interface StatusFolder {
  key: string
  status: RequirementState
  items: SidebarRequirement[]
}

interface SprintFolder {
  key: string
  sprint: Sprint | null
  archived: boolean
  items: SidebarRequirement[]
  sections: StatusFolder[]
}

function lastRequirementActivity(req: Requirement, conversations: RequirementConversation[]) {
  let latest = Date.parse(req.updatedAt)
  if (req.groupLatestMessageAt) latest = Math.max(latest, Date.parse(req.groupLatestMessageAt))
  for (const entry of conversations) {
    // As with session ordering, an AI response alone does not move a private chat up.
    const sentAt = 'kind' in entry ? entry.lastMessageAt : entry.lastUserMessageAt
    if (sentAt) latest = Math.max(latest, Date.parse(sentAt))
  }
  return latest
}

function compareRequirements(a: SidebarRequirement, b: SidebarRequirement, mode: WorkbenchSort) {
  if (mode === 'priority' && a.req.priority !== b.req.priority) {
    return PRIORITY_RANK[a.req.priority] - PRIORITY_RANK[b.req.priority]
  }
  if (mode === 'activity' && a.lastActivity !== b.lastActivity) return b.lastActivity - a.lastActivity
  if (mode === 'deadline' && a.req.dueDate !== b.req.dueDate) {
    if (!a.req.dueDate || !b.req.dueDate) return Number(!!b.req.dueDate) - Number(!!a.req.dueDate)
    return a.req.dueDate.localeCompare(b.req.dueDate)
  }
  if (mode === 'created' && a.req.createdAt !== b.req.createdAt) return b.req.createdAt.localeCompare(a.req.createdAt)
  return Number(b.review) - Number(a.review) ||
    Number(b.perspective.hasPendingChange) - Number(a.perspective.hasPendingChange) ||
    Number(b.mention) - Number(a.mention) ||
    Number(b.notification) - Number(a.notification) ||
    b.req.updatedAt.localeCompare(a.req.updatedAt)
}

function readWorkbenchSort(storageKey: string | null) {
  let saved = null
  try {
    if (storageKey) saved = localStorage.getItem(storageKey)
  } catch {
    // Keep the default order when local preferences are unavailable.
  }
  return { storageKey, mode: workbenchSortModes.find(mode => mode === saved) ?? workbenchSortModes[0] }
}

function useWorkbenchSort(storageKey: string | null) {
  const [saved, setSaved] = useState(() => readWorkbenchSort(storageKey))
  if (saved.storageKey !== storageKey) setSaved(readWorkbenchSort(storageKey))

  function change(mode: WorkbenchSort) {
    setSaved({ storageKey, mode })
    if (!storageKey) return
    try {
      if (mode === 'default') localStorage.removeItem(storageKey)
      else localStorage.setItem(storageKey, mode)
    } catch {
      // The selection still applies in this window.
    }
  }
  return [saved.mode, change] as const
}

function readSidebarIds(storageKey: string | null) {
  const ids = new Set<string>()
  if (storageKey) {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
      if (Array.isArray(saved)) {
        for (const id of saved) if (typeof id === 'string') ids.add(id)
      }
    } catch {
      // Local preferences can be unavailable in a restricted window.
    }
  }
  return { storageKey, ids }
}

function useSidebarIds(storageKey: string | null) {
  const [saved, setSaved] = useState(() => readSidebarIds(storageKey))
  if (saved.storageKey !== storageKey) setSaved(readSidebarIds(storageKey))

  function toggle(id: string) {
    if (!storageKey) return
    const ids = new Set(saved.ids)
    if (ids.has(id)) ids.delete(id)
    else ids.add(id)
    setSaved({ storageKey, ids })
    try {
      if (ids.size) localStorage.setItem(storageKey, JSON.stringify([...ids]))
      else localStorage.removeItem(storageKey)
    } catch {
      // Keep the current window usable without persistent storage.
    }
  }
  return [saved.ids, toggle] as const
}

function SidebarSectionHeader({ label, open, onToggle, action, children }: {
  label: string
  open?: boolean
  onToggle?: () => void
  action?: { label: string; icon: typeof Plus; onClick?: () => void }
  children?: React.ReactNode
}) {
  return (
    <div className="sidebar-section-header">
      {onToggle ? (
        <button type="button" className="sidebar-section-toggle" aria-expanded={open} onClick={onToggle}>
          <span className="truncate">{label}</span>
          <ChevronRight strokeWidth={1.7} className="size-3.5 shrink-0" />
        </button>
      ) : <span className="truncate">{label}</span>}
      {children}
      {action && (
        <button type="button" className="studio-action studio-action-icon" onClick={action.onClick}
          title={action.label} aria-label={action.label}>
          <action.icon strokeWidth={1.6} className="size-4" />
        </button>
      )}
    </div>
  )
}

function ArchiveFolder({ label, count, open, onToggle, items = [], children }: {
  label: string
  count: number
  open: boolean
  onToggle: () => void
  items?: SidebarRequirement[]
  children: React.ReactNode
}) {
  return (
    <div className="sidebar-archive">
      <button type="button" className="requirement-folder" aria-expanded={open} onClick={onToggle}>
        <Archive strokeWidth={1.6} className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {!open && items.length > 0 && <CollapsedFolderIndicators items={items} />}
        <span className="requirement-folder-count">{count}</span>
        <ChevronRight strokeWidth={1.7} className="requirement-chevron size-3.5 shrink-0" />
      </button>
      <MotionCollapse open={open} unmountOnExit>
        <div className="sidebar-archive-contents">{children}</div>
      </MotionCollapse>
    </div>
  )
}

function CollapsedFolderIndicators({ items, sessionActivities = [] }: {
  items: SidebarRequirement[]
  sessionActivities?: SessionActivity[]
}) {
  const { t } = useI18n()
  const unread = items.reduce((sum, item) => sum + item.groupUnread, 0)
  const mentioned = items.some(item => item.mention)
  const activity = topActivity([...sessionActivities, ...items.map(item => item.activity)])
  return <>
    {!unread && !mentioned && items.some(item => item.notification)
      ? <BellDot className="size-3.5 shrink-0 text-amber-700 dark:text-amber-300" aria-label={t('notif.unreadDot')} />
      : <RequirementUnread count={unread} mention={mentioned} />}
    <SessionActivityBadge variant="icon" activity={activity} />
  </>
}

function SessionList<T extends RequirementConversation>({
  entries, activeSessionId, unreadRepliesBySessionId, indent, children
}: {
  entries: T[]
  activeSessionId: string | null
  unreadRepliesBySessionId: Record<string, number>
  indent: string
  children: (entry: T, index: number) => React.ReactNode
}) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  // The fixed group chat precedes the requirement's individual sessions.
  const limit = SESSION_LIST_LIMIT + (entries[0] && 'kind' in entries[0] ? 1 : 0)
  const overflow = entries.slice(limit)
  const activeInOverflow = overflow.some(entry => 'id' in entry && entry.id === activeSessionId)

  // Reveal a session opened from search or a notification, but respect a manual collapse.
  useEffect(() => {
    if (activeInOverflow) setExpanded(true)
  }, [activeSessionId, activeInOverflow])

  return <>
    {(expanded ? entries : entries.slice(0, limit)).map(children)}
    {overflow.length > 0 && (
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(open => !open)}
        className={`flex min-h-7 w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-caption text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] ${indent}`}>
        <ChevronDown strokeWidth={1.6} className={`size-3.5 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} />
        <span className="min-w-0 flex-1">{expanded ? t('sidebar.showFewerChats') : t('sidebar.showMoreChats', { count: overflow.length })}</span>
        {!expanded && <SessionActivityBadge variant="icon" activity={topActivity(overflow.map(entry =>
          sessionActivity(entry, 'id' in entry ? unreadRepliesBySessionId[entry.id] : 0)))} />}
      </button>
    )}
  </>
}

function RequirementPreview({ req, projectName, attention, group }: {
  req: Requirement
  projectName?: string
  attention?: string | null
  group?: Extract<RequirementConversation, { kind: 'group_chat' }>
}) {
  const { t } = useI18n()
  const options = { canceled: Boolean(req.canceledAt), handoffs: req.latestHandoffs }
  const flow = deriveRequirementFlowSummary(req.stages, options)
  const stages = flow.phase === 'active' ? flow.activeStages
    : flow.phase === 'blocked' ? flow.blockedStages
    : flow.phase === 'handed_off' && flow.lastCompletedStage && flow.nextPendingStage
      ? [flow.lastCompletedStage, flow.nextPendingStage]
    : flow.phase === 'not_started' && flow.nextPendingStage ? [flow.nextPendingStage] : []

  return (
    <div className="w-[17rem] max-w-full text-caption text-[var(--ink-secondary)]">
      <div className="flex items-center justify-between gap-3 text-[var(--ink-muted)]">
        <span className="shrink-0 font-mono tabular-nums">{req.code}</span>
        {group ? (
          <span className="flex items-center gap-1.5">
            <Users className="size-3.5" />{t('req.groupChat.tabTitle')}
            <SessionActivityBadge activity={sessionActivity(group)} />
          </span>
        ) : req.ownerDisplayName && (
          <span className="flex min-w-0 items-center gap-1.5">
            <User className="size-3.5 shrink-0" />
            <span className="truncate"><span className="sr-only">{t('req.create.ownerLabel')} </span>{req.ownerDisplayName}</span>
          </span>
        )}
      </div>
      <div className="mt-1.5 line-clamp-3 wrap-anywhere text-body font-semibold leading-snug text-[var(--ink-primary)] [text-spacing-trim:trim-start]">
        {req.title}
      </div>
      {projectName && (
        <div className="mt-2 flex items-start gap-2">
          <Folder className="mt-0.5 size-3.5 shrink-0 text-[var(--ink-muted)]" />
          <span className="wrap-anywhere">{projectName}</span>
        </div>
      )}
      {!group && req.dueDate && (
        <div className="mt-1.5 flex items-center gap-2">
          <CalendarDays className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
          <time dateTime={req.dueDate}>{t('req.dueDate')} {req.dueDate}</time>
        </div>
      )}
      <div className="mt-3 grid gap-2 border-t border-[var(--border-hairline)] pt-2.5">
        {attention ? (
          <span className={REQ_TONE_STYLES.warning.text}>{attention}</span>
        ) : stages.length ? stages.map(stage => {
          const tone = REQ_TONE_STYLES[getStageStatusTone(stage.status)]
          return (
            <div key={stage.id} className="flex items-baseline justify-between gap-4">
              <span className="wrap-anywhere text-body-sm">{stage.name}</span>
              <span className={`inline-flex shrink-0 items-center gap-1.5 ${tone.text}`}>
                <span className={`size-1.5 rounded-full ${tone.dot}`} />
                {t(`req.stageStatus.${stage.status}`)}
              </span>
            </div>
          )
        }) : formatRequirementFlowText(req.stages, t, { ...options, emptyFallback: t(`req.boardStatus.${flow.status}`) })}
      </div>
    </div>
  )
}

function SidebarPreviewButton({ preview, previewEnabled, className, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  preview: () => React.ReactNode
  previewEnabled: boolean
}) {
  const id = React.useId()
  const [phase, setPhase] = useState<'waiting' | 'visible' | null>(null)
  const dismiss = useCallback(() => setPhase(null), [])

  useEffect(() => {
    if (!phase) return
    const timer = phase === 'waiting' ? window.setTimeout(() => setPhase('visible'), 380) : undefined
    window.addEventListener('blur', dismiss)
    window.addEventListener('scroll', dismiss, true)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('scroll', dismiss, true)
    }
  }, [phase, dismiss])

  const info = previewEnabled && phase === 'visible' ? preview() : null
  return <>
    <button {...props} className={`sidebar-preview-trigger ${className}`} aria-describedby={info ? id : undefined}
      onMouseEnter={event => { if (previewEnabled && !event.buttons) setPhase('waiting') }}
      onMouseLeave={dismiss} onPointerDown={dismiss} />
    {info && (
      <PortalPopover open onClose={dismiss} fixedPosition={{ pointerEvents: 'none' }}
        className="sidebar-preview overflow-hidden rounded-xl px-4 py-3">
        <div id={id} role="tooltip">{info}</div>
      </PortalPopover>
    )}
  </>
}

export function Sidebar({
  isMac,
  navigation,
  tools,
  isEnterpriseSpace,
  width = DEFAULT_SIDEBAR_WIDTH,
  onWidthChange,
  sidebarCollapsed,
  onToggleSidebar,
  onOpenCommandPalette,
  projects,
  onCreateProject,
  onEditProject,
  onCreateSessionInProject,
  sessions,
  activeSessionId,
  onSelectSession,
  onRenameSession,
  onTogglePinSession,
  onForkSession,
  onExportSession,
  onDeleteSession,
  onMoveSessionToEnterprise,
  onPromoteSessionToRequirement,
  spaceState,
  onSwitchSpace,
  onSwitchTeam,
  onOpenEnterprise,
  authState,
  sprints,
  departments,
  onMoveRequirement,
  activeSprint = null,
  requirements,
  activeRequirementId = null,
  activeReqTabKind,
  requirementTabsByReqId,
  conversationsByReqId,
  unreadRepliesBySessionId,
  unreadRequirementIds,
  mentionRequirementIds,
  unreadNotifications = [],
  stageProjectBindings = {},
  onSelectRequirement,
  onSelectRequirementGroup,
  onMarkRead,
  onCreateRequirementSession,
  onOpenRequirementBoard
}: SidebarProps): React.JSX.Element {
  const { t, locale } = useI18n()
  const toast = useToast()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState('')
  const [menu, setMenu] = useState<RowMenu | null>(null)
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false)
  const workspaceTriggerRef = useRef<HTMLButtonElement | null>(null)

  // Personal space projects default expanded; Enterprise space projects default collapsed (single-row compact folders)
  const [personalCollapsedProjects, setPersonalCollapsedProjects] = useState<Record<string, boolean>>({})
  const [enterpriseExpandedProjects, setEnterpriseExpandedProjects] = useState<Record<string, boolean>>({})
  const [projectsSectionOpen, setProjectsSectionOpen] = useState(true)
  const [pinsOpen, setPinsOpen] = useState(true)
  const libraryRef = useRef<HTMLDivElement>(null)
  const [myReqsSectionOpen, setMyReqsSectionOpen] = useState(true)
  const [expandedRequirements, setExpandedRequirements] = useState<Record<string, boolean>>({})
  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>({})
  const [showArchived, setShowArchived] = useState(false)
  const memberKey = isEnterpriseSpace && spaceState && authState?.user?.id
    ? `${spaceState.activeSpaceKey}:${authState.user.id}`
    : null
  const archiveStorageKey = memberKey && `tboat:sidebarArchivedSprints:${memberKey}`
  const [archivedSprintIds, toggleArchivedSprint] = useSidebarIds(archiveStorageKey)
  const [pinnedRequirementIds, togglePinnedRequirement] = useSidebarIds(memberKey && `tboat:sidebarPinnedRequirements:${memberKey}`)
  const [workbenchSort, setWorkbenchSort] = useWorkbenchSort(memberKey && `tboat:sidebarWorkbenchSort:${memberKey}`)
  const sortTitle = t('sidebar.sortWorkbench', { order: t(`sidebar.sort.${workbenchSort}`) })

  // Drag-to-resize state (min 200px, max 380px, default 248px)
  const [isResizing, setIsResizing] = useState(false)
  const dragStartRef = useRef<{ startX: number; startWidth: number } | null>(null)
  const clampedWidth = Math.max(
    MIN_SIDEBAR_WIDTH,
    Math.min(MAX_SIDEBAR_WIDTH, Math.round(width || DEFAULT_SIDEBAR_WIDTH))
  )

  const startResize = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!onWidthChange) return
      e.preventDefault()
      dragStartRef.current = {
        startX: e.clientX,
        startWidth: e.currentTarget.parentElement?.clientWidth ?? clampedWidth
      }
      setIsResizing(true)
    },
    [onWidthChange, clampedWidth]
  )

  useEffect(() => {
    if (!isResizing || !onWidthChange) return
    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const onMouseMove = (e: MouseEvent) => {
      const origin = dragStartRef.current
      if (!origin) return
      const next = Math.max(
        MIN_SIDEBAR_WIDTH,
        Math.min(MAX_SIDEBAR_WIDTH, Math.round(origin.startWidth + (e.clientX - origin.startX)))
      )
      onWidthChange(next)
    }
    const onMouseUp = () => {
      dragStartRef.current = null
      setIsResizing(false)
    }

    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
    window.addEventListener('blur', onMouseUp)
    return () => {
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
      window.removeEventListener('blur', onMouseUp)
    }
  }, [isResizing, onWidthChange])

  const activeSpaceKind: SpaceKind = spaceState?.activeKind ?? 'personal'
  const activeTeamName =
    spaceState?.enterpriseLabel ||
    authState?.teams?.find((team) => team.id === authState.activeTeamId)?.name ||
    t('space.enterprise')
  const teams = authState?.teams ?? []

  const activeProjects = useMemo(
    () =>
      [...projects]
        .filter((p) => !p.archived)
        .sort((a, b) => {
          if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
          return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
        }),
    [projects]
  )

  const projectsById = useMemo(() => {
    const map = new Map<string, Project>()
    for (const p of projects) map.set(p.id, p)
    return map
  }, [projects])

  const archivedProjects = useMemo(() => projects.filter((p) => p.archived), [projects])
  const projectIdsSet = useMemo(() => new Set(projects.map((p) => p.id)), [projects])

  // A pinned requirement owns its whole tree. Otherwise a pinned child gets a direct row at the top.
  const pinnedSessions = useMemo(() => sortSessions(sessions.filter(s =>
    s.pinned && s.sessionRole !== 'requirement_bot' && (s.requirementId
      ? isEnterpriseSpace && conversationsByReqId.has(s.requirementId) && !pinnedRequirementIds.has(s.requirementId)
      : !s.projectId || !projectsById.get(s.projectId)?.archived)
  )), [sessions, projectsById, isEnterpriseSpace, conversationsByReqId, pinnedRequirementIds])

  const directSessions = useMemo(
    () =>
      sessions.filter(
        (s) => !s.pinned && !s.requirementId && s.sessionRole !== 'requirement_bot'
      ),
    [sessions]
  )

  const sessionsByProject = useMemo(() => {
    const map = new Map<string, LocalSessionSummary[]>()
    for (const s of directSessions) {
      if (s.projectId && projectIdsSet.has(s.projectId)) {
        const arr = map.get(s.projectId) || []
        arr.push(s)
        map.set(s.projectId, arr)
      }
    }
    for (const [k, arr] of map.entries()) {
      map.set(k, sortSessions(arr))
    }
    return map
  }, [directSessions, projectIdsSet])

  const quickSessions = useMemo(
    () => sortSessions(directSessions.filter((s) => !s.projectId || !projectIdsSet.has(s.projectId))),
    [directSessions, projectIdsSet]
  )

  const sidebarRequirements = useMemo(() => {
    const items = new Map<string, SidebarRequirement>()
    const userId = authState?.user?.id
    if (!isEnterpriseSpace || !userId) return items
    for (const req of requirements) {
      const pinned = pinnedRequirementIds.has(req.id)
      const perspective = deriveMyRequirementPerspective(req, userId, unreadNotifications)
      const mention = Boolean(mentionRequirementIds?.has(req.id))
      if (!pinned && !perspective.isAssignedToMe && req.ownerUserId !== userId && req.createdByUserId !== userId &&
          !req.isGroupMember && !mention && !requirementTabsByReqId.has(req.id)) continue

      const allConversations = conversationsByReqId.get(req.id) ?? []
      const conversations = allConversations.filter(entry => pinned || 'kind' in entry || !entry.pinned)
      const group = conversations.find(entry => 'kind' in entry)
      const activity = topActivity(conversations.map(entry =>
        sessionActivity(entry, 'id' in entry ? unreadRepliesBySessionId[entry.id] : 0)))
      items.set(req.id, {
        req, perspective, mention, groupUnread: group?.unread ?? 0, activity, conversations,
        lastActivity: lastRequirementActivity(req, allConversations),
        status: getRequirementDerivedStatus(req),
        review: getReviewRequests(req, userId).length > 0,
        notification: Boolean(unreadRequirementIds?.has(req.id))
      })
    }
    return items
  }, [isEnterpriseSpace, authState?.user?.id, requirements, unreadNotifications, mentionRequirementIds,
    unreadRequirementIds, requirementTabsByReqId, conversationsByReqId, unreadRepliesBySessionId, pinnedRequirementIds])

  const pinnedRequirements = useMemo(() => [...pinnedRequirementIds].reverse().flatMap(id =>
    sidebarRequirements.get(id) ?? []), [pinnedRequirementIds, sidebarRequirements])

  const requirementFolders = useMemo<SprintFolder[]>(() => {
    const bySprint = new Map<string | null, SidebarRequirement[]>()
    const sprintIds = new Set(sprints.map(sprint => sprint.id))
    for (const item of sidebarRequirements.values()) {
      const { req } = item
      if (pinnedRequirementIds.has(req.id)) continue
      const sprintId = req.sprintId && sprintIds.has(req.sprintId) ? req.sprintId : null
      const items = bySprint.get(sprintId) ?? []
      items.push(item)
      bySprint.set(sprintId, items)
    }

    // Keep the synced sprint order within each group, with the current cycle first.
    const active = sprints.filter(sprint => !sprint.archivedAt && sprint.status === 'active')
    const ordered = [
      ...active.sort((a, b) => Number(b.id === activeSprint?.id) - Number(a.id === activeSprint?.id)),
      null,
      ...sprints.filter(sprint => sprint.archivedAt || sprint.status !== 'active')
    ]
    return ordered.flatMap(sprint => {
      const items = bySprint.get(sprint?.id ?? null)
      if (!items) return []
      const key = sprint ? `${sprint.archivedAt ? 'archived' : 'sprint'}:${sprint.id}` : `backlog:${authState?.activeTeamId}`
      items.sort((a, b) => compareRequirements(a, b, workbenchSort))
      const sections = stateOrder.flatMap(status => {
        const entries = items.filter(item => item.status === status)
        return entries.length ? [{ status, key: `${key}:${status}`, items: entries }] : []
      })
      const archived = !!sprint && (!!sprint.archivedAt || archivedSprintIds.has(sprint.id))
      return [{ sprint, key, archived, items, sections }]
    })
  }, [sidebarRequirements, pinnedRequirementIds, authState?.activeTeamId, sprints, activeSprint?.id, archivedSprintIds, workbenchSort])

  const activeProjectId = !activeRequirementId && directSessions.find(s => s.id === activeSessionId)?.projectId
  useEffect(() => {
    if (!activeProjectId) return
    setProjectsSectionOpen(true)
    if (isEnterpriseSpace) {
      setEnterpriseExpandedProjects(prev => prev[activeProjectId] ? prev : { ...prev, [activeProjectId]: true })
    } else {
      setPersonalCollapsedProjects(prev => prev[activeProjectId] ? { ...prev, [activeProjectId]: false } : prev)
    }
  }, [activeProjectId, activeSessionId, isEnterpriseSpace])

  const archiveKey = `archive:${archiveStorageKey}`
  const archiveOpen = openFolders[archiveKey] ?? false
  const archivedFolders = requirementFolders.filter(folder => folder.archived)
  const activePinnedSession = (!activeRequirementId || activeReqTabKind === 'session') &&
    pinnedSessions.some(s => s.id === activeSessionId)
  const selectedRequirementId = activePinnedSession ? null : activeRequirementId
  const activePinnedRequirement = !!selectedRequirementId && pinnedRequirementIds.has(selectedRequirementId)
  const activeFolder = requirementFolders.find(folder => folder.items.some(item => item.req.id === selectedRequirementId))

  function revealPins() {
    setPinsOpen(true)
    libraryRef.current?.scrollTo({ top: 0 })
  }

  function togglePersonalArchive(folder: SprintFolder) {
    if (!archiveStorageKey || !folder.sprint || folder.sprint.archivedAt) return
    toggleArchivedSprint(folder.sprint.id)
    setOpenFolders(prev => {
      const next = { ...prev }
      if (!folder.archived) next[folder.key] = false
      else {
        if (activeFolder === folder) next[folder.key] = true
        else delete next[folder.key]
        if (archivedFolders.length === 1) next[archiveKey] = false
      }
      return next
    })
  }

  const activeFolderKey = activeFolder?.key
  const activeSectionKey = activeFolder?.sections.find(section =>
    section.items.some(item => item.req.id === selectedRequirementId))?.key
  // Reveal the path on navigation, without reopening a sprint the user just put away.
  const revealActiveRequirement = useEffectEvent(() => {
    if (activePinnedSession || activePinnedRequirement) setPinsOpen(true)
    if (!selectedRequirementId) return
    setExpandedRequirements(prev => prev[selectedRequirementId] ? prev : { ...prev, [selectedRequirementId]: true })
    if (!activeFolderKey || !activeSectionKey) return
    const activeArchiveKey = activeFolder?.archived ? archiveKey : undefined
    setMyReqsSectionOpen(true)
    setOpenFolders(prev => {
      if (prev[activeFolderKey] && prev[activeSectionKey] && (!activeArchiveKey || prev[activeArchiveKey])) return prev
      const next = { ...prev, [activeFolderKey]: true, [activeSectionKey]: true }
      if (activeArchiveKey) next[activeArchiveKey] = true
      return next
    })
  })
  useEffect(() => {
    revealActiveRequirement()
  }, [selectedRequirementId, activeReqTabKind, activeSessionId, archiveKey, activeFolderKey, activeSectionKey,
    activePinnedSession, activePinnedRequirement])

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener('blur', close)
    return () => window.removeEventListener('blur', close)
  }, [menu])

  const isMenuOpen = ({ kind, id }: MenuTarget) => menu?.kind === kind && menu.id === id
  const openContextMenu = (event: React.MouseEvent, target: MenuTarget) => {
    event.preventDefault()
    setMenu({ ...target, point: { x: event.clientX, y: event.clientY } })
  }

  const moreButton = (target: MenuTarget) => (
    <button type="button" title={t('sidebar.moreActions')} aria-label={t('sidebar.moreActions')}
      aria-haspopup="menu" aria-expanded={isMenuOpen(target)}
      onClick={event => setMenu(isMenuOpen(target) ? null : { ...target, anchorEl: event.currentTarget })}
      className="relative shrink-0 rounded-md p-0.5 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] group-hover:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100">
      <MoreHorizontal strokeWidth={1.5} className="size-3.5" />
    </button>
  )

  const copy = async (text: string) => {
    const ok = await copyText(text)
    toast.push(ok ? { kind: 'success', title: t('common.copied') } : { kind: 'error', title: t('common.operationFailed') })
  }

  const rowActions = (): MenuAction[] => {
    if (!menu || sidebarCollapsed) return []
    const actions: MenuAction[] = []
    if (menu.kind === 'session') {
      const session = sessions.find(s => s.id === menu.id)
      if (!session) return []
      const { id, title, pinned, status, queuedCount } = session
      const busy = status === 'running' || status === 'waiting_approval' || queuedCount > 0
      const disabledReason = busy ? t('sidebar.busyChat') : undefined
      actions.push({
        icon: pinned ? PinOff : Pin, label: t(pinned ? 'sidebar.unpinChat' : 'sidebar.pinChat'),
        run: () => {
          onTogglePinSession(id, !pinned)
          if (!pinned) revealPins()
        }
      }, {
        icon: Pencil, label: t('sidebar.rename'),
        run: () => { setEditingId(id); setEditingTitle(title) }
      })
      if (unreadRepliesBySessionId[id]) {
        actions.push({ icon: MailCheck, label: t('sidebar.markRead'), run: () => onMarkRead([id]) })
      }
      actions.push({ icon: GitFork, label: t('sidebar.forkChat'), divider: true, run: () => onForkSession(id) })
      if (title) actions.push({ icon: Copy, label: t('sidebar.copyTitle'), run: () => copy(title) })
      actions.push({ icon: Download, label: t('sidebar.exportMarkdown'), run: () => onExportSession(id) })
      if (!session.requirementId && isEnterpriseSpace && onPromoteSessionToRequirement) {
        actions.push({
          icon: Kanban, label: t('req.promote.button'),
          disabledReason, run: () => onPromoteSessionToRequirement(id)
        })
      }
      if (!session.requirementId && onMoveSessionToEnterprise) {
        actions.push({
          icon: ArrowRightLeft, label: t('space.moveToEnterprise'),
          disabledReason, run: () => onMoveSessionToEnterprise(id)
        })
      }
      actions.push({
        icon: Trash2, label: t('sidebar.deleteChat'), divider: true, danger: true, disabledReason,
        run: () => onDeleteSession(id)
      })
      return actions
    }

    const item = sidebarRequirements.get(menu.id)
    if (!item) return []
    const { req, perspective } = item
    const isParent = menu.kind === 'requirement'
    const canMove = isParent && authState?.activeRole && authState.activeRole !== 'viewer'
    if (canMove && menu.selectSprint) {
      actions.push({
        icon: ArrowLeft, label: t('req.sprint.move'), detail: req.code,
        run: () => setMenu({ ...menu, selectSprint: false })
      })
      const options = requirementSprintOptions(sprints, departments, req.departmentId ?? null, req.sprintId ?? null, t)
      for (const option of options) {
        const current = option.value === (req.sprintId ?? '')
        actions.push({
          key: 'sprint:' + option.value, icon: current ? Check : option.value ? CalendarDays : Inbox,
          label: option.label, detail: option.description, divider: !option.value,
          disabledReason: current || option.disabled ? option.label : undefined,
          run: () => onMoveRequirement(req.id, option.value || null)
        })
      }
      return actions
    }
    if (memberKey) {
      const pinned = pinnedRequirementIds.has(req.id)
      actions.push({
        icon: pinned ? PinOff : Pin, label: t(pinned ? 'sidebar.unpinRequirement' : 'sidebar.pinRequirement'),
        run: () => {
          togglePinnedRequirement(req.id)
          if (pinned) return
          if (pinnedSessions.some(s => s.requirementId === req.id)) {
            setExpandedRequirements(prev => ({ ...prev, [req.id]: true }))
          }
          revealPins()
        }
      })
    }
    if (isParent) {
      actions.push({ icon: Users, label: t('sidebar.openGroup'), run: () => onSelectRequirementGroup(req) })
    }
    if (!req.archivedAt && !req.canceledAt) {
      actions.push({
        icon: Plus, label: t('sidebar.newRequirementChat'),
        run: () => onCreateRequirementSession(req, perspective.primaryStage?.id ?? null)
      })
    }
    actions.push({ icon: Kanban, label: t('sidebar.viewRequirement'), run: () => onOpenRequirementBoard(req.id) })
    if (canMove) {
      actions.push({
        icon: CalendarSync, label: t('req.sprint.move'),
        run: () => setMenu({ ...menu, selectSprint: true })
      })
    }
    const group = conversationsByReqId.get(req.id)?.find(entry => 'kind' in entry)
    const unreadIds = isParent
      ? (requirementTabsByReqId.get(req.id) ?? []).filter(s => unreadRepliesBySessionId[s.id]).map(s => s.id)
      : []
    if (group?.unread || unreadIds.length) {
      actions.push({
        icon: MailCheck, label: t(isParent ? 'sidebar.markChatsRead' : 'sidebar.markRead'),
        run: () => onMarkRead(unreadIds, group?.unread ? { id: req.id, seq: group.latestMessageSeq } : undefined)
      })
    }
    actions.push({
      icon: Hash, label: t('sidebar.copyCode'), detail: req.code, divider: true, run: () => copy(req.code)
    })
    if (isParent) actions.push({ icon: Copy, label: t('sidebar.copyTitle'), run: () => copy(req.title) })
    return actions
  }
  const actions = rowActions()
  const previewEnabled = !menu && !workspaceMenuOpen && !isResizing && !sidebarCollapsed
  const sessionListProps = {
    activeSessionId: activeRequirementId && activeReqTabKind !== 'session' ? null : activeSessionId,
    unreadRepliesBySessionId
  }

  const commitRename = () => {
    const trimmed = editingTitle.trim()
    if (editingId && trimmed) {
      const existing = sessions.find((s) => s.id === editingId)
      if (!existing || existing.title !== trimmed) {
        onRenameSession(editingId, trimmed)
      }
    }
    setEditingId(null)
    setEditingTitle('')
  }

  const renderMyRequirementRow = ({ req, perspective, status, review, mention, notification, groupUnread, conversations, activity }: SidebarRequirement) => {
    const isSelected = selectedRequirementId === req.id
    const pinned = pinnedRequirementIds.has(req.id)
    const expanded = Boolean(expandedRequirements[req.id])
    const toggle = () => setExpandedRequirements(prev => ({ ...prev, [req.id]: !prev[req.id] }))
    const statusLabel = t(`req.boardStatus.${status}`)
    const stage = perspective.primaryStage
    const mine = getMyPerspectiveStatusMeta(perspective, t)
    const attention = review ? (locale.startsWith('zh') ? '待我复验' : 'Ready for my review')
      : mine.kind === 'change' || mine.kind === 'todo_ready' ? mine.label : null
    const stageLabel = stage && status !== 'canceled'
      ? stage.name + (stage.status === 'done' && status !== 'done' ? ' · ' + t('req.workbench.myStageDoneBadge')
        : stage.status === 'pending' && status !== 'todo' ? ' · ' + t('req.stageStatus.pending')
        : stage.status === 'blocked' && status !== 'blocked' ? ' · ' + t('req.stageStatus.blocked') : '')
      : null
    const projectId = stage && stageProjectBindings[stage.id]?.localProjectId
    const subtitle = [pinned && statusLabel, attention || stageLabel].filter(Boolean).join(' · ')
    const deadline = !pinned && workbenchSort === 'deadline' ? req.dueDate : null
    const childClass = (active: boolean) =>
      'flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md py-1 px-1.5 text-left text-body-sm transition-colors ' +
      (active ? 'studio-nav-active font-medium text-[var(--accent-ink)]'
        : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]')
    const groupActive = isSelected && activeReqTabKind === 'group_chat'
    const target: MenuTarget = { kind: 'requirement', id: req.id }
    const groupTarget: MenuTarget = { kind: 'group', id: req.id }
    return (
      <div key={req.id} className="sidebar-requirement min-w-0">
        <div onContextMenu={event => openContextMenu(event, target)}
          className={`group requirement-thread relative flex min-w-0 rounded-lg transition-colors ${isSelected && !expanded ? 'studio-nav-active' : 'hover:bg-[var(--bg-hover)]'}`}>
          <button type="button" onClick={toggle} aria-label={req.title} aria-expanded={expanded}
            className="flex w-6 shrink-0 justify-center rounded-md pt-2 text-[var(--ink-muted)] hover:text-[var(--ink-primary)]">
            <ChevronRight strokeWidth={1.7} className={`size-3.5 transition-transform ${expanded ? 'rotate-90' : ''}`} />
          </button>
          <SidebarPreviewButton type="button" previewEnabled={previewEnabled} aria-current={isSelected && !expanded ? 'page' : undefined}
            preview={() => <RequirementPreview req={req} attention={attention}
              projectName={projectId ? projectsById.get(projectId)?.name : undefined} />}
            onClick={() => {
              if (isSelected) toggle()
              else onSelectRequirement?.(req)
            }}
            className="min-w-0 flex-1 py-1.5 pr-2 text-left">
            <span className="flex min-w-0 items-center gap-1.5">
              <RequirementPriorityLabel priority={req.priority} />
              <span className={`min-w-0 flex-1 truncate text-body-sm ${isSelected || groupUnread ? 'font-medium text-[var(--accent-ink)]' : 'text-[var(--ink-primary)]'}`}>{req.title}</span>
              {!expanded && <SessionActivityBadge variant="icon" activity={activity} />}
              {notification && !mention && <span title={t('notif.unreadDot')} aria-label={t('notif.unreadDot')}>
                <BellDot className="size-3.5 text-amber-700 dark:text-amber-300" />
              </span>}
              {!expanded && <RequirementUnread count={groupUnread} mention={mention} />}
            </span>
            {(subtitle || deadline) && (
              <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-caption">
                <span className={`min-w-0 flex-1 truncate ${attention
                  ? 'font-medium text-amber-700 dark:text-amber-300' : 'text-[var(--ink-muted)]'}`}>
                  {subtitle}
                </span>
                {deadline && <time dateTime={deadline} className="shrink-0 tabular-nums text-[var(--ink-muted)]">{deadline}</time>}
              </span>
            )}
          </SidebarPreviewButton>
          {moreButton(target)}
        </div>
        <MotionCollapse open={expanded} unmountOnExit>
          <div role="group" aria-label={req.title} className="mb-1 ml-3 space-y-0.5 border-l border-[var(--border-strong)] pl-1.5">
            <SessionList {...sessionListProps} entries={conversations} indent="pl-1.5">
              {(entry, index) => 'id' in entry
                ? renderThreadRow(entry, entry.tabOrder ?? index)
                : (
                  <div key="group" className={`group requirement-thread relative ${childClass(groupActive)}`}
                    onContextMenu={event => openContextMenu(event, groupTarget)}>
                    <SidebarPreviewButton type="button" previewEnabled={previewEnabled} onClick={() => onSelectRequirementGroup(req)}
                      preview={() => <RequirementPreview req={req} group={entry} />}
                      aria-current={groupActive ? 'page' : undefined} className="flex min-w-0 flex-1 items-center gap-1.5 text-left after:absolute after:inset-0">
                      <Users strokeWidth={1.6} className="thread-icon size-3.5 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{t('req.groupChat.tabTitle')}</span>
                      <SessionActivityBadge variant="icon" activity={sessionActivity(entry)} />
                      <RequirementUnread count={entry.unread} mention={mention} />
                      {entry.lastMessageAt && <SessionTime at={entry.lastMessageAt} />}
                    </SidebarPreviewButton>
                    {moreButton(groupTarget)}
                  </div>
                )
              }
            </SessionList>
          </div>
        </MotionCollapse>
      </div>
    )
  }

  const isFolderOpen = (folder: SprintFolder | StatusFolder) => {
    const defaultOpen = 'sprint' in folder
      ? !folder.sprint || folder.sprint.status === 'active'
      : folder.status !== 'done' && folder.status !== 'canceled'
    const urgent = folder.items.some(item => item.mention || item.review || item.perspective.hasPendingChange)
    return openFolders[folder.key] ?? (!('sprint' in folder && folder.archived) && (defaultOpen || urgent))
  }

  const renderRequirementFolder = (folder: SprintFolder | StatusFolder): React.JSX.Element => {
    const { key, items } = folder
    const cycle = 'sprint' in folder
    const label = cycle ? folder.sprint?.name ?? t('req.board.noSprint') : t(`req.boardStatus.${folder.status}`)
    const title = cycle && folder.sprint ? `${label} · ${sprintStatusText(folder.sprint.status, t)}` : label
    const archived = cycle && folder.archived
    const actionLabel = cycle && folder.sprint && !folder.sprint.archivedAt && archiveStorageKey
      ? t(archived ? 'sidebar.restoreSprint' : 'sidebar.archiveSprint', { name: label })
      : null
    const open = isFolderOpen(folder)
    const [Icon, color] = cycle
      ? [folder.sprint ? (open ? FolderOpen : Folder) : Inbox,
        !archived && folder.sprint?.status === 'active' ? 'text-[var(--seal)]' : 'text-[var(--ink-muted)]'] as const
      : requirementStates[folder.status]

    const toggle = (
      <button type="button" className="requirement-folder" title={title}
        aria-expanded={open} onClick={() => setOpenFolders(prev => ({ ...prev, [key]: !open }))}>
        <Icon strokeWidth={cycle ? 1.6 : 1.8} className={`shrink-0 ${cycle ? 'size-4' : 'size-3.5'} ${color}`} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {!open && <CollapsedFolderIndicators items={items} />}
        <span className="requirement-folder-count">{items.length}</span>
        <ChevronRight strokeWidth={1.7} className="requirement-chevron size-3.5 shrink-0" />
      </button>
    )
    return (
      <div key={key} className={cycle ? 'requirement-sprint' : 'requirement-section'}>
        {cycle && actionLabel ? (
          <div className="sidebar-sprint-row">
            {toggle}
            <button type="button" className="sidebar-sprint-action studio-action studio-action-icon"
              title={actionLabel} aria-label={actionLabel} onClick={() => togglePersonalArchive(folder)}>
              {archived ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />}
            </button>
          </div>
        ) : toggle}
        <MotionCollapse open={open} unmountOnExit>
          {cycle ? folder.sections.map(renderRequirementFolder) : items.map(renderMyRequirementRow)}
        </MotionCollapse>
      </div>
    )
  }

  const renderThreadRow = (s: LocalSessionSummary, index: number) => {
    const isActive = activeSessionId === s.id && (s.requirementId
      ? activeRequirementId === s.requirementId && activeReqTabKind === 'session'
      : !activeRequirementId)
    const nested = s.requirementId && (!s.pinned || pinnedRequirementIds.has(s.requirementId))
    const indent = !s.pinned && !s.requirementId && s.projectId && projectIdsSet.has(s.projectId)
    const origin = s.pinned && !nested && (s.requirementId
      ? sidebarRequirements.get(s.requirementId)?.req.title
      : s.projectId && projectsById.get(s.projectId)?.name)
    const title = s.title || (s.requirementId ? `${t('req.workbench.tabPrefix')} ${(s.tabOrder ?? index) + 1}` : t('common.newChat'))
    const isEditing = editingId === s.id
    const target: MenuTarget = { kind: 'session', id: s.id }

    return (
      <div
        key={s.id}
        onContextMenu={isEditing ? undefined : event => openContextMenu(event, target)}
        className={`group relative flex w-full min-w-0 items-center gap-1 overflow-hidden rounded-lg border border-transparent py-[var(--sidebar-item-py)] pr-1 text-body-sm transition-colors ${
          nested ? 'requirement-thread pl-1.5' : indent ? 'pl-9' : 'pl-2.5'
        } ${
          isActive
            ? 'studio-nav-active font-medium text-[var(--accent-ink)]'
            : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
        }`}
      >
        {isEditing ? (
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <input
              autoFocus
              value={editingTitle}
              onChange={(e) => setEditingTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitRename()
                if (e.key === 'Escape') setEditingId(null)
              }}
              onBlur={commitRename}
              className="min-w-0 flex-1 rounded bg-[var(--bg-canvas)] px-1.5 py-0.5 text-caption text-[var(--ink-primary)] ring-1 ring-[var(--border-strong)] focus:outline-none"
            />
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={commitRename}
              className="shrink-0 p-0.5 text-emerald-600"
            >
              <Check strokeWidth={1.5} className="size-3" />
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setEditingId(null)}
              className="shrink-0 p-0.5 text-[var(--ink-muted)]"
            >
              <X strokeWidth={1.5} className="size-3" />
            </button>
          </div>
        ) : (
          <>
            <SidebarPreviewButton
              type="button"
              previewEnabled={previewEnabled}
              onClick={() => onSelectSession(s.id)}
              aria-current={isActive ? 'page' : undefined}
              className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-left after:absolute after:inset-0"
              preview={() => (
                <>
                  <div className="flex items-baseline justify-between gap-4 text-micro text-[var(--ink-muted)]">
                    <span className="line-clamp-2 wrap-anywhere text-body-sm font-medium text-[var(--ink-primary)]">{title}</span>
                    <SessionActivityBadge variant="label" activity={sessionActivity(s, unreadRepliesBySessionId[s.id])} />
                  </div>
                  <p className="mt-1.5 line-clamp-2 wrap-anywhere text-caption leading-[1.55] text-[var(--ink-secondary)]">
                    {s.lastMessagePreview || origin || agentName(s.agentType)}
                  </p>
                </>
              )}
            >
              {s.pinned ? (
                <Pin strokeWidth={1.5} className="size-3 shrink-0 rotate-45 text-[var(--ink-muted)]" />
              ) : indent ? null : (
                <MessageSquare strokeWidth={1.5} className="thread-icon size-3.5 shrink-0 opacity-70" />
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate">{title}</span>
                {origin && <span className="block truncate text-caption font-normal text-[var(--ink-muted)]">{origin}</span>}
              </span>
              <SessionActivityBadge variant="icon" activity={sessionActivity(s, unreadRepliesBySessionId[s.id])} />
              {(!s.requirementId || s.lastMessageAt) && <SessionTime at={s.lastMessageAt} />}
            </SidebarPreviewButton>

            {moreButton(target)}
          </>
        )}
      </div>
    )
  }

  const SidebarToggleIcon = sidebarCollapsed ? PanelLeftOpen : PanelLeftClose
  const toggleLabel = t(sidebarCollapsed ? 'chat.header.expandSidebar' : 'sidebar.collapse')
  const workspaceLabel = activeSpaceKind === 'enterprise' ? activeTeamName : t('space.personalFull')

  return (
    <div
      style={{ width: sidebarCollapsed ? 'var(--chrome-rail-w)' : `${clampedWidth}px` }}
      className="sidebar-frame relative flex h-full shrink-0"
    >
      <aside className={`tboat-sidebar flex h-full w-full min-w-0 flex-col overflow-hidden bg-[var(--bg-sidebar)] select-none ${sidebarCollapsed ? 'tboat-rail' : ''}`}>
        <div className={`tboat-sidebar-head titlebar-drag ${isMac ? 'mac' : ''}`}>
          <button
            type="button"
            className="sidebar-icon titlebar-no-drag"
            onClick={onToggleSidebar}
            title={toggleLabel}
            aria-label={toggleLabel}
            aria-expanded={!sidebarCollapsed}
          >
            <SidebarToggleIcon strokeWidth={1.6} className="size-[17px]" />
          </button>
        </div>
        <div className="sidebar-actions">
          <button
            ref={workspaceTriggerRef}
            type="button"
            onClick={() => setWorkspaceMenuOpen((v) => !v)}
            aria-expanded={workspaceMenuOpen}
            aria-label={`${workspaceLabel} · ${t('sidebar.workspaceSwitcherAria')}`}
            title={spaceState?.workspaceRoot
              ? `${workspaceLabel} · ${t('space.isolatedTooltip', { path: spaceState.workspaceRoot })}`
              : workspaceLabel}
            className="workspace-picker"
          >
            <TBoatAppIcon size={23} />
            {!sidebarCollapsed && (
              <>
                <span className="truncate">{workspaceLabel}</span>
                <ChevronDown strokeWidth={1.75} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
              </>
            )}
          </button>
          <button
            type="button"
            className="sidebar-icon"
            onClick={onOpenCommandPalette}
            title={t('sidebar.commandPaletteTitle')}
            aria-label={t('sidebar.commandPaletteTitle')}
          >
            <Search strokeWidth={1.65} className="size-[17px]" />
          </button>
        </div>
        {navigation}

        <div ref={libraryRef} className="sidebar-library min-h-0 min-w-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto pb-3"
          onScroll={() => { if (menu) setMenu(null) }}>
          {(pinnedSessions.length > 0 || pinnedRequirements.length > 0) && (
            <div className="sidebar-pins min-w-0">
              <SidebarSectionHeader label={t('sidebar.pinned')} open={pinsOpen} onToggle={() => setPinsOpen(open => !open)}>
                {!pinsOpen && (
                  <span className="flex items-center gap-1.5">
                    <CollapsedFolderIndicators items={pinnedRequirements}
                      sessionActivities={pinnedSessions.map(s => sessionActivity(s, unreadRepliesBySessionId[s.id]))} />
                  </span>
                )}
              </SidebarSectionHeader>
              <MotionCollapse open={pinsOpen}>
                <div className="min-w-0 space-y-0.5">
                  {pinnedSessions.map(renderThreadRow)}
                  {pinnedRequirements.map(renderMyRequirementRow)}
                </div>
              </MotionCollapse>
            </div>
          )}

          {/* Projects */}
          <div className="w-full min-w-0">
            <SidebarSectionHeader label={t('sidebar.projects')} open={projectsSectionOpen}
              onToggle={() => setProjectsSectionOpen(open => !open)}
              action={{ label: t('sidebar.newProjectTitle'), icon: Plus, onClick: onCreateProject }} />
            <MotionCollapse open={projectsSectionOpen}>
              {activeProjects.length === 0 ? (
                <button
                  type="button"
                  onClick={onCreateProject}
                  className="flex w-full min-w-0 items-center gap-2.5 overflow-hidden rounded-lg px-2.5 py-2.5 text-left text-body-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  <FolderPlus strokeWidth={1.5} className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{t('sidebar.addLocalProject')}</span>
                </button>
              ) : (
                <div className="w-full min-w-0 space-y-0.5">
                  {activeProjects.map((proj) => {
                    const projThreads = sessionsByProject.get(proj.id) || []
                    const collapsed = isEnterpriseSpace
                      ? !enterpriseExpandedProjects[proj.id]
                      : Boolean(personalCollapsedProjects[proj.id])
                    const toggleProj = () => {
                      if (isEnterpriseSpace) {
                        setEnterpriseExpandedProjects((prev) => ({
                          ...prev,
                          [proj.id]: !prev[proj.id]
                        }))
                      } else {
                        setPersonalCollapsedProjects((prev) => ({
                          ...prev,
                          [proj.id]: !prev[proj.id]
                        }))
                      }
                    }

                    return (
                      <div key={proj.id} className="w-full min-w-0 space-y-0.5">
                        <div className="sidebar-project group flex w-full min-w-0 items-center gap-1 overflow-hidden rounded-lg pr-1.5 pl-2.5 py-[var(--sidebar-item-py)] transition-colors hover:bg-[var(--bg-hover)]">
                          <button
                            type="button"
                            onClick={toggleProj}
                            aria-expanded={!collapsed}
                            className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden text-left"
                            title={proj.name}
                          >
                            <span className="flex size-4 shrink-0 items-center justify-center"
                              style={{ color: proj.color || 'var(--ink-secondary)' }}>
                              {!collapsed && (!proj.icon || proj.icon === 'folder')
                                ? <FolderOpen strokeWidth={1.5} className="size-4" />
                                : renderProjectIcon(proj.icon || 'folder', 'size-4')}
                            </span>
                            <span className="min-w-0 flex-1 truncate">
                              {proj.name}
                            </span>
                            {collapsed && <SessionActivityBadge variant="icon" activity={topActivity(projThreads.map(s =>
                              sessionActivity(s, unreadRepliesBySessionId[s.id])))} />}
                            {proj.pinned && (
                              <Pin
                                strokeWidth={1.5}
                                className="size-2.5 shrink-0 rotate-45 text-[var(--ink-muted)]"
                              />
                            )}
                          </button>

                          <div className="hidden shrink-0 items-center gap-0.5 group-focus-within:flex group-hover:flex">
                            <button
                              type="button"
                              onClick={() => onCreateSessionInProject(proj)}
                              title={t('sidebar.newChatInProject', { name: proj.name })}
                              className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                            >
                              <Plus strokeWidth={1.5} className="size-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onEditProject(proj)}
                              title={t('sidebar.projectSettingsTitle')}
                              className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                            >
                              <Settings2 strokeWidth={1.5} className="size-3" />
                            </button>
                          </div>
                        </div>

                        <MotionCollapse open={!collapsed}>
                          <div className="w-full min-w-0 space-y-0.5">
                            {projThreads.length === 0 ? (
                              <button
                                type="button"
                                onClick={() => onCreateSessionInProject(proj)}
                                className="block w-full min-w-0 truncate rounded-md py-1 pr-2 pl-9 text-left text-caption text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-secondary)]"
                              >
                                {t('sidebar.startProjectChat')}
                              </button>
                            ) : (
                              <SessionList {...sessionListProps} entries={projThreads} indent="pl-9">
                                {renderThreadRow}
                              </SessionList>
                            )}
                          </div>
                        </MotionCollapse>
                      </div>
                    )
                  })}
                </div>
              )}

              {archivedProjects.length > 0 && (
                <ArchiveFolder label={t('sidebar.archivedProjects')} count={archivedProjects.length}
                  open={showArchived} onToggle={() => setShowArchived(open => !open)}>
                  {archivedProjects.map((proj) => (
                    <button
                      key={proj.id}
                      type="button"
                      onClick={() => onEditProject(proj)}
                      className="flex w-full min-w-0 items-center gap-2 overflow-hidden rounded-md px-2.5 py-1.5 text-left text-body-sm text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                    >
                      <span
                        className="size-2 shrink-0 rounded-full opacity-60"
                        style={{ backgroundColor: proj.color }}
                      />
                      <span className="min-w-0 flex-1 truncate">{proj.name}</span>
                    </button>
                  ))}
                </ArchiveFolder>
              )}
            </MotionCollapse>
          </div>

          {isEnterpriseSpace && (
            <div
              className="requirement-library min-w-0"
              onTransitionEnd={event => {
                if (event.propertyName !== 'grid-template-rows' || !(event.target instanceof HTMLElement)) return
                if (event.target.dataset.state !== 'open') return
                event.target.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' })
              }}
            >
              <SidebarSectionHeader label={t('sidebar.workbench')} open={myReqsSectionOpen}
                onToggle={pinnedRequirements.length && !requirementFolders.length
                  ? undefined : () => setMyReqsSectionOpen(open => !open)}
                action={{ label: t('req.board.openTitle'), icon: Kanban, onClick: () => onOpenRequirementBoard() }}>
                <PropertyPillSelect
                  iconOnly
                  leadingIcon={<ArrowDownWideNarrow strokeWidth={1.6} className="size-4" />}
                  ariaLabel={sortTitle}
                  title={sortTitle}
                  align="right"
                  className={`ms-auto ${workbenchSort === 'default' ? '' : 'text-[var(--accent-ink)]'}`}
                  value={workbenchSort}
                  options={workbenchSortModes.map(value => ({ value, label: t(`sidebar.sort.${value}`) }))}
                  onChange={setWorkbenchSort}
                />
              </SidebarSectionHeader>
              <MotionCollapse open={myReqsSectionOpen}>
                {sidebarRequirements.size === 0 ? (
                  <button type="button" onClick={() => onOpenRequirementBoard()}
                    className="block w-full truncate rounded-md px-2.5 py-1.5 text-left text-caption text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]">
                    {t('sidebar.noMyRequirements')}
                  </button>
                ) : requirementFolders.filter(folder => !folder.archived).map(renderRequirementFolder)}
                {archivedFolders.length > 0 && (
                  <ArchiveFolder label={t('sidebar.archivedSprints')} count={archivedFolders.length}
                    items={archivedFolders.flatMap(folder => folder.items)} open={archiveOpen}
                    onToggle={() => setOpenFolders(prev => ({ ...prev, [archiveKey]: !prev[archiveKey] }))}>
                    {archivedFolders.map(renderRequirementFolder)}
                  </ArchiveFolder>
                )}
              </MotionCollapse>
            </div>
          )}

          {/* Quick / Unattached Threads */}
          {quickSessions.length > 0 && (
            <div className="w-full min-w-0">
              <SidebarSectionHeader label={t('sidebar.quickChats')} />
              <div className="w-full min-w-0 space-y-0.5">
                <SessionList key={spaceState?.activeSpaceKey} {...sessionListProps} entries={quickSessions} indent="pl-2.5">
                  {renderThreadRow}
                </SessionList>
              </div>
            </div>
          )}
        </div>

        <div className="sidebar-footer">
          {tools}
        </div>
      </aside>

      {/* Right-Edge Drag-to-Resize Handle (matches .inspector-resize-handle 1px subtle hover line) */}
      {!sidebarCollapsed && onWidthChange && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('sidebar.resizeHandleAria')}
          title={t('sidebar.resizeHandleTitle')}
          data-dragging={isResizing ? 'true' : 'false'}
          onMouseDown={startResize}
          onDoubleClick={() => onWidthChange(DEFAULT_SIDEBAR_WIDTH)}
          className="sidebar-resize-handle"
        />
      )}

      <PortalPopover
        open={actions.length > 0}
        onClose={() => {
          menu?.anchorEl?.focus({ preventScroll: true })
          setMenu(null)
        }}
        anchorEl={menu?.anchorEl}
        anchorPoint={menu?.point}
        align={menu?.point ? 'left' : 'right'}
        sideOffset={menu?.point ? 2 : 4}
        className="max-h-[calc(100vh-16px)] w-max min-w-48 max-w-72 overflow-y-auto rounded-lg p-1"
      >
        {actions.length > 0 && (
          <div role="menu" aria-label={t('sidebar.moreActions')} onKeyDown={event => {
            if (event.key === 'Tab') {
              setMenu(null)
              return
            }
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            event.preventDefault()
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
            const index = items.indexOf(document.activeElement as HTMLButtonElement)
            items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus()
          }}>
            {actions.map(({ key, icon: Icon, label, detail, divider, danger, disabledReason, run }, index) => (
              <React.Fragment key={key ?? label}>
                {divider && <div role="separator" className="my-1 h-px bg-[var(--border-hairline)]" />}
                <button type="button" role="menuitem" tabIndex={-1} autoFocus={index === 0}
                  disabled={Boolean(disabledReason)} title={disabledReason ?? detail}
                  onClick={() => {
                    setMenu(null)
                    run()
                  }}
                  className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-caption transition-colors focus-visible:outline-none disabled:opacity-45 ${
                    danger ? 'text-rose-600 enabled:hover:bg-rose-500/10 focus-visible:bg-rose-500/10 dark:text-rose-400'
                      : 'text-[var(--ink-primary)] enabled:hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)]'
                  }`}>
                  <Icon strokeWidth={1.6} className={`size-3.5 shrink-0 ${danger ? '' : 'text-[var(--ink-muted)]'}`} />
                  {menu?.selectSprint && index > 0 ? (
                    <span className="min-w-0">
                      <span className="block truncate">{label}</span>
                      {detail && <span className="block truncate text-micro text-[var(--ink-muted)]">{detail}</span>}
                    </span>
                  ) : (
                    <>
                      <span>{label}</span>
                      {detail && <span className="ml-auto max-w-28 truncate font-mono text-micro text-[var(--ink-muted)]">{detail}</span>}
                    </>
                  )}
                </button>
              </React.Fragment>
            ))}
          </div>
        )}
      </PortalPopover>

      {/* Workspace Switcher */}
      <PortalPopover
        open={workspaceMenuOpen}
        onClose={() => setWorkspaceMenuOpen(false)}
        anchorRef={workspaceTriggerRef}
        side="bottom"
        align="left"
        sideOffset={6}
        minWidth={216}
        className="w-[232px] rounded-xl p-1"
      >
        <div className="px-2.5 pt-1 pb-1 text-micro font-medium text-[var(--ink-muted)]">
          {t('sidebar.workspacesSection')}
        </div>

        {/* Enterprise Team(s) */}
        {authState?.authenticated && teams.length > 0 ? (
          <div className="space-y-0.5">
            {teams.map((team) => {
              const isSelected =
                isEnterpriseSpace && team.id === authState.activeTeamId
              return (
                <button
                  key={team.id}
                  type="button"
                  onClick={() => {
                    setWorkspaceMenuOpen(false)
                    if (team.id !== authState.activeTeamId && onSwitchTeam) {
                      onSwitchTeam(team.id)
                    } else {
                      onSwitchSpace('enterprise')
                    }
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                    isSelected
                      ? 'bg-[var(--bg-active)] text-[var(--accent-ink)]'
                      : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <Building2
                      strokeWidth={1.5}
                      className={`size-3.5 shrink-0 ${
                        isSelected ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-muted)]'
                      }`}
                    />
                    <span
                      className={`truncate text-caption font-medium ${
                        isSelected ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-primary)]'
                      }`}
                    >
                      {team.name}
                    </span>
                  </span>
                  {isSelected && (
                    <Check strokeWidth={1.75} className="size-3.5 shrink-0 text-[var(--accent-ink)]" />
                  )}
                </button>
              )
            })}
          </div>
        ) : authState?.authenticated ? (
          <button
            type="button"
            onClick={() => {
              setWorkspaceMenuOpen(false)
              if (onOpenEnterprise) {
                onOpenEnterprise()
              } else {
                onSwitchSpace('enterprise')
              }
            }}
            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
              isEnterpriseSpace
                ? 'bg-[var(--bg-active)] text-[var(--accent-ink)]'
                : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
            }`}
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <Building2
                strokeWidth={1.5}
                className={`size-3.5 shrink-0 ${
                  isEnterpriseSpace ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-muted)]'
                }`}
              />
              <span
                className={`truncate text-caption font-medium ${
                  isEnterpriseSpace ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-primary)]'
                }`}
              >
                {activeTeamName}
              </span>
            </span>
            {isEnterpriseSpace && (
              <Check strokeWidth={1.75} className="size-3.5 shrink-0 text-[var(--accent-ink)]" />
            )}
          </button>
        ) : authState?.pendingMembership ? (
          <button
            type="button"
            onClick={() => {
              setWorkspaceMenuOpen(false)
              onOpenEnterprise?.()
            }}
            className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <Building2 strokeWidth={1.5} className="size-3.5 shrink-0 text-amber-500" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-caption font-medium text-[var(--ink-primary)]">
                  {authState.pendingMembership.companyName || authState.pendingMembership.serverUrl}
                </span>
                <span className="block truncate text-micro text-amber-600 dark:text-amber-400">
                  {authState.pendingMembership.status === 'pending'
                    ? t('sidebar.membershipPending')
                    : authState.pendingMembership.status === 'rejected'
                      ? t('sidebar.membershipRejected')
                      : t('sidebar.membershipDisabled')}
                </span>
              </span>
            </span>
          </button>
        ) : null}

        {/* Quiet Personal Space Switcher */}
        <button
          type="button"
          onClick={() => {
            setWorkspaceMenuOpen(false)
            onSwitchSpace('personal')
          }}
          className={`mt-0.5 flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
            activeSpaceKind === 'personal'
              ? 'bg-[var(--bg-active)] text-[var(--accent-ink)]'
              : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
          }`}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <User
              strokeWidth={1.5}
              className={`size-3.5 shrink-0 ${
                activeSpaceKind === 'personal' ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-muted)]'
              }`}
            />
            <span className="min-w-0 flex-1">
              <span
                className={`block truncate text-caption ${
                  activeSpaceKind === 'personal'
                    ? 'font-medium text-[var(--accent-ink)]'
                    : 'text-[var(--ink-primary)]'
                }`}
              >
                {t('space.personalFull')}
              </span>
              <span className="block truncate text-micro text-[var(--ink-muted)]">
                {t('space.personalTagline')}
              </span>
            </span>
          </span>
          {activeSpaceKind === 'personal' && (
            <Check strokeWidth={1.75} className="size-3.5 shrink-0 text-[var(--accent-ink)]" />
          )}
        </button>
      </PortalPopover>
    </div>
  )
}
