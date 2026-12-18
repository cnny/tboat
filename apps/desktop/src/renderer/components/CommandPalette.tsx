import { agentName } from '@tboat/protocol'
import { agentEnabled, configuredAgents } from '../../shared/agents'
import type { EnabledAgents } from '../../shared/types'
import { EngineIcon, EnterpriseHubIcon, SkillsSparkIcon } from './BrandMark'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Bell,
  Brain,
  Download,
  FolderPlus,
  Gauge,
  Globe,
  Kanban,
  Languages,
  Library,
  MessageSquare,
  Minimize2,
  Moon,
  Palette,
  PanelRight,
  PlugZap,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  Terminal as TerminalIcon,
  X
} from 'lucide-react'
import type {
  AgentKind,
  AgentModelCatalog,
  LanguagePreference,
  LocalSessionSummary,
  SessionSearchHit,
  PermissionMode,
  Project
} from '../../shared/types'
import { SUPPORTED_LOCALES, useI18n } from '../i18n'
import {
  PERMISSION_MODE_META,
  PERMISSION_MODE_ORDER,
  type WorkbenchDestination,
  type ThemeMode
} from '../lib/utils'
import { renderProjectIcon } from './ProjectModal'
import { MotionModal } from './Motion'
import type { SettingsTabId } from './SettingsModal'

function useSessionSearch(open: boolean, query: string, id?: string) {
  const [hits, setHits] = useState<SessionSearchHit[]>([])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let valid = true
    setHits([])
    setError('')
    setPending(false)
    if (!open || !query.trim() || !window.tboat?.agent?.searchHistory) return
    setPending(true)
    const timer = setTimeout(() => {
      void window.tboat.agent.searchHistory(query, id).then(results => {
        if (valid) setHits(results)
      }).catch((err: Error) => {
        if (valid) setError(err.message)
      }).finally(() => {
        if (valid) setPending(false)
      })
    }, 140)
    return () => { valid = false; clearTimeout(timer) }
  }, [open, query, id])
  return { hits, pending, error }
}

const groups = ['waiting', 'working', 'attention', 'done'] as const
function groupFor(s: LocalSessionSummary) {
  if (s.status === 'waiting_approval') return 'waiting'
  if (s.status === 'running') return s.backgroundTaskCount ? 'idle' : 'working'
  if (s.interrupted || s.status === 'error' || (s.goal && s.goal.status !== 'complete')) return 'attention'
  return s.messageCount && s.lastTurnDurationMs != null ? 'done' : 'idle'
}

type SearchScope = 'all' | 'current' | 'sessions' | typeof groups[number]

interface CommandItem {
  sessionId?: string
  id: string
  groupId: 'quick' | 'language' | 'permission' | 'model' | 'project' | 'session' | 'enterprise'
  group: string
  title: string
  subtitle?: string
  shortcut?: string
  icon: React.ReactNode
  keywords: string
  run: () => void
}

interface CommandPaletteProps {
  open: boolean
  onClose: () => void
  theme: ThemeMode
  projects: Project[]
  sessions: LocalSessionSummary[]
  isEnterpriseSpace: boolean
  currentSessionId: string | null
  searchCurrent: boolean
  modelCatalog: Partial<Record<AgentKind, AgentModelCatalog>>
  enabledAgents?: EnabledAgents
  onNewChat: () => void
  onNewProject: () => void
  onCreateSessionInProject: (project: Project) => void
  onSelectSession: (id: string) => void
  onOpenMessage: (id: string, messageId: string) => void
  onSelectView: (view: WorkbenchDestination) => void
  onOpenSettings: (tab?: SettingsTabId) => void
  onOpenEnterpriseModal: () => void
  onToggleTheme: () => void
  onChangeLanguage?: (language: LanguagePreference) => void
  onToggleInspector: () => void
  onToggleBrowser?: () => void
  onNewBrowserTab?: () => void
  onRefreshQuota?: () => void
  onCompactCurrent: () => void
  onExportCurrent: () => void
  onSwitchModel: (agentType: AgentKind, modelId: string) => void
  onSwitchPermissionMode: (mode: PermissionMode) => void
}

