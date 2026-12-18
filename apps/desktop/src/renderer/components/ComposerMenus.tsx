import { agentName } from '@tboat/protocol'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Blocks,
  Bot,
  Clock3,
  Cpu,
  Download,
  Eye,
  File,
  Folder,
  Gauge,
  GitFork,
  Layers,
  Loader2,
  MessageSquare,
  Minimize2,
  Plug,
  Plus,
  SearchCode,
  Sparkles,
  Terminal,
  Users,
  Wrench,
  X
} from 'lucide-react'
import type {
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentNativeCommand,
  AgentNativePlugin,
  AvailableSkillItem,
  LocalSessionSummary,
  PromptMentionRef,
  WorkspaceFileEntry
} from '../../shared/types'
import { getLocale, t, useI18n } from '../i18n'
import type { MessageMentionTarget } from '../lib/utils'

// ─── Slash Command Menu (Grouped by Active Agent Native / Team / Skills / Workbench)

export type BuiltinSlashId =
  | 'automation'
  | 'plan'
  | 'compact'
  | 'clear'
  | 'model'
  | 'effort'
  | 'export'
  | 'group'
  | 'fork'
  | 'mcp'

export interface SlashMenuItem {
  key: string
  group: string
  kind: 'native_command' | 'skill' | 'builtin'
  command: string
  title: string
  description: string
  badge?: string
  builtinId?: BuiltinSlashId
  nativeCommand?: AgentNativeCommand
  skill?: AvailableSkillItem
}

export const WORKBENCH_SLASH_COMMANDS: Array<{
  id: BuiltinSlashId
  command: string
  enterpriseOnly?: boolean
  title: string
  description: string
}> = [
  {
    id: 'automation',
    command: '/automation',
    get title() { return t('composer.slash.automation.title') },
    get description() { return t('composer.slash.automation.desc') }
  },
  {
    id: 'clear',
    command: '/clear',
    get title() {
      return t('composer.slash.clear.title')
    },
    get description() {
      return t('composer.slash.clear.desc')
    }
  },
  {
    id: 'model',
    command: '/model',
    get title() {
      return t('composer.slash.model.title')
    },
    get description() {
      return t('composer.slash.model.desc')
    }
  },
  {
    id: 'effort',
    command: '/effort',
    get title() {
      return t('composer.slash.effort.title')
    },
    get description() {
      return t('composer.slash.effort.desc')
    }
  },
  {
    id: 'export',
    command: '/export',
    get title() {
      return t('composer.slash.export.title')
    },
    get description() {
      return t('composer.slash.export.desc')
    }
  }
]

function getFallbackNativeCommands(agentType: AgentKind): AgentNativeCommand[] {
  if (agentType === 'codex') {
    return [
      {
        name: 'goal',
        description: t('composer.native.antigravity.goal.desc'),
        inputHint: t('composer.native.antigravity.goal.hint'),
        kind: 'rpc',
        agentType: 'codex'
      },
      {
        name: 'review',
        description: t('composer.native.codex.review.desc'),
        kind: 'rpc',
        inputHint: t('composer.native.codex.review.hint'),
        agentType: 'codex'
      },
      {
        name: 'plan',
        description: t('composer.native.codex.plan.desc'),
        kind: 'workflow',
        inputHint: t('composer.native.codex.plan.hint'),
        agentType: 'codex'
      },
      {
        name: 'compact',
        description: t('composer.native.codex.compact.desc'),
        kind: 'rpc',
        agentType: 'codex'
      },
      {
        name: 'fork',
        description: t('composer.native.codex.fork.desc'),
        kind: 'rpc',
        agentType: 'codex'
      },
      {
        name: 'mcp',
        description: t('composer.native.codex.mcp.desc'),
        kind: 'rpc',
        agentType: 'codex'
      }
    ]
  }
  if (agentType !== 'antigravity') return []
  return [
    {
      name: 'plan',
      description: t('composer.native.antigravity.plan.desc'),
      kind: 'workflow',
      inputHint: t('composer.native.antigravity.plan.hint'),
      agentType: 'antigravity'
    },
    {
      name: 'compact',
      description: t('composer.native.antigravity.compact.desc'),
      kind: 'workflow',
      agentType: 'antigravity'
    },
    {
      name: 'browser',
      description: t('composer.native.antigravity.browser.desc'),
      kind: 'workflow',
      inputHint: t('composer.native.antigravity.browser.hint'),
      agentType: 'antigravity'
    },
    {
      name: 'grill-me',
      description: t('composer.native.antigravity.grillMe.desc'),
      kind: 'workflow',
      inputHint: t('composer.native.antigravity.grillMe.hint'),
      agentType: 'antigravity'
    },
    {
      name: 'schedule',
      description: getLocale().startsWith('zh') ? '在当前 Antigravity 会话中定时执行' : 'Schedule work in this Antigravity session',
      kind: 'workflow',
      agentType: 'antigravity'
    },
    {
      name: 'goal',
      description: t('composer.native.antigravity.goal.desc'),
      kind: 'workflow',
      inputHint: t('composer.native.antigravity.goal.hint'),
      agentType: 'antigravity'
    }
  ]
}

