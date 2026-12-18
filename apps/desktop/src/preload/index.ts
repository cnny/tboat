import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type {
  KnowledgeCatalog,
  DispatchStageTasksRequestInput,
  DispatchStageTasksResponse,
  MarkAllNotificationsReadResponse,
  MarkNotificationReadResponse,
  NotificationListResponse,
  PostAgentReplyRequest,
  PostAgentReplyResponse,
  PostMessageRequest,
  PostMessageResponse,
  PromoteSessionToRequirementRequestInput,
  PromoteSessionToRequirementResponse,
  Requirement,
  RequirementGroupContextResponse,
  RequirementStageStatus,
  RequirementSyncResponse,
  ResolveGroupCardActionRequestInput,
  ResolveGroupCardActionResponse,
  Session,
  SessionMember,
  StartRequirementStageResponse
} from '@tboat/protocol'
import type {
  AbortRequirementBotTurnInput,
  AddAgentAccountInput,
  AgentAccountLoginStartResult,
  AgentAccountMutationResult,
  AgentAccountsState,
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentModelCatalog,
  AgentStreamEvent,
  AiProviderStatus,
  CodexUpdateState,
  ApprovalDecision,
  AppSettings,
  AutoMatchAndEnsureInput,
  AutoMatchAndEnsureResult,
  AvailableSkillItem,
  CancelAgentAccountLoginInput,
  BrowserBounds,
  BrowserConsoleEntry,
  BrowserConsoleLogsOptions,
  BrowserCreateTabInput,
  BrowserFindInPageOptions,
  BrowserFindState,
  BrowserGrabbedElement,
  BrowserHistorySuggestion,
  BrowserNetworkEntry,
  BrowserNetworkLogsOptions,
  BrowserReloadOptions,
  BrowserShortcutAction,
  BrowserStateSnapshot,
  BrowserStopFindInPageOptions,
  BrowserViewportPreset,
  CollectRequirementGitRefsInput,
  CollectRequirementGitRefsResult,
  CompactRequirementBotSessionInput,
  CompactSessionResult,
  ComputerGetStatusOptions,
  ComputerPermissionPane,
  ComputerStatusSnapshot,
  ComputerTestConnectionResult,
  CreateLocalSessionInput,
  CreateProjectInput,
  CreateRequirementSessionInput,
  CreateRequirementSessionResult,
  EnterpriseNotificationClickedPayload,
  EnterpriseNotificationEvent,
  EnterpriseNotificationStatus,
  ExecuteMentionTriageActionInput,
  ExecuteMentionTriageActionResult,
  ExecuteRequirementBotActionInput,
  ExecuteRequirementBotActionResult,
  ExportMarkdownResult,
  FilePreviewResult,
  FinishAgentAccountLoginInput,
  GenerateHandoffSummaryResult,
  HandoffSummaryProgress,
  GetCapabilitiesOptions,
  GetModelCatalogOptions,
  GetRequirementBotSessionInput,
  GitCommitInput,
  GitCommitMessageInput,
  GitCommitResult,
  ListAgentAccountsOptions,
  ListProvidersOptions,
  LocalAttachment,
  LocalMessageBlock,
  LocalSession,
  LocalSessionSummary,
  MentionTriageEvent,
  MentionTriageRecord,
  MigratePersonalDataInput,
  MigratePersonalDataResult,
  MigrateSessionToRequirementInput,
  MigrateSessionToRequirementResult,
  OpenInAppInfo,
  PersonalMigrationInventory,
  PickFilesResult,
  PickFolderResult,
  Project,
  ProjectGitInfo,
  ProviderRunActionInput,
  ProviderRunActionResult,
  QueuedMessage,
  QuotaSummaryState,
  ReauthenticateAgentAccountInput,
  RecommendSessionProjectInput,
  RecommendSessionProjectResult,
  RefreshInactiveAccountQuotasInput,
  RefreshQuotaOptions,
  RefreshRequirementSessionContextInput,
  LogoutAgentAccountInput,
  RemoveAgentAccountInput,
  RenameAgentAccountInput,
  RequirementBotEffectEvent,
  RequirementBotSessionSnapshot,
  RequirementSessionGroupContextStatus,
  RequirementStageTransitionCommand,
  RequirementWorkflowConfirmDecision,
  WorkflowSuggestionDecision,
  RequirementWorkflowConfirmRequest,
  RespondAskQuestionInput,
  RespondRequirementBotApprovalInput,
  RespondRequirementBotQuestionInput,
  RewindOptions,
  RewindPreview,
  RewindSessionResult,
  RunRequirementBotTurnInput,
  RunRequirementBotTurnResult,
  SaveClipboardImageInput,
  SaveStageNoteInput,
  SelectAgentAccountInput,
  SendMessageInput,
  SendMessageResult,
  SetProviderEnabledResult,
  CompactStageNoteInput,
  CompactStageNoteResult,
  SpaceKind,
  StageNoteSnapshot,
  StageNoteUpdatedEvent,
  StageProjectBinding,
  StageProjectSuggestion,
  SwitchSessionConfigPatch,
  TboatAppInfo,
  TboatAuthActionResult,
  TboatAuthState,
  TboatAutoMemoryAuditEntry,
  TboatClearCacheResult,
  TboatCloudHostingConfig,
  TboatConnectorStatus,
  TboatDeepLinkConnectPayload,
  TboatDepartment,
  TboatDesktopApi,
  TboatDesktopUpdateStatus,
  TboatDraftNotice,
  TboatEnterpriseProject,
  TboatExtractLocalSessionResult,
  TboatLoginInput,
  TboatMcpEnv,
  TboatMemoryItem,
  TboatMemoryListFilter,
  TboatMemoryRevision,
  TboatMemorySearchInput,
  TboatMemorySearchResult,
  TboatNotifyInput,
  TboatRegisterInput,
  TboatRequestInput,
  TboatRequestResult,
  TboatResolveProjectResult,
  TboatServerInfoResult,
  TboatSessionEventPayload,
  TboatSetupFirstAdminInput,
  TboatSkillBundleDiffResponse,
  TboatSkillVersionFileContentResponse,
  TboatSkillVersionFilesResponse,
  TboatSpaceState,
  TboatStorageStats,
  TboatSyncedSkillsSummary,
  TboatSyncSkillsResult,
  TboatUpdateSettings,
  TboatUpsertMemoryInput,
  TboatUpsertMemoryResult,
  TboatWorkspaceEntry,
  TerminalCreateInput,
  TerminalCreateResult,
  TerminalDataEvent,
  TerminalExitEvent,
  TransferItemSpaceInput,
  TransferItemSpaceResult,
  TriggerMentionTriageInput,
  UpdateAppSettingsPatch,
  UpdateLocalSessionPatch,
  UpdateProjectPatch,
  UpdateRequirementBotConfigInput,
  WorkspaceChangesResult,
  WorkspaceFileEntry,
  WorktreeCleanupResult,
  WorktreeDiffOptions,
  WorktreeDiffResult,
  WorktreeEnsureInput,
  PersonalWorktreeOptions,
  PeerTaskInput,
  PersonalWorktreePreview,
  WorktreeInfo,
  WorktreeStatusInfo
} from '../shared/types.js'

