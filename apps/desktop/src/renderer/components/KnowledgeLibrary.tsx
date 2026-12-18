import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, BookOpen, Brain, ChevronRight, Library, MessageSquarePlus, RefreshCw, Sparkles } from 'lucide-react'
import type { KnowledgeCatalog, KnowledgeChange } from '@tboat/protocol'
import { useI18n } from '../i18n'
import { enterpriseApi, formatDateTime, formatRelativeTime } from '../lib/utils'
import type { SkillsSubTab } from './SkillsView'

export interface KnowledgeSearch {
  query: string
  domain: string
  departmentId: string
}

export type KnowledgeLocation =
  | { page: 'memories' | 'skills'; detailId?: string; search?: KnowledgeSearch }
  | { page: 'personal-memories' }
  | { page: 'personal-skills'; tab?: SkillsSubTab }
  | { page: 'updates' }

type Navigate = (location: KnowledgeLocation) => void

export function AddToDraft({ kind, onAdd, disabledReason }: {
  kind: 'memory' | 'skill'
  onAdd?: () => void
  disabledReason?: string
}) {
  const { t } = useI18n()
  const hint = onAdd ? t('knowledge.library.addToDraft') : disabledReason ?? t('knowledge.library.needChat')
  return (
    <button type="button" className="studio-action studio-action-sm shrink-0 bg-[var(--accent-soft)] text-[var(--accent-ink)]"
      onClick={onAdd} disabled={!onAdd} title={hint} aria-description={hint}>
      <MessageSquarePlus className="size-3.5" strokeWidth={1.6} />
      {t(kind === 'memory' ? 'knowledge.library.addMemory' : 'knowledge.library.addSkill')}
    </button>
  )
}

export function KnowledgeNavigation({ page, navigate, search, onBack, isEnterpriseSpace = true }: {
  page: KnowledgeLocation['page']
  navigate: Navigate
  search?: KnowledgeSearch
  onBack: () => void
  isEnterpriseSpace?: boolean
}) {
  const { t } = useI18n()
  const personal = page === 'personal-memories' || page === 'personal-skills'
  const items = (isEnterpriseSpace
    ? [
        { page: 'memories', name: t('knowledge.library.memories') },
        { page: 'skills', name: t('knowledge.library.skills') },
        { page: 'personal-memories', name: t('knowledge.library.personal') },
        { page: 'updates', name: t('knowledge.library.updates') }
      ]
    : [
        { page: 'personal-memories', name: t('knowledge.library.personal') }
      ]) as ReadonlyArray<{ page: KnowledgeLocation['page']; name: string }>
  return (
    <div className="titlebar-no-drag flex min-w-0 items-center gap-3">
      <button type="button" onClick={onBack} className="studio-action studio-action-icon shrink-0"
        title={t('knowledge.library.backToChat')} aria-label={t('knowledge.library.backToChat')}>
        <ArrowLeft className="size-4 rtl:rotate-180" />
      </button>
      <h1 className="flex shrink-0 items-center gap-2 text-body font-semibold text-[var(--ink-primary)]">
        <Library strokeWidth={1.7} className="size-4 text-[var(--accent-ink)]" />
        {t('sidebar.nav.knowledge')}
      </h1>
      <nav className="flex min-w-0 items-center gap-0.5 overflow-x-auto" aria-label={t('sidebar.nav.knowledge')}>
        {items.map(item => {
          const selected = item.page === 'personal-memories' ? personal : page === item.page
          return (
            <button type="button" key={item.page} className="studio-action shrink-0"
              aria-pressed={selected} onClick={() => {
                if (selected) return
                if (item.page === 'memories' || item.page === 'skills') navigate({ page: item.page, search })
                else navigate({ page: item.page })
              }}>
              {item.name}
            </button>
          )
        })}
      </nav>
      {personal && (
        <div className="flex shrink-0 gap-0.5 border-s border-[var(--border-hairline)] ps-2" role="group"
          aria-label={t('knowledge.library.personal')}>
          <button type="button" className="studio-action studio-action-sm" aria-pressed={page === 'personal-memories'}
            onClick={() => navigate({ page: 'personal-memories' })}>{t('knowledge.library.memory')}</button>
          <button type="button" className="studio-action studio-action-sm" aria-pressed={page === 'personal-skills'}
            onClick={() => navigate({ page: 'personal-skills' })}>{t('knowledge.library.skill')}</button>
        </div>
      )}
    </div>
  )
}

