import { agentEnabled, configuredAgents, defaultModelEffort, effortOptions } from '../../shared/agents'
import { agentName } from '@tboat/protocol'
import type { EnabledAgents } from '../../shared/types'
import { RequirementProjectPicker } from './RequirementProjectPicker'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
  Zap
} from 'lucide-react'
import { isHandoffForStage, orderStages } from '@tboat/protocol'
import type {
  AgentKind,
  AgentModelCatalog,
  AiProviderStatus,
  ModelOption,
  PermissionMode,
  PersonalWorktreeOptions,
  Project,
  ReasoningEffort,
  RecommendSessionProjectResult,
  ServiceTier,
  SessionTitleSource,
  StageProjectBinding,
  TboatInstalledAgentInfo
} from '../../shared/types'
import { useI18n } from '../i18n'
import { EFFORT_META, type Requirement } from '../lib/utils'
import { EngineIcon, TBoatAppIcon } from './BrandMark'
import { MotionModal } from './Motion'
import { StudioSelect, StudioSwitch, type StudioSelectOption } from './StudioControls'
import { IsolationOptions } from './PersonalWorktree'

export interface NewSessionModalSubmitPayload {
  title: string
  titleSource: SessionTitleSource
  projectId: string | null
  additionalProjectIds?: string[]
  explicitDiscussion?: boolean
  useWorktree: boolean
  isolate?: PersonalWorktreeOptions
  agentType: AgentKind
  modelId: string | null
  reasoningEffort: ReasoningEffort | null
  serviceTier: ServiceTier
  permissionMode: PermissionMode
  requirementId: string | null
  requirementStageId: string | null
  initialPrompt?: string | null
}

export interface NewSessionModalProps {
  open: boolean
  requirement?: Requirement | null
  initialStageId?: string | null
  initialProjectId?: string | null
  initialTitle?: string | null
  initialPrompt?: string | null
  projects: Project[]
  stageProjectBindings?: Record<string, StageProjectBinding>
  existingRequirementWorktree?: {
    projectId?: string | null
    worktreePath: string
    worktreeBranch: string | null
  } | null
  providers: AiProviderStatus[]
  detectedAgents: TboatInstalledAgentInfo[]
  modelCatalog: Partial<Record<AgentKind, AgentModelCatalog>>
  enabledAgents?: EnabledAgents
  defaultAgentType: AgentKind
  defaultModelId: string | null
  defaultEffort: ReasoningEffort | null
  defaultServiceTier: ServiceTier
  defaultPermissionMode: PermissionMode
  onRefreshCatalog?: () => Promise<void>
  onCreateLocalProject?: () => void
  onClose: () => void
  onConfirm: (payload: NewSessionModalSubmitPayload) => Promise<void>
}

