import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ClipboardList,
  CornerUpLeft,
  Eye,
  FileText,
  GitBranch,
  Info,
  Loader2,
  NotebookPen,
  Pencil,
  RefreshCw,
  Square,
  Sparkles,
  X
} from 'lucide-react'
import {
  findDefaultCompletionTargets,
  getCompletionTargetCandidates,
  getOpenStageRequests,
  getUnfinishedDependencies,
  orderStages,
  type StageHandoff,
  type StageHandoffKind
} from '@tboat/protocol'
import type {
  AgentKind,
  GenerateHandoffSummaryResult,
  HandoffSummaryProgress,
  StageNoteSnapshot
} from '../../shared/types'
import { detectStageNoteStaleness } from '../../shared/stage-note-utils'
import { useI18n } from '../i18n'
import { formatStepNo } from '../lib/requirement-pipeline'
import {
  formatShortTime,
  mergeHandoffGitRefs,
  type Requirement,
  type RequirementStage,
  type StageHandoffGitRef
} from '../lib/utils'
import { MotionModal } from './Motion'
import { StageGlyph } from './RequirementFlowPrimitives'
import { RichMarkdown } from './RichMarkdown'

export type HandoffModalMode = StageHandoffKind

export interface HandoffModalSubmitPayload {
  handoffKind: 'stage_complete'
  targetMode: 'auto' | 'none' | 'selected'
  replyToHandoffIds: string[]
  toStageId: string | null
  toStageIds: string[]
  markdownContent: string
  gitRefs: StageHandoffGitRef[]
  generatedByAgentKind: AgentKind | null
}

type HandoffDraftSource = 'none' | 'stage_note' | 'ai' | 'manual'

type HandoffRouting = Pick<HandoffModalSubmitPayload, 'targetMode' | 'toStageIds' | 'replyToHandoffIds'>

type HandoffSummaryMeta = GenerateHandoffSummaryResult & { stageNoteStale?: boolean }

interface HandoffDraftCacheEntry {
  markdown: string
  summaryMeta: HandoffSummaryMeta | null
  routing?: HandoffRouting
  draftSource?: HandoffDraftSource
  includeWorktreeDiff?: boolean
}

const handoffDraftCache = new Map<string, HandoffDraftCacheEntry>()

export interface HandoffModalProps {
  open: boolean
  requirement: Requirement | null
  currentStage: RequirementStage | null
  allHandoffs?: StageHandoff[]
  stageDispatchesSummary?: string | null
  stageSessionIds: string[]
  activeSessionId: string | null
  worktreePath: string | null
  preferredAgentType: AgentKind
  stageNoteStale?: boolean
  onClose: () => void
  onSubmit: (payload: HandoffModalSubmitPayload) => Promise<void>
}

