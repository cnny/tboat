import React, { useState } from 'react'
import {
  ArrowRight,
  Bell,
  Check,
  CornerUpLeft,
  GitBranch,
  Loader2,
  Send,
  ShieldAlert,
  X
} from 'lucide-react'
import type {
  RequirementWorkflowConfirmDecision,
  RequirementWorkflowConfirmRequest
} from '../../shared/types'
import { useI18n } from '../i18n'
import { MotionModal } from './Motion'
import { RichMarkdown } from './RichMarkdown'

export interface WorkflowBroadcastConfirmModalProps {
  request: RequirementWorkflowConfirmRequest | null
  onRespond: (requestId: string, decision: RequirementWorkflowConfirmDecision) => Promise<void>
}

export function WorkflowBroadcastConfirmModal({
  request,
  onRespond
}: WorkflowBroadcastConfirmModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [busyDecision, setBusyDecision] = useState<RequirementWorkflowConfirmDecision | null>(null)

  if (!request) return null

  const kindMeta =
    request.actionKind === 'rework'
      ? {
          label: t('req.dispatch.kindRework'),
          badgeClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
          icon: <CornerUpLeft strokeWidth={1.7} className="size-3.5 text-rose-500" />
        }
      : request.actionKind === 'contract_change'
        ? {
            label: t('req.dispatch.kindChange'),
            badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
            icon: <Bell strokeWidth={1.7} className="size-3.5 text-amber-500" />
          }
        : request.actionKind === 'task_dispatch'
          ? {
              label: t('req.dispatch.kindTask'),
              badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
              icon: <Send strokeWidth={1.7} className="size-3.5 text-amber-500" />
            }
          : {
              label: t('req.card.kindHandoff'),
              badgeClass: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
              icon: <ArrowRight strokeWidth={1.7} className="size-3.5 text-emerald-500" />
            }

  const handleChoose = async (decision: RequirementWorkflowConfirmDecision) => {
    if (busyDecision) return
    setBusyDecision(decision)
    try {
      await onRespond(request.requestId, decision)
    } finally {
      setBusyDecision(null)
    }
  }

  return (
    <MotionModal
      open={Boolean(request)}
      onClose={() => void handleChoose('deny')}
      variant="dialog"
    >
      <div
        data-testid="workflow-broadcast-confirm-modal"
        className="studio-popover flex max-h-[82vh] w-[540px] max-w-[94vw] flex-col overflow-hidden rounded-2xl"
      >
        {/* Header */}
        <div className="flex min-h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-2.5">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <ShieldAlert strokeWidth={1.6} className="size-3.5 shrink-0 text-amber-500" />
              <span className="text-micro font-medium text-[var(--ink-secondary)]">
                {t('req.workflowConfirm.subtitle')}
              </span>
              {request.requirementCode && (
                <span className="font-mono text-micro text-[var(--ink-muted)]">
                  · {request.requirementCode}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-micro font-medium ${kindMeta.badgeClass}`}
              >
                {kindMeta.icon}
                <span>{kindMeta.label}</span>
              </span>
              <h3 className="truncate text-title-sm font-semibold text-[var(--ink-primary)]">
                {request.summary || t('req.workflowConfirm.title')}
              </h3>
            </div>
          </div>
          <button
            type="button"
            disabled={Boolean(busyDecision)}
            onClick={() => void handleChoose('deny')}
            aria-label={t('common.close')}
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-45"
          >
            <X strokeWidth={1.5} className="size-4" />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
          <div className="flex flex-wrap items-center gap-1.5 text-micro text-[var(--ink-secondary)]">
            {request.stageName && (
              <span className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 font-medium text-[var(--ink-primary)]">
                {request.stageName}
              </span>
            )}
            {request.targetStageNames.length > 0 && (
              <>
                <ArrowRight strokeWidth={1.5} className="size-3 text-[var(--ink-muted)]" />
                {request.targetStageNames.map((name, idx) => (
                  <span
                    key={`${name}-${idx}`}
                    className="rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-medium text-[var(--accent-ink)]"
                  >
                    {name}
                  </span>
                ))}
              </>
            )}
            {request.gitRefsCount > 0 && (
              <span className="ml-auto inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2 py-0.5 font-mono text-micro text-[var(--ink-secondary)] tabular-nums">
                <GitBranch strokeWidth={1.5} className="size-3" />
                <span>{t('req.workflowConfirm.gitRefsCount', { count: request.gitRefsCount })}</span>
              </span>
            )}
          </div>

          {request.markdownPreview && (
            <div className="max-h-56 overflow-y-auto rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-card)] p-3.5 text-body-sm">
              <RichMarkdown content={request.markdownPreview} />
            </div>
          )}

          <p className="text-micro leading-relaxed text-[var(--ink-muted)]">
            {t('req.workflowConfirm.note')}
          </p>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3">
          <button
            type="button"
            disabled={Boolean(busyDecision)}
            onClick={() => void handleChoose('deny')}
            className="inline-flex h-8 items-center gap-1 rounded-lg px-3 text-body-sm text-rose-600 transition-colors hover:bg-rose-500/10 dark:text-rose-400 disabled:opacity-45"
          >
            {busyDecision === 'deny' && <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />}
            <span>{t('req.workflowConfirm.deny')}</span>
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={Boolean(busyDecision)}
              onClick={() => void handleChoose('allow_always')}
              className="studio-action h-8 px-3 text-body-sm"
            >
              {busyDecision === 'allow_always' && (
                <Loader2 strokeWidth={1.5} className="size-3 animate-spin" />
              )}
              <span>{t('req.workflowConfirm.allowAlways')}</span>
            </button>
            <button
              type="button"
              disabled={Boolean(busyDecision)}
              onClick={() => void handleChoose('allow_once')}
              className="studio-press studio-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-body-sm font-medium disabled:opacity-45"
            >
              {busyDecision === 'allow_once' ? (
                <Loader2 strokeWidth={1.5} className="size-3.5 animate-spin" />
              ) : (
                <Check strokeWidth={2} className="size-3.5" />
              )}
              <span>{t('req.workflowConfirm.allowOnce')}</span>
            </button>
          </div>
        </div>
      </div>
    </MotionModal>
  )
}