export function getActiveNativeCommands(
  agentType: AgentKind,
  capability?: AgentCapabilitiesSnapshot | null
): AgentNativeCommand[] {
  const live = capability?.commands || []
  if (live.length > 0) return live
  return getFallbackNativeCommands(agentType)
}

export function buildSlashMenuItems(
  query: string,
  agentType: AgentKind,
  capability: AgentCapabilitiesSnapshot | null | undefined,
  isEnterpriseSpace: boolean
): SlashMenuItem[] {
  const q = query.trim().toLowerCase()
  const agentLabel = agentName(agentType)
  const nativeGroupLabel = t('composer.slash.group.native', { agent: agentLabel })

  const rawCommands = getActiveNativeCommands(agentType, capability)
  const nativeWorkflows = rawCommands.filter((c) => c.kind === 'workflow' || c.kind === 'rpc')

  const nativeItems: SlashMenuItem[] = nativeWorkflows.map((cmd) => ({
    key: `native:${agentType}:${cmd.name}`,
    group: nativeGroupLabel,
    kind: 'native_command',
    command: `/${cmd.name}`,
    title: cmd.name,
    description: cmd.description || nativeGroupLabel,
    nativeCommand: cmd
  }))

  const skills = capability?.skills ?? []
  const teamItems: SlashMenuItem[] = skills
    .filter((sk) => sk.source === 'team_mandatory' || sk.source === 'team_optional')
    .map((sk) => ({
      key: `team-skill:${sk.slug}`,
      group: t('composer.slash.group.teamSkills'),
      kind: 'skill',
      command: `/${sk.slug}`,
      title: sk.name !== sk.slug ? sk.name : '',
      description: sk.description || sk.path,
      badge:
        sk.source === 'team_mandatory'
          ? t('composer.slash.badge.teamMandatory')
          : t('composer.slash.badge.team'),
      skill: sk
    }))

  const agentSkillItems: SlashMenuItem[] = skills
    .filter((sk) => sk.source === 'local')
    .map((sk) => ({
      key: `agent-skill:${sk.slug}`,
      group: t('composer.slash.group.agentSkills', { agent: agentLabel }),
      kind: 'skill',
      command: `/${sk.slug}`,
      title: sk.name !== sk.slug ? sk.name : '',
      description: sk.description || sk.path,
      badge: sk.pluginId
        ? sk.pluginId.split('@')[0]
        : sk.scope === 'system'
          ? t('composer.slash.badge.builtin')
          : undefined,
      skill: sk
    }))

  const workbenchItems: SlashMenuItem[] = WORKBENCH_SLASH_COMMANDS
    .filter((c) => isEnterpriseSpace || !c.enterpriseOnly)
    .map((c) => ({
      key: `wb:${c.id}`,
      group: t('composer.slash.group.workbench'),
      kind: 'builtin',
      command: c.command,
      title: c.title,
      description: c.description,
      builtinId: c.id
    }))

  const filterList = (list: SlashMenuItem[]) => {
    if (!q) return list
    return list.filter((it) =>
      `${it.command} ${it.title} ${it.description} ${it.badge || ''}`.toLowerCase().includes(q)
    )
  }

  const matchedNative = filterList(nativeItems)
  const matchedTeam = filterList(teamItems)
  const matchedWorkbench = filterList(workbenchItems)
  const matchedAgentSkills = filterList(agentSkillItems)

  // Always show ALL matched native commands + team skills + workbench; show top agent skills (larger cap when searching)
  const skillCap = q ? 30 : 18
  return [
    ...matchedNative,
    ...matchedTeam,
    ...matchedWorkbench,
    ...matchedAgentSkills.slice(0, skillCap)
  ]
}

