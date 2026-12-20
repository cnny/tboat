import { agentName, hasMinimumRole, isAgentKind } from '@tboat/protocol'
import { agentEnabled, hasManagedAccounts, isDedicatedProvider } from '../shared/agents.js'
import { projectMounts } from '../shared/requirement-projects.js'
import {
  extractTboatDeepLinkFromArgv,
  parseTboatDeepLink,
  resolveCloudHostingConfig,
  type TboatDeepLinkConnectPayload
} from '../shared/cloud-host.js'
import { stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildAugmentedPath, getUsageGitRemote, PendingUsage } from '@tboat/connector'
import { DesktopUsageReportSchema, type DesktopUsageReport } from '@tboat/protocol'
import type {
  DispatchStageTasksRequestInput,
  PostAgentReplyRequest,
  PostMessageRequest,
  PromoteSessionToRequirementRequestInput,
  Requirement,
  RequirementStageStatus,
  ResolveGroupCardActionRequestInput
} from '@tboat/protocol'
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  Notification,
  safeStorage,
  shell,
  Tray,
  webContents,
  type MenuItemConstructorOptions,
  type WebContents
} from 'electron'
import {
  IPC_CHANNELS,
  type AbortRequirementBotTurnInput,
  type AddAgentAccountInput,
  type AgentKind,
  type CancelAgentAccountLoginInput,
  type ApprovalDecision,
  type BrowserBounds,
  type BrowserConsoleLogsOptions,
  type BrowserCreateTabInput,
  type BrowserFindInPageOptions,
  type BrowserNetworkLogsOptions,
  type BrowserReloadOptions,
  type BrowserShortcutAction,
  type BrowserStopFindInPageOptions,
  type BrowserViewportPreset,
  type CollectRequirementGitRefsInput,
  type CompactRequirementBotSessionInput,
  type CompactStageNoteInput,
  type ComputerGetStatusOptions,
  type ComputerPermissionPane,
  type CreateLocalSessionInput,
  type CreateProjectInput,
  type CreateRequirementSessionInput,
  type CreateRequirementSessionResult,
  type EnterpriseNotificationClickedPayload,
  type ExecuteMentionTriageActionInput,
  type ExecuteRequirementBotActionInput,
  type FinishAgentAccountLoginInput,
  type GenerateHandoffSummaryInput,
  type GetCapabilitiesOptions,
  type GetModelCatalogOptions,
  type GetRequirementBotSessionInput,
  type GitCommitInput,
  type GitCommitMessageInput,
  type ListAgentAccountsOptions,
  type ListProvidersOptions,
  type MigratePersonalDataInput,
  type MigratePersonalDataResult,
  type MigrateSessionToRequirementInput,
  type MigrateSessionToRequirementResult,
  type PersonalMigrationInventory,
  type ProviderRunActionInput,
  type ReauthenticateAgentAccountInput,
  type RecommendSessionProjectInput,
  type RefreshInactiveAccountQuotasInput,
  type RefreshQuotaOptions,
  type RefreshRequirementSessionContextInput,
  type LogoutAgentAccountInput,
  type RemoveAgentAccountInput,
  type RenameAgentAccountInput,
  type RequirementSessionGroupContextStatus,
  type RequirementStageTransitionCommand,
  type RequirementWorkflowConfirmDecision,
  type WorkflowSuggestionDecision,
  type RequirementWorkflowConfirmRequest,
  type RespondAskQuestionInput,
  type RewindOptions,
  type RespondRequirementBotApprovalInput,
  type RespondRequirementBotQuestionInput,
  type RunRequirementBotTurnInput,
  type SaveClipboardImageInput,
  type SaveStageNoteInput,
  type SelectAgentAccountInput,
  type SendMessageInput,
  type SpaceKind,
  type SwitchSessionConfigPatch,
  type TboatAppInfo,
  type TboatConnectorStatus,
  type TboatLoginInput,
  type ProjectMount,
  type StageProjectBinding,
  type WorktreeInfo,
  type SetRequirementProjectsInput,
  type LocalSession,
  type TboatMcpEnv,
  type TboatMemoryListFilter,
  type TboatMemorySearchInput,
  type TboatNotifyInput,
  type TboatRegisterInput,
  type TboatRequestInput,
  type TboatSetupFirstAdminInput,
  type TboatSpaceState,
  type TboatUpsertMemoryInput,
  type TboatWorkspaceEntry,
  type TerminalCreateInput,
  type TransferItemSpaceInput,
  type TransferItemSpaceResult,
  type TriggerMentionTriageInput,
  type UpdateAppSettingsPatch,
  type UpdateLocalSessionPatch,
  type UpdateProjectPatch,
  type UpdateRequirementBotConfigInput,
  type AutoMatchAndEnsureInput,
  type WorktreeDiffOptions,
  type PersonalWorktreeOptions,
  type PeerTaskInput,
  type WorktreeEnsureInput
} from '../shared/types.js'
import { AgentAccountManager } from './agents/accounts.js'
import { LocalAgentEngine } from './agents/engine.js'
import { ProviderManager } from './agents/providers.js'
import { CodexUpdates } from './agents/codex-updates.js'
import { QuotaManager } from './agents/quota.js'
import { parseExternalQuota, readExternalQuota } from './agents/external-quota.js'
import { SubagentMcpServer } from './agents/subagent-mcp-server.js'
import type { AgentRuntimeIsolation, BrowserMcpConfig, ComputerMcpConfig } from './agents/types.js'
import { ensureBrowserCliShim } from './browser/cli-shim.js'
import { BrowserControlServer } from './browser/control-server.js'
import { EmbeddedBrowserManager } from './browser/manager.js'
import { ensureComputerCliShim } from './computer/cli-shim.js'
import { ComputerControlServer } from './computer/control-server.js'
import { ComputerSidecarManager } from './computer/sidecar-manager.js'
import { EnterpriseBridge } from './enterprise/bridge.js'
import { DesktopUpdateChecker } from './updates.js'
import { KnowledgeDirectory } from './enterprise/knowledge-directory.js'
import { WorkSessionTokenCache } from './enterprise/work-session-cache.js'
import {
  LocalKnowledgeMcpRouter,
  resolveScopedEnterpriseProxyEnv
} from './knowledge/local-mcp-router.js'
import { PersonalKnowledgeStore, type PersonalSkillMirrorTarget } from './personal/store.js'
import { getMainLocale, setMainLocale, tMain } from './i18n.js'
import type { ExtensionRequest } from '../shared/native-extensions.js'
import { manageExtensions } from './agents/native-extensions.js'
import { LocalSchedules } from './agents/local-schedules.js'
import { scheduleRunLabels, type ScheduleQuery } from '../shared/local-schedules.js'
import { ProjectStore } from './projects/store.js'
import { collectRequirementGitRefs } from './requirements/git-refs-collector.js'
import { type RequirementGroupMessageLike } from './requirements/group-context.js'
import { MentionTriageManager } from './requirements/mention-triage.js'
import { RequirementProjectRecommender } from './requirements/project-recommender.js'
import { RequirementBotOrchestrator } from './requirements/requirement-bot.js'
import { StageNoteStore } from './requirements/stage-note-store.js'
import { WorkbenchMcpServer } from './requirements/workbench-mcp-server.js'
import { WorkflowSuggestionStore } from './requirements/workflow-suggestions.js'
import { createSuggestionReviewer } from './requirements/review-workflow-suggestion.js'
import { SettingsStore } from './settings/store.js'
import { buildEnterpriseSpaceKey, PERSONAL_SPACE_KEY, SpaceManager } from './spaces/manager.js'
import { LazyTerminalManager } from './terminal/pty-manager.js'
import { createTrayIcon } from './tray.js'
import { WorktreeManager } from './worktrees/manager.js'
import { localBranches, PersonalWorktrees } from './worktrees/personal.js'
import { preparePeerReview } from './workspace/peer-review.js'
import { generateCommitMessage } from './workspace/commit-message.js'
import {
  autoMatchAndEnsureWorktree,
  clearProjectProfileCache,
  type MatcherEnterpriseProject,
  type MatcherHistoricalBinding,
  type MatcherKnowledgeTerm
} from './worktrees/project-matcher.js'
import type { FileLinkAction } from '../shared/file-link.js'
import type { ReviewAction, ReviewFileInput, ReviewRemoteInput } from '../shared/git-review.js'
import { applyReviewAction, commitSelection, getReviewDiff, getSessionWorkspaceChanges, gitRemote } from './workspace/git-review.js'
import {
  handleFileLinkAction,
  listOpenInApps,
  listWorkspaceFiles,
  openPathInApp,
  openPathInFinder,
  pickAttachmentFiles,
  pickWorkspaceFolder,
  readWorkspaceFilePreview,
  searchWorkspaceFiles
} from './workspace/inspector.js'

// CRITICAL macOS GUI PATH fix: ensure codex & agy are always discoverable when launched from Finder/Dock.
process.env.PATH = buildAugmentedPath(process.env.PATH, os.homedir())

// Strict isolation from Orca.app: TBoat ALWAYS owns ~/.tboat-desktop (or explicit TBOAT_USER_DATA_PATH).
const USER_DATA_PATH = path.resolve(
  process.env.TBOAT_USER_DATA_PATH?.trim() || path.join(os.homedir(), '.tboat-desktop')
)
app.setName('TBoat')
app.setPath('userData', USER_DATA_PATH)

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const PRELOAD_PATH = path.resolve(__dirname, '../preload.cjs')
const RENDERER_INDEX_HTML = path.resolve(__dirname, '../renderer/index.html')

const isBackgroundLaunch =
  process.env.TBOAT_BACKGROUND_LAUNCH === '1' || process.env.ORCA_BACKGROUND_LAUNCH === '1'
const allowMultiInstance = process.env.TBOAT_ALLOW_MULTI_INSTANCE === '1'
const gotSingleInstanceLock = allowMultiInstance ? true : app.requestSingleInstanceLock()

