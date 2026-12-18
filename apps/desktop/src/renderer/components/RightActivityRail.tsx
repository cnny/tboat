import {
  Bot,
  FileDiff,
  FileText,
  Folder,
  Globe,
  PanelRightClose,
  PanelRightOpen,
  Terminal
} from 'lucide-react'
import { useI18n } from '../i18n'
import type { InspectorTab } from '../lib/utils'

interface RightActivityRailProps {
  isMac: boolean
  open: boolean
  detailsOpen: boolean
  activeTab: InspectorTab
  previewPath?: string
  changeCount?: number
  browserAiActive?: boolean
  hasRecentAiTab?: boolean
  subagentCount?: number
  subagentsRunning?: boolean
  subagentPendingPromptCount?: number
  onTogglePanel: () => void
  onSelectTab: (tab: InspectorTab) => void
}

export function RightActivityRail({
  isMac,
  open,
  activeTab,
  previewPath,
  detailsOpen,
  changeCount = 0,
  browserAiActive = false,
  hasRecentAiTab = false,
  subagentCount = 0,
  subagentsRunning = false,
  subagentPendingPromptCount = 0,
  onTogglePanel,
  onSelectTab
}: RightActivityRailProps): React.JSX.Element {
  const { t, locale } = useI18n()
  const zh = locale.startsWith('zh')
  const browserShortcut = isMac ? '⌘⇧B' : 'Ctrl+Shift+B'
  const panelOpen = open || detailsOpen
  const panelToggleTitle = panelOpen
    ? t('inspector.header.closeTitle')
    : `${t('palette.action.inspector.title')} (${isMac ? '⌘J' : 'Ctrl+J'})`

  const order: InspectorTab[] = ['files', 'changes', 'terminal', 'browser']
  if (subagentCount > 0) order.push('subagents')
  if (previewPath) order.push('preview')
  const items: Record<InspectorTab, {
    label: string
    icon: typeof Folder
    badge?: string
    badgeTone?: 'accent' | 'attention'
    pulse?: boolean
    indicator?: boolean
  }> = {
    files: {
      label: t('chat.inspectorTab.filesTitle'),
      icon: Folder
    },
    preview: {
      label: t('markdown.previewFile', { path: previewPath }),
      icon: FileText
    },
    changes: {
      label:
        changeCount > 0
          ? `${t('chat.inspectorTab.changes')} (${changeCount})`
          : t('chat.inspectorTab.changesTitle'),
      icon: FileDiff,
      badge: changeCount > 0 ? (changeCount > 99 ? '99+' : String(changeCount)) : undefined
    },
    terminal: {
      label: t('chat.inspectorTab.terminalTitle'),
      icon: Terminal
    },
    browser: {
      label: browserAiActive
        ? `${t('sidebar.nav.browserTitle', { shortcut: browserShortcut })} · ${t('browser.tab.aiLive')}`
        : hasRecentAiTab
          ? `${t('sidebar.nav.browserTitle', { shortcut: browserShortcut })} · ${t('browser.tab.aiControlled')}`
          : t('sidebar.nav.browserTitle', { shortcut: browserShortcut }),
      icon: Globe,
      pulse: browserAiActive,
      indicator: !browserAiActive && hasRecentAiTab
    },
    subagents: {
      label:
        subagentPendingPromptCount > 0
          ? (zh
              ? `子 Agent（${subagentPendingPromptCount} 待确认）`
              : `Subagents (${subagentPendingPromptCount} needs input)`)
          : subagentCount > 0
            ? (zh ? `子 Agent (${subagentCount})` : `Subagents (${subagentCount})`)
            : (zh ? '子 Agent' : 'Subagents'),
      icon: Bot,
      badge:
        subagentPendingPromptCount > 0
          ? (subagentPendingPromptCount > 99 ? '99+' : String(subagentPendingPromptCount))
          : subagentsRunning && subagentCount > 0
            ? (subagentCount > 99 ? '99+' : String(subagentCount))
            : undefined,
      badgeTone: subagentPendingPromptCount > 0 ? 'attention' : 'accent',
      pulse: subagentsRunning
    }
  }

  return (
    <aside
      aria-label={t('palette.action.inspector.title')}
      className="inspector-rail"
    >
      <div className="inspector-toggle titlebar-drag">
        <button
          type="button"
          onClick={onTogglePanel}
          title={panelToggleTitle}
          aria-label={panelToggleTitle}
          aria-pressed={panelOpen}
          className="titlebar-no-drag flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
        >
          {panelOpen ? (
            <PanelRightClose className="size-4" strokeWidth={1.55} />
          ) : (
            <PanelRightOpen className="size-4" strokeWidth={1.55} />
          )}
        </button>
      </div>

      <div className="inspector-actions titlebar-no-drag">
        {order.map(id => {
          const { label, icon: Icon, badge, badgeTone, pulse, indicator } = items[id]
          const active = open && activeTab === id
          return (
            <button
              key={id}
              type="button"
              aria-label={label}
              aria-pressed={active}
              title={label}
              onClick={() => onSelectTab(id)}
              className="studio-action studio-action-icon relative size-8 rounded-lg"
            >
              <Icon className="size-[17px]" strokeWidth={active ? 1.85 : 1.55} />
              {badge && (
                <span
                  className={`pointer-events-none absolute -top-1 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-0.5 text-micro leading-none font-medium tabular-nums ring-1 ring-[var(--bg-recessed)] ${
                    badgeTone === 'attention'
                      ? 'bg-amber-500 text-black'
                      : 'bg-[var(--bg-active)] text-[var(--accent-ink)]'
                  }`}
                >
                  {badge}
                </span>
              )}
              {pulse ? (
                <span className="absolute right-0.5 bottom-0.5 size-1.5 animate-pulse rounded-full bg-emerald-500 ring-1 ring-[var(--bg-recessed)] motion-reduce:animate-none" />
              ) : indicator ? (
                <span className="absolute right-0.5 bottom-0.5 size-1.5 rounded-full bg-emerald-500/80 ring-1 ring-[var(--bg-recessed)]" />
              ) : null}
            </button>
          )
        })}
      </div>
    </aside>
  )
}