export function KnowledgeUpdates({ teamId, isMac, navigation, navigate, catalog }: {
  teamId: string
  isMac: boolean
  navigation: React.ReactNode
  navigate: Navigate
  catalog?: KnowledgeCatalog | null
}) {
  const { t } = useI18n()
  const request = useRef(0)
  const [items, setItems] = useState<KnowledgeChange[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [filter, setFilter] = useState<'all' | KnowledgeChange['kind']>('all')
  const load = useCallback(async () => {
    const id = ++request.current
    setStatus('loading')
    try {
      const result = await enterpriseApi<{ entries: KnowledgeChange[] }>(
        'GET', '/api/v1/knowledge/updates?teamId=' + encodeURIComponent(teamId))
      if (id !== request.current) return
      setItems(result.entries)
      setStatus('ready')
    } catch {
      if (id !== request.current) return
      setItems([])
      setStatus('error')
    }
  }, [teamId])
  useEffect(() => {
    void load()
    return window.tboat.enterprise.onNotificationEvent(event => {
      if (event.kind === 'knowledge_changed' && event.teamId === teamId) void load()
    })
  }, [load, teamId])
  const shown = items.filter(item => filter === 'all' || item.kind === filter)
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-rail)]">
      <header className={`tboat-hull-header titlebar-drag flex h-[var(--chrome-header-h)] shrink-0 items-center justify-between gap-3 pr-4 ${isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-4'}`}>
        {navigation}
        <button type="button" className="titlebar-no-drag studio-action studio-action-icon" onClick={() => void load()}
          disabled={status === 'loading'} title={t('skills.header.refresh')} aria-label={t('skills.header.refresh')}>
          <RefreshCw className={`size-3.5 ${status === 'loading' ? 'animate-spin' : ''}`} />
        </button>
      </header>
      <div className="tboat-sheet min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[1088px] px-6 pt-5">
          <div className="collection-tabs flex items-center gap-2 border-b border-[var(--border-hairline)]">
            {(['all', 'memory', 'skill'] as const).map(key => (
              <button key={key} type="button" aria-pressed={key === filter} onClick={() => setFilter(key)}
                className="px-2 py-2 text-body-sm text-[var(--ink-secondary)] aria-pressed:text-[var(--accent-ink)]">
                {key === 'all' ? t('composer.mention.tab.all') : t(`knowledge.library.${key}`)}
              </button>
            ))}
          </div>
          {status !== 'ready' || !shown.length ? (
            <div className="flex flex-col items-center gap-3 py-16 text-body-sm text-[var(--ink-muted)]">
              <BookOpen className="size-6" strokeWidth={1.4} />
              {status === 'loading' ? t('memories.loading') : status === 'error'
                ? t('knowledge.library.loadError') : t('knowledge.library.empty')}
              {status === 'error' && <button type="button" className="studio-action" onClick={() => void load()}>{t('skills.header.refresh')}</button>}
            </div>
          ) : (
            <ul className="divide-y divide-[var(--border-hairline)]">
              {shown.map(item => {
                const memory = item.kind === 'memory'
                const Icon = memory ? Brain : Sparkles
                const blocked = item.state === 'unavailable'
                const scope = item.scope === 'team' ? t('knowledge.team') : item.departmentId
                  ? catalog?.departments.find(d => d.id === item.departmentId)?.name ?? t('memories.scope.department')
                  : t(`memories.scope.${item.scope}`)
                return (
                  <li key={item.kind + item.id}>
                    <button type="button" disabled={blocked}
                      onClick={() => navigate({ page: memory ? 'memories' : 'skills', detailId: item.id })}
                      className="flex w-full items-center gap-3 rounded-lg px-2 py-4 text-start enabled:hover:bg-[var(--bg-hover)]">
                      <Icon className="size-4 shrink-0 text-[var(--accent-ink)]" strokeWidth={1.6} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body font-medium text-[var(--ink-primary)]">{item.title}</span>
                        <span className="text-caption text-[var(--ink-muted)]">{t(`knowledge.library.${item.kind}`)} · {scope} · v{item.version}</span>
                      </span>
                      <span className={`text-caption ${blocked || item.state === 'conflicted' ? 'text-amber-600 dark:text-amber-400' : 'text-[var(--ink-secondary)]'}`}>
                        {t(`knowledge.library.${item.state}`)}
                      </span>
                      <time className="w-24 text-end text-caption text-[var(--ink-muted)]" dateTime={item.updatedAt}
                        title={formatDateTime(item.updatedAt)}>{formatRelativeTime(item.updatedAt)}</time>
                      <ChevronRight className={`size-4 text-[var(--ink-muted)] ${blocked ? 'invisible' : ''}`} />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  )
}
