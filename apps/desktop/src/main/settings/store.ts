import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { AGENT_KINDS, DEFAULT_LOCALE, isCustomAgentKind, SUPPORTED_LOCALE_CODES } from '@tboat/protocol'
import { z } from 'zod'
import { agentEnabled, configuredAgents } from '../../shared/agents.js'
import type {
  AppSettings,
  ChatWidthPreference,
  CodeFontPreference,
  FontSizePreference,
  LanguagePreference,
  NotificationSoundPreference,
  PermissionMode,
  QuotaDisplayMode,
  ReasoningEffort,
  SendKeyPreference,
  ServiceTier,
  SkinPreference,
  SubagentWorkspaceMode,
  TerminalCursorStyle,
  TerminalThemePreference,
  ThemePreference,
  UiDensityPreference,
  UpdateAppSettingsPatch
} from '../../shared/types.js'

const VALID_LANGUAGES = new Set<LanguagePreference>(SUPPORTED_LOCALE_CODES)
const VALID_THEMES = new Set<ThemePreference>(['light', 'dark', 'system'])
const VALID_SKINS = new Set<SkinPreference>([
  'shuimo',
  'harbor',
  'iris',
  'coral',
  'rose',
  'terracotta',
  'pine',
  'ink',
  'amber',
  'graphite'
])
const VALID_FONTS = new Set<FontSizePreference>(['sm', 'md', 'lg'])
const VALID_DENSITIES = new Set<UiDensityPreference>(['compact', 'comfortable', 'spacious'])
const VALID_CODE_FONTS = new Set<CodeFontPreference>([
  'system',
  'sf-mono',
  'jetbrains',
  'menlo',
  'fira'
])
const VALID_CHAT_WIDTHS = new Set<ChatWidthPreference>(['standard', 'wide', 'full'])
const VALID_SEND_KEYS = new Set<SendKeyPreference>(['enter', 'cmd_enter'])
const VALID_NOTIFICATION_SOUNDS = new Set<NotificationSoundPreference>(['none', 'subtle', 'glass'])
const VALID_TERMINAL_CURSORS = new Set<TerminalCursorStyle>(['block', 'bar', 'underline'])
const VALID_TERMINAL_THEMES = new Set<TerminalThemePreference>([
  'obsidian',
  'midnight',
  'solarized-dark'
])
const VALID_QUOTA_DISPLAY_MODES = new Set<QuotaDisplayMode>(['used', 'remaining'])
const VALID_SUBAGENT_WORKSPACES = new Set<SubagentWorkspaceMode>(['shared', 'worktree'])
const acpArg = z.string().refine(arg => !arg.includes('\0'))
const customAgent = z.object({
  command: z.string().trim().min(1).refine(command => !/[\0\r\n]/.test(command)),
  args: z.array(acpArg),
  authCheckArgs: z.array(acpArg).min(1).optional()
})
const VALID_MODES = new Set<PermissionMode>(['plan', 'ask', 'accept_edits', 'full_auto'])
const VALID_TIERS = new Set<ServiceTier>(['default', 'priority'])
const VALID_EFFORTS = new Set<ReasoningEffort>(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Bumped when the default appearance changes; persisted alongside settings.json. */
const APPEARANCE_REVISION = 2

export const DEFAULT_APP_SETTINGS: AppSettings = {
  // General
  language: DEFAULT_LOCALE,
  defaultOpenInAppId: 'auto',
  closeToTray: true,
  showTrayIcon: true,
  uiZoomPercent: 100,
  restoreLastSession: true,

  // Appearance
  theme: 'light',
  skin: 'shuimo',
  fontSize: 'md',
  density: 'comfortable',
  codeFontFamily: 'system',
  chatWidth: 'standard',

  // Notifications
  notificationsEnabled: true,
  notifyOnComplete: true,
  notifyOnApproval: true,
  notifyOnError: true,
  notifyOnlyWhenUnfocused: true,
  notifyOnGroupMention: true,
  strongMentionAlertWhenFocused: true,
  notificationSound: 'subtle',
  showDockBadge: true,

  // Chat
  sendKey: 'enter',
  autoTitleSessions: true,
  autoTriageRequirementMentions: true,
  aiWorkflowBroadcastPolicy: 'confirm',
  expandThinkingByDefault: false,
  expandToolsByDefault: false,
  showUsageMetrics: true,
  autoScrollToBottom: true,
  autoCompactEnabled: true,
  autoCompactThresholdPercent: 85,
  globalInstructions: '',

  // Agents
  autoUpdateCodex: false,
  enabledAgents: { codex: true, antigravity: true },
  defaultAgentType: 'codex',
  defaultModelByAgent: {},
  defaultEffortByAgent: {},
  defaultPermissionMode: 'accept_edits',
  defaultServiceTier: 'default',
  agentBinaryOverrides: {},
  agentExtraEnv: {},

  // Computer Use
  computerUseEnabled: process.platform === 'darwin',
  computerUseOverlayEnabled: true,

  // Subagents
  subagentMaxDepth: 1,
  subagentMaxConcurrent: 4,
  subagentMaxTotalSpawns: 20,
  subagentDefaultWorkspace: 'shared',
  subagentAllowCoordinatorApproveOnce: false,

  // Quota
  quotaDisplayMode: 'used',
  showQuotaInStatusBar: true,

  // Terminal
  terminalShell: '',
  terminalFontSize: 12,
  terminalFontFamily: 'sf-mono',
  terminalCursorStyle: 'block',
  terminalCursorBlink: true,
  terminalScrollback: 2000,
  terminalCopyOnSelect: false,
  terminalTheme: 'obsidian',

  // Static Update Checker
  updateCheckEnabled: true,
  updateManifestUrl: ''
}

function cloneSettings(src: AppSettings): AppSettings {
  return {
    ...src,
    enabledAgents: { ...src.enabledAgents },
    customAcpAgents: structuredClone(src.customAcpAgents ?? {}),
    defaultModelByAgent: { ...src.defaultModelByAgent },
    defaultEffortByAgent: { ...src.defaultEffortByAgent },
    agentBinaryOverrides: { ...src.agentBinaryOverrides },
    agentExtraEnv: { ...src.agentExtraEnv }
  }
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
  return Math.max(min, Math.min(max, Math.round(val)))
}

function sanitizeOptionalHttpUrl(raw: string): string {
  const trimmed = raw.trim().slice(0, 512)
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href
    }
  } catch {
    // Reject non-URL / non-http(s) strings safely by falling back to empty (default manifest URL)
  }
  return ''
}

