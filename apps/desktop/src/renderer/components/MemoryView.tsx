import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KnowledgeCatalog } from '@tboat/protocol'
import {
  AlertTriangle,
  BookOpen,
  Building2,
  CheckCircle2,
  Clock,
  FileCode2,
  FolderGit2,
  HardDrive,
  History,
  Layers,
  List,
  Loader2,
  Lock,
  Network,
  Pencil,
  SlidersHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Share2,
  ShieldAlert,
  Sparkles,
  Tag,
  Trash2,
  Unlock,
  Users,
  X
} from 'lucide-react'
import type {
  PersonalMemoryItem,
  PromptMentionRef,
  TboatAuthState,
  TboatAutoMemoryAuditEntry,
  TboatEnterpriseProject,
  TboatMemoryCategory,
  TboatMemoryItem,
  TboatMemoryRevision,
  TboatMemoryScope,
  TboatMemorySourceType
} from '../../shared/types'
import { useI18n, type DesktopTranslationKey } from '../i18n'
import { formatDateTime, formatRelativeTime, hasMinRole, knowledgeDomains } from '../lib/utils'
import { KnowledgeFilters } from './KnowledgeFilters'
import { AddToDraft, type KnowledgeSearch } from './KnowledgeLibrary'
import { EnterpriseHubIcon } from './BrandMark'
import { FeatureUnavailableCard } from './FeatureGate'
import { InkStage } from './InkStage'
import { useFeatureAccess } from '../hooks/useFeatureAccess'
import {
  factLabel,
  invalidPeriod,
  KnowledgeFields,
  knowledgeDraft,
  knowledgePayload,
  MemoryContext,
  MemoryEvidence,
  revisionNames
} from './MemoryKnowledge'
import { MotionDrawer, MotionModal } from './Motion'
import { RichMarkdown } from './RichMarkdown'
import { StudioCheckbox, StudioCombobox, StudioSelect } from './StudioControls'
import { useToast } from './Toast'
import type { GraphMemoryInput, MemoryNetworkLabels } from './memory-graph/types'

const MemoryNetwork = React.lazy(() => import('./memory-graph/MemoryNetwork'))

const MEMORY_VIEW_MODE_STORAGE_KEY = 'tboat.memory.viewMode'
type MemoryViewMode = 'graph' | 'list'

function readInitialViewMode(): MemoryViewMode {
  try {
    const stored = window.localStorage.getItem(MEMORY_VIEW_MODE_STORAGE_KEY)
    if (stored === 'list' || stored === 'graph') return stored
  } catch {
    // ignore storage errors
  }
  return 'graph'
}

type MemoryTabId = TboatMemoryScope | 'all' | 'auto' | 'conflicts'

const CATEGORIES: Array<TboatMemoryCategory | 'all'> = [
  'all',
  'architecture',
  'pitfall',
  'domain_rule',
  'convention',
  'environment',
  'decision',
  'general'
]

const SOURCE_TYPES: Array<TboatMemorySourceType | 'all'> = [
  'all',
  'manual',
  'mcp_hot',
  'native_watcher',
  'auto_promoted',
  'compact_hook',
  'task_done',
  'requirement_handoff'
]

const SOURCE_TYPE_KEYS: Record<TboatMemorySourceType, DesktopTranslationKey> = {
  manual: 'memories.sourceType.manual',
  mcp_hot: 'memories.sourceType.mcp_hot',
  native_watcher: 'memories.sourceType.native_watcher',
  auto_promoted: 'memories.sourceType.auto_promoted',
  compact_hook: 'memories.sourceType.compact_hook',
  task_done: 'memories.sourceType.task_done',
  requirement_handoff: 'memories.sourceType.requirement_handoff'
}

interface MemoryViewProps {
  isMac: boolean
  audience: 'shared' | 'personal'
  navigation: (search?: KnowledgeSearch) => React.ReactNode
  initialSearch?: KnowledgeSearch
  currentProjectId?: string | null
  onAddMemory?: (mention: PromptMentionRef) => void
  openMemoryId?: string
  onOpenPersonal: () => void
  authState: TboatAuthState | null
  knowledgeCatalog?: KnowledgeCatalog | null
  recentAutoMemories: TboatAutoMemoryAuditEntry[]
  onRefreshAutoMemories: () => Promise<void>
  onOpenEnterpriseModal: () => void
  onRetryConnection?: () => Promise<void> | void
  onBackToLocalChat?: () => void
}

function scopeTextColor(scope: TboatMemoryScope): string {
  return scope === 'company' ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-secondary)]'
}

