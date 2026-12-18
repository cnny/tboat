import React, { useCallback, useEffect, useState } from 'react'
import { ArrowRight, Kanban, Loader2, User, X } from 'lucide-react'
import { soleDepartmentId, type SprintDepartment } from '@tboat/protocol'
import { RequirementScheduleFields } from './SprintControls'
import type { AgentKind, LocalSession } from '../../shared/types'
import { useI18n } from '../i18n'
import type { ServerTeamMember, Sprint, StageHandoffGitRef } from '../lib/utils'
import { MotionModal } from './Motion'
import { StageGlyph } from './RequirementFlowPrimitives'
import { PropertyPillSelect } from './StudioControls'

interface PromoteToRequirementModalProps {
  open: boolean
  session: LocalSession | null
  sprints: Sprint[]
  departments: SprintDepartment[]
  activeSprintId: string | null
  members: ServerTeamMember[]
  onClose: () => void
  onSubmit: (payload: {
    title: string
    sprintId: string | null
    dueDate: string | null
    departmentId?: string | null
    prdContent: string
    currentStageName: string
    nextStageName: string
    nextAssigneeUserId: string | null
    handoffMarkdown: string
    currentStageStatus: 'active' | 'done'
    gitRefs: StageHandoffGitRef[]
    generatedByAgentKind: AgentKind | null
  }) => Promise<void>
}

