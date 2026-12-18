import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AppWindow,
  ArrowLeft,
  ArrowUpRight,
  Bell,
  CircleUserRound,
  Cpu,
  Database,
  Keyboard,
  Puzzle,
  MessageSquare,
  Monitor,
  UserRound,
  RefreshCw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Terminal as TerminalIcon,
  X
} from 'lucide-react'
import type { Requirement } from '@tboat/protocol'
import type {
  AgentAccountsState,
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentProvider,
  AgentMcpServer,
  AgentModelCatalog,
  AiProviderStatus,
  AppSettings,
  AvailableSkillItem,
  OpenInAppInfo,
  SubagentWorkspaceMode,
  TboatAuthState,
  TboatConnectorStatus,
  TboatDesktopUpdateStatus,
  TboatInstalledAgentInfo,
  TboatMcpEnv,
  UpdateAppSettingsPatch
} from '../../shared/types'
import { t as translate, useI18n } from '../i18n'
import type { SettingsKey } from '../i18n/locales/settings'
import {
  StudioGroupCard,
  StudioSectionHeader,
  StudioSelect,
  StudioSettingRow,
  StudioSwitch
} from './StudioControls'
import { InkPainting } from './InkPainting'
import { useToast } from './Toast'
import { AppearanceTab, GeneralTab, NotificationsTab } from './settings/GeneralAppearanceTabs'
import { ChatTab, EnginesTab, SkillsTab } from './settings/AgentChatTabs'
import { ComputerUseTab } from './settings/ComputerUseTab'
import { ProfileTab } from './settings/ProfileTab'
import { ProvidersTab } from './settings/ProvidersTab'
import { ShortcutsTab, SystemTab, TerminalTab } from './settings/TerminalSystemTabs'

export type SettingsTabId =
  | 'profile'
  | 'general'
  | 'appearance'
  | 'notifications'
  | 'providers'
  | 'chat'
  | 'engines'
  | 'skills'
  | 'computer'
  | 'terminal'
  | 'shortcuts'
  | 'system'

export interface SettingsModalProps {
  open: boolean
  nativeScope?: string
  isMac: boolean
  coveredByOverlay: boolean
  defaultEngineLabel: string
  target: { tab: SettingsTabId; provider?: AgentKind }
  onClose: () => void
  settings: AppSettings
  onUpdateSettings: (patch: UpdateAppSettingsPatch) => Promise<void>
  onResetSettings: () => Promise<void>
  openInApps: OpenInAppInfo[]
  providers: AiProviderStatus[]
  accountsState?: AgentAccountsState | null
  detectedAgents: TboatInstalledAgentInfo[]
  modelCatalog: Partial<Record<AgentKind, AgentModelCatalog>>
  capabilities: Partial<Record<AgentKind, AgentCapabilitiesSnapshot>>
  availableSkills: AvailableSkillItem[]
  mcpServers?: AgentMcpServer[]
  authState: TboatAuthState | null
  connectorStatus: TboatConnectorStatus | null
  desktopUpdateStatus?: TboatDesktopUpdateStatus | null
  onCheckForUpdates?: () => Promise<TboatDesktopUpdateStatus | null>
  isEnterpriseSpace: boolean
  onSelectAccount?: (provider: AgentProvider, accountId: string) => Promise<void>
  onToggleProvider: (agentType: AgentKind, enabled: boolean) => Promise<void>
  onRefreshProviders: (agentType?: AgentKind) => Promise<void>
  onRefreshCatalog: () => Promise<boolean>
  onRefreshSkills: () => Promise<void>
  onSyncEnterpriseSkills: () => Promise<void>
  onOpenRequirement?: (req: Requirement, stageId?: string) => void
  onOpenEnterpriseModal: () => void
}

interface NavItemDef {
  id: SettingsTabId
  labelKey: SettingsKey
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>
}

const NAV_GROUPS: Array<{ titleKey: SettingsKey; items: NavItemDef[] }> = [
  {
    titleKey: 'settings.nav.group.agents',
    items: [
      { id: 'providers', labelKey: 'settings.nav.providers.label', icon: UserRound },
      { id: 'engines', labelKey: 'settings.nav.engines.label', icon: Cpu },
      { id: 'skills', labelKey: 'settings.nav.skills.label', icon: Puzzle },
      { id: 'computer', labelKey: 'settings.nav.computer.label', icon: AppWindow }
    ]
  },
  {
    titleKey: 'settings.nav.group.workspace',
    items: [
      { id: 'profile', labelKey: 'settings.nav.profile.label', icon: CircleUserRound },
      { id: 'general', labelKey: 'settings.nav.general.label', icon: SlidersHorizontal },
      { id: 'appearance', labelKey: 'settings.nav.appearance.label', icon: Monitor },
      { id: 'notifications', labelKey: 'settings.nav.notifications.label', icon: Bell },
      { id: 'chat', labelKey: 'settings.nav.chat.label', icon: MessageSquare }
    ]
  },
  {
    titleKey: 'settings.nav.group.system',
    items: [
      { id: 'terminal', labelKey: 'settings.nav.terminal.label', icon: TerminalIcon },
      { id: 'shortcuts', labelKey: 'settings.nav.shortcuts.label', icon: Keyboard },
      { id: 'system', labelKey: 'settings.nav.system.label', icon: Database }
    ]
  }
]

