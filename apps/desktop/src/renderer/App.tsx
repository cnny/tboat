import { agentName } from '@tboat/protocol'
import { agentEnabled, configuredAgents, defaultModelEffort, hasManagedAccounts, isDedicatedProvider } from '../shared/agents'
import { getServerStorageKey } from '../shared/enterprise-urls'
import { boundProjectIds, matchesStageProjects, mountedSessionFields, projectMounts } from '../shared/requirement-projects'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isBlockingPrompt, messageHasBlockingPrompt } from '../shared/turn-blocks'
import { REQUIREMENT_GROUP_MESSAGE_LIMIT } from '../shared/types'
import type {
  AgentAccountsState,
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentModelCatalog,
  AgentProvider,
  AgentStreamEvent,
  AiProviderStatus,
  AppSettings,
  ApprovalDecision,
  AutoMatchAndEnsureResult,
  AvailableSkillItem,
  BrowserGrabbedElement,
  BrowserStateSnapshot,
  CompactStageNoteResult,
  ComputerActiveControl,
  CreateLocalSessionInput,
  CreateProjectInput,
  EnterpriseNotificationStatus,
  ExtractedKnowledgeItem,
  LocalMessage,
  LocalMessageBlock,
  LocalSession,
  LocalSessionSummary,
  MatchHandoffGitRef,
  MatchSiblingStageBinding,
  NativeSubagent,
  PersonalWorktreeOptions,
  MentionTriageRecord,
  MentionTriageSuggestedAction,
  OpenInAppInfo,
  PermissionMode,
  Project,
  QueuedMessage,
  QuotaDisplayMode,
  QuotaSummaryState,
  ReasoningEffort,
  RecommendSessionProjectInput,
  RecommendSessionProjectResult,
  RequirementBotEffectEvent,
  RequirementBotSessionSnapshot,
  RequirementStageTransitionCommand,
  RequirementWorkflowConfirmDecision,
  RequirementWorkflowConfirmRequest,
  RespondAskQuestionInput,
  RewindOptions,
  SendMessageInput,
  ServiceTier,
  SpaceKind,
  StageProjectBinding,
  StageProjectSuggestion,
  SwitchSessionConfigPatch,
  TboatAuthState,
  TboatAutoMemoryAuditEntry,
  TboatConnectorStatus,
  TboatDeepLinkConnectPayload,
  TboatDesktopUpdateStatus,
  TboatInstalledAgentInfo,
  TboatSpaceState,
  TboatSyncedSkillsSummary,
  UpdateAppSettingsPatch,
  UpdateProjectPatch,
  UpdateRequirementBotConfigInput
} from '../shared/types'
import {
  basename,
  EnterpriseApiError,
  enterpriseApi,
  extractGroupMentions,
  getKnowledgeMutationKey,
  hasMinRole,
  PERMISSION_MODE_META,
  type ActiveView,
  type WorkbenchDestination,
  type BotActionItem,
  type InspectorTab,
  type MessageMentionTarget,
  type Requirement,
  type RequirementGroupContextResponse,
  type RequirementNotification,
  type RequirementStage,
  type RequirementStageContextResponse,
  type ServerMessage,
  type ServerSession,
  type ServerSkill,
  type ServerSkillVersion,
  mySkillDrafts,
  type ServerSkillDraft,
  type ServerTeamMember,
  type Sprint,
  type StageHandoffGitRef,
  type SubmitStageHandoffResponse,
  type ThemeMode,
  type RequirementConversation,
  sortSessions
} from './lib/utils'
import { ToastProvider, useToast } from './components/Toast'
import { ConfirmProvider, useConfirm } from './components/ConfirmDialog'
import { ActivityRail, ActivityTools, PrimaryNavigation } from './components/ActivityRail'
import { Sidebar } from './components/Sidebar'
import { StatusBar } from './components/StatusBar'
import { ChatCanvas, type ComposerAppendPayload, type RestoredComposerPayload } from './components/ChatCanvas'
import { InkSkin } from './components/InkPainting'
import type { FileLinkHandler, FileLinkTarget } from '../shared/file-link'
import { InspectorDrawer } from './components/InspectorDrawer'
import { RightActivityRail } from './components/RightActivityRail'
import {
  getSubagentPendingPrompts,
  isParentTurnLiveForMessage,
  isSubagentNeedsInputStatus,
  isSubagentRunningStatus,
  resolveEffectiveSubagentStatus
} from './components/SubagentList'
import type { SubagentInspectorEntry } from './components/SubagentInspectorPanel'
import { QuotaPopover } from './components/QuotaPopover'
import { RequirementBoardView } from './components/RequirementBoardView'
import {
  deriveMyRequirementPerspective,
  getCardRecipientStageIds,
  getSelfContinuation,
  getStageAssigneeIds,
  isPendingChangeNotification,
  isHandoffForStage,
  isStageAssignedToUser,
  orderStages,
  resolveHandoffKind,
  type KnowledgeCatalog,
  type RequirementSyncResponse,
  type SprintDepartment,
  type UpdateRequirementRequest,
  type ResolveNotificationActionResponse,
  type StageDispatchKind,
  type StageHandoff
} from '@tboat/protocol'
import { NotificationCenterPopover } from './components/NotificationCenterPopover'
import { MentionAlertBanner, type MentionAlertItem } from './components/MentionAlertBanner'
import {
  HandoffModal,
  type HandoffModalSubmitPayload
} from './components/HandoffModal'
import {
  StageDispatchModal,
  type StageDispatchSubmitPayload
} from './components/StageDispatchModal'
import { PromoteToRequirementModal } from './components/PromoteToRequirementModal'
import {
  NewSessionModal,
  type NewSessionModalSubmitPayload
} from './components/NewSessionModal'
import { ForkWorktreeDialog } from './components/PersonalWorktree'
import { PeerTaskDialog } from './components/PeerTaskDialog'
import {
  RequirementGroupChatPane,
  type GroupChatScrollPosition,
  type RequirementGroupMessageSendExtras
} from './components/RequirementGroupChatPane'
import { WorkflowBroadcastConfirmModal } from './components/WorkflowBroadcastConfirmModal'
import type { ApprovalBlock } from './components/BotReply'
import type { AskQuestionBlock } from './components/QuestionPanel'
import { SkillsView } from './components/SkillsView'
import { KnowledgeNavigation, KnowledgeUpdates, type KnowledgeLocation, type KnowledgeSearch } from './components/KnowledgeLibrary'
import { MemoryView } from './components/MemoryView'
import { EnterpriseModal } from './components/EnterpriseModal'
import { EnterpriseOfflineBanner } from './components/EnterpriseOfflineBanner'
import { resolveFeatureAccess } from './hooks/useFeatureAccess'
import { ProjectModal } from './components/ProjectModal'
import { ProjectRematchModal } from './components/ProjectRematchModal'
import { SpaceMigrationModal } from './components/SpaceMigrationModal'
import { CommandPalette } from './components/CommandPalette'
import { SchedulesView } from './components/SchedulesView'
import { scheduleRunLabels } from '../shared/local-schedules'
import { ScheduleEditor, type ScheduleEditorInput } from './components/ScheduleEditor'
import { SettingsModal, type SettingsModalProps, type SettingsTabId } from './components/SettingsModal'
import { playNotificationChime } from './lib/sound'
import { DEFAULT_LOCALE, getLocale, I18nProvider, setLocale, useI18n } from './i18n'

const FORMAL_WORKFLOW_TRIAGE_CARD_KINDS = new Set<MentionTriageRecord['cardKind']>([
  'task_dispatch',
  'rework',
  'contract_change',
  'handoff'
])

const DEFAULT_SETTINGS: AppSettings = {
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
  notifyOnGroupMention: true,
  strongMentionAlertWhenFocused: true,
  notifyOnlyWhenUnfocused: true,
  notificationSound: 'subtle',
  showDockBadge: true,
  // Chat
  sendKey: 'enter',
  autoTitleSessions: true,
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
  aiWorkflowBroadcastPolicy: 'confirm',
  defaultAgentType: 'codex',
  defaultModelByAgent: {},
  defaultEffortByAgent: {},
  defaultPermissionMode: 'accept_edits',
  defaultServiceTier: 'default',
  agentBinaryOverrides: {},
  agentExtraEnv: {},
  // Computer Use
  computerUseEnabled: false,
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

const BROWSER_AI_RECENT_WINDOW_MS = 120_000

const INITIAL_BROWSER_STATE: BrowserStateSnapshot = {
  tabs: [],
  activeTabId: null,
  visible: false,
  grabModeActive: false,
  aiActivity: null,
  controlServerUrl: null
}

const INSPECTOR_STD_WIDTH_KEY = 'tboat.inspector.standardWidth'
const INSPECTOR_SUBAGENTS_WIDTH_KEY = 'tboat.inspector.subagentsWidth'
const INSPECTOR_BROWSER_WIDTH_KEY = 'tboat.inspector.browserWidth'
const SIDEBAR_WIDTH_KEY = 'tboat.sidebar.width'
const DEFAULT_SIDEBAR_WIDTH = 248
const MIN_SIDEBAR_WIDTH = 200
const MAX_SIDEBAR_WIDTH = 380

type RequirementReadState = {
  storageKey: string | null
  initialized: boolean
  groupReadSeq: Record<string, number>
  unreadReplies: Record<string, number>
}

function loadRequirementReads(storageKey: string | null): RequirementReadState {
  if (storageKey) {
    try {
      const raw = localStorage.getItem(storageKey)
      if (raw) {
        const parsed = JSON.parse(raw) as {
          initialized?: boolean
          groupReadSeq?: Record<string, number>
          unreadReplies?: Record<string, number>
        }
        const groupReadSeq = parsed.groupReadSeq ?? {}
        const unreadReplies = parsed.unreadReplies ?? {}
        return {
          storageKey,
          initialized: parsed.initialized ?? Object.keys(groupReadSeq).length > 0,
          groupReadSeq,
          unreadReplies
        }
      }
    } catch {
      // Keep the workbench usable if local storage is unavailable.
    }
  }
  return { storageKey, initialized: false, groupReadSeq: {}, unreadReplies: {} }
}

function useRequirementReads(storageKey: string | null) {
  const [reads, setReads] = useState(() => loadRequirementReads(storageKey))
  // Switch snapshots before rendering badges or handling a focus event for the new space.
  if (reads.storageKey !== storageKey) setReads(loadRequirementReads(storageKey))

  useEffect(() => {
    const { storageKey, initialized, groupReadSeq, unreadReplies } = reads
    if (!storageKey) return
    try {
      localStorage.setItem(storageKey, JSON.stringify({ initialized, groupReadSeq, unreadReplies }))
    } catch {
      // Reading and clearing badges still works for the current window.
    }
  }, [reads])
  return [reads, setReads] as const
}

function readStoredSidebarWidth(): number {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_KEY)
    const parsed = raw ? Number(raw) : NaN
    if (Number.isFinite(parsed) && parsed >= MIN_SIDEBAR_WIDTH && parsed <= MAX_SIDEBAR_WIDTH) {
      return Math.round(parsed)
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_SIDEBAR_WIDTH
}

function readStoredInspectorWidth(key: string, fallback: number): number {
  try {
    const raw = window.localStorage.getItem(key)
    const parsed = raw ? Number(raw) : NaN
    if (Number.isFinite(parsed) && parsed >= 340 && parsed <= 1600) {
      return Math.round(parsed)
    }
  } catch {
    // ignore storage errors
  }
  return fallback
}

function formatGrabbedElementForComposer(element: BrowserGrabbedElement): string {
  const lines: string[] = ['[Browser Element]']
  const pageTitle = element.title ? `${element.title} (${element.url})` : element.url
  if (pageTitle) lines.push(`Page: ${pageTitle}`)
  const rolePart = element.role ? `, role="${element.role}"` : ''
  lines.push(`Selector: \`${element.selector}\` (<${element.tagName.toLowerCase()}>${rolePart})`)
  if (element.text?.trim()) {
    const cleanText = element.text.trim().replace(/\s+/g, ' ').slice(0, 220)
    lines.push(`Text: "${cleanText}"`)
  }
  if (element.htmlSnippet?.trim()) {
    lines.push(`\`\`\`html\n${element.htmlSnippet.trim().slice(0, 420)}\n\`\`\``)
  }
  return lines.join('\n')
}

// ─── Pure Agent Stream Reducer (All 19 Phase 5 Variants) ───────────────────

function upsertAssistantMessage(
  messages: LocalMessage[],
  messageId: string,
  updater: (msg: LocalMessage) => LocalMessage
): LocalMessage[] {
  const idx = messages.findIndex((m) => m.id === messageId)
  if (idx === -1) {
    const fresh: LocalMessage = {
      id: messageId,
      role: 'assistant',
      createdAt: new Date().toISOString(),
      blocks: []
    }
    return [...messages, updater(fresh)]
  }
  const next = [...messages]
  next[idx] = updater(next[idx])
  return next
}

function upsertBlock(
  blocks: LocalMessageBlock[],
  blockId: string,
  create: () => LocalMessageBlock,
  update: (existing: LocalMessageBlock) => LocalMessageBlock
): LocalMessageBlock[] {
  const idx = blocks.findIndex((b) => b.id === blockId)
  if (idx === -1) return [...blocks, create()]
  const next = [...blocks]
  next[idx] = update(next[idx])
  return next
}

function hasPendingInteraction(messages: LocalMessage[]): boolean {
  return messages.some(messageHasBlockingPrompt)
}

function countSubagentPendingPrompts(blocks: readonly LocalMessageBlock[]): {
  pendingApprovalCount: number
  pendingQuestionCount: number
} {
  let pendingApprovalCount = 0
  let pendingQuestionCount = 0
  for (const b of blocks) {
    if (b.type === 'approval' && b.status === 'pending') pendingApprovalCount += 1
    else if (b.type === 'ask_question' && b.status === 'pending') pendingQuestionCount += 1
  }
  return { pendingApprovalCount, pendingQuestionCount }
}

function isDescendantOfSession(
  child: LocalSession,
  rootSessionId: string,
  knownById: Record<string, LocalSession>
): boolean {
  let cursorParentId = child.subagentMeta?.parentSessionId
  if (!cursorParentId) return false
  const seen = new Set<string>([child.id])
  for (let hops = 0; hops < 6 && cursorParentId; hops += 1) {
    if (cursorParentId === rootSessionId) return true
    if (seen.has(cursorParentId)) return false
    seen.add(cursorParentId)
    cursorParentId = knownById[cursorParentId]?.subagentMeta?.parentSessionId
  }
  return false
}

function sessionProgressScore(session: LocalSession): number {
  let score = session.messages.length * 1000
  for (const m of session.messages) {
    score += m.blocks.length * 10 + (m.corrections?.length ?? 0) * 5 + (m.subagents?.length ?? 0) * 5
    for (const b of m.blocks) {
      if (b.type === 'text' || b.type === 'thinking') score += Math.min(b.text.length, 500) > 0 ? 1 : 0
    }
  }
  return score
}

function pickFresherSubagentSession(
  existing: LocalSession | undefined,
  incoming: LocalSession
): LocalSession {
  if (!existing) return incoming
  if (existing.updatedAt > incoming.updatedAt) return existing
  if (incoming.updatedAt > existing.updatedAt) return incoming
  return sessionProgressScore(existing) > sessionProgressScore(incoming) ? existing : incoming
}

function upsertSubagentInMessage(
  msg: LocalMessage,
  subagentId: string,
  updater: (agent: NativeSubagent) => NativeSubagent
): LocalMessage {
  const agents = msg.subagents ?? []
  const idx = agents.findIndex((a) => a.id === subagentId)
  if (idx === -1) {
    const fresh: NativeSubagent = { id: subagentId, source: 'native', blocks: [] }
    return { ...msg, subagents: [...agents, updater(fresh)] }
  }
  const next = [...agents]
  next[idx] = updater(next[idx]!)
  return { ...msg, subagents: next }
}

function updateSubagentBlocks(
  messages: LocalMessage[],
  messageId: string,
  subagentId: string,
  now: string,
  blockUpdater: (blocks: LocalMessageBlock[]) => LocalMessageBlock[],
  extraPatch?: (agent: NativeSubagent, nextBlocks: LocalMessageBlock[]) => Partial<NativeSubagent>
): LocalMessage[] {
  return upsertAssistantMessage(messages, messageId, (msg) =>
    upsertSubagentInMessage(msg, subagentId, (agent) => {
      const nextBlocks = blockUpdater(agent.blocks ?? [])
      const counts = countSubagentPendingPrompts(nextBlocks)
      return {
        ...agent,
        blocks: nextBlocks,
        ...counts,
        updatedAt: now,
        ...(extraPatch ? extraPatch(agent, nextBlocks) : {})
      }
    })
  )
}

function applyAgentStreamEvent(session: LocalSession, event: AgentStreamEvent): LocalSession {
  const now = new Date().toISOString()

  switch (event.type) {
    case 'compaction_updated': {
      const note = event.message
      return {
        ...session,
        status: event.status,
        ...(event.resetThread ? { externalThreadId: null, goal: null } : {}),
        compactionStartedAt: event.startedAt,
        compactionPhase: event.startedAt ? event.phase : undefined,
        compactionAuto: event.startedAt ? event.auto : undefined,
        lastError: event.error ?? null,
        updatedAt: now,
        usage: note ? null : session.usage,
        messages: note && !session.messages.some(m => m.id === note.id)
          ? [...session.messages, note] : session.messages
      }
    }
    case 'goal_updated':
      return { ...session, goal: event.goal, updatedAt: now }
    case 'subagent_updated':
      return {
        ...session,
        updatedAt: now,
        messages: upsertAssistantMessage(session.messages, event.messageId, (m) => {
          const agents = m.subagents ?? []
          const exists = agents.some((a) => a.id === event.agent.id)
          const subagents = exists
            ? agents.map((a) => {
                if (a.id !== event.agent.id) return a
                const nextBlocks = event.agent.blocks !== undefined ? event.agent.blocks : a.blocks
                const nextPlanSteps =
                  event.agent.planSteps !== undefined ? event.agent.planSteps : a.planSteps
                return {
                  ...a,
                  ...event.agent,
                  ...(nextBlocks !== undefined ? { blocks: nextBlocks } : {}),
                  ...(nextPlanSteps !== undefined ? { planSteps: nextPlanSteps } : {})
                }
              })
            : [...agents, event.agent]
          return { ...m, subagents }
        })
      }
    case 'background_tasks_updated':
      return { ...session, backgroundTaskCount: event.count }
    case 'turn_diff':
    case 'steered':
    case 'fork_point':
      return { ...session, updatedAt: now, messages: upsertAssistantMessage(session.messages, event.messageId,
        (m) => event.type === 'steered' ? { ...m, corrections: [...(m.corrections ?? []), event.correction] }
          : event.type === 'turn_diff' ? { ...m, turnDiff: event.diff }
          : { ...m, nativeMessageId: event.nativeMessageId }) }
    case 'turn_preparing': {
      const { sentMessage, assistantMessage } = event
      if (session.messages.some(m => m.id === assistantMessage.id)) return session
      return {
        ...session,
        status: 'running',
        lastError: null,
        updatedAt: sentMessage.createdAt,
        interrupted: false,
        draftText: '',
        messages: [...session.messages, sentMessage, assistantMessage]
      }
    }
    case 'turn_started': {
      const sent = event.sentMessage
      const messages = sent && !session.messages.some(m => m.id === sent.id)
        ? [...session.messages, sent] : session.messages
      return {
        ...session,
        status: 'running',
        lastError: null,
        updatedAt: now,
        interrupted: false,
        messages: upsertAssistantMessage(messages, event.messageId, (m) => ({ ...m, nativeTurnId: event.turnId }))
      }
    }

    case 'thinking_delta': {
      const applyThinking = (blocks: LocalMessageBlock[]) =>
        upsertBlock(
          blocks,
          event.blockId,
          () => ({ type: 'thinking', id: event.blockId, text: event.delta, done: false }),
          (b) => (b.type === 'thinking' ? { ...b, text: b.text + event.delta } : b)
        )
      return {
        ...session,
        status: session.status === 'waiting_approval' ? 'waiting_approval' : 'running',
        updatedAt: now,
        messages: event.subagentId
          ? updateSubagentBlocks(session.messages, event.messageId, event.subagentId, now, applyThinking)
          : upsertAssistantMessage(session.messages, event.messageId, (msg) => ({
              ...msg,
              blocks: applyThinking(msg.blocks)
            }))
      }
    }

    case 'thinking_completed': {
      const closeThinking = (blocks: LocalMessageBlock[]) =>
        blocks.map((b) =>
          b.type === 'thinking' && b.id === event.blockId ? { ...b, done: true } : b
        )
      return {
        ...session,
        updatedAt: now,
        messages: event.subagentId
          ? updateSubagentBlocks(session.messages, event.messageId, event.subagentId, now, closeThinking)
          : upsertAssistantMessage(session.messages, event.messageId, (msg) => ({
              ...msg,
              blocks: closeThinking(msg.blocks)
            }))
      }
    }

    case 'text_delta': {
      const applyText = (blocks: LocalMessageBlock[]) => {
        const closedThinking = blocks.map((b) =>
          b.type === 'thinking' && !b.done ? { ...b, done: true } : b
        )
        return upsertBlock(
          closedThinking,
          event.blockId,
          () => ({ type: 'text', id: event.blockId, text: event.delta, commentary: event.commentary }),
          (b) => (b.type === 'text' ? { ...b, text: b.text + event.delta } : b)
        )
      }
      return {
        ...session,
        status: session.status === 'waiting_approval' ? 'waiting_approval' : 'running',
        updatedAt: now,
        messages: event.subagentId
          ? updateSubagentBlocks(session.messages, event.messageId, event.subagentId, now, applyText)
          : upsertAssistantMessage(session.messages, event.messageId, (msg) => ({
              ...msg,
              blocks: applyText(msg.blocks)
            }))
      }
    }

    case 'image_generation': {
      const applyImage = (blocks: LocalMessageBlock[]) =>
        upsertBlock(blocks, event.block.id, () => event.block, () => event.block)
      return {
        ...session,
        updatedAt: now,
        messages: event.subagentId
          ? updateSubagentBlocks(session.messages, event.messageId, event.subagentId, now, applyImage)
          : upsertAssistantMessage(session.messages, event.messageId, (msg) => ({
              ...msg,
              blocks: applyImage(msg.blocks)
            }))
      }
    }

    case 'tool_call_started': {
      const applyToolStart = (blocks: LocalMessageBlock[]) =>
        upsertBlock(
          blocks,
          event.blockId,
          () => ({
            type: 'tool_call',
            id: event.blockId,
            name: event.name,
            title: event.title,
            kind: event.kind,
            input: event.input,
            status: 'running'
          }),
          (b) =>
            b.type === 'tool_call'
              ? {
                  ...b,
                  name: event.name || b.name,
                  title: event.title || b.title,
                  kind: event.kind ?? b.kind,
                  input: event.input ?? b.input,
                  status: 'running'
                }
              : b
        )
      return {
        ...session,
        updatedAt: now,
        messages: event.subagentId
          ? updateSubagentBlocks(session.messages, event.messageId, event.subagentId, now, applyToolStart)
          : upsertAssistantMessage(session.messages, event.messageId, (msg) => ({
              ...msg,
              blocks: applyToolStart(msg.blocks)
            }))
      }
    }

    case 'tool_call_delta': {
      const applyToolDelta = (blocks: LocalMessageBlock[]) =>
        blocks.map((b) =>
          b.type === 'tool_call' && b.id === event.blockId
            ? { ...b, output: `${b.output || ''}${event.delta}` }
            : b
        )
      return {
        ...session,
        updatedAt: now,
        messages: event.subagentId
          ? updateSubagentBlocks(session.messages, event.messageId, event.subagentId, now, applyToolDelta)
          : upsertAssistantMessage(session.messages, event.messageId, (msg) => ({
              ...msg,
              blocks: applyToolDelta(msg.blocks)
            }))
      }
    }

    case 'tool_call_completed': {
      const applyToolDone = (blocks: LocalMessageBlock[]) =>
        blocks.map((b) =>
          b.type === 'tool_call' && b.id === event.blockId
            ? {
                ...b,
                status: event.status,
                output: event.output !== undefined ? event.output : b.output,
                exitCode: event.exitCode ?? b.exitCode,
                durationMs: event.durationMs ?? b.durationMs
              }
            : b
        )
      return {
        ...session,
        updatedAt: now,
        messages: event.subagentId
          ? updateSubagentBlocks(session.messages, event.messageId, event.subagentId, now, applyToolDone)
          : upsertAssistantMessage(session.messages, event.messageId, (msg) => ({
              ...msg,
              blocks: applyToolDone(msg.blocks)
            }))
      }
    }

    case 'file_changed': {
      const existingIdx = session.changedFiles.findIndex((c) => c.path === event.change.path)
      const nextChanges = [...session.changedFiles]
      if (existingIdx === -1) {
        nextChanges.push(event.change)
      } else {
        nextChanges[existingIdx] = event.change
      }

      const applyFileChange = (blocks: LocalMessageBlock[]) =>
        upsertBlock(
          blocks,
          event.blockId,
          () => ({
            type: 'file_change',
            id: event.blockId,
            path: event.change.path,
            kind: event.change.kind,
            diff: event.change.diff,
            additions: event.change.additions,
            deletions: event.change.deletions
          }),
          (b) =>
            b.type === 'file_change'
              ? {
                  ...b,
                  kind: event.change.kind,
                  diff: event.change.diff ?? b.diff,
                  additions: event.change.additions ?? b.additions,
                  deletions: event.change.deletions ?? b.deletions
                }
              : b
        )

      return {
        ...session,
        updatedAt: now,
        changedFiles: nextChanges,
        messages: event.subagentId
          ? updateSubagentBlocks(session.messages, event.messageId, event.subagentId, now, applyFileChange)
          : upsertAssistantMessage(session.messages, event.messageId, (msg) => ({
              ...msg,
              blocks: applyFileChange(msg.blocks)
            }))
      }
    }

    case 'approval_requested': {
      const approvalBlock: Extract<LocalMessageBlock, { type: 'approval' }> = {
        ...event.approval,
        ...(event.subagentId ? { subagentId: event.subagentId } : {}),
        ...(event.subagentTitle ? { subagentTitle: event.subagentTitle } : {})
      }
      const applyApproval = (blocks: LocalMessageBlock[]) =>
        upsertBlock(blocks, approvalBlock.id, () => approvalBlock, () => approvalBlock)
      return {
        ...session,
        status: 'waiting_approval',
        updatedAt: now,
        messages: event.subagentId
          ? updateSubagentBlocks(
              session.messages,
              event.messageId,
              event.subagentId,
              now,
              applyApproval,
              (agent) => ({
                status: 'requires_action',
                ...(event.subagentTitle && !agent.title ? { title: event.subagentTitle } : {})
              })
            )
          : upsertAssistantMessage(session.messages, event.messageId, (msg) => ({
              ...msg,
              blocks: applyApproval(msg.blocks)
            }))
      }
    }

    case 'approval_resolved': {
      const resolveApprovalInBlocks = (blocks: LocalMessageBlock[]): { blocks: LocalMessageBlock[]; matched: boolean } => {
        let matched = false
        const next = blocks.map((b) => {
          if (b.type === 'approval' && b.approvalId === event.approvalId) {
            matched = true
            return {
              ...b,
              status: event.status,
              chosenOption: event.chosenOption ?? b.chosenOption
            }
          }
          return b
        })
        return { blocks: next, matched }
      }
      const nextMessages = session.messages.map((msg) => {
        const parentRes = resolveApprovalInBlocks(msg.blocks)
        const nextSubagents = msg.subagents?.map((agent) => {
          if (!agent.blocks?.length) return agent
          const subRes = resolveApprovalInBlocks(agent.blocks)
          if (!subRes.matched && agent.id !== event.subagentId) return agent
          const counts = countSubagentPendingPrompts(subRes.blocks)
          const stillBlocked = counts.pendingApprovalCount > 0 || counts.pendingQuestionCount > 0
          return {
            ...agent,
            blocks: subRes.blocks,
            ...counts,
            status: !stillBlocked && agent.status === 'requires_action' ? 'running' : agent.status,
            updatedAt: now
          }
        })
        return {
          ...msg,
          blocks: parentRes.blocks,
          ...(nextSubagents ? { subagents: nextSubagents } : {})
        }
      })
      return {
        ...session,
        status:
          event.sessionStatus ??
          (session.status === 'waiting_approval' && !hasPendingInteraction(nextMessages)
            ? 'running'
            : session.status),
        updatedAt: now,
        messages: nextMessages
      }
    }

    case 'ask_question_requested': {
      const questionBlock: Extract<LocalMessageBlock, { type: 'ask_question' }> = {
        ...event.question,
        ...(event.subagentId ? { subagentId: event.subagentId } : {}),
        ...(event.subagentTitle ? { subagentTitle: event.subagentTitle } : {})
      }
      const applyQuestion = (blocks: LocalMessageBlock[]) =>
        upsertBlock(blocks, questionBlock.id, () => questionBlock, () => questionBlock)
      return {
        ...session,
        status: event.question.asyncItemId ? session.status : 'waiting_approval',
        updatedAt: now,
        messages: event.subagentId
          ? updateSubagentBlocks(
              session.messages,
              event.messageId,
              event.subagentId,
              now,
              applyQuestion,
              (agent) => ({
                status: 'requires_action',
                ...(event.subagentTitle && !agent.title ? { title: event.subagentTitle } : {})
              })
            )
          : upsertAssistantMessage(session.messages, event.messageId, (msg) => ({
              ...msg,
              blocks: applyQuestion(msg.blocks)
            }))
      }
    }

    case 'ask_question_resolved': {
      const resolveQuestionInBlocks = (blocks: LocalMessageBlock[]): { blocks: LocalMessageBlock[]; matched: boolean } => {
        let matched = false
        const next = blocks.map((b) => {
          if (b.type === 'ask_question' && b.questionId === event.questionId) {
            matched = true
            return {
              ...b,
              status: event.status,
              answerText: event.answerText ?? b.answerText,
              chosenOptionId: event.chosenOptionId ?? b.chosenOptionId
            }
          }
          return b
        })
        return { blocks: next, matched }
      }
      const nextMessages = session.messages.map((msg) => {
        const parentRes = resolveQuestionInBlocks(msg.blocks)
        const nextSubagents = msg.subagents?.map((agent) => {
          if (!agent.blocks?.length) return agent
          const subRes = resolveQuestionInBlocks(agent.blocks)
          if (!subRes.matched && agent.id !== event.subagentId) return agent
          const counts = countSubagentPendingPrompts(subRes.blocks)
          const stillBlocked = counts.pendingApprovalCount > 0 || counts.pendingQuestionCount > 0
          return {
            ...agent,
            blocks: subRes.blocks,
            ...counts,
            status: !stillBlocked && agent.status === 'requires_action' ? 'running' : agent.status,
            updatedAt: now
          }
        })
        return {
          ...msg,
          blocks: parentRes.blocks,
          ...(nextSubagents ? { subagents: nextSubagents } : {})
        }
      })
      return {
        ...session,
        status:
          event.sessionStatus ??
          (session.status === 'waiting_approval' && !hasPendingInteraction(nextMessages)
            ? 'running'
            : session.status),
        updatedAt: now,
        messages: nextMessages
      }
    }

    case 'plan_updated': {
      if (event.subagentId) {
        const targetMsgId =
          event.messageId ||
          [...session.messages].reverse().find((m) => m.subagents?.some((a) => a.id === event.subagentId))?.id ||
          [...session.messages].reverse().find((m) => m.role === 'assistant')?.id
        if (!targetMsgId) return session
        return {
          ...session,
          updatedAt: now,
          messages: upsertAssistantMessage(session.messages, targetMsgId, (msg) =>
            upsertSubagentInMessage(msg, event.subagentId!, (agent) => ({
              ...agent,
              planSteps: event.planSteps,
              updatedAt: now
            }))
          )
        }
      }
      return {
        ...session,
        planSteps: event.planSteps,
        updatedAt: now
      }
    }

    case 'knowledge_updated': {
      return {
        ...session,
        knowledgeDomain: event.knowledgeDomain,
        knowledgeContext: event.knowledgeContext
      }
    }

    case 'usage_updated': {
      return {
        ...session,
        usage: event.usage,
        updatedAt: now
      }
    }

    case 'session_config_updated': {
      return {
        ...session,
        agentType: event.agentType,
        modelId: event.modelId,
        reasoningEffort: event.reasoningEffort,
        serviceTier: event.serviceTier,
        permissionMode: event.permissionMode,
        approvalMode: event.permissionMode === 'full_auto' ? 'auto' : 'ask',
        updatedAt: now
      }
    }

    case 'queue_updated': {
      const sent = event.sentMessage
      return {
        ...session,
        messages: sent && !session.messages.some(m => m.id === sent.id)
          ? [...session.messages, sent] : session.messages,
        queuedMessages: event.queuedMessages,
        updatedAt: now
      }
    }

    case 'session_title_updated': {
      return {
        ...session,
        title: event.title,
        ...(event.titleSource ? { titleSource: event.titleSource } : {}),
        updatedAt: now
      }
    }

    case 'available_commands_updated': {
      return session
    }

    case 'turn_completed': {
      const nextMessages = event.messageId
        ? session.messages.map((msg) =>
            msg.id === event.messageId
              ? {
                  ...msg,
                  durationMs: event.durationMs ?? msg.durationMs,
                  blocks: msg.blocks.map((b) =>
                    b.type === 'thinking' && !b.done ? { ...b, done: true } : b
                  ),
                  ...(msg.subagents?.length
                    ? {
                        subagents: msg.subagents.map((a) =>
                          a.blocks?.some((b) => b.type === 'thinking' && !b.done)
                            ? {
                                ...a,
                                blocks: a.blocks.map((b) =>
                                  b.type === 'thinking' && !b.done ? { ...b, done: true } : b
                                )
                              }
                            : a
                        )
                      }
                    : {})
                }
              : msg
          )
        : session.messages
      return {
        ...session,
        status: event.sessionStatus ?? (hasPendingInteraction(nextMessages) ? 'waiting_approval' : 'idle'),
        backgroundTaskCount: 0,
        lastTurnDurationMs: event.durationMs ?? session.lastTurnDurationMs,
        updatedAt: now,
        messages: nextMessages
      }
    }

    case 'turn_failed': {
      return {
        ...session,
        status: 'error',
        backgroundTaskCount: 0,
        lastError: event.error,
        updatedAt: now
      }
    }
  }
}

function applyBotStreamEventToBlocks(
  blocks: LocalMessageBlock[],
  event: AgentStreamEvent
): LocalMessageBlock[] {
  switch (event.type) {
    case 'turn_started':
      return []
    case 'thinking_delta':
      return upsertBlock(
        blocks,
        event.blockId,
        () => ({ type: 'thinking', id: event.blockId, text: event.delta, done: false }),
        (b) => (b.type === 'thinking' ? { ...b, text: b.text + event.delta } : b)
      )
    case 'thinking_completed':
      return blocks.map((b) =>
        b.type === 'thinking' && b.id === event.blockId ? { ...b, done: true } : b
      )
    case 'text_delta': {
      const closedThinking = blocks.map((b) =>
        b.type === 'thinking' && !b.done ? { ...b, done: true } : b
      )
      return upsertBlock(
        closedThinking,
        event.blockId,
        () => ({ type: 'text', id: event.blockId, text: event.delta, commentary: event.commentary }),
        (b) => (b.type === 'text' ? { ...b, text: b.text + event.delta } : b)
      )
    }
    case 'tool_call_started':
      return upsertBlock(
        blocks,
        event.blockId,
        () => ({
          type: 'tool_call',
          id: event.blockId,
          name: event.name,
          title: event.title,
          kind: event.kind,
          input: event.input,
          status: 'running'
        }),
        (b) =>
          b.type === 'tool_call'
            ? {
                ...b,
                name: event.name || b.name,
                title: event.title || b.title,
                kind: event.kind ?? b.kind,
                input: event.input ?? b.input,
                status: 'running'
              }
            : b
      )
    case 'tool_call_delta':
      return blocks.map((b) =>
        b.type === 'tool_call' && b.id === event.blockId
          ? { ...b, output: `${b.output || ''}${event.delta}` }
          : b
      )
    case 'tool_call_completed':
      return blocks.map((b) =>
        b.type === 'tool_call' && b.id === event.blockId
          ? {
              ...b,
              status: event.status,
              output: event.output !== undefined ? event.output : b.output,
              exitCode: event.exitCode ?? b.exitCode,
              durationMs: event.durationMs ?? b.durationMs
            }
          : b
      )
    case 'file_changed':
      return upsertBlock(
        blocks,
        event.blockId,
        () => ({
          type: 'file_change',
          id: event.blockId,
          path: event.change.path,
          kind: event.change.kind,
          diff: event.change.diff,
          additions: event.change.additions,
          deletions: event.change.deletions
        }),
        (b) =>
          b.type === 'file_change'
            ? {
                ...b,
                kind: event.change.kind,
                diff: event.change.diff ?? b.diff,
                additions: event.change.additions ?? b.additions,
                deletions: event.change.deletions ?? b.deletions
              }
            : b
      )
    case 'approval_requested':
      return upsertBlock(blocks, event.approval.id, () => event.approval, () => event.approval)
    case 'approval_resolved':
      return blocks.map((b) =>
        b.type === 'approval' && b.approvalId === event.approvalId
          ? { ...b, status: event.status, chosenOption: event.chosenOption ?? b.chosenOption }
          : b
      )
    case 'ask_question_requested':
      return upsertBlock(blocks, event.question.id, () => event.question, () => event.question)
    case 'ask_question_resolved':
      return blocks.map((b) =>
        b.type === 'ask_question' && b.questionId === event.questionId
          ? {
              ...b,
              status: event.status,
              answerText: event.answerText ?? b.answerText,
              chosenOptionId: event.chosenOptionId ?? b.chosenOptionId
            }
          : b
      )
    case 'turn_completed':
      return blocks.map((b) => (b.type === 'thinking' && !b.done ? { ...b, done: true } : b))
    default:
      return blocks
  }
}

// ─── Main Workspace Shell ───────────────────────────────────────────────────

function DesktopShell(): React.JSX.Element {
  const toast = useToast()
  const confirm = useConfirm()
  const { t } = useI18n()

  // Settings (persisted via window.tboat.settings; URL params override cleanly in ?screenshot=1 QA mode)
  const [settings, setSettings] = useState<AppSettings>(() => {
    try {
      const params = new URLSearchParams(window.location.search)
      const qTheme = params.get('theme')
      const qSkin = params.get('skin') as AppSettings['skin'] | null
      const cachedTheme = qTheme || localStorage.getItem('tboat:theme')
      const cachedSkin = (qSkin || localStorage.getItem('tboat:skin')) as AppSettings['skin'] | null
      const base = cachedSkin ? { ...DEFAULT_SETTINGS, skin: cachedSkin } : DEFAULT_SETTINGS
      if (cachedTheme === 'dark' || cachedTheme === 'light' || cachedTheme === 'system') {
        return { ...base, theme: cachedTheme }
      }
      return base
    } catch {
      // ignore
    }
    return DEFAULT_SETTINGS
  })

  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false
  )

  useEffect(() => {
    if (!window.matchMedia) return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const effectiveTheme: ThemeMode =
    settings.theme === 'system' ? (systemDark ? 'dark' : 'light') : settings.theme

  // Instant flash-free Dark/Light theme flip + Font Size, Density & Code Font preferences
  useEffect(() => {
    const root = document.documentElement
    root.classList.add('theme-switching')
    root.classList.toggle('dark', effectiveTheme === 'dark')
    root.dataset.skin = settings.skin || 'shuimo'
    root.dataset.fontSize = settings.fontSize || 'md'
    root.dataset.density = settings.density || 'comfortable'
    root.dataset.codeFont = settings.codeFontFamily || 'system'
    void root.offsetHeight
    const raf = requestAnimationFrame(() => {
      root.classList.remove('theme-switching')
    })
    try {
      const isQaShot = new URLSearchParams(window.location.search).get('screenshot') === '1'
      if (!isQaShot) {
        localStorage.setItem('tboat:theme', settings.theme)
        localStorage.setItem('tboat:skin', settings.skin || 'shuimo')
      }
    } catch {
      // ignore
    }
    return () => {
      cancelAnimationFrame(raf)
      root.classList.remove('theme-switching')
    }
  }, [effectiveTheme, settings.theme, settings.skin, settings.fontSize, settings.density, settings.codeFontFamily])

  // Platform & Engine Discovery
  const [isMac, setIsMac] = useState(
    () => typeof navigator !== 'undefined' && navigator.platform.toLowerCase().includes('mac')
  )

  const [appVersion, setAppVersion] = useState('0.1.0')
  const [installedProviders, setProviders] = useState<AiProviderStatus[]>([])
  const [modelCatalog, setModelCatalog] = useState<Partial<Record<AgentKind, AgentModelCatalog>>>(
    {}
  )
  const providers = useMemo(() => installedProviders.map(provider => {
    const catalog = modelCatalog[provider.id]
    if (!provider.installed || !provider.enabled || !catalog || isDedicatedProvider(provider.id)) return provider
    return {
      ...provider,
      authStatus: catalog.authStatus ?? provider.authStatus,
      version: catalog.agentVersion ?? provider.version
    }
  }), [installedProviders, modelCatalog])
  // Desktop selectors must use the same CLI as the provider card, including path overrides.
  // The connector reports its own executables and may still be running an earlier version.
  const detectedAgents = useMemo<TboatInstalledAgentInfo[]>(() =>
    providers.map(p => ({
      kind: p.id,
      available: p.installed,
      version: p.version,
      binaryPath: p.binaryPath,
      supportsChat: true
    })), [providers])
  const [openInApps, setOpenInApps] = useState<OpenInAppInfo[]>([])
  const [recentAutoMemories, setRecentAutoMemories] = useState<TboatAutoMemoryAuditEntry[]>([])

  // Layout & Modals
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [reviewHost, setReviewHost] = useState<HTMLDivElement | null>(null)
  const [chatHullHeaderHost, setChatHullHeaderHost] = useState<HTMLDivElement | null>(null)
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => readStoredSidebarWidth())
  const handleSidebarWidthChange = useCallback((nextWidth: number) => {
    const clamped = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(nextWidth)))
    setSidebarWidth(clamped)
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clamped))
    } catch {
      // ignore storage errors
    }
  }, [])
  const [selectedView, setActiveView] = useState<ActiveView>('chat')
  const [knowledgeLocation, navigateKnowledge] = useState<KnowledgeLocation>({ page: 'memories' })
  const [undoneKnowledgeKeys, setUndoneKnowledgeKeys] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem('tboat.undoneKnowledgeKeys.v1')
      if (!raw) return {}
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) return {}
      const next: Record<string, boolean> = {}
      for (const entry of parsed) {
        if (typeof entry === 'string' && entry) next[entry] = true
      }
      return next
    } catch {
      return {}
    }
  })
  const markKnowledgeUndone = useCallback((item: ExtractedKnowledgeItem) => {
    const key = getKnowledgeMutationKey(item)
    setUndoneKnowledgeKeys((prev) => {
      if (prev[key]) return prev
      const next = { ...prev, [key]: true }
      try {
        const list = Object.keys(next).filter((k) => next[k]).slice(-300)
        window.localStorage.setItem('tboat.undoneKnowledgeKeys.v1', JSON.stringify(list))
      } catch {
        // ignore storage errors
      }
      return next
    })
  }, [])
  const [enterpriseModalOpen, setEnterpriseModalOpen] = useState(false)
  const [pendingEnterpriseDeepLink, setPendingEnterpriseDeepLink] = useState<
    (TboatDeepLinkConnectPayload & { nonce: number }) | null
  >(null)
  const enterpriseDeepLinkNonceRef = useRef(0)
  const [settingsModalOpen, setSettingsModalOpen] = useState(false)
  const [settingsTarget, setSettingsTarget] = useState<SettingsModalProps['target']>({ tab: 'general' })
  const [scheduleEditor, setScheduleEditor] = useState<ScheduleEditorInput | null>(null)
  const [scheduleBadge, setScheduleBadge] = useState<{ spaceKey: string; unread: number }>()
  const [scheduleJump, setScheduleJump] = useState<{ spaceKey: string; id: string }>()
  const [searchCurrent, setSearchCurrent] = useState(false)
  const [jumpMessage, setJumpMessage] = useState<{sessionId: string; messageId: string} | null>(null)
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [projectModalState, setProjectModalState] = useState<{
    open: boolean
    project: Project | null
  }>({ open: false, project: null })

  // Right Inspector Drawer (collapsed by default!)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('files')
  const [standardInspectorWidth, setStandardInspectorWidth] = useState<number>(() =>
    readStoredInspectorWidth(INSPECTOR_STD_WIDTH_KEY, 356)
  )
  const [subagentsInspectorWidth, setSubagentsInspectorWidth] = useState<number>(() =>
    readStoredInspectorWidth(INSPECTOR_SUBAGENTS_WIDTH_KEY, 500)
  )
  const [browserInspectorWidth, setBrowserInspectorWidth] = useState<number>(() =>
    readStoredInspectorWidth(INSPECTOR_BROWSER_WIDTH_KEY, 540)
  )
  const [browserState, setBrowserState] = useState<BrowserStateSnapshot>(INITIAL_BROWSER_STATE)
  const [browserAiNow, setBrowserAiNow] = useState(() => Date.now())
  const [computerActiveControl, setComputerActiveControl] = useState<ComputerActiveControl | null>(null)
  const [composerAppend, setComposerAppend] = useState<ComposerAppendPayload | null>(null)
  const [chatLightboxOpen, setChatLightboxOpen] = useState(false)

  // Provider Quota Telemetry & Popover + Multi-Account State
  const [quotaState, setQuotaState] = useState<QuotaSummaryState | null>(null)
  const [accountsState, setAccountsState] = useState<AgentAccountsState | null>(null)
  const [switchingAccountFor, setSwitchingAccountFor] = useState<
    Partial<Record<AgentProvider, boolean>>
  >({})
  const [quotaPopoverOpen, setQuotaPopoverOpen] = useState(false)
  const [quotaRefreshing, setQuotaRefreshing] = useState<
    Partial<Record<AgentKind | 'all', boolean>>
  >({})
  const quotaTriggerRef = useRef<HTMLButtonElement | null>(null)

  const activeInspectorWidth =
    inspectorTab === 'browser'
      ? browserInspectorWidth
      : inspectorTab === 'subagents'
        ? subagentsInspectorWidth
        : standardInspectorWidth

  const handleInspectorWidthChange = useCallback(
    (nextWidth: number) => {
      const clamped = Math.max(340, Math.round(nextWidth))
      if (inspectorTab === 'browser') {
        setBrowserInspectorWidth(clamped)
        try {
          window.localStorage.setItem(INSPECTOR_BROWSER_WIDTH_KEY, String(clamped))
        } catch {
          // ignore
        }
      } else if (inspectorTab === 'subagents') {
        setSubagentsInspectorWidth(clamped)
        try {
          window.localStorage.setItem(INSPECTOR_SUBAGENTS_WIDTH_KEY, String(clamped))
        } catch {
          // ignore
        }
      } else {
        setStandardInspectorWidth(clamped)
        try {
          window.localStorage.setItem(INSPECTOR_STD_WIDTH_KEY, String(clamped))
        } catch {
          // ignore
        }
      }
    },
    [inspectorTab]
  )

  const [focusedDiffFile, setFocusedDiffFile] = useState<string | null>(null)

  // Projects & Local Agent Sessions
  const [spaceState, setSpaceState] = useState<TboatSpaceState | null>(null)
  const [migrationModalOpen, setMigrationModalOpen] = useState(false)
  const lastActiveSpaceKeyRef = useRef<string | null>(null)
  const loadedDataSpaceKeyRef = useRef<string | null>(null)
  const spaceReloadSeqRef = useRef(0)
  const promptedSpaceKeyRef = useRef<string | null>(null)
  const [activeSpaceProjects, setProjects] = useState<Project[]>([])
  const [sessions, setSessions] = useState<LocalSessionSummary[]>([])
  const [forkDialog, setForkDialog] = useState<{ source: LocalSessionSummary; upTo?: string } | null>(null)
  const [peerSource, setPeerSource] = useState<LocalSession | null>(null)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [activeSession, setActiveSession] = useState<LocalSession | null>(null)
  const activeSessionRef = useRef<LocalSession | null>(null)
  activeSessionRef.current = activeSession
  const [subagentSessionsById, setSubagentSessionsById] = useState<Record<string, LocalSession>>({})
  const subagentSessionsRef = useRef<Record<string, LocalSession>>({})
  subagentSessionsRef.current = subagentSessionsById
  const pendingChildHydrationsRef = useRef<Set<string>>(new Set())
  const dirtyChildHydrationsRef = useRef<Set<string>>(new Set())
  const pendingNativeTraceRef = useRef<Set<string>>(new Set())
  const attemptedNativeTraceRef = useRef<Set<string>>(new Set())
  const [subagentSelection, setSubagentSelection] = useState<{
    sessionId: string
    latestMessageId: string
    messageId: string
    agentId: string
  } | null>(null)
  const chatScrollPositions = useRef(new Map<string, number>())
  const [restoredComposer, setRestoredComposer] = useState<RestoredComposerPayload | null>(null)
  const activeSessionIdRef = useRef<string | null>(null)
  activeSessionIdRef.current = activeSessionId
  const settingsRef = useRef<AppSettings>(settings)
  settingsRef.current = settings
  const sessionsRef = useRef<LocalSessionSummary[]>(sessions)
  sessionsRef.current = sessions
  const unreadBadgeRef = useRef<number>(0)
  const isEnterpriseSpaceRef = useRef<boolean>(false)
  const unreadNotificationCountRef = useRef<number>(0)

  // Clear local agent Dock badge whenever the window regains focus (never clobber unread enterprise badge)
  useEffect(() => {
    const onFocus = () => {
      if (unreadBadgeRef.current > 0) {
        unreadBadgeRef.current = 0
        if (!(isEnterpriseSpaceRef.current && unreadNotificationCountRef.current > 0)) {
          void window.tboat?.app?.setBadgeCount?.(0)
        }
      }
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  // Enterprise State
  const [authState, setAuthState] = useState<TboatAuthState | null>(null)
  const isEnterpriseSpace = Boolean(authState?.authenticated && spaceState?.activeKind === 'enterprise')
  const canMoveToEnterprise = spaceState?.activeKind === 'personal' &&
    spaceState.enterpriseAvailable && authState?.authenticated
  isEnterpriseSpaceRef.current = isEnterpriseSpace
  const activeView = isEnterpriseSpace || selectedView === 'schedules' || selectedView === 'knowledge' ? selectedView : 'chat'
  const [connectorStatus, setConnectorStatus] = useState<TboatConnectorStatus | null>(null)
  const [syncedSkills, setSyncedSkills] = useState<TboatSyncedSkillsSummary | null>(null)
  const [pendingDraftCount, setPendingDraftCount] = useState(0)
  const [retryingEnterpriseConnection, setRetryingEnterpriseConnection] = useState(false)
  const [desktopUpdateStatus, setDesktopUpdateStatus] = useState<TboatDesktopUpdateStatus | null>(null)

  // Requirement-Driven Collaboration & Dual-Channel Notification State
  const [sprintDepartments, setSprintDepartments] = useState<SprintDepartment[]>([])
  const [sprints, setSprints] = useState<Sprint[]>([])
  const [activeSprint, setActiveSprint] = useState<Sprint | null>(null)
  const [requirements, setRequirements] = useState<Requirement[]>([])
  const [myRequirements, setMyRequirements] = useState<Requirement[]>([])
  const [teamMembers, setTeamMembers] = useState<ServerTeamMember[]>([])
  const [notifications, setNotifications] = useState<RequirementNotification[]>([])
  const [syncUnreadNotifications, setSyncUnreadNotifications] = useState<
    RequirementNotification[]
  >([])
  const [unreadNotificationCount, setUnreadNotificationCount] = useState(0)
  unreadNotificationCountRef.current = unreadNotificationCount
  const [mentionAlerts, setMentionAlerts] = useState<MentionAlertItem[]>([])
  const [recentUnreadMentionIdsByReqId, setRecentUnreadMentionIdsByReqId] = useState<
    Record<string, string[]>
  >({})
  const alertedMentionKeysRef = useRef<Map<string, number>>(new Map())
  const dismissedMentionNotificationIdsRef = useRef<Set<string>>(new Set())
  const surfacedOfflineMentionIdsRef = useRef<Set<string>>(new Set())
  const markingNotifReadRef = useRef<Set<string>>(new Set())
  const catchingUpGroupReqIdsRef = useRef<Set<string>>(new Set())
  const loadRequirementGroupContextRef = useRef<
    ((reqId: string, opts?: { silent?: boolean }) => Promise<RequirementGroupContextResponse | null>) | null
  >(null)
  const [notificationStatus, setNotificationStatus] = useState<EnterpriseNotificationStatus | null>(
    null
  )
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const [syncingRequirements, setSyncingRequirements] = useState(false)
  const [stageProjectBindings, setStageProjectBindings] = useState<
    Record<string, StageProjectBinding>
  >({})
  const [stageProjectSuggestions, setStageProjectSuggestions] = useState<
    Record<string, StageProjectSuggestion>
  >({})
  const [stageNoteCompacting, setStageNoteCompacting] = useState(false)
  const [activeRequirementId, setActiveRequirementId] = useState<string | null>(null)
  const [activeRequirementStageId, setActiveRequirementStageId] = useState<string | null>(null)
  const [requirementStageContext, setRequirementStageContext] =
    useState<RequirementStageContextResponse | null>(null)
  const [ensuringWorktree, setEnsuringWorktree] = useState(false)
  const [startingStageId, setStartingStageId] = useState<string | null>(null)
  const [boardInitialReqId, setBoardInitialReqId] = useState<string | null>(null)
  const [handoffTarget, setHandoffTarget] = useState<{ requirementId: string; stageId: string } | null>(null)
  const [dispatchModalOpen, setDispatchModalOpen] = useState(false)
  const [dispatchModalKind, setDispatchModalKind] = useState<StageDispatchKind>('task_dispatch')
  const [promoteModalOpen, setPromoteModalOpen] = useState(false)
  const [reqFloatingOpenById, setReqFloatingOpenById] = useState<Record<string, boolean>>({})
  const [workflowConfirmQueue, setWorkflowConfirmQueue] = useState<
    RequirementWorkflowConfirmRequest[]
  >([])

  // Requirement Mandatory Group Chat, Bot, Private Mention Triage & New Session Modal State
  const [activeReqTabByReqId, setActiveReqTabByReqId] = useState<
    Record<string, { kind: 'group_chat' } | { kind: 'session'; sessionId: string }>
  >({})
  const [reqGroupContextByReqId, setReqGroupContextByReqId] = useState<
    Record<string, RequirementGroupContextResponse>
  >({})
  const reqGroupContextByReqIdRef = useRef(reqGroupContextByReqId)
  reqGroupContextByReqIdRef.current = reqGroupContextByReqId
  const [reqGroupLoading, setReqGroupLoading] = useState(false)
  const groupScrollPositions = useRef(new Map<string, GroupChatScrollPosition>())
  const [reqGroupBotRunningByReqId, setReqGroupBotRunningByReqId] = useState<
    Record<string, boolean>
  >({})
  const [botSessionByReqId, setBotSessionByReqId] = useState<
    Record<string, RequirementBotSessionSnapshot>
  >({})
  const [botLiveBlocksByReqId, setBotLiveBlocksByReqId] = useState<
    Record<string, LocalMessageBlock[]>
  >({})
  const [botPendingApprovalByReqId, setBotPendingApprovalByReqId] = useState<
    Record<string, ApprovalBlock | null>
  >({})
  const [botPendingQuestionByReqId, setBotPendingQuestionByReqId] = useState<
    Record<string, AskQuestionBlock | null>
  >({})
  const botSessionIdToReqIdRef = useRef<Map<string, string>>(new Map())
  const [reqGroupHighlightMsgId, setReqGroupHighlightMsgId] = useState<string | null>(null)
  const [reqGroupDraftPrefill, setReqGroupDraftPrefill] = useState<{
    append?: boolean
    nonce: number
    text: string
  } | null>(null)
  const [requirementReads, setRequirementReads] = useRequirementReads(
    isEnterpriseSpace && spaceState && authState?.user?.id
      ? `tboat:requirementReads:${spaceState.activeSpaceKey}:${authState.user.id}`
      : spaceState?.activeKind === 'personal' ? `tboat:requirementReads:${spaceState.activeSpaceKey}` : null
  )
  const { groupReadSeq: reqGroupLastReadSeqByReqId, unreadReplies: unreadRepliesBySessionId } = requirementReads
  const [triageByMessageId, setTriageByMessageId] = useState<Record<string, MentionTriageRecord>>(
    {}
  )
  const resolvedBotActionsRef = useRef<Record<string, BotActionItem>>(
    (() => {
      try {
        const raw = window.localStorage.getItem('tboat:resolvedBotActions')
        if (!raw) return {}
        const parsed = JSON.parse(raw) as unknown
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, BotActionItem>) : {}
      } catch {
        return {}
      }
    })()
  )
  const recordResolvedBotAction = useCallback((messageId: string, item: BotActionItem) => {
    const key = `${messageId}:${item.id}`
    const nextMap: Record<string, BotActionItem> = {
      ...resolvedBotActionsRef.current,
      [key]: item
    }
    const keys = Object.keys(nextMap)
    if (keys.length > 200) {
      for (const oldKey of keys.slice(0, keys.length - 200)) {
        delete nextMap[oldKey]
      }
    }
    resolvedBotActionsRef.current = nextMap
    try {
      window.localStorage.setItem('tboat:resolvedBotActions', JSON.stringify(nextMap))
    } catch {
      // ignore storage errors
    }
  }, [])
  const mergeResolvedBotActionsOnMessage = useCallback(
    <T extends { id: string; botAction?: { actions: BotActionItem[] } | null }>(msg: T): T => {
      if (!msg.botAction?.actions?.length) return msg
      const map = resolvedBotActionsRef.current
      let changed = false
      const nextActions = msg.botAction.actions.map((act) => {
        const resolved = map[`${msg.id}:${act.id}`]
        if (resolved && act.status === 'needs_confirmation') {
          changed = true
          return { ...act, ...resolved }
        }
        return act
      })
      return changed ? { ...msg, botAction: { ...msg.botAction, actions: nextActions } } : msg
    },
    []
  )
  const [rematchInput, setRematchInput] = useState<RecommendSessionProjectInput | null>(null)
  const pendingContinuedStageContextRef = useRef<Map<string, string>>(new Map())
  const [newSessionModalState, setNewSessionModalState] = useState<{
    open: boolean
    requirement: Requirement | null
    initialStageId?: string | null
    initialProjectId?: string | null
    initialTitle?: string | null
    initialPrompt?: string | null
    initialSystemContext?: string | null
    beforeCreate?: () => Promise<void>
  }>({
    open: false,
    requirement: null
  })

  const projectsRef = useRef<Project[]>(activeSpaceProjects)
  projectsRef.current = activeSpaceProjects
  const stageProjectBindingsRef = useRef<Record<string, StageProjectBinding>>(stageProjectBindings)
  stageProjectBindingsRef.current = stageProjectBindings
  const authStateRef = useRef<TboatAuthState | null>(authState)
  authStateRef.current = authState
  const requirementsRef = useRef<Requirement[]>(requirements)
  requirementsRef.current = requirements
  const myRequirementsRef = useRef<Requirement[]>(myRequirements)
  myRequirementsRef.current = myRequirements
  const teamMembersRef = useRef<ServerTeamMember[]>(teamMembers)
  teamMembersRef.current = teamMembers
  const loadedTeamMembersForTeamIdRef = useRef<string | null>(null)
  const activeRequirementIdRef = useRef<string | null>(null)
  const activeRequirementStageIdRef = useRef<string | null>(null)
  const stageContextReqSeqRef = useRef<number>(0)
  const stageFocusSeqRef = useRef(0)
  const lastSessionByStage = useRef(new Map<string, string>())
  const autoMatchedSweepRef = useRef<Set<string>>(new Set())
  const wsRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const wsContextRefreshReqIdRef = useRef<string | null>(null)

  const setActiveRequirementTarget = useCallback(
    (reqId: string | null, stageId: string | null) => {
      if (activeRequirementIdRef.current !== reqId || activeRequirementStageIdRef.current !== stageId) {
        setRequirementStageContext(null)
      }
      stageFocusSeqRef.current += 1
      activeRequirementIdRef.current = reqId
      activeRequirementStageIdRef.current = stageId
      stageContextReqSeqRef.current += 1
      setActiveRequirementId(reqId)
      setActiveRequirementStageId(stageId)
    },
    []
  )

  const setActiveRequirementStageTarget = useCallback((stageId: string | null) => {
    setActiveRequirementTarget(activeRequirementIdRef.current, stageId)
  }, [setActiveRequirementTarget])

  const upsertRequirementInState = useCallback((req: Requirement) => {
    setRequirements((prev) =>
      prev.some((r) => r.id === req.id) ? prev.map((r) => (r.id === req.id ? req : r)) : [req, ...prev]
    )
    const myUid = authStateRef.current?.user?.id ?? null
    const isMine = Boolean(myUid && req.stages.some((s) => isStageAssignedToUser(s, myUid)))
    setMyRequirements((prev) => {
      if (isMine) {
        return prev.some((r) => r.id === req.id)
          ? prev.map((r) => (r.id === req.id ? req : r))
          : [req, ...prev]
      }
      return prev.some((r) => r.id === req.id) ? prev.filter((r) => r.id !== req.id) : prev
    })
  }, [])

  const patchRequirement = async (id: string, patch: UpdateRequirementRequest) => {
    try {
      const { requirement } = await enterpriseApi<{ requirement: Requirement }>(
        'PATCH', `/api/v1/requirements/${encodeURIComponent(id)}`, patch
      )
      if (!requirement) throw new Error(t('req.toast.updateFailed'))
      upsertRequirementInState(requirement)
      if (patch.sprintId !== undefined && patch.departmentId === undefined) {
        const sprint = sprints.find(s => s.id === requirement.sprintId)?.name ?? t('req.board.noSprint')
        toast.push({ kind: 'success', title: t('req.toast.sprintMoved', { code: requirement.code, sprint }) })
      }
      return requirement
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('req.toast.updateFailed'),
        description: err instanceof Error ? err.message : ''
      })
      return null
    }
  }

  const removeRequirementFromState = useCallback(
    (reqId: string) => {
      setRequirements((prev) => prev.filter((r) => r.id !== reqId))
      setMyRequirements((prev) => prev.filter((r) => r.id !== reqId))
      setReqGroupContextByReqId((prev) => {
        if (!(reqId in prev)) return prev
        const next = { ...prev }
        delete next[reqId]
        return next
      })
      groupScrollPositions.current.delete(reqId)
      setActiveReqTabByReqId((prev) => {
        if (!(reqId in prev)) return prev
        const next = { ...prev }
        delete next[reqId]
        return next
      })
      setRequirementReads((prev) => {
        if (!(reqId in prev.groupReadSeq)) return prev
        const groupReadSeq = { ...prev.groupReadSeq }
        delete groupReadSeq[reqId]
        return { ...prev, groupReadSeq }
      })
      setReqFloatingOpenById((prev) => {
        if (!(reqId in prev)) return prev
        const next = { ...prev }
        delete next[reqId]
        return next
      })
      setReqGroupBotRunningByReqId((prev) => {
        if (!(reqId in prev)) return prev
        const next = { ...prev }
        delete next[reqId]
        return next
      })
      setBotSessionByReqId((prev) => {
        if (!(reqId in prev)) return prev
        const removed = prev[reqId]
        if (removed?.sessionId) {
          botSessionIdToReqIdRef.current.delete(removed.sessionId)
        }
        const next = { ...prev }
        delete next[reqId]
        return next
      })
      setBotLiveBlocksByReqId((prev) => {
        if (!(reqId in prev)) return prev
        const next = { ...prev }
        delete next[reqId]
        return next
      })
      setBotPendingApprovalByReqId((prev) => {
        if (!(reqId in prev)) return prev
        const next = { ...prev }
        delete next[reqId]
        return next
      })
      setBotPendingQuestionByReqId((prev) => {
        if (!(reqId in prev)) return prev
        const next = { ...prev }
        delete next[reqId]
        return next
      })
      setTriageByMessageId((prev) => {
        let changed = false
        const next: Record<string, MentionTriageRecord> = {}
        for (const [msgId, rec] of Object.entries(prev)) {
          if (rec.requirementId === reqId) {
            changed = true
            continue
          }
          next[msgId] = rec
        }
        return changed ? next : prev
      })
      if (activeRequirementIdRef.current === reqId) {
        setActiveRequirementTarget(null, null)
        setReqGroupHighlightMsgId(null)
      }
    },
    [setActiveRequirementTarget]
  )

  const fetchAndApplyStageContext = useCallback(
    async (
      reqId: string,
      stageId: string,
      opts?: { clearOnError?: boolean }
    ): Promise<RequirementStageContextResponse | null> => {
      if (activeRequirementIdRef.current !== reqId || activeRequirementStageIdRef.current !== stageId) return null
      const seq = ++stageContextReqSeqRef.current
      try {
        const ctx = await enterpriseApi<RequirementStageContextResponse>(
          'GET',
          `/api/v1/requirements/${encodeURIComponent(reqId)}/stages/${encodeURIComponent(stageId)}/context`
        )
        if (
          activeRequirementIdRef.current === reqId &&
          activeRequirementStageIdRef.current === stageId &&
          stageContextReqSeqRef.current === seq
        ) {
          setRequirementStageContext(ctx)
        }
        return ctx
      } catch {
        if (
          opts?.clearOnError &&
          activeRequirementIdRef.current === reqId &&
          activeRequirementStageIdRef.current === stageId &&
          stageContextReqSeqRef.current === seq
        ) {
          setRequirementStageContext(null)
        }
        return null
      }
    },
    []
  )

  const unreadNotifications = useMemo(() => {
    const byId = new Map<string, RequirementNotification>()
    for (const n of syncUnreadNotifications) {
      if (!n.readAt || isPendingChangeNotification(n)) {
        byId.set(n.id, n)
      }
    }
    for (const n of notifications) {
      if (!n.readAt || isPendingChangeNotification(n)) {
        byId.set(n.id, n)
      } else {
        byId.delete(n.id)
      }
    }
    return Array.from(byId.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }, [syncUnreadNotifications, notifications])

  const unreadNotificationsRef = useRef<RequirementNotification[]>(unreadNotifications)
  unreadNotificationsRef.current = unreadNotifications

  const sidebarCandidateMyRequirements = useMemo(() => {
    const byId = new Map<string, Requirement>()
    for (const r of myRequirements) byId.set(r.id, r)
    for (const r of requirements) byId.set(r.id, r)
    return Array.from(byId.values())
  }, [myRequirements, requirements])

  const activeRequirement = useMemo(
    () =>
      activeRequirementId
        ? requirements.find((r) => r.id === activeRequirementId) ||
          myRequirements.find((r) => r.id === activeRequirementId) ||
          null
        : null,
    [activeRequirementId, requirements, myRequirements]
  )

  const activeRequirementPerspective = useMemo(
    () =>
      activeRequirement
        ? deriveMyRequirementPerspective(
            activeRequirement,
            authState?.user?.id ?? null,
            unreadNotifications
          )
        : null,
    [activeRequirement, authState?.user?.id, unreadNotifications]
  )

  const activeRequirementStage = useMemo(() => {
    if (!activeRequirement) return null
    const sorted = orderStages(activeRequirement.stages)
    const perspective =
      activeRequirementPerspective ??
      deriveMyRequirementPerspective(
        activeRequirement,
        authState?.user?.id ?? null,
        unreadNotifications
      )
    if (activeRequirementStageId) {
      const matched = sorted.find((s) => s.id === activeRequirementStageId)
      if (matched) return matched
    }
    return (
      perspective.primaryStage ||
      sorted.find((s) => s.status === 'active') ||
      sorted.find((s) => s.status === 'pending') ||
      sorted[0] ||
      null
    )
  }, [
    activeRequirement,
    activeRequirementPerspective,
    activeRequirementStageId,
    authState?.user?.id,
    unreadNotifications
  ])

  // The board can deliver any stage while another requirement remains open in chat.
  const handoffRequirement = handoffTarget
    ? sidebarCandidateMyRequirements.find((r) => r.id === handoffTarget.requirementId) ?? null
    : null
  const handoffStage = handoffRequirement?.stages.find((s) => s.id === handoffTarget?.stageId) ?? null
  const handoffModalOpen = Boolean(handoffStage)
  const activeStageDispatchesSummary = useMemo(() => {
    if (!handoffRequirement || !handoffStage) return null
    const handoffMap = new Map<string, StageHandoff>()
    if (
      requirementStageContext &&
      requirementStageContext.requirement?.id === handoffRequirement.id
    ) {
      for (const h of requirementStageContext.allHandoffs ?? []) {
        handoffMap.set(h.id, h)
      }
    }
    for (const h of handoffRequirement.latestHandoffs ?? []) {
      handoffMap.set(h.id, h)
    }
    const originated = Array.from(handoffMap.values())
      .filter(
        (h) =>
          h.fromStageId === handoffStage.id &&
          resolveHandoffKind(h) !== 'stage_complete'
      )
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())

    if (originated.length === 0) return null

    let awaitingReview = 0
    let resolved = 0
    let inProgress = 0
    let pending = 0
    let ignored = 0
    for (const h of originated) {
      const status = h.dispatchStatus ?? 'pending'
      if (status === 'awaiting_review') awaitingReview += 1
      else if (status === 'resolved') resolved += 1
      else if (status === 'in_progress') inProgress += 1
      else if (status === 'ignored') ignored += 1
      else pending += 1
    }

    const countsParts = [
      `resolved: ${resolved}`,
      `in_progress: ${inProgress}`,
      `pending: ${pending}`
    ]
    if (awaitingReview) countsParts.push(`awaiting_review: ${awaitingReview}`)
    if (ignored > 0) countsParts.push(`ignored: ${ignored}`)

    const lines = [
      `Stage "${handoffStage.name}" originated ${originated.length} dispatch/rework record(s) (${countsParts.join(', ')}):`
    ]
    for (const h of originated.slice(0, 8)) {
      const kind = resolveHandoffKind(h)
      const status = h.dispatchStatus ?? 'pending'
      const firstLine =
        h.markdownContent
          .split(/\r?\n/)
          .map((line) => line.replace(/^[\s#>*`-]+/, '').trim())
          .find((line) => line.length > 0) ?? ''
      const snippet =
        firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine || '(no details)'
      lines.push(`- [${kind} | ${status}] -> ${h.toStageName || 'All'}: ${snippet}`)
    }
    if (originated.length > 8) {
      lines.push(`- ... (+${originated.length - 8} more)`)
    }
    return lines.join('\n')
  }, [handoffRequirement, handoffStage, requirementStageContext])

  // Stage actions use the original tab order to choose a default target.
  const requirementTabsByReqId = useMemo(() => {
    const grouped = new Map<string, LocalSessionSummary[]>()
    for (const tab of sessions) {
      if (!tab.requirementId || tab.sessionRole === 'requirement_bot') continue
      const list = grouped.get(tab.requirementId) ?? []
      list.push(tab)
      grouped.set(tab.requirementId, list)
    }
    for (const list of grouped.values()) {
      list.sort((a, b) => (a.tabOrder ?? 9999) - (b.tabOrder ?? 9999) || a.createdAt.localeCompare(b.createdAt))
    }
    return grouped
  }, [sessions])
  const requirementTabs = useMemo(() =>
    (activeRequirementId && requirementTabsByReqId.get(activeRequirementId)) || [],
    [activeRequirementId, requirementTabsByReqId])

  const activeReqTabState = activeRequirement ? activeReqTabByReqId[activeRequirement.id] : undefined
  const activeReqTabKind: 'group_chat' | 'session' =
    activeRequirement && activeReqTabState?.kind === 'session' &&
    activeSession?.requirementId === activeRequirement.id &&
    (!activeSession.requirementStageId || activeSession.requirementStageId === activeRequirementStage?.id)
      ? 'session'
      : 'group_chat'

  const activeReqGroupContext = activeRequirement
    ? reqGroupContextByReqId[activeRequirement.id] ?? null
    : null
  const activeReqGroupSessionId =
    activeReqGroupContext?.groupSession?.id ?? activeRequirement?.groupSessionId ?? null
  const conversationsByReqId = useMemo(() => {
    const conversations = new Map<string, RequirementConversation[]>()
    for (const req of sidebarCandidateMyRequirements) {
      const context = reqGroupContextByReqId[req.id]
      const latest = Math.max(req.groupLatestMessageSeq ?? 0, context?.latestMessageSeq ?? 0)
      const unread = Math.max(0, latest - (reqGroupLastReadSeqByReqId[req.id] ?? 0))
      // A live group can be ahead of the requirement list, or vice versa.
      const lastMessageAt = context?.messages.find(m => m.seq === latest)?.createdAt ??
        (req.groupLatestMessageSeq === latest ? req.groupLatestMessageAt : null) ?? null
      const group: RequirementConversation = {
        kind: 'group_chat',
        latestMessageSeq: latest,
        status: reqGroupBotRunningByReqId[req.id] ? 'running' : 'idle',
        hasPendingPrompt: Boolean(botPendingApprovalByReqId[req.id] || botPendingQuestionByReqId[req.id]),
        unread,
        lastMessageAt
      }
      const sessions = sortSessions(requirementTabsByReqId.get(req.id) ?? [])
      conversations.set(req.id, [group, ...sessions])
    }
    return conversations
  }, [sidebarCandidateMyRequirements, reqGroupContextByReqId, reqGroupLastReadSeqByReqId, requirementTabsByReqId,
    reqGroupBotRunningByReqId, botPendingApprovalByReqId, botPendingQuestionByReqId])

  const markConversationsRead = useCallback((sessionIds: string[], group?: { id: string; seq: number }) => {
    setRequirementReads(prev => {
      const advance = group && group.seq > (prev.groupReadSeq[group.id] ?? 0)
      const clear = sessionIds.some(id => prev.unreadReplies[id])
      if (!advance && !clear) return prev
      const groupReadSeq = advance ? { ...prev.groupReadSeq, [group.id]: group.seq } : prev.groupReadSeq
      const unreadReplies = clear ? { ...prev.unreadReplies } : prev.unreadReplies
      if (clear) for (const id of sessionIds) delete unreadReplies[id]
      return { ...prev, groupReadSeq, unreadReplies }
    })
  }, [setRequirementReads])

  // A session being loaded briefly renders the group pane. Only a selected, visible
  // tab can consume messages, never a background context fetch or a tree expansion.
  const viewingChat = activeView === 'chat' && !settingsModalOpen
  const viewingRequirement = viewingChat && isEnterpriseSpace && activeRequirement
  const visibleGroupId = viewingRequirement && activeReqTabState?.kind === 'group_chat' ? activeRequirement.id : null
  const visibleGroupIdRef = useRef<string | null>(visibleGroupId)
  visibleGroupIdRef.current = visibleGroupId
  const visibleTabId = viewingChat && activeSession && activeSession.id === activeSessionId &&
    activeSession.spaceKey === spaceState?.activeSpaceKey &&
    (viewingRequirement
      ? activeReqTabKind === 'session' && activeReqTabState?.kind === 'session' && activeReqTabState.sessionId === activeSession.id
      : !activeSession.requirementId)
    ? activeSession.id : null
  const visibleTabRef = useRef(visibleTabId)
  visibleTabRef.current = visibleTabId
  const visibleGroupSeq = visibleGroupId ? activeReqGroupContext?.latestMessageSeq : undefined
  const visibleRequirementId = visibleGroupId ?? (visibleTabId ? activeSession?.requirementId : null)

  const { mentionRequirementIds, visibleUpdateIds } = useMemo(() => {
    const set = new Set<string>()
    const visibleUpdateIds: string[] = []
    const myUid = authState?.user?.id ?? null
    for (const n of unreadNotifications) {
      if (!n.requirementId) continue
      if (
        (!n.readAt || isPendingChangeNotification(n)) &&
        (n.kind === 'group_mention' ||
          n.kind === 'stage_rework' ||
          n.kind === 'task_dispatched' ||
          n.kind === 'contract_change' ||
          n.kind === 'handoff_received')
      ) {
        set.add(n.requirementId)
      } else if (!n.readAt && n.requirementId === visibleRequirementId) {
        // The bell belongs to the requirement. Group mentions and workflow alerts have their own read paths.
        visibleUpdateIds.push(n.id)
      }
    }
    for (const rec of Object.values(triageByMessageId)) {
      if (
        myUid &&
        rec.userId === myUid &&
        FORMAL_WORKFLOW_TRIAGE_CARD_KINDS.has(rec.cardKind) &&
        rec.status !== 'dismissed' &&
        rec.executedActionIds.length === 0
      ) {
        set.add(rec.requirementId)
      }
    }
    return { mentionRequirementIds: set, visibleUpdateIds }
  }, [unreadNotifications, triageByMessageId, authState?.user?.id, visibleRequirementId])

  const hasUnreadMention = useMemo(
    () => unreadNotifications.some((n) => !n.readAt && n.kind === 'group_mention'),
    [unreadNotifications]
  )

  const activeReqGroupHasMentionAlert = Boolean(
    activeRequirement &&
      activeReqTabKind !== 'group_chat' &&
      mentionRequirementIds.has(activeRequirement.id)
  )

  const activeRequirementFloatingOpen = Boolean(
    !inspectorOpen && activeRequirement && reqFloatingOpenById[activeRequirement.id]
  )

  const handleRequirementFloatingOpenChange = useCallback((nextOpen: boolean) => {
    const reqId = activeRequirementIdRef.current
    if (!reqId) return
    if (nextOpen) setInspectorOpen(false)
    setReqFloatingOpenById((prev) =>
      prev[reqId] === nextOpen ? prev : { ...prev, [reqId]: nextOpen }
    )
  }, [])

  // The detail view and the tool drawer share the right side of the conversation.
  useEffect(() => {
    if (inspectorOpen && activeRequirement) handleRequirementFloatingOpenChange(false)
  }, [inspectorOpen, activeRequirement?.id, handleRequirementFloatingOpenChange])

  const toggleInspectorPanel = useCallback(() => {
    if (activeRequirementFloatingOpen) handleRequirementFloatingOpenChange(false)
    else setInspectorOpen(prev => !prev)
  }, [activeRequirementFloatingOpen, handleRequirementFloatingOpenChange])

  const unreadRequirementIds = useMemo(() => {
    const set = new Set<string>()
    for (const n of unreadNotifications) {
      if (!n.readAt && n.requirementId) set.add(n.requirementId)
    }
    return set
  }, [unreadNotifications])

  const activeRequirementStageBinding = activeRequirementStage
    ? stageProjectBindings[activeRequirementStage.id]
    : undefined
  const activeRequirementStageSuggestion =
    activeRequirement && activeRequirementStage
      ? (() => {
          const s = stageProjectSuggestions[activeRequirementStage.id]
          return s && s.requirementId === activeRequirement.id ? s : null
        })()
      : null

  const requirementTab = activeRequirement && activeReqTabKind === 'session' ? activeSession : null
  const requirementProjectIds = requirementTab
    ? projectMounts(requirementTab).map(m => m.projectId) : boundProjectIds(activeRequirementStageBinding)
  const projectSelectionLocked = Boolean(requirementTab && (requirementTab.personalWorktree ||
    requirementTab.peerTask || requirementTab.status === 'running' || requirementTab.status === 'waiting_approval' ||
    requirementTab.queuedMessages.length))

  const activeProject = useMemo(() => {
    const session = activeRequirement ? requirementTab : activeSession
    // A tab owns its working directory. The stage binding is the default for future tabs.
    const projectId = session ? session.projectId : activeRequirementStageBinding?.localProjectId
    if (projectId) return activeSpaceProjects.find(p => p.id === projectId && !p.archived) ?? null
    if (!session?.workspacePath) return null
    const workspace = session.workspacePath.replace(/\\/g, '/').replace(/\/+$/, '')
    const matches = activeSpaceProjects.filter(p => {
      const folder = p.folderPath?.replace(/\\/g, '/').replace(/\/+$/, '')
      return !p.archived && folder && (workspace === folder || workspace.startsWith(folder + '/'))
    })
    return matches.length === 1 ? matches[0] : null
  }, [activeRequirement, requirementTab, activeSession, activeRequirementStageBinding, activeSpaceProjects])

  const inGroupChat = activeRequirement && activeReqTabKind === 'group_chat'
  const activeBot = inGroupChat ? botSessionByReqId[activeRequirement.id] : null
  const capabilitySessionId = inGroupChat ? activeBot?.sessionId ?? null : activeSessionId
  const capabilityCwd = inGroupChat
    ? activeBot?.workspacePath ?? null
    : activeSession?.workspacePath ?? activeProject?.folderPath ?? null
  const spaceKey = spaceState?.activeSpaceKey
  useEffect(() => { setScheduleEditor(null) }, [spaceKey])
  const sessionPending = !inGroupChat && (
    (activeSession?.id ?? null) !== activeSessionId ||
    (activeSession?.spaceKey && activeSession.spaceKey !== spaceKey)
  )
  // The group chat keeps the last agent tab loaded. Inspect only the visible session.
  const inspectorSession = activeSession && !sessionPending && !inGroupChat &&
    activeSession.spaceKey === spaceKey && !activeSession.groupSessionId && activeSession.sessionRole !== 'requirement_bot' &&
    (!activeRequirement || (activeReqTabState?.kind === 'session' && activeReqTabState.sessionId === activeSession.id))
    ? activeSession : null
  const capabilityScope = useMemo(
    () => !spaceKey || sessionPending ? null : { spaceKey, sessionId: capabilitySessionId, cwd: capabilityCwd },
    [spaceKey, sessionPending, capabilitySessionId, capabilityCwd, spaceState?.codexHomeDir, spaceState?.agyGeminiDir]
  )
  const capabilityScopeRef = useRef(capabilityScope)
  capabilityScopeRef.current = capabilityScope
  const capabilityRequest = useRef(0)
  const [loadedCapabilities, setLoadedCapabilities] = useState<{
    scope: NonNullable<typeof capabilityScope>
    data: Record<AgentKind, AgentCapabilitiesSnapshot>
  } | null>(null)
  const capabilities: Partial<Record<AgentKind, AgentCapabilitiesSnapshot>> =
    loadedCapabilities?.scope === capabilityScope ? loadedCapabilities.data : {}

  // Only the settings overview combines agents. Each composer uses its own native snapshot.
  const availableSkills = useMemo(() => {
    const unique = new Map<string, AvailableSkillItem>()
    for (const snapshot of Object.values(capabilities)) {
      for (const skill of snapshot?.skills ?? []) unique.set(`${skill.source}:${skill.slug}`, skill)
    }
    return Array.from(unique.values())
  }, [capabilities])

  const resolveDefaultAgent = useCallback((): AgentKind => {
    const enabledMap = settings.enabledAgents ?? { codex: true, antigravity: true }
    const isEnabled = (k: AgentKind) => agentEnabled(enabledMap, k)
    const isInstalled = (k: AgentKind) =>
      providers.find((p) => p.id === k)?.installed ??
      Boolean(detectedAgents.find((a) => a.kind === k)?.available)

    const preferred = settings.defaultAgentType || 'codex'
    const order = [preferred, ...configuredAgents(enabledMap).filter(kind => kind !== preferred)]
    return order.find(kind => isEnabled(kind) && isInstalled(kind)) ?? order.find(isEnabled) ?? preferred
  }, [settings.defaultAgentType, settings.enabledAgents, detectedAgents, providers])

  const resolveDefaultModel = useCallback(
    (agent: AgentKind): string | null => {
      return (
        settings.defaultModelByAgent?.[agent] ||
        modelCatalog[agent]?.defaultModelId ||
        modelCatalog[agent]?.models[0]?.id ||
        null
      )
    },
    [settings.defaultModelByAgent, modelCatalog]
  )

  const resolveDefaultEffort = useCallback(
    (agent: AgentKind, modelId: string | null): ReasoningEffort | null => {
      const cat = modelCatalog[agent]
      const m = cat?.models.find((x) => x.id === modelId) || cat?.models[0]
      if (!m || m.efforts.length === 0) return null
      const pref = settings.defaultEffortByAgent?.[agent]
      if (pref && m.efforts.includes(pref)) return pref
      return defaultModelEffort(m)
    },
    [settings.defaultEffortByAgent, modelCatalog]
  )

  const refreshProjects = useCallback(async () => {
    if (!window.tboat?.projects) return []
    const seq = spaceReloadSeqRef.current
    const activeKey = lastActiveSpaceKeyRef.current
    const raw = await window.tboat.projects.list(activeKey ?? undefined)
    if (seq !== spaceReloadSeqRef.current) return projectsRef.current
    const list = activeKey ? raw.filter((p) => !p.spaceKey || p.spaceKey === activeKey) : raw
    if (activeKey) loadedDataSpaceKeyRef.current = activeKey
    projectsRef.current = list
    setProjects(list)
    return list
  }, [])

  const refreshSessions = useCallback(async () => {
    if (!window.tboat?.agent) return []
    const seq = spaceReloadSeqRef.current
    const activeKey = lastActiveSpaceKeyRef.current
    const raw = await window.tboat.agent.listSessions()
    if (seq !== spaceReloadSeqRef.current) return sessionsRef.current
    const list = activeKey ? raw.filter((s) => !s.spaceKey || s.spaceKey === activeKey) : raw
    setSessions(list)
    return list
  }, [])

  const refreshProviders = useCallback(
    async (opts?: { agentType?: AgentKind; probeAuth?: boolean; forceRefresh?: boolean }) => {
      if (!window.tboat?.providers) return []
      try {
        const list = opts?.forceRefresh
          ? await window.tboat.providers.refresh({
              agentType: opts.agentType,
              probeAuth: opts.probeAuth ?? true,
              refresh: true
            })
          : await window.tboat.providers.list({
              agentType: opts?.agentType,
              probeAuth: opts?.probeAuth ?? true,
              refresh: false
            })
        if (Array.isArray(list) && list.length > 0) {
          setProviders(list)
        }
        return list || []
      } catch {
        return []
      }
    },
    []
  )

  const refreshCatalog = useCallback(async (refresh = false, agentType?: AgentKind, silent = false) => {
    if (!window.tboat?.agent?.getModelCatalog) return false
    const space = spaceReloadSeqRef.current
    try {
      const catalog = await window.tboat.agent.getModelCatalog(refresh ? { refresh, agentType } : undefined)
      if (space !== spaceReloadSeqRef.current) return false
      if (agentType) {
        setModelCatalog(previous => ({ ...previous, [agentType]: catalog[agentType] }))
      } else {
        setModelCatalog(catalog)
      }
      if (!Object.values(catalog).some(entry => entry.refreshError)) return true
    } catch {
      // A failed targeted refresh leaves the current selection and list intact.
    }
    if (refresh && !silent) toast.push({ kind: 'error', title: t('settings.modal.catalogFailed') })
    return false
  }, [toast, t])

  const refreshCapabilities = useCallback(async (refresh = false) => {
    const scope = capabilityScopeRef.current
    if (!scope || !window.tboat?.agent?.getCapabilities) return
    const request = ++capabilityRequest.current
    try {
      const data = await window.tboat.agent.getCapabilities({ cwd: scope.cwd ?? undefined, refresh })
      if (scope === capabilityScopeRef.current && request === capabilityRequest.current) {
        setLoadedCapabilities({ scope, data })
      }
    } catch {
      // CLI unavailable
    }
  }, [])

  // Restoring a conversation must select the same requirement and stage as clicking it.
  const selectSessionContext = useCallback((tab: Pick<LocalSessionSummary, 'id' | 'requirementId' | 'requirementStageId'> | null) => {
    const reqId = tab?.requirementId
    setActiveRequirementTarget(reqId ?? null, tab?.requirementStageId ?? null)
    if (!reqId || !tab) return
    setActiveReqTabByReqId(prev => ({ ...prev, [reqId]: { kind: 'session', sessionId: tab.id } }))
    setReqGroupHighlightMsgId(null)
    if (tab.requirementStageId) void fetchAndApplyStageContext(reqId, tab.requirementStageId)
  }, [setActiveRequirementTarget, fetchAndApplyStageContext])

  const loadSessionById = useCallback(async (id: string, mode: 'select' | 'refresh', messageId?: string) => {
    if (!window.tboat?.agent) return null
    // Keep the current conversation intact until its replacement is ready.
    // A background refresh must not supersede a pending selection.
    const request = mode === 'select' ? ++stageFocusSeqRef.current : null
    const space = lastActiveSpaceKeyRef.current
    const full = await window.tboat.agent.getSession(id)
    if (!full || space !== lastActiveSpaceKeyRef.current) return null
    if (mode === 'select') {
      if (request !== stageFocusSeqRef.current) return null
      selectSessionContext(full)
      activeSessionIdRef.current = id
      setActiveSessionId(id)
      if (messageId) setJumpMessage({ sessionId: id, messageId })
    } else if (activeSessionIdRef.current !== id) {
      return null
    }
    if (full.requirementStageId) lastSessionByStage.current.set(full.requirementStageId, id)
    setActiveSession(full)
    return full
  }, [selectSessionContext])

  const hydrateSubagentSession = useCallback(async (childSessionId: string) => {
    if (!childSessionId || !window.tboat?.agent?.getSession) return
    if (pendingChildHydrationsRef.current.has(childSessionId)) {
      dirtyChildHydrationsRef.current.add(childSessionId)
      return
    }
    pendingChildHydrationsRef.current.add(childSessionId)
    const expectedParentId = activeSessionIdRef.current
    try {
      let latest: LocalSession | null = null
      for (let attempt = 0; attempt < 5; attempt += 1) {
        dirtyChildHydrationsRef.current.delete(childSessionId)
        const child = await window.tboat.agent.getSession(childSessionId)
        if (child) latest = child
        if (
          !expectedParentId ||
          activeSessionIdRef.current !== expectedParentId ||
          !dirtyChildHydrationsRef.current.has(childSessionId)
        ) {
          break
        }
      }
      if (
        latest &&
        latest.sessionRole === 'subagent' &&
        expectedParentId &&
        activeSessionIdRef.current === expectedParentId &&
        (!latest.subagentMeta?.parentSessionId ||
          latest.subagentMeta.parentSessionId === expectedParentId ||
          isDescendantOfSession(latest, expectedParentId, subagentSessionsRef.current))
      ) {
        setSubagentSessionsById((prev) => {
          const merged = pickFresherSubagentSession(prev[latest!.id], latest!)
          const next = { ...prev, [latest!.id]: merged }
          subagentSessionsRef.current = next
          return next
        })
      }
    } catch {
      // silent
    } finally {
      pendingChildHydrationsRef.current.delete(childSessionId)
      dirtyChildHydrationsRef.current.delete(childSessionId)
    }
  }, [])

  useEffect(() => {
    setSubagentSelection(null)
    subagentSessionsRef.current = {}
    setSubagentSessionsById({})
    pendingChildHydrationsRef.current.clear()
    dirtyChildHydrationsRef.current.clear()
    pendingNativeTraceRef.current.clear()
    attemptedNativeTraceRef.current.clear()
    if (!activeSessionId || !window.tboat?.agent?.listSubagentSessions) return
    let cancelled = false
    void window.tboat.agent
      .listSubagentSessions(activeSessionId)
      .then((children) => {
        if (cancelled || activeSessionIdRef.current !== activeSessionId || !Array.isArray(children)) return
        const loadedIds = new Set<string>()
        const missingGrandchildren = new Set<string>()
        setSubagentSessionsById((prev) => {
          const next: Record<string, LocalSession> = { ...prev }
          for (const child of children) {
            if (child.sessionRole !== 'subagent') continue
            loadedIds.add(child.id)
            next[child.id] = pickFresherSubagentSession(prev[child.id], child)
          }
          subagentSessionsRef.current = next
          return next
        })
        for (const child of children) {
          if (child.sessionRole !== 'subagent') continue
          for (const msg of child.messages) {
            for (const nested of msg.subagents ?? []) {
              if (nested.source === 'tboat' && nested.childSessionId && !loadedIds.has(nested.childSessionId)) {
                missingGrandchildren.add(nested.childSessionId)
              }
            }
          }
        }
        for (const grandchildId of missingGrandchildren) {
          if (!subagentSessionsRef.current[grandchildId]) {
            void hydrateSubagentSession(grandchildId)
          }
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [activeSessionId, hydrateSubagentSession])

  const refreshAutoMemories = useCallback(async () => {
    if (!window.tboat?.enterprise) return
    try {
      const autoMems = await window.tboat.enterprise.getRecentAutoMemories?.().catch(() => [])
      if (Array.isArray(autoMems)) setRecentAutoMemories(autoMems)
    } catch {
      // silent
    }
  }, [])

  useEffect(() => {
    if (isEnterpriseSpace) void refreshAutoMemories()
  }, [isEnterpriseSpace, spaceKey, refreshAutoMemories])

  const buildProjectsSignature = useCallback((list: Project[]): string => {
    return list
      .filter((p) => !p.archived)
      .map((p) => `${p.id}:${p.updatedAt}:${p.folderPath ?? ''}`)
      .sort()
      .join('|')
  }, [])

  const buildMatcherStageExtras = useCallback(
    (
      req: Requirement,
      stage: RequirementStage,
      incomingHandoffsOverride?: StageHandoff[]
    ): {
      upstreamHandoffMarkdown: string | undefined
      handoffGitRefs: MatchHandoffGitRef[]
      siblingStageBindings: MatchSiblingStageBinding[]
    } => {
      const incoming =
        incomingHandoffsOverride ??
        (req.latestHandoffs ?? []).filter((h) => isHandoffForStage(h, stage, req.stages))
      const stageNameById = new Map(req.stages.map((s) => [s.id, s.name]))
      const upstreamHandoffMarkdown =
        incoming
          .map((h) => h.markdownContent)
          .filter(Boolean)
          .join('\n\n') || undefined
      const handoffGitRefs: MatchHandoffGitRef[] = incoming.flatMap((h) =>
        (h.gitRefs ?? []).map((ref) => ({
          branch: ref.branch ?? null,
          commitSha: ref.commitSha ?? null,
          gitRemote: ref.gitRemote ?? null,
          changedFiles: ref.changedFiles ?? [],
          fromStageName: h.fromStageName || stageNameById.get(h.fromStageId) || null
        }))
      )
      const stageAssignees = new Set(getStageAssigneeIds(stage))
      const bindingsMap = stageProjectBindingsRef.current
      const siblingStageBindings: MatchSiblingStageBinding[] = []
      for (const other of req.stages) {
        if (other.id === stage.id) continue
        const b = bindingsMap[other.id]
        if (!b || b.requirementId !== req.id || !b.localProjectId) continue
        const otherAssignees = getStageAssigneeIds(other)
        const sameAssignee =
          stageAssignees.size === 0 ||
          otherAssignees.length === 0 ||
          otherAssignees.some((uid) => stageAssignees.has(uid))
        if (!sameAssignee) continue
        siblingStageBindings.push({
          stageId: other.id,
          stageName: other.name,
          localProjectId: b.localProjectId,
          source: b.source
        })
      }
      return { upstreamHandoffMarkdown, handoffGitRefs, siblingStageBindings }
    },
    []
  )

  const runAutoMatchForStage = useCallback(
    async (
      req: Requirement,
      stage: RequirementStage,
      opts?: {
        upstreamHandoffMarkdown?: string
        handoffGitRefs?: MatchHandoffGitRef[]
        silent?: boolean
        onDemand?: boolean
      }
    ): Promise<AutoMatchAndEnsureResult | null> => {
      const currentSpaceKey = lastActiveSpaceKeyRef.current
      if (
        currentSpaceKey === 'personal' ||
        !window.tboat?.worktrees?.autoMatchAndEnsure ||
        req.canceledAt ||
        req.archivedAt ||
        (stage.status !== 'active' && stage.status !== 'pending')
      ) {
        return null
      }
      const myUid = authStateRef.current?.user?.id
      if (!opts?.onDemand) {
        if (!isStageAssignedToUser(stage, myUid)) return null
      }
      // Existing tabs with an already-bound project/workspace must not be disturbed.
      // Unbound sessions (projectId === null && !workspacePath) DO remain eligible for auto-match!
      const stageDevSessions = sessionsRef.current.filter(
        (s) =>
          s.requirementId === req.id &&
          s.requirementStageId === stage.id &&
          s.sessionRole !== 'requirement_bot'
      )
      if (stageDevSessions.some((s) => Boolean(s.projectId || s.workspacePath))) {
        return null
      }
      const extras = buildMatcherStageExtras(req, stage)
      const deferWorktree = stage.status === 'pending' && stageDevSessions.length === 0
      if (!opts?.silent) setEnsuringWorktree(true)
      try {
        const res = await window.tboat.worktrees.autoMatchAndEnsure({
          requirementId: req.id,
          requirementCode: req.code,
          requirementTitle: req.title,
          requirementUpdatedAt: req.updatedAt,
          prdContent: req.prdContent,
          stageId: stage.id,
          stageName: stage.name,
          groupSessionId: req.groupSessionId,
          spaceKey: currentSpaceKey,
          deferWorktree,
          upstreamHandoffMarkdown: opts?.upstreamHandoffMarkdown ?? extras.upstreamHandoffMarkdown,
          handoffGitRefs: opts?.handoffGitRefs ?? extras.handoffGitRefs,
          siblingStageBindings: extras.siblingStageBindings
        })
        const binding = res.binding
        if (binding) {
          setStageProjectBindings((prev) =>
            prev[stage.id]?.updatedAt > binding.updatedAt ? prev : { ...prev, [stage.id]: binding }
          )
          setStageProjectSuggestions((prev) => {
            if (!(stage.id in prev)) return prev
            const next = { ...prev }
            delete next[stage.id]
            return next
          })
          // If auto-match succeeded for an existing idle unbound stage session, mount cleanly without overwriting auto source.
          if (res.matched && res.projectId && res.source === 'auto' && window.tboat?.agent?.updateSession) {
            const matchedProj = projectsRef.current.find((p) => p.id === res.projectId && !p.archived)
            const targetWorkspace = res.worktree?.worktreePath ?? matchedProj?.folderPath ?? null
            if (targetWorkspace) {
              const unboundIdle = stageDevSessions.filter(
                (s) =>
                  !s.projectId &&
                  !s.workspacePath &&
                  s.status !== 'running' &&
                  s.status !== 'waiting_approval' &&
                  !s.queuedCount
              )
              for (const s of unboundIdle) {
                const updatedSession = await window.tboat.agent
                  .updateSession(s.id, {
                    projectId: res.projectId,
                    workspacePath: targetWorkspace,
                    worktreePath: res.worktree?.isGitWorktree ? res.worktree.worktreePath : null,
                    worktreeBranch: res.worktree?.isGitWorktree ? res.worktree.branch : null
                  })
                  .catch(() => null)
                if (updatedSession) {
                  setSessions((prev) =>
                    prev.map((item) =>
                      item.id === s.id
                        ? {
                            ...item,
                            projectId: updatedSession.projectId,
                            workspacePath: updatedSession.workspacePath,
                            worktreePath: updatedSession.worktreePath ?? null,
                            worktreeBranch: updatedSession.worktreeBranch ?? null
                          }
                        : item
                    )
                  )
                  setActiveSession((prev) => (prev?.id === s.id ? updatedSession : prev))
                }
              }
            }
          }
        } else if (res.suggestion) {
          setStageProjectSuggestions((prev) => ({ ...prev, [stage.id]: res.suggestion! }))
        }
        if (!opts?.silent && res.matched && res.source === 'auto' && res.projectName && res.worktree?.created) {
          toast.push({
            kind: 'success',
            title: t('req.workbench.autoMountedToast', { project: res.projectName }),
            description: [res.worktree.branch, res.reason].filter(Boolean).join(' · ')
          })
        }
        return res
      } catch (error) {
        if (!opts?.silent) toast.push({ kind: 'error', title: t('req.worktree.createFailed'), description: String(error) })
        return null
      } finally {
        if (!opts?.silent) setEnsuringWorktree(false)
      }
    },
    [buildMatcherStageExtras, toast, t]
  )

  const sweepAutoMatchForActiveRequirements = useCallback(
    async (reqsList: Requirement[], myUid: string | null | undefined) => {
      if (!myUid || typeof window.tboat?.worktrees?.autoMatchAndEnsure !== 'function') return
      const currentSpaceKey = lastActiveSpaceKeyRef.current ?? ''
      const projSig = buildProjectsSignature(projectsRef.current)
      const candidates: Array<{ req: Requirement; stage: RequirementStage }> = []
      for (const req of reqsList) {
        if (req.boardStatus === 'done' || req.canceledAt || req.archivedAt) continue
        for (const stage of req.stages) {
          if ((stage.status !== 'active' && stage.status !== 'pending') || !isStageAssignedToUser(stage, myUid)) {
            continue
          }
          const existing = stageProjectBindingsRef.current[stage.id]
          if (existing && existing.source !== 'auto') continue
          const sweepKey = `${currentSpaceKey}::${req.id}::${stage.id}::${req.updatedAt ?? ''}::${projSig}`
          if (autoMatchedSweepRef.current.has(sweepKey)) continue
          autoMatchedSweepRef.current.add(sweepKey)
          candidates.push({ req, stage })
        }
      }
      for (const { req, stage } of candidates) {
        await runAutoMatchForStage(req, stage, { silent: true })
      }
    },
    [buildProjectsSignature, runAutoMatchForStage]
  )

  const handleWorktreeCleaned = useCallback(
    async (cleanedPath: string, detached = false) => {
      const affected = detached ? [] : sessionsRef.current.filter((s) => s.worktreePath === cleanedPath)
      for (const s of affected) {
        const proj = s.projectId
          ? projectsRef.current.find((p) => p.id === s.projectId) ?? null
          : null
        await window.tboat?.agent?.updateSession(s.id, {
          workspacePath: proj?.folderPath ?? null,
          worktreePath: null,
          worktreeBranch: null
        })
      }
      await refreshSessions()
      if (activeSessionIdRef.current) {
        await loadSessionById(activeSessionIdRef.current, 'refresh')
      }
      toast.push({ kind: 'success', title: t('req.worktree.cleanedToast') })
    },
    [refreshSessions, loadSessionById, toast, t]
  )

  const catchUpGroupContextSilently = useCallback((reqId: string) => {
    if (!reqId || catchingUpGroupReqIdsRef.current.has(reqId)) return
    const loader = loadRequirementGroupContextRef.current
    if (!loader) return
    catchingUpGroupReqIdsRef.current.add(reqId)
    void loader(reqId, { silent: true })
      .catch(() => null)
      .finally(() => {
        catchingUpGroupReqIdsRef.current.delete(reqId)
      })
  }, [])

  const surfaceMissedOfflineMentionAlerts = useCallback(
    (
      candidateNotifications: RequirementNotification[],
      opts: { mode: 'unread_snapshot' | 'full_list'; unreadCount: number; syncedAt?: string | null }
    ) => {
      const unreadIdSet = new Set<string>()
      const readIdSet = new Set<string>()
      for (const n of candidateNotifications) {
        if (n.readAt) readIdSet.add(n.id)
        else unreadIdSet.add(n.id)
      }

      const syncedMs = opts.syncedAt ? Date.parse(opts.syncedAt) : Number.NaN
      const hasValidSyncedAt = Number.isFinite(syncedMs)
      const snapshotComplete = unreadIdSet.size >= opts.unreadCount
      const isCoveredBySnapshot = (createdAt: string): boolean => {
        if (!hasValidSyncedAt) return false
        const alertMs = Date.parse(createdAt)
        return Number.isFinite(alertMs) && alertMs <= syncedMs
      }

      // Prune any queued mention alerts whose server notification is confirmed read
      setMentionAlerts((prev) => {
        if (prev.length === 0) return prev
        const next = prev.filter((a) => {
          if (!a.notificationId) return true
          // Explicit read confirmation in full_list is always authoritative
          if (opts.mode === 'full_list' && readIdSet.has(a.notificationId)) {
            return false
          }
          // Absence-based pruning only applies when alert is at or older than server syncedAt
          if (!isCoveredBySnapshot(a.createdAt)) {
            return true
          }
          if (opts.unreadCount === 0) {
            return false
          }
          if (opts.mode === 'unread_snapshot') {
            return snapshotComplete ? unreadIdSet.has(a.notificationId) : true
          }
          return true
        })
        return next.length === prev.length ? prev : next
      })

      const now = Date.now()
      const seenMap = alertedMentionKeysRef.current
      for (const [k, ts] of seenMap.entries()) {
        if (now - ts > 60_000) seenMap.delete(k)
      }

      const unreadGroupMentions = candidateNotifications
        .filter((n) => !n.readAt && n.kind === 'group_mention' && Boolean(n.requirementId))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))

      if (unreadGroupMentions.length === 0) return

      const prefs = settingsRef.current
      const allowMention = prefs.notifyOnGroupMention !== false
      const focused = document.hasFocus()
      const allowStrong = allowMention && (prefs.strongMentionAlertWhenFocused !== false || !focused)

      const newAlerts: MentionAlertItem[] = []
      for (const notif of unreadGroupMentions) {
        if (newAlerts.length >= 10) break
        const reqId = notif.requirementId!
        const payload = (notif.payload ?? {}) as Record<string, unknown>
        const groupMessageId =
          typeof payload.groupMessageId === 'string' ? payload.groupMessageId : null
        const groupSessionId =
          typeof payload.groupSessionId === 'string' ? payload.groupSessionId : null

        if (
          dismissedMentionNotificationIdsRef.current.has(notif.id) ||
          (groupMessageId && dismissedMentionNotificationIdsRef.current.has(`msg:${groupMessageId}`))
        ) {
          continue
        }
        if (surfacedOfflineMentionIdsRef.current.has(notif.id)) continue
        if (
          seenMap.has(`notif:${notif.id}`) ||
          (groupMessageId && seenMap.has(`msg:${groupMessageId}`))
        ) {
          surfacedOfflineMentionIdsRef.current.add(notif.id)
          continue
        }
        if (visibleGroupIdRef.current === reqId && focused) {
          // Active group chat auto-mark-read effect handles this requirement
          continue
        }

        surfacedOfflineMentionIdsRef.current.add(notif.id)
        seenMap.set(`notif:${notif.id}`, now)
        if (groupMessageId) seenMap.set(`msg:${groupMessageId}`, now)

        if (!allowStrong) continue

        const excerpt =
          (typeof payload.excerpt === 'string' && payload.excerpt) ||
          notif.body ||
          notif.title
        newAlerts.push({
          id: groupMessageId || notif.id,
          notificationId: notif.id,
          requirementId: reqId,
          requirementCode: notif.requirementCode ?? null,
          requirementTitle: notif.requirementTitle ?? null,
          groupSessionId,
          groupMessageId,
          senderName: notif.actorDisplayName || t('req.groupChat.memberFallback'),
          excerpt,
          createdAt: notif.createdAt
        })
      }

      if (newAlerts.length === 0) return

      setMentionAlerts((prev) => {
        const merged = [...newAlerts]
        for (const existing of prev) {
          const dup = merged.some(
            (item) =>
              item.id === existing.id ||
              (item.notificationId && existing.notificationId === item.notificationId) ||
              (item.groupMessageId && existing.groupMessageId === item.groupMessageId)
          )
          if (!dup) merged.push(existing)
        }
        return merged.slice(0, 12)
      })

      if (prefs.notificationSound !== 'none') {
        playNotificationChime(prefs.notificationSound)
      }
    },
    [t]
  )

  const applySyncSnapshot = useCallback(
    (
      sync: RequirementSyncResponse,
      userId?: string | null,
      options?: {
        updateUnreadCount?: boolean
        reason?: 'startup' | 'login' | 'switch_team' | 'ws_reconnect' | 'window_focus' | 'manual'
      }
    ) => {
      setSprintDepartments(sync.sprintDepartments ?? [])
      setSprints(sync.sprints || [])
      setActiveSprint(sync.activeSprint ?? null)
      setRequirements(sync.requirements || [])
      setMyRequirements(sync.myRequirements || [])
      setSyncUnreadNotifications(sync.unreadNotifications || [])
      if (options?.updateUnreadCount !== false) {
        setUnreadNotificationCount(sync.unreadCount ?? 0)
      }
      // On a fresh install with empty localStorage, seed pre-existing requirements so historical
      // messages don't all appear unread while preserving unread @mention counts.
      setRequirementReads((prev) => {
        if (!prev.storageKey || prev.initialized) return prev
        const allReqs = [...(sync.requirements || []), ...(sync.myRequirements || [])]
        if (allReqs.length === 0) return prev
        const unreadMentionMinSeqByReq = new Map<string, number>()
        for (const n of sync.unreadNotifications || []) {
          if (n.readAt || n.kind !== 'group_mention' || !n.requirementId) continue
          const payload = (n.payload ?? {}) as Record<string, unknown>
          const seqVal =
            typeof payload.groupMessageSeq === 'number' && payload.groupMessageSeq > 0
              ? payload.groupMessageSeq
              : null
          if (seqVal !== null) {
            const cur = unreadMentionMinSeqByReq.get(n.requirementId)
            if (cur === undefined || seqVal < cur) {
              unreadMentionMinSeqByReq.set(n.requirementId, seqVal)
            }
          } else if (!unreadMentionMinSeqByReq.has(n.requirementId)) {
            unreadMentionMinSeqByReq.set(n.requirementId, 1)
          }
        }
        const groupReadSeq = { ...prev.groupReadSeq }
        for (const req of allReqs) {
          if (req.id in groupReadSeq) continue
          const latest = req.groupLatestMessageSeq ?? 0
          const minMentionSeq = unreadMentionMinSeqByReq.get(req.id)
          groupReadSeq[req.id] =
            minMentionSeq !== undefined ? Math.max(0, minMentionSeq - 1) : latest
        }
        return { ...prev, initialized: true, groupReadSeq }
      })

      // Auto-catch-up any cached requirement group chats whose server seq advanced while offline
      const cachedMap = reqGroupContextByReqIdRef.current
      const syncedById = new Map<string, Requirement>()
      for (const r of sync.requirements || []) syncedById.set(r.id, r)
      for (const r of sync.myRequirements || []) syncedById.set(r.id, r)
      const refreshedIds = new Set<string>()
      for (const req of syncedById.values()) {
        const cached = cachedMap[req.id]
        if (cached && (req.groupLatestMessageSeq ?? 0) > (cached.latestMessageSeq ?? 0)) {
          refreshedIds.add(req.id)
          catchUpGroupContextSilently(req.id)
        }
      }
      if (options?.reason === 'ws_reconnect') {
        const activeReqId = activeRequirementIdRef.current
        if (activeReqId && cachedMap[activeReqId] && !refreshedIds.has(activeReqId)) {
          catchUpGroupContextSilently(activeReqId)
        }
      }

      // Surface missed offline unread @mentions in sticky MentionAlertBanner (deduped, 1 chime max)
      surfaceMissedOfflineMentionAlerts(sync.unreadNotifications || [], {
        mode: 'unread_snapshot',
        unreadCount: sync.unreadCount ?? 0,
        syncedAt: sync.syncedAt
      })

      // Auto-match & create worktrees for active stages assigned to me discovered on sync
      void sweepAutoMatchForActiveRequirements(
        sync.myRequirements || sync.requirements || [],
        userId
      )
    },
    [
      catchUpGroupContextSilently,
      surfaceMissedOfflineMentionAlerts,
      sweepAutoMatchForActiveRequirements
    ]
  )

  const refreshRequirementsAndNotifications = useCallback(
    async (
      authOverride?: TboatAuthState | null,
      reason: 'startup' | 'login' | 'switch_team' | 'ws_reconnect' | 'window_focus' | 'manual' = 'manual',
      options?: { refreshMembers?: boolean }
    ) => {
      const effectiveAuth = authOverride !== undefined ? authOverride : authStateRef.current
      const requestedSpace = lastActiveSpaceKeyRef.current
      if (!requestedSpace || requestedSpace === 'personal' || !effectiveAuth?.authenticated ||
          !effectiveAuth.activeTeamId || !window.tboat?.enterprise) {
        loadedTeamMembersForTeamIdRef.current = null
        setSprintDepartments([])
        setSprints([])
        setActiveSprint(null)
        setRequirements([])
        setMyRequirements([])
        setTeamMembers([])
        setNotifications([])
        setSyncUnreadNotifications([])
        setUnreadNotificationCount(0)
        return
      }
      const boardAccess = resolveFeatureAccess('requirement_board', {
        authState: effectiveAuth,
        isPersonalSpace: false
      })
      if (!boardAccess.enabled) {
        return
      }
      setSyncingRequirements(true)
      try {
        const teamId = effectiveAuth.activeTeamId
        const shouldFetchMembers =
          Boolean(options?.refreshMembers) ||
          reason === 'startup' ||
          reason === 'login' ||
          reason === 'switch_team' ||
          loadedTeamMembersForTeamIdRef.current !== teamId ||
          teamMembersRef.current.length === 0

        const [syncRes, notifRes, membersRes, notifStatus] = await Promise.all([
          window.tboat.enterprise.syncRequirements({ reason }).catch(() => ({ ok: false as const })),
          window.tboat.enterprise.getNotifications({ limit: 50 }).catch(() => ({ ok: false as const })),
          shouldFetchMembers
            ? enterpriseApi<{ members: ServerTeamMember[] }>(
                'GET',
                `/api/v1/teams/${encodeURIComponent(teamId)}/members`
              ).catch(() => null)
            : Promise.resolve(null),
          window.tboat.enterprise.getNotificationStatus().catch(() => null)
        ])

        if (requestedSpace !== lastActiveSpaceKeyRef.current) return
        const hasNotifData = Boolean(notifRes.ok && 'data' in notifRes && notifRes.data)
        if (syncRes.ok && 'data' in syncRes && syncRes.data) {
          applySyncSnapshot(syncRes.data, effectiveAuth.user?.id, {
            updateUnreadCount: !hasNotifData,
            reason
          })
        }
        if (notifRes.ok && 'data' in notifRes && notifRes.data) {
          const nextNotifications = notifRes.data.notifications || []
          const nextUnreadCount = notifRes.data.unreadCount ?? 0
          setNotifications(nextNotifications)
          setUnreadNotificationCount(nextUnreadCount)
          surfaceMissedOfflineMentionAlerts(nextNotifications, {
            mode: 'full_list',
            unreadCount: nextUnreadCount,
            syncedAt: notifRes.data.syncedAt
          })
        }
        if (membersRes?.members) {
          loadedTeamMembersForTeamIdRef.current = teamId
          setTeamMembers(membersRes.members)
        }
        if (notifStatus) {
          setNotificationStatus(notifStatus)
        }
      } finally {
        setSyncingRequirements(false)
      }
    },
    [applySyncSnapshot, surfaceMissedOfflineMentionAlerts]
  )

  const refreshPendingDrafts = useCallback(
    async (auth: TboatAuthState | null) => {
      if (!auth?.authenticated || !auth.activeTeamId) {
        setPendingDraftCount(0)
        setRecentAutoMemories([])
        return
      }
      const skillsAccess = resolveFeatureAccess('skill_bundles_sync', {
        authState: auth,
        isPersonalSpace: false
      })
      if (!skillsAccess.enabled) {
        return
      }
      try {
        const draftsRes = await enterpriseApi<{ drafts: ServerSkillDraft[] }>(
          'GET',
          `/api/v1/skills/drafts?teamId=${auth.activeTeamId}`
        )
        setPendingDraftCount(mySkillDrafts(draftsRes.drafts, auth.user?.id).length)
      } catch {
        // silent
      }
    },
    []
  )

  const applySpaceState = useCallback((next: TboatSpaceState) => {
    const previousKey = lastActiveSpaceKeyRef.current
    lastActiveSpaceKeyRef.current = next.activeSpaceKey
    setSpaceState(next)
    if (previousKey && previousKey !== next.activeSpaceKey) {
      // Drop the old space's data in the same render that changes the workspace label.
      loadedDataSpaceKeyRef.current = null
      autoMatchedSweepRef.current.clear()
      projectsRef.current = []
      setProjects([])
      sessionsRef.current = []
      setSessions([])
      setStageProjectSuggestions({})
      activeSessionIdRef.current = null
      setActiveSessionId(null)
      setActiveSession(null)
      setProjectModalState({ open: false, project: null })
      setNewSessionModalState({ open: false, requirement: null })
    }
    return loadedDataSpaceKeyRef.current !== next.activeSpaceKey
  }, [])

  const reloadActiveSpaceData = useCallback(
    async (expectedSpaceKey?: string | null) => {
      if (!window.tboat?.agent || !window.tboat?.projects) return
      const seq = ++spaceReloadSeqRef.current
      const latestSpace = await window.tboat.space?.getState?.().catch(() => null)
      if (seq !== spaceReloadSeqRef.current) return
      const targetSpaceKey =
        latestSpace?.activeSpaceKey ?? expectedSpaceKey ?? lastActiveSpaceKeyRef.current ?? null
      if (latestSpace) applySpaceState(latestSpace)
      // The previous space's in-flight result is discarded by refreshCatalog.
      void refreshCatalog(false)
      const [rawProjects, rawSessions, nextBindings, nextSuggestions] = await Promise.all([
        window.tboat.projects.list(targetSpaceKey ?? undefined).catch(() => []),
        window.tboat.agent.listSessions().catch(() => []),
        window.tboat.worktrees?.getStageBindings?.().catch(() => null),
        window.tboat.worktrees?.listStageSuggestions?.().catch(() => null)
      ])
      if (seq !== spaceReloadSeqRef.current) return
      const nextProjects = targetSpaceKey
        ? rawProjects.filter((p) => !p.spaceKey || p.spaceKey === targetSpaceKey)
        : rawProjects
      const nextSessions = targetSpaceKey
        ? rawSessions.filter((s) => !s.spaceKey || s.spaceKey === targetSpaceKey)
        : rawSessions
      loadedDataSpaceKeyRef.current = targetSpaceKey
      projectsRef.current = nextProjects
      setProjects(nextProjects)
      sessionsRef.current = nextSessions
      setSessions(nextSessions)
      if (nextBindings) setStageProjectBindings(nextBindings)
      if (nextSuggestions) setStageProjectSuggestions(nextSuggestions)
      const currentId = activeSessionIdRef.current
      const next = nextSessions.find(s => s.id === currentId) ?? nextSessions[0] ?? null
      if (next) {
        await loadSessionById(next.id, 'select')
      } else {
        selectSessionContext(null)
        activeSessionIdRef.current = null
        setActiveSessionId(null)
        setActiveSession(null)
      }
    },
    [applySpaceState, refreshCatalog, selectSessionContext, loadSessionById]
  )

  const refreshEnterpriseState = useCallback(
    async (providedAuth?: TboatAuthState, providedConnector?: TboatConnectorStatus) => {
      if (!window.tboat?.enterprise) return
      try {
        const [st, conn, sk, sp] = await Promise.all([
          providedAuth ? Promise.resolve(providedAuth) : window.tboat.enterprise.getState(),
          providedConnector
            ? Promise.resolve(providedConnector)
            : window.tboat.enterprise.getConnectorStatus(),
          window.tboat.enterprise.getSyncedSkillsSummary().catch(() => null),
          window.tboat.space?.getState?.().catch(() => null)
        ])
        setAuthState(st)
        setConnectorStatus(conn)
        if (sk) setSyncedSkills(sk)
        if (sp) {
          if (applySpaceState(sp)) {
            await reloadActiveSpaceData(sp.activeSpaceKey)
          }
          if (
            sp.needsMigrationPrompt &&
            sp.enterpriseSpaceKey &&
            promptedSpaceKeyRef.current !== sp.enterpriseSpaceKey
          ) {
            promptedSpaceKeyRef.current = sp.enterpriseSpaceKey
            setMigrationModalOpen(true)
          }
        }
      } catch {
        // offline mode is fine
      }
    },
    [
      applySpaceState,
      reloadActiveSpaceData
    ]
  )

  // Initial boot load
  useEffect(() => {
    let mounted = true
    const boot = async () => {
      if (!window.tboat) return
      let restoreLast = true
      const bootSeq = ++spaceReloadSeqRef.current
      let bootSpaceKey: string | null = null
      try {
        // Resolve the authoritative active space first so projects/sessions load against the right spaceKey
        const loadedSpace = await window.tboat.space?.getState?.().catch(() => null)
        if (!mounted) return
        if (loadedSpace && bootSeq === spaceReloadSeqRef.current) {
          bootSpaceKey = loadedSpace.activeSpaceKey
          applySpaceState(loadedSpace)
        } else if (loadedSpace) {
          bootSpaceKey = lastActiveSpaceKeyRef.current ?? loadedSpace.activeSpaceKey
        }
        const [
          info,
          loadedSettings,
          loadedProjects,
          loadedApps,
          loadedProviders,
          loadedStageBindings,
          loadedStageSuggestions
        ] = await Promise.all([
          window.tboat.app.getInfo().catch(() => null),
          window.tboat.settings?.get().catch(() => null),
          window.tboat.projects?.list(bootSpaceKey ?? undefined).catch(() => []),
          window.tboat.workspace?.listOpenInApps?.().catch(() => []),
          window.tboat.providers?.list({ refresh: false, probeAuth: false }).catch(() => []),
          window.tboat.worktrees?.getStageBindings?.().catch(() => ({})),
          window.tboat.worktrees?.listStageSuggestions?.().catch(() => ({}))
        ])
        if (!mounted) return
        if (loadedStageBindings) setStageProjectBindings(loadedStageBindings)
        if (loadedStageSuggestions) setStageProjectSuggestions(loadedStageSuggestions)
        if (info) {
          setIsMac(info.platform === 'darwin')
          setAppVersion(info.version)
        }
        if (loadedProviders && loadedProviders.length > 0) {
          setProviders(loadedProviders)
        }
        if (loadedSettings) {
          const mergedSettings: AppSettings = {
            ...DEFAULT_SETTINGS,
            ...loadedSettings,
            language: loadedSettings.language || DEFAULT_LOCALE,
            enabledAgents: {
              ...DEFAULT_SETTINGS.enabledAgents,
              ...(loadedSettings.enabledAgents || {})
            }
          }
          setLocale(mergedSettings.language)
          setSettings(mergedSettings)
          restoreLast = loadedSettings.restoreLastSession !== false
        } else {
          setLocale(DEFAULT_LOCALE)
        }
        if (loadedProjects && bootSeq === spaceReloadSeqRef.current) {
          const scopedProjects = bootSpaceKey
            ? loadedProjects.filter((p) => !p.spaceKey || p.spaceKey === bootSpaceKey)
            : loadedProjects
          loadedDataSpaceKeyRef.current = bootSpaceKey
          setProjects(scopedProjects)
        }
        if (loadedApps) setOpenInApps(loadedApps)
      } catch {
        // ignore
      }

      if (bootSeq === spaceReloadSeqRef.current) {
        try {
          const rawList = await window.tboat.agent.listSessions()
          if (!mounted) return
          if (bootSeq === spaceReloadSeqRef.current) {
            const list = bootSpaceKey
              ? rawList.filter((s) => !s.spaceKey || s.spaceKey === bootSpaceKey)
              : rawList
            setSessions(list)
            if (restoreLast && list.length > 0) {
              await loadSessionById(list[0].id, 'select')
            }
          }
        } catch {
          // ignore
        }
      }

      if (mounted) {
        void refreshCatalog(false)
        void refreshProviders({ probeAuth: true, forceRefresh: false })
        await refreshEnterpriseState()
      }
    }
    void boot()
    return () => {
      mounted = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A signed-in account can stay in personal space. Load team data only while it is active.
  useEffect(() => {
    const teamAuth = isEnterpriseSpace ? authState : null
    void refreshPendingDrafts(teamAuth)
    void refreshRequirementsAndNotifications(teamAuth, 'startup')
    if (!isEnterpriseSpace) {
      setActiveView(view => view === 'schedules' ? view : 'chat')
      setActiveRequirementTarget(null, null)
      setBoardInitialReqId(null)
      setNotificationsOpen(false)
      setMentionAlerts([])
      dismissedMentionNotificationIdsRef.current.clear()
      surfacedOfflineMentionIdsRef.current.clear()
      alertedMentionKeysRef.current.clear()
    }
  }, [isEnterpriseSpace, spaceKey, authState, refreshPendingDrafts,
    refreshRequirementsAndNotifications, setActiveRequirementTarget])

  // Clear mention alert dedupe/dismiss state when switching enterprise team or logging out
  useEffect(() => {
    setMentionAlerts([])
    dismissedMentionNotificationIdsRef.current.clear()
    surfacedOfflineMentionIdsRef.current.clear()
    alertedMentionKeysRef.current.clear()
  }, [authState?.activeTeamId, authState?.authenticated])

  // Reconnect Enterprise immediately when browser network comes back online
  useEffect(() => {
    if (!isEnterpriseSpace || !window.tboat?.enterprise) return
    const handleOnline = () => {
      if (authStateRef.current?.connectionState === 'offline' && window.tboat?.enterprise?.retryConnection) {
        void window.tboat.enterprise.retryConnection().catch(() => undefined)
      } else {
        void window.tboat?.enterprise?.reconnectNotifications?.().catch(() => undefined)
      }
    }
    window.addEventListener('online', handleOnline)
    return () => window.removeEventListener('online', handleOnline)
  }, [isEnterpriseSpace])

  // Subscribe to static Desktop update status (opt-out, zero PII/telemetry, fail-silent offline)
  useEffect(() => {
    const api = window.tboat?.updates
    if (!api) return
    let mounted = true
    void api
      .getStatus()
      .then((status) => {
        if (mounted && status) setDesktopUpdateStatus(status)
      })
      .catch(() => undefined)
    const unsub = api.onStatusChange((status) => {
      if (mounted) setDesktopUpdateStatus(status)
    })
    return () => {
      mounted = false
      unsub()
    }
  }, [])

  const handleCheckForUpdates = useCallback(async (): Promise<TboatDesktopUpdateStatus | null> => {
    if (!window.tboat?.updates?.checkForUpdates) return null
    const next = await window.tboat.updates.checkForUpdates({ force: true }).catch(() => null)
    if (next) setDesktopUpdateStatus(next)
    return next
  }, [])

  const handleRetryEnterpriseConnection = useCallback(async () => {
    if (!window.tboat?.enterprise?.retryConnection) return
    setRetryingEnterpriseConnection(true)
    try {
      const nextAuth = await window.tboat.enterprise.retryConnection()
      setAuthState(nextAuth)
      if (nextAuth.connectionState === 'online') {
        toast.push({
          kind: 'success',
          title: t('enterprise.offline.reconnectedToast')
        })
        await refreshEnterpriseState(nextAuth)
        void refreshRequirementsAndNotifications(nextAuth, 'manual', { refreshMembers: true })
        void refreshPendingDrafts(nextAuth)
      } else if (nextAuth.connectionState === 'offline') {
        toast.push({
          kind: 'warning',
          title: t('enterprise.offline.stillOfflineToast')
        })
      }
    } finally {
      setRetryingEnterpriseConnection(false)
    }
  }, [refreshEnterpriseState, refreshPendingDrafts, refreshRequirementsAndNotifications, toast, t])

  const syncedSkillKeys = isEnterpriseSpace
    ? syncedSkills?.skills.map(s => [s.skillId, s.status, s.version, s.contentHash, s.targetAgents].join('/')).join('|')
    : undefined
  useEffect(() => {
    void refreshCapabilities()
  }, [capabilityScope, refreshCapabilities, syncedSkillKeys])

  // Subscribe to real-time local Agent stream events
  useEffect(() => {
    if (!window.tboat?.agent) return
    const unsub = window.tboat.agent.onEvent((event) => {
      if (event.type === 'available_commands_updated') {
        if (event.sessionId === capabilityScopeRef.current?.sessionId) void refreshCapabilities()
        return
      }

      const botReqId = botSessionIdToReqIdRef.current.get(event.sessionId)
      if (botReqId) {
        const now = new Date().toISOString()
        if (event.type === 'compaction_updated') {
          setReqGroupBotRunningByReqId(prev => ({ ...prev, [botReqId]: Boolean(event.startedAt) }))
          setBotSessionByReqId(prev => {
            const bot = prev[botReqId]
            if (bot?.sessionId !== event.sessionId) return prev
            return { ...prev, [botReqId]: {
              ...bot, compactionStartedAt: event.startedAt, updatedAt: now,
              status: event.status
            } }
          })
        } else if (event.type === 'turn_started') {
          setReqGroupBotRunningByReqId((prev) => ({ ...prev, [botReqId]: true }))
          setBotLiveBlocksByReqId((prev) => ({ ...prev, [botReqId]: [] }))
          setBotPendingApprovalByReqId((prev) => ({ ...prev, [botReqId]: null }))
          setBotPendingQuestionByReqId((prev) => ({ ...prev, [botReqId]: null }))
          setBotSessionByReqId((prev) =>
            prev[botReqId]
              ? { ...prev, [botReqId]: { ...prev[botReqId], status: 'running', updatedAt: now } }
              : prev
          )
        } else if (
          event.type === 'thinking_delta' ||
          event.type === 'thinking_completed' ||
          event.type === 'text_delta' ||
          event.type === 'tool_call_started' ||
          event.type === 'tool_call_delta' ||
          event.type === 'tool_call_completed' ||
          event.type === 'file_changed'
        ) {
          setBotLiveBlocksByReqId((prev) => ({
            ...prev,
            [botReqId]: applyBotStreamEventToBlocks(prev[botReqId] ?? [], event)
          }))
        } else if (event.type === 'approval_requested') {
          setBotLiveBlocksByReqId((prev) => ({
            ...prev,
            [botReqId]: applyBotStreamEventToBlocks(prev[botReqId] ?? [], event)
          }))
          setBotPendingApprovalByReqId((prev) => ({ ...prev, [botReqId]: event.approval }))
          setBotSessionByReqId((prev) =>
            prev[botReqId]
              ? {
                  ...prev,
                  [botReqId]: {
                    ...prev[botReqId],
                    status: 'waiting_approval',
                    pendingApproval: event.approval,
                    updatedAt: now
                  }
                }
              : prev
          )
          const s = settingsRef.current
          const isFocused = typeof document !== 'undefined' && document.hasFocus()
          if (s.notificationsEnabled && s.notifyOnApproval && (!s.notifyOnlyWhenUnfocused || !isFocused)) {
            playNotificationChime(s.notificationSound)
            void window.tboat?.app?.notify({
              title: t('app.notify.approvalTitle'),
              body: event.approval.title || event.approval.summary,
              silent: s.notificationSound === 'none'
            })
          }
        } else if (event.type === 'approval_resolved') {
          setBotLiveBlocksByReqId((prev) => ({
            ...prev,
            [botReqId]: applyBotStreamEventToBlocks(prev[botReqId] ?? [], event)
          }))
          setBotPendingApprovalByReqId((prev) =>
            prev[botReqId]?.approvalId === event.approvalId
              ? { ...prev, [botReqId]: null }
              : prev
          )
          setBotSessionByReqId((prev) =>
            prev[botReqId]
              ? {
                  ...prev,
                  [botReqId]: {
                    ...prev[botReqId],
                    status: 'running',
                    pendingApproval:
                      prev[botReqId].pendingApproval?.approvalId === event.approvalId
                        ? null
                        : prev[botReqId].pendingApproval,
                    updatedAt: now
                  }
                }
              : prev
          )
        } else if (event.type === 'ask_question_requested') {
          setBotLiveBlocksByReqId((prev) => ({
            ...prev,
            [botReqId]: applyBotStreamEventToBlocks(prev[botReqId] ?? [], event)
          }))
          setBotPendingQuestionByReqId((prev) => ({ ...prev, [botReqId]: event.question }))
          setBotSessionByReqId((prev) =>
            prev[botReqId]
              ? {
                  ...prev,
                  [botReqId]: {
                    ...prev[botReqId],
                    status: event.question.asyncItemId ? prev[botReqId].status : 'waiting_approval',
                    pendingAskUserQuestion: event.question,
                    updatedAt: now
                  }
                }
              : prev
          )
          const s = settingsRef.current
          const isFocused = typeof document !== 'undefined' && document.hasFocus()
          if (s.notificationsEnabled && s.notifyOnApproval && (!s.notifyOnlyWhenUnfocused || !isFocused)) {
            playNotificationChime(s.notificationSound)
            void window.tboat?.app?.notify({
              title: t('app.notify.questionTitle'),
              body: event.question.question || event.question.title,
              silent: s.notificationSound === 'none'
            })
          }
        } else if (event.type === 'ask_question_resolved') {
          setBotLiveBlocksByReqId((prev) => ({
            ...prev,
            [botReqId]: applyBotStreamEventToBlocks(prev[botReqId] ?? [], event)
          }))
          setBotPendingQuestionByReqId((prev) =>
            prev[botReqId]?.questionId === event.questionId
              ? { ...prev, [botReqId]: null }
              : prev
          )
          setBotSessionByReqId((prev) =>
            prev[botReqId]
              ? {
                  ...prev,
                  [botReqId]: {
                    ...prev[botReqId],
                    status: prev[botReqId].status === 'waiting_approval' && !prev[botReqId].pendingApproval
                      ? 'running' : prev[botReqId].status,
                    pendingAskUserQuestion:
                      prev[botReqId].pendingAskUserQuestion?.questionId === event.questionId
                        ? null
                        : prev[botReqId].pendingAskUserQuestion,
                    updatedAt: now
                  }
                }
              : prev
          )
        } else if (event.type === 'usage_updated') {
          setBotSessionByReqId((prev) =>
            prev[botReqId]
              ? { ...prev, [botReqId]: { ...prev[botReqId], usage: event.usage, updatedAt: now } }
              : prev
          )
        } else if (event.type === 'session_config_updated') {
          setBotSessionByReqId((prev) =>
            prev[botReqId]
              ? {
                  ...prev,
                  [botReqId]: {
                    ...prev[botReqId],
                    agentType: event.agentType,
                    modelId: event.modelId,
                    reasoningEffort: event.reasoningEffort,
                    serviceTier: event.serviceTier,
                    permissionMode: event.permissionMode,
                    updatedAt: now
                  }
                }
              : prev
          )
        } else if (event.type === 'turn_completed') {
          setReqGroupBotRunningByReqId((prev) => ({ ...prev, [botReqId]: false }))
          setBotLiveBlocksByReqId((prev) => ({
            ...prev,
            [botReqId]: applyBotStreamEventToBlocks(prev[botReqId] ?? [], event)
          }))
          setBotSessionByReqId((prev) =>
            prev[botReqId]
              ? {
                  ...prev,
                  [botReqId]: {
                    ...prev[botReqId],
                    status: 'idle',
                    lastTurnDurationMs: event.durationMs ?? prev[botReqId].lastTurnDurationMs,
                    updatedAt: now
                  }
                }
              : prev
          )
        } else if (event.type === 'turn_failed') {
          setReqGroupBotRunningByReqId((prev) => ({ ...prev, [botReqId]: false }))
          setBotLiveBlocksByReqId((prev) => ({ ...prev, [botReqId]: [] }))
          setBotPendingApprovalByReqId((prev) => ({ ...prev, [botReqId]: null }))
          setBotPendingQuestionByReqId((prev) => ({ ...prev, [botReqId]: null }))
          setBotSessionByReqId((prev) =>
            prev[botReqId]
              ? { ...prev, [botReqId]: { ...prev[botReqId], status: 'error', updatedAt: now } }
              : prev
          )
        }
        return
      }

      const isStandaloneTopLevel = Boolean(
        sessionsRef.current.some((s) => s.id === event.sessionId) ||
          (event.sessionId === activeSessionIdRef.current &&
            activeSessionRef.current?.id === event.sessionId &&
            activeSessionRef.current.sessionRole !== 'subagent' &&
            !activeSessionRef.current.subagentMeta)
      )
      const effectiveParentSessionId = isStandaloneTopLevel ? undefined : event.parentSessionId
      const effectiveRootSessionId = isStandaloneTopLevel ? undefined : event.rootSessionId

      if (event.sessionId === activeSessionIdRef.current) {
        setActiveSession((prev) => {
          if (!prev || prev.id !== event.sessionId) return prev
          return applyAgentStreamEvent(prev, event)
        })
        if (
          event.type === 'subagent_updated' &&
          event.agent.source === 'tboat' &&
          event.agent.childSessionId &&
          !subagentSessionsRef.current[event.agent.childSessionId]
        ) {
          void hydrateSubagentSession(event.agent.childSessionId)
        }
      }

      const isTrackedChild = !isStandaloneTopLevel && Boolean(subagentSessionsRef.current[event.sessionId])
      const isChildForActive =
        !isStandaloneTopLevel &&
        Boolean(
          activeSessionIdRef.current &&
            (effectiveParentSessionId === activeSessionIdRef.current ||
              effectiveRootSessionId === activeSessionIdRef.current ||
              (effectiveParentSessionId && subagentSessionsRef.current[effectiveParentSessionId]))
        )
      if (isTrackedChild || isChildForActive) {
        if (isTrackedChild && !pendingChildHydrationsRef.current.has(event.sessionId)) {
          setSubagentSessionsById((prev) => {
            const current = prev[event.sessionId]
            if (!current) return prev
            const updated = applyAgentStreamEvent(current, event)
            const next = { ...prev, [event.sessionId]: updated }
            subagentSessionsRef.current = next
            return next
          })
        } else {
          if (pendingChildHydrationsRef.current.has(event.sessionId)) {
            dirtyChildHydrationsRef.current.add(event.sessionId)
          } else {
            void hydrateSubagentSession(event.sessionId)
          }
        }
        if (
          event.type === 'subagent_updated' &&
          event.agent.source === 'tboat' &&
          event.agent.childSessionId &&
          !subagentSessionsRef.current[event.agent.childSessionId]
        ) {
          void hydrateSubagentSession(event.agent.childSessionId)
        }
      }

      if (event.type === 'session_title_updated') {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === event.sessionId
              ? {
                  ...s,
                  title: event.title,
                  ...(event.titleSource ? { titleSource: event.titleSource } : {})
                }
              : s
          )
        )
      } else if (event.type === 'goal_updated') {
        setSessions(prev => prev.map(s => s.id === event.sessionId ? { ...s, goal: event.goal } : s))
      } else if (event.type === 'background_tasks_updated') {
        setSessions(prev => prev.map(s => s.id === event.sessionId ? { ...s, backgroundTaskCount: event.count } : s))
      } else if (event.type === 'compaction_updated') {
        setSessions(prev => prev.map(s => s.id === event.sessionId
          ? { ...s, status: event.status, lastMessageAt: event.message?.createdAt ?? s.lastMessageAt } : s))
      } else if (event.type === 'steered') {
        setSessions(prev => prev.map(s => s.id === event.sessionId
          ? { ...s, lastMessageAt: event.correction.createdAt, lastUserMessageAt: event.correction.createdAt } : s))
      } else if (event.type === 'turn_preparing' || event.type === 'turn_started') {
        const sent = event.sentMessage
        const messageAt = event.type === 'turn_started' ? sent?.createdAt ?? event.messageCreatedAt : event.sentMessage.createdAt
        setSessions(prev => prev.map(s => s.id === event.sessionId
          ? { ...s, status: 'running', interrupted: false,
              lastUserMessageAt: sent && !sent.automated ? sent.createdAt : s.lastUserMessageAt,
              lastMessageAt: messageAt ?? s.lastMessageAt }
          : s))
      } else if (
        event.type === 'approval_requested' ||
        event.type === 'ask_question_requested'
      ) {
        const blocking = event.type === 'approval_requested' || !event.question.asyncItemId
        const isChildEvent = Boolean(effectiveRootSessionId || effectiveParentSessionId)
        const sidebarSessionId = effectiveRootSessionId || effectiveParentSessionId || event.sessionId
        setSessions(prev => prev.map(s => s.id === sidebarSessionId
          ? {
              ...s,
              hasPendingPrompt: true,
              status: blocking && !isChildEvent ? 'waiting_approval' : s.status
            }
          : s))
        const s = settingsRef.current
        const isFocused = typeof document !== 'undefined' && document.hasFocus()
        if (s.notificationsEnabled && s.notifyOnApproval && (!s.notifyOnlyWhenUnfocused || !isFocused)) {
          const title =
            event.type === 'approval_requested'
              ? t('app.notify.approvalTitle')
              : t('app.notify.questionTitle')
          const baseBody =
            event.type === 'approval_requested'
              ? event.approval.title || event.approval.summary
              : event.question.question || event.question.title
          const isZh = getLocale().startsWith('zh')
          const subagentLabel =
            event.subagentTitle ||
            (isChildEvent ? subagentSessionsRef.current[event.sessionId]?.title : undefined) ||
            (event.subagentId || isChildEvent
              ? (isZh ? '子 Agent' : 'Subagent')
              : undefined)
          const body = subagentLabel
            ? (isZh ? `[子 Agent: ${subagentLabel}] ${baseBody}` : `[Subagent: ${subagentLabel}] ${baseBody}`)
            : baseBody
          playNotificationChime(s.notificationSound)
          void window.tboat?.app?.notify({
            title,
            body,
            silent: s.notificationSound === 'none'
          })
        }
        if (!isFocused && s.showDockBadge) {
          unreadBadgeRef.current += 1
          void window.tboat?.app?.setBadgeCount?.(unreadBadgeRef.current)
        }
      } else if (
        event.type === 'approval_resolved' ||
        event.type === 'ask_question_resolved'
      ) {
        if (event.sessionStatus && !effectiveParentSessionId && !effectiveRootSessionId) {
          setSessions((prev) =>
            prev.map((s) =>
              s.id === event.sessionId ? { ...s, status: event.sessionStatus! } : s
            )
          )
        }
        // A native question batch may still have other unanswered items.
        void refreshSessions()
      } else if (event.type === 'session_config_updated') {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === event.sessionId
              ? {
                  ...s,
                  agentType: event.agentType,
                  modelId: event.modelId,
                  reasoningEffort: event.reasoningEffort,
                  serviceTier: event.serviceTier,
                  permissionMode: event.permissionMode
                }
              : s
          )
        )
      } else if (event.type === 'queue_updated') {
        if (event.error && event.sessionId === activeSessionIdRef.current) {
          toast.push({ kind: 'error', title: event.error })
        }
        setSessions((prev) =>
          prev.map((s) =>
            s.id === event.sessionId
              ? { ...s, queuedCount: event.queuedMessages.length,
                  lastUserMessageAt: event.lastUserMessageAt === undefined ? s.lastUserMessageAt : event.lastUserMessageAt,
                  lastMessageAt: event.sentMessage?.createdAt ?? s.lastMessageAt }
              : s
          )
        )
      } else if (event.type === 'turn_completed' || event.type === 'turn_failed') {
        if (
          !isStandaloneTopLevel &&
          (effectiveParentSessionId || effectiveRootSessionId || isTrackedChild)
        ) {
          if (isChildForActive || isTrackedChild) {
            const expectedActiveId = activeSessionIdRef.current
            void window.tboat.agent.getSession(event.sessionId).then((fresh) => {
              if (
                fresh &&
                fresh.sessionRole === 'subagent' &&
                expectedActiveId &&
                activeSessionIdRef.current === expectedActiveId &&
                (!fresh.subagentMeta?.parentSessionId ||
                  fresh.subagentMeta.parentSessionId === expectedActiveId ||
                  isDescendantOfSession(fresh, expectedActiveId, subagentSessionsRef.current))
              ) {
                setSubagentSessionsById((prev) => {
                  const next = { ...prev, [fresh.id]: fresh }
                  subagentSessionsRef.current = next
                  return next
                })
              }
            }).catch(() => undefined)
          }
          return
        }
        const isFocused = document.hasFocus()
        const matched = sessionsRef.current.find(x => x.id === event.sessionId)
        if (event.type === 'turn_completed' && !event.stopped && matched && matched.sessionRole !== 'requirement_bot' &&
            (!isFocused || visibleTabRef.current !== event.sessionId)) {
          setRequirementReads(prev => ({
            ...prev,
            unreadReplies: { ...prev.unreadReplies, [event.sessionId]: (prev.unreadReplies[event.sessionId] ?? 0) + 1 }
          }))
        }
        // The scheduler refreshes the session and notifies once the result is saved.
        if (event.scheduled) return
        void refreshSessions()
        if (event.sessionId === activeSessionIdRef.current) {
          void window.tboat.agent.getSession(event.sessionId).then((fresh) => {
            if (fresh && activeSessionIdRef.current === event.sessionId) {
              setActiveSession(fresh)
            }
          })
        }

        const s = settingsRef.current
        if (event.type === 'turn_completed' && event.stopped) return
        const sessTitle = matched?.title || t('common.workChat')
        const shouldNotify =
          s.notificationsEnabled &&
          (event.type === 'turn_completed' ? s.notifyOnComplete : s.notifyOnError) &&
          (!s.notifyOnlyWhenUnfocused || !isFocused)
        if (shouldNotify) {
          playNotificationChime(s.notificationSound)
          void window.tboat?.app?.notify({
            title:
              event.type === 'turn_completed'
                ? t('app.notify.turnCompleted')
                : t('app.notify.turnFailed'),
            body: event.type === 'turn_completed' ? sessTitle : event.error || sessTitle,
            silent: s.notificationSound === 'none'
          })
        }
        if (!isFocused && s.showDockBadge) {
          unreadBadgeRef.current += 1
          void window.tboat?.app?.setBadgeCount?.(unreadBadgeRef.current)
        }
      }
    })
    return () => unsub()
  }, [refreshSessions, refreshCapabilities, hydrateSubagentSession, t])

  // Subscribe to Enterprise IPC broadcasts
  useEffect(() => {
    if (!window.tboat?.enterprise) return
    const unsubAuth = window.tboat.enterprise.onAuthStateChange(setAuthState)
    const unsubConn = window.tboat.enterprise.onConnectorStatusChange((conn) => {
      setConnectorStatus(conn)
      void window.tboat.enterprise
        .getSyncedSkillsSummary()
        .then((sk) => setSyncedSkills(sk))
        .catch(() => {})
    })
    const unsubDraft = isEnterpriseSpace && window.tboat.enterprise.onSkillDraftCreated((notice) => {
      setPendingDraftCount((c) => c + 1)
      toast.push({
        kind: 'skill',
        title: `✨ ${t('app.toast.autoDraftTitle', { name: notice.name })}`,
        description: t('app.toast.autoDraftDesc'),
        action: {
          label: t('common.reviewAction'),
          onClick: () => {
            navigateKnowledge({ page: 'personal-skills', tab: 'drafts' })
            setActiveView('knowledge')
          }
        }
      })
    })
    const unsubSpace = window.tboat.space?.onSpaceChange?.((nextSpace) => {
      if (applySpaceState(nextSpace)) {
        void reloadActiveSpaceData(nextSpace.activeSpaceKey)
      }
      if (
        nextSpace.needsMigrationPrompt &&
        nextSpace.enterpriseSpaceKey &&
        promptedSpaceKeyRef.current !== nextSpace.enterpriseSpaceKey
      ) {
        promptedSpaceKeyRef.current = nextSpace.enterpriseSpaceKey
        setMigrationModalOpen(true)
      }
    })
    return () => {
      unsubAuth()
      unsubConn()
      if (unsubDraft) unsubDraft()
      unsubSpace?.()
    }
  }, [
    isEnterpriseSpace,
    applySpaceState,
    reloadActiveSpaceData,
    toast,
    t
  ])

  // Subscribe to tboat://connect deep links (both cold-start buffered & warm open-url/second-instance)
  useEffect(() => {
    const ent = window.tboat?.enterprise
    if (!ent?.onDeepLinkConnect || !ent?.consumePendingDeepLink) return
    const handleDeepLink = (payload: TboatDeepLinkConnectPayload | null) => {
      if (!payload) return
      enterpriseDeepLinkNonceRef.current += 1
      setPendingEnterpriseDeepLink({
        ...payload,
        nonce: enterpriseDeepLinkNonceRef.current
      })
      setEnterpriseModalOpen(true)
    }
    const unsub = ent.onDeepLinkConnect(handleDeepLink)
    void ent.consumePendingDeepLink().then(handleDeepLink).catch(() => undefined)
    return () => unsub()
  }, [])

  const handleSwitchSpace = useCallback(
    async (kind: SpaceKind, opts?: { silent?: boolean }) => {
      if (!window.tboat?.space) return
      if (kind === 'enterprise' && !authState?.authenticated) {
        setEnterpriseModalOpen(true)
        return
      }
      try {
        const next = await window.tboat.space.switchSpace(kind)
        if (applySpaceState(next)) {
          await reloadActiveSpaceData(next.activeSpaceKey)
          if (!opts?.silent) {
            toast.push({
              kind: 'info',
              title:
                next.activeKind === 'personal'
                  ? t('space.switchedToastPersonal')
                  : t('space.switchedToastEnterprise', {
                      name: next.enterpriseLabel || t('space.enterpriseFull')
                    }),
              description:
                next.activeKind === 'personal'
                  ? t('space.switchedToastPersonalDesc')
                  : t('space.switchedToastEnterpriseDesc')
            })
          }
        }
      } catch (err) {
        toast.push({ kind: 'error', title: err instanceof Error ? err.message : String(err) })
      }
    },
    [authState?.authenticated, applySpaceState, reloadActiveSpaceData, toast, t]
  )

  const handleSwitchTeam = useCallback(
    async (teamId: string) => {
      if (!window.tboat?.enterprise) return
      try {
        if (authState?.activeTeamId !== teamId) {
          const next = await window.tboat.enterprise.switchTeam(teamId)
          await refreshEnterpriseState(next)
          toast.push({ kind: 'success', title: t('enterpriseModal.toast.teamSwitched') })
        }
        if (spaceState?.activeKind !== 'enterprise') {
          await handleSwitchSpace('enterprise', { silent: true })
        }
      } catch (err) {
        toast.push({ kind: 'error', title: err instanceof Error ? err.message : String(err) })
      }
    },
    [
      authState?.activeTeamId,
      spaceState?.activeKind,
      refreshEnterpriseState,
      handleSwitchSpace,
      toast,
      t
    ]
  )

  const moveToEnterprise = useCallback(
    async (itemType: 'project' | 'session', itemId: string) => {
      if (!window.tboat?.space) return
      try {
        const res = await window.tboat.space.transferItem({
          itemType,
          itemId,
          targetKind: 'enterprise',
          mode: 'move',
          bindWorkspaceToConnector: itemType === 'project'
        })
        if (!res.ok) {
          toast.push({
            kind: 'error',
            title: t('space.transferFailed'),
            description: res.error || ''
          })
          return
        }
        await reloadActiveSpaceData()
        toast.push({ kind: 'success', title: t('space.transferSuccessEnterprise') })
      } catch (err) {
        toast.push({
          kind: 'error',
          title: t('space.transferFailed'),
          description: err instanceof Error ? err.message : String(err)
        })
      }
    },
    [reloadActiveSpaceData, toast, t]
  )

  // Settings updater & resetter
  const handleUpdateSettings = useCallback(
    async (patch: UpdateAppSettingsPatch) => {
      if (patch.language) {
        setLocale(patch.language)
      }
      setSettings((prev) => ({
        ...prev,
        ...patch,
        enabledAgents: {
          ...DEFAULT_SETTINGS.enabledAgents,
          ...(prev.enabledAgents || {}),
          ...(patch.enabledAgents || {})
        }
      }))
      if (window.tboat?.settings?.update) {
        const updated = await window.tboat.settings.update(patch)
        setLocale(updated.language || DEFAULT_LOCALE)
        setSettings({
          ...DEFAULT_SETTINGS,
          ...updated,
          enabledAgents: {
            ...DEFAULT_SETTINGS.enabledAgents,
            ...(updated.enabledAgents || {})
          }
        })
      }
      if (patch.language) {
        void window.tboat?.providers
          ?.list({ refresh: false, probeAuth: false })
          .then((list) => {
            if (list?.length) setProviders(list)
          })
          .catch(() => undefined)
        void window.tboat?.workspace
          ?.listOpenInApps?.()
          .then((apps) => {
            if (apps) setOpenInApps(apps)
          })
          .catch(() => undefined)
        void refreshCapabilities()
      }
      if (patch.enabledAgents || patch.agentBinaryOverrides || patch.agentExtraEnv) {
        void refreshProviders({ probeAuth: true, forceRefresh: true })
      }
    },
    [refreshProviders, refreshCapabilities]
  )

  const handleResetSettings = useCallback(async () => {
    if (window.tboat?.settings?.reset) {
      const fresh = await window.tboat.settings.reset()
      setLocale(fresh.language || DEFAULT_LOCALE)
      setSettings({
        ...DEFAULT_SETTINGS,
        ...fresh,
        enabledAgents: {
          ...DEFAULT_SETTINGS.enabledAgents,
          ...(fresh.enabledAgents || {})
        }
      })
    } else {
      setLocale(DEFAULT_LOCALE)
      setSettings(DEFAULT_SETTINGS)
    }
    void window.tboat?.workspace
      ?.listOpenInApps?.()
      .then((apps) => {
        if (apps) setOpenInApps(apps)
      })
      .catch(() => undefined)
    void refreshProviders({ probeAuth: true, forceRefresh: true })
    void refreshCatalog(true)
    void refreshCapabilities()
  }, [refreshProviders, refreshCatalog, refreshCapabilities])

  const handleToggleProvider = useCallback(
    async (agentType: AgentKind, enabled: boolean) => {
      if (!window.tboat?.providers) return
      const res = await window.tboat.providers.setEnabled(agentType, enabled)
      if (res?.settings) {
        setSettings({
          ...DEFAULT_SETTINGS,
          ...res.settings,
          enabledAgents: {
            ...DEFAULT_SETTINGS.enabledAgents,
            ...(res.settings.enabledAgents || {})
          }
        })
      }
      if (res?.providers?.length) {
        setProviders(res.providers)
      }
      await Promise.all([
        refreshCatalog(true),
        refreshCapabilities(true)
      ])
    },
    [refreshCatalog, refreshCapabilities]
  )

  const openSettingsModal = useCallback(
    (tab: SettingsTabId = 'general', provider?: AgentKind) => {
      setSettingsTarget({ tab, provider })
      setSettingsModalOpen(true)
      if (tab === 'providers') {
        void refreshProviders({ probeAuth: true, forceRefresh: false })
      }
    },
    [refreshProviders]
  )

  const closeSettings = useCallback(() => {
    setSettingsModalOpen(false)
  }, [])

  useEffect(() => {
    if (!spaceKey || !window.tboat?.agent?.schedules) return
    let current = true
    const openRun = (id: string) => {
      if (spaceKey !== lastActiveSpaceKeyRef.current) return
      closeSettings()
      setScheduleJump({ spaceKey, id })
      setActiveView('schedules')
    }
    const unsubscribe = window.tboat.agent.onSchedulesChanged(change => {
      if (change.spaceKey !== spaceKey || spaceKey !== lastActiveSpaceKeyRef.current) return
      if ('openRun' in change) return openRun(change.openRun)
      setScheduleBadge({ spaceKey, unread: change.unread })
      if (change.sessionId) {
        void refreshSessions()
        if (activeSessionIdRef.current === change.sessionId) void loadSessionById(change.sessionId, 'refresh')
      }
      const { outcome } = change
      if (!outcome) return
      const prefs = settingsRef.current
      const focused = document.hasFocus()
      if (!focused && prefs.showDockBadge) {
        void window.tboat.app.setBadgeCount(++unreadBadgeRef.current)
      }
      const success = outcome.state === 'finished'
      if (!prefs.notificationsEnabled || !(success ? prefs.notifyOnComplete : prefs.notifyOnError)) return
      if (!focused || !prefs.notifyOnlyWhenUnfocused) playNotificationChime(prefs.notificationSound)
      if (!success && focused) {
        const zh = getLocale().startsWith('zh')
        toast.push({
          kind: 'warning',
          title: (zh ? '定时任务 · ' : 'Scheduled task · ') + scheduleRunLabels(zh)[outcome.state],
          action: { label: zh ? '查看运行记录' : 'View run', onClick: () => openRun(outcome.id) }
        })
      }
    })
    void window.tboat.agent.schedules({ action: 'list', summary: true }).then(snapshot => {
      if (current && snapshot.spaceKey === spaceKey) setScheduleBadge({ spaceKey, unread: snapshot.unread })
    }).catch(() => { if (current) setScheduleBadge(undefined) })
    return () => { current = false; unsubscribe() }
  }, [spaceKey, closeSettings, loadSessionById, refreshSessions, toast])

  const notifiedCodexVersion = useRef<string | null>(null)
  useEffect(() => {
    const api = window.tboat?.providers
    if (!api?.onCodexUpdate) return
    return api.onCodexUpdate(({ phase, info }) => {
      if (phase === 'updated' && info?.currentVersion) {
        toast.push({ kind: 'success', title: t('settings.providers.cliUpdated', { version: info.currentVersion }) })
        void refreshProviders({ agentType: 'codex', probeAuth: false })
        void refreshCatalog(true, 'codex')
      } else if (phase === 'idle' && info?.updateAvailable && info.canUpdate && info.latestVersion &&
          info.latestVersion !== notifiedCodexVersion.current) {
        notifiedCodexVersion.current = info.latestVersion
        toast.push({
          kind: 'info',
          title: t('settings.providers.cliAvailable', { version: info.latestVersion }),
          action: { label: t('settings.nav.providers.label'), onClick: () => openSettingsModal('providers') }
        })
      }
    })
  }, [openSettingsModal, refreshCatalog, refreshProviders, toast, t])

  // A model may become available to an account without a new CLI release.
  const codexCatalog = modelCatalog.codex
  const codexInstalled = providers.some(p => p.id === 'codex' && p.installed && p.enabled)
  useEffect(() => {
    if (!codexInstalled || !codexCatalog) return
    const interval = 30 * 60 * 1000
    let lastAttempt = Date.parse(codexCatalog.fetchedAt)
    const refreshIfDue = () => {
      if (document.hidden || Date.now() - lastAttempt < interval) return
      lastAttempt = Date.now()
      void refreshCatalog(true, 'codex', true)
    }
    const timer = window.setInterval(refreshIfDue, interval)
    window.addEventListener('focus', refreshIfDue)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refreshIfDue)
    }
  }, [codexInstalled, codexCatalog, refreshCatalog])

  const selectWorkbenchView = (view: WorkbenchDestination) => {
    if (view !== 'chat' && view !== 'schedules' && view !== 'knowledge' && !isEnterpriseSpace) return
    closeSettings()
    if (view === 'knowledge' || view === 'skills' || view === 'memories') {
      if (!isEnterpriseSpace) {
        navigateKnowledge({ page: view === 'skills' ? 'personal-skills' : 'personal-memories' })
      } else {
        navigateKnowledge({ page: view === 'skills' ? 'skills' : 'memories' })
      }
      setActiveView('knowledge')
      return
    }
    setActiveView(view)
  }

  const toggleTheme = () => {
    void handleUpdateSettings({ theme: effectiveTheme === 'dark' ? 'light' : 'dark' })
  }

  const handleToggleInspectorTool = useCallback(
    (tab: InspectorTab) => {
      if (settingsModalOpen) {
        closeSettings()
        setActiveView('chat')
        setInspectorTab(tab)
        setInspectorOpen(true)
        return
      }
      if (activeView !== 'chat') {
        setActiveView('chat')
        setInspectorTab(tab)
        setInspectorOpen(true)
        return
      }
      if (inspectorOpen && inspectorTab === tab) {
        setInspectorOpen(false)
      } else {
        setInspectorTab(tab)
        setInspectorOpen(true)
      }
    },
    [settingsModalOpen, closeSettings, activeView, inspectorOpen, inspectorTab]
  )

  const handleToggleBrowser = useCallback(() => {
    handleToggleInspectorTool('browser')
  }, [handleToggleInspectorTool])

  const handleNewBrowserTab = useCallback(() => {
    closeSettings()
    setActiveView('chat')
    setInspectorTab('browser')
    setInspectorOpen(true)
    if (window.tboat?.browser?.createTab) {
      void window.tboat.browser
        .createTab({ activate: true })
        .then((snap) => {
          if (snap) setBrowserState(snap)
        })
        .catch(() => undefined)
    }
  }, [closeSettings])

  const handleRefreshQuota = useCallback(
    async (provider?: AgentKind, notifyToast = false) => {
      if (!window.tboat?.quota?.refresh) return
      const key = provider ?? 'all'
      setQuotaRefreshing((prev) => ({ ...prev, [key]: true }))
      try {
        const next = await window.tboat.quota.refresh({ provider, force: true })
        if (next) setQuotaState(next)
        if (notifyToast) {
          toast.push({ kind: 'success', title: t('quota.toast.refreshed') })
        }
      } catch {
        if (notifyToast) {
          toast.push({ kind: 'error', title: t('quota.toast.refreshFailed') })
        }
      } finally {
        setQuotaRefreshing((prev) => ({ ...prev, [key]: false }))
      }
    },
    [toast, t]
  )

  const handleChangeQuotaDisplayMode = useCallback(
    (mode: QuotaDisplayMode) => {
      void handleUpdateSettings({ quotaDisplayMode: mode })
    },
    [handleUpdateSettings]
  )

  const handleSelectAccount = useCallback(
    async (provider: AgentProvider, accountId: string) => {
      if (!window.tboat?.accounts) return
      setSwitchingAccountFor((prev) => ({ ...prev, [provider]: true }))
      try {
        const res = await window.tboat.accounts.select({ provider, accountId })
        if (res.state) setAccountsState(res.state)
        if (res.ok) {
          const providerName = agentName(provider)
          const accountName = res.accountLabel || t('accounts.localCli')
          toast.push({
            kind: 'success',
            title: t('accounts.toast.switched', { provider: providerName, account: accountName }),
            description: t('accounts.toast.switchedDesc')
          })
          void refreshProviders({ agentType: provider, probeAuth: true, forceRefresh: true })
          void refreshCatalog(true)
        } else {
          toast.push({
            kind: 'error',
            title: t('accounts.toast.switchFailed'),
            description: res.error
          })
        }
      } catch (err) {
        toast.push({
          kind: 'error',
          title: t('accounts.toast.switchFailed'),
          description: err instanceof Error ? err.message : undefined
        })
      } finally {
        setSwitchingAccountFor((prev) => ({ ...prev, [provider]: false }))
      }
    },
    [toast, t, refreshProviders, refreshCatalog]
  )

  // Embedded Browser IPC Subscriptions (state, element grab, toggle shortcut)
  useEffect(() => {
    if (!window.tboat?.browser) return
    let active = true
    const syncBrowserState = (snap: BrowserStateSnapshot) => {
      if (active && snap) setBrowserState(snap)
    }
    void window.tboat.browser.getState().then(syncBrowserState).catch(() => undefined)
    const unsubState = window.tboat.browser.onStateChanged(syncBrowserState)

    const unsubGrab = window.tboat.browser.onElementGrabbed((element) => {
      if (!active || !element) return
      const snippet = formatGrabbedElementForComposer(element)
      if (inGroupChat) setReqGroupDraftPrefill({ nonce: Date.now(), text: snippet, append: true })
      else setComposerAppend({ nonce: Date.now(), text: snippet })
      setSettingsModalOpen(false)
      setActiveView('chat')
      toast.push({
        kind: 'success',
        title: t('browser.toast.elementGrabbedTitle'),
        description: element.selector
      })
    })

    return () => {
      active = false
      unsubState()
      unsubGrab()
    }
  }, [toast, t, inGroupChat])

  // Global toggle-browser shortcut from main process
  useEffect(() => {
    if (!window.tboat?.browser?.onShortcut) return
    return window.tboat.browser.onShortcut((action) => {
      if (action === 'toggle-browser') {
        handleToggleBrowser()
      }
    })
  }, [handleToggleBrowser])

  // Computer Use active-control indicator (push-only, zero polling)
  useEffect(() => {
    if (!window.tboat?.computer?.onStateChanged) return
    return window.tboat.computer.onStateChanged((snapshot) => {
      setComputerActiveControl(snapshot?.activeControl ?? null)
    })
  }, [])

  // Expire RightActivityRail recent-AI browser dot cleanly without polling
  const nextBrowserAiExpiryMs = useMemo(() => {
    const currentNow = Math.max(browserAiNow, Date.now())
    let earliest = Number.POSITIVE_INFINITY
    for (const tab of browserState.tabs) {
      if (typeof tab.aiControlledAt === 'number') {
        const expiresAt = tab.aiControlledAt + BROWSER_AI_RECENT_WINDOW_MS
        if (expiresAt > currentNow && expiresAt < earliest) {
          earliest = expiresAt
        }
      }
    }
    return Number.isFinite(earliest) ? earliest : null
  }, [browserState.tabs, browserAiNow])

  useEffect(() => {
    if (nextBrowserAiExpiryMs === null) return
    const delay = Math.max(0, nextBrowserAiExpiryMs - Date.now() + 50)
    const timer = window.setTimeout(() => setBrowserAiNow(Date.now()), delay)
    return () => window.clearTimeout(timer)
  }, [nextBrowserAiExpiryMs])

  const browserHasRecentAiTab = useMemo(() => {
    if (browserState.aiActivity) return true
    const currentNow = Math.max(browserAiNow, Date.now())
    return browserState.tabs.some(
      (tab) =>
        typeof tab.aiControlledAt === 'number' &&
        currentNow - tab.aiControlledAt < BROWSER_AI_RECENT_WINDOW_MS
    )
  }, [browserState.aiActivity, browserState.tabs, browserAiNow])

  // Provider Quota Initial Load & Real-Time Updates
  useEffect(() => {
    if (!window.tboat?.quota) return
    let active = true
    void window.tboat.quota
      .get()
      .then((snap) => {
        if (active && snap) setQuotaState(snap)
      })
      .catch(() => undefined)
    const unsub = window.tboat.quota.onUpdate((snap) => {
      if (active && snap) setQuotaState(snap)
    })
    return () => {
      active = false
      unsub()
    }
  }, [])

  // Provider Multi-Account Initial Load (prompt-free) & Real-Time Updates
  useEffect(() => {
    if (!window.tboat?.accounts) return
    let active = true
    void window.tboat.accounts
      .list({ refresh: false, probeNative: false })
      .then((snap) => {
        if (active && snap) setAccountsState(snap)
      })
      .catch(() => undefined)
    const unsub = window.tboat.accounts.onUpdate((snap) => {
      if (active && snap) setAccountsState(snap)
    })
    return () => {
      active = false
      unsub()
    }
  }, [])

  // Refresh inactive Codex account quotas in background when Quota Popover opens
  useEffect(() => {
    if (!quotaPopoverOpen || !settings.enabledAgents.codex || !window.tboat?.accounts) return
    void window.tboat.accounts
      .refreshQuotas({ provider: 'codex', force: false })
      .then((snap) => {
        if (snap) setAccountsState(snap)
      })
      .catch(() => undefined)
  }, [quotaPopoverOpen, settings.enabledAgents.codex])

  // Create new local chat session
  const handleCreateSession = useCallback(
    async (opts?: CreateLocalSessionInput) => {
      if (!window.tboat?.agent) return null
      const agentType = opts?.agentType || resolveDefaultAgent()
      const modelId = opts?.modelId !== undefined ? opts.modelId : resolveDefaultModel(agentType)
      const reasoningEffort =
        opts?.reasoningEffort !== undefined
          ? opts.reasoningEffort
          : resolveDefaultEffort(agentType, modelId)
      const created = await window.tboat.agent.createSession({
        reuseEmpty: opts?.reuseEmpty,
        agentType,
        projectId: opts?.projectId ?? null,
        workspacePath: opts?.workspacePath !== undefined ? opts.workspacePath : null,
        title: opts?.title,
        titleSource: opts?.titleSource,
        taskId: opts?.taskId ?? null,
        requirementId: opts?.requirementId ?? null,
        requirementStageId: opts?.requirementStageId ?? null,
        tabOrder: opts?.tabOrder ?? null,
        worktreePath: opts?.worktreePath ?? null,
        isolate: opts?.isolate,
        worktreeBranch: opts?.worktreeBranch ?? null,
        initialSystemContext: opts?.initialSystemContext ?? null,
        modelId,
        reasoningEffort,
        serviceTier: opts?.serviceTier ?? settings.defaultServiceTier ?? 'default',
        permissionMode: opts?.permissionMode ?? settings.defaultPermissionMode ?? 'accept_edits'
      })
      if (!opts?.requirementId) {
        setActiveRequirementTarget(null, null)
      }
      activeSessionIdRef.current = created.id
      setActiveSessionId(created.id)
      setActiveSession(created)
      setActiveView('chat')
      closeSettings()
      await refreshSessions()
      return created
    },
    [
      resolveDefaultAgent,
      resolveDefaultModel,
      resolveDefaultEffort,
      settings.defaultServiceTier,
      settings.defaultPermissionMode,
      refreshSessions,
      closeSettings
    ]
  )

  const openNewSessionModal = useCallback(
    (opts?: {
      requirement?: Requirement | null
      initialStageId?: string | null
      initialProjectId?: string | null
      initialTitle?: string | null
      initialPrompt?: string | null
      initialSystemContext?: string | null
      beforeCreate?: () => Promise<void>
    }) => {
      setNewSessionModalState(current => current.open ? current : {
        open: true,
        requirement: opts?.requirement ?? null,
        initialStageId: opts?.initialStageId ?? null,
        initialProjectId: opts?.initialProjectId ?? null,
        initialTitle: opts?.initialTitle ?? null,
        initialPrompt: opts?.initialPrompt ?? null,
        initialSystemContext: opts?.initialSystemContext ?? null,
        beforeCreate: opts?.beforeCreate
      })
    },
    []
  )

  const openChatSessionModal = useCallback(() => openNewSessionModal(), [openNewSessionModal])

  const openRequirementSessionModal = useCallback(async () => {
    openNewSessionModal({
      requirement: activeRequirement,
      initialStageId: activeRequirementStage?.id ?? null
    })
  }, [openNewSessionModal, activeRequirement, activeRequirementStage?.id])

  const handleCreateSessionInProject = useCallback(
    async (project: Project) => {
      openNewSessionModal({
        requirement: null,
        initialProjectId: project.id
      })
    },
    [openNewSessionModal]
  )

  const handleConfirmNewSessionModal = useCallback(
    async (payload: NewSessionModalSubmitPayload) => {
      const continuedStageKey =
        payload.requirementId && payload.requirementStageId
          ? `${payload.requirementId}:${payload.requirementStageId}`
          : null
      const queuedContinuedContext = continuedStageKey
        ? (pendingContinuedStageContextRef.current.get(continuedStageKey) ?? null)
        : null
      const modalContextMatchesTarget =
        Boolean(newSessionModalState.initialSystemContext) &&
        (payload.requirementId ?? null) === (newSessionModalState.requirement?.id ?? null) &&
        (payload.requirementStageId ?? null) === (newSessionModalState.initialStageId ?? null)
      const resolvedInitialSystemContext =
        (modalContextMatchesTarget ? newSessionModalState.initialSystemContext : null) ??
        queuedContinuedContext
      const reuseEmpty = payload.titleSource === 'default' && !payload.initialPrompt?.trim() &&
        !newSessionModalState.beforeCreate && !resolvedInitialSystemContext
      const selectedProj = payload.projectId
        ? projectsRef.current.find((p) => p.id === payload.projectId) ?? null
        : null

      if (payload.requirementId && window.tboat?.requirements?.createSession) {
        const req =
          requirementsRef.current.find((r) => r.id === payload.requirementId) ??
          myRequirementsRef.current.find((r) => r.id === payload.requirementId) ??
          activeRequirement
        const stage =
          req?.stages.find((s) => s.id === payload.requirementStageId) ?? activeRequirementStage
        const groupSid =
          req?.groupSessionId ??
          (req ? reqGroupContextByReqId[req.id]?.groupSession?.id : null) ??
          null
        const existingCount = sessionsRef.current.filter(
          (s) => s.requirementId === payload.requirementId && s.sessionRole !== 'requirement_bot'
        ).length

        await newSessionModalState.beforeCreate?.()
        const res = await window.tboat.requirements.createSession({
          reuseEmpty,
          requirementId: payload.requirementId,
          requirementCode: req?.code ?? null,
          requirementTitle: req?.title ?? null,
          requirementStageId: payload.requirementStageId,
          requirementStageName: stage?.name ?? null,
          requirementGroupSessionId: groupSid,
          projectId: payload.projectId,
          workspacePath: selectedProj?.folderPath ?? null,
          additionalProjectIds: payload.additionalProjectIds,
          useWorktree: payload.useWorktree,
          isolate: payload.isolate,
          saveStageBinding: !payload.isolate && Boolean(payload.requirementStageId && (payload.projectId || payload.explicitDiscussion)),
          agentType: payload.agentType,
          modelId: payload.modelId,
          reasoningEffort: payload.reasoningEffort,
          serviceTier: payload.serviceTier,
          permissionMode: payload.permissionMode,
          title: payload.title || null,
          titleSource: payload.titleSource,
          requirementContextEnabled: true,
          initialSystemContext: resolvedInitialSystemContext ?? null,
          initialPrompt: payload.initialPrompt ?? null,
          tabOrder: existingCount
        })

        if (!res.ok || !res.session) {
          throw new Error(res.error || t('session.newModal.createFailed'))
        }
        if (continuedStageKey) {
          pendingContinuedStageContextRef.current.delete(continuedStageKey)
        }
        let createdSession = res.session
        if (res.initialSendResult && !res.initialSendResult.ok) {
          const initial = payload.initialPrompt?.trim()
          if (initial) {
            await window.tboat.agent.updateSession(res.session.id, { draftText: initial })
            createdSession = { ...createdSession, draftText: initial }
          }
          toast.push({
            kind: 'error',
            title: t('app.toast.sendFailed'),
            description: res.initialSendResult.error || t('app.toast.sendFailedHint')
          })
        }

        if (window.tboat?.worktrees?.getStageBindings) {
          const nextBindings = await window.tboat.worktrees.getStageBindings().catch(() => null)
          if (nextBindings) setStageProjectBindings(nextBindings)
        }
        await refreshSessions()
        const targetStageId = payload.requirementStageId ?? stage?.id ?? null
        setActiveRequirementTarget(payload.requirementId, targetStageId)
        if (targetStageId) {
          lastSessionByStage.current.set(targetStageId, res.session.id)
          void fetchAndApplyStageContext(payload.requirementId, targetStageId)
        }
        setActiveReqTabByReqId((prev) => ({
          ...prev,
          [payload.requirementId!]: { kind: 'session', sessionId: res.session!.id }
        }))
        setActiveSessionId(createdSession.id)
        setActiveSession(createdSession)
        setActiveView('chat')
        closeSettings()
        return
      }

      const created = await handleCreateSession({
        reuseEmpty,
        title: payload.title || undefined,
        titleSource: payload.titleSource,
        projectId: payload.projectId,
        workspacePath: selectedProj?.folderPath ?? null,
        isolate: payload.isolate,
        agentType: payload.agentType,
        modelId: payload.modelId,
        reasoningEffort: payload.reasoningEffort,
        serviceTier: payload.serviceTier,
        permissionMode: payload.permissionMode
      })
      if (created && payload.initialPrompt?.trim() && window.tboat?.agent?.sendMessage) {
        const initial = payload.initialPrompt.trim()
        const sent = await window.tboat.agent.sendMessage(created.id, { text: initial })
        if (!sent.ok) {
          toast.push({ kind: 'error', title: t('app.toast.sendFailed'), description: sent.error || t('app.toast.sendFailedHint') })
          await window.tboat.agent.updateSession(created.id, { draftText: initial })
          if (activeSessionIdRef.current === created.id) setRestoredComposer({ nonce: Date.now(), text: initial })
        }
        await loadSessionById(created.id, 'refresh')
      }
    },
    [
      activeRequirement,
      activeRequirementStage,
      newSessionModalState.beforeCreate,
      newSessionModalState.initialSystemContext,
      newSessionModalState.requirement?.id,
      newSessionModalState.initialStageId,
      fetchAndApplyStageContext,
      toast,
      reqGroupContextByReqId,
      refreshSessions,
      setActiveRequirementTarget,
      closeSettings,
      handleCreateSession,
      loadSessionById,
      t
    ]
  )

  const handleRecommendSessionProject = useCallback(
    async (input: RecommendSessionProjectInput): Promise<RecommendSessionProjectResult | null> => {
      if (!window.tboat?.requirements?.recommendProject) return null
      try {
        return await window.tboat.requirements.recommendProject(input)
      } catch {
        return null
      }
    },
    []
  )

  // Global Keyboard Shortcuts: ⌘N, ⌘K, ⌘B, ⌘⇧B, ⌘J, ⌘,
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      if (!mod || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === 'n') {
        e.preventDefault()
        void openChatSessionModal()
      } else if (key === 'f' && !settingsModalOpen && !commandPaletteOpen && !scheduleEditor) {
        e.preventDefault()
        setSearchCurrent(true)
        setCommandPaletteOpen(true)
      } else if (key === 'k') {
        setScheduleEditor(null)
        setSearchCurrent(false)
        e.preventDefault()
        setCommandPaletteOpen((prev) => !prev)
      } else if (key === 'b' && e.shiftKey) {
        e.preventDefault()
        handleToggleBrowser()
      } else if (key === 'b') {
        e.preventDefault()
        setSidebarCollapsed((prev) => !prev)
      } else if (key === 'j') {
        e.preventDefault()
        toggleInspectorPanel()
      } else if (key === ',') {
        e.preventDefault()
        if (settingsModalOpen) closeSettings()
        else openSettingsModal()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [openChatSessionModal, toggleInspectorPanel, handleToggleBrowser, settingsModalOpen, commandPaletteOpen, scheduleEditor, closeSettings, openSettingsModal])

  // Project CRUD
  const handleCreateProject = useCallback(
    async (input: CreateProjectInput) => {
      if (!window.tboat?.projects) return
      const created = await window.tboat.projects.create(input)
      autoMatchedSweepRef.current.clear()
      await refreshProjects()
      toast.push({ kind: 'success', title: t('app.toast.projectCreated', { name: created.name }) })
      if (isEnterpriseSpaceRef.current) {
        const myUid = authStateRef.current?.user?.id
        const reqsToSweep = myRequirementsRef.current.length ? myRequirementsRef.current : requirementsRef.current
        void sweepAutoMatchForActiveRequirements(reqsToSweep, myUid)
      }
    },
    [refreshProjects, sweepAutoMatchForActiveRequirements, toast, t]
  )

  const handleUpdateProject = useCallback(
    async (id: string, patch: UpdateProjectPatch) => {
      if (!window.tboat?.projects) return
      const updated = await window.tboat.projects.update(id, patch)
      autoMatchedSweepRef.current.clear()
      await refreshProjects()
      if (updated) {
        toast.push({ kind: 'success', title: t('app.toast.projectUpdated', { name: updated.name }) })
      }
      if (isEnterpriseSpaceRef.current) {
        const myUid = authStateRef.current?.user?.id
        const reqsToSweep = myRequirementsRef.current.length ? myRequirementsRef.current : requirementsRef.current
        void sweepAutoMatchForActiveRequirements(reqsToSweep, myUid)
      }
    },
    [refreshProjects, sweepAutoMatchForActiveRequirements, toast, t]
  )

  const handleDeleteProject = useCallback(
    async (id: string) => {
      if (!window.tboat?.projects) return
      const { ok } = await window.tboat.projects.delete(id)
      if (!ok) return
      autoMatchedSweepRef.current.clear()
      await refreshProjects()
      await refreshSessions()
      const nextSuggestions = await window.tboat.worktrees?.listStageSuggestions?.().catch(() => null)
      if (nextSuggestions) setStageProjectSuggestions(nextSuggestions)
      toast.push({ kind: 'info', title: t('app.toast.projectDeleted') })
    },
    [refreshProjects, refreshSessions, toast, t]
  )

  const selectSession = useCallback((tab: Pick<LocalSessionSummary, 'id' | 'sessionRole'>, messageId?: string) => {
    if (tab.sessionRole === 'requirement_bot') return
    void loadSessionById(tab.id, 'select', messageId)
  }, [loadSessionById])

  const handleSelectSession = useCallback(
    (id: string, messageId?: string) => {
      const target = sessionsRef.current.find(s => s.id === id)
      selectSession(target ?? { id }, messageId)
      setActiveView('chat')
      closeSettings()
    },
    [closeSettings, selectSession]
  )

  const openMessage = useCallback((id: string, messageId?: string) => {
    setScheduleEditor(null)
    handleSelectSession(id, messageId)
  }, [handleSelectSession])

  // MessageTimeline consumes the jump in its layout effect when the session renders.
  useEffect(() => {
    if (jumpMessage) setJumpMessage(null)
  }, [jumpMessage])

  const handleRenameSession = useCallback(
    async (id: string, title: string) => {
      if (!window.tboat?.agent || !title.trim()) return
      const updated = await window.tboat.agent.updateSession(id, { title: title.trim() })
      if (updated && activeSessionIdRef.current === id) setActiveSession(updated)
      await refreshSessions()
    },
    [refreshSessions]
  )

  const handleTogglePinSession = useCallback(
    async (id: string, pinned: boolean) => {
      if (!window.tboat?.agent) return
      const updated = await window.tboat.agent.updateSession(id, { pinned })
      if (updated && activeSessionIdRef.current === id) setActiveSession(updated)
      await refreshSessions()
    },
    [refreshSessions]
  )

  const handleDeleteSession = useCallback(
    async (id: string) => {
      if (!window.tboat?.agent) return
      const deleting = sessionsRef.current.find((s) => s.id === id)
      if (!deleting) return
      const confirmed = await confirm({
        title: t('sidebar.deleteChat'),
        details: deleting.title || (deleting.requirementId && deleting.tabOrder != null
          ? `${t('req.workbench.tabPrefix')} ${deleting.tabOrder + 1}`
          : t('common.newChat')),
        description: t('sidebar.confirmDeleteChat'),
        confirmLabel: t('common.delete'),
        danger: true
      })
      if (!confirmed) return
      await window.tboat.agent.deleteSession(id)
      const remaining = await refreshSessions()
      if (activeSessionIdRef.current === id) {
        const siblingReqTab = deleting?.requirementId
          ? remaining.find(
              (s) => s.requirementId === deleting.requirementId &&
                s.requirementStageId === deleting.requirementStageId && s.sessionRole !== 'requirement_bot'
            )
          : null
        if (siblingReqTab && !inGroupChat) {
          selectSession(siblingReqTab)
        } else if (deleting.requirementId) {
          // Stay inside the requirement on its pinned Group Chat tab!
          setActiveReqTabByReqId((prev) => ({
            ...prev,
            [deleting.requirementId!]: { kind: 'group_chat' }
          }))
          setActiveSessionId(null)
          setActiveSession(null)
        } else if (remaining.length > 0) {
          selectSession(remaining[0])
        } else {
          setActiveSessionId(null)
          setActiveSession(null)
        }
      }
    },
    [confirm, refreshSessions, selectSession, inGroupChat, t]
  )

  const handleUpdateActiveSession = useCallback(
    async (patch: {
      title?: string
      projectId?: string | null
      workspacePath?: string | null
      additionalDirectories?: string[]
      draftText?: string
    }, expectedId?: string) => {
      if (!window.tboat?.agent) return
      const targetId = activeSessionIdRef.current
      if (expectedId && expectedId !== targetId) return
      if (!targetId) {
        if (
          patch.draftText !== undefined &&
          !patch.title &&
          patch.workspacePath === undefined &&
          patch.projectId === undefined
        ) {
          return
        }
        await handleCreateSession({
          projectId: patch.projectId,
          workspacePath: patch.workspacePath,
          title: patch.title
        })
        return
      }
      const updated = await window.tboat.agent.updateSession(targetId, patch)
      if (updated && activeSessionIdRef.current === targetId) {
        if (
          patch.title === undefined &&
          patch.projectId === undefined &&
          patch.workspacePath === undefined &&
          patch.draftText !== undefined
        ) {
          setActiveSession((prev) =>
            prev && prev.id === targetId ? { ...prev, draftText: updated.draftText ?? '' } : prev
          )
        } else {
          setActiveSession(updated)
        }
      }
      if (
        patch.title !== undefined ||
        patch.projectId !== undefined ||
        patch.workspacePath !== undefined
      ) {
        await refreshSessions()
      }
    },
    [handleCreateSession, refreshSessions]
  )

  const handleSwitchConfig = useCallback(
    async (patch: SwitchSessionConfigPatch) => {
      if (!window.tboat?.agent) return
      const targetId = activeSessionIdRef.current
      if (!targetId) {
        await handleCreateSession({
          agentType: patch.agentType,
          modelId: patch.modelId,
          reasoningEffort: patch.reasoningEffort,
          serviceTier: patch.serviceTier,
          permissionMode: patch.permissionMode
        })
        return
      }
      const prevAgent = activeSession?.agentType
      const updated = await window.tboat.agent.switchConfig(targetId, patch)
      if (updated && activeSessionIdRef.current === targetId) {
        setActiveSession(updated)
      }
      await refreshSessions()
      if (patch.agentType && prevAgent && patch.agentType !== prevAgent) {
        toast.push({
          kind: 'info',
          title: t('app.toast.switchedAgent', {
            agent: agentName(patch.agentType)
          }),
          description: t('app.toast.switchedAgentDesc')
        })
      } else if (patch.permissionMode) {
        toast.push({
          kind: 'info',
          title: t('app.toast.switchedPermission', {
            label: PERMISSION_MODE_META[patch.permissionMode].label
          })
        })
      }
    },
    [activeSession?.agentType, handleCreateSession, refreshSessions, toast, t]
  )

  const handleSendMessage = useCallback(
    async (input: SendMessageInput) => {
      if (!window.tboat?.agent) return
      let sessionId = activeSessionIdRef.current
      if (!sessionId) {
        const created = await handleCreateSession()
        if (!created) return
        sessionId = created.id
      }

      const res = await window.tboat.agent.sendMessage(sessionId, input).catch((err: unknown) => ({
        ok: false, error: err instanceof Error ? err.message : String(err)
      }))
      if (!res.ok) {
        toast.push({
          kind: 'error',
          title: t('app.toast.sendFailed'),
          description: res.error || t('app.toast.sendFailedHint')
        })
        return false
      }
      if (input.steer || (input.goalAction && input.goalAction !== 'resume')) return true

      void refreshSessions()
    },
    [handleCreateSession, refreshSessions, toast, t]
  )

  const handleEnqueueMessage = useCallback(
    async (input: SendMessageInput) => {
      const id = activeSessionIdRef.current
      if (!id || !window.tboat?.agent?.enqueueMessage) return false
      const res = await window.tboat.agent.enqueueMessage(id, input).catch((err: unknown) => ({
        ok: false, queuedMessages: [], error: err instanceof Error ? err.message : String(err)
      }))
      if (!res.ok) {
        toast.push({ kind: 'error', title: res.error || t('app.toast.enqueueFailed') })
        return false
      }
      setActiveSession((prev) =>
        prev && prev.id === id ? { ...prev, queuedMessages: res.queuedMessages } : prev
      )
      toast.push({
        kind: 'info',
        title: t('app.toast.enqueued', { count: res.queuedMessages.length })
      })
      return true
    },
    [toast, t]
  )

  const handleRemoveQueuedMessage = useCallback(async (queueId: string) => {
    const id = activeSessionIdRef.current
    if (!id || !window.tboat?.agent?.removeQueuedMessage) return
    const res = await window.tboat.agent.removeQueuedMessage(id, queueId)
    setActiveSession((prev) =>
      prev && prev.id === id ? { ...prev, queuedMessages: res.queuedMessages } : prev
    )
  }, [])

  const handleInterruptAndSendQueued = useCallback(
    async (item: QueuedMessage) => {
      const id = activeSessionIdRef.current
      if (!id || !window.tboat?.agent) return
      const current = await window.tboat.agent.getSession(id)
      if (id !== activeSessionIdRef.current || current?.compactionStartedAt || !current?.queuedMessages.some(q => q.id === item.id)) return
      if (current.status === 'running') {
        await handleSendMessage({ text: item.text, steer: true, queuedId: item.id })
      } else if (current.status !== 'waiting_approval') {
        await handleSendMessage({ text: item.text, queuedId: item.id })
      }
    },
    [handleSendMessage]
  )

  const handleAbortTurn = useCallback(async () => {
    const id = activeSessionIdRef.current
    if (!id || !window.tboat?.agent) return
    try {
      await window.tboat.agent.abortTurn(id)
    } catch (err) {
      toast.push({ kind: 'error', title: err instanceof Error ? err.message : String(err) })
    }
  }, [toast])

  const handleRespondApproval = useCallback(
    async (approvalId: string, decision: ApprovalDecision, targetSessionId?: string) => {
      const id = targetSessionId || activeSessionIdRef.current
      if (!id || !window.tboat?.agent) return
      const res = await window.tboat.agent.respondApproval(id, approvalId, decision)
      if (!res.ok) {
        toast.push({ kind: 'error', title: t('app.toast.approvalFailed'), description: res.error || '' })
      }
    },
    [toast, t]
  )

  const handleRespondAskQuestion = useCallback(
    async (questionId: string, input: RespondAskQuestionInput, targetSessionId?: string) => {
      const id = targetSessionId || activeSessionIdRef.current
      if (!id || !window.tboat?.agent?.respondAskQuestion) return
      const res = await window.tboat.agent.respondAskQuestion(id, questionId, input)
      if (!res.ok) {
        toast.push({ kind: 'error', title: t('app.toast.answerFailed'), description: res.error || '' })
      }
    },
    [toast, t]
  )

  const hydrateNativeSubagentTrace = useCallback(
    (ownerSessionId: string, targetSubagentId: string, opts?: { force?: boolean }) => {
      if (!ownerSessionId || !targetSubagentId || !window.tboat?.agent?.readSubagentTrace) return
      const traceKey = `${ownerSessionId}:${targetSubagentId}`
      if (pendingNativeTraceRef.current.has(traceKey)) return
      if (!opts?.force && attemptedNativeTraceRef.current.has(traceKey)) return
      pendingNativeTraceRef.current.add(traceKey)
      attemptedNativeTraceRef.current.add(traceKey)
      const expectedRootId = activeSessionIdRef.current
      const patchSubagentMessages = (
        messages: LocalMessage[],
        blocks: LocalMessageBlock[]
      ): { nextMessages: LocalMessage[]; changed: boolean } => {
        let changed = false
        const nextMessages = messages.map((m) => {
          if (!m.subagents?.some((a) => a.id === targetSubagentId)) return m
          const nextSubagents = m.subagents.map((a) => {
            if (a.id !== targetSubagentId || (a.blocks && a.blocks.length > 0)) return a
            changed = true
            const counts = countSubagentPendingPrompts(blocks)
            return {
              ...a,
              blocks,
              ...counts
            }
          })
          return { ...m, subagents: nextSubagents }
        })
        return { nextMessages, changed }
      }
      void window.tboat.agent
        .readSubagentTrace(ownerSessionId, targetSubagentId)
        .then((blocks) => {
          if (!blocks?.length || !expectedRootId || activeSessionIdRef.current !== expectedRootId) return
          if (ownerSessionId === expectedRootId) {
            setActiveSession((prev) => {
              if (!prev || prev.id !== ownerSessionId) return prev
              const { nextMessages, changed } = patchSubagentMessages(prev.messages, blocks)
              return changed ? { ...prev, messages: nextMessages } : prev
            })
          } else {
            setSubagentSessionsById((prev) => {
              const cur = prev[ownerSessionId]
              if (!cur) return prev
              const { nextMessages, changed } = patchSubagentMessages(cur.messages, blocks)
              if (!changed) return prev
              const next = { ...prev, [ownerSessionId]: { ...cur, messages: nextMessages } }
              subagentSessionsRef.current = next
              return next
            })
          }
        })
        .catch(() => undefined)
        .finally(() => {
          pendingNativeTraceRef.current.delete(traceKey)
        })
    },
    []
  )

  const handleCancelSubagent = useCallback(
    async (subagentId: string, targetParentSessionId?: string) => {
      const parentId = targetParentSessionId || activeSessionIdRef.current
      if (!parentId || !window.tboat?.agent?.cancelSubagent) return
      try {
        const res = await window.tboat.agent.cancelSubagent(parentId, subagentId)
        if (!res.ok) {
          toast.push({
            kind: 'error',
            title: getLocale().startsWith('zh') ? '停止子 Agent 失败' : 'Failed to stop subagent'
          })
        }
      } catch (err) {
        toast.push({ kind: 'error', title: err instanceof Error ? err.message : String(err) })
      }
    },
    [toast]
  )

  const handleReplySubagentQuestion = useCallback(
    async (
      questionId: string,
      answer: string,
      targetParentSessionId?: string
    ): Promise<boolean> => {
      const parentId = targetParentSessionId || activeSessionIdRef.current
      const trimmed = answer.trim()
      if (!parentId || !questionId || !trimmed || !window.tboat?.agent?.replySubagentQuestion) {
        return false
      }
      try {
        const res = await window.tboat.agent.replySubagentQuestion(parentId, questionId, trimmed)
        if (!res.ok) {
          toast.push({
            kind: 'error',
            title: t('app.toast.answerFailed'),
            description: res.error || ''
          })
          return false
        }
        return true
      } catch (err) {
        toast.push({
          kind: 'error',
          title: t('app.toast.answerFailed'),
          description: err instanceof Error ? err.message : String(err)
        })
        return false
      }
    },
    [toast, t]
  )

  const handleRemoveSubagentQueuedMessage = useCallback(
    async (childSessionId: string, queueId: string) => {
      if (!childSessionId || !queueId || !window.tboat?.agent?.removeQueuedMessage) return
      try {
        const res = await window.tboat.agent.removeQueuedMessage(childSessionId, queueId)
        setSubagentSessionsById((prev) => {
          const cur = prev[childSessionId]
          if (!cur) return prev
          const updated = { ...cur, queuedMessages: res.queuedMessages }
          const next = { ...prev, [childSessionId]: updated }
          subagentSessionsRef.current = next
          return next
        })
      } catch (err) {
        toast.push({ kind: 'error', title: err instanceof Error ? err.message : String(err) })
      }
    },
    [toast]
  )

  const handlePromoteSubagent = useCallback(
    async (childSessionId: string) => {
      if (!window.tboat?.agent?.promoteSubagent) return
      try {
        const promoted = await window.tboat.agent.promoteSubagent(childSessionId)
        if (!promoted) {
          toast.push({
            kind: 'error',
            title: getLocale().startsWith('zh') ? '无法在侧边栏打开该子会话' : 'Failed to open standalone session'
          })
          return
        }
        if (childSessionId in subagentSessionsRef.current) {
          const nextRef = { ...subagentSessionsRef.current }
          delete nextRef[childSessionId]
          subagentSessionsRef.current = nextRef
        }
        setSubagentSessionsById((prev) => {
          if (!(childSessionId in prev)) return prev
          const next = { ...prev }
          delete next[childSessionId]
          return next
        })
        setSubagentSelection((prev) => (prev?.agentId === childSessionId ? null : prev))
        const refreshed = await refreshSessions()
        const tab = refreshed.find((s) => s.id === promoted.id)
        if (tab) {
          selectSession(tab)
        } else {
          await loadSessionById(promoted.id, 'select')
        }
        setActiveView('chat')
      } catch (err) {
        toast.push({ kind: 'error', title: err instanceof Error ? err.message : String(err) })
      }
    },
    [refreshSessions, selectSession, loadSessionById, toast]
  )

  const handleSendToSubagent = useCallback(
    async (childSessionId: string, prompt: string): Promise<boolean> => {
      const text = prompt.trim()
      if (!text || !window.tboat?.agent) return false
      try {
        const child = subagentSessionsRef.current[childSessionId]
        if (child?.status === 'running') {
          const steered = await window.tboat.agent.sendMessage(childSessionId, { text, steer: true })
          if (steered.ok) return true
          const queued = await window.tboat.agent.enqueueMessage(childSessionId, { text })
          if (!queued.ok) {
            toast.push({ kind: 'error', title: queued.error || t('app.toast.sendFailed') })
            return false
          }
          return true
        }
        if (child?.status === 'waiting_approval') {
          const queued = await window.tboat.agent.enqueueMessage(childSessionId, { text })
          if (!queued.ok) {
            toast.push({ kind: 'error', title: queued.error || t('app.toast.sendFailed') })
            return false
          }
          return true
        }
        const res = await window.tboat.agent.sendMessage(childSessionId, { text })
        if (!res.ok) {
          toast.push({ kind: 'error', title: res.error || t('app.toast.sendFailed') })
          return false
        }
        if (res.userMessage && res.assistantMessageId) {
          const { userMessage, assistantMessageId } = res
          setSubagentSessionsById((prev) => {
            const cur = prev[childSessionId]
            if (!cur || cur.messages.some((m) => m.id === assistantMessageId)) return prev
            return {
              ...prev,
              [childSessionId]: {
                ...cur,
                status: 'running',
                lastError: null,
                messages: [
                  ...cur.messages,
                  userMessage,
                  {
                    id: assistantMessageId,
                    role: 'assistant',
                    createdAt: new Date().toISOString(),
                    blocks: []
                  }
                ]
              }
            }
          })
        }
        return true
      } catch (err) {
        toast.push({ kind: 'error', title: err instanceof Error ? err.message : String(err) })
        return false
      }
    },
    [toast, t]
  )

  const handleSubagentWorktreeRemoved = useCallback(
    (childSessionId: string) => {
      const expectedParentId = activeSessionIdRef.current
      void window.tboat?.agent?.getSession(childSessionId).then((fresh) => {
        if (!fresh || !expectedParentId || activeSessionIdRef.current !== expectedParentId) {
          return
        }
        if (
          fresh.subagentMeta?.parentSessionId &&
          fresh.subagentMeta.parentSessionId !== expectedParentId &&
          !isDescendantOfSession(fresh, expectedParentId, subagentSessionsRef.current)
        ) {
          return
        }
        setSubagentSessionsById((prev) => {
          const next = { ...prev, [fresh.id]: fresh }
          subagentSessionsRef.current = next
          return next
        })
      }).catch(() => undefined)
    },
    []
  )

  const handleForkSession = useCallback(
    async (targetSessionId?: string, upToMessageId?: string, choice?: PersonalWorktreeOptions | null) => {
      const sid = targetSessionId || activeSessionIdRef.current
      if (!sid || !window.tboat?.agent?.forkSession) return
      const source = sessionsRef.current.find(s => s.id === sid)
      if (choice === undefined && source?.workspacePath && !source.groupSessionId && source.sessionRole !== 'requirement_bot') {
        setForkDialog({ source, upTo: upToMessageId })
        return
      }
      const forked = await window.tboat.agent.forkSession(sid, upToMessageId, choice ?? undefined)
      if (!forked) {
        toast.push({ kind: 'error', title: t('app.toast.forkFailed') })
        return
      }
      const tab = (await refreshSessions()).find(s => s.id === forked.id)
      if (!tab) return
      selectSession(tab)
      setActiveView('chat')
      toast.push({ kind: 'success', title: t('app.toast.forked', { title: forked.title }) })
    },
    [refreshSessions, selectSession, toast, t]
  )

  const handleForkCurrentSession = useCallback(
    (upToId?: string) => handleForkSession(undefined, upToId),
    [handleForkSession]
  )

  const handleRewindSession = useCallback(
    async (messageId: string, options: RewindOptions) => {
      const sid = activeSessionIdRef.current
      if (!sid || !window.tboat?.agent?.rewindSession) return false
      const res = await window.tboat.agent.rewindSession(sid, messageId, options)
      if (!res.ok || !res.session) {
        toast.push({ kind: 'error', title: res.error || t('app.toast.rewindFailed') })
        return false
      }
      if (activeSessionIdRef.current === sid) {
        setActiveSession(res.session)
        if (options.mode !== 'chat') window.dispatchEvent(new Event('tboat:workspace-changed'))
        if (options.mode !== 'code') {
          setRestoredComposer({
            nonce: Date.now(),
            text: res.restoredText || '',
            attachments: res.restoredAttachments
          })
        }
      }
      await refreshSessions()
      toast.push({ kind: 'info', title: options.mode === 'code'
        ? (getLocale().startsWith('zh') ? '已还原所选文件' : 'Selected files restored') : t('app.toast.rewound') })
      return true
    },
    [refreshSessions, toast, t]
  )

  const handleCompactSession = useCallback(async () => {
    const sid = activeSessionIdRef.current
    if (!sid || !window.tboat?.agent?.compactSession) return
    const res = await window.tboat.agent.compactSession(sid)
    if (res.stopped) return
    if (!res.ok) {
      toast.push({ kind: 'error', title: t('app.toast.compactFailed'), description: res.error || '' })
      return
    }
    await refreshSessions()
    if (activeSessionIdRef.current !== sid) toast.push({ kind: 'success', title: t('app.toast.compacted') })
  }, [refreshSessions, toast, t])

  const handleSkipAutoCompact = useCallback(async () => {
    const sid = activeSessionIdRef.current
    if (!sid || !window.tboat?.agent?.skipAutoCompact) return
    await window.tboat.agent.skipAutoCompact(sid)
  }, [])

  const handleViewExtractedKnowledge = useCallback((item: ExtractedKnowledgeItem) => {
    if (item.scope === 'personal') {
      navigateKnowledge({ page: item.kind === 'skill' ? 'personal-skills' : 'personal-memories' })
    } else if (item.kind === 'skill' && item.status === 'draft') {
      navigateKnowledge({ page: 'personal-skills', tab: 'drafts' })
    } else if (
      item.kind === 'skill' &&
      (item.status === 'deprecated' || item.action === 'mark_deprecated')
    ) {
      navigateKnowledge({ page: 'personal-skills', tab: 'inactive' })
    } else {
      navigateKnowledge({
        page: item.kind === 'skill' ? 'skills' : 'memories',
        detailId: item.id
      })
    }
    setActiveView('knowledge')
  }, [])

  const canUndoExtractedKnowledge = useCallback(
    (item: ExtractedKnowledgeItem): boolean => {
      if (item.undoable === false) return false
      const supported =
        item.action === 'add' ||
        item.action === 'create' ||
        item.action === 'patch' ||
        item.action === 'replace' ||
        item.action === 'edit' ||
        item.action === 'flag_conflict' ||
        item.action === 'mark_stale' ||
        item.action === 'mark_deprecated'
      if (!supported) return false
      if (
        item.scope !== 'personal' &&
        item.kind === 'skill' &&
        item.action === 'mark_deprecated'
      ) {
        return hasMinRole(authState?.activeRole, 'admin')
      }
      return true
    },
    [authState?.activeRole]
  )

  const handleUndoExtractedKnowledge = useCallback(
    async (item: ExtractedKnowledgeItem): Promise<boolean> => {
      const zh = getLocale().startsWith('zh')
      if (!canUndoExtractedKnowledge(item)) {
        if (
          item.scope !== 'personal' &&
          item.kind === 'skill' &&
          item.action === 'mark_deprecated'
        ) {
          toast.push({
            kind: 'warning',
            title: zh ? '恢复已停用的团队 Skill 需管理员操作' : 'Restoring a deprecated team skill requires admin role'
          })
        }
        return false
      }
      const isCreate = item.action === 'add' || item.action === 'create'
      const isMarkDeprecated = item.action === 'mark_deprecated'
      const isUpdate =
        item.action === 'patch' ||
        item.action === 'replace' ||
        item.action === 'edit' ||
        item.action === 'flag_conflict' ||
        item.action === 'mark_stale'
      if (!isCreate && !isUpdate && !isMarkDeprecated) {
        return false
      }
      const targetVersion =
        item.previousVersion ?? (item.version && item.version > 1 ? item.version - 1 : undefined)
      let toastTitle = isUpdate
        ? (zh ? `已回滚「${item.title}」至上一版本` : `Rolled back "${item.title}" to previous version`)
        : (zh ? `已撤销「${item.title}」` : `Undid "${item.title}"`)
      try {
        if (item.scope === 'personal') {
          if (item.kind === 'memory') {
            const res = isCreate
              ? await window.tboat.personal.deleteMemory(item.id)
              : await window.tboat.personal.rollbackMemory(item.id, targetVersion)
            if (!res.ok) {
              toast.push({
                kind: 'error',
                title: zh ? '撤销本机个人记忆失败' : 'Failed to undo local personal memory',
                description: res.error || ''
              })
              return false
            }
          } else {
            const slug = item.slug || item.id
            const res = isCreate
              ? await window.tboat.personal.deleteSkill(slug)
              : await window.tboat.personal.rollbackSkill(slug, targetVersion)
            if (!res.ok) {
              toast.push({
                kind: 'error',
                title: zh ? '撤销本机个人 Skill 失败' : 'Failed to undo local personal skill',
                description: res.error || ''
              })
              return false
            }
          }
        } else if (item.kind === 'memory') {
          const res = isCreate
            ? await window.tboat.enterprise.deleteMemory(item.id)
            : await window.tboat.enterprise.rollbackMemory(item.id, {
                targetVersion,
                reason: zh ? '对话卡片一键撤销' : 'Undone from chat card'
              })
          if (!res.ok) {
            toast.push({
              kind: 'error',
              title: zh ? '撤销团队记忆失败' : 'Failed to undo team memory',
              description: res.error || ''
            })
            return false
          }
        } else if (item.status === 'draft') {
          let draftVersion =
            typeof item.version === 'number' && Number.isFinite(item.version)
              ? item.version
              : undefined
          if (draftVersion === undefined) {
            const detail = await enterpriseApi<{
              skill: ServerSkill
              versions: ServerSkillVersion[]
            }>('GET', `/api/v1/skills/${encodeURIComponent(item.id)}`)
            const draftRow = detail.versions
              .filter((v) => v.status === 'draft')
              .sort((a, b) => b.version - a.version)[0]
            draftVersion =
              draftRow?.version ??
              (detail.skill.latestVersionStatus === 'draft'
                ? detail.skill.currentVersion
                : undefined)
          }
          if (draftVersion === undefined) {
            toast.push({
              kind: 'error',
              title: zh ? '撤回技能草稿失败' : 'Failed to withdraw skill draft',
              description: zh ? '未找到待审核草稿版本' : 'No pending draft version found'
            })
            return false
          }
          const res = await window.tboat.enterprise.withdrawTeamSkillDraft(item.id, draftVersion)
          if (!res.ok) {
            toast.push({
              kind: 'error',
              title: zh ? '撤回技能草稿失败' : 'Failed to withdraw skill draft',
              description: res.error || ''
            })
            return false
          }
          void window.tboat.enterprise.syncSkillsNow({ forceFlushAgy: true }).catch(() => undefined)
          toastTitle = zh
            ? `已撤回技能草稿「${item.title}」`
            : `Withdrew skill draft "${item.title}"`
        } else if (isMarkDeprecated) {
          await enterpriseApi(
            'POST',
            `/api/v1/skills/${encodeURIComponent(item.id)}/restore`,
            {}
          )
          void window.tboat.enterprise.syncSkillsNow({ forceFlushAgy: true }).catch(() => undefined)
          toastTitle = zh
            ? `已恢复技能「${item.title}」`
            : `Restored skill "${item.title}"`
        } else {
          if (isCreate) {
            await enterpriseApi(
              'POST',
              `/api/v1/skills/${encodeURIComponent(item.id)}/deprecate`,
              {}
            )
          } else {
            await enterpriseApi(
              'POST',
              `/api/v1/skills/${encodeURIComponent(item.id)}/rollback`,
              {
                ...(targetVersion !== undefined ? { targetVersion } : {}),
                reason: zh ? '对话卡片一键撤销' : 'Undone from chat card'
              }
            )
          }
          void window.tboat.enterprise.syncSkillsNow({ forceFlushAgy: true }).catch(() => undefined)
        }
        markKnowledgeUndone(item)
        toast.push({
          kind: 'info',
          title: toastTitle
        })
        return true
      } catch (err) {
        toast.push({
          kind: 'error',
          title: zh ? '撤销失败' : 'Undo failed',
          description: err instanceof Error ? err.message : ''
        })
        return false
      }
    },
    [canUndoExtractedKnowledge, markKnowledgeUndone, toast]
  )

  const handleExportMarkdown = useCallback(
    async (targetSessionId?: string) => {
      const sid = targetSessionId || activeSessionIdRef.current
      if (!sid || !window.tboat?.agent?.exportMarkdown) return
      const res = await window.tboat.agent.exportMarkdown(sid)
      if (res.canceled) return
      if (!res.ok) {
        toast.push({ kind: 'error', title: t('app.toast.exportFailed'), description: res.error || '' })
        return
      }
      toast.push({
        kind: 'success',
        title: t('app.toast.exported'),
        description: res.savedPath ? basename(res.savedPath) : undefined
      })
    },
    [toast, t]
  )

  // Message actions reveal a tool. Only the rail and shortcuts toggle it.
  const handleInspectFile = useCallback((path: string) => {
    setFocusedDiffFile(path)
    setInspectorTab('changes')
    setInspectorOpen(true)
  }, [])

  const handleRevealBrowser = useCallback(() => {
    setInspectorTab('browser')
    setInspectorOpen(true)
  }, [])

  const fileWorkspace = capabilityCwd
  const [openFiles, setOpenFiles] = useState<{
    scope: typeof capabilityScope
    tabs: FileLinkTarget[]
    current: FileLinkTarget
  } | null>(null)
  const fileView = openFiles?.scope === capabilityScope ? openFiles : null

  // The rail follows the latest reply. An explicit click in history opens just that reply.
  const latestMessage = inspectorSession?.messages.at(-1)
  const selection = subagentSelection && subagentSelection.sessionId === inspectorSession?.id &&
    subagentSelection.latestMessageId === latestMessage?.id ? subagentSelection : null
  const subagentMessage = selection && selection.messageId !== latestMessage?.id
    ? inspectorSession?.messages.find(m => m.id === selection.messageId)
    : latestMessage
  const subagentParentTurnLive = useMemo(
    () => isParentTurnLiveForMessage(inspectorSession, subagentMessage),
    [inspectorSession, subagentMessage]
  )

  const handleInspectSubagent = useCallback(
    (agentId: string, messageId = subagentMessage?.id) => {
      if (!inspectorSession || !latestMessage || !messageId) return
      setSubagentSelection({ sessionId: inspectorSession.id, latestMessageId: latestMessage.id, messageId, agentId })
      setInspectorTab('subagents')
      setInspectorOpen(true)
    },
    [inspectorSession?.id, latestMessage?.id, subagentMessage?.id]
  )

  const subagentEntries = useMemo<SubagentInspectorEntry[]>(() => {
    if (!inspectorSession || subagentMessage?.role !== 'assistant') return []
    const byId = new Map<string, SubagentInspectorEntry>()
    const children = new Map<string, LocalSession>()
    const sessions = Object.values(subagentSessionsById)

    // Only follow TBoat descendants rooted in this reply, including children whose
    // parent card hasn't arrived yet. Other replies can have live children too.
    for (const child of sessions) {
      const meta = child.subagentMeta
      if (meta?.parentSessionId !== inspectorSession.id) continue
      const belongs = meta.parentMessageId
        ? meta.parentMessageId === subagentMessage.id
        : subagentMessage.subagents?.some(a => a.childSessionId === child.id || a.id === meta.subagentId)
      if (belongs) children.set(child.id, child)
    }
    for (const parent of children.values()) {
      for (const child of sessions) {
        if (child.subagentMeta?.parentSessionId === parent.id) children.set(child.id, child)
      }
    }

    const addMessage = (msg: LocalMessage, ownerSessionId: string, depth: number) => {
      for (const agent of msg.subagents ?? []) {
        const prev = byId.get(agent.id)
        byId.set(agent.id, {
          agent: prev ? {
            ...prev.agent,
            ...agent,
            blocks: agent.blocks ?? prev.agent.blocks,
            planSteps: agent.planSteps ?? prev.agent.planSteps
          } : agent,
          parentMessageId: msg.id,
          ownerSessionId,
          depth,
          childSession: children.get(agent.childSessionId || agent.id) ?? null
        })
      }
    }
    addMessage(subagentMessage, inspectorSession.id, 1)
    for (const child of children.values()) {
      for (const msg of child.messages) addMessage(msg, child.id, (child.subagentMeta?.depth ?? 1) + 1)
    }

    for (const child of children.values()) {
      const subId = child.subagentMeta?.subagentId || child.id
      if (byId.has(subId) || byId.has(child.id) ||
        Array.from(byId.values()).some(e => e.agent.childSessionId === child.id)) continue
      byId.set(subId, {
        parentMessageId: child.subagentMeta?.parentMessageId ?? '',
        childSession: child,
        ownerSessionId: child.subagentMeta?.parentSessionId ?? inspectorSession.id,
        depth: child.subagentMeta?.depth ?? 1,
        agent: {
          id: subId,
          source: 'tboat',
          childSessionId: child.id,
          agentType: child.agentType,
          role: child.subagentMeta?.role ?? null,
          title: child.title,
          model: child.modelId ?? undefined,
          reasoningEffort: child.reasoningEffort ?? null,
          workspacePath: child.workspacePath,
          worktreeBranch: child.worktreeBranch ?? null,
          status:
            child.status === 'waiting_approval'
              ? 'requires_action'
              : child.status === 'running'
                ? 'running'
                : child.status === 'error'
                  ? 'errored'
                  : 'completed',
          startedAt: child.createdAt,
          updatedAt: child.updatedAt
        }
      })
    }

    return Array.from(byId.values())
  }, [inspectorSession, subagentMessage, subagentSessionsById])

  const selectedSubagent = useMemo(() => {
    const explicit = selection && subagentEntries.find(({ agent }) =>
      agent.id === selection.agentId || agent.childSessionId === selection.agentId)
    return explicit ??
      subagentEntries.find(e => isSubagentNeedsInputStatus(resolveEffectiveSubagentStatus(e.agent, e.childSession))) ??
      subagentEntries.find(e => isSubagentRunningStatus(resolveEffectiveSubagentStatus(e.agent, e.childSession))) ??
      subagentEntries.at(-1) ?? null
  }, [selection, subagentEntries])

  const { subagentsRunning, subagentPendingPromptCount } = useMemo(() => {
    let running = false
    let pending = 0
    const seenApprovalIds = new Set<string>()
    const seenQuestionIds = new Set<string>()
    for (const entry of subagentEntries) {
      const status = resolveEffectiveSubagentStatus(entry.agent, entry.childSession)
      if (isSubagentRunningStatus(status)) running = true
      const prompts = getSubagentPendingPrompts(entry.agent, entry.childSession)
      if (prompts.pendingApprovals.length > 0 || prompts.pendingQuestions.length > 0) {
        for (const a of prompts.pendingApprovals) seenApprovalIds.add(a.approvalId)
        for (const q of prompts.pendingQuestions) seenQuestionIds.add(q.questionId)
      } else {
        const isNestedNative = Boolean(
          entry.agent.source !== 'tboat' &&
            entry.ownerSessionId &&
            entry.ownerSessionId !== inspectorSession?.id
        )
        if (!isNestedNative) {
          pending += (entry.agent.pendingApprovalCount ?? 0) + (entry.agent.pendingQuestionCount ?? 0)
        }
      }
      if (entry.agent.pendingParentQuestion) pending += 1
    }
    return {
      subagentsRunning: running,
      subagentPendingPromptCount: pending + seenApprovalIds.size + seenQuestionIds.size
    }
  }, [subagentEntries, inspectorSession?.id])

  useEffect(() => {
    if (openFiles && !fileView) setOpenFiles(null)
    if (inspectorTab === 'preview' && !fileView) {
      setInspectorOpen(false)
      setInspectorTab('files')
    }
    if (!inspectorOpen || inspectorTab !== 'subagents') setSubagentSelection(null)
    if (inspectorTab === 'subagents' && !sessionPending && subagentEntries.length === 0) {
      setInspectorOpen(false)
      setInspectorTab('files')
    }
  }, [openFiles, fileView, inspectorOpen, inspectorTab, sessionPending, subagentEntries.length])

  const inspected = inspectorOpen && inspectorTab === 'subagents' ? selectedSubagent : null
  const childToLoad = inspected?.agent.source === 'tboat' && !inspected.childSession
    ? inspected.agent.childSessionId || inspected.agent.id : null
  const traceToLoad = inspected && inspected.agent.source !== 'tboat' && !inspected.agent.blocks?.length
    ? inspected.agent.id : null
  const traceOwner = inspected?.ownerSessionId
  useEffect(() => {
    if (childToLoad) void hydrateSubagentSession(childToLoad)
    if (traceOwner && traceToLoad) {
      // An explicit click can request a trace again if the initial read returned no blocks.
      hydrateNativeSubagentTrace(traceOwner, traceToLoad, { force: selection?.agentId === traceToLoad })
    }
  }, [childToLoad, traceOwner, traceToLoad, selection, hydrateSubagentSession, hydrateNativeSubagentTrace])

  const openFileTab = useCallback((target: FileLinkTarget) => {
    setOpenFiles(prev => {
      const tabs = prev?.scope === capabilityScope ? [...prev.tabs] : []
      const index = tabs.findIndex(
        tab => tab.path === target.path && (tab.workspacePath ?? '') === (target.workspacePath ?? '')
      )
      if (index < 0) tabs.push(target)
      else tabs[index] = target
      return { scope: capabilityScope, tabs, current: target }
    })
    setInspectorTab('preview')
    setInspectorOpen(true)
  }, [capabilityScope])

  const closeFileTab = (target: FileLinkTarget) => {
    if (!fileView) return
    const tabs = fileView.tabs.filter(tab => tab !== target)
    const current = target === fileView.current
      ? tabs[Math.min(fileView.tabs.indexOf(target), tabs.length - 1)]
      : fileView.current
    setOpenFiles(current ? { ...fileView, tabs, current } : null)
  }

  const handleFileLink = useCallback<FileLinkHandler>(async (target, action = 'preview') => {
    if (action === 'preview') {
      openFileTab(target)
      return
    }
    try {
      await window.tboat.workspace.fileLinkAction(target.workspacePath ?? fileWorkspace, target.path, action)
      if (action === 'copy') toast.push({ kind: 'success', title: t('common.copied') })
    } catch (err) {
      toast.push({ kind: 'error', title: t('common.operationFailed'), description: String(err) })
    }
  }, [fileWorkspace, openFileTab, t, toast])

  const handlePickFolderFromInspector = useCallback(async () => {
    if (!window.tboat?.workspace) return
    const res = await window.tboat.workspace.pickFolder()
    if (!res.canceled && res.path) {
      await handleUpdateActiveSession({ workspacePath: res.path })
    }
  }, [handleUpdateActiveSession])

  const loadRequirementGroupContext = useCallback(
    async (reqId: string, opts?: { silent?: boolean }) => {
      if (!window.tboat?.enterprise?.getRequirementGroupContext) return null
      if (!opts?.silent) setReqGroupLoading(true)
      try {
        const res = await window.tboat.enterprise.getRequirementGroupContext(reqId, {
          limit: REQUIREMENT_GROUP_MESSAGE_LIMIT,
          compact: false
        })
        if (res.ok && res.data) {
          const data: RequirementGroupContextResponse = {
            ...res.data,
            messages: res.data.messages.map((m) => mergeResolvedBotActionsOnMessage(m))
          }
          setReqGroupContextByReqId((prev) => ({ ...prev, [reqId]: data }))
          if (data.requirement) {
            upsertRequirementInState(data.requirement)
          }
          if (window.tboat?.requirements?.listMentionTriage) {
            const triages = await window.tboat.requirements
              .listMentionTriage({ requirementId: reqId })
              .catch(() => [])
            if (Array.isArray(triages) && triages.length > 0) {
              setTriageByMessageId((prev) => {
                const next = { ...prev }
                for (const rec of triages) {
                  if (FORMAL_WORKFLOW_TRIAGE_CARD_KINDS.has(rec.cardKind)) {
                    next[rec.messageId] = rec
                  }
                }
                return next
              })
            }
          }
          return data
        }
        return null
      } finally {
        if (!opts?.silent) setReqGroupLoading(false)
      }
    },
    [upsertRequirementInState]
  )
  loadRequirementGroupContextRef.current = loadRequirementGroupContext

  // Open the stage's own tab. A requirement can span several projects and several parallel stages.
  const focusStageWorkspace = useCallback(async (
    req: Requirement,
    stage: RequirementStage | null,
    opts?: { group?: boolean; draft?: string; continuedFrom?: RequirementStage }
  ) => {
    const sourceId = activeSessionIdRef.current
    const from = opts?.continuedFrom
    const showGroup = () => {
      setActiveRequirementTarget(req.id, stage?.id ?? null)
      setActiveReqTabByReqId((prev) => ({ ...prev, [req.id]: { kind: 'group_chat' } }))
      activeSessionIdRef.current = null
      setActiveSessionId(null)
      setActiveSession(null)
      if (stage) void fetchAndApplyStageContext(req.id, stage.id)
    }
    if (!stage || opts?.group) return showGroup()

    // Keep the current conversation mounted while a personal continuation is being saved.
    const request = ++stageFocusSeqRef.current
    const [list, note] = await Promise.all([
      refreshSessions(),
      from && window.tboat?.requirements?.getStageNote
        ? window.tboat.requirements.getStageNote({ requirementId: req.id, stageId: from.id }).catch(() => null)
        : null
    ])
    if (stageFocusSeqRef.current !== request) return
    const tabs = list.filter((s) => s.requirementId === req.id && s.sessionRole !== 'requirement_bot')
    const binding = stageProjectBindingsRef.current[stage.id]
    const stageTabs = tabs.filter((s) => s.requirementStageId === stage.id)
    const preferred = lastSessionByStage.current.get(stage.id)
    const matching = stageTabs.filter((s) => matchesStageProjects(s, binding))
    const target = matching.find((s) => s.id === preferred) ?? matching.find((s) => s.id === sourceId) ??
      matching.at(0)
    // A continued tab keeps its own projects. Leave defaults for new tabs and explicit drafts alone.
    const previous = !target && !opts?.draft ? stageTabs.find((s) => s.id === preferred) : undefined
    const tab = target ?? previous ?? (from && tabs.find((s) => s.id === sourceId &&
      s.requirementStageId === from.id && !s.groupSessionId && s.peerTask?.kind !== 'review'))

    const continuedContext = from
      ? [
          `[${req.code}] ${from.name} → ${stage.name} (stage_id="${stage.id}")`,
          note?.ok ? note.note?.markdown?.trim() : null
        ]
          .filter(Boolean)
          .join('\n\n')
      : null

    if (tab) {
      const continuing = from && tab.requirementStageId === from.id
      const full = continuing
        ? await window.tboat.agent.updateSession(tab.id, { requirementStageId: stage.id })
        : await window.tboat.agent.getSession(tab.id)
      if (full?.requirementId !== req.id || full.requirementStageId !== stage.id ||
          (target && !matchesStageProjects(full, binding))) {
        throw new Error(t('req.workbench.stageTransitionFailed'))
      }
      if (continuing) {
        lastSessionByStage.current.delete(from.id)
        setSessions(prev => prev.map(s => s.id === tab.id
          ? { ...s, requirementStageId: stage.id, updatedAt: full.updatedAt } : s))
      }
      pendingContinuedStageContextRef.current.delete(`${req.id}:${stage.id}`)
      if (continuedContext) {
        await window.tboat.agent.setSessionContext(full.id, continuedContext)
      }
      if (stageFocusSeqRef.current !== request) return
      lastSessionByStage.current.set(stage.id, full.id)
      activeSessionIdRef.current = full.id
      setActiveSessionId(full.id)
      setActiveSession(full)
      selectSessionContext(full)
      if (opts?.draft) setComposerAppend({ nonce: Date.now(), text: opts.draft })
      return
    }

    showGroup()
    if (opts?.draft) {
      openNewSessionModal({
        requirement: { ...req, stages: [stage] },
        initialStageId: stage.id,
        initialTitle: stage.name,
        initialProjectId: binding?.localProjectId,
        initialPrompt: opts.draft,
        initialSystemContext: continuedContext
      })
    } else if (continuedContext) {
      pendingContinuedStageContextRef.current.set(`${req.id}:${stage.id}`, continuedContext)
    }
  }, [
    setActiveRequirementTarget, refreshSessions, fetchAndApplyStageContext, selectSessionContext,
    openNewSessionModal, t
  ])

  const openRequirementStage = useCallback(
    async (
      req: Requirement,
      preferredStageId?: string | null,
      opts?: { focusGroupChat?: boolean; highlightMessageId?: string | null }
    ) => {
      const sorted = orderStages(req.stages)
      const perspective = deriveMyRequirementPerspective(req, authState?.user?.id, unreadNotificationsRef.current)
      const stage = sorted.find((s) => s.id === preferredStageId) ?? perspective.primaryStage ??
        sorted.find((s) => s.status === 'active') ?? sorted.find((s) => s.status === 'pending') ?? sorted[0] ?? null
      setActiveView('chat')
      closeSettings()
      setReqGroupHighlightMsgId(opts?.highlightMessageId ?? null)
      void loadRequirementGroupContext(req.id)
      await focusStageWorkspace(req, stage, { group: opts?.focusGroupChat })
      if (
        stage &&
        (stage.status === 'active' || stage.status === 'pending') &&
        !stageProjectBindingsRef.current[stage.id]
      ) {
        const currentSpaceKey = lastActiveSpaceKeyRef.current ?? ''
        const projSig = buildProjectsSignature(projectsRef.current)
        const sweepKey = `${currentSpaceKey}::${req.id}::${stage.id}::${req.updatedAt ?? ''}::${projSig}`
        if (!autoMatchedSweepRef.current.has(sweepKey)) {
          autoMatchedSweepRef.current.add(sweepKey)
          void runAutoMatchForStage(req, stage, { silent: true, onDemand: true })
        }
      }
    },
    [
      authState?.user?.id,
      closeSettings,
      loadRequirementGroupContext,
      focusStageWorkspace,
      buildProjectsSignature,
      runAutoMatchForStage
    ]
  )

  const handleFocusOwnStage = useCallback(async (stageId: string) => {
    const stage = activeRequirement?.stages.find((s) => s.id === stageId)
    if (!activeRequirement || !stage || !isStageAssignedToUser(stage, authState?.user?.id)) return
    await focusStageWorkspace(activeRequirement, stage)
  }, [activeRequirement, authState?.user?.id, focusStageWorkspace])

  const handleOpenSuggestionTarget = useCallback(async (stageId: string, text: string) => {
    const stage = activeRequirement?.stages.find((s) => s.id === stageId)
    if (!activeRequirement || activeRequirementIdRef.current !== activeRequirement.id ||
        !stage || !isStageAssignedToUser(stage, authState?.user?.id)) {
      throw new Error(t('req.workbench.ownershipRequiredDesc'))
    }
    if (activeSessionIdRef.current !== activeSessionId || activeRequirementStageIdRef.current !== activeRequirementStageId) return
    await focusStageWorkspace(activeRequirement, stage, { draft: text })
  }, [activeRequirement, activeSessionId, activeRequirementStageId, authState?.user?.id, focusStageWorkspace, t])

  const handleWorkflowSuggestionApplied = useCallback((next: Requirement, continuedToStageId?: string) => {
    upsertRequirementInState(next)
    if (activeRequirementIdRef.current !== next.id) return
    void loadRequirementGroupContext(next.id, { silent: true })
    const currentStageId = activeRequirementStageIdRef.current
    const nextStage = next.stages.find((s) => s.id === continuedToStageId)
    if (nextStage && activeSessionIdRef.current === activeSessionId &&
        activeRequirementStage?.id === currentStageId && nextStage.status === 'active' &&
        isStageAssignedToUser(nextStage, authState?.user?.id)) {
      void focusStageWorkspace(next, nextStage, {
        continuedFrom: activeReqTabKind === 'session' ? activeRequirementStage : undefined
      }).catch((error) => {
        toast.push({ kind: 'error', title: getLocale().startsWith('zh')
          ? '阶段已切换，未能继续会话' : 'Stage changed, but the conversation could not continue', description: error.message })
      })
    } else if (currentStageId) {
      void fetchAndApplyStageContext(next.id, currentStageId)
    }
  }, [
    upsertRequirementInState, loadRequirementGroupContext, activeSessionId, activeRequirementStage, activeReqTabKind, authState?.user?.id,
    focusStageWorkspace, fetchAndApplyStageContext, toast, t
  ])

  const handleContinueOwnStage = useCallback(async (stageId: string) => {
    const req = activeRequirement
    if (!req || startingStageId || req.canceledAt || req.archivedAt) return
    const nextStage = getSelfContinuation(req, stageId, authState?.user?.id)
    if (!nextStage) {
      setHandoffTarget({ requirementId: req.id, stageId })
      return
    }
    setStartingStageId(stageId)
    try {
      const result = await enterpriseApi<SubmitStageHandoffResponse>(
        'POST',
        `/api/v1/requirements/${encodeURIComponent(req.id)}/stages/${encodeURIComponent(stageId)}/handoff`,
        {
          handoffKind: 'stage_complete',
          expectedRequirementUpdatedAt: req.updatedAt,
          continueToStageId: nextStage.id,
          targetMode: 'auto',
          markdownContent: t('req.workbench.myStageDoneBadge')
        }
      )
      handleWorkflowSuggestionApplied(result.requirement, nextStage.id)
      toast.push({ kind: 'success', title: t('req.workbench.startedStageToast', { stage: nextStage.name }) })
    } catch (err) {
      toast.push({
        kind: 'error',
        title: t('req.workbench.stageTransitionFailed'),
        description: err instanceof Error ? err.message : ''
      })
    } finally {
      setStartingStageId(null)
    }
  }, [activeRequirement, startingStageId, authState?.user?.id, handleWorkflowSuggestionApplied, toast, t])

  // Unified semantic stage transition: start | reopen (with confirm) | skip | restore | block | unblock
  const handleTransitionRequirementStage = useCallback(
    async (
      req: Requirement,
      stageId: string,
      command: RequirementStageTransitionCommand,
      reason?: string
    ) => {
      if (!window.tboat?.enterprise) return
      const existingStage = req.stages.find((s) => s.id === stageId) ?? null
      if (command === 'reopen') {
        const confirmed = await confirm({
          title: t('req.workbench.reopenConfirm'),
          details: existingStage?.name || '',
          confirmLabel: t('req.workbench.reopenMyStage')
        })
        if (!confirmed) return
      }

      setStartingStageId(stageId)
      try {
        const res = await window.tboat.enterprise.transitionRequirementStage(
          req.id,
          stageId,
          command,
          reason
        )
        if (!res.ok || !res.data) {
          if (res.errorCode === 'stage_ownership_required') {
            toast.push({
              kind: 'error',
              title: t('req.workbench.ownershipRequiredTitle'),
              description: t('req.workbench.ownershipRequiredDesc')
            })
            return
          }
          throw new Error(res.error || t('req.workbench.stageTransitionFailed'))
        }
        const { requirement: nextReq, stage: nextStage } = res.data
        upsertRequirementInState(nextReq)

        if (activeRequirementIdRef.current === nextReq.id) {
          if (command === 'start' || command === 'reopen' || command === 'unblock') {
            await focusStageWorkspace(nextReq, nextStage)
          } else if (activeRequirementStageIdRef.current === nextStage.id) {
            void fetchAndApplyStageContext(nextReq.id, nextStage.id)
          }
          void loadRequirementGroupContext(nextReq.id, { silent: true })
        }

        const myUid = authStateRef.current?.user?.id ?? null
        if (
          (command === 'start' || command === 'reopen' || command === 'unblock') &&
          Boolean(myUid) &&
          isStageAssignedToUser(nextStage, myUid)
        ) {
          const upstreamHandoffMarkdown = nextReq.latestHandoffs
            .filter((h) => isHandoffForStage(h, nextStage, nextReq.stages))
            .map((h) => h.markdownContent)
            .filter(Boolean)
            .join('\n\n')
          await runAutoMatchForStage(nextReq, nextStage, {
            upstreamHandoffMarkdown: upstreamHandoffMarkdown || undefined,
            silent: false
          })
        }

        const toastKey =
          command === 'start'
            ? 'req.workbench.startedStageToast'
            : command === 'reopen'
              ? 'req.workbench.reopenedStageToast'
              : command === 'skip'
                ? 'req.workbench.skippedStageToast'
                : command === 'block'
                  ? 'req.workbench.blockedStageToast'
                  : command === 'unblock'
                    ? 'req.workbench.unblockedStageToast'
                    : 'req.workbench.restoredStageToast'
        toast.push({
          kind: 'success',
          title: t(toastKey, { stage: nextStage.name })
        })
      } catch (err) {
        toast.push({
          kind: 'error',
          title:
            command === 'start'
              ? t('req.workbench.startStageFailed')
              : t('req.workbench.stageTransitionFailed'),
          description: err instanceof Error ? err.message : ''
        })
      } finally {
        setStartingStageId(null)
      }
    },
    [
      confirm,
      fetchAndApplyStageContext,
      runAutoMatchForStage,
      focusStageWorkspace,
      loadRequirementGroupContext,
      upsertRequirementInState,
      toast,
      t
    ]
  )

  const handleReviewRework = useCallback(async (
    req: Requirement, handoffId: string, decision: 'accept' | 'return', note?: string
  ) => {
    const zh = getLocale().startsWith('zh')
    try {
      const result = await enterpriseApi<{ requirement: Requirement }>(
        'POST',
        `/api/v1/requirements/${encodeURIComponent(req.id)}/handoffs/${encodeURIComponent(handoffId)}/review`,
        { decision, note }
      )
      upsertRequirementInState(result.requirement)
      const deliveryId = req.latestHandoffs.find((h) => h.id === handoffId)?.reviewHandoffId
      if (deliveryId && !result.requirement.latestHandoffs.some((h) =>
        h.reviewHandoffId === deliveryId && h.dispatchStatus === 'awaiting_review'
      )) {
        setSyncUnreadNotifications((prev) => prev.filter((n) => n.handoffId !== deliveryId))
        setNotifications((prev) => prev.filter((n) => n.handoffId !== deliveryId))
      }
      if (activeRequirementIdRef.current === req.id) {
        const stageId = activeRequirementStageIdRef.current
        if (stageId) void fetchAndApplyStageContext(req.id, stageId)
        void loadRequirementGroupContext(req.id, { silent: true })
      }
      toast.push({ kind: 'success', title: decision === 'accept'
        ? (zh ? '复验通过' : 'Fix accepted') : (zh ? '已退回修改' : 'Returned for changes') })
    } catch (error) {
      toast.push({ kind: 'error', title: zh ? '提交复验结果失败' : 'Review failed',
        description: error instanceof Error ? error.message : '' })
    }
  }, [fetchAndApplyStageContext, loadRequirementGroupContext, upsertRequirementInState, toast])

  const handleStartRequirementStage = useCallback(
    async (stageId: string) => {
      if (!activeRequirement) return
      await handleTransitionRequirementStage(activeRequirement, stageId, 'start')
    },
    [activeRequirement, handleTransitionRequirementStage]
  )

  const handleReopenRequirementStage = useCallback(
    async (stageId: string) => {
      if (!activeRequirement) return
      await handleTransitionRequirementStage(activeRequirement, stageId, 'reopen')
    },
    [activeRequirement, handleTransitionRequirementStage]
  )

  const handleSkipRequirementStage = useCallback(
    async (stageId: string) => {
      if (!activeRequirement) return
      await handleTransitionRequirementStage(activeRequirement, stageId, 'skip')
    },
    [activeRequirement, handleTransitionRequirementStage]
  )

  const handleRestoreRequirementStage = useCallback(
    async (stageId: string) => {
      if (!activeRequirement) return
      await handleTransitionRequirementStage(activeRequirement, stageId, 'restore')
    },
    [activeRequirement, handleTransitionRequirementStage]
  )

  const handleBlockRequirementStage = useCallback(
    async (stageId: string, reason?: string) => {
      if (!activeRequirement) return
      await handleTransitionRequirementStage(activeRequirement, stageId, 'block', reason)
    },
    [activeRequirement, handleTransitionRequirementStage]
  )

  const handleUnblockRequirementStage = useCallback(
    async (stageId: string) => {
      if (!activeRequirement) return
      await handleTransitionRequirementStage(activeRequirement, stageId, 'unblock')
    },
    [activeRequirement, handleTransitionRequirementStage]
  )

  const handleCancelRequirement = useCallback(
    async (reason?: string) => {
      if (!activeRequirement || !window.tboat?.enterprise?.cancelRequirement) return
      const res = await window.tboat.enterprise.cancelRequirement(activeRequirement.id, reason)
      if (!res.ok || !res.data?.requirement) {
        toast.push({
          kind: 'error',
          title: t('common.operationFailed'),
          description: res.error || ''
        })
        return
      }
      upsertRequirementInState(res.data.requirement)
      void loadRequirementGroupContext(res.data.requirement.id, { silent: true })
      toast.push({ kind: 'success', title: t('req.workbench.cancelReqSuccess') })
    },
    [activeRequirement, upsertRequirementInState, toast, t]
  )

  const handleReopenRequirement = useCallback(async () => {
    if (!activeRequirement || !window.tboat?.enterprise?.reopenRequirement) return
    const res = await window.tboat.enterprise.reopenRequirement(activeRequirement.id)
    if (!res.ok || !res.data?.requirement) {
      toast.push({
        kind: 'error',
        title: t('common.operationFailed'),
        description: res.error || ''
      })
      return
    }
    upsertRequirementInState(res.data.requirement)
    void loadRequirementGroupContext(res.data.requirement.id, { silent: true })
    toast.push({ kind: 'success', title: t('req.workbench.reopenReqSuccess') })
  }, [activeRequirement, upsertRequirementInState, toast, t])

  const handleRematchLocalProject = useCallback(async () => {
    if (!activeRequirement || !activeRequirementStage) return
    const incoming = requirementStageContext?.stage.id === activeRequirementStage.id
      ? requirementStageContext.upstreamHandoffs
      : activeRequirement.latestHandoffs.filter(h => isHandoffForStage(h, activeRequirementStage, activeRequirement.stages))
    const extras = buildMatcherStageExtras(activeRequirement, activeRequirementStage, incoming)
    const source = requirementTab ?? activeBot
    const agent = source?.agentType ?? resolveDefaultAgent()
    setRematchInput({
      preferredAgentType: agent,
      modelId: source ? source.modelId : resolveDefaultModel(agent),
      requirementId: activeRequirement.id,
      requirementCode: activeRequirement.code,
      requirementTitle: activeRequirement.title,
      requirementUpdatedAt: activeRequirement.updatedAt,
      prdContent: activeRequirement.prdContent,
      stageId: activeRequirementStage.id,
      stageName: activeRequirementStage.name,
      groupSessionId: activeRequirement.groupSessionId,
      spaceKey: lastActiveSpaceKeyRef.current,
      upstreamHandoffMarkdown: extras.upstreamHandoffMarkdown ?? '',
      handoffGitRefs: extras.handoffGitRefs,
      siblingStageBindings: extras.siblingStageBindings,
      forceRefresh: true
    })
  }, [
    activeRequirement,
    activeRequirementStage,
    requirementStageContext,
    buildMatcherStageExtras,
    requirementTab,
    activeBot,
    resolveDefaultAgent,
    resolveDefaultModel
  ])

  const handleBindStageLocalProjects = useCallback(
    async (projectIds: string[]) => {
      if (!activeRequirement || (!activeRequirementStage && !requirementTab) || !window.tboat?.worktrees || projectSelectionLocked) return
      const targetStageId = (requirementTab ? requirementTab.requirementStageId : activeRequirementStage?.id) ?? null
      setEnsuringWorktree(true)
      try {
        await window.tboat.worktrees.setRequirementProjects({
          requirementId: activeRequirement.id,
          requirementCode: activeRequirement.code,
          stageId: targetStageId,
          sessionId: requirementTab?.id,
          projectIds
        })
        if (targetStageId) {
          setStageProjectSuggestions((prev) => {
            if (!(targetStageId in prev)) return prev
            const next = { ...prev }
            delete next[targetStageId]
            return next
          })
        }
        setRematchInput(null)
      } catch (error) {
        toast.push({ kind: 'error', title: t('req.worktree.createFailed'), description: String(error) })
      } finally {
        setEnsuringWorktree(false)
      }
    },
    [activeRequirement, activeRequirementStage, requirementTab, projectSelectionLocked, toast, t]
  )

  const handleAcceptStageProjectSuggestion = useCallback(
    async (projectId: string) => {
      await handleBindStageLocalProjects([projectId])
    },
    [handleBindStageLocalProjects]
  )

  const handleCompactStageNote = useCallback(
    async (requirementId: string, stageId: string): Promise<CompactStageNoteResult | void> => {
      if (!window.tboat?.requirements?.compactStageNote) return
      const req =
        requirementsRef.current.find((r) => r.id === requirementId) ??
        myRequirementsRef.current.find((r) => r.id === requirementId) ??
        (activeRequirement?.id === requirementId ? activeRequirement : null)
      const stage = req?.stages.find((s) => s.id === stageId) ?? null
      setStageNoteCompacting(true)
      try {
        const res = await window.tboat.requirements.compactStageNote({
          requirementId,
          stageId,
          requirementCode: req?.code ?? null,
          stageName: stage?.name ?? null,
          requirementTitle: req?.title ?? null,
          prdContent: req?.prdContent ?? null
        })
        if (!res.ok) {
          toast.push({
            kind: 'error',
            title:
              res.blocked === 'locked'
                ? t('req.stageNote.badgeLocked')
                : t('req.stageNote.compactFailed'),
            description: res.error || ''
          })
        } else if (res.preservedUserSections?.length) {
          const zh = getLocale().startsWith('zh')
          toast.push({
            kind: 'info',
            title: zh ? '已保留手动编辑章节' : 'Manual sections preserved',
            description: res.preservedUserSections.join('、')
          })
        }
        return res
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        toast.push({ kind: 'error', title: t('req.stageNote.compactFailed'), description: msg })
        return { ok: false, note: null, error: msg }
      } finally {
        setStageNoteCompacting(false)
      }
    },
    [activeRequirement, toast, t]
  )

  const handleToggleStageNoteLock = useCallback(
    async (requirementId: string, stageId: string, locked: boolean): Promise<void> => {
      if (!window.tboat?.requirements?.setStageNoteLocked) return
      const res = await window.tboat.requirements.setStageNoteLocked({ requirementId, stageId, locked })
      if (!res?.ok) {
        toast.push({
          kind: 'error',
          title: t('req.stageNote.lockFailed'),
          description: res?.error || ''
        })
      }
    },
    [toast, t]
  )

  const handleRevertStageNote = useCallback(
    async (requirementId: string, stageId: string): Promise<void> => {
      if (!window.tboat?.requirements?.revertStageNote) return
      const res = await window.tboat.requirements.revertStageNote({ requirementId, stageId })
      if (!res?.ok) {
        toast.push({
          kind: 'error',
          title: t('req.stageNote.revertFailed'),
          description: res?.error || ''
        })
      }
    },
    [toast, t]
  )

  const handleOpenHandoffModal = useCallback(
    (stageId = activeRequirementStage?.id) => {
      if (activeRequirement && stageId) setHandoffTarget({ requirementId: activeRequirement.id, stageId })
    },
    [activeRequirement, activeRequirementStage]
  )

  const handleOpenDispatchModal = useCallback(
    (kind: StageDispatchKind = 'task_dispatch', stageId?: string) => {
      if (stageId) {
        setActiveRequirementStageTarget(stageId)
      }
      setDispatchModalKind(kind)
      setDispatchModalOpen(true)
    },
    [setActiveRequirementStageTarget]
  )

  const handleDispatchStageTasks = useCallback(
    async (payload: StageDispatchSubmitPayload) => {
      try {
        if (!activeRequirement || !activeRequirementStage || !window.tboat?.enterprise) {
          throw new Error(t('req.handoff.toastFailed'))
        }
        const res = await window.tboat.enterprise.dispatchStageTasks(
          activeRequirement.id,
          activeRequirementStage.id,
          {
            kind: payload.kind,
            items: payload.items,
            gitRefs: payload.gitRefs,
            generatedByAgentKind: payload.generatedByAgentKind
          }
        )
        if (!res.ok || !res.data) {
          if (res.errorCode === 'stage_ownership_required') {
            throw new EnterpriseApiError(
              res.status ?? 403,
              t('req.workbench.ownershipRequiredDesc'),
              'stage_ownership_required'
            )
          }
          throw new EnterpriseApiError(
            res.status ?? 500,
            res.error || t('req.handoff.toastFailed'),
            res.errorCode
          )
        }
        if (res.data.requirement) {
          upsertRequirementInState(res.data.requirement)
          await fetchAndApplyStageContext(res.data.requirement.id, activeRequirementStage.id)
          void loadRequirementGroupContext(res.data.requirement.id, { silent: true })
        }
        toast.push({
          kind: 'success',
          title:
            payload.kind === 'rework'
              ? t('req.dispatch.toastReworkSent', { count: payload.items.length })
              : payload.kind === 'contract_change'
                ? t('req.handoff.toastChangeSent')
                : t('req.dispatch.toastSent', { count: payload.items.length })
        })
      } catch (err) {
        const isStageOwnershipRequired =
          err instanceof EnterpriseApiError && err.code === 'stage_ownership_required'
        toast.push({
          kind: 'error',
          title: isStageOwnershipRequired
            ? t('req.workbench.ownershipRequiredTitle')
            : t('req.handoff.toastFailed'),
          description: isStageOwnershipRequired
            ? t('req.workbench.ownershipRequiredDesc')
            : err instanceof Error
              ? err.message
              : ''
        })
        throw err
      }
    },
    [
      activeRequirement,
      activeRequirementStage,
      fetchAndApplyStageContext,
      upsertRequirementInState,
      toast,
      t
    ]
  )

  const handleSubmitStageHandoff = useCallback(
    async (payload: HandoffModalSubmitPayload) => {
      if (!handoffRequirement || !handoffStage) throw new Error(t('req.handoff.toastFailed'))
      try {
        const res = await enterpriseApi<SubmitStageHandoffResponse>(
          'POST',
          `/api/v1/requirements/${encodeURIComponent(handoffRequirement.id)}/stages/${encodeURIComponent(handoffStage.id)}/handoff`,
          { ...payload, handoffKind: 'stage_complete' }
        )
        upsertRequirementInState(res.requirement)
        const delivered = res.handoffs ?? [res.handoff]
        const replies = new Set(delivered.flatMap((h) => h.replyToHandoffIds ?? []))
        const keepNotification = (n: RequirementNotification) =>
          n.stageId !== handoffStage.id || !n.handoffId || !replies.has(n.handoffId)
        setSyncUnreadNotifications((prev) => prev.filter(keepNotification))
        setNotifications((prev) => prev.filter(keepNotification))

        if (activeRequirementIdRef.current === res.requirement.id) {
          const stages = orderStages(res.requirement.stages)
          const targets = new Set(delivered.map((h) => h.toStageId))
          const next = stages.find((s) =>
            targets.has(s.id) && isStageAssignedToUser(s, authStateRef.current?.user?.id) &&
            (s.status === 'pending' || s.status === 'active')
          )
          if (activeRequirementStageIdRef.current === handoffStage.id) {
            if (next) void focusStageWorkspace(res.requirement, next)
            else void fetchAndApplyStageContext(res.requirement.id, handoffStage.id)
          }
          void loadRequirementGroupContext(res.requirement.id, { silent: true })
        }
        const notified = res.notifications.some(n => n.kind === 'handoff_received')
        toast.push({
          kind: 'success',
          title: notified
            ? t('req.handoff.toastSubmitted')
            : res.requirement.boardStatus === 'done'
              ? `${res.requirement.code} · ${t('req.flow.allDone')}`
              : `${handoffStage.name} · ${t('req.stageStatus.done')}`
        })
      } catch (err) {
        const isStageOwnershipRequired =
          err instanceof EnterpriseApiError && err.code === 'stage_ownership_required'
        toast.push({
          kind: 'error',
          title: isStageOwnershipRequired
            ? t('req.workbench.ownershipRequiredTitle')
            : t('req.handoff.toastFailed'),
          description: isStageOwnershipRequired
            ? t('req.workbench.ownershipRequiredDesc')
            : err instanceof Error
              ? err.message
              : ''
        })
        throw err
      }
    },
    [
      handoffRequirement,
      handoffStage,
      loadRequirementGroupContext,
      fetchAndApplyStageContext,
      focusStageWorkspace,
      upsertRequirementInState,
      toast,
      t
    ]
  )

  const handleIgnoreContractChange = useCallback(
    async (notif: RequirementNotification) => {
      try {
        const res = await enterpriseApi<ResolveNotificationActionResponse>(
          'POST',
          `/api/v1/notifications/${encodeURIComponent(notif.id)}/action`,
          { action: 'ignore' }
        )
        setNotifications((prev) => {
          const exists = prev.some((n) => n.id === res.notification.id)
          return exists
            ? prev.map((n) => (n.id === res.notification.id ? res.notification : n))
            : [res.notification, ...prev]
        })
        setSyncUnreadNotifications((prev) =>
          prev.filter((n) => n.id !== res.notification.id)
        )
        setUnreadNotificationCount(res.unreadCount)
        if (res.requirement) {
          upsertRequirementInState(res.requirement)
        }
        toast.push({
          kind: 'info',
          title: t('req.change.toastIgnored')
        })
      } catch (err) {
        toast.push({
          kind: 'error',
          title: t('req.toast.updateFailed'),
          description: err instanceof Error ? err.message : ''
        })
      }
    },
    [upsertRequirementInState, toast, t]
  )

  const handlePromoteSessionToRequirement = useCallback(
    async (payload: {
      title: string
      sprintId: string | null
      dueDate: string | null
      departmentId?: string | null
      prdContent: string
      currentStageName: string
      nextStageName: string
      nextAssigneeUserId: string | null
      handoffMarkdown: string
      currentStageStatus: 'active' | 'done'
      gitRefs: StageHandoffGitRef[]
      generatedByAgentKind: AgentKind | null
    }) => {
      if (!activeSession || !authState?.activeTeamId || !window.tboat?.enterprise) return
      try {
        // Ensure a server session exists so /api/v1/sessions/:id/promote-to-requirement can promote it cleanly
        let serverSessionId = activeSession.groupSessionId || null
        if (!serverSessionId) {
          const createdServerSess = await enterpriseApi<{ session: ServerSession }>(
            'POST',
            '/api/v1/sessions',
            {
              teamId: authState.activeTeamId,
              title: payload.title,
              mode: 'single',
              activeAgentKind: activeSession.agentType,
              workspacePath: activeSession.workspacePath || undefined
            }
          )
          serverSessionId = createdServerSess.session.id
        }

        const promoteRes = await window.tboat.enterprise.promoteSessionToRequirement(
          serverSessionId,
          {
            title: payload.title,
            sprintId: payload.sprintId,
            dueDate: payload.dueDate,
            departmentId: payload.departmentId,
            prdContent: payload.prdContent,
            currentStageName: payload.currentStageName,
            nextStageName: payload.nextStageName,
            nextAssigneeUserId: payload.nextAssigneeUserId,
            handoffMarkdown: payload.handoffMarkdown || undefined,
            gitRefs: payload.gitRefs,
            currentStageStatus: payload.currentStageStatus,
            generatedByAgentKind: payload.generatedByAgentKind
          }
        )
        if (!promoteRes.ok || !promoteRes.data) {
          throw new Error(promoteRes.error || t('req.promote.toastFailed'))
        }
        const res = promoteRes.data
        upsertRequirementInState(res.requirement)

        const firstStage = orderStages(res.requirement.stages)[0]
        if (window.tboat?.requirements?.migrateSession) {
          const migrated = await window.tboat.requirements.migrateSession({
            sessionId: activeSession.id,
            requirementId: res.requirement.id,
            requirementCode: res.requirement.code,
            requirementTitle: res.requirement.title,
            requirementStageId: firstStage?.id ?? null,
            requirementStageName: firstStage?.name ?? null,
            requirementGroupSessionId: res.requirement.groupSessionId ?? null,
            saveStageBinding: Boolean(activeSession.projectId && firstStage?.id),
            useWorktree: false,
            skipServerMirror: true,
            focus: true
          })
          if (!migrated.ok) {
            throw new Error(migrated.error || t('req.promote.toastFailed'))
          }
          if (activeSession.projectId && firstStage && window.tboat?.worktrees?.getStageBindings) {
            const updatedBindings = await window.tboat.worktrees.getStageBindings().catch(() => null)
            if (updatedBindings) setStageProjectBindings(updatedBindings)
          }
        } else if (firstStage) {
          await window.tboat?.agent?.updateSession(activeSession.id, {
            requirementId: res.requirement.id,
            requirementStageId: firstStage.id,
            tabOrder: 0
          })
          if (activeSession.projectId && window.tboat?.worktrees) {
            const updatedBindings = await window.tboat.worktrees.setStageBinding(
              firstStage.id,
              res.requirement.id,
              activeSession.projectId
            )
            setStageProjectBindings(updatedBindings)
          }
        }

        await refreshSessions()
        toast.push({
          kind: 'success',
          title: t('req.promote.toastSuccess', { code: res.requirement.code })
        })
        await openRequirementStage(res.requirement, firstStage?.id ?? null)
      } catch (err) {
        toast.push({
          kind: 'error',
          title: t('req.promote.toastFailed'),
          description: err instanceof Error ? err.message : ''
        })
        throw err
      }
    },
    [
      activeSession,
      authState?.activeTeamId,
      refreshSessions,
      openRequirementStage,
      upsertRequirementInState,
      toast,
      t
    ]
  )

  const handleClickNotification = useCallback(
    async (item: RequirementNotification) => {
      if (!item.readAt && window.tboat?.enterprise) {
        const res = await window.tboat.enterprise.markNotificationRead(item.id).catch(() => null)
        const readIso = res?.data?.notification?.readAt || new Date().toISOString()
        setNotifications((prev) =>
          prev.map((n) => (n.id === item.id ? { ...n, readAt: readIso } : n))
        )
        setSyncUnreadNotifications((prev) =>
          prev.map((n) => (n.id === item.id ? { ...n, readAt: readIso } : n))
        )
        if (res?.data && typeof res.data.unreadCount === 'number') {
          setUnreadNotificationCount(res.data.unreadCount)
        } else {
          setUnreadNotificationCount((c) => Math.max(0, c - 1))
        }
      }
      setMentionAlerts((prev) =>
        prev.filter((a) => a.notificationId !== item.id)
      )
      if (item.requirementId) {
        let targetReq =
          requirements.find((r) => r.id === item.requirementId) ||
          myRequirements.find((r) => r.id === item.requirementId) ||
          null
        if (!targetReq) {
          try {
            const fetched = await enterpriseApi<{ requirement: Requirement }>(
              'GET',
              `/api/v1/requirements/${encodeURIComponent(item.requirementId)}`
            )
            targetReq = fetched.requirement
            if (targetReq) {
              upsertRequirementInState(targetReq)
            }
          } catch {
            targetReq = null
          }
        }
        if (targetReq) {
          const notifPayload = (item.payload ?? {}) as Record<string, unknown>
          const groupMessageId =
            typeof notifPayload.groupMessageId === 'string' ? notifPayload.groupMessageId : null
          const isGroupCentric =
            Boolean(groupMessageId) ||
            item.kind === 'group_mention' ||
            item.kind === 'handoff_received' ||
            item.kind === 'task_dispatched' ||
            item.kind === 'stage_rework' ||
            item.kind === 'contract_change'
          await openRequirementStage(targetReq, item.stageId ?? null, {
            focusGroupChat: isGroupCentric,
            highlightMessageId: groupMessageId
          })
        }
      }
    },
    [requirements, myRequirements, openRequirementStage, upsertRequirementInState]
  )

  const handleMarkAllNotificationsRead = useCallback(async () => {
    if (!window.tboat?.enterprise) return
    const res = await window.tboat.enterprise.markAllNotificationsRead().catch(() => null)
    if (res?.ok) {
      const nowIso = new Date().toISOString()
      setNotifications((prev) => prev.map((n) => (n.readAt ? n : { ...n, readAt: nowIso })))
      setSyncUnreadNotifications((prev) =>
        prev.map((n) => (n.readAt ? n : { ...n, readAt: nowIso }))
      )
      setUnreadNotificationCount(0)
      setMentionAlerts([])
    }
  }, [])

  const scheduleDebouncedRequirementSync = useCallback(
    (contextReqId?: string | null) => {
      if (contextReqId) {
        wsContextRefreshReqIdRef.current = contextReqId
      }
      if (wsRefreshTimerRef.current) {
        clearTimeout(wsRefreshTimerRef.current)
      }
      wsRefreshTimerRef.current = setTimeout(() => {
        wsRefreshTimerRef.current = null
        const pendingCtxReqId = wsContextRefreshReqIdRef.current
        wsContextRefreshReqIdRef.current = null
        void refreshRequirementsAndNotifications(undefined, 'manual', {
          refreshMembers: false
        })
        const currentReqId = activeRequirementIdRef.current
        const currentStageId = activeRequirementStageIdRef.current
        if (
          pendingCtxReqId &&
          currentReqId &&
          pendingCtxReqId === currentReqId &&
          currentStageId
        ) {
          void fetchAndApplyStageContext(currentReqId, currentStageId)
        }
      }, 380)
    },
    [refreshRequirementsAndNotifications, fetchAndApplyStageContext]
  )

  const markSingleNotificationRead = useCallback(async (notificationId: string) => {
    if (!notificationId || !window.tboat?.enterprise?.markNotificationRead) return
    if (markingNotifReadRef.current.has(notificationId)) return
    markingNotifReadRef.current.add(notificationId)
    try {
      const res = await window.tboat.enterprise.markNotificationRead(notificationId).catch(() => null)
      if (!res?.ok || !res.data?.notification.readAt) return
      const { notification, unreadCount } = res.data
      setNotifications((prev) =>
        prev.map((n) => (n.id === notificationId ? { ...n, readAt: notification.readAt } : n))
      )
      setSyncUnreadNotifications((prev) =>
        prev.map((n) => (n.id === notificationId ? { ...n, readAt: notification.readAt } : n))
      )
      setUnreadNotificationCount(unreadCount)
    } finally {
      markingNotifReadRef.current.delete(notificationId)
    }
  }, [])

  useEffect(() => {
    if (!visibleGroupId && !visibleTabId) return
    const markVisibleTabRead = () => {
      if (!document.hasFocus()) return
      markConversationsRead(visibleTabId ? [visibleTabId] : [],
        visibleGroupId && visibleGroupSeq ? { id: visibleGroupId, seq: visibleGroupSeq } : undefined)
      for (const id of visibleUpdateIds) void markSingleNotificationRead(id)
    }
    markVisibleTabRead()
    window.addEventListener('focus', markVisibleTabRead)
    return () => window.removeEventListener('focus', markVisibleTabRead)
  }, [visibleGroupId, visibleGroupSeq, visibleTabId, visibleUpdateIds, requirementReads.storageKey,
    markConversationsRead, markSingleNotificationRead])

  const triggerGroupMentionAlert = useCallback(
    (item: MentionAlertItem) => {
      const now = Date.now()
      const seenMap = alertedMentionKeysRef.current
      for (const [k, ts] of seenMap.entries()) {
        if (now - ts > 60_000) seenMap.delete(k)
      }

      const msgKey = item.groupMessageId ? `msg:${item.groupMessageId}` : null
      const notifKey = item.notificationId ? `notif:${item.notificationId}` : null
      const alreadyAlerted =
        Boolean(msgKey && seenMap.has(msgKey)) || Boolean(notifKey && seenMap.has(notifKey))

      if (msgKey) seenMap.set(msgKey, now)
      if (notifKey) seenMap.set(notifKey, now)

      const viewingThisGroup =
        visibleGroupIdRef.current === item.requirementId && document.hasFocus()
      if (viewingThisGroup) {
        if (item.notificationId) {
          void markSingleNotificationRead(item.notificationId)
        }
        return
      }

      if (alreadyAlerted) {
        // Enrich existing queued banner with notificationId / metadata without re-alerting
        setMentionAlerts((prev) =>
          prev.map((existing) => {
            const sameMsg =
              Boolean(item.groupMessageId) && existing.groupMessageId === item.groupMessageId
            const sameNotif =
              Boolean(item.notificationId) && existing.notificationId === item.notificationId
            if (!sameMsg && !sameNotif) return existing
            return {
              ...existing,
              notificationId: existing.notificationId || item.notificationId || null,
              requirementCode: existing.requirementCode || item.requirementCode || null,
              requirementTitle: existing.requirementTitle || item.requirementTitle || null,
              groupSessionId: existing.groupSessionId || item.groupSessionId || null,
              excerpt: existing.excerpt || item.excerpt,
              createdAt:
                !existing.notificationId && item.notificationId && item.createdAt
                  ? item.createdAt
                  : existing.createdAt
            }
          })
        )
        return
      }

      const prefs = settingsRef.current
      const allowMention = prefs.notifyOnGroupMention !== false
      const focused = document.hasFocus()
      const allowStrong = allowMention && (prefs.strongMentionAlertWhenFocused !== false || !focused)

      if (allowStrong) {
        setMentionAlerts((prev) => {
          const filtered = prev.filter(
            (existing) =>
              existing.id !== item.id &&
              !(item.groupMessageId && existing.groupMessageId === item.groupMessageId) &&
              !(item.notificationId && existing.notificationId === item.notificationId)
          )
          return [item, ...filtered].slice(0, 12)
        })
        // When unfocused with OS notifications enabled, main's OS Notification plays the system sound;
        // avoid firing a duplicate Web Audio chime at the same time.
        const osNotificationHandlesSound =
          !focused && prefs.notificationsEnabled !== false && allowMention
        if (prefs.notificationSound !== 'none' && !osNotificationHandlesSound) {
          playNotificationChime(prefs.notificationSound)
        }
      }
    },
    [markSingleNotificationRead]
  )

  const navigateToGroupNotification = useCallback(
    async (opts: {
      notificationId?: string | null
      requirementId?: string | null
      stageId?: string | null
      groupSessionId?: string | null
      groupMessageId?: string | null
      kind?: string
    }) => {
      if (opts.notificationId) {
        void markSingleNotificationRead(opts.notificationId)
      }
      setMentionAlerts((prev) =>
        prev.filter(
          (a) =>
            !(opts.notificationId && a.notificationId === opts.notificationId) &&
            !(opts.groupMessageId && a.groupMessageId === opts.groupMessageId) &&
            !(opts.requirementId && a.requirementId === opts.requirementId && !opts.groupMessageId)
        )
      )
      if (!opts.requirementId) return
      let targetReq =
        requirementsRef.current.find((r) => r.id === opts.requirementId) ||
        myRequirementsRef.current.find((r) => r.id === opts.requirementId) ||
        null
      if (!targetReq) {
        try {
          const fetched = await enterpriseApi<{ requirement: Requirement }>(
            'GET',
            `/api/v1/requirements/${encodeURIComponent(opts.requirementId)}`
          )
          targetReq = fetched.requirement
          if (targetReq) {
            upsertRequirementInState(targetReq)
          }
        } catch {
          targetReq = null
        }
      }
      if (!targetReq) return
      const isGroupCentric =
        Boolean(opts.groupSessionId || opts.groupMessageId) ||
        opts.kind === 'group_mention' ||
        opts.kind === 'handoff_received' ||
        opts.kind === 'task_dispatched' ||
        opts.kind === 'stage_rework' ||
        opts.kind === 'contract_change'
      await openRequirementStage(targetReq, opts.stageId ?? null, {
        focusGroupChat: isGroupCentric,
        highlightMessageId: opts.groupMessageId ?? null
      })
    },
    [markSingleNotificationRead, openRequirementStage, upsertRequirementInState]
  )

  const handleOpenMentionAlert = useCallback(
    (alert: MentionAlertItem) => {
      void navigateToGroupNotification({
        notificationId: alert.notificationId,
        requirementId: alert.requirementId,
        groupSessionId: alert.groupSessionId,
        groupMessageId: alert.groupMessageId,
        kind: 'group_mention'
      })
    },
    [navigateToGroupNotification]
  )

  const handleDismissMentionAlert = useCallback((alert: MentionAlertItem) => {
    if (alert.notificationId) {
      dismissedMentionNotificationIdsRef.current.add(alert.notificationId)
    }
    if (alert.groupMessageId) {
      dismissedMentionNotificationIdsRef.current.add(`msg:${alert.groupMessageId}`)
    }
    setMentionAlerts((prev) => prev.filter((a) => a.id !== alert.id))
  }, [])

  const handleDismissAllMentionAlerts = useCallback(() => {
    setMentionAlerts((prev) => {
      for (const alert of prev) {
        if (alert.notificationId) {
          dismissedMentionNotificationIdsRef.current.add(alert.notificationId)
        }
        if (alert.groupMessageId) {
          dismissedMentionNotificationIdsRef.current.add(`msg:${alert.groupMessageId}`)
        }
      }
      return []
    })
  }, [])

  // Auto-clear stuck amber @ badges & sticky alerts when the user is actively viewing that requirement's Group Chat
  useEffect(() => {
    if (!isEnterpriseSpace || !visibleGroupId) return

    setMentionAlerts((prev) =>
      prev.some((a) => a.requirementId === visibleGroupId)
        ? prev.filter((a) => a.requirementId !== visibleGroupId)
        : prev
    )

    const consumeGroupMentions = () => {
      const unreadForReq = unreadNotificationsRef.current.filter(
        (n) => !n.readAt && n.kind === 'group_mention' && n.requirementId === visibleGroupId
      )
      if (unreadForReq.length === 0) return

      const messageIds = unreadForReq
        .map((n) => {
          const payload = (n.payload ?? {}) as Record<string, unknown>
          return typeof payload.groupMessageId === 'string' ? payload.groupMessageId : null
        })
        .filter((id): id is string => Boolean(id))

      if (messageIds.length > 0) {
        setRecentUnreadMentionIdsByReqId((prev) => {
          const cur = prev[visibleGroupId] ?? []
          const merged = Array.from(new Set([...cur, ...messageIds]))
          if (merged.length === cur.length) return prev
          return { ...prev, [visibleGroupId]: merged }
        })
      }

      if (!document.hasFocus()) return
      for (const n of unreadForReq) {
        void markSingleNotificationRead(n.id)
      }
    }

    consumeGroupMentions()
    window.addEventListener('focus', consumeGroupMentions)
    return () => window.removeEventListener('focus', consumeGroupMentions)
  }, [isEnterpriseSpace, visibleGroupId, unreadNotifications, markSingleNotificationRead])

  // Subscribe to OS Notification Click Deep-Links from Electron Main
  useEffect(() => {
    if (!isEnterpriseSpace || !window.tboat?.enterprise?.onNotificationClicked) return
    return window.tboat.enterprise.onNotificationClicked((payload) => {
      void navigateToGroupNotification({
        notificationId: payload.notificationId,
        requirementId: payload.requirementId ?? null,
        groupSessionId: payload.groupSessionId ?? null,
        groupMessageId: payload.groupMessageId ?? null,
        kind: payload.kind
      })
    })
  }, [isEnterpriseSpace, navigateToGroupNotification])

  // Subscribe to Main-Process Dual-Channel WebSocket & Sync Notification Events
  useEffect(() => {
    if (!isEnterpriseSpace || !window.tboat?.enterprise?.onNotificationEvent) return
    const unsubscribe = window.tboat.enterprise.onNotificationEvent((evt) => {
      if (evt.kind === 'status_changed') {
        setNotificationStatus(evt.status)
        return
      }
      if (evt.kind === 'sync_completed') {
        applySyncSnapshot(evt.sync, authStateRef.current?.user?.id, {
          updateUnreadCount: true,
          reason: evt.reason
        })
        return
      }
      if (evt.kind === 'notifications_updated') {
        const nextNotifications = evt.notifications || []
        const nextUnreadCount = evt.unreadCount ?? 0
        setNotifications(nextNotifications)
        setUnreadNotificationCount(nextUnreadCount)
        surfaceMissedOfflineMentionAlerts(nextNotifications, {
          mode: 'full_list',
          unreadCount: nextUnreadCount
        })
        return
      }
      if (evt.kind === 'ws_event') {
        if (evt.event.type === 'notification_created') {
          const notif = evt.event.notification
          setNotifications((prev) => [notif, ...prev.filter((n) => n.id !== notif.id)].slice(0, 80))
          if (!notif.readAt || isPendingChangeNotification(notif)) {
            setSyncUnreadNotifications((prev) => [
              notif,
              ...prev.filter((n) => n.id !== notif.id)
            ])
          }
          setUnreadNotificationCount(evt.event.unreadCount)
          scheduleDebouncedRequirementSync(notif.requirementId ?? null)

          // Trigger 1: Real-time WS stage_activated / handoff_received / handoff_synced addressed to me
          const myUid = authStateRef.current?.user?.id
          if (
            (notif.kind === 'stage_activated' ||
              notif.kind === 'handoff_received' ||
              notif.kind === 'handoff_synced') &&
            notif.requirementId &&
            notif.stageId &&
            (!notif.recipientUserId || notif.recipientUserId === myUid)
          ) {
            void enterpriseApi<RequirementStageContextResponse>(
              'GET',
              `/api/v1/requirements/${encodeURIComponent(notif.requirementId)}/stages/${encodeURIComponent(notif.stageId)}/context`
            )
              .then((ctx) => {
                if (!ctx?.requirement || !ctx?.stage) return
                const extras = buildMatcherStageExtras(ctx.requirement, ctx.stage, ctx.upstreamHandoffs ?? [])
                return runAutoMatchForStage(ctx.requirement, ctx.stage, {
                  upstreamHandoffMarkdown: extras.upstreamHandoffMarkdown,
                  handoffGitRefs: extras.handoffGitRefs,
                  silent: false
                })
              })
              .catch(() => undefined)
          }

          if (notif.kind === 'group_mention' && notif.requirementId) {
            const payload = (notif.payload ?? {}) as Record<string, unknown>
            const groupMessageId =
              typeof payload.groupMessageId === 'string' ? payload.groupMessageId : null
            const groupSessionId =
              typeof payload.groupSessionId === 'string' ? payload.groupSessionId : null
            const excerpt =
              (typeof payload.excerpt === 'string' && payload.excerpt) ||
              notif.body ||
              notif.title
            triggerGroupMentionAlert({
              id: groupMessageId || notif.id,
              notificationId: notif.id,
              requirementId: notif.requirementId,
              requirementCode: notif.requirementCode ?? null,
              requirementTitle: notif.requirementTitle ?? null,
              groupSessionId,
              groupMessageId,
              senderName: notif.actorDisplayName || t('req.groupChat.memberFallback'),
              excerpt,
              createdAt: notif.createdAt
            })
          } else {
            toast.push({
              kind: 'info',
              title: notif.title,
              description: notif.body || notif.requirementTitle || '',
              action: notif.requirementId
                ? {
                    label: t('notif.openAction'),
                    onClick: () => void handleClickNotification(notif)
                  }
                : undefined
            })
          }
        } else if (evt.event.type === 'notifications_read') {
          const { notificationIds, all, unreadCount } = evt.event
          const idSet = new Set(notificationIds)
          const nowIso = new Date().toISOString()
          setNotifications((prev) =>
            prev.map((n) => (all || idSet.has(n.id) ? { ...n, readAt: n.readAt ?? nowIso } : n))
          )
          setSyncUnreadNotifications((prev) =>
            prev.map((n) => (all || idSet.has(n.id) ? { ...n, readAt: n.readAt ?? nowIso } : n))
          )
          setUnreadNotificationCount(unreadCount)
          setMentionAlerts((prev) =>
            all
              ? []
              : prev.filter((a) => !(a.notificationId && idSet.has(a.notificationId)))
          )
        } else if (evt.event.type === 'requirement_group_members_updated') {
          const { requirementId, members, addedUserIds, removedUserIds } = evt.event
          setReqGroupContextByReqId((prev) => {
            const cur = prev[requirementId]
            if (!cur) return prev
            return {
              ...prev,
              [requirementId]: {
                ...cur,
                groupSession: {
                  ...cur.groupSession,
                  members,
                  memberCount: members.length
                }
              }
            }
          })
          const myUid = authStateRef.current?.user?.id
          if (myUid && (addedUserIds.includes(myUid) || removedUserIds.includes(myUid))) {
            scheduleDebouncedRequirementSync(requirementId)
          }
        } else if (evt.event.type === 'sprint_updated') {
          if (evt.event.teamId === authStateRef.current?.activeTeamId) scheduleDebouncedRequirementSync(null)
        } else if (evt.event.type === 'requirement_updated') {
          if (evt.event.action === 'deleted') {
            removeRequirementFromState(evt.event.requirementId)
            scheduleDebouncedRequirementSync(null)
          } else {
            scheduleDebouncedRequirementSync(evt.event.requirementId)
            if (activeRequirementIdRef.current === evt.event.requirementId) {
              void loadRequirementGroupContext(evt.event.requirementId, { silent: true })
            }
          }
        } else if (evt.event.type === 'requirement_group_message') {
          const { requirementId, groupSessionId, requirementCode, message: incomingMsg, mentionedMe, isUpdate } = evt.event
          const msg = mergeResolvedBotActionsOnMessage(incomingMsg as unknown as ServerMessage)
          setReqGroupContextByReqId((prev) => {
            const cur = prev[requirementId]
            if (!cur) return prev
            const exists = cur.messages.some((m) => m.id === msg.id)
            const nextMsgs = exists
              ? cur.messages.map((m) => (m.id === msg.id ? (msg as typeof m) : m))
              : [...cur.messages, msg as (typeof cur.messages)[number]].sort((a, b) => {
                  const sa = typeof a.seq === 'number' ? a.seq : 0
                  const sb = typeof b.seq === 'number' ? b.seq : 0
                  if (sa !== sb) return sa - sb
                  return a.createdAt.localeCompare(b.createdAt)
                })
            const nextLatest = Math.max(cur.latestMessageSeq ?? 0, msg.seq ?? 0)
            return {
              ...prev,
              [requirementId]: {
                ...cur,
                latestMessageSeq: nextLatest,
                messages: nextMsgs
              }
            }
          })
          if (typeof msg.seq === 'number' && msg.seq > 0) {
            const nextSeq = msg.seq
            const updateGroupActivity = (list: Requirement[]) => list.map(r =>
              r.id === requirementId && nextSeq >= (r.groupLatestMessageSeq ?? 0)
                ? { ...r, groupLatestMessageSeq: nextSeq, groupLatestMessageAt: msg.createdAt }
                : r
            )
            setRequirements(updateGroupActivity)
            setMyRequirements(updateGroupActivity)
          }
          if (mentionedMe && !isUpdate) {
            const targetReq =
              requirementsRef.current.find((r) => r.id === requirementId) ??
              myRequirementsRef.current.find((r) => r.id === requirementId) ??
              null
            const isWorkflowCard = msg.messageKind === 'workflow_card' || Boolean(msg.cardPayload)
            if (!isWorkflowCard) {
              triggerGroupMentionAlert({
                id: msg.id,
                notificationId: null,
                requirementId,
                requirementCode: requirementCode ?? targetReq?.code ?? null,
                requirementTitle: targetReq?.title ?? null,
                groupSessionId,
                groupMessageId: msg.id,
                senderName: msg.authorDisplayName || t('req.groupChat.memberFallback'),
                excerpt: (msg.content || '').slice(0, 140),
                createdAt: msg.createdAt
              })
            } else {
              const viewingThisGroup = visibleGroupIdRef.current === requirementId && document.hasFocus()
              if (!viewingThisGroup) {
                toast.push({
                  kind: 'info',
                  title: targetReq
                    ? `[${targetReq.code}] ${msg.authorDisplayName || t('req.groupChat.tabTitle')}`
                    : t('req.groupChat.tabTitle'),
                  description: (msg.cardPayload?.markdownSummary || msg.content || '').slice(0, 120),
                  action: targetReq
                    ? {
                        label: t('req.card.goToGroupChat'),
                        onClick: () =>
                          void openRequirementStage(targetReq, msg.cardPayload?.toStageId ?? null, {
                            focusGroupChat: true,
                            highlightMessageId: msg.id
                          })
                      }
                    : undefined
                })
              }
            }
          }
        }
      }
    })
    return () => {
      unsubscribe()
      if (wsRefreshTimerRef.current) {
        clearTimeout(wsRefreshTimerRef.current)
        wsRefreshTimerRef.current = null
      }
    }
  }, [
    isEnterpriseSpace,
    applySyncSnapshot,
    scheduleDebouncedRequirementSync,
    loadRequirementGroupContext,
    openRequirementStage,
    runAutoMatchForStage,
    handleClickNotification,
    triggerGroupMentionAlert,
    surfaceMissedOfflineMentionAlerts,
    toast,
    t
  ])

  // Requirement Group Chat, Private Triage & Bot Effects
  useEffect(() => {
    if (!isEnterpriseSpace || !window.tboat?.requirements) return
    void window.tboat.requirements
      .listMentionTriage()
      .then((list) => {
        if (!Array.isArray(list)) return
        setTriageByMessageId((prev) => {
          const next = { ...prev }
          for (const rec of list) {
            if (FORMAL_WORKFLOW_TRIAGE_CARD_KINDS.has(rec.cardKind)) {
              next[rec.messageId] = rec
            }
          }
          return next
        })
      })
      .catch(() => undefined)

    const unsubTriage = window.tboat.requirements.onMentionTriageEvent((evt) => {
      if (!evt?.record || !FORMAL_WORKFLOW_TRIAGE_CARD_KINDS.has(evt.record.cardKind)) return
      setTriageByMessageId((prev) => ({
        ...prev,
        [evt.record.messageId]: evt.record
      }))
    })

    const unsubBot = window.tboat.requirements.onBotEffect((evt: RequirementBotEffectEvent) => {
      if (evt.type === 'projects_changed') {
        const { binding, sessionId, mounts } = evt
        if (binding) {
          setStageProjectBindings(prev => ({ ...prev, [binding.requirementStageId]: binding }))
          setStageProjectSuggestions((prev) => {
            if (!(binding.requirementStageId in prev)) return prev
            const next = { ...prev }
            delete next[binding.requirementStageId]
            return next
          })
        }
        if (sessionId) {
          const fields = mountedSessionFields(mounts)
          setSessions(prev => prev.map(s => s.id === sessionId ? { ...s, ...fields } : s))
          setActiveSession(prev => prev?.id === sessionId
            ? { ...prev, ...fields, additionalDirectories: undefined } : prev)
        }
        return
      }
      if (evt.type === 'session_migrated') {
        if (evt.requirement) {
          upsertRequirementInState(evt.requirement)
        }
        if (evt.binding) {
          setStageProjectBindings((prev) => ({
            ...prev,
            [evt.binding!.requirementStageId]: evt.binding!
          }))
          setStageProjectSuggestions((prev) => {
            if (!(evt.binding!.requirementStageId in prev)) return prev
            const next = { ...prev }
            delete next[evt.binding!.requirementStageId]
            return next
          })
        }
        setSessions((prev) =>
          prev.some((s) => s.id === evt.session.id)
            ? prev.map((s) => (s.id === evt.session.id ? evt.session : s))
            : [evt.session, ...prev]
        )
        const isCurrentActive = activeSessionIdRef.current === evt.session.id
        if (isCurrentActive) {
          setActiveSession((prev) =>
            prev?.id === evt.session.id
              ? {
                  ...prev,
                  title: evt.session.title,
                  titleSource: evt.session.titleSource ?? prev.titleSource,
                  requirementId: evt.session.requirementId ?? null,
                  requirementCode: evt.requirement?.code ?? prev.requirementCode ?? null,
                  requirementTitle: evt.requirement?.title ?? prev.requirementTitle ?? null,
                  requirementStageId: evt.session.requirementStageId ?? null,
                  requirementGroupSessionId: evt.session.requirementGroupSessionId ?? null,
                  requirementContextEnabled: evt.session.requirementContextEnabled ?? true,
                  tabOrder: evt.session.tabOrder ?? prev.tabOrder ?? null,
                  projectId: evt.session.projectId,
                  workspacePath: evt.session.workspacePath,
                  worktreePath: evt.session.worktreePath ?? null,
                  worktreeBranch: evt.session.worktreeBranch ?? null,
                  additionalProjects: evt.session.additionalProjects,
                  additionalDirectories: undefined,
                  updatedAt: evt.session.updatedAt
                }
              : prev
          )
          if (evt.session.requirementStageId) {
            lastSessionByStage.current.set(evt.session.requirementStageId, evt.session.id)
          }
          selectSessionContext(evt.session)
          void loadRequirementGroupContext(evt.requirementId, { silent: true })
        }
        const seq = stageFocusSeqRef.current
        void refreshSessions().then((list) => {
          if (isCurrentActive) return
          if (!evt.focus || seq !== stageFocusSeqRef.current || activeRequirementIdRef.current !== evt.requirementId) return
          const tab = list.find((s) => s.requirementId === evt.requirementId && s.id === evt.session.id)
          if (tab) selectSession(tab)
        })
        scheduleDebouncedRequirementSync(evt.requirementId)
        return
      }
      if (evt.type === 'session_created' || evt.type === 'session_focused' || evt.type === 'session_messaged') {
        const sessionId = evt.type === 'session_created' ? evt.session.id : evt.sessionId
        const focus = evt.type === 'session_focused' || evt.focus
        const seq = stageFocusSeqRef.current
        void refreshSessions().then((list) => {
          if (!focus || seq !== stageFocusSeqRef.current || activeRequirementIdRef.current !== evt.requirementId) return
          const tab = list.find((s) => s.requirementId === evt.requirementId && s.id === sessionId)
          if (tab) selectSession(tab)
        })
      } else if (evt.type === 'open_new_session_modal') {
        const targetReq =
          requirementsRef.current.find((r) => r.id === evt.requirementId) ??
          myRequirementsRef.current.find((r) => r.id === evt.requirementId) ??
          null
        openNewSessionModal({
          requirement: targetReq,
          initialStageId: evt.stageId ?? null,
          initialProjectId: evt.recommendedProjectId ?? null,
          initialTitle: evt.suggestedTitle ?? null,
          initialPrompt: evt.initialPrompt ?? null
        })
      } else if (evt.type === 'requirement_refresh_needed') {
        scheduleDebouncedRequirementSync(evt.requirementId)
        void loadRequirementGroupContext(evt.requirementId, { silent: true })
      }
    })

    const unsubWorkflowConfirm = window.tboat.requirements.onWorkflowConfirmRequest?.((req) => {
      if (!req?.requestId) return
      setWorkflowConfirmQueue((prev) =>
        prev.some((item) => item.requestId === req.requestId) ? prev : [...prev, req]
      )
    })

    return () => {
      unsubTriage?.()
      unsubBot?.()
      unsubWorkflowConfirm?.()
    }
  }, [
    isEnterpriseSpace,
    refreshSessions,
    selectSession,
    selectSessionContext,
    upsertRequirementInState,
    openNewSessionModal,
    scheduleDebouncedRequirementSync,
    loadRequirementGroupContext
  ])

  // Auto-load active requirement group chat, bot session snapshot & subscribe to SSE stream
  const loadRequirementBotSession = useCallback(
    async (
      requirementId: string,
      groupSessionId: string,
      meta?: { requirementCode?: string | null; requirementTitle?: string | null }
    ): Promise<RequirementBotSessionSnapshot | null> => {
      if (!window.tboat?.requirements?.getBotSession) return null
      try {
        const snap = await window.tboat.requirements.getBotSession({
          requirementId,
          groupSessionId,
          requirementCode: meta?.requirementCode ?? null,
          requirementTitle: meta?.requirementTitle ?? null
        })
        if (!snap) return null
        botSessionIdToReqIdRef.current.set(snap.sessionId, requirementId)
        setBotSessionByReqId((prev) => ({ ...prev, [requirementId]: snap }))
        const isActive = snap.status === 'running' || snap.status === 'waiting_approval'
        setReqGroupBotRunningByReqId((prev) => ({ ...prev, [requirementId]: isActive }))
        if (isActive && !snap.compactionStartedAt && snap.activeMessage?.blocks?.length) {
          setBotLiveBlocksByReqId((prev) => ({
            ...prev,
            [requirementId]: snap.activeMessage!.blocks
          }))
        } else if (!isActive) {
          setBotLiveBlocksByReqId((prev) =>
            prev[requirementId]?.length ? { ...prev, [requirementId]: [] } : prev
          )
        }
        setBotPendingApprovalByReqId((prev) => ({
          ...prev,
          [requirementId]: snap.pendingApproval ?? null
        }))
        setBotPendingQuestionByReqId((prev) => ({
          ...prev,
          [requirementId]: snap.pendingAskUserQuestion ?? null
        }))
        return snap
      } catch {
        return null
      }
    },
    []
  )

  useEffect(() => {
    if (!activeRequirement?.id || !authState?.authenticated) return
    void loadRequirementGroupContext(activeRequirement.id)
  }, [activeRequirement?.id, authState?.authenticated])

  useEffect(() => {
    if (!activeRequirement?.id || !activeReqGroupSessionId || !authState?.authenticated) return
    void loadRequirementBotSession(activeRequirement.id, activeReqGroupSessionId, {
      requirementCode: activeRequirement.code,
      requirementTitle: activeRequirement.title
    })
  }, [
    activeRequirement?.id,
    activeRequirement?.code,
    activeRequirement?.title,
    activeReqGroupSessionId,
    authState?.authenticated,
    loadRequirementBotSession
  ])

  useEffect(() => {
    const groupSid = activeReqGroupSessionId
    const reqId = activeRequirement?.id
    if (!groupSid || !reqId || !authState?.authenticated || !window.tboat?.enterprise) return

    void window.tboat.enterprise.subscribeSession(groupSid)
    const unsub = window.tboat.enterprise.onSessionEvent((payload) => {
      if (payload.sessionId !== groupSid) return
      const ev = payload.event as Record<string, unknown> | null
      if (!ev || typeof ev !== 'object') return
      const kind = String(ev.kind || ev.type || '')
      if ((kind === 'message_created' || kind === 'message_updated') && ev.message) {
        const msg = mergeResolvedBotActionsOnMessage(ev.message as ServerMessage)
        if (
          kind === 'message_created' &&
          (msg.authorType === 'agent' || msg.messageKind === 'bot_reply') &&
          (!msg.invokedByUserId || msg.invokedByUserId === authStateRef.current?.user?.id)
        ) {
          setBotLiveBlocksByReqId((prev) =>
            prev[reqId]?.length ? { ...prev, [reqId]: [] } : prev
          )
          setBotPendingApprovalByReqId((prev) =>
            prev[reqId] ? { ...prev, [reqId]: null } : prev
          )
          setBotPendingQuestionByReqId((prev) =>
            prev[reqId] ? { ...prev, [reqId]: null } : prev
          )
        }
        setReqGroupContextByReqId((prev) => {
          const cur = prev[reqId]
          if (!cur) return prev
          const exists = cur.messages.some((m) => m.id === msg.id)
          const nextMsgs = exists
            ? cur.messages.map((m) => (m.id === msg.id ? (msg as typeof m) : m))
            : [...cur.messages, msg as (typeof cur.messages)[number]].sort((a, b) => {
                const sa = typeof a.seq === 'number' ? a.seq : 0
                const sb = typeof b.seq === 'number' ? b.seq : 0
                if (sa !== sb) return sa - sb
                return a.createdAt.localeCompare(b.createdAt)
              })
          const nextLatest = Math.max(cur.latestMessageSeq ?? 0, msg.seq ?? 0)
          return {
            ...prev,
            [reqId]: {
              ...cur,
              latestMessageSeq: nextLatest,
              messages: nextMsgs
            }
          }
        })
      } else if (kind === 'session_updated' && ev.session) {
        const updatedSess = ev.session as RequirementGroupContextResponse['groupSession']
        setReqGroupContextByReqId((prev) => {
          const cur = prev[reqId]
          if (!cur) return prev
          return { ...prev, [reqId]: { ...cur, groupSession: updatedSess } }
        })
      } else if (kind === 'sse_reconnected') {
        catchUpGroupContextSilently(reqId)
      }
    })

    return () => {
      unsub?.()
      void window.tboat?.enterprise.unsubscribeSession(groupSid)
    }
  }, [activeReqGroupSessionId, activeRequirement?.id, authState?.authenticated, catchUpGroupContextSilently])

  const handleSelectRequirementGroupChatTab = useCallback(
    (highlightMessageId?: string | null) => {
      if (!activeRequirement) return
      stageFocusSeqRef.current += 1
      setActiveReqTabByReqId((prev) => ({
        ...prev,
        [activeRequirement.id]: { kind: 'group_chat' }
      }))
      setReqGroupHighlightMsgId(highlightMessageId ?? null)
      void loadRequirementGroupContext(activeRequirement.id, { silent: Boolean(activeReqGroupContext) })
    },
    [activeRequirement, activeReqGroupContext, loadRequirementGroupContext]
  )

  const handleSelectRequirementSessionTab = useCallback(
    (sessionId: string) => {
      const tab = requirementTabs.find((s) => s.id === sessionId)
      if (tab) selectSession(tab)
    },
    [requirementTabs, selectSession]
  )

  const handleQuoteToStageSession = useCallback(async (markdown: string) => {
    if (!activeRequirement) return
    // A stage can have multiple repositories. Quote into the tab the user is actually reading.
    if (activeReqTabKind === 'session' && activeSession?.requirementId === activeRequirement.id &&
        activeRequirementStage && activeSession.requirementStageId === activeRequirementStage.id) {
      setComposerAppend({ nonce: Date.now(), text: markdown })
      return
    }
    if (activeRequirementStage) {
      await focusStageWorkspace(activeRequirement, activeRequirementStage, { draft: markdown })
    } else {
      openNewSessionModal({ requirement: activeRequirement, initialPrompt: markdown })
    }
  }, [activeRequirement, activeRequirementStage, activeReqTabKind, activeSession, focusStageWorkspace, openNewSessionModal])

  const handleLocateHandoffInGroupChat = useCallback(
    (handoffId: string) => {
      if (!activeRequirement) return
      const msgs = (activeReqGroupContext?.messages ?? []) as unknown as ServerMessage[]
      const matched = msgs.find((m) => m.transitionPayload?.handoffId === handoffId ||
        m.cardPayload?.handoffId === handoffId ||
        Object.values(m.cardPayload?.handoffIdsByStage ?? {}).includes(handoffId))
      handleSelectRequirementGroupChatTab(matched?.id ?? null)
    },
    [activeRequirement, activeReqGroupContext?.messages, handleSelectRequirementGroupChatTab]
  )

  const handleSwitchRequirementBotConfig = useCallback(
    async (patch: UpdateRequirementBotConfigInput['patch']) => {
      if (!activeRequirement || !activeReqGroupSessionId || !window.tboat?.requirements?.updateBotConfig) {
        return
      }
      const reqId = activeRequirement.id
      const snap = await window.tboat.requirements.updateBotConfig({
        requirementId: reqId,
        groupSessionId: activeReqGroupSessionId,
        patch
      })
      if (snap) {
        botSessionIdToReqIdRef.current.set(snap.sessionId, reqId)
        setBotSessionByReqId((prev) => ({ ...prev, [reqId]: snap }))
      }
    },
    [activeRequirement, activeReqGroupSessionId]
  )

  const handleCompactRequirementBotSession = useCallback(async () => {
    if (!activeRequirement || !activeReqGroupSessionId || !window.tboat?.requirements?.compactBotSession) {
      return
    }
    const reqId = activeRequirement.id
    const res = await window.tboat.requirements.compactBotSession({
      requirementId: reqId,
      groupSessionId: activeReqGroupSessionId
    })
    if (res.stopped) return
    if (res.ok) {
      toast.push({ kind: 'success', title: t('req.groupChat.botCompactedToast') })
      await loadRequirementBotSession(reqId, activeReqGroupSessionId, {
        requirementCode: activeRequirement.code,
        requirementTitle: activeRequirement.title
      })
    } else {
      toast.push({
        kind: 'error',
        title: t('req.groupChat.botTurnFailed'),
        description: res.error || ''
      })
    }
  }, [activeRequirement, activeReqGroupSessionId, loadRequirementBotSession, toast, t])

  const handleAbortRequirementBotTurn = useCallback(async () => {
    if (!activeRequirement || !activeReqGroupSessionId || !window.tboat?.requirements?.abortBotTurn) {
      return
    }
    const reqId = activeRequirement.id
    await window.tboat.requirements.abortBotTurn({
      requirementId: reqId,
      groupSessionId: activeReqGroupSessionId
    })
    setReqGroupBotRunningByReqId((prev) => ({ ...prev, [reqId]: false }))
    setBotLiveBlocksByReqId((prev) => ({ ...prev, [reqId]: [] }))
    setBotPendingApprovalByReqId((prev) => ({ ...prev, [reqId]: null }))
    setBotPendingQuestionByReqId((prev) => ({ ...prev, [reqId]: null }))
    await loadRequirementBotSession(reqId, activeReqGroupSessionId, {
      requirementCode: activeRequirement.code,
      requirementTitle: activeRequirement.title
    })
  }, [activeRequirement, activeReqGroupSessionId, loadRequirementBotSession])

  const handleRespondRequirementBotApproval = useCallback(
    async (approvalId: string, decision: ApprovalDecision) => {
      if (!activeRequirement || !activeReqGroupSessionId || !window.tboat?.requirements?.respondBotApproval) {
        return
      }
      const reqId = activeRequirement.id
      const res = await window.tboat.requirements.respondBotApproval({
        requirementId: reqId,
        groupSessionId: activeReqGroupSessionId,
        approvalId,
        decision
      })
      if (!res.ok) {
        toast.push({
          kind: 'error',
          title: t('req.groupChat.botTurnFailed'),
          description: res.error || ''
        })
        return
      }
      setBotPendingApprovalByReqId((prev) =>
        prev[reqId]?.approvalId === approvalId ? { ...prev, [reqId]: null } : prev
      )
    },
    [activeRequirement, activeReqGroupSessionId, toast, t]
  )

  const handleRespondRequirementBotQuestion = useCallback(
    async (questionId: string, answers: RespondAskQuestionInput) => {
      if (!activeRequirement || !activeReqGroupSessionId || !window.tboat?.requirements?.respondBotQuestion) {
        return
      }
      const reqId = activeRequirement.id
      const res = await window.tboat.requirements.respondBotQuestion({
        requirementId: reqId,
        groupSessionId: activeReqGroupSessionId,
        questionId,
        answers
      })
      if (!res.ok) {
        toast.push({
          kind: 'error',
          title: t('req.groupChat.botTurnFailed'),
          description: res.error || ''
        })
        return
      }
      setBotPendingQuestionByReqId((prev) =>
        prev[reqId]?.questionId === questionId ? { ...prev, [reqId]: null } : prev
      )
    },
    [activeRequirement, activeReqGroupSessionId, toast, t]
  )

  const handleAddGroupMembers = useCallback(
    async (groupSessionId: string, userIds: string[]) => {
      if (!activeRequirement || !window.tboat?.enterprise?.addSessionMembers || userIds.length === 0) {
        return
      }
      const reqId = activeRequirement.id
      try {
        const res = await window.tboat.enterprise.addSessionMembers(groupSessionId, userIds)
        const nextMembers = res?.members ?? res?.session?.members
        if (Array.isArray(nextMembers)) {
          setReqGroupContextByReqId((prev) => {
            const cur = prev[reqId]
            if (!cur) return prev
            return {
              ...prev,
              [reqId]: {
                ...cur,
                groupSession: {
                  ...cur.groupSession,
                  members: nextMembers,
                  memberCount: nextMembers.length
                }
              }
            }
          })
        }
        toast.push({
          kind: 'success',
          title: t('req.groupChat.inviteSuccess', { count: userIds.length })
        })
        void loadRequirementGroupContext(reqId, { silent: true })
      } catch (err) {
        toast.push({
          kind: 'error',
          title: t('req.groupChat.inviteFailed'),
          description: err instanceof Error ? err.message : ''
        })
        throw err
      }
    },
    [activeRequirement, loadRequirementGroupContext, toast, t]
  )

  const handleRemoveGroupMember = useCallback(
    async (groupSessionId: string, userId: string) => {
      if (!activeRequirement || !window.tboat?.enterprise?.removeSessionMember) return
      const reqId = activeRequirement.id
      const isSelf = Boolean(authStateRef.current?.user?.id && authStateRef.current.user.id === userId)
      const targetName =
        activeReqGroupContext?.groupSession?.members?.find((m) => m.userId === userId)?.displayName ||
        teamMembers.find((m) => m.userId === userId)?.displayName ||
        t('req.groupChat.memberFallback')
      try {
        const res = await window.tboat.enterprise.removeSessionMember(groupSessionId, userId)
        const nextMembers = res?.members ?? res?.session?.members
        if (Array.isArray(nextMembers)) {
          setReqGroupContextByReqId((prev) => {
            const cur = prev[reqId]
            if (!cur) return prev
            return {
              ...prev,
              [reqId]: {
                ...cur,
                groupSession: {
                  ...cur.groupSession,
                  members: nextMembers,
                  memberCount: nextMembers.length
                }
              }
            }
          })
        }
        if (isSelf) {
          toast.push({ kind: 'info', title: t('req.groupChat.leaveGroupSuccess') })
          scheduleDebouncedRequirementSync(reqId)
        } else {
          toast.push({
            kind: 'success',
            title: t('req.groupChat.removeMemberSuccess', { name: targetName })
          })
        }
        void loadRequirementGroupContext(reqId, { silent: true })
      } catch (err) {
        toast.push({
          kind: 'error',
          title: isSelf ? t('req.groupChat.leaveGroupFailed') : t('req.groupChat.removeMemberFailed'),
          description: err instanceof Error ? err.message : ''
        })
        throw err
      }
    },
    [
      activeRequirement,
      activeReqGroupContext?.groupSession?.members,
      teamMembers,
      scheduleDebouncedRequirementSync,
      loadRequirementGroupContext,
      toast,
      t
    ]
  )

  const handleBoardGroupContextLoaded = useCallback(
    (reqId: string, ctx: RequirementGroupContextResponse) => {
      setReqGroupContextByReqId((prev) => ({ ...prev, [reqId]: ctx }))
    },
    []
  )

  const handleMarkGroupSeqRead = useCallback(
    (reqId: string, seq: number) => {
      if (seq > 0) markConversationsRead([], { id: reqId, seq })
    },
    [markConversationsRead]
  )

  const runMentionedGroupBot = useCallback(
    async (
      requirement: Requirement,
      postedMsg: ServerMessage,
      botMentioned?: boolean,
      extras?: RequirementGroupMessageSendExtras
    ) => {
      const reqId = requirement.id
      const { sessionId: groupSid, content } = postedMsg
      const parsedMentions = extractGroupMentions(content)
      const shouldRunBot =
        Boolean(botMentioned) ||
        Boolean(extras?.askBotExplicit) ||
        parsedMentions.botMentioned ||
        parsedMentions.agentMentioned
      if (shouldRunBot && window.tboat?.requirements?.runBotTurn) {
        let botSnap: RequirementBotSessionSnapshot | null = botSessionByReqId[reqId] ?? null
        if (!botSnap) {
          botSnap = await loadRequirementBotSession(reqId, groupSid, {
            requirementCode: requirement.code,
            requirementTitle: requirement.title
          })
        }
        const agentOverridden =
          Boolean(parsedMentions.targetAgentKind) &&
          parsedMentions.targetAgentKind !== botSnap?.agentType
        const chosenAgent =
          parsedMentions.targetAgentKind ?? botSnap?.agentType ?? resolveDefaultAgent()
        setReqGroupBotRunningByReqId((prev) => ({ ...prev, [reqId]: true }))
        setBotLiveBlocksByReqId((prev) => ({ ...prev, [reqId]: [] }))
        setBotPendingApprovalByReqId((prev) => ({ ...prev, [reqId]: null }))
        setBotPendingQuestionByReqId((prev) => ({ ...prev, [reqId]: null }))
        try {
          const botRes = await window.tboat.requirements.runBotTurn({
            requirementId: reqId,
            groupSessionId: groupSid,
            prompt: content,
            quotedMessage: postedMsg.metadata?.replyTo,
            replyToMessageId: postedMsg.id,
            replyToSeq: postedMsg.seq ?? null,
            agentType: chosenAgent,
            modelId: agentOverridden ? null : (botSnap?.modelId ?? null),
            reasoningEffort: agentOverridden ? null : (botSnap?.reasoningEffort ?? null),
            serviceTier: botSnap?.serviceTier ?? settings.defaultServiceTier,
            permissionMode: botSnap?.permissionMode ?? settings.defaultPermissionMode,
            workspacePath: botSnap?.workspacePath ?? null,
            attachments: extras?.attachments,
            skills: extras?.skills,
            mentions: extras?.mentions,
            activeStageId: activeRequirement?.id === reqId ? activeRequirementStage?.id ?? null : null
          })
          if (!botRes.ok && !botRes.stopped) {
            toast.push({
              kind: 'error',
              title: t('req.groupChat.botTurnFailed'),
              description: botRes.error || ''
            })
          }
          await Promise.all([
            loadRequirementGroupContext(reqId, { silent: true }),
            loadRequirementBotSession(reqId, groupSid, {
              requirementCode: requirement.code,
              requirementTitle: requirement.title
            }),
            refreshSessions()
          ])
        } catch (err) {
          // Posting succeeded. A bot error must not put a sent reply back into the draft.
          toast.push({
            kind: 'error',
            title: t('req.groupChat.botTurnFailed'),
            description: err instanceof Error ? err.message : ''
          })
        } finally {
          setReqGroupBotRunningByReqId((prev) => ({ ...prev, [reqId]: false }))
          setBotLiveBlocksByReqId((prev) => ({ ...prev, [reqId]: [] }))
          setBotPendingApprovalByReqId((prev) => ({ ...prev, [reqId]: null }))
          setBotPendingQuestionByReqId((prev) => ({ ...prev, [reqId]: null }))
        }
      }
    },
    [
      activeRequirement?.id,
      activeRequirementStage?.id,
      botSessionByReqId,
      resolveDefaultAgent,
      settings.defaultServiceTier,
      settings.defaultPermissionMode,
      loadRequirementGroupContext,
      loadRequirementBotSession,
      refreshSessions,
      toast,
      t
    ]
  )

  const handleSendRequirementGroupMessage = useCallback(
    async (
      content: string,
      mentionedUserIds: string[],
      mentionTargets: MessageMentionTarget[],
      extras?: RequirementGroupMessageSendExtras
    ) => {
      if (!activeRequirement || !window.tboat?.enterprise) return
      const reqId = activeRequirement.id
      let groupSid = activeReqGroupSessionId
      if (!groupSid) {
        const ctx = await loadRequirementGroupContext(reqId)
        groupSid = ctx?.groupSession?.id ?? null
      }
      if (!groupSid) {
        toast.push({ kind: 'error', title: t('req.groupChat.sendFailed') })
        throw new Error(t('req.groupChat.sendFailed'))
      }
      const postRes = await window.tboat.enterprise.postSessionMessage(groupSid, {
        content,
        mentionedUserIds,
        mentionTargets,
        replyToMessageId: extras?.replyToMessageId
      })
      if (!postRes.ok || !postRes.data) {
        toast.push({
          kind: 'error',
          title: t('req.groupChat.sendFailed'),
          description: postRes.error || ''
        })
        throw new Error(postRes.error || t('req.groupChat.sendFailed'))
      }
      const postedMsg = postRes.data.message as unknown as ServerMessage
      setReqGroupContextByReqId((prev) => {
        const cur = prev[reqId]
        if (!cur) return prev
        if (cur.messages.some((m) => m.id === postedMsg.id)) return prev
        return {
          ...prev,
          [reqId]: {
            ...cur,
            latestMessageSeq: Math.max(cur.latestMessageSeq ?? 0, postedMsg.seq ?? 0),
            messages: [...cur.messages, postedMsg as (typeof cur.messages)[number]]
          }
        }
      })

      await runMentionedGroupBot(activeRequirement, postedMsg, postRes.data.botMentioned, extras)
    },
    [activeRequirement, activeReqGroupSessionId, loadRequirementGroupContext, runMentionedGroupBot, toast, t]
  )

  const handleExecuteRequirementBotAction = useCallback(
    async (messageId: string, action: BotActionItem, cancel = false) => {
      if (!activeRequirement || !activeReqGroupSessionId || !window.tboat?.requirements) return
      const res = await window.tboat.requirements.executeBotAction({
        requirementId: activeRequirement.id,
        groupSessionId: activeReqGroupSessionId,
        messageId,
        actionId: action.id,
        actionType: action.type,
        payload: action.confirmationPayload ?? {},
        cancel
      })
      if (!res.ok) {
        toast.push({
          kind: 'error',
          title: t('req.groupChat.botTurnFailed'),
          description: res.error || ''
        })
        return
      }
      const resolvedItem: BotActionItem = { ...action, ...res.action }
      recordResolvedBotAction(messageId, resolvedItem)
      setReqGroupContextByReqId((prev) => {
        const cur = prev[activeRequirement.id]
        if (!cur) return prev
        return {
          ...prev,
          [activeRequirement.id]: {
            ...cur,
            messages: cur.messages.map((m) => {
              if (m.id !== messageId || !m.botAction) return m
              return {
                ...m,
                botAction: {
                  ...m.botAction,
                  actions: m.botAction.actions.map((a) =>
                    a.id === action.id ? resolvedItem : a
                  )
                }
              }
            })
          }
        }
      })
      await Promise.all([
        loadRequirementGroupContext(activeRequirement.id, { silent: true }),
        refreshSessions()
      ])
    },
    [activeRequirement, activeReqGroupSessionId, loadRequirementGroupContext, refreshSessions, toast, t]
  )

  const handleGroupCardAction = useCallback(
    async (message: ServerMessage, action: 'apply' | 'ignore' | 'resolve', stageId: string) => {
      if (!activeRequirement || !window.tboat?.enterprise?.resolveGroupCardAction) return
      const stage = activeRequirement.stages.find((item) => item.id === stageId)
      if (!stage) {
        toast.push({ kind: 'error', title: t('req.card.actionFailed') })
        return
      }
      const binding = stageProjectBindingsRef.current[stage.id]
      const stageTabs = requirementTabs.filter((tab) => tab.requirementStageId === stage.id &&
        matchesStageProjects(tab, binding))
      const targetTab = stageTabs.find((tab) => tab.id === activeSession?.id) ?? stageTabs[0]
      const card = message.cardPayload
      const body = (card?.markdownContent || card?.markdownSummary || message.content || '').trim()
      const text = `[${activeRequirement.code}] ${card?.fromStageName || ''} → ${stage.name}\n\n${body}`
      const applyDecision = async () => {
        const res = await window.tboat.enterprise.resolveGroupCardAction(activeRequirement.id, message.id, {
          action,
          stageId: stage.id,
          sessionId: action === 'apply' ? targetTab?.id ?? null : null
        })
        if (!res.ok || !res.data) throw new Error(res.error || t('req.card.actionFailed'))
        const data = res.data
        upsertRequirementInState(data.requirement)
        setUnreadNotificationCount(data.unreadCount)
        if (data.notifications.length) {
          const updated = new Map(data.notifications.map((n) => [n.id, n]))
          setSyncUnreadNotifications((prev) => prev.filter((n) => !updated.has(n.id)))
          setNotifications((prev) => prev.map((n) => updated.get(n.id) ?? n))
        }
        await loadRequirementGroupContext(activeRequirement.id, { silent: true })
        if (action === 'apply' && activeRequirementIdRef.current === activeRequirement.id) {
          setActiveRequirementStageTarget(stage.id)
          await fetchAndApplyStageContext(activeRequirement.id, stage.id)
        }
      }

      if (action === 'apply' && !targetTab) {
        // The modal confirms the project and prompt. Cancelling leaves the card untouched.
        openNewSessionModal({
          requirement: { ...activeRequirement, stages: [stage] },
          initialStageId: stage.id,
          initialTitle: stage.name,
          initialPrompt: text,
          beforeCreate: applyDecision
        })
        return
      }
      let applied = false
      try {
        if (action === 'apply' && targetTab) {
          const zh = getLocale().startsWith('zh')
          const confirmed = await confirm({
            title: zh ? '接手阶段' : 'Accept stage',
            details: zh
              ? `接手「${stage.name}」后，卡片内容将发送到 AI 会话「${targetTab.title}」。`
              : `Accepting “${stage.name}” will send the card to AI session “${targetTab.title}”.`,
            confirmLabel: zh ? '接手并发送' : 'Accept and send'
          })
          if (!confirmed) return
        }
        await applyDecision()
        applied = true
        if (action === 'apply' && targetTab) {
          const agent = window.tboat.agent
          const session = await agent.getSession(targetTab.id)
          if (session?.requirementId !== activeRequirement.id || session.requirementStageId !== stage.id ||
              !matchesStageProjects(session, binding)) {
            throw new Error(t('app.toast.sendFailedHint'))
          }
          const result = (session.status === 'running' && !session.backgroundTaskCount) || session.status === 'waiting_approval'
            ? await agent.enqueueMessage(targetTab.id, { text })
            : await agent.sendMessage(targetTab.id, { text })
          if (!result.ok) throw new Error(result.error || t('app.toast.sendFailedHint'))
          if (activeRequirementIdRef.current === activeRequirement.id) {
            handleSelectRequirementSessionTab(targetTab.id)
          }
        }
        toast.push({ kind: 'success', title: t('req.card.actionSuccess') })
      } catch (err) {
        toast.push({
          kind: 'error',
          title: applied ? t('app.toast.sendFailed') : t('req.card.actionFailed'),
          description: err instanceof Error ? err.message : ''
        })
      }
    },
    [
      activeRequirement,
      activeSession?.id,
      requirementTabs,
      upsertRequirementInState,
      loadRequirementGroupContext,
      fetchAndApplyStageContext,
      setActiveRequirementStageTarget,
      handleSelectRequirementSessionTab,
      openNewSessionModal,
      confirm,
      toast,
      t
    ]
  )

  const handleTriggerMentionTriage = useCallback(
    async (message: ServerMessage, force: boolean) => {
      if (!activeRequirement || !activeReqGroupSessionId || !window.tboat?.requirements) return
      const isWorkflowCard = message.messageKind === 'workflow_card' || Boolean(message.cardPayload)
      const card = message.cardPayload
      if (!isWorkflowCard || !card || !FORMAL_WORKFLOW_TRIAGE_CARD_KINDS.has(card.cardKind)) {
        return
      }
      const targets = getCardRecipientStageIds(card, authStateRef.current?.user?.id ?? '')
      if (targets.length !== 1) return
      const stage = activeRequirement.stages.find((s) => s.id === targets[0])
      if (!stage) return
      const res = await window.tboat.requirements.triggerMentionTriage({
        requirementId: activeRequirement.id,
        requirementCode: activeRequirement.code,
        requirementTitle: activeRequirement.title,
        groupSessionId: activeReqGroupSessionId,
        messageId: message.id,
        messageSeq: message.seq ?? null,
        notificationId: card.notificationIds?.length === 1 ? card.notificationIds[0] : null,
        handoffId: card.handoffIdsByStage?.[stage.id] ?? card.handoffId ?? null,
        cardKind: card.cardKind,
        messageContent: card.markdownContent || message.content,
        stageId: stage.id,
        stageName: stage.name,
        gitRefs: card.gitRefs ?? [],
        force,
        interactive: true
      })
      if (res.record && FORMAL_WORKFLOW_TRIAGE_CARD_KINDS.has(res.record.cardKind)) {
        setTriageByMessageId((prev) => ({ ...prev, [message.id]: res.record! }))
      }
    },
    [activeRequirement, activeReqGroupSessionId]
  )

  const handleExecuteMentionTriageAction = useCallback(
    async (record: MentionTriageRecord, action: MentionTriageSuggestedAction) => {
      if (!window.tboat?.requirements?.executeTriageAction) return
      const res = await window.tboat.requirements.executeTriageAction({
        triageKey: record.key,
        actionId: action.id
      })
      if (!res.ok) {
        // Fallback: if posting a group reply failed, prefill composer so the user doesn't lose the draft
        if (action.kind === 'post_group_reply' && action.payload.replyText?.trim()) {
          setReqGroupDraftPrefill({
            nonce: Date.now(),
            text: action.payload.replyText.trim()
          })
        }
        toast.push({
          kind: 'error',
          title: t('req.aiTriage.actionFailed'),
          description: res.error || ''
        })
        throw new Error(res.error || t('req.aiTriage.actionFailed'))
      }
      if (res.record) {
        setTriageByMessageId((prev) => ({ ...prev, [record.messageId]: res.record! }))
      }
      if (res.sessionId && activeRequirement) {
        const list = await refreshSessions()
        const tab = list.find((s) => s.requirementId === activeRequirement.id && s.id === res.sessionId)
        if (tab && activeRequirementIdRef.current === activeRequirement.id) selectSession(tab)
      }
      if (activeRequirement) {
        void loadRequirementGroupContext(activeRequirement.id, { silent: true })
      }
    },
    [activeRequirement, refreshSessions, selectSession, loadRequirementGroupContext, toast, t]
  )

  const handleDismissMentionTriage = useCallback(async (record: MentionTriageRecord) => {
    if (!window.tboat?.requirements?.dismissMentionTriage) return
    await window.tboat.requirements.dismissMentionTriage(record.key)
    setTriageByMessageId((prev) => ({
      ...prev,
      [record.messageId]: { ...record, status: 'dismissed' }
    }))
  }, [])

  const defaultAgent = resolveDefaultAgent()
  const sourceStage = handoffStage ?? (dispatchModalOpen ? activeRequirementStage : null)
  const stageSessions = sourceStage ? sessions.filter((session) =>
    session.requirementId === sourceStage.requirementId && session.requirementStageId === sourceStage.id &&
    session.sessionRole !== 'requirement_bot'
  ) : []
  const sourceSession = stageSessions.find((s) => s.id === activeSession?.id) ?? stageSessions[0]
  const stageSources = {
    stageSessionIds: stageSessions.map((tab) => tab.id),
    activeSessionId: sourceSession?.id ?? null,
    worktreePath: sourceSession?.worktreePath ?? sourceSession?.workspacePath ?? null,
    preferredAgentType: sourceSession?.agentType ?? defaultAgent
  }
  const defaultModel = resolveDefaultModel(defaultAgent)
  const defaultEffort = resolveDefaultEffort(defaultAgent, defaultModel)

  const switchVisibleConfig = inGroupChat ? handleSwitchRequirementBotConfig : handleSwitchConfig
  const statusAgent = (inGroupChat ? activeBot : activeSession)?.agentType ?? defaultAgent
  const statusProvider = providers.find((provider) => provider.id === statusAgent)
  const statusAgentAvailable =
    agentEnabled(settings.enabledAgents, statusAgent) &&
    (statusProvider
      ? statusProvider.enabled && statusProvider.installed
      : Boolean(detectedAgents.find((agent) => agent.kind === statusAgent)?.available))
  const enterpriseOffline = Boolean(isEnterpriseSpace && authState?.connectionState === 'offline')
  const enterpriseOnline = Boolean(
    authState?.authenticated &&
      authState.connectionState !== 'offline' &&
      connectorStatus?.connected
  )
  const catalogKey = isEnterpriseSpace && authState?.activeTeamId
    ? JSON.stringify([getServerStorageKey(authState.serverUrl), authState.activeTeamId, authState.user?.id])
    : null
  const [catalog, setCatalog] = useState<{ key: string; data: KnowledgeCatalog | null }>()
  const knowledgeCatalog = catalog?.key === catalogKey ? catalog.data : undefined
  const knowledgePage = !isEnterpriseSpace &&
    knowledgeLocation.page !== 'personal-memories' &&
    knowledgeLocation.page !== 'personal-skills'
    ? 'personal-memories'
    : knowledgeLocation.page
  const knowledgeNav = (search?: KnowledgeSearch) => (
    <KnowledgeNavigation page={knowledgePage} navigate={navigateKnowledge}
      search={search} isEnterpriseSpace={isEnterpriseSpace}
      onBack={() => selectWorkbenchView('chat')} />
  )
  const canMaintainKnowledge = isEnterpriseSpace && hasMinRole(authState?.activeRole, 'member')
  useEffect(() => {
    if (!catalogKey) {
      setCatalog(undefined)
      return
    }
    let active = true
    void window.tboat.enterprise.getKnowledgeCatalog()
      .then((data) => { if (active) setCatalog({ key: catalogKey, data }) })
      .catch(() => { if (active) setCatalog({ key: catalogKey, data: null }) })
    return () => { active = false }
  }, [catalogKey])
  const browserCoveredByOverlay =
    settingsModalOpen ||
    commandPaletteOpen ||
    Boolean(scheduleEditor) ||
    enterpriseModalOpen ||
    projectModalState.open ||
    migrationModalOpen ||
    quotaPopoverOpen ||
    notificationsOpen ||
    handoffModalOpen ||
    dispatchModalOpen ||
    promoteModalOpen ||
    newSessionModalState.open ||
    Boolean(forkDialog) ||
    Boolean(peerSource) ||
    Boolean(rematchInput) ||
    chatLightboxOpen
  const browserPanelVisible =
    !settingsModalOpen &&
    activeView === 'chat' &&
    inspectorOpen &&
    inspectorTab === 'browser'

  // Shell-level z-index safety guard: always detach native WebContentsView when browser is hidden or covered
  useEffect(() => {
    if (!browserPanelVisible || browserCoveredByOverlay) {
      void window.tboat?.browser?.setBounds?.(null)
    }
  }, [browserPanelVisible, browserCoveredByOverlay])

  const reviewProjectsFor = (tab: LocalSession | LocalSessionSummary) => projectMounts(tab).map(mount => ({
    ...mount, name: activeSpaceProjects.find(p => p.id === mount.projectId)?.name ?? mount.projectId
  }))
  const activeChangeCount = inspectorSession?.changedFiles.length ?? 0
  // A group tab can have an unrelated agent session loaded behind it.
  const canAddToDraft = isEnterpriseSpace && (inspectorSession != null ||
    (!activeRequirement && !activeSessionId && !sessionPending))
  const addToDraft = (item: ComposerAppendPayload) => {
    setComposerAppend(item)
    selectWorkbenchView('chat')
  }

  // Let CSS allocate the remaining width to chat, including while the window is resized.
  const showChat = !settingsModalOpen && activeView === 'chat'
  useEffect(() => {
    const style = document.documentElement.style
    style.setProperty('--sidebar-request', sidebarCollapsed ? 'var(--chrome-rail-w)' : `${sidebarWidth}px`)
    style.setProperty('--inspector-rail', showChat ? 'var(--chrome-right-rail-w)' : '0px')
  }, [showChat, sidebarCollapsed, sidebarWidth])

  const handleEnterpriseLogout = async () => {
    if (!window.tboat?.enterprise) return
    try {
      const next = await window.tboat.enterprise.logout()
      await refreshEnterpriseState(next)
      toast.push({ kind: 'info', title: t('enterpriseModal.toast.loggedOut') })
    } catch (error) {
      toast.push({ kind: 'error', title: t('common.operationFailed'), description: String(error) })
    }
  }

  const navigation = (
    <PrimaryNavigation
      activeView={activeView}
      isEnterpriseSpace={isEnterpriseSpace}
      isMac={isMac}
      unreadRuns={scheduleBadge && scheduleBadge.spaceKey === spaceKey ? scheduleBadge.unread : 0}
      settingsOpen={settingsModalOpen}
      onNewSession={openChatSessionModal}
      onSelectView={selectWorkbenchView}
    />
  )
  const tools = (
    <ActivityTools
      authState={authState}
      online={enterpriseOnline}
      onOpenProfile={() => openSettingsModal('profile')}
      onOpenEnterprise={() => setEnterpriseModalOpen(true)}
      onLogout={handleEnterpriseLogout}
      theme={effectiveTheme}
      settingsOpen={settingsModalOpen}
      unreadNotificationCount={unreadNotificationCount}
      hasUnreadMention={hasUnreadMention}
      notificationsOpen={notificationsOpen}
      isEnterpriseSpace={isEnterpriseSpace}
      onToggleNotifications={() => setNotificationsOpen((v) => !v)}
      onToggleTheme={toggleTheme}
      onOpenSettings={() => settingsModalOpen ? closeSettings() : openSettingsModal()}
    />
  )
  const shellMode = settingsModalOpen || !sidebarCollapsed ? 'sidebar' : 'full'

  const workbench = (
    <div
      data-shell={shellMode}
      data-inspecting={showChat && inspectorOpen}
      className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-rail)] text-[var(--ink-primary)]"
    >
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {settingsModalOpen && <ActivityRail navigation={navigation} tools={tools} />}
        <SettingsModal
          open={settingsModalOpen}
          nativeScope={JSON.stringify([spaceKey, spaceState?.codexHomeDir, spaceState?.agyGeminiDir])}
          isMac={isMac}
          coveredByOverlay={
            commandPaletteOpen || enterpriseModalOpen || projectModalState.open || migrationModalOpen
          }
          defaultEngineLabel={[agentName(defaultAgent), defaultModel].filter(Boolean).join(' · ')}
          target={settingsTarget}
          onClose={closeSettings}
          settings={settings}
          onUpdateSettings={handleUpdateSettings}
          onResetSettings={handleResetSettings}
          openInApps={openInApps}
          providers={providers}
          accountsState={accountsState}
          detectedAgents={detectedAgents}
          modelCatalog={modelCatalog}
          capabilities={capabilities}
          availableSkills={availableSkills}
          mcpServers={capabilities.codex?.mcpServers || []}
          authState={authState}
          connectorStatus={connectorStatus}
          desktopUpdateStatus={desktopUpdateStatus}
          onCheckForUpdates={handleCheckForUpdates}
          isEnterpriseSpace={isEnterpriseSpace}
          onSelectAccount={handleSelectAccount}
          onToggleProvider={handleToggleProvider}
          onRefreshProviders={async (agentType) => {
            await refreshProviders({ agentType, probeAuth: true, forceRefresh: true })
          }}
          onRefreshCatalog={async () => {
            const [refreshed] = await Promise.all([
              refreshCatalog(true),
              refreshCapabilities(true)
            ])
            return refreshed
          }}
          onRefreshSkills={() => refreshCapabilities(true)}
          onSyncEnterpriseSkills={async () => {
            await window.tboat?.enterprise.syncSkillsNow()
            await refreshEnterpriseState()
          }}
          onOpenRequirement={isEnterpriseSpace ? (req, stageId) => void openRequirementStage(req, stageId) : undefined}
          onOpenEnterpriseModal={() => setEnterpriseModalOpen(true)}
        />
        {/* Keep the current view mounted while Settings covers the workbench. */}
        <div className={`${settingsModalOpen ? 'hidden' : 'flex'} min-w-0 flex-1 overflow-hidden`}>
          <div className="flex shrink-0">
            <Sidebar
              navigation={!settingsModalOpen && navigation}
              tools={!settingsModalOpen && tools}
              isEnterpriseSpace={isEnterpriseSpace}
              isMac={isMac}
              width={sidebarWidth}
              onWidthChange={handleSidebarWidthChange}
              sidebarCollapsed={sidebarCollapsed}
              onToggleSidebar={() => setSidebarCollapsed((collapsed) => !collapsed)}
              onOpenCommandPalette={() => { setSearchCurrent(false); setCommandPaletteOpen(true) }}
              projects={activeSpaceProjects}
              onCreateProject={() => setProjectModalState({ open: true, project: null })}
              onEditProject={(proj) => setProjectModalState({ open: true, project: proj })}
              onCreateSessionInProject={(proj) => void handleCreateSessionInProject(proj)}
              sessions={sessions}
              activeSessionId={activeView === 'chat' ? activeSessionId : null}
              onSelectSession={handleSelectSession}
              onRenameSession={(id, title) => void handleRenameSession(id, title)}
              onTogglePinSession={(id, pinned) => void handleTogglePinSession(id, pinned)}
              onForkSession={(id) => void handleForkSession(id)}
              onExportSession={(id) => void handleExportMarkdown(id)}
              onDeleteSession={(id) => void handleDeleteSession(id)}
              onMoveSessionToEnterprise={canMoveToEnterprise ? id => void moveToEnterprise('session', id) : undefined}
              onPromoteSessionToRequirement={isEnterpriseSpace ? (id) => {
                void (async () => {
                  if (activeSessionIdRef.current !== id) {
                    const loaded = await loadSessionById(id, 'select')
                    if (!loaded || loaded.requirementId) return
                    setActiveView('chat')
                    closeSettings()
                  }
                  setPromoteModalOpen(true)
                })()
              } : undefined}
              spaceState={spaceState}
              onSwitchSpace={(kind) => void handleSwitchSpace(kind)}
              onSwitchTeam={(teamId) => void handleSwitchTeam(teamId)}
              onOpenEnterprise={() => setEnterpriseModalOpen(true)}
              authState={authState}
              sprints={sprints}
              departments={sprintDepartments}
              onMoveRequirement={(id, sprintId) => void patchRequirement(id, { sprintId })}
              activeSprint={activeSprint}
              requirements={sidebarCandidateMyRequirements}
              activeRequirementId={activeView === 'chat' ? activeRequirementId : null}
              activeReqTabKind={activeReqTabKind}
              requirementTabsByReqId={requirementTabsByReqId}
              conversationsByReqId={conversationsByReqId}
              unreadRepliesBySessionId={unreadRepliesBySessionId}
              unreadRequirementIds={unreadRequirementIds}
              mentionRequirementIds={mentionRequirementIds}
              unreadNotifications={unreadNotifications}
              stageProjectBindings={stageProjectBindings}
              onSelectRequirement={(req) => void openRequirementStage(req)}
              onSelectRequirementGroup={(req) => {
                if (activeView === 'chat' && activeRequirementId === req.id) handleSelectRequirementGroupChatTab()
                else void openRequirementStage(req, null, { focusGroupChat: true })
              }}
              onMarkRead={markConversationsRead}
              onCreateRequirementSession={(req, stageId) => openNewSessionModal({
                requirement: req,
                initialStageId: activeRequirement?.id === req.id ? activeRequirementStage?.id ?? stageId : stageId
              })}
              onOpenRequirementBoard={(id) => {
                setBoardInitialReqId(id ?? null)
                selectWorkbenchView('board')
              }}
            />
          </div>
          <main
            className={`tboat-main flex h-full min-w-0 flex-1 flex-col overflow-hidden ${
              shellMode === 'sidebar' ? 'bg-[var(--bg-canvas)]' : 'bg-[var(--bg-rail)]'
            }`}
          >
            {enterpriseOffline && (
              <EnterpriseOfflineBanner
                retrying={retryingEnterpriseConnection}
                offlineReason={authState?.offlineReason}
                onRetry={() => void handleRetryEnterpriseConnection()}
              />
            )}
            <div className="flex min-h-0 flex-1 overflow-hidden">
            {(activeView === 'chat' || activeView === 'knowledge') && (
              <React.Activity mode={activeView === 'chat' ? 'visible' : 'hidden'}>
              <div
                key="view-chat"
                className="animate-view-enter flex h-full min-w-0 flex-1 flex-col overflow-hidden"
              >
                <div
                  ref={setChatHullHeaderHost}
                  className={
                    sidebarCollapsed
                      ? 'h-[var(--chrome-header-h)] w-full shrink-0 bg-[var(--bg-rail)]'
                      : 'hidden'
                  }
                />
                <div
                  className={`relative flex min-h-0 flex-1 overflow-hidden ${
                    sidebarCollapsed ? 'tboat-sheet' : ''
                  }`}
                >
                  <ChatCanvas
                    scrollPositions={chatScrollPositions.current}
                    jumpMessage={jumpMessage}
                    onOpenSchedules={description => setScheduleEditor({
                      description, projectId: activeProject?.id,
                      sessionId: !inGroupChat && !activeSession?.groupSessionId && activeSession?.sessionRole !== 'requirement_bot'
                        ? activeSession?.id : undefined
                    })}
                    isMac={isMac}
                    sidebarCollapsed={sidebarCollapsed}
                    collapsedHeaderPortalTarget={sidebarCollapsed ? chatHullHeaderHost : null}
                  onNavigateView={selectWorkbenchView}
                  session={activeSession}
                  sessions={sessions}
                  activeProject={activeProject}
                  onEditProject={(proj) => setProjectModalState({ open: true, project: proj })}
                  providers={providers}
                  modelCatalog={modelCatalog}
                  capabilities={capabilities}
                  openInApps={openInApps}
                  syncedSkills={isEnterpriseSpace ? syncedSkills : null}
                  settings={settings}
                  defaultAgentType={defaultAgent}
                  defaultModelId={defaultModel}
                  defaultEffort={defaultEffort}
                  defaultPermissionMode={settings.defaultPermissionMode}
                  defaultServiceTier={settings.defaultServiceTier}
                  isEnterpriseSpace={isEnterpriseSpace}
                  canMaintainKnowledge={canMaintainKnowledge}
                  onReviewHost={setReviewHost}
                  onInspectFile={handleInspectFile}
                  onRevealBrowser={handleRevealBrowser}
                  restoredComposer={restoredComposer}
                  composerAppend={composerAppend}
                  onConsumeComposerAppend={() => setComposerAppend(null)}
                  onConsumeRestoredComposer={() => setRestoredComposer(null)}
                  onLightboxChange={setChatLightboxOpen}
                  onFileLink={handleFileLink}
                  onOpenSettingsSkills={() => openSettingsModal('skills')}
                  onOpenSettingsProviders={kind => openSettingsModal('providers', kind)}
                  onUpdateSession={handleUpdateActiveSession}
                  onSwitchConfig={handleSwitchConfig}
                  onRefreshCatalog={async () => {
                    await Promise.all([
                      refreshProviders({ probeAuth: true, forceRefresh: true }),
                      refreshCatalog(true),
                      refreshCapabilities(true)
                    ])
                  }}
                  onSendMessage={handleSendMessage}
                  onEnqueueMessage={handleEnqueueMessage}
                  onRemoveQueuedMessage={handleRemoveQueuedMessage}
                  onInterruptAndSendQueued={handleInterruptAndSendQueued}
                  onAbortTurn={handleAbortTurn}
                  onRespondApproval={handleRespondApproval}
                  onRespondAskQuestion={handleRespondAskQuestion}
                  subagentSessionsById={subagentSessionsById}
                  onInspectSubagent={handleInspectSubagent}
                  onCancelSubagent={handleCancelSubagent}
                  onReplySubagentQuestion={handleReplySubagentQuestion}
                  onNewChat={openRequirementSessionModal}
                  onForkSession={handleForkCurrentSession}
                  onPeerTask={setPeerSource}
                  onSelectPeer={handleSelectSession}
                  onRewindSession={handleRewindSession}
                  onCompactSession={handleCompactSession}
                  onSkipAutoCompact={handleSkipAutoCompact}
                  onUndoExtractedKnowledge={handleUndoExtractedKnowledge}
                  onViewExtractedKnowledge={handleViewExtractedKnowledge}
                  canUndoExtractedKnowledge={canUndoExtractedKnowledge}
                  undoneKnowledgeKeys={undoneKnowledgeKeys}
                  onExportMarkdown={() => handleExportMarkdown()}
                  onOpenEnterpriseModal={() => setEnterpriseModalOpen(true)}
                  activeRequirement={isEnterpriseSpace ? activeRequirement : null}
                  activeRequirementStage={isEnterpriseSpace ? activeRequirementStage : null}
                  requirementStageContext={isEnterpriseSpace ? requirementStageContext : null}
                  pendingChangeNotifications={
                    isEnterpriseSpace
                      ? (activeRequirementPerspective?.pendingChangeNotifications ?? [])
                      : []
                  }
                  requirementConversations={activeRequirement ? conversationsByReqId.get(activeRequirement.id) : undefined}
                  currentUserId={authState?.user?.id ?? null}
                  localProjects={activeSpaceProjects}
                  stageBinding={activeRequirementStageBinding}
                  stageProjectSuggestion={activeRequirementStageSuggestion}
                  onAcceptStageProjectSuggestion={handleAcceptStageProjectSuggestion}
                  ensuringWorktree={ensuringWorktree}
                  startingStageId={startingStageId}
                  onFocusOwnStage={(stageId) => void handleFocusOwnStage(stageId)}
                  onContinueOwnStage={handleContinueOwnStage}
                  onWorkflowSuggestionApplied={handleWorkflowSuggestionApplied}
                  onOpenSuggestionTarget={handleOpenSuggestionTarget}
                  onStartRequirementStage={handleStartRequirementStage}
                  onBlockRequirementStage={handleBlockRequirementStage}
                  onUnblockRequirementStage={handleUnblockRequirementStage}
                  onReopenRequirementStage={handleReopenRequirementStage}
                  onSkipRequirementStage={handleSkipRequirementStage}
                  onRestoreRequirementStage={handleRestoreRequirementStage}
                  onCancelRequirement={handleCancelRequirement}
                  onReopenRequirement={handleReopenRequirement}
                  onSelectRequirementTab={handleSelectRequirementSessionTab}
                  onCreateRequirementTab={openRequirementSessionModal}
                  onRenameRequirementTab={handleRenameSession}
                  onDeleteRequirementTab={handleDeleteSession}
                  activeReqTabKind={activeReqTabKind}
                  onSelectRequirementGroupChatTab={handleSelectRequirementGroupChatTab}
                  unreadRepliesBySessionId={unreadRepliesBySessionId}
                  requirementGroupHasMentionAlert={activeReqGroupHasMentionAlert}
                  requirementGroupChatPane={
                    isEnterpriseSpace && activeRequirement ? (
                      <RequirementGroupChatPane
                        key={activeRequirement.id}
                        scrollPositions={groupScrollPositions.current}
                        settings={settings}
                        requirement={activeRequirement}
                        groupSession={(activeReqGroupContext?.groupSession as unknown as ServerSession) ?? null}
                        botProfile={activeReqGroupContext?.bot ?? null}
                        messages={((activeReqGroupContext?.messages ?? []) as unknown as ServerMessage[])}
                        loading={reqGroupLoading}
                        currentUserId={authState?.user?.id ?? null}
                        teamMembers={teamMembers}
                        highlightMessageId={reqGroupHighlightMsgId}
                        unreadMentionMessageIds={recentUnreadMentionIdsByReqId[activeRequirement.id] ?? []}
                        draftPrefill={reqGroupDraftPrefill}
                        onConsumeDraftPrefill={() => setReqGroupDraftPrefill(null)}
                        triageByMessageId={triageByMessageId}
                        autoTriageEnabled={settings.autoTriageRequirementMentions !== false}
                        botSession={botSessionByReqId[activeRequirement.id] ?? null}
                        botLiveBlocks={botLiveBlocksByReqId[activeRequirement.id] ?? []}
                        botPendingApproval={botPendingApprovalByReqId[activeRequirement.id] ?? null}
                        botPendingQuestion={botPendingQuestionByReqId[activeRequirement.id] ?? null}
                        botRunning={Boolean(reqGroupBotRunningByReqId[activeRequirement.id])}
                        activeBotReplyIds={notificationStatus?.activeBotReplyIds}
                        providers={providers}
                        enabledAgents={settings.enabledAgents}
                        modelCatalog={modelCatalog}
                        capability={capabilities[activeBot?.agentType ?? defaultAgent]}
                        sessions={sessions}
                        showUsageMetrics={settings.showUsageMetrics}
                        defaultAgentType={defaultAgent}
                        defaultModelId={defaultModel}
                        defaultEffort={defaultEffort}
                        defaultServiceTier={settings.defaultServiceTier}
                        defaultPermissionMode={settings.defaultPermissionMode}
                        onSwitchBotConfig={handleSwitchRequirementBotConfig}
                        onRefreshCatalog={async () => {
                          await Promise.all([refreshProviders({ probeAuth: true, forceRefresh: true }), refreshCatalog(true)])
                        }}
                        onCompactBotSession={handleCompactRequirementBotSession}
                        onAbortBotTurn={handleAbortRequirementBotTurn}
                        onFileLink={handleFileLink}
                        onRevealBrowser={handleRevealBrowser}
                        onRespondBotApproval={handleRespondRequirementBotApproval}
                        onRespondBotQuestion={handleRespondRequirementBotQuestion}
                        onOpenProviderSettings={kind => openSettingsModal('providers', kind)}
                        onSendMessage={handleSendRequirementGroupMessage}
                        onExecuteBotAction={handleExecuteRequirementBotAction}
                        onCardAction={handleGroupCardAction}
                        onTriggerTriage={handleTriggerMentionTriage}
                        onExecuteTriageAction={handleExecuteMentionTriageAction}
                        onDismissTriage={handleDismissMentionTriage}
                        requirementTabs={requirementTabs}
                        onJumpToSession={handleSelectRequirementSessionTab}
                        onOpenNewSessionModal={(opts) =>
                          openNewSessionModal({
                            requirement: activeRequirement,
                            initialStageId: opts?.stageId ?? activeRequirementStage?.id ?? null,
                            initialTitle: opts?.suggestedTitle ?? null,
                            initialPrompt: opts?.initialPrompt ?? null
                          })
                        }
                        onQuoteToSession={handleQuoteToStageSession}
                        onOpenRequirementInspector={() => handleRequirementFloatingOpenChange(true)}
                        onAddGroupMembers={handleAddGroupMembers}
                        onRemoveGroupMember={handleRemoveGroupMember}
                      />
                    ) : null
                  }
                  onBindStageLocalProjects={handleBindStageLocalProjects}
                  onRematchLocalProject={handleRematchLocalProject}
                  onCreateLocalProject={() => setProjectModalState({ open: true, project: null })}
                  onWorktreeCleaned={handleWorktreeCleaned}
                  onOpenHandoffModal={handleOpenHandoffModal}
                  onOpenDispatchModal={handleOpenDispatchModal}
                  onIgnoreContractChange={handleIgnoreContractChange}
                  onPromoteToRequirement={() => setPromoteModalOpen(true)}
                  requirementDrawerOpen={activeRequirementFloatingOpen}
                  onRequirementDrawerOpenChange={handleRequirementFloatingOpenChange}
                  requirementInspector={
                    isEnterpriseSpace && activeRequirement && activeRequirementStage
                      ? {
                          requirement: activeRequirement,
                          activeStage: activeRequirementStage,
                          stageContext: requirementStageContext,
                          pendingChangeNotifications:
                            activeRequirementPerspective?.pendingChangeNotifications ?? [],
                          currentUserId: authState?.user?.id ?? null,
                          localProjects: activeSpaceProjects,
                          projectIds: requirementProjectIds,
                          projectSelectionLocked,
                          stageBinding: activeRequirementStageBinding ?? null,
                          stageProjectSuggestion: activeRequirementStageSuggestion,
                          worktreePath: requirementTab?.personalWorktree ? null : requirementTab?.worktreePath ?? null,
                          worktreeBranch: requirementTab?.personalWorktree ? null : requirementTab?.worktreeBranch ?? null,
                          ensuringWorktree,
                          busyStageId: startingStageId,
                          onFocusOwnStage: (stageId) => void handleFocusOwnStage(stageId),
                          onTransitionStage: async (stageId, command, reason) => {
                            await handleTransitionRequirementStage(activeRequirement, stageId, command, reason)
                          },
                          onCompleteStage: handleOpenHandoffModal,
                          onReviewRework: handleReviewRework,
                          onBindLocalProjects: handleBindStageLocalProjects,
                          onRematchLocalProject: handleRematchLocalProject,
                          onAcceptStageProjectSuggestion: handleAcceptStageProjectSuggestion,
                          onOpenAddProject: () => setProjectModalState({ open: true, project: null }),
                          onWorktreeCleaned: handleWorktreeCleaned,
                          onQuoteToChat: handleQuoteToStageSession,
                          onLocateInGroupChat: handleLocateHandoffInGroupChat,
                          onCompactStageNote: handleCompactStageNote,
                          onToggleStageNoteLock: handleToggleStageNoteLock,
                          onRevertStageNote: handleRevertStageNote,
                          stageNoteCompacting,
                          onOpenInBoard: () => {
                            setBoardInitialReqId(activeRequirement.id)
                            selectWorkbenchView('board')
                          }
                        }
                      : null
                  }
                />
                <InspectorDrawer
                  reviewHost={inspectorOpen && inspectorTab === 'changes' ? reviewHost : null}
                  open={inspectorOpen}
                  activeTab={inspectorTab}
                  width={activeInspectorWidth}
                  onWidthChange={handleInspectorWidthChange}
                  settings={settings}
                  sessionId={inspectorSession?.id ?? null}
                  reviewProjects={inspectorSession?.requirementId ? reviewProjectsFor(inspectorSession) : undefined}
                  spaceKey={spaceKey}
                  terminalReady={capabilityScope !== null}
                  reviewTargets={inGroupChat ? {
                    sessions: requirementTabs.filter(tab => tab.spaceKey === spaceKey && !tab.groupSessionId)
                      .map(tab => ({ ...tab, projects: reviewProjectsFor(tab) })),
                    stageProjects: requirementProjectIds.length > 1 && !requirementTabs.some(tab =>
                      tab.requirementStageId === activeRequirementStage?.id && matchesStageProjects(tab, activeRequirementStageBinding))
                      ? requirementProjectIds.flatMap(id => activeSpaceProjects.find(p => p.id === id)?.name ?? []) : [],
                    select: handleSelectRequirementSessionTab,
                    create: openRequirementSessionModal
                  } : undefined}
                  workspacePath={fileWorkspace}
                  openInApps={openInApps}
                  sessionChanges={inspectorSession?.changedFiles || []}
                  lastTurn={inspectorSession?.messages.at(-1)}
                  onAppend={text => setComposerAppend({ nonce: Date.now(), text })}
                  focusedFilePath={focusedDiffFile}
                  fileView={fileView}
                  onSelectFile={openFileTab}
                  onCloseFile={closeFileTab}
                  onClearFocusedFile={() => setFocusedDiffFile(null)}
                  onPickFolder={activeRequirement || activeSession?.requirementId ? undefined : handlePickFolderFromInspector}
                  browserState={browserState}
                  browserCoveredByOverlay={browserCoveredByOverlay}
                  onBrowserStateChange={setBrowserState}
                  subagentEntries={subagentEntries}
                  subagentSessionsById={subagentSessionsById}
                  selectedSubagent={selectedSubagent}
                  subagentParentSession={inspectorSession}
                  modelCatalog={modelCatalog}
                  subagentHistoryTime={subagentMessage !== latestMessage ? subagentMessage?.createdAt : undefined}
                  subagentParentTurnLive={subagentParentTurnLive}
                  onReturnToLatest={() => setSubagentSelection(null)}
                  onSelectSubagent={handleInspectSubagent}
                  onFileLink={handleFileLink}
                  onInspectFile={handleInspectFile}
                  onRespondApproval={handleRespondApproval}
                  onRespondAskQuestion={handleRespondAskQuestion}
                  onReplySubagentQuestion={handleReplySubagentQuestion}
                  onCancelSubagent={handleCancelSubagent}
                  onPromoteSubagent={handlePromoteSubagent}
                  onSendToSubagent={handleSendToSubagent}
                  onRemoveQueuedSubagentMessage={handleRemoveSubagentQueuedMessage}
                  onSubagentWorktreeRemoved={handleSubagentWorktreeRemoved}
                />
                <RightActivityRail
                  isMac={isMac}
                  open={inspectorOpen}
                  activeTab={inspectorTab}
                  previewPath={fileView?.current.path}
                  changeCount={activeChangeCount}
                  browserAiActive={Boolean(browserState.aiActivity?.active)}
                  hasRecentAiTab={browserHasRecentAiTab}
                  subagentCount={subagentEntries.length}
                  subagentsRunning={subagentsRunning}
                  subagentPendingPromptCount={subagentPendingPromptCount}
                  detailsOpen={activeRequirementFloatingOpen}
                  onTogglePanel={toggleInspectorPanel}
                  onSelectTab={handleToggleInspectorTool}
                />
                </div>
              </div>
              </React.Activity>
            )}

            {activeView === 'schedules' && spaceKey && (
              <SchedulesView key={spaceKey} projects={activeSpaceProjects} sessions={sessions}
                focusRun={!scheduleEditor && scheduleJump?.spaceKey === spaceKey ? scheduleJump.id : undefined}
                onFocused={() => setScheduleJump(undefined)}
                macInset={isMac && sidebarCollapsed}
                onBack={() => selectWorkbenchView('chat')} onEditor={setScheduleEditor}
                onOpenMessage={openMessage} />
            )}
            {activeView === 'board' && (
              <div key="view-board" className="animate-view-enter flex h-full min-w-0 flex-1 overflow-hidden">
                <RequirementBoardView
                  key={catalogKey}
                  isMac={isMac && sidebarCollapsed}
                  authState={authState}
                  sprints={sprints}
                  departments={sprintDepartments}
                  requirements={requirements}
                  unreadNotifications={unreadNotifications}
                  members={teamMembers}
                  busyStageId={startingStageId}
                  initialSelectedRequirementId={boardInitialReqId}
                  onClearInitialSelectedRequirement={() => setBoardInitialReqId(null)}
                  onRefreshSync={() =>
                    refreshRequirementsAndNotifications(undefined, 'manual', {
                      refreshMembers: true
                    })
                  }
                  onUpsertRequirement={upsertRequirementInState}
                  onPatchRequirement={patchRequirement}
                  onRemoveRequirement={removeRequirementFromState}
                  onTransitionStage={async (req, stageId, command, reason) => {
                    await handleTransitionRequirementStage(req, stageId, command, reason)
                  }}
                  onCompleteStage={(req, stageId) => setHandoffTarget({ requirementId: req.id, stageId })}
                  onReviewRework={handleReviewRework}
                  onOpenEnterpriseModal={() => setEnterpriseModalOpen(true)}
                  onRetryConnection={handleRetryEnterpriseConnection}
                  onBackToLocalChat={() => selectWorkbenchView('chat')}
                  onOpenInWorkbench={openRequirementStage}
                  groupContextByReqId={reqGroupContextByReqId}
                  activeBotReplyIds={notificationStatus?.activeBotReplyIds}
                  onGroupContextLoaded={handleBoardGroupContextLoaded}
                  onGroupReplyPosted={runMentionedGroupBot}
                  onMarkGroupSeqRead={handleMarkGroupSeqRead}
                />
              </div>
            )}

            {activeView === 'knowledge' && (
              <div key={catalogKey} className="animate-view-enter flex h-full min-w-0 flex-1 overflow-hidden">
                {knowledgePage === 'updates' && isEnterpriseSpace && authState?.activeTeamId ? (
                  <KnowledgeUpdates
                    isMac={isMac && sidebarCollapsed}
                    teamId={authState.activeTeamId}
                    navigation={knowledgeNav()}
                    navigate={navigateKnowledge}
                    catalog={knowledgeCatalog}
                  />
                ) : knowledgePage === 'skills' || knowledgePage === 'personal-skills' ? (
                  <SkillsView
                    key={knowledgePage}
                    navigation={knowledgeNav}
                    audience={knowledgePage === 'skills' && isEnterpriseSpace ? 'shared' : 'personal'}
                    initialTab={knowledgeLocation.page === 'personal-skills' ? knowledgeLocation.tab : 'library'}
                    openSkillId={knowledgePage === 'skills' && knowledgeLocation.page === 'skills' ? knowledgeLocation.detailId : undefined}
                    initialSearch={knowledgePage === 'skills' && knowledgeLocation.page === 'skills' ? knowledgeLocation.search : undefined}
                    availableSkills={capabilities[statusAgent]?.skills}
                    onAddSkill={canAddToDraft ? skill => addToDraft({
                      nonce: Date.now(), sessionId: activeSessionId, skill
                    }) : undefined}
                    onOpenPersonal={tab => navigateKnowledge({ page: 'personal-skills', tab })}
                    isMac={isMac && sidebarCollapsed}
                    authState={authState}
                    knowledgeCatalog={knowledgeCatalog}
                    onDraftCountChange={setPendingDraftCount}
                    onSkillsSynced={() => void refreshEnterpriseState()}
                    onOpenEnterpriseModal={() => setEnterpriseModalOpen(true)}
                    onRetryConnection={handleRetryEnterpriseConnection}
                    onBackToLocalChat={() => selectWorkbenchView('chat')}
                  />
                ) : (
                  <MemoryView
                    key={knowledgePage}
                    navigation={knowledgeNav}
                    audience={knowledgePage === 'personal-memories' || !isEnterpriseSpace ? 'personal' : 'shared'}
                    openMemoryId={knowledgePage === 'memories' && knowledgeLocation.page === 'memories' ? knowledgeLocation.detailId : undefined}
                    initialSearch={knowledgePage === 'memories' && knowledgeLocation.page === 'memories' ? knowledgeLocation.search : undefined}
                    currentProjectId={inspectorSession?.enterpriseProjectId}
                    onAddMemory={canAddToDraft ? mention => addToDraft({
                      nonce: Date.now(), sessionId: activeSessionId, mention
                    }) : undefined}
                    onOpenPersonal={() => navigateKnowledge({ page: 'personal-memories' })}
                    isMac={isMac && sidebarCollapsed}
                    authState={authState}
                    knowledgeCatalog={knowledgeCatalog}
                    recentAutoMemories={recentAutoMemories}
                    onRefreshAutoMemories={refreshAutoMemories}
                    onOpenEnterpriseModal={() => setEnterpriseModalOpen(true)}
                    onRetryConnection={handleRetryEnterpriseConnection}
                    onBackToLocalChat={() => selectWorkbenchView('chat')}
                  />
                )}
              </div>
            )}
            </div>
          </main>
        </div>
      </div>

      <StatusBar
        agent={statusAgent}
        provider={statusProvider}
        activeAccountLabel={
          hasManagedAccounts(statusAgent) ? accountsState?.providers[statusAgent]?.accounts.find((a) => a.active)?.label ??
            accountsState?.providers[statusAgent]?.systemDefault?.email ?? null : null
        }
        available={statusAgentAvailable}
        session={inGroupChat ? null : activeSession}
        workspacePath={fileWorkspace}
        activeProjectName={inGroupChat ? null : activeProject?.name ?? null}
        spaceState={spaceState}
        enterpriseOnline={enterpriseOnline}
        skillsCount={availableSkills.length}
        version={appVersion}
        desktopUpdateStatus={desktopUpdateStatus}
        showDuration={settings.showUsageMetrics}
        quota={quotaState}
        quotaDisplayMode={settings.quotaDisplayMode ?? 'used'}
        showQuota={settings.showQuotaInStatusBar !== false}
        enabledAgents={settings.enabledAgents}
        quotaPopoverOpen={quotaPopoverOpen}
        quotaTriggerRef={quotaTriggerRef}
        computerActiveControl={computerActiveControl}
        onToggleQuotaPopover={() => setQuotaPopoverOpen((prev) => !prev)}
        onOpenComputerSettings={() => openSettingsModal('computer')}
        onOpenProviders={() => openSettingsModal('providers')}
        onOpenEnterprise={() => setEnterpriseModalOpen(true)}
        onOpenSystemSettings={() => openSettingsModal('system')}
        onWorktreeCleaned={(cleanedPath, detached) => void handleWorktreeCleaned(cleanedPath, detached)}
        onToggleSpace={() => {
          if (spaceState?.activeKind === 'enterprise') {
            void handleSwitchSpace('personal')
          } else if (spaceState?.enterpriseAvailable && authState?.authenticated) {
            void handleSwitchSpace('enterprise')
          } else {
            setEnterpriseModalOpen(true)
          }
        }}
      />

      <QuotaPopover
        open={quotaPopoverOpen}
        onClose={() => setQuotaPopoverOpen(false)}
        activeAgent={statusAgent}
        quota={quotaState}
        accountsState={accountsState}
        switchingAccountFor={switchingAccountFor}
        displayMode={settings.quotaDisplayMode ?? 'used'}
        enabledAgents={settings.enabledAgents}
        refreshingProviders={quotaRefreshing}
        onChangeDisplayMode={handleChangeQuotaDisplayMode}
        onRefresh={(provider) => handleRefreshQuota(provider)}
        onSelectAccount={handleSelectAccount}
        onOpenProvidersSettings={() => openSettingsModal('providers')}
        anchorRef={quotaTriggerRef}
      />

      <NotificationCenterPopover
        open={isEnterpriseSpace && notificationsOpen}
        onClose={() => setNotificationsOpen(false)}
        notifications={notifications}
        unreadCount={unreadNotificationCount}
        status={notificationStatus}
        syncing={syncingRequirements}
        onSyncNow={() => refreshRequirementsAndNotifications(undefined, 'manual')}
        onMarkAllRead={handleMarkAllNotificationsRead}
        onClickNotification={handleClickNotification}
      />

      {isEnterpriseSpace && (
        <MentionAlertBanner
          alerts={mentionAlerts}
          onOpen={handleOpenMentionAlert}
          onDismiss={handleDismissMentionAlert}
          onDismissAll={handleDismissAllMentionAlerts}
        />
      )}

      <HandoffModal
        open={handoffModalOpen}
        requirement={handoffRequirement}
        currentStage={handoffStage}
        allHandoffs={
          requirementStageContext &&
          requirementStageContext.requirement?.id === handoffRequirement?.id
            ? requirementStageContext.allHandoffs
            : handoffRequirement?.latestHandoffs ?? []
        }
        stageDispatchesSummary={activeStageDispatchesSummary}
        {...stageSources}
        onClose={() => setHandoffTarget(null)}
        onSubmit={handleSubmitStageHandoff}
      />

      <StageDispatchModal
        open={dispatchModalOpen}
        initialKind={dispatchModalKind}
        requirement={activeRequirement}
        currentStage={activeRequirementStage}
        {...stageSources}
        onClose={() => setDispatchModalOpen(false)}
        onSubmit={handleDispatchStageTasks}
      />

      <PromoteToRequirementModal
        open={promoteModalOpen}
        session={activeSession}
        sprints={sprints}
        departments={sprintDepartments}
        activeSprintId={activeSprint?.id ?? null}
        members={teamMembers}
        onClose={() => setPromoteModalOpen(false)}
        onSubmit={handlePromoteSessionToRequirement}
      />

      {rematchInput && activeRequirement?.id === rematchInput.requirementId && activeRequirementStage?.id === rematchInput.stageId && (
        <ProjectRematchModal
          input={rematchInput}
          currentIds={requirementProjectIds}
          hasSession={activeReqTabKind === 'session'}
          projects={activeSpaceProjects}
          saving={ensuringWorktree}
          recommend={handleRecommendSessionProject}
          onConfirm={handleBindStageLocalProjects}
          onOpenAddProject={() => setProjectModalState({ open: true, project: null })}
          onClose={() => setRematchInput(null)}
        />
      )}

      {peerSource && (
        <PeerTaskDialog source={peerSource} providers={providers} settings={settings} detectedAgents={detectedAgents}
          onClose={() => setPeerSource(null)}
          onStarted={async id => {
            setPeerSource(null)
            const child = (await refreshSessions()).find(s => s.id === id)
            if (child?.requirementId) selectSession(child)
            else if (child) handleSelectSession(id)
          }} />
      )}
      {forkDialog && (
        <ForkWorktreeDialog
          source={forkDialog.source}
          historical={Boolean(forkDialog.upTo)}
          onClose={() => setForkDialog(null)}
          onFork={(options) => handleForkSession(forkDialog.source.id, forkDialog.upTo, options ?? null)}
        />
      )}
      <NewSessionModal
        open={newSessionModalState.open}
        requirement={newSessionModalState.requirement}
        initialStageId={newSessionModalState.initialStageId ?? null}
        initialProjectId={newSessionModalState.initialProjectId ?? null}
        initialTitle={newSessionModalState.initialTitle ?? null}
        initialPrompt={newSessionModalState.initialPrompt ?? null}
        projects={activeSpaceProjects}
        stageProjectBindings={stageProjectBindings}
        existingRequirementWorktree={(() => {
          const req = newSessionModalState.requirement
          if (!req) return null
          const wtTabs = sessions.filter(
            (s) =>
              s.requirementId === req.id &&
              s.requirementStageId === newSessionModalState.initialStageId &&
              !s.worktreeSourcePath &&
              s.worktreePath &&
              s.sessionRole !== 'requirement_bot'
          )
          if (new Set(wtTabs.map(tab => tab.projectId)).size !== 1) return null
          const wtTab = wtTabs[0]
          if (!wtTab?.worktreePath) return null
          return {
            projectId: wtTab.projectId,
            worktreePath: wtTab.worktreePath,
            worktreeBranch: wtTab.worktreeBranch ?? null
          }
        })()}
        providers={providers}
        detectedAgents={detectedAgents}
        modelCatalog={modelCatalog}
        enabledAgents={settings.enabledAgents}
        defaultAgentType={defaultAgent}
        defaultModelId={defaultModel}
        defaultEffort={defaultEffort}
        defaultServiceTier={settings.defaultServiceTier ?? 'default'}
        defaultPermissionMode={settings.defaultPermissionMode ?? 'accept_edits'}
        onRefreshCatalog={async () => {
          await refreshCatalog(true)
        }}
        onCreateLocalProject={() => setProjectModalState({ open: true, project: null })}
        onClose={() =>
          setNewSessionModalState((prev) => ({
            ...prev,
            open: false
          }))
        }
        onConfirm={handleConfirmNewSessionModal}
      />

      {/* Modals */}
      <ProjectModal
        open={projectModalState.open}
        project={projectModalState.project}
        modelCatalog={modelCatalog}
        enabledAgents={settings.enabledAgents}
        defaultAgentType={defaultAgent}
        defaultPermissionMode={settings.defaultPermissionMode}
        onClose={() => setProjectModalState({ open: false, project: null })}
        onCreate={handleCreateProject}
        onUpdate={handleUpdateProject}
        onDelete={handleDeleteProject}
        onMoveToEnterprise={canMoveToEnterprise ? id => moveToEnterprise('project', id) : undefined}
      />

      {scheduleEditor && spaceKey && (
        <ScheduleEditor key={`schedule-editor:${spaceKey}`} initial={scheduleEditor}
          spaceKey={spaceKey} sessions={sessions} projects={activeSpaceProjects} settings={settings}
          defaultAgent={defaultAgent} modelCatalog={modelCatalog}
          onClose={() => setScheduleEditor(null)}
          onSaved={() => { setScheduleEditor(null); selectWorkbenchView('schedules') }}
        />
      )}
      <CommandPalette
        key={`commands:${spaceKey}`}
        isEnterpriseSpace={isEnterpriseSpace}
        onOpenMessage={openMessage}
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        theme={effectiveTheme}
        projects={activeSpaceProjects}
        sessions={sessions}
        currentSessionId={inGroupChat ? null : activeSessionId}
        searchCurrent={searchCurrent}
        modelCatalog={modelCatalog}
        enabledAgents={settings.enabledAgents}
        onNewChat={openChatSessionModal}
        onNewProject={() => setProjectModalState({ open: true, project: null })}
        onCreateSessionInProject={(proj) => void handleCreateSessionInProject(proj)}
        onSelectSession={handleSelectSession}
        onSelectView={selectWorkbenchView}
        onOpenSettings={(tab) => openSettingsModal(tab || 'general')}
        onOpenEnterpriseModal={() => setEnterpriseModalOpen(true)}
        onToggleTheme={toggleTheme}
        onToggleInspector={() => {
          selectWorkbenchView('chat')
          toggleInspectorPanel()
        }}
        onToggleBrowser={handleToggleBrowser}
        onNewBrowserTab={handleNewBrowserTab}
        onRefreshQuota={() => void handleRefreshQuota(undefined, true)}
        onCompactCurrent={() => void handleCompactSession()}
        onExportCurrent={() => void handleExportMarkdown()}
        onSwitchModel={(agentType, modelId) => {
          selectWorkbenchView('chat')
          const effort = resolveDefaultEffort(agentType, modelId)
          void switchVisibleConfig({ agentType, modelId, reasoningEffort: effort })
        }}
        onSwitchPermissionMode={(permissionMode) => {
          selectWorkbenchView('chat')
          void switchVisibleConfig({ permissionMode })
        }}
        onChangeLanguage={(language) => void handleUpdateSettings({ language })}
      />

      <EnterpriseModal
        open={enterpriseModalOpen}
        onClose={() => setEnterpriseModalOpen(false)}
        authState={authState}
        connectorStatus={connectorStatus}
        syncedSkills={syncedSkills}
        detectedAgents={detectedAgents}
        personalItemCount={
          (spaceState?.personalProjectCount ?? 0) + (spaceState?.personalSessionCount ?? 0)
        }
        onOpenMigrationModal={() => setMigrationModalOpen(true)}
        pendingDraftCount={pendingDraftCount}
        isEnterpriseSpace={isEnterpriseSpace}
        pendingDeepLink={pendingEnterpriseDeepLink}
        onDeepLinkHandled={() => setPendingEnterpriseDeepLink(null)}
        onManage={(view) => {
          setEnterpriseModalOpen(false)
          selectWorkbenchView(view)
        }}
        onLogout={handleEnterpriseLogout}
        onStateUpdated={refreshEnterpriseState}
      />

      <WorkflowBroadcastConfirmModal
        request={workflowConfirmQueue[0] ?? null}
        onRespond={async (requestId, decision) => {
          try {
            await window.tboat?.requirements?.respondWorkflowConfirm?.(requestId, decision)
            if (decision === 'allow_always') {
              const fresh = await window.tboat?.settings?.get?.()
              if (fresh) setSettings(fresh)
            }
          } finally {
            setWorkflowConfirmQueue((prev) => prev.filter((item) => item.requestId !== requestId))
          }
        }}
      />

      <SpaceMigrationModal
        open={migrationModalOpen}
        enterpriseLabel={
          spaceState?.enterpriseLabel ||
          authState?.teams?.find((tm) => tm.id === authState.activeTeamId)?.name ||
          t('space.enterpriseFull')
        }
        onClose={() => setMigrationModalOpen(false)}
        onCompleted={async () => {
          await reloadActiveSpaceData()
          await refreshEnterpriseState()
        }}
      />
    </div>
  )
  return <InkSkin value={settings.skin || 'shuimo'}>{workbench}</InkSkin>
}

export function App(): React.JSX.Element {
  return (
    <I18nProvider>
      <ToastProvider>
        <ConfirmProvider>
          <DesktopShell />
        </ConfirmProvider>
      </ToastProvider>
    </I18nProvider>
  )
}

export default App