export function PromoteToRequirementModal({
  open,
  session,
  sprints,
  departments,
  activeSprintId,
  members,
  onClose,
  onSubmit
}: PromoteToRequirementModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [title, setTitle] = useState('')
  const [departmentId, setDepartmentId] = useState<string | null>()
  const [sprintId, setSprintId] = useState<string>('')
  const [dueDate, setDueDate] = useState<string | null>(null)
  const [currentStageName, setCurrentStageName] = useState('')
  const [nextStageName, setNextStageName] = useState('')
  const [nextAssigneeUserId, setNextAssigneeUserId] = useState<string>('')
  const [handoffMarkdown, setHandoffMarkdown] = useState('')
  const [currentStageStatus, setCurrentStageStatus] = useState<'active' | 'done'>('done')
  const [generating, setGenerating] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [gitRefs, setGitRefs] = useState<StageHandoffGitRef[]>([])
  const [generatedBy, setGeneratedBy] = useState<AgentKind | null>(null)

  useEffect(() => {
    if (!open || !session) return
    const defaultTitle = session.title || t('common.newChat')
    const defaultCur = t('req.promote.defaultCurrentStage')
    const defaultNext = t('req.promote.defaultNextStage')
    setTitle(defaultTitle)
    setDepartmentId(undefined)
    setSprintId(activeSprintId || '')
    setDueDate(null)
    setCurrentStageName(defaultCur)
    setNextStageName(defaultNext)
    setNextAssigneeUserId('')
    setCurrentStageStatus('done')
    setHandoffMarkdown('')
    setGitRefs([])
    setGeneratedBy(null)

    if (window.tboat?.agent?.generateHandoffSummary) {
      setGenerating(true)
      void window.tboat.agent
        .generateHandoffSummary({
          requirementId: session.id,
          requirementCode: 'DRAFT',
          requirementTitle: defaultTitle,
          fromStageName: defaultCur,
          toStageName: defaultNext,
          sessionIds: [session.id],
          activeSessionId: session.id,
          worktreePath: session.workspacePath,
          preferredAgentType: session.agentType
        })
        .then((res) => {
          if (res.markdown) setHandoffMarkdown(res.markdown)
          setGeneratedBy(res.generatedByAgentKind ?? null)
          if (res.branch || res.changedFiles.length > 0) {
            setGitRefs([
              {
                branch: res.branch || 'main',
                commitSha: res.commitSha ?? null,
                changedFiles: res.changedFiles
              }
            ])
          }
        })
        .finally(() => setGenerating(false))
    }
  }, [open, session, activeSprintId, sprints, t])

  const submitForm = useCallback(async () => {
    if (!title.trim() || submitting) return
    setSubmitting(true)
    try {
      await onSubmit({
        title: title.trim(),
        sprintId: sprintId || null,
        dueDate,
        departmentId,
        prdContent: '',
        currentStageName: currentStageName.trim() || t('req.promote.defaultCurrentStage'),
        nextStageName: nextStageName.trim() || t('req.promote.defaultNextStage'),
        nextAssigneeUserId: nextAssigneeUserId || null,
        handoffMarkdown: handoffMarkdown.trim(),
        currentStageStatus,
        gitRefs,
        generatedByAgentKind: generatedBy
      })
      onClose()
    } finally {
      setSubmitting(false)
    }
  }, [
    title,
    submitting,
    onSubmit,
    sprintId,
    dueDate,
    departmentId,
    currentStageName,
    nextStageName,
    nextAssigneeUserId,
    handoffMarkdown,
    currentStageStatus,
    gitRefs,
    generatedBy,
    onClose,
    t
  ])

  if (!session) return null

  return (
    <MotionModal
      open={open}
      onClose={onClose}
      variant="dialog"
      panelClassName="studio-popover flex max-h-[86vh] w-full max-w-[580px] flex-col overflow-hidden rounded-2xl"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void submitForm()
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault()
            void submitForm()
          }
        }}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {/* Minimal Context Header */}
        <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-5">
          <div className="flex items-center gap-2">
            <Kanban strokeWidth={1.5} className="size-4 text-[var(--ink-muted)]" />
            <h3 className="text-title-sm font-semibold text-[var(--ink-primary)]">
              {t('req.promote.title')}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            <X strokeWidth={1.5} className="size-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
          {/* Borderless Large Title Input */}
          <div className="px-5 pt-4 pb-3.5">
            <input
              required
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('req.create.titlePlaceholder')}
              className="w-full border-0 bg-transparent p-0 text-title font-medium tracking-[-0.015em] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/55 focus:outline-none"
            />
          </div>

          {/* Linear Compact Borderless Ghost Property Bar */}
          <div className="flex flex-wrap items-center gap-1 border-y border-[var(--border-hairline)] bg-[var(--bg-card)]/40 px-5 py-2">
            <RequirementScheduleFields
              departments={departments}
              sprints={sprints}
              departmentId={departmentId === undefined ? soleDepartmentId(departments) : departmentId}
              sprintId={sprintId || null}
              dueDate={dueDate}
              onChange={next => {
                if (next.departmentId !== undefined) setDepartmentId(next.departmentId)
                if (next.sprintId !== undefined) setSprintId(next.sprintId ?? '')
                if (next.dueDate !== undefined) setDueDate(next.dueDate)
              }}
            />
            <PropertyPillSelect
              value={nextAssigneeUserId}
              options={[
                { value: '', label: t('req.board.unassigned') },
                ...members.map((m) => ({ value: m.userId, label: m.displayName }))
              ]}
              leadingIcon={<User strokeWidth={1.5} className="size-3" />}
              prefixLabel={t('req.promote.nextAssignee')}
              onChange={setNextAssigneeUserId}
            />
          </div>

          {/* Architectural 2-Stage Flow + Handoff Summary */}
          <div className="space-y-3.5 px-5 py-4">
            <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)]">
              <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 px-3.5 py-2.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="shrink-0 font-mono text-micro text-[var(--ink-muted)]/75">
                    01
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-micro font-medium text-emerald-700 dark:text-emerald-400">
                    <StageGlyph status={currentStageStatus} />
                    <span>
                      {currentStageStatus === 'active'
                        ? t('req.myStatus.inProgress')
                        : t('req.myStatus.done')}
                    </span>
                  </span>
                  <input
                    value={currentStageName}
                    onChange={(e) => setCurrentStageName(e.target.value)}
                    placeholder={t('req.promote.currentStage')}
                    className="min-w-0 flex-1 rounded-[5px] border-0 bg-transparent px-1.5 py-0.5 text-body-sm font-normal text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 focus:bg-[var(--bg-elevated)] focus:outline-none focus:ring-1 focus:ring-[var(--border-strong)]"
                  />
                </div>

                <ArrowRight strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)]" />

                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="shrink-0 font-mono text-micro text-[var(--ink-muted)]/75">
                    02
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-micro font-medium text-[var(--ink-secondary)]">
                    <StageGlyph status="pending" />
                    <span>{t('req.myStatus.todo')}</span>
                  </span>
                  <input
                    value={nextStageName}
                    onChange={(e) => setNextStageName(e.target.value)}
                    placeholder={t('req.promote.nextStage')}
                    className="min-w-0 flex-1 rounded-[5px] border-0 bg-transparent px-1.5 py-0.5 text-body-sm font-normal text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 focus:bg-[var(--bg-elevated)] focus:outline-none focus:ring-1 focus:ring-[var(--border-strong)]"
                  />
                </div>
              </div>

              {/* Explicit 2-option selector for current stage status */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)]/55 px-3.5 py-2">
                <span className="text-micro font-medium text-[var(--ink-muted)]">
                  {t('req.promote.stageStatusLabel')}
                </span>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {(
                    [
                      { value: 'done', label: t('req.promote.statusDone') },
                      { value: 'active', label: t('req.promote.statusActive') }
                    ] as const
                  ).map((opt) => {
                    const selected = currentStageStatus === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setCurrentStageStatus(opt.value)}
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-micro transition-colors ${
                          selected
                            ? 'border-[var(--border-strong)] bg-[var(--bg-elevated)] font-medium text-[var(--ink-primary)] shadow-[var(--elev-xs)]'
                            : 'border-transparent bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                        }`}
                      >
                        <StageGlyph status={opt.value} />
                        <span>{opt.label}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>

            <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)]">
              <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-3.5 py-2 text-micro text-[var(--ink-muted)]">
                <span className="font-medium text-[var(--ink-secondary)]">
                  {t('req.promote.handoffSummary')}
                </span>
                {generating && (
                  <span className="inline-flex items-center gap-1">
                    <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
                    {t('req.handoff.generating')}
                  </span>
                )}
              </div>
              <textarea
                rows={7}
                value={handoffMarkdown}
                onChange={(e) => setHandoffMarkdown(e.target.value)}
                placeholder={t('req.handoff.placeholder')}
                className="w-full resize-none border-0 bg-transparent px-3.5 py-2.5 font-mono text-caption leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/65 focus:outline-none"
              />
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-8 items-center rounded-lg px-3 text-body-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={submitting || !title.trim()}
            className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-45"
          >
            {submitting ? (
              <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
            ) : (
              <ArrowRight strokeWidth={1.5} className="size-3.5" />
            )}
            <span>{t('req.promote.submit')}</span>
          </button>
        </div>
      </form>
    </MotionModal>
  )
}