const ALL_NAV_ITEMS = NAV_GROUPS.flatMap((g) => g.items)

interface SearchEntryDef {
  id: string
  enterpriseOnly?: boolean
  tab: SettingsTabId
  tabLabelKey: SettingsKey
  titleKey: SettingsKey
  descriptionKey: SettingsKey
  keywordsKey: SettingsKey
}

const SETTINGS_SEARCH_INDEX: SearchEntryDef[] = [
  {
    id: 'profile',
    tab: 'profile',
    tabLabelKey: 'settings.nav.profile.label',
    titleKey: 'settings.nav.profile.label',
    descriptionKey: 'settings.profile.description',
    keywordsKey: 'settings.profile.keywords'
  },
  // General
  {
    id: 'language',
    tab: 'general',
    tabLabelKey: 'settings.nav.general.label',
    titleKey: 'settings.search.language.title',
    descriptionKey: 'settings.search.language.desc',
    keywordsKey: 'settings.search.language.keywords'
  },
  {
    id: 'openIn',
    tab: 'general',
    tabLabelKey: 'settings.nav.general.label',
    titleKey: 'settings.search.openIn.title',
    descriptionKey: 'settings.search.openIn.desc',
    keywordsKey: 'settings.search.openIn.keywords'
  },
  {
    id: 'zoom',
    tab: 'general',
    tabLabelKey: 'settings.nav.general.label',
    titleKey: 'settings.search.zoom.title',
    descriptionKey: 'settings.search.zoom.desc',
    keywordsKey: 'settings.search.zoom.keywords'
  },
  {
    id: 'closeToTray',
    tab: 'general',
    tabLabelKey: 'settings.nav.general.label',
    titleKey: 'settings.search.closeToTray.title',
    descriptionKey: 'settings.search.closeToTray.desc',
    keywordsKey: 'settings.search.closeToTray.keywords'
  },
  {
    id: 'trayIcon',
    tab: 'general',
    tabLabelKey: 'settings.nav.general.label',
    titleKey: 'settings.search.trayIcon.title',
    descriptionKey: 'settings.search.trayIcon.desc',
    keywordsKey: 'settings.search.trayIcon.keywords'
  },
  {
    id: 'restoreSession',
    tab: 'general',
    tabLabelKey: 'settings.nav.general.label',
    titleKey: 'settings.search.restoreSession.title',
    descriptionKey: 'settings.search.restoreSession.desc',
    keywordsKey: 'settings.search.restoreSession.keywords'
  },
  // Appearance
  {
    id: 'theme',
    tab: 'appearance',
    tabLabelKey: 'settings.nav.appearance.label',
    titleKey: 'settings.search.theme.title',
    descriptionKey: 'settings.search.theme.desc',
    keywordsKey: 'settings.search.theme.keywords'
  },
  {
    id: 'fontSize',
    tab: 'appearance',
    tabLabelKey: 'settings.nav.appearance.label',
    titleKey: 'settings.search.fontSize.title',
    descriptionKey: 'settings.search.fontSize.desc',
    keywordsKey: 'settings.search.fontSize.keywords'
  },
  {
    id: 'density',
    tab: 'appearance',
    tabLabelKey: 'settings.nav.appearance.label',
    titleKey: 'settings.search.density.title',
    descriptionKey: 'settings.search.density.desc',
    keywordsKey: 'settings.search.density.keywords'
  },
  {
    id: 'codeFont',
    tab: 'appearance',
    tabLabelKey: 'settings.nav.appearance.label',
    titleKey: 'settings.search.codeFont.title',
    descriptionKey: 'settings.search.codeFont.desc',
    keywordsKey: 'settings.search.codeFont.keywords'
  },
  {
    id: 'chatWidth',
    tab: 'appearance',
    tabLabelKey: 'settings.nav.appearance.label',
    titleKey: 'settings.search.chatWidth.title',
    descriptionKey: 'settings.search.chatWidth.desc',
    keywordsKey: 'settings.search.chatWidth.keywords'
  },
  // Notifications
  {
    id: 'notifications',
    tab: 'notifications',
    tabLabelKey: 'settings.nav.notifications.label',
    titleKey: 'settings.search.notifications.title',
    descriptionKey: 'settings.search.notifications.desc',
    keywordsKey: 'settings.search.notifications.keywords'
  },
  {
    id: 'sound',
    tab: 'notifications',
    tabLabelKey: 'settings.nav.notifications.label',
    titleKey: 'settings.search.sound.title',
    descriptionKey: 'settings.search.sound.desc',
    keywordsKey: 'settings.search.sound.keywords'
  },
  {
    id: 'dockBadge',
    tab: 'notifications',
    tabLabelKey: 'settings.nav.notifications.label',
    titleKey: 'settings.search.dockBadge.title',
    descriptionKey: 'settings.search.dockBadge.desc',
    keywordsKey: 'settings.search.dockBadge.keywords'
  },
  {
    id: 'testNotification',
    tab: 'notifications',
    tabLabelKey: 'settings.nav.notifications.label',
    titleKey: 'settings.search.testNotification.title',
    descriptionKey: 'settings.search.testNotification.desc',
    keywordsKey: 'settings.search.testNotification.keywords'
  },
  // Chat
  {
    id: 'sendKey',
    tab: 'chat',
    tabLabelKey: 'settings.nav.chat.label',
    titleKey: 'settings.search.sendKey.title',
    descriptionKey: 'settings.search.sendKey.desc',
    keywordsKey: 'settings.search.sendKey.keywords'
  },
  {
    id: 'autoTitle',
    tab: 'chat',
    tabLabelKey: 'settings.nav.chat.label',
    titleKey: 'settings.search.autoTitle.title',
    descriptionKey: 'settings.search.autoTitle.desc',
    keywordsKey: 'settings.search.autoTitle.keywords'
  },
  {
    id: 'expandDefaults',
    tab: 'chat',
    tabLabelKey: 'settings.nav.chat.label',
    titleKey: 'settings.search.expandDefaults.title',
    descriptionKey: 'settings.search.expandDefaults.desc',
    keywordsKey: 'settings.search.expandDefaults.keywords'
  },
  {
    id: 'usageMetrics',
    tab: 'chat',
    tabLabelKey: 'settings.nav.chat.label',
    titleKey: 'settings.search.usageMetrics.title',
    descriptionKey: 'settings.search.usageMetrics.desc',
    keywordsKey: 'settings.search.usageMetrics.keywords'
  },
  {
    id: 'autoScroll',
    tab: 'chat',
    tabLabelKey: 'settings.nav.chat.label',
    titleKey: 'settings.search.autoScroll.title',
    descriptionKey: 'settings.search.autoScroll.desc',
    keywordsKey: 'settings.search.autoScroll.keywords'
  },
  {
    id: 'globalInstructions',
    tab: 'chat',
    tabLabelKey: 'settings.nav.chat.label',
    titleKey: 'settings.search.globalInstructions.title',
    descriptionKey: 'settings.search.globalInstructions.desc',
    keywordsKey: 'settings.search.globalInstructions.keywords'
  },
  // Providers
  {
    id: 'providers',
    tab: 'providers',
    tabLabelKey: 'settings.nav.providers.label',
    titleKey: 'settings.search.providers.title',
    descriptionKey: 'settings.search.providers.desc',
    keywordsKey: 'settings.search.providers.keywords'
  },
  {
    id: 'providerSetup',
    tab: 'providers',
    tabLabelKey: 'settings.nav.providers.label',
    titleKey: 'settings.search.providerSetup.title',
    descriptionKey: 'settings.search.providerSetup.desc',
    keywordsKey: 'settings.search.providerSetup.keywords'
  },
  {
    id: 'accountSwitching',
    tab: 'providers',
    tabLabelKey: 'settings.nav.providers.label',
    titleKey: 'settings.search.accounts.title',
    descriptionKey: 'settings.search.accounts.desc',
    keywordsKey: 'settings.search.accounts.keywords'
  },
  // Engines
  {
    id: 'engineModels',
    tab: 'engines',
    tabLabelKey: 'settings.nav.engines.label',
    titleKey: 'settings.search.engineModels.title',
    descriptionKey: 'settings.search.engineModels.desc',
    keywordsKey: 'settings.search.engineModels.keywords'
  },
  {
    id: 'permissionTier',
    tab: 'engines',
    tabLabelKey: 'settings.nav.engines.label',
    titleKey: 'settings.search.permissionTier.title',
    descriptionKey: 'settings.search.permissionTier.desc',
    keywordsKey: 'settings.search.permissionTier.keywords'
  },
  {
    id: 'binaryOverride',
    tab: 'engines',
    tabLabelKey: 'settings.nav.engines.label',
    titleKey: 'settings.search.binaryOverride.title',
    descriptionKey: 'settings.search.binaryOverride.desc',
    keywordsKey: 'settings.search.binaryOverride.keywords'
  },
  {
    id: 'extraEnv',
    tab: 'engines',
    tabLabelKey: 'settings.nav.engines.label',
    titleKey: 'settings.search.extraEnv.title',
    descriptionKey: 'settings.search.extraEnv.desc',
    keywordsKey: 'settings.search.extraEnv.keywords'
  },
  // Skills
  {
    id: 'mcpGateway',
    enterpriseOnly: true,
    tab: 'skills',
    tabLabelKey: 'settings.nav.skills.label',
    titleKey: 'settings.search.mcpGateway.title',
    descriptionKey: 'settings.search.mcpGateway.desc',
    keywordsKey: 'settings.search.mcpGateway.keywords'
  },
  {
    id: 'skillsLibrary',
    tab: 'skills',
    tabLabelKey: 'settings.nav.skills.label',
    titleKey: 'settings.search.skillsLibrary.title',
    descriptionKey: 'settings.search.skillsLibrary.desc',
    keywordsKey: 'settings.search.skillsLibrary.keywords'
  },
  // Computer Use
  {
    id: 'computerUse',
    tab: 'computer',
    tabLabelKey: 'settings.nav.computer.label',
    titleKey: 'settings.nav.computer.label',
    descriptionKey: 'settings.search.computer.desc',
    keywordsKey: 'settings.search.computer.keywords'
  },
  // Terminal
  {
    id: 'shell',
    tab: 'terminal',
    tabLabelKey: 'settings.nav.terminal.label',
    titleKey: 'settings.search.shell.title',
    descriptionKey: 'settings.search.shell.desc',
    keywordsKey: 'settings.search.shell.keywords'
  },
  {
    id: 'terminalTheme',
    tab: 'terminal',
    tabLabelKey: 'settings.nav.terminal.label',
    titleKey: 'settings.search.terminalTheme.title',
    descriptionKey: 'settings.search.terminalTheme.desc',
    keywordsKey: 'settings.search.terminalTheme.keywords'
  },
  {
    id: 'terminalFont',
    tab: 'terminal',
    tabLabelKey: 'settings.nav.terminal.label',
    titleKey: 'settings.search.terminalFont.title',
    descriptionKey: 'settings.search.terminalFont.desc',
    keywordsKey: 'settings.search.terminalFont.keywords'
  },
  // Shortcuts
  {
    id: 'shortcuts',
    tab: 'shortcuts',
    tabLabelKey: 'settings.nav.shortcuts.label',
    titleKey: 'settings.search.shortcuts.title',
    descriptionKey: 'settings.search.shortcuts.desc',
    keywordsKey: 'settings.search.shortcuts.keywords'
  },
  // System
  {
    id: 'enterprise',
    tab: 'system',
    tabLabelKey: 'settings.nav.system.label',
    titleKey: 'settings.search.enterprise.title',
    descriptionKey: 'settings.search.enterprise.desc',
    keywordsKey: 'settings.search.enterprise.keywords'
  },
  {
    id: 'storage',
    tab: 'system',
    tabLabelKey: 'settings.nav.system.label',
    titleKey: 'settings.search.storage.title',
    descriptionKey: 'settings.search.storage.desc',
    keywordsKey: 'settings.search.storage.keywords'
  },
  {
    id: 'exportReset',
    tab: 'system',
    tabLabelKey: 'settings.nav.system.label',
    titleKey: 'settings.search.exportReset.title',
    descriptionKey: 'settings.search.exportReset.desc',
    keywordsKey: 'settings.search.exportReset.keywords'
  },
  {
    id: 'about',
    tab: 'system',
    tabLabelKey: 'settings.nav.system.label',
    titleKey: 'settings.search.about.title',
    descriptionKey: 'settings.search.about.desc',
    keywordsKey: 'settings.search.about.keywords'
  }
]

