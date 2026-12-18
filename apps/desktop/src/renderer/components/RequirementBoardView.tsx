import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  Bot,
  Building2,
  Calendar,
  CalendarSync,
  Check,
  ChevronRight,
  Circle,
  ExternalLink,
  Eye,
  FileText,
  Flag,
  GitBranch,
  GitMerge,
  Kanban,
  Link2,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  SlidersHorizontal,
  Trash2,
  User,
  X,
  XCircle
} from 'lucide-react'
import {
  getStageAssigneeIds,
  getUnfinishedDependencies,
  isStageAssignedToUser,
  orderStages,
  resolveHandoffKind,
  selectActiveSprint,
  soleDepartmentId,
  type SprintDepartment,
  type UpdateRequirementRequest,
  type RequirementGroupContextResponse
} from '@tboat/protocol'
import type { RequirementStageTransitionCommand, TboatAuthState } from '../../shared/types'
import { useI18n, type Locale } from '../i18n'
import {
  createEditableStage,
  deriveMyRequirementPerspective,
  editableStagesFromRequirement,
  editableStagesFromTemplate,
  formatRequirementFlowText,
  getRequirementDerivedStatus,
  toRequirementStageInputs,
  type EditablePipelineStage
} from '../lib/requirement-pipeline'
import {
  enterpriseApi,
  formatShortTime,
  getDerivedStatusLabel,
  getPriorityMeta,
  listRequirementTemplates,
  PRIORITY_RANK,
  type DerivedRequirementStatus,
  type PrdLink,
  type Requirement,
  type RequirementNotification,
  type RequirementPriority,
  type RequirementStage,
  type RequirementTemplate,
  type ServerMessage,
  type ServerSessionMember,
  type ServerTeamMember,
  type Sprint,
  type SprintStatus,
  type StageHandoff
} from '../lib/utils'
import {
  isMandatoryRequirementMember,
  resolveActiveGroupMentions
} from '../lib/group-mentions'
import { MotionCollapse, MotionModal, PortalPopover } from './Motion'
import { InkStage } from './InkStage'
import { InkPainting } from './InkPainting'
import { FeatureUnavailableCard } from './FeatureGate'
import { useFeatureAccess } from '../hooks/useFeatureAccess'
import {
  DispatchKindBadge,
  DispatchStatusBadge,
  getStageStatusTone,
  REQ_TONE_STYLES,
  REQUIREMENT_PRIORITY,
  RequirementPriorityLabel,
  StageActionMenu,
  StageGlyph
} from './RequirementFlowPrimitives'
import { getReviewRequests, ReviewRequests } from './ReviewRequests'
import { RichMarkdown } from './RichMarkdown'
import { BotReplies, BotReply } from './BotReply'
import { GroupMessageLines, useGroupReply } from './GroupReply'
import { RequirementStatusTransitionRow } from './RequirementWorkflowCard'
import { groupChatThreads } from '../lib/group-replies'
import { MessageNavigator } from './MessageNavigator'
import { RequirementScheduleFields, requirementSprintOptions, SprintEditor, sprintStatusText } from './SprintControls'
import { StagePipelineEditor } from './StagePipelineEditor'
import { PropertyPillSelect, StudioSegmented } from './StudioControls'
import { useToast } from './Toast'

const DERIVED_STATUS_ORDER: DerivedRequirementStatus[] = [
  'blocked',
  'in_progress',
  'todo',
  'done',
  'canceled'
]

type PipelineViewMode = 'pipeline' | 'board'
type DrawerTabMode = 'overview' | 'group_chat'
type ScopeFilterMode = 'all' | 'mine' | 'needs_action' | 'my_active' | 'waiting' | 'blocked'
type SortMode = 'attention' | 'priority' | 'updated' | 'code'

interface BoardUiCopy {
  pipelineTab: string
  boardTab: string
  detailsTab: string
  searchPlaceholder: string
  blockedColumn: string
  readyColumn: string
  scopeAll: string
  scopeMine: string
  scopeNeedsAction: string
  scopeBlocked: string
  allPriorities: string
  sortAttention: string
  sortPriority: string
  sortUpdated: string
  sortCode: string
  colRequirement: string
  colPipeline: string
  colFlow: string
  colOwner: string
  colCollab: string
  deliveredSummary: (done: number, total: number, pct: number) => string
  stagesDoneSummary: (done: number, total: number) => string
  scopeActive: string
  scopeWaiting: string
  readyTag: string
  reviewTag: string
  myStageTag: string
  blockedShort: string
  noItemsInColumn: string
  moreActions: string
  handoffDeliverable: string
  openGroupChatTooltip: string
  ownerPrefix: string
}

function getBoardUiCopy(locale: Locale): BoardUiCopy {
  if (locale === 'zh-CN') {
    return {
      pipelineTab: '交付流水线',
      boardTab: '站会看板',
      detailsTab: '详情',
      searchPlaceholder: '搜索编号、标题、阶段或负责人...',
      blockedColumn: '阻塞 / 待审',
      readyColumn: '待开始',
      scopeAll: '全部',
      scopeMine: '我参与的',
      scopeNeedsAction: '待我处理',
      scopeBlocked: '已阻塞',
      allPriorities: '全部优先级',
      sortAttention: '按关注度',
      sortPriority: '按优先级',
      sortUpdated: '按更新时间',
      sortCode: '按编号',
      colRequirement: '需求',
      colPipeline: '阶段流水线与负责人',
      colFlow: '流转与交接',
      colOwner: '负责人',
      colCollab: '协作',
      deliveredSummary: (done, total, pct) => `已交付 ${done} / ${total} · ${pct}%`,
      stagesDoneSummary: (done, total) => `已完成 ${done} / ${total} 阶段`,
      scopeActive: '我在处理',
      scopeWaiting: '等待他人',
      readyTag: '可接手',
      reviewTag: '待复验',
      myStageTag: '我的阶段',
      blockedShort: '阻塞',
      noItemsInColumn: '暂无需求',
      moreActions: '更多操作',
      handoffDeliverable: '交接产出',
      openGroupChatTooltip: '在右侧打开需求沟通',
      ownerPrefix: '负责人'
    }
  }
  if (locale === 'zh-TW') {
    return {
      pipelineTab: '交付流水線',
      boardTab: '站會看板',
      detailsTab: '詳情',
      searchPlaceholder: '搜尋編號、標題、階段或負責人...',
      blockedColumn: '阻塞 / 待審',
      readyColumn: '待開始',
      scopeAll: '全部',
      scopeMine: '我參與的',
      scopeNeedsAction: '待我處理',
      scopeBlocked: '已阻塞',
      allPriorities: '全部優先級',
      sortAttention: '按關注度',
      sortPriority: '按優先級',
      sortUpdated: '按更新時間',
      sortCode: '按編號',
      colRequirement: '需求',
      colPipeline: '階段流水線與負責人',
      colFlow: '流轉與交接',
      colOwner: '負責人',
      colCollab: '協作',
      deliveredSummary: (done, total, pct) => `已交付 ${done} / ${total} · ${pct}%`,
      stagesDoneSummary: (done, total) => `已完成 ${done} / ${total} 階段`,
      scopeActive: '我在處理',
      scopeWaiting: '等待他人',
      readyTag: '可接手',
      reviewTag: '待複驗',
      myStageTag: '我的階段',
      blockedShort: '阻塞',
      noItemsInColumn: '暫無需求',
      moreActions: '更多操作',
      handoffDeliverable: '交接產出',
      openGroupChatTooltip: '在右側開啟需求溝通',
      ownerPrefix: '負責人'
    }
  }
  if (locale === 'ja') {
    return {
      pipelineTab: 'パイプライン',
      boardTab: 'ボード',
      detailsTab: '詳細',
      searchPlaceholder: 'REQ、ステージ、担当者を検索...',
      blockedColumn: 'ブロック / レビュー',
      readyColumn: '準備完了',
      scopeAll: 'すべて',
      scopeMine: '担当中',
      scopeNeedsAction: '自分の対応待ち',
      scopeBlocked: 'ブロック',
      allPriorities: '全優先度',
      sortAttention: '要注意順',
      sortPriority: '優先度順',
      sortUpdated: '更新順',
      sortCode: '番号順',
      colRequirement: '要件',
      colPipeline: 'ステージ・担当者',
      colFlow: '進捗・引き継ぎ',
      colOwner: 'オーナー',
      colCollab: '連携',
      deliveredSummary: (done, total, pct) => `${done} / ${total} 完了 · ${pct}%`,
      stagesDoneSummary: (done, total) => `${done} / ${total} ステージ完了`,
      scopeActive: '作業中',
      scopeWaiting: '他の人を待機中',
      readyTag: '開始可能',
      reviewTag: '再確認待ち',
      myStageTag: '自分',
      blockedShort: 'ブロック',
      noItemsInColumn: '要件なし',
      moreActions: 'その他の操作',
      handoffDeliverable: '引き継ぎ成果物',
      openGroupChatTooltip: 'グループチャットを開く',
      ownerPrefix: 'オーナー'
    }
  }
  if (locale === 'ko') {
    return {
      pipelineTab: '파이프라인',
      boardTab: '보드',
      detailsTab: '상세',
      searchPlaceholder: 'REQ, 단계, 담당자 검색...',
      blockedColumn: '차단 / 검토',
      readyColumn: '대기',
      scopeAll: '전체',
      scopeMine: '내 항목',
      scopeNeedsAction: '내 처리 대기',
      scopeBlocked: '차단됨',
      allPriorities: '전체 우선순위',
      sortAttention: '주의 필요순',
      sortPriority: '우선순위순',
      sortUpdated: '업데이트순',
      sortCode: '코드순',
      colRequirement: '요구사항',
      colPipeline: '단계 파이프라인 & 담당자',
      colFlow: '진행 & 핸드오프',
      colOwner: '오너',
      colCollab: '협업',
      deliveredSummary: (done, total, pct) => `${done} / ${total} 완료 · ${pct}%`,
      stagesDoneSummary: (done, total) => `${done} / ${total} 단계 완료`,
      scopeActive: '내 진행 중',
      scopeWaiting: '다른 사람 대기',
      readyTag: '시작 가능',
      reviewTag: '재검토 대기',
      myStageTag: '내 단계',
      blockedShort: '차단',
      noItemsInColumn: '항목 없음',
      moreActions: '더 보기',
      handoffDeliverable: '핸드오프 산출물',
      openGroupChatTooltip: '그룹 채팅 열기',
      ownerPrefix: '오너'
    }
  }
  return {
    pipelineTab: 'Pipeline',
    boardTab: 'Board',
    detailsTab: 'Details',
    searchPlaceholder: 'Search REQ, stage, owner...',
    blockedColumn: 'Blocked / Review',
    readyColumn: 'Ready',
    scopeAll: 'All',
    scopeMine: 'Mine',
    scopeNeedsAction: 'Needs me',
    scopeBlocked: 'Blocked',
    allPriorities: 'Priority',
    sortAttention: 'Attention First',
    sortPriority: 'Priority',
    sortUpdated: 'Updated',
    sortCode: 'Code',
    colRequirement: 'Requirement',
    colPipeline: 'Stage Pipeline & Owners',
    colFlow: 'Flow & Handoffs',
    colOwner: 'Owner',
    colCollab: 'Collab',
    deliveredSummary: (done, total, pct) => `${done} / ${total} delivered · ${pct}%`,
    stagesDoneSummary: (done, total) => `${done} / ${total} stages done`,
    scopeActive: 'My active work',
    scopeWaiting: 'Waiting on others',
    readyTag: 'Ready to start',
    reviewTag: 'Awaiting review',
    myStageTag: 'My Stage',
    blockedShort: 'Blocked',
    noItemsInColumn: 'No requirements',
    moreActions: 'More options',
    handoffDeliverable: 'Handoff Deliverable',
    openGroupChatTooltip: 'Open requirement group chat',
    ownerPrefix: 'Owner'
  }
}

function formatShortSprintDate(dateStr?: string | null, locale: Locale = 'en'): string {
  if (!dateStr) return ''
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr.trim())
  if (!match) return dateStr.slice(5)
  const d = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  if (Number.isNaN(d.getTime())) return dateStr.slice(5)
  if (locale === 'zh-CN' || locale === 'zh-TW' || locale === 'ja' || locale === 'ko') {
    return `${Number(match[2])}/${Number(match[3])}`
  }
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

function formatSprintDateRange(
  startDate?: string | null,
  endDate?: string | null,
  locale: Locale = 'en'
): string {
  const s = formatShortSprintDate(startDate, locale)
  const e = formatShortSprintDate(endDate, locale)
  if (s && e) return `${s} – ${e}`
  return s || e
}

function getSprintStatusTextClass(status: SprintStatus): string {
  switch (status) {
    case 'active':
      return REQ_TONE_STYLES.success.text
    case 'completed':
      return REQ_TONE_STYLES.accent.text
    case 'planned':
    default:
      return REQ_TONE_STYLES.neutral.text
  }
}

interface RequirementBoardViewProps {
  isMac: boolean
  authState: TboatAuthState | null
  sprints: Sprint[]
  departments: SprintDepartment[]
  requirements: Requirement[]
  unreadNotifications?: RequirementNotification[]
  members: ServerTeamMember[]
  busyStageId?: string | null
  initialSelectedRequirementId?: string | null
  onClearInitialSelectedRequirement?: () => void
  onRefreshSync: () => Promise<void>
  onUpsertRequirement: (requirement: Requirement) => void
  onPatchRequirement: (id: string, patch: UpdateRequirementRequest) => Promise<Requirement | null>
  onRemoveRequirement: (requirementId: string) => void
  onTransitionStage: (
    requirement: Requirement,
    stageId: string,
    command: RequirementStageTransitionCommand,
    reason?: string
  ) => Promise<void>
  onCompleteStage: (requirement: Requirement, stageId: string) => void
  onReviewRework: React.ComponentProps<typeof ReviewRequests>['onReview']
  onOpenEnterpriseModal: () => void
  onRetryConnection?: () => Promise<void> | void
  onBackToLocalChat?: () => void
  onOpenInWorkbench: (requirement: Requirement, stageId?: string | null) => Promise<void>
  groupContextByReqId?: Record<string, RequirementGroupContextResponse>
  activeBotReplyIds?: string[]
  onGroupContextLoaded?: (requirementId: string, ctx: RequirementGroupContextResponse) => void
  onGroupReplyPosted: (requirement: Requirement, message: ServerMessage, botMentioned?: boolean) => Promise<void>
  onMarkGroupSeqRead?: (requirementId: string, seq: number) => void
}

interface RequirementTriageSignals {
  derivedStatus: DerivedRequirementStatus
  isMine: boolean
  isBlocked: boolean
  needsAction: boolean
  isWorking: boolean
  waiting: boolean
  nextLabel: string | null
  nextStageId?: string | null
  blockedReason: string | null
}

function getPriorityDotClass(priority: RequirementPriority): string {
  switch (priority) {
    case 'urgent':
      return 'bg-rose-500'
    case 'high':
      return 'bg-amber-500'
    case 'medium':
      return 'bg-[var(--ink-secondary)]'
    default:
      return 'bg-[var(--ink-muted)]/55'
  }
}

function getInitialChar(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return '?'
  return Array.from(trimmed)[0]?.toUpperCase() || '?'
}

function renderStatusGlyph(status: DerivedRequirementStatus): React.JSX.Element {
  if (status === 'blocked') {
    return (
      <AlertTriangle strokeWidth={2} className="size-3 shrink-0 text-rose-600 dark:text-rose-400" />
    )
  }
  if (status === 'canceled') {
    return <XCircle strokeWidth={1.75} className="size-3 shrink-0 text-[var(--ink-muted)]" />
  }
  if (status === 'done') {
    return (
      <Check strokeWidth={2.25} className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
    )
  }
  if (status === 'in_progress') {
    return <span className="size-2 shrink-0 rounded-full bg-emerald-500" />
  }
  return <Circle strokeWidth={1.75} className="size-3 shrink-0 text-[var(--ink-muted)]/70" />
}