// Keep literal channel map in preload so bundle imports ONLY 'electron' (sandbox: true).
const CH = {
  AGENT_SEARCH_HISTORY: 'tboat:agent:search-history',
  AGENT_EDIT_QUEUE: 'tboat:agent:edit-queue',
  AGENT_LIST_SESSIONS: 'tboat:agent:list-sessions',
  AGENT_LIST_SUBAGENT_SESSIONS: 'tboat:agent:list-subagent-sessions',
  AGENT_CANCEL_SUBAGENT: 'tboat:agent:cancel-subagent',
  AGENT_PROMOTE_SUBAGENT: 'tboat:agent:promote-subagent',
  AGENT_READ_SUBAGENT_TRACE: 'tboat:agent:read-subagent-trace',
  AGENT_REPLY_SUBAGENT_QUESTION: 'tboat:agent:reply-subagent-question',
  AGENT_GET_SESSION: 'tboat:agent:get-session',
  AGENT_SCHEDULES: 'tboat:agent:schedules',
  AGENT_SCHEDULES_CHANGED: 'tboat:agent:schedules-changed',
  AGENT_CREATE_SESSION: 'tboat:agent:create-session',
  AGENT_DELETE_SESSION: 'tboat:agent:delete-session',
  AGENT_UPDATE_SESSION: 'tboat:agent:update-session',
  AGENT_SEND_MESSAGE: 'tboat:agent:send-message',
  AGENT_ABORT_TURN: 'tboat:agent:abort-turn',
  AGENT_RESPOND_APPROVAL: 'tboat:agent:respond-approval',
  AGENT_RESPOND_ASK_QUESTION: 'tboat:agent:respond-ask-question',
  AGENT_GET_MODEL_CATALOG: 'tboat:agent:get-model-catalog',
  AGENT_GET_CAPABILITIES: 'tboat:agent:get-capabilities',
  AGENT_EXTENSIONS: 'tboat:agent:extensions',
  AGENT_SEARCH_FILES: 'tboat:agent:search-files',
  AGENT_LIST_SKILLS: 'tboat:agent:list-available-skills',
  AGENT_SWITCH_CONFIG: 'tboat:agent:switch-config',
  AGENT_FORK_SESSION: 'tboat:agent:fork-session',
  AGENT_START_PEER_TASK: 'tboat:agent:start-peer-task',
  AGENT_REWIND_SESSION: 'tboat:agent:rewind-session',
  AGENT_PREVIEW_REWIND: 'tboat:agent:preview-rewind',
  AGENT_COMPACT_SESSION: 'tboat:agent:compact-session',
  AGENT_SKIP_AUTO_COMPACT: 'tboat:agent:skip-auto-compact',
  AGENT_EXPORT_MARKDOWN: 'tboat:agent:export-markdown',
  AGENT_SAVE_CLIPBOARD_IMAGE: 'tboat:agent:save-clipboard-image',
  AGENT_PREVIEW_GENERATED_IMAGE: 'tboat:agent:preview-generated-image',
  AGENT_PREVIEW_VISUALIZATION: 'tboat:agent:preview-visualization',
  AGENT_SAVE_GENERATED_IMAGE: 'tboat:agent:save-generated-image',
  AGENT_ENQUEUE_MESSAGE: 'tboat:agent:enqueue-message',
  AGENT_REMOVE_QUEUED_MESSAGE: 'tboat:agent:remove-queued-message',
  AGENT_SET_SESSION_CONTEXT: 'tboat:agent:set-session-context',
  AGENT_GENERATE_HANDOFF_SUMMARY: 'tboat:agent:generate-handoff-summary',
  AGENT_HANDOFF_PROGRESS: 'tboat:agent:handoff-progress',
  AGENT_STOP_HANDOFF_SUMMARY: 'tboat:agent:stop-handoff-summary',
  AGENT_EVENT: 'tboat:agent-event',

  PROJECTS_LIST: 'tboat:projects:list',
  PROJECTS_CREATE: 'tboat:projects:create',
  PROJECTS_UPDATE: 'tboat:projects:update',
  PROJECTS_DELETE: 'tboat:projects:delete',
  PROJECTS_GET_GIT_INFO: 'tboat:projects:get-git-info',
  PROJECTS_GENERATE_COMMIT_MESSAGE: 'tboat:projects:generate-commit-message',
  PROJECTS_GIT_COMMIT: 'tboat:projects:git-commit',

  WORKTREES_ENSURE: 'tboat:worktrees:ensure',
  WORKTREES_BRANCHES: 'tboat:worktrees:branches',
  WORKTREES_COMPARE: 'tboat:worktrees:compare',
  WORKTREES_FINISH: 'tboat:worktrees:finish',
  WORKTREES_GET_DIFF: 'tboat:worktrees:get-diff',
  WORKTREES_GET_STATUS: 'tboat:worktrees:get-status',
  WORKTREES_CLEANUP: 'tboat:worktrees:cleanup',
  WORKTREES_LIST: 'tboat:worktrees:list',
  WORKTREES_GET_STAGE_BINDINGS: 'tboat:worktrees:get-stage-bindings',
  WORKTREES_LIST_STAGE_SUGGESTIONS: 'tboat:worktrees:list-stage-suggestions',
  WORKTREES_SET_REQUIREMENT_PROJECTS: 'tboat:worktrees:set-requirement-projects',
  WORKTREES_SET_STAGE_BINDING: 'tboat:worktrees:set-stage-binding',
  WORKTREES_AUTO_MATCH_AND_ENSURE: 'tboat:worktrees:auto-match-and-ensure',

  SETTINGS_GET: 'tboat:settings:get',
  SETTINGS_UPDATE: 'tboat:settings:update',
  SETTINGS_RESET: 'tboat:settings:reset',

  PROVIDERS_LIST: 'tboat:providers:list',
  PROVIDERS_REFRESH: 'tboat:providers:refresh',
  CODEX_UPDATE_GET: 'tboat:codex-update:get',
  CODEX_UPDATE_CHECK: 'tboat:codex-update:check',
  CODEX_UPDATE_INSTALL: 'tboat:codex-update:install',
  CODEX_UPDATE_EVENT: 'tboat:codex-update:event',
  PROVIDERS_SET_ENABLED: 'tboat:providers:set-enabled',
  PROVIDERS_RUN_ACTION: 'tboat:providers:run-action',

  WORKSPACE_PICK_FOLDER: 'tboat:workspace:pick-folder',
  WORKSPACE_PICK_FILES: 'tboat:workspace:pick-files',
  WORKSPACE_LIST_FILES: 'tboat:workspace:list-files',
  WORKSPACE_SEARCH_FILES: 'tboat:workspace:search-files',
  WORKSPACE_READ_FILE_PREVIEW: 'tboat:workspace:read-file-preview',
  WORKSPACE_FILE_LINK_ACTION: 'tboat:workspace:file-link-action',
  WORKSPACE_GET_CHANGES: 'tboat:workspace:get-changes',
  WORKSPACE_REVIEW_DIFF: 'tboat:workspace:review-diff',
  WORKSPACE_REVIEW_ACTION: 'tboat:workspace:review-action',
  WORKSPACE_GIT_REMOTE: 'tboat:workspace:git-remote',
  WORKSPACE_OPEN_IN_FINDER: 'tboat:workspace:open-in-finder',
  WORKSPACE_LIST_OPEN_IN_APPS: 'tboat:workspace:list-open-in-apps',
  WORKSPACE_OPEN_IN_APP: 'tboat:workspace:open-in-app',

  TERMINAL_CREATE: 'tboat:terminal:create',
  TERMINAL_WRITE: 'tboat:terminal:write',
  TERMINAL_RESIZE: 'tboat:terminal:resize',
  TERMINAL_KILL: 'tboat:terminal:kill',
  TERMINAL_DATA: 'tboat:terminal:data',
  TERMINAL_EXIT: 'tboat:terminal:exit',

  BROWSER_GET_STATE: 'tboat:browser:get-state',
  BROWSER_SET_BOUNDS: 'tboat:browser:set-bounds',
  BROWSER_CREATE_TAB: 'tboat:browser:create-tab',
  BROWSER_CLOSE_TAB: 'tboat:browser:close-tab',
  BROWSER_ACTIVATE_TAB: 'tboat:browser:activate-tab',
  BROWSER_NAVIGATE: 'tboat:browser:navigate',
  BROWSER_GO_BACK: 'tboat:browser:go-back',
  BROWSER_GO_FORWARD: 'tboat:browser:go-forward',
  BROWSER_RELOAD: 'tboat:browser:reload',
  BROWSER_STOP: 'tboat:browser:stop',
  BROWSER_SET_ZOOM: 'tboat:browser:set-zoom',
  BROWSER_SET_VIEWPORT: 'tboat:browser:set-viewport',
  BROWSER_TOGGLE_DEVTOOLS: 'tboat:browser:toggle-devtools',
  BROWSER_OPEN_EXTERNAL: 'tboat:browser:open-external',
  BROWSER_FIND_IN_PAGE: 'tboat:browser:find-in-page',
  BROWSER_STOP_FIND_IN_PAGE: 'tboat:browser:stop-find-in-page',
  BROWSER_SET_GRAB_MODE: 'tboat:browser:set-grab-mode',
  BROWSER_GET_CONSOLE_LOGS: 'tboat:browser:get-console-logs',
  BROWSER_CLEAR_CONSOLE_LOGS: 'tboat:browser:clear-console-logs',
  BROWSER_GET_NETWORK_LOGS: 'tboat:browser:get-network-logs',
  BROWSER_CLEAR_NETWORK_LOGS: 'tboat:browser:clear-network-logs',
  BROWSER_GET_HISTORY_SUGGESTIONS: 'tboat:browser:get-history-suggestions',
  BROWSER_EVENT_STATE_CHANGED: 'tboat:browser:state-changed',
  BROWSER_EVENT_FIND_RESULT: 'tboat:browser:find-result',
  BROWSER_EVENT_ELEMENT_GRABBED: 'tboat:browser:element-grabbed',
  BROWSER_EVENT_SHORTCUT: 'tboat:browser:shortcut',

  COMPUTER_GET_STATUS: 'tboat:computer:get-status',
  COMPUTER_TEST_CONNECTION: 'tboat:computer:test-connection',
  COMPUTER_OPEN_PERMISSION_SETTINGS: 'tboat:computer:open-permission-settings',
  COMPUTER_EVENT_STATE_CHANGED: 'tboat:computer:state-changed',

  QUOTA_GET: 'tboat:quota:get',
  QUOTA_REFRESH: 'tboat:quota:refresh',
  QUOTA_EVENT_UPDATE: 'tboat:quota:update',

  ACCOUNTS_LIST: 'tboat:accounts:list',
  ACCOUNTS_SELECT: 'tboat:accounts:select',
  ACCOUNTS_ADD: 'tboat:accounts:add',
  ACCOUNTS_REAUTHENTICATE: 'tboat:accounts:reauthenticate',
  ACCOUNTS_FINISH_LOGIN: 'tboat:accounts:finish-login',
  ACCOUNTS_CANCEL_LOGIN: 'tboat:accounts:cancel-login',
  ACCOUNTS_RENAME: 'tboat:accounts:rename',
  ACCOUNTS_LOGOUT: 'tboat:accounts:logout',
  ACCOUNTS_REMOVE: 'tboat:accounts:remove',
  ACCOUNTS_REFRESH_QUOTAS: 'tboat:accounts:refresh-quotas',
  ACCOUNTS_EVENT_UPDATE: 'tboat:accounts:update',

  ENTERPRISE_GET_STATE: 'tboat:enterprise:get-state',
  ENTERPRISE_GET_CLOUD_CONFIG: 'tboat:enterprise:get-cloud-config',
  ENTERPRISE_CONSUME_PENDING_DEEP_LINK: 'tboat:enterprise:consume-pending-deep-link',
  ENTERPRISE_DEEP_LINK_CONNECT: 'tboat:enterprise:deep-link-connect',
  ENTERPRISE_SET_SERVER_URL: 'tboat:enterprise:set-server-url',
  ENTERPRISE_FETCH_SERVER_INFO: 'tboat:enterprise:fetch-server-info',
  ENTERPRISE_SETUP_FIRST_ADMIN: 'tboat:enterprise:setup-first-admin',
  ENTERPRISE_CLEAR_PENDING_MEMBERSHIP: 'tboat:enterprise:clear-pending-membership',
  ENTERPRISE_LOGIN: 'tboat:enterprise:login',
  ENTERPRISE_REGISTER: 'tboat:enterprise:register',
  ENTERPRISE_LOGOUT: 'tboat:enterprise:logout',
  ENTERPRISE_SWITCH_TEAM: 'tboat:enterprise:switch-team',
  ENTERPRISE_REQUEST: 'tboat:enterprise:request',
  ENTERPRISE_GET_CONNECTOR_STATUS: 'tboat:enterprise:get-connector-status',
  ENTERPRISE_RECONNECT_CONNECTOR: 'tboat:enterprise:reconnect-connector',
  ENTERPRISE_RETRY_CONNECTION: 'tboat:enterprise:retry-connection',
  ENTERPRISE_SYNC_SKILLS_NOW: 'tboat:enterprise:sync-skills-now',
  ENTERPRISE_GET_SYNCED_SKILLS_SUMMARY: 'tboat:enterprise:get-synced-skills-summary',
  ENTERPRISE_GET_SKILL_VERSION_FILES: 'tboat:enterprise:get-skill-version-files',
  ENTERPRISE_GET_SKILL_VERSION_FILE_CONTENT: 'tboat:enterprise:get-skill-version-file-content',
  ENTERPRISE_GET_SKILL_DIFF: 'tboat:enterprise:get-skill-diff',
  ENTERPRISE_UPDATE_WORKSPACES: 'tboat:enterprise:update-workspaces',
  ENTERPRISE_GET_MCP_ENV: 'tboat:enterprise:get-mcp-env',
  ENTERPRISE_SUBSCRIBE_SESSION: 'tboat:enterprise:subscribe-session',
  ENTERPRISE_UNSUBSCRIBE_SESSION: 'tboat:enterprise:unsubscribe-session',
  ENTERPRISE_EVENT_SESSION: 'tboat:enterprise:session-event',
  ENTERPRISE_EVENT_AUTH_STATE: 'tboat:enterprise:auth-state-changed',
  ENTERPRISE_EVENT_CONNECTOR_STATUS: 'tboat:enterprise:connector-status-changed',
  ENTERPRISE_EVENT_SKILL_DRAFT: 'tboat:enterprise:skill-draft-created',

  ENTERPRISE_GET_KNOWLEDGE_CATALOG: 'tboat:enterprise:get-knowledge-catalog',
  ENTERPRISE_LIST_DEPARTMENTS: 'tboat:enterprise:list-departments',
  ENTERPRISE_LIST_PROJECTS: 'tboat:enterprise:list-projects',
  ENTERPRISE_RESOLVE_WORKSPACE_PROJECT: 'tboat:enterprise:resolve-workspace-project',
  ENTERPRISE_LIST_MEMORIES: 'tboat:enterprise:list-memories',
  ENTERPRISE_GET_MEMORY: 'tboat:enterprise:get-memory',
  ENTERPRISE_SEARCH_MEMORIES: 'tboat:enterprise:search-memories',
  ENTERPRISE_UPSERT_MEMORY: 'tboat:enterprise:upsert-memory',
  ENTERPRISE_UPDATE_MEMORY: 'tboat:enterprise:update-memory',
  ENTERPRISE_VERIFY_MEMORY: 'tboat:enterprise:verify-memory',
  ENTERPRISE_DELETE_MEMORY: 'tboat:enterprise:delete-memory',
  ENTERPRISE_ROLLBACK_MEMORY: 'tboat:enterprise:rollback-memory',
  TEAM_SKILL_WITHDRAW_DRAFT: 'tboat:enterprise:withdraw-skill-draft',
  ENTERPRISE_GET_MEMORY_REVISIONS: 'tboat:enterprise:get-memory-revisions',
  ENTERPRISE_WITHDRAW_AUTO_MEMORY: 'tboat:enterprise:withdraw-auto-memory',
  ENTERPRISE_GET_RECENT_AUTO_MEMORIES: 'tboat:enterprise:get-recent-auto-memories',
  ENTERPRISE_SYNC_MEMORIES_NOW: 'tboat:enterprise:sync-memories-now',
  ENTERPRISE_SYNC_REQUIREMENTS: 'tboat:enterprise:sync-requirements',
  ENTERPRISE_GET_NOTIFICATIONS: 'tboat:enterprise:get-notifications',
  ENTERPRISE_MARK_NOTIFICATION_READ: 'tboat:enterprise:mark-notification-read',
  ENTERPRISE_MARK_ALL_NOTIFICATIONS_READ: 'tboat:enterprise:mark-all-notifications-read',
  ENTERPRISE_GET_NOTIFICATION_STATUS: 'tboat:enterprise:get-notification-status',
  ENTERPRISE_RECONNECT_NOTIFICATIONS: 'tboat:enterprise:reconnect-notifications',
  ENTERPRISE_EVENT_NOTIFICATION: 'tboat:enterprise:notification-event',
  ENTERPRISE_NOTIFICATION_CLICKED: 'tboat:enterprise:notification-clicked',
  ENTERPRISE_ADD_SESSION_MEMBERS: 'tboat:enterprise:add-session-members',
  ENTERPRISE_REMOVE_SESSION_MEMBER: 'tboat:enterprise:remove-session-member',
  ENTERPRISE_TRANSITION_REQUIREMENT_STAGE: 'tboat:enterprise:transition-requirement-stage',
  ENTERPRISE_BLOCK_REQUIREMENT_STAGE: 'tboat:enterprise:block-requirement-stage',
  ENTERPRISE_UNBLOCK_REQUIREMENT_STAGE: 'tboat:enterprise:unblock-requirement-stage',
  ENTERPRISE_CANCEL_REQUIREMENT: 'tboat:enterprise:cancel-requirement',
  ENTERPRISE_REOPEN_REQUIREMENT: 'tboat:enterprise:reopen-requirement',
  ENTERPRISE_LIST_REQUIREMENTS: 'tboat:enterprise:list-requirements',
  ENTERPRISE_UPDATE_REQUIREMENT: 'tboat:enterprise:update-requirement',
  ENTERPRISE_SET_REQUIREMENT_STAGE_STATUS: 'tboat:enterprise:set-requirement-stage-status',
  ENTERPRISE_DISPATCH_STAGE_TASKS: 'tboat:enterprise:dispatch-stage-tasks',
  ENTERPRISE_PROMOTE_SESSION_TO_REQUIREMENT: 'tboat:enterprise:promote-session-to-requirement',
  ENTERPRISE_GET_REQUIREMENT_GROUP_CONTEXT: 'tboat:enterprise:get-requirement-group-context',
  ENTERPRISE_RESOLVE_GROUP_CARD_ACTION: 'tboat:enterprise:resolve-group-card-action',
  ENTERPRISE_POST_SESSION_MESSAGE: 'tboat:enterprise:post-session-message',
  ENTERPRISE_POST_AGENT_REPLY: 'tboat:enterprise:post-agent-reply',

  REQUIREMENT_RECOMMEND_PROJECT: 'tboat:requirements:recommend-project',
  REQUIREMENT_CREATE_SESSION: 'tboat:requirements:create-session',
  REQUIREMENT_MIGRATE_SESSION: 'tboat:requirements:migrate-session',
  REQUIREMENT_RUN_BOT_TURN: 'tboat:requirements:run-bot-turn',
  REQUIREMENT_EXECUTE_BOT_ACTION: 'tboat:requirements:execute-bot-action',
  REQUIREMENT_GET_BOT_SESSION: 'tboat:requirements:get-bot-session',
  REQUIREMENT_UPDATE_BOT_CONFIG: 'tboat:requirements:update-bot-config',
  REQUIREMENT_ABORT_BOT_TURN: 'tboat:requirements:abort-bot-turn',
  REQUIREMENT_RESPOND_BOT_APPROVAL: 'tboat:requirements:respond-bot-approval',
  REQUIREMENT_RESPOND_BOT_QUESTION: 'tboat:requirements:respond-bot-question',
  REQUIREMENT_COMPACT_BOT_SESSION: 'tboat:requirements:compact-bot-session',
  REQUIREMENT_LIST_MENTION_TRIAGE: 'tboat:requirements:list-mention-triage',
  REQUIREMENT_TRIGGER_MENTION_TRIAGE: 'tboat:requirements:trigger-mention-triage',
  REQUIREMENT_EXECUTE_TRIAGE_ACTION: 'tboat:requirements:execute-triage-action',
  REQUIREMENT_DISMISS_MENTION_TRIAGE: 'tboat:requirements:dismiss-mention-triage',
  REQUIREMENT_GET_SESSION_GROUP_CONTEXT: 'tboat:requirements:get-session-group-context',
  REQUIREMENT_SET_SESSION_GROUP_CONTEXT_ENABLED: 'tboat:requirements:set-session-group-context-enabled',
  REQUIREMENT_REFRESH_SESSION_CONTEXT: 'tboat:requirements:refresh-session-context',
  REQUIREMENT_COLLECT_GIT_REFS: 'tboat:requirements:collect-git-refs',
  REQUIREMENT_RESPOND_WORKFLOW_CONFIRM: 'tboat:requirements:respond-workflow-confirm',
  REQUIREMENT_LIST_SUGGESTIONS: 'tboat:requirements:list-suggestions',
  REQUIREMENT_DECIDE_SUGGESTION: 'tboat:requirements:decide-suggestion',
  REQUIREMENT_SUGGESTIONS_UPDATED: 'tboat:requirements:suggestions-updated',
  REQUIREMENT_GET_STAGE_NOTE: 'tboat:requirements:get-stage-note',
  REQUIREMENT_SAVE_STAGE_NOTE: 'tboat:requirements:save-stage-note',
  REQUIREMENT_CLEAR_STAGE_NOTE: 'tboat:requirements:clear-stage-note',
  STAGE_NOTES_COMPACT: 'tboat:requirements:compact-stage-note',
  STAGE_NOTES_SET_LOCKED: 'tboat:requirements:set-stage-note-locked',
  STAGE_NOTES_REVERT: 'tboat:requirements:revert-stage-note',
  REQUIREMENT_EVENT_STAGE_NOTE_UPDATED: 'tboat:requirements:stage-note-updated',
  REQUIREMENT_EVENT_MENTION_TRIAGE: 'tboat:requirements:mention-triage-event',
  REQUIREMENT_EVENT_BOT_EFFECT: 'tboat:requirements:bot-effect',
  REQUIREMENT_EVENT_WORKFLOW_CONFIRM: 'tboat:requirements:workflow-confirm-request',

  PERSONAL_LIST_MEMORIES: 'tboat:personal:list-memories',
  PERSONAL_ADD_MEMORY: 'tboat:personal:add-memory',
  PERSONAL_UPDATE_MEMORY: 'tboat:personal:update-memory',
  PERSONAL_DELETE_MEMORY: 'tboat:personal:delete-memory',
  PERSONAL_ROLLBACK_MEMORY: 'tboat:personal:rollback-memory',
  PERSONAL_LIST_SKILLS: 'tboat:personal:list-skills',
  PERSONAL_UPSERT_SKILL: 'tboat:personal:upsert-skill',
  PERSONAL_DELETE_SKILL: 'tboat:personal:delete-skill',
  PERSONAL_ROLLBACK_SKILL: 'tboat:personal:rollback-skill',
  PERSONAL_SYNC_SKILL_MIRRORS: 'tboat:personal:sync-skill-mirrors',

  SPACE_GET_STATE: 'tboat:space:get-state',
  SPACE_SWITCH: 'tboat:space:switch',
  SPACE_GET_MIGRATION_INVENTORY: 'tboat:space:get-migration-inventory',
  SPACE_MIGRATE_PERSONAL: 'tboat:space:migrate-personal',
  SPACE_DISMISS_MIGRATION_PROMPT: 'tboat:space:dismiss-migration-prompt',
  SPACE_TRANSFER_ITEM: 'tboat:space:transfer-item',
  SPACE_EVENT_CHANGED: 'tboat:space:changed',

  APP_GET_INFO: 'tboat:app:get-info',
  APP_NOTIFY: 'tboat:app:notify',
  APP_OPEN_EXTERNAL: 'tboat:app:open-external',
  APP_SET_BADGE_COUNT: 'tboat:app:set-badge-count',
  APP_GET_STORAGE_STATS: 'tboat:app:get-storage-stats',
  APP_CLEAR_ATTACHMENT_CACHE: 'tboat:app:clear-attachment-cache',

  UPDATES_CHECK: 'tboat:updates:check',
  UPDATES_GET_STATUS: 'tboat:updates:get-status',
  UPDATES_GET_SETTINGS: 'tboat:updates:get-settings',
  UPDATES_SET_SETTINGS: 'tboat:updates:set-settings',
  UPDATES_EVENT_STATUS: 'tboat:updates:status-changed'
} as const

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, payload: T) => {
    cb(payload)
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const api: TboatDesktopApi = {
  agent: {
    schedules: input => ipcRenderer.invoke(CH.AGENT_SCHEDULES, input),
    onSchedulesChanged: cb => subscribe(CH.AGENT_SCHEDULES_CHANGED, cb),
    searchHistory: (query: string, sessionId?: string) => ipcRenderer.invoke(CH.AGENT_SEARCH_HISTORY, query, sessionId),
    editQueue: (id: string, itemId: string, change: string | number) => ipcRenderer.invoke(CH.AGENT_EDIT_QUEUE, id, itemId, change),
    listSessions: () => ipcRenderer.invoke(CH.AGENT_LIST_SESSIONS) as Promise<LocalSessionSummary[]>,
    listSubagentSessions: (parentSessionId: string) =>
      ipcRenderer.invoke(CH.AGENT_LIST_SUBAGENT_SESSIONS, parentSessionId) as Promise<LocalSession[]>,
    cancelSubagent: (parentSessionId: string, subagentId: string) =>
      ipcRenderer.invoke(CH.AGENT_CANCEL_SUBAGENT, parentSessionId, subagentId) as Promise<{ ok: boolean }>,
    promoteSubagent: (childSessionId: string) =>
      ipcRenderer.invoke(CH.AGENT_PROMOTE_SUBAGENT, childSessionId) as Promise<LocalSession | null>,
    readSubagentTrace: (parentSessionId: string, subagentId: string) =>
      ipcRenderer.invoke(
        CH.AGENT_READ_SUBAGENT_TRACE,
        parentSessionId,
        subagentId
      ) as Promise<LocalMessageBlock[] | null>,
    replySubagentQuestion: (parentSessionId: string, questionId: string, answer: string) =>
      ipcRenderer.invoke(
        CH.AGENT_REPLY_SUBAGENT_QUESTION,
        parentSessionId,
        questionId,
        answer
      ) as Promise<{ ok: boolean; error?: string }>,
    getSession: (id: string) =>
      ipcRenderer.invoke(CH.AGENT_GET_SESSION, id) as Promise<LocalSession | null>,
    createSession: (input: CreateLocalSessionInput) =>
      ipcRenderer.invoke(CH.AGENT_CREATE_SESSION, input) as Promise<LocalSession>,
    deleteSession: (id: string) =>
      ipcRenderer.invoke(CH.AGENT_DELETE_SESSION, id) as Promise<{ ok: boolean }>,
    updateSession: (id: string, patch: UpdateLocalSessionPatch) =>
      ipcRenderer.invoke(CH.AGENT_UPDATE_SESSION, id, patch) as Promise<LocalSession | null>,
    sendMessage: (sessionId: string, input: SendMessageInput) =>
      ipcRenderer.invoke(CH.AGENT_SEND_MESSAGE, sessionId, input) as Promise<SendMessageResult>,
    abortTurn: (sessionId: string) =>
      ipcRenderer.invoke(CH.AGENT_ABORT_TURN, sessionId) as Promise<{ ok: boolean }>,
    respondApproval: (sessionId: string, approvalId: string, decision: ApprovalDecision) =>
      ipcRenderer.invoke(CH.AGENT_RESPOND_APPROVAL, sessionId, approvalId, decision) as Promise<{
        ok: boolean
        error?: string
      }>,
    respondAskQuestion: (
      sessionId: string,
      questionId: string,
      input: RespondAskQuestionInput
    ) =>
      ipcRenderer.invoke(
        CH.AGENT_RESPOND_ASK_QUESTION,
        sessionId,
        questionId,
        input
      ) as Promise<{ ok: boolean; error?: string }>,
    getModelCatalog: (options?: GetModelCatalogOptions) =>
      ipcRenderer.invoke(CH.AGENT_GET_MODEL_CATALOG, options) as Promise<
        Record<AgentKind, AgentModelCatalog>
      >,
    extensions: input => ipcRenderer.invoke(CH.AGENT_EXTENSIONS, input),
    getCapabilities: (options?: GetCapabilitiesOptions) =>
      ipcRenderer.invoke(CH.AGENT_GET_CAPABILITIES, options) as Promise<
        Record<AgentKind, AgentCapabilitiesSnapshot>
      >,
    searchFiles: (agentType: AgentKind, cwd: string, query: string, limit?: number) =>
      ipcRenderer.invoke(
        CH.AGENT_SEARCH_FILES,
        agentType,
        cwd,
        query,
        limit
      ) as Promise<WorkspaceFileEntry[]>,
    listAvailableSkills: (workspacePath?: string | null) =>
      ipcRenderer.invoke(CH.AGENT_LIST_SKILLS, workspacePath) as Promise<AvailableSkillItem[]>,
    switchConfig: (sessionId: string, patch: SwitchSessionConfigPatch) =>
      ipcRenderer.invoke(CH.AGENT_SWITCH_CONFIG, sessionId, patch) as Promise<LocalSession | null>,
    forkSession: (sessionId: string, upToMessageId?: string, isolate?: PersonalWorktreeOptions) =>
      ipcRenderer.invoke(CH.AGENT_FORK_SESSION, sessionId, upToMessageId, isolate) as Promise<LocalSession | null>,
    startPeerTask: (sessionId: string, input: PeerTaskInput) =>
      ipcRenderer.invoke(CH.AGENT_START_PEER_TASK, sessionId, input) as Promise<string>,
    previewRewind: (sessionId: string, messageId: string) =>
      ipcRenderer.invoke(CH.AGENT_PREVIEW_REWIND, sessionId, messageId) as Promise<RewindPreview>,
    rewindSession: (sessionId: string, messageId: string, options?: RewindOptions) =>
      ipcRenderer.invoke(CH.AGENT_REWIND_SESSION, sessionId, messageId, options) as Promise<RewindSessionResult>,
    compactSession: (sessionId: string) =>
      ipcRenderer.invoke(CH.AGENT_COMPACT_SESSION, sessionId) as Promise<CompactSessionResult>,
    skipAutoCompact: (sessionId: string) =>
      ipcRenderer.invoke(CH.AGENT_SKIP_AUTO_COMPACT, sessionId) as Promise<{ ok: boolean }>,
    exportMarkdown: (sessionId: string) =>
      ipcRenderer.invoke(CH.AGENT_EXPORT_MARKDOWN, sessionId) as Promise<ExportMarkdownResult>,
    saveClipboardImage: (input: SaveClipboardImageInput) =>
      ipcRenderer.invoke(CH.AGENT_SAVE_CLIPBOARD_IMAGE, input) as Promise<LocalAttachment>,
    previewGeneratedImage: (sessionId: string, filePath: string) =>
      ipcRenderer.invoke(CH.AGENT_PREVIEW_GENERATED_IMAGE, sessionId, filePath) as Promise<LocalAttachment>,
    previewVisualization: (sessionId, filePath) =>
      ipcRenderer.invoke(CH.AGENT_PREVIEW_VISUALIZATION, sessionId, filePath),
    saveGeneratedImage: (sessionId: string, filePath: string) =>
      ipcRenderer.invoke(CH.AGENT_SAVE_GENERATED_IMAGE, sessionId, filePath) as Promise<void>,
    enqueueMessage: (sessionId: string, input: SendMessageInput) =>
      ipcRenderer.invoke(CH.AGENT_ENQUEUE_MESSAGE, sessionId, input) as Promise<{
        ok: boolean
        queuedMessages: QueuedMessage[]
        error?: string
      }>,
    removeQueuedMessage: (sessionId: string, queueId: string) =>
      ipcRenderer.invoke(CH.AGENT_REMOVE_QUEUED_MESSAGE, sessionId, queueId) as Promise<{
        ok: boolean
        queuedMessages: QueuedMessage[]
      }>,
    setSessionContext: (sessionId: string, contextMarkdown: string) =>
      ipcRenderer.invoke(CH.AGENT_SET_SESSION_CONTEXT, sessionId, contextMarkdown) as Promise<{
        ok: boolean
      }>,
    generateHandoffSummary: async (input, onProgress) => {
      const unsubscribe = input.requestId && onProgress
        ? subscribe<{ requestId: string; progress: HandoffSummaryProgress }>(CH.AGENT_HANDOFF_PROGRESS, event => {
            if (event.requestId === input.requestId) onProgress(event.progress)
          })
        : undefined
      try {
        const result: GenerateHandoffSummaryResult | null = await ipcRenderer.invoke(CH.AGENT_GENERATE_HANDOFF_SUMMARY, input)
        if (result === null) throw new DOMException('Handoff cancelled', 'AbortError')
        return result
      } finally {
        unsubscribe?.()
      }
    },
    stopHandoffSummary: requestId => ipcRenderer.send(CH.AGENT_STOP_HANDOFF_SUMMARY, requestId),
    onEvent: (cb: (event: AgentStreamEvent) => void) => subscribe<AgentStreamEvent>(CH.AGENT_EVENT, cb)
  },
  projects: {
    list: (spaceKey?: string) => ipcRenderer.invoke(CH.PROJECTS_LIST, spaceKey) as Promise<Project[]>,
    create: (input: CreateProjectInput) =>
      ipcRenderer.invoke(CH.PROJECTS_CREATE, input) as Promise<Project>,
    update: (id: string, patch: UpdateProjectPatch) =>
      ipcRenderer.invoke(CH.PROJECTS_UPDATE, id, patch) as Promise<Project | null>,
    delete: (id: string) => ipcRenderer.invoke(CH.PROJECTS_DELETE, id) as Promise<{ ok: boolean }>,
    getGitInfo: (folderPath: string | null) =>
      ipcRenderer.invoke(CH.PROJECTS_GET_GIT_INFO, folderPath) as Promise<ProjectGitInfo>,
    generateCommitMessage: (input: GitCommitMessageInput) =>
      ipcRenderer.invoke(CH.PROJECTS_GENERATE_COMMIT_MESSAGE, input) as Promise<string>,
    gitCommit: (input: GitCommitInput) =>
      ipcRenderer.invoke(CH.PROJECTS_GIT_COMMIT, input) as Promise<GitCommitResult>
  },
  worktrees: {
    branches: (cwd: string) =>
      ipcRenderer.invoke(CH.WORKTREES_BRANCHES, cwd) as Promise<string[]>,
    compare: (sessionId: string, peerId?: string) =>
      ipcRenderer.invoke(CH.WORKTREES_COMPARE, sessionId, peerId) as Promise<PersonalWorktreePreview>,
    finish: (sessionId: string, action: 'apply' | 'remove', revision: string) =>
      ipcRenderer.invoke(CH.WORKTREES_FINISH, sessionId, action, revision) as Promise<void>,
    ensure: (input: WorktreeEnsureInput) =>
      ipcRenderer.invoke(CH.WORKTREES_ENSURE, input) as Promise<WorktreeInfo>,
    getDiff: (worktreePath: string, baseBranch?: string | null, options?: WorktreeDiffOptions) =>
      ipcRenderer.invoke(
        CH.WORKTREES_GET_DIFF,
        worktreePath,
        baseBranch,
        options
      ) as Promise<WorktreeDiffResult>,
    getStatus: (worktreePath: string) =>
      ipcRenderer.invoke(CH.WORKTREES_GET_STATUS, worktreePath) as Promise<WorktreeStatusInfo>,
    cleanup: (worktreePath: string, options?: { force?: boolean }) =>
      ipcRenderer.invoke(CH.WORKTREES_CLEANUP, worktreePath, options) as Promise<WorktreeCleanupResult>,
    list: () => ipcRenderer.invoke(CH.WORKTREES_LIST) as Promise<WorktreeInfo[]>,
    getStageBindings: () =>
      ipcRenderer.invoke(CH.WORKTREES_GET_STAGE_BINDINGS) as Promise<
        Record<string, StageProjectBinding>
      >,
    listStageSuggestions: () =>
      ipcRenderer.invoke(CH.WORKTREES_LIST_STAGE_SUGGESTIONS) as Promise<
        Record<string, StageProjectSuggestion>
      >,
    setRequirementProjects: (input) => ipcRenderer.invoke(CH.WORKTREES_SET_REQUIREMENT_PROJECTS, input),
    setStageBinding: (
      requirementStageId: string,
      requirementId: string,
      localProjectId: string | null
    ) =>
      ipcRenderer.invoke(
        CH.WORKTREES_SET_STAGE_BINDING,
        requirementStageId,
        requirementId,
        localProjectId
      ) as Promise<Record<string, StageProjectBinding>>,
    autoMatchAndEnsure: (input: AutoMatchAndEnsureInput) =>
      ipcRenderer.invoke(
        CH.WORKTREES_AUTO_MATCH_AND_ENSURE,
        input
      ) as Promise<AutoMatchAndEnsureResult>
  },
  settings: {
    get: () => ipcRenderer.invoke(CH.SETTINGS_GET) as Promise<AppSettings>,
    update: (patch: UpdateAppSettingsPatch) =>
      ipcRenderer.invoke(CH.SETTINGS_UPDATE, patch) as Promise<AppSettings>,
    reset: () => ipcRenderer.invoke(CH.SETTINGS_RESET) as Promise<AppSettings>
  },
  providers: {
    getCodexUpdate: () => ipcRenderer.invoke(CH.CODEX_UPDATE_GET) as Promise<CodexUpdateState>,
    checkCodexUpdate: () => ipcRenderer.invoke(CH.CODEX_UPDATE_CHECK) as Promise<CodexUpdateState>,
    updateCodex: (expectedVersion: string) =>
      ipcRenderer.invoke(CH.CODEX_UPDATE_INSTALL, expectedVersion) as Promise<CodexUpdateState>,
    onCodexUpdate: (cb: (state: CodexUpdateState) => void) =>
      subscribe<CodexUpdateState>(CH.CODEX_UPDATE_EVENT, cb),
    list: (options?: ListProvidersOptions) =>
      ipcRenderer.invoke(CH.PROVIDERS_LIST, options) as Promise<AiProviderStatus[]>,
    refresh: (options?: ListProvidersOptions) =>
      ipcRenderer.invoke(CH.PROVIDERS_REFRESH, options) as Promise<AiProviderStatus[]>,
    setEnabled: (agentType: AgentKind, enabled: boolean) =>
      ipcRenderer.invoke(CH.PROVIDERS_SET_ENABLED, agentType, enabled) as Promise<SetProviderEnabledResult>,
    runAction: (input: ProviderRunActionInput) =>
      ipcRenderer.invoke(CH.PROVIDERS_RUN_ACTION, input) as Promise<ProviderRunActionResult>
  },
  workspace: {
    getPathForFile: (file) => webUtils.getPathForFile(file),
    pickFolder: () => ipcRenderer.invoke(CH.WORKSPACE_PICK_FOLDER) as Promise<PickFolderResult>,
    pickFiles: () => ipcRenderer.invoke(CH.WORKSPACE_PICK_FILES) as Promise<PickFilesResult>,
    listFiles: (rootPath: string, relDir?: string) =>
      ipcRenderer.invoke(CH.WORKSPACE_LIST_FILES, rootPath, relDir) as Promise<WorkspaceFileEntry[]>,
    searchFiles: (rootPath: string, query: string, limit?: number) =>
      ipcRenderer.invoke(
        CH.WORKSPACE_SEARCH_FILES,
        rootPath,
        query,
        limit
      ) as Promise<WorkspaceFileEntry[]>,
    readFilePreview: (rootPath: string, relPath: string) =>
      ipcRenderer.invoke(
        CH.WORKSPACE_READ_FILE_PREVIEW,
        rootPath,
        relPath
      ) as Promise<FilePreviewResult>,
    fileLinkAction: (rootPath, filePath, action) =>
      ipcRenderer.invoke(CH.WORKSPACE_FILE_LINK_ACTION, rootPath, filePath, action),
    getWorkspaceChanges: (sessionId, base, projectId) =>
      ipcRenderer.invoke(CH.WORKSPACE_GET_CHANGES, sessionId, base, projectId) as Promise<WorkspaceChangesResult>,
    getReviewDiff: (sessionId, input) =>
      ipcRenderer.invoke(CH.WORKSPACE_REVIEW_DIFF, sessionId, input),
    applyReviewAction: (sessionId, input) =>
      ipcRenderer.invoke(CH.WORKSPACE_REVIEW_ACTION, sessionId, input),
    gitRemote: (sessionId, input) =>
      ipcRenderer.invoke(CH.WORKSPACE_GIT_REMOTE, sessionId, input),
    openInFinder: (targetPath: string) =>
      ipcRenderer.invoke(CH.WORKSPACE_OPEN_IN_FINDER, targetPath) as Promise<{ ok: boolean }>,
    listOpenInApps: () => ipcRenderer.invoke(CH.WORKSPACE_LIST_OPEN_IN_APPS) as Promise<OpenInAppInfo[]>,
    openInApp: (targetPath: string, appId: string) =>
      ipcRenderer.invoke(CH.WORKSPACE_OPEN_IN_APP, targetPath, appId) as Promise<{
        ok: boolean
        error?: string
      }>
  },
  terminal: {
    create: (input: TerminalCreateInput) =>
      ipcRenderer.invoke(CH.TERMINAL_CREATE, input) as Promise<TerminalCreateResult>,
    write: (ptyId: string, data: string) =>
      ipcRenderer.invoke(CH.TERMINAL_WRITE, ptyId, data) as Promise<{ ok: boolean }>,
    resize: (ptyId: string, cols: number, rows: number) =>
      ipcRenderer.invoke(CH.TERMINAL_RESIZE, ptyId, cols, rows) as Promise<{ ok: boolean }>,
    kill: (ptyId: string) => ipcRenderer.invoke(CH.TERMINAL_KILL, ptyId) as Promise<{ ok: boolean }>,
    onData: (cb: (event: TerminalDataEvent) => void) =>
      subscribe<TerminalDataEvent>(CH.TERMINAL_DATA, cb),
    onExit: (cb: (event: TerminalExitEvent) => void) =>
      subscribe<TerminalExitEvent>(CH.TERMINAL_EXIT, cb)
  },
  browser: {
    getState: () => ipcRenderer.invoke(CH.BROWSER_GET_STATE) as Promise<BrowserStateSnapshot>,
    setBounds: (bounds: BrowserBounds) =>
      ipcRenderer.invoke(CH.BROWSER_SET_BOUNDS, bounds) as Promise<{ ok: boolean }>,
    createTab: (input?: BrowserCreateTabInput) =>
      ipcRenderer.invoke(CH.BROWSER_CREATE_TAB, input) as Promise<BrowserStateSnapshot>,
    closeTab: (tabId: string) =>
      ipcRenderer.invoke(CH.BROWSER_CLOSE_TAB, tabId) as Promise<BrowserStateSnapshot>,
    activateTab: (tabId: string) =>
      ipcRenderer.invoke(CH.BROWSER_ACTIVATE_TAB, tabId) as Promise<BrowserStateSnapshot>,
    navigate: (url: string, tabId?: string) =>
      ipcRenderer.invoke(CH.BROWSER_NAVIGATE, url, tabId) as Promise<BrowserStateSnapshot>,
    goBack: (tabId?: string) =>
      ipcRenderer.invoke(CH.BROWSER_GO_BACK, tabId) as Promise<BrowserStateSnapshot>,
    goForward: (tabId?: string) =>
      ipcRenderer.invoke(CH.BROWSER_GO_FORWARD, tabId) as Promise<BrowserStateSnapshot>,
    reload: (options?: BrowserReloadOptions) =>
      ipcRenderer.invoke(CH.BROWSER_RELOAD, options) as Promise<BrowserStateSnapshot>,
    stop: (tabId?: string) =>
      ipcRenderer.invoke(CH.BROWSER_STOP, tabId) as Promise<BrowserStateSnapshot>,
    setZoom: (zoomFactor: number, tabId?: string) =>
      ipcRenderer.invoke(CH.BROWSER_SET_ZOOM, zoomFactor, tabId) as Promise<BrowserStateSnapshot>,
    setViewport: (preset: BrowserViewportPreset, tabId?: string) =>
      ipcRenderer.invoke(CH.BROWSER_SET_VIEWPORT, preset, tabId) as Promise<BrowserStateSnapshot>,
    toggleDevTools: (tabId?: string) =>
      ipcRenderer.invoke(CH.BROWSER_TOGGLE_DEVTOOLS, tabId) as Promise<BrowserStateSnapshot>,
    openExternal: (tabId?: string) =>
      ipcRenderer.invoke(CH.BROWSER_OPEN_EXTERNAL, tabId) as Promise<{
        ok: boolean
        error?: string
      }>,
    findInPage: (query: string, options?: BrowserFindInPageOptions) =>
      ipcRenderer.invoke(CH.BROWSER_FIND_IN_PAGE, query, options) as Promise<{
        ok: boolean
        requestId?: number
      }>,
    stopFindInPage: (options?: BrowserStopFindInPageOptions) =>
      ipcRenderer.invoke(CH.BROWSER_STOP_FIND_IN_PAGE, options) as Promise<{ ok: boolean }>,
    setGrabMode: (enabled: boolean, tabId?: string) =>
      ipcRenderer.invoke(CH.BROWSER_SET_GRAB_MODE, enabled, tabId) as Promise<BrowserStateSnapshot>,
    getConsoleLogs: (options?: BrowserConsoleLogsOptions) =>
      ipcRenderer.invoke(CH.BROWSER_GET_CONSOLE_LOGS, options) as Promise<BrowserConsoleEntry[]>,
    clearConsoleLogs: (tabId?: string) =>
      ipcRenderer.invoke(CH.BROWSER_CLEAR_CONSOLE_LOGS, tabId) as Promise<{ ok: boolean }>,
    getNetworkLogs: (options?: BrowserNetworkLogsOptions) =>
      ipcRenderer.invoke(CH.BROWSER_GET_NETWORK_LOGS, options) as Promise<BrowserNetworkEntry[]>,
    clearNetworkLogs: (tabId?: string) =>
      ipcRenderer.invoke(CH.BROWSER_CLEAR_NETWORK_LOGS, tabId) as Promise<{ ok: boolean }>,
    getHistorySuggestions: (query?: string, limit?: number) =>
      ipcRenderer.invoke(
        CH.BROWSER_GET_HISTORY_SUGGESTIONS,
        query,
        limit
      ) as Promise<BrowserHistorySuggestion[]>,
    onStateChanged: (cb: (snapshot: BrowserStateSnapshot) => void) =>
      subscribe<BrowserStateSnapshot>(CH.BROWSER_EVENT_STATE_CHANGED, cb),
    onFindResult: (cb: (result: BrowserFindState) => void) =>
      subscribe<BrowserFindState>(CH.BROWSER_EVENT_FIND_RESULT, cb),
    onElementGrabbed: (cb: (element: BrowserGrabbedElement) => void) =>
      subscribe<BrowserGrabbedElement>(CH.BROWSER_EVENT_ELEMENT_GRABBED, cb),
    onShortcut: (cb: (action: BrowserShortcutAction) => void) =>
      subscribe<BrowserShortcutAction>(CH.BROWSER_EVENT_SHORTCUT, cb)
  },
  computer: {
    getStatus: (options?: ComputerGetStatusOptions) =>
      ipcRenderer.invoke(CH.COMPUTER_GET_STATUS, options) as Promise<ComputerStatusSnapshot>,
    testConnection: () =>
      ipcRenderer.invoke(CH.COMPUTER_TEST_CONNECTION) as Promise<ComputerTestConnectionResult>,
    openPermissionSettings: (pane: ComputerPermissionPane) =>
      ipcRenderer.invoke(CH.COMPUTER_OPEN_PERMISSION_SETTINGS, pane) as Promise<{
        ok: boolean
        error?: string
      }>,
    onStateChanged: (cb: (snapshot: ComputerStatusSnapshot) => void) =>
      subscribe<ComputerStatusSnapshot>(CH.COMPUTER_EVENT_STATE_CHANGED, cb)
  },
  quota: {
    get: () => ipcRenderer.invoke(CH.QUOTA_GET) as Promise<QuotaSummaryState>,
    refresh: (options?: RefreshQuotaOptions) =>
      ipcRenderer.invoke(CH.QUOTA_REFRESH, options) as Promise<QuotaSummaryState>,
    onUpdate: (cb: (state: QuotaSummaryState) => void) =>
      subscribe<QuotaSummaryState>(CH.QUOTA_EVENT_UPDATE, cb)
  },
  accounts: {
    list: (options?: ListAgentAccountsOptions) =>
      ipcRenderer.invoke(CH.ACCOUNTS_LIST, options) as Promise<AgentAccountsState>,
    select: (input: SelectAgentAccountInput) =>
      ipcRenderer.invoke(CH.ACCOUNTS_SELECT, input) as Promise<AgentAccountMutationResult>,
    add: (input: AddAgentAccountInput) =>
      ipcRenderer.invoke(CH.ACCOUNTS_ADD, input) as Promise<AgentAccountLoginStartResult>,
    reauthenticate: (input: ReauthenticateAgentAccountInput) =>
      ipcRenderer.invoke(CH.ACCOUNTS_REAUTHENTICATE, input) as Promise<AgentAccountLoginStartResult>,
    finishLogin: (input: FinishAgentAccountLoginInput) =>
      ipcRenderer.invoke(CH.ACCOUNTS_FINISH_LOGIN, input) as Promise<AgentAccountMutationResult>,
    cancelLogin: (input: CancelAgentAccountLoginInput) =>
      ipcRenderer.invoke(CH.ACCOUNTS_CANCEL_LOGIN, input) as Promise<AgentAccountMutationResult>,
    rename: (input: RenameAgentAccountInput) =>
      ipcRenderer.invoke(CH.ACCOUNTS_RENAME, input) as Promise<AgentAccountMutationResult>,
    logout: (input: LogoutAgentAccountInput) =>
      ipcRenderer.invoke(CH.ACCOUNTS_LOGOUT, input) as Promise<AgentAccountMutationResult>,
    remove: (input: RemoveAgentAccountInput) =>
      ipcRenderer.invoke(CH.ACCOUNTS_REMOVE, input) as Promise<AgentAccountMutationResult>,
    refreshQuotas: (input?: RefreshInactiveAccountQuotasInput) =>
      ipcRenderer.invoke(CH.ACCOUNTS_REFRESH_QUOTAS, input) as Promise<AgentAccountsState>,
    onUpdate: (cb: (state: AgentAccountsState) => void) =>
      subscribe<AgentAccountsState>(CH.ACCOUNTS_EVENT_UPDATE, cb)
  },
  enterprise: {
    getState: () => ipcRenderer.invoke(CH.ENTERPRISE_GET_STATE) as Promise<TboatAuthState>,
    getCloudConfig: () =>
      ipcRenderer.invoke(CH.ENTERPRISE_GET_CLOUD_CONFIG) as Promise<TboatCloudHostingConfig>,
    consumePendingDeepLink: () =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_CONSUME_PENDING_DEEP_LINK
      ) as Promise<TboatDeepLinkConnectPayload | null>,
    onDeepLinkConnect: (cb: (payload: TboatDeepLinkConnectPayload) => void) =>
      subscribe<TboatDeepLinkConnectPayload>(CH.ENTERPRISE_DEEP_LINK_CONNECT, cb),
    setServerUrl: (serverUrl: string) =>
      ipcRenderer.invoke(CH.ENTERPRISE_SET_SERVER_URL, serverUrl) as Promise<TboatAuthState>,
    fetchServerInfo: (serverUrl: string) =>
      ipcRenderer.invoke(CH.ENTERPRISE_FETCH_SERVER_INFO, serverUrl) as Promise<TboatServerInfoResult>,
    setupFirstAdmin: (input: TboatSetupFirstAdminInput) =>
      ipcRenderer.invoke(CH.ENTERPRISE_SETUP_FIRST_ADMIN, input) as Promise<TboatAuthActionResult>,
    clearPendingMembership: () =>
      ipcRenderer.invoke(CH.ENTERPRISE_CLEAR_PENDING_MEMBERSHIP) as Promise<TboatAuthState>,
    login: (input: TboatLoginInput) =>
      ipcRenderer.invoke(CH.ENTERPRISE_LOGIN, input) as Promise<TboatAuthActionResult>,
    register: (input: TboatRegisterInput) =>
      ipcRenderer.invoke(CH.ENTERPRISE_REGISTER, input) as Promise<TboatAuthActionResult>,
    logout: () => ipcRenderer.invoke(CH.ENTERPRISE_LOGOUT) as Promise<TboatAuthState>,
    switchTeam: (teamId: string) =>
      ipcRenderer.invoke(CH.ENTERPRISE_SWITCH_TEAM, teamId) as Promise<TboatAuthState>,
    request: <T = unknown>(input: TboatRequestInput) =>
      ipcRenderer.invoke(CH.ENTERPRISE_REQUEST, input) as Promise<TboatRequestResult<T>>,
    getConnectorStatus: () =>
      ipcRenderer.invoke(CH.ENTERPRISE_GET_CONNECTOR_STATUS) as Promise<TboatConnectorStatus>,
    reconnectConnector: () =>
      ipcRenderer.invoke(CH.ENTERPRISE_RECONNECT_CONNECTOR) as Promise<TboatConnectorStatus>,
    retryConnection: () =>
      ipcRenderer.invoke(CH.ENTERPRISE_RETRY_CONNECTION) as Promise<TboatAuthState>,
    syncSkillsNow: (options?: { forceFlushAgy?: boolean }) =>
      ipcRenderer.invoke(CH.ENTERPRISE_SYNC_SKILLS_NOW, options) as Promise<TboatSyncSkillsResult>,
    getSyncedSkillsSummary: () =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_GET_SYNCED_SKILLS_SUMMARY
      ) as Promise<TboatSyncedSkillsSummary>,
    getSkillVersionFiles: (
      skillId: string,
      version: number,
      options?: { teamId?: string; manage?: boolean }
    ) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_GET_SKILL_VERSION_FILES,
        skillId,
        version,
        options
      ) as Promise<TboatRequestResult<TboatSkillVersionFilesResponse>>,
    getSkillVersionFileContent: (
      skillId: string,
      version: number,
      filePath: string,
      options?: { teamId?: string; manage?: boolean }
    ) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_GET_SKILL_VERSION_FILE_CONTENT,
        skillId,
        version,
        filePath,
        options
      ) as Promise<TboatRequestResult<TboatSkillVersionFileContentResponse>>,
    getSkillDiff: (
      skillId: string,
      options?: { from?: number; to?: number; teamId?: string; manage?: boolean }
    ) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_GET_SKILL_DIFF,
        skillId,
        options
      ) as Promise<TboatRequestResult<TboatSkillBundleDiffResponse>>,
    updateConnectorWorkspaces: (workspaces: Array<string | TboatWorkspaceEntry>) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_UPDATE_WORKSPACES,
        workspaces
      ) as Promise<TboatConnectorStatus>,
    getMcpEnv: () => ipcRenderer.invoke(CH.ENTERPRISE_GET_MCP_ENV) as Promise<TboatMcpEnv | null>,
    subscribeSession: (sessionId: string) =>
      ipcRenderer.invoke(CH.ENTERPRISE_SUBSCRIBE_SESSION, sessionId) as Promise<{
        ok: boolean
        error?: string
      }>,
    unsubscribeSession: (sessionId: string) =>
      ipcRenderer.invoke(CH.ENTERPRISE_UNSUBSCRIBE_SESSION, sessionId) as Promise<{ ok: boolean }>,
    onSessionEvent: (cb: (payload: TboatSessionEventPayload) => void) =>
      subscribe<TboatSessionEventPayload>(CH.ENTERPRISE_EVENT_SESSION, cb),
    onAuthStateChange: (cb: (state: TboatAuthState) => void) =>
      subscribe<TboatAuthState>(CH.ENTERPRISE_EVENT_AUTH_STATE, cb),
    onConnectorStatusChange: (cb: (status: TboatConnectorStatus) => void) =>
      subscribe<TboatConnectorStatus>(CH.ENTERPRISE_EVENT_CONNECTOR_STATUS, cb),
    onSkillDraftCreated: (cb: (notice: TboatDraftNotice) => void) =>
      subscribe<TboatDraftNotice>(CH.ENTERPRISE_EVENT_SKILL_DRAFT, cb),

    getKnowledgeCatalog: () => ipcRenderer.invoke(CH.ENTERPRISE_GET_KNOWLEDGE_CATALOG) as Promise<KnowledgeCatalog>,
    listDepartments: () =>
      ipcRenderer.invoke(CH.ENTERPRISE_LIST_DEPARTMENTS) as Promise<{
        ok: boolean
        departments: TboatDepartment[]
        error?: string
      }>,
    listProjects: () =>
      ipcRenderer.invoke(CH.ENTERPRISE_LIST_PROJECTS) as Promise<{
        ok: boolean
        projects: TboatEnterpriseProject[]
        error?: string
      }>,
    resolveWorkspaceProject: (
      workspacePath: string,
      options?: { forceRefresh?: boolean }
    ) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_RESOLVE_WORKSPACE_PROJECT,
        workspacePath,
        options
      ) as Promise<TboatResolveProjectResult>,

    listMemories: (filter?: TboatMemoryListFilter) =>
      ipcRenderer.invoke(CH.ENTERPRISE_LIST_MEMORIES, filter) as Promise<{
        ok: boolean
        memories: TboatMemoryItem[]
        error?: string
      }>,
    getMemory: (id: string) => ipcRenderer.invoke(CH.ENTERPRISE_GET_MEMORY, id),
    searchMemories: (input: TboatMemorySearchInput) =>
      ipcRenderer.invoke(CH.ENTERPRISE_SEARCH_MEMORIES, input) as Promise<{
        ok: boolean
        result?: TboatMemorySearchResult
        error?: string
      }>,
    upsertMemory: (input: TboatUpsertMemoryInput) =>
      ipcRenderer.invoke(CH.ENTERPRISE_UPSERT_MEMORY, input) as Promise<TboatUpsertMemoryResult>,
    updateMemory: (id, patch) =>
      ipcRenderer.invoke(CH.ENTERPRISE_UPDATE_MEMORY, id, patch) as Promise<{
        ok: boolean
        memory?: TboatMemoryItem
        error?: string
      }>,
    verifyMemory: (
      id: string,
      input?: { status?: 'active' | 'stale' | 'archived'; confidenceDelta?: number; reason?: string }
    ) =>
      ipcRenderer.invoke(CH.ENTERPRISE_VERIFY_MEMORY, id, input) as Promise<{
        ok: boolean
        memory?: TboatMemoryItem
        error?: string
      }>,
    rollbackMemory: (
      id: string,
      input?: { targetVersion?: number; reason?: string }
    ) =>
      ipcRenderer.invoke(CH.ENTERPRISE_ROLLBACK_MEMORY, id, input) as Promise<{
        ok: boolean
        memory?: TboatMemoryItem
        error?: string
      }>,
    withdrawTeamSkillDraft: (skillId: string, version: number) =>
      ipcRenderer.invoke(CH.TEAM_SKILL_WITHDRAW_DRAFT, skillId, version) as Promise<{
        ok: boolean
        withdrawn?: boolean
        error?: string
      }>,
    deleteMemory: (id: string) =>
      ipcRenderer.invoke(CH.ENTERPRISE_DELETE_MEMORY, id) as Promise<{
        ok: boolean
        error?: string
      }>,
    getMemoryRevisions: (id: string) =>
      ipcRenderer.invoke(CH.ENTERPRISE_GET_MEMORY_REVISIONS, id) as Promise<{
        ok: boolean
        revisions: TboatMemoryRevision[]
        error?: string
      }>,
    withdrawAutoMemory: (auditId: string, action: 'delete' | 'make_private') =>
      ipcRenderer.invoke(CH.ENTERPRISE_WITHDRAW_AUTO_MEMORY, auditId, action) as Promise<{
        ok: boolean
        error?: string
      }>,
    getRecentAutoMemories: () =>
      ipcRenderer.invoke(CH.ENTERPRISE_GET_RECENT_AUTO_MEMORIES) as Promise<
        TboatAutoMemoryAuditEntry[]
      >,
    syncMemoriesNow: (projectId?: string | null) =>
      ipcRenderer.invoke(CH.ENTERPRISE_SYNC_MEMORIES_NOW, projectId) as Promise<{
        ok: boolean
        count: number
        lastSyncAt: string | null
        error?: string
      }>,

    syncRequirements: (options?: {
      sprintId?: string
      since?: string
      includeArchived?: boolean
      reason?: 'startup' | 'login' | 'switch_team' | 'ws_reconnect' | 'window_focus' | 'manual'
    }) =>
      ipcRenderer.invoke(CH.ENTERPRISE_SYNC_REQUIREMENTS, options) as Promise<{
        ok: boolean
        data?: RequirementSyncResponse
        error?: string
      }>,
    listRequirements: (options?: {
      teamId?: string
      sprintId?: string
      boardStatus?: string
      assigneeUserId?: string
      mine?: boolean
      search?: string
      includeArchived?: boolean
    }) =>
      ipcRenderer.invoke(CH.ENTERPRISE_LIST_REQUIREMENTS, options) as Promise<{
        ok: boolean
        status?: number
        data?: { requirements: Requirement[] }
        error?: string
      }>,
    updateRequirement: (
      requirementId: string,
      patch: Record<string, unknown> & { archived?: boolean }
    ) =>
      ipcRenderer.invoke(CH.ENTERPRISE_UPDATE_REQUIREMENT, requirementId, patch) as Promise<{
        ok: boolean
        status?: number
        data?: { requirement: Requirement }
        error?: string
        errorCode?: string
      }>,
    getNotifications: (options?: { unreadOnly?: boolean; since?: string; limit?: number }) =>
      ipcRenderer.invoke(CH.ENTERPRISE_GET_NOTIFICATIONS, options) as Promise<{
        ok: boolean
        data?: NotificationListResponse
        error?: string
      }>,
    markNotificationRead: (id: string) =>
      ipcRenderer.invoke(CH.ENTERPRISE_MARK_NOTIFICATION_READ, id) as Promise<{
        ok: boolean
        data?: MarkNotificationReadResponse
        error?: string
      }>,
    markAllNotificationsRead: () =>
      ipcRenderer.invoke(CH.ENTERPRISE_MARK_ALL_NOTIFICATIONS_READ) as Promise<{
        ok: boolean
        data?: MarkAllNotificationsReadResponse
        error?: string
      }>,
    getNotificationStatus: () =>
      ipcRenderer.invoke(CH.ENTERPRISE_GET_NOTIFICATION_STATUS) as Promise<EnterpriseNotificationStatus>,
    reconnectNotifications: () =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_RECONNECT_NOTIFICATIONS
      ) as Promise<EnterpriseNotificationStatus>,
    onNotificationEvent: (cb: (event: EnterpriseNotificationEvent) => void) =>
      subscribe<EnterpriseNotificationEvent>(CH.ENTERPRISE_EVENT_NOTIFICATION, cb),
    onNotificationClicked: (cb: (payload: EnterpriseNotificationClickedPayload) => void) =>
      subscribe<EnterpriseNotificationClickedPayload>(CH.ENTERPRISE_NOTIFICATION_CLICKED, cb),
    addSessionMembers: (sessionId: string, userIds: string[]) =>
      ipcRenderer.invoke(CH.ENTERPRISE_ADD_SESSION_MEMBERS, sessionId, userIds) as Promise<{
        session: Session
        members: SessionMember[]
      }>,
    removeSessionMember: (sessionId: string, userId: string) =>
      ipcRenderer.invoke(CH.ENTERPRISE_REMOVE_SESSION_MEMBER, sessionId, userId) as Promise<{
        session: Session
        members: SessionMember[]
      }>,
    transitionRequirementStage: (
      requirementId: string,
      stageId: string,
      command: RequirementStageTransitionCommand,
      reason?: string
    ) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_TRANSITION_REQUIREMENT_STAGE,
        requirementId,
        stageId,
        command,
        reason
      ) as Promise<{
        ok: boolean
        status?: number
        data?: StartRequirementStageResponse
        error?: string
        errorCode?: string
      }>,
    blockRequirementStage: (requirementId: string, stageId: string, reason?: string) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_BLOCK_REQUIREMENT_STAGE,
        requirementId,
        stageId,
        reason
      ) as Promise<{
        ok: boolean
        status?: number
        data?: StartRequirementStageResponse
        error?: string
        errorCode?: string
      }>,
    unblockRequirementStage: (requirementId: string, stageId: string) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_UNBLOCK_REQUIREMENT_STAGE,
        requirementId,
        stageId
      ) as Promise<{
        ok: boolean
        status?: number
        data?: StartRequirementStageResponse
        error?: string
        errorCode?: string
      }>,
    cancelRequirement: (requirementId: string, reason?: string) =>
      ipcRenderer.invoke(CH.ENTERPRISE_CANCEL_REQUIREMENT, requirementId, reason) as Promise<{
        ok: boolean
        status?: number
        data?: { requirement: Requirement }
        error?: string
        errorCode?: string
      }>,
    reopenRequirement: (requirementId: string) =>
      ipcRenderer.invoke(CH.ENTERPRISE_REOPEN_REQUIREMENT, requirementId) as Promise<{
        ok: boolean
        status?: number
        data?: { requirement: Requirement }
        error?: string
        errorCode?: string
      }>,
    startRequirementStage: (requirementId: string, stageId: string) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_TRANSITION_REQUIREMENT_STAGE,
        requirementId,
        stageId,
        'start'
      ) as Promise<{
        ok: boolean
        status?: number
        data?: StartRequirementStageResponse
        error?: string
        errorCode?: string
      }>,
    reopenRequirementStage: (requirementId: string, stageId: string) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_TRANSITION_REQUIREMENT_STAGE,
        requirementId,
        stageId,
        'reopen'
      ) as Promise<{
        ok: boolean
        status?: number
        data?: StartRequirementStageResponse
        error?: string
        errorCode?: string
      }>,
    skipRequirementStage: (requirementId: string, stageId: string) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_TRANSITION_REQUIREMENT_STAGE,
        requirementId,
        stageId,
        'skip'
      ) as Promise<{
        ok: boolean
        status?: number
        data?: StartRequirementStageResponse
        error?: string
        errorCode?: string
      }>,
    restoreRequirementStage: (requirementId: string, stageId: string) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_TRANSITION_REQUIREMENT_STAGE,
        requirementId,
        stageId,
        'restore'
      ) as Promise<{
        ok: boolean
        status?: number
        data?: StartRequirementStageResponse
        error?: string
        errorCode?: string
      }>,
    setRequirementStageStatus: (
      requirementId: string,
      stageId: string,
      status: RequirementStageStatus
    ) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_SET_REQUIREMENT_STAGE_STATUS,
        requirementId,
        stageId,
        status
      ) as Promise<{
        ok: boolean
        status?: number
        data?: StartRequirementStageResponse
        error?: string
        errorCode?: string
      }>,
    dispatchStageTasks: (
      requirementId: string,
      stageId: string,
      payload: DispatchStageTasksRequestInput
    ) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_DISPATCH_STAGE_TASKS,
        requirementId,
        stageId,
        payload
      ) as Promise<{
        ok: boolean
        status?: number
        data?: DispatchStageTasksResponse
        error?: string
        errorCode?: string
      }>,
    promoteSessionToRequirement: (
      serverSessionId: string,
      payload: PromoteSessionToRequirementRequestInput
    ) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_PROMOTE_SESSION_TO_REQUIREMENT,
        serverSessionId,
        payload
      ) as Promise<{
        ok: boolean
        status?: number
        data?: PromoteSessionToRequirementResponse
        error?: string
      }>,
    getRequirementGroupContext: (
      requirementId: string,
      options?: {
        afterSeq?: number
        limit?: number
        compact?: boolean
        includeContextMarkdown?: boolean
      }
    ) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_GET_REQUIREMENT_GROUP_CONTEXT,
        requirementId,
        options
      ) as Promise<{
        ok: boolean
        status?: number
        data?: RequirementGroupContextResponse
        error?: string
      }>,
    resolveGroupCardAction: (
      requirementId: string,
      messageId: string,
      payload: ResolveGroupCardActionRequestInput
    ) =>
      ipcRenderer.invoke(
        CH.ENTERPRISE_RESOLVE_GROUP_CARD_ACTION,
        requirementId,
        messageId,
        payload
      ) as Promise<{
        ok: boolean
        status?: number
        data?: ResolveGroupCardActionResponse
        error?: string
      }>,
    postSessionMessage: (sessionId: string, payload: PostMessageRequest) =>
      ipcRenderer.invoke(CH.ENTERPRISE_POST_SESSION_MESSAGE, sessionId, payload) as Promise<{
        ok: boolean
        status?: number
        data?: PostMessageResponse
        error?: string
      }>,
    postAgentReply: (sessionId: string, payload: PostAgentReplyRequest) =>
      ipcRenderer.invoke(CH.ENTERPRISE_POST_AGENT_REPLY, sessionId, payload) as Promise<{
        ok: boolean
        status?: number
        data?: PostAgentReplyResponse
        error?: string
      }>
  },
  requirements: {
    recommendProject: (input: RecommendSessionProjectInput) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_RECOMMEND_PROJECT,
        input
      ) as Promise<RecommendSessionProjectResult>,
    createSession: (input: CreateRequirementSessionInput) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_CREATE_SESSION,
        input
      ) as Promise<CreateRequirementSessionResult>,
    migrateSession: (input: MigrateSessionToRequirementInput) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_MIGRATE_SESSION,
        input
      ) as Promise<MigrateSessionToRequirementResult>,
    runBotTurn: (input: RunRequirementBotTurnInput) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_RUN_BOT_TURN,
        input
      ) as Promise<RunRequirementBotTurnResult>,
    executeBotAction: (input: ExecuteRequirementBotActionInput) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_EXECUTE_BOT_ACTION,
        input
      ) as Promise<ExecuteRequirementBotActionResult>,
    getBotSession: (input: GetRequirementBotSessionInput) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_GET_BOT_SESSION,
        input
      ) as Promise<RequirementBotSessionSnapshot>,
    updateBotConfig: (input: UpdateRequirementBotConfigInput) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_UPDATE_BOT_CONFIG,
        input
      ) as Promise<RequirementBotSessionSnapshot>,
    abortBotTurn: (input: AbortRequirementBotTurnInput) =>
      ipcRenderer.invoke(CH.REQUIREMENT_ABORT_BOT_TURN, input) as Promise<{ ok: boolean }>,
    respondBotApproval: (input: RespondRequirementBotApprovalInput) =>
      ipcRenderer.invoke(CH.REQUIREMENT_RESPOND_BOT_APPROVAL, input) as Promise<{
        ok: boolean
        error?: string
      }>,
    respondBotQuestion: (input: RespondRequirementBotQuestionInput) =>
      ipcRenderer.invoke(CH.REQUIREMENT_RESPOND_BOT_QUESTION, input) as Promise<{
        ok: boolean
        error?: string
      }>,
    compactBotSession: (input: CompactRequirementBotSessionInput) =>
      ipcRenderer.invoke(CH.REQUIREMENT_COMPACT_BOT_SESSION, input) as Promise<CompactSessionResult>,
    listMentionTriage: (options?: {
      requirementId?: string | null
      groupSessionId?: string | null
    }) =>
      ipcRenderer.invoke(CH.REQUIREMENT_LIST_MENTION_TRIAGE, options) as Promise<
        MentionTriageRecord[]
      >,
    triggerMentionTriage: (input: TriggerMentionTriageInput) =>
      ipcRenderer.invoke(CH.REQUIREMENT_TRIGGER_MENTION_TRIAGE, input) as Promise<{
        ok: boolean
        record?: MentionTriageRecord | null
        error?: string
      }>,
    executeTriageAction: (input: ExecuteMentionTriageActionInput) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_EXECUTE_TRIAGE_ACTION,
        input
      ) as Promise<ExecuteMentionTriageActionResult>,
    dismissMentionTriage: (key: string) =>
      ipcRenderer.invoke(CH.REQUIREMENT_DISMISS_MENTION_TRIAGE, key) as Promise<{ ok: boolean }>,
    getSessionGroupContext: (sessionId: string) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_GET_SESSION_GROUP_CONTEXT,
        sessionId
      ) as Promise<RequirementSessionGroupContextStatus | null>,
    setSessionGroupContextEnabled: (sessionId: string, enabled: boolean) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_SET_SESSION_GROUP_CONTEXT_ENABLED,
        sessionId,
        enabled
      ) as Promise<RequirementSessionGroupContextStatus | null>,
    refreshSessionContext: (
      sessionId: string,
      options?: RefreshRequirementSessionContextInput
    ) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_REFRESH_SESSION_CONTEXT,
        sessionId,
        options
      ) as Promise<RequirementSessionGroupContextStatus | null>,
    collectGitRefs: (input: CollectRequirementGitRefsInput) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_COLLECT_GIT_REFS,
        input
      ) as Promise<CollectRequirementGitRefsResult>,
    onWorkflowConfirmRequest: (cb: (req: RequirementWorkflowConfirmRequest) => void) =>
      subscribe<RequirementWorkflowConfirmRequest>(CH.REQUIREMENT_EVENT_WORKFLOW_CONFIRM, cb),
    listSuggestions: (requirementId: string) =>
      ipcRenderer.invoke(CH.REQUIREMENT_LIST_SUGGESTIONS, requirementId),
    decideSuggestion: (decision: WorkflowSuggestionDecision) =>
      ipcRenderer.invoke(CH.REQUIREMENT_DECIDE_SUGGESTION, decision),
    onSuggestionsUpdated: (cb: () => void) => subscribe(CH.REQUIREMENT_SUGGESTIONS_UPDATED, cb),
    respondWorkflowConfirm: (
      requestId: string,
      decision: RequirementWorkflowConfirmDecision
    ) =>
      ipcRenderer.invoke(
        CH.REQUIREMENT_RESPOND_WORKFLOW_CONFIRM,
        requestId,
        decision
      ) as Promise<{ ok: boolean }>,
    onMentionTriageEvent: (cb: (event: MentionTriageEvent) => void) =>
      subscribe<MentionTriageEvent>(CH.REQUIREMENT_EVENT_MENTION_TRIAGE, cb),
    onBotEffect: (cb: (event: RequirementBotEffectEvent) => void) =>
      subscribe<RequirementBotEffectEvent>(CH.REQUIREMENT_EVENT_BOT_EFFECT, cb),
    getStageNote: (input: { requirementId: string; stageId: string }) =>
      ipcRenderer.invoke(CH.REQUIREMENT_GET_STAGE_NOTE, input) as Promise<{
        ok: boolean
        note: StageNoteSnapshot | null
        error?: string
      }>,
    saveStageNote: (input: SaveStageNoteInput) =>
      ipcRenderer.invoke(CH.REQUIREMENT_SAVE_STAGE_NOTE, input) as Promise<{
        ok: boolean
        note: StageNoteSnapshot | null
        error?: string
      }>,
    clearStageNote: (input: { requirementId: string; stageId: string }) =>
      ipcRenderer.invoke(CH.REQUIREMENT_CLEAR_STAGE_NOTE, input) as Promise<{
        ok: boolean
        error?: string
      }>,
    compactStageNote: (input: CompactStageNoteInput) =>
      ipcRenderer.invoke(CH.STAGE_NOTES_COMPACT, input) as Promise<CompactStageNoteResult>,
    setStageNoteLocked: (input: { requirementId: string; stageId: string; locked: boolean }) =>
      ipcRenderer.invoke(CH.STAGE_NOTES_SET_LOCKED, input) as Promise<{
        ok: boolean
        note: StageNoteSnapshot | null
        error?: string
      }>,
    revertStageNote: (input: { requirementId: string; stageId: string }) =>
      ipcRenderer.invoke(CH.STAGE_NOTES_REVERT, input) as Promise<{
        ok: boolean
        note: StageNoteSnapshot | null
        error?: string
      }>,
    onStageNoteUpdated: (cb: (event: StageNoteUpdatedEvent) => void) =>
      subscribe<StageNoteUpdatedEvent>(CH.REQUIREMENT_EVENT_STAGE_NOTE_UPDATED, cb)
  },
  personal: {
    listMemories: (query?: string) => ipcRenderer.invoke(CH.PERSONAL_LIST_MEMORIES, query),
    addMemory: (input) => ipcRenderer.invoke(CH.PERSONAL_ADD_MEMORY, input),
    updateMemory: (id, patch) => ipcRenderer.invoke(CH.PERSONAL_UPDATE_MEMORY, id, patch),
    deleteMemory: (id: string) => ipcRenderer.invoke(CH.PERSONAL_DELETE_MEMORY, id),
    rollbackMemory: (id: string, targetVersion?: number) =>
      ipcRenderer.invoke(CH.PERSONAL_ROLLBACK_MEMORY, id, targetVersion),
    listSkills: () => ipcRenderer.invoke(CH.PERSONAL_LIST_SKILLS),
    upsertSkill: (input, options) => ipcRenderer.invoke(CH.PERSONAL_UPSERT_SKILL, input, options),
    deleteSkill: (slug: string) => ipcRenderer.invoke(CH.PERSONAL_DELETE_SKILL, slug),
    rollbackSkill: (slug: string, targetVersion?: number) =>
      ipcRenderer.invoke(CH.PERSONAL_ROLLBACK_SKILL, slug, targetVersion),
    syncSkillMirrors: (options) => ipcRenderer.invoke(CH.PERSONAL_SYNC_SKILL_MIRRORS, options)
  },
  space: {
    getState: () => ipcRenderer.invoke(CH.SPACE_GET_STATE) as Promise<TboatSpaceState>,
    switchSpace: (kind: SpaceKind) =>
      ipcRenderer.invoke(CH.SPACE_SWITCH, kind) as Promise<TboatSpaceState>,
    getMigrationInventory: () =>
      ipcRenderer.invoke(CH.SPACE_GET_MIGRATION_INVENTORY) as Promise<PersonalMigrationInventory>,
    migratePersonalData: (input: MigratePersonalDataInput) =>
      ipcRenderer.invoke(CH.SPACE_MIGRATE_PERSONAL, input) as Promise<MigratePersonalDataResult>,
    dismissMigrationPrompt: () =>
      ipcRenderer.invoke(CH.SPACE_DISMISS_MIGRATION_PROMPT) as Promise<TboatSpaceState>,
    transferItem: (input: TransferItemSpaceInput) =>
      ipcRenderer.invoke(CH.SPACE_TRANSFER_ITEM, input) as Promise<TransferItemSpaceResult>,
    onSpaceChange: (cb: (state: TboatSpaceState) => void) =>
      subscribe<TboatSpaceState>(CH.SPACE_EVENT_CHANGED, cb)
  },
  app: {
    getInfo: () => ipcRenderer.invoke(CH.APP_GET_INFO) as Promise<TboatAppInfo>,
    notify: (input: TboatNotifyInput) =>
      ipcRenderer.invoke(CH.APP_NOTIFY, input) as Promise<{ ok: boolean }>,
    openExternal: (url: string) =>
      ipcRenderer.invoke(CH.APP_OPEN_EXTERNAL, url) as Promise<{ ok: boolean }>,
    setBadgeCount: (count: number) =>
      ipcRenderer.invoke(CH.APP_SET_BADGE_COUNT, count) as Promise<{ ok: boolean }>,
    getStorageStats: () =>
      ipcRenderer.invoke(CH.APP_GET_STORAGE_STATS) as Promise<TboatStorageStats>,
    clearAttachmentCache: () =>
      ipcRenderer.invoke(CH.APP_CLEAR_ATTACHMENT_CACHE) as Promise<TboatClearCacheResult>
  },
  updates: {
    checkForUpdates: (options?: { force?: boolean }) =>
      ipcRenderer.invoke(CH.UPDATES_CHECK, options) as Promise<TboatDesktopUpdateStatus>,
    getStatus: () => ipcRenderer.invoke(CH.UPDATES_GET_STATUS) as Promise<TboatDesktopUpdateStatus>,
    getUpdateSettings: () =>
      ipcRenderer.invoke(CH.UPDATES_GET_SETTINGS) as Promise<TboatUpdateSettings>,
    setUpdateSettings: (patch: Partial<TboatUpdateSettings>) =>
      ipcRenderer.invoke(CH.UPDATES_SET_SETTINGS, patch) as Promise<TboatUpdateSettings>,
    onStatusChange: (cb: (status: TboatDesktopUpdateStatus) => void) =>
      subscribe<TboatDesktopUpdateStatus>(CH.UPDATES_EVENT_STATUS, cb)
  }
}

contextBridge.exposeInMainWorld('tboat', api)