export function NewSessionModal({
  open,
  requirement = null,
  initialStageId = null,
  initialProjectId = null,
  initialTitle = null,
  initialPrompt = null,
  projects,
  stageProjectBindings = {},
  existingRequirementWorktree = null,
  providers,
  detectedAgents,
  modelCatalog,
  enabledAgents,
  defaultAgentType,
  defaultModelId,
  defaultEffort,
  defaultServiceTier,
  defaultPermissionMode,
  onRefreshCatalog,
  onCreateLocalProject,
  onClose,
  onConfirm
}: NewSessionModalProps): React.JSX.Element | null {
  const { t, locale } = useI18n()
  const zh = locale.startsWith('zh')

  const activeProjects = useMemo(
    () => projects.filter((p) => !p.archived),
    [projects]
  )
  const projectsById = useMemo(
    () => new Map(activeProjects.map((p) => [p.id, p])),
    [activeProjects]
  )

  const orderedStages = useMemo(
    () => (requirement ? orderStages(requirement.stages ?? []) : []),
    [requirement]
  )

  const enabledAgentKinds = useMemo<AgentKind[]>(() => {
    const kinds = configuredAgents(enabledAgents)
    const filtered = kinds.filter((kind) => {
      const p = providers.find((item) => item.id === kind)
      if (p) return p.enabled
      return agentEnabled(enabledAgents, kind)
    })
    return filtered.length > 0 ? filtered : kinds
  }, [providers, enabledAgents])

  const resolveModelForAgent = useCallback(
    (kind: AgentKind, preferredModelId?: string | null): ModelOption | null => {
      const cat = modelCatalog[kind]
      const models = cat?.models || []
      if (preferredModelId) {
        const exact = models.find((m) => m.id === preferredModelId)
        if (exact) return exact
      }
      return (
        models.find((m) => m.id === cat?.defaultModelId) ??
        models.find((m) => m.isDefault) ??
        models[0] ??
        null
      )
    },
    [modelCatalog]
  )

  const resolveEffortForModel = useCallback(
    (model: ModelOption | null, preferredEffort?: ReasoningEffort | null): ReasoningEffort | null => {
      if (!model || model.efforts.length === 0) return null
      if (preferredEffort && model.efforts.includes(preferredEffort)) return preferredEffort
      return defaultModelEffort(model)
    },
    []
  )

  const [selectedProjectId, setSelectedProjectId] = useState<string>('')
  const selectedProjectIdRef = useRef<string>(selectedProjectId)
  selectedProjectIdRef.current = selectedProjectId
  const [extraIds, setExtraIds] = useState<string[]>([])
  const selectedIds = selectedProjectId ? [selectedProjectId, ...extraIds] : []
  const [useWorktree, setUseWorktree] = useState<boolean>(true)
  const [isolate, setIsolate] = useState<PersonalWorktreeOptions>()
  const [agentType, setAgentType] = useState<AgentKind>(defaultAgentType)
  const [modelId, setModelId] = useState<string | null>(defaultModelId)
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | null>(defaultEffort)
  const [serviceTier, setServiceTier] = useState<ServiceTier>(defaultServiceTier)
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(defaultPermissionMode)
  const [sessionTitle, setSessionTitle] = useState<string>('')
  const [selectedStageId, setSelectedStageId] = useState<string>('')
  const [refreshingCatalog, setRefreshingCatalog] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  const [discussionChosen, setDiscussionChosen] = useState(false)
  const [recommending, setRecommending] = useState(false)
  const [recommendation, setRecommendation] = useState<RecommendSessionProjectResult | null>(null)
  const userTouchedConfigRef = useRef(false)
  const userTouchedTitleRef = useRef(false)
  const userTouchedProjectRef = useRef(false)

  const applyProjectDefaultsIfUntouched = useCallback(
    (projId: string | null) => {
      const proj = projId ? projectsById.get(projId) : null
      if (!proj || !userTouchedConfigRef.current) {
        setPermissionMode(proj?.defaultPermissionMode ?? defaultPermissionMode)
      }
      if (userTouchedConfigRef.current) return
      const nextAgent =
        proj?.defaultAgentType && enabledAgentKinds.includes(proj.defaultAgentType)
          ? proj.defaultAgentType
          : enabledAgentKinds.includes(defaultAgentType)
            ? defaultAgentType
            : enabledAgentKinds[0] ?? 'codex'
      const sameAgent = !proj?.defaultAgentType || proj.defaultAgentType === nextAgent
      const nextModel = resolveModelForAgent(nextAgent, (sameAgent ? proj?.defaultModelId : null) ??
        (defaultAgentType === nextAgent ? defaultModelId : null))
      const nextEffort = resolveEffortForModel(
        nextModel,
        (sameAgent ? proj?.defaultReasoningEffort : null) ?? (defaultAgentType === nextAgent ? defaultEffort : null)
      )
      setAgentType(nextAgent)
      setModelId(nextModel?.id ?? null)
      setReasoningEffort(nextEffort)
      return nextModel
    },
    [
      projectsById,
      enabledAgentKinds,
      defaultAgentType,
      defaultModelId,
      defaultEffort,
      defaultPermissionMode,
      resolveModelForAgent,
      resolveEffortForModel
    ]
  )

  useEffect(() => {
    if (!open) return
    userTouchedConfigRef.current = false
    userTouchedTitleRef.current = false
    userTouchedProjectRef.current = false
    setSubmitError(null)
    setRecommendation(null)
    setRecommending(false)

    const fallbackStage =
      (initialStageId ? orderedStages.find((s) => s.id === initialStageId) : null) ??
      orderedStages.find((s) => s.status === 'active') ??
      orderedStages.find((s) => s.status === 'pending') ??
      orderedStages[0] ??
      null
    const resolvedStageId = fallbackStage?.id ?? ''
    setSelectedStageId(resolvedStageId)

    const stageBinding = resolvedStageId ? stageProjectBindings[resolvedStageId] : undefined
    const existingWorktree = resolvedStageId === initialStageId ? existingRequirementWorktree : null
    const candidateId = stageBinding ? stageBinding.localProjectId : initialProjectId ?? existingWorktree?.projectId
    const initialProj = candidateId && projectsById.has(candidateId) ? candidateId : ''
    setDiscussionChosen(false)
    setSelectedProjectId(initialProj)
    setExtraIds(initialProj ? stageBinding?.additionalProjectIds?.filter(id => projectsById.has(id)) ?? [] : [])
    setUseWorktree(Boolean(requirement && initialProj))
    setIsolate(undefined)
    setSessionTitle(initialTitle?.trim() ?? '')

    const startModel = applyProjectDefaultsIfUntouched(initialProj)
    setServiceTier(startModel?.supportsFastTier ? defaultServiceTier : 'default')
  }, [
    open,
    requirement?.id,
    initialStageId,
    initialProjectId,
    initialTitle
  ])

  // Async project recommendation for unbound requirement stages (cancellable on close/stage change)
  useEffect(() => {
    if (!open || !requirement || !selectedStageId) {
      setRecommending(false)
      setRecommendation(null)
      return
    }
    const existingBinding = stageProjectBindings[selectedStageId]
    const hasBoundOrPreset = Boolean(
      (existingBinding && existingBinding.requirementId === requirement.id) ||
        initialProjectId ||
        (selectedStageId === initialStageId && existingRequirementWorktree?.projectId)
    )
    if (hasBoundOrPreset) {
      if (
        !userTouchedProjectRef.current &&
        !selectedProjectIdRef.current &&
        existingBinding?.requirementId === requirement.id &&
        existingBinding.localProjectId &&
        projectsById.has(existingBinding.localProjectId)
      ) {
        const boundId = existingBinding.localProjectId
        setDiscussionChosen(false)
        setSelectedProjectId(boundId)
        setExtraIds(existingBinding.additionalProjectIds?.filter((id) => projectsById.has(id)) ?? [])
        setUseWorktree(true)
        const syncedModel = applyProjectDefaultsIfUntouched(boundId)
        if (syncedModel) {
          setServiceTier(syncedModel.supportsFastTier ? defaultServiceTier : 'default')
        }
      }
      setRecommending(false)
      setRecommendation(null)
      return
    }
    if (activeProjects.length === 0 || !window.tboat?.requirements?.recommendProject) {
      setRecommending(false)
      setRecommendation(null)
      return
    }
    const stage = orderedStages.find((s) => s.id === selectedStageId)
    if (!stage) return

    let cancelled = false
    setRecommending(true)
    setRecommendation(null)

    const incomingHandoffs = (requirement.latestHandoffs ?? []).filter((h) =>
      isHandoffForStage(h, stage, orderedStages)
    )
    const stageNameById = new Map(orderedStages.map((s) => [s.id, s.name]))
    const siblingStageBindings = orderedStages
      .filter((s) => s.id !== stage.id)
      .flatMap((s) => {
        const b = stageProjectBindings[s.id]
        return b && b.requirementId === requirement.id && b.localProjectId
          ? [{ stageId: s.id, stageName: s.name, localProjectId: b.localProjectId, source: b.source }]
          : []
      })

    void window.tboat.requirements
      .recommendProject({
        requirementId: requirement.id,
        requirementCode: requirement.code,
        requirementTitle: requirement.title,
        requirementUpdatedAt: requirement.updatedAt,
        prdContent: requirement.prdContent,
        stageId: stage.id,
        stageName: stage.name,
        groupSessionId: requirement.groupSessionId,
        upstreamHandoffMarkdown: incomingHandoffs.map((h) => h.markdownContent).filter(Boolean).join('\n\n') || undefined,
        handoffGitRefs: incomingHandoffs.flatMap((h) =>
          (h.gitRefs ?? []).map((ref) => ({
            ...ref,
            fromStageName: h.fromStageName || stageNameById.get(h.fromStageId) || null
          }))
        ),
        siblingStageBindings,
        hintText: initialPrompt ?? undefined,
        preferredAgentType: defaultAgentType,
        modelId: defaultModelId
      })
      .then((res) => {
        if (cancelled || !res) return
        setRecommendation(res)
        if (
          !userTouchedProjectRef.current &&
          res.confidence === 'high' &&
          res.recommendedProjectId &&
          projectsById.has(res.recommendedProjectId)
        ) {
          setDiscussionChosen(false)
          setSelectedProjectId(res.recommendedProjectId)
          setUseWorktree(true)
          const recModel = applyProjectDefaultsIfUntouched(res.recommendedProjectId)
          if (recModel) {
            setServiceTier(recModel.supportsFastTier ? defaultServiceTier : 'default')
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setRecommending(false)
      })

    return () => {
      cancelled = true
    }
  }, [
    open,
    requirement,
    selectedStageId,
    initialStageId,
    initialProjectId,
    initialPrompt,
    existingRequirementWorktree?.projectId,
    stageProjectBindings,
    activeProjects.length,
    orderedStages,
    projectsById,
    defaultAgentType,
    defaultModelId,
    defaultServiceTier,
    applyProjectDefaultsIfUntouched
  ])

  const currentCatalog = modelCatalog[agentType]
  const currentModels = currentCatalog?.models || []
  const selectedModel = useMemo(
    () => resolveModelForAgent(agentType, modelId),
    [agentType, modelId, resolveModelForAgent]
  )
  const effectiveEffort = useMemo(
    () => resolveEffortForModel(selectedModel, reasoningEffort),
    [selectedModel, reasoningEffort, resolveEffortForModel]
  )

  const selectedProject = selectedProjectId ? projectsById.get(selectedProjectId) ?? null : null
  const projectOptions = useMemo<Array<StudioSelectOption>>(() => {
    const opts: Array<StudioSelectOption> = activeProjects.map((p) => ({
      value: p.id,
      label: p.name
    }))
    if (onCreateLocalProject) {
      opts.push({
        value: '__create__',
        label: t('session.newModal.addProjectOption'),
        dividerBefore: activeProjects.length > 0,
        tone: 'accent'
      })
    }
    return opts
  }, [activeProjects, onCreateLocalProject, t])

  const stageOptions = useMemo<Array<StudioSelectOption>>(
    () =>
      orderedStages.map((s) => ({
        value: s.id,
        label: s.assigneeDisplayName ? `${s.name} · ${s.assigneeDisplayName}` : s.name
      })),
    [orderedStages]
  )

  const modelOptions = useMemo<Array<StudioSelectOption>>(() => {
    if (currentModels.length === 0) {
      return [
        {
          value: '',
          label: t('composer.model.defaultModelFallback', {
            agent: agentName(agentType)
          })
        }
      ]
    }
    return currentModels.map((m) => ({
      value: m.id,
      label: m.isDefault ? `${m.displayName} (${t('composer.model.defaultBadge')})` : m.displayName
    }))
  }, [currentModels, agentType, t])

  const handleSelectAgent = (nextAgent: AgentKind) => {
    userTouchedConfigRef.current = true
    setAgentType(nextAgent)
    const nextModel = resolveModelForAgent(nextAgent, null)
    const nextEffort = resolveEffortForModel(nextModel, null)
    setModelId(nextModel?.id ?? null)
    setReasoningEffort(nextEffort)
    if (!nextModel?.supportsFastTier) {
      setServiceTier('default')
    }
  }

  const handleSelectModel = (nextModelId: string) => {
    userTouchedConfigRef.current = true
    const m = currentModels.find((item) => item.id === nextModelId) ?? null
    setModelId(m?.id ?? (nextModelId || null))
    setReasoningEffort(resolveEffortForModel(m, reasoningEffort))
    if (!m?.supportsFastTier) {
      setServiceTier('default')
    }
  }

  const handleSelectProject = (val: string) => {
    if (val === '__create__') {
      onCreateLocalProject?.()
      return
    }
    userTouchedProjectRef.current = true
    setDiscussionChosen(Boolean(requirement && !val))
    setIsolate(undefined)
    setSelectedProjectId(val)
    if (!val) {
      setUseWorktree(false)
    } else if (requirement) {
      setUseWorktree(true)
    }
    applyProjectDefaultsIfUntouched(val || null)
  }

  const changeProjects = (ids: string[]) => {
    userTouchedProjectRef.current = true
    setExtraIds(ids.slice(1))
    setIsolate(undefined)
    if (ids[0] !== selectedProjectId) handleSelectProject(ids[0] ?? '')
  }

  const titlePlaceholder = requirement && selectedStageId
    ? orderedStages.find(s => s.id === selectedStageId)?.name ?? requirement.title
    : t('session.newModal.namePlaceholder')

  const handleConfirm = useCallback(async () => {
    if (!open || submitting) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      const trimmedInputTitle = sessionTitle.trim()
      const isUserNamed = Boolean(userTouchedTitleRef.current && trimmedInputTitle)
      await onConfirm({
        title: trimmedInputTitle,
        titleSource: isUserNamed ? 'user' : 'default',
        projectId: selectedProjectId || null,
        additionalProjectIds: requirement ? extraIds : undefined,
        explicitDiscussion: discussionChosen,
        useWorktree: Boolean(requirement && selectedProjectId && useWorktree),
        isolate: selectedProject?.folderPath ? isolate : undefined,
        agentType,
        modelId: selectedModel?.id ?? modelId ?? null,
        reasoningEffort: effectiveEffort,
        serviceTier: selectedModel?.supportsFastTier ? serviceTier : 'default',
        permissionMode,
        requirementId: requirement?.id ?? null,
        requirementStageId: requirement ? selectedStageId || null : null,
        initialPrompt: initialPrompt ?? null
      })
      onClose()
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : t('session.newModal.createFailed'))
    } finally {
      setSubmitting(false)
    }
  }, [
    open,
    submitting,
    sessionTitle,
    onConfirm,
    selectedProjectId,
    discussionChosen,
    extraIds,
    requirement,
    useWorktree,
    isolate,
    selectedProject,
    agentType,
    selectedModel,
    modelId,
    effectiveEffort,
    serviceTier,
    permissionMode,
    selectedStageId,
    initialPrompt,
    onClose,
    t
  ])

  const getAgentReady = (kind: AgentKind): boolean => {
    const prov = providers.find((p) => p.id === kind)
    const det = detectedAgents.find((a) => a.kind === kind)
    const installed = prov?.installed ?? Boolean(det?.available)
    return installed && prov?.authStatus !== 'unauthenticated'
  }

  const existingWtBranch = existingRequirementWorktree?.projectId === selectedProjectId
    ? existingRequirementWorktree.worktreeBranch : null

  return (
    <MotionModal open={open} onClose={submitting ? undefined : onClose} variant="dialog">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={
          requirement
            ? t('session.newModal.titleForReq', { code: requirement.code })
            : t('session.newModal.title')
        }
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.repeat && !e.nativeEvent.isComposing) {
            e.preventDefault()
            void handleConfirm()
          }
        }}
        className="new-session studio-popover flex max-h-[86vh] w-[552px] max-w-[92vw] flex-col overflow-hidden rounded-2xl"
      >
        {/* Compact Single-Line Header */}
        <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="flex shrink-0 items-center gap-2.5 text-title-sm font-semibold text-[var(--ink-primary)]">
              <TBoatAppIcon size={24} />
              {t('session.newModal.title')}
            </h2>
            {requirement && (
              <>
                <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-micro text-[var(--ink-secondary)]">
                  {requirement.code}
                </span>
                <span
                  className="min-w-0 truncate text-caption text-[var(--ink-muted)]"
                  title={requirement.title}
                >
                  {requirement.title}
                </span>
              </>
            )}
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label={t('common.close')}
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <X strokeWidth={1.5} className="size-4" />
          </button>
        </div>

        {/* Structured Form Body */}
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
          {/* Group 1: Local Project & Worktree (single unified subtle card) */}
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3.5">
            <div className="mb-2 text-caption font-medium text-[var(--ink-secondary)]">
              {t('session.newModal.projectLabel')}
            </div>
            {requirement ? (
              <>
                <RequirementProjectPicker projects={activeProjects} ids={selectedIds} onChange={changeProjects} busy={submitting} />
                {recommending && !selectedProjectId && (
                  <div className="mt-2 flex items-center gap-1.5 text-micro text-[var(--ink-muted)]">
                    <Loader2 strokeWidth={1.6} className="size-3 animate-spin" />
                    <span>{t('session.newModal.recommending')}</span>
                  </div>
                )}
                {!recommending && recommendation && (() => {
                  const recId = recommendation.recommendedProjectId
                  const recProj = recId ? projectsById.get(recId) ?? null : null
                  if (recProj && selectedProjectId === recProj.id && recommendation.confidence === 'high') {
                    return (
                      <div className="mt-2 flex items-center gap-1.5 text-micro text-[var(--ink-muted)]">
                        <Sparkles strokeWidth={1.6} className="size-3 shrink-0 text-[var(--accent-ink)]" />
                        <span className="truncate" title={recommendation.reason}>
                          {zh ? '已自动匹配' : 'Auto-matched'} · {recommendation.reason}
                        </span>
                      </div>
                    )
                  }
                  if (recProj && !selectedIds.includes(recProj.id) && (recommendation.confidence === 'medium' || recommendation.confidence === 'high')) {
                    return (
                      <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/70 px-2.5 py-1.5">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 text-micro font-medium text-[var(--ink-primary)]">
                            <Sparkles strokeWidth={1.6} className="size-3 shrink-0 text-[var(--accent-ink)]" />
                            <span className="truncate">
                              {zh ? `推荐：${recProj.name}` : `Suggested: ${recProj.name}`}
                            </span>
                          </div>
                          {recommendation.reason && (
                            <p className="mt-0.5 truncate text-micro text-[var(--ink-muted)]" title={recommendation.reason}>
                              {recommendation.reason}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => handleSelectProject(recProj.id)}
                          className="shrink-0 rounded-md bg-[var(--bg-active)] px-2 py-1 text-micro font-medium text-[var(--accent-ink)] transition-colors hover:opacity-90"
                        >
                          {zh ? '选用' : 'Use'}
                        </button>
                      </div>
                    )
                  }
                  if (!recProj && recommendation.noLocalRepoReason && !selectedProjectId) {
                    return (
                      <div className="mt-2 flex items-start justify-between gap-2 rounded-lg border border-amber-500/25 bg-amber-500/8 px-2.5 py-1.5">
                        <div className="flex min-w-0 flex-1 items-start gap-1.5 text-micro text-[var(--ink-secondary)]">
                          <AlertCircle strokeWidth={1.6} className="mt-0.5 size-3 shrink-0 text-amber-600 dark:text-amber-400" />
                          <span className="leading-relaxed">{recommendation.noLocalRepoReason}</span>
                        </div>
                        {onCreateLocalProject && (
                          <button
                            type="button"
                            onClick={onCreateLocalProject}
                            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-control)] bg-[var(--bg-card)] px-2 py-0.5 text-micro font-medium text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]"
                          >
                            <FolderPlus strokeWidth={1.5} className="size-3" />
                            <span>{zh ? '添加项目' : 'Add'}</span>
                          </button>
                        )}
                      </div>
                    )
                  }
                  return null
                })()}
              </>
            ) : <StudioSelect
              size="md"
              className="w-full"
              align="left"
              value={selectedProjectId}
              options={projectOptions}
              placeholder={t('session.newModal.projectPlaceholder')}
              leadingIcon={<FolderGit2 strokeWidth={1.5} className="size-3.5" />}
              ariaLabel={t('session.newModal.projectLabel')}
              onChange={handleSelectProject}
              onClear={() => handleSelectProject('')}
            />}

            {!requirement && selectedProject?.folderPath && (
              <div
                className="mt-1.5 truncate font-mono text-micro text-[var(--ink-muted)]"
                title={selectedProject.folderPath}
              >
                {selectedProject.folderPath}
              </div>
            )}

            {/* Integrated Worktree Row */}
            {requirement && selectedProject && (
              <div className="mt-3 flex items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-caption font-medium text-[var(--ink-primary)]">
                    <GitBranch strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
                    <span className="truncate">{t('session.newModal.worktreeToggle')}</span>
                    {existingWtBranch && (
                      <span
                        className="max-w-[150px] truncate rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-micro font-normal text-[var(--ink-muted)]"
                        title={t('session.newModal.worktreeReuseHint', { branch: existingWtBranch })}
                      >
                        {existingWtBranch}
                      </span>
                    )}
                  </div>
                  {!existingWtBranch && (
                    <p className="mt-0.5 truncate text-micro text-[var(--ink-muted)]">
                      {t('session.newModal.worktreeCreateHint')}
                    </p>
                  )}
                </div>
                <StudioSwitch checked={useWorktree} onChange={checked => { setIsolate(undefined); setUseWorktree(checked) }} />
              </div>
            )}
            {selectedProject?.folderPath && !extraIds.length && (
              <IsolationOptions
                cwd={requirement && useWorktree && existingRequirementWorktree?.projectId === selectedProjectId
                  ? existingRequirementWorktree.worktreePath : selectedProject.folderPath}
                requirementSource={requirement ? (useWorktree ? 'worktree' : 'project') : undefined}
                value={isolate} onChange={setIsolate} />
            )}
          </section>

          {/* Group 2: Agent & Model (aligned 2-column grid, exact h-9 controls) */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <div className="mb-1.5 flex h-5 items-center">
                <label className="text-caption font-medium text-[var(--ink-secondary)]">
                  {t('session.newModal.agentLabel')}
                </label>
              </div>
              <StudioSelect
                className="w-full"
                align="left"
                ariaLabel={t('session.newModal.agentLabel')}
                value={agentType}
                options={enabledAgentKinds.map(kind => ({
                  value: kind,
                  label: agentName(kind),
                  icon: <EngineIcon kind={kind} size={14} />,
                  dotClassName: getAgentReady(kind) ? undefined : 'bg-amber-500'
                }))}
                onChange={handleSelectAgent}
              />
            </div>

            <div>
              <div className="mb-1.5 flex h-5 items-center justify-between gap-2">
                <label className="text-caption font-medium text-[var(--ink-secondary)]">
                  {t('session.newModal.modelLabel')}
                </label>
                {onRefreshCatalog && (
                  <button
                    type="button"
                    disabled={refreshingCatalog}
                    onClick={async () => {
                      setRefreshingCatalog(true)
                      try {
                        await onRefreshCatalog()
                      } finally {
                        setRefreshingCatalog(false)
                      }
                    }}
                    title={t('composer.model.refreshTitle')}
                    aria-label={t('composer.model.refreshTitle')}
                    className="flex size-5 items-center justify-center rounded text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-45"
                  >
                    <RefreshCw
                      strokeWidth={1.5}
                      className={`size-3 ${refreshingCatalog ? 'animate-spin' : ''}`}
                    />
                  </button>
                )}
              </div>
              <StudioSelect
                size="md"
                className="w-full"
                align="left"
                value={selectedModel?.id ?? ''}
                options={modelOptions}
                ariaLabel={t('session.newModal.modelLabel')}
                onChange={handleSelectModel}
              />
            </div>
          </div>

          {/* Group 3: Thinking / Reasoning Effort (single unified segmented track) */}
          <div className="space-y-1.5">
            <div className="flex h-6 items-center justify-between gap-2">
              <label className="text-caption font-medium text-[var(--ink-secondary)]">
                {t('session.newModal.effortLabel')}
              </label>
              {selectedModel?.supportsFastTier && (
                <button
                  type="button"
                  onClick={() =>
                    setServiceTier((prev) => (prev === 'priority' ? 'default' : 'priority'))
                  }
                  className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-micro font-medium transition-colors ${
                    serviceTier === 'priority'
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                      : 'bg-[var(--bg-subtle)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  <Zap strokeWidth={1.5} className="size-3" />
                  <span>{t('session.newModal.fastTierLabel')}</span>
                </button>
              )}
            </div>

            {selectedModel && selectedModel.efforts.length > 0 ? (
              <div className="flex w-full items-center gap-1 py-0.5">
                {effortOptions(selectedModel).map((ef) => {
                  const meta = ef ? EFFORT_META[ef] : { label: t('composer.model.defaultBadge'), hint: '' }
                  const active = ef === effectiveEffort
                  return (
                    <button
                      key={ef ?? 'default'}
                      type="button"
                      title={meta.hint || meta.label}
                      onClick={() => {
                        userTouchedConfigRef.current = true
                        setReasoningEffort(ef)
                      }}
                      aria-pressed={active}
                      className="studio-action block h-8 flex-1 truncate"
                    >
                      {meta.label}
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="flex h-9 items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/50 px-3 text-micro text-[var(--ink-muted)]">
                {t('session.newModal.effortUnsupported')}
              </div>
            )}
          </div>

          {/* Group 4: Session Name & Stage Binding (aligned h-9 controls) */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className={requirement && stageOptions.length > 0 ? '' : 'sm:col-span-2'}>
              <div className="mb-1.5 flex h-5 items-center">
                <label className="text-caption font-medium text-[var(--ink-secondary)]">
                  {t('session.newModal.nameLabel')}
                </label>
              </div>
              <input
                type="text"
                value={sessionTitle}
                onChange={(e) => {
                  userTouchedTitleRef.current = true
                  setSessionTitle(e.target.value)
                }}
                placeholder={titlePlaceholder}
                className="h-9 w-full rounded-lg border border-[var(--border-control)] bg-[var(--bg-canvas)] px-3 text-body-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] transition-colors hover:border-[var(--border-strong)] focus:border-[var(--accent)] focus:shadow-[0_0_0_3px_var(--accent-ring)] focus:outline-none"
              />
            </div>

            {requirement && stageOptions.length > 0 && (
              <div>
                <div className="mb-1.5 flex h-5 items-center">
                  <label className="text-caption font-medium text-[var(--ink-secondary)]">
                    {t('session.newModal.stageLabel')}
                  </label>
                </div>
                <StudioSelect
                  size="md"
                  className="w-full"
                  align="left"
                  value={selectedStageId}
                  options={stageOptions}
                  ariaLabel={t('session.newModal.stageLabel')}
                  onChange={(val) => {
                    userTouchedProjectRef.current = false
                    setSelectedStageId(val)
                    const binding = stageProjectBindings[val]
                    const projectId = binding?.localProjectId && projectsById.has(binding.localProjectId)
                      ? binding.localProjectId
                      : ''
                    setDiscussionChosen(false)
                    setSelectedProjectId(projectId)
                    setExtraIds(projectId ? binding?.additionalProjectIds?.filter(id => projectsById.has(id)) ?? [] : [])
                    setIsolate(undefined)
                    setUseWorktree(Boolean(projectId))
                    applyProjectDefaultsIfUntouched(projectId || null)
                  }}
                />
              </div>
            )}
          </div>

          {/* Optional pre-filled prompt preview (when launched from Private AI Triage option) */}
          {initialPrompt?.trim() && (
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] px-3 py-2">
              <div className="flex items-center gap-1.5 text-micro font-medium text-[var(--accent-ink)]">
                <Sparkles strokeWidth={1.5} className="size-3" />
                <span>{t('session.newModal.initialPromptPreview')}</span>
              </div>
              <p className="mt-1 line-clamp-2 text-micro leading-relaxed text-[var(--ink-secondary)]">
                {initialPrompt.trim()}
              </p>
            </div>
          )}

          {submitError && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-caption text-rose-600 dark:text-rose-400">
              {submitError}
            </div>
          )}
        </div>

        {/* Crisp Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleConfirm()}
            data-testid="new-session-modal-submit"
            className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-40"
          >
            {submitting && <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />}
            <span>
              {submitting ? t('session.newModal.creating') : t('session.newModal.submitBtn')}
            </span>
          </button>
        </div>
      </div>
    </MotionModal>
  )
}
