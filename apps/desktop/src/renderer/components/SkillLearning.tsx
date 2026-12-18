import React, { useEffect, useState } from 'react'
import { AlertTriangle, Sparkles } from 'lucide-react'
import type { TboatMemoryItem } from '../../shared/types'
import { useI18n } from '../i18n'
import { enterpriseApi, formatDateTime, type ServerSkill, type ServerSkillDraft } from '../lib/utils'

type Learning = NonNullable<ServerSkill['learning']>

export function SkillTopics({ learning, compact = false, onQuery, onDomain }: {
  learning: Learning
  compact?: boolean
  onQuery?: (label: string) => void
  onDomain?: (domain: string) => void
}) {
  if (!learning.domains.length && !learning.actions?.length && !learning.tags.length) return null
  if (onQuery && onDomain) return (
    <span className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-caption text-[var(--ink-muted)] [overflow-wrap:anywhere]">
      {learning.domains.map(domain => <button key={domain} type="button" onClick={() => onDomain(domain)}
        className="text-[var(--accent-ink)] hover:underline">{domain}</button>)}
      {learning.actions?.map(action => <button key={action} type="button" onClick={() => onQuery(action)}
        className="hover:underline">{action}</button>)}
      {learning.tags.map(tag => <button key={tag} type="button" onClick={() => onQuery(tag)}
        className="hover:underline">#{tag}</button>)}
    </span>
  )
  return (
    <span className={`block text-caption text-[var(--ink-muted)] [overflow-wrap:anywhere] ${compact ? 'truncate' : ''}`}>
      <span className="font-medium text-[var(--accent-ink)]">{[...learning.domains, ...(learning.actions ?? [])].join(' · ')}</span>
      {learning.tags.map(tag => <span className="ms-2" key={tag}>#{tag}</span>)}
    </span>
  )
}

export function SkillReviewFlag() {
  const { t } = useI18n()
  return (
    <span className="inline-flex items-center gap-1 text-caption text-amber-700 dark:text-amber-400">
      <AlertTriangle className="size-3.5" strokeWidth={1.5} />
      {t('skills.learning.review')}
    </span>
  )
}

export function SkillUsage({ skill }: { skill: ServerSkill }) {
  const { t } = useI18n()
  const stats = skill.insights
  return (
    <span className="tabular-nums text-[var(--ink-muted)]">
      {t('skills.library.useCount', { count: skill.useCount })}
      {stats && <> · {t('skills.learning.applied', { version: stats.version, count: stats.uses })}</>}
    </span>
  )
}

// Resolve the latest accessible title only when the reviewer opens the references.
// Memory contents and evidence are never embedded in the Skill or its revision log.
function LinkedMemory({ memoryId, teamId, changed }: {
  memoryId: string
  teamId: string
  changed: boolean
}) {
  const { t } = useI18n()
  const [source, setSource] = useState<Pick<TboatMemoryItem, 'title' | 'version'> | null>()
  useEffect(() => {
    let active = true
    void enterpriseApi<{ memory: TboatMemoryItem }>('GET', `/api/v1/memories/${encodeURIComponent(memoryId)}`)
      .then(({ memory }) => {
        if (!active) return
        setSource(memory.teamId === teamId && memory.id === memoryId
          ? { title: memory.title, version: memory.version } : null)
      })
      .catch(() => { if (active) setSource(null) })
    return () => { active = false }
  }, [memoryId, teamId])

  return (
    <li className="flex flex-wrap items-center gap-1.5 [overflow-wrap:anywhere]">
      {source === undefined ? t('memories.loading') : source ? (
        <>
          <span>{source.title}</span>
          <span className="text-[var(--ink-muted)]">v{source.version}</span>
        </>
      ) : t('skills.learning.unavailable')}
      {changed && <span className="text-amber-700 dark:text-amber-400">{t('skills.learning.review')}</span>}
    </li>
  )
}

function SkillReferences({ learning, skill }: { learning: Learning; skill: ServerSkill }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  if (!learning.memoryIds.length) return null
  return (
    <details onToggle={event => setOpen(event.currentTarget.open)} className="text-caption text-[var(--ink-secondary)]">
      <summary className="cursor-pointer hover:text-[var(--accent-ink)]">
        {t('skills.learning.references', { count: learning.memoryIds.length })}
      </summary>
      {open && (
        <ul className="ms-1 mt-2 space-y-1 border-s border-[var(--border-strong)] ps-3">
          {learning.memoryIds.map(id => (
            <LinkedMemory
              key={id}
              memoryId={id}
              teamId={skill.teamId}
              changed={skill.insights?.changedMemoryIds.includes(id) ?? false}
            />
          ))}
        </ul>
      )}
    </details>
  )
}

export function DraftContext({ draft, skills }: { draft: ServerSkillDraft; skills: ServerSkill[] }) {
  const { t } = useI18n()
  const { learning, changeSummary } = draft
  const target = skills.find(skill => skill.id === draft.skillId)
  const merged = skills.filter(skill => draft.mergedSkillIds.includes(skill.id) && skill.scope === draft.skillScope)
  return (
    <div className="mt-2 space-y-1.5 text-body-sm text-[var(--ink-secondary)] [overflow-wrap:anywhere]">
      {learning && (
        <>
          <p>
            <span className="me-2 inline-flex items-center gap-1 text-caption font-medium text-[var(--accent-ink)]">
              <Sparkles className="size-3.5" strokeWidth={1.5} />{t('skills.learning.proposal')}
            </span>
            {learning.reason}
          </p>
          <SkillTopics learning={learning} />
          {target && <SkillReferences learning={learning} skill={{ ...target, insights: draft.insights }} />}
        </>
      )}
      {changeSummary && changeSummary !== learning?.reason && <p>{changeSummary}</p>}
      {merged.length > 0 && (
        <p className="text-caption text-amber-700 dark:text-amber-400">
          {t('skills.learning.merge', { names: merged.map(skill => skill.name).join(' · ') })}
        </p>
      )}
    </div>
  )
}

export function SkillResults({ skill }: { skill: ServerSkill }) {
  const { t } = useI18n()
  const stats = skill.insights
  const learning = skill.learning
  if (!learning && !stats) return null
  return (
    <section className="space-y-2 text-caption text-[var(--ink-secondary)]">
      {learning && <SkillTopics learning={learning} />}
      {stats && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SkillUsage skill={skill} />
            {stats.needsReview && <SkillReviewFlag />}
          </div>
          <SkillOutcomes stats={stats} />
          {stats.changedMemoryIds.length > 0 && (
            <p className="text-amber-700 dark:text-amber-400">
              {t('skills.learning.changed', { count: stats.changedMemoryIds.length })}
            </p>
          )}
        </>
      )}
      {learning && <SkillReferences learning={learning} skill={skill} />}
    </section>
  )
}

export function SkillOutcomes({ stats }: { stats: NonNullable<ServerSkill['insights']> }) {
  const { t } = useI18n()
  if (!stats.uses) return null
  return (
    <p className="mt-1 text-caption tabular-nums text-[var(--ink-secondary)]">
      {t('skills.learning.outcomes', {
        successful: stats.successful, failures: stats.failures,
        corrections: stats.corrections, unverified: stats.unverified
      })}
      {stats.lastAppliedAt && <span className="ms-2 text-[var(--ink-muted)]">{formatDateTime(stats.lastAppliedAt)}</span>}
    </p>
  )
}
