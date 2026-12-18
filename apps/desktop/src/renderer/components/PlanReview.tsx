import React, { useState } from 'react'
import { ArrowDown, ArrowUp, Check, Loader2, Plus, Trash2, X } from 'lucide-react'
import type { PlanStep } from '../../shared/types'
import { useI18n } from '../i18n'
import { MotionModal } from './Motion'

export interface PlanReviewProps {
  steps: PlanStep[]
  proposal?: string
  planning: boolean
  busy: boolean
  onClose: () => void
  onDraft: (text: string) => void
  onExecute?: (text: string) => Promise<boolean>
}

type Entry = { id: string; text: string; note: string; done: boolean }

export function PlanReview({ steps, proposal, planning, busy, onClose, onDraft, onExecute }: PlanReviewProps) {
  const { locale, t } = useI18n()
  const zh = locale.startsWith('zh')
  const [entries, setEntries] = useState<Entry[]>(() => steps.length
    ? steps.map(step => ({ id: step.id, text: step.content, note: '', done: step.status === 'completed' }))
    : [{ id: 'proposal', text: proposal ?? '', note: '', done: false }])
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const valid = entries.length > 0 && entries.every(item => item.text.trim().length)
  const disabled = busy || submitting || !valid
  const field = 'w-full resize-y rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-2 text-caption leading-5 text-[var(--ink-primary)] outline-none focus:border-[var(--accent)]'
  const action = 'rounded p-1 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30'

  function move(idx: number, offset: number) {
    const next = entries.slice()
    next.splice(idx + offset, 0, next.splice(idx, 1)[0]!)
    setEntries(next)
  }

  function update(idx: number, patch: Partial<Entry>) {
    setEntries(entries.map((item, i) => idx === i ? { ...item, ...patch } : item))
  }

  function instructions(approved: boolean) {
    const intro = approved
      ? (zh ? '已批准以下调整后的计划，请按顺序执行未完成步骤，并逐项验证。遵循原有权限和范围。'
        : 'I approve the revised plan below. Execute the unfinished steps in order and verify each within the existing scope and permissions.')
      : (zh ? '请按以下步骤和批注更新计划，先返回修订稿供我确认，暂不执行。'
        : 'Revise the plan using the steps and comments below. Return it for review before executing.')
    return [intro, ...entries.map((entry, idx) =>
      (idx + 1) + '. ' + (entry.done ? (zh ? '[已完成] ' : '[Done] ') : '') + entry.text.trim() +
      (entry.note.trim() ? '\n   ' + (zh ? '批注：' : 'Comment — ') + entry.note.trim() : ''))].join('\n\n')
  }

  async function execute() {
    if (!onExecute) {
      onDraft(instructions(true))
      onClose()
      return
    }
    setSubmitting(true)
    setError('')
    try {
      if (await onExecute(instructions(true))) onClose()
      else setError(t('app.toast.sendFailed'))
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.toast.sendFailed'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <MotionModal open onClose={submitting ? undefined : onClose}
      panelClassName="studio-popover flex w-[min(660px,94vw)] max-h-[84vh] flex-col overflow-hidden rounded-2xl">
      <header className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-5 py-3">
        <h2 className="font-medium text-[var(--ink-primary)]">{zh ? '评审计划' : 'Review plan'}</h2>
        <button className={action} type="button" disabled={submitting} onClick={onClose} aria-label={t('common.cancel')}><X className="size-4" /></button>
      </header>
      <div className="min-h-0 space-y-3 overflow-y-auto px-5 py-4">
        {entries.map((entry, i) => (
          <section key={entry.id} className="space-y-1">
            <div className="flex items-center gap-1 text-caption text-[var(--ink-secondary)]">
              <span className="flex-1 font-medium">{zh ? '步骤 ' : 'Step '}{i + 1}</span>
              <label className="mr-1 inline-flex items-center gap-1.5 text-micro text-[var(--ink-secondary)]">
                <input type="checkbox" className="accent-[var(--accent)]" checked={entry.done} onChange={e => update(i, {done:e.target.checked})} />
                {zh ? '已完成' : 'Done'}
              </label>
              <button className={action} type="button" title={zh ? '上移' : 'Move up'} disabled={!i} onClick={() => move(i, -1)}><ArrowUp className="size-3.5" /></button>
              <button className={action} type="button" title={zh ? '下移' : 'Move down'} disabled={i === entries.length - 1} onClick={() => move(i, 1)}><ArrowDown className="size-3.5" /></button>
              <button className={action} type="button" title={zh ? '删除步骤' : 'Remove step'} disabled={entries.length === 1}
                onClick={() => setEntries(entries.filter((_, n) => n !== i))}><Trash2 className="size-3.5" /></button>
            </div>
            <textarea className={field} rows={Math.min(10, Math.max(2, entry.text.split('\n').length))}
              aria-label={(zh ? '步骤 ' : 'Step ') + (i + 1)} value={entry.text} onChange={e => update(i, { text: e.target.value })} />
            <textarea className={field} rows={entry.note ? 2 : 1} placeholder={zh ? '为这一步添加批注' : 'Comment on this step'}
              value={entry.note} onChange={e => update(i, { note: e.target.value })} />
          </section>
        ))}
        <button type="button" className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-caption text-[var(--accent-ink)] hover:bg-[var(--accent-soft)]"
          onClick={() => setEntries([...entries, { id: crypto.randomUUID(), text: '', note: '', done: false }])}>
          <Plus className="size-3.5" />{zh ? '添加步骤' : 'Add step'}
        </button>
      </div>
      <footer className="shrink-0 space-y-2 border-t border-[var(--border-hairline)] px-5 py-3">
        {error && <p className="text-caption text-rose-600">{error}</p>}
        {!onExecute && <p className="text-caption text-[var(--ink-muted)]">
          {zh ? '评审意见会放入「需求沟通」的草稿，检查后再手动发送。' : 'Review the group chat draft before sending it manually.'}
        </p>}
        {(planning || busy) && <p className="text-caption text-[var(--ink-muted)]">{busy
          ? (zh ? '等当前任务结束后再批准执行。' : 'Wait for the current task to finish before executing.')
          : (zh ? '批准后将退出只读规划模式，切换到询问权限模式。' : 'Approving switches from read-only planning to Ask mode.')}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="rounded-lg px-3 py-2 text-caption text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
            disabled={!valid || submitting} onClick={() => { onDraft(instructions(false)); onClose() }}>
            {zh ? '将修订意见放入输入框' : 'Draft revision request'}
          </button>
          <button type="button" disabled={disabled || entries.every(entry => entry.done)} onClick={() => void execute()}
            className="flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-2 text-caption font-medium text-[var(--accent-fg)] disabled:opacity-40">
            {submitting ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
            {onExecute ? (zh ? '批准并执行' : 'Approve and run') : (zh ? '拟定批准意见' : 'Draft approval')}
          </button>
        </div>
      </footer>
    </MotionModal>
  )
}