export function CommandPalette({
  open,
  onClose,
  theme,
  projects,
  sessions,
  isEnterpriseSpace,
  currentSessionId,
  searchCurrent,
  modelCatalog,
  enabledAgents,
  onNewChat,
  onNewProject,
  onCreateSessionInProject,
  onSelectSession,
  onOpenMessage,
  onSelectView,
  onOpenSettings,
  onOpenEnterpriseModal,
  onToggleTheme,
  onChangeLanguage,
  onToggleInspector,
  onToggleBrowser,
  onNewBrowserTab,
  onRefreshQuota,
  onCompactCurrent,
  onExportCurrent,
  onSwitchModel,
  onSwitchPermissionMode
}: CommandPaletteProps): React.JSX.Element | null {
  const { locale, setLocale, t } = useI18n()
  const zh = locale.startsWith('zh')
  const hasActiveSession = Boolean(currentSessionId)
  const [scope, setScope] = useState<SearchScope>('all')
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (open) {
      setQuery('')
      setScope(searchCurrent && currentSessionId ? 'current' : 'all')
      setSelectedIndex(0)
      window.setTimeout(() => inputRef.current?.focus(), 20)
    }
  }, [open, searchCurrent, currentSessionId])

  const allItems = useMemo<CommandItem[]>(() => {
    const quickGroup = t('palette.group.quickActions')
    const permGroup = t('palette.group.permissions')
    const modelGroup = t('palette.group.models')
    const projectGroup = t('palette.group.projects')
    const sessionGroup = t('palette.group.sessions')
    const enterpriseGroup = t('palette.group.enterprise')

    const items: CommandItem[] = [
      {
        id: 'act-new-chat',
        groupId: 'quick',
        group: quickGroup,
        title: t('palette.action.newChat.title'),
        subtitle: t('palette.action.newChat.subtitle'),
        shortcut: '⌘N',
        icon: <Plus strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: t('palette.action.newChat.keywords'),
        run: onNewChat
      },
      {
        id: 'act-new-project',
        groupId: 'quick',
        group: quickGroup,
        title: t('palette.action.newProject.title'),
        subtitle: t('palette.action.newProject.subtitle'),
        icon: <FolderPlus strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: t('palette.action.newProject.keywords'),
        run: onNewProject
      },
      ...(hasActiveSession
        ? [
            {
              id: 'act-compact',
              groupId: 'quick' as const,
              group: quickGroup,
              title: t('palette.action.compact.title'),
              subtitle: t('palette.action.compact.subtitle'),
              icon: <Minimize2 strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
              keywords: t('palette.action.compact.keywords'),
              run: onCompactCurrent
            },
            {
              id: 'act-export',
              groupId: 'quick' as const,
              group: quickGroup,
              title: t('palette.action.export.title'),
              subtitle: t('palette.action.export.subtitle'),
              icon: <Download strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
              keywords: t('palette.action.export.keywords'),
              run: onExportCurrent
            }
          ]
        : []),
      {
        id: 'act-inspector',
        groupId: 'quick',
        group: quickGroup,
        title: t('palette.action.inspector.title'),
        subtitle: t('palette.action.inspector.subtitle'),
        shortcut: '⌘J',
        icon: <PanelRight strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: t('palette.action.inspector.keywords'),
        run: onToggleInspector
      },
      ...(onToggleBrowser
        ? [
            {
              id: 'act-browser',
              groupId: 'quick' as const,
              group: quickGroup,
              title: t('palette.action.browser.title'),
              subtitle: t('palette.action.browser.subtitle'),
              shortcut: '⌘⇧B',
              icon: <Globe strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
              keywords: t('palette.action.browser.keywords'),
              run: onToggleBrowser
            }
          ]
        : []),
      ...(onNewBrowserTab
        ? [
            {
              id: 'act-new-browser-tab',
              groupId: 'quick' as const,
              group: quickGroup,
              title: t('palette.action.newBrowserTab.title'),
              subtitle: t('palette.action.newBrowserTab.subtitle'),
              icon: <Plus strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
              keywords: t('palette.action.newBrowserTab.keywords'),
              run: onNewBrowserTab
            }
          ]
        : []),
      ...(onRefreshQuota
        ? [
            {
              id: 'act-refresh-quota',
              groupId: 'quick' as const,
              group: quickGroup,
              title: t('palette.action.refreshQuota.title'),
              subtitle: t('palette.action.refreshQuota.subtitle'),
              icon: <Gauge strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
              keywords: t('palette.action.refreshQuota.keywords'),
              run: onRefreshQuota
            }
          ]
        : []),
      {
        id: 'act-theme',
        groupId: 'quick',
        group: quickGroup,
        title:
          theme === 'dark'
            ? t('palette.action.themeLight.title')
            : t('palette.action.themeDark.title'),
        icon:
          theme === 'dark' ? (
            <Sun strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />
          ) : (
            <Moon strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />
          ),
        keywords: t('palette.action.theme.keywords'),
        run: onToggleTheme
      },
      {
        id: 'act-language',
        groupId: 'quick',
        group: quickGroup,
        title: `${t('settings.general.language.title')} · ${
          SUPPORTED_LOCALES.find((l) => l.code === locale)?.nativeLabel ?? 'English'
        }`,
        subtitle: t('palette.action.switchLanguage.subtitle'),
        icon: <Languages strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: `${t('palette.action.switchLanguage.keywords')} ${SUPPORTED_LOCALES.map((l) => `${l.code} ${l.label} ${l.nativeLabel}`).join(' ')}`,
        run: () => onOpenSettings('general')
      },
      ...SUPPORTED_LOCALES.map((opt) => ({
        id: `lang-${opt.code}`,
        groupId: 'language' as const,
        group: t('settings.general.language.title'),
        title: opt.nativeLabel,
        subtitle: opt.code === locale ? `${opt.label} ✓` : opt.label,
        icon: <Languages strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: `language locale i18n ${opt.code} ${opt.label} ${opt.nativeLabel} ${t('palette.action.switchLanguage.keywords')}`,
        run: () => {
          const next = opt.code as LanguagePreference
          if (onChangeLanguage) {
            onChangeLanguage(next)
          } else {
            setLocale(next)
          }
        }
      })),
      {
        id: 'act-settings',
        groupId: 'quick',
        group: quickGroup,
        title: t('palette.action.settings.title'),
        subtitle: t('palette.action.settings.subtitle'),
        shortcut: '⌘,',
        icon: <Settings strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: t('palette.action.settings.keywords'),
        run: () => onOpenSettings('general')
      },
      {
        id: 'act-settings-providers',
        groupId: 'quick',
        group: quickGroup,
        title: t('palette.action.providers.title'),
        subtitle: t('palette.action.providers.subtitle'),
        icon: <PlugZap strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: t('palette.action.providers.keywords'),
        run: () => onOpenSettings('providers')
      },
      {
        id: 'act-settings-appearance',
        groupId: 'quick',
        group: quickGroup,
        title: t('palette.action.appearance.title'),
        subtitle: t('palette.action.appearance.subtitle'),
        icon: <Palette strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: t('palette.action.appearance.keywords'),
        run: () => onOpenSettings('appearance')
      },
      {
        id: 'act-settings-notifications',
        groupId: 'quick',
        group: quickGroup,
        title: t('palette.action.notifications.title'),
        subtitle: t('palette.action.notifications.subtitle'),
        icon: <Bell strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: t('palette.action.notifications.keywords'),
        run: () => onOpenSettings('notifications')
      },
      {
        id: 'act-settings-chat',
        groupId: 'quick',
        group: quickGroup,
        title: t('palette.action.chatSettings.title'),
        subtitle: t('palette.action.chatSettings.subtitle'),
        icon: <MessageSquare strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: t('palette.action.chatSettings.keywords'),
        run: () => onOpenSettings('chat')
      },
      {
        id: 'act-settings-terminal',
        groupId: 'quick',
        group: quickGroup,
        title: t('palette.action.terminalSettings.title'),
        subtitle: t('palette.action.terminalSettings.subtitle'),
        icon: <TerminalIcon strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: t('palette.action.terminalSettings.keywords'),
        run: () => onOpenSettings('terminal')
      }
    ]

    for (const mode of PERMISSION_MODE_ORDER) {
      const meta = PERMISSION_MODE_META[mode]
      items.push({
        id: `perm-${mode}`,
        groupId: 'permission',
        group: permGroup,
        title: meta.label,
        subtitle: meta.description,
        icon: <ShieldCheck strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: `${mode} ${meta.label} ${meta.description} ${t('palette.permission.keywords')}`,
        run: () => onSwitchPermissionMode(mode)
      })
    }

    for (const agentType of configuredAgents(enabledAgents)) {
      if (!agentEnabled(enabledAgents, agentType)) continue
      const catalog = modelCatalog[agentType]
      for (const m of catalog?.models || []) {
        items.push({
          id: `model-${agentType}-${m.id}`,
          groupId: 'model',
          group: modelGroup,
          title: m.displayName,
          subtitle: agentName(agentType),
          icon: <EngineIcon kind={agentType} size={14} />,
          keywords: `${agentType} ${m.id} ${m.displayName} ${t('palette.model.keywords')}`,
          run: () => onSwitchModel(agentType, m.id)
        })
      }
    }

    for (const p of projects.filter((x) => !x.archived)) {
      items.push({
        id: `proj-${p.id}`,
        groupId: 'project',
        group: projectGroup,
        title: t('palette.project.newChatIn', { name: p.name }),
        subtitle: p.folderPath || t('palette.project.noFolder'),
        icon: (
          <span style={{ color: p.color || 'var(--ink-secondary)' }}>
            {renderProjectIcon(p.icon, 'size-3.5')}
          </span>
        ),
        keywords: `${p.name} ${p.folderPath || ''} ${t('palette.project.keywords')}`,
        run: () => onCreateSessionInProject(p)
      })
    }

    for (const s of sessions) {
      items.push({
        id: `sess-${s.id}`,
        sessionId: s.id,
        groupId: 'session',
        group: sessionGroup,
        title: s.title || t('common.newChat'),
        subtitle: `${agentName(s.agentType)}${
          s.lastMessagePreview ? ` · ${s.lastMessagePreview.slice(0, 44)}` : ''
        }`,
        icon: <MessageSquare strokeWidth={1.5} className="size-3.5 text-[var(--ink-muted)]" />,
        keywords: `${s.title} ${s.lastMessagePreview || ''} ${t('palette.session.keywords')}`,
        run: () => onSelectSession(s.id)
      })
    }

    if (!isEnterpriseSpace) return items

    items.push(
      {
        id: 'ent-board',
        groupId: 'enterprise',
        group: enterpriseGroup,
        title: t('palette.enterprise.board.title'),
        subtitle: t('palette.enterprise.board.subtitle'),
        icon: <Kanban strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: t('palette.enterprise.board.keywords'),
        run: () => onSelectView('board')
      },
      {
        id: 'ent-knowledge',
        groupId: 'enterprise',
        group: enterpriseGroup,
        title: t('sidebar.nav.knowledge'),
        subtitle: [t('knowledge.library.memories'), t('knowledge.library.skills'), t('knowledge.library.updates')].join(' · '),
        icon: <Library strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: 'knowledge shared public 知识库 公有 共享',
        run: () => onSelectView('knowledge')
      },
      {
        id: 'ent-skills',
        groupId: 'enterprise',
        group: enterpriseGroup,
        title: t('palette.enterprise.skills.title'),
        subtitle: t('palette.enterprise.skills.subtitle'),
        icon: <SkillsSparkIcon size={14} />,
        keywords: t('palette.enterprise.skills.keywords') + ' ' + t('knowledge.library.skills'),
        run: () => onSelectView('skills')
      },
      {
        id: 'ent-memories',
        groupId: 'enterprise',
        group: enterpriseGroup,
        title: t('palette.enterprise.memories.title'),
        subtitle: t('palette.enterprise.memories.subtitle'),
        icon: <Brain strokeWidth={1.5} className="size-3.5 text-[var(--ink-secondary)]" />,
        keywords: t('palette.enterprise.memories.keywords'),
        run: () => onSelectView('memories')
      },
      {
        id: 'ent-modal',
        groupId: 'enterprise',
        group: enterpriseGroup,
        title: t('palette.enterprise.workspace.title'),
        subtitle: t('palette.enterprise.workspace.subtitle'),
        icon: <EnterpriseHubIcon size={14} />,
        keywords: t('palette.enterprise.workspace.keywords'),
        run: onOpenEnterpriseModal
      }
    )

    return items
  }, [
    locale,
    setLocale,
    t,
    theme,
    projects,
    sessions,
    isEnterpriseSpace,
    hasActiveSession,
    modelCatalog,
    enabledAgents,
    onNewChat,
    onNewProject,
    onCreateSessionInProject,
    onSelectSession,
    onSelectView,
    onOpenSettings,
    onOpenEnterpriseModal,
    onToggleTheme,
    onChangeLanguage,
    onToggleInspector,
    onCompactCurrent,
    onExportCurrent,
    onSwitchModel,
    onSwitchPermissionMode
  ])

  const { hits, pending, error } = useSessionSearch(open, query, scope === 'current' ? currentSessionId ?? undefined : undefined)
  const labels = zh
    ? { all: '全部', current: '当前对话', sessions: '仅对话', waiting: '待确认', working: '执行中', attention: '需处理', done: '已结束' }
    : { all: 'All', current: 'Current chat', sessions: 'Chats', waiting: 'Waiting', working: 'Running', attention: 'Needs attention', done: 'Finished' }
  const scopes: SearchScope[] = ['all']
  if (currentSessionId) scopes.push('current')
  if (sessions.length) scopes.push('sessions')
  scopes.push(...groups.filter(g => scope === g || sessions.some(s => groupFor(s) === g)))
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const allowed = scope === 'all' ? null : new Set(sessions
      .filter(s => scope === 'current' ? s.id === currentSessionId : scope === 'sessions' || groupFor(s) === scope)
      .map(s => s.id))
    const items = allowed ? allItems.filter(it => it.sessionId && allowed.has(it.sessionId)) : allItems
    if (!q) {
      if (allowed) return items
      const priorityGroups = new Set(['quick', 'session', 'project', 'enterprise'])
      return allItems.filter((it) => priorityGroups.has(it.groupId)).slice(0, 22)
    }
    const tokens = q.split(/\s+/).filter(Boolean)
    const matches = items
      .filter((it) => {
        const hay = `${it.title} ${it.subtitle || ''} ${it.keywords} ${it.group}`.toLowerCase()
        return tokens.every((tok) => hay.includes(tok))
      })
      .slice(0, 28)
    const messages: CommandItem[] = hits.filter(hit => !allowed || allowed.has(hit.sessionId)).map(hit => ({
      id: 'message-' + hit.sessionId + hit.messageId, groupId: 'session',
      group: locale.startsWith('zh') ? '历史消息' : 'Messages',
      title: hit.title, subtitle: hit.excerpt, keywords: '',
      icon: <MessageSquare size={14}/>, run: () => onOpenMessage(hit.sessionId, hit.messageId)
    }))
    return scope === 'current' ? messages : [...matches, ...messages]
  }, [allItems, sessions, scope, currentSessionId, query, hits, locale, onOpenMessage])

  useEffect(() => {
    setSelectedIndex(0)
  }, [query, scope])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || (e.key === 'Enter' && e.target !== inputRef.current)) return
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSelectedIndex((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0))
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSelectedIndex((i) =>
          filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0
        )
      } else if (e.key === 'Enter' && filtered[selectedIndex]) {
        e.preventDefault()
        const target = filtered[selectedIndex]
        onClose()
        target.run()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, filtered, selectedIndex, onClose])

  const grouped: Array<{ group: string; items: Array<{ item: CommandItem; flatIdx: number }> }> = []
  filtered.forEach((item, flatIdx) => {
    let bucket = grouped.find((g) => g.group === item.group)
    if (!bucket) {
      bucket = { group: item.group, items: [] }
      grouped.push(bucket)
    }
    bucket.items.push({ item, flatIdx })
  })

  return (
    <MotionModal
      open={open}
      onClose={onClose}
      variant="palette"
      panelClassName="studio-popover flex max-h-[66vh] w-full max-w-[560px] flex-col overflow-hidden rounded-2xl"
    >
        {/* Search Input */}
        <div className="flex h-[var(--chrome-modal-header-h)] shrink-0 items-center gap-2.5 border-b border-[var(--border-hairline)] px-4">
          <Search strokeWidth={1.5} className="size-4 shrink-0 text-[var(--ink-muted)]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={scope === 'current' ? (zh ? '搜索当前对话的消息和补充指令' : 'Search messages and corrections')
              : scope === 'all' ? t('palette.placeholder') : (zh ? '搜索对话标题和消息' : 'Search chat titles and messages')}
            className="flex-1 bg-transparent text-body-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="rounded p-0.5 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]"
            >
              <X strokeWidth={1.5} className="size-3.5" />
            </button>
          )}
          <button type="button" className="studio-kbd min-w-[32px] hover:bg-[var(--bg-hover)]" aria-label={zh ? '关闭' : 'Close'} onClick={onClose}>ESC</button>
        </div>

        {scopes.length > 1 && <div className="flex shrink-0 flex-wrap gap-1 border-b border-[var(--border-hairline)] px-3 py-2">
          {scopes.map(g => <button type="button" key={g} aria-pressed={scope === g}
            onClick={() => { setScope(g); inputRef.current?.focus() }}
            className={'rounded-lg px-2 py-1 text-caption ' + (scope === g
              ? 'bg-[var(--accent)] text-[var(--accent-fg)]' : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]')}>
            {labels[g]}{g !== 'all' && g !== 'current' && g !== 'sessions' && ' ' + sessions.filter(s => groupFor(s) === g).length}
          </button>)}
        </div>}
        {error && <p role="alert" className="px-4 pt-2 text-caption text-rose-600">{error}</p>}
        {/* Results */}
        <div ref={listRef} className="relative min-h-0 scroll-py-1.5 overflow-y-auto p-1.5">
          {grouped.length === 0 ? (
            <div className="py-12 text-center text-caption text-[var(--ink-muted)]">
              {pending ? (zh ? '搜索中…' : 'Searching…') : t('palette.empty', { query })}
            </div>
          ) : (
            grouped
              .filter((section) => section.items.length > 0)
              .map((section) => (
                <div key={section.group} className="mb-2 last:mb-0">
                  <div className="px-2.5 py-1 text-micro font-medium text-[var(--ink-muted)]">
                    {section.group}
                  </div>
                  <div className="space-y-0.5">
                    {section.items.map(({ item, flatIdx }) => {
                      const active = flatIdx === selectedIndex
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onMouseEnter={() => setSelectedIndex(flatIdx)}
                          onClick={() => {
                            onClose()
                            item.run()
                          }}
                          className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                            active
                              ? 'bg-[var(--bg-active)] text-[var(--accent-ink)]'
                              : 'text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]'
                          }`}
                        >
                          <span
                            className={`flex size-6 shrink-0 items-center justify-center rounded-md transition-colors ${
                              active
                                ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                                : 'bg-[var(--bg-subtle)]'
                            }`}
                          >
                            {item.icon}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div
                              className={`truncate text-body-sm font-medium ${
                                active ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-primary)]'
                              }`}
                            >
                              {item.title}
                            </div>
                            {item.subtitle && (
                              <div className="truncate text-micro text-[var(--ink-muted)]">
                                {item.subtitle}
                              </div>
                            )}
                          </div>
                          {item.shortcut && (
                            <kbd
                              className={`studio-kbd min-w-[32px] shrink-0 ${
                                active ? 'border-[var(--border-active)] text-[var(--accent-ink)]' : ''
                              }`}
                            >
                              {item.shortcut}
                            </kbd>
                          )}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))
          )}
        </div>

        {/* Footer hint */}
        <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-hairline)] px-4 py-2 text-micro text-[var(--ink-muted)]">
          <span>{t('palette.footer.navigate')}</span>
          <span>{t('palette.footer.tip')}</span>
        </div>
    </MotionModal>
  )
}