function slashIcon(item: SlashMenuItem, active = false) {
  const cls = `size-3.5 ${active ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-secondary)]'}`
  if (item.kind === 'skill') return <Layers className={cls} />
  const name = item.nativeCommand?.name || item.builtinId
  switch (name) {
    case 'automation':
      return <Clock3 className={cls} />
    case 'review':
      return <SearchCode className={cls} />
    case 'plan':
      return <Eye className={cls} />
    case 'compact':
      return <Minimize2 className={cls} />
    case 'fork':
      return <GitFork className={cls} />
    case 'mcp':
      return <Plug className={cls} />
    case 'clear':
      return <Plus className={cls} />
    case 'model':
      return <Cpu className={cls} />
    case 'effort':
      return <Gauge className={cls} />
    case 'export':
      return <Download className={cls} />
    case 'group':
      return <Users className={cls} />
    default:
      return <Terminal className={cls} />
  }
}

export function SlashCommandMenu({
  items,
  selectedIndex,
  onHoverIndex,
  onSelect
}: {
  items: SlashMenuItem[]
  selectedIndex: number
  onHoverIndex: (idx: number) => void
  onSelect: (item: SlashMenuItem) => void
}): React.JSX.Element {
  const { t: tr } = useI18n()
  const listRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const activeEl = listRef.current?.querySelector(`[data-idx="${selectedIndex}"]`) as
      | HTMLElement
      | undefined
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  const grouped: Array<{ group: string; entries: Array<{ item: SlashMenuItem; idx: number }> }> = []
  items.forEach((item, idx) => {
    let g = grouped.find((x) => x.group === item.group)
    if (!g) {
      g = { group: item.group, entries: [] }
      grouped.push(g)
    }
    g.entries.push({ item, idx })
  })

  return (
    <div className="overflow-hidden bg-transparent">
      <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-3 py-1.5 text-micro text-[var(--ink-muted)]">
        <span className="font-medium text-[var(--ink-secondary)]">
          {tr('composer.slash.header')}
        </span>
        <span>{tr('composer.slash.hint')}</span>
      </div>
      <div
        ref={listRef}
        className="scroll-fade-bottom max-h-[296px] scroll-py-1 overflow-y-auto p-1 pb-2"
      >
        {grouped.length === 0 ? (
          <div className="py-6 text-center text-caption text-[var(--ink-muted)]">
            {tr('composer.slash.empty')}
          </div>
        ) : (
          grouped.map((section) => (
            <div key={section.group} className="mb-1.5 last:mb-0">
              <div className="px-2.5 py-1 text-micro font-medium text-[var(--ink-muted)]">
                {section.group}
              </div>
              {section.entries.map(({ item, idx }) => {
                const active = idx === selectedIndex
                return (
                  <button
                    key={item.key}
                    data-idx={idx}
                    type="button"
                    onMouseEnter={() => onHoverIndex(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      onSelect(item)
                    }}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                      active ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <span
                      className={`flex size-6 shrink-0 items-center justify-center rounded-md ${
                        active ? 'bg-[var(--accent-soft)]' : 'bg-[var(--bg-subtle)]'
                      }`}
                    >
                      {slashIcon(item, active)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`font-mono text-caption font-semibold ${
                            active ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-primary)]'
                          }`}
                        >
                          {item.command}
                        </span>
                        {item.title && item.title !== item.command.slice(1) && (
                          <span className="truncate text-caption text-[var(--ink-secondary)]">
                            {item.title}
                          </span>
                        )}
                      </div>
                      {item.description && (
                        <div className="truncate text-micro text-[var(--ink-muted)]">
                          {item.description}
                        </div>
                      )}
                    </div>
                    {item.badge && (
                      <span
                        className={`shrink-0 rounded-md px-1.5 py-0.5 text-micro font-medium ${
                          active
                            ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                            : 'bg-[var(--bg-subtle)] text-[var(--ink-muted)]'
                        }`}
                      >
                        {item.badge}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          ))
        )}
      </div>
    </div>
  )
}

// ─── $ Codex Skills & Plugins Menu ──────────────────────────────────────────

export interface DollarMenuItem {
  key: string
  group: string
  kind: 'plugin' | 'skill'
  label: string
  description: string
  badge?: string
  plugin?: AgentNativePlugin
  skill?: AvailableSkillItem
}

export function buildDollarMenuItems(
  query: string,
  capability: AgentCapabilitiesSnapshot | null | undefined
): DollarMenuItem[] {
  const q = query.trim().toLowerCase()
  const plugins: DollarMenuItem[] = (capability?.plugins || [])
    .filter((p) => p.enabled !== false)
    .map((p) => ({
      key: `plugin:${p.id}`,
      group: t('composer.dollar.group.plugins'),
      kind: 'plugin',
      label: `$${p.name}`,
      description: p.description || p.displayName,
      badge: p.category || t('composer.dollar.badge.plugin'),
      plugin: p
    }))

  const skills: DollarMenuItem[] = (capability?.skills ?? []).map((sk) => ({
    key: `skill:${sk.slug}`,
    group:
      sk.source === 'local'
        ? t('composer.slash.group.agentSkills', { agent: 'Codex' })
        : t('composer.slash.group.teamSkills'),
    kind: 'skill',
    label: `$${sk.slug}`,
    description: sk.description || sk.name,
    badge:
      sk.source === 'team_mandatory'
        ? t('composer.slash.badge.teamMandatory')
        : sk.source === 'team_optional'
          ? t('composer.slash.badge.team')
          : sk.pluginId
            ? sk.pluginId.split('@')[0]
            : undefined,
    skill: sk
  }))

  const all = [...plugins, ...skills]
  if (!q) return all.slice(0, 28)
  return all
    .filter((it) =>
      `${it.label} ${it.description} ${it.badge || ''} ${it.plugin?.displayName || ''}`
        .toLowerCase()
        .includes(q)
    )
    .slice(0, 30)
}

export function DollarMenu({
  items,
  selectedIndex,
  onHoverIndex,
  onSelect
}: {
  items: DollarMenuItem[]
  selectedIndex: number
  onHoverIndex: (idx: number) => void
  onSelect: (item: DollarMenuItem) => void
}): React.JSX.Element {
  const { t: tr } = useI18n()
  const listRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const activeEl = listRef.current?.querySelector(`[data-idx="${selectedIndex}"]`) as
      | HTMLElement
      | undefined
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  const grouped: Array<{ group: string; entries: Array<{ item: DollarMenuItem; idx: number }> }> = []
  items.forEach((item, idx) => {
    let g = grouped.find((x) => x.group === item.group)
    if (!g) {
      g = { group: item.group, entries: [] }
      grouped.push(g)
    }
    g.entries.push({ item, idx })
  })

  return (
    <div className="overflow-hidden bg-transparent">
      <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-3 py-1.5 text-micro text-[var(--ink-muted)]">
        <span className="font-medium text-[var(--ink-secondary)]">
          {tr('composer.dollar.header')}
        </span>
        <span>{tr('composer.dollar.hint')}</span>
      </div>
      <div
        ref={listRef}
        className="scroll-fade-bottom max-h-[286px] scroll-py-1 overflow-y-auto p-1 pb-2"
      >
        {grouped.length === 0 ? (
          <div className="py-6 text-center text-caption text-[var(--ink-muted)]">
            {tr('composer.dollar.empty')}
          </div>
        ) : (
          grouped.map((section) => (
            <div key={section.group} className="mb-1.5 last:mb-0">
              <div className="px-2.5 py-1 text-micro font-medium text-[var(--ink-muted)]">
                {section.group}
              </div>
              {section.entries.map(({ item, idx }) => {
                const active = idx === selectedIndex
                return (
                  <button
                    key={item.key}
                    data-idx={idx}
                    type="button"
                    onMouseEnter={() => onHoverIndex(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      onSelect(item)
                    }}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                      active ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <span
                      className={`flex size-6 shrink-0 items-center justify-center rounded-md ${
                        active ? 'bg-[var(--accent-soft)]' : 'bg-[var(--bg-subtle)]'
                      }`}
                    >
                      {item.kind === 'plugin' ? (
                        <Blocks
                          className={`size-3.5 ${
                            active ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-secondary)]'
                          }`}
                        />
                      ) : (
                        <Layers
                          className={`size-3.5 ${
                            active ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-secondary)]'
                          }`}
                        />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div
                        className={`truncate font-mono text-caption font-semibold ${
                          active ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-primary)]'
                        }`}
                      >
                        {item.label}
                      </div>
                      {item.description && (
                        <div className="truncate text-micro text-[var(--ink-muted)]">
                          {item.description}
                        </div>
                      )}
                    </div>
                    {item.badge && (
                      <span
                        className={`shrink-0 rounded-md px-1.5 py-0.5 text-micro font-medium ${
                          active
                            ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                            : 'bg-[var(--bg-subtle)] text-[var(--ink-muted)]'
                        }`}
                      >
                        {item.badge}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          ))
        )}
      </div>
    </div>
  )
}

// ─── @ Context Mention Autocomplete Menu ────────────────────────────────────

export function detectMentionTrigger(before: string) {
  // Allow @ after CJK text while excluding email addresses.
  const caret = before.length
  const mentionMatch = /(@[^\s@]*)$/.exec(before)
  if (mentionMatch) {
    const token = mentionMatch[1]
    const startIndex = caret - token.length
    const prevChar = startIndex > 0 ? before[startIndex - 1] : ''
    if (!prevChar || !/[A-Za-z0-9._-]/.test(prevChar)) {
      return {
        kind: 'mention' as const,
        startIndex,
        endIndex: caret,
        query: token.slice(1)
      }
    }
  }

  return null
}

export type MemberMentionItem = MessageMentionTarget & {
  key: string
  handle: string
  subtitle?: string
  initial?: string
}

export type MentionCategory = 'all' | 'member' | 'file' | 'tools' | 'skill' | 'thread'

export interface MentionMenuItem {
  key: string
  mention: PromptMentionRef
  subtitle: string
  badge: string
}

function parentDirOf(relPath: string, name: string): string {
  if (!relPath || relPath === name) return ''
  const idx = relPath.lastIndexOf('/')
  return idx > 0 ? relPath.slice(0, idx) : ''
}

export function buildMentionItems({
  category,
  query,
  agentType,
  capability,
  files,
  sessions,
  currentSessionId
}: {
  category: MentionCategory
  query: string
  agentType: AgentKind
  capability?: AgentCapabilitiesSnapshot | null
  files: WorkspaceFileEntry[]
  sessions: LocalSessionSummary[]
  currentSessionId: string | null
}): MentionMenuItem[] {
  const q = query.trim().toLowerCase()
  const result: MentionMenuItem[] = []

  if (category === 'all' || category === 'file') {
    for (const f of files.slice(0, category === 'file' ? 24 : 8)) {
      result.push({
        key: `file:${f.path}`,
        mention: {
          kind: f.isDirectory ? 'folder' : 'file',
          id: f.relPath || f.path,
          label: f.name,
          path: f.path
        },
        subtitle: parentDirOf(f.relPath, f.name),
        badge: f.isDirectory
          ? t('composer.mention.badge.folder')
          : t('composer.mention.badge.file')
      })
    }
  }

  // Codex native Plugins, Apps & MCP Servers
  if (agentType === 'codex' && (category === 'all' || category === 'tools')) {
    const plugins = (capability?.plugins || []).filter(
      (p) =>
        p.enabled !== false &&
        (!q || `${p.name} ${p.displayName} ${p.description} ${p.category || ''}`.toLowerCase().includes(q))
    )
    for (const p of plugins.slice(0, category === 'tools' ? 16 : 4)) {
      result.push({
        key: `plugin:${p.id}`,
        mention: {
          kind: 'plugin',
          id: p.id,
          label: p.displayName || p.name,
          uri: p.uri,
          path: p.path
        },
        subtitle: p.description || p.uri,
        badge: t('composer.mention.badge.plugin')
      })
    }

    const apps = (capability?.apps || []).filter(
      (a) =>
        a.enabled !== false &&
        (!q || `${a.name} ${a.id} ${a.description || ''}`.toLowerCase().includes(q))
    )
    for (const a of apps.slice(0, category === 'tools' ? 16 : 4)) {
      result.push({
        key: `app:${a.id}`,
        mention: {
          kind: 'app',
          id: a.id,
          label: a.name,
          uri: a.uri
        },
        subtitle: a.description || t('composer.mention.appFallback'),
        badge: t('composer.mention.badge.app')
      })
    }

    const mcps = (capability?.mcpServers || []).filter(
      (m) => !q || m.name.toLowerCase().includes(q)
    )
    for (const m of mcps.slice(0, category === 'tools' ? 12 : 3)) {
      result.push({
        key: `mcp:${m.name}`,
        mention: {
          kind: 'mcp',
          id: m.name,
          label: m.name,
          uri: `mcp://${m.name}`
        },
        subtitle: m.resourcesCount
          ? t('composer.mention.mcpToolsWithResources', {
              tools: m.toolsCount,
              resources: m.resourcesCount
            })
          : t('composer.mention.mcpTools', { tools: m.toolsCount }),
        badge: 'MCP'
      })
    }
  }

  if (category === 'all' || category === 'skill') {
    const matched = (capability?.skills ?? []).filter(
      (sk) => !q || `${sk.name} ${sk.slug} ${sk.description}`.toLowerCase().includes(q)
    )
    for (const sk of matched.slice(0, category === 'skill' ? 18 : 5)) {
      result.push({
        key: `skill:${sk.slug}`,
        mention: {
          kind: 'skill',
          id: sk.slug,
          label: sk.slug,
          path: sk.path
        },
        subtitle: sk.description || (sk.name !== sk.slug ? sk.name : ''),
        badge:
          sk.source === 'team_mandatory'
            ? t('composer.slash.badge.teamMandatory')
            : 'Skill'
      })
    }
  }

  if (category === 'all' || category === 'thread') {
    const matched = sessions.filter(
      (s) =>
        s.id !== currentSessionId &&
        (!q || `${s.title} ${s.lastMessagePreview}`.toLowerCase().includes(q))
    )
    for (const s of matched.slice(0, category === 'thread' ? 15 : 4)) {
      result.push({
        key: `thread:${s.id}`,
        mention: {
          kind: 'thread',
          id: s.id,
          label: t('composer.mention.threadPrefix', {
            title: s.title || t('composer.mention.untitled')
          })
        },
        subtitle: s.lastMessagePreview || t('composer.mention.threadFallback'),
        badge: t('composer.mention.badge.thread')
      })
    }
  }

  return result
}

export function useMentionMenu({
  query,
  agentType,
  capability,
  workspacePath,
  sessions,
  currentSessionId
}: {
  query: string | null
  agentType: AgentKind
  capability?: AgentCapabilitiesSnapshot | null
  workspacePath: string | null
  sessions: LocalSessionSummary[]
  currentSessionId: string | null
}) {
  const { locale } = useI18n()
  const [mentionCategory, setMentionCategory] = useState<MentionCategory>('all')
  const [searchedFiles, setSearchedFiles] = useState<WorkspaceFileEntry[]>([])
  const [searchingFiles, setSearchingFiles] = useState(false)

  const hasCodexTools = Boolean(
    agentType === 'codex' &&
      ((capability?.plugins?.length || 0) > 0 ||
        (capability?.apps?.length || 0) > 0 ||
        (capability?.mcpServers?.length || 0) > 0)
  )

  const fileQuery = mentionCategory === 'all' || mentionCategory === 'file' ? query : null
  useEffect(() => {
    // Don't let Enter select a previous query's file while the new search is pending.
    setSearchedFiles([])
    if (fileQuery === null || !workspacePath) {
      setSearchingFiles(false)
      return
    }
    let cancelled = false
    setSearchingFiles(true)
    const timer = window.setTimeout(async () => {
      try {
        const list = window.tboat?.agent?.searchFiles
          ? await window.tboat.agent.searchFiles(agentType, workspacePath, fileQuery, 30)
          : await window.tboat?.workspace?.searchFiles?.(workspacePath, fileQuery, 30)
        if (!cancelled) setSearchedFiles(list || [])
      } catch {
        if (!cancelled) setSearchedFiles([])
      } finally {
        if (!cancelled) setSearchingFiles(false)
      }
    }, 100)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [fileQuery, workspacePath, agentType])

  const items = useMemo(
    () => query === null || mentionCategory === 'member' ? [] : buildMentionItems({
      category: mentionCategory,
      query,
      agentType,
      capability,
      files: searchedFiles,
      sessions,
      currentSessionId
    }),
    [query, mentionCategory, agentType, capability, searchedFiles, sessions, currentSessionId, locale]
  )

  return {
    category: mentionCategory,
    onSelectCategory: setMentionCategory,
    items,
    hasCodexTools,
    searchingFiles,
    hasWorkspace: Boolean(workspacePath)
  }
}

export function appendMention(current: PromptMentionRef[], mention: PromptMentionRef): PromptMentionRef[] {
  return current.some((m) => m.kind === mention.kind && m.id === mention.id)
    ? current
    : [...current, mention]
}

export function MentionChips({ mentions, onChange }: {
  mentions: PromptMentionRef[]
  onChange: (next: PromptMentionRef[]) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <>
      {mentions.map((m) => (
        <span
          key={`mt-${m.kind}-${m.id}`}
          className="animate-chip-in inline-flex items-center gap-1 rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-caption text-[var(--ink-primary)]"
        >
          <span className="text-[var(--ink-muted)]">@</span>
          <span className="max-w-[160px] truncate">{m.label}</span>
          <button
            type="button"
            aria-label={`${t('common.remove')} ${m.label}`}
            onClick={() => onChange(mentions.filter((x) => x !== m))}
            className="rounded p-0.5 text-[var(--ink-muted)] transition hover:text-[var(--ink-primary)]"
          >
            <X strokeWidth={1.5} className="size-3" />
          </button>
        </span>
      ))}
    </>
  )
}

export function MentionMenu<T extends MentionMenuItem | MemberMentionItem>({
  showMembers = false,
  hasCodexTools,
  category,
  onSelectCategory,
  items,
  selectedIndex,
  onHoverIndex,
  onSelect,
  searchingFiles,
  hasWorkspace,
  onPickFolder
}: {
  showMembers?: boolean
  hasCodexTools: boolean
  category: MentionCategory
  onSelectCategory: (cat: MentionCategory) => void
  items: T[]
  selectedIndex: number
  onHoverIndex: (idx: number) => void
  onSelect: (item: T) => void
  searchingFiles: boolean
  hasWorkspace: boolean
  onPickFolder?: () => void
}): React.JSX.Element {
  const { t: tr } = useI18n()
  const listRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const activeEl = listRef.current?.querySelector(`[data-idx="${selectedIndex}"]`) as
      | HTMLElement
      | undefined
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex])

  const iconFor = (kind: PromptMentionRef['kind'], active = false) => {
    const cls = `size-3.5 ${active ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-secondary)]'}`
    switch (kind) {
      case 'folder':
        return <Folder className={cls} />
      case 'file':
        return <File className={cls} />
      case 'plugin':
        return <Blocks className={cls} />
      case 'app':
        return <Wrench className={cls} />
      case 'mcp':
        return <Plug className={cls} />
      case 'skill':
        return <Layers className={cls} />
      case 'thread':
        return <MessageSquare className={cls} />
    }
  }

  const tabs: Array<{ id: MentionCategory; label: string }> = [
    { id: 'all', label: tr('composer.mention.tab.all') },
    ...(showMembers ? [{ id: 'member' as const, label: tr('req.groupChat.memberFallback') }] : []),
    { id: 'file', label: tr('composer.mention.tab.file') },
    ...(hasCodexTools
      ? [{ id: 'tools' as const, label: tr('composer.mention.tab.tools') }]
      : []),
    { id: 'skill', label: tr('composer.mention.tab.skill') },
    { id: 'thread', label: tr('composer.mention.tab.thread') }
  ]

  return (
    <div className="overflow-hidden bg-transparent">
      {/* Category Tabs */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-2.5 py-1.5">
        <div className="flex items-center gap-0.5 overflow-x-auto">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault()
                onSelectCategory(tab.id)
              }}
              className={`studio-press shrink-0 rounded-md px-2 py-0.5 text-micro font-medium transition-colors ${
                category === tab.id
                  ? 'bg-[var(--bg-active)] text-[var(--accent-ink)]'
                  : 'text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        {searchingFiles && <Loader2 className="size-3 shrink-0 animate-spin text-[var(--ink-muted)]" />}
      </div>

      {/* Results */}
      <div
        ref={listRef}
        className="scroll-fade-bottom max-h-[268px] scroll-py-1 overflow-y-auto p-1 pb-2"
      >
        {onPickFolder && !hasWorkspace && (category === 'all' || category === 'file') && (
          <div className="mb-1 flex items-center justify-between rounded-lg bg-[var(--bg-subtle)]/70 px-3 py-2 text-caption text-[var(--ink-secondary)]">
            <span>{tr('composer.mention.bindWorkspaceHint')}</span>
            <button
              type="button"
              onMouseDown={(e) => {
                e.preventDefault()
                onPickFolder()
              }}
              className="studio-press studio-primary ml-2 shrink-0 rounded-md px-2 py-0.5 text-micro font-medium"
            >
              {tr('composer.mention.pickFolder')}
            </button>
          </div>
        )}

        {items.length === 0 ? (
          <div className="py-6 text-center text-caption text-[var(--ink-muted)]">
            {category === 'member' ? tr('req.groupChat.mentionEmpty') : tr('composer.mention.empty')}
          </div>
        ) : (
          items.map((item, idx) => {
            const active = idx === selectedIndex
            return (
              <button
                key={item.key}
                data-idx={idx}
                type="button"
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(e) => {
                  e.preventDefault()
                  onSelect(item)
                }}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                  active ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]'
                }`}
              >
                <span
                  className={`flex size-6 shrink-0 items-center justify-center rounded-md ${
                    active ? 'bg-[var(--accent-soft)]' : 'bg-[var(--bg-subtle)]'
                  }`}
                >
                  {'mention' in item
                    ? iconFor(item.mention.kind, active)
                    : item.kind === 'bot'
                      ? <Bot className="size-3.5" />
                      : <span className="text-micro font-medium">{item.initial}</span>}
                </span>
                <div className="min-w-0 flex-1">
                  <div
                    className={`truncate text-caption font-medium ${
                      active ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-primary)]'
                    }`}
                  >
                    {'mention' in item ? `@${item.mention.label}` : item.displayName}
                  </div>
                  {item.subtitle && (
                    <div className="truncate text-micro text-[var(--ink-muted)]">
                      {item.subtitle}
                    </div>
                  )}
                </div>
                <span
                  className={`shrink-0 rounded-md px-1.5 py-0.5 text-micro font-medium ${
                    active
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                      : 'bg-[var(--bg-subtle)] text-[var(--ink-muted)]'
                  }`}
                >
                  {'mention' in item
                    ? item.badge
                    : item.kind === 'bot' ? `@${item.handle}` : tr('req.groupChat.memberFallback')}
                </span>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}