export function HandoffModal({
  open,
  requirement,
  currentStage,
  allHandoffs = [],
  stageDispatchesSummary = null,
  stageSessionIds,
  activeSessionId,
  worktreePath,
  preferredAgentType,
  stageNoteStale = false,
  onClose,
  onSubmit
}: HandoffModalProps): React.JSX.Element | null {
  const { t, locale } = useI18n()
  const chinese = locale === 'zh-CN' || locale === 'zh-TW'

  const combinedHandoffs = useMemo(() => {
    const map = new Map<string, StageHandoff>()
    for (const h of allHandoffs) map.set(h.id, h)
    for (const h of requirement?.latestHandoffs ?? []) map.set(h.id, h)
    return Array.from(map.values())
  }, [allHandoffs, requirement?.latestHandoffs])

  const completeTargetCandidates = useMemo(() => {
    if (!requirement || !currentStage) return []
    return getCompletionTargetCandidates(requirement.stages, currentStage.id, combinedHandoffs).candidates
  }, [requirement, currentStage, combinedHandoffs])

  const orderedAllStages = useMemo(
    () => (requirement ? orderStages(requirement.stages) : []),
    [requirement]
  )
  const stepIndexById = useMemo(
    () => new Map(orderedAllStages.map((s, idx) => [s.id, idx])),
    [orderedAllStages]
  )

  const openRequests = useMemo(
    () => currentStage ? getOpenStageRequests(combinedHandoffs, currentStage.id) : [],
    [combinedHandoffs, currentStage]
  )
  const waitingFor = currentStage ? getUnfinishedDependencies(orderedAllStages, currentStage.id) : []

  const draftKey =
    requirement && currentStage ? `${requirement.id}:${currentStage.id}:stage_complete` : null

  const [routing, setRouting] = useState<HandoffRouting>({
    targetMode: 'auto',
    toStageIds: [],
    replyToHandoffIds: []
  })
  const [markdown, setMarkdown] = useState('')
  const [previewMode, setPreviewMode] = useState(false)
  const [generation, setGeneration] = useState<HandoffSummaryProgress | 'starting' | 'stopped' | 'failed' | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const generating = generation !== null && generation !== 'stopped' && generation !== 'failed'
  const [submitting, setSubmitting] = useState(false)
  const [summaryMeta, setSummaryMeta] = useState<HandoffSummaryMeta | null>(null)
  const [stageNote, setStageNote] = useState<StageNoteSnapshot | null>(null)
  const [localStageNoteStale, setLocalStageNoteStale] = useState(false)
  const [loadingStageNote, setLoadingStageNote] = useState(false)
  const [includeWorktreeDiff, setIncludeWorktreeDiff] = useState(false)
  const [draftSource, setDraftSource] = useState<HandoffDraftSource>('none')
  const [gitRefs, setGitRefs] = useState<StageHandoffGitRef[]>([])
  const [collectingGitRefs, setCollectingGitRefs] = useState(false)
  const userEditedRef = useRef(false)
  const generationRef = useRef<string | null>(null)

  useEffect(() => {
    if (!generating) return
    const startedAt = Date.now()
    const timer = window.setInterval(() => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [generating])

  const cancelGeneration = useCallback(() => {
    const requestId = generationRef.current
    if (!requestId) return
    generationRef.current = null
    window.tboat.agent.stopHandoffSummary(requestId)
  }, [])

  const stopGeneration = () => {
    if (!generationRef.current) return
    cancelGeneration()
    setGeneration('stopped')
  }

  const hasStageNote = Boolean(stageNote?.markdown?.trim())
  const stageNoteSectionCount = stageNote?.sections?.length ?? 0
  const hasDispatchesSummary = Boolean(stageDispatchesSummary?.trim())
  const isStageNoteStale = Boolean(
    hasStageNote && (stageNoteStale || summaryMeta?.stageNoteStale || localStageNoteStale)
  )

  const resolveTargets = (route: HandoffRouting) =>
    route.targetMode === 'auto' && currentStage
      ? findDefaultCompletionTargets(orderedAllStages, currentStage.id, combinedHandoffs, route.replyToHandoffIds)
      : completeTargetCandidates.filter((s) => route.toStageIds.includes(s.id))
  const selectedTargets = resolveTargets(routing)
  const targetStageIds = selectedTargets.map((s) => s.id)
  const selectedRequests = openRequests.filter((h) => routing.replyToHandoffIds.includes(h.id))
  const requiredTargets = new Set(
    selectedRequests.filter((h) => h.handoffKind === 'rework').map((h) => h.fromStageId)
  )
  const invalidRouting =
    (routing.targetMode === 'selected' && (!targetStageIds.length || targetStageIds.length !== routing.toStageIds.length)) ||
    selectedRequests.length !== routing.replyToHandoffIds.length ||
    [...requiredTargets].some((id) => !targetStageIds.includes(id))
  const primaryTargetStage = selectedTargets[0] ?? null

  const mergeGitRefs = useCallback((incoming: StageHandoffGitRef[]) => {
    if (incoming.length) setGitRefs(prev => mergeHandoffGitRefs(prev, incoming))
  }, [])

  const collectLocalGitRefs = useCallback(async () => {
    if (!requirement || !currentStage || !window.tboat?.requirements?.collectGitRefs) return
    setCollectingGitRefs(true)
    try {
      const res = await window.tboat.requirements.collectGitRefs({
        requirementId: requirement.id,
        stageId: currentStage.id
      })
      if (res?.ok && Array.isArray(res.gitRefs)) {
        mergeGitRefs(res.gitRefs)
      }
    } catch {
      // non-fatal
    } finally {
      setCollectingGitRefs(false)
    }
  }, [requirement, currentStage, mergeGitRefs])

  const persistDraft = useCallback(
    (key: string | null, patch: Partial<HandoffDraftCacheEntry>) => {
      if (!key) return
      const prev = handoffDraftCache.get(key) ?? {
        markdown: '',
        summaryMeta: null
      }
      handoffDraftCache.set(key, { ...prev, ...patch })
    },
    []
  )

  const runGenerate = async () => {
    if (!requirement || !currentStage || !draftKey || !window.tboat?.agent?.generateHandoffSummary) return
    if (generationRef.current) return
    const requestId = crypto.randomUUID()
    generationRef.current = requestId
    userEditedRef.current = false
    setGeneration('starting')
    setElapsedSeconds(0)
    setRetryCount(0)
    const addressed = selectedRequests.map((h) =>
      `- [${h.handoffKind}] ${h.fromStageName ?? h.fromStageId} · v${h.version} · ${h.markdownContent.slice(0, 400)}`
    )
    try {
      const res = await window.tboat.agent.generateHandoffSummary({
        requestId,
        requirementId: requirement.id,
        requirementCode: requirement.code,
        requirementTitle: requirement.title,
        prdContent: requirement.prdContent,
        fromStageId: currentStage.id,
        fromStageName: currentStage.name,
        handoffPromptHint: currentStage.handoffPromptHint ?? null,
        toStageName: selectedTargets.map((s) => s.name).join(' / '),
        toAssigneeName: selectedTargets.length === 1 ? selectedTargets[0]?.assigneeDisplayName ?? null : null,
        handoffKind: 'stage_complete',
        sessionIds: stageSessionIds,
        activeSessionId,
        worktreePath,
        includeWorktreeDiff,
        stageDispatchesSummary: [
          ...(addressed.length ? [chinese ? '本次交付关联的协作事项' : 'Requests addressed by this delivery', ...addressed] : []),
          stageDispatchesSummary
        ].filter(Boolean).join('\n') || null,
        useStageNote: true,
        preferredAgentType
      }, progress => {
        if (generationRef.current !== requestId) return
        setGeneration(progress)
        if (progress === 'reconnecting' || progress === 'retrying') setRetryCount(count => count + 1)
      })
      if (generationRef.current !== requestId || userEditedRef.current) return
      if (!res.markdown?.trim()) {
        setGeneration('failed')
        return
      }
      setSummaryMeta(res)
      if (includeWorktreeDiff && res.diffIncluded !== false && (res.branch || res.changedFiles?.length)) {
        mergeGitRefs([{
          branch: res.branch || 'HEAD',
          commitSha: res.commitSha ?? null,
          changedFiles: res.changedFiles ?? []
        }])
      }
      setMarkdown(res.markdown)
      setDraftSource('ai')
      persistDraft(draftKey, { markdown: res.markdown, summaryMeta: res, draftSource: 'ai' })
    } catch {
      if (generationRef.current === requestId) setGeneration('failed')
    } finally {
      if (generationRef.current === requestId) {
        generationRef.current = null
        setGeneration(status => status === 'failed' ? status : null)
      }
    }
  }

  const collectLocalGitRefsRef = useRef(collectLocalGitRefs)
  collectLocalGitRefsRef.current = collectLocalGitRefs
  const sessionIdsForStalenessRef = useRef<{ activeSessionId: string | null; stageSessionIds: string[] }>({
    activeSessionId,
    stageSessionIds
  })
  sessionIdsForStalenessRef.current = { activeSessionId, stageSessionIds }

  useEffect(() => {
    if (!open || !requirement || !currentStage || !draftKey) return
    let cancelled = false
    setGeneration(null)
    setRetryCount(0)
    setPreviewMode(false)
    userEditedRef.current = false
    setGitRefs([])
    setStageNote(null)
    setLocalStageNoteStale(false)

    const fetchStageNote = async (): Promise<StageNoteSnapshot | null> => {
      if (!window.tboat?.requirements?.getStageNote) return null
      setLoadingStageNote(true)
      try {
        const res = await window.tboat.requirements.getStageNote({
          requirementId: requirement.id,
          stageId: currentStage.id
        })
        return res?.ok ? (res.note ?? null) : null
      } catch {
        return null
      } finally {
        if (!cancelled) setLoadingStageNote(false)
      }
    }

    const cached = handoffDraftCache.get(draftKey)
    const initialRouting: HandoffRouting = cached?.routing ?? {
      targetMode: completeTargetCandidates.length > 0 ? 'auto' : 'none',
      toStageIds: [],
      replyToHandoffIds: openRequests.length === 1 && completeTargetCandidates.length > 0 ? [openRequests[0].id] : []
    }
    setRouting(initialRouting)
    const restoredIncludeDiff = Boolean(cached?.includeWorktreeDiff && worktreePath)
    setIncludeWorktreeDiff(restoredIncludeDiff)
    if (restoredIncludeDiff) void collectLocalGitRefsRef.current()
    setMarkdown(cached?.markdown ?? '')
    setSummaryMeta(cached?.summaryMeta ?? null)
    setDraftSource(cached?.draftSource ?? 'none')
    const meta = cached?.summaryMeta
    if (restoredIncludeDiff && meta && meta.diffIncluded !== false && (meta.branch || meta.changedFiles?.length)) {
      mergeGitRefs([{
        branch: meta.branch || 'HEAD',
        commitSha: meta.commitSha ?? null,
        changedFiles: meta.changedFiles ?? []
      }])
    }
    persistDraft(draftKey, { routing: initialRouting })
    void fetchStageNote().then((note) => {
      if (cancelled) return
      setStageNote(note)
      if (note?.markdown?.trim() && !cached?.markdown && !userEditedRef.current) {
        setMarkdown(note.markdown)
        setDraftSource('stage_note')
        persistDraft(draftKey, {
          markdown: note.markdown,
          summaryMeta: null,
          draftSource: 'stage_note'
        })
      }
      if (note?.updatedAt && note.markdown?.trim() && window.tboat?.agent?.getSession) {
        const { activeSessionId: curActiveId, stageSessionIds: curStageIds } =
          sessionIdsForStalenessRef.current
        const candidateIds = Array.from(
          new Set([curActiveId, ...curStageIds].filter((id): id is string => Boolean(id)))
        ).slice(0, 3)
        if (candidateIds.length > 0) {
          void Promise.all(
            candidateIds.map((id) => window.tboat.agent.getSession(id).catch(() => null))
          ).then((loaded) => {
            if (cancelled) return
            const validSessions = loaded.filter((s): s is NonNullable<typeof s> => Boolean(s))
            if (validSessions.length === 0) return
            const staleness = detectStageNoteStaleness({
              noteUpdatedAt: note.updatedAt,
              sessions: validSessions
            })
            setLocalStageNoteStale(staleness.stale)
          })
        }
      }
    })

    return () => {
      cancelled = true
      cancelGeneration()
    }
  }, [open, draftKey, cancelGeneration])

  const handleToggleIncludeDiff = () => {
    userEditedRef.current = true
    const next = !includeWorktreeDiff
    setIncludeWorktreeDiff(next)
    persistDraft(draftKey, { includeWorktreeDiff: next })
    if (next && gitRefs.length === 0) {
      void collectLocalGitRefs()
    }
  }

  const handleUseStageNoteDirectly = () => {
    if (!stageNote?.markdown?.trim()) return
    userEditedRef.current = true
    setMarkdown(stageNote.markdown)
    setSummaryMeta(null)
    setDraftSource('stage_note')
    persistDraft(draftKey, {
      markdown: stageNote.markdown,
      summaryMeta: null,
      draftSource: 'stage_note'
    })
  }

  const updateRouting = (next: HandoffRouting) => {
    userEditedRef.current = true
    setRouting(next)
    persistDraft(draftKey, { routing: next })
  }

  const toggleRequest = (request: StageHandoff) => {
    const checked = routing.replyToHandoffIds.includes(request.id)
    const ids = checked
      ? routing.replyToHandoffIds.filter((id) => id !== request.id)
      : [...routing.replyToHandoffIds, request.id]
    const addRequester = !checked && request.handoffKind === 'rework'
    if (addRequester && routing.targetMode === 'selected' && !targetStageIds.includes(request.fromStageId)) {
      updateRouting({ ...routing, replyToHandoffIds: ids, toStageIds: [...targetStageIds, request.fromStageId] })
    } else {
      updateRouting({
        ...routing,
        targetMode: addRequester && routing.targetMode === 'none' ? 'auto' : routing.targetMode,
        replyToHandoffIds: ids
      })
    }
  }

  const toggleTargetStage = (stageId: string) => {
    const next = targetStageIds.includes(stageId)
      ? targetStageIds.filter((id) => id !== stageId)
      : [...targetStageIds, stageId]
    updateRouting({ ...routing, targetMode: next.length ? 'selected' : 'none', toStageIds: next })
  }

  const handleConfirm = async () => {
    if (!requirement || !currentStage || !markdown.trim() || submitting || invalidRouting || waitingFor.length) return
    stopGeneration()
    setSubmitting(true)
    try {
      await onSubmit({
        handoffKind: 'stage_complete',
        ...routing,
        toStageId: routing.toStageIds[0] ?? null,
        markdownContent: markdown.trim(),
        gitRefs: includeWorktreeDiff ? gitRefs : [],
        generatedByAgentKind: summaryMeta?.generatedByAgentKind ?? null
      })
      if (draftKey) handoffDraftCache.delete(draftKey)
      onClose()
    } catch {
      // App displays the server error. Keep the draft and selection for correction.
    } finally {
      setSubmitting(false)
    }
  }

  if (!requirement || !currentStage) return null

  const generationLabel = generation === 'reconnecting'
    ? (chinese ? `连接失败，正在重试（第 ${retryCount} 次）` : `Connection failed. Retrying (${retryCount})…`)
    : generation === 'retrying'
      ? (chinese ? `未生成正文，正在重试（第 ${retryCount} 次）` : `No draft received. Retrying (${retryCount})…`)
      : generation === 'writing'
        ? (chinese ? '正在生成正文…' : 'Writing draft…')
        : t('req.handoff.generatingSmart')

  const replyTargets = new Set(selectedRequests.filter((h) => h.handoffKind !== 'contract_change').map((h) => h.fromStageId))
  const isReplyingBack = targetStageIds.some((id) => replyTargets.has(id))
  const checklist = chinese
    ? ['写明交付成果及其位置', '记录验证方式和实际结果', '注明未完成事项、风险和后续负责人']
    : ['Identify the deliverables and where to find them', 'Describe the checks and their results', 'List remaining work, risks and owners']
  const statusMetaText = (() => {
    if (draftSource === 'stage_note' && stageNote) {
      return t('req.handoff.metaFromStageNote', {
        time: formatShortTime(stageNote.updatedAt) || `v${stageNote.revision}`
      })
    }
    if (!summaryMeta) return null
    const parts: string[] = []
    const aiSynthesized = Boolean(summaryMeta.generatedByAgentKind) && !summaryMeta.fallbackUsed
    if (summaryMeta.usedStageNote && aiSynthesized) {
      parts.push(t('req.handoff.metaSourceNoteAi'))
    } else if (summaryMeta.usedStageNote) {
      const noteTime =
        formatShortTime(summaryMeta.stageNoteUpdatedAt ?? stageNote?.updatedAt) ||
        (stageNote ? `v${stageNote.revision}` : t('req.handoff.metaSourceLocal'))
      parts.push(t('req.handoff.metaFromStageNote', { time: noteTime }))
    } else if (aiSynthesized) {
      parts.push(t('req.handoff.metaSourceAi'))
    } else {
      parts.push(t('req.handoff.metaSourceLocal'))
    }
    if (summaryMeta.diffIncluded && (summaryMeta.branch || summaryMeta.changedFiles?.length)) {
      if (summaryMeta.branch) parts.push(summaryMeta.branch)
      if (summaryMeta.changedFiles?.length) {
        parts.push(t('req.handoff.metaFilesCount', { count: summaryMeta.changedFiles.length }))
      }
    }
    return parts.join(' · ')
  })()

  return (
    <MotionModal open={open} onClose={onClose} variant="dialog">
      <div className="studio-popover flex max-h-[85vh] w-[660px] max-w-[94vw] flex-col overflow-hidden rounded-2xl">
        {/* Header */}
        <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-title-sm font-semibold text-[var(--ink-primary)]">
              {t('req.handoff.completeModalTitle', { stage: currentStage.name })}
            </h2>
            <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-micro text-[var(--ink-muted)]">
              {requirement.code}
            </span>
            {isReplyingBack && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-micro font-medium text-emerald-700 dark:text-emerald-300">
                <CornerUpLeft strokeWidth={1.75} className="size-2.5" />
                {t('req.handoff.replyBackBadge')}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <X strokeWidth={1.5} className="size-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-4">
          {openRequests.length > 0 && (
            <fieldset className="min-w-0 shrink-0">
              <legend className="mb-1.5 text-caption font-medium text-[var(--ink-primary)]">
                {chinese ? '本次处理的协作事项' : 'Requests addressed by this delivery'}
                <span className="ml-2 font-mono text-micro text-[var(--ink-muted)]">
                  {selectedRequests.length} / {openRequests.length}
                </span>
              </legend>
              <div className="max-h-36 overflow-y-auto rounded-lg border border-[var(--border-hairline)]">
                {openRequests.map((request) => {
                  const checked = routing.replyToHandoffIds.includes(request.id)
                  const rework = request.handoffKind === 'rework'
                  const origin = request.fromStageName ?? orderedAllStages.find((s) => s.id === request.fromStageId)?.name
                  const label = rework
                    ? t('req.dispatch.kindRework')
                    : request.handoffKind === 'contract_change' ? t('req.dispatch.kindChange') : t('req.dispatch.kindTask')
                  return (
                    <label
                      key={request.id}
                      className="flex cursor-pointer items-start gap-2 border-b border-[var(--border-hairline)] px-3 py-2 last:border-b-0 hover:bg-[var(--bg-hover)]"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && selectedRequests.length >= 100}
                        onChange={() => toggleRequest(request)}
                        className="mt-0.5 shrink-0 accent-[var(--accent)]"
                      />
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex flex-wrap items-center gap-x-2 text-micro text-[var(--ink-muted)]">
                          <span className="font-medium text-[var(--ink-secondary)]">{origin}</span>
                          {label} · v{request.version}
                          {checked && rework && (
                            <span className="text-[var(--accent-ink)]">{chinese ? '交回发起人复验' : 'Return for review'}</span>
                          )}
                          <span className="ml-auto">{formatShortTime(request.createdAt)}</span>
                        </span>
                        <span className="line-clamp-2 break-words text-caption text-[var(--ink-primary)]" title={request.markdownContent}>
                          {request.markdownContent}
                        </span>
                      </span>
                    </label>
                  )
                })}
              </div>
              <div className="mt-1.5 text-micro text-[var(--ink-muted)]">
                {chinese ? '未勾选的事项继续保留。返工需发起人复验通过后才会关闭。' : 'Unchecked requests stay open. Rework closes after the requester accepts the fix.'}
              </div>
            </fieldset>
          )}

          {/* The suggested route is a preview. Editing any target makes it explicit. */}
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-caption font-medium text-[var(--ink-primary)]">
                {chinese ? '交接对象' : 'Recipients'}
              </span>
              {(completeTargetCandidates.length > 0 || invalidRouting) && (
                <div className="flex flex-wrap gap-1">
                  {(['auto', 'selected', 'none'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={routing.targetMode === mode}
                      onClick={() => updateRouting({
                        targetMode: mode,
                        toStageIds: mode === 'selected' ? targetStageIds : [],
                        replyToHandoffIds: mode === 'none' ? [] : selectedRequests.map((h) => h.id)
                      })}
                      className="studio-action"
                    >
                      {mode === 'auto' ? (chinese ? '自动' : 'Auto')
                        : mode === 'selected' ? (chinese ? '指定阶段' : 'Choose stages')
                          : (chinese ? '仅完成' : 'Complete only')}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {routing.targetMode !== 'none' && completeTargetCandidates.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {completeTargetCandidates.map((st) => {
                  const selected = targetStageIds.includes(st.id)
                  const names =
                    st.assignees && st.assignees.length > 0
                      ? st.assignees.map((a) => a.displayName).join(', ')
                      : st.assigneeDisplayName
                  return (
                    <button
                      key={st.id}
                      type="button"
                      aria-pressed={selected}
                      disabled={requiredTargets.has(st.id) && selected}
                      onClick={() => toggleTargetStage(st.id)}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-caption transition-colors ${
                        selected
                          ? 'border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--ink-primary)]'
                          : 'border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      <span
                        className={`flex size-3.5 items-center justify-center rounded border ${
                          selected
                            ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                            : 'border-[var(--border-strong)]'
                        }`}
                      >
                        {selected && <Check strokeWidth={2.5} className="size-2.5" />}
                      </span>
                      <StageGlyph status={st.status} />
                      <span className="font-mono text-micro text-[var(--ink-muted)]">
                        {formatStepNo((stepIndexById.get(st.id) ?? 0) + 1)}
                      </span>
                      <span className="font-medium">{st.name}</span>
                      {names && (
                        <span className="text-micro text-[var(--ink-muted)]">· {names}</span>
                      )}
                      {replyTargets.has(st.id) && selected && (
                        <span className="rounded bg-emerald-500/12 px-1 py-0.5 text-micro text-emerald-700 dark:text-emerald-300">
                          {t('req.handoff.replyBackBadge')}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            )}
            <div role="status" className="flex items-center gap-1.5 text-micro text-[var(--ink-muted)]">
              <Info strokeWidth={1.5} className="size-3 shrink-0" />
              {waitingFor.length > 0
                ? <span>{chinese ? '等待前置阶段完成' : 'Waiting for'} · {waitingFor.map((s) => s.name).join(' / ')}</span>
                : invalidRouting
                  ? <span>{chinese ? '请重新选择有效的协作事项和交接对象。' : 'Choose valid requests and recipients before continuing.'}</span>
                  : primaryTargetStage
                    ? <span>{t('req.handoff.noAutoActivateHint')} {t('req.handoff.groupChatCardHint')}</span>
                    : <span>{chinese ? '仅记录本次交付，不通知其他阶段。' : 'Save the delivery without notifying other stages.'}</span>}
            </div>
          </div>

          {/* Context Sources Strip */}
          <div
            data-testid="handoff-context-sources"
            className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/45 px-3 py-2"
          >
            <span className="mr-0.5 text-micro font-medium text-[var(--ink-secondary)]">
              {t('req.handoff.sourcesLabel')}
            </span>

            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-micro ${
                isStageNoteStale
                  ? 'border-amber-500/40 bg-amber-500/10 font-medium text-amber-800 dark:text-amber-200'
                  : hasStageNote
                    ? 'border-[var(--border-active)] bg-[var(--accent-soft)]/70 font-medium text-[var(--accent-ink)]'
                    : 'border-[var(--border-hairline)] bg-[var(--bg-card)] text-[var(--ink-muted)]'
              }`}
            >
              {loadingStageNote ? (
                <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
              ) : (
                <NotebookPen strokeWidth={1.5} className="size-3" />
              )}
              <span>
                {loadingStageNote
                  ? t('req.handoff.sourceStageNoteLoading')
                  : hasStageNote
                    ? stageNoteSectionCount > 0
                      ? t('req.handoff.sourceStageNoteReady', { count: stageNoteSectionCount })
                      : t('req.handoff.sourceStageNoteReadySimple')
                    : t('req.handoff.sourceStageNoteEmpty')}
              </span>
            </span>

            {hasStageNote && (
              <button
                type="button"
                disabled={generating}
                onClick={handleUseStageNoteDirectly}
                className="studio-action studio-action-sm"
              >
                <FileText strokeWidth={1.5} className="size-3 text-[var(--ink-secondary)]" />
                <span>{t('req.handoff.useStageNoteBtn')}</span>
              </button>
            )}

            {worktreePath && (
              <button
                type="button"
                role="checkbox"
                aria-checked={includeWorktreeDiff}
                onClick={handleToggleIncludeDiff}
                className="studio-action studio-action-sm aria-checked:font-medium"
              >
                <span
                  className={`flex size-3 items-center justify-center rounded-[3px] border ${
                    includeWorktreeDiff
                      ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                      : 'border-[var(--border-strong)]'
                  }`}
                >
                  {includeWorktreeDiff && <Check strokeWidth={2.5} className="size-2" />}
                </span>
                <GitBranch strokeWidth={1.5} className="size-3" />
                <span>{t('req.handoff.sourceCodeDiff')}</span>
              </button>
            )}

            {worktreePath && includeWorktreeDiff && gitRefs.length === 0 && !collectingGitRefs && (
              <button
                type="button"
                onClick={() => void collectLocalGitRefs()}
                title={t('req.handoff.refreshGitRefs')}
                className="studio-action studio-action-sm"
              >
                <RefreshCw strokeWidth={1.5} className="size-3" />
                <span>{t('req.handoff.detectGitRefsBtn')}</span>
              </button>
            )}

            {hasDispatchesSummary && (
              <span
                title={stageDispatchesSummary ?? undefined}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 text-micro text-[var(--ink-secondary)]"
              >
                <ClipboardList strokeWidth={1.5} className="size-3 text-[var(--ink-muted)]" />
                <span>{t('req.handoff.sourceDispatchesReady')}</span>
              </span>
            )}
          </div>

          {/* Auto-Collected Removable Git Refs Strip */}
          {includeWorktreeDiff && (gitRefs.length > 0 || collectingGitRefs) && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/45 px-2.5 py-1.5">
              <span className="inline-flex items-center gap-1 text-micro font-medium text-[var(--ink-secondary)]">
                <GitBranch strokeWidth={1.5} className="size-3" />
                <span>{t('req.handoff.gitRefsLabel')}</span>
              </span>
              {collectingGitRefs && (
                <Loader2 strokeWidth={1.5} className="size-3 animate-spin text-[var(--ink-muted)]" />
              )}
              {gitRefs.map((ref, idx) => (
                <span
                  key={`${ref.branch}-${ref.commitSha ?? idx}`}
                  title={ref.changedFiles?.slice(0, 10).join('\n') || ref.branch}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-micro text-[var(--ink-primary)]"
                >
                  <span>{ref.branch}</span>
                  {ref.commitSha && (
                    <span className="text-[var(--ink-muted)]">@{ref.commitSha.slice(0, 7)}</span>
                  )}
                  {ref.changedFiles && ref.changedFiles.length > 0 && (
                    <span className="text-[var(--ink-muted)] tabular-nums">
                      ({ref.changedFiles.length})
                    </span>
                  )}
                  <button
                    type="button"
                    aria-label={t('common.remove')}
                    onClick={() => setGitRefs((prev) => prev.filter((_, i) => i !== idx))}
                    className="ml-0.5 rounded p-0.5 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    <X strokeWidth={1.6} className="size-2.5" />
                  </button>
                </span>
              ))}
              <button
                type="button"
                disabled={collectingGitRefs}
                onClick={() => void collectLocalGitRefs()}
                title={t('req.handoff.refreshGitRefs')}
                className="ml-auto inline-flex size-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-45"
              >
                <RefreshCw
                  strokeWidth={1.5}
                  className={`size-3 ${collectingGitRefs ? 'animate-spin' : ''}`}
                />
              </button>
            </div>
          )}

          {/* Stale Stage Note Warning Banner */}
          {isStageNoteStale && (
            <div
              role="status"
              data-testid="handoff-stage-note-stale-banner"
              className="flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-caption text-amber-800 dark:text-amber-200"
            >
              <AlertTriangle strokeWidth={1.7} className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="min-w-0 flex-1 leading-relaxed">
                {t('req.handoff.stageNoteStaleBanner')}
              </span>
              {!generating && typeof window.tboat?.agent?.generateHandoffSummary === 'function' && (
                <button
                  type="button"
                  disabled={loadingStageNote || invalidRouting}
                  onClick={() => void runGenerate()}
                  className="shrink-0 rounded-md border border-amber-500/40 bg-[var(--bg-elevated)] px-2 py-0.5 text-micro font-medium text-amber-800 transition-colors hover:bg-amber-500/15 dark:text-amber-200 disabled:opacity-45"
                >
                  {t('req.handoff.refineWithAiBtn')}
                </button>
              )}
            </div>
          )}

          {/* Editor toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-micro text-[var(--ink-muted)]">
              <FileText strokeWidth={1.5} className="size-3.5" />
              {generating ? (
                <span className="inline-flex items-center gap-1 text-[var(--ink-secondary)]">
                  <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                  <span role="status">{generationLabel}</span>
                  <span className="tabular-nums">· {elapsedSeconds}{chinese ? ' 秒' : 's'}</span>
                </span>
              ) : generation === 'stopped' ? (
                <span role="status">{chinese ? '已停止生成' : 'Generation stopped'}</span>
              ) : generation === 'failed' ? (
                <span role="alert">{chinese ? '未生成交接文档，请手动填写或重试。' : 'Unable to draft. Write a summary or retry.'}</span>
              ) : summaryMeta?.fallbackUsed && retryCount > 0 ? (
                <span role="status">{chinese ? '重试未成功，已使用本地初稿' : 'Retry failed. Using a local draft.'}</span>
              ) : statusMetaText ? (
                <span>{statusMetaText}</span>
              ) : null}
            </div>

            <div className="flex items-center gap-1.5">
              {!markdown.trim() && (
                <button
                  type="button"
                  onClick={() => {
                    const quick = chinese ? `已完成「${currentStage.name}」。` : `Completed “${currentStage.name}”.`
                    userEditedRef.current = true
                    setMarkdown(quick)
                    setDraftSource('manual')
                    persistDraft(draftKey, { markdown: quick, draftSource: 'manual' })
                  }}
                  className="studio-action studio-action-sm"
                >
                  <Sparkles strokeWidth={1.5} className="size-3" />
                  <span>{t('req.handoff.quickNoteBtn')}</span>
                </button>
              )}
              {generating ? (
                <button
                  type="button"
                  onClick={stopGeneration}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-micro text-[var(--accent)] hover:bg-[var(--bg-hover)]"
                >
                  <Square className="size-2.5 fill-current" />
                  <span>{t('chat.composer.stopTitle')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={loadingStageNote || invalidRouting || !window.tboat?.agent?.generateHandoffSummary}
                  onClick={() => void runGenerate()}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-micro text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-45"
                >
                  {draftSource !== 'ai' ? (
                    <>
                      <Sparkles strokeWidth={1.5} className="size-3" />
                      <span>{draftSource === 'stage_note' ? t('req.handoff.refineWithAiBtn') : (chinese ? 'AI 整理交接' : 'Draft with AI')}</span>
                    </>
                  ) : (
                    <>
                      <RefreshCw strokeWidth={1.5} className="size-3" />
                      <span>{t('req.handoff.regenerate')}</span>
                    </>
                  )}
                </button>
              )}
              <button
                type="button"
                onClick={() => setPreviewMode((v) => !v)}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-micro text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
              >
                {previewMode ? (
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
            </div>
          </div>

          {/* Markdown Editor / Preview */}
          {previewMode ? (
            <div className="min-h-[200px] rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-4 text-body-sm">
              <RichMarkdown content={markdown || t('req.handoff.placeholder')} />
            </div>
          ) : (
            <textarea
              rows={9}
              value={markdown}
              onChange={(e) => {
                userEditedRef.current = true
                setMarkdown(e.target.value)
                persistDraft(draftKey, { markdown: e.target.value })
              }}
              placeholder={chinese ? '交付了什么？如何验证？还需跟进哪些事项？' : 'What did you deliver? How was it checked? What remains open?'}
              className="min-h-[200px] w-full resize-y rounded-xl border border-[var(--border-control)] bg-[var(--bg-card)] px-3.5 py-2.5 font-mono text-caption leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
            />
          )}
          <details key={draftKey} className="shrink-0 text-caption text-[var(--ink-secondary)]">
            <summary className="cursor-pointer">{chinese ? '交付自查（可选）' : 'Delivery checklist (optional)'}</summary>
            {checklist.map((item) => (
              <label key={item} className="mt-1.5 flex cursor-pointer items-center gap-2">
                <input type="checkbox" className="accent-[var(--accent)]" />
                {item}
              </label>
            ))}
          </details>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={!markdown.trim() || submitting || invalidRouting || waitingFor.length > 0}
            onClick={() => void handleConfirm()}
            className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-45"
          >
            {submitting ? (
              <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
            ) : primaryTargetStage ? (
              <ArrowRight strokeWidth={1.75} className="size-3.5" />
            ) : (
              <Check strokeWidth={2} className="size-3.5" />
            )}
            <span>
              {primaryTargetStage
                ? t('req.handoff.confirmCompleteBtn')
                : t('req.handoff.confirmFinalBtn')}
            </span>
          </button>
        </div>
      </div>
    </MotionModal>
  )
}