if (!gotSingleInstanceLock) {
  app.quit()
} else {
  if (process.platform === 'darwin' && isBackgroundLaunch) {
    app.dock?.hide()
  }
  let mainWindow: BrowserWindow | null = null
  let tray: Tray | null = null
  let isQuitting = false
  let didCleanup = false
  let cleanupPromise: Promise<void> | null = null
  let lastTrayConnected: boolean | null = null
  let enterpriseUnreadCount = 0
  let localBadgeCount = 0
  let lastEnterpriseTeamId: string | null = null
  let pendingDeepLinkConnect: TboatDeepLinkConnectPayload | null = extractTboatDeepLinkFromArgv(
    process.argv
  )
  let rendererReadyForDeepLink = false

  function registerTboatDeepLinkProtocol(): void {
    if (
      process.env.NODE_ENV === 'test' ||
      process.env.VITEST ||
      process.env.NODE_TEST_CONTEXT
    ) {
      return
    }
    try {
      if (process.defaultApp && process.argv.length >= 2) {
        app.setAsDefaultProtocolClient('tboat', process.execPath, [path.resolve(process.argv[1])])
      } else {
        app.setAsDefaultProtocolClient('tboat')
      }
    } catch {
      // Ignore protocol registration failures in restricted or headless environments
    }
  }

  function deliverDeepLinkConnect(payload: TboatDeepLinkConnectPayload): void {
    if (app.isReady()) {
      showAndFocusWindow()
    }
    if (
      rendererReadyForDeepLink &&
      mainWindow &&
      !mainWindow.isDestroyed() &&
      !mainWindow.webContents.isDestroyed()
    ) {
      pendingDeepLinkConnect = null
      broadcast(IPC_CHANNELS.ENTERPRISE_DEEP_LINK_CONNECT, payload)
      return
    }
    pendingDeepLinkConnect = payload
  }

  function handleIncomingDeepLinkUrl(rawUrl: string): void {
    const parsed = parseTboatDeepLink(rawUrl)
    if (!parsed) return
    deliverDeepLinkConnect(parsed)
  }

  app.on('open-url', (event, rawUrl) => {
    event.preventDefault()
    handleIncomingDeepLinkUrl(rawUrl)
  })

  function broadcast(channel: string, payload: unknown): void {
    const targets = new Set<BrowserWindow>()
    if (mainWindow && !mainWindow.isDestroyed()) targets.add(mainWindow)
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) targets.add(win)
    }
    for (const win of targets) {
      if (!win.webContents.isDestroyed()) {
        win.webContents.send(channel, payload)
      }
    }
  }

  function showAndFocusWindow(): void {
    if (!mainWindow || mainWindow.isDestroyed()) {
      void createMainWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    if (!mainWindow.isVisible()) mainWindow.show()
    mainWindow.focus()
  }

  function clearOsBadge(): void {
    try {
      app.setBadgeCount(0)
    } catch {
      // ignore on unsupported platforms
    }
    if (process.platform === 'darwin' && app.dock) {
      try {
        app.dock.setBadge('')
      } catch {
        // ignore
      }
    }
  }

  function applyBadgeCount(count: number): void {
    const settings = settingsStore.getSync()
    const safeCount =
      settings.showDockBadge && Number.isFinite(count) ? Math.max(0, Math.round(count)) : 0
    try {
      app.setBadgeCount(safeCount)
    } catch {
      // ignore on unsupported platforms
    }
    if (process.platform === 'darwin' && app.dock) {
      try {
        app.dock.setBadge(safeCount > 0 ? String(safeCount) : '')
      } catch {
        // ignore
      }
    }
  }

  function isEnterpriseSpaceActive(): boolean {
    const enterpriseKey = spaceManager.getEnterpriseSpaceKey()
    return Boolean(enterpriseKey && spaceManager.isCurrentEnterpriseSpace(enterpriseKey))
  }

  function applyEffectiveBadgeCount(): void {
    const total = isEnterpriseSpaceActive()
      ? enterpriseUnreadCount + localBadgeCount
      : localBadgeCount
    applyBadgeCount(total)
  }

  function triggerStrongAttention(): void {
    const focused = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused())
    if (focused) return
    if (process.platform === 'darwin' && app.dock) {
      try {
        app.dock.bounce('informational')
      } catch {
        // ignore on unsupported environments
      }
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.flashFrame(true)
      } catch {
        // ignore on unsupported environments
      }
    }
  }

  function applyNativeThemeFromSettings(): void {
    const theme = settingsStore.getSync().theme
    nativeTheme.themeSource =
      theme === 'light' || theme === 'dark' || theme === 'system' ? theme : 'system'
    if (process.platform !== 'darwin' && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#111216' : '#f9f9f8')
    }
  }

  function applyZoomFromSettings(): void {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return
    const pct = settingsStore.getSync().uiZoomPercent
    const factor = Math.max(0.85, Math.min(1.3, (Number.isFinite(pct) ? pct : 100) / 100))
    try {
      mainWindow.webContents.setZoomFactor(factor)
    } catch {
      // ignore
    }
  }

  function applyTrayFromSettings(): void {
    const show = settingsStore.getSync().showTrayIcon
    if (!show) {
      if (tray && !tray.isDestroyed()) {
        tray.destroy()
      }
      tray = null
      lastTrayConnected = null
      return
    }
    if (!isBackgroundLaunch && (!tray || tray.isDestroyed())) {
      setupTray()
    }
  }

  function showOsNotification(
    title: string,
    body: string,
    opts?: { force?: boolean; silent?: boolean; onClick?: () => void }
  ): boolean {
    if (!Notification.isSupported()) return false
    const settings = settingsStore.getSync()
    if (!opts?.force) {
      if (!settings.notificationsEnabled) return false
      if (
        settings.notifyOnlyWhenUnfocused &&
        mainWindow &&
        !mainWindow.isDestroyed() &&
        mainWindow.isFocused()
      ) {
        return false
      }
    }
    const silent = opts?.silent ?? settings.notificationSound === 'none'
    try {
      const n = new Notification({ title: title || 'TBoat', body: body || '', silent })
      n.on('click', () => {
        showAndFocusWindow()
        opts?.onClick?.()
      })
      n.show()
      return true
    } catch {
      return false
    }
  }

  const spaceManager: SpaceManager = new SpaceManager(USER_DATA_PATH, () => ({
    employeeId: enterpriseBridge.getCurrentUserIdSync(),
    codex: accountManagerRef?.getActiveAccountIdSync('codex') ?? null,
    antigravity: accountManagerRef?.getActiveAgyAccountIdSync() ?? null
  }))
  const knowledgeDirectory = new KnowledgeDirectory(spaceManager)
  const getPersonalSkillMirrorTargets = (): PersonalSkillMirrorTarget[] => {
    const targets: PersonalSkillMirrorTarget[] = []
    const personalPaths = spaceManager.getPaths(PERSONAL_SPACE_KEY)
    targets.push({
      spaceKey: PERSONAL_SPACE_KEY,
      codexHomeDir: personalPaths.codexHomeDir,
      agyGeminiDir: personalPaths.agyGeminiDir
    })
    const enterpriseKey = spaceManager.getEnterpriseSpaceKey()
    if (enterpriseKey) {
      const enterprisePaths = spaceManager.getPaths(enterpriseKey)
      targets.push({
        spaceKey: enterpriseKey,
        codexHomeDir: enterprisePaths.codexHomeDir,
        agyGeminiDir: enterprisePaths.agyGeminiDir
      })
    }
    return targets
  }
  const personalStore = new PersonalKnowledgeStore({
    userDataPath: USER_DATA_PATH,
    getMirrorTargets: getPersonalSkillMirrorTargets,
    canFlushAgySkills: (spaceKey) =>
      agentEngineRef ? agentEngineRef.isAgyIdleForSkillFlush(spaceKey, 300_000) : true,
    onSkillsChanged: (spaceKey) => agentEngineRef?.onSkillsChanged(spaceKey),
    onDeferredAgyMirror: (spaceKey) => enterpriseBridge.scheduleDeferredAgySkillFlush(spaceKey)
  })
  const stageNoteStore = new StageNoteStore({
    spaceManager,
    onUpdated: (event) => broadcast(IPC_CHANNELS.REQUIREMENT_EVENT_STAGE_NOTE_UPDATED, event)
  })
  const projectStore = new ProjectStore(spaceManager)
  const settingsStore = new SettingsStore(USER_DATA_PATH)

  let agentEngineRef: LocalAgentEngine | null = null
  let quotaManagerRef: QuotaManager | null = null
  let accountManagerRef: AgentAccountManager | null = null
  const scheduleStores = new Map<string, LocalSchedules>()
  let schedulesEnabled = false
  let mentionTriageManagerRef: MentionTriageManager | null = null

  const resolveActiveRuntimeIsolation = (): AgentRuntimeIsolation => {
    const paths = spaceManager.getPaths()
    return {
      codexHomeDir: paths.codexHomeDir,
      agyGeminiDir: paths.agyGeminiDir,
      agyAppDataDirName: paths.agyAppDataDirName
    }
  }

  const getSpaceStateSnapshot = (): TboatSpaceState =>
    spaceManager.getStateSnapshot({
      personalProjectCount: projectStore.listSync(PERSONAL_SPACE_KEY).length,
      personalSessionCount: agentEngineRef?.countSessionsSync(PERSONAL_SPACE_KEY) ?? 0
    })

  const broadcastSpaceState = (): void => {
    if (schedulesEnabled) void startSpaceSchedules()
    broadcast(IPC_CHANNELS.SPACE_EVENT_CHANGED, getSpaceStateSnapshot())
  }

  const MATCHER_CONTEXT_TTL_MS = 2 * 60_000
  let projectRecommenderRef: RequirementProjectRecommender | null = null
  const matcherEnterpriseProjectsCache = new Map<string, { expiresAt: number; data: MatcherEnterpriseProject[] }>()
  const matcherKnowledgeTermsCache = new Map<string, { expiresAt: number; data: MatcherKnowledgeTerm[] }>()
  const clearMatcherCaches = (): void => {
    clearProjectProfileCache()
    projectRecommenderRef?.clearCache()
    matcherEnterpriseProjectsCache.clear()
    matcherKnowledgeTermsCache.clear()
  }

  spaceManager.onChange(() => {
    clearMatcherCaches()
    void accountManagerRef?.syncSpaceAccounts().catch(() => undefined)
    agentEngineRef?.invalidateSpaceCapabilitiesCache()
    quotaManagerRef?.onSpaceChanged()
    applyEffectiveBadgeCount()
    broadcastSpaceState()
  })

  let pendingUsage: { scope: string, reports: PendingUsage<DesktopUsageReport> } | null = null
  const enterpriseBridge: EnterpriseBridge = new EnterpriseBridge(
    USER_DATA_PATH,
    {
      personalStore,
      agyUseFileTokenStorage: () => accountManagerRef?.useAgyFileStorage() ?? false,
      canFlushAgySkills: (spaceKey) =>
        agentEngineRef ? agentEngineRef.isAgyIdleForSkillFlush(spaceKey, 300_000) : true,
      onAuthStateChange: (state) => {
        if (state.authenticated) {
          if (state.activeTeamId !== lastEnterpriseTeamId) {
            lastEnterpriseTeamId = state.activeTeamId ?? null
            enterpriseUnreadCount = 0
            applyEffectiveBadgeCount()
          }
          void currentUsageReports()?.flush()
          void accountManagerRef?.syncSpaceAccounts().catch(() => undefined)
          void personalStore.syncSkillMirrors().catch(() => undefined)
        } else {
          lastEnterpriseTeamId = null
          enterpriseUnreadCount = 0
          applyEffectiveBadgeCount()
        }
        broadcast(IPC_CHANNELS.ENTERPRISE_EVENT_AUTH_STATE, state)
        broadcastSpaceState()
      },
      onConnectorStatusChange: (status) => {
        if (status.connected) {
          void currentUsageReports()?.flush()
        }
        updateTray(status)
        broadcast(IPC_CHANNELS.ENTERPRISE_EVENT_CONNECTOR_STATUS, status)
      },
      onSkillsChanged: (key) => agentEngineRef?.onSkillsChanged(key),
      onMemoryIndexChanged: (key) => knowledgeDirectory.update(key, enterpriseBridge.getKnowledgeEntries(key)),
      onKnowledgeDetached: (key) => knowledgeDirectory.detach(key),
      onSessionEvent: (payload) => {
        broadcast(IPC_CHANNELS.ENTERPRISE_EVENT_SESSION, payload)
        // Secondary SSE mention detection (deduped against WS by requirementId+messageId+userId)
        const evt = payload.event as {
          kind?: string
          message?: RequirementGroupMessageLike & {
            cardPayload?: { requirementId?: string; requirementCode?: string; requirementTitle?: string } | null
            metadata?: Record<string, unknown>
          }
        }
        if (
          (evt?.kind === 'message_created' || evt?.kind === 'message_updated') &&
          evt.message
        ) {
          const msg = evt.message
          const reqId =
            msg.cardPayload?.requirementId ||
            (typeof msg.metadata?.requirementId === 'string' ? msg.metadata.requirementId : null)
          if (reqId) {
            if (typeof msg.seq === 'number' && msg.seq > 0) {
              agentEngineRef?.recordRequirementGroupLatestSeq(reqId, msg.seq)
            }
            void mentionTriageManagerRef
              ?.ingestIncomingMessage({
                requirementId: reqId,
                requirementCode: msg.cardPayload?.requirementCode ?? null,
                requirementTitle: msg.cardPayload?.requirementTitle ?? null,
                groupSessionId: payload.sessionId,
                message: msg,
                isUpdate: evt.kind === 'message_updated'
              })
              .catch(() => undefined)
          }
        }
      },
      onNotificationEvent: (event) => {
        broadcast(IPC_CHANNELS.ENTERPRISE_EVENT_NOTIFICATION, event)
        if (event.kind === 'ws_event' && event.event.type === 'notification_created') {
          enterpriseUnreadCount = Math.max(0, Math.round(event.event.unreadCount))
          applyEffectiveBadgeCount()
          if (!isEnterpriseSpaceActive()) return
          const notification = event.event.notification
          const notifPayload = notification.payload as
            | Record<string, unknown>
            | null
            | undefined
          if (notifPayload?.selfHandoff !== true) {
            const onClick = () => {
              broadcast(IPC_CHANNELS.ENTERPRISE_NOTIFICATION_CLICKED, {
                notificationId: notification.id,
                requirementId: notification.requirementId ?? null,
                groupSessionId:
                  typeof notifPayload?.groupSessionId === 'string'
                    ? notifPayload.groupSessionId
                    : null,
                groupMessageId:
                  typeof notifPayload?.groupMessageId === 'string'
                    ? notifPayload.groupMessageId
                    : null,
                kind: notification.kind
              } satisfies EnterpriseNotificationClickedPayload)
            }
            const body = notification.body || notification.requirementTitle || ''
            if (notification.kind === 'group_mention') {
              const settings = settingsStore.getSync()
              if (settings.notificationsEnabled && settings.notifyOnGroupMention) {
                const focused = Boolean(
                  mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()
                )
                if (!focused) {
                  showOsNotification(notification.title, body, { onClick })
                  triggerStrongAttention()
                } else if (!settings.notifyOnlyWhenUnfocused) {
                  showOsNotification(notification.title, body, { onClick })
                }
              }
            } else {
              showOsNotification(notification.title, body, { onClick })
            }
          }
        } else if (event.kind === 'ws_event' && event.event.type === 'notifications_read') {
          enterpriseUnreadCount = Math.max(0, Math.round(event.event.unreadCount))
          applyEffectiveBadgeCount()
        } else if (event.kind === 'ws_event' && event.event.type === 'requirement_group_message') {
          const gm = event.event
          if (typeof gm.message?.seq === 'number' && gm.message.seq > 0) {
            agentEngineRef?.recordRequirementGroupLatestSeq(gm.requirementId, gm.message.seq)
          }
          void mentionTriageManagerRef
            ?.ingestIncomingMessage({
              requirementId: gm.requirementId,
              requirementCode: gm.requirementCode ?? null,
              groupSessionId: gm.groupSessionId,
              message: gm.message,
              mentionedMe: gm.mentionedMe,
              isUpdate: gm.isUpdate
            })
            .catch(() => undefined)
        } else if (event.kind === 'sync_completed') {
          void currentUsageReports()?.flush()
          enterpriseUnreadCount = Math.max(0, Math.round(event.sync.unreadCount))
          applyEffectiveBadgeCount()
          void mentionTriageManagerRef
            ?.ingestSyncBacklog(event.sync.unreadNotifications)
            .catch(() => undefined)
        } else if (event.kind === 'notifications_updated') {
          enterpriseUnreadCount = Math.max(0, Math.round(event.unreadCount))
          applyEffectiveBadgeCount()
        }
      }
    },
    spaceManager
  )

  let providerManager: ProviderManager | null = null
  let workbenchMcpServerRef: WorkbenchMcpServer | null = null
  let browserControlServerRef: BrowserControlServer | null = null
  let computerControlServerRef: ComputerControlServer | null = null
  let subagentMcpServerRef: SubagentMcpServer | null = null

  function currentUsageReports(): PendingUsage<DesktopUsageReport> | undefined {
    const { authenticated, user, activeTeamId, serverUrl } = enterpriseBridge.getAuthStateSnapshot()
    if (!authenticated || !user || !activeTeamId) return
    const spaceKey = buildEnterpriseSpaceKey(serverUrl, activeTeamId, user.id)
    if (spaceKey !== spaceManager.getEnterpriseSpaceKey()) return
    const scope = JSON.stringify([serverUrl, activeTeamId, user.id])
    if (pendingUsage?.scope === scope) return pendingUsage.reports
    const reports = new PendingUsage(
      spaceManager.getPaths(spaceKey).sharedRootDir, ['desktop', scope], DesktopUsageReportSchema,
      async (body) => {
        // A late completion remains queued under its original account until it signs in again.
        const state = enterpriseBridge.getAuthStateSnapshot()
        if (!state.authenticated || state.user?.id !== user.id || state.activeTeamId !== activeTeamId ||
            state.serverUrl !== serverUrl) return false
        const result = await enterpriseBridge.request({
          method: 'POST', path: '/api/v1/usage', body
        }, AbortSignal.timeout(3000))
        return result.ok
      }
    )
    pendingUsage = { scope, reports }
    return reports
  }

  // Both adapters include the token in the warm-process identity. Freeze the
  // work-session token on Turn 1 for unchanged host bindings so Turn 2+ skips
  // the HTTP round-trip and avoids mid-session process respawns.
  const workSessionTokens = new WorkSessionTokenCache()
  const getWorkSessionBody = (session: LocalSession) => {
    if (!spaceManager.isCurrentEnterpriseSpace(session.spaceKey)) return null
    const nodeId = enterpriseBridge.getConnectorStatusSnapshot().nodeId
    if (!nodeId) return null
    const projectId = enterpriseBridge.getCachedWorkspaceProjectIdSync(session.workspacePath)
      ?? session.enterpriseProjectId ?? null
    // Resolution caches include local projects that were never registered as
    // connector workspaces. Keep the normalized origin available for validation & auto-registration.
    const workspaceGitRemote = !session.groupSessionId
      ? enterpriseBridge.getCachedWorkspaceGitRemoteSync(session.workspacePath) : null
    const workspaceName =
      workspaceGitRemote && session.workspacePath
        ? (projectStore.getSync(session.projectId, session.spaceKey)?.name ||
            enterpriseBridge.getCachedWorkspaceRepoNameSync(session.workspacePath) ||
            undefined)
        : undefined
    const additionalWorkspaceGitRemotes: Array<{ gitRemote: string; name?: string }> = []
    if (!session.groupSessionId) {
      const seenRemotes = new Set<string>()
      if (workspaceGitRemote) seenRemotes.add(workspaceGitRemote)
      for (const mount of session.additionalProjects ?? []) {
        if (!mount?.workspacePath) continue
        const remote = enterpriseBridge.getCachedWorkspaceGitRemoteSync(mount.workspacePath)
        if (!remote || seenRemotes.has(remote)) continue
        seenRemotes.add(remote)
        const mountName =
          projectStore.getSync(mount.projectId, session.spaceKey)?.name ||
          enterpriseBridge.getCachedWorkspaceRepoNameSync(mount.workspacePath) ||
          undefined
        additionalWorkspaceGitRemotes.push({
          gitRemote: remote,
          ...(mountName ? { name: mountName } : {})
        })
        if (additionalWorkspaceGitRemotes.length >= 16) break
      }
      if (!workspaceGitRemote && session.workspacePath && additionalWorkspaceGitRemotes.length < 16) {
        for (const repo of enterpriseBridge.getCachedChildGitReposSync(session.workspacePath)) {
          if (seenRemotes.has(repo.gitRemote)) continue
          seenRemotes.add(repo.gitRemote)
          additionalWorkspaceGitRemotes.push({
            gitRemote: repo.gitRemote,
            name: repo.name
          })
          if (additionalWorkspaceGitRemotes.length >= 16) break
        }
      }
    }
    return {
      nodeId,
      localSessionId: session.id,
      agentKind: session.agentType,
      knowledgeDomain: session.groupSessionId ? null : session.knowledgeDomain ?? null,
      projectId,
      ...(workspaceGitRemote ? { workspaceGitRemote } : {}),
      ...(workspaceName ? { workspaceName } : {}),
      ...(additionalWorkspaceGitRemotes.length > 0 ? { additionalWorkspaceGitRemotes } : {}),
      departmentId: session.enterpriseDepartmentId ?? null,
      groupSessionId: session.groupSessionId ?? null,
      requirementId: session.requirementContextEnabled !== false || session.groupSessionId
        ? session.requirementId ?? null : null
    }
  }
  const resolveWorkSessionMcpEnv = async (
    session: LocalSession,
    inferredDomain?: string
  ): Promise<TboatMcpEnv | null> => {
    const base = enterpriseBridge.getMcpEnvSync()
    const body = getWorkSessionBody(session)
    if (!base || !body) return null
    const env = await workSessionTokens.resolve({
      session,
      baseEnv: base,
      body,
      inferredDomain,
      isStillCurrent: () =>
        spaceManager.isCurrentEnterpriseSpace(session.spaceKey) &&
        enterpriseBridge.getMcpEnvSync()?.TBOAT_MCP_TOKEN === base.TBOAT_MCP_TOKEN,
      requestWorkSession: (payload) =>
        enterpriseBridge.request<{ token: string; expiresIn: number; knowledge: unknown }>(
          { method: 'POST', path: '/api/v1/mcp/work-session', body: payload },
          AbortSignal.timeout(2000)
        )
    })
    const work = workSessionTokens.getWork(session)
    if (work?.projects?.length) {
      enterpriseBridge.rememberResolvedProjects(work.projects)
    }
    return env
  }
  const localKnowledgeMcpRouter = new LocalKnowledgeMcpRouter({
    personalStore,
    resolveEnterpriseMcpEnv: async ({ sessionId, spaceKey, mode }) => {
      if (!spaceManager.isCurrentEnterpriseSpace(spaceKey)) return null
      return resolveScopedEnterpriseProxyEnv({
        mode,
        sessionId,
        resolveSessionWorkEnv: async (sid) => {
          if (!agentEngineRef) return null
          const session = await agentEngineRef.getSession(sid).catch(() => null)
          if (!session) return null
          return resolveWorkSessionMcpEnv(session)
        },
        getHostFallbackEnv: () => enterpriseBridge.getMcpEnvSync()
      })
    },
    getOfflineMemoryEntries: (spaceKey) => enterpriseBridge.getKnowledgeEntries(spaceKey),
    getSessionOfflineScope: async (sessionId, spaceKey) => {
      if (!spaceManager.isCurrentEnterpriseSpace(spaceKey) || !agentEngineRef) return null
      const session = await agentEngineRef.getSession(sessionId).catch(() => null)
      if (!session) return null
      const work = workSessionTokens.getWork(session)
      const projectId =
        work?.projectId ??
        enterpriseBridge.getCachedWorkspaceProjectIdSync(session.workspacePath) ??
        session.enterpriseProjectId ??
        null
      const projectIds = new Set<string>()
      const projectNameById: Record<string, string> = {}
      if (projectId) projectIds.add(projectId)
      if (work?.projectId && work?.projectName) {
        projectNameById[work.projectId] = work.projectName
      }
      if (Array.isArray(work?.projects)) {
        for (const p of work.projects) {
          if (p?.id) {
            projectIds.add(p.id)
            if (p.name) projectNameById[p.id] = p.name
          }
        }
      }
      const deptIds = new Set<string>()
      if (work?.departmentId) deptIds.add(work.departmentId)
      if (session.enterpriseDepartmentId) deptIds.add(session.enterpriseDepartmentId)
      if (Array.isArray(work?.departments)) {
        for (const d of work.departments) {
          if (d?.id) deptIds.add(d.id)
        }
      }
      return {
        projectId,
        projectIds: Array.from(projectIds),
        projectNameById,
        departmentIds: Array.from(deptIds)
      }
    },
    resolveProjectSelector: async ({ selector, spaceKey, mode }) => {
      // Security boundary: NEVER resolve host local ProjectStore IDs inside shared-only group/bot sessions!
      if (mode !== 'enterprise_direct' || !spaceManager.isCurrentEnterpriseSpace(spaceKey)) {
        return null
      }
      const localProj = projectStore.getSync(selector, spaceKey)
      if (!localProj?.folderPath) return null
      const cachedProjectId = enterpriseBridge.getCachedWorkspaceProjectIdSync(localProj.folderPath)
      if (cachedProjectId) return cachedProjectId
      const gitRemote = enterpriseBridge.getCachedWorkspaceGitRemoteSync(localProj.folderPath)
      if (gitRemote) {
        const authRole = enterpriseBridge.getAuthStateSnapshot().activeRole
        const canAutoRegister = Boolean(authRole && hasMinimumRole(authRole, 'member'))
        const resolved = await enterpriseBridge
          .resolveWorkspaceProject(localProj.folderPath, { registerIfMissing: canAutoRegister })
          .catch(() => null)
        if (resolved?.ok && resolved.project?.id) {
          return resolved.project.id
        }
        return gitRemote
      }
      return localProj.name?.trim() || null
    },
    serverVersion: app.getVersion() || '0.1.0',
    onServerOutage: (reason) => enterpriseBridge.reportServerOutage(reason)
  })
  const workflowSuggestions = new WorkflowSuggestionStore({
    spaceManager,
    getCurrentUserId: () => enterpriseBridge.getCurrentUserIdSync(),
    onUpdated: () => broadcast(IPC_CHANNELS.REQUIREMENT_SUGGESTIONS_UPDATED, null)
  })
  const reviewSuggestion = createSuggestionReviewer(workflowSuggestions, enterpriseBridge)
  const worktreeManager = new WorktreeManager(USER_DATA_PATH)
  const personalWorktrees = new PersonalWorktrees(worktreeManager.getWorktreesRoot())
  const agentEngine: LocalAgentEngine = new LocalAgentEngine({
    createUsageReporter: (spaceKey, workspace, requirementId, isBackground = true) => {
      if (spaceKey !== spaceManager.getEnterpriseSpaceKey()) return undefined
      const reports = currentUsageReports()
      if (!reports) return undefined
      const eventId = randomUUID()
      const remote = workspace ? getUsageGitRemote(workspace) : null
      const nodeId = enterpriseBridge.getConnectorStatusSnapshot().nodeId || undefined
      return (agentKind, modelId, usage) => {
        const occurredAt = new Date().toISOString()
        void Promise.resolve(remote).then((gitRemote) => reports.record({
          eventId, occurredAt, gitRemote, nodeId, requirementId: requirementId ?? null,
          isBackground, agentKind, modelId, usage
        }))
      }
    },
    workflowSuggestions,
    getStageNote: (spaceKey, requirementId, stageId) =>
      stageNoteStore.getNote(spaceKey, requirementId, stageId),
    userDataPath: USER_DATA_PATH,
    spaceManager,
    getMcpEnv: (session, inferredDomain) => resolveWorkSessionMcpEnv(session, inferredDomain),
    getKnowledgeMcpConfig: (input) => localKnowledgeMcpRouter.issueSessionConfig(input),
    getSyncedSkillsSummary: () => enterpriseBridge.getSyncedSkillsSummary(),
    getKnowledgeContext: (session, personalPreferences, personalTagNetwork) =>
      knowledgeDirectory.buildTurn1Snapshot(session, {
        work: workSessionTokens.getWork(session),
        personalPreferences,
        personalTagNetwork
      }),
    getPersonalPreferencesSnapshot: () => personalStore.formatPersonalPreferencesSnapshot(500),
    getPersonalTagNetwork: () => personalStore.getPersonalTagNetwork(),
    getProject: (id, spaceKey) => projectStore.getSync(id, spaceKey),
    getSettings: () => settingsStore.getSync(),
    resolveDetectedBinary: (kind) => providerManager?.resolveDetectedBinarySync(kind) ?? null,
    getCachedProviders: () => providerManager?.getCachedProvidersSync() ?? [],
    onAcpQuota: (kind, payload) => {
      if (!isDedicatedProvider(kind)) quotaManagerRef?.ingestExternalQuota(parseExternalQuota(kind, payload, 'live-session'))
    },
    withBrowserReadOnlyFreeze: (fn, sessionId) =>
      browserControlServerRef ? browserControlServerRef.withReadOnlyFreeze(fn, sessionId) : fn(),
    withComputerReadOnlyFreeze: (fn, sessionId) =>
      computerControlServerRef ? computerControlServerRef.withReadOnlyFreeze(fn, sessionId) : fn(),
    withWorkbenchReadOnlyFreeze: (requirementId, fn) =>
      workbenchMcpServerRef ? workbenchMcpServerRef.withReadOnlyFreeze(requirementId, fn) : fn(),
    withWorkbenchSessionReadOnlyFreeze: (sessionId, fn) =>
      workbenchMcpServerRef ? workbenchMcpServerRef.withSessionReadOnlyFreeze(sessionId, fn) : fn(),
    withPreCompactKnowledgeFreeze: (sessionId, fn) =>
      localKnowledgeMcpRouter.withPreCompactFreeze(sessionId, fn),
    withSubagentReadOnlyFreeze: (sessionId, fn) =>
      subagentMcpServerRef ? subagentMcpServerRef.withReadOnlyFreeze(sessionId, fn) : fn(),
    personalWorktrees,
    getAllowedEmailDomains: (spaceKey) => enterpriseBridge.getAllowedEmailDomainsSync(spaceKey),
    resolveCodexAuthSourcePath: () => accountManagerRef?.getActiveCodexAuthSourcePathSync() ?? null,
    resolveCodexAccountKey: () => accountManagerRef?.getActiveCodexAccountKeySync() ?? 'signed-out',
    resolveAccountEnv: kind => accountManagerRef?.getAgentEnv(kind) ?? settingsStore.getSync().agentExtraEnv,
    resolveAgyAccountKey: () => accountManagerRef?.getActiveAgyAccountKeySync() ?? 'native',
    getMainWindow: () => mainWindow,
    emitEvent: (event, eventSpaceKey?: string) => {
      const scheduled = eventSpaceKey && scheduleStores.get(eventSpaceKey)?.onEvent(event)
      if (eventSpaceKey && !canUseActiveAgentSpace(eventSpaceKey)) return
      broadcast(IPC_CHANNELS.AGENT_EVENT, scheduled ? { ...event, scheduled: true } : event)
    }
  })
  agentEngineRef = agentEngine

  const subagentMcpServer = new SubagentMcpServer({
    engine: agentEngine,
    personalWorktrees,
    getSettings: () => settingsStore.getSync(),
    listProjects: (spaceKey) => projectStore.listSync(spaceKey),
    listProviders: () => (providerManager ? providerManager.getProviders() : Promise.resolve([])),
    getCachedProviders: () => providerManager?.getCachedProvidersSync() ?? [],
    serverVersion: app.getVersion() || '0.1.0'
  })
  subagentMcpServerRef = subagentMcpServer
  agentEngine.setSubagentMcpServer(subagentMcpServer)

  const canUseActiveAgentSpace = (key: string | undefined) =>
    key === spaceManager.getActiveSpaceKey() &&
    (spaceManager.getActiveKind() !== 'enterprise' || spaceManager.isCurrentEnterpriseSpace(key))
  const canUseAgentSession = (session: LocalSession) =>
    canUseActiveAgentSpace(session.spaceKey) && !session.groupSessionId && session.sessionRole !== 'requirement_bot' &&
    (!session.projectId || projectStore.listSync().some(project => project.id === session.projectId && !project.archived))
  const reviewSession = async (id: string, projectId?: string) => {
    const session = await agentEngine.getSession(id)
    if (!session || !canUseAgentSession(session)) return null
    if (projectId === undefined) return session
    const mount = projectMounts(session).find(m => m.projectId === projectId)
    if (!mount || !projectStore.listSync().some(p => p.id === projectId && !p.archived)) {
      throw new Error(tMain('engine.sessionNotFound'))
    }
    // Resolve the target from the session. Never accept a repo path from a Git action.
    const changedFiles = session.changedFiles.flatMap(file => {
      if (!path.isAbsolute(file.path)) return session.projectId === projectId ? [file] : []
      if (!mount.workspacePath || !file.path.startsWith(mount.workspacePath + path.sep)) return []
      return [{ ...file, path: path.relative(mount.workspacePath, file.path) }]
    })
    return { ...session, ...mount, changedFiles }
  }
  const ordinarySession = async (id: string, projectId?: string) => {
    const session = await reviewSession(id, projectId)
    if (!session?.workspacePath) {
      throw new Error(getMainLocale().startsWith('zh') ? '当前空间中找不到该工作目录。' : 'Workspace unavailable in this space.')
    }
    return session
  }
  const isolateSession = (session: LocalSession, options: PersonalWorktreeOptions) =>
    personalWorktrees.create(session.workspacePath!, options, session.personalWorktree,
      session.worktreePath === session.workspacePath ? session.worktreeBranch : null)
  const isolatedSession = async (id: string) => {
    const session = await ordinarySession(id)
    if (!session.personalWorktree || session.personalWorktree.workspacePath !== session.workspacePath) {
      throw new Error(getMainLocale().startsWith('zh') ? '会话未关联独立工作树。' : 'No isolated worktree for this chat.')
    }
    return session.personalWorktree
  }

  // ─── Requirement Workflow AI Engines (Req #1, #3, #4, #5) ──────────────
  const sendOrQueueToSession = async (
    sessionId: string,
    prompt: string
  ): Promise<{ ok: boolean; queued?: boolean; error?: string }> => {
    const existing = await agentEngine.getSession(sessionId)
    if (!existing) return { ok: false, error: tMain('engine.sessionNotFound') }
    if (existing.status === 'running' || existing.status === 'waiting_approval') {
      const q = await agentEngine.enqueueMessage(sessionId, { text: prompt, automated: true })
      return { ok: q.ok, queued: true, error: q.error }
    }
    const sent = await agentEngine.sendMessage(sessionId, { text: prompt, automated: true })
    return { ok: sent.ok, queued: false, error: sent.error }
  }

  const resolveRequirementProjects = async (
    requirementId: string, code: string, ids: string[], spaceKey: string,
    existing: ProjectMount[] = [], useWorktree = true
  ) => {
    const registered = await projectStore.list(spaceKey)
    const projects = [...new Set(ids)].map(id => {
      const project = registered.find(p => p.id === id && !p.archived)
      if (!project) throw new Error(getMainLocale().startsWith('zh') ? '当前空间中找不到该项目。' : 'Project unavailable in this space.')
      return project
    })
    const mounts: ProjectMount[] = []
    let worktree: WorktreeInfo | null = null
    // Worktree creation writes a shared registry. Preserve selection order and serialize those writes.
    for (const project of projects) {
      const current = existing.find(m => m.projectId === project.id)
      if (current) {
        mounts.push(current)
        continue
      }
      const folder = project.folderPath
      if (folder && !(await stat(folder)).isDirectory()) throw new Error(tMain('workspace.outsideRoot'))
      const wt = useWorktree && folder ? await worktreeManager.ensureWorktree({
        requirementId, requirementCode: code || requirementId.slice(0, 8),
        projectId: project.id, projectName: project.name, projectFolderPath: folder,
        worktreeSetup: project.worktreeSetup ?? null
      }) : null
      if (!mounts.length) worktree = wt
      mounts.push({
        projectId: project.id, workspacePath: wt?.worktreePath ?? folder,
        worktreePath: wt?.isGitWorktree ? wt.worktreePath : null,
        worktreeBranch: wt?.isGitWorktree ? wt.branch : null
      })
    }
    return { mounts, worktree }
  }

  const saveRequirementProjects = async (
    requirementId: string, stageId: string | null, sessionId: string | undefined, mounts: ProjectMount[], source: 'manual' | 'agent'
  ) => {
    const bindings = stageId ? await worktreeManager.setStageBinding(stageId, requirementId, mounts[0]?.projectId ?? null, {
      source,
      additionalProjectIds: mounts.slice(1).map(m => m.projectId),
      spaceKey: spaceManager.getActiveSpaceKey()
    }) : null
    broadcast(IPC_CHANNELS.REQUIREMENT_EVENT_BOT_EFFECT, {
      type: 'projects_changed', requirementId, sessionId, binding: stageId ? bindings?.[stageId] : undefined, mounts
    })
  }

  const setRequirementProjects = async (input: SetRequirementProjectsInput, currentTurn?: () => boolean) => {
    const { requirementId, requirementCode, stageId, projectIds, sessionId } = input
    const spaceKey = workbenchSpaceKey()
    const tab = sessionId ? await agentEngine.getSession(sessionId) : null
    if ((!stageId && !sessionId) || !requirementId || (!currentTurn && !canUseActiveAgentSpace(spaceKey)) ||
        (sessionId && (!tab || tab.requirementId !== requirementId || (tab.requirementStageId ?? null) !== stageId ||
          tab.spaceKey !== spaceKey || tab.personalWorktree || tab.peerTask || tab.groupSessionId ||
          tab.sessionRole === 'requirement_bot'))) throw new Error(tMain('engine.sessionNotFound'))
    if (!currentTurn && tab && (tab.status === 'running' || tab.status === 'waiting_approval' || tab.queuedMessages.length)) {
      throw new Error(tMain('engine.busySend'))
    }
    const { mounts } = await resolveRequirementProjects(requirementId, requirementCode, projectIds, spaceKey,
      tab ? projectMounts(tab) : [])
    if (spaceKey !== workbenchSpaceKey() || (currentTurn ? !currentTurn() : !canUseActiveAgentSpace(spaceKey))) {
      throw new Error(tMain('engine.sessionNotFound'))
    }
    if (tab) await agentEngine.setRequirementMounts(tab, mounts, Boolean(currentTurn))
    await saveRequirementProjects(requirementId, stageId, sessionId, mounts, currentTurn ? 'agent' : 'manual')
    return mounts
  }

  const createRequirementSessionUnified = async (
    input: CreateRequirementSessionInput
  ): Promise<CreateRequirementSessionResult> => {
    try {
      await projectStore.init()
      await worktreeManager.init()

      const spaceKey = spaceManager.getActiveSpaceKey()
      const binding = input.requirementStageId && !input.isolate && input.additionalProjectIds === undefined
        ? (await worktreeManager.getStageBindings(spaceKey))[input.requirementStageId] : undefined
      const extraIds = input.additionalProjectIds ?? (binding && binding.requirementId === input.requirementId &&
        binding.localProjectId === input.projectId ? binding.additionalProjectIds : undefined)
      const ids = input.projectId ? [input.projectId, ...extraIds ?? []] : []
      const { mounts: [primary, ...additionalProjects], worktree } = await resolveRequirementProjects(
        input.requirementId ?? '', input.requirementCode ?? '', ids, spaceKey, [],
        input.useWorktree !== false && Boolean(input.requirementId)
      )
      if (spaceKey !== spaceManager.getActiveSpaceKey() || (input.isolate && (!primary?.workspacePath ||
          additionalProjects.length || !input.requirementId || !spaceManager.isCurrentEnterpriseSpace(spaceKey)))) {
        throw new Error(getMainLocale().startsWith('zh') ? '请在当前团队选择本地 Git 项目。' : 'Select a Git project in the current team.')
      }
      let tabOrder = input.tabOrder ?? null
      if (tabOrder === null && input.requirementId) {
        const existingReqSessions = await agentEngine.listRequirementSessions(input.requirementId)
        const maxOrder = existingReqSessions.reduce(
          (acc, s) => (typeof s.tabOrder === 'number' ? Math.max(acc, s.tabOrder) : acc),
          -1
        )
        tabOrder = maxOrder + 1
      }

      const fallbackTitle =
        input.title?.trim() ||
        (input.requirementStageName && input.requirementTitle
          ? `${input.requirementStageName} · ${input.requirementTitle}`.slice(0, 36)
          : input.requirementTitle?.trim() || undefined)

      const resolvedTitleSource =
        input.titleSource ?? (input.title?.trim() ? 'user' : 'default')

      const { session, created } = await agentEngine.openSession({
        reuseEmpty: input.reuseEmpty && !input.initialPrompt?.trim(),
        isolate: input.isolate,
        agentType: input.agentType,
        modelId: input.modelId,
        reasoningEffort: input.reasoningEffort,
        serviceTier: input.serviceTier,
        permissionMode: input.permissionMode,
        title: fallbackTitle,
        titleSource: resolvedTitleSource,
        projectId: primary?.projectId ?? null,
        workspacePath: primary?.workspacePath ?? null,
        worktreePath: primary?.worktreePath ?? null,
        worktreeBranch: primary?.worktreeBranch ?? null,
        requirementId: input.requirementId ?? null,
        requirementCode: input.requirementCode ?? null,
        requirementTitle: input.requirementTitle ?? null,
        requirementStageId: input.requirementStageId ?? null,
        requirementGroupSessionId: input.requirementGroupSessionId ?? null,
        requirementContextEnabled: input.requirementContextEnabled !== false,
        lastSyncedRequirementGroupSeq: 0,
        initialSystemContext: input.initialSystemContext ?? null,
        tabOrder
      }, { worktrees: personalWorktrees, sourceBranch: primary?.worktreeBranch, additionalProjects })

      if (!session.personalWorktree && input.requirementId && input.requirementStageId && input.saveStageBinding !== false &&
          (primary || input.saveStageBinding === true)) {
        await saveRequirementProjects(input.requirementId, input.requirementStageId, session.id, projectMounts(session), 'manual')
      }

      let serverSessionId: string | null = null
      if (created && input.requirementId && spaceManager.getActiveKind() === 'enterprise') {
        const mirrored = await enterpriseBridge
          .createServerSession({
            title: session.title,
            requirementId: input.requirementId,
            requirementStageId: input.requirementStageId ?? null,
            activeAgentKind: session.agentType,
            modelId: session.modelId ?? null,
            reasoningEffort: session.reasoningEffort ?? null,
            workspacePath: session.workspacePath ?? undefined,
            mode: 'direct'
          })
          .catch(() => null)
        if (mirrored?.ok && mirrored.session) {
          serverSessionId = mirrored.session.id
        }
      }

      let initialSendResult = null
      if (input.initialPrompt?.trim()) {
        initialSendResult = await agentEngine.sendMessage(session.id, {
          text: input.initialPrompt.trim()
        })
      }

      return {
        ok: true,
        session: (await agentEngine.getSession(session.id)) ?? session,
        worktree,
        serverSessionId,
        initialSendResult
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  const migrateSessionToRequirementUnified = async (
    input: MigrateSessionToRequirementInput,
    opts?: { fromAgentTurn?: boolean; requirement?: Requirement }
  ): Promise<MigrateSessionToRequirementResult> => {
    try {
      await projectStore.init()
      await worktreeManager.init()

      const spaceKey = workbenchSpaceKey()
      const existing = await agentEngine.getSession(input.sessionId)
      if (
        !existing ||
        existing.spaceKey !== spaceKey ||
        existing.groupSessionId ||
        existing.sessionRole === 'requirement_bot' ||
        existing.peerTask
      ) {
        throw new Error(tMain('engine.sessionNotFound'))
      }
      if (existing.requirementId && existing.requirementId !== input.requirementId) {
        throw new Error(
          getMainLocale().startsWith('zh')
            ? '当前会话已关联到其他需求，无法直接迁移。'
            : 'Session already belongs to another requirement.'
        )
      }
      if (existing.requirementId === input.requirementId) {
        return {
          ok: true,
          alreadyAttached: true,
          session: existing,
          worktree: null,
          workspaceChanged: false
        }
      }

      const registered = (await projectStore.list(spaceKey)).filter((p) => !p.archived)
      const findRegisteredByPath = (dir: string | null | undefined) => {
        if (!dir?.trim()) return null
        const resolved = path.resolve(dir.trim())
        return (
          registered.find(
            (p) => p.folderPath?.trim() && path.resolve(p.folderPath.trim()) === resolved
          ) ?? null
        )
      }

      const keepPersonalWorktree =
        Boolean(existing.personalWorktree) &&
        input.projectId === undefined &&
        input.additionalProjectIds === undefined

      let mounts: ProjectMount[] | undefined
      let worktree: WorktreeInfo | null = null
      let keepExistingWorkspace = keepPersonalWorktree

      if (!keepPersonalWorktree) {
        const effectiveProjectId =
          input.projectId !== undefined
            ? input.projectId
            : (existing.projectId && registered.some((p) => p.id === existing.projectId)
                ? existing.projectId
                : (findRegisteredByPath(existing.workspacePath)?.id ?? null))

        if (effectiveProjectId) {
          const binding =
            input.requirementStageId && input.additionalProjectIds === undefined
              ? (await worktreeManager.getStageBindings(spaceKey))[input.requirementStageId]
              : undefined
          const mappedAdditionalIds =
            input.additionalProjectIds !== undefined
              ? input.additionalProjectIds
              : existing.additionalDirectories?.length
                ? existing.additionalDirectories
                    .map((dir) => findRegisteredByPath(dir)?.id ?? null)
                    .filter((id): id is string => Boolean(id && id !== effectiveProjectId))
                : binding &&
                    binding.requirementId === input.requirementId &&
                    binding.localProjectId === effectiveProjectId
                  ? (binding.additionalProjectIds ?? [])
                  : []
          const ids = [effectiveProjectId, ...mappedAdditionalIds]
          const shouldUseWorktree =
            typeof input.useWorktree === 'boolean'
              ? input.useWorktree
              : existing.changedFiles.length === 0 && !existing.personalWorktree
          const resolved = await resolveRequirementProjects(
            input.requirementId,
            input.requirementCode ?? '',
            ids,
            spaceKey,
            [],
            shouldUseWorktree
          )
          mounts = resolved.mounts
          worktree = resolved.worktree
        } else if (input.projectId === null) {
          mounts = []
        } else if (existing.workspacePath && input.projectId === undefined) {
          keepExistingWorkspace = true
        }
      }

      if (spaceKey !== workbenchSpaceKey()) {
        throw new Error(tMain('enterprise.signInRequired'))
      }

      const migrated = await agentEngine.migrateSessionToRequirement(existing.id, {
        requirementId: input.requirementId,
        requirementCode: input.requirementCode ?? null,
        requirementTitle: input.requirementTitle ?? null,
        requirementStageId: input.requirementStageId ?? null,
        requirementStageName: input.requirementStageName ?? null,
        requirementGroupSessionId: input.requirementGroupSessionId ?? null,
        mounts,
        keepExistingWorkspace,
        title: input.title ?? null,
        fromAgentTurn: opts?.fromAgentTurn,
        expectedSpaceKey: spaceKey
      })

      let savedBinding: StageProjectBinding | undefined
      const finalMounts = projectMounts(migrated.session)
      if (
        !migrated.alreadyAttached &&
        !migrated.session.personalWorktree &&
        input.requirementStageId &&
        input.saveStageBinding !== false &&
        finalMounts.length > 0
      ) {
        const bindings = await worktreeManager.setStageBinding(
          input.requirementStageId,
          input.requirementId,
          finalMounts[0]!.projectId,
          {
            source: opts?.fromAgentTurn ? 'agent' : 'manual',
            additionalProjectIds: finalMounts.slice(1).map((m) => m.projectId),
            spaceKey
          }
        )
        savedBinding = bindings[input.requirementStageId]
      }

      let serverSessionId: string | null = null
      if (
        !migrated.alreadyAttached &&
        !input.skipServerMirror &&
        spaceManager.isCurrentEnterpriseSpace(spaceKey)
      ) {
        const mirrored = await enterpriseBridge
          .createServerSession({
            title: migrated.session.title,
            requirementId: input.requirementId,
            requirementStageId: input.requirementStageId ?? null,
            activeAgentKind: migrated.session.agentType,
            modelId: migrated.session.modelId ?? null,
            reasoningEffort: migrated.session.reasoningEffort ?? null,
            workspacePath: migrated.session.workspacePath ?? undefined,
            mode: 'direct'
          })
          .catch(() => null)
        if (mirrored?.ok && mirrored.session) {
          serverSessionId = mirrored.session.id
        }
      }

      broadcast(IPC_CHANNELS.REQUIREMENT_EVENT_BOT_EFFECT, {
        type: 'session_migrated',
        requirementId: input.requirementId,
        requirement: opts?.requirement,
        session: migrated.summary,
        binding: savedBinding,
        focus: input.focus !== false
      })

      return {
        ok: true,
        alreadyAttached: migrated.alreadyAttached,
        session: migrated.session,
        worktree,
        workspaceChanged: migrated.workspaceChanged,
        serverSessionId
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  const listEnterpriseProjectsForSpace = async (spaceKey: string): Promise<MatcherEnterpriseProject[]> => {
    if (spaceKey === PERSONAL_SPACE_KEY || !spaceManager.isCurrentEnterpriseSpace(spaceKey)) return []
    const cached = matcherEnterpriseProjectsCache.get(spaceKey)
    if (cached && cached.expiresAt > Date.now()) return cached.data
    try {
      const res = await enterpriseBridge.listProjects()
      const data: MatcherEnterpriseProject[] = res.ok
        ? (res.projects ?? []).map((p) => ({
            id: p.id,
            name: p.name,
            slug: p.slug,
            description: p.description ?? null,
            gitRemote: p.gitRemote ?? null,
            gitRemoteAliases: p.gitRemoteAliases ?? [],
            status: p.status
          }))
        : []
      if (res.ok) {
        matcherEnterpriseProjectsCache.set(spaceKey, { expiresAt: Date.now() + MATCHER_CONTEXT_TTL_MS, data })
      }
      return data
    } catch {
      return []
    }
  }

  const listKnowledgeTermsForSpace = async (spaceKey: string): Promise<MatcherKnowledgeTerm[]> => {
    if (spaceKey === PERSONAL_SPACE_KEY || !spaceManager.isCurrentEnterpriseSpace(spaceKey)) return []
    const cached = matcherKnowledgeTermsCache.get(spaceKey)
    if (cached && cached.expiresAt > Date.now()) return cached.data
    try {
      const catalog = await enterpriseBridge.getKnowledgeCatalog()
      const data: MatcherKnowledgeTerm[] = (catalog?.domains ?? []).map((d) => ({
        id: d.id,
        name: d.name,
        aliases: d.aliases ?? [],
        projectIds: d.projectIds ?? [],
        kind: 'domain'
      }))
      matcherKnowledgeTermsCache.set(spaceKey, { expiresAt: Date.now() + MATCHER_CONTEXT_TTL_MS, data })
      return data
    } catch {
      return []
    }
  }

  const listHistoricalBindingsForSpace = async (spaceKey: string): Promise<MatcherHistoricalBinding[]> => {
    try {
      const [bindings, summaries] = await Promise.all([
        worktreeManager.getStageBindings(spaceKey).catch(() => ({} as Record<string, StageProjectBinding>)),
        agentEngine.listSessions(spaceKey).catch(() => [])
      ])
      const reqMetaById = new Map<string, { code: string | null; title: string; updatedAt: string }>()
      const out: MatcherHistoricalBinding[] = []
      const seen = new Set<string>()
      const reqSummaries = summaries
        .filter((s) => Boolean(s.requirementId) && s.sessionRole !== 'requirement_bot')
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 30)
      const fullSessions = await Promise.all(
        reqSummaries.map((s) => agentEngine.getSession(s.id).catch(() => null))
      )
      for (let i = 0; i < reqSummaries.length; i += 1) {
        const s = reqSummaries[i]!
        const full = fullSessions[i]
        const reqId = s.requirementId!
        const code = full?.requirementCode?.trim() || null
        const title = full?.requirementTitle?.trim() || s.title?.trim() || ''
        if (title) {
          const prev = reqMetaById.get(reqId)
          if (!prev || s.updatedAt > prev.updatedAt) {
            reqMetaById.set(reqId, { code, title, updatedAt: s.updatedAt })
          }
        }
        if (s.projectId && title) {
          const key = `${reqId}::${s.projectId}`
          if (!seen.has(key)) {
            seen.add(key)
            out.push({
              requirementCode: code,
              requirementTitle: title,
              localProjectId: s.projectId,
              updatedAt: s.updatedAt
            })
          }
        }
      }
      for (const b of Object.values(bindings)) {
        if (!b.localProjectId) continue
        const meta = reqMetaById.get(b.requirementId)
        if (!meta?.title) continue
        const key = `${b.requirementId}::${b.localProjectId}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({
          requirementCode: meta.code,
          requirementTitle: meta.title,
          localProjectId: b.localProjectId,
          updatedAt: b.updatedAt
        })
      }
      return out.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')).slice(0, 40)
    } catch {
      return []
    }
  }

  const projectRecommender = new RequirementProjectRecommender({
    projectStore,
    worktreeManager,
    getSettings: () => settingsStore.getSync(),
    getCachedCatalogs: () => agentEngine.getCachedCatalogsSync(),
    runFastUtilityTurn: (input) => agentEngine.runFastUtilityTurn(input),
    fetchRecentGroupMessages: async (requirementId) => {
      const res = await enterpriseBridge.getRequirementGroupContext(requirementId, {
        limit: 12,
        compact: true,
        includeContextMarkdown: false
      })
      return res.ok && res.data ? (res.data.messages as RequirementGroupMessageLike[]) : []
    },
    listRequirementSessions: (requirementId) => agentEngine.listRequirementSessions(requirementId),
    listEnterpriseProjects: () => listEnterpriseProjectsForSpace(spaceManager.getActiveSpaceKey()),
    listKnowledgeTerms: () => listKnowledgeTermsForSpace(spaceManager.getActiveSpaceKey()),
    listHistoricalBindings: () => listHistoricalBindingsForSpace(spaceManager.getActiveSpaceKey())
  })
  projectRecommenderRef = projectRecommender

  const mentionTriageManager = new MentionTriageManager({
    spaceManager,
    getCurrentUserId: () => enterpriseBridge.getCurrentUserIdSync(),
    getSettings: () => settingsStore.getSync(),
    listProjects: () => projectStore.list(),
    listRequirementSessions: (requirementId) => agentEngine.listRequirementSessions(requirementId),
    getStageBindings: () => worktreeManager.getStageBindings(spaceManager.getActiveSpaceKey()),
    runFastUtilityTurn: (input) => agentEngine.runFastUtilityTurn(input),
    runForkedRequirementTriageTurn: (input) => agentEngine.runForkedRequirementTriageTurn(input),
    fetchRequirementGroupContext: async (requirementId) => {
      const res = await enterpriseBridge.getRequirementGroupContext(requirementId, {
        limit: 20,
        compact: true,
        includeContextMarkdown: false
      })
      return res.ok && res.data ? res.data : null
    },
    resolveGroupCardAction: (requirementId, messageId, payload) =>
      enterpriseBridge.resolveGroupCardAction(requirementId, messageId, payload),
    startStage: (requirementId, stageId) =>
      enterpriseBridge.startRequirementStage(requirementId, stageId),
    sendToSession: sendOrQueueToSession,
    createAndRunSession: async (params) => {
      const settings = settingsStore.getSync()
      const res = await createRequirementSessionUnified({
        requirementId: params.requirementId,
        requirementCode: params.requirementCode ?? null,
        requirementTitle: params.requirementTitle ?? null,
        requirementStageId: params.stageId ?? null,
        requirementStageName: params.stageName ?? null,
        requirementGroupSessionId: params.groupSessionId,
        projectId: params.projectId ?? null,
        useWorktree: Boolean(params.projectId),
        agentType: settings.defaultAgentType ?? 'codex',
        title: params.title ?? null,
        requirementContextEnabled: true,
        initialPrompt: params.prompt ?? null
      })
      if (!res.ok || !res.session) {
        return { ok: false, error: res.error || 'Failed to create session' }
      }
      if (res.initialSendResult && !res.initialSendResult.ok) {
        return { ok: false, sessionId: res.session.id, error: res.initialSendResult.error }
      }
      const summary = (await agentEngine.listRequirementSessions(params.requirementId)).find(
        (s) => s.id === res.session!.id
      )
      if (summary) {
        broadcast(IPC_CHANNELS.REQUIREMENT_EVENT_BOT_EFFECT, {
          type: 'session_created',
          requirementId: params.requirementId,
          session: summary,
          focus: true
        })
      }
      return { ok: true, sessionId: res.session.id }
    },
    postGroupReply: async (groupSessionId, content) => {
      const res = await enterpriseBridge.postSessionMessage(groupSessionId, { content })
      return { ok: res.ok, error: res.error }
    },
    emitTriageEvent: (event) => broadcast(IPC_CHANNELS.REQUIREMENT_EVENT_MENTION_TRIAGE, event),
    emitBotEffect: (effect) => broadcast(IPC_CHANNELS.REQUIREMENT_EVENT_BOT_EFFECT, effect)
  })
  mentionTriageManagerRef = mentionTriageManager

  const pendingWorkflowConfirms = new Map<
    string,
    {
      resolve: (decision: RequirementWorkflowConfirmDecision) => void
      timer: NodeJS.Timeout
    }
  >()

  const requestWorkflowConfirmation = (
    req: RequirementWorkflowConfirmRequest
  ): Promise<RequirementWorkflowConfirmDecision> =>
    new Promise<RequirementWorkflowConfirmDecision>((resolve) => {
      const timer = setTimeout(() => {
        if (pendingWorkflowConfirms.delete(req.requestId)) {
          resolve('deny')
        }
      }, 120_000)
      timer.unref?.()
      pendingWorkflowConfirms.set(req.requestId, { resolve, timer })
      broadcast(IPC_CHANNELS.REQUIREMENT_EVENT_WORKFLOW_CONFIRM, req)
    })

  // Requirement tools belong to the signed-in team even when a local timer
  // continues a development chat while the foreground window shows personal work.
  const workbenchSpaceKey = () => {
    const key = spaceManager.getEnterpriseSpaceKey()
    if (!key || !spaceManager.isCurrentEnterpriseSpace(key)) throw new Error(tMain('enterprise.signInRequired'))
    return key
  }
  const workbenchMcpServer = new WorkbenchMcpServer({
    target: {
      workflowSuggestions,
      getCurrentUserId: () => enterpriseBridge.getCurrentUserIdSync(),
      getDefaultAgentType: () => settingsStore.getSync().defaultAgentType ?? 'codex',
      fetchRequirementGroupContext: async (requirementId, options) => {
        const res = await enterpriseBridge.getRequirementGroupContext(requirementId, {
          afterSeq: options?.afterSeq,
          beforeSeq: options?.beforeSeq,
          aroundSeq: options?.aroundSeq,
          window: options?.window,
          messageIds: options?.messageIds,
          limit: options?.limit ?? 8,
          compact: true,
          includeContextMarkdown: false
        })
        if (
          res.ok &&
          res.data &&
          typeof res.data.latestMessageSeq === 'number' &&
          res.data.latestMessageSeq > 0
        ) {
          agentEngine.recordRequirementGroupLatestSeq(requirementId, res.data.latestMessageSeq)
        }
        return res.ok && res.data ? res.data : null
      },
      searchRequirementGroup: (requirementId, query) =>
        enterpriseBridge.searchRequirementGroup(requirementId, query),
      setRequirementProjects,
      listLocalProjects: () => projectStore.list(workbenchSpaceKey()),
      getStageBindings: () => worktreeManager.getStageBindings(workbenchSpaceKey()),
      listWorktrees: () => worktreeManager.listWorktrees(),
      listRequirementSessions: (requirementId) => agentEngine.listRequirementSessions(requirementId, workbenchSpaceKey()),
      getLocalSession: async (sessionId) => {
        const session = await agentEngine.getSession(sessionId)
        return session?.spaceKey === workbenchSpaceKey() ? session : null
      },
      createRequirementSession: createRequirementSessionUnified,
      migrateSessionToRequirement: migrateSessionToRequirementUnified,
      sendOrQueueToSession,
      transitionStage: (requirementId, stageId, command) =>
        enterpriseBridge.transitionRequirementStage(requirementId, stageId, command),
      dispatchStageTasks: (requirementId, stageId, payload) =>
        enterpriseBridge.dispatchStageTasks(requirementId, stageId, payload),
      submitStageHandoff: (requirementId, stageId, payload) =>
        enterpriseBridge.submitStageHandoff(requirementId, stageId, payload),
      collectGitRefs: (input) =>
        collectRequirementGitRefs({
          requirementId: input.requirementId,
          stageId: input.stageId ?? null,
          projectId: input.projectId ?? null,
          worktreeManager,
          projectStore
        }),
      getStageNote: (requirementId, stageId) =>
        stageNoteStore.getNote(workbenchSpaceKey(), requirementId, stageId),
      upsertStageNote: (input) =>
        stageNoteStore.upsertSection(workbenchSpaceKey(), input),
      upsertStageNoteSections: (input) =>
        stageNoteStore.upsertSections(workbenchSpaceKey(), input),
      replaceStageNoteBrief: (input) =>
        stageNoteStore.replaceBrief(workbenchSpaceKey(), input),
      getWorkflowBroadcastPolicy: () =>
        settingsStore.getSync().aiWorkflowBroadcastPolicy ?? 'confirm',
      requestWorkflowConfirmation,
      emitBotEffect: (effect) => broadcast(IPC_CHANNELS.REQUIREMENT_EVENT_BOT_EFFECT, effect)
    },
    serverVersion: app.getVersion() || '0.1.0'
  })
  workbenchMcpServerRef = workbenchMcpServer

  const requirementBotOrchestrator = new RequirementBotOrchestrator({
    getCurrentUserId: () => enterpriseBridge.getCurrentUserIdSync(),
    getLocale: () => settingsStore.getSync().language || 'en',
    fetchGroupContext: async (requirementId, afterSeq) => {
      const res = await enterpriseBridge.getRequirementGroupContext(requirementId, {
        afterSeq,
        limit: 80,
        compact: true,
        includeContextMarkdown: false
      })
      if (
        res.ok &&
        res.data &&
        typeof res.data.latestMessageSeq === 'number' &&
        res.data.latestMessageSeq > 0
      ) {
        agentEngine.recordRequirementGroupLatestSeq(requirementId, res.data.latestMessageSeq)
      }
      return res.ok && res.data ? res.data : null
    },
    getBotThreadStatus: (requirementId, groupSessionId) =>
      agentEngine.getRequirementBotThreadStatus(requirementId, groupSessionId),
    runBotLocalTurn: (input) => agentEngine.runRequirementBotLocalTurn(input),
    advanceBotSeq: (requirementId, groupSessionId, latestSeq, postedBotSeq) =>
      agentEngine.advanceRequirementBotSeq(requirementId, groupSessionId, latestSeq, postedBotSeq),
    beginTurnLedger: (requirementId, onAction) => workbenchMcpServer.beginTurnLedger(requirementId, onAction),
    finishTurnLedger: (ledgerId) => workbenchMcpServer.finishTurnLedger(ledgerId),
    postBotReply: (groupSessionId, payload) =>
      enterpriseBridge.postGroupAgentReply(groupSessionId, {
        ...payload,
        messageKind: 'bot_reply'
      }),
    listRequirementSessions: (requirementId) => agentEngine.listRequirementSessions(requirementId),
    listLocalProjects: () => projectStore.list(),
    createRequirementSession: createRequirementSessionUnified,
    sendOrQueueToSession,
    transitionStage: (requirementId, stageId, command) =>
      enterpriseBridge.transitionRequirementStage(requirementId, stageId, command),
    dispatchStageTasks: (requirementId, stageId, payload) =>
      enterpriseBridge.dispatchStageTasks(requirementId, stageId, payload),
    submitStageHandoff: (requirementId, stageId, payload) =>
      enterpriseBridge.submitStageHandoff(requirementId, stageId, payload),
    emitBotEffect: (effect) => broadcast(IPC_CHANNELS.REQUIREMENT_EVENT_BOT_EFFECT, effect)
  })

  const buildSessionGroupContextStatus = async (
    sessionId: string
  ): Promise<RequirementSessionGroupContextStatus | null> => {
    const session = await agentEngine.getSession(sessionId)
    if (!session) return null
    const requirementId = session.requirementId ?? null
    const groupSessionId = session.requirementGroupSessionId ?? null
    const enabled = session.requirementContextEnabled !== false
    const lastSyncedSeq = session.lastSyncedRequirementGroupSeq ?? 0
    const syncedMessageCount = session.syncedGroupMessageCount ?? 0

    if (!requirementId) {
      return {
        sessionId: session.id,
        requirementId: null,
        groupSessionId,
        enabled,
        lastSyncedSeq,
        latestServerSeq: lastSyncedSeq,
        unreadCount: 0,
        syncedMessageCount,
        previewMarkdown: '',
        mountedRequirementMarkdown: ''
      }
    }

    const res = await enterpriseBridge
      .getRequirementGroupContext(requirementId, {
        limit: 1,
        compact: true,
        includeContextMarkdown: false
      })
      .catch(() => null)

    if (!res?.ok || !res.data) {
      const knownSeq = agentEngine.getRequirementGroupLatestKnownSeq(requirementId) ?? lastSyncedSeq
      return {
        sessionId: session.id,
        requirementId,
        groupSessionId,
        enabled,
        lastSyncedSeq: 0,
        latestServerSeq: knownSeq,
        unreadCount: 0,
        syncedMessageCount: 0,
        previewMarkdown: '',
        mountedRequirementMarkdown: ''
      }
    }

    const ctx = res.data
    if (typeof ctx.latestMessageSeq === 'number' && ctx.latestMessageSeq > 0) {
      agentEngine.recordRequirementGroupLatestSeq(requirementId, ctx.latestMessageSeq)
    }
    const resolvedGroupId = groupSessionId || ctx.groupSession.id
    if (!groupSessionId && resolvedGroupId) {
      await agentEngine
        .updateSession(session.id, { requirementGroupSessionId: resolvedGroupId })
        .catch(() => undefined)
    }

    const pointerMarkdown = [
      `**${ctx.requirement.code}: ${ctx.requirement.title}**`,
      '',
      `- Requirement ID: \`${ctx.requirement.id}\``,
      `- Indexed messages: \`${ctx.latestMessageSeq}\``,
      '- MCP tools: `workbench_search_group_chat` · `workbench_read_group_chat` · `workbench_get_requirement_overview`'
    ].join('\n')

    return {
      sessionId: session.id,
      requirementId,
      groupSessionId: resolvedGroupId,
      enabled,
      lastSyncedSeq: 0,
      latestServerSeq: ctx.latestMessageSeq,
      unreadCount: 0,
      syncedMessageCount: 0,
      previewMarkdown: '',
      mountedRequirementMarkdown: pointerMarkdown
    }
  }

  const codexSetupTerminals = new Set<string>()
  const terminalManager = new LazyTerminalManager({
    getMcpEnv: () =>
      spaceManager.getActiveKind() === 'enterprise' ? enterpriseBridge.getMcpEnvSync() : null,
    getIsolatedCodexHome: () => spaceManager.getPaths().codexHomeDir,
    getSettings: () => settingsStore.getSync(),
    onData: (event) => broadcast(IPC_CHANNELS.TERMINAL_DATA, event),
    onExit: (event) => {
      codexSetupTerminals.delete(event.ptyId)
      broadcast(IPC_CHANNELS.TERMINAL_EXIT, event)
    }
  })

  providerManager = new ProviderManager({
    getSettings: () => settingsStore.getSync(),
    hasLiveModels: (kind) => agentEngine.hasCachedModels(kind),
    terminalManager,
    resolveActiveRuntimeIsolation,
    resolveAgyEnv: () => accountManagerRef?.getAgentEnv('antigravity') ?? settingsStore.getSync().agentExtraEnv,
    resolveCodexCliHomeDir: () => accountManagerRef?.getActiveCodexCliHomeDirSync() ?? null,
    onDetectedAgentsUpdated: (agents) => {
      enterpriseBridge.updateDetectedAgents(agents)
    }
  })

  const accountManager = new AgentAccountManager({
    userDataPath: USER_DATA_PATH,
    getSettings: () => settingsStore.getSync(),
    resolveDetectedBinary: (kind) => providerManager?.resolveDetectedBinarySync(kind) ?? null,
    getSpaceAgyTokenPaths: (accountId) => {
      const enterpriseKey = spaceManager.getEnterpriseSpaceKey()
      const spaces = [spaceManager.getPaths(PERSONAL_SPACE_KEY, undefined, accountId)]
      if (enterpriseKey && enterpriseBridge.getCurrentUserIdSync()) {
        spaces.push(spaceManager.getPaths(enterpriseKey, undefined, accountId))
      }
      return spaces.flatMap(paths => {
        const dirs = paths.kind === 'enterprise' ? [paths.agyGeminiDir, paths.sharedAgyGeminiDir] : [paths.agyGeminiDir]
        return dirs.map(dir => path.join(dir, paths.agyAppDataDirName, 'antigravity-oauth-token'))
      })
    },
    getSpaceCodexHomeDirs: (accountId) => {
      const enterpriseKey = spaceManager.getEnterpriseSpaceKey()
      const dirs = [spaceManager.getPaths(PERSONAL_SPACE_KEY, accountId).codexHomeDir]
      if (enterpriseKey && enterpriseBridge.getCurrentUserIdSync()) {
        const paths = spaceManager.getPaths(enterpriseKey, accountId)
        dirs.push(paths.codexHomeDir, paths.sharedCodexHomeDir)
      }
      return dirs
    },
    terminalManager,
    sealer: {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plaintext: string) => safeStorage.encryptString(plaintext).toString('base64'),
      decrypt: (ciphertext: string) => safeStorage.decryptString(Buffer.from(ciphertext, 'base64'))
    },
    onAccountSwitched: async (provider) => {
      providerManager?.clearAuthCache(provider)
      await Promise.all([
        isDedicatedProvider(provider) && enterpriseBridge.onAgentAccountChanged(),
        agentEngine.onAgentAccountChanged(provider)
      ])
      broadcastSpaceState()
      quotaManagerRef?.onAccountChanged(provider)
      void providerManager?.refresh({ refresh: true, probeAuth: true, agentType: provider }).catch(() => undefined)
    }
  })
  accountManagerRef = accountManager
  async function activeSchedules(spaceKey = spaceManager.getActiveSpaceKey()): Promise<LocalSchedules | null> {
    // The foreground view controls what the renderer can see. Scheduled runs
    // belong to the signed-in member and the original provider account.
    const canRun = () => spaceKey === PERSONAL_SPACE_KEY || spaceManager.isCurrentEnterpriseSpace(spaceKey)
    const isActive = () => canUseActiveAgentSpace(spaceKey)
    if (!canRun()) return null
    if (spaceKey !== PERSONAL_SPACE_KEY) {
      await Promise.all([projectStore.list(spaceKey), agentEngine.ensureSpaceLoaded(spaceKey)])
      if (!canRun()) return null
    }
    let store = scheduleStores.get(spaceKey)
    if (!store) {
      const paths = spaceManager.getPaths(spaceKey)
      const projectForTask = (id: string) => {
        const project = projectStore.getSync(id, spaceKey)
        return project && !project.archived ? project : undefined
      }
      store = new LocalSchedules({
        worktrees: personalWorktrees,
        root: paths.rootDir,
        scratch: paths.scratchDir,
        spaceKey,
        isActive,
        canRun,
        canUseSession: session => canRun() && !session.groupSessionId && session.sessionRole !== 'requirement_bot' &&
          (!session.projectId || !!projectForTask(session.projectId)),
        project: projectForTask,
        account: agent => !hasManagedAccounts(agent) ? { id: null, label: null } : ({
          id: accountManager.getActiveAccountIdSync(agent),
          label: accountManager.getActiveAccountLabelSync(agent)
        }),
        online: () => !isQuitting && net.isOnline(),
        engine: agentEngine,
        changed: change => {
          const visible = isActive()
          if (visible) broadcast(IPC_CHANNELS.AGENT_SCHEDULES_CHANGED, change)
          const outcome = change.outcome
          if (!outcome || !canRun()) return
          const prefs = settingsStore.getSync()
          if (!(outcome.state === 'finished' ? prefs.notifyOnComplete : prefs.notifyOnError)) return
          const zh = getMainLocale().startsWith('zh')
          // Never include a task name, project, prompt or error text on the lock screen.
          const space = spaceKey === PERSONAL_SPACE_KEY ? (zh ? '个人空间' : 'Personal') : (zh ? '团队空间' : 'Team')
          const label = scheduleRunLabels(zh)[outcome.state]
          const body = visible ? label : zh ? label + '，请在' + space + '查看运行记录。' : label + '. View runs in ' + space + '.'
          showOsNotification(zh ? 'TBoat 定时任务' : 'TBoat scheduled task', body, {
            onClick: () => {
              if (isActive()) broadcast(IPC_CHANNELS.AGENT_SCHEDULES_CHANGED, {
                spaceKey, openRun: outcome.id
              })
            }
          })
        }
      })
      scheduleStores.set(spaceKey, store)
    }
    await store.start()
    return store
  }

  async function startSpaceSchedules() {
    const team = spaceManager.getEnterpriseSpaceKey()
    const keys = team && spaceManager.isCurrentEnterpriseSpace(team) ? [PERSONAL_SPACE_KEY, team] : [PERSONAL_SPACE_KEY]
    for (const [key, store] of scheduleStores) {
      if (!keys.includes(key)) await store.interruptRuns().catch(() => console.warn('[schedules] Unable to record interrupted runs'))
    }
    await Promise.all(keys.map(async key => {
      try {
        await activeSchedules(key)
      } catch {
        console.warn('[schedules] Unable to load schedules')
      }
    }))
  }

  const unsubscribeAccounts = accountManager.subscribe((state) => {
    broadcast(IPC_CHANNELS.ACCOUNTS_EVENT_UPDATE, state)
  })

  // ─── Embedded Browser & Loopback AI Control Server ──────────────────────
  let browserControlConfig: BrowserMcpConfig | null = null
  let computerControlConfig: ComputerMcpConfig | null = null

  const browserManager = new EmbeddedBrowserManager({
    getMainWindow: () => mainWindow,
    userDataPath: USER_DATA_PATH,
    controlServerUrl: () => browserControlServerRef?.getConnectionInfo()?.baseUrl ?? null,
    onStateChanged: (snapshot) => broadcast(IPC_CHANNELS.BROWSER_EVENT_STATE_CHANGED, snapshot),
    onFindResult: (result) => broadcast(IPC_CHANNELS.BROWSER_EVENT_FIND_RESULT, result),
    onElementGrabbed: (element) => broadcast(IPC_CHANNELS.BROWSER_EVENT_ELEMENT_GRABBED, element),
    onShortcut: (action) => broadcast(IPC_CHANNELS.BROWSER_EVENT_SHORTCUT, action)
  })

  const browserControlServer = new BrowserControlServer({
    target: browserManager,
    serverVersion: app.getVersion() || '0.1.0'
  })
  browserControlServerRef = browserControlServer

  const isComputerUseEnabled = (): boolean =>
    process.platform === 'darwin' && settingsStore.getSync().computerUseEnabled

  const computerManager = new ComputerSidecarManager({
    getEnabled: isComputerUseEnabled,
    getOverlayEnabled: () => settingsStore.getSync().computerUseOverlayEnabled,
    resourcesPath: process.resourcesPath,
    onStateChanged: (snapshot) => broadcast(IPC_CHANNELS.COMPUTER_EVENT_STATE_CHANGED, snapshot)
  })

  const computerControlServer = new ComputerControlServer(computerManager, {
    isEnabled: isComputerUseEnabled
  })
  computerControlServerRef = computerControlServer

  async function startWorkbenchMcpRuntime(): Promise<void> {
    try {
      const conn = await workbenchMcpServer.start()
      agentEngine.setWorkbenchMcpConfig(conn)
    } catch (err) {
      console.error('[TBoat] Failed to start workbench MCP server:', err)
    }
  }

  async function startLocalKnowledgeMcpRuntime(): Promise<void> {
    try {
      await localKnowledgeMcpRouter.start()
    } catch (err) {
      console.error('[TBoat] Failed to start local knowledge MCP router:', err)
    }
  }

  async function startSubagentMcpRuntime(): Promise<void> {
    try {
      await subagentMcpServer.start()
    } catch (err) {
      console.error('[TBoat] Failed to start subagent MCP server:', err)
    }
  }

  async function startBrowserControlRuntime(): Promise<void> {
    try {
      const [conn, shim] = await Promise.all([
        browserControlServer.start(),
        ensureBrowserCliShim(USER_DATA_PATH).catch(() => null)
      ])
      browserControlConfig = {
        mcpUrl: conn.mcpUrl,
        baseUrl: conn.baseUrl,
        token: conn.token,
        ...(shim?.binDir ? { binDir: shim.binDir } : {})
      }
      agentEngine.setBrowserControlConfig(browserControlConfig)
      terminalManager.setBrowserEnvProvider(() =>
        browserControlConfig
          ? {
              baseUrl: browserControlConfig.baseUrl,
              token: browserControlConfig.token,
              binDir: browserControlConfig.binDir
            }
          : null
      )
      broadcast(IPC_CHANNELS.BROWSER_EVENT_STATE_CHANGED, browserManager.getState())
    } catch (err) {
      console.error('[TBoat] Failed to start embedded browser control server:', err)
    }
  }

  async function startComputerControlRuntime(): Promise<void> {
    try {
      const [conn, shim] = await Promise.all([
        computerControlServer.start(),
        ensureComputerCliShim(USER_DATA_PATH).catch(() => null)
      ])
      computerControlConfig = {
        mcpUrl: conn.mcpUrl,
        baseUrl: conn.baseUrl,
        token: conn.token,
        ...(shim?.binDir ? { binDir: shim.binDir } : {})
      }
      agentEngine.setComputerControlConfig(computerControlConfig)
      terminalManager.setComputerEnvProvider(() =>
        isComputerUseEnabled() && computerControlConfig
          ? {
              baseUrl: computerControlConfig.baseUrl,
              token: computerControlConfig.token,
              binDir: computerControlConfig.binDir
            }
          : null
      )
    } catch (err) {
      console.error('[TBoat] Failed to start computer use control server:', err)
    }
  }

  function isEmbeddedBrowserFocused(): boolean {
    if (!mainWindow || mainWindow.isDestroyed()) return false
    const focused = webContents.getFocusedWebContents()
    if (!focused || focused.isDestroyed() || focused.id === mainWindow.webContents.id) {
      return false
    }
    const state = browserManager.getState()
    if (!state.visible || !state.activeTabId) return false
    for (const child of mainWindow.contentView.children) {
      const maybeWc = (child as { webContents?: WebContents }).webContents
      if (maybeWc && !maybeWc.isDestroyed() && maybeWc.id === focused.id) {
        return true
      }
    }
    return false
  }

  // ─── AI Provider Quota Manager ──────────────────────────────────────────
  const isMainWindowActive = (): boolean =>
    Boolean(
      mainWindow &&
        !mainWindow.isDestroyed() &&
        mainWindow.isVisible() &&
        !mainWindow.isMinimized() &&
        mainWindow.isFocused()
    )

  const quotaManager = new QuotaManager({
    getSettings: () => settingsStore.getSync(),
    isWindowActive: isMainWindowActive,
    getActiveCodexHomeDir: () => accountManager.getActiveCodexCliHomeDirSync(),
    getActiveAgyIsolation: () => {
      const paths = spaceManager.getPaths()
      return {
        agyGeminiDir: paths.agyGeminiDir,
        agyAppDataDirName: paths.agyAppDataDirName
      }
    },
    readCodexRateLimits: () => agentEngine.readCodexRateLimits(),
    readExternalQuota: async (kind) => {
      const installed = (await providerManager!.getProviders()).find(p => p.id === kind && p.installed)
      const settings = settingsStore.getSync()
      return readExternalQuota(kind, agentEnabled(settings.enabledAgents, kind) ? installed?.binaryPath ?? null : null,
        accountManager.getAgentEnv(kind), () => agentEngine.readAcpQuota(kind))
    },
    probeAgyUsage: (options) => providerManager!.probeAgyUsage(options),
    clearAgyUsageCache: () => providerManager!.clearAgyUsageCache()
  })
  quotaManagerRef = quotaManager

  agentEngine.setCodexRateLimitsListener((payload) => {
    quotaManager.ingestCodexRateLimitNotification(payload)
  })
  const unsubscribeQuota = quotaManager.subscribe((state) => {
    broadcast(IPC_CHANNELS.QUOTA_EVENT_UPDATE, state)
  })

  const codexUpdates = new CodexUpdates({
    providers: providerManager,
    settings: () => settingsStore.getSync(),
    busy: () => agentEngine.isCodexBusy() || accountManager.hasPendingLogin('codex') ||
      codexSetupTerminals.size > 0 || enterpriseBridge.getConnectorStatusSnapshot().activeJobCount > 0,
    installed: () => agentEngine.invalidateProviderCache('codex'),
    notify: state => broadcast(IPC_CHANNELS.CODEX_UPDATE_EVENT, state)
  })

  const desktopUpdateChecker = new DesktopUpdateChecker({
    currentVersion: app.getVersion() || '0.1.0',
    settingsStore,
    onStatusChange: (status) => broadcast(IPC_CHANNELS.UPDATES_EVENT_STATUS, status)
  })

  const onSystemResume = () => {
    for (const store of scheduleStores.values()) store.resumed()
    if (enterpriseBridge.getAuthStateSnapshot().authenticated) {
      if (enterpriseBridge.getConnectionStateSync() === 'offline') {
        void enterpriseBridge.retryConnection().catch(() => undefined)
      } else {
        void enterpriseBridge.reconnectNotifications().catch(() => undefined)
      }
    }
  }

  async function performGracefulQuit(): Promise<void> {
    isQuitting = true
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        powerMonitor.off('resume', onSystemResume)
        schedulesEnabled = false
        await Promise.all([...scheduleStores.values()].map(store => store.stop()))
        await codexUpdates.stop()
        desktopUpdateChecker.dispose()
        unsubscribeAccounts()
        unsubscribeQuota()
        agentEngine.setCodexRateLimitsListener(null)
        agentEngine.setBrowserControlConfig(null)
        agentEngine.setComputerControlConfig(null)
        agentEngine.setWorkbenchMcpConfig(null)
        agentEngine.setSubagentMcpServer(null)
        terminalManager.setBrowserEnvProvider(undefined)
        terminalManager.setComputerEnvProvider(undefined)
        quotaManager.dispose()
        terminalManager.disposeAll()
        browserManager.dispose()
        await Promise.allSettled([
          accountManager.dispose(),
          computerManager.dispose(),
          computerControlServer.stop(),
          browserControlServer.stop(),
          workbenchMcpServer.stop(),
          localKnowledgeMcpRouter.stop(),
          subagentMcpServer.stop(),
          agentEngine.disposeAll(),
          enterpriseBridge.shutdown()
        ])
        if (tray && !tray.isDestroyed()) {
          tray.destroy()
          tray = null
        }
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.destroy()
        }
        didCleanup = true
      })()
    }
    await cleanupPromise
    app.exit(0)
  }

  function updateTray(status: TboatConnectorStatus): void {
    if (!tray || tray.isDestroyed()) return
    if (lastTrayConnected !== status.connected) {
      lastTrayConnected = status.connected
      tray.setImage(createTrayIcon(status.connected))
    }

    const label = status.connected
      ? tMain('tray.connected', { nodeName: status.nodeName })
      : status.running || status.connecting
        ? tMain('tray.connecting')
        : tMain('tray.localMode')

    const enabledMap = settingsStore.getSync().enabledAgents
    const ready = status.detectedAgents.filter(
      (a) => a.available && agentEnabled(enabledMap, a.kind)
    )
    const agentsText =
      ready.length > 0
        ? ready.map((a) => agentName(a.kind)).join(' + ')
        : tMain('tray.noAgents')

    tray.setToolTip(label)
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label, enabled: false },
        {
          label: tMain('tray.statusLine', { agents: agentsText, count: status.syncedSkillCount }),
          enabled: false
        },
        { type: 'separator' },
        { label: tMain('tray.open'), click: () => showAndFocusWindow() },
        {
          label: tMain('tray.syncSkills'),
          enabled: status.running,
          click: () => {
            void enterpriseBridge.syncSkillsNow().then((res) => {
              showOsNotification(
                tMain('tray.syncNotifyTitle'),
                res.ok
                  ? tMain('tray.syncNotifySuccess', { count: res.summary?.activeCount ?? 0 })
                  : res.error || tMain('tray.syncNotifyFailed')
              )
            })
          }
        },
        { type: 'separator' },
        { label: tMain('tray.quit'), click: () => void performGracefulQuit() }
      ])
    )
  }

  function setupTray(): void {
    if (isBackgroundLaunch || !settingsStore.getSync().showTrayIcon) return
    if (tray && !tray.isDestroyed()) return
    try {
      const initial = enterpriseBridge.getConnectorStatusSnapshot()
      lastTrayConnected = initial.connected
      tray = new Tray(createTrayIcon(initial.connected))
      tray.on('double-click', () => showAndFocusWindow())
      updateTray(initial)
    } catch {
      // Tray optional in headless setups
    }
  }

  function setupApplicationMenu(): void {
    const isMac = process.platform === 'darwin'
    const template: MenuItemConstructorOptions[] = [
      ...(isMac
        ? [
            {
              label: 'TBoat',
              submenu: [
                { role: 'about' as const, label: tMain('menu.about') },
                { type: 'separator' as const },
                {
                  label: tMain('menu.syncSkills'),
                  accelerator: 'CmdOrCtrl+Shift+S',
                  click: () => {
                    void enterpriseBridge.syncSkillsNow()
                  }
                },
                { type: 'separator' as const },
                { role: 'hide' as const, label: tMain('menu.hide') },
                { role: 'hideOthers' as const, label: tMain('menu.hideOthers') },
                { role: 'unhide' as const, label: tMain('menu.showAll') },
                { type: 'separator' as const },
                {
                  label: tMain('menu.quit'),
                  accelerator: 'CmdOrCtrl+Q',
                  click: () => void performGracefulQuit()
                }
              ]
            }
          ]
        : []),
      {
        label: tMain('menu.edit'),
        submenu: [
          { role: 'undo', label: tMain('menu.undo') },
          { role: 'redo', label: tMain('menu.redo') },
          { type: 'separator' },
          { role: 'cut', label: tMain('menu.cut') },
          { role: 'copy', label: tMain('menu.copy') },
          { role: 'paste', label: tMain('menu.paste') },
          { role: 'selectAll', label: tMain('menu.selectAll') }
        ]
      },
      {
        label: tMain('menu.view'),
        submenu: [
          {
            label: tMain('menu.reload'),
            accelerator: 'CmdOrCtrl+R',
            click: (_menuItem, win) => {
              if (isEmbeddedBrowserFocused()) {
                broadcast(
                  IPC_CHANNELS.BROWSER_EVENT_SHORTCUT,
                  'reload' satisfies BrowserShortcutAction
                )
                return
              }
              const target = win instanceof BrowserWindow && !win.isDestroyed() ? win : mainWindow
              if (target && !target.isDestroyed()) {
                target.webContents.reload()
              }
            }
          },
          {
            label: tMain('menu.forceReload'),
            accelerator: 'CmdOrCtrl+Shift+R',
            click: (_menuItem, win) => {
              if (isEmbeddedBrowserFocused()) {
                broadcast(
                  IPC_CHANNELS.BROWSER_EVENT_SHORTCUT,
                  'hard-reload' satisfies BrowserShortcutAction
                )
                return
              }
              const target = win instanceof BrowserWindow && !win.isDestroyed() ? win : mainWindow
              if (target && !target.isDestroyed()) {
                target.webContents.reloadIgnoringCache()
              }
            }
          },
          {
            label: tMain('menu.devTools'),
            accelerator: isMac ? 'Alt+Command+I' : 'Ctrl+Shift+I',
            click: (_menuItem, win) => {
              if (isEmbeddedBrowserFocused()) {
                void browserManager.toggleDevTools()
                return
              }
              const target = win instanceof BrowserWindow && !win.isDestroyed() ? win : mainWindow
              if (target && !target.isDestroyed()) {
                target.webContents.toggleDevTools()
              }
            }
          },
          { type: 'separator' },
          { role: 'resetZoom', label: tMain('menu.resetZoom') },
          { role: 'zoomIn', label: tMain('menu.zoomIn') },
          { role: 'zoomOut', label: tMain('menu.zoomOut') },
          { type: 'separator' },
          { role: 'togglefullscreen', label: tMain('menu.fullScreen') }
        ]
      },
      {
        label: tMain('menu.window'),
        submenu: [
          { role: 'minimize', label: tMain('menu.minimize') },
          { role: 'zoom', label: tMain('menu.zoom') },
          ...(isMac
            ? [
                { type: 'separator' as const },
                { role: 'front' as const, label: tMain('menu.front') },
                { type: 'separator' as const },
                {
                  label: tMain('menu.close'),
                  accelerator: 'CmdOrCtrl+W',
                  click: (_menuItem: Electron.MenuItem, win: Electron.BaseWindow | undefined) => {
                    if (isEmbeddedBrowserFocused()) {
                      broadcast(
                        IPC_CHANNELS.BROWSER_EVENT_SHORTCUT,
                        'close-tab' satisfies BrowserShortcutAction
                      )
                      return
                    }
                    const target =
                      win instanceof BrowserWindow && !win.isDestroyed() ? win : mainWindow
                    if (target && !target.isDestroyed()) {
                      target.close()
                    }
                  }
                }
              ]
            : [
                {
                  label: tMain('menu.close'),
                  accelerator: 'CmdOrCtrl+W',
                  click: (_menuItem: Electron.MenuItem, win: Electron.BaseWindow | undefined) => {
                    if (isEmbeddedBrowserFocused()) {
                      broadcast(
                        IPC_CHANNELS.BROWSER_EVENT_SHORTCUT,
                        'close-tab' satisfies BrowserShortcutAction
                      )
                      return
                    }
                    const target =
                      win instanceof BrowserWindow && !win.isDestroyed() ? win : mainWindow
                    if (target && !target.isDestroyed()) {
                      target.close()
                    }
                  }
                }
              ])
        ]
      }
    ]
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  }

  function registerIpcHandlers(): void {
    // ─── Agent ──────────────────────────────────────────────────────────
    ipcMain.handle(IPC_CHANNELS.AGENT_SEARCH_HISTORY, (_e, query: string, sessionId?: string) =>
      agentEngine.searchHistory(query, sessionId))
    ipcMain.handle(IPC_CHANNELS.AGENT_EDIT_QUEUE, (_e, id: string, itemId: string, change: string | number) =>
      agentEngine.editQueue(id, itemId, change))
    ipcMain.handle(IPC_CHANNELS.AGENT_LIST_SESSIONS, () => agentEngine.listSessions())
    ipcMain.handle(IPC_CHANNELS.AGENT_LIST_SUBAGENT_SESSIONS, (_e, parentSessionId: string) =>
      agentEngine.listSubagentSessions(parentSessionId)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_CANCEL_SUBAGENT,
      (_e, parentSessionId: string, subagentId: string) =>
        agentEngine.cancelSubagent(parentSessionId, subagentId)
    )
    ipcMain.handle(IPC_CHANNELS.AGENT_PROMOTE_SUBAGENT, (_e, childSessionId: string) =>
      agentEngine.promoteSubagentSession(childSessionId)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_READ_SUBAGENT_TRACE,
      (_e, parentSessionId: string, subagentId: string) =>
        agentEngine.readSubagentTrace(parentSessionId, subagentId)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_REPLY_SUBAGENT_QUESTION,
      (_e, parentSessionId: string, questionId: string, answer: string) =>
        agentEngine.replySubagentQuestion(parentSessionId, questionId, answer)
    )
    ipcMain.handle(IPC_CHANNELS.AGENT_GET_SESSION, (_e, id: string) => agentEngine.getSession(id))
    ipcMain.handle(IPC_CHANNELS.AGENT_SCHEDULES, async (_e, input: ScheduleQuery) => {
      const store = await activeSchedules()
      if (!store) throw new Error(tMain('engine.sessionNotFound'))
      return store.request(input)
    })
    ipcMain.handle(IPC_CHANNELS.AGENT_CREATE_SESSION, async (_e, input: CreateLocalSessionInput) => {
      if (input.requirementId && !input.isolate) {
        // Continuing to another stage opens a local tab without creating a server session.
        const binding = input.requirementStageId ? (await worktreeManager.getStageBindings())[input.requirementStageId] : null
        const extraIds = binding?.requirementId === input.requirementId && binding.localProjectId === input.projectId
          ? binding.additionalProjectIds ?? [] : []
        const spaceKey = spaceManager.getActiveSpaceKey()
        const { mounts: [primary, ...additionalProjects] } = await resolveRequirementProjects(
          input.requirementId, input.requirementCode ?? '', input.projectId ? [input.projectId, ...extraIds] : [],
          spaceKey, [], Boolean(input.worktreePath)
        )
        return (await agentEngine.openSession({
          ...input, spaceKey, workspacePath: primary?.workspacePath ?? null,
          worktreePath: primary?.worktreePath ?? null, worktreeBranch: primary?.worktreeBranch ?? null
        }, { additionalProjects })).session
      }
      if (!input.isolate) return agentEngine.createSession(input)
      const project = (await projectStore.list()).find(p => p.id === input.projectId && !p.archived)
      if (!project?.folderPath || input.groupSessionId || input.sessionRole === 'requirement_bot' ||
          (spaceManager.getActiveKind() === 'enterprise' && !spaceManager.isCurrentEnterpriseSpace(spaceManager.getActiveSpaceKey()))) {
        throw new Error(getMainLocale().startsWith('zh') ? '请选择本地 Git 项目。' : 'Select a local Git project.')
      }
      if (input.requirementId) {
        const result = await createRequirementSessionUnified({
          ...input, agentType: input.agentType ?? project.defaultAgentType ?? settingsStore.getSync().defaultAgentType,
          saveStageBinding: false, useWorktree: true
        })
        if (!result.session) throw new Error(result.error)
        return result.session
      }
      const { session } = await agentEngine.openSession(
        { ...input, spaceKey: project.spaceKey, workspacePath: project.folderPath },
        { worktrees: personalWorktrees }
      )
      return session
    })
    ipcMain.handle(IPC_CHANNELS.AGENT_DELETE_SESSION, (_e, id: string) =>
      agentEngine.deleteSession(id)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_UPDATE_SESSION,
      (_e, id: string, patch: UpdateLocalSessionPatch) => agentEngine.updateSession(id, patch)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_SEND_MESSAGE,
      (_e, sessionId: string, input: SendMessageInput) => agentEngine.sendMessage(sessionId, input)
    )
    ipcMain.handle(IPC_CHANNELS.AGENT_ABORT_TURN, (_e, sessionId: string) =>
      agentEngine.abortTurn(sessionId)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_RESPOND_APPROVAL,
      (_e, sessionId: string, approvalId: string, decision: ApprovalDecision) =>
        agentEngine.respondApproval(sessionId, approvalId, decision)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_RESPOND_ASK_QUESTION,
      (_e, sessionId: string, questionId: string, input: RespondAskQuestionInput) =>
        agentEngine.respondAskQuestion(sessionId, questionId, input)
    )
    ipcMain.handle(IPC_CHANNELS.AGENT_GET_MODEL_CATALOG, (_e, options?: GetModelCatalogOptions) =>
      agentEngine.getModelCatalog(options)
    )
    ipcMain.handle(IPC_CHANNELS.AGENT_EXTENSIONS, async (_e, input: ExtensionRequest) => {
      const settings = settingsStore.getSync()
      const zh = getMainLocale().startsWith('zh')
      if (!isDedicatedProvider(input.agent) || !settings.enabledAgents[input.agent]) {
        throw new Error(zh ? '请先启用对应的 Agent。' : 'Enable this agent first.')
      }
      const spaceKey = spaceManager.getActiveSpaceKey()
      if (!canUseActiveAgentSpace(spaceKey)) throw new Error(tMain('enterprise.signInRequired'))
      const paths = await spaceManager.ensureSpaceDirs(spaceKey)
      const checkScope = () => {
        const current = spaceManager.getPaths()
        const home = input.agent === 'codex' ? 'codexHomeDir' : 'agyGeminiDir'
        if (!canUseActiveAgentSpace(spaceKey) || current[home] !== paths[home]) {
          throw new Error(zh ? '账号或空间已切换，请刷新列表。' : 'Account or space changed. Reload this list.')
        }
      }
      checkScope()
      const command = providerManager?.resolveDetectedBinarySync(input.agent) || (input.agent === 'codex' ? 'codex' : 'agy')
      try {
        const result = await manageExtensions({ paths, command, extraEnv: settings.agentExtraEnv, openOAuth: url => {
          checkScope()
          return shell.openExternal(url)
        } }, input)
        if (input.action !== 'list') agentEngine.invalidateSpaceCapabilitiesCache(paths.spaceKey)
        checkScope()
        return result
      } catch {
        // CLI diagnostics can contain OAuth URLs, environment values and command arguments.
        throw new Error(zh ? '原生配置操作失败。请刷新并检查引擎、账号、名称和参数。' : 'Native configuration failed. Reload and check the agent, account, name and arguments.')
      }
    })
    ipcMain.handle(IPC_CHANNELS.AGENT_GET_CAPABILITIES, (_e, options?: GetCapabilitiesOptions) =>
      agentEngine.getCapabilities(options)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_SEARCH_FILES,
      (_e, agentType: AgentKind, cwd: string, query: string, limit?: number) =>
        agentEngine.searchFiles(agentType, cwd, query, limit)
    )
    ipcMain.handle(IPC_CHANNELS.AGENT_LIST_SKILLS, (_e, workspacePath?: string | null) =>
      agentEngine.listAvailableSkills(workspacePath)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_SWITCH_CONFIG,
      (_e, sessionId: string, patch: SwitchSessionConfigPatch) =>
        agentEngine.switchConfig(sessionId, patch)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_FORK_SESSION,
      async (_e, sessionId: string, upToMessageId?: string, isolate?: PersonalWorktreeOptions) => {
        if (!isolate) return agentEngine.forkSession(sessionId, upToMessageId)
        const source = await ordinarySession(sessionId)
        const worktree = await isolateSession(source, isolate)
        return agentEngine.forkSession(sessionId, upToMessageId, worktree)
      }
    )
    ipcMain.handle(IPC_CHANNELS.AGENT_START_PEER_TASK, async (_e, id: string, input: PeerTaskInput) => {
      const source = await ordinarySession(id)
      const target = input.target
      const prefs = settingsStore.getSync()
      const zh = getMainLocale().startsWith('zh')
      if (!isAgentKind(target) || source.agentType === target || !agentEnabled(prefs.enabledAgents, target) ||
          (input.kind !== 'review' && input.kind !== 'parallel') ||
          (input.kind === 'parallel' && !input.task.trim())) {
        throw new Error(zh ? '请检查引擎和任务内容。' : 'Check the target agent and task.')
      }
      const review = input.kind === 'review' ? await preparePeerReview(source, input) : null
      const worktree = input.kind === 'parallel'
        ? await isolateSession(source, input.isolate)
        : undefined
      if (source.spaceKey !== spaceManager.getActiveSpaceKey()) throw new Error(tMain('enterprise.signInRequired'))
      const child = await agentEngine.createSession({
        agentType: target,
        permissionMode: review ? 'plan' : 'ask',
        modelId: prefs.defaultModelByAgent[target] ?? null,
        reasoningEffort: prefs.defaultEffortByAgent[target] ?? null,
        projectId: review ? null : source.projectId,
        workspacePath: worktree?.workspacePath ?? null,
        spaceKey: source.spaceKey,
        taskId: source.taskId,
        enterpriseProjectId: enterpriseBridge.getCachedWorkspaceProjectIdSync(source.workspacePath) ?? source.enterpriseProjectId,
        enterpriseDepartmentId: source.enterpriseDepartmentId,
        requirementId: source.requirementId,
        requirementCode: source.requirementCode,
        requirementTitle: source.requirementTitle,
        requirementStageId: source.requirementStageId,
        requirementGroupSessionId: source.requirementGroupSessionId,
        requirementContextEnabled: review ? false : source.requirementContextEnabled,
        title: review ? (zh ? '复核 · ' : 'Review · ') + source.title
          : (zh ? '并行 · ' : 'Parallel · ') + input.task.trim().slice(0, 60),
        titleSource: 'user'
      }, worktree, { sourceId: source.id, kind: input.kind })
      const result = await agentEngine.sendMessage(child.id, {
        text: review?.text ?? input.task,
        knowledgeDomain: review ? null : source.knowledgeDomain,
        nativeCommand: review && target === 'codex' ? { name: 'review', agentType: target, kind: 'rpc' } : undefined
      }, undefined, review ? { sourcePath: source.workspacePath!, patch: review.patch } : undefined)
      if (!result.ok) throw new Error(result.error)
      return child.id
    })
    ipcMain.handle(
      IPC_CHANNELS.AGENT_PREVIEW_REWIND,
      (_e, sessionId: string, messageId: string) => agentEngine.previewRewind(sessionId, messageId)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_REWIND_SESSION,
      (_e, sessionId: string, messageId: string, options?: RewindOptions) =>
        agentEngine.rewindSession(sessionId, messageId, options)
    )
    ipcMain.handle(IPC_CHANNELS.AGENT_COMPACT_SESSION, (_e, sessionId: string) =>
      agentEngine.compactSession(sessionId)
    )
    ipcMain.handle(IPC_CHANNELS.AGENT_SKIP_AUTO_COMPACT, (_e, sessionId: string) =>
      agentEngine.skipAutoCompact(sessionId)
    )
    ipcMain.handle(IPC_CHANNELS.AGENT_EXPORT_MARKDOWN, (_e, sessionId: string) =>
      agentEngine.exportMarkdown(sessionId)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_SAVE_CLIPBOARD_IMAGE,
      (_e, input: SaveClipboardImageInput) => agentEngine.saveClipboardImage(input)
    )
    ipcMain.handle(IPC_CHANNELS.AGENT_PREVIEW_GENERATED_IMAGE, (_e, sessionId: string, filePath: string) =>
      agentEngine.previewGeneratedImage(sessionId, filePath))
    ipcMain.handle(IPC_CHANNELS.AGENT_PREVIEW_VISUALIZATION, (_e, sessionId: string, filePath: string) =>
      agentEngine.previewVisualization(sessionId, filePath))
    ipcMain.handle(IPC_CHANNELS.AGENT_SAVE_GENERATED_IMAGE, (_e, sessionId: string, filePath: string) =>
      agentEngine.saveGeneratedImage(sessionId, filePath))
    ipcMain.handle(
      IPC_CHANNELS.AGENT_ENQUEUE_MESSAGE,
      (_e, sessionId: string, input: SendMessageInput) =>
        agentEngine.enqueueMessage(sessionId, input)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_REMOVE_QUEUED_MESSAGE,
      (_e, sessionId: string, queueId: string) =>
        agentEngine.removeQueuedMessage(sessionId, queueId)
    )
    ipcMain.handle(
      IPC_CHANNELS.AGENT_SET_SESSION_CONTEXT,
      (_e, sessionId: string, contextMarkdown: string) =>
        agentEngine.setSessionContext(sessionId, contextMarkdown)
    )
    const handoffRequests = new Map<string, AbortController>()
    ipcMain.on(IPC_CHANNELS.AGENT_STOP_HANDOFF_SUMMARY, ({ sender }, requestId: string) => {
      handoffRequests.get(`${sender.id}:${requestId}`)?.abort()
    })
    ipcMain.handle(
      IPC_CHANNELS.AGENT_GENERATE_HANDOFF_SUMMARY,
      async ({ sender }, input: GenerateHandoffSummaryInput) => {
        const key = input.requestId && `${sender.id}:${input.requestId}`
        const controller = new AbortController()
        const { signal } = controller
        const stop = () => controller.abort()
        if (key) handoffRequests.set(key, controller)
        sender.once('destroyed', stop)
        try {
          const spaceKey = spaceManager.getActiveSpaceKey()
          const stageNote =
            input.useStageNote !== false && input.fromStageId
              ? await stageNoteStore
                  .getNote(spaceKey, input.requirementId, input.fromStageId)
                  .catch(() => null)
              : null
          signal.throwIfAborted()
          const diff =
            input.includeWorktreeDiff && input.worktreePath
              ? await worktreeManager.getWorktreeDiff(input.worktreePath, input.baseBranch, {
                  statsOnly: false,
                  maxDiffChars: 8_000,
                  excludeNoise: true
                })
              : null
          signal.throwIfAborted()
          return await agentEngine.generateHandoffSummary(input, diff, stageNote, {
            signal,
            onProgress: progress => {
              if (key && !signal.aborted) {
                sender.send(IPC_CHANNELS.AGENT_HANDOFF_PROGRESS, { requestId: input.requestId, progress })
              }
            }
          })
        } catch (error) {
          if (signal.aborted) return null
          throw error
        } finally {
          sender.removeListener('destroyed', stop)
          if (key) handoffRequests.delete(key)
        }
      }
    )

    // ─── Projects ───────────────────────────────────────────────────────
    ipcMain.handle(IPC_CHANNELS.PROJECTS_LIST, (_e, spaceKey = spaceManager.getActiveSpaceKey()) =>
      spaceKey === spaceManager.getActiveSpaceKey() ? projectStore.list(spaceKey) : []
    )
    ipcMain.handle(IPC_CHANNELS.PROJECTS_CREATE, async (_e, input: CreateProjectInput) => {
      const created = await projectStore.create({ ...input, spaceKey: spaceManager.getActiveSpaceKey() })
      clearProjectProfileCache()
      projectRecommender.clearCache()
      return created
    })
    ipcMain.handle(IPC_CHANNELS.PROJECTS_UPDATE, async (_e, id: string, patch: UpdateProjectPatch) => {
      const updated = await projectStore.update(id, patch)
      clearProjectProfileCache()
      projectRecommender.clearCache()
      return updated
    })
    ipcMain.handle(IPC_CHANNELS.PROJECTS_DELETE, async (_e, id: string) => {
      const res = await projectStore.delete(id)
      clearProjectProfileCache()
      projectRecommender.clearCache()
      return res
    })
    ipcMain.handle(IPC_CHANNELS.PROJECTS_GET_GIT_INFO, (_e, folderPath: string | null) =>
      projectStore.getGitInfo(folderPath)
    )
    ipcMain.handle(IPC_CHANNELS.PROJECTS_GENERATE_COMMIT_MESSAGE, async (_e, input: GitCommitMessageInput) =>
      generateCommitMessage(agentEngine, await ordinarySession(input.sessionId, input.projectId), input)
    )
    ipcMain.handle(IPC_CHANNELS.PROJECTS_GIT_COMMIT, async (_e, input: GitCommitInput) =>
      commitSelection(await reviewSession(input.sessionId, input.projectId), input)
    )

    // ─── Worktrees & Stage Local Project Bindings ───────────────────────
    ipcMain.handle(IPC_CHANNELS.WORKTREES_BRANCHES, (_e, cwd: string) => localBranches(cwd))
    ipcMain.handle(IPC_CHANNELS.WORKTREES_COMPARE, async (_e, id: string, peerId?: string) => {
      const item = await isolatedSession(id)
      if (!peerId) return personalWorktrees.compare(item)
      const source = await ordinarySession(id)
      const peer = await ordinarySession(peerId)
      if (source.spaceKey !== peer.spaceKey || source.projectId !== peer.projectId ||
          source.requirementId !== peer.requirementId || source.requirementStageId !== peer.requirementStageId) {
        throw new Error(getMainLocale().startsWith('zh') ? '请选择同一项目和阶段的方案。' : 'Choose a variant in this project and stage.')
      }
      return personalWorktrees.compare(item, peer.workspacePath === item.sourcePath ? 'source' : await isolatedSession(peerId))
    })
    ipcMain.handle(IPC_CHANNELS.WORKTREES_FINISH, async (_e, id: string, action: 'apply' | 'remove', revision: string) => {
      const worktree = await isolatedSession(id)
      const targetSession = await agentEngine.getSession(id)
      const sessions = await agentEngine.listActiveSpaceSessionsIncludingSubagents()
      const attachedIds = new Set(sessions.filter(s => s.worktreePath === worktree.root).map(s => s.id))
      if (targetSession && targetSession.worktreePath === worktree.root) {
        attachedIds.add(targetSession.id)
      }
      const targetBusy = Boolean(
        targetSession &&
          (targetSession.status === 'running' ||
            targetSession.status === 'waiting_approval' ||
            targetSession.queuedMessages.length > 0)
      )
      const busy = targetBusy || sessions.some(s => (s.worktreePath === worktree.root || s.workspacePath === worktree.sourcePath) &&
        (s.status === 'running' || s.status === 'waiting_approval' || s.queuedCount > 0))
      if (busy) {
        throw new Error(getMainLocale().startsWith('zh') ? '请等待相关会话执行完毕。' : 'Wait for related chats to finish.')
      }
      await personalWorktrees.finish(worktree, action, revision)
      if (action === 'remove') {
        for (const chatId of attachedIds) {
          await agentEngine.updateSession(chatId, {
            workspacePath: worktree.sourcePath,
            worktreePath: worktree.sourceWorktreeBranch ? worktree.sourcePath : null,
            worktreeBranch: worktree.sourceWorktreeBranch ?? null
          })
        }
      }
    })
    ipcMain.handle(IPC_CHANNELS.WORKTREES_ENSURE, (_e, input: WorktreeEnsureInput) =>
      worktreeManager.ensureWorktree(input)
    )
    ipcMain.handle(
      IPC_CHANNELS.WORKTREES_GET_DIFF,
      (_e, worktreePath: string, baseBranch?: string | null, options?: WorktreeDiffOptions) =>
        worktreeManager.getWorktreeDiff(worktreePath, baseBranch, options)
    )
    ipcMain.handle(IPC_CHANNELS.WORKTREES_GET_STATUS, (_e, worktreePath: string) =>
      worktreeManager.getWorktreeStatus(worktreePath)
    )
    ipcMain.handle(
      IPC_CHANNELS.WORKTREES_CLEANUP,
      async (_e, worktreePath: string, options?: { force?: boolean }) => {
        if ((await agentEngine.listActiveSpaceSessionsIncludingSubagents()).some(s => s.worktreeSourcePath &&
            (s.worktreeSourcePath === worktreePath || s.worktreePath === worktreePath))) {
          return { ok: false, removed: false, error: getMainLocale().startsWith('zh')
            ? '请先在独立方案的「比较与合入」中处理关联工作树。'
            : 'Resolve linked variants via Review & apply before removing this worktree.' }
        }
        return worktreeManager.cleanupWorktree(worktreePath, options)
      }
    )
    ipcMain.handle(IPC_CHANNELS.WORKTREES_LIST, () => worktreeManager.listWorktrees())
    ipcMain.handle(IPC_CHANNELS.WORKTREES_SET_REQUIREMENT_PROJECTS, async (_e, input: SetRequirementProjectsInput) => {
      await setRequirementProjects(input)
    })
    ipcMain.handle(IPC_CHANNELS.WORKTREES_GET_STAGE_BINDINGS, () =>
      worktreeManager.getStageBindings(spaceManager.getActiveSpaceKey())
    )
    ipcMain.handle(IPC_CHANNELS.WORKTREES_LIST_STAGE_SUGGESTIONS, () =>
      worktreeManager.getStageSuggestions(spaceManager.getActiveSpaceKey())
    )
    ipcMain.handle(
      IPC_CHANNELS.WORKTREES_SET_STAGE_BINDING,
      (_e, requirementStageId: string, requirementId: string, localProjectId: string | null) =>
        worktreeManager.setStageBinding(requirementStageId, requirementId, localProjectId, {
          source: 'manual',
          spaceKey: spaceManager.getActiveSpaceKey()
        })
    )
    ipcMain.handle(
      IPC_CHANNELS.WORKTREES_AUTO_MATCH_AND_ENSURE,
      async (_e, input: AutoMatchAndEnsureInput) => {
        const spaceKey = input.spaceKey?.trim() || spaceManager.getActiveSpaceKey()
        const [enterpriseProjects, knowledgeTerms, historicalBindings] = await Promise.all([
          listEnterpriseProjectsForSpace(spaceKey),
          listKnowledgeTermsForSpace(spaceKey),
          listHistoricalBindingsForSpace(spaceKey)
        ])
        return autoMatchAndEnsureWorktree(
          {
            ...input,
            spaceKey,
            enterpriseProjects,
            knowledgeTerms,
            historicalBindings
          },
          {
            projectStore,
            worktreeManager,
            recommendTier2: (enrichedInput, tier1) =>
              projectRecommender.recommendForAutoMatch(enrichedInput, tier1)
          }
        )
      }
    )

    // ─── Settings ───────────────────────────────────────────────────────
    ipcMain.handle(IPC_CHANNELS.SETTINGS_GET, () => settingsStore.get())
    ipcMain.handle(IPC_CHANNELS.SETTINGS_UPDATE, async (_e, patch: UpdateAppSettingsPatch) => {
      const previous = settingsStore.getSync()
      const updated = await settingsStore.update(patch)
      if (patch.customAcpAgents) agentEngine.syncCustomAgents()
      setMainLocale(updated.language)
      applyNativeThemeFromSettings()
      applyZoomFromSettings()
      applyTrayFromSettings()
      if (!updated.showDockBadge) clearOsBadge()
      else applyEffectiveBadgeCount()
      if (patch.language) {
        setupApplicationMenu()
        updateTray(enterpriseBridge.getConnectorStatusSnapshot())
      }
      if (patch.agentBinaryOverrides || patch.agentExtraEnv) {
        agentEngine.invalidateProviderCache()
        void providerManager
          ?.refresh({ refresh: true, probeAuth: true })
          .catch(() => undefined)
          .finally(() => {
            void quotaManager.refresh({ force: true }).catch(() => undefined)
          })
      }
      if (patch.enabledAgents || patch.customAcpAgents) {
        updateTray(enterpriseBridge.getConnectorStatusSnapshot())
        quotaManager.onAgentsChanged(previous)
      }
      if (patch.autoUpdateCodex !== undefined || patch.enabledAgents || patch.agentBinaryOverrides) {
        codexUpdates.schedule(500)
      }
      if (
        patch.computerUseEnabled !== undefined &&
        patch.computerUseEnabled !== previous.computerUseEnabled
      ) {
        await computerManager.notifyEnabledChanged().catch(() => undefined)
      }
      if (
        patch.computerUseOverlayEnabled !== undefined &&
        updated.computerUseOverlayEnabled !== previous.computerUseOverlayEnabled
      ) {
        await computerManager.notifyOverlaySettingChanged().catch(() => undefined)
      }
      return updated
    })
    ipcMain.handle(IPC_CHANNELS.SETTINGS_RESET, async () => {
      const previous = settingsStore.getSync()
      const resetSettings = await settingsStore.reset()
      agentEngine.syncCustomAgents()
      codexUpdates.schedule(500)
      await computerManager.notifyEnabledChanged().catch(() => undefined)
      if (resetSettings.computerUseOverlayEnabled !== previous.computerUseOverlayEnabled) {
        await computerManager.notifyOverlaySettingChanged().catch(() => undefined)
      }
      setMainLocale(resetSettings.language)
      applyNativeThemeFromSettings()
      applyZoomFromSettings()
      applyTrayFromSettings()
      if (!resetSettings.showDockBadge) clearOsBadge()
      else applyEffectiveBadgeCount()
      agentEngine.invalidateProviderCache()
      void providerManager
        ?.refresh({ refresh: true, probeAuth: true })
        .catch(() => undefined)
        .finally(() => {
          void quotaManager.refresh({ force: true }).catch(() => undefined)
        })
      setupApplicationMenu()
      updateTray(enterpriseBridge.getConnectorStatusSnapshot())
      return resetSettings
    })

    // ─── AI Providers ───────────────────────────────────────────────────
    ipcMain.handle(IPC_CHANNELS.CODEX_UPDATE_GET, () => codexUpdates.getState())
    ipcMain.handle(IPC_CHANNELS.CODEX_UPDATE_CHECK, () => codexUpdates.check())
    ipcMain.handle(IPC_CHANNELS.CODEX_UPDATE_INSTALL, (_e, expectedVersion: string) =>
      codexUpdates.check(expectedVersion)
    )
    ipcMain.handle(IPC_CHANNELS.PROVIDERS_LIST, (_e, options?: ListProvidersOptions) =>
      providerManager!.getProviders(options)
    )
    ipcMain.handle(IPC_CHANNELS.PROVIDERS_REFRESH, async (_e, options?: ListProvidersOptions) => {
      const previous = providerManager!.getCachedProvidersSync()
      const providers = await providerManager!.refresh({
        refresh: true,
        probeAuth: options?.probeAuth ?? true,
        agentType: options?.agentType
      })
      for (const provider of providers) {
        const before = previous.find(item => item.id === provider.id)
        if (before?.binaryPath !== provider.binaryPath || before?.version !== provider.version) {
          agentEngine.invalidateProviderCache(provider.id)
        }
      }
      const agent = options?.agentType
      if (options?.probeAuth !== false && (!agent || agentEnabled(settingsStore.getSync().enabledAgents, agent))) {
        void quotaManager
          .refresh({ provider: agent, force: true })
          .catch(() => undefined)
      }
      return providers
    })
    ipcMain.handle(
      IPC_CHANNELS.PROVIDERS_SET_ENABLED,
      async (_e, agentType: AgentKind, enabled: boolean) => {
        const current = settingsStore.getSync()
        const updated = await settingsStore.update({
          enabledAgents: {
            ...current.enabledAgents,
            [agentType]: Boolean(enabled)
          }
        })
        agentEngine.invalidateProviderCache(agentType)
        if (agentType === 'codex') codexUpdates.schedule(500)
        updateTray(enterpriseBridge.getConnectorStatusSnapshot())
        quotaManager.onAgentsChanged(current)
        const providers = providerManager!.getCachedProvidersSync()
        return { settings: updated, providers }
      }
    )
    ipcMain.handle(IPC_CHANNELS.PROVIDERS_RUN_ACTION, async (_e, input: ProviderRunActionInput) => {
      const result = await providerManager!.runAction(input)
      if (input.agentType === 'codex' && result.ptyId) codexSetupTerminals.add(result.ptyId)
      return result
    })

    // ─── Workspace ──────────────────────────────────────────────────────
    ipcMain.handle(IPC_CHANNELS.WORKSPACE_PICK_FOLDER, () => pickWorkspaceFolder(mainWindow))
    ipcMain.handle(IPC_CHANNELS.WORKSPACE_PICK_FILES, () => pickAttachmentFiles(mainWindow))
    ipcMain.handle(
      IPC_CHANNELS.WORKSPACE_LIST_FILES,
      (_e, rootPath: string, relDir?: string) => listWorkspaceFiles(rootPath, relDir)
    )
    ipcMain.handle(
      IPC_CHANNELS.WORKSPACE_SEARCH_FILES,
      (_e, rootPath: string, query: string, limit?: number) =>
        searchWorkspaceFiles(rootPath, query, limit)
    )
    ipcMain.handle(
      IPC_CHANNELS.WORKSPACE_READ_FILE_PREVIEW,
      (_e, rootPath: string, relPath: string) => readWorkspaceFilePreview(rootPath, relPath)
    )
    ipcMain.handle(
      IPC_CHANNELS.WORKSPACE_FILE_LINK_ACTION,
      (_e, rootPath: string | null, filePath: string, action: FileLinkAction) =>
        handleFileLinkAction(rootPath, filePath, action, spaceManager.getPaths())
    )
    ipcMain.handle(IPC_CHANNELS.WORKSPACE_GET_CHANGES, async (_e, sessionId: string, base?: string, projectId?: string) =>
      getSessionWorkspaceChanges(await reviewSession(sessionId, projectId), base)
    )
    ipcMain.handle(IPC_CHANNELS.WORKSPACE_REVIEW_DIFF, async (_e, id: string, input: ReviewFileInput) =>
      getReviewDiff(await reviewSession(id, input.projectId), input)
    )
    ipcMain.handle(IPC_CHANNELS.WORKSPACE_REVIEW_ACTION, async (_e, id: string, input: ReviewAction) =>
      applyReviewAction(await reviewSession(id, input.projectId), input)
    )
    ipcMain.handle(IPC_CHANNELS.WORKSPACE_GIT_REMOTE, async (_e, id: string, input: ReviewRemoteInput) =>
      gitRemote(await reviewSession(id, input.projectId), input)
    )
    ipcMain.handle(IPC_CHANNELS.WORKSPACE_OPEN_IN_FINDER, (_e, targetPath: string) =>
      openPathInFinder(targetPath)
    )
    ipcMain.handle(IPC_CHANNELS.WORKSPACE_LIST_OPEN_IN_APPS, () => listOpenInApps())
    ipcMain.handle(
      IPC_CHANNELS.WORKSPACE_OPEN_IN_APP,
      (_e, targetPath: string, appId: string) => openPathInApp(targetPath, appId)
    )

    // ─── Optional Lazy Terminal ─────────────────────────────────────────
    ipcMain.handle(IPC_CHANNELS.TERMINAL_CREATE, (_e, input: TerminalCreateInput) =>
      terminalManager.create(input)
    )
    ipcMain.handle(IPC_CHANNELS.TERMINAL_WRITE, (_e, ptyId: string, data: string) =>
      terminalManager.write(ptyId, data)
    )
    ipcMain.handle(
      IPC_CHANNELS.TERMINAL_RESIZE,
      (_e, ptyId: string, cols: number, rows: number) => terminalManager.resize(ptyId, cols, rows)
    )
    ipcMain.handle(IPC_CHANNELS.TERMINAL_KILL, (_e, ptyId: string) => terminalManager.kill(ptyId))

    // ─── Embedded Browser ───────────────────────────────────────────────
    ipcMain.handle(IPC_CHANNELS.BROWSER_GET_STATE, () => browserManager.getState())
    ipcMain.handle(IPC_CHANNELS.BROWSER_SET_BOUNDS, (_e, bounds: BrowserBounds) =>
      browserManager.setBounds(bounds)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_CREATE_TAB, (_e, input?: BrowserCreateTabInput) =>
      browserManager.createTab(input)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_CLOSE_TAB, (_e, tabId: string) =>
      browserManager.closeTab(tabId)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_ACTIVATE_TAB, (_e, tabId: string) =>
      browserManager.activateTab(tabId)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_NAVIGATE, (_e, url: string, tabId?: string) =>
      browserManager.navigate(url, tabId)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_GO_BACK, (_e, tabId?: string) =>
      browserManager.goBack(tabId)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_GO_FORWARD, (_e, tabId?: string) =>
      browserManager.goForward(tabId)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_RELOAD, (_e, options?: BrowserReloadOptions) =>
      browserManager.reload(options)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_STOP, (_e, tabId?: string) => browserManager.stop(tabId))
    ipcMain.handle(IPC_CHANNELS.BROWSER_SET_ZOOM, (_e, zoomFactor: number, tabId?: string) =>
      browserManager.setZoom(zoomFactor, tabId)
    )
    ipcMain.handle(
      IPC_CHANNELS.BROWSER_SET_VIEWPORT,
      (_e, preset: BrowserViewportPreset, tabId?: string) =>
        browserManager.setViewport(preset, tabId)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_TOGGLE_DEVTOOLS, (_e, tabId?: string) =>
      browserManager.toggleDevTools(tabId)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_OPEN_EXTERNAL, (_e, tabId?: string) =>
      browserManager.openExternal(tabId)
    )
    ipcMain.handle(
      IPC_CHANNELS.BROWSER_FIND_IN_PAGE,
      (_e, query: string, options?: BrowserFindInPageOptions) =>
        browserManager.findInPage(query, options)
    )
    ipcMain.handle(
      IPC_CHANNELS.BROWSER_STOP_FIND_IN_PAGE,
      (_e, options?: BrowserStopFindInPageOptions) => browserManager.stopFindInPage(options)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_SET_GRAB_MODE, (_e, enabled: boolean, tabId?: string) =>
      browserManager.setGrabMode(enabled, tabId)
    )
    ipcMain.handle(
      IPC_CHANNELS.BROWSER_GET_CONSOLE_LOGS,
      (_e, options?: BrowserConsoleLogsOptions) => browserManager.getConsoleLogs(options)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_CLEAR_CONSOLE_LOGS, (_e, tabId?: string) =>
      browserManager.clearConsoleLogs(tabId)
    )
    ipcMain.handle(
      IPC_CHANNELS.BROWSER_GET_NETWORK_LOGS,
      (_e, options?: BrowserNetworkLogsOptions) => browserManager.getNetworkLogs(options)
    )
    ipcMain.handle(IPC_CHANNELS.BROWSER_CLEAR_NETWORK_LOGS, (_e, tabId?: string) =>
      browserManager.clearNetworkLogs(tabId)
    )
    ipcMain.handle(
      IPC_CHANNELS.BROWSER_GET_HISTORY_SUGGESTIONS,
      (_e, query?: string, limit?: number) => browserManager.getHistorySuggestions(query, limit)
    )

    // ─── Computer Use (macOS Desktop Automation) ────────────────────────
    const COMPUTER_PERMISSION_PANE_URLS: Record<ComputerPermissionPane, string> = {
      accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
      screen_recording:
        'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
    }
    ipcMain.handle(IPC_CHANNELS.COMPUTER_GET_STATUS, (_e, options?: ComputerGetStatusOptions) =>
      computerManager.getStatus(options)
    )
    ipcMain.handle(IPC_CHANNELS.COMPUTER_TEST_CONNECTION, () => computerManager.testConnection())
    ipcMain.handle(
      IPC_CHANNELS.COMPUTER_OPEN_PERMISSION_SETTINGS,
      async (_e, pane: ComputerPermissionPane): Promise<{ ok: boolean; error?: string }> => {
        if (process.platform !== 'darwin') {
          return { ok: false, error: 'Computer Use permissions are only available on macOS.' }
        }
        const targetUrl =
          pane === 'accessibility' || pane === 'screen_recording'
            ? COMPUTER_PERMISSION_PANE_URLS[pane]
            : null
        if (!targetUrl) {
          return { ok: false, error: 'Unsupported permission pane.' }
        }
        const PROMPT_PROBE_TIMEOUT_MS = 2_000
        let probeTimer: ReturnType<typeof setTimeout> | null = null
        try {
          await Promise.race([
            computerManager
              .getStatus({
                refresh: true,
                prompt: pane,
                skipGranted: true,
                timeoutMs: PROMPT_PROBE_TIMEOUT_MS
              })
              .catch(() => undefined),
            new Promise<void>((resolve) => {
              probeTimer = setTimeout(resolve, PROMPT_PROBE_TIMEOUT_MS)
            })
          ])
        } finally {
          if (probeTimer) clearTimeout(probeTimer)
        }
        try {
          await shell.openExternal(targetUrl)
          return { ok: true }
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          }
        }
      }
    )

    // ─── AI Provider Quota ──────────────────────────────────────────────
    ipcMain.handle(IPC_CHANNELS.QUOTA_GET, () => quotaManager.getState())
    ipcMain.handle(IPC_CHANNELS.QUOTA_REFRESH, (_e, options?: RefreshQuotaOptions) =>
      quotaManager.refresh(options)
    )

    // ─── AI Provider Account Switching ──────────────────────────────────
    ipcMain.handle(IPC_CHANNELS.ACCOUNTS_LIST, (_e, options?: ListAgentAccountsOptions) =>
      accountManager.listAccounts(options)
    )
    ipcMain.handle(IPC_CHANNELS.ACCOUNTS_SELECT, (_e, input: SelectAgentAccountInput) =>
      accountManager.selectAccount(input)
    )
    ipcMain.handle(IPC_CHANNELS.ACCOUNTS_ADD, (_e, input: AddAgentAccountInput) =>
      accountManager.addAccount(input)
    )
    ipcMain.handle(
      IPC_CHANNELS.ACCOUNTS_REAUTHENTICATE,
      (_e, input: ReauthenticateAgentAccountInput) => accountManager.reauthenticateAccount(input)
    )
    ipcMain.handle(
      IPC_CHANNELS.ACCOUNTS_FINISH_LOGIN,
      (_e, input: FinishAgentAccountLoginInput) => accountManager.finishLogin(input)
    )
    ipcMain.handle(
      IPC_CHANNELS.ACCOUNTS_CANCEL_LOGIN,
      (_e, input: CancelAgentAccountLoginInput) => accountManager.cancelLogin(input)
    )
    ipcMain.handle(IPC_CHANNELS.ACCOUNTS_RENAME, (_e, input: RenameAgentAccountInput) =>
      accountManager.renameAccount(input)
    )
    ipcMain.handle(IPC_CHANNELS.ACCOUNTS_LOGOUT, (_e, input: LogoutAgentAccountInput) =>
      accountManager.logoutAccount(input)
    )
    ipcMain.handle(IPC_CHANNELS.ACCOUNTS_REMOVE, (_e, input: RemoveAgentAccountInput) =>
      accountManager.removeAccount(input)
    )
    ipcMain.handle(
      IPC_CHANNELS.ACCOUNTS_REFRESH_QUOTAS,
      (_e, input?: RefreshInactiveAccountQuotasInput) => accountManager.refreshInactiveQuotas(input)
    )

    // ─── Enterprise Bridge ──────────────────────────────────────────────
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_GET_STATE, () => enterpriseBridge.getState())
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_GET_CLOUD_CONFIG, () =>
      resolveCloudHostingConfig(process.env)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_CONSUME_PENDING_DEEP_LINK, () => {
      rendererReadyForDeepLink = true
      const next = pendingDeepLinkConnect
      pendingDeepLinkConnect = null
      return next
    })
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_SET_SERVER_URL, (_e, url: string) =>
      enterpriseBridge.setServerUrl(url)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_FETCH_SERVER_INFO, (_e, url: string) =>
      enterpriseBridge.fetchServerInfo(url)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_SETUP_FIRST_ADMIN, (_e, input: TboatSetupFirstAdminInput) =>
      enterpriseBridge.setupFirstAdmin(input)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_CLEAR_PENDING_MEMBERSHIP, () =>
      enterpriseBridge.clearPendingMembership()
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_LOGIN, (_e, input: TboatLoginInput) =>
      enterpriseBridge.login(input)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_REGISTER, (_e, input: TboatRegisterInput) =>
      enterpriseBridge.register(input)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_LOGOUT, () => enterpriseBridge.logout())
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_SWITCH_TEAM, (_e, teamId: string) =>
      enterpriseBridge.switchTeam(teamId)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_REQUEST, (_e, input: TboatRequestInput) =>
      enterpriseBridge.request(input)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_GET_CONNECTOR_STATUS, async () => {
      await enterpriseBridge.ensureInitialized()
      return enterpriseBridge.getConnectorStatusSnapshot()
    })
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_RECONNECT_CONNECTOR, () =>
      enterpriseBridge.autoConnectAndStartDaemon()
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_RETRY_CONNECTION, () =>
      enterpriseBridge.retryConnection()
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_SYNC_SKILLS_NOW,
      (_e, options?: { forceFlushAgy?: boolean }) => enterpriseBridge.syncSkillsNow(options)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_GET_SYNCED_SKILLS_SUMMARY, () =>
      enterpriseBridge.getSyncedSkillsSummary()
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_GET_SKILL_VERSION_FILES,
      (_e, skillId: string, version: number, options?: { teamId?: string; manage?: boolean }) =>
        enterpriseBridge.getSkillVersionFiles(skillId, version, options)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_GET_SKILL_VERSION_FILE_CONTENT,
      (
        _e,
        skillId: string,
        version: number,
        filePath: string,
        options?: { teamId?: string; manage?: boolean }
      ) => enterpriseBridge.getSkillVersionFileContent(skillId, version, filePath, options)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_GET_SKILL_DIFF,
      (
        _e,
        skillId: string,
        options?: { from?: number; to?: number; teamId?: string; manage?: boolean }
      ) => enterpriseBridge.getSkillDiff(skillId, options)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_UPDATE_WORKSPACES,
      (_e, workspaces: Array<string | TboatWorkspaceEntry>) =>
        enterpriseBridge.updateConnectorWorkspaces(workspaces)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_GET_MCP_ENV, async () => {
      await enterpriseBridge.ensureInitialized()
      return enterpriseBridge.getMcpEnvSync()
    })
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_SUBSCRIBE_SESSION, (_e, sessionId: string) =>
      enterpriseBridge.subscribeSession(sessionId)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_UNSUBSCRIBE_SESSION, (_e, sessionId: string) =>
      enterpriseBridge.unsubscribeSession(sessionId)
    )

    // ─── Enterprise Organization, 4-Layer Memories & Distributed Group Chat ─
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_GET_KNOWLEDGE_CATALOG, () => enterpriseBridge.getKnowledgeCatalog())
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_LIST_DEPARTMENTS, () =>
      enterpriseBridge.listDepartments()
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_LIST_PROJECTS, () => enterpriseBridge.listProjects())
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_RESOLVE_WORKSPACE_PROJECT,
      (_e, workspacePath: string, options?: { forceRefresh?: boolean }) =>
        enterpriseBridge.resolveWorkspaceProject(workspacePath, options)
    )

    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_GET_MEMORY, (_e, id: string) =>
      enterpriseBridge.getMemory(id)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_LIST_MEMORIES, (_e, filter?: TboatMemoryListFilter) =>
      enterpriseBridge.listMemories(filter)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_SEARCH_MEMORIES, (_e, input: TboatMemorySearchInput) =>
      enterpriseBridge.searchMemories(input)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_UPSERT_MEMORY, (_e, input: TboatUpsertMemoryInput) =>
      enterpriseBridge.upsertMemory(input)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_UPDATE_MEMORY,
      (_e, id: string, patch: Parameters<typeof enterpriseBridge.updateMemory>[1]) =>
        enterpriseBridge.updateMemory(id, patch)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_VERIFY_MEMORY,
      (
        _e,
        id: string,
        input?: { status?: 'active' | 'stale' | 'archived'; confidenceDelta?: number; reason?: string }
      ) => enterpriseBridge.verifyMemory(id, input)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_DELETE_MEMORY, (_e, id: string) =>
      enterpriseBridge.deleteMemory(id)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_ROLLBACK_MEMORY,
      (_e, id: string, input: { targetVersion: number; reason?: string }) =>
        enterpriseBridge.rollbackMemory(id, input)
    )
    ipcMain.handle(
      IPC_CHANNELS.TEAM_SKILL_WITHDRAW_DRAFT,
      (_e, skillId: string, version: number) =>
        enterpriseBridge.withdrawTeamSkillDraft(skillId, version)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_GET_MEMORY_REVISIONS, (_e, id: string) =>
      enterpriseBridge.getMemoryRevisions(id)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_WITHDRAW_AUTO_MEMORY,
      (_e, auditId: string, action: 'delete' | 'make_private') =>
        enterpriseBridge.withdrawAutoMemory(auditId, action)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_GET_RECENT_AUTO_MEMORIES, () =>
      enterpriseBridge.getRecentAutoMemories()
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_SYNC_MEMORIES_NOW, (_e, projectId?: string | null) =>
      enterpriseBridge.syncMemoriesNow(projectId)
    )

    // ─── Local-Only Personal Memories & Personal Skills (<userData>/personal/) ──
    ipcMain.handle(IPC_CHANNELS.PERSONAL_LIST_MEMORIES, async (_e, query?: string) => {
      try {
        const memories = await personalStore.listMemories(query)
        return { ok: true, memories }
      } catch (err) {
        return { ok: false, memories: [], error: err instanceof Error ? err.message : String(err) }
      }
    })
    ipcMain.handle(
      IPC_CHANNELS.PERSONAL_ADD_MEMORY,
      async (_e, input: { title: string; summary?: string; content: string; tags?: string[] }) => {
        try {
          const memory = await personalStore.addMemory(input)
          return { ok: true, memory }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.PERSONAL_UPDATE_MEMORY,
      async (_e, id: string, patch: { title?: string; summary?: string; content?: string; tags?: string[] }) => {
        try {
          const memory = await personalStore.patchMemory(id, patch)
          if (!memory) return { ok: false, error: 'Personal memory not found' }
          return { ok: true, memory }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }
    )
    ipcMain.handle(IPC_CHANNELS.PERSONAL_DELETE_MEMORY, async (_e, id: string) => {
      try {
        const removed = await personalStore.removeMemory(id)
        if (!removed) return { ok: false, error: 'Personal memory not found' }
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    })
    ipcMain.handle(
      IPC_CHANNELS.PERSONAL_ROLLBACK_MEMORY,
      async (_e, id: string, targetVersion?: number) => {
        try {
          const memory = await personalStore.rollbackMemory(id, targetVersion)
          if (!memory) return { ok: false, error: 'Personal memory revision not found' }
          return { ok: true, memory }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }
    )
    ipcMain.handle(IPC_CHANNELS.PERSONAL_LIST_SKILLS, async () => {
      try {
        const skills = await personalStore.listSkills()
        return { ok: true, skills }
      } catch (err) {
        return { ok: false, skills: [], error: err instanceof Error ? err.message : String(err) }
      }
    })
    ipcMain.handle(
      IPC_CHANNELS.PERSONAL_UPSERT_SKILL,
      async (
        _e,
        input: { slug?: string; name: string; description?: string; content: string },
        options?: { forceFlushAgy?: boolean }
      ) => {
        try {
          const skill = await personalStore.upsertSkill(input, options)
          return { ok: true, skill }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }
    )
    ipcMain.handle(IPC_CHANNELS.PERSONAL_DELETE_SKILL, async (_e, slug: string) => {
      try {
        const removed = await personalStore.removeSkill(slug)
        if (!removed) return { ok: false, error: 'Personal skill not found' }
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    })
    ipcMain.handle(
      IPC_CHANNELS.PERSONAL_ROLLBACK_SKILL,
      async (_e, slug: string, targetVersion?: number) => {
        try {
          const skill = await personalStore.rollbackSkill(slug, targetVersion, {
            forceFlushAgy: true
          })
          if (!skill) return { ok: false, error: 'Personal skill revision not found' }
          return { ok: true, skill }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.PERSONAL_SYNC_SKILL_MIRRORS,
      async (_e, options?: { forceFlushAgy?: boolean }) => {
        try {
          await personalStore.syncSkillMirrors(options)
          return { ok: true }
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }
    )

    // ─── Enterprise Requirements Sync & Real-Time Notifications ─────────
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_SYNC_REQUIREMENTS,
      (
        _e,
        options?: {
          sprintId?: string
          since?: string
          reason?: 'startup' | 'login' | 'switch_team' | 'ws_reconnect' | 'window_focus' | 'manual'
        }
      ) => enterpriseBridge.syncRequirements(options)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_GET_NOTIFICATIONS,
      (_e, options?: { unreadOnly?: boolean; since?: string; limit?: number }) =>
        enterpriseBridge.getNotifications(options)
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_MARK_NOTIFICATION_READ, async (_e, id: string) => {
      const res = await enterpriseBridge.markNotificationRead(id)
      if (res.ok && typeof res.data?.unreadCount === 'number') {
        enterpriseUnreadCount = Math.max(0, Math.round(res.data.unreadCount))
        applyEffectiveBadgeCount()
      }
      return res
    })
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_MARK_ALL_NOTIFICATIONS_READ, async () => {
      const res = await enterpriseBridge.markAllNotificationsRead()
      if (res.ok && typeof res.data?.unreadCount === 'number') {
        enterpriseUnreadCount = Math.max(0, Math.round(res.data.unreadCount))
        applyEffectiveBadgeCount()
      }
      return res
    })
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_GET_NOTIFICATION_STATUS, () =>
      enterpriseBridge.getNotificationStatus()
    )
    ipcMain.handle(IPC_CHANNELS.ENTERPRISE_RECONNECT_NOTIFICATIONS, () =>
      enterpriseBridge.reconnectNotifications()
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_ADD_SESSION_MEMBERS,
      (_e, sessionId: string, userIds: string[]) =>
        enterpriseBridge.addSessionMembers(sessionId, userIds)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_REMOVE_SESSION_MEMBER,
      (_e, sessionId: string, userId: string) =>
        enterpriseBridge.removeSessionMember(sessionId, userId)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_LIST_REQUIREMENTS,
      (
        _e,
        options?: {
          teamId?: string
          sprintId?: string
          boardStatus?: string
          assigneeUserId?: string
          mine?: boolean
          search?: string
          includeArchived?: boolean
        }
      ) => enterpriseBridge.listRequirements(options)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_UPDATE_REQUIREMENT,
      (_e, requirementId: string, patch: Record<string, unknown> & { archived?: boolean }) =>
        enterpriseBridge.updateRequirement(requirementId, patch)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_TRANSITION_REQUIREMENT_STAGE,
      (
        _e,
        requirementId: string,
        stageId: string,
        command: RequirementStageTransitionCommand,
        reason?: string
      ) => enterpriseBridge.transitionRequirementStage(requirementId, stageId, command, reason)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_BLOCK_REQUIREMENT_STAGE,
      (_e, requirementId: string, stageId: string, reason?: string) =>
        enterpriseBridge.blockRequirementStage(requirementId, stageId, reason)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_UNBLOCK_REQUIREMENT_STAGE,
      (_e, requirementId: string, stageId: string) =>
        enterpriseBridge.unblockRequirementStage(requirementId, stageId)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_CANCEL_REQUIREMENT,
      (_e, requirementId: string, reason?: string) =>
        enterpriseBridge.cancelRequirement(requirementId, reason)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_REOPEN_REQUIREMENT,
      (_e, requirementId: string) => enterpriseBridge.reopenRequirement(requirementId)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_SET_REQUIREMENT_STAGE_STATUS,
      (
        _e,
        requirementId: string,
        stageId: string,
        status: RequirementStageStatus
      ) => enterpriseBridge.setRequirementStageStatus(requirementId, stageId, status)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_DISPATCH_STAGE_TASKS,
      (
        _e,
        requirementId: string,
        stageId: string,
        payload: DispatchStageTasksRequestInput
      ) => enterpriseBridge.dispatchStageTasks(requirementId, stageId, payload)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_PROMOTE_SESSION_TO_REQUIREMENT,
      (_e, serverSessionId: string, payload: PromoteSessionToRequirementRequestInput) =>
        enterpriseBridge.promoteSessionToRequirement(serverSessionId, payload)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_GET_REQUIREMENT_GROUP_CONTEXT,
      async (
        _e,
        requirementId: string,
        options?: {
          afterSeq?: number
          beforeSeq?: number
          aroundSeq?: number
          window?: number
          messageIds?: string[]
          limit?: number
          compact?: boolean
          includeContextMarkdown?: boolean
        }
      ) => {
        const res = await enterpriseBridge.getRequirementGroupContext(requirementId, options)
        if (
          res.ok &&
          res.data &&
          typeof res.data.latestMessageSeq === 'number' &&
          res.data.latestMessageSeq > 0
        ) {
          agentEngine.recordRequirementGroupLatestSeq(requirementId, res.data.latestMessageSeq)
        }
        return res
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_RESOLVE_GROUP_CARD_ACTION,
      (
        _e,
        requirementId: string,
        messageId: string,
        payload: ResolveGroupCardActionRequestInput
      ) => enterpriseBridge.resolveGroupCardAction(requirementId, messageId, payload)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_POST_SESSION_MESSAGE,
      (_e, sessionId: string, payload: PostMessageRequest) =>
        enterpriseBridge.postSessionMessage(sessionId, payload)
    )
    ipcMain.handle(
      IPC_CHANNELS.ENTERPRISE_POST_AGENT_REPLY,
      (_e, sessionId: string, payload: PostAgentReplyRequest) =>
        enterpriseBridge.postAgentReply(sessionId, payload)
    )

    // ─── Requirement Workflow AI (Fast Recommender, Bot, Private Triage, Group Context) ──
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_RECOMMEND_PROJECT,
      (_e, input: RecommendSessionProjectInput) =>
        projectRecommender.recommend({
          ...input,
          spaceKey: input.spaceKey ?? spaceManager.getActiveSpaceKey()
        })
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_CREATE_SESSION,
      (_e, input: CreateRequirementSessionInput) => createRequirementSessionUnified(input)
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_MIGRATE_SESSION,
      (_e, input: MigrateSessionToRequirementInput) => migrateSessionToRequirementUnified(input)
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_RUN_BOT_TURN,
      async (_e, input: RunRequirementBotTurnInput) => {
        const finish = input.replyToMessageId
          ? enterpriseBridge.beginBotReply(input.replyToMessageId)
          : undefined
        try {
          return await requirementBotOrchestrator.runBotTurn(input)
        } finally {
          finish?.()
        }
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_GET_BOT_SESSION,
      (_e, input: GetRequirementBotSessionInput) =>
        agentEngine.getOrCreateRequirementBotSession(input.requirementId, input.groupSessionId, {
          requirementCode: input.requirementCode,
          requirementTitle: input.requirementTitle
        })
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_UPDATE_BOT_CONFIG,
      (_e, input: UpdateRequirementBotConfigInput) =>
        agentEngine.updateRequirementBotConfig(
          input.requirementId,
          input.groupSessionId,
          input.patch ?? {}
        )
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_ABORT_BOT_TURN,
      (_e, input: AbortRequirementBotTurnInput) =>
        agentEngine.abortRequirementBotTurn(input.requirementId, input.groupSessionId)
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_RESPOND_BOT_APPROVAL,
      (_e, input: RespondRequirementBotApprovalInput) =>
        agentEngine.respondRequirementBotApproval(
          input.requirementId,
          input.groupSessionId,
          input.approvalId,
          input.decision
        )
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_RESPOND_BOT_QUESTION,
      (_e, input: RespondRequirementBotQuestionInput) =>
        agentEngine.respondRequirementBotQuestion(
          input.requirementId,
          input.groupSessionId,
          input.questionId,
          input.answers
        )
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_COMPACT_BOT_SESSION,
      (_e, input: CompactRequirementBotSessionInput) =>
        agentEngine.compactRequirementBotSession(input.requirementId, input.groupSessionId)
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_EXECUTE_BOT_ACTION,
      (_e, input: ExecuteRequirementBotActionInput) =>
        requirementBotOrchestrator.executeConfirmedAction(input)
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_LIST_MENTION_TRIAGE,
      (_e, options?: { requirementId?: string | null; groupSessionId?: string | null }) =>
        mentionTriageManager.listRecords(options)
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_TRIGGER_MENTION_TRIAGE,
      (_e, input: TriggerMentionTriageInput) => mentionTriageManager.triggerAnalysis(input)
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_EXECUTE_TRIAGE_ACTION,
      (_e, input: ExecuteMentionTriageActionInput) => mentionTriageManager.executeAction(input)
    )
    ipcMain.handle(IPC_CHANNELS.REQUIREMENT_DISMISS_MENTION_TRIAGE, (_e, key: string) =>
      mentionTriageManager.dismissRecord(key)
    )
    ipcMain.handle(IPC_CHANNELS.REQUIREMENT_GET_SESSION_GROUP_CONTEXT, (_e, sessionId: string) =>
      buildSessionGroupContextStatus(sessionId)
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_SET_SESSION_GROUP_CONTEXT_ENABLED,
      async (_e, sessionId: string, enabled: boolean) => {
        await agentEngine.updateSession(sessionId, { requirementContextEnabled: Boolean(enabled) })
        return buildSessionGroupContextStatus(sessionId)
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_REFRESH_SESSION_CONTEXT,
      async (_e, sessionId: string, _options?: RefreshRequirementSessionContextInput) =>
        buildSessionGroupContextStatus(sessionId)
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_COLLECT_GIT_REFS,
      (_e, input: CollectRequirementGitRefsInput) =>
        collectRequirementGitRefs({
          requirementId: input.requirementId,
          stageId: input.stageId ?? null,
          projectId: input.projectId ?? null,
          worktreeManager,
          projectStore
        })
    )
    ipcMain.handle(IPC_CHANNELS.REQUIREMENT_LIST_SUGGESTIONS, (_e, requirementId: string) =>
      workflowSuggestions.list(requirementId))
    ipcMain.handle(IPC_CHANNELS.REQUIREMENT_DECIDE_SUGGESTION, (_e, decision: WorkflowSuggestionDecision) =>
      reviewSuggestion(decision))
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_RESPOND_WORKFLOW_CONFIRM,
      async (_e, requestId: string, decision: RequirementWorkflowConfirmDecision) => {
        const entry = pendingWorkflowConfirms.get(requestId)
        if (!entry) return { ok: false }
        pendingWorkflowConfirms.delete(requestId)
        clearTimeout(entry.timer)
        if (decision === 'allow_always') {
          await settingsStore.update({ aiWorkflowBroadcastPolicy: 'auto' }).catch(() => undefined)
        }
        entry.resolve(decision)
        return { ok: true }
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_GET_STAGE_NOTE,
      async (_e, input: { requirementId: string; stageId: string }) => {
        try {
          const requirementId = input?.requirementId?.trim()
          const stageId = input?.stageId?.trim()
          if (!requirementId || !stageId) {
            return { ok: false, note: null, error: 'Missing requirementId or stageId' }
          }
          const note = await stageNoteStore.getNote(
            spaceManager.getActiveSpaceKey(),
            requirementId,
            stageId
          )
          return { ok: true, note }
        } catch (err) {
          return {
            ok: false,
            note: null,
            error: err instanceof Error ? err.message : String(err)
          }
        }
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_SAVE_STAGE_NOTE,
      async (_e, input: SaveStageNoteInput) => {
        try {
          const requirementId = input?.requirementId?.trim()
          const stageId = input?.stageId?.trim()
          if (!requirementId || !stageId) {
            return { ok: false, note: null, error: 'Missing requirementId or stageId' }
          }
          const note = await stageNoteStore.saveMarkdown(spaceManager.getActiveSpaceKey(), {
            ...input,
            requirementId,
            stageId
          })
          return { ok: true, note }
        } catch (err) {
          return {
            ok: false,
            note: null,
            error: err instanceof Error ? err.message : String(err)
          }
        }
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.REQUIREMENT_CLEAR_STAGE_NOTE,
      async (_e, input: { requirementId: string; stageId: string }) => {
        try {
          const requirementId = input?.requirementId?.trim()
          const stageId = input?.stageId?.trim()
          if (!requirementId || !stageId) {
            return { ok: false, error: 'Missing requirementId or stageId' }
          }
          await stageNoteStore.clearNote(
            spaceManager.getActiveSpaceKey(),
            requirementId,
            stageId
          )
          return { ok: true }
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          }
        }
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.STAGE_NOTES_COMPACT,
      async (_e, input: CompactStageNoteInput) => {
        try {
          const requirementId = input?.requirementId?.trim()
          const stageId = input?.stageId?.trim()
          if (!requirementId || !stageId) {
            return { ok: false, note: null, error: 'Missing requirementId or stageId' }
          }
          const spaceKey = spaceManager.getActiveSpaceKey()
          const existingNote = await stageNoteStore.getNote(spaceKey, requirementId, stageId).catch(() => null)
          if (existingNote?.aiAutoUpdateLocked) {
            return {
              ok: false,
              blocked: 'locked',
              note: existingNote,
              error: getMainLocale().startsWith('zh')
                ? '阶段笔记已锁定（已暂停 AI 维护），请先解除锁定后再重新整理。'
                : 'Stage note is locked (AI maintenance paused). Unlock it before re-organizing with AI.'
            }
          }
          const reqSessions = await agentEngine.listRequirementSessions(requirementId, spaceKey).catch(() => [])
          const nonBot = reqSessions.filter((s) => s.sessionRole !== 'requirement_bot')
          const stageMatched = nonBot.filter((s) => s.requirementStageId === stageId)
          const chosenSessions = stageMatched.length > 0 ? stageMatched : nonBot
          const sessionIds = chosenSessions.map((s) => s.id)
          const activeSessionId = chosenSessions[0]?.id ?? null
          const uniqueWorktreePaths = Array.from(
            new Set(
              chosenSessions.flatMap((s) => [
                ...(s.worktreePath ? [s.worktreePath] : []),
                ...(s.additionalProjects
                  ?.map((p) => p.worktreePath)
                  .filter((p): p is string => Boolean(p)) ?? [])
              ])
            )
          ).slice(0, 4)
          const rawWorktreeDiffs = await Promise.all(
            uniqueWorktreePaths.map((wtPath) =>
              worktreeManager
                .getWorktreeDiff(wtPath, null, { statsOnly: false, maxDiffChars: 4_000, excludeNoise: true })
                .catch(() => null)
            )
          )
          const worktreeDiffs = rawWorktreeDiffs.filter((d): d is NonNullable<typeof d> => Boolean(d?.ok))
          const worktreeDiff = worktreeDiffs[0] ?? null
          const preservedUserSectionTitles = existingNote
            ? existingNote.sections
                .filter((sec) => existingNote.sectionOwners?.[sec.key] === 'user')
                .map((sec) => sec.title)
                .filter(Boolean)
            : []

          const compacted = await agentEngine.compactStageNote({
            requirementId,
            requirementCode: input.requirementCode ?? existingNote?.requirementCode ?? null,
            requirementTitle: input.requirementTitle ?? null,
            stageId,
            stageName: input.stageName ?? existingNote?.stageName ?? null,
            existingNote,
            sessionIds,
            activeSessionId,
            worktreeDiff,
            worktreeDiffs,
            preservedUserSectionTitles,
            spaceKey
          })
          if (!compacted.ok || !compacted.markdown?.trim()) {
            return {
              ok: false,
              note: existingNote,
              usedAgentType: compacted.usedAgentType ?? null,
              modelId: compacted.modelId ?? null,
              error: compacted.error || 'Failed to compact stage note'
            }
          }

          const saved = await stageNoteStore.replaceBrief(spaceKey, {
            requirementId,
            stageId,
            markdown: compacted.markdown,
            updatedBy: 'agent',
            preserveUserSections: true,
            requirementCode: input.requirementCode ?? existingNote?.requirementCode ?? null,
            stageName: input.stageName ?? existingNote?.stageName ?? null
          })
          if (!saved.ok) {
            return {
              ok: false,
              blocked: saved.blocked,
              note: saved.note ?? existingNote,
              usedAgentType: compacted.usedAgentType ?? null,
              modelId: compacted.modelId ?? null,
              error: saved.blocked || 'Failed to persist compacted stage note'
            }
          }
          return {
            ok: true,
            note: saved.note,
            usedAgentType: compacted.usedAgentType ?? null,
            modelId: compacted.modelId ?? null,
            ...(saved.preservedUserSections?.length
              ? { preservedUserSections: saved.preservedUserSections }
              : {}),
            ...(saved.truncated !== undefined ? { truncated: saved.truncated } : {}),
            ...(saved.maxChars !== undefined ? { maxChars: saved.maxChars } : {})
          }
        } catch (err) {
          return {
            ok: false,
            note: null,
            error: err instanceof Error ? err.message : String(err)
          }
        }
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.STAGE_NOTES_SET_LOCKED,
      async (_e, input: { requirementId: string; stageId: string; locked: boolean }) => {
        try {
          const requirementId = input?.requirementId?.trim()
          const stageId = input?.stageId?.trim()
          if (!requirementId || !stageId) {
            return { ok: false, note: null, error: 'Missing requirementId or stageId' }
          }
          const note = await stageNoteStore.setAiAutoUpdateLocked(
            spaceManager.getActiveSpaceKey(),
            requirementId,
            stageId,
            Boolean(input.locked)
          )
          return { ok: true, note }
        } catch (err) {
          return {
            ok: false,
            note: null,
            error: err instanceof Error ? err.message : String(err)
          }
        }
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.STAGE_NOTES_REVERT,
      async (_e, input: { requirementId: string; stageId: string }) => {
        try {
          const requirementId = input?.requirementId?.trim()
          const stageId = input?.stageId?.trim()
          if (!requirementId || !stageId) {
            return { ok: false, note: null, error: 'Missing requirementId or stageId' }
          }
          const note = await stageNoteStore.revertToPreviousRevision(
            spaceManager.getActiveSpaceKey(),
            requirementId,
            stageId
          )
          if (!note) {
            return { ok: false, note: null, error: 'No previous stage note revision available' }
          }
          return { ok: true, note }
        } catch (err) {
          return {
            ok: false,
            note: null,
            error: err instanceof Error ? err.message : String(err)
          }
        }
      }
    )

    // ─── Space Isolation & Cross-Space Migration ────────────────────────
    ipcMain.handle(IPC_CHANNELS.SPACE_GET_STATE, async (): Promise<TboatSpaceState> => {
      await spaceManager.init()
      await enterpriseBridge.ensureInitialized()
      await Promise.all([
        projectStore.list(PERSONAL_SPACE_KEY),
        agentEngine.ensureSpaceLoaded(PERSONAL_SPACE_KEY)
      ])
      return getSpaceStateSnapshot()
    })
    ipcMain.handle(
      IPC_CHANNELS.SPACE_SWITCH,
      async (_e, kind: SpaceKind): Promise<TboatSpaceState> => {
        await spaceManager.init()
        await enterpriseBridge.ensureInitialized()
        await spaceManager.switchSpace(kind)
        applyEffectiveBadgeCount()
        if (isEnterpriseSpaceActive()) {
          enterpriseBridge.handleWindowFocus()
        }
        const activeKey = spaceManager.getActiveSpaceKey()
        await Promise.all([
          projectStore.list(activeKey),
          agentEngine.ensureSpaceLoaded(activeKey)
        ])
        return getSpaceStateSnapshot()
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.SPACE_GET_MIGRATION_INVENTORY,
      async (): Promise<PersonalMigrationInventory> => {
        await spaceManager.init()
        const [personalProjects, personalSessions] = await Promise.all([
          projectStore.list(PERSONAL_SPACE_KEY),
          agentEngine.listSessions(PERSONAL_SPACE_KEY)
        ])
        const projectIds = new Set(personalProjects.map((p) => p.id))
        const standaloneSessions = personalSessions.filter(
          (s) => !s.projectId || !projectIds.has(s.projectId)
        )
        return {
          projects: personalProjects,
          standaloneSessions,
          totalSessionCount: personalSessions.length
        }
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.SPACE_MIGRATE_PERSONAL,
      async (_e, input: MigratePersonalDataInput): Promise<MigratePersonalDataResult> => {
        await spaceManager.init()
        await enterpriseBridge.ensureInitialized()
        const enterpriseSpaceKey = spaceManager.getEnterpriseSpaceKey()
        if (!enterpriseSpaceKey) {
          return {
            ok: false,
            migratedProjectCount: 0,
            migratedSessionCount: 0,
            boundWorkspacePaths: [],
            error: tMain('enterprise.signInRequired')
          }
        }
        const mode = input.mode === 'copy' ? 'copy' : 'move'
        const projectIds = Array.isArray(input.projectIds) ? input.projectIds : []
        const standaloneSessionIds = new Set(Array.isArray(input.sessionIds) ? input.sessionIds : [])
        const personalSessions = await agentEngine.listSessions(PERSONAL_SPACE_KEY)
        const migratedSessionIds = new Set<string>()
        const foldersToBind: string[] = []
        let migratedProjectCount = 0
        let migratedSessionCount = 0

        for (const projectId of projectIds) {
          const movedProj = await projectStore.transferProject(projectId, enterpriseSpaceKey, mode)
          if (!movedProj) continue
          migratedProjectCount += 1
          if (movedProj.project.folderPath) {
            foldersToBind.push(movedProj.project.folderPath)
          }
          const linkedSessions = personalSessions.filter((s) => s.projectId === projectId)
          for (const sess of linkedSessions) {
            const movedSess = await agentEngine.transferSession(
              sess.id,
              enterpriseSpaceKey,
              mode,
              movedProj.project.id
            )
            if (movedSess) {
              migratedSessionCount += 1
              migratedSessionIds.add(sess.id)
            }
          }
        }

        for (const sessId of standaloneSessionIds) {
          if (migratedSessionIds.has(sessId)) continue
          const movedSess = await agentEngine.transferSession(sessId, enterpriseSpaceKey, mode, null)
          if (movedSess) {
            migratedSessionCount += 1
          }
        }

        let boundWorkspacePaths: string[] = []
        if (input.bindWorkspacesToConnector && foldersToBind.length > 0) {
          boundWorkspacePaths = await enterpriseBridge.addConnectorWorkspacePaths(foldersToBind)
        }

        await spaceManager.markMigrationPromptHandled(enterpriseSpaceKey)
        broadcastSpaceState()
        return {
          ok: true,
          migratedProjectCount,
          migratedSessionCount,
          boundWorkspacePaths
        }
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.SPACE_DISMISS_MIGRATION_PROMPT,
      async (): Promise<TboatSpaceState> => {
        await spaceManager.init()
        await spaceManager.markMigrationPromptHandled()
        return getSpaceStateSnapshot()
      }
    )
    ipcMain.handle(
      IPC_CHANNELS.SPACE_TRANSFER_ITEM,
      async (_e, input: TransferItemSpaceInput): Promise<TransferItemSpaceResult> => {
        await spaceManager.init()
        await enterpriseBridge.ensureInitialized()
        if (input.targetKind !== 'enterprise' || spaceManager.getActiveKind() !== 'personal') {
          return { ok: false }
        }
        const targetSpaceKey = spaceManager.getEnterpriseSpaceKey()
        if (!targetSpaceKey || !spaceManager.isCurrentEnterpriseSpace(targetSpaceKey)) {
          return { ok: false, error: tMain('enterprise.signInRequired') }
        }
        const mode = input.mode === 'copy' ? 'copy' : 'move'

        if (input.itemType === 'project') {
          const movedProj = await projectStore.transferProject(input.itemId, targetSpaceKey, mode)
          if (!movedProj) {
            return { ok: false, error: tMain('engine.sessionNotFound') }
          }
          const sourceSessions = await agentEngine.listSessions(movedProj.sourceSpaceKey)
          for (const sess of sourceSessions.filter((s) => s.projectId === input.itemId)) {
            await agentEngine.transferSession(sess.id, targetSpaceKey, mode, movedProj.project.id)
          }
          if (input.bindWorkspaceToConnector && movedProj.project.folderPath) {
            await enterpriseBridge.addConnectorWorkspacePaths([movedProj.project.folderPath])
          }
          broadcastSpaceState()
          return { ok: true, newItemId: movedProj.project.id, targetSpaceKey }
        }

        const movedSess = await agentEngine.transferSession(input.itemId, targetSpaceKey, mode, null)
        if (!movedSess) {
          return { ok: false, error: tMain('engine.sessionNotFound') }
        }
        broadcastSpaceState()
        return { ok: true, newItemId: movedSess.id, targetSpaceKey }
      }
    )

    // ─── App ────────────────────────────────────────────────────────────
    ipcMain.handle(IPC_CHANNELS.APP_GET_INFO, async (): Promise<TboatAppInfo> => {
      await spaceManager.init()
      await enterpriseBridge.ensureInitialized()
      const activePaths = spaceManager.getPaths()
      return {
        version: app.getVersion() || '0.1.0',
        electronVersion: process.versions.electron || '',
        nodeVersion: process.versions.node || '',
        platform: process.platform,
        hostname: os.hostname(),
        userDataPath: USER_DATA_PATH,
        workspacesRoot: spaceManager.getWorkspacesRoot(),
        activeSpaceKey: activePaths.spaceKey,
        codexHomeDir: activePaths.codexHomeDir,
        agyGeminiDir: activePaths.agyGeminiDir,
        detectedAgents: enterpriseBridge.getDetectedAgentsSync()
      }
    })
    ipcMain.handle(IPC_CHANNELS.APP_NOTIFY, (_e, input: TboatNotifyInput) => ({
      ok: showOsNotification(input?.title ?? 'TBoat', input?.body ?? '', {
        force: input?.force,
        silent: input?.silent
      })
    }))
    ipcMain.handle(IPC_CHANNELS.APP_OPEN_EXTERNAL, async (_e, url: string) => {
      try {
        const parsed = new URL(url)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          await shell.openExternal(url)
          return { ok: true }
        }
      } catch {
        // ignore
      }
      return { ok: false }
    })
    ipcMain.handle(IPC_CHANNELS.APP_SET_BADGE_COUNT, (_e, count: number) => {
      localBadgeCount = Number.isFinite(count) ? Math.max(0, Math.round(count)) : 0
      applyEffectiveBadgeCount()
      return { ok: true }
    })
    ipcMain.handle(IPC_CHANNELS.APP_GET_STORAGE_STATS, async () => {
      const activeProjects = await projectStore.list()
      return agentEngine.getStorageStats(activeProjects.length)
    })
    ipcMain.handle(IPC_CHANNELS.APP_CLEAR_ATTACHMENT_CACHE, () =>
      agentEngine.clearAttachmentCache()
    )

    // ─── Static Update Checker (opt-out, zero PII/telemetry) ────────────
    ipcMain.handle(
      IPC_CHANNELS.UPDATES_CHECK,
      (_e, options?: { force?: boolean }) => desktopUpdateChecker.checkForUpdates(options)
    )
    ipcMain.handle(IPC_CHANNELS.UPDATES_GET_STATUS, () => desktopUpdateChecker.getStatus())
    ipcMain.handle(IPC_CHANNELS.UPDATES_GET_SETTINGS, () => desktopUpdateChecker.getUpdateSettings())
    ipcMain.handle(
      IPC_CHANNELS.UPDATES_SET_SETTINGS,
      async (_e, patch: Partial<{ updateCheckEnabled: boolean; updateManifestUrl: string }>) => {
        const next = await desktopUpdateChecker.setUpdateSettings(patch)
        broadcast(IPC_CHANNELS.SETTINGS_UPDATE, settingsStore.getSync())
        return next
      }
    )
  }

  async function createMainWindow(): Promise<void> {
    const isMac = process.platform === 'darwin'
    const win = new BrowserWindow({
      width: 1360,
      height: 860,
      minWidth: 980,
      minHeight: 640,
      title: 'TBoat',
      show: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#081018' : '#eaeff3',
      ...(isMac
        ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 15 } }
        : { icon: nativeImage.createFromPath(path.join(app.getAppPath(), 'build/icon.png')) }),
      webPreferences: {
        preload: PRELOAD_PATH,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true
      }
    })

    mainWindow = win

    if (!isBackgroundLaunch) {
      let revealed = false
      const reveal = () => {
        if (revealed || win.isDestroyed()) return
        revealed = true
        win.show()
      }
      win.once('ready-to-show', reveal)
      setTimeout(reveal, 1500)
    }

    // Keep HTML file previews inside their sandboxed document, including link and script navigation.
    win.webContents.on('will-frame-navigate', event => {
      if (!event.isMainFrame && event.frame?.url.startsWith('about:srcdoc') && event.url !== 'about:srcdoc') {
        event.preventDefault()
      }
    })

    win.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const target = new URL(url)
        if (target.protocol === 'http:' || target.protocol === 'https:') {
          void shell.openExternal(url)
        }
      } catch {
        // ignore
      }
      return { action: 'deny' }
    })

    win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace && mainWindow === win) {
        rendererReadyForDeepLink = false
      }
    })

    win.webContents.on('did-finish-load', () => {
      applyZoomFromSettings()
      browserManager.setBounds(null)
    })

    win.on('focus', () => {
      localBadgeCount = 0
      try {
        win.flashFrame(false)
      } catch {
        // ignore on unsupported platforms
      }
      applyEffectiveBadgeCount()
      void quotaManager.refreshOnWindowFocus().catch(() => undefined)
      enterpriseBridge.handleWindowFocus()
    })

    win.on('show', () => {
      void quotaManager.refreshOnWindowFocus().catch(() => undefined)
      enterpriseBridge.handleWindowFocus()
    })

    win.on('restore', () => {
      void quotaManager.refreshOnWindowFocus().catch(() => undefined)
      enterpriseBridge.handleWindowFocus()
    })

    win.on('close', (event) => {
      if (process.platform === 'darwin' && !isQuitting && !isBackgroundLaunch) {
        if (settingsStore.getSync().closeToTray) {
          event.preventDefault()
          win.hide()
        } else {
          event.preventDefault()
          void performGracefulQuit()
        }
      }
    })

    win.on('closed', () => {
      browserManager.setBounds(null)
      if (mainWindow === win) {
        mainWindow = null
        rendererReadyForDeepLink = false
      }
    })

    const devUrl = process.env.TBOAT_DEV_URL?.trim()
    if (devUrl) {
      await win.loadURL(devUrl)
    } else {
      await win.loadFile(RENDERER_INDEX_HTML)
    }
  }

  app.on('second-instance', (_event, argv) => {
    const deepLink = extractTboatDeepLinkFromArgv(argv)
    if (deepLink) {
      deliverDeepLinkConnect(deepLink)
    } else {
      showAndFocusWindow()
    }
  })
  app.on('activate', () => {
    if (!isBackgroundLaunch) showAndFocusWindow()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' || isBackgroundLaunch) {
      void performGracefulQuit()
    }
  })
  app.on('before-quit', (event) => {
    isQuitting = true
    if (didCleanup) return
    event.preventDefault()
    void performGracefulQuit()
  })

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => void performGracefulQuit())
  }

  void app.whenReady().then(async () => {
    registerTboatDeepLinkProtocol()
    await spaceManager.init()
    await accountManager.init()
    await enterpriseBridge.restoreSavedSpaceContextFromDisk().catch(() => undefined)
    void personalStore.syncSkillMirrors().catch(() => undefined)
    await Promise.all([
      projectStore.init(),
      settingsStore.init(),
      agentEngine.init(),
      worktreeManager.init()
    ])
    agentEngine.syncCustomAgents()
    setMainLocale(settingsStore.getSync().language)
    applyNativeThemeFromSettings()
    await Promise.all([
      startBrowserControlRuntime(),
      startComputerControlRuntime(),
      startWorkbenchMcpRuntime(),
      startLocalKnowledgeMcpRuntime(),
      startSubagentMcpRuntime()
    ])
    void enterpriseBridge.ensureInitialized().catch(() => undefined)
    void providerManager?.refresh({ refresh: true, probeAuth: false }).catch(() => undefined)
    registerIpcHandlers()
    setupApplicationMenu()
    setupTray()
    schedulesEnabled = true
    await startSpaceSchedules()
    await createMainWindow()
    quotaManager.start()
    powerMonitor.on('resume', onSystemResume)
    codexUpdates.schedule(5_000)
    desktopUpdateChecker.scheduleBackgroundCheck(8_000)
  })
}