export class SettingsStore {
  private readonly filePath: string
  private settings: AppSettings = cloneSettings(DEFAULT_APP_SETTINGS)
  private initialized = false

  constructor(userDataPath: string) {
    this.filePath = path.join(userDataPath, 'settings.json')
  }

  public async init(): Promise<void> {
    if (this.initialized) return
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<AppSettings> | null
      if (parsed && typeof parsed === 'object') {
        // One-time move to the 水墨 (shuimo) default: profiles still on the former
        // default 'harbor' skin are upgraded once; explicit picks of other skins stay.
        const needsAppearanceMigration =
          (parsed as { appearanceRevision?: unknown }).appearanceRevision !== APPEARANCE_REVISION
        if (needsAppearanceMigration && (!parsed.skin || parsed.skin === 'harbor')) {
          parsed.skin = 'shuimo'
        }
        this.settings = this.mergeSanitized(DEFAULT_APP_SETTINGS, parsed)
        if (needsAppearanceMigration) {
          await this.persist().catch(() => undefined)
        }
      }
    } catch {
      this.settings = cloneSettings(DEFAULT_APP_SETTINGS)
    }
    this.initialized = true
  }

  public getSync(): AppSettings {
    return cloneSettings(this.settings)
  }

  public async get(): Promise<AppSettings> {
    await this.init()
    return this.getSync()
  }

  public async update(patch: UpdateAppSettingsPatch): Promise<AppSettings> {
    await this.init()
    this.settings = this.mergeSanitized(this.settings, patch)
    await this.persist()
    return this.getSync()
  }

  public async reset(): Promise<AppSettings> {
    await this.init()
    this.settings = cloneSettings(DEFAULT_APP_SETTINGS)
    await this.persist()
    return this.getSync()
  }

  private mergeSanitized(base: AppSettings, patch: Partial<AppSettings>): AppSettings {
    const customAcpAgents: AppSettings['customAcpAgents'] = {}
    const enabledAgents = { ...base.enabledAgents }
    for (const [id, input] of Object.entries(patch.customAcpAgents ?? base.customAcpAgents ?? {})) {
      if (!isCustomAgentKind(id)) continue
      const config = customAgent.safeParse(input)
      if (!config.success) continue
      customAcpAgents[id] = config.data
      enabledAgents[id] ??= true
    }
    const removed = Object.keys(enabledAgents).filter(isCustomAgentKind).filter(id => !customAcpAgents[id])
    for (const id of removed) delete enabledAgents[id]
    const kinds = configuredAgents(enabledAgents)
    const next: AppSettings = {
      // General
      language:
        patch.language && VALID_LANGUAGES.has(patch.language) ? patch.language : base.language,
      defaultOpenInAppId:
        typeof patch.defaultOpenInAppId === 'string' && patch.defaultOpenInAppId.trim()
          ? patch.defaultOpenInAppId.trim().slice(0, 64)
          : base.defaultOpenInAppId,
      closeToTray: typeof patch.closeToTray === 'boolean' ? patch.closeToTray : base.closeToTray,
      showTrayIcon: typeof patch.showTrayIcon === 'boolean' ? patch.showTrayIcon : base.showTrayIcon,
      uiZoomPercent: clampInt(patch.uiZoomPercent, 85, 130, base.uiZoomPercent),
      restoreLastSession:
        typeof patch.restoreLastSession === 'boolean'
          ? patch.restoreLastSession
          : base.restoreLastSession,

      // Appearance
      theme: patch.theme && VALID_THEMES.has(patch.theme) ? patch.theme : base.theme,
      skin: patch.skin && VALID_SKINS.has(patch.skin) ? patch.skin : (base.skin ?? 'shuimo'),
      fontSize: patch.fontSize && VALID_FONTS.has(patch.fontSize) ? patch.fontSize : base.fontSize,
      density: patch.density && VALID_DENSITIES.has(patch.density) ? patch.density : base.density,
      codeFontFamily:
        patch.codeFontFamily && VALID_CODE_FONTS.has(patch.codeFontFamily)
          ? patch.codeFontFamily
          : base.codeFontFamily,
      chatWidth:
        patch.chatWidth && VALID_CHAT_WIDTHS.has(patch.chatWidth)
          ? patch.chatWidth
          : base.chatWidth,

      // Notifications
      notificationsEnabled:
        typeof patch.notificationsEnabled === 'boolean'
          ? patch.notificationsEnabled
          : base.notificationsEnabled,
      notifyOnComplete:
        typeof patch.notifyOnComplete === 'boolean'
          ? patch.notifyOnComplete
          : base.notifyOnComplete,
      notifyOnApproval:
        typeof patch.notifyOnApproval === 'boolean'
          ? patch.notifyOnApproval
          : base.notifyOnApproval,
      notifyOnError:
        typeof patch.notifyOnError === 'boolean' ? patch.notifyOnError : base.notifyOnError,
      notifyOnlyWhenUnfocused:
        typeof patch.notifyOnlyWhenUnfocused === 'boolean'
          ? patch.notifyOnlyWhenUnfocused
          : base.notifyOnlyWhenUnfocused,
      notifyOnGroupMention:
        typeof patch.notifyOnGroupMention === 'boolean'
          ? patch.notifyOnGroupMention
          : base.notifyOnGroupMention,
      strongMentionAlertWhenFocused:
        typeof patch.strongMentionAlertWhenFocused === 'boolean'
          ? patch.strongMentionAlertWhenFocused
          : base.strongMentionAlertWhenFocused,
      notificationSound:
        patch.notificationSound && VALID_NOTIFICATION_SOUNDS.has(patch.notificationSound)
          ? patch.notificationSound
          : base.notificationSound,
      showDockBadge:
        typeof patch.showDockBadge === 'boolean' ? patch.showDockBadge : base.showDockBadge,

      // Chat
      sendKey: patch.sendKey && VALID_SEND_KEYS.has(patch.sendKey) ? patch.sendKey : base.sendKey,
      autoTitleSessions:
        typeof patch.autoTitleSessions === 'boolean'
          ? patch.autoTitleSessions
          : base.autoTitleSessions,
      autoTriageRequirementMentions:
        typeof patch.autoTriageRequirementMentions === 'boolean'
          ? patch.autoTriageRequirementMentions
          : base.autoTriageRequirementMentions,
      aiWorkflowBroadcastPolicy:
        patch.aiWorkflowBroadcastPolicy === 'confirm' || patch.aiWorkflowBroadcastPolicy === 'auto'
          ? patch.aiWorkflowBroadcastPolicy
          : (base.aiWorkflowBroadcastPolicy ?? 'confirm'),
      expandThinkingByDefault:
        typeof patch.expandThinkingByDefault === 'boolean'
          ? patch.expandThinkingByDefault
          : base.expandThinkingByDefault,
      expandToolsByDefault:
        typeof patch.expandToolsByDefault === 'boolean'
          ? patch.expandToolsByDefault
          : base.expandToolsByDefault,
      showUsageMetrics:
        typeof patch.showUsageMetrics === 'boolean'
          ? patch.showUsageMetrics
          : base.showUsageMetrics,
      autoScrollToBottom:
        typeof patch.autoScrollToBottom === 'boolean'
          ? patch.autoScrollToBottom
          : base.autoScrollToBottom,
      autoCompactEnabled:
        typeof patch.autoCompactEnabled === 'boolean'
          ? patch.autoCompactEnabled
          : base.autoCompactEnabled,
      autoCompactThresholdPercent: clampInt(
        patch.autoCompactThresholdPercent,
        50,
        95,
        base.autoCompactThresholdPercent
      ),
      globalInstructions:
        typeof patch.globalInstructions === 'string'
          ? patch.globalInstructions.trim().slice(0, 8000)
          : base.globalInstructions,

      // Agents
      autoUpdateCodex:
        typeof patch.autoUpdateCodex === 'boolean' ? patch.autoUpdateCodex : base.autoUpdateCodex,
      enabledAgents,
      customAcpAgents,
      defaultAgentType:
        patch.defaultAgentType && kinds.includes(patch.defaultAgentType)
          ? patch.defaultAgentType
          : base.defaultAgentType,
      defaultModelByAgent: { ...base.defaultModelByAgent },
      defaultEffortByAgent: { ...base.defaultEffortByAgent },
      defaultPermissionMode:
        patch.defaultPermissionMode && VALID_MODES.has(patch.defaultPermissionMode)
          ? patch.defaultPermissionMode
          : base.defaultPermissionMode,
      defaultServiceTier:
        patch.defaultServiceTier && VALID_TIERS.has(patch.defaultServiceTier)
          ? patch.defaultServiceTier
          : base.defaultServiceTier,
      agentBinaryOverrides: { ...base.agentBinaryOverrides },
      agentExtraEnv: { ...base.agentExtraEnv },

      // Computer Use
      computerUseEnabled:
        typeof patch.computerUseEnabled === 'boolean'
          ? patch.computerUseEnabled
          : base.computerUseEnabled,
      computerUseOverlayEnabled:
        typeof patch.computerUseOverlayEnabled === 'boolean'
          ? patch.computerUseOverlayEnabled
          : base.computerUseOverlayEnabled,

      // Subagents
      subagentMaxDepth: clampInt(patch.subagentMaxDepth, 1, 2, base.subagentMaxDepth),
      subagentMaxConcurrent: clampInt(patch.subagentMaxConcurrent, 1, 8, base.subagentMaxConcurrent),
      subagentMaxTotalSpawns: clampInt(patch.subagentMaxTotalSpawns, 1, 50, base.subagentMaxTotalSpawns),
      subagentDefaultWorkspace:
        patch.subagentDefaultWorkspace && VALID_SUBAGENT_WORKSPACES.has(patch.subagentDefaultWorkspace)
          ? patch.subagentDefaultWorkspace
          : base.subagentDefaultWorkspace,
      subagentAllowCoordinatorApproveOnce:
        typeof patch.subagentAllowCoordinatorApproveOnce === 'boolean'
          ? patch.subagentAllowCoordinatorApproveOnce
          : base.subagentAllowCoordinatorApproveOnce,

      // Quota
      quotaDisplayMode:
        patch.quotaDisplayMode && VALID_QUOTA_DISPLAY_MODES.has(patch.quotaDisplayMode)
          ? patch.quotaDisplayMode
          : base.quotaDisplayMode,
      showQuotaInStatusBar:
        typeof patch.showQuotaInStatusBar === 'boolean'
          ? patch.showQuotaInStatusBar
          : base.showQuotaInStatusBar,

      // Terminal
      terminalShell:
        typeof patch.terminalShell === 'string'
          ? patch.terminalShell.trim().slice(0, 512)
          : base.terminalShell,
      terminalFontSize: clampInt(patch.terminalFontSize, 11, 18, base.terminalFontSize),
      terminalFontFamily:
        patch.terminalFontFamily && VALID_CODE_FONTS.has(patch.terminalFontFamily)
          ? patch.terminalFontFamily
          : base.terminalFontFamily,
      terminalCursorStyle:
        patch.terminalCursorStyle && VALID_TERMINAL_CURSORS.has(patch.terminalCursorStyle)
          ? patch.terminalCursorStyle
          : base.terminalCursorStyle,
      terminalCursorBlink:
        typeof patch.terminalCursorBlink === 'boolean'
          ? patch.terminalCursorBlink
          : base.terminalCursorBlink,
      terminalScrollback: clampInt(patch.terminalScrollback, 500, 20000, base.terminalScrollback),
      terminalCopyOnSelect:
        typeof patch.terminalCopyOnSelect === 'boolean'
          ? patch.terminalCopyOnSelect
          : base.terminalCopyOnSelect,
      terminalTheme:
        patch.terminalTheme && VALID_TERMINAL_THEMES.has(patch.terminalTheme)
          ? patch.terminalTheme
          : base.terminalTheme,

      // Static Update Checker
      updateCheckEnabled:
        typeof patch.updateCheckEnabled === 'boolean'
          ? patch.updateCheckEnabled
          : base.updateCheckEnabled,
      updateManifestUrl:
        typeof patch.updateManifestUrl === 'string'
          ? sanitizeOptionalHttpUrl(patch.updateManifestUrl)
          : base.updateManifestUrl
    }

    for (const id of removed) {
      delete next.defaultModelByAgent[id]
      delete next.defaultEffortByAgent[id]
    }
    if (patch.defaultModelByAgent && typeof patch.defaultModelByAgent === 'object') {
      for (const k of kinds) {
        const val = patch.defaultModelByAgent[k]
        if (val === undefined) continue
        if (val === '' || val === null) {
          delete next.defaultModelByAgent[k]
        } else if (typeof val === 'string') {
          next.defaultModelByAgent[k] = val
        }
      }
    }

    if (patch.defaultEffortByAgent && typeof patch.defaultEffortByAgent === 'object') {
      for (const k of kinds) {
        const val = patch.defaultEffortByAgent[k]
        if (val === undefined) continue
        if (!val) {
          delete next.defaultEffortByAgent[k]
        } else if (VALID_EFFORTS.has(val)) {
          next.defaultEffortByAgent[k] = val
        }
      }
    }

    if (patch.agentBinaryOverrides && typeof patch.agentBinaryOverrides === 'object') {
      for (const k of AGENT_KINDS) {
        const val = patch.agentBinaryOverrides[k]
        if (val === undefined) continue
        if (val === null || (typeof val === 'string' && val.trim() === '')) {
          delete next.agentBinaryOverrides[k]
        } else if (typeof val === 'string') {
          next.agentBinaryOverrides[k] = val.trim().slice(0, 512)
        }
      }
    }

    if (patch.agentExtraEnv && typeof patch.agentExtraEnv === 'object' && !Array.isArray(patch.agentExtraEnv)) {
      const sanitizedEnv: Record<string, string> = {}
      for (const [rawKey, rawVal] of Object.entries(patch.agentExtraEnv)) {
        const key = rawKey.trim()
        if (!key || !ENV_KEY_RE.test(key)) continue
        if (typeof rawVal !== 'string') continue
        sanitizedEnv[key] = rawVal
      }
      next.agentExtraEnv = sanitizedEnv
    }

    if (patch.enabledAgents && typeof patch.enabledAgents === 'object') {
      for (const k of kinds) {
        const val = patch.enabledAgents[k]
        if (typeof val === 'boolean') {
          next.enabledAgents[k] = val
        }
      }
    }

    if (!agentEnabled(next.enabledAgents, next.defaultAgentType)) {
      const fallback = kinds.find((k) => agentEnabled(next.enabledAgents, k))
      if (fallback) {
        next.defaultAgentType = fallback
      }
    }

    return next
  }

  private async persist(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true })
    const tmp = path.join(
      path.dirname(this.filePath),
      `.settings.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
    )
    await writeFile(
      tmp,
      `${JSON.stringify({ ...this.settings, appearanceRevision: APPEARANCE_REVISION }, null, 2)}\n`,
      'utf8'
    )
    await rename(tmp, this.filePath)
  }
}
