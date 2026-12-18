import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Bell,
  Check,
  CornerUpLeft,
  GitBranch,
  Loader2,
  RefreshCw,
  Send,
  Sparkles,
  X
} from 'lucide-react'
import {
  findDefaultContractChangeTargets,
  findDefaultReworkTarget,
  getDispatchTargetCandidates,
  getReworkTargetCandidates,
  orderStages,
  type DispatchStageTaskItem,
  type StageDispatchKind
} from '@tboat/protocol'
import type { AgentKind, GenerateHandoffSummaryResult } from '../../shared/types'
import { useI18n } from '../i18n'
import { formatStepNo } from '../lib/requirement-pipeline'
import { mergeHandoffGitRefs, type Requirement, type RequirementStage, type StageHandoffGitRef } from '../lib/utils'
import { MotionModal } from './Motion'
import { StageGlyph } from './RequirementFlowPrimitives'

export interface StageDispatchSubmitPayload {
  kind: StageDispatchKind
  items: DispatchStageTaskItem[]
  gitRefs: StageHandoffGitRef[]
  generatedByAgentKind: AgentKind | null
}

interface StageDispatchModalProps {
  open: boolean
  initialKind?: StageDispatchKind
  requirement: Requirement | null
  currentStage: RequirementStage | null
  stageSessionIds: string[]
  activeSessionId: string | null
  worktreePath: string | null
  preferredAgentType: AgentKind
  onClose: () => void
  onSubmit: (payload: StageDispatchSubmitPayload) => Promise<void>
}

