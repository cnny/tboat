import { defaultModelEffort, effortOptions } from '../../shared/agents'
import {
  inferAttachmentImageMime,
  MAX_ATTACHMENT_PREVIEW_BYTES,
  normalizeImageDataUrl
} from '../../shared/attachments'
import { agentName } from '@tboat/protocol'
import type { EnabledAgents } from '../../shared/types'
import { ProjectChoices } from './RequirementProjectPicker'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  ChevronDown,
  ExternalLink,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Loader2,
  MessageCircle,
  Minimize2,
  Plus,
  RefreshCw,
  Settings2,
  Sparkles,
  Trash2,
  X,
  Zap
} from 'lucide-react'
import type {
  AgentKind,
  AgentModelCatalog,
  AiProviderStatus,
  AppSettings,
  LocalAttachment,
  ModelOption,
  OpenInAppInfo,
  PermissionMode,
  Project,
  ReasoningEffort,
  ServiceTier,
  SessionUsage,
  StageProjectBinding,
  StageProjectSuggestion,
  SwitchSessionConfigPatch,
  WorktreeStatusInfo
} from '../../shared/types'
import { useI18n } from '../i18n'
import {
  basename,
  EFFORT_META,
  formatTokens,
  PERMISSION_MODE_META,
  PERMISSION_MODE_ORDER
} from '../lib/utils'
import { PortalPopover } from './Motion'

import { EngineIcon } from './BrandMark'


export type ComposerPopoverId = 'project' | 'model' | 'effort' | 'permission' | 'usage' | null

const PROJECT_MENU_ROW = 'flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-start text-body-sm transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40'

export const COMPOSER_TEXTAREA_CLASS = 'w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-body leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] outline-none'
export const COMPOSER_TOOL_CLASS = 'studio-press flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
export const COMPOSER_SUBMIT_CLASS = 'composer-submit studio-press ml-1.5 flex size-8 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-fg)] shadow-[0_1px_3px_color-mix(in_srgb,var(--accent)_32%,transparent)] transition-[background-color,opacity] duration-150 hover:bg-[var(--accent-hover)] disabled:opacity-25'

export function chatWidthClass(width: AppSettings['chatWidth']): string {
  return width === 'full' ? 'max-w-none' : width === 'wide' ? 'max-w-[980px]' : 'max-w-[780px]'
}

export function shouldSubmitComposer(e: React.KeyboardEvent<HTMLTextAreaElement>, sendKey: AppSettings['sendKey']): boolean {
  if (e.key !== 'Enter' || e.nativeEvent.isComposing) return false
  return sendKey === 'cmd_enter' ? e.metaKey || e.ctrlKey : !e.shiftKey
}

function readFileAsDataUrl(file: File): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })
}

function collectTransferFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return []
  if (data.files && data.files.length > 0) return Array.from(data.files)
  const fallback: File[] = []
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file) fallback.push(file)
  }
  return fallback
}

function localFileAttachment(file: File): LocalAttachment | null {
  const filePath = window.tboat.workspace.getPathForFile(file)
  if (!filePath) return null
  const imageMime = inferAttachmentImageMime({
    name: file.name,
    path: filePath,
    mimeType: file.type
  })
  return {
    id: crypto.randomUUID(),
    path: filePath,
    name: file.name || basename(filePath),
    kind: imageMime ? 'image' : 'file',
    size: file.size,
    mimeType: imageMime || file.type || undefined
  }
}

export function useComposerAttachments() {
  const [attachments, setAttachments] = useState<LocalAttachment[]>([])

  const addFiles = (files: LocalAttachment[]) => {
    if (!files.length) return
    setAttachments((prev) => {
      const seen = new Set(prev.map((item) => item.path))
      return [...prev, ...files.filter((file) => !seen.has(file.path))]
    })
  }

  const hydrateAndSaveImages = async (
    localEntries: Array<{ attachment: LocalAttachment; file: File }>,
    inlineImages: File[]
  ): Promise<void> => {
    for (const { attachment, file } of localEntries) {
      if (attachment.kind !== 'image') continue
      if (file.size <= 0 || file.size > MAX_ATTACHMENT_PREVIEW_BYTES) continue
      const rawDataUrl = await readFileAsDataUrl(file)
      if (!rawDataUrl) continue
      const previewDataUrl = normalizeImageDataUrl(rawDataUrl, attachment.mimeType)
      setAttachments((prev) =>
        prev.map((item) =>
          item.id === attachment.id && !item.previewDataUrl ? { ...item, previewDataUrl } : item
        )
      )
    }

    for (const image of inlineImages) {
      const rawDataUrl = await readFileAsDataUrl(image)
      if (!rawDataUrl) continue
      const imageMime =
        inferAttachmentImageMime({ name: image.name, mimeType: image.type }) || image.type || 'image/png'
      const dataUrl = normalizeImageDataUrl(rawDataUrl, imageMime)
      const commaIdx = dataUrl.indexOf(',')
      const dataBase64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl
      try {
        const saved = await window.tboat.agent.saveClipboardImage({
          dataBase64,
          mimeType: imageMime
        })
        setAttachments((prev) => [
          ...prev,
          { ...saved, previewDataUrl: saved.previewDataUrl || dataUrl }
        ])
      } catch {
        // ignore
      }
    }
  }

  const handlePickFiles = async (): Promise<void> => {
    const res = await window.tboat.workspace.pickFiles()
    if (!res.canceled) addFiles(res.files)
  }

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>): Promise<void> => {
    if (!window.tboat) return
    const pastedFiles = collectTransferFiles(e.clipboardData)
    if (!pastedFiles.length) return
    const localEntries: Array<{ attachment: LocalAttachment; file: File }> = []
    const inlineImages: File[] = []
    for (const file of pastedFiles) {
      // Keep copied files as local path references, preserving image classification for image files.
      const attachment = localFileAttachment(file)
      if (attachment) localEntries.push({ attachment, file })
      else if (file.type.startsWith('image/')) inlineImages.push(file)
    }
    if (!localEntries.length && !inlineImages.length) return

    e.preventDefault()
    addFiles(localEntries.map((entry) => entry.attachment))
    await hydrateAndSaveImages(localEntries, inlineImages)
  }

  const handleDrop = (e: React.DragEvent): void => {
    e.preventDefault()
    if (!window.tboat) return
    const droppedFiles = collectTransferFiles(e.dataTransfer)
    if (!droppedFiles.length) return
    const localEntries: Array<{ attachment: LocalAttachment; file: File }> = []
    const inlineImages: File[] = []
    for (const file of droppedFiles) {
      const attachment = localFileAttachment(file)
      if (attachment) localEntries.push({ attachment, file })
      else if (file.type.startsWith('image/')) inlineImages.push(file)
    }
    if (!localEntries.length && !inlineImages.length) return
    addFiles(localEntries.map((entry) => entry.attachment))
    void hydrateAndSaveImages(localEntries, inlineImages)
  }

  return { attachments, setAttachments, handlePickFiles, handlePaste, handleDrop }
}