const SUBAGENT_CONCURRENT_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8] as const
const SUBAGENT_TOTAL_SPAWN_PRESETS = [5, 10, 20, 50] as const

function SubagentsSettingsSection({
  settings,
  onUpdateSettings
}: {
  settings: AppSettings
  onUpdateSettings: (patch: UpdateAppSettingsPatch) => Promise<void>
}): React.JSX.Element {
  const zh = useI18n().locale.startsWith('zh')
  const maxDepth = settings.subagentMaxDepth === 2 ? 2 : 1
  const maxConcurrent = Math.max(1, Math.min(8, Math.round(settings.subagentMaxConcurrent || 4)))
  const maxTotalSpawns = Math.max(1, Math.min(50, Math.round(settings.subagentMaxTotalSpawns || 20)))
  const defaultWorkspace: SubagentWorkspaceMode =
    settings.subagentDefaultWorkspace === 'worktree' ? 'worktree' : 'shared'
  const allowApproveOnce = Boolean(settings.subagentAllowCoordinatorApproveOnce)

  const totalSpawnChoices = useMemo(() => {
    const set = new Set<number>(SUBAGENT_TOTAL_SPAWN_PRESETS)
    set.add(maxTotalSpawns)
    return Array.from(set).sort((a, b) => a - b)
  }, [maxTotalSpawns])

  return (
    <div className="mt-2">
      <StudioSectionHeader
        title={zh ? '子 Agent' : 'Subagents'}
        subtitle={
          zh
            ? '配置跨引擎子 Agent 编排的嵌套深度、并发配额、默认工作区与父级审批策略。'
            : 'Configure nesting depth, concurrency limits, default workspace isolation, and parent approval policy for subagents.'
        }
      />
      <StudioGroupCard>
        <StudioSettingRow
          title={zh ? '最大嵌套深度' : 'Maximum nesting depth'}
          description={
            zh
              ? '控制子 Agent 是否允许继续拉起下一级子 Agent。'
              : 'Controls whether subagents may spawn nested child subagents.'
          }
          control={
            <StudioSelect
              className="w-[216px]"
              ariaLabel={zh ? '最大嵌套深度' : 'Maximum nesting depth'}
              value={String(maxDepth)}
              options={[
                {
                  value: '1',
                  label: zh ? '1 级（仅一级子 Agent）' : '1 (direct subagents only)'
                },
                {
                  value: '2',
                  label: zh ? '2 级（允许两级嵌套）' : '2 (allow depth-2 nesting)'
                }
              ]}
              onChange={(v) => void onUpdateSettings({ subagentMaxDepth: Number(v) })}
            />
          }
        />

        <StudioSettingRow
          title={zh ? '最大并发数' : 'Max concurrent subagents'}
          description={
            zh
              ? '单个会话同时运行中的子 Agent 数量上限（1–8，默认 4）。'
              : 'Maximum number of subagents running simultaneously per session (1–8, default 4).'
          }
          control={
            <StudioSelect
              className="w-[216px]"
              ariaLabel={zh ? '最大并发数' : 'Max concurrent subagents'}
              value={String(maxConcurrent)}
              options={SUBAGENT_CONCURRENT_OPTIONS.map((n) => ({
                value: String(n),
                label: n === 4 ? (zh ? '4（默认）' : '4 (default)') : String(n)
              }))}
              onChange={(v) => void onUpdateSettings({ subagentMaxConcurrent: Number(v) })}
            />
          }
        />

        <StudioSettingRow
          title={zh ? '单会话总启动上限' : 'Max total spawns per session'}
          description={
            zh
              ? '限制单个会话累计创建的子 Agent 总数，防止无限循环（默认 20）。'
              : 'Cap total subagents spawned within a single session to prevent runaway loops (default 20).'
          }
          control={
            <StudioSelect
              className="w-[216px]"
              ariaLabel={zh ? '单会话总启动上限' : 'Max total spawns per session'}
              value={String(maxTotalSpawns)}
              options={totalSpawnChoices.map((n) => ({
                value: String(n),
                label: n === 20 ? (zh ? '20（默认）' : '20 (default)') : String(n)
              }))}
              onChange={(v) => void onUpdateSettings({ subagentMaxTotalSpawns: Number(v) })}
            />
          }
        />

        <StudioSettingRow
          title={zh ? '默认工作区模式' : 'Default workspace mode'}
          description={
            zh
              ? '未显式指定时，子 Agent 默认共享当前工作区或在独立 Git Worktree 中隔离执行。'
              : 'Whether spawned subagents share the active workspace or run in an isolated Git worktree by default.'
          }
          control={
            <StudioSelect
              className="w-[216px]"
              ariaLabel={zh ? '默认工作区模式' : 'Default workspace mode'}
              value={defaultWorkspace}
              options={[
                {
                  value: 'shared',
                  label: zh ? '共享当前工作区' : 'Shared workspace'
                },
                {
                  value: 'worktree',
                  label: zh ? '独立 Git Worktree' : 'Isolated Git worktree'
                }
              ]}
              onChange={(v) =>
                void onUpdateSettings({ subagentDefaultWorkspace: v as SubagentWorkspaceMode })
              }
            />
          }
        />

        <StudioSettingRow
          align="start"
          title={zh ? '允许父 Agent 单次放行子审批' : 'Allow parent single-use approval'}
          description={
            <div className="space-y-1.5">
              <p>
                {zh
                  ? '允许父 Agent 单次放行子 Agent 权限请求，绝不写入永久规则、与人工审批竞争先答先得。'
                  : 'Allow the parent agent to approve a subagent permission request once. Never persists permanent rules and races first-wins with human approval.'}
              </p>
              {allowApproveOnce && (
                <p className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-micro text-amber-700 dark:text-amber-300">
                  <ShieldAlert strokeWidth={1.6} className="size-3 shrink-0" />
                  <span>
                    {zh
                      ? '已开启：父 Agent 可在无人确认时单次放行子任务权限（默认关闭）'
                      : 'Enabled: parent agent may approve single subagent tool calls without human input (off by default)'}
                  </span>
                </p>
              )}
            </div>
          }
          control={
            <StudioSwitch
              checked={allowApproveOnce}
              ariaLabel={zh ? '允许父 Agent 单次放行子审批' : 'Allow parent single-use approval'}
              onChange={(checked) =>
                void onUpdateSettings({ subagentAllowCoordinatorApproveOnce: checked })
              }
            />
          }
        />
      </StudioGroupCard>
    </div>
  )
}

