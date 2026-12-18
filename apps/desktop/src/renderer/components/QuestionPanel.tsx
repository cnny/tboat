import React, { useState } from 'react'
import { ArrowRight, ArrowUp, Check, ChevronLeft, ChevronRight, Pencil } from 'lucide-react'
import type { LocalMessageBlock, RespondAskQuestionInput } from '../../shared/types'
import { useI18n } from '../i18n'

export type AskQuestionBlock = Extract<LocalMessageBlock, { type: 'ask_question' }>

export function isPendingQuestion(block: LocalMessageBlock): block is AskQuestionBlock {
  return block.type === 'ask_question' && block.status === 'pending'
}

export function QuestionPanel({ questions, onRespond }: {
  questions: AskQuestionBlock[]
  onRespond: (questionId: string, input: RespondAskQuestionInput) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const [selectedId, setSelectedId] = useState<string>()
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const index = Math.max(0, questions.findIndex(q => q.questionId === selectedId))
  const current = questions[index]!
  const { questionId, question, title, options, allowFreeText } = current
  const prompt = question || title || t('chat.question.defaultTitle')
  const draft = drafts[questionId] ?? ''
  const previous = questions.at(index - 1)!
  const next = questions[(index + 1) % questions.length]!

  const submit = async (input: RespondAskQuestionInput) => {
    if (submitting) return
    setSubmitting(true)
    try {
      await onRespond(questionId, input)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section key={questionId} aria-label={prompt}
      className="mx-2 max-h-[38vh] overflow-y-auto overscroll-contain border-b border-[var(--border-hairline)] py-2">
      <div className="flex items-start gap-2 ps-3 pe-1 py-1">
        <h3 aria-live="polite" title={title !== prompt ? title : undefined}
          className="min-w-0 flex-1 py-0.5 text-body font-semibold whitespace-pre-wrap text-[var(--ink-primary)] [overflow-wrap:anywhere]">
          {prompt}
        </h3>
        <div className="flex shrink-0 items-center text-caption tabular-nums text-[var(--ink-muted)]">
          {questions.length > 1 && (
            <>
              <button type="button" className="studio-action studio-action-icon" disabled={submitting}
                title={previous.question || previous.title} onClick={() => setSelectedId(previous.questionId)}>
                <ChevronLeft className="size-3.5 rtl:rotate-180" />
              </button>
              <span>{index + 1} / {questions.length}</span>
              <button type="button" className="studio-action studio-action-icon" disabled={submitting}
                title={next.question || next.title} onClick={() => setSelectedId(next.questionId)}>
                <ChevronRight className="size-3.5 rtl:rotate-180" />
              </button>
            </>
          )}
          <button type="button" className="studio-action" disabled={submitting}
            onClick={() => void submit({ cancelled: true })}>
            {t('chat.question.skip')}
          </button>
        </div>
      </div>
      {options.map((option, i) => (
        <button key={option.optionId} type="button" disabled={submitting}
          onClick={() => void submit({ optionId: option.optionId })}
          className="group/option flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-start text-body-sm leading-5 text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)] disabled:opacity-50">
          <span className="w-4 shrink-0 text-center text-caption leading-5 tabular-nums text-[var(--ink-muted)]">{i + 1}</span>
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5 [overflow-wrap:anywhere]">
            <span className="font-medium">{option.label}</span>
            {option.description && <span className="text-caption leading-5 text-[var(--ink-secondary)]">{option.description}</span>}
          </span>
          <ArrowRight className="mt-0.5 size-4 shrink-0 opacity-0 transition-opacity group-hover/option:opacity-100 group-focus-visible/option:opacity-100 rtl:rotate-180" />
        </button>
      ))}
      {allowFreeText && (
        <div className="flex items-center gap-2.5 rounded-lg ps-3 pe-2 text-body-sm text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] focus-within:bg-[var(--bg-hover)]">
          <Pencil strokeWidth={1.5} className="size-4 shrink-0 p-px" />
          <input value={draft} disabled={submitting} placeholder={t('chat.question.placeholder')}
            aria-label={t('chat.question.placeholder')}
            onChange={e => setDrafts({ ...drafts, [questionId]: e.target.value })}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && draft.trim()) {
                e.preventDefault()
                void submit({ freeText: draft.trim() })
              }
            }}
            className="h-9 min-w-0 flex-1 bg-transparent text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]" />
          {draft.trim() && (
            <button type="button" disabled={submitting} title={t('chat.question.reply')}
              onClick={() => void submit({ freeText: draft.trim() })}
              className="flex size-6 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-fg)] disabled:opacity-50">
              <ArrowUp className="size-3.5" />
            </button>
          )}
        </div>
      )}
    </section>
  )
}

export function QuestionSummary({ block }: { block: AskQuestionBlock }): React.JSX.Element | null {
  const { t } = useI18n()
  if (block.status === 'pending') return null
  const answered = block.status === 'answered'
  return (
    <div className="flex items-start gap-1.5 py-0.5 text-caption leading-5 text-[var(--ink-secondary)]">
      {answered && <Check className="mt-0.5 size-3.5 shrink-0" />}
      <span className="[overflow-wrap:anywhere]">
        {block.question || block.title}
        <span className="ms-2 font-medium text-[var(--ink-primary)]">
          {answered ? block.answerText || t('chat.question.answered') : t('chat.question.cancelled')}
        </span>
      </span>
    </div>
  )
}
