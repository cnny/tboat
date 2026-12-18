import { SkillsSparkIcon } from './BrandMark'
import { FeatureUnavailableCard } from './FeatureGate'
import { InkStage } from './InkStage'
import { useFeatureAccess } from '../hooks/useFeatureAccess'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  Archive,
  Building2,
  Check,
  CheckCircle2,
  Clock,
  FolderTree,
  GitCompareArrows,
  HardDrive,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
  XCircle
} from 'lucide-react'
import type { KnowledgeCatalog } from '@tboat/protocol'
import type {
  AgentKind,
  AvailableSkillItem,
  PersonalSkillItem,
  PromptSkillRef,
  TboatAuthState,
  TboatSyncedSkillItem,
  TboatSyncedSkillsSummary
} from '../../shared/types'
import { AddToDraft, type KnowledgeSearch } from './KnowledgeLibrary'
import {
  enterpriseApi,
  formatDateTime,
  formatRelativeTime,
  hasMinRole,
  knowledgeDomains,
  slugify,
  mySkillDrafts,
  type ServerSkill,
  type ServerSkillDraft,
  type ServerSkillVersion
} from '../lib/utils'
import { useI18n } from '../i18n'
import { RichMarkdown } from './RichMarkdown'
import {
  SkillBundleBadges,
  SkillBundleDiffViewer,
  SkillBundleFileExplorer,
  SkillBundleMetaList,
  resolveVersionDiffFromVersion
} from './SkillBundleInspector'
import { DraftContext, SkillOutcomes, SkillResults, SkillReviewFlag, SkillTopics, SkillUsage } from './SkillLearning'
import { MotionDrawer, MotionModal } from './Motion'
import { StudioSelect } from './StudioControls'
import { useToast } from './Toast'
import { KnowledgeFilters } from './KnowledgeFilters'

export type SkillsSubTab = 'library' | 'drafts' | 'inactive'

function isAvailable(skill: ServerSkill): boolean {
  return skill.available === true && skill.status === 'active' && skill.publishedVersion != null
}

function isInactive(skill: ServerSkill): boolean {
  return !isAvailable(skill) && (skill.publishedVersion != null || skill.status !== 'active' || skill.latestVersionStatus !== 'draft')
}

interface SkillsViewProps {
  isMac: boolean
  authState: TboatAuthState | null
  knowledgeCatalog?: KnowledgeCatalog | null
  audience: 'shared' | 'personal'
  navigation: (search?: KnowledgeSearch) => React.ReactNode
  initialSearch?: KnowledgeSearch
  availableSkills?: AvailableSkillItem[]
  onAddSkill?: (skill: PromptSkillRef) => void
  openSkillId?: string
  onOpenPersonal: (tab: SkillsSubTab) => void
  initialTab?: SkillsSubTab
  onDraftCountChange?: (count: number) => void
  onSkillsSynced?: () => void
  onOpenEnterpriseModal: () => void
  onRetryConnection?: () => Promise<void> | void
  onBackToLocalChat?: () => void
}