export function StageDispatchModal({
  open,
  initialKind = 'task_dispatch',
  requirement,
  currentStage,
  stageSessionIds,
  activeSessionId,
  worktreePath,
  preferredAgentType,
  onClose,
  onSubmit
}: StageDispatchModalProps): React.JSX.Element | null {
  const { t } = useI18n()

  const [kind, setKind] = useState<StageDispatchKind>(initialKind)
  const [selectedStageIds, setSelectedStageIds] = useState<string[]>([])
  const [perStageMode, setPerStageMode] = useState(true)
  const [sharedText, setSharedText] = useState('')
  const [perStageText, setPerStageText] = useState<Record<string, string>>({})
  const [draftingFor, setDraftingFor] = useState<string | null>(null)
  const [summaryMeta, setSummaryMeta] = useState<GenerateHandoffSummaryResult | null>(null)
  const [includeWorktreeDiff, setIncludeWorktreeDiff] = useState(false)
  const [gitRefs, setGitRefs] = useState<StageHandoffGitRef[]>([])
  const [collectingGitRefs, setCollectingGitRefs] = useState(false)
  const [submitting, setSubmitting] = useState(false)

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

  const orderedAllStages = useMemo(
    () => (requirement ? orderStages(requirement.stages) : []),
    [requirement]
  )
  const stepIndexById = useMemo(
    () => new Map(orderedAllStages.map((s, idx) => [s.id, idx])),
    [orderedAllStages]
  )

  const candidates = useMemo(() => {
    if (!requirement || !currentStage) return []
    if (kind === 'rework') {
      const upstream = getReworkTargetCandidates(requirement.stages, currentStage.id)
      return upstream.length > 0
        ? upstream
        : getDispatchTargetCandidates(requirement.stages, currentStage.id)
    }
    return getDispatchTargetCandidates(requirement.stages, currentStage.id)
  }, [requirement, currentStage, kind])

  const defaultSelectionForKind = useCallback(
    (targetKind: StageDispatchKind): string[] => {
      if (!requirement || !currentStage) return []
      if (targetKind === 'rework') {
        const upstream = findDefaultReworkTarget(requirement.stages, currentStage.id)
        if (upstream) return [upstream.id]
      }
      if (targetKind === 'contract_change') {
        return findDefaultContractChangeTargets(requirement.stages, currentStage.id).map((s) => s.id)
      }
      // task_dispatch: pre-select upstream stages if I am downstream (e.g. QA -> Backend/Frontend), else all other stages
      const upstream = getReworkTargetCandidates(requirement.stages, currentStage.id)
      if (upstream.length > 0) return upstream.map((s) => s.id)
      const others = getDispatchTargetCandidates(requirement.stages, currentStage.id)
      return others.length > 0 ? [others[0]!.id] : []
    },
    [requirement, currentStage]
  )

  const defaultSelectionForKindRef = useRef(defaultSelectionForKind)
  defaultSelectionForKindRef.current = defaultSelectionForKind

  // Initialize strictly when modal opens or target requirement/stage/kind changes (never on background sync updates)
  useEffect(() => {
    if (!open || !requirement?.id || !currentStage?.id) return
    setKind(initialKind)
    const defaults = defaultSelectionForKindRef.current(initialKind)
    setSelectedStageIds(defaults)
    setPerStageMode(initialKind !== 'contract_change')
    setSharedText('')
    setPerStageText({})
    setSummaryMeta(null)
    setDraftingFor(null)
    setGitRefs([])
    setIncludeWorktreeDiff(false)
  }, [open, requirement?.id, currentStage?.id, initialKind])

  const handleKindChange = (nextKind: StageDispatchKind) => {
    setKind(nextKind)
    const defaults = defaultSelectionForKind(nextKind)
    setSelectedStageIds(defaults)
    setPerStageMode(nextKind !== 'contract_change')
  }

  const toggleStage = (stageId: string) => {
    setSelectedStageIds((prev) =>
      prev.includes(stageId) ? prev.filter((id) => id !== stageId) : [...prev, stageId]
    )
  }

  const selectedStages = useMemo(
    () => candidates.filter((s) => selectedStageIds.includes(s.id)),
    [candidates, selectedStageIds]
  )

  const effectivePerStage = perStageMode && selectedStages.length > 1

  const runAiDraft = useCallback(
    async (targetStage?: RequirementStage | null) => {
      if (!requirement || !currentStage || !window.tboat?.agent?.generateHandoffSummary) return
      const draftKey = targetStage?.id ?? '__shared__'
      setDraftingFor(draftKey)
      try {
        const toStageName = targetStage
          ? targetStage.name
          : selectedStages.map((s) => s.name).join(' / ') || candidates[0]?.name || ''
        const res = await window.tboat.agent.generateHandoffSummary({
          requirementId: requirement.id,
          requirementCode: requirement.code,
          requirementTitle: requirement.title,
          prdContent: requirement.prdContent,
          fromStageId: currentStage.id,
          fromStageName: currentStage.name,
          handoffPromptHint: currentStage.handoffPromptHint ?? null,
          toStageName,
          toAssigneeName: targetStage?.assigneeDisplayName ?? null,
          handoffKind: kind,
          sessionIds: stageSessionIds,
          activeSessionId,
          worktreePath,
          includeWorktreeDiff,
          useStageNote: true,
          preferredAgentType
        })
        setSummaryMeta(res)
        if (
          includeWorktreeDiff &&
          res.diffIncluded !== false &&
          (res.branch || (res.changedFiles?.length ?? 0) > 0)
        ) {
          mergeGitRefs([
            {
              branch: res.branch || 'HEAD',
              commitSha: res.commitSha ?? null,
              changedFiles: res.changedFiles ?? []
            }
          ])
        }
        if (res.markdown?.trim()) {
          if (targetStage && effectivePerStage) {
            setPerStageText((prev) => ({ ...prev, [targetStage.id]: res.markdown }))
          } else if (selectedStages.length === 1 && selectedStages[0]) {
            setPerStageText((prev) => ({ ...prev, [selectedStages[0]!.id]: res.markdown }))
            setSharedText(res.markdown)
          } else {
            setSharedText(res.markdown)
          }
        }
      } finally {
        setDraftingFor(null)
      }
    },
    [
      requirement,
      currentStage,
      selectedStages,
      candidates,
      kind,
      stageSessionIds,
      activeSessionId,
      worktreePath,
      includeWorktreeDiff,
      preferredAgentType,
      effectivePerStage,
      mergeGitRefs
    ]
  )

  const resolvedItems = useMemo(() => {
    if (selectedStages.length === 0) return []
    if (effectivePerStage) {
      return selectedStages
        .map((st) => ({
          toStageId: st.id,
          markdownContent: (perStageText[st.id] ?? '').trim()
        }))
        .filter((item) => item.markdownContent.length > 0)
    }
    const text =
      selectedStages.length === 1 && selectedStages[0]
        ? ((perStageText[selectedStages[0].id] ?? sharedText) || '').trim()
        : sharedText.trim()
    if (!text) return []
    return selectedStages.map((st) => ({
      toStageId: st.id,
      markdownContent: text
    }))
  }, [selectedStages, effectivePerStage, perStageText, sharedText])

  const canSubmit =
    !submitting &&
    selectedStages.length > 0 &&
    resolvedItems.length === selectedStages.length

  const handleConfirm = async () => {
    if (!canSubmit) return
    setSubmitting(true)
    try {
      await onSubmit({
        kind,
        items: resolvedItems,
        gitRefs: includeWorktreeDiff ? gitRefs : [],
        generatedByAgentKind: summaryMeta?.generatedByAgentKind ?? null
      })
      onClose()
    } catch {
      // The parent reports the error. Keep the dispatch draft open for correction.
    } finally {
      setSubmitting(false)
    }
  }

  if (!requirement || !currentStage) return null

  const submitLabel =
    kind === 'rework'
      ? t('req.dispatch.sendReworkBtn', { count: selectedStages.length })
      : kind === 'contract_change'
        ? t('req.dispatch.sendChangeBtn', { count: selectedStages.length })
        : t('req.dispatch.sendBtn', { count: selectedStages.length })

  const submitToneClass =
    kind === 'rework'
      ? 'bg-rose-600 text-white hover:bg-rose-700'
      : 'studio-primary'

  return (
    <MotionModal open={open} onClose={onClose} variant="dialog">
      <div className="studio-popover flex max-h-[86vh] w-[680px] max-w-[94vw] flex-col overflow-hidden rounded-2xl">
        {/* Header */}
        <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="shrink-0 text-title-sm font-semibold text-[var(--ink-primary)]">
              {t('req.dispatch.modalTitle')}
            </h2>
            <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-micro text-[var(--ink-muted)]">
              {requirement.code}
            </span>
            <span className="truncate text-caption text-[var(--ink-secondary)]">
              {currentStage.name}
            </span>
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
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
          {/* Kind Switcher */}
          <div className="grid grid-cols-3 gap-1.5">
            {(
              [
                {
                  id: 'task_dispatch' as const,
                  label: t('req.dispatch.kindTask'),
                  icon: <Send strokeWidth={1.6} className="size-3.5" />
                },
                {
                  id: 'rework' as const,
                  label: t('req.dispatch.kindRework'),
                  icon: <CornerUpLeft strokeWidth={1.6} className="size-3.5" />
                },
                {
                  id: 'contract_change' as const,
                  label: t('req.dispatch.kindChange'),
                  icon: <Bell strokeWidth={1.6} className="size-3.5" />
                }
              ] as const
            ).map((tab) => {
              const active = kind === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => handleKindChange(tab.id)}
                  aria-pressed={active}
                  className={`studio-action h-8 ${tab.id === 'rework' ? 'aria-pressed:bg-rose-500/15 aria-pressed:text-rose-700 dark:aria-pressed:text-rose-300' : ''}`}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                </button>
              )
            })}
          </div>

          {/* Target Stage Multi-Select Chips */}
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-micro font-medium text-[var(--ink-secondary)]">
                {t('req.dispatch.selectStages')}
              </span>
              {selectedStages.length > 1 && (
                <div className="inline-flex gap-0.5">
                  <button
                    type="button"
                    onClick={() => setPerStageMode(true)}
                    aria-pressed={perStageMode}
                    className="studio-action studio-action-sm"
                  >
                    {t('req.dispatch.perStageMode')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPerStageMode(false)}
                    aria-pressed={!perStageMode}
                    className="studio-action studio-action-sm"
                  >
                    {t('req.dispatch.sharedMode')}
                  </button>
                </div>
              )}
            </div>

            {candidates.length === 0 ? (
              <p className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-3 text-caption text-[var(--ink-muted)]">
                {t('req.dispatch.noOtherStages')}
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {candidates.map((st) => {
                  const selected = selectedStageIds.includes(st.id)
                  return (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => toggleStage(st.id)}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-caption transition-[background-color,border-color,color] duration-150 ${
                        selected
                          ? kind === 'rework'
                            ? 'border-rose-500/50 bg-rose-500/10 text-[var(--ink-primary)]'
                            : 'border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--ink-primary)]'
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
                      <span className="text-micro text-[var(--ink-muted)]">
                        {st.assignees && st.assignees.length > 0
                          ? `· ${st.assignees.map((a) => a.displayName).join(', ')}`
                          : st.assigneeDisplayName
                            ? `· ${st.assigneeDisplayName}`
                            : `· ${t('req.dispatch.unassignedWarn')}`}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {/* Attach references only after an explicit choice. */}
          {gitRefs.length > 0 || collectingGitRefs ? (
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
                    onClick={() => {
                      setGitRefs((prev) => prev.filter((_, i) => i !== idx))
                      if (gitRefs.length === 1) setIncludeWorktreeDiff(false)
                    }}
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
          ) : worktreePath ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)]/35 px-2.5 py-1.5">
              <button
                type="button"
                role="checkbox"
                aria-checked={includeWorktreeDiff}
                onClick={() => {
                  const next = !includeWorktreeDiff
                  setIncludeWorktreeDiff(next)
                  if (next) void collectLocalGitRefs()
                }}
                className={`inline-flex items-center gap-1.5 text-micro transition-colors ${
                  includeWorktreeDiff
                    ? 'font-medium text-[var(--ink-primary)]'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]'
                }`}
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
              <button
                type="button"
                disabled={collectingGitRefs}
                onClick={() => {
                  setIncludeWorktreeDiff(true)
                  void collectLocalGitRefs()
                }}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-45"
              >
                <RefreshCw strokeWidth={1.5} className="size-3" />
                <span>{t('req.handoff.detectGitRefsBtn')}</span>
              </button>
            </div>
          ) : null}

          {/* Task Editor(s): Per-stage separate cards OR shared box */}
          {selectedStages.length > 0 && (
            effectivePerStage ? (
              <div className="space-y-3">
                {selectedStages.map((st) => {
                  const isDraftingThis = draftingFor === st.id
                  const value = perStageText[st.id] ?? ''
                  return (
                    <div
                      key={st.id}
                      className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3"
                    >
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 text-caption font-medium text-[var(--ink-primary)]">
                          <span className="font-mono text-micro text-[var(--ink-muted)]">
                            {formatStepNo((stepIndexById.get(st.id) ?? 0) + 1)}
                          </span>
                          <span>{st.name}</span>
                          {st.assigneeDisplayName ? (
                            <span className="text-micro font-normal text-[var(--ink-muted)]">
                              · {st.assigneeDisplayName}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-0.5 text-micro font-normal text-amber-600 dark:text-amber-400">
                              <AlertCircle strokeWidth={1.5} className="size-3" />
                              {t('req.dispatch.unassignedWarn')}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={Boolean(draftingFor)}
                          onClick={() => void runAiDraft(st)}
                          className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-micro text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-45"
                        >
                          {isDraftingThis ? (
                            <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                          ) : (
                            <Sparkles strokeWidth={1.5} className="size-3" />
                          )}
                          <span>{t('req.dispatch.aiDraftBtn')}</span>
                        </button>
                      </div>
                      <textarea
                        rows={3}
                        value={value}
                        onChange={(e) =>
                          setPerStageText((prev) => ({ ...prev, [st.id]: e.target.value }))
                        }
                        placeholder={
                          kind === 'rework'
                            ? t('req.dispatch.reworkPlaceholder', { stage: st.name })
                            : t('req.dispatch.stagePromptPlaceholder', { stage: st.name })
                        }
                        className="w-full resize-y rounded-lg border border-[var(--border-control)] bg-[var(--bg-elevated)] px-3 py-2 text-body-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
                      />
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-caption font-medium text-[var(--ink-primary)]">
                    {selectedStages.map((s) => s.name).join(' / ')}
                  </span>
                  <button
                    type="button"
                    disabled={Boolean(draftingFor)}
                    onClick={() => void runAiDraft(selectedStages.length === 1 ? selectedStages[0] : null)}
                    className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-micro text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-45"
                  >
                    {draftingFor ? (
                      <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                    ) : (
                      <Sparkles strokeWidth={1.5} className="size-3" />
                    )}
                    <span>{t('req.dispatch.aiDraftBtn')}</span>
                  </button>
                </div>
                <textarea
                  rows={5}
                  value={
                    selectedStages.length === 1 && selectedStages[0]
                      ? (perStageText[selectedStages[0].id] ?? sharedText)
                      : sharedText
                  }
                  onChange={(e) => {
                    const val = e.target.value
                    setSharedText(val)
                    if (selectedStages.length === 1 && selectedStages[0]) {
                      setPerStageText((prev) => ({ ...prev, [selectedStages[0]!.id]: val }))
                    }
                  }}
                  placeholder={
                    kind === 'rework' && selectedStages[0]
                      ? t('req.dispatch.reworkPlaceholder', { stage: selectedStages[0].name })
                      : kind === 'contract_change'
                        ? t('req.handoff.changePlaceholder')
                        : selectedStages.length === 1 && selectedStages[0]
                          ? t('req.dispatch.stagePromptPlaceholder', { stage: selectedStages[0].name })
                          : t('req.dispatch.sharedPlaceholder')
                  }
                  className="w-full resize-y rounded-lg border border-[var(--border-control)] bg-[var(--bg-elevated)] px-3 py-2 text-body-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--border-strong)] focus:outline-none"
                />
              </div>
            )
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
          <span className="truncate text-micro text-[var(--ink-muted)]">
            {t('req.dispatch.groupChatCardHint')}
          </span>
          <div className="flex shrink-0 items-center gap-2">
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
            disabled={!canSubmit}
            onClick={() => void handleConfirm()}
            className={`studio-press inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium transition-opacity disabled:opacity-45 ${submitToneClass}`}
          >
            {submitting ? (
              <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
            ) : kind === 'rework' ? (
              <CornerUpLeft strokeWidth={1.75} className="size-3.5" />
            ) : (
              <Send strokeWidth={1.75} className="size-3.5" />
            )}
            <span>{submitLabel}</span>
          </button>
          </div>
        </div>
      </div>
    </MotionModal>
  )
}