export function SettingsModal({
  open,
  nativeScope,
  isMac,
  coveredByOverlay,
  defaultEngineLabel,
  target,
  onClose,
  settings,
  onUpdateSettings,
  onResetSettings,
  openInApps,
  providers,
  accountsState,
  detectedAgents,
  modelCatalog,
  capabilities,
  availableSkills,
  mcpServers = [],
  authState,
  connectorStatus,
  desktopUpdateStatus,
  onCheckForUpdates,
  isEnterpriseSpace,
  onSelectAccount,
  onToggleProvider,
  onRefreshProviders,
  onRefreshCatalog,
  onRefreshSkills,
  onSyncEnterpriseSkills,
  onOpenRequirement,
  onOpenEnterpriseModal
}: SettingsModalProps): React.JSX.Element | null {
  const { t, locale } = useI18n()
  const toast = useToast()
  const [tab, setTab] = useState<SettingsTabId>(target.tab)
  const [searchQuery, setSearchQuery] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [mcpEnv, setMcpEnv] = useState<TboatMcpEnv | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (open) {
      setTab(target.tab)
      setSearchQuery('')
    }
  }, [open, target])

  useEffect(() => {
    if (!open || coveredByOverlay) return
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      } else if (e.key === 'Escape') {
        if (document.activeElement === searchInputRef.current && searchQuery) {
          e.preventDefault()
          setSearchQuery('')
          return
        }
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, coveredByOverlay, onClose, searchQuery])

  useEffect(() => {
    if (open && isEnterpriseSpace) {
      void window.tboat?.enterprise
        .getMcpEnv()
        .then((env) => setMcpEnv(env || null))
        .catch(() => {})
    } else {
      setMcpEnv(null)
    }
  }, [open, isEnterpriseSpace])

  const searchResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return []
    const baseHits = SETTINGS_SEARCH_INDEX.filter((item) => {
      if (item.enterpriseOnly && !isEnterpriseSpace) return false
      const haystack = [
        t(item.tabLabelKey),
        translate(item.tabLabelKey, undefined, 'en'),
        translate(item.tabLabelKey, undefined, 'zh-CN'),
        t(item.titleKey),
        translate(item.titleKey, undefined, 'en'),
        translate(item.titleKey, undefined, 'zh-CN'),
        t(item.descriptionKey),
        translate(item.descriptionKey, undefined, 'en'),
        translate(item.descriptionKey, undefined, 'zh-CN'),
        t(item.keywordsKey),
        translate(item.keywordsKey, undefined, 'en'),
        translate(item.keywordsKey, undefined, 'zh-CN')
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(q)
    }).map((item) => ({
      id: item.id,
      tab: item.tab,
      tabLabel: t(item.tabLabelKey),
      title: t(item.titleKey),
      description: t(item.descriptionKey)
    }))
    const subagentHaystack =
      'subagent subagents 子 agent 嵌套深度 max depth concurrent 并发 spawns 上限 worktree 隔离 approve once 单次放行 审批 orca'
    if (subagentHaystack.includes(q)) {
      const zh = locale.startsWith('zh')
      baseHits.push({
        id: 'subagents',
        tab: 'engines',
        tabLabel: t('settings.nav.engines.label'),
        title: zh ? '子 Agent 编排设置' : 'Subagents orchestration',
        description: zh
          ? '嵌套深度、最大并发、总启动上限、默认工作区与父级单次放行审批'
          : 'Nesting depth, max concurrency, spawn limit, default workspace, and parent single-use approval'
      })
    }
    return baseHits
  }, [searchQuery, t, locale, isEnterpriseSpace])

  if (!open) return null

  const activeNav = ALL_NAV_ITEMS.find((item) => item.id === tab) || ALL_NAV_ITEMS[0]
  const isSearching = searchQuery.trim().length > 0
  const connectedProviders = providers.filter((provider) =>
    provider.enabled && provider.authStatus === 'authenticated'
  ).length

  return (
    <section aria-label={t('settings.modal.title')} className="flex min-w-0 flex-1 overflow-hidden">
      <aside className="settings-navigation flex w-[var(--chrome-sidebar-w)] shrink-0 flex-col overflow-x-hidden bg-[var(--bg-rail)] select-none">
        <div
          className={`titlebar-drag flex h-[var(--chrome-header-h)] shrink-0 items-center gap-2.5 pr-3 ${
            isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-3.5'
          }`}
        >
          <span className="font-display text-title-sm font-semibold tracking-[-0.03em] text-[var(--ink-primary)]">
            {t('settings.modal.title')}
          </span>
        </div>
        <div className="space-y-2.5 px-2.5 pt-2 pb-4">
          <button
            type="button"
            onClick={onClose}
            className="studio-action h-8 w-full justify-start gap-2 px-2.5 text-body-sm font-medium"
          >
            <ArrowLeft className="size-3.5 shrink-0" strokeWidth={1.5} />
            <span className="truncate">{t('settings.modal.back')}</span>
          </button>
          <div className="studio-control flex h-8 items-center gap-2 rounded-lg px-2.5 focus-within:border-[var(--border-strong)]">
            <Search className="size-3.5 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.5} />
            <input
              ref={searchInputRef}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label={t('settings.modal.searchPlaceholder')}
              placeholder={t('settings.modal.searchPlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-caption text-[var(--ink-primary)] outline-none placeholder:text-[var(--ink-muted)]"
            />
            {searchQuery ? (
              <button
                type="button"
                aria-label={t('settings.modal.clearSearch')}
                onClick={() => {
                  setSearchQuery('')
                  searchInputRef.current?.focus()
                }}
                className="rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              >
                <X className="size-3" strokeWidth={1.5} />
              </button>
            ) : (
              <kbd className="studio-kbd">{isMac ? '⌘F' : 'Ctrl F'}</kbd>
            )}
          </div>
        </div>

        <nav className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2.5 pb-3">
          {NAV_GROUPS.map((group) => (
            <div key={group.titleKey} className="space-y-0.5">
              <div className="px-2 pb-1 text-micro font-medium text-[var(--ink-muted)]">
                {t(group.titleKey)}
              </div>
              {group.items.map((item) => {
                const Icon = item.icon
                const active = !isSearching && tab === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => {
                      setTab(item.id)
                      setSearchQuery('')
                    }}
                    className={`flex h-8 w-full items-center gap-2 rounded-lg border border-transparent px-2.5 text-left text-body-sm transition-colors ${
                      active
                        ? 'studio-nav-active font-medium text-[var(--accent-ink)]'
                        : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    <Icon
                      strokeWidth={1.5}
                      className={`size-3.5 shrink-0 ${
                        active ? 'text-[var(--accent-ink)]' : 'text-[var(--ink-muted)]'
                      }`}
                    />
                    <span className="min-w-0 flex-1 truncate">{t(item.labelKey)}</span>
                    {item.id === 'providers' && connectedProviders > 0 && (
                      <span
                        title={t('settings.modal.connectedProviders', { count: connectedProviders })}
                        className={`inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-micro font-medium tabular-nums ${
                          active
                            ? 'bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                            : 'bg-[var(--bg-subtle)] text-[var(--ink-muted)]'
                        }`}
                      >
                        {connectedProviders}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          ))}
      </nav>
      </aside>

      <div className="tboat-settings-main flex min-w-0 flex-1 flex-col bg-[var(--bg-canvas)]">
        <header className="settings-page-header titlebar-drag flex shrink-0 items-center justify-between gap-4">
          <InkPainting layout="header" />
          <h1 className="font-display text-body font-semibold tracking-[-0.02em] text-[var(--ink-primary)]">
            {isSearching
              ? t('settings.modal.searchResultsTitle', { count: searchResults.length })
              : t(activeNav.labelKey)}
          </h1>
          <div className="titlebar-no-drag flex items-center gap-1.5">
            {!isSearching && tab === 'providers' && (
              <button
                type="button"
                disabled={refreshing}
                onClick={async () => {
                  setRefreshing(true)
                  try {
                    await onRefreshProviders()
                    if (!(await onRefreshCatalog())) return
                    toast.push({ kind: 'success', title: t('settings.modal.recheckAllToast') })
                  } finally {
                    setRefreshing(false)
                  }
                }}
                className="studio-action"
              >
                <RefreshCw strokeWidth={1.5} className={`size-3 ${refreshing ? 'animate-spin' : ''}`} />
                <span>{t('settings.modal.recheckAllBtn')}</span>
              </button>
            )}
            {!isSearching && tab === 'engines' && (
              <button
                type="button"
                disabled={refreshing}
                onClick={async () => {
                  setRefreshing(true)
                  try {
                    if (!(await onRefreshCatalog())) return
                    toast.push({ kind: 'success', title: t('settings.modal.refreshCatalogToast') })
                  } finally {
                    setRefreshing(false)
                  }
                }}
                className="studio-action"
              >
                <RefreshCw strokeWidth={1.5} className={`size-3 ${refreshing ? 'animate-spin' : ''}`} />
                <span>{t('settings.modal.refreshCatalogBtn')}</span>
              </button>
            )}
            <button
              type="button"
              aria-label={t('settings.modal.closeAria')}
              onClick={onClose}
              className="flex size-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="size-4" strokeWidth={1.5} />
            </button>
          </div>
        </header>

        <div key={isSearching ? 'search' : tab} className="min-h-0 flex-1 overflow-y-auto">
          <div className="settings-page mx-auto w-full px-8 pt-6 pb-16">
            {isSearching ? (
              searchResults.length === 0 ? (
                <div className="py-16 text-center text-caption text-[var(--ink-muted)]">
                  {t('settings.modal.searchEmpty', { query: searchQuery })}
                </div>
              ) : (
                <StudioGroupCard>
                  {searchResults.map((hit) => (
                    <button
                      key={`${hit.tab}-${hit.id}`}
                      type="button"
                      onClick={() => {
                        setTab(hit.tab)
                        setSearchQuery('')
                      }}
                      className="group flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition hover:bg-[var(--bg-hover)]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-body-sm font-medium text-[var(--ink-primary)]">
                            {hit.title}
                          </span>
                          <span className="rounded-md bg-[var(--bg-subtle)] px-1.5 py-0.5 text-micro text-[var(--ink-muted)]">
                            {hit.tabLabel}
                          </span>
                        </div>
                        <div className="mt-0.5 text-caption text-[var(--ink-muted)]">
                          {hit.description}
                        </div>
                      </div>
                      <ArrowUpRight strokeWidth={1.5} className="size-3.5 shrink-0 text-[var(--ink-muted)] transition group-hover:text-[var(--ink-primary)]" />
                    </button>
                  ))}
                </StudioGroupCard>
              )
            ) : (
              <>
                {tab === 'profile' && (
                  <ProfileTab
                    authState={authState}
                    onOpenEnterprise={onOpenEnterpriseModal}
                    onOpenRequirement={onOpenRequirement}
                  />
                )}
                {tab === 'general' && (
                  <GeneralTab
                    settings={settings}
                    onUpdateSettings={onUpdateSettings}
                    openInApps={openInApps}
                    defaultEngineLabel={defaultEngineLabel}
                    onOpenEngines={() => setTab('engines')}
                  />
                )}
                {tab === 'appearance' && (
                  <AppearanceTab settings={settings} onUpdateSettings={onUpdateSettings} />
                )}
                {tab === 'notifications' && (
                  <NotificationsTab settings={settings} onUpdateSettings={onUpdateSettings} />
                )}
                {tab === 'providers' && (
                  <ProvidersTab
                    initialProvider={target.provider}
                    settings={settings}
                    providers={providers}
                    modelCatalog={modelCatalog}
                    accountsState={accountsState}
                    onSelectAccount={onSelectAccount}
                    onUpdateSettings={onUpdateSettings}
                    onToggleProvider={onToggleProvider}
                    onRefreshProviders={onRefreshProviders}
                    onRefreshCatalog={onRefreshCatalog}
                  />
                )}
                {tab === 'chat' && (
                  <ChatTab settings={settings} onUpdateSettings={onUpdateSettings} />
                )}
                {tab === 'engines' && (
                  <>
                    <EnginesTab
                      isEnterpriseSpace={isEnterpriseSpace}
                      settings={settings}
                      onUpdateSettings={onUpdateSettings}
                      detectedAgents={detectedAgents}
                      modelCatalog={modelCatalog}
                      capabilities={capabilities}
                      onRefreshCatalog={onRefreshCatalog}
                      onOpenProvidersTab={() => setTab('providers')}
                    />
                    <SubagentsSettingsSection
                      settings={settings}
                      onUpdateSettings={onUpdateSettings}
                    />
                  </>
                )}
                {tab === 'skills' && (
                  <SkillsTab
                    key={nativeScope}
                    availableSkills={availableSkills}
                    mcpServers={mcpServers}
                    capabilities={capabilities}
                    connectorStatus={connectorStatus}
                    isEnterpriseSpace={isEnterpriseSpace}
                    mcpEnv={mcpEnv}
                    onRefreshSkills={onRefreshSkills}
                    onSyncEnterpriseSkills={onSyncEnterpriseSkills}
                  />
                )}
                {tab === 'computer' && (
                  <ComputerUseTab
                    isMac={isMac}
                    settings={settings}
                    onUpdateSettings={onUpdateSettings}
                  />
                )}
                {tab === 'terminal' && (
                  <TerminalTab settings={settings} onUpdateSettings={onUpdateSettings} />
                )}
                {tab === 'shortcuts' && <ShortcutsTab settings={settings} />}
                {tab === 'system' && (
                  <SystemTab
                    settings={settings}
                    authState={authState}
                    connectorStatus={connectorStatus}
                    desktopUpdateStatus={desktopUpdateStatus}
                    onUpdateSettings={onUpdateSettings}
                    onCheckForUpdates={onCheckForUpdates}
                    onOpenEnterpriseModal={onOpenEnterpriseModal}
                    onResetSettings={onResetSettings}
                  />
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}