export function MemoryView({
  isMac,
  audience,
  navigation,
  initialSearch,
  currentProjectId,
  onAddMemory,
  openMemoryId,
  onOpenPersonal,
  authState,
  knowledgeCatalog,
  recentAutoMemories,
  onRefreshAutoMemories,
  onOpenEnterpriseModal,
  onRetryConnection,
  onBackToLocalChat
}: MemoryViewProps): React.JSX.Element {
  const { t, locale } = useI18n()
  const zh = locale === 'zh-CN' || locale === 'zh-TW'
  const toast = useToast()

  const teamId = authState?.activeTeamId || null
  const canEdit = hasMinRole(authState?.activeRole, 'member')
  const isAdmin = hasMinRole(authState?.activeRole, 'admin')

  const userId = authState?.user?.id

  const mayChange = (item: TboatMemoryItem) =>
    canEdit &&
    item.status !== 'superseded' &&
    (!item.locked || isAdmin)

  const mayOwnOrAdmin = (item: TboatMemoryItem) =>
    mayChange(item) && (isAdmin || (Boolean(userId) && item.ownerUserId === userId))

  const shared = audience === 'shared'
  const teamMemoryAccess = useFeatureAccess('team_memory_sync', authState, {
    isPersonalSpace: !shared
  })
  const canQueryTeamMemories = Boolean(
    authState?.authenticated && teamId && (!shared || teamMemoryAccess.enabled)
  )
  const [activeTab, setActiveTab] = useState<MemoryTabId>(shared ? initialSearch?.departmentId ? 'department' : 'all' : 'private')
  const [viewMode, setViewModeState] = useState<MemoryViewMode>(() => readInitialViewMode())
  const setViewMode = useCallback((next: MemoryViewMode) => {
    setViewModeState(next)
    if (next === 'graph') {
      setFilters((prev) => (prev.query ? { ...prev, query: '' } : prev))
    }
    try {
      window.localStorage.setItem(MEMORY_VIEW_MODE_STORAGE_KEY, next)
    } catch {
      // ignore storage errors
    }
  }, [])
  const supportsGraphView = activeTab !== 'auto'
  const isGraphView = supportsGraphView && viewMode === 'graph'
  const reviewingConflicts = activeTab === 'conflicts'
  // Older servers can ignore the audience filters. Apply the same boundary
  // before displaying records, suggestions or a detail opened by its ID.
  const inAudience = useCallback((item: TboatMemoryItem) => {
    if (item.teamId !== teamId) return false
    if (shared) {
      return item.scope !== 'private' && item.audienceSessionId === null && item.sourceType !== 'requirement_handoff'
    }
    return item.scope === 'private' && !item.audienceSessionId && !!userId && item.ownerUserId === userId
  }, [teamId, userId, shared])
  const departments = useMemo(() => knowledgeCatalog?.departments ?? [], [knowledgeCatalog?.departments])
  const [projects, setProjects] = useState<TboatEnterpriseProject[]>([])
  const [selectedProjectId, setSelectedProjectId] = useState<string>('')
  const [selectedDepartmentId, setSelectedDepartmentId] = useState(initialSearch?.departmentId ?? '')

  const [memories, setMemories] = useState<TboatMemoryItem[]>([])
  const [searchQuery, setSearchQuery] = useState(initialSearch?.query ?? '')
  const [domainInput, setDomainInput] = useState(initialSearch?.domain ?? '')
  const [recordDomains, setRecordDomains] = useState<string[]>([])
  const { names: domains, resolve: resolveDomain } = useMemo(
    () => knowledgeDomains(knowledgeCatalog, recordDomains), [knowledgeCatalog, recordDomains]
  )
  const tags = [...(knowledgeCatalog?.tags.map(t => t.name) ?? []), ...(knowledgeCatalog?.discovered?.tags ?? [])]
  const [filters, setFilters] = useState(() => ({
    query: isGraphView ? '' : searchQuery.trim(),
    domain: domainInput.trim()
  }))
  const loadId = useRef(0)
  const detailId = useRef(0)
  const openedId = useRef<string | undefined>(undefined)
  const [categoryFilter, setCategoryFilter] = useState<TboatMemoryCategory | 'all'>('all')
  const [sourceTypeFilter, setSourceTypeFilter] = useState<TboatMemorySourceType | 'all'>('all')
  const [includeStale, setIncludeStale] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [showFilters, setShowFilters] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [syncingIndex, setSyncingIndex] = useState(false)
  const [busyMemoryId, setBusyMemoryId] = useState<string | null>(null)

  // Revisions drawer
  const [revisionTarget, setRevisionTarget] = useState<TboatMemoryItem | null>(null)
  const [revisions, setRevisions] = useState<TboatMemoryRevision[]>([])
  const [loadingRevisions, setLoadingRevisions] = useState(false)

  // Local-only personal memories (100% on-device under <userData>/personal/)
  const [personalMemories, setPersonalMemories] = useState<PersonalMemoryItem[]>([])
  const [loadingPersonal, setLoadingPersonal] = useState(!shared)
  const [personalSearch, setPersonalSearch] = useState('')
  const [personalDetailTarget, setPersonalDetailTarget] = useState<PersonalMemoryItem | null>(null)
  const [confirmDeletePersonal, setConfirmDeletePersonal] = useState(false)
  const [showPersonalModal, setShowPersonalModal] = useState(false)
  const [editingPersonal, setEditingPersonal] = useState<PersonalMemoryItem | null>(null)
  const [personalTitle, setPersonalTitle] = useState('')
  const [personalSummary, setPersonalSummary] = useState('')
  const [personalContent, setPersonalContent] = useState('')
  const [personalTags, setPersonalTags] = useState('')
  const [savingPersonal, setSavingPersonal] = useState(false)
  const [sharePersonalTarget, setSharePersonalTarget] = useState<PersonalMemoryItem | null>(null)
  const [shareScope, setShareScope] = useState<'company' | 'department' | 'project'>('company')
  const [shareDeptId, setShareDeptId] = useState('')
  const [shareProjectId, setShareProjectId] = useState('')
  const [sharingPersonal, setSharingPersonal] = useState(false)

  // Create Memory modal
  const [showCreateModal, setShowCreateModal] = useState(false)
  const [newScope, setNewScope] = useState<TboatMemoryScope>('company')
  const [newProjectId, setNewProjectId] = useState<string>('')
  const [newDepartmentId, setNewDepartmentId] = useState<string>('')
  const [newCategory, setNewCategory] = useState<TboatMemoryCategory>('general')
  const [newTitle, setNewTitle] = useState('')
  const [newSummary, setNewSummary] = useState('')
  const [newContent, setNewContent] = useState('')
  const [newTags, setNewTags] = useState('')
  const [newPaths, setNewPaths] = useState('')
  const [newKnowledge, setNewKnowledge] = useState(() => knowledgeDraft())
  const [savingMemory, setSavingMemory] = useState(false)

  // Edit Memory modal
  const [editTarget, setEditTarget] = useState<TboatMemoryItem | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editSummary, setEditSummary] = useState('')
  const [editContent, setEditContent] = useState('')
  const [editCategory, setEditCategory] = useState<TboatMemoryCategory>('architecture')
  const [editTags, setEditTags] = useState('')
  const [editPaths, setEditPaths] = useState('')
  const [editKnowledge, setEditKnowledge] = useState(() => knowledgeDraft())
  const [editProjectId, setEditProjectId] = useState('')
  const [editReason, setEditReason] = useState('')
  const [markStale, setMarkStale] = useState(false)
  const resolving = Boolean(editTarget?.status === 'conflicted' || editTarget?.conflictNote)
  const [savingEdit, setSavingEdit] = useState(false)

  const projectNameById = useMemo(
    () => new Map(projects.map((p) => [p.id, p.name])),
    [projects]
  )
  const deptNameById = useMemo(
    () => new Map(departments.map((d) => [d.id, d.name])),
    [departments]
  )

  const formatSourceTypeLabel = useCallback(
    (sourceType: TboatMemorySourceType | string): string => {
      const key = SOURCE_TYPE_KEYS[sourceType as TboatMemorySourceType]
      return key ? t(key) : sourceType
    },
    [t]
  )

  const loadProjects = useCallback(async () => {
    if (!canQueryTeamMemories || !window.tboat?.enterprise) return
    const projRes = await window.tboat.enterprise.listProjects().catch(() => ({ ok: false, projects: [] }))
    if (projRes.ok) {
      setProjects(projRes.projects)
    }
  }, [canQueryTeamMemories])

  const loadPersonalMemories = useCallback(async (q?: string) => {
    if (!window.tboat?.personal) return
    setLoadingPersonal(true)
    try {
      const res = await window.tboat.personal.listMemories(q?.trim() || undefined)
      if (res.ok) setPersonalMemories(res.memories)
    } finally {
      setLoadingPersonal(false)
    }
  }, [])

  const effectivePersonalSearch = isGraphView ? '' : personalSearch.trim()

  useEffect(() => {
    if (!shared && activeTab !== 'auto') {
      void loadPersonalMemories(effectivePersonalSearch || undefined)
    }
  }, [shared, activeTab, effectivePersonalSearch, loadPersonalMemories])

  const loadMemories = useCallback(async () => {
    if (!shared && activeTab !== 'auto') return
    if (!canQueryTeamMemories || !window.tboat?.enterprise) return
    const requestId = ++loadId.current
    if (activeTab === 'auto') {
      setLoading(false)
      await onRefreshAutoMemories()
      return
    }
    const options = {
      scope: activeTab === 'conflicts' ? 'all' as const : activeTab,
      sharedOnly: shared || undefined,
      projectId: activeTab === 'project' && selectedProjectId ? selectedProjectId : undefined,
      departmentId: activeTab === 'department' && selectedDepartmentId ? selectedDepartmentId : undefined,
      category: categoryFilter !== 'all' ? categoryFilter : undefined,
      sourceType: sourceTypeFilter !== 'all' ? sourceTypeFilter : undefined,
      domain: filters.domain || undefined,
      includeStale
    }
    setLoading(true)
    setLoadFailed(false)
    try {
      if (!reviewingConflicts && filters.query) {
        const res = await window.tboat.enterprise.searchMemories({ ...options, q: filters.query, limit: 50 })
        if (loadId.current !== requestId) return
        if (res.ok && res.result) setMemories(res.result.hits.map(hit => hit.memory).filter(inAudience))
        else throw new Error(res.error)
      } else {
        const res = await window.tboat.enterprise.listMemories(
          reviewingConflicts
            ? { scope: 'all', sharedOnly: true, includeStale: true, limit: 200 }
            : { ...options, limit: 200 }
        )
        if (loadId.current !== requestId) return
        if (res.ok) {
          const visible = res.memories
            .filter(inAudience)
            .filter(m => !reviewingConflicts || m.status === 'conflicted' || Boolean(m.conflictNote))
          setMemories(visible)
          if (!reviewingConflicts && !filters.domain) {
            setRecordDomains(visible.flatMap((m) => m.domains ?? []))
          }
        } else {
          throw new Error(res.error)
        }
      }
    } catch (error) {
      if (loadId.current !== requestId) return
      setLoadFailed(true)
      toast.push({
        kind: 'error',
        title: t(!reviewingConflicts && filters.query ? 'memories.toast.searchFailed' : 'memories.toast.loadFailed'),
        description: error instanceof Error ? error.message : ''
      })
    } finally {
      if (loadId.current === requestId) setLoading(false)
    }
  }, [
    canQueryTeamMemories, activeTab, shared, inAudience, selectedProjectId, selectedDepartmentId,
    categoryFilter, sourceTypeFilter, filters, includeStale, reviewingConflicts, onRefreshAutoMemories, toast, t
  ])

  useEffect(() => {
    void loadProjects()
  }, [loadProjects])

  useEffect(() => {
    if (shared && activeTab === 'project') {
      void loadProjects()
    }
  }, [shared, activeTab, loadProjects])

  useEffect(() => {
    if (!shared && activeTab !== 'auto') return
    setMemories([])
    void loadMemories()
  }, [shared, activeTab, loadMemories])

  const refreshedUnknownProjectsRef = useRef<string>('')
  useEffect(() => {
    if (!shared || memories.length === 0) return
    const unknownIds = Array.from(
      new Set(
        memories
          .map((m) => m.projectId)
          .filter((id): id is string => Boolean(id) && !projectNameById.has(id!))
      )
    ).sort()
    if (unknownIds.length === 0) {
      refreshedUnknownProjectsRef.current = ''
      return
    }
    const key = `${teamId ?? ''}:${unknownIds.join(',')}`
    if (refreshedUnknownProjectsRef.current === key) return
    refreshedUnknownProjectsRef.current = key
    void loadProjects()
  }, [shared, teamId, memories, projectNameById, loadProjects])

  const filterByDomain = (domain: string) => {
    setDomainInput(domain)
    const nextQuery = isGraphView ? '' : searchQuery.trim()
    setFilters((prev) =>
      prev.domain === domain && prev.query === nextQuery ? prev : { domain, query: nextQuery }
    )
  }

  const clearFilters = () => {
    setSearchQuery('')
    setDomainInput('')
    setFilters((prev) => (prev.domain === '' && prev.query === '' ? prev : { domain: '', query: '' }))
    setCategoryFilter('all')
    setSourceTypeFilter('all')
    setIncludeStale(false)
    setSelectedProjectId('')
    setSelectedDepartmentId('')
  }

  const openCreateModal = () => {
    if (!shared) {
      setEditingPersonal(null)
      setPersonalTitle('')
      setPersonalSummary('')
      setPersonalContent('')
      setPersonalTags('')
      setShowPersonalModal(true)
      return
    }
    const scope: TboatMemoryScope =
      activeTab === 'department' && departments.length > 0
        ? 'department'
        : activeTab === 'project' && projects.length > 0
          ? 'project'
          : activeTab === 'company'
            ? 'company'
            : departments.length > 0
              ? 'department'
              : 'company'
    setNewScope(scope)
    setNewProjectId(selectedProjectId || projects[0]?.id || '')
    setNewDepartmentId(selectedDepartmentId || departments[0]?.id || '')
    setNewCategory(categoryFilter === 'all' ? 'general' : categoryFilter)
    setNewSummary('')
    setShowCreateModal(true)
  }

  const openPersonalEditModal = (item: PersonalMemoryItem) => {
    setEditingPersonal(item)
    setPersonalTitle(item.title)
    setPersonalSummary(item.summary || '')
    setPersonalContent(item.content)
    setPersonalTags(item.tags.join(', '))
    setShowPersonalModal(true)
  }

  const handleSavePersonalMemory = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!window.tboat?.personal || !personalTitle.trim() || !personalContent.trim()) return
    setSavingPersonal(true)
    try {
      const parsedTags = personalTags.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
      const trimmedSummary = personalSummary.trim()
      const res = editingPersonal
        ? await window.tboat.personal.updateMemory(editingPersonal.id, {
            title: personalTitle.trim(),
            ...(trimmedSummary
              ? { summary: trimmedSummary }
              : editingPersonal.summary
                ? { summary: '' }
                : {}),
            content: personalContent.trim(),
            tags: parsedTags
          })
        : await window.tboat.personal.addMemory({
            title: personalTitle.trim(),
            ...(trimmedSummary ? { summary: trimmedSummary } : {}),
            content: personalContent.trim(),
            tags: parsedTags
          })
      if (res.ok) {
        toast.push({
          kind: 'success',
          title: editingPersonal
            ? (zh ? '已更新本机个人记忆' : 'Updated local personal memory')
            : (zh ? '已保存到本机个人记忆' : 'Saved locally to personal memory')
        })
        setShowPersonalModal(false)
        setEditingPersonal(null)
        if (res.memory && personalDetailTarget?.id === res.memory.id) {
          setPersonalDetailTarget(res.memory)
        }
        await loadPersonalMemories(effectivePersonalSearch || undefined)
      } else {
        toast.push({ kind: 'error', title: t('memories.toast.actionFailed'), description: res.error || '' })
      }
    } finally {
      setSavingPersonal(false)
    }
  }

  const handleDeletePersonalMemory = async (id: string) => {
    if (!window.tboat?.personal) return
    setBusyMemoryId(id)
    try {
      const res = await window.tboat.personal.deleteMemory(id)
      if (res.ok) {
        toast.push({ kind: 'info', title: t('memories.toast.deleted') })
        if (personalDetailTarget?.id === id) {
          setPersonalDetailTarget(null)
          setConfirmDeletePersonal(false)
        }
        await loadPersonalMemories(effectivePersonalSearch || undefined)
      } else {
        toast.push({ kind: 'error', title: t('memories.toast.actionFailed'), description: res.error || '' })
      }
    } finally {
      setBusyMemoryId(null)
    }
  }

  const handleRollbackPersonalMemory = async (item: PersonalMemoryItem) => {
    if (!window.tboat?.personal) return
    setBusyMemoryId(item.id)
    try {
      const res = await window.tboat.personal.rollbackMemory(item.id)
      if (res.ok) {
        toast.push({
          kind: 'success',
          title: zh ? '已回滚至上一版本' : 'Rolled back to previous version'
        })
        if (res.memory && personalDetailTarget?.id === res.memory.id) {
          setPersonalDetailTarget(res.memory)
        }
        await loadPersonalMemories(effectivePersonalSearch || undefined)
      } else {
        toast.push({
          kind: 'warning',
          title: zh ? '暂无可回滚的历史版本' : 'No previous revision available',
          description: res.error || ''
        })
      }
    } finally {
      setBusyMemoryId(null)
    }
  }

  const openSharePersonalModal = (item: PersonalMemoryItem) => {
    setSharePersonalTarget(item)
    if (departments.length === 1) {
      setShareScope('department')
      setShareDeptId(departments[0]!.id)
    } else {
      setShareScope('company')
      setShareDeptId(departments[0]?.id ?? '')
    }
    setShareProjectId(currentProjectId || projects[0]?.id || '')
  }

  const handleConfirmShareToTeam = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!sharePersonalTarget || !window.tboat?.enterprise) return
    setSharingPersonal(true)
    try {
      const res = await window.tboat.enterprise.upsertMemory({
        scope: shareScope,
        projectId: shareScope === 'project' ? shareProjectId || null : null,
        departmentId: shareScope === 'department' ? shareDeptId || null : null,
        workspaceBound: true,
        category: 'general',
        title: sharePersonalTarget.title,
        ...(sharePersonalTarget.summary ? { summary: sharePersonalTarget.summary } : {}),
        content: sharePersonalTarget.content,
        tags: sharePersonalTarget.tags,
        relatedPaths: [],
        autoExtracted: false,
        sourceType: 'manual'
      })
      if (!res.ok) {
        toast.push({ kind: 'error', title: t('memories.toast.createFailed'), description: res.error || '' })
        return
      }
      if (res.action === 'blocked_secret') {
        toast.push({ kind: 'warning', title: t('memories.toast.blockedSecret'), description: res.reason || '' })
        return
      }
      toast.push({
        kind: 'success',
        title: zh ? '已复制分享到团队记忆' : 'Copied & shared to team memory',
        description: sharePersonalTarget.title
      })
      setSharePersonalTarget(null)
    } finally {
      setSharingPersonal(false)
    }
  }

  const handleSyncIndexNow = async () => {
    if (!window.tboat?.enterprise || syncingIndex) return
    setSyncingIndex(true)
    try {
      const res = await window.tboat.enterprise.syncMemoriesNow(activeTab === 'project' ? selectedProjectId || null : null)
      if (res.ok) {
        toast.push({
          kind: 'success',
          title: t('memories.toast.synced', { count: res.count })
        })
        await loadMemories()
      } else {
        toast.push({
          kind: 'error',
          title: t('memories.toast.syncFailed'),
          description: res.error || ''
        })
      }
    } finally {
      setSyncingIndex(false)
    }
  }

  const handleVerify = async (memory: TboatMemoryItem) => {
    if (!window.tboat?.enterprise || !mayOwnOrAdmin(memory)) return
    setBusyMemoryId(memory.id)
    try {
      const res = await window.tboat.enterprise.verifyMemory(memory.id, {
        status: 'active',
        confidenceDelta: 0.15,
        reason: 'Verified by user from Desktop'
      })
      if (res.ok) {
        toast.push({ kind: 'success', title: t('memories.toast.verified') })
        closeRevisions()
        await loadMemories()
      } else {
        toast.push({ kind: 'error', title: t('memories.toast.actionFailed'), description: res.error })
      }
    } finally {
      setBusyMemoryId(null)
    }
  }

  const handleMoveToLocal = async (memory: TboatMemoryItem) => {
    if (!window.tboat?.enterprise || !window.tboat?.personal || !mayOwnOrAdmin(memory)) return
    setBusyMemoryId(memory.id)
    try {
      const saved = await window.tboat.personal.addMemory({
        title: memory.title,
        ...(memory.summary ? { summary: memory.summary } : {}),
        content: memory.content,
        tags: memory.tags
      })
      if (!saved.ok) {
        toast.push({ kind: 'error', title: t('memories.toast.actionFailed'), description: saved.error || '' })
        return
      }
      const deleted = await window.tboat.enterprise.deleteMemory(memory.id)
      if (deleted.ok) {
        toast.push({
          kind: 'success',
          title: zh ? '已转存到本机个人记忆并从团队撤回' : 'Saved locally and withdrawn from team'
        })
        closeRevisions()
        await Promise.all([loadMemories(), onRefreshAutoMemories()])
      } else {
        // Never leave a duplicate local copy when server withdrawal fails
        if (saved.memory?.id) {
          await window.tboat.personal.deleteMemory(saved.memory.id).catch(() => undefined)
        }
        toast.push({ kind: 'error', title: t('memories.toast.actionFailed'), description: deleted.error })
      }
    } finally {
      setBusyMemoryId(null)
    }
  }

  const handleToggleLock = async (memory: TboatMemoryItem) => {
    if (!window.tboat?.enterprise || !isAdmin) return
    setBusyMemoryId(memory.id)
    try {
      const nextLocked = !memory.locked
      const res = await window.tboat.enterprise.updateMemory(memory.id, {
        expectedVersion: memory.version,
        locked: nextLocked,
        changeReason: nextLocked ? 'Locked official policy' : 'Unlocked for collaboration'
      })
      if (res.ok) {
        toast.push({
          kind: 'success',
          title: nextLocked
            ? (zh ? '已锁定为官方制度' : 'Locked as official policy')
            : (zh ? '已解除锁定，允许协作编辑' : 'Unlocked for collaborative editing')
        })
        if (revisionTarget?.id === memory.id && res.memory) setRevisionTarget(res.memory)
        await loadMemories()
      } else {
        toast.push({ kind: 'error', title: t('memories.toast.actionFailed'), description: res.error })
      }
    } finally {
      setBusyMemoryId(null)
    }
  }

  const handleClearConflict = async (memory: TboatMemoryItem) => {
    if (!window.tboat?.enterprise) return
    setBusyMemoryId(memory.id)
    try {
      const res = await window.tboat.enterprise.updateMemory(memory.id, {
        expectedVersion: memory.version,
        status: 'active',
        clearConflict: true,
        changeReason: zh ? '采纳当前版本并清空争议备注' : 'Accepted current version and cleared conflict note'
      })
      if (res.ok) {
        toast.push({ kind: 'success', title: zh ? '已采纳当前版本并清空争议' : 'Conflict cleared' })
        if (revisionTarget?.id === memory.id && res.memory) setRevisionTarget(res.memory)
        await loadMemories()
      } else {
        toast.push({ kind: 'error', title: t('memories.toast.actionFailed'), description: res.error })
      }
    } finally {
      setBusyMemoryId(null)
    }
  }

  const handleRollbackMemory = async (memory: TboatMemoryItem, targetVersion?: number) => {
    if (!window.tboat?.enterprise) return
    setBusyMemoryId(memory.id)
    try {
      const res = await window.tboat.enterprise.rollbackMemory(memory.id, {
        targetVersion,
        reason: targetVersion ? `Rolled back to v${targetVersion} from Desktop` : 'Rolled back to previous version from Desktop'
      })
      if (res.ok) {
        toast.push({
          kind: 'success',
          title: targetVersion
            ? (zh ? `已回滚至 v${targetVersion}` : `Rolled back to v${targetVersion}`)
            : (zh ? '已回滚至上一版本' : 'Rolled back to previous version')
        })
        closeRevisions()
        await loadMemories()
      } else {
        toast.push({ kind: 'error', title: t('memories.toast.actionFailed'), description: res.error })
      }
    } finally {
      setBusyMemoryId(null)
    }
  }

  const handleDelete = async (memory: TboatMemoryItem) => {
    if (!window.tboat?.enterprise || !mayOwnOrAdmin(memory)) return
    setBusyMemoryId(memory.id)
    try {
      const res = await window.tboat.enterprise.deleteMemory(memory.id)
      if (res.ok) {
        toast.push({ kind: 'info', title: t('memories.toast.deleted') })
        closeRevisions()
        await Promise.all([loadMemories(), onRefreshAutoMemories()])
      } else {
        toast.push({ kind: 'error', title: t('memories.toast.actionFailed'), description: res.error })
      }
    } finally {
      setBusyMemoryId(null)
    }
  }

  const handleWithdrawAuto = async (auditId: string, action: 'delete' | 'make_private') => {
    if (!window.tboat?.enterprise) return
    setBusyMemoryId(auditId)
    try {
      const res = await window.tboat.enterprise.withdrawAutoMemory(auditId, action)
      if (res.ok) {
        toast.push({
          kind: 'success',
          title: action === 'delete'
            ? (zh ? '已撤回这次采集的依据' : 'Captured source withdrawn')
            : (zh ? '这次采集已转为私有' : 'Captured source made private')
        })
        await onRefreshAutoMemories()
      } else {
        toast.push({ kind: 'error', title: t('memories.toast.actionFailed'), description: res.error })
      }
    } finally {
      setBusyMemoryId(null)
    }
  }

  const closePersonalDetail = () => {
    setPersonalDetailTarget(null)
    setConfirmDeletePersonal(false)
  }

  const closeRevisions = () => {
    detailId.current++
    setRevisionTarget(null)
    setConfirmDelete(false)
  }

  const openRevisions = useCallback(async (memory: TboatMemoryItem | string) => {
    if (!window.tboat?.enterprise) return
    const id = typeof memory === 'string' ? memory : memory.id
    const requestId = ++detailId.current
    setRevisionTarget(typeof memory === 'string' ? null : memory)
    setConfirmDelete(false)
    setRevisions([])
    setLoadingRevisions(true)
    try {
      const [detail, history] = await Promise.all([
        window.tboat.enterprise.getMemory(id),
        window.tboat.enterprise.getMemoryRevisions(id)
      ])
      if (detailId.current !== requestId) return
      if (!detail.ok || !detail.memory || detail.memory.id !== id || !inAudience(detail.memory)) {
        setRevisionTarget(null)
        toast.push({ kind: 'error', title: t('memories.toast.loadFailed'), description: detail.error })
        await loadMemories()
        return
      }
      setRevisionTarget(detail.memory)
      if (history.ok) setRevisions(history.revisions)
      else toast.push({ kind: 'error', title: t('memories.toast.revisionsFailed'), description: history.error })
    } catch (error) {
      if (detailId.current !== requestId) return
      setRevisionTarget(null)
      toast.push({ kind: 'error', title: t('memories.toast.loadFailed'), description: error instanceof Error ? error.message : '' })
    } finally {
      if (detailId.current === requestId) setLoadingRevisions(false)
    }
  }, [inAudience, loadMemories, t, toast])

  useEffect(() => {
    if (!authState?.authenticated || !teamId || !openMemoryId || openedId.current === openMemoryId) return
    openedId.current = openMemoryId
    void openRevisions(openMemoryId)
  }, [authState?.authenticated, teamId, openMemoryId, openRevisions])

  useEffect(() => window.tboat.enterprise.onNotificationEvent(event => {
    if (event.kind !== 'knowledge_changed' || event.teamId !== teamId || event.resource === 'skill') return
    void loadMemories()
    if (revisionTarget) void openRevisions(revisionTarget.id)
  }), [teamId, loadMemories, revisionTarget, openRevisions])

  const handleCreateMemory = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!window.tboat?.enterprise || !newTitle.trim() || !newContent.trim()) return
    setSavingMemory(true)
    try {
      const tags = newTags
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean)
      const relatedPaths = newPaths
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean)
      const res = await window.tboat.enterprise.upsertMemory({
        ...knowledgePayload(newKnowledge),
        scope: newScope,
        projectId: newScope === 'project' ? newProjectId || null : null,
        departmentId: newScope === 'department' ? newDepartmentId || null : null,
        workspaceBound: newScope !== 'private',
        category: newCategory,
        title: newTitle.trim(),
        ...(newSummary.trim() ? { summary: newSummary.trim() } : {}),
        content: newContent.trim(),
        tags,
        relatedPaths,
        autoExtracted: false,
        sourceType: 'manual'
      })
      if (!res.ok) {
        toast.push({ kind: 'error', title: t('memories.toast.createFailed'), description: res.error })
        return
      }
      if (res.action === 'blocked_secret') {
        toast.push({
          kind: 'warning',
          title: t('memories.toast.blockedSecret'),
          description: res.reason || ''
        })
        return
      }
      const savedScope = res.memory?.scope ?? newScope
      toast.push({
        kind: 'success',
        title: t('memories.toast.saved', { action: t(`memories.scope.${savedScope}`) }),
        description: res.memory?.title ?? newTitle.trim()
      })
      setShowCreateModal(false)
      setNewTitle('')
      setNewSummary('')
      setNewContent('')
      setNewTags('')
      setNewPaths('')
      setNewKnowledge(knowledgeDraft())
      clearFilters()
      if (shared && savedScope === 'private') {
        onOpenPersonal()
        return
      }
      setActiveTab(shared ? savedScope : 'private')
      if (savedScope === 'project') setSelectedProjectId(res.memory?.projectId ?? newProjectId)
      if (savedScope === 'department') setSelectedDepartmentId(res.memory?.departmentId ?? newDepartmentId)
    } finally {
      setSavingMemory(false)
    }
  }

  const openEditModal = (memory: TboatMemoryItem) => {
    setEditTarget(memory)
    setEditReason('')
    setMarkStale(false)
    setEditProjectId('')
    setEditKnowledge(knowledgeDraft(memory))
    setEditTitle(memory.title)
    setEditSummary(memory.summary || '')
    setEditContent(memory.content)
    setEditCategory(memory.category)
    setEditTags(memory.tags.join(', '))
    setEditPaths(memory.relatedPaths.join(', '))
  }

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!editTarget || !window.tboat?.enterprise || !editTitle.trim() || !editContent.trim()) return
    setSavingEdit(true)
    try {
      const tags = editTags
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean)
      const relatedPaths = editPaths
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean)
      const res = await window.tboat.enterprise.updateMemory(editTarget.id, {
        ...knowledgePayload(editKnowledge),
        ...(editProjectId ? { scope: 'project', projectId: editProjectId, departmentId: null } : {}),
        ...(resolving ? { status: 'active', clearConflict: true } : markStale ? { status: 'stale' } : {}),
        expectedVersion: editTarget.version,
        title: editTitle.trim(),
        ...(editSummary.trim()
          ? { summary: editSummary.trim() }
          : editTarget.summary
            ? { summary: '' }
            : {}),
        content: editContent.trim(),
        category: editCategory,
        tags,
        relatedPaths,
        changeReason: editReason.trim() || (zh ? '人工纠正' : 'Manual correction')
      })
      if (res.ok) {
        toast.push({ kind: 'success', title: t('memories.toast.updated') })
        setEditTarget(null)
        await loadMemories()
      } else {
        toast.push({
          kind: 'error',
          title: t('memories.toast.updateFailed'),
          description: res.error || ''
        })
      }
    } finally {
      setSavingEdit(false)
    }
  }

  const displayedMemories = useMemo(() => memories.filter(inAudience), [memories, inAudience])

  const graphMemories = useMemo<GraphMemoryInput[]>(() => {
    if (!shared) {
      return personalMemories.map((pm) => ({
        id: pm.id,
        title: pm.title,
        summary: pm.summary ?? null,
        content: pm.content,
        scope: 'personal',
        tags: pm.tags ?? [],
        domains: [],
        status: 'active',
        conflictNote: null,
        updatedAt: pm.updatedAt,
        isPersonal: true
      }))
    }
    const primary = new Map(projects.map(p => [p.id, p.primaryDepartmentId]))
    const catalogDomains = new Map(knowledgeCatalog?.domains.map(domain => [domain.name, domain]))
    const projectDepartments = (id: string, domains: string[]) => {
      const ids = new Set<string>()
      const departmentId = primary.get(id)
      if (departmentId) ids.add(departmentId)
      for (const label of domains) {
        const domain = catalogDomains.get(label)
        if (domain?.projectIds.includes(id)) domain.departmentIds.forEach(d => ids.add(d))
      }
      return departments.filter(d => ids.has(d.id))
    }
    return displayedMemories.map((m) => {
      const domains = (m.domains ?? []).map(resolveDomain)
      return {
        id: m.id,
        title: m.title,
        summary: m.summary ?? null,
        content: m.content,
        scope: m.scope === 'private' ? 'personal' : m.scope,
        projectId: m.projectId ?? null,
        projectName: m.projectId ? projectNameById.get(m.projectId) ?? null : null,
        departmentId: m.departmentId ?? null,
        departmentName: m.departmentId ? deptNameById.get(m.departmentId) ?? null : null,
        tags: m.tags ?? [],
        domains,
        projectDepartments: m.projectId ? projectDepartments(m.projectId, domains) : undefined,
        status: m.status,
        conflictNote: m.conflictNote?.claim ?? null,
        updatedAt: m.updatedAt,
        isPersonal: false
      }
    })
  }, [shared, personalMemories, displayedMemories, projects, departments, knowledgeCatalog, resolveDomain, projectNameById, deptNameById])

  const graphLabels = useMemo<MemoryNetworkLabels>(
    () => ({
      hint: t('memories.graph.hint'),
      resetView: t('memories.graph.resetView'),
      zoomIn: t('memories.graph.zoomIn'),
      zoomOut: t('memories.graph.zoomOut'),
      sharedTopics: t('memories.graph.sharedTopics'),
      backToOverview: t('memories.graph.backToOverview'),
      clustersCount: t('memories.graph.clustersCount'),
      related: t('memories.graph.related'),
      tagLabel: t('memories.graph.tagLabel'),
      memoryLabel: t('knowledge.library.memory'),
      close: t('common.close'),
      noResults: t('memories.empty.searchTitle'),
      emptyTitle: t('memories.graph.emptyTitle'),
      emptyDesc: t('memories.graph.emptyDesc'),
      topicLabel: t('memories.graph.topicLabel'),
      scopeCompany: t('memories.graph.scopeCompany'),
      scopeDepartment: t('memories.graph.scopeDepartment'),
      scopeProject: t('memories.graph.scopeProject'),
      scopePersonal: t('memories.graph.scopePersonal'),
      untagged: t('memories.graph.untagged'),
      allSummariesTitle: t('memories.graph.allSummariesTitle'),
      openDetail: t('memories.graph.openDetail'),
      memoriesCount: t('memories.graph.memoriesCount')
    }),
    [t]
  )

  const handleSelectGraphMemory = useCallback(
    (memoryId: string) => {
      if (!shared) {
        const found = personalMemories.find((pm) => pm.id === memoryId)
        if (found) {
          setConfirmDeletePersonal(false)
          setPersonalDetailTarget(found)
        }
        return
      }
      const found = displayedMemories.find((m) => m.id === memoryId)
      void openRevisions(found ?? memoryId)
    },
    [shared, personalMemories, displayedMemories, openRevisions]
  )
  const addAction = (memory: TboatMemoryItem) => {
    const now = Date.now()
    if (memory.status !== 'active' || memory.referenceOnly ||
      (memory.validFrom && Date.parse(memory.validFrom) > now) ||
      (memory.validUntil && Date.parse(memory.validUntil) <= now)) return null
    const sameProject = memory.scope !== 'project' || (!!currentProjectId && memory.projectId === currentProjectId)
    return <AddToDraft kind="memory" disabledReason={sameProject ? undefined : t('knowledge.library.needProject')}
      onAdd={onAddMemory && sameProject ? () => onAddMemory({
        kind: 'memory', id: memory.id,
        label: t('composer.mention.memoryPrefix', { title: memory.title }) + ' · v' + memory.version,
        content: memory.content
      }) : undefined} />
  }
  const advancedCount = [categoryFilter !== 'all', sourceTypeFilter !== 'all', includeStale].filter(Boolean).length
  const hasFilters = advancedCount > 0 || !!filters.query || (isGraphView && !!searchQuery.trim()) || !!filters.domain ||
    (activeTab === 'project' && !!selectedProjectId) || (activeTab === 'department' && !!selectedDepartmentId)

  if (shared && (!authState?.authenticated || !teamId)) {
    return (
      <div className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-rail)]">
        <header
          className={`tboat-hull-header titlebar-drag flex h-[var(--chrome-header-h)] shrink-0 items-center border-b-0 bg-[var(--bg-rail)] pr-4 ${
            isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-4'
          }`}
        >
          <span className="font-display text-body font-semibold tracking-[-0.02em] text-[var(--ink-primary)]">
            {t('memories.title')}
          </span>
        </header>
        <div className="tboat-sheet relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <InkStage>
            <div className="ink-access-copy flex max-w-[460px] flex-col items-center text-center">
              <div className="mb-5 flex size-14 items-center justify-center rounded-2xl border border-[var(--border-control)] bg-[var(--bg-elevated)] text-[var(--accent-ink)] shadow-md">
                <EnterpriseHubIcon size={23} />
              </div>
              <h1 className="font-display text-display font-semibold tracking-[-0.03em] text-[var(--ink-primary)]">
                {t('memories.signedOut.title')}
              </h1>
              <p className="mt-2.5 max-w-[44ch] text-body leading-relaxed text-[var(--ink-secondary)]">
                {t('memories.signedOut.description')}
              </p>
              <button
                type="button"
                onClick={onOpenEnterpriseModal}
                className="studio-press studio-primary mt-6 inline-flex h-10 items-center gap-2 rounded-xl px-5 text-body-sm font-medium"
              >
                <Building2 strokeWidth={1.55} className="size-4" />
                {t('memories.signedOut.cta')}
              </button>
            </div>
          </InkStage>
        </div>
      </div>
    )
  }

  if (shared && !teamMemoryAccess.enabled) {
    return (
      <div className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-rail)]">
        <header
          className={`tboat-hull-header titlebar-drag flex h-[var(--chrome-header-h)] shrink-0 items-center justify-between gap-3 border-b-0 bg-[var(--bg-rail)] pr-4 ${
            isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-4'
          }`}
        >
          {navigation()}
        </header>
        <div className="tboat-sheet relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <FeatureUnavailableCard
            access={teamMemoryAccess}
            authState={authState}
            onRetryConnection={onRetryConnection}
            onBackToLocalChat={onBackToLocalChat}
            secondaryAction={{
              label: t('enterprise.capability.openPersonalAction'),
              onClick: onOpenPersonal
            }}
          />
        </div>
      </div>
    )
  }

  const scopeTabs: Array<{ id: MemoryTabId; label: string; count?: number }> = shared ? [
    { id: 'all', label: t('composer.mention.tab.all') },
    { id: 'company', label: t('memories.scope.company') },
    { id: 'project', label: t('memories.scope.project') },
    ...(departments.length > 0
      ? [{ id: 'department' as const, label: t('memories.scope.department') }]
      : []),
    { id: 'conflicts', label: t('memories.filter.conflicts') }
  ] : [
    { id: 'private', label: t('memories.scope.private'), count: personalMemories.length },
    ...(authState?.authenticated && teamId && recentAutoMemories.length > 0
      ? [{
          id: 'auto' as const,
          label: t('memories.tab.autoCaptured'),
          count: recentAutoMemories.length
        }]
      : [])
  ]

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-rail)]">
      {/* Unified full-width hull header */}
      <header
        className={`tboat-hull-header titlebar-drag flex h-[var(--chrome-header-h)] shrink-0 items-center justify-between gap-3 border-b-0 bg-[var(--bg-rail)] pr-4 ${
          isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-4'
        }`}
      >
        {navigation(shared && !reviewingConflicts ? {
          query: searchQuery.trim(), domain: domainInput.trim(),
          departmentId: activeTab === 'department' ? selectedDepartmentId : ''
        } : undefined)}

        <div className="titlebar-no-drag flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={(!shared && activeTab !== 'auto' ? loadingPersonal : loading) || syncingIndex}
            title={t('skills.header.refresh')}
            aria-label={t('skills.header.refresh')}
            onClick={() => {
              if (!shared && activeTab !== 'auto') {
                void loadPersonalMemories(effectivePersonalSearch || undefined)
              } else {
                void loadProjects()
                void loadMemories()
              }
            }}
            className="flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw strokeWidth={1.5} className={`size-3.5 ${(!shared && activeTab !== 'auto' ? loadingPersonal : loading) ? 'animate-spin' : ''}`} />
          </button>
          {(!shared || canEdit) && !reviewingConflicts && activeTab !== 'auto' && (
            <button
              type="button"
              onClick={openCreateModal}
              className="studio-action studio-action-accent"
            >
              <Plus strokeWidth={1.5} className="size-3.5" />
              {t('memories.header.newMemory')}
            </button>
          )}
        </div>
      </header>

      {/* Floating inset body sheet */}
      <div className="tboat-sheet flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className={isGraphView ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'min-h-0 flex-1 overflow-y-auto'}>
      <div className={isGraphView ? 'shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-6 pt-3 pb-3' : 'mx-auto max-w-[1088px] px-6 pt-5'}>
        <div className={`flex flex-wrap items-center justify-between gap-2 ${isGraphView ? 'pb-2' : 'border-b border-[var(--border-hairline)]'}`}>
          <div className="collection-tabs flex flex-wrap items-center gap-1">
            {scopeTabs.map((tab) => {
              const active = activeTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setActiveTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-caption font-medium transition-colors ${
                    active
                      ? 'bg-[var(--accent)] text-[var(--accent-fg)]'
                      : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  {tab.id === 'all' && <Layers strokeWidth={1.5} className="size-3.5" />}
                  {tab.id === 'conflicts' && <AlertTriangle strokeWidth={1.5} className="size-3.5" />}
                  {tab.id === 'private' && <Lock strokeWidth={1.5} className="size-3.5" />}
                  {tab.id === 'project' && <FolderGit2 strokeWidth={1.5} className="size-3.5" />}
                  {tab.id === 'department' && <Users strokeWidth={1.5} className="size-3.5" />}
                  {tab.id === 'company' && <Building2 strokeWidth={1.5} className="size-3.5" />}
                  {tab.id === 'auto' && <Sparkles strokeWidth={1.5} className="size-3.5" />}
                  <span>{tab.label}</span>
                  {typeof tab.count === 'number' && tab.count > 0 && (
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-micro tabular-nums ${
                        active
                          ? 'bg-[var(--accent-fg)]/18 text-[var(--accent-fg)]'
                          : 'bg-[var(--bg-subtle)] text-[var(--ink-muted)]'
                      }`}
                    >
                      {tab.count}
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!shared && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-0.5 text-micro font-medium text-[var(--ink-secondary)]">
                <HardDrive strokeWidth={1.5} className="size-3 text-[var(--accent-ink)]" />
                {zh ? '仅存本机 · 不上传服务器' : 'Local only · never uploaded'}
              </span>
            )}
            {activeTab === 'project' && projects.length > 0 && (
              <StudioSelect
                value={selectedProjectId}
                className="w-[180px]"
                options={[
                  { value: '', label: t('memories.filter.allProjects') },
                  ...projects.map((p) => ({
                    value: p.id,
                    label: p.name
                  }))
                ]}
                onChange={(v) => setSelectedProjectId(v)}
              />
            )}
            {supportsGraphView && (
              <div
                role="group"
                aria-label={t('memories.graph.viewGraph')}
                className="inline-flex items-center rounded-lg border border-[var(--border-control)] bg-[var(--bg-recessed)] p-0.5"
              >
                <button
                  type="button"
                  aria-pressed={viewMode === 'graph'}
                  onClick={() => setViewMode('graph')}
                  className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-caption font-medium transition-colors ${
                    viewMode === 'graph'
                      ? 'bg-[var(--bg-elevated)] text-[var(--ink-primary)] shadow-[var(--elev-xs)]'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  <Network strokeWidth={1.5} className="size-3.5" />
                  <span>{t('memories.graph.viewGraph')}</span>
                </button>
                <button
                  type="button"
                  aria-pressed={viewMode === 'list'}
                  onClick={() => setViewMode('list')}
                  className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-caption font-medium transition-colors ${
                    viewMode === 'list'
                      ? 'bg-[var(--bg-elevated)] text-[var(--ink-primary)] shadow-[var(--elev-xs)]'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  <List strokeWidth={1.5} className="size-3.5" />
                  <span>{t('memories.graph.viewList')}</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {shared && activeTab !== 'auto' && !reviewingConflicts && (
          <form
            className={isGraphView ? 'mt-2.5 space-y-2' : 'mt-5 space-y-3'}
            onSubmit={(e) => {
              e.preventDefault()
              filterByDomain(domainInput.trim())
            }}
          >
            {(activeTab === 'all' || activeTab === 'department') && (
              <KnowledgeFilters
                catalog={knowledgeCatalog}
                departmentId={activeTab === 'department' ? selectedDepartmentId : ''}
                domain={resolveDomain(filters.domain)}
                onChange={(id, domain) => {
                  if (id) setActiveTab('department')
                  else if (activeTab === 'department' && selectedDepartmentId) setActiveTab('all')
                  setSelectedDepartmentId(id)
                  filterByDomain(domain)
                }}
              />
            )}
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[200px] flex-1">
                <Search strokeWidth={1.5} className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value)
                    if (!e.target.value.trim() && filters.query) setFilters({ ...filters, query: '' })
                  }}
                  aria-label={t('memories.search.placeholder')}
                  placeholder={t('memories.search.placeholder')}
                  className="studio-control w-full rounded-lg py-2 pe-3 ps-9 text-body-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:ring-1 focus:ring-[var(--accent-ring)] focus:outline-none"
                />
              </div>
              <StudioCombobox
                type="search"
                size="sm"
                suggestions={domains}
                ariaLabel={t('memories.filter.domain')}
                placeholder={t('memories.filter.domain')}
                className="w-[152px]"
                value={domainInput}
                maxLength={80}
                onChange={value => {
                  setDomainInput(value)
                  if (!value || domains.includes(value)) filterByDomain(value)
                }}
              />
              <button type="submit" disabled={loading}
                className="studio-press rounded-lg bg-[var(--accent-soft)] px-4 py-2 text-body-sm font-medium text-[var(--accent-ink)] hover:bg-[var(--bg-hover)]">
                {t('memories.search.button')}
              </button>
              <button type="button" onClick={() => setShowFilters(!showFilters)} aria-expanded={showFilters}
                className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-body-sm text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] aria-expanded:bg-[var(--bg-subtle)]">
                <SlidersHorizontal className="size-3.5" />{t('memories.filter.toggle')}
                {advancedCount > 0 && <span className="text-[var(--accent-ink)]">{advancedCount}</span>}
              </button>
              {hasFilters && (
                <button type="button" onClick={clearFilters} className="px-2 text-caption text-[var(--accent-ink)] hover:underline">
                  {t('memories.search.clear')}
                </button>
              )}
            </div>

            {showFilters && (
              <div className="flex flex-wrap items-center gap-3">
                <StudioSelect<TboatMemoryCategory | 'all'>
                  value={categoryFilter}
                  className="w-[144px]"
                  options={CATEGORIES.map((cat) => ({
                    value: cat, label: t(`memories.category.${cat}` as DesktopTranslationKey)
                  }))}
                  onChange={setCategoryFilter}
                />
                <StudioSelect<TboatMemorySourceType | 'all'>
                  value={sourceTypeFilter}
                  className="w-[152px]"
                  options={SOURCE_TYPES.filter(src => !shared || src !== 'requirement_handoff').map((src) => ({
                    value: src, label: src === 'all' ? t('memories.sourceType.all') : formatSourceTypeLabel(src)
                  }))}
                  onChange={setSourceTypeFilter}
                />
                <StudioCheckbox checked={includeStale} onChange={setIncludeStale} label={t('memories.filter.includeStale')} />
                <button type="button" disabled={syncingIndex} onClick={() => void handleSyncIndexNow()}
                  className="inline-flex items-center gap-1.5 text-caption text-[var(--ink-secondary)] hover:underline">
                  <RefreshCw className={`size-3.5 ${syncingIndex ? 'animate-spin' : ''}`} />{t('memories.header.syncNow')}
                </button>
              </div>
            )}
          </form>
        )}
        {!shared && isGraphView && (
          <div className="relative mt-2.5">
            <Search strokeWidth={1.5} className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-[var(--ink-muted)]" />
            <input
              type="search"
              value={personalSearch}
              onChange={(e) => setPersonalSearch(e.target.value)}
              aria-label={t('memories.search.placeholder')}
              placeholder={zh ? '搜索本机个人偏好与笔记…' : 'Search local personal preferences & notes…'}
              className="studio-control w-full rounded-lg py-1.5 pe-3 ps-9 text-body-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:ring-1 focus:ring-[var(--accent-ring)] focus:outline-none"
            />
          </div>
        )}
      </div>

      {/* Main Content: Knowledge network or scrollable list */}
      {isGraphView ? (
        <div className="relative min-h-0 flex-1 overflow-hidden bg-[var(--bg-canvas)]">
          {(shared ? loading : loadingPersonal) && graphMemories.length === 0 ? (
            <div className="flex h-full items-center justify-center gap-2 text-body-sm text-[var(--ink-muted)]">
              <Loader2 strokeWidth={1.5} className="size-4 animate-spin" />
              {t('memories.loading')}
            </div>
          ) : shared && loadFailed && graphMemories.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <p className="text-body-sm text-[var(--ink-secondary)]">{t('memories.toast.loadFailed')}</p>
              <button
                type="button"
                onClick={() => void loadMemories()}
                className="studio-action studio-control px-3"
              >
                <RefreshCw strokeWidth={1.5} className="size-3.5" />
                {t('skills.header.refresh')}
              </button>
            </div>
          ) : (
            <React.Suspense
              fallback={
                <div className="flex h-full items-center justify-center gap-2 text-body-sm text-[var(--ink-muted)]">
                  <Loader2 strokeWidth={1.5} className="size-4 animate-spin" />
                  {t('memories.graph.loading')}
                </div>
              }
            >
              <MemoryNetwork
                memories={graphMemories}
                overlayOpen={!!(showCreateModal || editTarget || showPersonalModal || sharePersonalTarget)}
                onCloseDetail={personalDetailTarget ? closePersonalDetail : revisionTarget ? closeRevisions : undefined}
                searchQuery={shared ? searchQuery : personalSearch}
                onSelectMemory={handleSelectGraphMemory}
                labels={graphLabels}
              />
            </React.Suspense>
          )}
        </div>
      ) : (
      <div className="px-6 py-5">
        <div className="mx-auto max-w-[1040px] space-y-3">
          {!shared && activeTab !== 'auto' ? (
            <div className="space-y-4">
              <div className="relative">
                <Search strokeWidth={1.5} className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                <input
                  type="search"
                  value={personalSearch}
                  onChange={(e) => setPersonalSearch(e.target.value)}
                  aria-label={t('memories.search.placeholder')}
                  placeholder={zh ? '搜索本机个人偏好与笔记…' : 'Search local personal preferences & notes…'}
                  className="studio-control w-full rounded-lg py-2 pe-3 ps-9 text-body-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:ring-1 focus:ring-[var(--accent-ring)] focus:outline-none"
                />
              </div>
              {loadingPersonal ? (
                <div className="flex items-center justify-center gap-2 py-16 text-body-sm text-[var(--ink-muted)]">
                  <Loader2 strokeWidth={1.5} className="size-4 animate-spin" />
                  {t('memories.loading')}
                </div>
              ) : personalMemories.length === 0 ? (
                <div className="py-16 text-center">
                  <HardDrive className="mx-auto size-6 text-[var(--accent-ink)]" strokeWidth={1.5} />
                  <h2 className="mt-3 font-display text-title font-semibold text-[var(--ink-primary)]">
                    {personalSearch.trim()
                      ? t('memories.empty.searchTitle')
                      : (zh ? '暂无本机个人记忆' : 'No local personal memories yet')}
                  </h2>
                  <p className="mx-auto mt-2 max-w-[46ch] text-body-sm text-[var(--ink-secondary)]">
                    {zh
                      ? '个人偏好与习惯 100% 存储在你的本机磁盘，0 字节上传企业服务器；个人空间、企业空间与离线时均一致可用。'
                      : 'Personal preferences stay 100% on this device with zero bytes uploaded to enterprise servers. Works in Personal Space, Enterprise Space, and offline.'}
                  </p>
                  {!personalSearch.trim() && (
                    <button
                      type="button"
                      onClick={openCreateModal}
                      className="studio-press studio-primary mt-5 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-body-sm"
                    >
                      <Plus strokeWidth={1.5} className="size-3.5" />
                      {t('memories.header.newMemory')}
                    </button>
                  )}
                </div>
              ) : (
                personalMemories.map((pm) => (
                  <div
                    key={pm.id}
                    className="memory-entry space-y-2 border-b border-[var(--border-hairline)] py-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-[1_1_300px] space-y-1 [overflow-wrap:anywhere]">
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                          <h3 className="text-body-sm font-semibold text-[var(--ink-primary)]">
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmDeletePersonal(false)
                                setPersonalDetailTarget(pm)
                              }}
                              className="text-start hover:underline"
                            >
                              {pm.title}
                            </button>
                          </h3>
                          {pm.summary && pm.summary !== pm.title && (
                            <span className="studio-meta text-[var(--accent-ink)]">
                              {pm.summary}
                            </span>
                          )}
                          <span className="studio-meta text-[var(--ink-secondary)]">
                            <HardDrive strokeWidth={1.5} className="size-2.5" />
                            {zh ? '仅存本机' : 'Local only'}
                          </span>
                          <span className="inline-flex items-center gap-1 text-micro text-[var(--ink-muted)]">
                            <Clock strokeWidth={1.5} className="size-3" />
                            {formatRelativeTime(pm.updatedAt)}
                          </span>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2.5 text-caption">
                        {onAddMemory && (
                          <AddToDraft
                            kind="memory"
                            onAdd={() =>
                              onAddMemory({
                                kind: 'memory',
                                id: pm.id,
                                label: t('composer.mention.memoryPrefix', { title: pm.title }),
                                content: pm.content
                              })
                            }
                          />
                        )}
                        {authState?.authenticated && teamId && canEdit && (
                          <button
                            type="button"
                            onClick={() => openSharePersonalModal(pm)}
                            className="inline-flex items-center gap-1 text-caption text-[var(--accent-ink)] hover:underline"
                          >
                            <Share2 strokeWidth={1.5} className="size-3.5" />
                            {zh ? '复制分享到团队' : 'Share copy to team'}
                          </button>
                        )}
                        {((pm.version ?? 1) > 1 || pm.updatedAt !== pm.createdAt) && (
                          <button
                            type="button"
                            disabled={busyMemoryId === pm.id}
                            onClick={() => void handleRollbackPersonalMemory(pm)}
                            className="inline-flex items-center gap-1 text-caption text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:underline disabled:opacity-50"
                          >
                            <RotateCcw strokeWidth={1.5} className="size-3.5" />
                            {zh ? '回滚上一版' : 'Rollback'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => openPersonalEditModal(pm)}
                          className="inline-flex items-center gap-1 text-caption text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:underline"
                        >
                          <Pencil strokeWidth={1.5} className="size-3.5" />
                          {t('memories.action.edit')}
                        </button>
                        <button
                          type="button"
                          disabled={busyMemoryId === pm.id}
                          onClick={() => void handleDeletePersonalMemory(pm.id)}
                          className="inline-flex items-center gap-1 text-caption text-[var(--ink-muted)] hover:text-rose-600"
                        >
                          <Trash2 strokeWidth={1.5} className="size-3.5" />
                          {t('memories.action.delete')}
                        </button>
                      </div>
                    </div>
                    <div className="text-body-sm text-[var(--ink-primary)] [overflow-wrap:anywhere]">
                      <RichMarkdown content={pm.content} compact />
                    </div>
                    {pm.tags.length > 0 && (
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        {pm.tags.map((tag) => (
                          <span key={tag} className="studio-meta [overflow-wrap:anywhere]">
                            <Tag strokeWidth={1.5} className="size-2.5" />
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          ) : activeTab === 'auto' ? (
            <>
              <div className="text-caption leading-relaxed text-[var(--ink-secondary)]">
                {t('memories.autoFeed.description')}
              </div>

              {recentAutoMemories.length === 0 ? (
                <div className="py-16 text-center">
                  <Sparkles strokeWidth={1.5} className="mx-auto mb-2.5 size-7 text-[var(--ink-muted)]/60" />
                  <div className="text-body font-medium text-[var(--ink-primary)]">
                    {t('memories.autoFeed.emptyTitle')}
                  </div>
                  <p className="mt-1 text-caption text-[var(--ink-muted)]">
                    {t('memories.autoFeed.emptyDesc')}
                  </p>
                </div>
              ) : (
                recentAutoMemories.map((entry) => {
                  const busy = busyMemoryId === entry.id
                  return (
                    <div
                      key={entry.id}
                      className={`memory-entry border-b py-4 transition-colors ${
                        entry.blocked
                          ? 'border-amber-500/35'
                          : entry.withdrawn
                            ? 'border-[var(--border-hairline)] opacity-60'
                            : 'border-[var(--border-hairline)]'
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                            <span className="text-body-sm font-semibold text-[var(--ink-primary)]">
                              {entry.title}
                            </span>
                            <span
                              className={`studio-meta font-medium ${scopeTextColor(entry.scope)}`}
                            >
                              {t(`memories.scope.${entry.scope}` as DesktopTranslationKey)}
                            </span>
                            <span className="studio-meta">
                              {formatSourceTypeLabel(entry.sourceType)}
                            </span>
                            <span
                              className={`studio-meta font-medium ${
                                entry.blocked
                                  ? 'text-amber-700 dark:text-amber-400'
                                  : 'text-emerald-700 dark:text-emerald-400'
                              }`}
                            >
                              {entry.action}
                            </span>
                          </div>
                          {entry.reason && (
                            <p className="text-caption text-[var(--ink-secondary)]">{entry.reason}</p>
                          )}
                          <div className="flex flex-wrap items-center gap-2 text-micro text-[var(--ink-muted)]">
                            <span>{formatRelativeTime(entry.capturedAt)}</span>
                            {entry.filePath && (
                              <span className="truncate font-mono">{entry.filePath}</span>
                            )}
                          </div>
                        </div>

                        {!entry.blocked && !entry.withdrawn && !entry.privatized && entry.memoryId && entry.evidenceId && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            {entry.scope !== 'private' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleWithdrawAuto(entry.id, 'make_private')}
                                className="studio-action"
                              >
                                <Lock strokeWidth={1.5} className="size-3" />
                                {zh ? '仅自己保留' : 'Keep a private copy'}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleWithdrawAuto(entry.id, 'delete')}
                              className="studio-action studio-action-danger"
                            >
                              <Trash2 strokeWidth={1.5} className="size-3" />
                              {zh ? '撤回这次采集' : 'Withdraw this source'}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })
              )}
            </>
          ) : loading ? (
            <div className="flex items-center justify-center gap-2 py-16 text-body-sm text-[var(--ink-muted)]">
              <Loader2 strokeWidth={1.5} className="size-4 animate-spin" />
              {t('memories.loading')}
            </div>
          ) : loadFailed ? (
            <div className="py-16 text-center text-body-sm text-[var(--ink-secondary)]">
              {t(!reviewingConflicts && filters.query ? 'memories.toast.searchFailed' : 'memories.toast.loadFailed')}
              <button type="button" onClick={() => void loadMemories()} className="ms-3 text-[var(--accent-ink)] underline">
                {t('skills.header.refresh')}
              </button>
            </div>
          ) : reviewingConflicts && displayedMemories.length === 0 ? (
            <div className="py-16 text-center text-body-sm text-[var(--ink-secondary)]">
              <CheckCircle2 className="mx-auto mb-3 size-6 text-[var(--accent-ink)]" strokeWidth={1.5} />
              {t('memories.empty.conflicts')}
            </div>
          ) : displayedMemories.length === 0 ? (
            <div className="py-16 text-center">
              <BookOpen className="mx-auto size-6 text-[var(--accent-ink)]" strokeWidth={1.5} />
              <h2 className="mt-3 font-display text-title font-semibold text-[var(--ink-primary)]">
                {t(hasFilters ? 'memories.empty.searchTitle' : 'memories.empty.title')}
              </h2>
              {hasFilters ? (
                <p className="mt-2 text-body-sm text-[var(--ink-secondary)]">{t('memories.empty.description')}</p>
              ) : shared && activeTab === 'project' && projects.length === 0 ? (
                <p className="mx-auto mt-2 max-w-md text-body-sm text-[var(--ink-secondary)]">
                  {zh
                    ? '暂无已登记的 Git 项目。打开任意带 Git 远程地址的代码仓库开始对话后会自动登记项目；管理员也可在管理后台登记。'
                    : 'No registered Git projects yet. Opening any Git repository with a remote in a chat registers it automatically, or an admin can register projects in Admin Console.'}
                </p>
              ) : shared ? (
                <button type="button" className="mt-2 text-body-sm text-[var(--accent-ink)] hover:underline" onClick={onOpenPersonal}>
                  {zh ? '查看个人记忆' : 'View personal memories'}
                </button>
              ) : (
                <p className="mt-2 text-body-sm text-[var(--ink-secondary)]">{t('memories.empty.example')}</p>
              )}
            </div>
          ) : (
            <>
              {displayedMemories.map((memory) => {
                const conflict = memory.status === 'conflicted' || Boolean(memory.conflictNote)
                const expired = Boolean(memory.validUntil && Date.parse(memory.validUntil) <= Date.now())
                const projectName = memory.projectId
                  ? (projectNameById.get(memory.projectId) ?? (memory.scope === 'project' ? memory.projectId.slice(0, 8) : null))
                  : null
                const deptName = memory.departmentId ? deptNameById.get(memory.departmentId) : null

                return (
                  <div
                    key={memory.id}
                    className={`memory-entry space-y-2.5 border-b py-4 ${
                      memory.status === 'stale' || expired
                        ? 'border-amber-500/35'
                        : 'border-[var(--border-hairline)]'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-[1_1_300px] space-y-1 [overflow-wrap:anywhere]">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          <h3 className="text-body-sm font-semibold text-[var(--ink-primary)]">
                            <button type="button" onClick={() => void openRevisions(memory)} className="text-start hover:underline">
                              {memory.title}
                            </button>
                          </h3>
                          {memory.summary && memory.summary !== memory.title && (
                            <span className="studio-meta text-[var(--accent-ink)]">
                              {memory.summary}
                            </span>
                          )}
                          {memory.audienceSessionId ? (
                            <span className="studio-meta text-[var(--ink-secondary)]">
                              <Lock className="size-3" />{zh ? '仅群内可见' : 'Group only'}
                            </span>
                          ) : (
                            <span
                              className={`studio-meta font-medium ${scopeTextColor(memory.scope)}`}
                            >
                              {t(`memories.scope.${memory.scope}` as DesktopTranslationKey)}
                            </span>
                          )}
                          <span className="studio-meta">
                            {t(`memories.category.${memory.category}` as DesktopTranslationKey)}
                          </span>
                          {projectName && (
                            <span className="studio-meta">
                              <FolderGit2 strokeWidth={1.5} className="size-2.5" />
                              {projectName}
                            </span>
                          )}
                          {deptName && (
                            <span className="studio-meta">
                              <Users strokeWidth={1.5} className="size-2.5" />
                              {deptName}
                            </span>
                          )}
                          {memory.locked && (
                            <span className="studio-meta font-medium text-[var(--accent-ink)]">
                              <Lock strokeWidth={1.5} className="size-2.5" />
                              {zh ? '官方锁定' : 'Locked'}
                            </span>
                          )}
                          {memory.sourceType === 'auto_promoted' ? (
                            <span className="studio-meta text-[var(--accent-ink)]">
                              <Sparkles strokeWidth={1.5} className="size-2.5" />
                              {t('memories.badge.autoPromoted')}
                            </span>
                          ) : (
                            <span className="studio-meta">
                              {formatSourceTypeLabel(memory.sourceType)}
                            </span>
                          )}
                          {memory.status === 'stale' && (
                            <span className="studio-meta font-medium text-amber-700 dark:text-amber-400">
                              <AlertTriangle strokeWidth={1.5} className="size-2.5" />
                              {t('memories.badge.stale')}
                            </span>
                          )}
                          {memory.validUntil && (
                            <span className={`studio-meta ${expired ? 'font-medium text-amber-700 dark:text-amber-400' : ''}`}>
                              <Clock strokeWidth={1.5} className="size-2.5" />
                              {expired
                                ? (zh ? `已过期 (${memory.validUntil.slice(0, 10)})` : `Expired (${memory.validUntil.slice(0, 10)})`)
                                : (zh ? `有效期至 ${memory.validUntil.slice(0, 10)}` : `Valid until ${memory.validUntil.slice(0, 10)}`)}
                            </span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2.5 text-micro text-[var(--ink-muted)]">
                          {memory.factKind && <span>{factLabel(memory.factKind, zh)}</span>}
                          {memory.parentMemoryId && <span>{zh ? '例外规则' : 'Exception'}</span>}
                          <span>v{memory.version}</span>
                          <span className="inline-flex items-center gap-1">
                            <Clock strokeWidth={1.5} className="size-3" />
                            {formatRelativeTime(memory.updatedAt)}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-3">
                        {addAction(memory)}
                        {mayChange(memory) && (
                          <button type="button" onClick={() => openEditModal(memory)}
                            className="inline-flex items-center gap-1 text-caption text-[var(--accent-ink)] hover:underline">
                            <Pencil strokeWidth={1.5} className="size-3.5" />
                            {t('memories.action.edit')}
                          </button>
                        )}
                        <button type="button" onClick={() => void openRevisions(memory)}
                          className="inline-flex items-center gap-1 text-caption text-[var(--ink-secondary)] hover:underline">
                          <History strokeWidth={1.5} className="size-3.5" />
                          {zh ? '出处与历史' : 'Sources & history'}
                        </button>
                      </div>
                    </div>

                    {conflict && (
                      <div className="space-y-1.5 rounded-lg bg-amber-500/10 px-3 py-2 text-caption text-amber-800 dark:text-amber-300">
                        <div className="flex flex-wrap items-center gap-2">
                          <AlertTriangle className="size-4 shrink-0" />
                          <span className="font-medium">
                            {zh ? '待核实口径' : 'Disputed statement'}
                            {memory.conflictNote?.authorName ? ` · ${memory.conflictNote.authorName}` : ''}
                          </span>
                          <div className="ml-auto flex flex-wrap items-center gap-2">
                            {mayChange(memory) && (
                              <>
                                <button
                                  type="button"
                                  disabled={busyMemoryId === memory.id}
                                  onClick={() => void handleClearConflict(memory)}
                                  className="font-medium underline underline-offset-2 hover:opacity-80"
                                >
                                  {zh ? '采纳原版' : 'Accept current'}
                                </button>
                                {memory.version > 1 && (
                                  <button
                                    type="button"
                                    disabled={busyMemoryId === memory.id}
                                    onClick={() => void handleRollbackMemory(memory, memory.version - 1)}
                                    className="font-medium underline underline-offset-2 hover:opacity-80"
                                  >
                                    {zh ? '回滚上一版' : 'Rollback prev'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => openEditModal(memory)}
                                  className="font-medium underline underline-offset-2 hover:opacity-80"
                                >
                                  {zh ? '编辑定稿' : 'Edit & resolve'}
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                        {memory.conflictNote?.claim && (
                          <p className="pl-6 text-caption text-amber-900/90 dark:text-amber-200/90">
                            {memory.conflictNote.claim}
                            {memory.conflictNote.reason ? ` (${memory.conflictNote.reason})` : ''}
                          </p>
                        )}
                      </div>
                    )}
                    <div className="line-clamp-3 text-body-sm text-[var(--ink-primary)] [overflow-wrap:anywhere]">
                      <RichMarkdown content={memory.content} compact />
                    </div>
                    <MemoryContext item={memory} />

                    {(memory.relatedPaths.length > 0 || memory.tags.length > 0 || !!memory.domains?.length) && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1">
                        {memory.domains?.map((domain) => reviewingConflicts ? (
                          <span key={domain} className="text-caption text-[var(--ink-secondary)]">{domain}</span>
                        ) : (
                          <button key={domain} type="button" onClick={() => filterByDomain(domain)} className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-caption text-[var(--accent-ink)] hover:underline [overflow-wrap:anywhere]">
                            <Layers className="size-3" />{domain}
                          </button>
                        ))}
                        {memory.relatedPaths.map((p) => (
                          <span
                            key={p}
                            className="studio-meta font-mono [overflow-wrap:anywhere]"
                          >
                            <FileCode2 strokeWidth={1.5} className="size-2.5 text-[var(--ink-muted)]" />
                            {p}
                          </span>
                        ))}
                        {memory.tags.map((tag) => (
                          <button
                            key={tag} type="button" disabled={reviewingConflicts}
                            aria-pressed={filters.query === tag}
                            onClick={() => {
                              const query = filters.query === tag ? '' : tag
                              setSearchQuery(query)
                              setFilters({ query, domain: domainInput.trim() })
                            }}
                            className="studio-meta enabled:hover:underline aria-pressed:text-[var(--accent-ink)] [overflow-wrap:anywhere]"
                          >
                            <Tag strokeWidth={1.5} className="size-2.5" />
                            {tag}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </>
          )}
        </div>
      </div>
      )}
      </div>
      </div>

      {/* Personal Memory Detail Drawer (read-first, matching enterprise drawer) */}
      <MotionDrawer
        open={Boolean(personalDetailTarget)}
        onClose={closePersonalDetail}
        panelClassName="w-full max-w-[520px] bg-[var(--bg-elevated)] border-l border-[var(--border-hairline)] flex flex-col h-full"
      >
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="min-w-0">
            <h3 className="truncate text-title-sm font-semibold text-[var(--ink-primary)]">
              {zh ? '记忆详情' : 'Memory details'}
            </h3>
            {personalDetailTarget && (
              <p className="truncate text-caption text-[var(--ink-muted)]">
                {personalDetailTarget.title}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={closePersonalDetail}
            className="rounded-lg p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]"
          >
            <X strokeWidth={1.5} className="size-4" />
          </button>
        </div>
        {personalDetailTarget && (
          <div className="min-h-0 flex-1 overflow-y-auto p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-caption text-[var(--ink-muted)]">
                <span className="studio-meta text-[var(--ink-secondary)]">
                  <HardDrive strokeWidth={1.5} className="size-3 text-[var(--accent-ink)]" />
                  {zh ? '仅存本机' : 'Local only'}
                </span>
                {personalDetailTarget.summary && personalDetailTarget.summary !== personalDetailTarget.title && (
                  <span className="studio-meta text-[var(--accent-ink)]">
                    {personalDetailTarget.summary}
                  </span>
                )}
                <span>v{personalDetailTarget.version ?? 1}</span>
                <span className="inline-flex items-center gap-1">
                  <Clock strokeWidth={1.5} className="size-3" />
                  {formatRelativeTime(personalDetailTarget.updatedAt)}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {onAddMemory && (
                  <AddToDraft
                    kind="memory"
                    onAdd={() =>
                      onAddMemory({
                        kind: 'memory',
                        id: personalDetailTarget.id,
                        label: t('composer.mention.memoryPrefix', { title: personalDetailTarget.title }),
                        content: personalDetailTarget.content
                      })
                    }
                  />
                )}
                <button
                  type="button"
                  onClick={() => openPersonalEditModal(personalDetailTarget)}
                  className="studio-press studio-primary shrink-0 rounded-lg px-3 py-1.5 text-caption"
                >
                  {t('memories.action.edit')}
                </button>
              </div>
            </div>

            <div className="text-body-sm text-[var(--ink-primary)] [overflow-wrap:anywhere]">
              <RichMarkdown content={personalDetailTarget.content} compact />
            </div>

            {personalDetailTarget.tags.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-3">
                {personalDetailTarget.tags.map((tag) => (
                  <span key={tag} className="studio-meta [overflow-wrap:anywhere]">
                    <Tag strokeWidth={1.5} className="size-2.5" />
                    {tag}
                  </span>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border-hairline)] pt-3 text-caption text-[var(--ink-secondary)]">
              {authState?.authenticated && teamId && canEdit && (
                <button
                  type="button"
                  onClick={() => openSharePersonalModal(personalDetailTarget)}
                  className="inline-flex items-center gap-1 text-[var(--accent-ink)] hover:underline"
                >
                  <Share2 strokeWidth={1.5} className="size-3.5" />
                  {zh ? '复制分享到团队' : 'Share copy to team'}
                </button>
              )}
              {((personalDetailTarget.version ?? 1) > 1 ||
                personalDetailTarget.updatedAt !== personalDetailTarget.createdAt) && (
                <button
                  type="button"
                  disabled={busyMemoryId === personalDetailTarget.id}
                  onClick={() => void handleRollbackPersonalMemory(personalDetailTarget)}
                  className="inline-flex items-center gap-1 hover:text-[var(--ink-primary)] hover:underline disabled:opacity-50"
                >
                  <RotateCcw strokeWidth={1.5} className="size-3.5" />
                  {zh ? '回滚上一版' : 'Rollback'}
                </button>
              )}
              {confirmDeletePersonal ? (
                <>
                  <button type="button" onClick={() => setConfirmDeletePersonal(false)}>
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    disabled={busyMemoryId === personalDetailTarget.id}
                    onClick={() => void handleDeletePersonalMemory(personalDetailTarget.id)}
                    className="text-rose-600 hover:underline"
                  >
                    {t('projectModal.confirmDelete')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busyMemoryId === personalDetailTarget.id}
                  onClick={() => setConfirmDeletePersonal(true)}
                  className="inline-flex items-center gap-1 hover:text-rose-600"
                >
                  <Trash2 strokeWidth={1.5} className="size-3.5" />
                  {t('memories.action.delete')}
                </button>
              )}
            </div>
          </div>
        )}
      </MotionDrawer>

      {/* Revisions Drawer */}
      <MotionDrawer
        open={Boolean(revisionTarget)}
        onClose={closeRevisions}
        panelClassName="w-full max-w-[520px] bg-[var(--bg-elevated)] border-l border-[var(--border-hairline)] flex flex-col h-full"
      >
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="min-w-0">
            <h3 className="truncate text-title-sm font-semibold text-[var(--ink-primary)]">
              {zh ? '记忆详情' : 'Memory details'}
            </h3>
            {revisionTarget && (
              <p className="truncate text-caption text-[var(--ink-muted)]">
                {revisionTarget.title}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={closeRevisions}
            className="rounded-lg p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]"
          >
            <X strokeWidth={1.5} className="size-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-5 space-y-3">
          {revisionTarget && !loadingRevisions && (
            <>
              <div className="flex items-center justify-between gap-2">
                <h4 className="flex-1 text-body-sm font-semibold text-[var(--ink-primary)]">
                  {revisionTarget.status === 'superseded'
                    ? (zh ? '只读版本' : 'Read-only version')
                    : revisionTarget.status === 'conflicted'
                      ? (zh ? '有争议的结论' : 'Disputed conclusion')
                      : (zh ? '当前记录' : 'Current record')} · v{revisionTarget.version}
                  {revisionTarget.audienceSessionId && (zh ? ' · 仅群内可见' : ' · Group only')}
                </h4>
                {addAction(revisionTarget)}
                {mayChange(revisionTarget) && (
                  <button type="button" className="studio-press studio-primary shrink-0 rounded-lg px-3 py-1.5 text-caption" onClick={() => {
                    closeRevisions()
                    openEditModal(revisionTarget)
                  }}>
                    {revisionTarget.status === 'conflicted' ? (zh ? '解决冲突' : 'Resolve conflict') : t('memories.action.edit')}
                  </button>
                )}
              </div>
              <div className="text-body-sm text-[var(--ink-primary)] [overflow-wrap:anywhere]">
                <RichMarkdown content={revisionTarget.content} compact />
              </div>
              <MemoryContext item={revisionTarget} />
              {revisionTarget.usage && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption tabular-nums text-[var(--ink-secondary)]">
                  <span className="font-medium text-[var(--ink-primary)]">{t('knowledge.library.usage')}</span>
                  <span>{t('knowledge.library.applied')} {revisionTarget.usage.applied}</span>
                  <span>{t('knowledge.library.verified')} {revisionTarget.usage.verified}</span>
                  <span>{t('knowledge.library.corrected')} {revisionTarget.usage.corrected}</span>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-3 text-caption text-[var(--ink-secondary)]">
                {mayChange(revisionTarget) && (
                  <>
                    {mayOwnOrAdmin(revisionTarget) && revisionTarget.status !== 'conflicted' && (
                      <button type="button" disabled={!!busyMemoryId} onClick={() => void handleVerify(revisionTarget)}
                        className="inline-flex items-center gap-1 hover:underline">
                        <CheckCircle2 className="size-3.5" />{t('memories.action.verify')}
                      </button>
                    )}
                    {(revisionTarget.conflictNote || revisionTarget.status === 'conflicted') && (
                      <button type="button" disabled={!!busyMemoryId} onClick={() => void handleClearConflict(revisionTarget)}
                        className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-300 hover:underline">
                        <CheckCircle2 className="size-3.5" />{zh ? '采纳原版清空冲突' : 'Accept & clear conflict'}
                      </button>
                    )}
                    {isAdmin && (
                      <button type="button" disabled={!!busyMemoryId} onClick={() => void handleToggleLock(revisionTarget)}
                        className="inline-flex items-center gap-1 hover:underline">
                        {revisionTarget.locked ? <Unlock className="size-3.5" /> : <Lock className="size-3.5" />}
                        {revisionTarget.locked ? (zh ? '解除锁定' : 'Unlock') : (zh ? '锁定官方制度' : 'Lock policy')}
                      </button>
                    )}
                    {mayOwnOrAdmin(revisionTarget) && !revisionTarget.audienceSessionId && revisionTarget.scope !== 'private' && (
                      <button type="button" disabled={!!busyMemoryId} onClick={() => void handleMoveToLocal(revisionTarget)}
                        className="inline-flex items-center gap-1 hover:underline">
                        <HardDrive className="size-3.5" />{zh ? '转存到本机' : 'Move to local device'}
                      </button>
                    )}
                    {mayOwnOrAdmin(revisionTarget) && (
                      confirmDelete ? (
                        <>
                          <button type="button" onClick={() => setConfirmDelete(false)}>{t('common.cancel')}</button>
                          <button type="button" disabled={!!busyMemoryId} onClick={() => void handleDelete(revisionTarget)}
                            className="text-rose-600">{t('projectModal.confirmDelete')}</button>
                        </>
                      ) : (
                        <button type="button" disabled={!!busyMemoryId} onClick={() => setConfirmDelete(true)}
                          className="inline-flex items-center gap-1 hover:text-rose-600">
                          <Trash2 className="size-3.5" />{t('memories.action.delete')}
                        </button>
                      )
                    )}
                  </>
                )}
              </div>
              {revisionTarget.parentMemoryId && (
                <p className="select-text text-caption text-[var(--ink-secondary)] [overflow-wrap:anywhere]">
                  {zh ? '例外规则，关联记录' : 'Exception to record'} · {revisionTarget.parentMemoryId}
                </p>
              )}
              <h4 className="border-t border-[var(--border-hairline)] pt-3 text-body-sm font-semibold text-[var(--ink-primary)]">{zh ? '事实出处' : 'Sources'}</h4>
              <MemoryEvidence memory={revisionTarget} />
              <h4 className="border-t border-[var(--border-hairline)] pt-3 text-body-sm font-semibold text-[var(--ink-primary)]">{t('memories.revisions.title')}</h4>
            </>
          )}
          {loadingRevisions ? (
            <div className="flex items-center justify-center gap-2 py-12 text-caption text-[var(--ink-muted)]">
              <Loader2 strokeWidth={1.5} className="size-4 animate-spin" />
              {t('memories.loading')}
            </div>
          ) : revisions.length === 0 ? (
            <div className="py-12 text-center text-caption text-[var(--ink-muted)]">
              {t('memories.revisions.empty')}
            </div>
          ) : (
            revisions.map((rev) => (
              <div
                key={rev.id}
                className="space-y-1.5 border-b border-[var(--border-hairline)] pb-3 last:border-b-0"
              >
                <div className="flex items-center justify-between gap-2 text-micro text-[var(--ink-muted)]">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono font-medium text-[var(--accent-ink)]">
                      v{rev.version}
                    </span>
                    <span className="font-medium text-[var(--ink-secondary)]">
                      {zh ? revisionNames[rev.changeAction] ?? rev.changeAction : rev.changeAction}
                    </span>
                    {rev.actorDisplayName && <span>· {rev.actorDisplayName}</span>}
                  </div>
                  <div className="flex items-center gap-2">
                    {revisionTarget && mayChange(revisionTarget) && rev.version < revisionTarget.version && (
                      <button
                        type="button"
                        disabled={!!busyMemoryId}
                        onClick={() => void handleRollbackMemory(revisionTarget, rev.version)}
                        className="inline-flex items-center gap-1 text-micro font-medium text-[var(--accent-ink)] hover:underline"
                      >
                        <RotateCcw strokeWidth={1.5} className="size-3" />
                        {zh ? '回滚到此版本' : 'Rollback'}
                      </button>
                    )}
                    <span>{formatDateTime(rev.createdAt)}</span>
                  </div>
                </div>
                <p className="text-body-sm font-medium text-[var(--ink-primary)] [overflow-wrap:anywhere]">{rev.title}</p>
                {rev.changeReason && (
                  <p className="text-caption text-[var(--ink-secondary)]">{rev.changeReason}</p>
                )}
                <div className="studio-inset p-2.5 text-caption text-[var(--ink-primary)]">
                  <RichMarkdown content={rev.content} compact />
                </div>
                <MemoryContext item={rev} />
                {!!rev.tags.length && (
                  <p className="text-caption text-[var(--ink-secondary)]">{rev.tags.join(' · ')}</p>
                )}
                {!!rev.domains?.length && (
                  <p className="text-caption text-[var(--accent-ink)]">{rev.domains.join(' · ')}</p>
                )}
              </div>
            ))
          )}
        </div>
      </MotionDrawer>

      {/* Create Memory Modal */}
      <MotionModal
        open={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        variant="dialog"
        panelClassName="studio-popover w-full max-w-[570px] rounded-2xl overflow-hidden"
      >
        <form onSubmit={(e) => void handleCreateMemory(e)}>
          <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-5">
            <h3 className="text-title-sm font-semibold text-[var(--ink-primary)]">
              {t('memories.createModal.title')}
            </h3>
            <button
              type="button"
              onClick={() => setShowCreateModal(false)}
              className="flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              <X strokeWidth={1.5} className="size-4" />
            </button>
          </div>
          <div className="max-h-[70vh] space-y-3 overflow-y-auto p-5">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                  {t('memories.createModal.scopeLabel')}
                </label>
                <StudioSelect<TboatMemoryScope>
                  className="w-full"
                  value={newScope}
                  options={[
                    { value: 'company' as const, label: t('memories.scope.company') },
                    ...(projects.length ? [{ value: 'project' as const, label: t('memories.scope.project') }] : []),
                    ...(departments.length > 0
                      ? [{ value: 'department' as const, label: t('memories.scope.department') }]
                      : [])
                  ]}
                  onChange={(v) => setNewScope(v)}
                />
              </div>
              <div>
                <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                  {t('memories.createModal.categoryLabel')}
                </label>
                <StudioSelect<TboatMemoryCategory>
                  className="w-full"
                  value={newCategory}
                  options={CATEGORIES.filter((c): c is TboatMemoryCategory => c !== 'all').map(
                    (cat) => ({
                      value: cat,
                      label: t(`memories.category.${cat}` as DesktopTranslationKey)
                    })
                  )}
                  onChange={(v) => setNewCategory(v)}
                />
              </div>
            </div>

            {newScope === 'project' && projects.length > 0 && (
              <div>
                <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                  {t('memories.scope.project')}
                </label>
                <StudioSelect
                  className="w-full"
                  value={newProjectId}
                  options={projects.map((p) => ({ value: p.id, label: p.name }))}
                  onChange={(v) => setNewProjectId(v)}
                />
              </div>
            )}

            {newScope === 'department' && departments.length > 0 && (
              <div>
                <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                  {t('memories.scope.department')}
                </label>
                <StudioSelect
                  className="w-full"
                  value={newDepartmentId}
                  options={departments.map((d) => ({ value: d.id, label: d.name }))}
                  onChange={(v) => setNewDepartmentId(v)}
                />
              </div>
            )}

            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('skills.memoryModal.titleLabel')}
              </label>
              <input
                required
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder={t('skills.memoryModal.titlePlaceholder')}
                className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)]"
              />
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <label className="block text-caption font-medium text-[var(--ink-secondary)]">
                  {zh ? '记忆梗概（可选，15字以内）' : 'Summary (optional, <= 15 chars)'}
                </label>
                <span className="text-micro text-[var(--ink-muted)]">
                  {Array.from(newSummary).length}/15
                </span>
              </div>
              <input
                value={newSummary}
                onChange={(e) => setNewSummary(Array.from(e.target.value).slice(0, 15).join(''))}
                placeholder={zh ? '留空将自动取标题前 15 字' : 'Auto-derived from title if blank'}
                className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)]"
              />
            </div>

            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('skills.memoryModal.contentLabel')}
              </label>
              <textarea
                required
                rows={4}
                value={newContent}
                onChange={(e) => setNewContent(e.target.value)}
                placeholder={t('skills.memoryModal.contentPlaceholder')}
                className="w-full resize-none rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)] focus:border-[var(--border-strong)] focus:outline-none"
              />
            </div>

            <details className="space-y-3">
              <summary className="cursor-pointer text-body-sm text-[var(--ink-secondary)]">
                {t('memories.createModal.more')}
              </summary>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                    {t('skills.memoryModal.tagsLabel')}
                  </label>
                  <StudioCombobox
                    suggestions={tags}
                    ariaLabel={t('skills.memoryModal.tagsLabel')}
                    value={newTags}
                    onChange={setNewTags}
                    placeholder={t('skills.memoryModal.tagsPlaceholder')}
                    className="w-full"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                    {t('memories.createModal.relatedPathsLabel')}
                  </label>
                  <input
                    value={newPaths}
                    onChange={(e) => setNewPaths(e.target.value)}
                    placeholder="apps/server/src/db/index.ts"
                    className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-caption text-[var(--ink-primary)]"
                  />
                </div>
              </div>
              <KnowledgeFields draft={newKnowledge} onChange={setNewKnowledge} tags={newTags} domains={domains} />
            </details>
          </div>
          <div className="flex items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
            <span className="inline-flex items-center gap-1 text-micro text-[var(--ink-muted)]">
              <ShieldAlert strokeWidth={1.5} className="size-3" />
              {t('memories.createModal.secretGuardNote')}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                {t('skills.action.cancel')}
              </button>
              <button
                type="submit"
                disabled={
                  savingMemory || !newTitle.trim() || !newContent.trim() || invalidPeriod(newKnowledge) ||
                  (newScope === 'project' && !newProjectId) || (newScope === 'department' && !newDepartmentId)
                }
                className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-50"
              >
                {savingMemory && <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />}
                {t('skills.memoryModal.submit')}
              </button>
            </div>
          </div>
        </form>
      </MotionModal>

      {/* Edit Memory Modal */}
      <MotionModal
        open={Boolean(editTarget)}
        onClose={() => setEditTarget(null)}
        variant="dialog"
        panelClassName="studio-popover w-full max-w-[570px] rounded-2xl overflow-hidden"
      >
        <form onSubmit={(e) => void handleEditSubmit(e)}>
          <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-5">
            <h3 className="text-title-sm font-semibold text-[var(--ink-primary)]">
              {resolving ? (zh ? '解决冲突' : 'Resolve conflict') : t('memories.editModal.title')} · v{editTarget?.version}
            </h3>
            <button
              type="button"
              onClick={() => setEditTarget(null)}
              className="flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              <X strokeWidth={1.5} className="size-4" />
            </button>
          </div>
          <div className="max-h-[70vh] space-y-3 overflow-y-auto p-5">
            {editTarget && resolving && (
              <div className="space-y-2 rounded-xl bg-amber-500/5 p-3">
                <p className="text-caption font-medium text-amber-800 dark:text-amber-300">{zh ? '请对照依据，确认或更正下面的结论，并说明理由。' : 'Compare sources, confirm or correct the conclusion and explain your decision.'}</p>
                <MemoryEvidence memory={editTarget} />
              </div>
            )}
            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('memories.createModal.categoryLabel')}
              </label>
              <StudioSelect<TboatMemoryCategory>
                className="w-full"
                value={editCategory}
                options={CATEGORIES.filter((c): c is TboatMemoryCategory => c !== 'all').map(
                  (cat) => ({
                    value: cat,
                    label: t(`memories.category.${cat}` as DesktopTranslationKey)
                  })
                )}
                onChange={(v) => setEditCategory(v)}
              />
            </div>

            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('skills.memoryModal.titleLabel')}
              </label>
              <input
                required
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                placeholder={t('skills.memoryModal.titlePlaceholder')}
                className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)]"
              />
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <label className="block text-caption font-medium text-[var(--ink-secondary)]">
                  {zh ? '记忆梗概（可选，15字以内）' : 'Summary (optional, <= 15 chars)'}
                </label>
                <span className="text-micro text-[var(--ink-muted)]">
                  {Array.from(editSummary).length}/15
                </span>
              </div>
              <input
                value={editSummary}
                onChange={(e) => setEditSummary(Array.from(e.target.value).slice(0, 15).join(''))}
                placeholder={zh ? '留空将沿用或取标题前 15 字' : 'Auto-derived from title if blank'}
                className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)]"
              />
            </div>

            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('skills.memoryModal.contentLabel')}
              </label>
              <textarea
                required
                rows={6}
                value={editContent}
                onChange={(e) => setEditContent(e.target.value)}
                placeholder={t('skills.memoryModal.contentPlaceholder')}
                className="w-full resize-y rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)] focus:border-[var(--border-strong)] focus:outline-none"
              />
            </div>

            <label className="block space-y-1 text-caption text-[var(--ink-secondary)]">
              <span>{resolving ? (zh ? '裁决依据（必填）' : 'Reason for resolution (required)') : (zh ? '更正理由（可选）' : 'Reason for correction (optional)')}</span>
              <input className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)]" value={editReason} required={resolving} maxLength={500} onChange={(e) => setEditReason(e.target.value)} />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                  {t('skills.memoryModal.tagsLabel')}
                </label>
                <StudioCombobox
                  suggestions={tags}
                  ariaLabel={t('skills.memoryModal.tagsLabel')}
                  value={editTags}
                  onChange={setEditTags}
                  placeholder={t('skills.memoryModal.tagsPlaceholder')}
                  className="w-full"
                />
              </div>
              <div>
                <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                  {t('memories.createModal.relatedPathsLabel')}
                </label>
                <input
                  value={editPaths}
                  onChange={(e) => setEditPaths(e.target.value)}
                  placeholder="apps/server/src/db/index.ts"
                  className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-caption text-[var(--ink-primary)]"
                />
              </div>
            </div>
            <KnowledgeFields draft={editKnowledge} onChange={setEditKnowledge} tags={editTags} domains={domains} />
            {editTarget && !editTarget.audienceSessionId && (editTarget.scope === 'company' || editTarget.scope === 'department') && projects.length > 0 && (
              <div className="space-y-1 text-caption text-[var(--ink-secondary)]">
                <span>{zh ? '适用范围' : 'Applicability'}</span>
                <StudioSelect className="w-full" value={editProjectId} onChange={setEditProjectId} options={[
                  { value: '', label: zh ? '保留原范围' : 'Keep current scope' },
                  ...projects.map((p) => ({ value: p.id, label: zh ? `仅限项目 · ${p.name}` : `Only project · ${p.name}` }))
                ]} />
              </div>
            )}
            {editTarget?.status === 'active' && (
              <StudioCheckbox checked={markStale} onChange={setMarkStale} label={zh ? '这条结论已过时' : 'Mark as stale'} />
            )}
          </div>
          <div className="flex items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
            <span className="inline-flex items-center gap-1 text-micro text-[var(--ink-muted)]">
              <ShieldAlert strokeWidth={1.5} className="size-3" />
              {t('memories.createModal.secretGuardNote')}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setEditTarget(null)}
                className="inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                {t('skills.action.cancel')}
              </button>
              <button
                type="submit"
                disabled={
                  savingEdit || !editTitle.trim() || !editContent.trim() || invalidPeriod(editKnowledge) ||
                  (resolving && !editReason.trim())
                }
                className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-50"
              >
                {savingEdit && <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />}
                {resolving
                  ? editContent.trim() === (editTarget?.content.trim() ?? '')
                    ? (zh ? '保留原结论并解决冲突' : 'Keep original and resolve')
                    : (zh ? '确认并解决冲突' : 'Save resolution')
                  : t('memories.editModal.submit')}
              </button>
            </div>
          </div>
        </form>
      </MotionModal>

      {/* Local Personal Memory Create/Edit Modal */}
      <MotionModal
        open={showPersonalModal}
        onClose={() => setShowPersonalModal(false)}
        variant="dialog"
        panelClassName="studio-popover w-full max-w-[540px] rounded-2xl overflow-hidden"
      >
        <form onSubmit={(e) => void handleSavePersonalMemory(e)}>
          <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-5">
            <h3 className="text-title-sm font-semibold text-[var(--ink-primary)]">
              {editingPersonal
                ? (zh ? '编辑本机个人记忆' : 'Edit local personal memory')
                : (zh ? '新建本机个人记忆' : 'New local personal memory')}
            </h3>
            <button
              type="button"
              onClick={() => setShowPersonalModal(false)}
              className="flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]"
            >
              <X strokeWidth={1.5} className="size-4" />
            </button>
          </div>
          <div className="max-h-[70vh] space-y-3 overflow-y-auto p-5">
            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('skills.memoryModal.titleLabel')}
              </label>
              <input
                required
                value={personalTitle}
                onChange={(e) => setPersonalTitle(e.target.value)}
                placeholder={zh ? '如：回复风格偏好 / 本地常用工具' : 'e.g. Response style / Preferred tools'}
                className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)]"
              />
            </div>
            <div>
              <div className="mb-1 flex items-center justify-between">
                <label className="block text-caption font-medium text-[var(--ink-secondary)]">
                  {zh ? '记忆梗概（可选，15字以内）' : 'Summary (optional, <= 15 chars)'}
                </label>
                <span className="text-micro text-[var(--ink-muted)]">
                  {Array.from(personalSummary).length}/15
                </span>
              </div>
              <input
                value={personalSummary}
                onChange={(e) => setPersonalSummary(Array.from(e.target.value).slice(0, 15).join(''))}
                placeholder={zh ? '留空将自动取标题前 15 字' : 'Auto-derived from title if blank'}
                className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('skills.memoryModal.contentLabel')}
              </label>
              <textarea
                required
                rows={5}
                value={personalContent}
                onChange={(e) => setPersonalContent(e.target.value)}
                placeholder={zh ? '如：优先用精简表格回复；前端项目优先用 pnpm' : 'e.g. Prefer concise tables; use pnpm for JS projects'}
                className="w-full resize-y rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('skills.memoryModal.tagsLabel')}
              </label>
              <input
                value={personalTags}
                onChange={(e) => setPersonalTags(e.target.value)}
                placeholder={t('skills.memoryModal.tagsPlaceholder')}
                className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)]"
              />
            </div>
          </div>
          <div className="flex items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
            <span className="inline-flex items-center gap-1 text-micro text-[var(--ink-muted)]">
              <HardDrive strokeWidth={1.5} className="size-3" />
              {zh ? '仅存本机 · 不上传服务器' : 'Local only · never uploaded'}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowPersonalModal(false)}
                className="inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {t('skills.action.cancel')}
              </button>
              <button
                type="submit"
                disabled={savingPersonal || !personalTitle.trim() || !personalContent.trim()}
                className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-50"
              >
                {savingPersonal && <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />}
                {editingPersonal ? t('memories.editModal.submit') : t('skills.memoryModal.submit')}
              </button>
            </div>
          </div>
        </form>
      </MotionModal>

      {/* Share Copy to Team Modal */}
      <MotionModal
        open={Boolean(sharePersonalTarget)}
        onClose={() => setSharePersonalTarget(null)}
        variant="dialog"
        panelClassName="studio-popover w-full max-w-[460px] rounded-2xl overflow-hidden"
      >
        <form onSubmit={(e) => void handleConfirmShareToTeam(e)}>
          <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-5">
            <h3 className="text-title-sm font-semibold text-[var(--ink-primary)]">
              {zh ? '复制分享到团队' : 'Share copy to team'}
            </h3>
            <button
              type="button"
              onClick={() => setSharePersonalTarget(null)}
              className="flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]"
            >
              <X strokeWidth={1.5} className="size-4" />
            </button>
          </div>
          <div className="space-y-3 p-5">
            <p className="text-caption text-[var(--ink-secondary)]">
              {zh
                ? '将复制此条目发布到企业团队共享库，本机原条目保持不变。'
                : 'Publishes a copy to the shared team knowledge base. Your local copy remains untouched.'}
            </p>
            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('memories.createModal.scopeLabel')}
              </label>
              <StudioSelect<'company' | 'department' | 'project'>
                className="w-full"
                value={shareScope}
                options={[
                  { value: 'company', label: t('memories.scope.company') },
                  ...(departments.length > 0 ? [{ value: 'department' as const, label: t('memories.scope.department') }] : []),
                  ...(projects.length > 0 ? [{ value: 'project' as const, label: t('memories.scope.project') }] : [])
                ]}
                onChange={setShareScope}
              />
            </div>
            {shareScope === 'department' && departments.length > 0 && (
              <StudioSelect
                className="w-full"
                value={shareDeptId}
                options={departments.map((d) => ({ value: d.id, label: d.name }))}
                onChange={setShareDeptId}
              />
            )}
            {shareScope === 'project' && projects.length > 0 && (
              <StudioSelect
                className="w-full"
                value={shareProjectId}
                options={projects.map((p) => ({ value: p.id, label: p.name }))}
                onChange={setShareProjectId}
              />
            )}
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
            <button
              type="button"
              onClick={() => setSharePersonalTarget(null)}
              className="inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
            >
              {t('skills.action.cancel')}
            </button>
            <button
              type="submit"
              disabled={
                sharingPersonal ||
                (shareScope === 'department' && !shareDeptId) ||
                (shareScope === 'project' && !shareProjectId)
              }
              className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-50"
            >
              {sharingPersonal && <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />}
              {zh ? '确认分享' : 'Share to team'}
            </button>
          </div>
        </form>
      </MotionModal>

    </div>
  )
}