export function RequirementBoardView({
  isMac,
  authState,
  sprints,
  departments,
  requirements,
  unreadNotifications = [],
  members,
  busyStageId = null,
  initialSelectedRequirementId = null,
  onClearInitialSelectedRequirement,
  onRefreshSync,
  onUpsertRequirement,
  onPatchRequirement,
  onRemoveRequirement,
  onTransitionStage,
  onCompleteStage,
  onReviewRework,
  onOpenEnterpriseModal,
  onRetryConnection,
  onBackToLocalChat,
  onOpenInWorkbench,
  groupContextByReqId,
  activeBotReplyIds = [],
  onGroupContextLoaded,
  onGroupReplyPosted,
  onMarkGroupSeqRead
}: RequirementBoardViewProps): React.JSX.Element {
  const { t, locale } = useI18n()
  const toast = useToast()
  const uiCopy = useMemo(() => getBoardUiCopy(locale), [locale])

  const teamId = authState?.activeTeamId ?? null
  const currentUserId = authState?.user?.id ?? null
  const isSignedIn = Boolean(authState?.authenticated && teamId)
  const boardAccess = useFeatureAccess('requirement_board', authState)
  const canQueryBoard = isSignedIn && boardAccess.enabled

  // Filters & View Mode (STRICTLY NO project filter or project tags!)
  const canManageSprints = authState?.activeRole === 'admin' || authState?.activeRole === 'owner'
  const canMoveRequirement = canManageSprints || authState?.activeRole === 'member'
  const [editingSprint, setEditingSprint] = useState<Sprint | 'new' | null>(null)
  const [selectedDepartment, setSelectedDepartment] = useState<string>()
  const [selectedSprintId, setSelectedSprintId] = useState<string>()
  const [viewMode, setViewMode] = useState<PipelineViewMode>('pipeline')
  const [scopeFilter, setScopeFilter] = useState<ScopeFilterMode>('all')
  const [priorityFilter, setPriorityFilter] = useState<'' | RequirementPriority>('')
  const [sortMode, setSortMode] = useState<SortMode>('attention')
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [selectedMemberId, setSelectedMemberId] = useState<string>('')
  const [showArchivedCanceled, setShowArchivedCanceled] = useState<boolean>(false)
  const [archivedExtras, setArchivedExtras] = useState<Requirement[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const moreMenuTriggerRef = useRef<HTMLButtonElement | null>(null)

  const upsertArchivedExtra = useCallback((updated: Requirement) => {
    setArchivedExtras((prev) => {
      if (prev.length === 0) return prev
      return prev.some((r) => r.id === updated.id)
        ? prev.map((r) => (r.id === updated.id ? updated : r))
        : [...prev, updated]
    })
  }, [])

  const loadArchivedRequirements = useCallback(async () => {
    if (!teamId || !canQueryBoard) {
      setArchivedExtras([])
      return
    }
    try {
      if (window.tboat?.enterprise?.listRequirements) {
        const res = await window.tboat.enterprise.listRequirements({
          teamId,
          includeArchived: true
        })
        if (res.ok && Array.isArray(res.data?.requirements)) {
          setArchivedExtras(res.data.requirements)
          return
        }
      }
      const res = await enterpriseApi<{ requirements: Requirement[] }>(
        'GET',
        `/api/v1/teams/${encodeURIComponent(teamId)}/requirements?includeArchived=true`
      )
      if (Array.isArray(res?.requirements)) {
        setArchivedExtras(res.requirements)
      }
    } catch {
      // non-fatal
    }
  }, [teamId, canQueryBoard])

  useEffect(() => {
    setArchivedExtras([])
  }, [teamId])

  useEffect(() => {
    if (!showArchivedCanceled || !canQueryBoard || !teamId) {
      setArchivedExtras([])
      return
    }
    let cancelled = false
    void (async () => {
      try {
        if (window.tboat?.enterprise?.listRequirements) {
          const res = await window.tboat.enterprise.listRequirements({
            teamId,
            includeArchived: true
          })
          if (!cancelled && res.ok && Array.isArray(res.data?.requirements)) {
            setArchivedExtras(res.data.requirements)
            return
          }
        }
        const res = await enterpriseApi<{ requirements: Requirement[] }>(
          'GET',
          `/api/v1/teams/${encodeURIComponent(teamId)}/requirements?includeArchived=true`
        )
        if (!cancelled && Array.isArray(res?.requirements)) {
          setArchivedExtras(res.requirements)
        }
      } catch {
        // non-fatal
      }
    })()
    return () => {
      cancelled = true
    }
  }, [showArchivedCanceled, isSignedIn, teamId, requirements.length])

  const allBoardRequirements = useMemo(() => {
    if (!showArchivedCanceled || archivedExtras.length === 0) return requirements
    const byId = new Map<string, Requirement>()
    for (const r of archivedExtras) byId.set(r.id, r)
    for (const r of requirements) byId.set(r.id, r)
    return Array.from(byId.values())
  }, [requirements, archivedExtras, showArchivedCanceled])

  // Collapsible section toggles (override map; undefined uses smart default)
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({})

  // User-created Team Flow Templates (ZERO hardcoded presets!)
  const [templates, setTemplates] = useState<RequirementTemplate[]>([])

  // Selected requirement for right Split Drawer
  const [selectedReqId, setSelectedReqId] = useState<string | null>(null)
  const [drawerTab, setDrawerTab] = useState<DrawerTabMode>('overview')
  const [drawerGroupCtx, setDrawerGroupCtx] = useState<RequirementGroupContextResponse | null>(null)
  const [drawerGroupLoading, setDrawerGroupLoading] = useState(false)
  const [drawerSendingChat, setDrawerSendingChat] = useState(false)
  const drawerChatRef = useRef<HTMLDivElement>(null)
  const drawerInputRef = useRef<HTMLInputElement>(null)
  const drawerChatBottomRef = useRef<HTMLDivElement | null>(null)

  // Drawer editable states
  const [drawerTitle, setDrawerTitle] = useState('')
  const [drawerPrd, setDrawerPrd] = useState('')
  const [drawerPrdLinks, setDrawerPrdLinks] = useState<PrdLink[]>([])
  const [drawerPreviewPrd, setDrawerPreviewPrd] = useState(false)
  const [addingLink, setAddingLink] = useState(false)
  const [newLinkTitle, setNewLinkTitle] = useState('')
  const [newLinkUrl, setNewLinkUrl] = useState('')
  const [drawerStages, setDrawerStages] = useState<EditablePipelineStage[]>([])
  const [drawerDirtyTitle, setDrawerDirtyTitle] = useState(false)
  const [drawerDirtyPrd, setDrawerDirtyPrd] = useState(false)
  const [drawerDirtyStages, setDrawerDirtyStages] = useState(false)
  const [savingDrawer, setSavingDrawer] = useState(false)
  const [expandedHandoffStageId, setExpandedHandoffStageId] = useState<string | null>(null)
  const [confirmDeleteReq, setConfirmDeleteReq] = useState(false)
  const hydratedReqIdRef = useRef<string | null>(null)
  const drawerDirtyTitleRef = useRef(drawerDirtyTitle)
  drawerDirtyTitleRef.current = drawerDirtyTitle
  const drawerDirtyPrdRef = useRef(drawerDirtyPrd)
  drawerDirtyPrdRef.current = drawerDirtyPrd
  const drawerDirtyStagesRef = useRef(drawerDirtyStages)
  drawerDirtyStagesRef.current = drawerDirtyStages

  // Create Requirement Modal (ZERO hardcoded templates!)
  const [createReqOpen, setCreateReqOpen] = useState(false)
  const [newReqDepartmentId, setNewReqDepartmentId] = useState<string | null>(null)
  const [newReqSprintId, setNewReqSprintId] = useState<string>('')
  const [newReqDueDate, setNewReqDueDate] = useState<string | null>(null)
  const [newReqTitle, setNewReqTitle] = useState('')
  const [newReqPrd, setNewReqPrd] = useState('')
  const [newReqPriority, setNewReqPriority] = useState<RequirementPriority>('medium')
  const [newReqOwnerId, setNewReqOwnerId] = useState('')
  const [newReqStages, setNewReqStages] = useState<EditablePipelineStage[]>([])
  const [creatingReq, setCreatingReq] = useState(false)

  const loadTemplates = useCallback(async () => {
    if (!teamId) {
      setTemplates([])
      return
    }
    try {
      const list = await listRequirementTemplates(teamId)
      setTemplates(list)
    } catch {
      // Keep existing templates on transient error
    }
  }, [teamId])

  useEffect(() => {
    if (!canQueryBoard || !teamId) {
      setTemplates([])
      return
    }
    void loadTemplates()
  }, [canQueryBoard, teamId, loadTemplates])

  const myDepartmentId = soleDepartmentId(departments)
  const departmentNames = useMemo(() => new Map(departments.map(d => [d.id, d.name])), [departments])
  const departmentFilter = selectedDepartment && selectedDepartment !== '__none__' && !departmentNames.has(selectedDepartment)
    ? '' : selectedDepartment ?? myDepartmentId ?? ''
  const departmentSprints = useMemo(() => sprints.filter(s =>
    !departmentFilter || !s.departmentId || s.departmentId === departmentFilter
  ), [sprints, departmentFilter])
  const sprintById = useMemo(() => new Map(sprints.map(s => [s.id, s])), [sprints])
  const activeCycles = departmentSprints.filter(s => !s.archivedAt && s.status === 'active')
  const currentCycle = selectActiveSprint(departmentSprints, departmentFilter || null)
  const defaultCycle = departmentFilter && currentCycle?.departmentId === departmentFilter
    ? currentCycle.id : activeCycles.length === 1 ? activeCycles[0].id
      : activeCycles.length > 1 ? '__active__' : '__all__'
  const effectiveSprintSelectValue = selectedSprintId && (
    selectedSprintId === '__all__' || selectedSprintId === '__backlog__' ||
    (selectedSprintId === '__active__' && activeCycles.length > 1) ||
    departmentSprints.some(s => s.id === selectedSprintId)
  ) ? selectedSprintId : defaultCycle
  const selectedCycle = sprintById.get(effectiveSprintSelectValue)

  useEffect(() => {
    if (initialSelectedRequirementId) {
      const req = allBoardRequirements.find(r => r.id === initialSelectedRequirementId)
      if (req) {
        setSelectedDepartment(req.departmentId ?? '')
        setSelectedSprintId(req.sprintId ?? '__backlog__')
      }
      setSelectedReqId(initialSelectedRequirementId)
      onClearInitialSelectedRequirement?.()
    }
  }, [initialSelectedRequirementId, allBoardRequirements, onClearInitialSelectedRequirement])

  const departmentRequirements = useMemo(() => allBoardRequirements.filter(req => {
    if (!showArchivedCanceled && (req.archivedAt || req.canceledAt)) return false
    return !departmentFilter || (req.departmentId ?? '__none__') === departmentFilter
  }), [allBoardRequirements, showArchivedCanceled, departmentFilter])

  const sprintScopedRequirements = useMemo(() => departmentRequirements.filter(req => {
    if (effectiveSprintSelectValue === '__all__') return true
    if (effectiveSprintSelectValue === '__backlog__') return !req.sprintId
    if (effectiveSprintSelectValue === '__active__') {
      const sprint = sprintById.get(req.sprintId ?? '')
      return !sprint?.archivedAt && sprint?.status === 'active'
    }
    return req.sprintId === effectiveSprintSelectValue
  }), [departmentRequirements, effectiveSprintSelectValue, sprintById])

  const triageSignalsByReqId = useMemo(() => {
    const map = new Map<string, RequirementTriageSignals>()
    for (const req of allBoardRequirements) {
      const derivedStatus = getRequirementDerivedStatus(req)
      const perspective = deriveMyRequirementPerspective(req, currentUserId, unreadNotifications)
      const open = !req.canceledAt && !req.archivedAt && derivedStatus !== 'done'
      const myStages = open ? perspective.myStages : []
      const review = open ? getReviewRequests(req, currentUserId)[0] : null
      const notification = open ? perspective.pendingChangeNotifications[0] : null
      const ready = myStages.find((s) =>
        s.status === 'pending' && getUnfinishedDependencies(req.stages, s.id).length === 0
      )
      const working = myStages.find((s) => s.status === 'active')
      const myBlock = myStages.find((s) => s.status === 'blocked')
      const blockedStage = myBlock ?? orderStages(req.stages).find((s) => s.status === 'blocked')
      const awaiting = myStages.find((s) =>
        s.status === 'pending' && getUnfinishedDependencies(req.stages, s.id).length > 0
      )
      const waitingForReply = open && req.latestHandoffs.some((h) =>
        (h.confirmedByUserId === currentUserId && (h.dispatchStatus === 'pending' || h.dispatchStatus === 'in_progress')) ||
        (h.dispatchStatus === 'awaiting_review' && myStages.some((s) => s.id === h.toStageId))
      )
      const needsAction = Boolean(review || notification || ready || myBlock)
      const waiting = !needsAction && !working && Boolean(awaiting || waitingForReply)
      const isMine = perspective.isAssignedToMe || needsAction || waiting ||
        Boolean(currentUserId && req.ownerUserId === currentUserId)
      const nextStageId = open ? review?.fromStageId ?? perspective.primaryStage?.id : undefined
      let nextLabel: string | null = null
      if (review) nextLabel = uiCopy.reviewTag
      else if (notification) nextLabel = notification.kind === 'contract_change'
        ? t('req.myStatus.changeAlert')
        : t('req.myStatus.taskAlert')
      else if (working) nextLabel = uiCopy.scopeActive
      else if (ready) nextLabel = uiCopy.readyTag
      else if (myBlock) nextLabel = uiCopy.blockedShort
      else if (waiting) nextLabel = uiCopy.scopeWaiting
      else if (perspective.isAssignedToMe) nextLabel = uiCopy.myStageTag

      map.set(req.id, {
        derivedStatus,
        isMine,
        isBlocked: open && Boolean(blockedStage),
        isWorking: Boolean(working),
        needsAction,
        waiting,
        nextStageId,
        nextLabel,
        blockedReason: open && blockedStage
          ? [blockedStage.name, blockedStage.blockedReason?.trim() || uiCopy.blockedShort].join(' · ')
          : null
      })
    }
    return map
  }, [allBoardRequirements, currentUserId, unreadNotifications, uiCopy, t])

  const scopeCounts = useMemo(() => {
    let all = 0
    let mine = 0
    let needsAction = 0
    let myActive = 0
    let waiting = 0
    let blocked = 0
    for (const req of sprintScopedRequirements) {
      all += 1
      const sig = triageSignalsByReqId.get(req.id)
      if (!sig) continue
      if (sig.isMine) mine += 1
      if (sig.needsAction) needsAction += 1
      if (sig.isWorking) myActive += 1
      if (sig.waiting) waiting += 1
      if (sig.isBlocked) blocked += 1
    }
    return { all, mine, needsAction, myActive, waiting, blocked }
  }, [sprintScopedRequirements, triageSignalsByReqId])

  const sprintHealth = useMemo(() => {
    let done = 0
    let inProgress = 0
    let blocked = 0
    let todo = 0
    for (const req of sprintScopedRequirements) {
      const st = getRequirementDerivedStatus(req)
      if (st === 'done') done += 1
      else if (st === 'blocked') blocked += 1
      else if (st === 'in_progress') inProgress += 1
      else if (st === 'todo') todo += 1
    }
    const total = done + inProgress + blocked + todo
    const pct = total > 0 ? Math.round((done / total) * 100) : 0
    return { done, inProgress, blocked, todo, total, pct }
  }, [sprintScopedRequirements])

  const filteredRequirements = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const list = sprintScopedRequirements.filter((req) => {
      const sig = triageSignalsByReqId.get(req.id)
      if (scopeFilter === 'mine' && !sig?.isMine) return false
      if (scopeFilter === 'needs_action' && !sig?.needsAction) return false
      if (scopeFilter === 'my_active' && !sig?.isWorking) return false
      if (scopeFilter === 'waiting' && !sig?.waiting) return false
      if (scopeFilter === 'blocked' && !sig?.isBlocked) return false
      if (priorityFilter && req.priority !== priorityFilter) return false
      if (selectedMemberId) {
        if (selectedMemberId === '__unassigned__') {
          const hasUnassignedOpen = req.stages.some(
            (s) =>
              (s.status === 'active' || s.status === 'pending' || s.status === 'blocked') &&
              getStageAssigneeIds(s).length === 0
          )
          if (!hasUnassignedOpen) return false
        } else {
          const matchesOwner = req.ownerUserId === selectedMemberId
          const matchesStage = req.stages.some((s) => isStageAssignedToUser(s, selectedMemberId))
          if (!matchesOwner && !matchesStage) return false
        }
      }
      if (q) {
        const inCode = req.code.toLowerCase().includes(q)
        const inTitle = req.title.toLowerCase().includes(q)
        const inOwner = (req.ownerDisplayName || '').toLowerCase().includes(q)
        const inStages = req.stages.some((s) => {
          if (s.name.toLowerCase().includes(q)) return true
          if ((s.assigneeDisplayName || '').toLowerCase().includes(q)) return true
          if (s.assignees?.some((a) => a.displayName.toLowerCase().includes(q))) return true
          return false
        })
        if (!inCode && !inTitle && !inOwner && !inStages) return false
      }
      return true
    })

    return [...list].sort((a, b) => {
      if (sortMode === 'code') {
        return a.code.localeCompare(b.code, undefined, { numeric: true })
      }
      if (sortMode === 'updated') {
        return b.updatedAt.localeCompare(a.updatedAt)
      }
      if (sortMode === 'priority') {
        const prDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
        if (prDiff !== 0) return prDiff
        return a.position - b.position || b.updatedAt.localeCompare(a.updatedAt)
      }
      // Default: 'attention' (Blocked -> Needs Action -> Priority -> Updated)
      const sigA = triageSignalsByReqId.get(a.id)
      const sigB = triageSignalsByReqId.get(b.id)
      const blkDiff = Number(Boolean(sigB?.isBlocked)) - Number(Boolean(sigA?.isBlocked))
      if (blkDiff !== 0) return blkDiff
      const actDiff = Number(Boolean(sigB?.needsAction)) - Number(Boolean(sigA?.needsAction))
      if (actDiff !== 0) return actDiff
      const prDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
      if (prDiff !== 0) return prDiff
      return b.updatedAt.localeCompare(a.updatedAt)
    })
  }, [
    sprintScopedRequirements,
    triageSignalsByReqId,
    scopeFilter,
    priorityFilter,
    selectedMemberId,
    searchQuery,
    sortMode
  ])

  const closedCount = useMemo(
    () => allBoardRequirements.filter((req) => Boolean(req.archivedAt || req.canceledAt)).length,
    [allBoardRequirements]
  )

  const statusGroups = useMemo(() => {
    const grouped: Record<DerivedRequirementStatus, Requirement[]> = {
      blocked: [],
      in_progress: [],
      todo: [],
      done: [],
      canceled: []
    }
    for (const req of filteredRequirements) {
      const status = getRequirementDerivedStatus(req)
      grouped[status].push(req)
    }
    return grouped
  }, [filteredRequirements])

  const blockedCount = statusGroups.blocked.length
  const inProgressCount = statusGroups.in_progress.length
  const todoCount = statusGroups.todo.length
  const doneCount = statusGroups.done.length
  const hasOpenRequirements = blockedCount + inProgressCount + todoCount > 0

  const selectedRequirement = useMemo(
    () => allBoardRequirements.find((r) => r.id === selectedReqId) ?? null,
    [allBoardRequirements, selectedReqId]
  )

  const createModalSprintObj = useMemo(
    () => (newReqSprintId ? sprintById.get(newReqSprintId) ?? null : null),
    [sprintById, newReqSprintId]
  )

  // Hydrate drawer form when selected requirement changes (protect unsaved edits on background sync/WS updates)
  useEffect(() => {
    if (!selectedRequirement) {
      hydratedReqIdRef.current = null
      setDrawerDirtyTitle(false)
      setDrawerDirtyPrd(false)
      setDrawerDirtyStages(false)
      setConfirmDeleteReq(false)
      setExpandedHandoffStageId(null)
      return
    }
    const switchedRequirement = hydratedReqIdRef.current !== selectedRequirement.id
    hydratedReqIdRef.current = selectedRequirement.id

    if (switchedRequirement || !drawerDirtyTitleRef.current) {
      setDrawerTitle(selectedRequirement.title)
    }
    if (switchedRequirement || !drawerDirtyPrdRef.current) {
      setDrawerPrd(selectedRequirement.prdContent || '')
      setDrawerPrdLinks(selectedRequirement.prdLinks || [])
    }
    if (switchedRequirement || !drawerDirtyStagesRef.current) {
      const hydrated = editableStagesFromRequirement(selectedRequirement)
      setDrawerStages(
        hydrated.length > 0
          ? hydrated
          : [
              createEditableStage({
                status: 'pending',
                assigneeUserId: selectedRequirement.ownerUserId || currentUserId || ''
              })
            ]
      )
    } else {
      // Keep structural edits while reflecting teammates' live progress.
      const byId = new Map(selectedRequirement.stages.map((stage) => [stage.id, stage]))
      setDrawerStages((rows) => rows.map((row) => {
        const saved = row.id && byId.get(row.id)
        return saved ? { ...row, status: saved.status } : row
      }))
    }
    if (switchedRequirement) {
      setDrawerDirtyTitle(false)
      setDrawerDirtyPrd(false)
      setDrawerDirtyStages(false)
      setConfirmDeleteReq(false)
      setAddingLink(false)
      setExpandedHandoffStageId(null)
    }
  }, [selectedRequirement, currentUserId])

  const liveDrawerGroupCtx = useMemo(() => {
    if (!selectedRequirement) return null
    const shared = groupContextByReqId?.[selectedRequirement.id]
    if (shared) return shared
    return drawerGroupCtx?.requirement?.id === selectedRequirement.id ? drawerGroupCtx : null
  }, [selectedRequirement, groupContextByReqId, drawerGroupCtx])

  const drawerGroupMembers = useMemo(
    () => ((liveDrawerGroupCtx?.groupSession?.members ?? []) as unknown as ServerSessionMember[]),
    [liveDrawerGroupCtx?.groupSession?.members]
  )

  const canSendInDrawerGroup = useMemo(() => {
    if (!selectedRequirement || !currentUserId) return true
    const rawMembers = liveDrawerGroupCtx?.groupSession?.members
    if (!Array.isArray(rawMembers)) return true
    const member = rawMembers.find(m => m.userId === currentUserId)
    if (member) return member.role !== 'viewer'
    return isMandatoryRequirementMember(selectedRequirement, currentUserId)
  }, [selectedRequirement, currentUserId, liveDrawerGroupCtx?.groupSession?.members])

  const groupReply = useGroupReply(
    canSendInDrawerGroup, liveDrawerGroupCtx?.messages ?? [], drawerChatRef, drawerInputRef, currentUserId, drawerGroupMembers
  )
  const { target: replyTarget, text: drawerChatDraft, authorId: replyAuthorId, clear: clearDraft, cancel: cancelReply } = groupReply
  useEffect(() => cancelReply(), [selectedRequirement?.id, cancelReply])

  // Prefetch lightweight Group Chat preview whenever a requirement is selected so count badge & thread stay live
  useEffect(() => {
    if (!selectedRequirement) {
      setDrawerGroupCtx(null)
      return
    }
    let cancelled = false
    const reqId = selectedRequirement.id
    if (drawerGroupCtx?.requirement?.id !== reqId) {
      setDrawerGroupCtx(null)
    }
    if (!window.tboat?.enterprise?.getRequirementGroupContext) {
      return
    }
    setDrawerGroupLoading(true)
    void window.tboat.enterprise
      .getRequirementGroupContext(reqId, { limit: 60, compact: false })
      .then((res) => {
        if (cancelled) return
        if (res.ok && res.data) {
          setDrawerGroupCtx(res.data)
          onGroupContextLoaded?.(reqId, res.data)
        }
      })
      .catch(() => {
        // non-fatal preview fallback
      })
      .finally(() => {
        if (!cancelled) setDrawerGroupLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedRequirement?.id, onGroupContextLoaded])

  const drawerReplyCount = liveDrawerGroupCtx?.messages.filter(m => activeBotReplyIds.includes(m.id)).length
  useEffect(() => {
    if (drawerTab === 'group_chat') {
      drawerChatBottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
    }
  }, [drawerTab, liveDrawerGroupCtx?.messages?.length, drawerReplyCount])

  const handleSendDrawerChat = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault()
      const text = drawerChatDraft.trim()
      if (
        !text ||
        !selectedRequirement ||
        drawerSendingChat ||
        !canSendInDrawerGroup ||
        !window.tboat?.enterprise
      ) {
        return
      }
      let currentCtx = liveDrawerGroupCtx
      let groupSessionId =
        currentCtx?.groupSession?.id ?? selectedRequirement.groupSessionId ?? null
      setDrawerSendingChat(true)
      try {
        if ((!groupSessionId || !currentCtx) && window.tboat.enterprise.getRequirementGroupContext) {
          const ctxRes = await window.tboat.enterprise.getRequirementGroupContext(
            selectedRequirement.id,
            { limit: 60, compact: false }
          )
          if (ctxRes.ok && ctxRes.data) {
            currentCtx = ctxRes.data
            setDrawerGroupCtx(ctxRes.data)
            onGroupContextLoaded?.(selectedRequirement.id, ctxRes.data)
            groupSessionId = ctxRes.data.groupSession?.id ?? null
          }
        }
        if (!groupSessionId) {
          toast.push({ kind: 'error', title: t('req.groupChat.sendFailed') })
          return
        }
        const activeMembers = (currentCtx?.groupSession?.members ?? []) as unknown as ServerSessionMember[]
        const { mentionedUserIds, mentionTargets } = resolveActiveGroupMentions(
          text,
          activeMembers,
          currentCtx?.bot
            ? { displayName: currentCtx.bot.displayName, handle: currentCtx.bot.handle }
            : null,
          undefined,
          replyAuthorId
        )
        const postRes = await window.tboat.enterprise.postSessionMessage(groupSessionId, {
          content: text,
          replyToMessageId: replyTarget?.id,
          mentionedUserIds,
          mentionTargets
        })
        if (!postRes.ok || !postRes.data?.message) {
          toast.push({
            kind: 'error',
            title: t('req.groupChat.sendFailed'),
            description: postRes.error || ''
          })
          return
        }
        const posted = postRes.data.message as unknown as RequirementGroupContextResponse['messages'][number]
        clearDraft()
        if (typeof posted.seq === 'number' && posted.seq > 0) {
          onMarkGroupSeqRead?.(selectedRequirement.id, posted.seq)
        }
        const applyPosted = (prev: RequirementGroupContextResponse | null): RequirementGroupContextResponse | null => {
          if (!prev) return prev
          if (prev.messages.some((m) => m.id === posted.id)) return prev
          return {
            ...prev,
            latestMessageSeq: Math.max(prev.latestMessageSeq ?? 0, posted.seq ?? 0),
            messages: [...prev.messages, posted]
          }
        }
        setDrawerGroupCtx(applyPosted)
        if (currentCtx) {
          const nextCtx = applyPosted(currentCtx)
          if (nextCtx) onGroupContextLoaded?.(selectedRequirement.id, nextCtx)
        }
        await onGroupReplyPosted(selectedRequirement, posted, postRes.data.botMentioned)
      } catch (err) {
        toast.push({
          kind: 'error',
          title: t('req.groupChat.sendFailed'),
          description: err instanceof Error ? err.message : ''
        })
      } finally {
        setDrawerSendingChat(false)
      }
    },
    [
      drawerChatDraft,
      replyTarget,
      replyAuthorId,
      clearDraft,
      onGroupReplyPosted,
      selectedRequirement,
      drawerSendingChat,
      canSendInDrawerGroup,
      liveDrawerGroupCtx,
      onGroupContextLoaded,
      onMarkGroupSeqRead,
      toast,
      t
    ]
  )

  const handleRefresh = useCallback(async () => {
    setRefreshing(true)
    try {
      await Promise.all([
        onRefreshSync(),
        loadTemplates(),
        ...(showArchivedCanceled ? [loadArchivedRequirements()] : [])
      ])
    } finally {
      setRefreshing(false)
    }
  }, [onRefreshSync, loadTemplates, showArchivedCanceled, loadArchivedRequirements])

  const openCreateRequirementModal = () => {
    const defaultOwner = currentUserId || ''
    const requestedDepartment = selectedCycle?.departmentId || departmentFilter || myDepartmentId
    const departmentId = departments.find(d => d.id === requestedDepartment && d.isMember)?.id ?? null
    const cycle = effectiveSprintSelectValue === '__active__'
      ? selectActiveSprint(sprints, departmentId) : selectedCycle
    setNewReqDepartmentId(departmentId)
    setNewReqSprintId(cycle && !cycle.archivedAt && cycle.status !== 'completed' &&
      (!cycle.departmentId || cycle.departmentId === departmentId) ? cycle.id : '')
    setNewReqDueDate(null)
    setNewReqTitle('')
    setNewReqPrd('')
    setNewReqPriority('medium')
    setNewReqOwnerId(defaultOwner)
    // Default: 1 clean editable stage (position: 0, pending, current user). ZERO hardcoded templates!
    setNewReqStages([
      createEditableStage({
        status: 'pending',
        assigneeUserId: defaultOwner
      })
    ])
    setCreateReqOpen(true)
  }

  const submitCreateRequirement = useCallback(async () => {
    if (!teamId || !newReqTitle.trim() || creatingReq) return
    setCreatingReq(true)
    try {
      const stagesPayload = toRequirementStageInputs(newReqStages)
      const res = await enterpriseApi<{ requirement: Requirement }>(
        'POST',
        `/api/v1/teams/${encodeURIComponent(teamId)}/requirements`,
        {
          sprintId: newReqSprintId || null,
          dueDate: newReqDueDate,
          departmentId: newReqDepartmentId,
          title: newReqTitle.trim(),
          prdContent: newReqPrd.trim(),
          prdLinks: [],
          priority: newReqPriority,
          ownerUserId: newReqOwnerId || null,
          stages: stagesPayload.length > 0 ? stagesPayload : undefined
        }
      )
      setCreateReqOpen(false)
      if (res.requirement) {
        onUpsertRequirement(res.requirement)
        setSelectedReqId(res.requirement.id)
      }
      toast.push({
        kind: 'success',
        title: t('req.toast.created', { title: newReqTitle.trim() })
      })
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('req.toast.createFailed'),
        description: err instanceof Error ? err.message : ''
      })
    } finally {
      setCreatingReq(false)
    }
  }, [
    teamId,
    newReqTitle,
    creatingReq,
    newReqStages,
    newReqSprintId,
    newReqDueDate,
    newReqDepartmentId,
    newReqPrd,
    newReqPriority,
    newReqOwnerId,
    onUpsertRequirement,
    toast,
    t
  ])

  const handleCreateRequirement = async (e: React.FormEvent) => {
    e.preventDefault()
    await submitCreateRequirement()
  }

  const handlePatchRequirement = async (reqId: string, patch: UpdateRequirementRequest) => {
    const updated = await onPatchRequirement(reqId, patch)
    if (!updated) return false
    upsertArchivedExtra(updated)
    if (patch.archived !== undefined && showArchivedCanceled) void loadArchivedRequirements()
    return true
  }

  const handleSaveDrawerPrd = async () => {
    if (!selectedRequirement) return
    setSavingDrawer(true)
    try {
      const saved = await handlePatchRequirement(selectedRequirement.id, {
        title: drawerTitle.trim() || selectedRequirement.title,
        prdContent: drawerPrd,
        prdLinks: drawerPrdLinks
      })
      if (!saved) return
      setDrawerDirtyTitle(false)
      setDrawerDirtyPrd(false)
      toast.push({ kind: 'success', title: t('req.toast.prdSaved') })
    } finally {
      setSavingDrawer(false)
    }
  }

  const handleSaveDrawerStages = async () => {
    if (!selectedRequirement) return
    const stagesPayload = toRequirementStageInputs(drawerStages, 'edit')
    if (stagesPayload.length === 0) return
    setSavingDrawer(true)
    try {
      const res = await enterpriseApi<{ requirement?: Requirement }>(
        'PUT',
        `/api/v1/requirements/${encodeURIComponent(selectedRequirement.id)}/stages`,
        { stages: stagesPayload }
      )
      if (!res?.requirement) throw new Error(t('req.toast.updateFailed'))
      setDrawerDirtyStages(false)
      setDrawerStages(editableStagesFromRequirement(res.requirement))
      onUpsertRequirement(res.requirement)
      toast.push({ kind: 'success', title: t('req.toast.stagesSaved') })
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('req.toast.updateFailed'),
        description: err instanceof Error ? err.message : ''
      })
    } finally {
      setSavingDrawer(false)
    }
  }

  const handleDeleteRequirement = async (reqId: string) => {
    try {
      await enterpriseApi('DELETE', `/api/v1/requirements/${encodeURIComponent(reqId)}`)
      if (selectedReqId === reqId) setSelectedReqId(null)
      setArchivedExtras((prev) => prev.filter((r) => r.id !== reqId))
      onRemoveRequirement(reqId)
      toast.push({ kind: 'success', title: t('req.toast.deleted') })
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('req.toast.deleteFailed'),
        description: err instanceof Error ? err.message : ''
      })
    }
  }

  const getHandoffsForStage = (req: Requirement, stageId?: string): StageHandoff[] => {
    if (!stageId) return []
    return (req.latestHandoffs || []).filter((h) => h.fromStageId === stageId)
  }

  const isSectionCollapsed = (sectionKey: string, defaultCollapsed = false): boolean => {
    if (sectionKey in collapsedSections) return Boolean(collapsedSections[sectionKey])
    return defaultCollapsed
  }

  const toggleSection = (sectionKey: string, defaultCollapsed = false) => {
    setCollapsedSections((prev) => ({
      ...prev,
      [sectionKey]: !(sectionKey in prev ? prev[sectionKey] : defaultCollapsed)
    }))
  }

  const priorityOptions = useMemo(
    () =>
      (['urgent', 'high', 'medium', 'low'] as const).map((p) => ({
        value: p,
        label: getPriorityMeta(p).label,
        dotClassName: getPriorityDotClass(p)
      })),
    []
  )

  const memberOptions = useMemo(
    () => [
      { value: '', label: t('req.board.unassigned') },
      ...members.map((m) => ({ value: m.userId, label: m.displayName }))
    ],
    [members, t]
  )

  const viewOptions = useMemo(
    () => [
      { value: 'pipeline' as const, label: uiCopy.pipelineTab },
      { value: 'board' as const, label: uiCopy.boardTab }
    ],
    [uiCopy.pipelineTab, uiCopy.boardTab]
  )

  const drawerGroupMsgCount =
    liveDrawerGroupCtx && selectedRequirement && liveDrawerGroupCtx.requirement?.id === selectedRequirement.id
      ? liveDrawerGroupCtx.messages.length
      : 0

  const drawerTabOptions = useMemo(
    () => [
      { value: 'overview' as const, label: uiCopy.detailsTab },
      {
        value: 'group_chat' as const,
        label:
          drawerGroupMsgCount > 0
            ? `${t('req.groupChat.tabTitle')} · ${drawerGroupMsgCount}`
            : t('req.groupChat.tabTitle')
      }
    ],
    [uiCopy.detailsTab, drawerGroupMsgCount, t]
  )

  const priorityFilterOptions = useMemo(
    () => [
      { value: '' as const, label: uiCopy.allPriorities },
      ...(['urgent', 'high', 'medium', 'low'] as const).map((p) => ({
        value: p,
        label: `${REQUIREMENT_PRIORITY[p].code} · ${getPriorityMeta(p).label}`,
        dotClassName: getPriorityDotClass(p)
      }))
    ],
    [uiCopy.allPriorities]
  )

  const memberFilterOptions = useMemo(
    () => [
      { value: '', label: t('req.board.allMembers') },
      ...members.map((m) => ({ value: m.userId, label: m.displayName })),
      { value: '__unassigned__', label: t('req.board.unassigned') }
    ],
    [members, t]
  )

  const sortOptions = useMemo(
    () => [
      { value: 'attention' as const, label: uiCopy.sortAttention },
      { value: 'priority' as const, label: uiCopy.sortPriority },
      { value: 'updated' as const, label: uiCopy.sortUpdated },
      { value: 'code' as const, label: uiCopy.sortCode }
    ],
    [uiCopy.sortAttention, uiCopy.sortPriority, uiCopy.sortUpdated, uiCopy.sortCode]
  )

  const kanbanColumns = useMemo(() => {
    const cols: Array<{
      key: DerivedRequirementStatus
      title: string
      dotClass: string
      items: Requirement[]
    }> = [
      {
        key: 'blocked',
        title: uiCopy.blockedColumn,
        dotClass: 'bg-rose-500',
        items: statusGroups.blocked
      },
      {
        key: 'in_progress',
        title: t('req.boardStatus.in_progress'),
        dotClass: 'bg-emerald-500',
        items: statusGroups.in_progress
      },
      {
        key: 'todo',
        title: uiCopy.readyColumn,
        dotClass: 'bg-[var(--ink-muted)]/60',
        items: statusGroups.todo
      }
    ]
    if (showArchivedCanceled || statusGroups.done.length > 0) {
      cols.push({
        key: 'done',
        title: t('req.boardStatus.done'),
        dotClass: 'bg-emerald-600 dark:bg-emerald-400',
        items: statusGroups.done
      })
    }
    if (showArchivedCanceled && statusGroups.canceled.length > 0) {
      cols.push({
        key: 'canceled',
        title: t('req.boardStatus.canceled'),
        dotClass: 'bg-[var(--ink-muted)]/40',
        items: statusGroups.canceled
      })
    }
    return cols
  }, [statusGroups, showArchivedCanceled, t, uiCopy.blockedColumn, uiCopy.readyColumn])

  const selectedOrderedStages = useMemo(
    () => (selectedRequirement ? orderStages(selectedRequirement.stages) : []),
    [selectedRequirement]
  )

  const selectedStageDoneCount = useMemo(
    () =>
      selectedOrderedStages.filter((s) => s.status === 'done' || s.status === 'skipped').length,
    [selectedOrderedStages]
  )

  // Signed-out empty state — Unified full-width hull header + floating inset sheet
  if (!isSignedIn) {
    return (
      <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--bg-rail)]">
        <header
          className={`tboat-hull-header titlebar-drag flex h-[var(--chrome-header-h)] shrink-0 items-center border-b-0 bg-[var(--bg-rail)] pr-3 ${
            isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-4'
          }`}
        >
          <span className="font-display text-title-sm font-semibold tracking-[-0.02em] text-[var(--ink-primary)]">
            {t('req.board.title')}
          </span>
        </header>
        <div className="tboat-sheet relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <InkStage>
            <div className="ink-access-copy flex max-w-[460px] flex-col items-center text-center">
              <div className="mb-5 flex size-14 items-center justify-center rounded-2xl border border-[var(--border-control)] bg-[var(--bg-elevated)] text-[var(--accent-ink)] shadow-md">
                <Kanban strokeWidth={1.6} className="size-6" />
              </div>
              <h1 className="font-display text-display font-semibold tracking-[-0.03em] text-[var(--ink-primary)]">
                {t('req.board.signedOutTitle')}
              </h1>
              <p className="mt-2.5 max-w-[44ch] text-body leading-relaxed text-[var(--ink-secondary)]">
                {t('req.board.signedOutDesc')}
              </p>
              <button
                type="button"
                onClick={onOpenEnterpriseModal}
                className="studio-primary studio-press mt-6 inline-flex h-10 items-center rounded-xl px-5 text-body-sm font-medium"
              >
                {t('req.board.signedOutCta')}
              </button>
            </div>
          </InkStage>
        </div>
      </div>
    )
  }

  if (!boardAccess.enabled) {
    return (
      <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--bg-rail)]">
        <header
          className={`tboat-hull-header titlebar-drag flex h-[var(--chrome-header-h)] shrink-0 items-center border-b-0 bg-[var(--bg-rail)] pr-3 ${
            isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-4'
          }`}
        >
          <span className="font-display text-title-sm font-semibold tracking-[-0.02em] text-[var(--ink-primary)]">
            {t('req.board.title')}
          </span>
        </header>
        <div className="tboat-sheet relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <FeatureUnavailableCard
            access={boardAccess}
            authState={authState}
            onRetryConnection={onRetryConnection}
            onBackToLocalChat={onBackToLocalChat}
          />
        </div>
      </div>
    )
  }

  const departmentOptions = [
    { value: '', label: t('memories.filter.allDepartments') },
    ...departments.map(d => ({ value: d.id, label: d.name })),
    { value: '__none__', label: t('req.sprint.noDepartment') }
  ]
  const sprintScope = (s: Sprint) => s.departmentId ? departmentNames.get(s.departmentId) : t('req.sprint.shared')
  const backlogCount = departmentRequirements.filter(r => !r.sprintId).length
  const showBacklogLink = backlogCount > 0 && effectiveSprintSelectValue !== '__backlog__' && effectiveSprintSelectValue !== '__all__'
  const sprintOptions = [
    { value: '__all__', label: t('req.board.allSprints') },
    ...(activeCycles.length > 1 ? [{ value: '__active__', label: t('req.sprint.active') }] : []),
    { value: '__backlog__', label: t('req.board.noSprint') + ' · ' + backlogCount },
    ...departmentSprints.map((s, index) => ({
      value: s.id, label: s.name,
      icon: s.archivedAt ? <Archive className="size-3.5 text-[var(--ink-muted)]" /> : undefined,
      dividerBefore: index === 0 || (s.archivedAt
        ? !departmentSprints[index - 1].archivedAt : departmentSprints[index - 1].status !== s.status),
      description: [s.archivedAt && t('req.sprint.archived'), sprintScope(s), sprintStatusText(s.status, t),
        formatSprintDateRange(s.startDate, s.endDate, locale)].filter(Boolean).join(' · ')
    }))
  ]
  const renderSchedule = (req: Requirement) => {
    const label = [
      !departmentFilter && departments.length && (departmentNames.get(req.departmentId ?? '') || t('req.sprint.noDepartment')),
      !selectedCycle && effectiveSprintSelectValue !== '__backlog__' &&
        (sprintById.get(req.sprintId ?? '')?.name || t('req.board.noSprint'))
    ].filter(Boolean).join(' · ')
    return label && <span title={label} className="truncate text-micro text-[var(--ink-muted)]">{label}</span>
  }

  const renderMoveSprint = (req: Requirement) => canMoveRequirement && (
    <span className="inline-flex" onClick={e => e.stopPropagation()}
      onDoubleClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
      <PropertyPillSelect
        iconOnly
        align="right"
        menuMinWidth={235}
        title={t('req.sprint.move')}
        ariaLabel={t('req.sprint.move') + ' · ' + req.code}
        leadingIcon={<CalendarSync strokeWidth={1.6} className="size-3.5" />}
        value={req.sprintId ?? ''}
        options={requirementSprintOptions(sprints, departments, req.departmentId ?? null, req.sprintId ?? null, t)}
        onChange={id => void handlePatchRequirement(req.id, { sprintId: id || null })}
      />
    </span>
  )

  const openCount = blockedCount + inProgressCount + todoCount
  const headerStatsParts =
    openCount > 0
      ? [
          inProgressCount > 0 ? t('req.board.statsInProgress', { count: inProgressCount }) : null,
          todoCount > 0 ? t('req.board.statsTodo', { count: todoCount }) : null,
          blockedCount > 0 ? t('req.board.statsBlocked', { count: blockedCount }) : null
        ].filter(Boolean)
      : [doneCount > 0 ? t('req.board.statsDone', { count: doneCount }) : null].filter(Boolean)

  const openRequirementGroupChat = (req: Requirement) => {
    setSelectedReqId(req.id)
    setDrawerTab('group_chat')
  }

  const renderNextAction = (req: Requirement, sig?: RequirementTriageSignals) => {
    if (!sig?.nextLabel) return null
    const stage = req.stages.find((s) => s.id === sig.nextStageId)
    const label = stage ? `${sig.nextLabel} · ${stage.name}` : sig.nextLabel
    const tone = sig.needsAction ? REQ_TONE_STYLES.warning : sig.isWorking
      ? REQ_TONE_STYLES.accent : REQ_TONE_STYLES.neutral
    return (
      <span
        title={label}
        className={`min-w-0 truncate text-micro font-medium ${tone.text}`}
      >
        {label}
      </span>
    )
  }

  const renderStageOwner = (
    req: Requirement,
    stage: RequirementStage,
    handoffCount: number,
    highlightMemberUserId?: string | null
  ) => {
    const stageAssigneeIds = getStageAssigneeIds(stage)
    const isHighlightedMember =
      highlightMemberUserId !== undefined &&
      (highlightMemberUserId === null
        ? stageAssigneeIds.length === 0
        : stageAssigneeIds.includes(highlightMemberUserId))

    const assigneeNames =
      stage.assignees && stage.assignees.length > 0
        ? stage.assignees.map((a) => a.displayName)
        : stage.assigneeDisplayName
          ? [stage.assigneeDisplayName]
          : []
    const assigneeShort =
      assigneeNames.length === 0
        ? ''
        : assigneeNames.length === 1
          ? assigneeNames[0]!
          : `${assigneeNames[0]!} +${assigneeNames.length - 1}`
    const isOpenUnassigned =
      assigneeNames.length === 0 &&
      (stage.status === 'active' || stage.status === 'pending' || stage.status === 'blocked')

    const stageTone = isHighlightedMember && stage.status === 'pending'
      ? REQ_TONE_STYLES.warning
      : REQ_TONE_STYLES[getStageStatusTone(stage.status)]
    const dependencies = req.stages.filter((s) => stage.dependsOnStageIds?.includes(s.id))
    const waitingFor = getUnfinishedDependencies(req.stages, stage.id)
    const tooltipParts = [
      stage.name,
      waitingFor.length
        ? t('req.workbench.waitingFor', { name: waitingFor.map((s) => s.name).join(', ') })
        : dependencies.length ? t('req.inspector.upstreamAllReady') : null,
      assigneeNames.length > 0 ? assigneeNames.join(', ') : t('req.board.unassigned'),
      stage.status === 'blocked' && stage.blockedReason ? stage.blockedReason : null
    ].filter(Boolean)

    return (
      <button
        key={stage.id}
        type="button"
        title={tooltipParts.join(' · ')}
        onClick={(e) => {
          e.stopPropagation()
          void onOpenInWorkbench(req, stage.id)
        }}
        className={`studio-action studio-action-sm max-w-[min(190px,100%)] px-1 ${stageTone.text} ${isHighlightedMember ? 'bg-[var(--bg-active)]' : ''}`}
      >
        <StageGlyph status={stage.status} size="sm" />
        {dependencies.length > 0 && (
          <GitMerge strokeWidth={1.5} className="size-3 shrink-0" />
        )}
        <span className="truncate font-medium">{stage.name}</span>
        {assigneeShort ? (
          <>
            <span className="opacity-55">·</span>
            <span className="truncate font-normal text-[var(--ink-muted)]">{assigneeShort}</span>
          </>
        ) : isOpenUnassigned ? (
          <>
            <span className="opacity-55">·</span>
            <span className="truncate font-normal text-amber-700 dark:text-amber-300">
              {t('req.board.unassigned')}
            </span>
          </>
        ) : null}
        {handoffCount > 0 && (
          <Paperclip
            strokeWidth={1.7}
            aria-label={t('req.pipeline.handoffBadge', { count: handoffCount })}
            className="size-2.5 shrink-0 opacity-75"
          />
        )}
      </button>
    )
  }

  const pipelineGrid = selectedRequirement
    ? 'grid grid-cols-[minmax(150px,1.05fr)_minmax(210px,1.55fr)_92px] 2xl:grid-cols-[minmax(200px,1.05fr)_minmax(280px,1.55fr)_100px_92px] items-center gap-3'
    : 'grid grid-cols-[minmax(160px,1.25fr)_minmax(0,2fr)_minmax(0,0.85fr)_clamp(76px,10cqw,104px)_92px] items-center gap-3'

  const renderPipelineRow = (req: Requirement, highlightMemberUserId?: string | null) => {
    const isSelected = req.id === selectedReqId
    const orderedStages = orderStages(req.stages)
    const flowText = formatRequirementFlowText(req.stages, t, {
      canceled: Boolean(req.canceledAt),
      handoffs: req.latestHandoffs
    })
    const sig = triageSignalsByReqId.get(req.id)
    const totalHandoffs = req.latestHandoffs?.length ?? 0
    const handoffCountByStage = new Map<string, number>()
    for (const h of req.latestHandoffs || []) {
      handoffCountByStage.set(h.fromStageId, (handoffCountByStage.get(h.fromStageId) ?? 0) + 1)
    }
    const inspectorOpen = Boolean(selectedRequirement)
    const ownerName = req.ownerDisplayName || t('req.board.unassigned')
    return (
      <div
        key={`${req.id}-${highlightMemberUserId ?? 'pipeline'}`}
        role="button"
        tabIndex={0}
        onClick={() => setSelectedReqId(req.id)}
        onDoubleClick={() => void onOpenInWorkbench(req, sig?.nextStageId)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setSelectedReqId(req.id)
          }
        }}
        className={`group relative cursor-pointer px-5 py-3 text-left transition-colors ${pipelineGrid} ${
          isSelected
            ? 'bg-[var(--bg-active)]/55 before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-[var(--accent)]'
            : 'bg-[var(--bg-canvas)] hover:bg-[var(--bg-hover)]'
        }`}
      >
        {/* Col 1: Requirement (Priority + Code + Title + inline triage alert + compact meta when inspector open) */}
        <div className="flex min-w-0 items-start gap-2.5">
          <RequirementPriorityLabel priority={req.priority} className="mt-0.5" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="shrink-0 font-mono text-micro text-[var(--ink-muted)] tabular-nums">
                {req.code}
              </span>
              {renderSchedule(req)}
              {renderNextAction(req, sig)}
            </div>
            <div className="mt-0.5 truncate text-body-sm font-medium text-[var(--ink-primary)]">
              {req.title}
            </div>
            {inspectorOpen && (
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-micro text-[var(--ink-muted)]">
                {sig?.blockedReason && (
                  <span className={`truncate ${REQ_TONE_STYLES.danger.text}`}>
                    {sig.blockedReason}
                  </span>
                )}
                <span className="truncate 2xl:hidden">
                  {ownerName}
                  {totalHandoffs > 0
                    ? ` · ${t('req.pipeline.handoffBadge', { count: totalHandoffs })}`
                    : ''}
                </span>
              </div>
            )}
          </div>
        </div>

        {/* Col 2: Stage Pipeline & Owners (connected stages) */}
        <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5">
          {orderedStages.map((stage, sIdx) => (
            <span key={stage.id} className="inline-flex min-w-0 max-w-full items-center gap-1">
              {sIdx > 0 && stage.dependsOnStageIds?.includes(orderedStages[sIdx - 1].id) && (
                <ArrowRight
                  strokeWidth={1.5}
                  className="size-3 shrink-0 text-[var(--ink-muted)]/45"
                />
              )}
              {renderStageOwner(
                req,
                stage,
                handoffCountByStage.get(stage.id) ?? 0,
                highlightMemberUserId
              )}
            </span>
          ))}
        </div>

        {/* Col 3: Flow & Handoffs (hidden when 420px Inspector open to prevent overflow) */}
        {!inspectorOpen && (
          <div className="min-w-0">
            <div
              className={`truncate text-caption ${
                sig?.isBlocked ? REQ_TONE_STYLES.danger.text : 'text-[var(--ink-secondary)]'
              }`}
              title={sig?.blockedReason || flowText}
            >
              {sig?.blockedReason || flowText || getDerivedStatusLabel(sig?.derivedStatus ?? 'todo')}
            </div>
            {totalHandoffs > 0 && (
              <div className="mt-0.5 inline-flex items-center gap-1 font-mono text-micro text-[var(--ink-muted)] tabular-nums">
                <Paperclip strokeWidth={1.5} className="size-2.5 shrink-0" />
                <span>{t('req.pipeline.handoffBadge', { count: totalHandoffs })}</span>
              </div>
            )}
          </div>
        )}

        {/* Col 4: Owner (full width, or restored at 2xl when Inspector open) */}
        <div
          className={`min-w-0 items-center gap-1.5 ${
            inspectorOpen ? 'hidden 2xl:flex' : 'flex'
          }`}
        >
          <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--bg-subtle)] text-micro font-medium text-[var(--ink-secondary)] select-none">
            {req.ownerDisplayName ? (
              getInitialChar(req.ownerDisplayName)
            ) : (
              <User strokeWidth={1.5} className="size-3 text-[var(--ink-muted)]" />
            )}
          </span>
          <span className="truncate text-caption text-[var(--ink-secondary)]">{ownerName}</span>
        </div>

        {/* Col 5: Quick actions */}
        <div className="flex shrink-0 items-center justify-end gap-1">
          {renderMoveSprint(req)}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              openRequirementGroupChat(req)
            }}
            title={uiCopy.openGroupChatTooltip}
            aria-label={uiCopy.openGroupChatTooltip}
            className="flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent-ink)]"
          >
            <MessageSquare strokeWidth={1.6} className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              void onOpenInWorkbench(req, sig?.nextStageId)
            }}
            title={t('req.drawer.enterWorkbench')}
            aria-label={t('req.drawer.enterWorkbench')}
            className="flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--accent-ink)]"
          >
            <ArrowRight strokeWidth={1.7} className="size-3.5" />
          </button>
        </div>
      </div>
    )
  }

  const renderStandupCard = (req: Requirement) => {
    const isSelected = req.id === selectedReqId
    const orderedStages = orderStages(req.stages)
    const visibleStages = orderedStages.slice(0, 4)
    const extraStagesCount = Math.max(0, orderedStages.length - visibleStages.length)
    const sig = triageSignalsByReqId.get(req.id)
    const flowText = formatRequirementFlowText(req.stages, t, {
      canceled: Boolean(req.canceledAt),
      handoffs: req.latestHandoffs
    })
    const handoffCountByStage = new Map<string, number>()
    for (const h of req.latestHandoffs || []) {
      handoffCountByStage.set(h.fromStageId, (handoffCountByStage.get(h.fromStageId) ?? 0) + 1)
    }
    const ownerName = req.ownerDisplayName || t('req.board.unassigned')

    return (
      <div
        key={req.id}
        role="button"
        tabIndex={0}
        onClick={() => setSelectedReqId(req.id)}
        onDoubleClick={() => void onOpenInWorkbench(req, sig?.nextStageId)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setSelectedReqId(req.id)
          }
        }}
        className={`group relative cursor-pointer px-2 py-4 text-left transition-colors ${
          isSelected
            ? 'bg-[var(--bg-active)]/55 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-[var(--accent)]'
            : 'hover:bg-[var(--bg-hover)]'
        }`}
      >
        {/* Top Row: Priority + Code + Owner + Group Chat icon */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <RequirementPriorityLabel priority={req.priority} />
            <span className="truncate font-mono text-micro font-medium text-[var(--ink-muted)] tabular-nums">
              {req.code}
            </span>
            {renderSchedule(req)}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <span
              title={`${uiCopy.ownerPrefix}: ${ownerName}`}
              className="inline-flex max-w-[96px] items-center gap-1 text-micro text-[var(--ink-muted)]"
            >
              <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-[var(--bg-subtle)] text-micro font-medium text-[var(--ink-secondary)]">
                {req.ownerDisplayName ? getInitialChar(req.ownerDisplayName) : '?'}
              </span>
              <span className="truncate">{ownerName}</span>
            </span>
            {renderMoveSprint(req)}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                openRequirementGroupChat(req)
              }}
              title={uiCopy.openGroupChatTooltip}
              aria-label={uiCopy.openGroupChatTooltip}
              className="flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent-ink)]"
            >
              <MessageSquare strokeWidth={1.6} className="size-3.5" />
            </button>
          </div>
        </div>

        {/* Title + Triage Alert Pills */}
        <div className="mt-1.5 line-clamp-2 text-body-sm font-medium leading-snug text-[var(--ink-primary)]">
          {req.title}
        </div>
        {sig?.nextLabel && (
          <div className="mt-1.5 flex min-w-0">{renderNextAction(req, sig)}</div>
        )}

        {/* Stage-by-Stage Responsibility Rows */}
        {visibleStages.length > 0 && (
          <div className="mt-2 space-y-0.5">
            {visibleStages.map((stage) => {
              const assigneeNames =
                stage.assignees && stage.assignees.length > 0
                  ? stage.assignees.map((a) => a.displayName)
                  : stage.assigneeDisplayName
                    ? [stage.assigneeDisplayName]
                    : []
              const assigneeLabel =
                assigneeNames.length === 0
                  ? t('req.board.unassigned')
                  : assigneeNames.length === 1
                    ? assigneeNames[0]!
                    : `${assigneeNames[0]!} +${assigneeNames.length - 1}`
              const isOpenUnassigned =
                assigneeNames.length === 0 &&
                (stage.status === 'active' || stage.status === 'pending' || stage.status === 'blocked')
              const stageHandoffs = handoffCountByStage.get(stage.id) ?? 0
              return (
                <button
                  key={stage.id}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    void onOpenInWorkbench(req, stage.id)
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-left text-micro transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <StageGlyph status={stage.status} size="sm" />
                    <span
                      className={`truncate ${
                        stage.status === 'blocked'
                          ? REQ_TONE_STYLES.danger.text
                          : stage.status === 'active'
                            ? 'font-medium text-[var(--ink-primary)]'
                            : stage.status === 'done'
                              ? 'text-[var(--ink-muted)]'
                              : 'text-[var(--ink-secondary)]'
                      }`}
                    >
                      {stage.name}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <span
                      className={`max-w-[90px] truncate ${
                        isOpenUnassigned
                          ? 'text-amber-700 dark:text-amber-300'
                          : 'text-[var(--ink-muted)]'
                      }`}
                    >
                      {assigneeLabel}
                    </span>
                    {stageHandoffs > 0 && (
                      <Paperclip strokeWidth={1.6} className="size-2.5 shrink-0 text-[var(--ink-muted)]" />
                    )}
                  </span>
                </button>
              )
            })}
            {extraStagesCount > 0 && (
              <div className="px-1.5 font-mono text-micro text-[var(--ink-muted)] tabular-nums">
                +{extraStagesCount}
              </div>
            )}
          </div>
        )}

        {/* Blocked Reason Callout */}
        {sig?.blockedReason && (
          <div
            className={`mt-2 truncate border-l-2 border-rose-500 pl-2 text-micro ${REQ_TONE_STYLES.danger.text}`}
            title={sig.blockedReason}
          >
            {sig.blockedReason}
          </div>
        )}

        {/* Footer: Flow summary + Workbench → */}
        <div className="mt-2 flex items-center justify-between gap-2 text-micro">
          <span className="min-w-0 truncate text-[var(--ink-muted)]">
            {flowText || getDerivedStatusLabel(sig?.derivedStatus ?? 'todo')}
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              void onOpenInWorkbench(req, sig?.nextStageId)
            }}
            className="inline-flex shrink-0 items-center gap-1 font-medium text-[var(--accent-ink)] hover:underline"
          >
            <span>{t('req.drawer.enterWorkbench')}</span>
            <ArrowRight strokeWidth={1.7} className="size-3" />
          </button>
        </div>
      </div>
    )
  }

  const selectedDerivedStatus = selectedRequirement
    ? getRequirementDerivedStatus(selectedRequirement)
    : 'todo'
  const selectedFlowText = selectedRequirement
    ? formatRequirementFlowText(selectedRequirement.stages, t, {
        canceled: Boolean(selectedRequirement.canceledAt),
        handoffs: selectedRequirement.latestHandoffs
      })
    : ''

  const hasActiveFilters = Boolean(
    selectedMemberId || searchQuery.trim() || scopeFilter !== 'all' || priorityFilter
  )

  const clearAllFilters = () => {
    setScopeFilter('all')
    setPriorityFilter('')
    setSelectedMemberId('')
    setSearchQuery('')
  }

  const cycleDetails = selectedCycle && [
    selectedCycle.archivedAt && t('req.sprint.archived'), sprintScope(selectedCycle), sprintStatusText(selectedCycle.status, t),
    formatSprintDateRange(selectedCycle.startDate, selectedCycle.endDate, locale),
    selectedCycle.goal
  ].filter(Boolean).join(' · ')

  return (
    <div className="@container/board flex h-full w-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <header
        className={`tboat-hull-header titlebar-drag flex shrink-0 flex-wrap items-center justify-between gap-3 py-4 pr-5 ${
          isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-6'
        }`}
      >
        <div className="min-w-[min(100%,310px)] flex-1">
          <div className="flex min-w-0 items-center gap-1">
            <h1 className="font-display mr-1 shrink-0 text-title font-semibold text-[var(--ink-primary)] @max-[1040px]/board:hidden">
              {t('req.board.title')}
            </h1>
            {departments.length > 0 && (
              <PropertyPillSelect
                value={departmentFilter}
                options={departmentOptions}
                align="left"
                leadingIcon={<Building2 className="size-3.5" />}
                ariaLabel={t('memories.scope.department')}
                onChange={id => {
                  setSelectedDepartment(id)
                  if (selectedCycle?.departmentId && selectedCycle.departmentId !== id) setSelectedSprintId(undefined)
                }}
                className="titlebar-no-drag max-w-[150px]"
              />
            )}
            <PropertyPillSelect
              value={effectiveSprintSelectValue}
              options={sprintOptions}
              align="left"
              leadingIcon={<Calendar className="size-3.5" />}
              ariaLabel={t('req.create.sprintLabel')}
              menuMinWidth={255}
              onChange={setSelectedSprintId}
              className="titlebar-no-drag max-w-[215px]"
            />
            {canManageSprints && (
              <div className="titlebar-no-drag flex shrink-0 items-center">
                {selectedCycle && <button type="button" className="studio-action studio-action-sm"
                  title={t('req.sprint.edit')} aria-label={t('req.sprint.edit')} onClick={() => setEditingSprint(selectedCycle)}>
                  <Pencil className="size-3.5" />
                </button>}
                <button type="button" className="studio-action studio-action-sm"
                  title={t('req.sprint.new')} aria-label={t('req.sprint.new')} onClick={() => setEditingSprint('new')}>
                  <Plus className="size-3.5" />
                </button>
              </div>
            )}
          </div>
          {selectedCycle && (
            <p className={`mt-1 truncate text-caption ${selectedCycle.archivedAt ? 'text-[var(--ink-muted)]' : getSprintStatusTextClass(selectedCycle.status)}`} title={cycleDetails}>
              {cycleDetails}
            </p>
          )}
          {(sprintHealth.total > 0 || showBacklogLink) && (
            <div className="mt-1.5 flex min-w-0 items-center gap-3 text-caption text-[var(--ink-muted)] tabular-nums">
              {sprintHealth.total > 0 && <>
                <div className="hidden h-1 w-20 shrink-0 overflow-hidden rounded-full bg-[var(--bg-subtle)] @min-[820px]/board:flex">
                  <span style={{ width: `${sprintHealth.pct}%` }} className="bg-emerald-500" />
                  <span style={{ width: `${100 * sprintHealth.inProgress / sprintHealth.total}%` }} className="bg-[var(--ink-muted)]/45" />
                  <span style={{ width: `${100 * sprintHealth.blocked / sprintHealth.total}%` }} className="bg-rose-500" />
                </div>
                <span className="shrink-0">{uiCopy.deliveredSummary(sprintHealth.done, sprintHealth.total, sprintHealth.pct)}</span>
                <span className="truncate @max-[700px]/board:hidden">{headerStatsParts.join(' · ')}</span>
              </>}
              {showBacklogLink && (
                <button type="button" onClick={() => setSelectedSprintId('__backlog__')}
                  className="titlebar-no-drag shrink-0 text-[var(--accent-ink)] hover:underline">
                  {t('req.board.noSprint')} · {backlogCount}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Center/Right: Connected Pipeline | Board Switcher + Search + Overflow + Single Primary CTA */}
        <div className="titlebar-no-drag flex flex-wrap items-center gap-2 @max-[700px]/board:gap-1.5">
          <StudioSegmented
            value={viewMode}
            options={viewOptions}
            onChange={setViewMode}
          />

          <div className="relative flex h-7 w-24 items-center gap-1.5 rounded-lg border border-[var(--border-control)] bg-[var(--bg-elevated)] px-2.5 transition-colors focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--accent-soft)] @min-[700px]/board:w-32 @min-[760px]/board:w-44 @min-[900px]/board:w-52">
            <Search strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={uiCopy.searchPlaceholder}
              aria-label={uiCopy.searchPlaceholder}
              className="min-w-0 flex-1 bg-transparent text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label={t('common.close')}
                className="flex size-4 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                <X strokeWidth={1.6} className="size-3" />
              </button>
            )}
          </div>

          {/* Quiet Consolidated Secondary Actions Popover (Closed toggle, Sync) */}
          <div className="relative shrink-0">
            <button
              ref={moreMenuTriggerRef}
              type="button"
              onClick={() => setMoreMenuOpen((v) => !v)}
              aria-expanded={moreMenuOpen}
              aria-label={uiCopy.moreActions}
              title={uiCopy.moreActions}
              className="studio-action studio-action-icon relative"
            >
              {refreshing ? (
                <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin text-[var(--accent-ink)]" />
              ) : (
                <MoreHorizontal strokeWidth={1.6} className="size-4" />
              )}
              {showArchivedCanceled && (
                <span className="absolute top-1 right-1 size-1.5 rounded-full bg-[var(--accent)]" />
              )}
            </button>

            <PortalPopover
              open={moreMenuOpen}
              onClose={() => setMoreMenuOpen(false)}
              anchorRef={moreMenuTriggerRef}
              side="bottom"
              align="right"
              sideOffset={6}
              className="w-52 rounded-xl p-1"
            >
              <button
                type="button"
                onClick={() => {
                  setShowArchivedCanceled((v) => !v)
                }}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)]"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Archive strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
                  <span className="truncate">{t('req.board.closedFilterBtn')}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {closedCount > 0 && (
                    <span className="font-mono text-micro text-[var(--ink-muted)] tabular-nums">
                      {closedCount}
                    </span>
                  )}
                  {showArchivedCanceled && (
                    <Check strokeWidth={2} className="size-3.5 text-[var(--accent-ink)]" />
                  )}
                </span>
              </button>

              <div className="my-1 h-px bg-[var(--border-hairline)]" />

              <button
                type="button"
                disabled={refreshing}
                onClick={() => {
                  setMoreMenuOpen(false)
                  void handleRefresh()
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
              >
                <RefreshCw
                  strokeWidth={1.5}
                  className={`size-3.5 shrink-0 text-[var(--ink-muted)] ${refreshing ? 'animate-spin' : ''}`}
                />
                <span>{t('req.board.refresh')}</span>
              </button>
            </PortalPopover>
          </div>

          <button
            type="button"
            onClick={openCreateRequirementModal}
            className="studio-action studio-action-accent shrink-0"
          >
            <Plus strokeWidth={1.8} className="size-3.5" />
            <span>{t('req.board.newRequirement')}</span>
          </button>
        </div>
      </header>

      <div className="tboat-sheet relative flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
          {/* Team Triage & Filter Bar */}
          <div className="board-filters flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-recessed)]/55 px-5 py-2">
            {/* Left: Scope Triage Pills */}
            <div className="collection-tabs flex flex-wrap items-center gap-1.5">
              {(
                [
                  { key: 'all' as const, label: uiCopy.scopeAll, count: scopeCounts.all, dotClass: '' },
                  { key: 'mine' as const, label: uiCopy.scopeMine, count: scopeCounts.mine, dotClass: '' },
                  {
                    key: 'needs_action' as const,
                    label: uiCopy.scopeNeedsAction,
                    count: scopeCounts.needsAction,
                    dotClass: 'bg-amber-500'
                  },
                  { key: 'my_active' as const, label: uiCopy.scopeActive, count: scopeCounts.myActive, dotClass: '' },
                  { key: 'waiting' as const, label: uiCopy.scopeWaiting, count: scopeCounts.waiting, dotClass: '' },
                  {
                    key: 'blocked' as const,
                    label: uiCopy.scopeBlocked,
                    count: scopeCounts.blocked,
                    dotClass: 'bg-rose-500'
                  }
                ] as const
              ).map((pill) => {
                const active = scopeFilter === pill.key
                return (
                  <button
                    key={pill.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setScopeFilter(pill.key)}
                    className={`inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-caption transition-colors ${
                      active
                        ? 'border-[var(--border-strong)] bg-[var(--bg-elevated)] font-medium text-[var(--ink-primary)] shadow-xs'
                        : 'border-[var(--border-hairline)] bg-[var(--bg-elevated)]/65 text-[var(--ink-secondary)] hover:border-[var(--border-control)] hover:bg-[var(--bg-elevated)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    {pill.dotClass && pill.count > 0 && <span className={`size-1.5 shrink-0 rounded-full ${pill.dotClass}`} />}
                    <span>{pill.label}</span>
                    {pill.count > 0 && (
                      <span className="font-mono text-micro text-[var(--ink-muted)] tabular-nums">{pill.count}</span>
                    )}
                  </button>
                )
              })}
            </div>

            {/* Right: Priority, Member, Sort Controls */}
            <div className="flex flex-wrap items-center gap-1.5">
              <PropertyPillSelect
                value={priorityFilter}
                size="sm"
                align="right"
                menuMinWidth={150}
                options={priorityFilterOptions}
                onChange={(val) => setPriorityFilter(val as '' | RequirementPriority)}
                className="rounded-lg text-caption"
              />
              <PropertyPillSelect
                value={selectedMemberId}
                size="sm"
                align="right"
                menuMinWidth={168}
                leadingIcon={<User strokeWidth={1.5} className="size-3" />}
                options={memberFilterOptions}
                onChange={setSelectedMemberId}
                className="max-w-[144px] rounded-lg text-caption"
              />
              <PropertyPillSelect
                value={sortMode}
                size="sm"
                align="right"
                menuMinWidth={156}
                leadingIcon={<SlidersHorizontal strokeWidth={1.5} className="size-3" />}
                options={sortOptions}
                onChange={(val) => setSortMode(val as SortMode)}
                className="rounded-lg text-caption"
              />
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={clearAllFilters}
                  className="inline-flex h-6 items-center rounded-md px-2 text-micro font-medium text-[var(--accent-ink)] transition-colors hover:bg-[var(--accent-soft)]"
                >
                  {t('req.board.clearFilters')}
                </button>
              )}
            </div>
          </div>

          {/* Main Workspace Canvas (Pipeline | Board) */}
          <div
            className={`min-h-0 flex-1 bg-[var(--bg-canvas)] ${
              viewMode === 'board' ? 'overflow-auto' : 'overflow-y-auto'
            }`}
          >
            {filteredRequirements.length === 0 ? (
              /* Restrained Borderless Empty State (ZERO dashed boxes!) */
              <div className="empty-board flex h-full min-h-[280px] flex-col items-center justify-center px-6 text-center">
                <p className="text-body-sm font-medium text-[var(--ink-primary)]">
                  {hasActiveFilters
                    ? t('req.board.filteredEmptyTitle')
                    : t('req.board.emptyTitle')}
                </p>
                <p className="mt-1 max-w-sm text-caption text-[var(--ink-muted)]">
                  {t('req.board.emptyDesc')}
                </p>
                <div className="mt-4 flex items-center gap-2">
                  {hasActiveFilters && (
                    <button
                      type="button"
                      onClick={clearAllFilters}
                      className="studio-action"
                    >
                      {t('req.board.clearFilters')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={openCreateRequirementModal}
                    className="studio-action studio-action-accent"
                  >
                    <Plus strokeWidth={1.75} className="size-3.5" />
                    <span>{t('req.board.newRequirement')}</span>
                  </button>
                </div>
                <InkPainting />
              </div>
            ) : viewMode === 'pipeline' ? (
              /* View 1 (DEFAULT): Team Delivery Pipeline Matrix (Matches Mockup 03) */
              <div>
                {/* Sticky Column Header */}
                <div
                  className={`sticky top-0 z-10 border-b border-[var(--border-hairline)] bg-[var(--bg-card)]/90 px-5 py-1.5 text-micro font-medium text-[var(--ink-muted)] backdrop-blur-sm ${pipelineGrid}`}
                >
                  <span>{uiCopy.colRequirement}</span>
                  <span>{uiCopy.colPipeline}</span>
                  {!selectedRequirement && <span>{uiCopy.colFlow}</span>}
                  <span className={selectedRequirement ? 'hidden 2xl:inline' : ''}>
                    {uiCopy.colOwner}
                  </span>
                  <span className="text-right">{uiCopy.colCollab}</span>
                </div>

                {DERIVED_STATUS_ORDER.map((status) => {
                  const items = statusGroups[status]
                  if (items.length === 0) return null
                  const sectionKey = `pipeline:${status}`
                  const defaultCollapsed =
                    (status === 'done' || status === 'canceled') && hasOpenRequirements
                  const collapsed = isSectionCollapsed(sectionKey, defaultCollapsed)

                  return (
                    <section key={status} className="border-b border-[var(--border-hairline)]">
                      <div className="flex h-8 items-center justify-between gap-2 bg-[var(--bg-recessed)]/55 px-5">
                        <button
                          type="button"
                          onClick={() => toggleSection(sectionKey, defaultCollapsed)}
                          className="flex min-w-0 items-center gap-2 text-left"
                        >
                          <ChevronRight
                            strokeWidth={1.5}
                            className={`size-3.5 shrink-0 text-[var(--ink-muted)] transition-transform duration-150 ${
                              collapsed ? '' : 'rotate-90'
                            }`}
                          />
                          {renderStatusGlyph(status)}
                          <span className="truncate text-caption font-semibold text-[var(--ink-primary)]">
                            {status === 'todo' ? uiCopy.readyColumn : getDerivedStatusLabel(status)}
                          </span>
                          <span className="font-mono text-micro text-[var(--ink-muted)] tabular-nums">
                            · {items.length}
                          </span>
                        </button>

                        <button
                          type="button"
                          onClick={openCreateRequirementModal}
                          title={t('req.board.newRequirement')}
                          aria-label={t('req.board.newRequirement')}
                          className="flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                        >
                          <Plus strokeWidth={1.5} className="size-3.5" />
                        </button>
                      </div>

                      {!collapsed && (
                        <div className="divide-y divide-[var(--border-hairline)] border-t border-[var(--border-hairline)]">
                          {items.map((req) => renderPipelineRow(req))}
                        </div>
                      )}
                    </section>
                  )
                })}
              </div>
            ) : (
              /* View 2: Team Standup Board (Stage-by-stage responsibility cards) */
              <div className="flex min-h-full divide-x divide-[var(--border-hairline)] py-4">
                {kanbanColumns.map((col) => (
                  <section
                    key={col.key}
                    className="flex w-[304px] min-w-[276px] max-w-[368px] flex-1 shrink-0 flex-col gap-2 px-4"
                  >
                    <div className="flex items-center justify-between gap-2 px-1 py-0.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className={`size-2 shrink-0 rounded-full ${col.dotClass}`} />
                        <h3 className="truncate text-body-sm font-semibold text-[var(--ink-primary)]">
                          {col.title}
                        </h3>
                        <span className="font-mono text-caption text-[var(--ink-muted)] tabular-nums">
                          · {col.items.length}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={openCreateRequirementModal}
                        title={t('req.board.newRequirement')}
                        aria-label={t('req.board.newRequirement')}
                        className="flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                      >
                        <Plus strokeWidth={1.6} className="size-3.5" />
                      </button>
                    </div>

                    {col.items.length === 0 ? (
                      <div className="px-2 py-6 text-center text-micro text-[var(--ink-muted)]">
                        {uiCopy.noItemsInColumn}
                      </div>
                    ) : (
                      <div className="divide-y divide-[var(--border-hairline)]">
                        {col.items.map((req) => renderStandupCard(req))}
                      </div>
                    )}
                  </section>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Docked Right Team Collaboration Inspector (w-[420px] inside .tboat-sheet, matches Mockup 03) */}
        {selectedRequirement && (
          <aside className="flex h-full w-[420px] shrink-0 flex-col overflow-x-hidden border-l border-[var(--border-hairline)] bg-[var(--bg-recessed)] @max-[920px]/board:absolute @max-[920px]/board:inset-y-0 @max-[920px]/board:right-0 @max-[920px]/board:z-20 @max-[920px]/board:shadow-xl">
            {/* Inspector Header: REQ-XX + Priority Pill + Details | Group Chat · N + Close */}
            <div className="flex h-[var(--chrome-header-h)] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-4">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-mono text-title-sm font-semibold tracking-[-0.01em] text-[var(--ink-primary)] tabular-nums">
                  {selectedRequirement.code}
                </span>
                <RequirementPriorityLabel priority={selectedRequirement.priority} />
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <StudioSegmented
                  value={drawerTab}
                  options={drawerTabOptions}
                  onChange={setDrawerTab}
                />
                <button
                  type="button"
                  onClick={() => setSelectedReqId(null)}
                  aria-label={t('common.close')}
                  className="flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  <X strokeWidth={1.5} className="size-4" />
                </button>
              </div>
            </div>

            {/* Stage Completion Progress & Action Strip */}
            <div className="shrink-0 space-y-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)]/65 px-4 py-2.5">
              {selectedOrderedStages.length > 0 && (
                <div className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                  {selectedOrderedStages.map((st) => (
                    <div
                      key={st.id}
                      title={`${st.name}: ${t(`req.stageStatus.${st.status}`)}`}
                      className={`h-full flex-1 rounded-full ${
                        st.status === 'done'
                          ? 'bg-emerald-500'
                          : st.status === 'active'
                            ? 'bg-[var(--accent)]'
                            : st.status === 'blocked'
                              ? 'bg-rose-500'
                              : 'bg-[var(--border-control)]/55'
                      }`}
                    />
                  ))}
                </div>
              )}
              <div className="flex items-center justify-between gap-2 text-micro">
                <span className="font-mono text-[var(--ink-muted)] tabular-nums">
                  {selectedOrderedStages.length > 0
                    ? uiCopy.stagesDoneSummary(selectedStageDoneCount, selectedOrderedStages.length)
                    : selectedFlowText || getDerivedStatusLabel(selectedDerivedStatus)}
                  {selectedStageDoneCount === selectedOrderedStages.length && selectedDerivedStatus === 'in_progress' &&
                    ` · ${selectedFlowText}`}
                </span>
                <button
                  type="button"
                  onClick={() => void onOpenInWorkbench(selectedRequirement, triageSignalsByReqId.get(selectedRequirement.id)?.nextStageId)}
                  className="inline-flex shrink-0 items-center gap-1 text-caption font-medium text-[var(--accent-ink)] transition-opacity hover:underline"
                >
                  <span>{t('req.drawer.enterWorkbench')}</span>
                  <ArrowRight strokeWidth={1.75} className="size-3" />
                </button>
              </div>
            </div>

            {drawerTab === 'group_chat' ? (
              /* Drawer Tab 2: Live Requirement Group Chat Preview + Quick Reply Composer */
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <div className="relative flex min-h-0 flex-1 flex-col">
                  <div ref={drawerChatRef} className="min-h-0 flex-1 overflow-y-auto pt-3.5 pr-4 pl-11">
                    <div className="space-y-3.5">
                  {drawerGroupLoading && !liveDrawerGroupCtx ? (
                    <div className="flex items-center justify-center gap-2 py-12 text-caption text-[var(--ink-muted)]">
                      <Loader2 strokeWidth={1.5} className="size-4 animate-spin" />
                      <span>{t('req.groupChat.loading')}</span>
                    </div>
                  ) : !liveDrawerGroupCtx || liveDrawerGroupCtx.messages.length === 0 ? (
                    <div className="flex flex-col items-center justify-center py-10 text-center">
                      <div className="mb-2.5 flex size-9 items-center justify-center rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-elevated)] text-[var(--accent-ink)]">
                        <Bot strokeWidth={1.6} className="size-4" />
                      </div>
                      <p className="text-caption font-medium text-[var(--ink-primary)]">
                        {t('req.groupChat.emptyTitle')}
                      </p>
                      <p className="mt-1 max-w-[260px] text-micro leading-relaxed text-[var(--ink-muted)]">
                        {t('req.groupChat.emptyDesc')}
                      </p>
                      <button
                        type="button"
                        onClick={() => void onOpenInWorkbench(selectedRequirement, triageSignalsByReqId.get(selectedRequirement.id)?.nextStageId)}
                        className="studio-action studio-action-accent mt-3.5"
                      >
                        <span>{t('req.drawer.enterWorkbench')}</span>
                        <ArrowRight strokeWidth={1.6} className="size-3" />
                      </button>
                    </div>
                  ) : (
                    groupChatThreads(liveDrawerGroupCtx.messages as ServerMessage[]).map(({ message: msg, parts, replies }) => {
                      const kind =
                        msg.messageKind ||
                        (msg.cardPayload
                          ? 'workflow_card'
                          : msg.transitionPayload
                            ? 'status_transition'
                            : msg.authorType === 'system'
                              ? 'system'
                              : msg.authorType === 'agent'
                                ? 'bot_reply'
                                : 'chat')

                      if (kind === 'status_transition') {
                        return <RequirementStatusTransitionRow key={msg.id} message={msg} compact replyAction={groupReply.action(msg)} />
                      }
                      if (kind === 'system') {
                        return (
                          <div key={msg.id} data-message-id={msg.id} className="flex items-center justify-center gap-1">
                            <span className="max-w-full truncate text-micro text-[var(--ink-muted)]">
                              {msg.transitionPayload?.summary || msg.content}
                            </span>
                            {groupReply.action(msg)}
                          </div>
                        )
                      }

                      const botTitle = liveDrawerGroupCtx.bot?.displayName || t('req.groupChat.botName')
                      const enterWorkbench = (
                        <button
                          type="button"
                          onClick={() => void onOpenInWorkbench(selectedRequirement, triageSignalsByReqId.get(selectedRequirement.id)?.nextStageId)}
                          className="studio-action studio-action-accent mt-2.5"
                        >
                          {t('req.drawer.enterWorkbench')}
                        </button>
                      )
                      const renderReply = (reply: ServerMessage) => (
                        <BotReply key={reply.id} message={reply} compact
                          replyAction={groupReply.action(reply)}
                          botDisplayName={reply.botAction?.botName || reply.authorDisplayName || botTitle}>
                          {enterWorkbench}
                        </BotReply>
                      )
                      if (kind === 'bot_reply' || msg.authorType === 'agent') return renderReply(msg)
                      if (kind === 'workflow_card') {
                        const cardTitle = msg.botAction?.botName || msg.authorDisplayName || botTitle
                        const cardBody =
                          msg.cardPayload?.markdownSummary ||
                          msg.cardPayload?.markdownContent ||
                          msg.content
                        return (
                          <div key={msg.id} data-message-id={msg.id} className="flex items-start gap-2.5">
                            <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[var(--accent-ink)]">
                              <Bot strokeWidth={1.7} className="size-3.5" />
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 text-micro">
                                <span className="truncate font-semibold text-[var(--ink-primary)]">
                                  {cardTitle}
                                </span>
                                <span className="font-mono text-[var(--ink-muted)] tabular-nums">
                                  · {formatShortTime(msg.createdAt)}
                                </span>
                                {groupReply.action(msg)}
                              </div>
                              <div className="mt-1.5 border-l-2 border-[var(--border-strong)] pl-3">
                                <div className="max-h-48 overflow-y-auto text-caption leading-relaxed text-[var(--ink-primary)]">
                                  <RichMarkdown content={cardBody} />
                                </div>
                                {enterWorkbench}
                              </div>
                            </div>
                          </div>
                        )
                      }

                      const authorName =
                        msg.authorDisplayName || t('req.groupChat.memberFallback')
                      const isMentionedMe = Boolean(currentUserId && msg.authorUserId !== currentUserId &&
                        parts.some(part => part.mentionedUserIds?.includes(currentUserId)))
                      const triggerId = parts.at(-1)!.id
                      return (
                        <div
                          key={msg.id}
                          data-message-id={msg.id}
                          data-nav-author={authorName}
                          data-nav-preview={parts.map(part => part.content).join('\n').slice(0, 160)}
                          data-nav-reply={replies[0]?.content.slice(0, 240) ?? ''}
                          className={`flex items-start gap-2.5 ${
                            isMentionedMe
                              ? 'rounded-xl border-l-2 border-amber-500 bg-amber-500/8 px-2 py-1.5 dark:bg-amber-400/10'
                              : ''
                          }`}
                        >
                          <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-[var(--bg-subtle)] text-micro font-medium text-[var(--ink-secondary)] select-none">
                            {getInitialChar(authorName)}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 text-micro">
                              <span className="truncate font-semibold text-[var(--ink-primary)]">
                                {authorName}
                              </span>
                              {isMentionedMe && (
                                <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-micro font-semibold text-amber-800 dark:text-amber-200">
                                  {t('req.groupChat.mentionedYouBadge')}
                                </span>
                              )}
                              <span className="font-mono text-[var(--ink-muted)] tabular-nums">
                                · {formatShortTime(msg.createdAt)}
                              </span>
                              {groupReply.action(msg)}
                            </div>
                            {groupReply.quote(msg)}
                            <GroupMessageLines parts={parts} members={drawerGroupMembers} compact
                              botHandle={liveDrawerGroupCtx.bot?.handle} currentUserId={currentUserId} replyAction={groupReply.action} />
                            {(replies.length > 0 || activeBotReplyIds.includes(triggerId)) && (
                              <BotReplies parentId={triggerId}>
                                {replies.map(renderReply)}
                                {activeBotReplyIds.includes(triggerId) && <BotReply compact running botDisplayName={botTitle} />}
                              </BotReplies>
                            )}
                          </div>
                        </div>
                      )
                    })
                  )}
                      <div ref={drawerChatBottomRef} className="h-3.5" />
                    </div>
                  </div>
                  {liveDrawerGroupCtx && <MessageNavigator streamRef={drawerChatRef} messages={liveDrawerGroupCtx.messages} />}
                </div>

                {/* Compact Drawer Quick Composer */}
                <form
                  onSubmit={(e) => void handleSendDrawerChat(e)}
                  className="shrink-0 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)] p-3"
                >
                  {groupReply.draft && <div className="mb-1.5">{groupReply.draft}</div>}
                  <div className="flex items-center gap-2 rounded-xl border border-[var(--border-control)] bg-[var(--bg-elevated)] px-3 py-1.5 shadow-xs transition-colors focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--accent-soft)]">
                    <input
                      ref={drawerInputRef}
                      type="text"
                      disabled={!canSendInDrawerGroup}
                      value={drawerChatDraft}
                      onChange={(e) => groupReply.setText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && replyTarget && !e.nativeEvent.isComposing) {
                          e.preventDefault()
                          e.stopPropagation()
                          groupReply.select(null)
                        }
                      }}
                      placeholder={
                        canSendInDrawerGroup
                          ? t('req.groupChat.composerPlaceholder')
                          : t('req.groupChat.nonMemberReadOnly')
                      }
                      className="min-w-0 flex-1 bg-transparent text-caption text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
                    />
                    <button
                      type="submit"
                      disabled={!canSendInDrawerGroup || drawerSendingChat || !drawerChatDraft.trim()}
                      aria-label={t('req.groupChat.send')}
                      className="studio-press studio-primary flex size-7 shrink-0 items-center justify-center rounded-lg disabled:opacity-35"
                    >
                      {drawerSendingChat ? (
                        <Loader2 strokeWidth={1.6} className="size-3.5 animate-spin" />
                      ) : (
                        <Send strokeWidth={1.7} className="size-3.5" />
                      )}
                    </button>
                  </div>
                </form>
              </div>
            ) : (
              /* Drawer Tab 1: Details (Title + Properties + Ordered Stage Pipeline FIRST + PRD & Links SECOND + Lifecycle) */
              <div className="min-h-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-4 py-3.5">
                {/* Editable title and properties */}
                <div className="space-y-2">
                  <input
                    value={drawerTitle}
                    onChange={(e) => {
                      setDrawerTitle(e.target.value)
                      setDrawerDirtyTitle(true)
                    }}
                    onBlur={() => {
                      const trimmed = drawerTitle.trim()
                      if (trimmed && trimmed !== selectedRequirement.title) {
                        void handlePatchRequirement(selectedRequirement.id, {
                          title: trimmed
                        }).then((saved) => {
                          if (saved) setDrawerDirtyTitle(false)
                        })
                      } else {
                        setDrawerDirtyTitle(false)
                      }
                    }}
                    title={drawerTitle}
                    className="w-full rounded-lg bg-transparent px-1 py-0.5 text-title-sm font-semibold text-[var(--ink-primary)] focus:bg-[var(--bg-elevated)] focus:px-2 focus:ring-1 focus:ring-[var(--border-strong)] focus:outline-none"
                  />

                  <div className="flex flex-wrap items-center gap-1.5">
                    <RequirementScheduleFields
                      editing
                      sprintDisabled={!canMoveRequirement}
                      departments={departments}
                      sprints={sprints}
                      departmentId={selectedRequirement.departmentId ?? null}
                      sprintId={selectedRequirement.sprintId ?? null}
                      dueDate={selectedRequirement.dueDate ?? null}
                      onChange={patch => void handlePatchRequirement(selectedRequirement.id, patch)}
                    />
                    <PropertyPillSelect
                      value={selectedRequirement.priority}
                      size="sm"
                      options={priorityOptions}
                      leadingIcon={<Flag strokeWidth={1.5} className="size-3" />}
                      onChange={(val) =>
                        void handlePatchRequirement(selectedRequirement.id, {
                          priority: val as RequirementPriority
                        })
                      }
                    />
                    <PropertyPillSelect
                      value={selectedRequirement.ownerUserId || ''}
                      size="sm"
                      options={memberOptions}
                      leadingIcon={<User strokeWidth={1.5} className="size-3" />}
                      onChange={(val) =>
                        void handlePatchRequirement(selectedRequirement.id, {
                          ownerUserId: val || null
                        })
                      }
                    />
                  </div>
                </div>

                <ReviewRequests
                  requirement={selectedRequirement}
                  userId={currentUserId}
                  onReview={onReviewRework}
                />

                <StagePipelineEditor
                  stages={drawerStages}
                  onChange={(next) => {
                    setDrawerStages(next)
                    setDrawerDirtyStages(true)
                  }}
                  members={members}
                  showStatusGlyph
                  renderStageStatus={(row) => {
                    const stage = selectedRequirement.stages.find((s) => s.id === row.id)
                    if (!stage) return null
                    return (
                      <StageActionMenu
                        stage={stage}
                        requirement={selectedRequirement}
                        currentUserId={currentUserId}
                        busyStageId={busyStageId}
                        disabled={drawerDirtyStages}
                        onTransitionStage={(id, command, reason) =>
                          onTransitionStage(selectedRequirement, id, command, reason)
                        }
                        onCompleteStage={(id) => onCompleteStage(selectedRequirement, id)}
                      />
                    )
                  }}
                  getStageHasHandoffs={(row) =>
                    selectedRequirement.latestHandoffs.some((handoff) =>
                      handoff.fromStageId === row.id ||
                      (handoff.toStageId === row.id && handoff.dispatchStatus === 'awaiting_review')
                    )
                  }
                  heading={t('req.drawer.stagesHeading')}
                  templates={templates}
                  appendTemplates={selectedRequirement.stages.length > 0}
                  onApplyTemplate={(tpl) => {
                    const additions = editableStagesFromTemplate(tpl, selectedRequirement.ownerUserId || currentUserId || '')
                    setDrawerStages((rows) =>
                      selectedRequirement.stages.length ? [...rows, ...additions] : additions
                    )
                    setDrawerDirtyStages(true)
                  }}
                  headerExtraActions={
                    drawerDirtyStages ? (
                      <>
                        <button
                          type="button"
                          disabled={savingDrawer}
                          onClick={() => {
                            setDrawerStages(editableStagesFromRequirement(selectedRequirement))
                            setDrawerDirtyStages(false)
                          }}
                          className="h-6 rounded-md px-2 text-micro text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
                        >
                          {t('common.cancel')}
                        </button>
                        <button
                          type="button"
                          disabled={savingDrawer || drawerStages.some((row) => !row.name.trim())}
                          onClick={() => void handleSaveDrawerStages()}
                          className="studio-press studio-primary inline-flex h-6 items-center gap-1 rounded-md px-2.5 text-micro font-medium disabled:opacity-50"
                        >
                          {savingDrawer && (
                            <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                          )}
                          <span>{t('req.drawer.saveStages')}</span>
                        </button>
                      </>
                    ) : null
                  }
                  renderStageInlineActions={(row) => row.id && (
                    <button
                      type="button"
                      onClick={() => void onOpenInWorkbench(selectedRequirement, row.id)}
                      title={t('req.drawer.openStageInWorkbench')}
                      className="inline-flex h-5 items-center gap-1 rounded px-1 text-micro text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                    >
                      {t('req.drawer.enterWorkbench')}
                      <ArrowRight strokeWidth={1.5} className="size-3" />
                    </button>
                  )}
                  renderStageBelow={(row) => {
                    const stageHandoffs = [...getHandoffsForStage(selectedRequirement, row.id)].sort(
                      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
                    )
                    if (stageHandoffs.length === 0) return null
                    // Prioritize stage with a pending contract_change/rework handoff, else stage with latest handoff
                    let bestDefaultKey: string | null = null
                    let bestPriority = -1
                    let bestTime = -1
                    for (const s of drawerStages) {
                      const list = getHandoffsForStage(selectedRequirement, s.id)
                      for (const h of list) {
                        const kind = resolveHandoffKind(h)
                        const isPendingAlert =
                          kind !== 'stage_complete' &&
                          h.dispatchStatus !== 'resolved' &&
                          h.dispatchStatus !== 'ignored'
                        const prio = isPendingAlert ? 2 : 1
                        const ts = new Date(h.createdAt).getTime() || 0
                        if (prio > bestPriority || (prio === bestPriority && ts > bestTime)) {
                          bestPriority = prio
                          bestTime = ts
                          bestDefaultKey = s.localKey
                        }
                      }
                    }
                    const handoffOpen =
                      expandedHandoffStageId === null
                        ? bestDefaultKey === row.localKey
                        : expandedHandoffStageId === row.localKey
                    return (
                      <div className="mt-1.5 pb-1 pl-6">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedHandoffStageId(handoffOpen ? '__none__' : row.localKey)
                          }
                          className="inline-flex items-center gap-1 text-micro font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)]"
                        >
                          <Paperclip strokeWidth={1.5} className="size-3" />
                          <span>
                            {uiCopy.handoffDeliverable} ({stageHandoffs.length})
                          </span>
                          <ChevronRight
                            strokeWidth={1.5}
                            className={`size-3 transition-transform ${handoffOpen ? 'rotate-90' : ''}`}
                          />
                        </button>

                        <MotionCollapse open={handoffOpen}>
                          <div className="mt-1.5 divide-y divide-[var(--border-hairline)]">
                            {stageHandoffs.map((h) => {
                              const hKind = resolveHandoffKind(h)
                              return (
                                <div
                                  key={h.id}
                                  className="py-2 text-caption"
                                >
                                  <div className="mb-1 flex items-center justify-between gap-2 text-micro text-[var(--ink-muted)]">
                                    <span className="inline-flex min-w-0 items-center gap-1.5">
                                      <DispatchKindBadge kind={hKind} />
                                      <span className="truncate font-mono tabular-nums">
                                        v{h.version} · {formatShortTime(h.createdAt)}
                                      </span>
                                      <DispatchStatusBadge reviewDecision={h.reviewDecision} status={h.dispatchStatus} />
                                    </span>
                                  </div>
                                  <div className="text-caption leading-relaxed text-[var(--ink-primary)]">
                                    <RichMarkdown content={h.markdownContent} />
                                  </div>
                                  {h.gitRefs && h.gitRefs.length > 0 && (
                                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-micro text-[var(--ink-muted)]">
                                      {h.gitRefs.map((ref, ri) => (
                                        <span
                                          key={ri}
                                          className="studio-meta font-mono text-[var(--ink-secondary)]"
                                        >
                                          <GitBranch strokeWidth={1.5} className="size-3 shrink-0" />
                                          <span>{ref.branch}</span>
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        </MotionCollapse>
                      </div>
                    )
                  }}
                />

                {/* PRD & Links */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-caption font-medium text-[var(--ink-secondary)]">
                      {t('req.drawer.prdHeading')}
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setDrawerPreviewPrd((v) => !v)}
                        className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-micro text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                      >
                        {drawerPreviewPrd ? (
                          <>
                            <Pencil strokeWidth={1.5} className="size-3" />
                            <span>{t('req.handoff.edit')}</span>
                          </>
                        ) : (
                          <>
                            <Eye strokeWidth={1.5} className="size-3" />
                            <span>{t('req.handoff.preview')}</span>
                          </>
                        )}
                      </button>
                      {drawerDirtyPrd && (
                        <button
                          type="button"
                          disabled={savingDrawer}
                          onClick={() => void handleSaveDrawerPrd()}
                          className="studio-press studio-primary inline-flex h-6 items-center gap-1 rounded-md px-2.5 text-micro font-medium disabled:opacity-50"
                        >
                          {savingDrawer && (
                            <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                          )}
                          <span>{t('common.save')}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="overflow-hidden rounded-lg border border-[var(--border-control)] bg-[var(--bg-elevated)]">
                    {drawerPreviewPrd ? (
                      <div className="min-h-[110px] px-3.5 py-2.5 text-body-sm">
                        {drawerPrd.trim() ? (
                          <RichMarkdown content={drawerPrd} />
                        ) : (
                          <span className="text-caption text-[var(--ink-muted)]">
                            {t('req.board.noPrdYet')}
                          </span>
                        )}
                      </div>
                    ) : (
                      <textarea
                        rows={4}
                        value={drawerPrd}
                        onChange={(e) => {
                          setDrawerPrd(e.target.value)
                          setDrawerDirtyPrd(true)
                        }}
                        placeholder={t('req.drawer.prdPlaceholder')}
                        className="w-full resize-none bg-transparent px-3.5 py-2.5 text-body-sm leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
                      />
                    )}

                    {/* PRD Links & Auto-Sync Footer */}
                    <div className="border-t border-[var(--border-hairline)] px-3.5 py-2">
                      {drawerPrdLinks.length > 0 && (
                        <div className="mb-2 flex flex-wrap gap-1.5">
                          {drawerPrdLinks.map((lk, i) => (
                            <span
                              key={`${lk.url}-${i}`}
                              className="studio-meta text-[var(--ink-secondary)]"
                            >
                              <button
                                type="button"
                                onClick={() => void window.tboat?.app?.openExternal(lk.url)}
                                className="inline-flex items-center gap-1 hover:text-[var(--ink-primary)]"
                              >
                                <ExternalLink strokeWidth={1.5} className="size-3" />
                                <span className="max-w-[160px] truncate">{lk.title}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setDrawerPrdLinks((prev) => prev.filter((_, idx) => idx !== i))
                                  setDrawerDirtyPrd(true)
                                }}
                                className="text-[var(--ink-muted)] hover:text-rose-600"
                              >
                                <X strokeWidth={1.5} className="size-3" />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}

                      {addingLink ? (
                        <div className="mb-2 flex items-center gap-1.5">
                          <input
                            value={newLinkTitle}
                            onChange={(e) => setNewLinkTitle(e.target.value)}
                            placeholder={t('req.drawer.linkTitlePlaceholder')}
                            className="w-28 rounded-md border border-[var(--border-control)] bg-[var(--bg-elevated)] px-2 py-1 text-micro text-[var(--ink-primary)] focus:border-[var(--border-strong)] focus:outline-none"
                          />
                          <input
                            value={newLinkUrl}
                            onChange={(e) => setNewLinkUrl(e.target.value)}
                            placeholder="https://..."
                            className="min-w-0 flex-1 rounded-md border border-[var(--border-control)] bg-[var(--bg-elevated)] px-2 py-1 text-micro text-[var(--ink-primary)] focus:border-[var(--border-strong)] focus:outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              if (newLinkUrl.trim()) {
                                setDrawerPrdLinks((prev) => [
                                  ...prev,
                                  {
                                    title: newLinkTitle.trim() || newLinkUrl.trim(),
                                    url: newLinkUrl.trim()
                                  }
                                ])
                                setDrawerDirtyPrd(true)
                              }
                              setNewLinkTitle('')
                              setNewLinkUrl('')
                              setAddingLink(false)
                            }}
                            className="studio-primary rounded-md px-2 py-1 text-micro"
                          >
                            <Check strokeWidth={1.75} className="size-3" />
                          </button>
                        </div>
                      ) : null}

                      <div className="flex items-center justify-between gap-2 text-micro text-[var(--ink-muted)]">
                        <button
                          type="button"
                          onClick={() => setAddingLink((v) => !v)}
                          className="studio-action studio-action-sm shrink-0 px-1.5"
                        >
                          <Link2 strokeWidth={1.5} className="size-3" />
                          <span>{t('req.drawer.addLink')}</span>
                        </button>
                        <span className="truncate">{t('req.drawer.prdAutoSyncNote')}</span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Lifecycle Actions: Archive / Reopen / Delete */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-3">
                <div className="flex items-center gap-2">
                  {selectedRequirement.canceledAt ? (
                    <button
                      type="button"
                      onClick={() =>
                        void enterpriseApi<{ requirement: Requirement }>(
                          'POST',
                          `/api/v1/requirements/${selectedRequirement.id}/reopen`,
                          {}
                        )
                          .then((res) => {
                            if (res?.requirement) {
                              onUpsertRequirement(res.requirement)
                              upsertArchivedExtra(res.requirement)
                            }
                            toast.push({ kind: 'success', title: t('req.workbench.reopenReqSuccess') })
                          })
                          .catch((err) => {
                            toast.push({
                              kind: 'error',
                              title: t('common.operationFailed'),
                              description: err instanceof Error ? err.message : ''
                            })
                          })
                      }
                      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-micro font-medium text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-400"
                    >
                      <RotateCcw strokeWidth={1.5} className="size-3" />
                      <span>{t('req.workbench.reopenRequirement')}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() =>
                        void handlePatchRequirement(selectedRequirement.id, {
                          archived: !selectedRequirement.archivedAt
                        })
                      }
                      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-micro text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                    >
                      <Archive strokeWidth={1.5} className="size-3" />
                      <span>
                        {selectedRequirement.archivedAt
                          ? t('req.drawer.unarchiveRequirement')
                          : t('req.drawer.archiveRequirement')}
                      </span>
                    </button>
                  )}
                </div>

                {confirmDeleteReq ? (
                  <div className="flex items-center gap-2">
                    <span className="text-micro text-rose-600 dark:text-rose-400">
                      {t('req.drawer.confirmDeletePrompt')}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteReq(false)}
                        className="h-6 rounded-md px-2 text-micro text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteRequirement(selectedRequirement.id)}
                        className="h-6 rounded-md bg-rose-600 px-2.5 text-micro font-medium text-white hover:opacity-90"
                      >
                        {t('req.drawer.deleteConfirm')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteReq(true)}
                    className="inline-flex items-center gap-1 text-micro text-[var(--ink-muted)] hover:text-rose-600 dark:hover:text-rose-400"
                  >
                    <Trash2 strokeWidth={1.5} className="size-3" />
                    <span>{t('req.drawer.deleteRequirement')}</span>
                  </button>
                )}
              </div>
            </div>
            )}
          </aside>
        )}
      </div>

      {editingSprint && teamId && (
        <SprintEditor
          teamId={teamId}
          sprint={editingSprint === 'new' ? null : editingSprint}
          departments={departments}
          defaultDepartmentId={departmentNames.has(departmentFilter) ? departmentFilter : null}
          onClose={() => setEditingSprint(null)}
          onSaved={async sprint => {
            await onRefreshSync()
            setSelectedDepartment(sprint.departmentId ?? '')
            setSelectedSprintId(sprint.id)
            setEditingSprint(null)
          }}
        />
      )}

      {/* Linear / Orca Grade Create Requirement Modal (ZERO hardcoded templates, ZERO project selector!) */}
      <MotionModal
        open={createReqOpen}
        onClose={() => setCreateReqOpen(false)}
        variant="dialog"
        panelClassName="studio-popover flex max-h-[86vh] w-full max-w-[620px] flex-col overflow-hidden rounded-2xl"
      >
        <form
          onSubmit={(e) => void handleCreateRequirement(e)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault()
              void submitCreateRequirement()
            }
          }}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {/* Unified Modal Header */}
          <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-5">
            <div className="flex min-w-0 items-center gap-2">
              <Kanban strokeWidth={1.5} className="size-4 shrink-0 text-[var(--ink-muted)]" />
              <span className="shrink-0 text-title-sm font-semibold text-[var(--ink-primary)]">
                {t('req.board.newRequirement')}
              </span>
              {createModalSprintObj && (
                <>
                  <span className="text-[var(--ink-muted)]/60">/</span>
                  <span className="truncate font-mono text-micro text-[var(--ink-muted)]">
                    {createModalSprintObj.name}
                  </span>
                </>
              )}
            </div>
            <button
              type="button"
              onClick={() => setCreateReqOpen(false)}
              aria-label={t('common.close')}
              className="flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              <X strokeWidth={1.5} className="size-4" />
            </button>
          </div>

          {/* Scrollable Linear-style Composer Canvas */}
          <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
            {/* Borderless Title + Borderless Markdown PRD */}
            <div className="px-5 pt-4 pb-3.5">
              <input
                required
                autoFocus
                value={newReqTitle}
                onChange={(e) => setNewReqTitle(e.target.value)}
                placeholder={t('req.create.titlePlaceholder')}
                className="w-full border-0 bg-transparent p-0 text-title font-medium tracking-[-0.015em] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/55 focus:outline-none"
              />

              <textarea
                rows={4}
                value={newReqPrd}
                onChange={(e) => setNewReqPrd(e.target.value)}
                placeholder={t('req.drawer.prdPlaceholder')}
                className="mt-2.5 min-h-[88px] w-full resize-none border-0 bg-transparent p-0 text-body-sm leading-[1.65] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/65 focus:outline-none"
              />

              <div className="mt-2 flex items-center gap-1.5 text-micro text-[var(--ink-muted)]">
                <FileText strokeWidth={1.5} className="size-3 shrink-0 opacity-75" />
                <span>{t('req.create.prdMarkdownHint')}</span>
              </div>
            </div>

            {/* Compact Linear Borderless Ghost Property Bar (ZERO native <select>, ZERO manual boardStatus) */}
            <div className="flex flex-wrap items-center gap-1 border-y border-[var(--border-hairline)] bg-[var(--bg-card)]/40 px-5 py-2">
              <RequirementScheduleFields
                departments={departments}
                sprints={sprints}
                departmentId={newReqDepartmentId}
                sprintId={newReqSprintId || null}
                dueDate={newReqDueDate}
                onChange={next => {
                  if (next.departmentId !== undefined) setNewReqDepartmentId(next.departmentId)
                  if (next.sprintId !== undefined) setNewReqSprintId(next.sprintId ?? '')
                  if (next.dueDate !== undefined) setNewReqDueDate(next.dueDate)
                }}
              />
              <PropertyPillSelect
                value={newReqPriority}
                options={priorityOptions}
                prefixLabel={t('req.create.priorityLabel')}
                onChange={(v) => setNewReqPriority(v as RequirementPriority)}
              />
              <PropertyPillSelect
                value={newReqOwnerId}
                options={memberOptions}
                leadingIcon={<User strokeWidth={1.5} className="size-3" />}
                onChange={(value) => {
                  setNewReqOwnerId(value)
                  const owner = value || currentUserId || ''
                  setNewReqStages((rows) => rows.map((row) => row.assigneeFromOwner
                    ? { ...row, assigneeUserId: owner, assigneeUserIds: owner ? [owner] : [] }
                    : row))
                }}
              />
            </div>

            {/* Flat Ordered Stage List (ZERO hardcoded templates, ZERO manual status dots!) */}
            <div className="px-5 py-4">
              <StagePipelineEditor
                stages={newReqStages}
                fillUnassignedUserId={currentUserId}
                onChange={setNewReqStages}
                members={members}
                heading={t('req.create.stagesTitle')}
                templates={templates}
                onApplyTemplate={(tpl) => {
                  setNewReqStages(editableStagesFromTemplate(tpl, newReqOwnerId || currentUserId || ''))
                  toast.push({
                    kind: 'info',
                    title: t('req.template.appliedToast', { name: tpl.name })
                  })
                }}
              />
            </div>
          </div>

          {/* Unified Modal Footer */}
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
            <div className="flex items-center gap-1.5 text-micro text-[var(--ink-muted)]">
              <kbd className="studio-kbd">{isMac ? '⌘↵' : 'Ctrl↵'}</kbd>
              <span>{t('req.create.shortcutHint')}</span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setCreateReqOpen(false)}
                className="h-8 rounded-lg border border-transparent bg-transparent px-3 text-body-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={creatingReq || !newReqTitle.trim()}
                className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-45"
              >
                {creatingReq && <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />}
                <span>{t('req.create.submit')}</span>
              </button>
            </div>
          </div>
        </form>
      </MotionModal>

    </div>
  )
}