export function SkillsView({
  isMac,
  authState,
  knowledgeCatalog,
  audience,
  navigation,
  initialSearch,
  availableSkills,
  onAddSkill,
  openSkillId,
  onOpenPersonal,
  initialTab = 'library',
  onDraftCountChange,
  onSkillsSynced,
  onOpenEnterpriseModal,
  onRetryConnection,
  onBackToLocalChat
}: SkillsViewProps): React.JSX.Element {
  const { t, locale } = useI18n()
  const zh = locale === 'zh-CN' || locale === 'zh-TW'
  const toast = useToast()
  const teamId = authState?.activeTeamId || null
  const userId = authState?.user?.id
  const shared = audience === 'shared'
  const teamSkillsAccess = useFeatureAccess('skill_bundles_sync', authState, {
    isPersonalSpace: !shared
  })
  const canQueryTeamSkills = Boolean(
    authState?.authenticated && teamId && (!shared || teamSkillsAccess.enabled)
  )
  const canEdit = hasMinRole(authState?.activeRole, 'member')
  const isAdmin = hasMinRole(authState?.activeRole, 'admin')
  const ownsPrivateSkill = useCallback((skill?: ServerSkill) =>
    skill?.scope === 'private' && !!userId && skill.ownerUserId === userId, [userId])
  const canRestoreSkill = useCallback((skill?: ServerSkill) =>
    Boolean(skill && (ownsPrivateSkill(skill) || (skill.scope === 'team' && isAdmin))),
  [isAdmin, ownsPrivateSkill])
  const canDeprecateOrRollbackSkill = useCallback((skill?: ServerSkill) =>
    Boolean(
      skill &&
        (ownsPrivateSkill(skill) ||
          (skill.scope === 'team' &&
            (isAdmin ||
              (canEdit &&
                !!userId &&
                skill.ownerUserId === userId &&
                skill.enforcementMode === 'optional'))))
    ),
  [isAdmin, canEdit, userId, ownsPrivateSkill])

  // Local-only personal skills under <userData>/personal/personal-skills/<slug>/SKILL.md
  const [personalSkills, setPersonalSkills] = useState<PersonalSkillItem[]>([])
  const [loadingPersonalSkills, setLoadingPersonalSkills] = useState(!shared)
  const [showPersonalSkillModal, setShowPersonalSkillModal] = useState(false)
  const [editingPersonalSkill, setEditingPersonalSkill] = useState<PersonalSkillItem | null>(null)
  const [psName, setPsName] = useState('')
  const [psSlug, setPsSlug] = useState('')
  const [psSlugTouched, setPsSlugTouched] = useState(false)
  const [psDesc, setPsDesc] = useState('')
  const [psContent, setPsContent] = useState('')
  const [savingPersonalSkill, setSavingPersonalSkill] = useState(false)
  const [sharingSkillSlug, setSharingSkillSlug] = useState<string | null>(null)
  const [rollingBackSkillSlug, setRollingBackSkillSlug] = useState<string | null>(null)

  const [tab, setTab] = useState<SkillsSubTab>(initialTab)
  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  const [skills, setSkills] = useState<ServerSkill[]>([])
  const [drafts, setDrafts] = useState<ServerSkillDraft[]>([])
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)

  // Library filters
  const [searchQuery, setSearchQuery] = useState(initialSearch?.query ?? '')
  const [libraryFilter, setLibraryFilter] = useState<'all' | 'mandatory' | 'optional'>('all')
  const [domainFilter, setDomainFilter] = useState(initialSearch?.domain ?? '')
  const [departmentFilter, setDepartmentFilter] = useState(initialSearch?.departmentId ?? '')
  const clearFilters = () => {
    setSearchQuery('')
    setLibraryFilter('all')
    setDomainFilter('')
    setDepartmentFilter('')
  }

  // Skill detail drawer
  const [detailSkillId, setDetailSkillId] = useState<string | null>(null)
  const detailRequest = useRef(0)
  const openedFromNavigation = useRef<string | undefined>(undefined)
  const [shownDetailData, setDetailData] = useState<{
    skill: ServerSkill
    versions: ServerSkillVersion[]
  } | null>(null)
  const [detailInspectedVersion, setDetailInspectedVersion] = useState<number | null>(null)
  const [detailDiffRange, setDetailDiffRange] = useState<{ from: number; to: number } | null>(null)
  const [syncedSummary, setSyncedSummary] = useState<TboatSyncedSkillsSummary | null>(null)

  // Draft preview mode + rejection state
  const [draftViewMode, setDraftViewMode] = useState<Record<string, 'preview' | 'files' | 'diff' | 'split'>>({})
  const [rejectingKey, setRejectingKey] = useState<string | null>(null)
  const [rejectReason, setRejectReason] = useState('')
  const [busyDraftId, setBusyDraftId] = useState<string | null>(null)

  // Create Skill modal
  const [showCreateSkill, setShowCreateSkill] = useState(false)
  const [skName, setSkName] = useState('')
  const [skSlug, setSkSlug] = useState('')
  const [skSlugTouched, setSkSlugTouched] = useState(false)
  const [skDesc, setSkDesc] = useState('')
  const [skDepartmentId, setSkDepartmentId] = useState('')
  const [skDomain, setSkDomain] = useState('')
  const [skTargets, setSkTargets] = useState<AgentKind[]>(['codex', 'antigravity'])
  const [skContent, setSkContent] = useState('')
  const [creatingSkill, setCreatingSkill] = useState(false)

  const loadPersonalSkills = useCallback(async () => {
    if (!window.tboat?.personal) return
    setLoadingPersonalSkills(true)
    try {
      const res = await window.tboat.personal.listSkills()
      if (res.ok) setPersonalSkills(res.skills)
    } finally {
      setLoadingPersonalSkills(false)
    }
  }, [])

  const listRequest = useRef(0)
  const loadAll = useCallback(async () => {
    if (!shared) {
      await loadPersonalSkills()
    }
    if (!canQueryTeamSkills) {
      setLoading(false)
      setLoadFailed(false)
      return
    }
    const id = ++listRequest.current
    setLoading(true)
    try {
      const [skillsRes, draftsRes, syncedRes] = await Promise.all([
        enterpriseApi<{ skills: ServerSkill[] }>('GET', `/api/v1/skills?teamId=${teamId}${shared ? '&scope=team' : ''}`),
        shared ? null : enterpriseApi<{ drafts: ServerSkillDraft[] }>('GET', `/api/v1/skills/drafts?teamId=${teamId}`),
        window.tboat?.enterprise?.getSyncedSkillsSummary?.().catch(() => null) ?? Promise.resolve(null)
      ])
      if (id !== listRequest.current) return
      setSkills(skillsRes.skills.filter(skill => skill.teamId === teamId &&
        (skill.scope === 'team' ? !shared || isAvailable(skill) : !shared && ownsPrivateSkill(skill))))
      setSyncedSummary(syncedRes)
      if (draftsRes) {
        const mine = mySkillDrafts(draftsRes.drafts, userId)
        setDrafts(mine)
        onDraftCountChange?.(mine.length)
      }
      setLoadFailed(false)
    } catch (err) {
      if (id !== listRequest.current) return
      setSkills([])
      setLoadFailed(shared)
      if (shared) {
        toast.push({
          kind: 'error',
          title: t('skills.toast.loadFailed'),
          description: err instanceof Error ? err.message : ''
        })
      }
    } finally {
      if (id === listRequest.current) setLoading(false)
    }
  }, [canQueryTeamSkills, userId, teamId, shared, ownsPrivateSkill, onDraftCountChange, toast, t, loadPersonalSkills])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const closeSkillDetail = () => {
    detailRequest.current++
    setDetailSkillId(null)
    setDetailInspectedVersion(null)
    setDetailDiffRange(null)
  }

  const openSkillDetail = useCallback(
    async (skillId: string) => {
      const requestId = ++detailRequest.current
      setDetailSkillId(skillId)
      setDetailData(null)
      setDetailInspectedVersion(null)
      setDetailDiffRange(null)
      try {
        const res = await enterpriseApi<{
          skill: ServerSkill
          versions: ServerSkillVersion[]
        }>('GET', `/api/v1/skills/${encodeURIComponent(skillId)}`)
        if (requestId !== detailRequest.current) return
        const { skill, versions } = res
        const visible = shared ? skill.scope === 'team' && isAvailable(skill)
          : ownsPrivateSkill(skill) || (skill.scope === 'team' && isInactive(skill))
        if (skill.id !== skillId || skill.teamId !== teamId || !visible) {
          setDetailSkillId(null)
          toast.push({ kind: 'warning', title: t('statusBar.unavailable') })
          return
        }
        const visibleVersions = ownsPrivateSkill(skill)
          ? versions
          : versions.filter(
              (version) =>
                version.status === 'published' ||
                (version.status === 'superseded' && !!version.publishedAt)
            )
        setDetailData({
          skill,
          versions: visibleVersions
        })
        setDetailInspectedVersion(
          skill.publishedVersion ?? visibleVersions[0]?.version ?? skill.currentVersion
        )
      } catch (err) {
        if (requestId !== detailRequest.current) return
        toast.push({
          kind: 'error',
          title: t('skills.toast.loadDetailFailed'),
          description: err instanceof Error ? err.message : ''
        })
        setDetailSkillId(null)
      }
    },
    [shared, teamId, ownsPrivateSkill, toast, t]
  )

  useEffect(() => {
    if (!openSkillId) {
      openedFromNavigation.current = undefined
      return
    }
    if (!authState?.authenticated || !teamId || openedFromNavigation.current === openSkillId) return
    openedFromNavigation.current = openSkillId
    void openSkillDetail(openSkillId)
  }, [openSkillId, openSkillDetail, authState?.authenticated, teamId])

  useEffect(() => window.tboat.enterprise.onNotificationEvent(event => {
    if (event.kind !== 'knowledge_changed' || event.teamId !== teamId || event.resource === 'memory') return
    void loadAll()
    if (detailSkillId) void openSkillDetail(detailSkillId)
  }), [teamId, loadAll, detailSkillId, openSkillDetail])

  const openCreatePersonalSkillModal = () => {
    setEditingPersonalSkill(null)
    setPsName('')
    setPsSlug('')
    setPsSlugTouched(false)
    setPsDesc('')
    setPsContent('')
    setShowPersonalSkillModal(true)
  }

  const openEditPersonalSkillModal = (skill: PersonalSkillItem) => {
    setEditingPersonalSkill(skill)
    setPsName(skill.name)
    setPsSlug(skill.slug)
    setPsSlugTouched(true)
    setPsDesc(skill.description)
    setPsContent(skill.content)
    setShowPersonalSkillModal(true)
  }

  const handleSavePersonalSkill = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!window.tboat?.personal || !psName.trim() || !psContent.trim()) return
    setSavingPersonalSkill(true)
    try {
      const slug = (psSlug.trim() || slugify(psName)).toLowerCase()
      const res = await window.tboat.personal.upsertSkill({
        slug,
        name: psName.trim(),
        description: psDesc.trim() || psName.trim(),
        content: psContent.trim()
      })
      if (res.ok) {
        toast.push({
          kind: 'success',
          title: editingPersonalSkill
            ? (zh ? '已更新本机个人技能' : 'Updated local personal skill')
            : (zh ? '已保存到本机个人技能' : 'Saved local personal skill')
        })
        setShowPersonalSkillModal(false)
        setEditingPersonalSkill(null)
        await loadPersonalSkills()
        onSkillsSynced?.()
      } else {
        toast.push({ kind: 'error', title: t('skills.toast.actionFailed'), description: res.error || '' })
      }
    } finally {
      setSavingPersonalSkill(false)
    }
  }

  const handleDeletePersonalSkill = async (slug: string) => {
    if (!window.tboat?.personal) return
    const res = await window.tboat.personal.deleteSkill(slug)
    if (res.ok) {
      toast.push({ kind: 'info', title: zh ? '已删除本机个人技能' : 'Deleted local personal skill' })
      await loadPersonalSkills()
      onSkillsSynced?.()
    } else {
      toast.push({ kind: 'error', title: t('skills.toast.actionFailed'), description: res.error || '' })
    }
  }

  const handleRollbackPersonalSkill = async (skill: PersonalSkillItem) => {
    if (!window.tboat?.personal) return
    setRollingBackSkillSlug(skill.slug)
    try {
      const res = await window.tboat.personal.rollbackSkill(skill.slug)
      if (res.ok) {
        toast.push({
          kind: 'success',
          title: zh ? '已回滚至上一版本' : 'Rolled back to previous version'
        })
        await loadPersonalSkills()
        onSkillsSynced?.()
      } else {
        toast.push({
          kind: 'warning',
          title: zh ? '暂无可回滚的历史版本' : 'No previous revision available',
          description: res.error || ''
        })
      }
    } finally {
      setRollingBackSkillSlug(null)
    }
  }

  const handleSharePersonalSkillToTeam = async (skill: PersonalSkillItem) => {
    if (!authState?.authenticated || !teamId || !canEdit) return
    setSharingSkillSlug(skill.slug)
    try {
      await enterpriseApi('POST', `/api/v1/skills?teamId=${teamId}`, {
        slug: skill.slug,
        name: skill.name,
        description: skill.description || skill.name,
        content: skill.content,
        scope: 'team',
        enforcementMode: 'optional',
        targetAgents: ['codex', 'antigravity'],
        publishImmediately: false
      })
      toast.push({
        kind: 'success',
        title: zh ? `已复制「${skill.name}」分享到团队` : `Shared copy of "${skill.name}" to team`
      })
      await loadAll()
      void syncLocalNow()
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('skills.toast.createFailed'),
        description: err instanceof Error ? err.message : ''
      })
    } finally {
      setSharingSkillSlug(null)
    }
  }

  const syncLocalNow = async () => {
    const result = await window.tboat.enterprise.syncSkillsNow({ forceFlushAgy: true })
    if (result.ok) {
      if (result.summary) setSyncedSummary(result.summary)
      onSkillsSynced?.()
    } else {
      toast.push({ kind: 'error', title: t('enterpriseModal.toast.syncFailed'), description: result.error })
    }
  }

  const handlePublishDraft = async (draft: ServerSkillDraft) => {
    if (draft.skillScope !== 'private') return
    setBusyDraftId(draft.id)
    try {
      await enterpriseApi(
        'POST',
        `/api/v1/skills/${draft.skillId}/versions/${draft.version}/publish`,
        {}
      )
      toast.push({
        kind: 'success',
        title: t('skills.toast.publishedVersion', { name: draft.name, version: draft.version })
      })
      await loadAll()
      void syncLocalNow()
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('skills.toast.publishFailed'),
        description: err instanceof Error ? err.message : ''
      })
    } finally {
      setBusyDraftId(null)
    }
  }

  const handleRejectDraft = async (draft: ServerSkillDraft) => {
    if (draft.skillScope !== 'private') return
    if (!rejectReason.trim()) {
      toast.push({ kind: 'warning', title: t('skills.toast.rejectReasonRequired') })
      return
    }
    setBusyDraftId(draft.id)
    try {
      await enterpriseApi(
        'POST',
        `/api/v1/skills/${draft.skillId}/versions/${draft.version}/reject`,
        { reason: rejectReason.trim() }
      )
      toast.push({ kind: 'info', title: t('skills.toast.rejected', { name: draft.name }) })
      setRejectingKey(null)
      setRejectReason('')
      await loadAll()
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('skills.toast.rejectFailed'),
        description: err instanceof Error ? err.message : ''
      })
    } finally {
      setBusyDraftId(null)
    }
  }

  const handleRollback = async (skill: ServerSkill, version: number) => {
    if (!canDeprecateOrRollbackSkill(skill)) return
    const skillId = skill.id
    try {
      await enterpriseApi('POST', `/api/v1/skills/${skillId}/rollback`, {
        targetVersion: version,
        reason: t('skills.rollbackReason', { version })
      })
      toast.push({ kind: 'success', title: t('skills.toast.rolledBack', { version }) })
      await loadAll()
      await openSkillDetail(skillId)
      void syncLocalNow()
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('skills.toast.rollbackFailed'),
        description: err instanceof Error ? err.message : ''
      })
    }
  }

  const handleDeprecateOrRestore = async (skill: ServerSkill) => {
    const action = skill.status !== 'active' ? 'restore' : 'deprecate'
    if (action === 'restore' ? !canRestoreSkill(skill) : !canDeprecateOrRollbackSkill(skill)) return
    try {
      await enterpriseApi('POST', `/api/v1/skills/${skill.id}/${action}`, {})
      toast.push({
        kind: 'success',
        title:
          action === 'restore'
            ? t('skills.toast.restored', { name: skill.name })
            : t('skills.toast.deprecated', { name: skill.name })
      })
      await loadAll()
      await openSkillDetail(skill.id)
      void syncLocalNow()
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('skills.toast.actionFailed'),
        description: err instanceof Error ? err.message : ''
      })
    }
  }

  const handleCreateSkill = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!teamId || !skName.trim() || !skContent.trim()) return
    setCreatingSkill(true)
    try {
      const slug = (skSlug.trim() || slugify(skName)).toLowerCase()
      await enterpriseApi('POST', `/api/v1/skills?teamId=${teamId}`, {
        slug,
        name: skName.trim(),
        description: skDesc.trim() || skName.trim(),
        content: skContent,
        scope: 'team',
        ...(skDepartmentId ? { departmentId: skDepartmentId } : {}),
        ...(skDomain ? { domains: [resolveDomain(skDomain)] } : {}),
        enforcementMode: 'optional',
        targetAgents: skTargets,
        publishImmediately: false
      })
      toast.push({
        kind: 'success',
        title: t('skills.toast.createdDraft')
      })
      setShowCreateSkill(false)
      if (shared) {
        onOpenPersonal('drafts')
        return
      }
      setTab('drafts')
      clearFilters()
      setSkDepartmentId('')
      setSkDomain('')
      setSkTargets(['codex', 'antigravity'])
      setSkName('')
      setSkSlug('')
      setSkSlugTouched(false)
      setSkDesc('')
      setSkContent('')
      await loadAll()
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('skills.toast.createFailed'),
        description: err instanceof Error ? err.message : ''
      })
    } finally {
      setCreatingSkill(false)
    }
  }

  const published = shared ? skills : skills.filter(skill => ownsPrivateSkill(skill) && isAvailable(skill))
  const inactive = shared ? [] : skills.filter(isInactive)
  const tabs: { id: SkillsSubTab; label: string }[] = shared
    ? [{ id: 'library', label: t('skills.tabs.library', { count: published.length }) }]
    : [
        { id: 'library', label: zh ? `本机技能 (${personalSkills.length})` : `Local skills (${personalSkills.length})` },
        ...(authState?.authenticated && teamId
          ? [{ id: 'drafts' as const, label: t('skills.tabs.drafts', { count: drafts.length }) }]
          : [])
      ]
  if (!shared && authState?.authenticated && teamId && inactive.length) {
    tabs.push({ id: 'inactive', label: t('skills.tabs.inactive', { count: inactive.length }) })
  }
  const selectedTab = !shared && tabs.some((item) => item.id === tab) ? tab : 'library'
  const query = searchQuery.trim().toLowerCase()
  const departmentOptions = (knowledgeCatalog?.departments ?? []).map(d => ({ value: d.id, label: d.name }))
  const scopeLabel = (skill: ServerSkill) => {
    if (skill.scope === 'private') return t('memories.scope.private')
    if (!skill.departmentId) return t('knowledge.team')
    return departmentOptions.find(d => d.value === skill.departmentId)?.label || t('memories.scope.department')
  }
  const inactiveLabel = (skill: ServerSkill) => {
    if (skill.status !== 'active') return t('skills.library.statusDeprecated')
    if (skill.publishedVersion) return t('statusBar.unavailable')
    return t(skill.latestVersionStatus === 'rejected' ? 'skills.detail.statusRejected' : 'skills.library.notPublished')
  }
  const { names: domains, resolve: resolveDomain } = knowledgeDomains(
    knowledgeCatalog, (selectedTab === 'inactive' ? inactive : published).flatMap(s => s.learning?.domains ?? [])
  )
  const selectedDomain = resolveDomain(domainFilter)
  const domainOptions = [...new Set([...domains, selectedDomain])].filter(Boolean).map(name => ({ value: name, label: name }))
  const syncedBySkillId = new Map<string, TboatSyncedSkillItem>(
    (syncedSummary?.skills ?? []).map((item) => [item.skillId, item])
  )
  const isSkillDocsOnly = (skillId: string): boolean => {
    const synced = syncedBySkillId.get(skillId)
    return Boolean(synced?.effectiveDocsOnly || syncedSummary?.docsOnly)
  }
  const addAction = (skill: ServerSkill) => {
    if (!isAvailable(skill)) return null
    const native = availableSkills?.find(item =>
      !item.subSkillPath && item.managedSkillId === skill.id && item.managedVersion === skill.publishedVersion)
    return <AddToDraft kind="skill" disabledReason={onAddSkill ? t('knowledge.library.skillNotLoaded') : undefined}
      onAdd={native && onAddSkill ? () => onAddSkill({
        slug: native.slug, name: native.name, path: native.path, source: native.source
      }) : undefined} />
  }
  const hasFilters = !!query || !!domainFilter || !!departmentFilter || (selectedTab === 'library' && libraryFilter !== 'all')
  const filteredSkills = (selectedTab === 'inactive' ? inactive : published).filter((s) => {
    if (selectedTab === 'library' && libraryFilter !== 'all' && s.enforcementMode !== libraryFilter) return false
    if (departmentFilter && s.departmentId !== departmentFilter) return false
    if (selectedDomain && !s.learning?.domains.some(name => resolveDomain(name) === selectedDomain)) return false
    if (!query) return true
    const labels = s.learning ? [...s.learning.domains, ...(s.learning.actions ?? []), ...s.learning.tags] : []
    const bundleLabels = [
      ...(s.subSkills ?? []).flatMap((sub) => [sub.name, sub.slug, sub.path]),
      ...(s.requires ?? []).flatMap((req) => [req.slug, req.raw])
    ]
    return [s.name, s.slug, '/' + s.slug, s.description, scopeLabel(s), ...labels, ...bundleLabels]
      .some((label) => label.toLowerCase().includes(query))
  })

  if (shared && (!authState?.authenticated || !teamId)) {
    return (
      <div className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-rail)]">
        <header
          className={`tboat-hull-header titlebar-drag flex h-[var(--chrome-header-h)] shrink-0 items-center border-b-0 bg-[var(--bg-rail)] pr-4 ${
            isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-4'
          }`}
        >
          <span className="font-display text-body font-semibold tracking-[-0.02em] text-[var(--ink-primary)]">
            {t('skills.signedOut.header')}
          </span>
        </header>
        <div className="tboat-sheet relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <InkStage>
            <div className="ink-access-copy flex max-w-[460px] flex-col items-center text-center">
              <div className="mb-5 flex size-14 items-center justify-center rounded-2xl border border-[var(--border-control)] bg-[var(--bg-elevated)] text-[var(--accent-ink)] shadow-md">
                <SkillsSparkIcon size={23} />
              </div>
              <h1 className="font-display text-display font-semibold tracking-[-0.03em] text-[var(--ink-primary)]">
                {t('skills.signedOut.title')}
              </h1>
              <p className="mt-2.5 max-w-[44ch] text-body leading-relaxed text-[var(--ink-secondary)]">
                {t('skills.signedOut.description')}
              </p>
              <button
                type="button"
                onClick={onOpenEnterpriseModal}
                className="studio-press studio-primary mt-6 inline-flex h-10 items-center gap-2 rounded-xl px-5 text-body-sm font-medium"
              >
                <Building2 strokeWidth={1.55} className="size-4" />
                {t('skills.signedOut.cta')}
              </button>
            </div>
          </InkStage>
        </div>
      </div>
    )
  }

  if (shared && !teamSkillsAccess.enabled) {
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
            access={teamSkillsAccess}
            authState={authState}
            onRetryConnection={onRetryConnection}
            onBackToLocalChat={onBackToLocalChat}
            secondaryAction={{
              label: t('enterprise.capability.openPersonalAction'),
              onClick: () => onOpenPersonal('library')
            }}
          />
        </div>
      </div>
    )
  }

  return (
    <div className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-rail)]">
      {/* Unified full-width hull header */}
      <header
        className={`tboat-hull-header titlebar-drag flex h-[var(--chrome-header-h)] shrink-0 items-center justify-between gap-3 border-b-0 bg-[var(--bg-rail)] pr-4 ${
          isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-4'
        }`}
      >
        {navigation(shared ? {
          query: searchQuery.trim(), domain: selectedDomain, departmentId: departmentFilter
        } : undefined)}

        <div className="flex items-center gap-2 titlebar-no-drag">
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            title={t('skills.header.refresh')}
            className="flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <RefreshCw strokeWidth={1.5} className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          {(!shared || canEdit) && (
            <button
              type="button"
              onClick={() => (shared ? setShowCreateSkill(true) : openCreatePersonalSkillModal())}
              className="studio-action studio-action-accent"
            >
              <Plus strokeWidth={1.5} className="w-3.5 h-3.5" />
              {t('skills.header.newSkill')}
            </button>
          )}
        </div>
      </header>

      {/* Floating inset body sheet */}
      <div className="tboat-sheet flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="skills-library max-w-[1088px] mx-auto px-6 pt-5 pb-6 space-y-5">
          {!shared && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)]">
              <div className="collection-tabs flex flex-wrap items-center gap-3">
                {tabs.map(({ id, label }) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={selectedTab === id}
                    className="px-2 py-2 text-body-sm text-[var(--ink-secondary)] aria-pressed:text-[var(--accent-ink)]"
                    onClick={() => {
                      clearFilters()
                      setTab(id)
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2.5 py-0.5 text-micro font-medium text-[var(--ink-secondary)]">
                <HardDrive strokeWidth={1.5} className="size-3 text-[var(--accent-ink)]" />
                {zh ? '仅存本机 · 不上传服务器' : 'Local only · never uploaded'}
              </span>
            </div>
          )}
          {!shared && selectedTab === 'library' ? (
            <div className="animate-tab-enter space-y-4">
              {loadingPersonalSkills ? (
                <div className="flex items-center justify-center gap-2 py-16 text-body-sm text-[var(--ink-muted)]">
                  <Loader2 className="size-4 animate-spin" />{t('skills.detail.loading')}
                </div>
              ) : personalSkills.length === 0 ? (
                <div className="py-16 text-center">
                  <HardDrive className="mx-auto size-6 text-[var(--accent-ink)]" strokeWidth={1.5} />
                  <h2 className="mt-3 font-display text-title font-semibold text-[var(--ink-primary)]">
                    {zh ? '暂无本机个人技能' : 'No local personal skills yet'}
                  </h2>
                  <p className="mx-auto mt-2 max-w-[50ch] text-body-sm leading-relaxed text-[var(--ink-secondary)]">
                    {zh
                      ? '个人技能 100% 存储在你的本机磁盘，自动镜像到本地 Codex 与 Antigravity 目录（不上传企业服务器）。'
                      : 'Personal skills stay 100% on your device and mirror locally to Codex and Antigravity without uploading to enterprise servers.'}
                  </p>
                  <button
                    type="button"
                    onClick={openCreatePersonalSkillModal}
                    className="studio-press studio-primary mt-5 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-body-sm"
                  >
                    <Plus strokeWidth={1.5} className="size-3.5" />
                    {t('skills.header.newSkill')}
                  </button>
                </div>
              ) : (
                <div className="skills-index flex flex-col gap-3">
                  {personalSkills
                    .filter(
                      (ps) =>
                        !query ||
                        ps.name.toLowerCase().includes(query) ||
                        ps.slug.toLowerCase().includes(query) ||
                        ps.description.toLowerCase().includes(query)
                    )
                    .map((ps) => (
                      <article
                        key={ps.slug}
                        className="studio-card flex min-w-0 flex-wrap items-center justify-between gap-4 rounded-xl p-4"
                      >
                        <div className="min-w-0 flex-[1_1_300px]">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="skill-name text-body font-semibold text-[var(--ink-primary)]">
                              {ps.name}
                            </span>
                            <span className="studio-meta text-[var(--ink-secondary)]">
                              <HardDrive strokeWidth={1.5} className="size-2.5" />
                              {zh ? '仅存本机' : 'Local only'}
                            </span>
                          </div>
                          {ps.description && (
                            <p className="mt-1 line-clamp-2 text-body-sm leading-relaxed text-[var(--ink-secondary)]">
                              {ps.description}
                            </p>
                          )}
                          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-[var(--ink-muted)]">
                            <code>{ps.slug}</code>
                            <span>{formatRelativeTime(ps.updatedAt)}</span>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2.5 text-caption">
                          {authState?.authenticated && teamId && canEdit && (
                            <button
                              type="button"
                              disabled={sharingSkillSlug === ps.slug}
                              onClick={() => void handleSharePersonalSkillToTeam(ps)}
                              className="inline-flex items-center gap-1 text-caption text-[var(--accent-ink)] hover:underline disabled:opacity-50"
                            >
                              {sharingSkillSlug === ps.slug ? (
                                <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
                              ) : (
                                <Share2 strokeWidth={1.5} className="size-3.5" />
                              )}
                              {zh ? '复制分享到团队' : 'Share copy to team'}
                            </button>
                          )}
                          {((ps.version ?? 1) > 1 || ps.updatedAt !== ps.createdAt) && (
                            <button
                              type="button"
                              disabled={rollingBackSkillSlug === ps.slug}
                              onClick={() => void handleRollbackPersonalSkill(ps)}
                              className="inline-flex items-center gap-1 text-caption text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:underline disabled:opacity-50"
                            >
                              {rollingBackSkillSlug === ps.slug ? (
                                <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
                              ) : (
                                <RotateCcw strokeWidth={1.5} className="size-3.5" />
                              )}
                              {zh ? '回滚上一版' : 'Rollback'}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => openEditPersonalSkillModal(ps)}
                            className="inline-flex items-center gap-1 text-caption text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:underline"
                          >
                            <Pencil strokeWidth={1.5} className="size-3.5" />
                            {t('memories.action.edit')}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeletePersonalSkill(ps.slug)}
                            className="inline-flex items-center gap-1 text-caption text-[var(--ink-muted)] hover:text-rose-600"
                          >
                            <Trash2 strokeWidth={1.5} className="size-3.5" />
                            {t('memories.action.delete')}
                          </button>
                        </div>
                      </article>
                    ))}
                </div>
              )}
            </div>
          ) : loading ? (
            <div className="flex items-center justify-center gap-2 py-16 text-body-sm text-[var(--ink-muted)]">
              <Loader2 className="size-4 animate-spin" />{t('skills.detail.loading')}
            </div>
          ) : loadFailed ? (
            <div className="py-16 text-center text-body-sm text-[var(--ink-secondary)]">
              {t('skills.toast.loadFailed')}
              <button type="button" onClick={() => void loadAll()} className="ms-3 text-[var(--accent-ink)] underline">
                {t('skills.header.refresh')}
              </button>
            </div>
          ) : (selectedTab === 'library' || selectedTab === 'inactive') && (
            <div className="animate-tab-enter space-y-4">
              {(shared || selectedTab === 'inactive') && <KnowledgeFilters
                catalog={knowledgeCatalog}
                departmentId={departmentFilter}
                domain={selectedDomain}
                onChange={(id, domain) => {
                  setDepartmentFilter(id)
                  setDomainFilter(domain)
                }}
              />}
              {(published.length > 0 || selectedTab === 'inactive' || hasFilters) && (
                <div className="flex flex-wrap items-center gap-3">
                  <div className="relative min-w-[220px] flex-1">
                    <Search strokeWidth={1.5} className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-[var(--ink-muted)]" />
                    <input
                      type="search"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      aria-label={t('skills.library.searchPlaceholder')}
                      placeholder={t('skills.library.searchPlaceholder')}
                      className="studio-control w-full rounded-lg py-2 pe-3 ps-9 text-body-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:ring-1 focus:ring-[var(--accent-ring)] focus:outline-none"
                    />
                  </div>
                  {!!domainOptions.length && (
                    <StudioSelect
                      className="w-[136px]"
                      value={selectedDomain}
                      options={[{ value: '', label: t('knowledge.allDomains') }, ...domainOptions]}
                      onChange={setDomainFilter}
                    />
                  )}
                  {shared && (
                    <StudioSelect<'all' | 'mandatory' | 'optional'>
                      className="w-[148px]"
                      value={libraryFilter}
                      options={[
                        { value: 'all', label: t('skills.library.filterAll') },
                        { value: 'mandatory', label: t('skills.library.filterMandatory') },
                        { value: 'optional', label: t('skills.library.filterOptional') }
                      ]}
                      onChange={setLibraryFilter}
                    />
                  )}
                  {hasFilters && (
                    <button type="button" onClick={clearFilters}
                      className="text-caption text-[var(--accent-ink)] hover:underline">
                      {t('memories.search.clear')}
                    </button>
                  )}
                </div>
              )}
              {filteredSkills.length === 0 ? (
                <div className="py-16 text-center">
                  <SkillsSparkIcon size={26} className="mx-auto" />
                  <h2 className="mt-3 font-display text-title font-semibold text-[var(--ink-primary)]">
                    {t(hasFilters ? 'skills.library.emptyTitle' : 'skills.library.firstTitle')}
                  </h2>
                  <p className="mx-auto mt-2 max-w-[50ch] text-body-sm leading-relaxed text-[var(--ink-secondary)]">
                    {t(hasFilters ? 'skills.library.emptyDesc' : 'skills.library.firstDesc')}
                  </p>
                  {!hasFilters && (drafts.length > 0 || canEdit) && (
                    <button type="button" className="studio-press studio-primary mt-5 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-body-sm"
                      onClick={() => drafts.length ? setTab('drafts') : setShowCreateSkill(true)}>
                      {drafts.length ? t('skills.tabs.drafts', { count: drafts.length }) : t('skills.header.newSkill')}
                    </button>
                  )}
                </div>
              ) : (
                <div className="skills-index flex flex-col gap-3">
                  {filteredSkills.map((sk) => {
                    const synced = syncedBySkillId.get(sk.id)
                    const fileCount = sk.fileCount ?? synced?.fileCount
                    const totalSize = sk.totalSize ?? synced?.totalSize
                    const containsScripts = sk.containsScripts ?? synced?.containsScripts
                    const scriptCount = sk.scriptCount ?? synced?.scriptCount
                    const subSkills = sk.subSkills?.length ? sk.subSkills : synced?.subSkills
                    const requires = sk.requires?.length ? sk.requires : synced?.requires
                    const effectiveDocsOnly = isSkillDocsOnly(sk.id)
                    const bundleHash = sk.bundleHash ?? synced?.bundleHash
                    return (
                      <article key={sk.id} className="studio-card flex min-w-0 flex-wrap items-center justify-between gap-4 rounded-xl p-4">
                        <div className="min-w-0 flex-[1_1_300px]">
                          <button type="button" onClick={() => void openSkillDetail(sk.id)}
                            className="block w-full text-start [overflow-wrap:anywhere]">
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="skill-name text-body font-semibold text-[var(--ink-primary)]">{sk.name}</span>
                              <span className="studio-meta text-[var(--ink-secondary)]">{scopeLabel(sk)}</span>
                              {selectedTab === 'inactive' ? (
                                <span className="text-caption text-[var(--ink-muted)]">{inactiveLabel(sk)}</span>
                              ) : shared && (
                                <span className="text-caption text-[var(--ink-muted)]">
                                  {t(sk.enforcementMode === 'mandatory' ? 'skills.library.badgeMandatory' : 'skills.library.badgeOptional')}
                                </span>
                              )}
                              <SkillBundleBadges
                                fileCount={fileCount}
                                totalSize={totalSize}
                                containsScripts={containsScripts}
                                scriptCount={scriptCount}
                                effectiveDocsOnly={effectiveDocsOnly}
                                subSkills={subSkills}
                                requires={requires}
                                bundleHash={bundleHash}
                              />
                              {sk.insights?.needsReview && <SkillReviewFlag />}
                            </span>
                            <span className="mt-1 line-clamp-2 text-body-sm leading-relaxed text-[var(--ink-secondary)]">
                              {sk.description || t('skills.library.noDescription')}
                            </span>
                          </button>
                          {sk.learning && <SkillTopics learning={sk.learning} compact
                            onQuery={label => setSearchQuery(searchQuery === label ? '' : label)}
                            onDomain={domain => setDomainFilter(selectedDomain === resolveDomain(domain) ? '' : domain)}
                          />}
                          <SkillBundleMetaList subSkills={subSkills} requires={requires} />
                          <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-[var(--ink-muted)]">
                            <code>{sk.slug}</code>
                            {sk.publishedVersion && <span>v{sk.publishedVersion}</span>}
                            <span>{sk.targetAgents.map((a) => a === 'codex' ? 'Codex' : 'Antigravity').join(' · ')}</span>
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-caption">
                          <SkillUsage skill={sk} />
                          {addAction(sk)}
                          <button type="button" onClick={() => void openSkillDetail(sk.id)}
                            className="inline-flex items-center gap-1 text-caption text-[var(--accent-ink)] hover:underline">
                            <Clock className="size-3.5" />
                            {t('skills.library.review')}
                          </button>
                        </div>
                      </article>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* Tab 2: Pending Drafts */}
          {selectedTab === 'drafts' && !loading && !loadFailed && (
            <div key="tab-drafts" className="animate-tab-enter space-y-4">
              <div className="flex items-center gap-2.5 text-caption text-[var(--ink-secondary)]">
                <Sparkles strokeWidth={1.5} className="w-4 h-4 text-[var(--accent-ink)] shrink-0" />
                <span>{t('skills.drafts.banner')}</span>
              </div>

              {drafts.length === 0 ? (
                <div className="py-14 text-center">
                  <CheckCircle2 strokeWidth={1.5} className="w-6 h-6 text-emerald-500 mx-auto mb-2" />
                  <div className="text-body-sm font-medium text-[var(--ink-primary)]">
                    {t('skills.drafts.emptyTitle')}
                  </div>
                  <p className="mt-1 text-caption text-[var(--ink-muted)]">
                    {t('skills.drafts.emptyDesc')}
                  </p>
                </div>
              ) : (
                drafts.map((draft) => {
                  const target = skills.find(skill => skill.id === draft.skillId)
                  const staleReferences = draft.skillScope === 'team' ? draft.insights?.changedMemoryIds.length ?? 0 : 0
                  const hasParent = !!target && isAvailable(target) && !!draft.currentPublishedContent
                  const draftFileCount = draft.fileCount ?? draft.bundleFiles?.length ?? 1
                  const isBundleDraft =
                    draftFileCount > 1 ||
                    Boolean(draft.containsScripts) ||
                    (draft.subSkills?.length ?? 0) > 0 ||
                    (draft.requires?.length ?? 0) > 0
                  const defaultMode: 'preview' | 'files' | 'diff' | 'split' = hasParent
                    ? 'diff'
                    : isBundleDraft
                      ? 'files'
                      : 'preview'
                  const mode = draftViewMode[draft.id] ?? defaultMode
                  const isBusy = busyDraftId === draft.id
                  const isRejecting = rejectingKey === draft.id
                  const gate = draft.gateReport

                  const decisionBadge =
                    draft.decision === 'merge'
                      ? {
                          label: t('skills.drafts.decisionMerge'),
                          cls: 'text-[var(--accent-ink)]'
                        }
                      : draft.decision === 'update'
                        ? {
                            label: t('skills.drafts.decisionUpdate'),
                            cls: 'text-amber-700 dark:text-amber-400'
                          }
                        : {
                            label: t('skills.drafts.decisionCreate'),
                            cls: 'text-emerald-700 dark:text-emerald-400'
                          }

                  return (
                    <div
                      key={draft.id}
                      className="border-b border-[var(--border-hairline)] pb-4 last:border-b-0"
                    >
                      {/* Draft header */}
                      <div className="flex flex-wrap items-start justify-between gap-4 py-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className={`studio-meta font-medium ${decisionBadge.cls}`}>
                              {decisionBadge.label}
                            </span>
                            <h3 className="text-title-sm font-semibold text-[var(--ink-primary)]">
                              {draft.name}
                            </h3>
                            <span className="text-caption font-mono text-[var(--ink-muted)]">
                              {draft.skillSlug} · {draft.currentPublishedVersion && <>v{draft.currentPublishedVersion} → </>}v{draft.version}
                            </span>
                            <span className="text-caption text-[var(--ink-secondary)]">
                              {target ? scopeLabel(target) : t(draft.skillScope === 'private' ? 'memories.scope.private' : 'knowledge.team')}
                              {draft.enforcementMode === 'mandatory' && <> · {t('skills.library.badgeMandatory')}</>}
                            </span>
                            <SkillBundleBadges
                              fileCount={draftFileCount}
                              totalSize={draft.totalSize}
                              containsScripts={draft.containsScripts}
                              scriptCount={draft.scriptCount}
                              effectiveDocsOnly={isSkillDocsOnly(draft.skillId)}
                              subSkills={draft.subSkills}
                              requires={draft.requires}
                              bundleHash={draft.bundleHash}
                            />
                          </div>
                          <DraftContext draft={draft} skills={skills} />
                          <SkillBundleMetaList subSkills={draft.subSkills} requires={draft.requires} />
                          <div className="mt-2 flex items-center gap-3 flex-wrap text-caption">
                            <span
                              className={`inline-flex items-center gap-1 ${
                                gate?.secretScanPassed
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-rose-600 dark:text-rose-400'
                              }`}
                            >
                              {gate?.secretScanPassed ? (
                                <ShieldCheck strokeWidth={1.5} className="w-3.5 h-3.5" />
                              ) : (
                                <ShieldAlert strokeWidth={1.5} className="w-3.5 h-3.5" />
                              )}
                              {gate?.secretScanPassed
                                ? t('skills.drafts.gateSecretPassed')
                                : t('skills.drafts.gateSecretFailed')}
                            </span>
                            <span
                              className={`inline-flex items-center gap-1 ${
                                gate?.structureGatePassed
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-amber-600 dark:text-amber-400'
                              }`}
                            >
                              {gate?.structureGatePassed ? (
                                <CheckCircle2 strokeWidth={1.5} className="w-3.5 h-3.5" />
                              ) : (
                                <XCircle strokeWidth={1.5} className="w-3.5 h-3.5" />
                              )}
                              {gate?.structureGatePassed
                                ? t('skills.drafts.gateStructurePassed')
                                : t('skills.drafts.gateStructureFailed')}
                            </span>
                            <span className="text-[var(--ink-muted)] inline-flex items-center gap-1">
                              <Clock strokeWidth={1.5} className="w-3 h-3" />
                              {formatRelativeTime(draft.createdAt)}
                            </span>
                          </div>
                        </div>

                        {/* View toggle */}
                        {(hasParent || isBundleDraft) && !staleReferences && <div className="flex items-center gap-1 p-0.5 rounded-lg bg-[var(--bg-subtle)] shrink-0">
                          {(
                            [
                              { id: 'files', label: t('skills.bundle.viewFiles', { count: draftFileCount }), show: isBundleDraft },
                              { id: 'preview', label: t('skills.drafts.viewPreview'), show: !isBundleDraft },
                              { id: 'diff', label: t('skills.drafts.viewDiff'), show: hasParent || isBundleDraft },
                              { id: 'split', label: t('skills.drafts.viewSplit'), show: hasParent }
                            ] as const
                          )
                            .filter((x) => x.show)
                            .map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() =>
                                  setDraftViewMode((prev) => ({ ...prev, [draft.id]: opt.id }))
                                }
                                className={`px-2.5 py-1 rounded-md text-caption font-medium transition-colors ${
                                  mode === opt.id
                                    ? 'bg-[var(--bg-elevated)] text-[var(--ink-primary)]'
                                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                                }`}
                              >
                                {opt.label}
                              </button>
                            ))}
                        </div>}
                      </div>

                      {/* Gate findings warning if any */}
                      {gate && !gate.passed && (
                        <div className="px-5 py-2.5 bg-rose-500/8 border-b border-rose-500/20 text-caption text-rose-700 dark:text-rose-300 space-y-1">
                          {(gate.secretFindings || []).map((f, i) => (
                            <div key={i}>
                              {f.filePath && (
                                <code className="me-1.5 font-mono text-micro">
                                  {f.filePath}{f.line ? `:${f.line}` : ''}
                                </code>
                              )}
                              {t('skills.drafts.secretFinding', {
                                label: f.label,
                                snippet: f.snippet
                              })}
                            </div>
                          ))}
                          {(gate.structureChecks || [])
                            .filter((c) => !c.passed)
                            .map((c, i) => (
                              <div key={i}>
                                {t('skills.drafts.structureFinding', { message: c.message })}
                              </div>
                            ))}
                        </div>
                      )}

                      {/* Draft body */}
                      {staleReferences ? (
                        <p className="text-caption text-amber-700 dark:text-amber-400">
                          {t('skills.learning.changed', { count: staleReferences })}
                        </p>
                      ) : mode === 'files' ? (
                        <SkillBundleFileExplorer
                          skillId={draft.skillId}
                          version={draft.version}
                          teamId={teamId || ''}
                          fallbackContent={draft.content}
                          initialFiles={draft.bundleFiles}
                          subSkills={draft.subSkills}
                          requires={draft.requires}
                          containsScripts={draft.containsScripts}
                          scriptCount={draft.scriptCount}
                          effectiveDocsOnly={isSkillDocsOnly(draft.skillId)}
                          totalSize={draft.totalSize}
                          bundleHash={draft.bundleHash}
                          compact
                        />
                      ) : mode === 'diff' ? (
                        <SkillBundleDiffViewer
                          skillId={draft.skillId}
                          teamId={teamId || ''}
                          fromVersion={draft.currentPublishedVersion ?? 0}
                          toVersion={draft.version}
                          fallbackOldContent={draft.currentPublishedContent}
                          fallbackNewContent={draft.content}
                          compact
                        />
                      ) : <div className="studio-inset max-h-[380px] overflow-y-auto p-4">
                        {mode === 'preview' && <RichMarkdown content={draft.content} compact />}
                        {mode === 'split' && (
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div className="min-w-0">
                              <div className="text-micro font-medium text-[var(--ink-muted)] mb-2">
                                {t('skills.drafts.currentPublishedVersion', {
                                  version: draft.currentPublishedVersion ?? ''
                                })}
                              </div>
                              <RichMarkdown content={draft.currentPublishedContent || ''} compact />
                            </div>
                            <div className="min-w-0 border-t border-[var(--border-hairline)] pt-4 md:border-s md:border-t-0 md:ps-4 md:pt-0">
                              <div className="text-micro font-medium text-[var(--accent-ink)] mb-2">
                                {t('skills.drafts.draftVersion', { version: draft.version })}
                              </div>
                              <RichMarkdown content={draft.content} compact />
                            </div>
                          </div>
                        )}
                      </div>}

                      {/* Review footer */}
                      <div className="pt-3">
                        {ownsPrivateSkill(target) ? (
                          isRejecting ? (
                            <div className="flex items-center gap-2">
                              <input
                                autoFocus
                                value={rejectReason}
                                onChange={(e) => setRejectReason(e.target.value)}
                                placeholder={t('skills.drafts.rejectPlaceholder')}
                                className="flex-1 px-3 py-1.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-body-sm text-[var(--ink-primary)] focus:outline-none focus:border-[var(--accent)]"
                              />
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleRejectDraft(draft)}
                                className="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-caption font-medium hover:opacity-90 disabled:opacity-50"
                              >
                                {t('skills.drafts.confirmReject')}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setRejectingKey(null)
                                  setRejectReason('')
                                }}
                                className="px-2.5 py-1.5 rounded-lg text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
                              >
                                {t('skills.action.cancel')}
                              </button>
                            </div>
                          ) : (
                            <div className="flex items-center justify-end gap-2 flex-wrap">
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => {
                                  setRejectingKey(draft.id)
                                  setRejectReason('')
                                }}
                                className="studio-action studio-action-danger"
                              >
                                {t('skills.drafts.reject')}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy || !gate?.passed}
                                onClick={() => void handlePublishDraft(draft)}
                                className="studio-action studio-action-accent"
                              >
                                {isBusy && <Loader2 strokeWidth={1.5} className="w-3.5 h-3.5 animate-spin" />}
                                {t('skills.drafts.approvePublish')}
                              </button>
                            </div>
                          )
                        ) : (
                          <div className="text-caption text-[var(--ink-muted)] text-right">
                            {t('skills.drafts.adminOnlyNotice')}
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          )}

        </div>
      </div>
      </div>

      {/* Skill Detail & Version History Drawer */}
      <MotionDrawer
        open={Boolean(detailSkillId)}
        onClose={closeSkillDetail}
        panelClassName="w-[680px] max-w-[95vw] h-full bg-[var(--bg-canvas)] border-l border-[var(--border-hairline)] flex flex-col"
      >
            <div className="h-[var(--chrome-panel-header-h)] px-5 border-b border-[var(--border-hairline)] flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <div className="text-title-sm font-semibold text-[var(--ink-primary)] truncate">
                  {shownDetailData?.skill.name || t('skills.detail.titleFallback')}
                </div>
                {shownDetailData?.skill && (
                  <div className="text-micro font-mono text-[var(--ink-muted)]">
                    {scopeLabel(shownDetailData.skill)} · {shownDetailData.skill.slug} · v{detailInspectedVersion ?? shownDetailData.skill.publishedVersion ?? shownDetailData.skill.currentVersion}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={closeSkillDetail}
                className="studio-press p-1.5 rounded-lg text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]"
              >
                <X strokeWidth={1.5} className="w-4 h-4" />
              </button>
            </div>

            {!shownDetailData ? (
              <div className="flex-1 flex items-center justify-center gap-2 text-body-sm text-[var(--ink-muted)]">
                <Loader2 strokeWidth={1.5} className="w-4 h-4 animate-spin" />
                <span className="tboat-shimmer-text">{t('skills.detail.loading')}</span>
              </div>
            ) : (() => {
              const detailSkill = shownDetailData.skill
              const detailVersions = shownDetailData.versions
              const activeVerNum =
                detailInspectedVersion ??
                detailSkill.publishedVersion ??
                detailVersions[0]?.version ??
                detailSkill.currentVersion
              const inspectedVersion = detailVersions.find((v) => v.version === activeVerNum)
              const syncedDetail = syncedBySkillId.get(detailSkill.id)
              const detailEffectiveDocsOnly = isSkillDocsOnly(detailSkill.id)
              const sortedDescVersions = [...detailVersions].sort((a, b) => b.version - a.version)

              return (
              <div className="animate-fade-up flex-1 overflow-y-auto p-5 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SkillBundleBadges
                    fileCount={inspectedVersion?.fileCount ?? detailSkill.fileCount ?? syncedDetail?.fileCount}
                    totalSize={inspectedVersion?.totalSize ?? detailSkill.totalSize ?? syncedDetail?.totalSize}
                    containsScripts={inspectedVersion?.containsScripts ?? detailSkill.containsScripts ?? syncedDetail?.containsScripts}
                    scriptCount={inspectedVersion?.scriptCount ?? detailSkill.scriptCount ?? syncedDetail?.scriptCount}
                    effectiveDocsOnly={detailEffectiveDocsOnly}
                    subSkills={inspectedVersion?.subSkills?.length ? inspectedVersion.subSkills : detailSkill.subSkills ?? syncedDetail?.subSkills}
                    requires={inspectedVersion?.requires?.length ? inspectedVersion.requires : detailSkill.requires ?? syncedDetail?.requires}
                    bundleHash={inspectedVersion?.bundleHash ?? detailSkill.bundleHash ?? syncedDetail?.bundleHash}
                  />
                  {addAction(detailSkill)}
                </div>

                {(detailSkill.status !== 'active'
                  ? canRestoreSkill(detailSkill)
                  : canDeprecateOrRollbackSkill(detailSkill)) && (
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => void handleDeprecateOrRestore(detailSkill)}
                      className="studio-action"
                    >
                      <Archive strokeWidth={1.5} className="w-3.5 h-3.5" />
                      {detailSkill.status !== 'active'
                        ? t('skills.detail.restore')
                        : t('skills.detail.deprecate')}
                    </button>
                  </div>
                )}

                <SkillResults skill={detailSkill} />

                {detailDiffRange ? (
                  <div className="border-t border-[var(--border-hairline)] pt-4 space-y-3">
                    {sortedDescVersions.length >= 2 && (
                      <div className="flex flex-wrap items-center gap-2 text-caption">
                        <span className="text-[var(--ink-muted)]">{t('skills.bundle.fromVersion')}</span>
                        <StudioSelect
                          className="w-[100px]"
                          value={String(detailDiffRange.from)}
                          options={[
                            { value: '0', label: 'v0' },
                            ...sortedDescVersions.map((v) => ({ value: String(v.version), label: `v${v.version}` }))
                          ]}
                          onChange={(val) =>
                            setDetailDiffRange((prev) =>
                              prev ? { ...prev, from: Number(val) } : null
                            )
                          }
                        />
                        <span className="text-[var(--ink-muted)]">→ {t('skills.bundle.toVersion')}</span>
                        <StudioSelect
                          className="w-[100px]"
                          value={String(detailDiffRange.to)}
                          options={sortedDescVersions.map((v) => ({
                            value: String(v.version),
                            label: `v${v.version}`
                          }))}
                          onChange={(val) =>
                            setDetailDiffRange((prev) =>
                              prev ? { ...prev, to: Number(val) } : null
                            )
                          }
                        />
                      </div>
                    )}
                    <SkillBundleDiffViewer
                      skillId={detailSkill.id}
                      teamId={teamId || ''}
                      fromVersion={detailDiffRange.from}
                      toVersion={detailDiffRange.to}
                      fallbackOldContent={
                        detailDiffRange.from > 0
                          ? (detailVersions.find((v) => v.version === detailDiffRange.from)?.content ?? null)
                          : ''
                      }
                      fallbackNewContent={detailVersions.find((v) => v.version === detailDiffRange.to)?.content ?? detailSkill.content}
                      onClose={() => setDetailDiffRange(null)}
                    />
                  </div>
                ) : isAvailable(detailSkill) || inspectedVersion ? (
                  <div className="border-t border-[var(--border-hairline)] pt-4 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-caption font-medium text-[var(--ink-muted)]">
                        {t('skills.detail.activeContentHeading')} · v{activeVerNum}
                      </div>
                      {sortedDescVersions.length >= 2 && (
                        <button
                          type="button"
                          onClick={() => {
                            const to = sortedDescVersions[0]!.version
                            const from = sortedDescVersions[1]!.version
                            setDetailDiffRange({ from, to })
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-2 py-1 text-micro font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                        >
                          <GitCompareArrows strokeWidth={1.5} className="size-3.5" />
                          {t('skills.bundle.compareVersions')}
                        </button>
                      )}
                    </div>
                    <SkillBundleFileExplorer
                      skillId={detailSkill.id}
                      version={activeVerNum}
                      teamId={teamId || ''}
                      fallbackContent={inspectedVersion?.content ?? detailSkill.content ?? t('skills.detail.noPublishedContent')}
                      initialFiles={inspectedVersion?.bundleFiles}
                      subSkills={inspectedVersion?.subSkills?.length ? inspectedVersion.subSkills : detailSkill.subSkills ?? syncedDetail?.subSkills}
                      requires={inspectedVersion?.requires?.length ? inspectedVersion.requires : detailSkill.requires ?? syncedDetail?.requires}
                      containsScripts={inspectedVersion?.containsScripts ?? detailSkill.containsScripts ?? syncedDetail?.containsScripts}
                      scriptCount={inspectedVersion?.scriptCount ?? detailSkill.scriptCount ?? syncedDetail?.scriptCount}
                      effectiveDocsOnly={detailEffectiveDocsOnly}
                      totalSize={inspectedVersion?.totalSize ?? detailSkill.totalSize ?? syncedDetail?.totalSize}
                      bundleHash={inspectedVersion?.bundleHash ?? detailSkill.bundleHash ?? syncedDetail?.bundleHash}
                    />
                  </div>
                ) : (
                  <p className="text-body-sm text-[var(--ink-secondary)]">{inactiveLabel(detailSkill)}</p>
                )}

                <div>
                  <div className="mb-2.5 flex items-center justify-between gap-2">
                    <div className="text-body-sm font-semibold text-[var(--ink-primary)]">
                      {t('skills.detail.versionHistory', { count: detailVersions.length })}
                    </div>
                    {sortedDescVersions.length >= 2 && (
                      <button
                        type="button"
                        onClick={() => {
                          if (detailDiffRange) {
                            setDetailDiffRange(null)
                          } else {
                            setDetailDiffRange({
                              from: sortedDescVersions[1]!.version,
                              to: sortedDescVersions[0]!.version
                            })
                          }
                        }}
                        className="inline-flex items-center gap-1 text-caption text-[var(--accent-ink)] hover:underline"
                      >
                        <GitCompareArrows strokeWidth={1.5} className="size-3.5" />
                        {detailDiffRange ? t('skills.bundle.closeDiff') : t('skills.bundle.compareVersions')}
                      </button>
                    )}
                  </div>
                  <div className="divide-y divide-[var(--border-hairline)]">
                    {detailVersions.map((ver, idx) => {
                      const prevVersion = resolveVersionDiffFromVersion(detailVersions, idx)
                      const isInspected = !detailDiffRange && activeVerNum === ver.version
                      return (
                      <div
                        key={ver.id}
                        className="flex items-start justify-between gap-3 py-3"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-body-sm font-semibold text-[var(--ink-primary)]">
                              v{ver.version}
                            </span>
                            <span className="studio-meta text-[var(--ink-secondary)]">
                              {ver.status === 'published'
                                ? isAvailable(detailSkill) ? t('skills.detail.statusPublished') : inactiveLabel(detailSkill)
                                : ver.status === 'draft'
                                  ? t('skills.detail.statusDraft')
                                  : ver.status === 'rejected'
                                    ? t('skills.detail.statusRejected')
                                    : t('skills.detail.statusHistorical')}
                            </span>
                            <span className="text-micro text-[var(--ink-muted)]">
                              {formatDateTime(ver.createdAt)}
                            </span>
                            <SkillBundleBadges
                              fileCount={ver.fileCount ?? ver.bundleFiles?.length}
                              totalSize={ver.totalSize}
                              containsScripts={ver.containsScripts}
                              scriptCount={ver.scriptCount}
                              subSkills={ver.subSkills}
                              requires={ver.requires}
                              bundleHash={ver.bundleHash}
                            />
                          </div>
                          {(ver.changeSummary || ver.learning?.reason) && (
                            <p className="mt-1 text-caption text-[var(--ink-secondary)]">
                              {ver.changeSummary || ver.learning?.reason}
                            </p>
                          )}
                          {ver.status === 'superseded' && ver.insights && <SkillOutcomes stats={ver.insights} />}
                          {ver.rejectionReason && (
                            <p className="mt-1 text-caption text-rose-600 dark:text-rose-400">
                              {t('skills.detail.rejectionReason', { reason: ver.rejectionReason })}
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setDetailDiffRange(null)
                              setDetailInspectedVersion(ver.version)
                            }}
                            className={`studio-action ${isInspected ? 'studio-action-accent' : ''}`}
                          >
                            <FolderTree strokeWidth={1.5} className="w-3 h-3" />
                            {t('skills.bundle.inspectVersion')}
                          </button>
                          <button
                            type="button"
                            onClick={() => setDetailDiffRange({ from: prevVersion, to: ver.version })}
                            className="studio-action"
                          >
                            <GitCompareArrows strokeWidth={1.5} className="w-3 h-3" />
                            {t('skills.bundle.diffWithPrevious')}
                          </button>
                          {canDeprecateOrRollbackSkill(detailSkill) &&
                            detailSkill.status === 'active' &&
                            ver.status === 'superseded' && (
                            <button
                              type="button"
                              onClick={() => void handleRollback(detailSkill, ver.version)}
                              className="studio-action"
                            >
                              <RotateCcw strokeWidth={1.5} className="w-3 h-3" />
                              {t('skills.detail.rollback')}
                            </button>
                          )}
                        </div>
                      </div>
                      )
                    })}
                  </div>
                </div>
              </div>
              )
            })()}
      </MotionDrawer>

      {/* Create Skill Modal */}
      <MotionModal
        open={showCreateSkill}
        onClose={() => setShowCreateSkill(false)}
        variant="dialog"
        panelClassName="studio-popover w-full max-w-[600px] max-h-[90vh] flex flex-col rounded-2xl overflow-hidden"
      >
        <form
          onSubmit={(e) => void handleCreateSkill(e)}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
            <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-5">
              <h3 className="text-title-sm font-semibold text-[var(--ink-primary)]">
                {t('skills.createModal.title')}
              </h3>
              <button
                type="button"
                onClick={() => setShowCreateSkill(false)}
                className="flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                <X strokeWidth={1.5} className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 overflow-y-auto space-y-3.5">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-caption font-medium text-[var(--ink-secondary)] mb-1">
                    {t('skills.createModal.nameLabel')}
                  </label>
                  <input
                    required
                    minLength={2}
                    value={skName}
                    onChange={(e) => {
                      setSkName(e.target.value)
                      if (!skSlugTouched) setSkSlug(slugify(e.target.value))
                    }}
                    placeholder={t('skills.createModal.namePlaceholder')}
                    className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-body-sm text-[var(--ink-primary)]"
                  />
                </div>
                <div>
                  <label className="block text-caption font-medium text-[var(--ink-secondary)] mb-1">
                    {t('skills.createModal.slugLabel')}
                  </label>
                  <input
                    required
                    value={skSlug}
                    onChange={(e) => {
                      setSkSlugTouched(true)
                      setSkSlug(e.target.value)
                    }}
                    placeholder="weekly-report"
                    className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-body-sm font-mono text-[var(--ink-primary)]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-caption font-medium text-[var(--ink-secondary)] mb-1">
                  {t('skills.createModal.descLabel')}
                </label>
                <input
                  required
                  minLength={5}
                  value={skDesc}
                  onChange={(e) => setSkDesc(e.target.value)}
                  placeholder={t('skills.createModal.descPlaceholder')}
                  className="w-full px-3 py-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-body-sm text-[var(--ink-primary)]"
                />
              </div>

              {(!!departmentOptions.length || !!domainOptions.length) && (
                <div className="grid grid-cols-2 gap-3 text-caption text-[var(--ink-secondary)]">
                  {!!departmentOptions.length && (
                    <div>
                      <div className="mb-1 font-medium">{t('memories.scope.department')}</div>
                      <StudioSelect
                        className="w-full"
                        value={skDepartmentId}
                        options={[{ value: '', label: t('knowledge.team') }, ...departmentOptions]}
                        onChange={setSkDepartmentId}
                      />
                    </div>
                  )}
                  {!!domainOptions.length && (
                    <div>
                      <div className="mb-1 font-medium">{t('memories.filter.domain')}</div>
                      <StudioSelect
                        className="w-full"
                        value={resolveDomain(skDomain)}
                        options={[{ value: '', label: t('knowledge.unspecified') }, ...domainOptions]}
                        onChange={setSkDomain}
                      />
                    </div>
                  )}
                </div>
              )}
              <div>
                <label className="block text-caption font-medium text-[var(--ink-secondary)] mb-1">
                  {t('skills.createModal.targetAgentsLabel')}
                </label>
                <div className="flex items-center gap-2 py-1">
                  {(['codex', 'antigravity'] as AgentKind[]).map((kind) => {
                    const active = skTargets.includes(kind)
                    return (
                      <button
                        key={kind}
                        type="button"
                        onClick={() =>
                          setSkTargets((prev) =>
                            active ? prev.filter((x) => x !== kind) : [...prev, kind]
                          )
                        }
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-caption font-medium transition ${
                          active
                            ? 'border-[var(--ink-primary)] bg-[var(--accent-soft)] text-[var(--ink-primary)]'
                            : 'border-[var(--border-hairline)] text-[var(--ink-muted)] hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]'
                        }`}
                      >
                        {active && <Check strokeWidth={1.5} className="size-3" />}
                        <span>{kind === 'codex' ? 'Codex' : 'Antigravity'}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div>
                <label className="block text-caption font-medium text-[var(--ink-secondary)] mb-1">
                  {t('skills.createModal.contentLabel')}
                </label>
                <textarea
                  required
                  rows={10}
                  minLength={60}
                  value={skContent}
                  placeholder={t('skills.createModal.defaultTemplate')}
                  onChange={(e) => setSkContent(e.target.value)}
                  className="w-full resize-none px-3 py-2.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-hairline)] text-caption font-mono text-[var(--ink-primary)] leading-relaxed focus:outline-none focus:border-[var(--border-strong)]"
                />
              </div>

            </div>
            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
              <button
                type="button"
                onClick={() => setShowCreateSkill(false)}
                className="inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                {t('skills.action.cancel')}
              </button>
              <button
                type="submit"
                disabled={creatingSkill || !skName.trim() || !skTargets.length}
                className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-50"
              >
                {creatingSkill && <Loader2 strokeWidth={1.5} className="w-3.5 h-3.5 animate-spin" />}
                {t('skills.createModal.submitDraft')}
              </button>
            </div>
        </form>
      </MotionModal>

      {/* Local Personal Skill Create/Edit Modal */}
      <MotionModal
        open={showPersonalSkillModal}
        onClose={() => setShowPersonalSkillModal(false)}
        variant="dialog"
        panelClassName="studio-popover w-full max-w-[600px] max-h-[90vh] flex flex-col rounded-2xl overflow-hidden"
      >
        <form
          onSubmit={(e) => void handleSavePersonalSkill(e)}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-5">
            <h3 className="text-title-sm font-semibold text-[var(--ink-primary)]">
              {editingPersonalSkill
                ? (zh ? '编辑本机个人技能' : 'Edit local personal skill')
                : (zh ? '新建本机个人技能' : 'New local personal skill')}
            </h3>
            <button
              type="button"
              onClick={() => setShowPersonalSkillModal(false)}
              className="flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]"
            >
              <X strokeWidth={1.5} className="w-4 h-4" />
            </button>
          </div>
          <div className="space-y-3.5 overflow-y-auto p-5">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                  {t('skills.createModal.nameLabel')}
                </label>
                <input
                  required
                  value={psName}
                  onChange={(e) => {
                    setPsName(e.target.value)
                    if (!psSlugTouched && !editingPersonalSkill) setPsSlug(slugify(e.target.value))
                  }}
                  placeholder={t('skills.createModal.namePlaceholder')}
                  className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                  {t('skills.createModal.slugLabel')}
                </label>
                <input
                  required
                  disabled={Boolean(editingPersonalSkill)}
                  value={psSlug}
                  onChange={(e) => {
                    setPsSlugTouched(true)
                    setPsSlug(e.target.value)
                  }}
                  placeholder="my-local-skill"
                  className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-body-sm text-[var(--ink-primary)] disabled:opacity-60"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('skills.createModal.descLabel')}
              </label>
              <input
                value={psDesc}
                onChange={(e) => setPsDesc(e.target.value)}
                placeholder={t('skills.createModal.descPlaceholder')}
                className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2 text-body-sm text-[var(--ink-primary)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-caption font-medium text-[var(--ink-secondary)]">
                {t('skills.createModal.contentLabel')}
              </label>
              <textarea
                required
                rows={10}
                value={psContent}
                placeholder={t('skills.createModal.defaultTemplate')}
                onChange={(e) => setPsContent(e.target.value)}
                className="w-full resize-none rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2.5 font-mono text-caption leading-relaxed text-[var(--ink-primary)]"
              />
            </div>
          </div>
          <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
            <span className="inline-flex items-center gap-1 text-micro text-[var(--ink-muted)]">
              <HardDrive strokeWidth={1.5} className="size-3" />
              {zh ? '仅存本机 · 不上传服务器' : 'Local only · never uploaded'}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowPersonalSkillModal(false)}
                className="inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {t('skills.action.cancel')}
              </button>
              <button
                type="submit"
                disabled={savingPersonalSkill || !psName.trim() || !psContent.trim()}
                className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-50"
              >
                {savingPersonalSkill && <Loader2 strokeWidth={1.5} className="h-3.5 w-3.5 animate-spin" />}
                {editingPersonalSkill ? t('memories.editModal.submit') : t('skills.memoryModal.submit')}
              </button>
            </div>
          </div>
        </form>
      </MotionModal>

    </div>
  )
}