export function useComposerHeight(ref: React.RefObject<HTMLTextAreaElement | null>, text: string) {
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 196)}px`
  }, [ref, text])
}

export function CompactionStatus({
  startedAt,
  auto,
  onSkip
}: {
  startedAt: number
  auto?: boolean
  onSkip?: () => void
}): React.JSX.Element {
  const { locale, t } = useI18n()
  const zh = locale.startsWith('zh')
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  return (
    <div className="animate-fade-up mb-2 flex justify-center" role="status">
      <span className="inline-flex items-center gap-2 rounded-full bg-[var(--bg-subtle)] px-3 py-1 text-caption text-[var(--ink-secondary)]">
        <Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin text-[var(--accent-ink)]" />
        <span>{t('app.toast.compacting')}</span>
        <span aria-hidden className="tabular-nums text-[var(--ink-muted)]">
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
        </span>
        {auto && onSkip ? (
          <button
            type="button"
            onClick={onSkip}
            className="studio-press ml-0.5 rounded px-1.5 py-0.5 text-micro font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            {zh ? '跳过' : 'Skip'}
          </button>
        ) : null}
      </span>
    </div>
  )
}

function UsageRing({ percent, large = false }: { percent: number; large?: boolean }) {
  const radius = large ? 9 : 7.5
  return (
    <svg
      aria-hidden
      className={large ? 'size-12 -rotate-90' : 'size-3.5 -rotate-90'}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={large ? 1.5 : 2.5}
    >
      <circle cx="10" cy="10" r={radius} strokeOpacity={large ? 0.12 : 0.22} />
      <circle
        cx="10"
        cy="10"
        r={radius}
        pathLength="100"
        strokeDasharray="100"
        strokeDashoffset={100 - percent}
        strokeLinecap="round"
        className="transition-[stroke-dashoffset] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
      />
    </svg>
  )
}

export interface ComposerProjectControl {
  primaryLocked?: boolean
  additionalDirectories?: string[]
  onChangeDirectories?: (dirs: string[]) => Promise<void>
  mode: 'session' | 'requirement'
  activeProject: Project | null
  projects: Project[]
  workspacePath?: string | null
  worktreePath?: string | null
  worktreeBranch?: string | null
  stageBinding?: StageProjectBinding | null
  stageProjectSuggestion?: StageProjectSuggestion | null
  onAcceptStageProjectSuggestion?: (projectId: string) => void | Promise<void>
  onOpenAddProject?: () => void
  ensuringWorktree?: boolean
  openInApps?: OpenInAppInfo[]
  defaultOpenInAppId?: string
  projectIds?: string[]
  onSelectProjects?: (ids: string[]) => Promise<void>
  onSelectProject?: (projectId: string | null) => Promise<void>
  onPickFolder?: () => Promise<void>
  onEditProject?: (project: Project) => void
  onRematchProject?: () => Promise<void>
  onCreateProject?: () => void
  onWorktreeCleaned?: (worktreePath: string) => Promise<void>
}

interface ComposerControlsProps {
  agentType: AgentKind
  modelId: string | null
  reasoningEffort: ReasoningEffort | null
  serviceTier: ServiceTier
  permissionMode: PermissionMode
  usage: SessionUsage | null
  lastTurnDurationMs?: number | null
  showUsageMetrics?: boolean
  projectControl?: ComposerProjectControl | null
  stageProjectSuggestion?: StageProjectSuggestion | null
  onAcceptStageProjectSuggestion?: (projectId: string) => void | Promise<void>
  onOpenAddProject?: () => void
  providers?: AiProviderStatus[]
  enabledAgents?: EnabledAgents
  modelCatalog: Partial<Record<AgentKind, AgentModelCatalog>>
  openPopover: ComposerPopoverId
  onOpenPopoverChange: (next: ComposerPopoverId) => void
  onSwitchConfig: (patch: SwitchSessionConfigPatch) => Promise<void>
  onRefreshCatalog: () => Promise<void>
  compactDisabled: boolean
  onCompact: () => Promise<void>
  onOpenProviderSettings?: (kind?: AgentKind) => void
}

export function ComposerControls({
  agentType,
  modelId,
  reasoningEffort,
  serviceTier,
  permissionMode,
  usage,
  showUsageMetrics = true,
  projectControl = null,
  stageProjectSuggestion = null,
  onAcceptStageProjectSuggestion,
  onOpenAddProject,
  providers = [],
  enabledAgents,
  modelCatalog,
  openPopover,
  onOpenPopoverChange,
  onSwitchConfig,
  onRefreshCatalog,
  compactDisabled,
  onCompact,
  onOpenProviderSettings
}: ComposerControlsProps): React.JSX.Element {
  const { t, locale } = useI18n()
  const zh = locale.startsWith('zh')
  const extras = projectControl?.additionalDirectories ?? []
  const directoryHint = zh
    ? '附加目录沿用当前权限。工作树隔离和代码回退仅覆盖主仓库。'
    : 'Current permissions apply. Worktrees and restore cover the primary repository only.'
  const extraCount = projectControl?.mode === 'requirement' ? (projectControl.projectIds?.length ?? 0) - 1 : extras.length
  const [directoryError, setDirectoryError] = useState('')
  const changeDirectories = async (remove?: string) => {
    if (!projectControl?.onChangeDirectories) return
    setDirectoryError('')
    try {
      if (remove) {
        await projectControl.onChangeDirectories(extras.filter(dir => dir !== remove))
      } else {
        const folder = await window.tboat.workspace.pickFolder()
        if (folder.path && !folder.canceled) await projectControl.onChangeDirectories([...extras, folder.path])
      }
    } catch (err) {
      setDirectoryError(String(err))
    }
  }
  const projectBtnRef = useRef<HTMLButtonElement | null>(null)
  const modelBtnRef = useRef<HTMLButtonElement | null>(null)
  const permissionBtnRef = useRef<HTMLButtonElement | null>(null)
  const usageBtnRef = useRef<HTMLButtonElement | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [wtStatus, setWtStatus] = useState<WorktreeStatusInfo | null>(null)
  const [cleaningWt, setCleaningWt] = useState(false)
  const [cleanupBlocked, setCleanupBlocked] = useState<{
    dirtyCount: number
    dirtyFiles: string[]
  } | null>(null)
  const [cleanupError, setCleanupError] = useState<string | null>(null)

  const projectPopoverOpen = openPopover === 'project'
  const modelPopoverOpen = openPopover === 'model' || openPopover === 'effort'
  const [modelGroup, setModelGroup] = useState(agentType)

  // Browsing the other provider must not change the session's model.
  useEffect(() => {
    if (modelPopoverOpen) setModelGroup(agentType)
  }, [modelPopoverOpen, agentType])

  const wtPath = projectControl?.worktreePath || null
  const wtBranch = projectControl?.worktreeBranch || null

  useEffect(() => {
    if (!projectPopoverOpen || !wtPath) return
    setCleanupBlocked(null)
    setCleanupError(null)
    void window.tboat?.worktrees
      ?.getStatus(wtPath)
      .then(setWtStatus)
      .catch(() => setWtStatus(null))
  }, [projectPopoverOpen, wtPath])

  const activeProjects = useMemo(
    () => (projectControl?.projects || []).filter((p) => !p.archived),
    [projectControl?.projects]
  )

  const availableOpenIn = useMemo(() => {
    const avail = (projectControl?.openInApps || []).filter((a) => a.available)
    const prefId = projectControl?.defaultOpenInAppId
    if (!prefId || prefId === 'auto') return avail
    const idx = avail.findIndex((a) => a.id === prefId)
    if (idx <= 0) return avail
    return [avail[idx], ...avail.slice(0, idx), ...avail.slice(idx + 1)]
  }, [projectControl?.openInApps, projectControl?.defaultOpenInAppId])

  const handleCleanupWorktree = async (force = false) => {
    if (!wtPath || !window.tboat?.worktrees) return
    setCleaningWt(true)
    setCleanupError(null)
    try {
      const res = await window.tboat.worktrees.cleanup(wtPath, { force })
      if (res.ok && res.removed) {
        setCleanupBlocked(null)
        onOpenPopoverChange(null)
        await projectControl?.onWorktreeCleaned?.(wtPath)
      } else if (res.blockedDirty) {
        setCleanupBlocked({
          dirtyCount: res.dirtyCount ?? 0,
          dirtyFiles: res.dirtyFiles ?? []
        })
      } else {
        setCleanupError(res.error || t('req.worktree.cleanupFailed'))
      }
    } finally {
      setCleaningWt(false)
    }
  }

  const currentCatalog = modelCatalog[agentType]
  const selectedModel: ModelOption | null = useMemo(() => {
    const models = currentCatalog?.models || []
    if (modelId) return models.find((m) => m.id === modelId) ?? null
    return (
      models.find((m) => m.id === currentCatalog?.defaultModelId) ||
      models.find((m) => m.isDefault) ||
      models[0] ||
      null
    )
  }, [currentCatalog, modelId])

  const effectiveEffort: ReasoningEffort | null = useMemo(() => {
    if (!selectedModel || selectedModel.efforts.length === 0) return null
    if (reasoningEffort && selectedModel.efforts.includes(reasoningEffort)) {
      return reasoningEffort
    }
    return defaultModelEffort(selectedModel)
  }, [selectedModel, reasoningEffort])

  const readyProviders = providers.filter(p =>
    p.enabled && enabledAgents?.[p.id] !== false && p.installed && p.authStatus === 'authenticated'
  )
  const activeProvider = readyProviders.find(p => p.id === agentType)
  const visibleKind = (readyProviders.find(p => p.id === modelGroup) ?? activeProvider ?? readyProviders[0])?.id
  const visibleModels = visibleKind ? modelCatalog[visibleKind]?.models ?? [] : []
  const openProviderSettings = () => {
    onOpenPopoverChange(null)
    onOpenProviderSettings?.(visibleKind ?? agentType)
  }

  const handleSelectModel = async (targetAgent: AgentKind, model: ModelOption) => {
    onOpenPopoverChange(null)
    let nextEffort: ReasoningEffort | null = null
    if (model.efforts.length > 0) {
      if (reasoningEffort && model.efforts.includes(reasoningEffort)) {
        nextEffort = reasoningEffort
      } else {
        nextEffort = defaultModelEffort(model)
      }
    }
    await onSwitchConfig({
      agentType: targetAgent,
      modelId: model.id,
      reasoningEffort: nextEffort,
      serviceTier: model.supportsFastTier ? serviceTier : 'default'
    })
  }

  const permMeta = PERMISSION_MODE_META[permissionMode] || PERMISSION_MODE_META.accept_edits
  const usagePct = usage ? Math.min(100, Math.max(0, Math.round(usage.percent))) : 0
  const usageWarn = usagePct >= 75
  const usageDanger = usagePct >= 90
  const cacheHitRate =
    usage &&
    typeof usage.inputTokens === 'number' &&
    usage.inputTokens > 0 &&
    typeof usage.cachedTokens === 'number' &&
    usage.cachedTokens >= 0
      ? Math.min(100, Math.round((usage.cachedTokens / usage.inputTokens) * 100))
      : null

  const activeProject = projectControl?.activeProject ?? null
  const workspacePath = projectControl?.workspacePath ?? activeProject?.folderPath ?? null
  const hasBoundWorkspace = Boolean(activeProject || workspacePath)
  const effectiveSuggestion =
    projectControl?.mode === 'requirement' && !hasBoundWorkspace
      ? (stageProjectSuggestion ?? projectControl.stageProjectSuggestion ?? null)
      : null
  const suggestedProject = effectiveSuggestion?.recommendedProjectId
    ? activeProjects.find((p) => p.id === effectiveSuggestion.recommendedProjectId) ?? null
    : null
  const effectiveAcceptSuggestion =
    onAcceptStageProjectSuggestion ??
    projectControl?.onAcceptStageProjectSuggestion ??
    (projectControl?.onSelectProjects
      ? (projectId: string) => projectControl.onSelectProjects?.([projectId])
      : undefined)
  const effectiveOpenAddProject =
    onOpenAddProject ?? projectControl?.onOpenAddProject ?? projectControl?.onCreateProject

  const projectLabel = activeProject
    ? activeProject.name
    : workspacePath
      ? basename(workspacePath)
      : projectControl?.mode === 'requirement'
        ? suggestedProject
          ? `${zh ? '推荐' : 'Suggested'}: ${suggestedProject.name}`
          : t('req.workbench.noProjectBoundShort')
        : t('composer.project.select')
  const projectTooltip = projectControl
    ? projectControl.mode === 'requirement'
      ? projectControl.stageBinding?.matchReason
        ? `${activeProject?.folderPath || ''} · ${projectControl.stageBinding.matchReason}`
        : suggestedProject
          ? `${suggestedProject.name} · ${effectiveSuggestion?.reason || ''}`
          : effectiveSuggestion?.noLocalRepoReason
            ? effectiveSuggestion.noLocalRepoReason
            : wtBranch
              ? `${activeProject?.name || ''} · ${wtBranch}`
              : activeProject?.folderPath || t('req.workbench.bindProjectTooltip')
      : workspacePath || activeProject?.folderPath || t('composer.project.switchTitle')
    : undefined

  const hasModelTuning = visibleKind === agentType && selectedModel &&
    (selectedModel.efforts.length > 0 || selectedModel.supportsFastTier)
  const isFastActive = Boolean(
    activeProvider && selectedModel?.supportsFastTier && serviceTier === 'priority'
  )
  const agentLabel = agentName(agentType)
  const modelLabel = activeProvider
    ? selectedModel?.displayName || modelId || agentLabel
    : t('composer.slash.model.title')
  const displayEffort = selectedModel ? effectiveEffort : reasoningEffort
  const effortLabel = activeProvider && displayEffort && (selectedModel || modelId)
    ? ` · ${EFFORT_META[displayEffort]?.label || displayEffort}`
    : ''
  const modelSummary = activeProvider && modelLabel !== agentLabel
    ? `${agentLabel} · ${modelLabel}${effortLabel}`
    : modelLabel

  return (
    <div className="composer-options relative flex min-w-0 flex-1 items-center gap-0.5">
      {/* 1. Unified Project & Workspace Picker */}
      {projectControl && (
        <>
          <div className="composer-project relative min-w-5">
            <button
              ref={projectBtnRef}
              type="button"
              onClick={() => onOpenPopoverChange(projectPopoverOpen ? null : 'project')}
              aria-label={projectLabel}
              aria-expanded={projectPopoverOpen}
              title={activeProject && projectTooltip ? `${projectLabel} · ${projectTooltip}` : projectTooltip}
              className={`inline-flex h-7 items-center gap-1.5 rounded-lg border border-transparent px-2 text-caption font-medium transition-colors ${
                projectPopoverOpen
                  ? 'bg-[var(--bg-active)] text-[var(--accent-ink)]'
                  : hasBoundWorkspace
                    ? 'bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                    : 'bg-transparent text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
              }`}
            >
              {projectControl.ensuringWorktree ? (
                <Loader2 strokeWidth={1.5} className="size-3.5 shrink-0 animate-spin text-[var(--accent-ink)]" />
              ) : wtBranch ? (
                <GitBranch strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
              ) : activeProject ? (
                <FolderGit2 strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
              ) : workspacePath ? (
                <Folder strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
              ) : suggestedProject ? (
                <Sparkles strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--accent-ink)]" />
              ) : effectiveSuggestion?.noLocalRepoReason ? (
                <AlertCircle strokeWidth={1.5} className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              ) : (
                <FolderGit2 strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
              )}
              <span className="max-w-[132px] truncate">{projectLabel}</span>
              {extraCount > 0 && <span className="text-micro text-[var(--accent-ink)]">+{extraCount}</span>}
              <ChevronDown
                strokeWidth={1.5}
                className={`size-3 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  projectPopoverOpen
                    ? 'rotate-180 text-[var(--accent-ink)]'
                    : 'text-[var(--ink-muted)]'
                }`}
              />
            </button>

            <PortalPopover
              open={projectPopoverOpen}
              onClose={() => onOpenPopoverChange(null)}
              anchorRef={projectBtnRef}
              role="dialog"
              ariaLabel={t('composer.project.header')}
              side="top"
              align="left"
              sideOffset={8}
              className={`max-h-[72vh] overflow-y-auto rounded-xl p-1 ${projectControl.mode === 'session' ? 'w-[248px]' : 'w-[272px]'}`}
            >
              {projectControl.mode === 'requirement' && (
                <div className="px-2.5 py-1.5 text-micro font-medium text-[var(--ink-muted)]">
                  {t('req.workbench.localProjectMenuTitle')}
                </div>
              )}

              {projectControl.mode === 'requirement' &&
                activeProject &&
                projectControl.stageBinding?.source === 'auto' &&
                projectControl.stageBinding.matchReason && (
                  <div className="mb-1 px-2.5 text-micro text-[var(--ink-muted)]">
                    {t('req.workbench.autoMatchedLabel')} · {projectControl.stageBinding.matchReason}
                  </div>
                )}

              {projectControl.mode === 'requirement' && !activeProject && suggestedProject && (
                <div className="mx-1 mb-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/75 px-2.5 py-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5 text-micro font-medium text-[var(--ink-primary)]">
                      <Sparkles strokeWidth={1.6} className="size-3 shrink-0 text-[var(--accent-ink)]" />
                      <span className="truncate">
                        {zh ? `推荐：${suggestedProject.name}` : `Suggested: ${suggestedProject.name}`}
                      </span>
                    </div>
                    {!projectControl.primaryLocked && effectiveAcceptSuggestion && (
                      <button
                        type="button"
                        disabled={projectControl.ensuringWorktree}
                        onClick={() => {
                          onOpenPopoverChange(null)
                          void effectiveAcceptSuggestion(suggestedProject.id)
                        }}
                        className="shrink-0 rounded-md bg-[var(--bg-active)] px-2 py-0.5 text-micro font-medium text-[var(--accent-ink)] transition-colors hover:opacity-90 disabled:opacity-40"
                      >
                        {zh ? '绑定' : 'Bind'}
                      </button>
                    )}
                  </div>
                  {effectiveSuggestion?.reason && (
                    <p
                      className="mt-1 line-clamp-2 text-micro leading-relaxed text-[var(--ink-muted)]"
                      title={effectiveSuggestion.reason}
                    >
                      {effectiveSuggestion.reason}
                    </p>
                  )}
                </div>
              )}

              {projectControl.mode === 'requirement' &&
                !activeProject &&
                !suggestedProject &&
                effectiveSuggestion?.noLocalRepoReason && (
                  <div className="mx-1 mb-1.5 rounded-lg border border-amber-500/25 bg-amber-500/8 px-2.5 py-2">
                    <div className="flex items-start gap-1.5 text-micro text-[var(--ink-secondary)]">
                      <AlertCircle
                        strokeWidth={1.6}
                        className="mt-0.5 size-3 shrink-0 text-amber-600 dark:text-amber-400"
                      />
                      <p className="min-w-0 flex-1 leading-relaxed">
                        {effectiveSuggestion.noLocalRepoReason}
                      </p>
                    </div>
                    {effectiveOpenAddProject && (
                      <button
                        type="button"
                        onClick={() => {
                          onOpenPopoverChange(null)
                          effectiveOpenAddProject()
                        }}
                        className="mt-1.5 inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-control)] bg-[var(--bg-card)] px-2 text-micro font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        <FolderPlus strokeWidth={1.5} className="size-3" />
                        <span>{zh ? '添加本地项目' : 'Add local project'}</span>
                      </button>
                    )}
                  </div>
                )}

              {projectControl.mode === 'requirement' ? (
                <ProjectChoices projects={activeProjects} ids={projectControl.projectIds ?? []}
                  disabled={projectControl.primaryLocked || projectControl.ensuringWorktree}
                  onChange={ids => void projectControl.onSelectProjects?.(ids)} />
              ) : activeProjects.length > 0 && (
                <div className="max-h-48 overflow-y-auto">
                  {activeProjects.map((proj) => {
                    const selected = activeProject?.id === proj.id
                    return (
                      <button
                        key={proj.id}
                        type="button"
                        onClick={() => {
                          onOpenPopoverChange(null)
                          void projectControl.onSelectProject?.(proj.id)
                        }}
                        title={proj.folderPath || proj.name}
                        aria-current={selected}
                        className={`${PROJECT_MENU_ROW} ${
                          selected
                            ? 'bg-[var(--bg-active)] font-medium text-[var(--accent-ink)]'
                            : 'text-[var(--ink-primary)]'
                        }`}
                      >
                        <Folder strokeWidth={1.5} className="size-4 shrink-0 text-[var(--ink-muted)]" />
                        <span className="flex-1 truncate">{proj.name}</span>
                        {selected && (
                          <Check strokeWidth={2} className="size-3.5 shrink-0" />
                        )}
                      </button>
                    )
                  })}
                </div>
              )}

              {projectControl.mode === 'session' && (!activeProject || projectControl.primaryLocked) && workspacePath && (
                <div
                  className="flex h-8 items-center gap-2.5 px-2.5 text-body-sm text-[var(--ink-primary)]"
                  title={workspacePath}
                >
                  <Folder strokeWidth={1.5} className="size-4 shrink-0 text-[var(--ink-muted)]" />
                  <span className="truncate">{basename(workspacePath) || workspacePath}</span>
                  <Check strokeWidth={2} className="ms-auto size-3.5 shrink-0 text-[var(--accent-ink)]" />
                </div>
              )}

              {projectControl.mode === 'session' && hasBoundWorkspace && !projectControl.primaryLocked && (
                <button
                  type="button"
                  title={t('req.workbench.pureDiscussionMode')}
                  onClick={() => {
                    onOpenPopoverChange(null)
                    void projectControl.onSelectProject?.(null)
                  }}
                  className={`${PROJECT_MENU_ROW} text-[var(--ink-primary)]`}
                >
                  <MessageCircle strokeWidth={1.5} className="size-4 shrink-0 text-[var(--ink-muted)]" />
                  <span>{t('req.workbench.pureDiscussionShort')}</span>
                </button>
              )}

              {(activeProjects.length > 0 || workspacePath) && (
                <div className="mx-2 my-1 h-px bg-[var(--border-hairline)]" />
              )}

              {projectControl.onPickFolder && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenPopoverChange(null)
                    void projectControl.onPickFolder?.()
                  }}
                  className={`${PROJECT_MENU_ROW} text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]`}
                >
                  <FolderOpen strokeWidth={1.5} className="size-4 shrink-0 text-[var(--ink-muted)]" />
                  <span>
                    {workspacePath ? t('chat.header.changeFolder') : t('chat.header.pickFolder')}
                  </span>
                </button>
              )}

              {(projectControl.onChangeDirectories || extras.length > 0) && (
                <>
                  {extras.map(dir => (
                    <div key={dir} className="flex h-8 items-center gap-2.5 px-2.5 text-body-sm" title={dir}>
                      <Folder strokeWidth={1.5} className="size-4 shrink-0 text-[var(--ink-muted)]" />
                      <span className="flex-1 truncate">{basename(dir)}</span>
                      <button type="button" disabled={!projectControl.onChangeDirectories}
                        aria-label={(zh ? '移除附加目录 ' : 'Detach folder ') + dir}
                        onClick={() => void changeDirectories(dir)}
                        className="rounded p-1 hover:bg-[var(--bg-hover)] disabled:opacity-40"><X className="size-3.5" /></button>
                    </div>
                  ))}
                  <button type="button" disabled={!projectControl.onChangeDirectories} onClick={() => void changeDirectories()}
                    title={directoryHint}
                    className={`${PROJECT_MENU_ROW} text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]`}>
                    <FolderPlus strokeWidth={1.5} className="size-4 shrink-0 text-[var(--ink-muted)]" />
                    {zh ? '附加目录…' : 'Attach folder…'}
                  </button>
                  {extras.length > 0 && <p className="px-2.5 pb-1 text-micro text-[var(--ink-muted)]">{directoryHint}</p>}
                  {directoryError && <p role="alert" className="break-all px-2.5 text-micro text-rose-600">{directoryError}</p>}
                </>
              )}

              {projectControl.mode === 'requirement' && !projectControl.primaryLocked && projectControl.onRematchProject && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenPopoverChange(null)
                    void projectControl.onRematchProject?.()
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                >
                  <RefreshCw strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />
                  <span>{t('req.workbench.rematchProject')}</span>
                </button>
              )}

              {wtPath && wtBranch ? (
                <>
                  <div className="my-1.5 h-px bg-[var(--border-hairline)]" />
                  <div className="space-y-1.5 px-2.5 py-1">
                    <div className="flex items-center justify-between gap-2 text-micro">
                      <span className="truncate font-mono font-medium text-[var(--ink-primary)]">
                        {wtBranch}
                      </span>
                      {wtStatus && (
                        <span className="shrink-0 font-mono text-[var(--ink-muted)] tabular-nums">
                          {wtStatus.dirtyCount > 0
                            ? t('req.worktree.dirtyCount', { count: wtStatus.dirtyCount })
                            : t('req.worktree.clean')}
                        </span>
                      )}
                    </div>
                    <div
                      className="truncate font-mono text-micro text-[var(--ink-muted)]"
                      title={wtPath}
                    >
                      {wtPath}
                    </div>

                    {cleanupBlocked && (
                      <div className="rounded-md bg-amber-500/10 p-2 text-micro text-amber-800 dark:text-amber-300">
                        <div>
                          {t('req.worktree.blockedDirty', {
                            count: cleanupBlocked.dirtyCount
                          })}
                        </div>
                        <button
                          type="button"
                          disabled={cleaningWt}
                          onClick={() => void handleCleanupWorktree(true)}
                          className="mt-1.5 rounded-md bg-rose-600 px-2 py-0.5 text-micro font-medium text-white hover:opacity-90"
                        >
                          {t('req.worktree.forceCleanup')}
                        </button>
                      </div>
                    )}

                    {cleanupError && (
                      <div className="text-micro text-rose-600 dark:text-rose-400">
                        {cleanupError}
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-1 pt-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          onOpenPopoverChange(null)
                          void window.tboat?.workspace?.openInFinder(wtPath)
                        }}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-micro text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                      >
                        <FolderOpen strokeWidth={1.5} className="size-3" />
                        <span>{t('req.worktree.openFinder')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={cleaningWt}
                        onClick={() => void handleCleanupWorktree(false)}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-micro text-rose-600 transition-colors hover:bg-rose-500/10 disabled:opacity-45 dark:text-rose-400"
                      >
                        {cleaningWt ? (
                          <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                        ) : (
                          <Trash2 strokeWidth={1.5} className="size-3" />
                        )}
                        <span>{t('req.worktree.cleanup')}</span>
                      </button>
                    </div>
                  </div>
                </>
              ) : workspacePath && availableOpenIn.length > 0 ? (
                <details className="group/apps">
                  <summary className={`${PROJECT_MENU_ROW} cursor-pointer list-none text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]`}>
                    <ExternalLink strokeWidth={1.5} className="size-4 shrink-0 text-[var(--ink-muted)]" />
                    <span>{zh ? '打开方式' : t('chat.header.openInExternal')}</span>
                    <ChevronDown strokeWidth={1.5} className="ms-auto size-3.5 shrink-0 text-[var(--ink-muted)] group-open/apps:rotate-180" />
                  </summary>
                  <div className="max-h-48 overflow-y-auto">
                    {availableOpenIn.map((app) => (
                      <button
                        key={app.id}
                        type="button"
                        onClick={() => {
                          onOpenPopoverChange(null)
                          void window.tboat?.workspace.openInApp(workspacePath, app.id)
                        }}
                        className="flex h-8 w-full items-center gap-2 rounded-lg ps-9 pe-2.5 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                      >
                        <span className="truncate">{app.name}</span>
                        {app.id === projectControl.defaultOpenInAppId && (
                          <span className="ms-auto shrink-0 text-micro text-[var(--ink-muted)]">{t('chat.header.defaultBadge')}</span>
                        )}
                      </button>
                    ))}
                  </div>
                </details>
              ) : null}

              {(projectControl.onCreateProject || (activeProject && projectControl.onEditProject)) && (
                <div className="mt-1 flex flex-wrap gap-1 border-t border-[var(--border-hairline)] pt-1">
                  {projectControl.onCreateProject && (
                    <button
                      type="button"
                      className="studio-action grow whitespace-nowrap"
                      onClick={() => {
                        onOpenPopoverChange(null)
                        projectControl.onCreateProject?.()
                      }}
                    >
                      <Plus strokeWidth={1.5} className="size-3.5" />
                      {t('sidebar.addLocalProject')}
                    </button>
                  )}
                  {activeProject && projectControl.onEditProject && (
                    <button
                      type="button"
                      className="studio-action grow whitespace-nowrap"
                      onClick={() => {
                        onOpenPopoverChange(null)
                        projectControl.onEditProject?.(activeProject)
                      }}
                    >
                      <Settings2 strokeWidth={1.5} className="size-3.5" />
                      {t('projectModal.titleEdit')}
                    </button>
                  )}
                </div>
              )}
            </PortalPopover>
          </div>

          <span className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--border-hairline)]" />
        </>
      )}

      {/* 2. Unified Engine, Model, Reasoning Effort & Fast Tier Picker */}
      <div className="composer-model relative min-w-0 shrink-0">
        <button
          ref={modelBtnRef}
          type="button"
          onClick={() => onOpenPopoverChange(modelPopoverOpen ? null : 'model')}
          aria-haspopup="dialog"
          aria-expanded={modelPopoverOpen}
          className="studio-action gap-1.5 font-medium text-[var(--ink-primary)]"
          aria-label={activeProvider ? `${t('composer.slash.model.title')} · ${modelSummary}` : modelLabel}
          title={`${modelSummary} · ${t('composer.model.switchTitle')}`}
        >
          {activeProvider && <EngineIcon kind={agentType} size={16} />}
          <span className="max-w-[200px] truncate">
            {modelLabel}
            <span className="font-normal text-[var(--ink-muted)]">{effortLabel}</span>
          </span>
          {isFastActive && (
            <Zap
              strokeWidth={1.75}
              className="size-3 shrink-0 fill-[var(--accent-ink)] text-[var(--accent-ink)]"
            />
          )}
          <ChevronDown
            strokeWidth={1.5}
            className={`size-3 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
              modelPopoverOpen
                ? 'rotate-180 text-[var(--accent-ink)]'
                : 'text-[var(--ink-muted)]'
            }`}
          />
        </button>

        <PortalPopover
          open={modelPopoverOpen}
          role="dialog"
          ariaLabel={t('composer.model.popoverTitle')}
          onClose={() => onOpenPopoverChange(null)}
          anchorRef={modelBtnRef}
          side="top"
          align="left"
          sideOffset={8}
          className={`group/picker flex max-h-[min(440px,80vh)] ${readyProviders.length >= 3 ? 'w-[26rem]' : 'w-[23rem]'} max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl`}
        >
          {/* Keep the provider bar beside the trigger as different model lists change height. */}
          <div className={`flex shrink-0 items-center gap-1 px-2 py-1.5 group-data-[side=top]/picker:order-last ${
            visibleKind ? 'border-[var(--border-hairline)] group-data-[side=top]/picker:border-t group-data-[side=bottom]/picker:border-b' : ''
          }`}>
            {readyProviders.length === 0 ? (
              <span className="min-w-0 flex-1 ps-2 text-caption text-[var(--ink-muted)]">
                {t('composer.model.noProvidersTitle')}
              </span>
            ) : readyProviders.length === 1 ? (
              <span className="flex min-w-0 flex-1 items-center gap-2 ps-2 text-body-sm font-semibold text-[var(--ink-primary)]">
                <EngineIcon kind={readyProviders[0].id} size={18} />
                {readyProviders[0].name}
              </span>
            ) : (
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                {readyProviders.map(({ id, name, version }) => {
                  const selected = id === visibleKind
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-label={name}
                      aria-pressed={selected}
                      title={version ? `${name} · v${version}` : name}
                      onClick={() => setModelGroup(id)}
                      className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-1.5 text-caption text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--bg-active)] aria-pressed:font-semibold aria-pressed:text-[var(--ink-primary)]"
                    >
                      <EngineIcon kind={id} size={17} />
                      {(readyProviders.length <= 3 || selected) && name}
                    </button>
                  )
                })}
              </div>
            )}
            <button
              type="button"
              disabled={refreshing}
              onClick={async () => {
                setRefreshing(true)
                try {
                  await onRefreshCatalog()
                } finally {
                  setRefreshing(false)
                }
              }}
              aria-label={t('composer.model.refresh')}
              title={t('composer.model.refreshTitle')}
              className="studio-action studio-action-icon"
            >
              <RefreshCw strokeWidth={1.6} className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            </button>
            {onOpenProviderSettings && (
              <button
                type="button"
                onClick={openProviderSettings}
                aria-label={t('composer.model.manageProviders')}
                title={t('composer.model.manageProviders')}
                className={visibleKind ? 'studio-action studio-action-icon' : 'studio-action studio-action-accent shrink-0'}
              >
                {visibleKind ? <Settings2 strokeWidth={1.6} className="size-4" /> : t('chat.provider.actionDefault')}
              </button>
            )}
          </div>

          {visibleKind && (
            <div key={visibleKind} className="min-h-0 overflow-y-auto overscroll-contain p-1.5">
              {visibleModels.length === 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    onOpenPopoverChange(null)
                    void onSwitchConfig({ agentType: visibleKind, modelId: null, reasoningEffort: null, serviceTier: 'default' })
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-start text-body-sm text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]"
                >
                  {t('composer.model.defaultModelFallback', { agent: agentName(visibleKind) })}
                  {agentType === visibleKind && !modelId && <Check className="size-4 shrink-0" />}
                </button>
              ) : visibleModels.map(model => {
                const selected = visibleKind === agentType && selectedModel?.id === model.id
                return (
                  <button
                    key={model.id}
                    type="button"
                    aria-current={selected}
                    title={model.displayName}
                    onClick={() => void handleSelectModel(visibleKind, model)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-start text-body-sm text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)]"
                  >
                    <span className={selected ? 'truncate font-semibold' : 'truncate'}>{model.displayName}</span>
                    {model.isDefault && (
                      <span className="shrink-0 text-micro text-[var(--ink-muted)]">
                        {t('composer.model.defaultBadge')}
                      </span>
                    )}
                    {selected && <Check strokeWidth={1.8} className="ms-auto size-4 shrink-0" />}
                  </button>
                )
              })}
            </div>
          )}

          {hasModelTuning && (
            <div className="mx-1.5 shrink-0 border-t border-[var(--border-hairline)] py-1.5">
              {selectedModel.efforts.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-1 ps-2.5 pe-1 py-1">
                  <span className="text-caption text-[var(--ink-secondary)]" title={effectiveEffort ? EFFORT_META[effectiveEffort].hint : undefined}>
                    {t('composer.effort.header')}
                  </span>
                  <div className="flex flex-wrap items-center gap-0.5">
                    {effortOptions(selectedModel).map(effort => (
                      <button
                        key={effort ?? 'default'}
                        type="button"
                        onClick={() => void onSwitchConfig({ reasoningEffort: effort })}
                        title={effort ? EFFORT_META[effort].hint : undefined}
                        aria-pressed={effort === effectiveEffort}
                        className="studio-action min-w-9"
                      >
                        {effort ? EFFORT_META[effort].label : t('composer.model.defaultBadge')}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {selectedModel.supportsFastTier && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={isFastActive}
                  onClick={() => void onSwitchConfig({ serviceTier: isFastActive ? 'default' : 'priority' })}
                  className="flex h-9 w-full items-center justify-between gap-2 rounded-lg px-2.5 text-start text-caption text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  {t('composer.fast.title')}
                  <span className={`studio-switch-track inline-flex h-4 w-7 shrink-0 items-center rounded-full ${
                    isFastActive ? 'bg-[var(--switch-on)]' : 'bg-[var(--switch-off)]'
                  }`}>
                    <span className={`studio-switch-thumb size-3 rounded-full shadow-xs ${
                      isFastActive
                        ? 'translate-x-3.5 bg-[var(--switch-thumb)] rtl:-translate-x-3.5'
                        : 'translate-x-0.5 bg-[var(--switch-thumb-off)] rtl:-translate-x-0.5'
                    }`} />
                  </span>
                </button>
              )}
            </div>
          )}
        </PortalPopover>
      </div>

      {/* 3. 4-Mode Permission Picker — True Borderless Ghost Control */}
      <div className="relative max-w-[max(76px,35%)] shrink-0">
        <button
          ref={permissionBtnRef}
          type="button"
          onClick={() => onOpenPopoverChange(openPopover === 'permission' ? null : 'permission')}
          className={`inline-flex h-7 items-center gap-1.5 rounded-lg border border-transparent px-2 text-caption font-medium transition-colors ${
            openPopover === 'permission'
              ? 'bg-[var(--bg-active)] text-[var(--accent-ink)]'
              : 'bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
          }`}
          title={t('composer.permission.title', {
            label: permMeta.label,
            desc: permMeta.description
          })}
        >
          <span className={`size-1.5 shrink-0 rounded-full transition-colors ${permMeta.dot}`} />
          <span className="truncate">{permMeta.shortLabel}</span>
          <ChevronDown
            strokeWidth={1.5}
            className={`size-3 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
              openPopover === 'permission'
                ? 'rotate-180 text-[var(--accent-ink)]'
                : 'text-[var(--ink-muted)]'
            }`}
          />
        </button>

        <PortalPopover
          open={openPopover === 'permission'}
          onClose={() => onOpenPopoverChange(null)}
          anchorRef={permissionBtnRef}
          side="top"
          align="left"
          sideOffset={8}
          className="w-[272px] overflow-hidden rounded-xl p-1"
        >
          <div className="px-2.5 py-1.5 text-micro font-medium text-[var(--ink-muted)]">
            {t('composer.permission.header')}
          </div>
          {PERMISSION_MODE_ORDER.map((mode) => {
            const meta = PERMISSION_MODE_META[mode]
            const active = mode === permissionMode
            return (
              <button
                key={mode}
                type="button"
                onClick={() => {
                  onOpenPopoverChange(null)
                  void onSwitchConfig({ permissionMode: mode })
                }}
                className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                  active ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]'
                }`}
              >
                <div className="flex items-start gap-2.5">
                  <span className={`mt-1.5 size-2 shrink-0 rounded-full ${meta.dot}`} />
                  <div>
                    <div
                      className={`text-caption font-medium ${
                        active ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-primary)]'
                      }`}
                    >
                      {meta.label}
                    </div>
                    <div className="mt-0.5 text-micro leading-snug text-[var(--ink-muted)]">
                      {meta.description}
                    </div>
                  </div>
                </div>
                {active && (
                  <Check
                    strokeWidth={1.75}
                    className="animate-pop-in mt-1 size-3.5 shrink-0 text-[var(--accent-ink)]"
                  />
                )}
              </button>
            )
          })}
        </PortalPopover>
      </div>

      {/* 4. Quiet Context Usage Ring (Details & Compact inside Popover) */}
      {showUsageMetrics && usage && usage.contextWindow > 0 && (
        <div className="composer-usage relative shrink-0">
          <button
            ref={usageBtnRef}
            aria-label={`${t('composer.usage.title')} ${usagePct}%`}
            type="button"
            onClick={() => onOpenPopoverChange(openPopover === 'usage' ? null : 'usage')}
            className={`inline-flex h-7 items-center gap-1 rounded-lg border border-transparent px-1.5 text-caption font-medium tabular-nums transition-colors ${
              openPopover === 'usage'
                ? 'bg-[var(--bg-active)] text-[var(--accent-ink)]'
                : usageDanger
                  ? 'bg-transparent text-rose-600 hover:bg-rose-500/10 dark:text-rose-400'
                  : usageWarn
                    ? 'bg-transparent text-amber-600 hover:bg-amber-500/10 dark:text-amber-400'
                    : 'bg-transparent text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
            }`}
            title={`${t('composer.usage.title')} · ${usagePct}%`}
          >
            <UsageRing percent={usagePct} />
            <span className="font-mono text-micro">{usagePct}%</span>
          </button>

          <PortalPopover
            open={openPopover === 'usage'}
            onClose={() => onOpenPopoverChange(null)}
            anchorRef={usageBtnRef}
            side="top"
            align="left"
            sideOffset={8}
            className="w-64 rounded-2xl p-1.5 text-[var(--ink-primary)] tabular-nums"
          >
            <div className="mx-2.5 mb-1 border-b border-[var(--border-hairline)] pt-2.5 pb-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-body-sm font-medium">{t('composer.usage.header')}</div>
                  <div className="mt-0.5 flex items-baseline gap-1.5">
                    <span className="text-kpi font-semibold">{formatTokens(usage.usedTokens)}</span>
                    <span className="text-body-sm text-[var(--ink-muted)]">
                      / {formatTokens(usage.contextWindow)}
                    </span>
                  </div>
                </div>
                <div
                  className={`relative grid shrink-0 place-items-center ${
                    usageDanger ? 'text-rose-500' : usageWarn ? 'text-amber-500' : 'text-[var(--accent)]'
                  }`}
                >
                  <UsageRing percent={usagePct} large />
                  <span className="absolute text-caption font-semibold text-[var(--ink-primary)]">
                    {usagePct}%
                  </span>
                </div>
              </div>
              {!!(usage.inputTokens || usage.outputTokens || usage.cachedTokens) && (
                <dl className="mt-3 flex justify-between gap-2 text-caption text-[var(--ink-muted)]">
                  <div>
                    <dt>{t('composer.usage.input')}</dt>
                    <dd className="mt-0.5 text-body-sm font-medium text-[var(--ink-primary)]">
                      {formatTokens(usage.inputTokens || 0)}
                    </dd>
                  </div>
                  <div>
                    <dt>{t('composer.usage.output')}</dt>
                    <dd className="mt-0.5 text-body-sm font-medium text-[var(--ink-primary)]">
                      {formatTokens(usage.outputTokens || 0)}
                    </dd>
                  </div>
                  <div>
                    <dt>{t('composer.usage.cache')}</dt>
                    <dd className="mt-0.5 flex items-baseline gap-1.5">
                      <span className="text-body-sm font-medium text-[var(--ink-primary)]">
                        {formatTokens(usage.cachedTokens || 0)}
                      </span>
                      {cacheHitRate !== null && (
                        <span title={t('composer.usage.cacheHitTooltip', {
                          rate: cacheHitRate,
                          cached: formatTokens(usage.cachedTokens || 0),
                          input: formatTokens(usage.inputTokens || 0)
                        })}>
                          {cacheHitRate}%
                        </span>
                      )}
                    </dd>
                  </div>
                </dl>
              )}
            </div>
            <button
              type="button"
              disabled={compactDisabled}
              onClick={() => {
                onOpenPopoverChange(null)
                void onCompact()
              }}
              className="studio-press flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-body-sm transition-colors enabled:hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <Minimize2 aria-hidden strokeWidth={1.75} className="size-3.5 shrink-0" />
              <span>{t('chat.header.compactContext')}</span>
              <span className="ms-auto font-mono text-micro text-[var(--ink-muted)]">/compact</span>
            </button>
          </PortalPopover>
        </div>
      )}
    </div>
  )
}
