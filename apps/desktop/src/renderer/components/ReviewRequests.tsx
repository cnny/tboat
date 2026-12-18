import React, { useState } from 'react'
import { isStageAssignedToUser, type Requirement, type StageHandoff } from '@tboat/protocol'
import { useI18n } from '../i18n'
import { RichMarkdown } from './RichMarkdown'

export function getReviewRequests(requirement: Requirement, userId: string | null): StageHandoff[] {
  if (!userId || requirement.canceledAt || requirement.archivedAt) return []
  return requirement.latestHandoffs.filter((h) =>
    h.dispatchStatus === 'awaiting_review' &&
    (h.confirmedByUserId === userId ||
      isStageAssignedToUser(requirement.stages.find((s) => s.id === h.fromStageId), userId))
  )
}

interface ReviewRequestsProps {
  requirement: Requirement
  userId: string | null
  onReview: (
    req: Requirement,
    handoffId: string,
    decision: 'accept' | 'return',
    note?: string
  ) => Promise<void>
}

export function ReviewRequests({ requirement, userId, onReview }: ReviewRequestsProps) {
  const { locale } = useI18n()
  const zh = locale === 'zh-CN' || locale === 'zh-TW'
  const [busy, setBusy] = useState(false)
  const [notes, setNotes] = useState<Record<string, string>>({})
  const requests = getReviewRequests(requirement, userId)
  if (!requests.length) return null

  const submit = async (id: string, decision: 'accept' | 'return') => {
    setBusy(true)
    try {
      await onReview(requirement, id, decision, notes[id]?.trim() || undefined)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="my-3 min-w-0 border-l-2 border-[var(--ink-primary)] bg-[var(--bg-subtle)] px-3 py-2 text-caption">
      <h4 className="font-semibold text-[var(--ink-primary)]">
        {zh ? '待我复验' : 'Ready for my review'} · {requests.length}
      </h4>
      {requests.map((request) => {
        const reply = requirement.latestHandoffs.find((h) => h.id === request.reviewHandoffId)
        const note = notes[request.id] ?? ''
        return (
          <details key={request.id} className="py-1.5">
            <summary className="cursor-pointer break-words text-[var(--ink-secondary)]">
              {request.toStageName} · {request.markdownContent.slice(0, 70)}
            </summary>
            <div className="mt-2 max-h-64 overflow-y-auto break-words text-[var(--ink-primary)]">
              <RichMarkdown content={request.markdownContent} />
              {reply && (
                <>
                  <div className="mt-2 border-t border-[var(--border-hairline)] py-2 font-medium">
                    {zh ? '修复交付' : 'Submitted fix'} · {reply.confirmedByDisplayName} · v{reply.version}
                  </div>
                  <RichMarkdown content={reply.markdownContent} />
                  {reply.gitRefs.map((ref, i) => (
                    <div key={i} className="font-mono text-micro">{ref.branch} {ref.commitSha}</div>
                  ))}
                </>
              )}
            </div>
            <textarea
              className="my-2 w-full rounded-lg border border-[var(--border-control)] bg-[var(--bg-card)] p-2 text-[var(--ink-primary)]"
              rows={2}
              maxLength={4000}
              value={note}
              placeholder={zh ? '复验意见，退回时必填' : 'Review note, required when returning'}
              onChange={(e) => setNotes({ ...notes, [request.id]: e.target.value })}
            />
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy || !reply} onClick={() => void submit(request.id, 'accept')}
                className="studio-action studio-primary font-medium">
                {zh ? '复验通过' : 'Accept fix'}
              </button>
              <button type="button" disabled={busy || !note.trim()} onClick={() => void submit(request.id, 'return')}
                className="studio-action">
                {zh ? '退回修改' : 'Return for changes'}
              </button>
            </div>
          </details>
        )
      })}
    </section>
  )
}
