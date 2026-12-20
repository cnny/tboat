import { mountedSessionFields, projectMounts } from '../../shared/requirement-projects.js'
import type { ProjectMount } from '../../shared/types.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { IMAGE_MIME } from '../workspace/inspector.js'
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  ENTERPRISE_KNOWLEDGE_GUIDANCE,
  ENTERPRISE_SHARED_ONLY_KNOWLEDGE_GUIDANCE,
  PERSONAL_KNOWLEDGE_GUIDANCE,
  PERSONAL_PRE_COMPACT_EXTRACTION_PROMPT,
  PRE_COMPACT_EXTRACTION_PROMPT
} from '@tboat/connector'
import { agentEnabled, agentRecord, configuredAgents, isDedicatedProvider } from '../../shared/agents.js'
import { AGENT_KINDS, agentName, isAgentKind, isCustomAgentKind, KnowledgeUpdateSchema, normalizeBundleFilePath, sanitizeKnowledgeText, type SkillSubSkillInfo, type WorkKnowledge } from '@tboat/protocol'
import type { BrowserWindow } from 'electron'
import type {
  AgentCapabilitiesSnapshot,
  AgentKind,
  AgentModelCatalog,
  AgentStreamEvent,
  AiProviderStatus,
  ApprovalDecision,
  AppSettings,
  AvailableSkillItem,
  CompactionPhase,
  CompactSessionResult,
  CreateLocalSessionInput,
  DedicatedProvider,
  ExportMarkdownResult,
  ExtractedKnowledgeItem,
  FileCheckpoint,
  GenerateHandoffSummaryInput,
  GenerateHandoffSummaryResult,
  HandoffSummaryProgress,
  GetCapabilitiesOptions,
  GetModelCatalogOptions,
  LocalAttachment,
  LocalMessage,
  PlanStep,
  LocalMessageBlock,
  LocalSession,
  LocalSessionRole,
  LocalSessionSummary,
  NativeSubagent,
  PersonalWorktree,
  PermissionMode,
  Project,
  PromptMentionRef,
  PromptSkillRef,
  QueuedMessage,
  ReasoningEffort,
  RequirementBotActionResult,
  RequirementBotSessionSnapshot,
  RespondAskQuestionInput,
  RewindOptions,
  RewindPreview,
  RewindSessionResult,
  SaveClipboardImageInput,
  SendMessageInput,
  SendMessageResult,
  ServiceTier,
  SessionTitleSource,
  SessionSearchHit,
  SpaceTransferMode,
  StageNoteSnapshot,
  StageWorkRole,
  SubagentMeta,
  SwitchSessionConfigPatch,
  TboatClearCacheResult,
  TboatMcpEnv,
  TboatStorageStats,
  TboatSyncedSkillItem,
  TboatSyncedSkillsSummary,
  UpdateLocalSessionPatch,
  WorkspaceFileEntry,
  WorktreeDiffResult
} from '../../shared/types.js'
import { buildComputerUseInstructions } from '../../shared/computer-tools.js'
import { parseExtractedKnowledgeFromToolOutput } from '../../shared/knowledge-extraction.js'
import {
  detectStageNoteStaleness,
  inferStageWorkRole,
  STAGE_NOTE_AGENT_MAX_TOTAL_CHARS
} from '../../shared/stage-note-utils.js'
import {
  extractConclusionMarkdown,
  isBlockingPrompt,
  lastUserMessageAt,
  messageHasBlockingPrompt,
  sessionMessageSummary,
  splitTurnProcessAndConclusion
} from '../../shared/turn-blocks.js'
import { REQUIREMENT_GROUP_MESSAGE_LIMIT } from '../../shared/types.js'
import { getMainIntlLocale, isDefaultNewChatTitle, tMain } from '../i18n.js'
import { botActionReceiptText, readSavedSessionActions } from '../requirements/requirement-bot.js'
import {
  pickFastModelForAgent,
  selectFastUtilityTarget
} from '../requirements/fast-model.js'
import {
  buildStaticDevSessionRequirementPointer,
  buildStaticSessionStartWorkbenchGuidance,
  STAGE_NOTE_TURN_CHECK,
  type WorkbenchMcpCallerScope
} from '../requirements/workbench-mcp-server.js'
import {
  isEnterpriseSpaceKey,
  normalizeSpaceKey,
  PERSONAL_SPACE_KEY,
  SpaceManager,
  type SpacePaths
} from '../spaces/manager.js'
import { readVisualizationPreview, searchWorkspaceFiles } from '../workspace/inspector.js'
import type { PersonalWorktrees } from '../worktrees/personal.js'
import { previewCheckpoint, restoreCheckpoint, startCheckpoint } from '../workspace/checkpoints.js'
import { archiveSessionScreenshot } from '../browser/session-screenshot.js'
import { archiveComputerSessionScreenshot } from '../computer/session-screenshot.js'
import { AcpAgentAdapter, agyCommandsToSkills } from './agy-adapter.js'
import { CodexAppServerAdapter, encodeCodexQuestionReply } from './codex-adapter.js'
import { resolveContextWindow3Tier } from './context-window.js'
import {
  buildSessionTitlePrompt,
  buildTitleSeedFromInput,
  deriveFallbackTitleFromPrompt,
  sanitizeGeneratedSessionTitle,
  SESSION_TITLE_CACHE_KEY,
  SESSION_TITLE_SYSTEM_CONTEXT
} from './session-title.js'
import type {
  LocalKnowledgeMcpConfig,
  LocalKnowledgeSessionMode
} from '../knowledge/local-mcp-router.js'
import { formatPersonalKnowledgeNetworkSnapshot } from '../enterprise/knowledge-directory.js'
import type { PersonalTagNetwork } from '../personal/store.js'
import type { WorkflowSuggestionStore } from '../requirements/workflow-suggestions.js'
import {
  buildStaticSessionStartSubagentChildGuidance,
  buildStaticSessionStartSubagentToolsGuidance,
  type SubagentMcpServer
} from './subagent-mcp-server.js'
import {
  isThreadResumeMissError,
  type AgentAdapter,
  type AgentRuntimeIsolation,
  type BrowserMcpConfig,
  type CodexRateLimitsRpcResult,
  type ComputerMcpConfig,
  type ReportTurnUsage,
  type SubagentMcpConfig,
  type WorkbenchMcpConfig
} from './types.js'

const PRE_COMPACT_EXTRACTION_TIMEOUT_MS = 45_000
const DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT = 85
const MIN_AUTO_COMPACT_THRESHOLD_PERCENT = 50
const MAX_AUTO_COMPACT_THRESHOLD_PERCENT = 95
const AUTO_PRE_COMPACT_CANCEL_WAIT_MS = 10_000
const AUTO_PRE_COMPACT_EXTRACTION_ABORT_CAP_MS = 8_000
const AUTO_COMPACT_PREEMPT_COOLDOWN_TURNS = 2
const PRE_COMPACT_UTILITY_MAX_TURNS = 10
const PRE_COMPACT_UTILITY_MAX_TOKENS = 25_000
const PRE_COMPACT_UTILITY_SUMMARY_MAX_CHARS = 2_500

export const TERMINAL_SUBAGENT_MIRROR_STATUSES = new Set<string>([
  'completed',
  'errored',
  'failed',
  'cancelled',
  'canceled',
  'interrupted',
  'shutdown',
  'closed',
  'stopped',
  'notfound'
])

export const REGRESSIBLE_RUNNING_SUBAGENT_STATUSES = new Set<string>([
  'running',
  'in_progress',
  'pending',
  'pendinginit',
  'pending_init',
  'queued',
  'starting'
])

function normalizeNewSubagentEntry(
  incoming: NativeSubagent,
  defaultSource: 'native' | 'tboat',
  now: string
): NativeSubagent {
  const entry: NativeSubagent = {
    source: defaultSource,
    startedAt: now,
    updatedAt: now,
    ...incoming
  }
  if (entry.parentSubagentId && entry.parentSubagentId === entry.id) {
    delete entry.parentSubagentId
  }
  return entry
}

function mergeExistingSubagentEntry(
  existing: NativeSubagent,
  incoming: NativeSubagent,
  now: string
): { merged: NativeSubagent; sanitizedIncoming: NativeSubagent } {
  const prevBlocks = existing.blocks
  const prevPlanSteps = existing.planSteps
  const prevStartedAt = existing.startedAt
  const prevParentSubagentId = existing.parentSubagentId
  const prevStatus = existing.status
  const prevSource = existing.source

  // Distinguish genuinely registered entries from empty placeholder stubs created by ensureSubagent()
  const prevWasRegistered =
    prevParentSubagentId !== undefined ||
    prevStatus !== undefined ||
    existing.title !== undefined ||
    prevSource === 'tboat'

  const sanitizedIncoming: NativeSubagent = { ...incoming }
  if (prevWasRegistered) {
    // Never overwrite an existing parentSubagentId OR attach one to an already-registered top-level subagent
    if (prevParentSubagentId !== undefined) {
      sanitizedIncoming.parentSubagentId = prevParentSubagentId
    } else {
      delete sanitizedIncoming.parentSubagentId
    }
  } else if (sanitizedIncoming.parentSubagentId && sanitizedIncoming.parentSubagentId === existing.id) {
    delete sanitizedIncoming.parentSubagentId
  }

  // Protect a terminal native subagent from being regressed back to 'running' by a non-live stale update
  // unless explicitly restarted (e.g., live turn/started carrying error: null or a newer startedAt).
  const effectiveSource = prevSource ?? sanitizedIncoming.source ?? 'native'
  const prevStatusKey = typeof prevStatus === 'string' ? prevStatus.trim().toLowerCase() : ''
  const incomingStatusKey =
    typeof sanitizedIncoming.status === 'string' ? sanitizedIncoming.status.trim().toLowerCase() : ''
  const isExplicitRestart =
    (Object.prototype.hasOwnProperty.call(incoming, 'error') && incoming.error === null) ||
    Boolean(incoming.startedAt && prevStartedAt && incoming.startedAt !== prevStartedAt)
  if (
    effectiveSource === 'native' &&
    TERMINAL_SUBAGENT_MIRROR_STATUSES.has(prevStatusKey) &&
    REGRESSIBLE_RUNNING_SUBAGENT_STATUSES.has(incomingStatusKey) &&
    !isExplicitRestart
  ) {
    sanitizedIncoming.status = prevStatus
  }

  Object.assign(existing, sanitizedIncoming)
  if (prevWasRegistered) {
    if (prevParentSubagentId !== undefined) {
      existing.parentSubagentId = prevParentSubagentId
    } else {
      delete existing.parentSubagentId
    }
  }
  if (incoming.blocks === undefined) existing.blocks = prevBlocks
  if (incoming.planSteps === undefined) existing.planSteps = prevPlanSteps
  if (!existing.startedAt) existing.startedAt = prevStartedAt ?? now
  if (!incoming.updatedAt) existing.updatedAt = now
  return { merged: existing, sanitizedIncoming }
}

export interface LocalAgentEngineOptions {
  onAcpQuota?: (kind: AgentKind, payload: unknown) => void
  createUsageReporter?: (
    spaceKey: string, workspace: string | null, requirementId?: string | null, isBackground?: boolean
  ) => ReportTurnUsage | undefined
  userDataPath: string
  spaceManager?: SpaceManager
  getMcpEnv: (session: LocalSession, inferredDomain?: string) => TboatMcpEnv | null | Promise<TboatMcpEnv | null>
  getSyncedSkillsSummary: () => Promise<TboatSyncedSkillsSummary>
  getKnowledgeContext?: (
    session: LocalSession,
    personalPreferences?: string | null,
    personalTagNetwork?: PersonalTagNetwork | null
  ) => { text?: string; work?: WorkKnowledge; delivered(): void } | undefined
  /** Optional provider for local-only `<personal_preferences>` block (`<= 500` chars) */
  getPersonalPreferencesSnapshot?: () => Promise<string | null>
  /** Optional provider for local-only personal tag network (`scope: "personal"`) */
  getPersonalTagNetwork?: () => Promise<PersonalTagNetwork | null>
  /** Optional provider for Desktop localhost `tboat-memory` + `tboat-skill` MCP router */
  getKnowledgeMcpConfig?: (input: {
    sessionId: string
    mode: LocalKnowledgeSessionMode
    spaceKey: string
  }) => LocalKnowledgeMcpConfig | null
  getProject: (id: string | null | undefined, spaceKey?: string) => Project | null
  getSettings: () => AppSettings
  resolveDetectedBinary?: (kind: AgentKind) => string | null
  getMainWindow: () => BrowserWindow | null
  emitEvent: (event: AgentStreamEvent, spaceKey?: string) => void
  /** Optional provider for built-in browser MCP config (available in both Personal and Enterprise spaces) */
  getBrowserControlConfig?: () => BrowserMcpConfig | null
  /** Optional ref-counted read-only freeze guard for browser MCP mutations during pre-compact extraction */
  withBrowserReadOnlyFreeze?: <T>(fn: () => Promise<T>, sessionId?: string) => Promise<T>
  /** Optional provider for macOS Computer Use MCP config (controls external local GUI apps) */
  getComputerControlConfig?: () => ComputerMcpConfig | null
  /** Optional ref-counted read-only freeze guard for Computer Use MCP mutations */
  withComputerReadOnlyFreeze?: <T>(fn: () => Promise<T>, sessionId?: string) => Promise<T>
  /** Optional provider for local tboat-workbench MCP server config */
  getWorkbenchMcpConfig?: () => WorkbenchMcpConfig | null
  /** Optional reader for local stage working-memory notes */
  getStageNote?: (
    spaceKey: string,
    requirementId: string,
    stageId: string
  ) => Promise<StageNoteSnapshot | null>
  workflowSuggestions?: WorkflowSuggestionStore
  /** Optional ref-counted read-only freeze guard for workbench MCP mutations during forked triage */
  withWorkbenchReadOnlyFreeze?: <T>(requirementId: string, fn: () => Promise<T>) => Promise<T>
  /** Optional ref-counted read-only freeze guard scoped strictly to an extracting session */
  withWorkbenchSessionReadOnlyFreeze?: <T>(sessionId: string, fn: () => Promise<T>) => Promise<T>
  /** Optional router-side pre-compact freeze blocking mark_stale/mark_deprecated/remove/delete for a session */
  withPreCompactKnowledgeFreeze?: <T>(sessionId: string, fn: () => Promise<T>) => Promise<T>
  /** Optional provider for local tboat-subagent MCP server session configs */
  getSubagentMcpConfig?: (input: {
    sessionId: string
    rootSessionId: string
    depth: number
    maxDepth: number
    ancestorIds: string[]
  }) => SubagentMcpConfig | null
  /** Optional ref-counted read-only freeze guard for subagent MCP mutations */
  withSubagentReadOnlyFreeze?: <T>(sessionId: string, fn: () => Promise<T>) => Promise<T>
  /** Optional personal worktrees manager for cleaning up unused subagent worktrees on session deletion */
  personalWorktrees?: PersonalWorktrees
  /** Optional enterprise team allowedEmailDomains for L1 pre-compact summary sanitization */
  getAllowedEmailDomains?: (spaceKey: string) => string[]
  /** Cached provider installation and account status. */
  getCachedProviders?: () => AiProviderStatus[]
  /** Optional active account resolvers for multi-account switching */
  resolveCodexAuthSourcePath?: () => string | null
  resolveCodexAccountKey?: () => string
  resolveAgyAccountKey?: () => string
  resolveAccountEnv?: (kind: AgentKind) => Record<string, string>
}

export interface FastUtilityTurnInput {
  isCurrent?: () => boolean
  usageWorkspace?: string | null
  requirementId?: string | null
  prompt: string
  systemContext?: string
  preferredAgentType?: AgentKind | null
  modelId?: string | null
  serviceTier?: ServiceTier
  timeoutMs?: number
  spaceKey?: string
  /**
   * Optional persistent thread cache key (e.g. 'project-router:<projectsSig>' or 'mention-triage-v1').
   * When set, reuses the cached externalThreadId across consecutive calls (resetThread: false)
   * so Turn-1 static systemContext stays in Prompt Cache until signature changes or maxReuseTurns is reached.
   */
  cacheKey?: string
  /** Maximum consecutive turns to reuse a cached utility thread before starting fresh (default 12) */
  maxReuseTurns?: number
}

export interface FastUtilityTurnResult {
  ok: boolean
  text: string
  agentType: AgentKind | null
  modelId: string | null
  reasoningEffort: ReasoningEffort | null
  latencyMs: number
  reusedCachedThread?: boolean
  error?: string
}

export interface CompactStageNoteInput {
  requirementId: string
  requirementCode?: string | null
  requirementTitle?: string | null
  stageId: string
  stageName?: string | null
  existingNote?: StageNoteSnapshot | null
  sessionIds?: string[]
  activeSessionId?: string | null
  worktreeDiff?: WorktreeDiffResult | null
  worktreeDiffs?: WorktreeDiffResult[]
  preservedUserSectionTitles?: string[]
  preferredAgentType?: AgentKind
  spaceKey?: string
  timeoutMs?: number
}

export interface CompactStageNoteResult {
  ok: boolean
  markdown?: string
  usedAgentType?: AgentKind | null
  modelId?: string | null
  error?: string
}

export interface ForkedRequirementTriageTurnInput {
  requirementId: string
  groupSessionId: string
  prompt: string
  timeoutMs?: number
}

export interface ForkedRequirementTriageTurnResult {
  ok: boolean
  text: string
  usedForkedBotThread: boolean
  agentType: AgentKind | null
  modelId: string | null
  latencyMs: number
  error?: string
}

export interface RequirementBotLocalTurnInput {
  requirementId: string
  groupSessionId: string
  completedActions?: RequirementBotActionResult[]
  replyToMessageId?: string | null
  requirementCode?: string | null
  requirementTitle?: string | null
  agentType?: AgentKind | null
  modelId?: string | null
  reasoningEffort?: ReasoningEffort | null
  serviceTier?: ServiceTier
  permissionMode?: PermissionMode
  workspacePath?: string | null
  attachments?: LocalAttachment[]
  skills?: PromptSkillRef[]
  mentions?: PromptMentionRef[]
  systemContext?: string
  turnText: string
  latestSeq?: number
  timeoutMs?: number
}

export interface EngineMigrateSessionToRequirementOptions {
  requirementId: string
  requirementCode?: string | null
  requirementTitle?: string | null
  requirementStageId?: string | null
  requirementStageName?: string | null
  requirementGroupSessionId?: string | null
  mounts?: ProjectMount[]
  keepExistingWorkspace?: boolean
  title?: string | null
  tabOrder?: number | null
  fromAgentTurn?: boolean
  expectedSpaceKey?: string
}

export interface EngineMigrateSessionToRequirementResult {
  session: LocalSession
  summary: LocalSessionSummary
  alreadyAttached: boolean
  workspaceChanged: boolean
}

export interface DistributedGroupTurnExecutionResult {
  ok: boolean
  stopped?: boolean
  localSessionId?: string
  agentKind?: AgentKind
  externalThreadId?: string | null
  modelId?: string | null
  replyText?: string
  compactSummary?: string
  lastSyncedGroupSeq?: number
  replyToSeq?: number | null
  toolCallCount?: number
  resumeMissed?: boolean
  error?: string
}

const HANDOFF_PREAMBLE_ZH_RE =
  /^(?:(?:好的|收到|明白)[，,。!！:：\s]*)*(?:(?:我(?:会|先|将|来|马上|正在|这就|现在){1,2}|让我(?:先|来|马上|这就)?)(?:核对|查看|检查|梳理|整理|看一下|准备|生成|总结)|(?:先|正在)(?:核对|查看|检查|梳理|整理|看一下|准备|生成)|(?:好的|收到|明白)[，,。!！:：]*$|(?:下面(?:我|将|来)?|以下是)(?:[^。！？!?：:\n]{0,24})(?:交接|总结|整理|说明|内容|文档|报告)?[：:。!！]?$)/i

const HANDOFF_PREAMBLE_EN_RE =
  /^(?:(?:Sure|Okay|Certainly|Got it)[,!.:\s]*)*(?:(?:I(?:'ll| will|'m going to| am going to)|Let me|First,?\s+I(?:'ll| will))\s+(?:first\s+)?(?:check|inspect|review|look\s+(?:at|into|over)|verify|gather|prepare|compile|draft|summarize|write|organize)\b|(?:Sure|Okay|Certainly)[,!.:]*$|Here(?:'s| is)\s+(?:the\s+)?(?:stage\s+)?(?:handoff|summary|report)(?:\s+(?:for|to)\s+[^.!?\n:]{1,40})?[:.!]?$)/i

const HANDOFF_SUBSTANTIVE_HINT_RE = /`|https?:\/\/|\/[a-z0-9_.-]+\/[a-z0-9_.-]+/i

function isPureHandoffPreambleLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || trimmed.length > 160) return false
  if (HANDOFF_SUBSTANTIVE_HINT_RE.test(trimmed)) return false
  return HANDOFF_PREAMBLE_ZH_RE.test(trimmed) || HANDOFF_PREAMBLE_EN_RE.test(trimmed)
}

/**
 * Cleans LLM-generated stage handoff Markdown:
 * - Unwraps a single top-level ```markdown / ``` code fence if the entire reply is fenced.
 * - Splits & strips ONLY narrow pure conversational filler / pre-tool process narration
 *   (e.g. `"我会先核对当前工作树和提交记录，再整理给后端开发的交接内容。"` or `"Sure, I'll prepare the handoff:"`)
 *   while preserving any substantive opening summary paragraphs before the first heading.
 */
export function sanitizeHandoffMarkdown(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n').trim()
  if (!text) return ''

  // 1. Unwrap single wrapping ```markdown ... ``` (or ````markdown ... ````) fence covering the entire output
  const outerFenceMatch = /^(`{3,})(?:markdown|md)?[ \t]*\n([\s\S]*?)\n\1[ \t]*$/i.exec(text)
  if (outerFenceMatch) {
    const inner = outerFenceMatch[2] ?? ''
    // Ensure inner lines contain only balanced inner code blocks (never a premature close of the outer fence)
    let inInnerFence = false
    let prematureClose = false
    for (const line of inner.split('\n')) {
      const trimmed = line.trim()
      if (/^`{3,}[a-z0-9_+-]+/i.test(trimmed)) {
        if (!inInnerFence) inInnerFence = true
      } else if (/^`{3,}$/.test(trimmed)) {
        if (inInnerFence) {
          inInnerFence = false
        } else {
          prematureClose = true
          break
        }
      }
    }
    if (!prematureClose && !inInnerFence) {
      text = inner.trim()
    }
  }

  // 2. Split any leading line where pure pre-tool narration was glued directly onto a Markdown heading
  //    without a newline (e.g. `我会先核对...。## REQ-1 交接` -> separate lines for Step 3).
  const splitLines: string[] = []
  let inSplitFence = false
  let seenHeading = false
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) {
      inSplitFence = !inSplitFence
      splitLines.push(line)
      continue
    }
    if (!inSplitFence && !seenHeading && !/^#{1,3}[ \t]+\S/.test(trimmed)) {
      const glued = /^([^#\n]{4,160}?[。.!！:：])[ \t]*(#{1,3}[ \t]+\S[\s\S]*)$/u.exec(trimmed)
      if (glued) {
        const prefix = glued[1]!.trim()
        const headingLine = glued[2]!
        if (isPureHandoffPreambleLine(prefix)) {
          splitLines.push(prefix, headingLine)
          seenHeading = true
          continue
        }
      }
    }
    if (!inSplitFence && /^#{1,3}[ \t]+\S/.test(trimmed)) {
      seenHeading = true
    }
    splitLines.push(line)
  }

  // 3. Drop leading pure conversational/narration lines before the first Markdown heading (# / ## / ###)
  let inFence = false
  let firstHeadingIdx = -1
  for (let i = 0; i < splitLines.length; i += 1) {
    const trimmed = splitLines[i]!.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (!inFence && /^#{1,3}[ \t]+\S/.test(trimmed)) {
      firstHeadingIdx = i
      break
    }
  }

  if (firstHeadingIdx > 0) {
    const leadingNonEmpty = splitLines
      .slice(0, firstHeadingIdx)
      .map((l) => l.trim())
      .filter(Boolean)
    const hasMarkdownStructure = leadingNonEmpty.some((l) =>
      /^(?:[-*+]\s+|\d+[.)]\s+|\||>|```)/.test(l)
    )
    const allLookLikePreamble =
      leadingNonEmpty.length > 0 &&
      leadingNonEmpty.length <= 4 &&
      !hasMarkdownStructure &&
      leadingNonEmpty.every((l) => isPureHandoffPreambleLine(l))
    if (allLookLikePreamble) {
      text = splitLines.slice(firstHeadingIdx).join('\n').trim()
    } else {
      text = splitLines.join('\n').trim()
    }
  } else if (firstHeadingIdx === -1) {
    let startIdx = 0
    while (startIdx < splitLines.length) {
      const trimmed = splitLines[startIdx]!.trim()
      if (!trimmed) {
        startIdx += 1
        continue
      }
      if (isPureHandoffPreambleLine(trimmed)) {
        startIdx += 1
        continue
      }
      break
    }
    if (startIdx > 0) {
      const remainder = splitLines.slice(startIdx).join('\n').trim()
      if (remainder.length > 0) {
        text = remainder
      }
    }
  }

  return text.trim()
}

/**
 * Builds a concise, static `<tboat_browser_tools>` block injected ONLY at
 * SessionStart (`!session.externalThreadId`) so mid-session Prompt Cache is
 * never invalidated.
 */
export function buildStaticSessionStartBrowserGuidance(): string {
  return [
    '<tboat_browser_tools>',
    'TBoat provides a built-in Electron browser controllable via MCP tools:',
    '- `browser_open_url` / `browser_navigate`: open or navigate a tab without changing browser panel visibility.',
    '- `browser_snapshot`: capture a compact ARIA/DOM tree with tab-scoped `@eN` element refs (supports `delta: true` for minimal diffs).',
    '- `browser_click`, `browser_fill`, `browser_type`, `browser_press`, `browser_select`, `browser_hover`, `browser_scroll`: interact with elements using `@eN` refs from the latest snapshot (or CSS selectors).',
    '- `browser_screenshot`: capture a visual screenshot for layout/UI inspection.',
    '- `browser_console`, `browser_network`, `browser_wait`: inspect runtime console errors, network requests, or wait for page readiness.',
    'Workflow: call `browser_open_url` -> `browser_snapshot` -> interact via `@eN` refs -> re-snapshot or `browser_screenshot` to verify.',
    '</tboat_browser_tools>'
  ].join('\n')
}

/**
 * Builds a concise, static `<tboat_computer_tools>` block injected ONLY at
 * SessionStart (`!session.externalThreadId`) when macOS Computer Use is enabled
 * so mid-session Prompt Cache is never invalidated.
 *
 * Wraps the single canonical `buildComputerUseInstructions()` shared with
 * `ComputerControlServer`'s MCP `InitializeResult.instructions`.
 */
export function buildStaticSessionStartComputerGuidance(): string {
  return `<tboat_computer_tools>\n${buildComputerUseInstructions()}\n</tboat_computer_tools>`
}

/**
 * Builds a concise, 100%-static `<tboat_requirement_board_tools>` block injected
 * at SessionStart in Enterprise Space so agents query/manage the team Requirement
 * Board directly via the `tboat-board` MCP server instead of guessing or opening a UI.
 */
export function buildStaticSessionStartRequirementBoardGuidance(canDelegate = false): string {
  return [
    '<tboat_requirement_board_tools>',
    'TBoat Enterprise MCP (`tboat-board`) exposes the team Requirement Board APIs as direct tools:',
    '- Read & analytics: `list_requirements` (filter by `boardStatus`, `sprintId`, `priority`, `assigneeUserId`, `ownerUserId`, `mine`, `search`; returns exact team/filtered counts + compact summaries), `list_sprints`, `list_requirement_templates`, `list_team_members`, `get_requirement_context` (single or batch up to 20 requirements via `requirementIds`/`requirementCodes`: PRD/stages/handoffs), `search_requirement_group`.',
    '- Write & workflow: `create_requirement`, `update_requirement` (metadata/PRD/stages/archive/cancel/reopen), `transition_requirement_stage` (`start`/`block`/`unblock`/`reopen`/`skip`/`restore`), `submit_stage_handoff`, `dispatch_stage_tasks`, `post_requirement_note`, `create_sprint`.',
    'To move a requirement, use `list_sprints` to identify a unique non-archived active or planned sprint (team-wide or matching the requirement’s departmentId). Clarify ambiguous targets. Call `update_requirement` with only requirementId or requirementCode and sprintId (null for backlog). Check the returned requirement.sprintId before reporting success.',
    'For stage completion use `submit_stage_handoff`. Link addressed openRequests via replyToHandoffIds, and choose targetMode "none" when the user requests no downstream notification. Any stage can start or complete at any time without waiting for upstream stages. Rework requires review by the requester.',
    'Whenever asked about team requirements, sprint status, workload counts, or board updates, ALWAYS call these `tboat-board` MCP tools directly.',
    'Anti-duplication: when `tboat-workbench` is mounted for the active requirement, prefer `workbench_get_requirement_overview` and NEVER call both `tboat_board.get_requirement_context` and `workbench_get_requirement_overview` in the same turn; do not re-read already-fetched requirement context on pure follow-up Q&A turns unless status/PRD changed or a different requirement is queried.',
    ...(canDelegate ? [
      'Migrating this ordinary chat into a requirement (`workbench_migrate_current_session`):',
      '- When the user asks to create a requirement without mentioning migrating this chat, create it with `create_requirement` first (do NOT migrate silently), then proactively ask whether they also want to migrate this current chat under the newly created requirement.',
      '- When the user asks to convert/turn this chat into a requirement, asks to create a requirement and migrate this chat over, asks to move this chat under an existing requirement, or confirms your migration offer, call `create_requirement` first if needed and then call `workbench_migrate_current_session` with `requirementId` (and optional `stageId`, `projectId`, `useWorktree`). Do NOT call `workbench_create_session` when migrating this chat.',
      'Otherwise, when the user asks to do work inside a requirement without migrating this chat, delegate the work to its development session. Board creation and stage transitions only update the board. Never implement that work or manually create a worktree in this chat.',
      'Use `workbench_list_local_projects` and `workbench_list_requirement_sessions`. Match the actual target repository, requirement and stage. Use `workbench_send_to_session` for a matching session, otherwise `workbench_create_session` with requirementId, stageId, projectId and initialPrompt. Include the user request, relevant findings, constraints and verification criteria. Do not delegate a board-only request.',
      'Check session.initialPromptSent on creation or ok and queued on send. Report the target session and delivery status. If blocked, explain why. Confirm actual results with `workbench_read_session_messages` before claiming completion.'
    ] : []),
    '</tboat_requirement_board_tools>'
  ].join('\n')
}

function buildCompactSummary(text: string, maxLen = 600): string {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (normalized.length <= maxLen) return normalized
  const firstPara = normalized.split(/\n{2,}/)[0]?.trim() || ''
  if (firstPara.length >= 120 && firstPara.length <= maxLen) return firstPara
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`
}

function isValidTitleSource(raw: unknown): raw is SessionTitleSource {
  return raw === 'default' || raw === 'prompt_fallback' || raw === 'ai' || raw === 'user'
}

function normalizeTitleSource(
  raw: unknown,
  title: string,
  messageCount: number
): SessionTitleSource {
  if (isValidTitleSource(raw)) return raw
  if (isDefaultNewChatTitle(title)) return 'default'
  return messageCount > 0 ? 'prompt_fallback' : 'user'
}

function deriveTitleFromPrompt(text: string): string {
  return deriveFallbackTitleFromPrompt(text, tMain('engine.newChat'))
}

function summarizeLastMessage(messages: LocalMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.text?.trim()) return msg.text.trim().slice(0, 80)
    if (msg.nativeCommand?.name) return `/${msg.nativeCommand.name}`
    for (let j = msg.blocks.length - 1; j >= 0; j--) {
      const b = msg.blocks[j]!
      if (b.type === 'text' && b.text.trim()) {
        return b.text.trim().slice(0, 80)
      }
    }
  }
  return ''
}

function extractMessageText(msg: LocalMessage): string {
  if (msg.text?.trim()) return msg.text.trim()
  return msg.blocks
    .filter((b): b is Extract<LocalMessageBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join('\n')
}

function buildHandoffSummary(messages: LocalMessage[], maxMessages = 10): string {
  const zh = getMainIntlLocale().startsWith('zh')
  const clip = (text: string, limit: number) => text.length > limit
    ? text.slice(0, Math.floor(limit / 2)) + ' … ' + text.slice(-Math.floor(limit / 2))
    : text
  const inputs: string[] = []
  const replies: string[] = []
  const paths = new Set<string>()
  let plan: PlanStep[] = []
  let lastGoal = ''
  for (const message of messages) {
    if (message.role === 'system') continue
    for (const item of [message, ...(message.corrections ?? [])]) {
      const text = extractMessageText(item)
      if (item.role === 'assistant') {
        if (text) replies.push(text)
        if (item.planSteps?.length) plan = item.planSteps
        for (const block of item.blocks) {
          if (block.type === 'file_change') paths.add(block.path)
        }
        continue
      }
      const refs = [...(item.attachments ?? []).map(a => a.name),
        ...(item.mentions ?? []).map(m => '@' + m.label), ...(item.skills ?? []).map(s => '/' + s.slug)]
      const entry = [item.nativeCommand && '/' + item.nativeCommand.name, text, ...refs].filter(Boolean).join(' ')
      if (entry) inputs.push(entry)
      if ((item.nativeCommand?.name === 'goal' || (!item.nativeCommand && /^\/goal(?:\s|$)/.test(text))) && !item.resumingGoal) lastGoal = entry
    }
  }
  if (!inputs.length && !replies.length) return ''
  // Keep the brief and most recent corrections independently of long intermediate replies.
  const selected = inputs.slice(-Math.max(1, maxMessages - 1))
  if (inputs.length > selected.length) selected.unshift(inputs[0]!)
  const sections = [
    tMain('engine.handoffHeader'),
    zh ? '以下是历史记录，旧操作不自动重新执行。以用户最新指示和当前文件为准。'
      : 'Historical context only. Follow the latest request and current files. Do not replay prior actions.',
    lastGoal && !selected.includes(lastGoal) ? clip(lastGoal, 1800) : '',
    ...selected.map((entry, i) => tMain('engine.roleUser') + ' · ' +
      clip(entry, i === 0 || i === selected.length - 1 ? 1800 : 560)),
    plan.length ? (zh ? '上次计划' : 'Last plan') + '\n' +
      clip(plan.map(p => '[' + p.status + '] ' + p.content).join('\n'), 1400) : '',
    paths.size ? (zh ? '历史改动文件' : 'Files previously changed') + '\n' +
      clip([...paths].join('\n'), 1200) : '',
    ...replies.slice(-2).map((reply, i, list) => tMain('engine.roleAssistant') + ' · ' +
      clip(reply, i === list.length - 1 ? 2400 : 800))
  ]
  return sections.filter(Boolean).join('\n\n')
}

function formatSessionAsMarkdown(session: LocalSession): string {
  const lines: string[] = [
    `# ${session.title}`,
    '',
    `- **${tMain('engine.export.engine')}**: ${agentName(session.agentType)}${session.modelId ? ` (${session.modelId})` : ''}`,
    `- **${tMain('engine.export.workspace')}**: ${session.workspacePath ?? tMain('engine.export.noWorkspace')}`,
    `- **${tMain('engine.export.exportedAt')}**: ${new Date().toLocaleString(getMainIntlLocale())}`,
    '',
    '---',
    ''
  ]

  for (const msg of session.messages) {
    if (msg.role === 'system') {
      const text = extractMessageText(msg)
      if (text) {
        lines.push(`> *${text}*`, '')
      }
      continue
    }
    const heading =
      msg.role === 'user'
        ? tMain('engine.export.userHeading')
        : tMain('engine.export.assistantHeading')
    lines.push(heading, '')

    if (msg.role === 'user') {
      if (msg.nativeCommand?.name) {
        lines.push(`**${tMain('engine.export.command')}**: \`/${msg.nativeCommand.name}\``, '')
      }
      const text = extractMessageText(msg)
      if (text) lines.push(text, '')
      if (msg.attachments && msg.attachments.length > 0) {
        lines.push(
          `**${tMain('engine.export.attachments')}**: ${msg.attachments.map((a) => `\`${a.name}\``).join(', ')}`,
          ''
        )
      }
      continue
    }

    for (const b of msg.blocks) {
      if (b.type === 'text' && b.text.trim()) {
        lines.push(b.text.trim(), '')
      } else if (b.type === 'tool_call') {
        lines.push(
          `<details><summary>${tMain('engine.export.toolCall', { title: b.title, status: b.status })}</summary>`,
          ''
        )
        if (b.input) lines.push('```', b.input.slice(0, 1500), '```', '')
        if (b.output) lines.push('```', b.output.slice(0, 2000), '```', '')
        lines.push('</details>', '')
      } else if (b.type === 'file_change') {
        lines.push(
          `- ${tMain('engine.export.fileChange', { path: b.path, kind: b.kind })}`,
          ''
        )
      }
    }
  }

  return `${lines.join('\n').trim()}\n`
}

function normalizePermissionMode(
  permissionMode?: PermissionMode,
  legacyApprovalMode?: 'ask' | 'auto',
  fallback: PermissionMode = 'accept_edits'
): PermissionMode {
  if (
    permissionMode === 'plan' ||
    permissionMode === 'ask' ||
    permissionMode === 'accept_edits' ||
    permissionMode === 'full_auto'
  ) {
    return permissionMode
  }
  if (legacyApprovalMode === 'auto') return 'full_auto'
  if (legacyApprovalMode === 'ask') return 'ask'
  return fallback
}

function toSummary(session: LocalSession): LocalSessionSummary {
  const msgSummary = sessionMessageSummary(session)
  const hasMirroredSubagentPrompt = session.messages.some((m) =>
    Boolean(
      m.subagents?.some(
        (a) =>
          (a.pendingApprovalCount ?? 0) > 0 ||
          (a.pendingQuestionCount ?? 0) > 0 ||
          Boolean(a.pendingParentQuestion)
      )
    )
  )
  return {
    worktreeSourcePath: session.personalWorktree?.sourcePath,
    peerTask: session.peerTask,
    nativeSharingBlocked: session.nativeSharingBlocked,
    id: session.id,
    spaceKey: normalizeSpaceKey(session.spaceKey),
    title: session.title,
    titleSource: normalizeTitleSource(session.titleSource, session.title, session.messages.length),
    agentType: session.agentType,
    projectId: session.projectId,
    additionalProjects: session.additionalProjects,
    pinned: session.pinned,
    workspacePath: session.workspacePath,
    externalThreadId: session.externalThreadId,
    taskId: session.taskId ?? null,
    requirementId: session.requirementId ?? null,
    requirementStageId: session.requirementStageId ?? null,
    tabOrder: session.tabOrder ?? null,
    worktreePath: session.worktreePath ?? null,
    worktreeBranch: session.worktreeBranch ?? null,
    groupSessionId: session.groupSessionId ?? null,
    lastSyncedGroupSeq: session.lastSyncedGroupSeq ?? 0,
    sessionRole: session.sessionRole ?? 'standard',
    subagentMeta: session.subagentMeta ?? null,
    promotedFromSubagentMeta: session.promotedFromSubagentMeta ?? null,
    requirementGroupSessionId: session.requirementGroupSessionId ?? null,
    lastSyncedRequirementGroupSeq: session.lastSyncedRequirementGroupSeq ?? 0,
    requirementContextEnabled: session.requirementContextEnabled !== false,
    syncedGroupMessageCount: session.syncedGroupMessageCount ?? 0,
    enterpriseProjectId: session.enterpriseProjectId ?? null,
    enterpriseDepartmentId: session.enterpriseDepartmentId ?? null,
    modelId: session.modelId,
    reasoningEffort: session.reasoningEffort,
    serviceTier: session.serviceTier,
    permissionMode: session.permissionMode,
    approvalMode: session.approvalMode,
    status: session.status,
    backgroundTaskCount: session.backgroundTaskCount,
    goal: session.goal,
    interrupted: session.interrupted,
    lastError: session.lastError ?? null,
    messageCount: session.messages.length,
    changedFileCount: session.changedFiles.length,
    queuedCount: session.queuedMessages.length,
    lastTurnDurationMs: session.lastTurnDurationMs,
    lastMessagePreview: summarizeLastMessage(session.messages),
    ...msgSummary,
    hasPendingPrompt: msgSummary.hasPendingPrompt || hasMirroredSubagentPrompt,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt
  }
}

async function measureDirectoryStats(
  dirPath: string,
  depth = 0
): Promise<{ files: number; bytes: number }> {
  if (depth > 8) return { files: 0, bytes: 0 }
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => [])
  let files = 0
  let bytes = 0

  for (const entry of entries) {
    const full = path.join(dirPath, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      const sub = await measureDirectoryStats(full, depth + 1)
      files += sub.files
      bytes += sub.bytes
    } else if (entry.isFile()) {
      try {
        const info = await lstat(full)
        if (info.isFile()) {
          files += 1
          bytes += info.size
        }
      } catch {
        // File may have been removed concurrently
      }
    }
  }
  return { files, bytes }
}

const UTILITY_CACHE_TTL_MS = 10 * 60 * 1000
const UTILITY_CACHE_MAX_SLOTS = 8

interface UtilityThreadCacheEntry {
  externalThreadId: string
  turnsUsed: number
  lastUsedAt: number
}

function validateMessageInput(session: LocalSession, input: SendMessageInput, allowGoals = true): {
  text: string; goalObjective?: string; error?: string
} {
  const text = input.text?.trim() ?? ''
  const isGoal = allowGoals && session.agentType === 'codex' && !input.goalAction &&
    (input.nativeCommand?.name === 'goal' || (!input.nativeCommand && /^\/goal(?:\s|$)/.test(text)))
  if (session.agentType === 'codex' && session.permissionMode === 'plan' &&
      (isGoal || input.goalAction === 'resume')) {
    return { text, error: getMainIntlLocale().startsWith('zh')
      ? 'Codex 在计划模式下不会自动推进目标。请先切换到「每次确认」，再启动目标。'
      : 'Codex cannot advance a goal in Plan mode. Choose Ask mode before starting a goal.' }
  }
  if (isGoal) {
    const goalObjective = input.nativeCommand ? text : text.slice(5).trim()
    if (!goalObjective || Array.from(goalObjective).length > 4000 ||
        input.attachments?.length || input.skills?.length || input.mentions?.length) {
      return { text, error: getMainIntlLocale().startsWith('zh')
        ? 'Codex 目标需要 1–4000 个字符的纯文本。请先在会话中发送引用和附件。'
        : 'Codex needs a plain-text goal of 1–4000 characters. Send attachments and references separately.' }
    }
    return { text, goalObjective }
  }
  if (!text && !input.nativeCommand && !input.attachments?.length) {
    return { text, error: tMain('engine.emptyMessage') }
  }
  return { text }
}

function canWakeBackgroundTask(session: LocalSession, input: SendMessageInput): boolean {
  return session.status === 'running' && Boolean(session.backgroundTaskCount) &&
    !input.automated && !input.nativeCommand && !input.goalAction
}

interface VerifiedManagedRootEntry {
  team: TboatSyncedSkillItem
  rootDir: string
  rootSkillMd: string
  diskVersion: number
}

interface VerifiedManagedSubEntry {
  team: TboatSyncedSkillItem
  rootDir: string
  resolvedSubPath: string
  subSkillPath: string
  sub: SkillSubSkillInfo
}

export interface ManagedSkillDiskIndex {
  rootByPath: Map<string, VerifiedManagedRootEntry>
  rootBySlug: Map<string, VerifiedManagedRootEntry>
  activeRootDirs: Map<string, VerifiedManagedRootEntry>
  subByPath: Map<string, VerifiedManagedSubEntry>
  subByCompositeSlug: Map<string, VerifiedManagedSubEntry>
  subByBareSlug: Map<string, VerifiedManagedSubEntry | 'ambiguous'>
}

function getDedicatedSkillsDir(paths: SpacePaths, kind: DedicatedProvider): string {
  return kind === 'codex'
    ? path.join(paths.codexHomeDir, 'skills')
    : path.join(paths.agyGeminiDir, 'config', 'skills')
}

function filterApplicableManagedSkills(
  teamSummary: TboatSyncedSkillsSummary | null,
  kind: AgentKind
): TboatSyncedSkillItem[] {
  if (!teamSummary) return []
  return teamSummary.skills.filter(
    (s) =>
      s.status === 'active' &&
      (s.targetAgents.includes(kind) || (s.dependencyTargetAgents?.includes(kind) ?? false))
  )
}

function managedSkillSource(team: TboatSyncedSkillItem): AvailableSkillItem['source'] {
  return team.scope === 'private'
    ? 'local'
    : team.enforcementMode === 'mandatory'
      ? 'team_mandatory'
      : 'team_optional'
}

function applyRootManagedMetadata(
  item: AvailableSkillItem,
  team: TboatSyncedSkillItem,
  rootDir: string,
  rootSkillMd: string,
  version: number
): AvailableSkillItem {
  return {
    ...item,
    path: item.path || rootSkillMd,
    managedSkillId: team.skillId,
    managedVersion: version,
    name: team.name,
    enforcementMode: team.enforcementMode,
    source: managedSkillSource(team),
    bundleDir: rootDir,
    bundleHash: team.bundleHash ?? undefined,
    fileCount: team.fileCount,
    totalSize: team.totalSize,
    containsScripts: team.containsScripts,
    scriptCount: team.scriptCount,
    subSkills: team.subSkills,
    requires: team.requires,
    effectiveDocsOnly: team.effectiveDocsOnly
  }
}

function applySubManagedMetadata(
  item: AvailableSkillItem,
  team: TboatSyncedSkillItem,
  rootDir: string,
  resolvedSubPath: string,
  subSkillPath: string,
  sub?: SkillSubSkillInfo
): AvailableSkillItem {
  return {
    ...item,
    path: item.path || resolvedSubPath,
    name: sub?.name || item.name,
    description: sub?.description ?? item.description,
    enforcementMode: team.enforcementMode,
    source: managedSkillSource(team),
    parentSkillId: team.skillId,
    parentSkillSlug: team.slug,
    parentSkillName: team.name,
    subSkillPath,
    bundleDir: rootDir,
    effectiveDocsOnly: team.effectiveDocsOnly
  }
}

function parseMirrorMetaState(
  rawJson: string,
  team: TboatSyncedSkillItem
): { disabled: boolean; version: number } {
  try {
    const parsed = JSON.parse(rawJson) as {
      status?: unknown
      skillId?: unknown
      version?: unknown
    } | null
    if (!parsed || typeof parsed !== 'object') {
      return { disabled: false, version: team.version }
    }
    if (parsed.status === 'disabled') {
      return { disabled: true, version: team.version }
    }
    const diskVersion =
      parsed.skillId === team.skillId &&
      typeof parsed.version === 'number' &&
      Number.isFinite(parsed.version) &&
      parsed.version > 0
        ? parsed.version
        : team.version
    return { disabled: false, version: diskVersion }
  } catch {
    return { disabled: false, version: team.version }
  }
}

async function isRegularNonSymlinkFile(filePath: string): Promise<boolean> {
  try {
    const st = await lstat(filePath)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

function isRegularNonSymlinkFileSync(filePath: string): boolean {
  try {
    const st = lstatSync(filePath)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

export async function buildManagedSkillsDiskIndex(
  managedSkillsRootDir: string,
  applicableSkills: readonly TboatSyncedSkillItem[]
): Promise<ManagedSkillDiskIndex> {
  const index: ManagedSkillDiskIndex = {
    rootByPath: new Map(),
    rootBySlug: new Map(),
    activeRootDirs: new Map(),
    subByPath: new Map(),
    subByCompositeSlug: new Map(),
    subByBareSlug: new Map()
  }

  for (const team of applicableSkills) {
    const rootDir = path.resolve(managedSkillsRootDir, team.slug)
    const rootSkillMd = path.join(rootDir, 'SKILL.md')
    if (!(await isRegularNonSymlinkFile(rootSkillMd))) continue

    let mirrorState = { disabled: false, version: team.version }
    try {
      const rawMeta = await readFile(path.join(rootDir, '.tboat-managed.json'), 'utf8')
      mirrorState = parseMirrorMetaState(rawMeta, team)
    } catch {
      // No mirror metadata file on disk (e.g. legacy or test fixture); keep team version
    }
    if (mirrorState.disabled) continue

    const rootEntry: VerifiedManagedRootEntry = {
      team,
      rootDir,
      rootSkillMd,
      diskVersion: mirrorState.version
    }
    index.rootByPath.set(rootSkillMd, rootEntry)
    index.rootBySlug.set(team.slug, rootEntry)
    index.activeRootDirs.set(rootDir, rootEntry)

    for (const sub of team.subSkills ?? []) {
      const normalized = normalizeBundleFilePath(sub.path)
      if (!normalized.ok || normalized.path === 'SKILL.md' || !normalized.path.endsWith('/SKILL.md')) {
        continue
      }
      const resolvedSubPath = path.resolve(rootDir, ...normalized.path.split('/'))
      if (!resolvedSubPath.startsWith(`${rootDir}${path.sep}`)) continue
      if (!(await isRegularNonSymlinkFile(resolvedSubPath))) continue

      const subEntry: VerifiedManagedSubEntry = {
        team,
        rootDir,
        resolvedSubPath,
        subSkillPath: normalized.path,
        sub
      }
      index.subByPath.set(resolvedSubPath, subEntry)
      index.subByCompositeSlug.set(`${team.slug}/${sub.slug}`, subEntry)
      if (index.subByBareSlug.has(sub.slug)) {
        index.subByBareSlug.set(sub.slug, 'ambiguous')
      } else {
        index.subByBareSlug.set(sub.slug, subEntry)
      }
    }
  }

  return index
}

function buildManagedSkillsDiskIndexSync(
  managedSkillsRootDir: string,
  applicableSkills: readonly TboatSyncedSkillItem[]
): ManagedSkillDiskIndex {
  const index: ManagedSkillDiskIndex = {
    rootByPath: new Map(),
    rootBySlug: new Map(),
    activeRootDirs: new Map(),
    subByPath: new Map(),
    subByCompositeSlug: new Map(),
    subByBareSlug: new Map()
  }

  for (const team of applicableSkills) {
    const rootDir = path.resolve(managedSkillsRootDir, team.slug)
    const rootSkillMd = path.join(rootDir, 'SKILL.md')
    if (!isRegularNonSymlinkFileSync(rootSkillMd)) continue

    let mirrorState = { disabled: false, version: team.version }
    try {
      const rawMeta = readFileSync(path.join(rootDir, '.tboat-managed.json'), 'utf8')
      mirrorState = parseMirrorMetaState(rawMeta, team)
    } catch {
      // Optional mirror metadata
    }
    if (mirrorState.disabled) continue

    const rootEntry: VerifiedManagedRootEntry = {
      team,
      rootDir,
      rootSkillMd,
      diskVersion: mirrorState.version
    }
    index.rootByPath.set(rootSkillMd, rootEntry)
    index.rootBySlug.set(team.slug, rootEntry)
    index.activeRootDirs.set(rootDir, rootEntry)

    for (const sub of team.subSkills ?? []) {
      const normalized = normalizeBundleFilePath(sub.path)
      if (!normalized.ok || normalized.path === 'SKILL.md' || !normalized.path.endsWith('/SKILL.md')) {
        continue
      }
      const resolvedSubPath = path.resolve(rootDir, ...normalized.path.split('/'))
      if (!resolvedSubPath.startsWith(`${rootDir}${path.sep}`)) continue
      if (!isRegularNonSymlinkFileSync(resolvedSubPath)) continue

      const subEntry: VerifiedManagedSubEntry = {
        team,
        rootDir,
        resolvedSubPath,
        subSkillPath: normalized.path,
        sub
      }
      index.subByPath.set(resolvedSubPath, subEntry)
      index.subByCompositeSlug.set(`${team.slug}/${sub.slug}`, subEntry)
      if (index.subByBareSlug.has(sub.slug)) {
        index.subByBareSlug.set(sub.slug, 'ambiguous')
      } else {
        index.subByBareSlug.set(sub.slug, subEntry)
      }
    }
  }

  return index
}

export function labelManagedBundleSkill(
  item: AvailableSkillItem,
  managedSkillsRootDir: string,
  applicableSkills: readonly TboatSyncedSkillItem[],
  diskIndex?: ManagedSkillDiskIndex
): AvailableSkillItem {
  if (applicableSkills.length === 0) return item

  const rawPath = item.path?.trim() ?? ''
  if (rawPath) {
    const resolvedItemPath = path.resolve(rawPath)
    if (diskIndex) {
      const verifiedRoot = diskIndex.rootByPath.get(resolvedItemPath)
      if (verifiedRoot) {
        return applyRootManagedMetadata(
          item,
          verifiedRoot.team,
          verifiedRoot.rootDir,
          verifiedRoot.rootSkillMd,
          verifiedRoot.diskVersion
        )
      }
      const verifiedSub = diskIndex.subByPath.get(resolvedItemPath)
      if (verifiedSub) {
        return applySubManagedMetadata(
          item,
          verifiedSub.team,
          verifiedSub.rootDir,
          verifiedSub.resolvedSubPath,
          verifiedSub.subSkillPath,
          verifiedSub.sub
        )
      }
    }
    for (const team of applicableSkills) {
      const rootDir = path.resolve(managedSkillsRootDir, team.slug)
      const rootSkillMd = path.join(rootDir, 'SKILL.md')
      const diskVersion = diskIndex?.activeRootDirs.get(rootDir)?.diskVersion ?? team.version
      if (resolvedItemPath === rootSkillMd) {
        return applyRootManagedMetadata(item, team, rootDir, rootSkillMd, diskVersion)
      }
      if (resolvedItemPath.startsWith(`${rootDir}${path.sep}`)) {
        const relPosix = path.relative(rootDir, resolvedItemPath).split(path.sep).join('/')
        if (relPosix.endsWith('/SKILL.md')) {
          const sub = team.subSkills?.find((s) => s.path === relPosix)
          return applySubManagedMetadata(item, team, rootDir, resolvedItemPath, relPosix, sub)
        }
      }
    }
    return item
  }

  // Native ACP adapters (e.g. Antigravity) report commands without filesystem paths.
  // Match by slug ONLY against files verified to exist on disk under managedSkillsRootDir.
  const cleanSlug = item.slug.replace(/^\/+/, '').trim()
  if (!cleanSlug) return item
  const verifiedIndex =
    diskIndex ?? buildManagedSkillsDiskIndexSync(managedSkillsRootDir, applicableSkills)

  const rootMatch = verifiedIndex.rootBySlug.get(cleanSlug)
  if (rootMatch) {
    return applyRootManagedMetadata(
      item,
      rootMatch.team,
      rootMatch.rootDir,
      rootMatch.rootSkillMd,
      rootMatch.diskVersion
    )
  }

  const compositeSub = verifiedIndex.subByCompositeSlug.get(cleanSlug)
  if (compositeSub) {
    return applySubManagedMetadata(
      item,
      compositeSub.team,
      compositeSub.rootDir,
      compositeSub.resolvedSubPath,
      compositeSub.subSkillPath,
      compositeSub.sub
    )
  }

  const bareSub = verifiedIndex.subByBareSlug.get(cleanSlug)
  if (bareSub && bareSub !== 'ambiguous') {
    return applySubManagedMetadata(
      item,
      bareSub.team,
      bareSub.rootDir,
      bareSub.resolvedSubPath,
      bareSub.subSkillPath,
      bareSub.sub
    )
  }

  return item
}

const STAGE_NOTE_MILESTONE_PROMPT_RE =
  /(?:阶段笔记|stage\s*note|总结|沉淀|交接|\bhandoff\b|确认方案|拍板|提交|合入|推送|发版|收尾|\bcommit\b|\bmerge\b|\bpush\b|\bpr\b|\bwrap[\s-]*up\b|\bverified\b|定位到|根因)/i

const STAGE_NOTE_OWN_TOOL_RE = /(?:workbench_read_stage_note|workbench_upsert_stage_note)/i
const STAGE_NOTE_COMMAND_TOOL_RE =
  /(?:^|[._:/-])(?:bash|shell|sh|zsh|exec|command|commandExecution|command_execution|run_command|terminal|cmd)(?:$|[._:/-])/i
const STAGE_NOTE_NOISY_READ_TOOL_RE =
  /(?:^|[._:/-])(?:read|read_file|view_file|view_file_outline|view_code_item|list_dir|ls|glob|find_by_name|search|grep|grep_search|ripgrep|rg)(?:$|[._:/-])/i

export interface ShouldInjectStageNoteTurnCheckParams {
  isFirstTurn: boolean
  userPromptText: string
  stageNote: StageNoteSnapshot | null
  messages: ReadonlyArray<
    Pick<LocalMessage, 'role' | 'createdAt' | 'text' | 'blocks'> & { status?: string }
  >
}

/**
 * Pure cadence gate for `STAGE_NOTE_TURN_CHECK`:
 * - Never nags when the stage note is locked.
 * - On Turn 1 (where static Turn-1 stage-note guidance is already injected), skips unless the user
 *   explicitly asks to update/record the stage note or signals a milestone.
 * - Always injects on explicit milestone / confirmation / wrap-up / stage-note prompts.
 * - Otherwise requires substantive post-note activity (`>= 1` file_change or `>= 2` substantive
 *   assistant turns when no note exists yet; `>= 1` file_change or `>= 3` substantive assistant
 *   turns since `stageNote.updatedAt` once a note exists) to stop per-turn rewrite churn.
 */
export function shouldInjectStageNoteTurnCheck(
  params: ShouldInjectStageNoteTurnCheckParams
): boolean {
  if (params.stageNote?.aiAutoUpdateLocked === true) return false

  const explicitMilestone = STAGE_NOTE_MILESTONE_PROMPT_RE.test(params.userPromptText ?? '')
  if (params.isFirstTurn) return explicitMilestone
  if (explicitMilestone) return true

  const hasExistingNote = Boolean(
    params.stageNote?.markdown?.trim() && params.stageNote?.updatedAt?.trim()
  )
  const noteUpdatedAt = hasExistingNote ? params.stageNote!.updatedAt.trim() : null
  const noteUpdatedMs = noteUpdatedAt ? Date.parse(noteUpdatedAt) : Number.NaN

  const isAfterNote = (createdAt: string): boolean => {
    if (!noteUpdatedAt) return true
    const msgMs = Date.parse(createdAt)
    if (Number.isFinite(noteUpdatedMs) && Number.isFinite(msgMs)) {
      return msgMs > noteUpdatedMs
    }
    return createdAt > noteUpdatedAt
  }

  let fileChangeCount = 0
  let substantiveAssistantTurns = 0

  for (const msg of params.messages) {
    if (msg.role !== 'assistant') continue
    if (msg.status === 'streaming' || msg.status === 'error') continue
    if (!isAfterNote(msg.createdAt)) continue

    let msgFileChanges = 0
    let msgNonNoteTools = 0
    const textParts: string[] = []
    if (msg.text?.trim()) textParts.push(msg.text.trim())

    for (const blk of msg.blocks ?? []) {
      if (blk.type === 'file_change') {
        msgFileChanges += 1
      } else if (blk.type === 'tool_call') {
        if (blk.status !== 'failed' && !STAGE_NOTE_OWN_TOOL_RE.test(`${blk.name} ${blk.title}`)) {
          if (
            blk.status === 'completed' &&
            (blk.kind === 'edit' || blk.name === 'fileChange' || blk.name === 'file_change')
          ) {
            msgFileChanges += 1
          } else {
            msgNonNoteTools += 1
          }
        }
      } else if (blk.type === 'text' && blk.text?.trim()) {
        textParts.push(blk.text.trim())
      }
    }

    fileChangeCount += msgFileChanges
    const textLen = textParts.join('\n').length
    if (msgFileChanges > 0 || msgNonNoteTools > 0 || textLen >= 160) {
      substantiveAssistantTurns += 1
    }
  }

  if (!hasExistingNote) {
    return fileChangeCount >= 1 || substantiveAssistantTurns >= 2
  }
  return fileChangeCount >= 1 || substantiveAssistantTurns >= 3
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Formats an existing local stage note into a bounded Turn-1 / post-compact working-memory block.
 */
export function buildLocalStageNoteContextBlock(
  note: StageNoteSnapshot | null | undefined,
  maxChars = STAGE_NOTE_AGENT_MAX_TOTAL_CHARS
): string | null {
  const trimmed = note?.markdown?.trim() ?? ''
  if (!note || !trimmed) return null

  const safeLimit = Math.max(500, maxChars)
  const boundedBody =
    trimmed.length > safeLimit
      ? `${trimmed.slice(0, safeLimit - 2).trimEnd()}\n…`
      : trimmed
  const userSections = note.sections
    .filter((sec) => note.sectionOwners?.[sec.key] === 'user')
    .map((sec) => sec.title.trim())
    .filter(Boolean)
    .join(', ')

  const attrs = [
    `requirement="${escapeXmlAttr(note.requirementCode?.trim() || note.requirementId)}"`,
    `stage="${escapeXmlAttr(note.stageName?.trim() || note.stageId)}"`,
    `revision="v${note.revision}"`,
    `locked="${note.aiAutoUpdateLocked ? 'true' : 'false'}"`,
    `user_sections="${escapeXmlAttr(userSections)}"`
  ].join(' ')

  return [
    `<local_stage_note ${attrs}>`,
    'Existing local working memory for this stage. Reuse its file paths, contracts, and commands directly instead of re-exploring; verify live code if anything looks stale.',
    '',
    boundedBody,
    '</local_stage_note>'
  ].join('\n')
}

export function hasDuplicateStageNoteContext(
  note: StageNoteSnapshot | null | undefined,
  existingContexts: ReadonlyArray<string | undefined | null>
): boolean {
  const trimmed = note?.markdown?.trim() ?? ''
  if (!trimmed) return true
  const prefixProbe = trimmed.length > 200 ? trimmed.slice(0, 200) : trimmed
  for (const ctx of existingContexts) {
    if (!ctx?.trim()) continue
    if (ctx.includes('<local_stage_note')) return true
    if (ctx.includes(trimmed) || ctx.includes(prefixProbe)) return true
  }
  return false
}

function extractCommandSummaryFromToolInput(rawInput?: string): string {
  const trimmed = rawInput?.trim() ?? ''
  if (!trimmed) return ''
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      for (const key of ['CommandLine', 'command_line', 'command', 'cmd']) {
        if (typeof parsed[key] === 'string' && parsed[key].trim()) {
          return parsed[key].trim().replace(/\s+/g, ' ').slice(0, 260)
        }
      }
    } catch {
      // fall back to raw input
    }
  }
  return trimmed.replace(/\s+/g, ' ').slice(0, 260)
}

function trimArtifactOutput(rawOutput?: string, maxChars = 280): string {
  const trimmed = rawOutput?.trim() ?? ''
  if (!trimmed) return ''
  if (trimmed.length <= maxChars) return trimmed.replace(/\s+/g, ' ')
  const headLen = Math.floor(maxChars * 0.45)
  const tailLen = maxChars - headLen - 5
  return `${trimmed.slice(0, headLen).replace(/\s+/g, ' ')} ... ${trimmed.slice(-tailLen).replace(/\s+/g, ' ')}`
}

export function formatStageSessionTurnsForCompaction(
  sessions: ReadonlyArray<Pick<LocalSession, 'title' | 'messages'>>,
  options?: { maxMessagesPerTab?: number; maxCharsPerMessage?: number; maxTotalChars?: number }
): string {
  const maxMessagesPerTab = options?.maxMessagesPerTab ?? 12
  const maxCharsPerMessage = options?.maxCharsPerMessage ?? 1_200
  const maxTotalChars = options?.maxTotalChars ?? 10_000

  const sections = sessions
    .map((s, idx) => {
      const recent = s.messages
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .slice(-maxMessagesPerTab)
        .map((m) => {
          const body = extractMessageText(m).trim()
          const artifacts: string[] = []
          const seenFiles = new Set<string>()

          for (const blk of m.blocks ?? []) {
            if (blk.type === 'file_change' && blk.path?.trim()) {
              const fileKey = `${blk.kind}:${blk.path.trim()}`
              if (seenFiles.has(fileKey)) continue
              seenFiles.add(fileKey)
              const delta =
                typeof blk.additions === 'number' || typeof blk.deletions === 'number'
                  ? ` (+${blk.additions ?? 0}/-${blk.deletions ?? 0})`
                  : ''
              artifacts.push(`- file_change(${blk.kind}): \`${blk.path.trim()}\`${delta}`)
            } else if (blk.type === 'tool_call') {
              const nameTitle = `${blk.name || ''} ${blk.title || ''}`.trim()
              if (STAGE_NOTE_OWN_TOOL_RE.test(nameTitle)) continue
              const isCmd =
                blk.kind === 'execute' ||
                blk.kind === 'commandExecution' ||
                blk.name === 'commandExecution' ||
                blk.name === 'command_execution' ||
                typeof blk.exitCode === 'number' ||
                STAGE_NOTE_COMMAND_TOOL_RE.test(blk.name || '') ||
                STAGE_NOTE_COMMAND_TOOL_RE.test(blk.title || '')
              const isNoisyReadOrSearch =
                blk.kind === 'read' ||
                blk.kind === 'search' ||
                STAGE_NOTE_NOISY_READ_TOOL_RE.test(blk.name || '')
              if (isCmd) {
                const cmd = extractCommandSummaryFromToolInput(blk.input) || blk.title || blk.name
                const exitLabel =
                  typeof blk.exitCode === 'number' ? `exit=${blk.exitCode}` : blk.status
                const out = trimArtifactOutput(blk.output, 280)
                artifacts.push(
                  `- command [${exitLabel}]: \`${cmd}\`${out ? ` -> ${out}` : ''}`
                )
              } else if (
                blk.status === 'failed' ||
                (!isNoisyReadOrSearch && blk.output?.trim())
              ) {
                const toolLabel = blk.name || blk.title || 'tool'
                const out = trimArtifactOutput(blk.output, 220)
                if (out) {
                  artifacts.push(`- tool(${toolLabel}, ${blk.status}): ${out}`)
                }
              }
            }
          }

          if (!body && artifacts.length === 0) return ''
          const lines: string[] = []
          if (body) lines.push(`[${m.role}] ${body.slice(0, maxCharsPerMessage)}`)
          else lines.push(`[${m.role}]`)
          if (artifacts.length > 0) {
            lines.push('  Artifacts:')
            for (const a of artifacts.slice(0, 12)) {
              lines.push(`  ${a}`)
            }
          }
          return lines.join('\n')
        })
        .filter(Boolean)
        .join('\n')
      return recent ? `### Tab ${idx + 1}: ${s.title}\n${recent}` : ''
    })
    .filter(Boolean)

  return sections.join('\n\n').slice(0, maxTotalChars)
}

export function formatStageWorktreeDiffsForCompaction(
  diffs: ReadonlyArray<WorktreeDiffResult | null | undefined>,
  maxTotalChars = 6_000
): string {
  const seenPaths = new Set<string>()
  const validDiffs: WorktreeDiffResult[] = []
  for (const d of diffs) {
    if (!d?.ok) continue
    const key = d.worktreePath?.trim() || `${d.branch ?? ''}:${d.commitSha ?? ''}`
    if (seenPaths.has(key)) continue
    seenPaths.add(key)
    validDiffs.push(d)
  }
  if (validDiffs.length === 0) return ''

  const perBudget = Math.max(1_200, Math.floor(maxTotalChars / validDiffs.length))
  const parts: string[] = []

  for (const d of validDiffs) {
    const repoLabel = d.worktreePath ? path.basename(d.worktreePath) : 'workspace'
    const headerLines = [
      validDiffs.length > 1 ? `### Repo: ${repoLabel}` : '',
      d.branch
        ? `Branch: ${d.branch}${d.commitSha ? ` @ ${d.commitSha}` : ''}`
        : '',
      d.recentCommits?.length
        ? `Recent Commits:\n${d.recentCommits.slice(0, 10).map((c) => `- ${c}`).join('\n')}`
        : '',
      d.changedFiles?.length
        ? `Changed Files (${d.changedFiles.length}):\n${d.changedFiles.slice(0, 25).map((f) => `- ${f}`).join('\n')}`
        : '',
      d.statsSummary?.trim()
        ? `Diff Stat:\n${d.statsSummary.trim().slice(0, 1_200)}`
        : ''
    ]
      .filter(Boolean)
      .join('\n\n')

    const remainingForHunks = perBudget - headerLines.length - 48
    const diffText = d.diffText?.trim() ?? ''
    const hunkBlock =
      diffText && remainingForHunks >= 300
        ? `Git Diff (bounded):\n\`\`\`diff\n${diffText.slice(0, remainingForHunks)}\n\`\`\``
        : ''

    parts.push([headerLines, hunkBlock].filter(Boolean).join('\n\n').slice(0, perBudget))
  }

  return parts.join('\n\n').slice(0, maxTotalChars)
}

export class LocalAgentEngine {
  private readonly onAcpQuota?: LocalAgentEngineOptions['onAcpQuota']
  private readonly createUsageReporter?: LocalAgentEngineOptions['createUsageReporter']
  private readonly userDataPath: string
  private readonly spaceManager: SpaceManager
  private readonly getMcpEnv: LocalAgentEngineOptions['getMcpEnv']
  private readonly getKnowledgeContext?: LocalAgentEngineOptions['getKnowledgeContext']
  private readonly getPersonalPreferencesSnapshot?: LocalAgentEngineOptions['getPersonalPreferencesSnapshot']
  private readonly getPersonalTagNetwork?: LocalAgentEngineOptions['getPersonalTagNetwork']
  private readonly getSyncedSkillsSummary: () => Promise<TboatSyncedSkillsSummary>
  private readonly getProject: LocalAgentEngineOptions['getProject']
  private readonly getSettings: () => AppSettings
  private readonly resolveDetectedBinary?: (kind: AgentKind) => string | null
  private readonly getMainWindow: () => BrowserWindow | null
  private readonly emitEvent: (event: AgentStreamEvent) => void
  private readonly getBrowserControlConfig?: () => BrowserMcpConfig | null
  private readonly withBrowserReadOnlyFreeze?: LocalAgentEngineOptions['withBrowserReadOnlyFreeze']
  private readonly getComputerControlConfig?: () => ComputerMcpConfig | null
  private readonly withComputerReadOnlyFreeze?: LocalAgentEngineOptions['withComputerReadOnlyFreeze']
  private readonly getKnowledgeMcpConfig?: LocalAgentEngineOptions['getKnowledgeMcpConfig']
  private readonly getWorkbenchMcpConfig?: () => WorkbenchMcpConfig | null
  private readonly getStageNote?: LocalAgentEngineOptions['getStageNote']
  private readonly workflowSuggestions?: WorkflowSuggestionStore
  private readonly withWorkbenchReadOnlyFreeze?: LocalAgentEngineOptions['withWorkbenchReadOnlyFreeze']
  private readonly withWorkbenchSessionReadOnlyFreeze?: LocalAgentEngineOptions['withWorkbenchSessionReadOnlyFreeze']
  private readonly withPreCompactKnowledgeFreeze?: LocalAgentEngineOptions['withPreCompactKnowledgeFreeze']
  private readonly getSubagentMcpConfig?: LocalAgentEngineOptions['getSubagentMcpConfig']
  private readonly withSubagentReadOnlyFreeze?: LocalAgentEngineOptions['withSubagentReadOnlyFreeze']
  private readonly personalWorktrees?: PersonalWorktrees
  private readonly getAllowedEmailDomains?: LocalAgentEngineOptions['getAllowedEmailDomains']
  private readonly getCachedProviders?: () => AiProviderStatus[]

  private readonly adapters = new Map<AgentKind, AgentAdapter>()
  private codexAdapter: CodexAppServerAdapter
  private agyAdapter: AcpAgentAdapter
  private browserControlConfig: BrowserMcpConfig | null = null
  private computerControlConfig: ComputerMcpConfig | null = null
  private knowledgeMcpProvider: LocalAgentEngineOptions['getKnowledgeMcpConfig'] | null = null
  private workbenchMcpConfig: WorkbenchMcpConfig | null = null
  private subagentMcpServer: SubagentMcpServer | null = null
  private subagentMcpProvider: LocalAgentEngineOptions['getSubagentMcpConfig'] | null = null
  private codexRateLimitsListener: ((payload: Record<string, unknown>) => void) | null = null
  private readonly sessions = new Map<string, LocalSession>()
  private readonly turnControllers = new WeakMap<LocalSession, AbortController>()
  private readonly pausedQueues = new WeakSet<LocalSession>()
  private readonly interruptingForFollowUp = new WeakSet<LocalSession>()
  private readonly resumeQueueOnStop = new WeakSet<LocalSession>()
  private readonly turnSettledListeners = new Map<string, Set<() => void>>()
  private readonly dispatchingQueue = new WeakMap<LocalSession, { item: QueuedMessage; userMessage: LocalMessage }>()
  private readonly loadedSpaces = new Set<string>()
  private readonly saveTimers = new Map<string, NodeJS.Timeout>()
  private readonly pendingHandoffContexts = new Map<string, string>()
  private readonly pendingTurnContexts = new Map<string, string[]>()
  private readonly latestKnownGroupSeqByReqId = new Map<string, number>()
  private readonly forkLockedSessionIds = new Set<string>()
  private readonly nonClosableTurnSessionIds = new Set<string>()
  private readonly utilityQueues = new Map<string, Promise<unknown>>()
  private readonly utilityIdleTimers = new Map<string, NodeJS.Timeout>()
  private readonly utilityThreadCache = new Map<string, Map<string, UtilityThreadCacheEntry>>()
  private readonly catalogCache = new Map<AgentKind, AgentModelCatalog>()
  private readonly catalogRequests = new Map<AgentKind, Promise<AgentModelCatalog>>()
  private readonly capabilitiesCache = new Map<string, AgentCapabilitiesSnapshot>()
  private readonly sessionTitleEpochs = new Map<string, number>()
  private readonly pendingAutoTitlePromises = new Map<string, Promise<void>>()
  private readonly compactionControllers = new Map<string, AbortController>()
  private readonly autoCompactions = new Map<
    string,
    {
      controller: AbortController
      phase: CompactionPhase
      skipped: boolean
      completedOk: boolean
      error?: string
      promise: Promise<void>
      cancel: () => Promise<void>
    }
  >()
  private readonly autoCompactCooldownTurns = new Map<string, number>()
  private readonly postCompactRefreshSessions = new Set<string>()
  private readonly postCompactStageNoteRefreshSessions = new Set<string>()
  private readonly preCompactUtilityQueues = new Map<string, Promise<unknown>>()
  private readonly preCompactUtilityState = new Map<
    string,
    {
      externalThreadId: string | null
      turnsUsed: number
      estimatedTokens: number
      lastUsedAt: number
    }
  >()
  private initialized = false

  constructor(options: LocalAgentEngineOptions) {
    this.createUsageReporter = options.createUsageReporter
    this.userDataPath = path.resolve(options.userDataPath)
    this.spaceManager = options.spaceManager ?? new SpaceManager(this.userDataPath)
    let enterpriseKey = this.spaceManager.getEnterpriseSpaceKey()
    this.spaceManager.onChange(() => {
      const previous = enterpriseKey
      enterpriseKey = this.spaceManager.getEnterpriseSpaceKey()
      if (previous && previous !== enterpriseKey) {
        void this.disposeEnterpriseRuntimes(previous).catch(() => undefined)
      }
    })
    this.getMcpEnv = options.getMcpEnv
    this.getKnowledgeContext = options.getKnowledgeContext
    this.getPersonalPreferencesSnapshot = options.getPersonalPreferencesSnapshot
    this.getPersonalTagNetwork = options.getPersonalTagNetwork
    this.getSyncedSkillsSummary = options.getSyncedSkillsSummary
    this.getProject = options.getProject
    this.getSettings = options.getSettings
    this.onAcpQuota = options.onAcpQuota
    this.resolveDetectedBinary = options.resolveDetectedBinary
    this.getMainWindow = options.getMainWindow
    this.emitEvent = (event) => {
      const source = this.sessions.get(event.sessionId)
      if (!source) return
      if (event.type === 'queue_updated') event.lastUserMessageAt = lastUserMessageAt(source)
      const isActiveSubagent = this.isActiveSubagentSession(source)
      const parentSessionId = isActiveSubagent ? source.subagentMeta.parentSessionId : undefined
      const rootSessionId = isActiveSubagent ? this.resolveRootSessionId(source) : undefined
      const outgoing =
        (parentSessionId && !event.parentSessionId) || (rootSessionId && !event.rootSessionId)
          ? {
              ...event,
              ...(parentSessionId && !event.parentSessionId ? { parentSessionId } : {}),
              ...(rootSessionId && !event.rootSessionId ? { rootSessionId } : {})
            }
          : event
      options.emitEvent(outgoing, normalizeSpaceKey(source.spaceKey))
    }
    this.getBrowserControlConfig = options.getBrowserControlConfig
    this.withBrowserReadOnlyFreeze = options.withBrowserReadOnlyFreeze
    this.getComputerControlConfig = options.getComputerControlConfig
    this.withComputerReadOnlyFreeze = options.withComputerReadOnlyFreeze
    this.getKnowledgeMcpConfig = options.getKnowledgeMcpConfig
    this.getWorkbenchMcpConfig = options.getWorkbenchMcpConfig
    this.getStageNote = options.getStageNote
    this.workflowSuggestions = options.workflowSuggestions
    this.withWorkbenchReadOnlyFreeze = options.withWorkbenchReadOnlyFreeze
    this.withWorkbenchSessionReadOnlyFreeze = options.withWorkbenchSessionReadOnlyFreeze
    this.withPreCompactKnowledgeFreeze = options.withPreCompactKnowledgeFreeze
    this.getSubagentMcpConfig = options.getSubagentMcpConfig
    this.withSubagentReadOnlyFreeze = options.withSubagentReadOnlyFreeze
    this.personalWorktrees = options.personalWorktrees
    this.getAllowedEmailDomains = options.getAllowedEmailDomains
    this.getCachedProviders = options.getCachedProviders

    const resolveActiveIsolation = (): AgentRuntimeIsolation => {
      const p = this.spaceManager.getPaths()
      return {
        codexHomeDir: p.codexHomeDir,
        sharedCodexHomeDir: p.sharedCodexHomeDir,
        agyGeminiDir: p.agyGeminiDir,
        sharedAgyGeminiDir: p.sharedAgyGeminiDir,
        agyAppDataDirName: p.agyAppDataDirName
      }
    }

    this.codexAdapter = new CodexAppServerAdapter(
      options.getSettings,
      () => options.resolveDetectedBinary?.('codex') ?? null,
      resolveActiveIsolation,
      {
        resolveCodexAuthSourcePath: options.resolveCodexAuthSourcePath,
        resolveCodexAccountKey: options.resolveCodexAccountKey
      }
    )
    this.registerAdapter(this.codexAdapter)
    const accountSettings = (kind: AgentKind) => () => {
      const settings = options.getSettings()
      return { ...settings, agentExtraEnv: options.resolveAccountEnv?.(kind) ?? settings.agentExtraEnv }
    }
    this.agyAdapter = new AcpAgentAdapter(
      accountSettings('antigravity'),
      () => options.resolveDetectedBinary?.('antigravity') ?? null,
      resolveActiveIsolation,
      {
        resolveAgyAccountKey: options.resolveAgyAccountKey
      }
    )
    this.registerAdapter(this.agyAdapter)
    for (const kind of AGENT_KINDS) {
      if (isDedicatedProvider(kind)) continue
      this.registerAdapter(new AcpAgentAdapter(
        accountSettings(kind),
        () => options.resolveDetectedBinary?.(kind) ?? null, undefined, { kind, onQuotaUpdate: this.onAcpQuota }
      ))
    }
  }

  public syncCustomAgents(): void {
    const configured = this.getSettings().customAcpAgents ?? {}
    for (const [kind, adapter] of this.adapters) {
      if (!isCustomAgentKind(kind) || configured[kind]) continue
      this.adapters.delete(kind)
      this.invalidateProviderCache(kind)
      void adapter.disposeAll()
    }
    for (const kind of Object.keys(configured).filter(isCustomAgentKind)) {
      this.invalidateProviderCache(kind)
      if (!this.adapters.has(kind)) {
        this.registerAdapter(new AcpAgentAdapter(
          this.getSettings, () => this.resolveDetectedBinary?.(kind) ?? null, undefined, { kind, onQuotaUpdate: this.onAcpQuota }
        ))
      }
    }
  }

  public setBrowserControlConfig(config: BrowserMcpConfig | null): void {
    this.browserControlConfig = config
  }

  private resolveBrowserControlConfig(sessionId?: string): BrowserMcpConfig | null {
    const raw = this.browserControlConfig ?? this.getBrowserControlConfig?.() ?? null
    if (!raw) return null
    if (!sessionId) return raw
    try {
      const url = new URL(raw.mcpUrl)
      url.searchParams.set('session', sessionId)
      return { ...raw, mcpUrl: url.toString() }
    } catch {
      return raw
    }
  }

  public setComputerControlConfig(config: ComputerMcpConfig | null): void {
    this.computerControlConfig = config
  }

  private resolveComputerControlConfig(sessionId?: string): ComputerMcpConfig | null {
    if (process.platform !== 'darwin' || !this.getSettings().computerUseEnabled) {
      return null
    }
    const raw = this.computerControlConfig ?? this.getComputerControlConfig?.() ?? null
    if (!raw) return null
    if (!sessionId) return raw
    try {
      const mcpUrl = new URL(raw.mcpUrl)
      mcpUrl.searchParams.set('session', sessionId)
      const baseUrl = new URL(raw.baseUrl)
      baseUrl.searchParams.set('session', sessionId)
      return {
        ...raw,
        mcpUrl: mcpUrl.toString(),
        baseUrl: baseUrl.toString(),
        sessionId
      }
    } catch {
      return { ...raw, sessionId }
    }
  }

  public setKnowledgeMcpProvider(
    provider: LocalAgentEngineOptions['getKnowledgeMcpConfig'] | null
  ): void {
    this.knowledgeMcpProvider = provider
  }

  private resolveKnowledgeMcpConfig(
    session: LocalSession,
    options?: { review?: boolean; scheduled?: boolean; forceSessionId?: string }
  ): LocalKnowledgeMcpConfig | null {
    if (options?.review) return null
    const provider = this.knowledgeMcpProvider ?? this.getKnowledgeMcpConfig
    if (!provider) return null
    const spaceKey = normalizeSpaceKey(session.spaceKey)
    const isEnterprise = isEnterpriseSpaceKey(spaceKey)
    const isNonDirect =
      Boolean(options?.scheduled) ||
      Boolean(session.peerTask) ||
      Boolean(session.groupSessionId) ||
      session.sessionRole === 'requirement_bot' ||
      this.isHiddenBackgroundSession(session)

    if (!isEnterprise) {
      if (isNonDirect) return null
      return provider({
        sessionId: options?.forceSessionId ?? session.id,
        mode: 'personal_only',
        spaceKey
      })
    }

    return provider({
      sessionId: options?.forceSessionId ?? session.id,
      mode: isNonDirect ? 'enterprise_shared_only' : 'enterprise_direct',
      spaceKey
    })
  }

  public setWorkbenchMcpConfig(config: WorkbenchMcpConfig | null): void {
    this.workbenchMcpConfig = config
  }

  public setSubagentMcpServer(server: SubagentMcpServer | null): void {
    this.subagentMcpServer = server
  }

  public setSubagentMcpProvider(
    provider: LocalAgentEngineOptions['getSubagentMcpConfig'] | null
  ): void {
    this.subagentMcpProvider = provider
  }

  private isActiveSubagentSession(
    session: LocalSession | null | undefined
  ): session is LocalSession & { subagentMeta: SubagentMeta } {
    return Boolean(session && session.sessionRole === 'subagent' && session.subagentMeta?.parentSessionId)
  }

  private resolveRootSessionId(session: LocalSession): string | undefined {
    if (!this.isActiveSubagentSession(session)) return undefined
    const visited = new Set<string>([session.id])
    let cursor: LocalSession | undefined = session
    let rootId: string | undefined
    while (cursor && this.isActiveSubagentSession(cursor)) {
      const parentId = cursor.subagentMeta.parentSessionId
      if (!parentId || visited.has(parentId)) break
      visited.add(parentId)
      rootId = parentId
      cursor = this.sessions.get(parentId)
    }
    return rootId
  }

  private isDescendantSubagent(ancestorSessionId: string, candidate: LocalSession): boolean {
    if (!this.isActiveSubagentSession(candidate)) return false
    const visited = new Set<string>([candidate.id])
    let cursor: LocalSession | undefined = candidate
    while (cursor && this.isActiveSubagentSession(cursor)) {
      const parentId = cursor.subagentMeta.parentSessionId
      if (parentId === ancestorSessionId) return true
      if (!parentId || visited.has(parentId)) return false
      visited.add(parentId)
      cursor = this.sessions.get(parentId)
    }
    return false
  }

  private notifyTurnSettled(sessionId: string): void {
    const listeners = this.turnSettledListeners.get(sessionId)
    if (!listeners || listeners.size === 0) return
    this.turnSettledListeners.delete(sessionId)
    for (const cb of listeners) {
      try {
        cb()
      } catch {
        // ignore listener errors
      }
    }
  }

  private async waitForTurnSettled(session: LocalSession, timeoutMs: number): Promise<boolean> {
    if (!this.turnControllers.has(session) && session.status !== 'running' && session.status !== 'waiting_approval') {
      return true
    }
    return await new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const set = this.turnSettledListeners.get(session.id)
        set?.delete(onSettled)
        if (set && set.size === 0) this.turnSettledListeners.delete(session.id)
        resolve(ok)
      }
      const onSettled = () => finish(true)
      let set = this.turnSettledListeners.get(session.id)
      if (!set) {
        set = new Set()
        this.turnSettledListeners.set(session.id, set)
      }
      set.add(onSettled)
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref?.()
      if (!this.turnControllers.has(session) && session.status !== 'running' && session.status !== 'waiting_approval') {
        finish(true)
      }
    })
  }

  private resolveSubagentMaxDepth(): number {
    const envRaw = process.env.TBOAT_SUBAGENT_MAX_DEPTH
    if (envRaw !== undefined && envRaw.trim() !== '') {
      const parsed = Number(envRaw)
      if (Number.isFinite(parsed)) {
        return Math.max(1, Math.min(2, Math.floor(parsed)))
      }
    }
    const fromSettings = this.getSettings().subagentMaxDepth
    if (typeof fromSettings === 'number' && Number.isFinite(fromSettings)) {
      return Math.max(1, Math.min(2, Math.floor(fromSettings)))
    }
    return 1
  }

  private resolveSubagentMcpConfig(
    session: LocalSession,
    options?: { review?: boolean; scheduled?: boolean; knowledgeExtractionOnly?: boolean }
  ): SubagentMcpConfig | null {
    if (
      options?.review ||
      options?.scheduled ||
      options?.knowledgeExtractionOnly ||
      session.peerTask ||
      session.groupSessionId ||
      session.sessionRole === 'requirement_bot'
    ) {
      return null
    }
    const provider =
      this.subagentMcpProvider ??
      this.getSubagentMcpConfig ??
      (this.subagentMcpServer
        ? (input: {
            sessionId: string
            rootSessionId: string
            depth: number
            maxDepth: number
            ancestorIds: string[]
          }) => this.subagentMcpServer!.issueSessionConfig(input)
        : null)
    if (!provider) return null

    const ancestorIds: string[] = []
    let rootSessionId = session.id
    let depth = 0
    if (this.isActiveSubagentSession(session)) {
      const visited = new Set<string>([session.id])
      let cursorParentId: string | null = session.subagentMeta.parentSessionId
      while (cursorParentId && !visited.has(cursorParentId)) {
        visited.add(cursorParentId)
        ancestorIds.push(cursorParentId)
        rootSessionId = cursorParentId
        const parent = this.sessions.get(cursorParentId)
        cursorParentId = this.isActiveSubagentSession(parent)
          ? parent.subagentMeta.parentSessionId
          : null
      }
      depth =
        typeof session.subagentMeta.depth === 'number' && Number.isFinite(session.subagentMeta.depth)
          ? Math.max(0, Math.floor(session.subagentMeta.depth))
          : ancestorIds.length
    }
    const maxDepth = this.resolveSubagentMaxDepth()

    return provider({
      sessionId: session.id,
      rootSessionId,
      depth,
      maxDepth,
      ancestorIds
    })
  }

  private async withSubagentFreeze<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    if (this.subagentMcpServer) {
      return this.subagentMcpServer.withReadOnlyFreeze(sessionId, fn)
    }
    if (this.withSubagentReadOnlyFreeze) {
      return this.withSubagentReadOnlyFreeze(sessionId, fn)
    }
    return fn()
  }

  public getActiveAssistantMessageId(sessionId: string): string | null {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const msg = session.messages[i]!
      if (msg.role === 'assistant') return msg.id
    }
    return null
  }

  public mirrorSubagentState(
    parentSessionId: string,
    parentMessageId: string | null | undefined,
    agent: NativeSubagent
  ): void {
    const parent = this.sessions.get(parentSessionId)
    if (!parent) return
    let targetMsg: LocalMessage | undefined
    if (parentMessageId) {
      targetMsg = parent.messages.find((m) => m.id === parentMessageId && m.role === 'assistant')
      // Never re-attach an orphaned subagent card onto an unrelated earlier turn (e.g. after rewindSession)
      if (!targetMsg) return
    } else {
      for (let i = parent.messages.length - 1; i >= 0; i--) {
        if (parent.messages[i]!.role === 'assistant') {
          targetMsg = parent.messages[i]
          break
        }
      }
    }
    if (!targetMsg) return

    const now = new Date().toISOString()
    const agents = (targetMsg.subagents ??= [])
    const existing = agents.find((a) => a.id === agent.id)
    let merged: NativeSubagent
    if (existing) {
      merged = mergeExistingSubagentEntry(existing, agent, now).merged
    } else {
      merged = normalizeNewSubagentEntry(agent, agent.source ?? 'tboat', now)
      agents.push(merged)
    }
    parent.updatedAt = now
    this.scheduleSave(parent.id)
    this.emitEvent({
      type: 'subagent_updated',
      sessionId: parent.id,
      messageId: targetMsg.id,
      agent: structuredClone(merged)
    })
  }

  public mirrorChildSessionToParent(
    childSessionId: string,
    reason?: string,
    extra?: { error?: string | null; statusOverride?: string; messageOverride?: string | null }
  ): void {
    const child = this.sessions.get(childSessionId)
    if (!this.isActiveSubagentSession(child)) return

    let pendingApprovalCount = 0
    let pendingQuestionCount = 0
    const countBlocks = (blocks: readonly LocalMessageBlock[]) => {
      for (const b of blocks) {
        if (b.type === 'approval' && b.status === 'pending') pendingApprovalCount += 1
        if (b.type === 'ask_question' && b.status === 'pending') pendingQuestionCount += 1
      }
    }
    for (const msg of child.messages) {
      countBlocks(msg.blocks)
      for (const sub of msg.subagents ?? []) {
        if (sub.blocks) countBlocks(sub.blocks)
      }
    }

    const overlay = this.subagentMcpServer?.getChildStateOverlay(child.id)
    const persistedReport = child.subagentReportDone
      ? {
          outcome: child.subagentReportDone.outcome,
          summary: child.subagentReportDone.summary,
          files_modified: child.subagentReportDone.filesModified ?? [],
          reported_at: child.subagentReportDone.reportedAt
        }
      : undefined
    const effectiveReport = overlay?.reportDone ?? persistedReport
    const effectiveStopped = Boolean(overlay?.stopped || child.subagentStopped)
    const hasActiveQueuedFollowUp =
      child.queuedMessages.length > 0 && !this.pausedQueues.has(child) && child.status !== 'error'

    let status: string
    if (extra?.statusOverride) {
      status = extra.statusOverride
    } else if (overlay?.pendingParentQuestion) {
      status = 'waiting_parent'
    } else if (pendingApprovalCount > 0 || pendingQuestionCount > 0 || child.status === 'waiting_approval') {
      status = 'requires_action'
    } else if (reason === 'turn_aborted' || effectiveStopped) {
      status = 'cancelled'
    } else if (hasActiveQueuedFollowUp || child.status === 'running') {
      status = 'running'
    } else if (effectiveReport) {
      status = effectiveReport.outcome === 'failed' ? 'errored' : 'completed'
    } else if (child.status === 'error') {
      status = 'errored'
    } else {
      status = 'completed'
    }

    let message: string | null | undefined = extra?.messageOverride
    if (message === undefined) {
      if (overlay?.pendingParentQuestion) {
        message = overlay.pendingParentQuestion.question.slice(0, 300)
      } else if (effectiveReport?.summary) {
        message = effectiveReport.summary.slice(0, 300)
      } else if (status === 'completed') {
        for (let i = child.messages.length - 1; i >= 0; i--) {
          const msg = child.messages[i]!
          if (msg.role !== 'assistant') continue
          const conclusion = extractConclusionMarkdown(msg.blocks).trim()
          if (conclusion) {
            message = buildCompactSummary(conclusion, 300)
            break
          }
        }
      }
    }

    const error =
      extra?.error !== undefined
        ? extra.error
        : child.lastError ??
          (effectiveReport?.outcome === 'failed' ? effectiveReport.summary.slice(0, 300) : null)

    const pendingParentQuestion = overlay?.pendingParentQuestion
      ? {
          questionId: overlay.pendingParentQuestion.question_id,
          question: overlay.pendingParentQuestion.question,
          ...(overlay.pendingParentQuestion.options.length > 0
            ? { options: [...overlay.pendingParentQuestion.options] }
            : {}),
          createdAt: overlay.pendingParentQuestion.created_at
        }
      : null

    this.mirrorSubagentState(child.subagentMeta.parentSessionId, child.subagentMeta.parentMessageId, {
      id: child.subagentMeta.subagentId || child.id,
      source: 'tboat',
      childSessionId: child.id,
      agentType: child.agentType,
      role: child.subagentMeta.role ?? null,
      title: child.title,
      model: child.modelId ?? undefined,
      reasoningEffort: child.reasoningEffort ?? null,
      workspacePath: child.workspacePath,
      worktreeBranch: child.worktreeBranch,
      status,
      error,
      ...(message !== undefined ? { message } : {}),
      pendingParentQuestion,
      pendingApprovalCount,
      pendingQuestionCount,
      startedAt: child.createdAt,
      updatedAt: new Date().toISOString()
    })
  }

  private endWorkbenchTurn(sessionId: string, messageId?: string) {
    this.workflowSuggestions?.endTurn(sessionId, messageId)
  }

  private resolveWorkbenchMcpConfig(
    scope: WorkbenchMcpCallerScope = 'dev',
    devSessionId?: string
  ): WorkbenchMcpConfig | null {
    const raw = this.workbenchMcpConfig ?? this.getWorkbenchMcpConfig?.() ?? null
    if (!raw) return null
    const buildMcpUrl = (params: Record<string, string | null | undefined>): string => {
      try {
        const url = new URL(raw.mcpUrl)
        for (const [k, v] of Object.entries(params)) {
          if (v) url.searchParams.set(k, v)
        }
        return url.toString()
      } catch {
        return raw.mcpUrl
      }
    }
    const includeCallerSession = scope !== 'bot' && Boolean(this.withWorkbenchSessionReadOnlyFreeze)
    if (scope === 'sessions') {
      return raw.sessionsToken
        ? {
            baseUrl: raw.baseUrl,
            mcpUrl: devSessionId ? buildMcpUrl({ callerSession: devSessionId }) : raw.mcpUrl,
            token: raw.sessionsToken
          }
        : null
    }
    const token =
      scope === 'bot'
        ? raw.token
        : scope === 'read_only'
          ? (raw.readOnlyToken ?? raw.token)
          : (raw.devToken ?? raw.token)
    const key = scope === 'dev' && devSessionId && this.workflowSuggestions?.devSessionKey(devSessionId)
    return {
      baseUrl: raw.baseUrl,
      mcpUrl:
        key || includeCallerSession
          ? buildMcpUrl({
              devSession: key || undefined,
              callerSession: includeCallerSession ? devSessionId : undefined
            })
          : raw.mcpUrl,
      token
    }
  }

  private resolveNonPlanBotPermissionMode(): PermissionMode {
    const def = this.getSettings().defaultPermissionMode
    return !def || def === 'plan' ? 'accept_edits' : def
  }

  private migrateLegacyBotSessionInPlace(session: LocalSession): boolean {
    if (session.sessionRole !== 'requirement_bot') return false
    const version =
      typeof session.botProtocolVersion === 'number' && Number.isFinite(session.botProtocolVersion)
        ? session.botProtocolVersion
        : 1
    if (version >= 2) return false
    if (session.permissionMode === 'plan') {
      session.permissionMode = this.resolveNonPlanBotPermissionMode()
      session.approvalMode = session.permissionMode === 'full_auto' ? 'auto' : 'ask'
    }
    session.externalThreadId = null
    session.goal = null
    session.lastSyncedGroupSeq = 0
    session.lastPostedBotSeq = 0
    session.botProtocolVersion = 2
    session.updatedAt = new Date().toISOString()
    return true
  }

  /**
   * Records the latest known group chat seq for a requirement (called from IPC, WS, SSE)
   * so Turn 2+ dev sessions can short-circuit HTTP delta fetches with 0ms latency when up-to-date.
   */
  public recordRequirementGroupLatestSeq(requirementId: string, seq: number): void {
    if (!requirementId || typeof seq !== 'number' || !Number.isFinite(seq) || seq < 0) return
    const normalized = Math.floor(seq)
    const prev = this.latestKnownGroupSeqByReqId.get(requirementId) ?? -1
    if (normalized > prev) {
      this.latestKnownGroupSeqByReqId.set(requirementId, normalized)
    }
  }

  public getRequirementGroupLatestKnownSeq(requirementId: string): number | null {
    const val = this.latestKnownGroupSeqByReqId.get(requirementId)
    return typeof val === 'number' ? val : null
  }

  public async readAcpQuota(kind: AgentKind): Promise<unknown> {
    const adapter = this.adapters.get(kind)
    return adapter instanceof AcpAgentAdapter ? adapter.readAccountQuota() : null
  }

  public async readCodexRateLimits(cwd?: string): Promise<CodexRateLimitsRpcResult> {
    await this.init()
    const activeSpaceKey = this.spaceManager.getActiveSpaceKey()
    const activePaths = this.spaceManager.getPaths(activeSpaceKey)
    const resolvedCwd = cwd?.trim() ? path.resolve(cwd.trim()) : activePaths.scratchDir
    await mkdir(resolvedCwd, { recursive: true }).catch(() => undefined)
    return this.codexAdapter.readRateLimits(resolvedCwd, this.resolveSpaceIsolation(activeSpaceKey))
  }

  public setCodexRateLimitsListener(
    cb: ((payload: Record<string, unknown>) => void) | null
  ): void {
    this.codexRateLimitsListener = cb
    this.codexAdapter.setRateLimitsListener(cb)
  }

  private canUseSpace(spaceKey: string): boolean {
    return !isEnterpriseSpaceKey(spaceKey) || this.spaceManager.isCurrentEnterpriseSpace(spaceKey)
  }

  private resolveSpaceIsolation(spaceKey: string): AgentRuntimeIsolation {
    if (!this.canUseSpace(spaceKey)) throw new Error(tMain('enterprise.signInRequired'))
    const p = this.spaceManager.getPaths(spaceKey)
    return {
      codexHomeDir: p.codexHomeDir,
      sharedCodexHomeDir: p.sharedCodexHomeDir,
      agyGeminiDir: p.agyGeminiDir,
      sharedAgyGeminiDir: p.sharedAgyGeminiDir,
      agyAppDataDirName: p.agyAppDataDirName
    }
  }

  // A domain returned by a knowledge tool can inform the next turn in this
  // workspace. It must never become a saved preference or a permission.
  private readonly domainHints = new WeakMap<LocalSession, {
    domain: string; workspace: LocalSession['workspacePath']; requirement: LocalSession['requirementId']
  }>()

  private async resolveSessionMcpEnv(
    session: LocalSession, inferredDomain?: string
  ): Promise<TboatMcpEnv | null> {
    if (!this.spaceManager.isCurrentEnterpriseSpace(session.spaceKey)) return null
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race([
        Promise.resolve(this.getMcpEnv(session, inferredDomain)),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 4_000)
          timer.unref?.()
        })
      ])
    } catch {
      // Do not fall back to the wider personal node credential; never block local turns when enterprise is unreachable.
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async resolveTeamSummaryForSpace(
    spaceKey: string
  ): Promise<TboatSyncedSkillsSummary | null> {
    if (!this.spaceManager.isCurrentEnterpriseSpace(spaceKey)) {
      return null
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race([
        this.getSyncedSkillsSummary().catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 3_000)
          timer.unref?.()
        })
      ])
    } catch {
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  public registerAdapter(adapter: AgentAdapter): void {
    this.adapters.set(adapter.kind, adapter)
    if (adapter instanceof CodexAppServerAdapter) {
      this.codexAdapter = adapter
      adapter.setRateLimitsListener(this.codexRateLimitsListener)
    }
  }

  private isAgentEnabled(kind: AgentKind): boolean {
    return agentEnabled(this.getSettings().enabledAgents, kind)
  }

  public hasCachedModels(kind: AgentKind): boolean {
    return (this.catalogCache.get(kind)?.models.length ?? 0) > 0
  }

  public isCodexBusy(): boolean {
    if (this.codexAdapter.isBusy() || this.catalogRequests.has('codex')) return true
    for (const session of this.sessions.values()) {
      if (session.agentType !== 'codex') continue
      if (
        session.status === 'running' ||
        session.status === 'waiting_approval' ||
        this.forkLockedSessionIds.has(session.id)
      ) return true
    }
    for (const key of this.utilityQueues.keys()) {
      if (key.split('::')[1] === 'codex') return true
    }
    return false
  }

  public getCachedCatalogsSync(): Partial<Record<AgentKind, AgentModelCatalog>> {
    return Object.fromEntries(this.catalogCache)
  }

  public invalidateProviderCache(kind?: AgentKind): void {
    if (kind) {
      this.catalogRequests.delete(kind)
      this.catalogCache.delete(kind)
      for (const key of this.capabilitiesCache.keys()) {
        if (key.includes(`:${kind}:`)) {
          this.capabilitiesCache.delete(key)
        }
      }
      return
    }
    this.catalogRequests.clear()
    this.catalogCache.clear()
    this.capabilitiesCache.clear()
  }

  public onSkillsChanged(spaceKey: string): void {
    const normalized = normalizeSpaceKey(spaceKey)
    if (normalized !== PERSONAL_SPACE_KEY && !this.spaceManager.isCurrentEnterpriseSpace(normalized)) return
    this.invalidateSpaceCapabilitiesCache(normalized)
    const isolation = this.resolveSpaceIsolation(normalized)
    for (const adapter of this.adapters.values()) adapter.onSkillsChanged?.(isolation)
  }

  /**
   * Returns true when Antigravity has zero active/recent turns in `spaceKey` (covering BOTH
   * direct `agyGeminiDir` and shared-only `sharedAgyGeminiDir` overlays!) for at least `idleMs`
   * (default 5 min), allowing deferred routine AGY skill writes to flush without wiping KV cache.
   */
  public isAgyIdleForSkillFlush(spaceKey?: string | null, idleMs = 300_000): boolean {
    const targetSpace = spaceKey ? normalizeSpaceKey(spaceKey) : this.spaceManager.getActiveSpaceKey()
    const paths = this.spaceManager.getPaths(targetSpace)
    if (!this.agyAdapter.isIdleForSkillFlush(paths.agyGeminiDir, idleMs)) {
      return false
    }
    if (isEnterpriseSpaceKey(targetSpace) && paths.sharedAgyGeminiDir) {
      if (!this.agyAdapter.isIdleForSkillFlush(paths.sharedAgyGeminiDir, idleMs)) {
        return false
      }
    }
    return true
  }

  public invalidateSpaceCapabilitiesCache(spaceKey?: string): void {
    if (!spaceKey) {
      this.capabilitiesCache.clear()
      return
    }
    const normalized = normalizeSpaceKey(spaceKey)
    for (const key of this.capabilitiesCache.keys()) {
      if (key.startsWith(`${normalized}:`)) this.capabilitiesCache.delete(key)
    }
  }

  /**
   * Called after an AI agent account switch. Closes idle runtimes for the switched agent
   * immediately (while letting any actively streaming turn finish cleanly and respawn on
   * its next message via the updated account fingerprint) and clears cached model/utility state.
   */
  public async onAgentAccountChanged(kind: AgentKind): Promise<void> {
    this.invalidateProviderCache(kind)
    for (const [utilityKey, timer] of Array.from(this.utilityIdleTimers.entries())) {
      const [sKey, agent, lane] = utilityKey.split('::')
      if (agent !== kind) continue
      clearTimeout(timer)
      this.utilityIdleTimers.delete(utilityKey)
      const runtimeId = this.utilityRuntimeSessionId(sKey!, kind, lane || 'default')
      await this.adapters.get(kind)?.closeSession(runtimeId).catch(() => undefined)
    }
    for (const cacheId of Array.from(this.utilityThreadCache.keys())) {
      const parts = cacheId.split('::')
      if (parts[1] === kind) {
        this.utilityThreadCache.delete(cacheId)
      }
    }
    if (kind === 'codex') {
      await this.codexAdapter.closeIdleRuntimes()
    } else {
      const adapter = this.adapters.get(kind)
      if (adapter instanceof AcpAgentAdapter) await adapter.closeIdleRuntimes()
    }
  }

  public async init(): Promise<void> {
    await this.spaceManager.init()
    await this.ensureSpaceLoaded(PERSONAL_SPACE_KEY)
    const active = this.spaceManager.getActiveSpaceKey()
    if (active !== PERSONAL_SPACE_KEY) {
      await this.ensureSpaceLoaded(active)
    }
    this.initialized = true
  }

  public async ensureSpaceLoaded(spaceKey: string): Promise<void> {
    const normalized = normalizeSpaceKey(spaceKey)
    if (!this.canUseSpace(normalized)) return
    if (this.loadedSpaces.has(normalized)) return
    const paths = await this.spaceManager.ensureSpaceDirs(normalized)
    const files = await readdir(paths.sessionsDir).catch(() => [])
    for (const file of files) {
      if (!file.endsWith('.json') || file.startsWith('.')) continue
      try {
        const raw = await readFile(path.join(paths.sessionsDir, file), 'utf8')
        const parsed = JSON.parse(raw) as Partial<LocalSession> | null
        if (parsed && typeof parsed.id === 'string') {
          const rawRole = (parsed as { sessionRole?: string }).sessionRole
          if (
            rawRole === 'group_thread' ||
            (typeof parsed.groupSessionId === 'string' &&
              parsed.groupSessionId &&
              rawRole !== 'requirement_bot')
          ) {
            continue
          }
          const permMode = normalizePermissionMode(
            parsed.permissionMode,
            parsed.approvalMode,
            'accept_edits'
          )
          const loadedTitle =
            typeof parsed.title === 'string' && parsed.title ? parsed.title : tMain('engine.newChat')
          const loadedMessages = Array.isArray(parsed.messages) ? parsed.messages : []
          const migrated: LocalSession = {
            id: parsed.id,
            spaceKey: normalized,
            nativeSharingBlocked: parsed.nativeSharingBlocked === true ||
              (isEnterpriseSpaceKey(normalized) && parsed.spaceKey !== normalized),
            title: loadedTitle,
            titleSource: normalizeTitleSource(
              parsed.titleSource,
              loadedTitle,
              loadedMessages.length
            ),
            agentType: isAgentKind(parsed.agentType) ? parsed.agentType : 'codex',
            projectId: typeof parsed.projectId === 'string' ? parsed.projectId : null,
            pinned: Boolean(parsed.pinned),
            workspacePath: typeof parsed.workspacePath === 'string' ? parsed.workspacePath : null,
            additionalProjects: parsed.requirementId && Array.isArray(parsed.additionalProjects)
              ? parsed.additionalProjects : undefined,
            additionalDirectories: !parsed.requirementId && Array.isArray(parsed.additionalDirectories)
              ? parsed.additionalDirectories.filter((dir: string) => typeof dir === 'string' && path.isAbsolute(dir)) : undefined,
            externalThreadId:
              typeof parsed.externalThreadId === 'string' ? parsed.externalThreadId : null,
            taskId: typeof parsed.taskId === 'string' ? parsed.taskId : null,
            requirementId: typeof parsed.requirementId === 'string' ? parsed.requirementId : null,
            requirementCode:
              typeof parsed.requirementCode === 'string' ? parsed.requirementCode : null,
            requirementTitle:
              typeof parsed.requirementTitle === 'string' ? parsed.requirementTitle : null,
            requirementStageId:
              typeof parsed.requirementStageId === 'string' ? parsed.requirementStageId : null,
            tabOrder:
              typeof parsed.tabOrder === 'number' && Number.isFinite(parsed.tabOrder)
                ? parsed.tabOrder
                : null,
            worktreePath: typeof parsed.worktreePath === 'string' ? parsed.worktreePath : null,
            worktreeBranch: typeof parsed.worktreeBranch === 'string' ? parsed.worktreeBranch : null,
            personalWorktree: parsed.personalWorktree,
            peerTask: parsed.peerTask,
            groupSessionId:
              typeof parsed.groupSessionId === 'string' ? parsed.groupSessionId : null,
            lastSyncedGroupSeq:
              typeof parsed.lastSyncedGroupSeq === 'number' &&
              Number.isFinite(parsed.lastSyncedGroupSeq)
                ? Math.max(0, Math.floor(parsed.lastSyncedGroupSeq))
                : 0,
            lastPostedBotSeq:
              typeof parsed.lastPostedBotSeq === 'number' &&
              Number.isFinite(parsed.lastPostedBotSeq)
                ? Math.max(0, Math.floor(parsed.lastPostedBotSeq))
                : 0,
            botProtocolVersion:
              typeof parsed.botProtocolVersion === 'number' &&
              Number.isFinite(parsed.botProtocolVersion)
                ? parsed.botProtocolVersion
                : undefined,
            sessionRole:
              parsed.sessionRole === 'requirement_bot'
                ? 'requirement_bot'
                : parsed.sessionRole === 'subagent'
                  ? 'subagent'
                  : 'standard',
            subagentMeta: parsed.subagentMeta ?? null,
            promotedFromSubagentMeta: parsed.promotedFromSubagentMeta ?? null,
            subagentReportDone: parsed.subagentReportDone ?? null,
            subagentStopped: Boolean(parsed.subagentStopped),
            requirementGroupSessionId:
              typeof parsed.requirementGroupSessionId === 'string'
                ? parsed.requirementGroupSessionId
                : null,
            lastSyncedRequirementGroupSeq:
              typeof parsed.lastSyncedRequirementGroupSeq === 'number' &&
              Number.isFinite(parsed.lastSyncedRequirementGroupSeq)
                ? Math.max(0, Math.floor(parsed.lastSyncedRequirementGroupSeq))
                : 0,
            requirementContextEnabled: parsed.requirementContextEnabled !== false,
            syncedGroupMessageCount:
              typeof parsed.syncedGroupMessageCount === 'number' &&
              Number.isFinite(parsed.syncedGroupMessageCount)
                ? Math.max(0, Math.floor(parsed.syncedGroupMessageCount))
                : 0,
            enterpriseProjectId:
              typeof parsed.enterpriseProjectId === 'string' ? parsed.enterpriseProjectId : null,
            knowledgeDomain: typeof parsed.knowledgeDomain === 'string' ? parsed.knowledgeDomain : null,
            knowledgeContext: parsed.knowledgeContext ?? null,
            enterpriseDepartmentId:
              typeof parsed.enterpriseDepartmentId === 'string'
                ? parsed.enterpriseDepartmentId
                : null,
            modelId: typeof parsed.modelId === 'string' ? parsed.modelId : null,
            reasoningEffort: parsed.reasoningEffort ?? null,
            serviceTier: parsed.serviceTier === 'priority' ? 'priority' : 'default',
            permissionMode: permMode,
            approvalMode: permMode === 'full_auto' ? 'auto' : 'ask',
            status:
              parsed.status === 'running' || parsed.status === 'waiting_approval'
                ? 'idle'
                : (parsed.status ?? 'idle'),
            goal: parsed.goal,
            interrupted: parsed.interrupted || parsed.status === 'running' || parsed.status === 'waiting_approval',
            lastError: parsed.lastError ?? null,
            planSteps: Array.isArray(parsed.planSteps) ? parsed.planSteps : [],
            usage: parsed.usage ?? null,
            draftText: typeof parsed.draftText === 'string' ? parsed.draftText : '',
            queuedMessages: Array.isArray(parsed.queuedMessages) ? parsed.queuedMessages : [],
            lastTurnDurationMs:
              typeof parsed.lastTurnDurationMs === 'number' ? parsed.lastTurnDurationMs : null,
            messages: Array.isArray(parsed.messages) ? parsed.messages : [],
            changedFiles: Array.isArray(parsed.changedFiles) ? parsed.changedFiles : [],
            createdAt: parsed.createdAt || new Date().toISOString(),
            updatedAt: parsed.updatedAt || new Date().toISOString()
          }
          if (migrated.interrupted) {
            // RPC responders belonged to the previous process. Never revive a dead approval.
            const finalizeInterruptedBlocks = (blocks: LocalMessageBlock[]) => {
              for (const block of blocks) {
                if (block.type === 'approval' && block.status === 'pending') block.status = 'denied'
                if (block.type === 'ask_question' && isBlockingPrompt(block)) block.status = 'cancelled'
                if (block.type === 'thinking') block.done = true
                if ((block.type === 'tool_call' || block.type === 'generated_image') && block.status === 'running') {
                  block.status = 'failed'
                }
              }
            }
            finalizeInterruptedBlocks(migrated.messages.at(-1)?.blocks ?? [])
            const activeSubagentStatuses = new Set([
              'running',
              'in_progress',
              'pending',
              'queued',
              'requires_action',
              'waiting_approval',
              'waiting_question',
              'waiting_parent'
            ])
            for (const msg of migrated.messages) {
              for (const sub of msg.subagents ?? []) {
                if (sub.blocks) finalizeInterruptedBlocks(sub.blocks)
                sub.pendingApprovalCount = 0
                sub.pendingQuestionCount = 0
                sub.pendingParentQuestion = null
                if (!sub.status || activeSubagentStatuses.has(sub.status)) {
                  sub.status = 'interrupted'
                }
              }
            }
          }
          const didMigrateBotV2 = this.migrateLegacyBotSessionInPlace(migrated)
          if (!this.canUseSpace(normalized)) return
          this.sessions.set(migrated.id, migrated)
          if (didMigrateBotV2) {
            await this.saveSessionNow(migrated)
          }
        }
      } catch {
        // Ignore unreadable session files
      }
    }
    if (this.canUseSpace(normalized)) this.loadedSpaces.add(normalized)
  }

  public async getModelCatalog(
    options?: GetModelCatalogOptions
  ): Promise<Record<AgentKind, AgentModelCatalog>> {
    await this.init()
    const targetAgent: AgentKind | undefined =
      typeof options === 'string' ? options : options?.agentType
    const forceRefresh = typeof options === 'object' && Boolean(options?.refresh)
    const activeScratch = this.spaceManager.getPaths().scratchDir
    await mkdir(activeScratch, { recursive: true }).catch(() => undefined)

    const { enabledAgents } = this.getSettings()
    const agentsToFetch = targetAgent ? [targetAgent] : configuredAgents(enabledAgents)
    const errors: Partial<Record<AgentKind, string>> = {}

    await Promise.all(
      agentsToFetch.map(async (kind) => {
        if (!this.isAgentEnabled(kind)) {
          this.catalogRequests.delete(kind)
          this.catalogCache.delete(kind)
          return
        }
        if (!forceRefresh && this.catalogCache.has(kind)) return
        const adapter = this.adapters.get(kind)
        if (!adapter) return
        // An older probe must not publish a previous CLI's result after an upgrade.
        const request = (!forceRefresh && this.catalogRequests.get(kind)) ||
          adapter.getModelCatalog(activeScratch, forceRefresh)
        this.catalogRequests.set(kind, request)
        try {
          const catalog = await request
          if (this.catalogRequests.get(kind) === request) this.catalogCache.set(kind, catalog)
        } catch (err) {
          if (!forceRefresh) return
          if (targetAgent) throw err
          // One uninstalled or failed provider must not hide a successful sibling.
          const provider = this.getCachedProviders?.().find((p) => p.id === kind)
          if (provider?.installed !== false) {
            errors[kind] = err instanceof Error ? err.message : String(err)
          }
        } finally {
          if (this.catalogRequests.get(kind) === request) this.catalogRequests.delete(kind)
        }
      })
    )

    const result = (kind: AgentKind): AgentModelCatalog => {
      const cached = this.isAgentEnabled(kind) ? this.catalogCache.get(kind) : undefined
      const catalog = cached ?? {
        agentType: kind,
        models: [],
        defaultModelId: null,
        fetchedAt: new Date().toISOString()
      }
      return errors[kind] ? { ...catalog, refreshError: errors[kind] } : catalog
    }
    return agentRecord(result, enabledAgents)
  }

  private capabilityKey(spaceKey: string, agent: AgentKind, cwd: string): string {
    const paths = this.spaceManager.getPaths(spaceKey)
    const home = agent === 'codex' ? paths.codexHomeDir : agent === 'antigravity' ? paths.agyGeminiDir : ''
    return `${spaceKey}:${agent}:${home}:${path.resolve(cwd)}`
  }

  public async getCapabilities(
    options?: GetCapabilitiesOptions
  ): Promise<Record<AgentKind, AgentCapabilitiesSnapshot>> {
    await this.init()
    const activeSpaceKey = this.spaceManager.getActiveSpaceKey()
    const activePaths = this.spaceManager.getPaths(activeSpaceKey)
    const targetAgent: AgentKind | undefined =
      typeof options === 'string' ? options : options?.agentType
    const forceRefresh = typeof options === 'object' && Boolean(options?.refresh)
    const rawCwd = typeof options === 'object' ? options?.cwd : undefined
    const cwd = rawCwd?.trim() ? path.resolve(rawCwd.trim()) : activePaths.scratchDir
    await mkdir(cwd, { recursive: true }).catch(() => undefined)

    const { enabledAgents } = this.getSettings()
    const agentsToFetch = targetAgent ? [targetAgent] : configuredAgents(enabledAgents)
    const teamSummary = await this.resolveTeamSummaryForSpace(activeSpaceKey)
    const keys = agentRecord(kind => this.capabilityKey(activeSpaceKey, kind, cwd), enabledAgents)
    await Promise.all(agentsToFetch.map(async kind => {
      if (!this.isAgentEnabled(kind) || (!forceRefresh && this.capabilitiesCache.has(keys[kind]))) return
      const adapter = this.adapters.get(kind)
      if (!adapter) return
      this.capabilitiesCache.set(keys[kind], await adapter.getCapabilities(cwd))
    }))

    // Agents decide what is available in this project. TBoat only labels
    // native entries that come from its managed directory (and resolves verified
    // disk paths for ACP providers like Antigravity whose commands omit paths).
    const dedicatedManaged = new Map<
      DedicatedProvider,
      {
        dir: string
        applicableSkills: TboatSyncedSkillItem[]
        diskIndex: ManagedSkillDiskIndex
      }
    >()
    if (teamSummary) {
      const activeDedicated = (['codex', 'antigravity'] as const).filter(
        (kind) => this.isAgentEnabled(kind) && Boolean(this.capabilitiesCache.get(keys[kind]))
      )
      await Promise.all(
        activeDedicated.map(async (kind) => {
          const dir = getDedicatedSkillsDir(activePaths, kind)
          const applicableSkills = filterApplicableManagedSkills(teamSummary, kind)
          const diskIndex = await buildManagedSkillsDiskIndex(dir, applicableSkills)
          dedicatedManaged.set(kind, { dir, applicableSkills, diskIndex })
        })
      )
    }

    const snapshot = (kind: AgentKind): AgentCapabilitiesSnapshot => {
      const raw = this.isAgentEnabled(kind) && this.capabilitiesCache.get(keys[kind])
      if (!raw) return {
        agentType: kind, commands: [], skills: [], plugins: [], apps: [], mcpServers: [],
        fetchedAt: new Date().toISOString()
      }
      const managedCtx = isDedicatedProvider(kind) ? dedicatedManaged.get(kind) : undefined
      if (!managedCtx) return raw
      return {
        ...raw,
        skills: raw.skills.map((item) =>
          labelManagedBundleSkill(item, managedCtx.dir, managedCtx.applicableSkills, managedCtx.diskIndex)
        )
      }
    }
    return agentRecord(snapshot, enabledAgents)
  }

  public async searchFiles(
    agentType: AgentKind,
    cwd: string,
    query: string,
    limit = 30
  ): Promise<WorkspaceFileEntry[]> {
    await this.init()
    const activeScratch = this.spaceManager.getPaths().scratchDir
    const resolvedCwd = cwd?.trim() ? path.resolve(cwd.trim()) : activeScratch
    const adapter = this.adapters.get(agentType)
    if (adapter?.searchFiles) {
      const nativeResults = await adapter
        .searchFiles(resolvedCwd, query, limit)
        .catch(() => null)
      if (nativeResults && nativeResults.length > 0) {
        return nativeResults
      }
    }
    return searchWorkspaceFiles(resolvedCwd, query, limit)
  }

  public async listAvailableSkills(workspacePath?: string | null): Promise<AvailableSkillItem[]> {
    await this.init()
    const activeSpaceKey = this.spaceManager.getActiveSpaceKey()
    const activePaths = this.spaceManager.getPaths(activeSpaceKey)
    const teamSummary = await this.resolveTeamSummaryForSpace(activeSpaceKey)
    const cwd = workspacePath?.trim() ? path.resolve(workspacePath.trim()) : activePaths.scratchDir

    const dedicatedManaged = new Map<
      DedicatedProvider,
      {
        dir: string
        applicableSkills: TboatSyncedSkillItem[]
        diskIndex: ManagedSkillDiskIndex
      }
    >()
    if (teamSummary) {
      await Promise.all(
        (['codex', 'antigravity'] as const).map(async (kind) => {
          const dir = getDedicatedSkillsDir(activePaths, kind)
          const applicableSkills = filterApplicableManagedSkills(teamSummary, kind)
          const diskIndex = await buildManagedSkillsDiskIndex(dir, applicableSkills)
          dedicatedManaged.set(kind, { dir, applicableSkills, diskIndex })
        })
      )
    }

    const library = new Map<string, AvailableSkillItem>()
    const nativeRootBySkillId = new Map<string, AvailableSkillItem>()
    const seenSubSkills = new Set<string>()

    for (const kind of ['codex', 'antigravity'] as const) {
      const native = this.capabilitiesCache.get(this.capabilityKey(activeSpaceKey, kind, cwd))
      const managedCtx = dedicatedManaged.get(kind)
      for (const rawSkill of native?.skills ?? []) {
        const skill = managedCtx
          ? labelManagedBundleSkill(
              rawSkill,
              managedCtx.dir,
              managedCtx.applicableSkills,
              managedCtx.diskIndex
            )
          : rawSkill
        if (skill.parentSkillId && skill.subSkillPath) {
          const canonicalSubKey = `${skill.parentSkillId}\0${skill.subSkillPath}`
          if (seenSubSkills.has(canonicalSubKey)) continue
          seenSubSkills.add(canonicalSubKey)
          library.set(`sub:${canonicalSubKey}`, skill)
          continue
        }
        if (skill.managedSkillId && !nativeRootBySkillId.has(skill.managedSkillId)) {
          nativeRootBySkillId.set(skill.managedSkillId, skill)
        }
        library.set(skill.slug, skill)
      }
    }

    for (const skill of teamSummary?.skills ?? []) {
      if (skill.status !== 'active') continue
      const primaryBundleDir = skill.skillDir
        ? path.resolve(skill.skillDir)
        : path.dirname(path.resolve(skill.skillPath))
      const source = managedSkillSource(skill)

      // Prefer a verified native agent mirror root when available over primarySkillsDir.
      let preferredRootPath = skill.skillPath
      let preferredBundleDir = primaryBundleDir
      let preferredAgentType: AgentKind | undefined
      const existingNativeRoot = nativeRootBySkillId.get(skill.skillId)
      if (existingNativeRoot?.path) {
        preferredRootPath = existingNativeRoot.path
        preferredBundleDir = existingNativeRoot.bundleDir ?? path.dirname(path.resolve(existingNativeRoot.path))
        preferredAgentType = existingNativeRoot.agentType
      } else {
        for (const kind of ['codex', 'antigravity'] as const) {
          const mirrorRoot = dedicatedManaged.get(kind)?.diskIndex.rootBySlug.get(skill.slug)
          if (mirrorRoot) {
            preferredRootPath = mirrorRoot.rootSkillMd
            preferredBundleDir = mirrorRoot.rootDir
            preferredAgentType = kind
            break
          }
        }
      }

      library.set(skill.slug, {
        ...(existingNativeRoot ?? {}),
        managedSkillId: skill.skillId,
        managedVersion: existingNativeRoot?.managedVersion ?? skill.version,
        slug: skill.slug,
        name: skill.name,
        description: skill.description,
        path: preferredRootPath,
        bundleDir: preferredBundleDir,
        ...(preferredAgentType ? { agentType: preferredAgentType } : {}),
        source,
        enforcementMode: skill.enforcementMode,
        bundleHash: skill.bundleHash ?? undefined,
        fileCount: skill.fileCount,
        totalSize: skill.totalSize,
        containsScripts: skill.containsScripts,
        scriptCount: skill.scriptCount,
        subSkills: skill.subSkills,
        requires: skill.requires,
        effectiveDocsOnly: skill.effectiveDocsOnly
      })

      for (const sub of skill.subSkills ?? []) {
        const normalized = normalizeBundleFilePath(sub.path)
        if (!normalized.ok || normalized.path === 'SKILL.md' || !normalized.path.endsWith('/SKILL.md')) continue
        const canonicalSubKey = `${skill.skillId}\0${normalized.path}`
        if (seenSubSkills.has(canonicalSubKey)) continue

        // Prefer a verified native mirror sub-skill path (codex / antigravity) before falling back to primarySkillsDir.
        let resolvedSubPath: string | null = null
        let chosenBundleDir = primaryBundleDir
        let chosenAgentType: AgentKind | undefined
        for (const kind of ['codex', 'antigravity'] as const) {
          const mirrorSub = dedicatedManaged
            .get(kind)
            ?.diskIndex.subByCompositeSlug.get(`${skill.slug}/${sub.slug}`)
          if (mirrorSub && mirrorSub.subSkillPath === normalized.path) {
            resolvedSubPath = mirrorSub.resolvedSubPath
            chosenBundleDir = mirrorSub.rootDir
            chosenAgentType = kind
            break
          }
        }
        if (!resolvedSubPath) {
          const candidatePrimarySub = path.resolve(primaryBundleDir, ...normalized.path.split('/'))
          if (
            candidatePrimarySub.startsWith(`${primaryBundleDir}${path.sep}`) &&
            (await isRegularNonSymlinkFile(candidatePrimarySub))
          ) {
            resolvedSubPath = candidatePrimarySub
            chosenBundleDir = primaryBundleDir
          }
        }
        if (!resolvedSubPath) continue

        const subSlug = `${skill.slug}/${sub.slug}`
        seenSubSkills.add(canonicalSubKey)
        library.set(`sub:${canonicalSubKey}`, {
          slug: subSlug,
          name: sub.name || sub.slug,
          description: sub.description ?? '',
          path: resolvedSubPath,
          bundleDir: chosenBundleDir,
          ...(chosenAgentType ? { agentType: chosenAgentType } : {}),
          source,
          enforcementMode: skill.enforcementMode,
          parentSkillId: skill.skillId,
          parentSkillSlug: skill.slug,
          parentSkillName: skill.name,
          subSkillPath: normalized.path,
          effectiveDocsOnly: skill.effectiveDocsOnly
        })
      }
    }
    return [...library.values()]
  }

  private isHiddenBackgroundSession(s: LocalSession): boolean {
    return Boolean(s.groupSessionId) || s.sessionRole === 'requirement_bot'
  }

  private isSubagentSession(s: LocalSession): boolean {
    return s.sessionRole === 'subagent'
  }

  private isSidebarHiddenSession(s: LocalSession): boolean {
    return this.isHiddenBackgroundSession(s) || this.isSubagentSession(s)
  }

  public async listSessions(spaceKey?: string): Promise<LocalSessionSummary[]> {
    await this.init()
    const targetSpace = normalizeSpaceKey(spaceKey ?? this.spaceManager.getActiveSpaceKey())
    await this.ensureSpaceLoaded(targetSpace)
    return Array.from(this.sessions.values())
      .filter((s) => normalizeSpaceKey(s.spaceKey) === targetSpace && !this.isSidebarHiddenSession(s))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
        return b.updatedAt.localeCompare(a.updatedAt)
      })
      .map(toSummary)
  }

  public async listActiveSpaceSessionsIncludingSubagents(
    spaceKey?: string
  ): Promise<LocalSessionSummary[]> {
    await this.init()
    const targetSpace = normalizeSpaceKey(spaceKey ?? this.spaceManager.getActiveSpaceKey())
    await this.ensureSpaceLoaded(targetSpace)
    return Array.from(this.sessions.values())
      .filter((s) => normalizeSpaceKey(s.spaceKey) === targetSpace && !this.isHiddenBackgroundSession(s))
      .map(toSummary)
  }

  public async listSubagentSessions(parentSessionId: string): Promise<LocalSession[]> {
    await this.init()
    const parent = this.sessions.get(parentSessionId)
    const targetSpace = normalizeSpaceKey(parent?.spaceKey ?? this.spaceManager.getActiveSpaceKey())
    await this.ensureSpaceLoaded(targetSpace)
    const results: LocalSession[] = []
    const visited = new Set<string>([parentSessionId])
    const queue: string[] = [parentSessionId]
    while (queue.length > 0) {
      const currentParentId = queue.shift()!
      for (const s of this.sessions.values()) {
        if (
          this.isActiveSubagentSession(s) &&
          s.subagentMeta.parentSessionId === currentParentId &&
          !visited.has(s.id)
        ) {
          visited.add(s.id)
          results.push(s)
          queue.push(s.id)
        }
      }
    }
    return results
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((s) => structuredClone(s))
  }

  public async cancelSubagent(parentSessionId: string, subagentId: string): Promise<{ ok: boolean }> {
    await this.init()
    const child = Array.from(this.sessions.values()).find(
      (s) =>
        this.isDescendantSubagent(parentSessionId, s) &&
        (s.id === subagentId || s.subagentMeta?.subagentId === subagentId)
    )
    if (child) {
      await this.abortTurn(child.id)
      this.subagentMcpServer?.notifyChildStopped(child.id)
      this.mirrorChildSessionToParent(child.id, 'turn_aborted', { statusOverride: 'cancelled' })
      return { ok: true }
    }
    const parent = this.sessions.get(parentSessionId)
    if (!parent) return { ok: false }
    const adapter = this.adapters.get(parent.agentType)
    if (adapter?.cancelSubagent) {
      await adapter.cancelSubagent(parentSessionId, subagentId)
      return { ok: true }
    }
    return { ok: false }
  }

  public async promoteSubagentSession(childSessionId: string): Promise<LocalSession | null> {
    await this.init()
    const child = this.sessions.get(childSessionId)
    if (!child) return null
    if (child.sessionRole === 'subagent' || child.subagentMeta) {
      const prevMeta = child.subagentMeta ? structuredClone(child.subagentMeta) : null
      // Emit a final parent mirror update before detaching active subagent lineage
      if (this.isActiveSubagentSession(child)) {
        this.mirrorChildSessionToParent(child.id, 'promoted')
      }
      if (prevMeta) {
        child.promotedFromSubagentMeta = prevMeta
      }
      child.subagentMeta = null
      child.sessionRole = 'standard'
      child.updatedAt = new Date().toISOString()
      // Notify any waiting parent before revoking child token so next turn issues a fresh depth=0 token
      if (prevMeta?.parentSessionId) {
        this.subagentMcpServer?.notifyChildPromoted?.(prevMeta.parentSessionId, child.id)
      }
      this.subagentMcpServer?.revokeSessionToken(child.id)
      await this.saveSessionNow(child)
    }
    return structuredClone(child)
  }

  public async readSubagentTrace(
    parentSessionId: string,
    subagentId: string
  ): Promise<LocalMessageBlock[] | null> {
    await this.init()
    const parent = this.sessions.get(parentSessionId)
    if (!parent) return null
    // TBoat child sessions have full LocalSession state via listSubagentSessions; native subagents hydrate via adapter.
    if (this.sessions.has(subagentId)) return null
    const adapter = this.adapters.get(parent.agentType)
    if (!adapter?.readSubagentTrace) return null
    const spaceKey = normalizeSpaceKey(parent.spaceKey)
    const paths = this.spaceManager.getPaths(spaceKey)
    const cwd = parent.workspacePath || paths.scratchDir
    const isolation = this.resolveSpaceIsolation(spaceKey)
    const blocks = await adapter.readSubagentTrace(parentSessionId, subagentId, { cwd, isolation })
    if (!blocks || blocks.length === 0) return blocks

    let matchedMsg: LocalMessage | undefined
    let matchedAgent: NativeSubagent | undefined
    for (let i = parent.messages.length - 1; i >= 0; i--) {
      const msg = parent.messages[i]!
      const found = msg.subagents?.find((a) => a.id === subagentId)
      if (found) {
        matchedMsg = msg
        matchedAgent = found
        break
      }
    }
    if (matchedMsg && matchedAgent) {
      const existing = matchedAgent.blocks ?? []
      if (existing.length === 0) {
        matchedAgent.blocks = structuredClone(blocks)
      } else {
        const merged = [...existing]
        const byId = new Map(merged.map((b, idx) => [b.id, idx]))
        for (const incoming of blocks) {
          const idx = byId.get(incoming.id)
          if (idx === undefined) {
            byId.set(incoming.id, merged.length)
            merged.push(structuredClone(incoming))
          } else {
            const prev = merged[idx]!
            if (prev.type !== 'approval' && prev.type !== 'ask_question') {
              merged[idx] = structuredClone(incoming)
            }
          }
        }
        matchedAgent.blocks = merged
      }
      matchedAgent.updatedAt = new Date().toISOString()
      parent.updatedAt = matchedAgent.updatedAt
      this.scheduleSave(parent.id)
      this.emitEvent({
        type: 'subagent_updated',
        sessionId: parent.id,
        messageId: matchedMsg.id,
        agent: structuredClone(matchedAgent)
      })
    }
    return structuredClone(blocks)
  }

  public async replySubagentQuestion(
    parentSessionId: string,
    questionId: string,
    answer: string
  ): Promise<{ ok: boolean; error?: string }> {
    await this.init()
    if (!this.subagentMcpServer) {
      return { ok: false, error: 'Subagent MCP server is not running.' }
    }
    return this.subagentMcpServer.replySubagentQuestion(parentSessionId, questionId, answer)
  }

  public isQueuePaused(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    return session ? this.pausedQueues.has(session) : false
  }

  public async markSubagentSpawnFailed(
    childSessionId: string,
    error: string,
    clearWorktree = false
  ): Promise<void> {
    await this.init()
    const child = this.sessions.get(childSessionId)
    if (!child) return
    child.status = 'error'
    child.lastError = error
    if (clearWorktree) {
      child.personalWorktree = undefined
      child.worktreePath = null
      child.worktreeBranch = null
    }
    child.updatedAt = new Date().toISOString()
    await this.saveSessionNow(child)
  }

  public async interruptAndSend(
    sessionId: string,
    input: SendMessageInput
  ): Promise<{ ok: boolean; delivery?: 'interrupted_and_sent' | 'queued'; error?: string }> {
    await this.init()
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, error: tMain('engine.sessionNotFound') }
    const { error } = validateMessageInput(session, input)
    if (error) return { ok: false, error }

    this.interruptingForFollowUp.add(session)
    try {
      this.turnControllers.get(session)?.abort()
      this.compactionControllers.get(sessionId)?.abort()
      if (this.autoCompactions.has(sessionId)) {
        await this.cancelAutoCompaction(sessionId)
      }
      this.subagentMcpServer?.notifyParentAborted(sessionId)
      try {
        await this.adapters.get(session.agentType)?.abortTurn(sessionId)
      } catch {
        // Ignore adapter abort timeouts so follow-up delivery still proceeds cleanly
      }
      // Cascade-abort active children of this subagent if any
      const activeChildren = Array.from(this.sessions.values()).filter(
        (s) =>
          this.isActiveSubagentSession(s) &&
          s.subagentMeta.parentSessionId === sessionId &&
          (s.status === 'running' || s.status === 'waiting_approval' || this.turnControllers.has(s))
      )
      for (const child of activeChildren) {
        await this.abortTurn(child.id).catch(() => undefined)
      }

      await this.waitForTurnSettled(session, 3_000)

      // Explicitly clear pausedQueues and stopped markers before delivering follow-up
      this.pausedQueues.delete(session)
      session.interrupted = false
      session.subagentStopped = false
      session.subagentReportDone = null

      const restarted = await this.sendMessage(sessionId, { ...input, automated: true })
      if (restarted.ok) {
        return { ok: true, delivery: 'interrupted_and_sent' }
      }

      // If adapter is still winding down after 3s, mark resumeQueueOnStop so when turn_completed { stopped: true }
      // arrives it unpauses and immediately drains the queued follow-up instead of stranding it.
      this.resumeQueueOnStop.add(session)
      const queued = await this.enqueueMessage(sessionId, { ...input, automated: true })
      if (!queued.ok) {
        this.resumeQueueOnStop.delete(session)
        return { ok: false, error: queued.error ?? restarted.error ?? 'Failed to deliver follow-up.' }
      }
      // If turn settled between sendMessage and enqueueMessage, trigger drain right away
      if (session.status !== 'running' && session.status !== 'waiting_approval') {
        this.pausedQueues.delete(session)
        void this.drainNextQueuedMessage(session)
      }
      return { ok: true, delivery: 'queued' }
    } finally {
      this.interruptingForFollowUp.delete(session)
    }
  }

  public async searchHistory(query: string, sessionId?: string): Promise<SessionSearchHit[]> {
    const term = query.trim().toLocaleLowerCase()
    if (!term) return []
    const hits: SessionSearchHit[] = []
    // listSessions enforces space membership and omits private background workers.
    for (const summary of await this.listSessions()) {
      if (sessionId && summary.id !== sessionId) continue
      const messages = this.sessions.get(summary.id)?.messages ?? []
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]!
        if (msg.role === 'system') continue
        const body = [extractMessageText(msg), ...(msg.corrections ?? []).map(c => c.text)].filter(Boolean).join('\n')
        const index = body.toLocaleLowerCase().indexOf(term)
        if (index < 0) continue
        hits.push({
          sessionId: summary.id, messageId: msg.id, title: summary.title, createdAt: msg.createdAt,
          excerpt: (index > 36 ? '…' : '') + body.slice(Math.max(0, index - 36), index + term.length + 80).replace(/\s+/g, ' ')
        })
      }
    }
    return hits
  }

  public async listRequirementSessions(
    requirementId: string,
    spaceKey?: string
  ): Promise<LocalSessionSummary[]> {
    const all = await this.listSessions(spaceKey)
    return all
      .filter((s) => s.requirementId === requirementId)
      .sort((a, b) => {
        const oa = typeof a.tabOrder === 'number' ? a.tabOrder : Number.MAX_SAFE_INTEGER
        const ob = typeof b.tabOrder === 'number' ? b.tabOrder : Number.MAX_SAFE_INTEGER
        if (oa !== ob) return oa - ob
        return a.createdAt.localeCompare(b.createdAt)
      })
  }

  public countSessionsSync(spaceKey?: string): number {
    const targetSpace = normalizeSpaceKey(spaceKey ?? this.spaceManager.getActiveSpaceKey())
    let count = 0
    for (const s of this.sessions.values()) {
      if (normalizeSpaceKey(s.spaceKey) === targetSpace && !this.isSidebarHiddenSession(s)) count++
    }
    return count
  }

  public async getSession(id: string): Promise<LocalSession | null> {
    await this.init()
    const s = this.sessions.get(id)
    const spaceKey = normalizeSpaceKey(s?.spaceKey)
    const adapter = s && this.adapters.get(s.agentType)
    if (s?.status === 'idle' && adapter?.restoreGeneratedImages && this.canUseSpace(spaceKey)) {
      const restored = await adapter.restoreGeneratedImages(s.messages, this.resolveSpaceIsolation(spaceKey))
        .catch(() => false)
      if (this.sessions.get(id) !== s || !this.canUseSpace(spaceKey)) return null
      if (restored) await this.saveSessionNow(s)
    }
    return s ? structuredClone(s) : null
  }

  public async createSession(
    input: CreateLocalSessionInput,
    personalWorktree?: PersonalWorktree,
    peerTask?: LocalSession['peerTask'],
    extra?: { additionalDirectories?: string[]; additionalProjects?: ProjectMount[] }
  ): Promise<LocalSession> {
    const { session } = await this.openSession(input, {
      personalWorktree,
      peerTask,
      additionalDirectories: extra?.additionalDirectories,
      additionalProjects: extra?.additionalProjects
    })
    return session
  }

  public async openSession(
    input: CreateLocalSessionInput,
    { personalWorktree, peerTask, worktrees, sourceBranch, additionalDirectories, additionalProjects }: {
      additionalDirectories?: string[]
      additionalProjects?: ProjectMount[]
      personalWorktree?: PersonalWorktree
      peerTask?: LocalSession['peerTask']
      worktrees?: PersonalWorktrees
      sourceBranch?: string | null
    }
  ): Promise<{ session: LocalSession; created: boolean }> {
    await this.init()
    const settings = this.getSettings()
    const project = this.getProject(input.projectId, input.spaceKey)
    const spaceKey = normalizeSpaceKey(
      input.spaceKey ?? project?.spaceKey ?? this.spaceManager.getActiveSpaceKey()
    )
    await this.ensureSpaceLoaded(spaceKey)
    if (!this.canUseSpace(spaceKey)) {
      throw new Error(tMain('enterprise.signInRequired'))
    }

    const requestedAgent: AgentKind =
      input.agentType ?? project?.defaultAgentType ?? settings.defaultAgentType ?? 'codex'
    const fallbackEnabled = configuredAgents(settings.enabledAgents).find(
      (k) => agentEnabled(settings.enabledAgents, k)
    )
    const agentType: AgentKind =
      input.agentType !== undefined
        ? requestedAgent
        : agentEnabled(settings.enabledAgents, requestedAgent)
          ? requestedAgent
          : (fallbackEnabled ?? requestedAgent)
    const permissionMode = normalizePermissionMode(
      input.permissionMode ?? project?.defaultPermissionMode ?? settings.defaultPermissionMode,
      input.approvalMode,
      'accept_edits'
    )
    const useProjectModel = !project?.defaultAgentType || project.defaultAgentType === agentType
    const modelId =
      input.modelId !== undefined
        ? input.modelId
        : ((useProjectModel ? project?.defaultModelId : null) ?? settings.defaultModelByAgent[agentType] ?? null)
    const reasoningEffort =
      input.reasoningEffort !== undefined
        ? input.reasoningEffort
        : ((useProjectModel ? project?.defaultReasoningEffort : null) ?? settings.defaultEffortByAgent[agentType] ?? null)
    const serviceTier = input.serviceTier ?? settings.defaultServiceTier ?? 'default'

    const rawWs = input.workspacePath !== undefined ? input.workspacePath : project?.folderPath
    const sourcePath = rawWs?.trim() ? path.resolve(rawWs.trim()) : null

    // Match the resolved settings before allocating a branch, session file or server mirror.
    if (input.reuseEmpty && input.titleSource === 'default' && !input.initialSystemContext &&
        !input.taskId && !input.groupSessionId && !input.subagentMeta && input.sessionRole !== 'subagent' &&
        !peerTask && !personalWorktree) {
      for (const s of this.sessions.values()) {
        if (s.spaceKey !== spaceKey || s.projectId !== (input.projectId ?? null) ||
            s.requirementId !== (input.requirementId ?? null) || s.requirementStageId !== (input.requirementStageId ?? null) ||
            s.requirementGroupSessionId !== (input.requirementGroupSessionId ?? null) ||
            s.requirementContextEnabled !== (input.requirementContextEnabled !== false) ||
            s.agentType !== agentType || s.modelId !== modelId || s.reasoningEffort !== reasoningEffort ||
            s.serviceTier !== serviceTier || s.permissionMode !== permissionMode) continue
        if (s.titleSource !== 'default' || s.status !== 'idle' || s.pinned || s.taskId || s.peerTask ||
            this.isSidebarHiddenSession(s) || s.messages.length || s.draftText || s.queuedMessages.length ||
            s.externalThreadId || s.goal || s.additionalDirectories?.length || s.knowledgeDomain ||
            JSON.stringify(s.additionalProjects ?? []) !== JSON.stringify(additionalProjects ?? []) ||
            s.changedFiles.length || s.planSteps.length || this.pendingHandoffContexts.has(s.id)) continue
        if (input.isolate) {
          const item = s.personalWorktree
          if (!item || !worktrees || item.sourcePath !== sourcePath || item.workspacePath !== s.workspacePath ||
              (item.sourceWorktreeBranch ?? null) !== (sourceBranch ?? null)) continue
          if (!await worktrees.canReuse(item, input.isolate).catch(() => false)) continue
        } else if (s.personalWorktree || s.workspacePath !== sourcePath ||
            s.worktreePath !== (input.worktreePath ?? null) || s.worktreeBranch !== (input.worktreeBranch ?? null)) continue
        return { session: structuredClone(s), created: false }
      }
    }

    if (input.isolate && worktrees && sourcePath) {
      personalWorktree = await worktrees.create(sourcePath, input.isolate, undefined, sourceBranch)
    }
    const workspacePath = personalWorktree?.workspacePath ?? sourcePath

    const now = new Date().toISOString()
    const rawTitle = input.title?.trim() ?? ''
    const resolvedTitle = rawTitle || tMain('engine.newChat')
    const resolvedTitleSource: SessionTitleSource = isValidTitleSource(input.titleSource)
      ? input.titleSource
      : rawTitle && !isDefaultNewChatTitle(rawTitle)
        ? 'user'
        : 'default'
    const sessionId = randomUUID()
    const session: LocalSession = {
      id: sessionId,
      spaceKey,
      title: resolvedTitle,
      titleSource: resolvedTitleSource,
      agentType,
      projectId: project?.id ?? input.projectId ?? null,
      additionalDirectories: additionalDirectories?.length ? [...additionalDirectories] : undefined,
      additionalProjects: additionalProjects?.length ? structuredClone(additionalProjects) : undefined,
      pinned: Boolean(input.pinned),
      workspacePath,
      externalThreadId: null,
      taskId: spaceKey === PERSONAL_SPACE_KEY ? null : (input.taskId ?? null),
      requirementId: spaceKey === PERSONAL_SPACE_KEY ? null : (input.requirementId ?? null),
      requirementCode: spaceKey === PERSONAL_SPACE_KEY ? null : (input.requirementCode ?? null),
      requirementTitle: spaceKey === PERSONAL_SPACE_KEY ? null : (input.requirementTitle ?? null),
      requirementStageId:
        spaceKey === PERSONAL_SPACE_KEY ? null : (input.requirementStageId ?? null),
      tabOrder: typeof input.tabOrder === 'number' ? input.tabOrder : null,
      personalWorktree,
      peerTask,
      worktreePath: personalWorktree?.root ?? (input.worktreePath?.trim() ? path.resolve(input.worktreePath.trim()) : null),
      worktreeBranch: personalWorktree?.branch ?? (input.worktreeBranch?.trim() || null),
      groupSessionId: spaceKey === PERSONAL_SPACE_KEY ? null : (input.groupSessionId ?? null),
      lastSyncedGroupSeq:
        typeof input.lastSyncedGroupSeq === 'number' ? Math.max(0, Math.floor(input.lastSyncedGroupSeq)) : 0,
      lastPostedBotSeq: 0,
      botProtocolVersion:
        typeof input.botProtocolVersion === 'number' ? input.botProtocolVersion : undefined,
      sessionRole: input.sessionRole ?? 'standard',
      subagentMeta: input.subagentMeta
        ? { ...input.subagentMeta, subagentId: input.subagentMeta.subagentId || sessionId }
        : null,
      requirementGroupSessionId:
        spaceKey === PERSONAL_SPACE_KEY ? null : (input.requirementGroupSessionId ?? null),
      lastSyncedRequirementGroupSeq:
        typeof input.lastSyncedRequirementGroupSeq === 'number'
          ? Math.max(0, Math.floor(input.lastSyncedRequirementGroupSeq))
          : 0,
      requirementContextEnabled: input.requirementContextEnabled !== false,
      syncedGroupMessageCount: 0,
      enterpriseProjectId:
        spaceKey === PERSONAL_SPACE_KEY ? null : (input.enterpriseProjectId ?? null),
      enterpriseDepartmentId:
        spaceKey === PERSONAL_SPACE_KEY ? null : (input.enterpriseDepartmentId ?? null),
      modelId,
      reasoningEffort,
      serviceTier,
      permissionMode,
      approvalMode: permissionMode === 'full_auto' ? 'auto' : 'ask',
      status: 'idle',
      lastError: null,
      planSteps: [],
      usage: null,
      draftText: '',
      queuedMessages: [],
      lastTurnDurationMs: null,
      messages: [],
      changedFiles: [],
      createdAt: now,
      updatedAt: now
    }
    this.sessions.set(session.id, session)
    if (input.initialSystemContext?.trim()) {
      this.pendingHandoffContexts.set(session.id, input.initialSystemContext.trim())
    }
    await this.saveSessionNow(session)
    return { session: structuredClone(session), created: true }
  }

  public async setRequirementMounts(previous: LocalSession, mounts: ProjectMount[], fromAgent: boolean): Promise<void> {
    const session = this.sessions.get(previous.id)
    if (!session || !session.requirementId || session.requirementId !== previous.requirementId ||
        session.requirementStageId !== previous.requirementStageId || session.spaceKey !== previous.spaceKey ||
        session.personalWorktree || session.peerTask || this.isSidebarHiddenSession(session) ||
        !this.canUseSpace(normalizeSpaceKey(session.spaceKey)) ||
        JSON.stringify(projectMounts(session)) !== JSON.stringify(projectMounts(previous))) {
      throw new Error(tMain('engine.sessionNotFound'))
    }
    if (fromAgent ? session.status !== 'running' || session.messages.at(-1)?.id !== previous.messages.at(-1)?.id
      : session.status === 'running' || session.status === 'waiting_approval' || session.queuedMessages.length) {
      throw new Error(tMain('engine.busySend'))
    }
    // Preserve the running turn. The adapters reopen on a changed cwd or set of roots.
    Object.assign(session, mountedSessionFields(mounts))
    session.additionalDirectories = undefined
    session.updatedAt = new Date().toISOString()
    await this.saveSessionNow(session)
  }

  public async migrateSessionToRequirement(
    sessionId: string,
    options: EngineMigrateSessionToRequirementOptions
  ): Promise<EngineMigrateSessionToRequirementResult> {
    await this.init()
    const session = this.sessions.get(sessionId)
    if (
      !session ||
      this.isSidebarHiddenSession(session) ||
      session.groupSessionId ||
      session.sessionRole === 'requirement_bot' ||
      session.peerTask
    ) {
      throw new Error(tMain('engine.sessionNotFound'))
    }

    const spaceKey = normalizeSpaceKey(session.spaceKey)
    if (
      !isEnterpriseSpaceKey(spaceKey) ||
      !this.canUseSpace(spaceKey) ||
      (options.expectedSpaceKey && spaceKey !== normalizeSpaceKey(options.expectedSpaceKey))
    ) {
      throw new Error(tMain('enterprise.signInRequired'))
    }

    if (session.requirementId) {
      if (session.requirementId !== options.requirementId) {
        throw new Error(
          getMainIntlLocale().startsWith('zh')
            ? '当前会话已关联到其他需求，无法直接迁移。'
            : 'Session already belongs to another requirement.'
        )
      }
      return {
        session: structuredClone(session),
        summary: toSummary(session),
        alreadyAttached: true,
        workspaceChanged: false
      }
    }

    if (options.fromAgentTurn) {
      if (session.status !== 'running') {
        throw new Error(tMain('engine.busySend'))
      }
    } else if (
      session.status === 'running' ||
      session.status === 'waiting_approval' ||
      session.queuedMessages.length > 0
    ) {
      throw new Error(tMain('engine.busySend'))
    }

    let tabOrder = options.tabOrder ?? null
    if (tabOrder === null) {
      let maxOrder = -1
      for (const existing of this.sessions.values()) {
        if (
          normalizeSpaceKey(existing.spaceKey) === spaceKey &&
          existing.requirementId === options.requirementId &&
          !this.isSidebarHiddenSession(existing) &&
          existing.sessionRole !== 'requirement_bot' &&
          typeof existing.tabOrder === 'number'
        ) {
          maxOrder = Math.max(maxOrder, existing.tabOrder)
        }
      }
      tabOrder = maxOrder + 1
    }

    const prevWorkspace = session.workspacePath
    if (!options.fromAgentTurn) {
      // Drop any idle sessions-scoped MCP process so the next turn resumes with dev-scoped workbench MCP.
      await this.adapters.get(session.agentType)?.closeSession(session.id).catch(() => undefined)
    }

    session.requirementId = options.requirementId
    session.requirementCode = options.requirementCode ?? null
    session.requirementTitle = options.requirementTitle ?? null
    session.requirementStageId = options.requirementStageId ?? null
    session.requirementGroupSessionId = options.requirementGroupSessionId ?? null
    session.requirementContextEnabled = true
    session.lastSyncedRequirementGroupSeq = 0
    session.syncedGroupMessageCount = 0
    session.tabOrder = tabOrder
    session.additionalDirectories = undefined

    if (!options.keepExistingWorkspace && options.mounts) {
      Object.assign(session, mountedSessionFields(options.mounts))
    }

    const explicitTitle = options.title?.trim()
    if (explicitTitle) {
      const titleChanged = explicitTitle !== session.title || session.titleSource !== 'user'
      session.title = explicitTitle
      session.titleSource = 'user'
      this.bumpSessionTitleEpoch(session.id)
      if (titleChanged) {
        this.emitEvent({
          type: 'session_title_updated',
          sessionId: session.id,
          title: session.title,
          titleSource: session.titleSource
        })
      }
    } else if (
      session.titleSource === 'default' &&
      isDefaultNewChatTitle(session.title) &&
      options.requirementTitle?.trim()
    ) {
      const derivedTitle = options.requirementStageName?.trim()
        ? `${options.requirementStageName.trim()} · ${options.requirementTitle.trim()}`.slice(0, 36)
        : options.requirementTitle.trim().slice(0, 36)
      if (derivedTitle && derivedTitle !== session.title) {
        session.title = derivedTitle
        session.titleSource = 'ai'
        this.bumpSessionTitleEpoch(session.id)
        this.emitEvent({
          type: 'session_title_updated',
          sessionId: session.id,
          title: session.title,
          titleSource: session.titleSource
        })
      }
    }

    const workspaceChanged = session.workspacePath !== prevWorkspace

    // Resumed threads skip Turn-1 systemContext, so queue a one-shot requirement workbench
    // guidance + pointer block for the next turn when a thread already exists or is mid-turn.
    if (session.externalThreadId || options.fromAgentTurn) {
      const migrationParts = [
        buildStaticSessionStartWorkbenchGuidance(),
        buildStaticDevSessionRequirementPointer({
          requirementId: session.requirementId,
          requirementCode: session.requirementCode ?? null,
          requirementTitle: session.requirementTitle ?? null,
          stageId: session.requirementStageId ?? null,
          stageName: options.requirementStageName ?? null
        })
      ]
      if (workspaceChanged && session.workspacePath) {
        migrationParts.push(
          [
            '<workspace_migrated>',
            `This session was migrated into requirement ${session.requirementCode || session.requirementId}.`,
            `Active workspace path: ${session.workspacePath}${session.worktreeBranch ? ` (branch: ${session.worktreeBranch})` : ''}.`,
            'Use this workspace path for all subsequent file operations.',
            '</workspace_migrated>'
          ].join('\n')
        )
      }
      this.queueTurnContext(session.id, migrationParts.join('\n\n'))
    }

    session.updatedAt = new Date().toISOString()
    await this.saveSessionNow(session)
    return {
      session: structuredClone(session),
      summary: toSummary(session),
      alreadyAttached: false,
      workspaceChanged
    }
  }

  public async updateSession(
    id: string,
    patch: UpdateLocalSessionPatch
  ): Promise<LocalSession | null> {
    await this.init()
    const session = this.sessions.get(id)
    if (!session) return null

    const prevAgent = session.agentType
    const prevWorkspace = session.workspacePath

    if (session.requirementId && (patch.projectId !== undefined || patch.workspacePath !== undefined)) {
      // Project switches go through the mount resolver. Cleanup may detach a managed worktree.
      const original = session.personalWorktree?.sourcePath ?? this.getProject(session.projectId, session.spaceKey)?.folderPath
      if (patch.projectId !== undefined || !session.worktreePath || patch.workspacePath !== (original ?? null)) {
        throw new Error(tMain('workspace.outsideRoot'))
      }
    }

    if (patch.additionalDirectories !== undefined) {
      if (session.requirementId || !prevWorkspace || this.isHiddenBackgroundSession(session) ||
          session.spaceKey !== this.spaceManager.getActiveSpaceKey() || !this.canUseSpace(normalizeSpaceKey(session.spaceKey))) {
        throw new Error(tMain('engine.sessionNotFound'))
      }
      const primary = await realpath(prevWorkspace)
      const roots = new Set<string>()
      for (const dir of patch.additionalDirectories) {
        if (!path.isAbsolute(dir)) throw new Error(tMain('workspace.outsideRoot'))
        const resolved = await realpath(dir)
        if (!(await lstat(resolved)).isDirectory()) throw new Error(tMain('workspace.outsideRoot'))
        if (resolved !== primary) roots.add(resolved)
      }
      if (session.status === 'running' || session.status === 'waiting_approval' ||
          session.workspacePath !== prevWorkspace || this.sessions.get(id) !== session ||
          session.spaceKey !== this.spaceManager.getActiveSpaceKey()) {
        throw new Error(tMain('engine.busySend'))
      }
      // Both native clients bind roots when opening the session. Keep the
      // thread, but reopen the transport before the next prompt.
      await this.adapters.get(session.agentType)?.closeSession(id)
      session.additionalDirectories = [...roots]
    }

    if (typeof patch.title === 'string' && patch.title.trim()) {
      const nextTitle = patch.title.trim()
      const nextSource: SessionTitleSource = isValidTitleSource(patch.titleSource)
        ? patch.titleSource
        : 'user'
      const titleChanged = nextTitle !== session.title || session.titleSource !== nextSource
      session.title = nextTitle
      session.titleSource = nextSource
      this.bumpSessionTitleEpoch(session.id)
      if (titleChanged) {
        this.emitEvent({
          type: 'session_title_updated',
          sessionId: session.id,
          title: session.title,
          titleSource: session.titleSource
        })
      }
    } else if (isValidTitleSource(patch.titleSource)) {
      session.titleSource = patch.titleSource
      this.bumpSessionTitleEpoch(session.id)
    }
    if (patch.projectId !== undefined) {
      session.projectId = patch.projectId
    }
    if (typeof patch.pinned === 'boolean') {
      session.pinned = patch.pinned
    }
    if (typeof patch.draftText === 'string') {
      session.draftText = patch.draftText
    }
    if (isAgentKind(patch.agentType)) {
      if (patch.agentType !== prevAgent) {
        await this.adapters.get(prevAgent)?.closeSession(id)
        const handoff = buildHandoffSummary(session.messages)
        if (handoff) this.pendingHandoffContexts.set(id, handoff)
        session.agentType = patch.agentType
        const settings = this.getSettings()
        session.modelId = settings.defaultModelByAgent[patch.agentType] ?? null
        session.reasoningEffort = settings.defaultEffortByAgent[patch.agentType] ?? null
        session.externalThreadId = null
        session.goal = null
      }
    }
    if (patch.workspacePath !== undefined) {
      const nextPath = patch.workspacePath?.trim()
        ? path.resolve(patch.workspacePath.trim())
        : null
      if (nextPath !== prevWorkspace) {
        await this.adapters.get(session.agentType)?.closeSession(id)
        session.workspacePath = nextPath
        session.additionalDirectories = undefined
        session.externalThreadId = null
        session.goal = null
        if (session.personalWorktree) {
          session.personalWorktree = undefined
          session.worktreePath = null
          session.worktreeBranch = null
          session.changedFiles = []
        }
      }
    }
    if (patch.modelId !== undefined) session.modelId = patch.modelId
    if (patch.reasoningEffort !== undefined) session.reasoningEffort = patch.reasoningEffort
    if (patch.serviceTier === 'default' || patch.serviceTier === 'priority') {
      session.serviceTier = patch.serviceTier
    }
    if (patch.permissionMode || patch.approvalMode) {
      session.permissionMode = normalizePermissionMode(
        patch.permissionMode,
        patch.approvalMode,
        session.permissionMode
      )
      session.approvalMode = session.permissionMode === 'full_auto' ? 'auto' : 'ask'
    }
    if (patch.taskId !== undefined) {
      session.taskId = patch.taskId
    }
    if (patch.requirementId !== undefined) {
      session.requirementId = patch.requirementId
      if (patch.requirementId) session.additionalDirectories = undefined
    }
    if (patch.requirementStageId !== undefined) {
      session.requirementStageId = patch.requirementStageId
    }
    if (patch.tabOrder !== undefined) {
      session.tabOrder = patch.tabOrder
    }
    if (patch.worktreePath !== undefined) {
      session.worktreePath = patch.worktreePath?.trim()
        ? path.resolve(patch.worktreePath.trim())
        : null
    }
    if (patch.worktreeBranch !== undefined) {
      session.worktreeBranch = patch.worktreeBranch?.trim() || null
    }
    if (patch.groupSessionId !== undefined) {
      session.groupSessionId = patch.groupSessionId
    }
    if (typeof patch.lastSyncedGroupSeq === 'number' && Number.isFinite(patch.lastSyncedGroupSeq)) {
      session.lastSyncedGroupSeq = Math.max(0, Math.floor(patch.lastSyncedGroupSeq))
    }
    if (
      patch.sessionRole === 'standard' ||
      patch.sessionRole === 'requirement_bot' ||
      patch.sessionRole === 'subagent'
    ) {
      session.sessionRole = patch.sessionRole
    }
    if (patch.subagentMeta !== undefined) {
      session.subagentMeta = patch.subagentMeta
    }
    if (patch.promotedFromSubagentMeta !== undefined) {
      session.promotedFromSubagentMeta = patch.promotedFromSubagentMeta
    }
    if (patch.subagentReportDone !== undefined) {
      session.subagentReportDone = patch.subagentReportDone
    }
    if (typeof patch.subagentStopped === 'boolean') {
      session.subagentStopped = patch.subagentStopped
    }
    if (patch.requirementGroupSessionId !== undefined) {
      session.requirementGroupSessionId = patch.requirementGroupSessionId
    }
    if (
      typeof patch.lastSyncedRequirementGroupSeq === 'number' &&
      Number.isFinite(patch.lastSyncedRequirementGroupSeq)
    ) {
      session.lastSyncedRequirementGroupSeq = Math.max(
        0,
        Math.floor(patch.lastSyncedRequirementGroupSeq)
      )
    }
    if (typeof patch.requirementContextEnabled === 'boolean') {
      session.requirementContextEnabled = patch.requirementContextEnabled
    }
    if (
      typeof patch.syncedGroupMessageCount === 'number' &&
      Number.isFinite(patch.syncedGroupMessageCount)
    ) {
      session.syncedGroupMessageCount = Math.max(0, Math.floor(patch.syncedGroupMessageCount))
    }
    if (patch.enterpriseProjectId !== undefined) {
      session.enterpriseProjectId = patch.enterpriseProjectId
    }
    if (patch.enterpriseDepartmentId !== undefined) {
      session.enterpriseDepartmentId = patch.enterpriseDepartmentId
    }

    session.updatedAt = new Date().toISOString()
    // Draft-only updates can use debounced saves so typing feels instantaneous
    const onlyDraftChanged = Object.keys(patch).every((k) => k === 'draftText')
    if (onlyDraftChanged) {
      this.scheduleSave(session.id)
    } else {
      await this.saveSessionNow(session)
    }
    const shouldMirrorWorktreeOrCard =
      patch.workspacePath !== undefined ||
      patch.worktreePath !== undefined ||
      patch.worktreeBranch !== undefined ||
      patch.title !== undefined ||
      patch.modelId !== undefined
    if (shouldMirrorWorktreeOrCard && this.isActiveSubagentSession(session)) {
      this.mirrorChildSessionToParent(session.id, 'worktree_updated')
    }
    return structuredClone(session)
  }

  public async switchConfig(
    sessionId: string,
    patch: SwitchSessionConfigPatch
  ): Promise<LocalSession | null> {
    await this.init()
    const session = this.sessions.get(sessionId)
    if (!session) return null

    const prevAgent = session.agentType
    const switchingAgent =
      Boolean(patch.agentType) && patch.agentType !== prevAgent

    if (switchingAgent && patch.agentType) {
      await this.adapters.get(prevAgent)?.closeSession(sessionId)
      const handoff = buildHandoffSummary(session.messages)
      if (handoff) {
        this.pendingHandoffContexts.set(sessionId, handoff)
      }
      session.agentType = patch.agentType
      session.externalThreadId = null
      session.goal = null
      // Reset model/effort unless explicitly supplied for the new agent
      if (patch.modelId === undefined) {
        const settings = this.getSettings()
        session.modelId = settings.defaultModelByAgent[patch.agentType] ?? null
      }
      if (patch.reasoningEffort === undefined) {
        const settings = this.getSettings()
        session.reasoningEffort = settings.defaultEffortByAgent[patch.agentType] ?? null
      }
    }

    if (patch.modelId !== undefined) session.modelId = patch.modelId
    if (patch.reasoningEffort !== undefined) session.reasoningEffort = patch.reasoningEffort
    if (patch.serviceTier === 'default' || patch.serviceTier === 'priority') {
      session.serviceTier = patch.serviceTier
    }
    if (patch.permissionMode) {
      session.permissionMode = normalizePermissionMode(
        patch.permissionMode,
        undefined,
        session.permissionMode
      )
      session.approvalMode = session.permissionMode === 'full_auto' ? 'auto' : 'ask'
    }

    if (!switchingAgent) {
      await this.adapters
        .get(session.agentType)
        ?.applyLiveConfig?.(sessionId, {
          modelId: session.modelId,
          reasoningEffort: session.reasoningEffort,
          serviceTier: session.serviceTier,
          permissionMode: session.permissionMode
        })
        .catch(() => undefined)
    }

    session.updatedAt = new Date().toISOString()
    await this.saveSessionNow(session)

    this.emitEvent({
      type: 'session_config_updated',
      sessionId: session.id,
      agentType: session.agentType,
      modelId: session.modelId,
      reasoningEffort: session.reasoningEffort,
      serviceTier: session.serviceTier,
      permissionMode: session.permissionMode
    })

    return structuredClone(session)
  }

  public async forkSession(
    sessionId: string,
    upToMessageId?: string,
    personalWorktree?: PersonalWorktree
  ): Promise<LocalSession | null> {
    await this.init()
    const source = this.sessions.get(sessionId)
    if (!source || this.isSidebarHiddenSession(source) || !this.canUseSpace(normalizeSpaceKey(source.spaceKey)) ||
        source.spaceKey !== this.spaceManager.getActiveSpaceKey()) return null

    let clonedMessages: LocalMessage[]
    let isAtTip = true
    if (upToMessageId) {
      const idx = source.messages.findIndex((m) => m.id === upToMessageId)
      if (idx >= 0) {
        clonedMessages = structuredClone(source.messages.slice(0, idx + 1))
        isAtTip = idx === source.messages.length - 1
      } else {
        return null
      }
    } else {
      clonedMessages = structuredClone(source.messages)
    }

    const sourceSpaceKey = normalizeSpaceKey(source.spaceKey)
    const sourcePaths = this.spaceManager.getPaths(sourceSpaceKey)
    let nativeThreadId: string | null = null
    const tip = clonedMessages.at(-1)
    const sameThread = tip?.role === 'assistant' && tip.nativeThreadId === source.externalThreadId
    const point = source.externalThreadId ? {
      threadId: source.externalThreadId,
      isolation: this.resolveSpaceIsolation(sourceSpaceKey),
      lastTurnId: sameThread && source.agentType === 'codex' ? tip.nativeTurnId : undefined,
      messageId: sameThread && source.agentType === 'antigravity' ? tip.nativeMessageId : undefined
    } : undefined
    if (source.externalThreadId && (isAtTip || point?.lastTurnId || point?.messageId)) {
      const cwd = personalWorktree?.workspacePath || source.workspacePath || sourcePaths.scratchDir
      nativeThreadId =
        (await this.adapters
          .get(source.agentType)
          ?.forkThread?.(
            source.id,
            cwd,
            await this.resolveSessionMcpEnv(source),
            this.resolveBrowserControlConfig(),
            source.requirementId && source.requirementContextEnabled !== false ? this.resolveWorkbenchMcpConfig('dev') : null,
            point,
            this.resolveKnowledgeMcpConfig(source),
            this.resolveSubagentMcpConfig(source),
            source.sessionRole === 'requirement_bot' || this.isSubagentSession(source)
              ? null
              : this.resolveComputerControlConfig(source.id)
          )
          .catch(() => null)) ?? null
    }

    const now = new Date().toISOString()
    const forkedHasUserMsg = clonedMessages.some((m) => m.role === 'user')
    const forked: LocalSession = {
      ...structuredClone(source),
      sessionRole: 'standard',
      subagentMeta: null,
      promotedFromSubagentMeta: null,
      subagentReportDone: null,
      subagentStopped: false,
      nativeSharingBlocked: source.nativeSharingBlocked || Boolean(source.peerTask),
      peerTask: undefined,
      ...(personalWorktree ? {
        personalWorktree,
        additionalDirectories: [],
        additionalProjects: undefined,
        worktreePath: personalWorktree.root,
        worktreeBranch: personalWorktree.branch,
        workspacePath: personalWorktree.workspacePath,
        changedFiles: []
      } : {}),
      id: randomUUID(),
      spaceKey: sourceSpaceKey,
      title: tMain('engine.forkSuffix', { title: source.title }),
      titleSource: forkedHasUserMsg
        ? source.titleSource === 'user'
          ? 'user'
          : 'ai'
        : source.titleSource === 'user'
          ? 'user'
          : 'default',
      externalThreadId: nativeThreadId,
      ...(!isAtTip ? {
        planSteps: [...clonedMessages].reverse().find(item => item.planSteps?.length)?.planSteps ?? [],
        changedFiles: [],
        lastTurnDurationMs: tip?.durationMs ?? null,
        usage: null
      } : {}),
      goal: null,
      interrupted: false,
      pinned: false,
      status: 'idle',
      lastError: null,
      draftText: '',
      queuedMessages: [],
      messages: clonedMessages,
      createdAt: now,
      updatedAt: now
    }

    if (this.sessions.get(sessionId) !== source || sourceSpaceKey !== this.spaceManager.getActiveSpaceKey() ||
        !this.canUseSpace(sourceSpaceKey)) return null
    this.sessions.set(forked.id, forked)
    if (!nativeThreadId) {
      const handoff = buildHandoffSummary(clonedMessages)
      if (handoff) this.pendingHandoffContexts.set(forked.id, handoff)
    }
    await this.saveSessionNow(forked)
    return structuredClone(forked)
  }

  public async previewRewind(sessionId: string, messageId: string): Promise<RewindPreview> {
    await this.init()
    const session = this.rewindableSession(sessionId)
    const cut = session?.messages.findIndex(m => m.id === messageId && m.role === 'user') ?? -1
    if (!session || cut < 0) throw new Error(tMain('engine.messageNotFound'))
    return previewCheckpoint(session, cut)
  }

  private rewindableSession(sessionId: string): LocalSession | undefined {
    const session = this.sessions.get(sessionId)
    if (!session || this.isHiddenBackgroundSession(session) ||
        normalizeSpaceKey(session.spaceKey) !== this.spaceManager.getActiveSpaceKey()) return undefined
    return session
  }

  public async rewindSession(
    sessionId: string,
    messageId: string,
    options: RewindOptions = { mode: 'chat' }
  ): Promise<RewindSessionResult> {
    await this.init()
    const session = this.rewindableSession(sessionId)
    if (!session) return { ok: false, error: tMain('engine.sessionNotFound') }

    if (session.status === 'running' || session.status === 'waiting_approval' || this.forkLockedSessionIds.has(sessionId)) {
      return { ok: false, error: tMain('engine.busySend') }
    }
    if (this.autoCompactions.has(sessionId)) {
      await this.cancelAutoCompaction(sessionId)
    }

    const targetIdx = session.messages.findIndex((m) => m.id === messageId)
    if (targetIdx === -1) return { ok: false, error: tMain('engine.messageNotFound') }

    // Walk back to the user message owning this turn if user clicked rewind on an assistant reply
    let cutIdx = targetIdx
    while (cutIdx > 0 && session.messages[cutIdx]!.role !== 'user') {
      cutIdx--
    }
    const rewoundUserMsg = session.messages[cutIdx]!
    if (options.mode !== 'chat') {
      if (options.mode !== 'code' && options.mode !== 'both') return { ok: false, error: tMain('engine.messageNotFound') }
      this.forkLockedSessionIds.add(sessionId)
      try {
        await restoreCheckpoint(session, cutIdx, options, () => this.rewindableSession(sessionId) === session)
        if (options.mode === 'code') {
          session.updatedAt = new Date().toISOString()
          await this.saveSessionNow(session)
          return { ok: true, session: structuredClone(session) }
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      } finally {
        this.forkLockedSessionIds.delete(sessionId)
      }
    }
    const restoredText = rewoundUserMsg.role === 'user' ? extractMessageText(rewoundUserMsg) : ''
    const restoredAttachments =
      rewoundUserMsg.role === 'user' ? structuredClone(rewoundUserMsg.attachments ?? []) : []

    const truncatedMessageIds = new Set(session.messages.slice(cutIdx).map((m) => m.id))
    this.nonClosableTurnSessionIds.delete(sessionId)
    this.subagentMcpServer?.notifyParentCleared(sessionId)
    const truncatedChildren = Array.from(this.sessions.values()).filter(
      (s) =>
        this.isActiveSubagentSession(s) &&
        s.subagentMeta.parentSessionId === sessionId &&
        Boolean(s.subagentMeta.parentMessageId) &&
        truncatedMessageIds.has(s.subagentMeta.parentMessageId!)
    )
    for (const child of truncatedChildren) {
      if (child.status === 'running' || child.status === 'waiting_approval' || this.turnControllers.has(child)) {
        await this.abortTurn(child.id).catch(() => undefined)
      } else {
        this.subagentMcpServer?.notifyChildStopped(child.id)
      }
    }

    session.messages = session.messages.slice(0, cutIdx)
    session.planSteps = []
    session.status = 'idle'
    session.lastError = null
    session.draftText = restoredText
    session.externalThreadId = null
    session.goal = null
    session.updatedAt = new Date().toISOString()

    await this.adapters.get(session.agentType)?.closeSession(sessionId)
    const handoff = buildHandoffSummary(session.messages)
    if (handoff) {
      this.pendingHandoffContexts.set(sessionId, handoff)
    } else {
      this.pendingHandoffContexts.delete(sessionId)
    }

    await this.saveSessionNow(session)
    return {
      ok: true,
      session: structuredClone(session),
      restoredText,
      restoredAttachments
    }
  }

  private countMeaningfulUserMessagesSinceLastCompaction(session: LocalSession): number {
    let startIdx = 0
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      if (session.messages[i]?.role === 'system') {
        startIdx = i + 1
        break
      }
    }
    let count = 0
    for (let i = startIdx; i < session.messages.length; i += 1) {
      const m = session.messages[i]
      if (!m || m.role !== 'user') continue
      if ((m.text && m.text.trim().length > 0) || (m.attachments && m.attachments.length > 0)) {
        count += 1
      }
    }
    return count
  }

  private getCompactionPreferences(): {
    autoCompactEnabled: boolean
    autoCompactThreshold: number
  } {
    const settings = this.getSettings()
    const autoCompactEnabled = settings.autoCompactEnabled !== false
    const rawPercent = settings.autoCompactThresholdPercent
    const clampedPercent =
      typeof rawPercent === 'number' && Number.isFinite(rawPercent)
        ? Math.max(
            MIN_AUTO_COMPACT_THRESHOLD_PERCENT,
            Math.min(MAX_AUTO_COMPACT_THRESHOLD_PERCENT, Math.round(rawPercent))
          )
        : DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT
    return {
      autoCompactEnabled,
      autoCompactThreshold: clampedPercent / 100
    }
  }

  private canAutoCompactSession(session: LocalSession): boolean {
    if (!session.externalThreadId) return false
    if (this.isSidebarHiddenSession(session)) return false
    if (session.peerTask || session.groupSessionId || session.sessionRole === 'requirement_bot') {
      return false
    }
    if (!this.adapters.get(session.agentType)) return false
    return this.countMeaningfulUserMessagesSinceLastCompaction(session) >= 2
  }

  private resolveAllowNativeMemories(
    session: LocalSession,
    sessionPaths: SpacePaths,
    options?: { review?: boolean; scheduled?: boolean }
  ): boolean | 'read_only' {
    const sessionSpaceKey = normalizeSpaceKey(session.spaceKey)
    const isGroupOrBot =
      this.isSidebarHiddenSession(session) ||
      Boolean(session.groupSessionId) ||
      session.sessionRole === 'requirement_bot'
    if (
      options?.review ||
      options?.scheduled ||
      session.peerTask ||
      session.nativeSharingBlocked ||
      !sessionPaths.hasCodexIdentity
    ) {
      return false
    }
    // Enterprise group chats & Requirement Bot MUST NOT read the host employee's 1:1 native Codex memories!
    if (isEnterpriseSpaceKey(sessionSpaceKey) && isGroupOrBot) {
      return false
    }
    return isGroupOrBot || session.syncedGroupMessageCount ? 'read_only' : true
  }

  private enqueuePreCompactUtility<T>(spaceKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.preCompactUtilityQueues.get(spaceKey) ?? Promise.resolve()
    const run = prev.catch(() => undefined).then(task)
    const tracked = run.then(
      () => undefined,
      () => undefined
    )
    this.preCompactUtilityQueues.set(spaceKey, tracked)
    void tracked.finally(() => {
      if (this.preCompactUtilityQueues.get(spaceKey) === tracked) {
        this.preCompactUtilityQueues.delete(spaceKey)
      }
    })
    return run
  }

  private canRunPreCompactExtraction(session: LocalSession): boolean {
    const sessionSpaceKey = normalizeSpaceKey(session.spaceKey)
    if (isEnterpriseSpaceKey(sessionSpaceKey)) {
      if (!this.spaceManager.isCurrentEnterpriseSpace(sessionSpaceKey)) return false
      if (session.nativeSharingBlocked) return false
    }
    return this.canAutoCompactSession(session)
  }

  private computeContextOccupancy(session: LocalSession): number | null {
    const usage = session.usage
    if (!usage) return null
    const catalog = this.getCachedCatalogsSync()[session.agentType]
    const contextWindow = resolveContextWindow3Tier({
      liveContextWindow: typeof usage.contextWindow === 'number' && usage.contextWindow > 0 ? usage.contextWindow : null,
      modelId: session.modelId ?? catalog?.defaultModelId,
      catalog
    })
    if (!contextWindow || contextWindow <= 0) return null
    // OpenAI/Codex `inputTokens` ALREADY includes `cachedTokens` as a subset (do NOT double-count!);
    // Antigravity `inputTokens` is uncached-only, so AGY occupancy is `inputTokens + cachedTokens`.
    const occupied =
      usage.usedTokens > 0
        ? usage.usedTokens
        : session.agentType === 'codex'
          ? (typeof usage.inputTokens === 'number' ? usage.inputTokens : (usage.cachedTokens ?? 0))
          : typeof usage.inputTokens === 'number' || typeof usage.cachedTokens === 'number'
            ? (usage.inputTokens ?? 0) + (usage.cachedTokens ?? 0)
            : 0
    if (occupied <= 0) return null
    return occupied / contextWindow
  }

  private buildSanitizedPreCompactSummary(
    session: LocalSession,
    maxChars = PRE_COMPACT_UTILITY_SUMMARY_MAX_CHARS
  ): string {
    const sessionSpaceKey = normalizeSpaceKey(session.spaceKey)
    const allowedEmailDomains = isEnterpriseSpaceKey(sessionSpaceKey)
      ? this.getAllowedEmailDomains?.(sessionSpaceKey)
      : undefined
    const msgs = session.messages
    let startIdx = 0
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.role === 'system') {
        startIdx = i + 1
        break
      }
    }
    const recent = msgs
      .slice(startIdx)
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-16)

    const lines: string[] = []
    for (const m of recent) {
      const raw = extractMessageText(m).replace(/\s+/g, ' ').trim()
      if (!raw) continue
      const sanitized = sanitizeKnowledgeText(
        raw,
        allowedEmailDomains && allowedEmailDomains.length > 0 ? { allowedEmailDomains } : undefined
      )
      if (sanitized.blocked) continue
      const text = sanitized.text.trim()
      if (!text) continue
      const roleTag = m.role === 'user' ? '[user]' : '[assistant]'
      const clipped = text.length > 360 ? `${text.slice(0, 357)}...` : text
      lines.push(`${roleTag} ${clipped}`)
    }

    if (lines.length === 0) return ''
    const chosen: string[] = []
    let total = 0
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!
      const needed = (chosen.length > 0 ? 1 : 0) + line.length
      if (total + needed > maxChars) {
        if (chosen.length === 0) {
          chosen.unshift(line.slice(0, maxChars))
        }
        break
      }
      chosen.unshift(line)
      total += needed
    }
    const joined = chosen.join('\n')
    return joined.length <= maxChars ? joined : joined.slice(0, maxChars)
  }

  private formatCompactMessageText(
    native: boolean,
    extractedItems: ExtractedKnowledgeItem[]
  ): string {
    const count = extractedItems.length
    if (count > 0) {
      const allPersonal = extractedItems.every((item) => item.scope === 'personal')
      if (allPersonal) {
        if (getMainIntlLocale().startsWith('zh')) {
          return `上下文已压缩 · 已沉淀 ${count} 条个人记忆/技能`
        }
        return `Context compacted · Saved ${count} personal knowledge ${count === 1 ? 'item' : 'items'}`
      }
      if (getMainIntlLocale().startsWith('zh')) {
        return `上下文已压缩 · 已同步 ${count} 条团队知识`
      }
      return `Context compacted · Synced ${count} team knowledge ${count === 1 ? 'item' : 'items'}`
    }
    return tMain(native ? 'engine.compactNativeDone' : 'engine.compactFallbackDone')
  }

  private async runPreCompactExtraction(
    session: LocalSession,
    options: { signal: AbortSignal }
  ): Promise<ExtractedKnowledgeItem[]> {
    if (options.signal.aborted || !this.canRunPreCompactExtraction(session)) return []
    const adapter = this.adapters.get(session.agentType)
    if (!adapter || !session.externalThreadId) return []

    const sessionSpaceKey = normalizeSpaceKey(session.spaceKey)
    const sessionPaths = await this.spaceManager.ensureSpaceDirs(sessionSpaceKey).catch(() => null)
    if (!sessionPaths || options.signal.aborted) return []

    const isEnterprise = isEnterpriseSpaceKey(sessionSpaceKey)
    const mcpEnv = isEnterprise ? await this.resolveSessionMcpEnv(session).catch(() => null) : null
    if (options.signal.aborted) return []

    const knowledgeMcp = this.resolveKnowledgeMcpConfig(session)
    // Support BOTH Personal Space AND Offline Enterprise Space (using local personal knowledgeMcp!)
    if (!knowledgeMcp && !mcpEnv) return []

    const isPersonalOnlyExtraction = !isEnterprise || !mcpEnv
    const extractionPrompt = isPersonalOnlyExtraction
      ? PERSONAL_PRE_COMPACT_EXTRACTION_PROMPT
      : PRE_COMPACT_EXTRACTION_PROMPT

    const withPhysicalWriteFreeze = async <T>(fn: () => Promise<T>): Promise<T> => {
      const runWithSubagentGuard = () => this.withSubagentFreeze(session.id, fn)
      const runWithKnowledgeGuard = () =>
        this.withPreCompactKnowledgeFreeze
          ? this.withPreCompactKnowledgeFreeze(session.id, runWithSubagentGuard)
          : runWithSubagentGuard()
      const runWithWorkbenchFreeze = () =>
        this.withWorkbenchSessionReadOnlyFreeze
          ? this.withWorkbenchSessionReadOnlyFreeze(session.id, runWithKnowledgeGuard)
          : session.requirementId && this.withWorkbenchReadOnlyFreeze
            ? this.withWorkbenchReadOnlyFreeze(session.requirementId, runWithKnowledgeGuard)
            : runWithKnowledgeGuard()
      const runWithBrowserFreeze = () =>
        this.withBrowserReadOnlyFreeze
          ? this.withBrowserReadOnlyFreeze(runWithWorkbenchFreeze, session.id)
          : runWithWorkbenchFreeze()
      return this.withComputerReadOnlyFreeze
        ? this.withComputerReadOnlyFreeze(runWithBrowserFreeze, session.id)
        : runWithBrowserFreeze()
    }

    // AGY `'auto'` (`full_auto`) / `'accept-edits'` (`accept_edits`) mode:
    // NEVER run unguarded hidden extraction on an auto-write main session, and NEVER call `set_mode`!
    // Route pre-compact extraction to a serialized, warm reusable `'default'`-mode sandboxed Utility session
    // (`cwd = scratchDir`, `browserMcp: null`, `workbenchMcp: null`; rotate every 10 turns or 25k tokens
    // OR on source-session change via explicit `resetThread: shouldRotate`; feed <= 2,500-char L0/L1 sanitized summary).
    if (
      session.agentType !== 'codex' &&
      (session.permissionMode === 'full_auto' || session.permissionMode === 'accept_edits')
    ) {
      return await this.enqueuePreCompactUtility(sessionSpaceKey, async () => {
        if (options.signal.aborted) return []
        const sanitizedSummary = this.buildSanitizedPreCompactSummary(
          session,
          PRE_COMPACT_UTILITY_SUMMARY_MAX_CHARS
        )
        if (!sanitizedSummary || options.signal.aborted) return []

        const utilSessionId = this.utilityRuntimeSessionId(
          sessionSpaceKey,
          session.agentType,
          'pre_compact_sandbox'
        )
        const utilKey = `${sessionSpaceKey}::${session.id}::${
          mcpEnv ? `${mcpEnv.TBOAT_MCP_URL}::${mcpEnv.TBOAT_MCP_TOKEN}` : 'personal_only'
        }`
        const prevState = this.preCompactUtilityState.get(utilKey)
        const shouldRotate =
          !prevState ||
          !prevState.externalThreadId ||
          prevState.turnsUsed >= PRE_COMPACT_UTILITY_MAX_TURNS ||
          prevState.estimatedTokens >= PRE_COMPACT_UTILITY_MAX_TOKENS
        const externalThreadId = shouldRotate ? null : prevState!.externalThreadId
        let capturedThreadId: string | null = externalThreadId
        let observedTokens = 0
        const collected = new Map<string, ExtractedKnowledgeItem>()
        const hiddenMessageId = `pre-compact-util-${randomUUID()}`

        const depts = !isPersonalOnlyExtraction ? session.knowledgeContext?.departments : undefined
        const deptsHint =
          Array.isArray(depts) && depts.length > 0
            ? `Departments: ${depts.map((d) => `${d.name}(${d.id})`).join(', ')}\n`
            : ''
        const turnReminder = shouldRotate
          ? `${deptsHint}<conversation_summary>\n${sanitizedSummary}\n</conversation_summary>`
          : isPersonalOnlyExtraction
            ? `[Pre-Compact Extraction] Review this new conversation excerpt for unsaved personal preferences, corrections, shortcuts, or reusable workflows (up to 1-2 concise items, scope="personal", source="pre_compact", include concise summary <= 15 chars and tags). Skip throwaway debug logs/IDs and session summaries; if nothing needs saving, reply "Nothing to save."\n<conversation_summary>\n${sanitizedSummary}\n</conversation_summary>`
            : `[Pre-Compact Extraction] Review this new conversation excerpt for unsaved code/table/service mappings, business rules/metric口径, stable codebase/framework constraints, confirmed decisions, or user preferences (up to 1-2 concise items, source="pre_compact", include concise summary <= 15 chars and tags). Skip single-component bugfixes, CSS/DOM/timer tweaks, unmerged/local-preview findings (仅本地验证/本地预览), and session summaries for shared memory; if nothing needs saving, reply "Nothing to save."\n${deptsHint}<conversation_summary>\n${sanitizedSummary}\n</conversation_summary>`

        await withPhysicalWriteFreeze(async () => {
          try {
            await new Promise<void>((resolve) => {
              let settled = false
              let abortFallbackTimer: NodeJS.Timeout | null = null
              const finish = () => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                if (abortFallbackTimer) clearTimeout(abortFallbackTimer)
                options.signal.removeEventListener('abort', onAbort)
                resolve()
              }
              const triggerAbort = () => {
                void adapter.abortTurn(utilSessionId).catch(() => undefined)
                if (!abortFallbackTimer) {
                  abortFallbackTimer = setTimeout(finish, AUTO_PRE_COMPACT_EXTRACTION_ABORT_CAP_MS)
                  abortFallbackTimer.unref?.()
                }
              }
              const onAbort = () => triggerAbort()
              const timer = setTimeout(triggerAbort, PRE_COMPACT_EXTRACTION_TIMEOUT_MS)
              timer.unref?.()
              options.signal.addEventListener('abort', onAbort, { once: true })

              void adapter
                .sendTurn({
                  sessionId: utilSessionId,
                  messageId: hiddenMessageId,
                  cwd: sessionPaths.scratchDir,
                  externalThreadId,
                  resetThread: shouldRotate,
                  permissionMode: 'ask',
                  knowledgeExtractionOnly: true,
                  allowNativeMemories: false,
                  signal: options.signal,
                  disablePlanCollaborationMode: true,
                  suppressCommentaryText: true,
                  modelId: session.modelId,
                  reasoningEffort: session.reasoningEffort,
                  serviceTier: session.serviceTier,
                  systemContext: shouldRotate ? extractionPrompt : undefined,
                  fallbackSystemContext: extractionPrompt,
                  text: turnReminder,
                  mcpEnv: knowledgeMcp ? null : mcpEnv,
                  knowledgeMcp,
                  browserMcp: null,
                  computerMcp: null,
                  workbenchMcp: null,
                  subagentMcp: null,
                  runtimeIsolation: this.resolveSpaceIsolation(sessionSpaceKey),
                  onUsage: this.createUsageReporter?.(
                    sessionSpaceKey,
                    null,
                    session.requirementId,
                    true
                  ),
                  callbacks: {
                    onExternalThreadId: (extId) => {
                      if (extId) capturedThreadId = extId
                    },
                    onEvent: (event) => {
                      if (event.type === 'usage_updated' && event.usage.usedTokens > 0) {
                        observedTokens = Math.max(observedTokens, event.usage.usedTokens)
                      } else if (event.type === 'tool_call_completed' && event.status === 'completed') {
                        const item = parseExtractedKnowledgeFromToolOutput(event.output)
                        if (item) {
                          collected.set(`${item.kind}:${item.id}`, item)
                        }
                      }
                    }
                  }
                })
                .then(() => finish())
                .catch(() => finish())
            })
          } catch {
            // Fail-open: never block compaction on extraction errors
          }
        })

        if (capturedThreadId) {
          const fallbackDelta = Math.ceil(sanitizedSummary.length / 3) + 400
          const reused = Boolean(!shouldRotate && capturedThreadId === prevState?.externalThreadId)
          const nextEstimatedTokens =
            observedTokens > 0
              ? observedTokens
              : reused
                ? (prevState?.estimatedTokens ?? 0) + fallbackDelta
                : fallbackDelta
          this.preCompactUtilityState.set(utilKey, {
            externalThreadId: capturedThreadId,
            turnsUsed: reused ? (prevState?.turnsUsed ?? 0) + 1 : 1,
            estimatedTokens: nextEstimatedTokens,
            lastUsedAt: Date.now()
          })
        }

        return Array.from(collected.values())
      })
    }

    // Same-session warm hidden turn for AGY `'default'` (`ask`/`plan`) and Codex (all modes):
    // Match the warm session's exact MCP & allowNativeMemories config so runtimeFingerprint stays identical
    // (zero respawn), while physically freezing this session's browser, workbench, and destructive knowledge writes!
    const isSubagent = this.isSubagentSession(session)
    const browserMcp = isSubagent ? null : this.resolveBrowserControlConfig(session.id)
    const computerMcp =
      isSubagent || session.sessionRole === 'requirement_bot'
        ? null
        : this.resolveComputerControlConfig(session.id)
    const subagentMcp = this.resolveSubagentMcpConfig(session)
    const workbenchEnabled =
      session.requirementContextEnabled !== false && !this.isHiddenBackgroundSession(session)
    const isReqDevRetrievalEnabled =
      workbenchEnabled && isEnterprise && Boolean(session.requirementId)
    const canDelegate =
      workbenchEnabled &&
      !session.requirementId &&
      !session.peerTask &&
      !session.groupSessionId &&
      session.sessionRole !== 'requirement_bot' &&
      !isSubagent &&
      this.spaceManager.isCurrentEnterpriseSpace(sessionSpaceKey)
    const workbenchMcp = isReqDevRetrievalEnabled
      ? this.resolveWorkbenchMcpConfig(isSubagent ? 'read_only' : 'dev', session.id)
      : canDelegate
        ? this.resolveWorkbenchMcpConfig('sessions', session.id)
        : null

    const cwd = session.workspacePath || sessionPaths.scratchDir
    const hiddenMessageId = `pre-compact-${randomUUID()}`
    const collected = new Map<string, ExtractedKnowledgeItem>()
    const allowNativeMemories =
      session.agentType === 'codex' ? this.resolveAllowNativeMemories(session, sessionPaths) : false

    await withPhysicalWriteFreeze(async () => {
      try {
        await new Promise<void>((resolve) => {
          let settled = false
          let abortFallbackTimer: NodeJS.Timeout | null = null
          const finish = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (abortFallbackTimer) clearTimeout(abortFallbackTimer)
            options.signal.removeEventListener('abort', onAbort)
            resolve()
          }
          const triggerAbort = () => {
            void adapter.abortTurn(session.id).catch(() => undefined)
            // Wait for adapter.sendTurn to actually settle & clear activeTurn (with a generous cap)
            // so withPhysicalWriteFreeze stays active until turn ends and preempting sendMessage never hits turnInProgress.
            if (!abortFallbackTimer) {
              abortFallbackTimer = setTimeout(finish, AUTO_PRE_COMPACT_EXTRACTION_ABORT_CAP_MS)
              abortFallbackTimer.unref?.()
            }
          }
          const onAbort = () => triggerAbort()
          const timer = setTimeout(triggerAbort, PRE_COMPACT_EXTRACTION_TIMEOUT_MS)
          timer.unref?.()
          options.signal.addEventListener('abort', onAbort, { once: true })

          void adapter
            .sendTurn({
              sessionId: session.id,
              messageId: hiddenMessageId,
              cwd,
              externalThreadId: session.externalThreadId,
              failOnResumeMiss: true,
              preserveWarmSessionMode: true,
              knowledgeExtractionOnly: true,
              allowNativeMemories,
              signal: options.signal,
              permissionMode: session.permissionMode,
              sandboxOverride: session.agentType === 'codex' ? 'read-only' : undefined,
              disablePlanCollaborationMode: true,
              suppressCommentaryText: true,
              modelId: session.modelId,
              reasoningEffort: session.reasoningEffort,
              serviceTier: session.serviceTier,
              text: extractionPrompt,
              mcpEnv,
              knowledgeMcp,
              browserMcp,
              computerMcp,
              workbenchMcp,
              subagentMcp,
              runtimeIsolation: this.resolveSpaceIsolation(sessionSpaceKey),
              onUsage: this.createUsageReporter?.(
                sessionSpaceKey,
                session.workspacePath ?? null,
                session.requirementId,
                true
              ),
              callbacks: {
                onExternalThreadId: () => undefined,
                onEvent: (event) => {
                  if (event.type === 'tool_call_completed' && event.status === 'completed') {
                    const item = parseExtractedKnowledgeFromToolOutput(event.output)
                    if (item) {
                      collected.set(`${item.kind}:${item.id}`, item)
                    }
                  }
                }
              }
            })
            .then(() => finish())
            .catch(() => finish())
        })
      } catch {
        // Fail-open: never block compaction on extraction errors
      }
    })

    return Array.from(collected.values())
  }

  public async skipAutoCompact(sessionId: string): Promise<{ ok: boolean }> {
    await this.init()
    this.autoCompactCooldownTurns.set(sessionId, AUTO_COMPACT_PREEMPT_COOLDOWN_TURNS)
    await this.cancelAutoCompaction(sessionId)
    return { ok: true }
  }

  private async cancelAutoCompaction(sessionId: string): Promise<void> {
    const state = this.autoCompactions.get(sessionId)
    if (!state) return
    this.autoCompactCooldownTurns.set(sessionId, AUTO_COMPACT_PREEMPT_COOLDOWN_TURNS)
    await state.cancel()
  }

  private maybeStartAutoPreCompact(session: LocalSession): void {
    if (this.sessions.get(session.id) !== session) return
    if (session.status !== 'idle') return
    if (session.queuedMessages.length > 0) return
    if (this.autoCompactions.has(session.id) || this.forkLockedSessionIds.has(session.id)) return

    const { autoCompactEnabled, autoCompactThreshold } = this.getCompactionPreferences()
    if (!autoCompactEnabled) return
    if (!this.canAutoCompactSession(session)) return

    const cooldown = this.autoCompactCooldownTurns.get(session.id) ?? 0
    if (cooldown > 0) return

    const occupancy = this.computeContextOccupancy(session)
    if (occupancy === null || occupancy < autoCompactThreshold) return

    const adapter = this.adapters.get(session.agentType)
    if (!adapter) return

    const shouldExtract = this.canRunPreCompactExtraction(session)
    const initialPhase: CompactionPhase = shouldExtract ? 'extracting' : 'compacting'
    const controller = new AbortController()
    const startedAt = Date.now()
    let cancelPromise: Promise<void> | null = null

    const state: {
      controller: AbortController
      phase: CompactionPhase
      skipped: boolean
      completedOk: boolean
      error?: string
      promise: Promise<void>
      cancel: () => Promise<void>
    } = {
      controller,
      phase: initialPhase,
      skipped: false,
      completedOk: false,
      promise: Promise.resolve(),
      cancel: async () => {
        if (cancelPromise) return cancelPromise
        cancelPromise = (async () => {
          state.skipped = true
          state.controller.abort()
          if (this.sessions.get(session.id) === session && session.compactionAuto) {
            delete session.compactionStartedAt
            delete session.compactionPhase
            delete session.compactionAuto
            this.emitEvent({
              type: 'compaction_updated',
              sessionId: session.id,
              status: session.status
            })
          }
          void adapter.abortTurn(session.id).catch(() => undefined)
          await Promise.race([
            state.promise.catch(() => undefined),
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, AUTO_PRE_COMPACT_CANCEL_WAIT_MS)
              t.unref?.()
            })
          ])
          if (this.autoCompactions.get(session.id) === state) {
            this.autoCompactions.delete(session.id)
          }
        })()
        return cancelPromise
      }
    }

    // Keep session.status = 'idle' so user sends NEVER hit busySend and always preempt cleanly
    session.compactionStartedAt = startedAt
    session.compactionPhase = initialPhase
    session.compactionAuto = true
    this.autoCompactions.set(session.id, state)
    this.emitEvent({
      type: 'compaction_updated',
      sessionId: session.id,
      status: session.status,
      startedAt,
      phase: initialPhase,
      auto: true
    })

    state.promise = (async () => {
      let message: LocalMessage | undefined
      try {
        let extractedItems: ExtractedKnowledgeItem[] = []
        if (shouldExtract) {
          extractedItems = await this.runPreCompactExtraction(session, {
            signal: controller.signal
          })
          if (
            state.skipped ||
            controller.signal.aborted ||
            this.sessions.get(session.id) !== session ||
            session.status !== 'idle'
          ) {
            return
          }

          state.phase = 'compacting'
          session.compactionPhase = 'compacting'
          this.emitEvent({
            type: 'compaction_updated',
            sessionId: session.id,
            status: session.status,
            startedAt,
            phase: 'compacting',
            auto: true
          })
        }

        const native = await adapter.compactThread?.(session.id)
        if (native === 'interrupted' || this.sessions.get(session.id) !== session) {
          return
        }
        // If native compaction ALREADY completed before preemption cancel took effect (`native === true`),
        // STILL clear `session.usage`, queue AGY post-compact refresh, and record the compact notice!
        // Only abort without recording when native compaction did NOT run (`!native`).
        if (!native && (state.skipped || controller.signal.aborted || session.status !== 'idle')) {
          return
        }

        if (!native) {
          const summary = buildHandoffSummary(session.messages, 16)
          await adapter.closeSession(session.id)
          session.externalThreadId = null
          session.goal = null
          if (summary) this.pendingHandoffContexts.set(session.id, summary)
        } else if (session.agentType !== 'codex') {
          this.postCompactRefreshSessions.add(session.id)
        } else if (session.requirementId && session.requirementStageId) {
          this.postCompactStageNoteRefreshSessions.add(session.id)
        }

        const text = this.formatCompactMessageText(Boolean(native), extractedItems)
        message = {
          id: randomUUID(),
          role: 'system',
          createdAt: new Date().toISOString(),
          durationMs: native ? Date.now() - startedAt : undefined,
          text,
          extractedItems: extractedItems.length > 0 ? extractedItems : undefined,
          blocks: [{ type: 'text', id: `sys-${randomUUID()}`, text }]
        }
        session.messages.push(message)
        session.usage = null
        state.completedOk = true
        this.autoCompactCooldownTurns.delete(session.id)
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err)
        // Transient failure: cool down for 2 turns rather than permanently locking out session
        this.autoCompactCooldownTurns.set(session.id, AUTO_COMPACT_PREEMPT_COOLDOWN_TURNS)
      } finally {
        if (this.autoCompactions.get(session.id) === state) {
          this.autoCompactions.delete(session.id)
        }
        if (this.sessions.get(session.id) === session) {
          delete session.compactionStartedAt
          delete session.compactionPhase
          delete session.compactionAuto
          if (message) {
            session.updatedAt = new Date().toISOString()
            this.emitEvent({
              type: 'compaction_updated',
              sessionId: session.id,
              status: session.status,
              message,
              resetThread: Boolean(!session.externalThreadId)
            })
            await this.saveSessionNow(session)
          } else if (!state.skipped) {
            this.emitEvent({
              type: 'compaction_updated',
              sessionId: session.id,
              status: session.status
            })
          }
        }
      }
    })()
  }

  public async compactSession(sessionId: string): Promise<CompactSessionResult> {
    await this.init()
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, error: tMain('engine.sessionNotFound') }

    const inFlightAuto = this.autoCompactions.get(sessionId)
    if (inFlightAuto) {
      await inFlightAuto.promise
      const latest = this.sessions.get(sessionId)
      if (!latest) return { ok: false, error: tMain('engine.sessionNotFound') }
      if (!inFlightAuto.completedOk) {
        return {
          ok: false,
          stopped: inFlightAuto.skipped || undefined,
          error: inFlightAuto.error
        }
      }
      const lastMsg = latest.messages.at(-1)
      return {
        ok: true,
        session: structuredClone(latest),
        summary: lastMsg?.role === 'system' ? lastMsg.text : undefined,
        extractedItems: lastMsg?.role === 'system' ? lastMsg.extractedItems : undefined
      }
    }

    if (session.status === 'running' || session.status === 'waiting_approval' || this.forkLockedSessionIds.has(sessionId)) {
      return { ok: false, error: tMain('engine.busyCompact') }
    }

    const adapter = this.adapters.get(session.agentType)
    const startedAt = Date.now()
    const controller = new AbortController()
    this.compactionControllers.set(sessionId, controller)
    const canExtract = this.canRunPreCompactExtraction(session)
    const initialPhase: CompactionPhase = canExtract ? 'extracting' : 'compacting'
    session.status = 'running'
    session.compactionStartedAt = startedAt
    session.compactionPhase = initialPhase
    session.compactionAuto = false
    session.lastError = null
    this.emitEvent({
      type: 'compaction_updated',
      sessionId,
      status: session.status,
      startedAt,
      phase: initialPhase,
      auto: false
    })

    let message: LocalMessage | undefined
    let extractedItems: ExtractedKnowledgeItem[] = []
    let error: string | undefined
    try {
      if (canExtract) {
        extractedItems = await this.runPreCompactExtraction(session, { signal: controller.signal })
        if (this.sessions.get(sessionId) !== session || controller.signal.aborted) {
          return { ok: false, stopped: true }
        }
        session.compactionPhase = 'compacting'
        this.emitEvent({
          type: 'compaction_updated',
          sessionId,
          status: session.status,
          startedAt,
          phase: 'compacting',
          auto: false
        })
      }

      const native = await adapter?.compactThread?.(sessionId)
      if (this.sessions.get(sessionId) !== session || native === 'interrupted' || controller.signal.aborted) {
        return { ok: false, stopped: true }
      }

      if (!native) {
        const summary = buildHandoffSummary(session.messages, 16)
        await adapter?.closeSession(sessionId)
        session.externalThreadId = null
        session.goal = null
        if (summary) this.pendingHandoffContexts.set(sessionId, summary)
      } else if (session.agentType !== 'codex') {
        this.postCompactRefreshSessions.add(sessionId)
      } else if (session.requirementId && session.requirementStageId) {
        this.postCompactStageNoteRefreshSessions.add(sessionId)
      }

      const text = this.formatCompactMessageText(Boolean(native), extractedItems)
      message = {
        id: randomUUID(),
        role: 'system',
        createdAt: new Date().toISOString(),
        durationMs: native ? Date.now() - startedAt : undefined,
        text,
        extractedItems: extractedItems.length > 0 ? extractedItems : undefined,
        blocks: [{ type: 'text', id: `sys-${randomUUID()}`, text }]
      }
      session.messages.push(message)
      session.usage = null
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
      return { ok: false, error }
    } finally {
      if (this.compactionControllers.get(sessionId) === controller) {
        this.compactionControllers.delete(sessionId)
      }
      delete session.compactionStartedAt
      delete session.compactionPhase
      delete session.compactionAuto
      session.status = error ? 'error' : 'idle'
      session.lastError = error ?? null
      session.updatedAt = new Date().toISOString()
      if (this.sessions.get(sessionId) === session) {
        this.emitEvent({ type: 'compaction_updated', sessionId, status: session.status,
          message, error, resetThread: Boolean(message && !session.externalThreadId) })
        await this.saveSessionNow(session)
      }
    }

    if (session.queuedMessages.length > 0) {
      setImmediate(() => void this.drainNextQueuedMessage(session))
    }
    return {
      ok: true,
      session: structuredClone(session),
      summary: message.text,
      extractedItems: extractedItems.length > 0 ? extractedItems : undefined
    }
  }

  public async exportMarkdown(sessionId: string): Promise<ExportMarkdownResult> {
    await this.init()
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, error: tMain('engine.sessionNotFound') }

    const markdown = formatSessionAsMarkdown(session)
    const safeTitle =
      session.title
        .replace(/[\\/:*?"<>|]/g, '-')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60) || 'tboat-session'

    const win = this.getMainWindow()
    const options: Electron.SaveDialogOptions = {
      title: tMain('engine.export.dialogTitle'),
      defaultPath: `${safeTitle}.md`,
      filters: [{ name: tMain('engine.export.markdownFilter'), extensions: ['md'] }]
    }

    const { dialog } = await import('electron')
    const picked =
      win && !win.isDestroyed()
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options)

    if (picked.canceled || !picked.filePath) {
      return { ok: true, canceled: true, markdown }
    }

    try {
      await writeFile(picked.filePath, markdown, 'utf8')
      return { ok: true, savedPath: picked.filePath, markdown }
    } catch (err) {
      return {
        ok: false,
        markdown,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  private receiveImage(session: LocalSession, messageId: string, id: string, content: unknown): boolean {
    if (!content || typeof content !== 'object' || this.sessions.get(session.id) !== session) return false
    const image = content as {
      type?: string; mimeType?: string; data?: string; uri?: string; annotations?: { audience?: string[] }
    }
    if (image.annotations?.audience && !image.annotations.audience.includes('user')) return false
    const spaceKey = normalizeSpaceKey(session.spaceKey)
    if (!this.canUseSpace(spaceKey)) return false
    let file: string
    try {
      if (image.type === 'image' && typeof image.data === 'string' && image.data) {
        const ext = Object.keys(IMAGE_MIME).find(key => IMAGE_MIME[key] === image.mimeType)
        if (!ext || ext === '.svg') return false
        file = path.join(this.spaceManager.getPaths(spaceKey).attachmentsDir, `image-${randomUUID()}${ext}`)
        writeFileSync(file, image.data, { encoding: 'base64', flag: 'wx' })
      } else if (image.type === 'resource_link' && image.uri?.startsWith('file:///')) {
        file = fileURLToPath(image.uri)
        const ext = path.extname(file).toLowerCase()
        if (!IMAGE_MIME[ext] || ext === '.svg') return false
      } else return false
    } catch {
      this.applyAndForwardEvent(session, { type: 'image_generation', sessionId: session.id, messageId,
        block: { type: 'generated_image', id, status: 'failed' } })
      return true
    }
    this.applyAndForwardEvent(session, { type: 'image_generation', sessionId: session.id, messageId,
      block: { type: 'generated_image', id, status: 'completed', path: file } })
    return true
  }

  private async generatedImagePath(sessionId: string, filePath: string): Promise<string> {
    const session = this.sessions.get(sessionId)
    const spaceKey = normalizeSpaceKey(session?.spaceKey)
    if (!session || !this.canUseSpace(spaceKey)) throw new Error(tMain('engine.sessionNotFound'))
    const paths = this.spaceManager.getPaths(spaceKey)
    const cwd = session.workspacePath || paths.scratchDir
    const file = await realpath(path.resolve(cwd, filePath))
    const ext = path.extname(file).toLowerCase()
    if (!IMAGE_MIME[ext] || ext === '.svg') throw new Error(tMain('workspace.outsideRoot'))
    // A Markdown link or tool resource may name an arbitrary local path. Contain symlinks too.
    const roots = [cwd, paths.attachmentsDir, path.join(paths.codexHomeDir, 'generated_images'),
      path.join(paths.agyGeminiDir, paths.agyAppDataDirName, 'brain')]
    for (const root of roots) {
      const actual = await realpath(root).catch(() => null)
      if (actual && file.startsWith(actual + path.sep)) return file
    }
    throw new Error(tMain('workspace.outsideRoot'))
  }

  public async previewVisualization(sessionId: string, filePath: string) {
    const session = this.sessions.get(sessionId)
    const spaceKey = normalizeSpaceKey(session?.spaceKey)
    if (!session || !this.canUseSpace(spaceKey)) return null
    const paths = this.spaceManager.getPaths(spaceKey)
    return readVisualizationPreview(session.workspacePath || paths.scratchDir, filePath, paths.codexHomeDir)
  }

  public async previewGeneratedImage(sessionId: string, filePath: string): Promise<LocalAttachment> {
    const file = await this.generatedImagePath(sessionId, filePath)
    const bytes = await readFile(file)
    const mimeType = IMAGE_MIME[path.extname(file).toLowerCase()]
    return {
      id: file, kind: 'image', path: file, name: path.basename(file), mimeType,
      previewDataUrl: `data:${mimeType};base64,${bytes.toString('base64')}`
    }
  }

  public async saveGeneratedImage(sessionId: string, filePath: string): Promise<void> {
    const file = await this.generatedImagePath(sessionId, filePath)
    const { dialog } = await import('electron')
    const win = this.getMainWindow()
    const ext = path.extname(file).slice(1).toLowerCase()
    const options = { defaultPath: path.basename(file), filters: [{ name: ext.toUpperCase(), extensions: [ext] }] }
    const picked = win && !win.isDestroyed()
      ? await dialog.showSaveDialog(win, options)
      : await dialog.showSaveDialog(options)
    if (!picked.canceled && picked.filePath) await copyFile(file, picked.filePath)
  }

  public async saveClipboardImage(input: SaveClipboardImageInput): Promise<LocalAttachment> {
    await this.init()
    const mime = input.mimeType?.trim() || 'image/png'
    const ext =
      mime.includes('jpeg') || mime.includes('jpg')
        ? '.jpg'
        : mime.includes('webp')
          ? '.webp'
          : mime.includes('gif')
            ? '.gif'
            : '.png'
    const stripped = input.dataBase64.replace(/^data:[^;]+;base64,/, '')
    const buf = Buffer.from(stripped, 'base64')
    const activeAttachmentsDir = this.spaceManager.getPaths().attachmentsDir
    await mkdir(activeAttachmentsDir, { recursive: true })
    const fileName = `clip-${Date.now()}-${randomBytes(3).toString('hex')}${ext}`
    const fullPath = path.join(activeAttachmentsDir, fileName)
    await writeFile(fullPath, buf)

    return {
      id: randomUUID(),
      path: fullPath,
      name: fileName,
      kind: 'image',
      mimeType: mime,
      size: buf.length,
      previewDataUrl: `data:${mime};base64,${stripped}`
    }
  }

  public async enqueueMessage(
    sessionId: string,
    input: SendMessageInput
  ): Promise<{ ok: boolean; queuedMessages: QueuedMessage[]; error?: string }> {
    await this.init()
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, queuedMessages: [], error: tMain('engine.sessionNotFound') }

    const { text, error } = validateMessageInput(session, input)
    if (error) return { ok: false, queuedMessages: session.queuedMessages, error }

    const item: QueuedMessage = {
      id: randomUUID(),
      text,
      automated: input.automated,
      attachments: input.attachments?.length ? input.attachments : undefined,
      skills: input.skills?.length ? input.skills : undefined,
      mentions: input.mentions?.length ? input.mentions : undefined,
      nativeCommand: input.nativeCommand,
      knowledgeDomain: input.knowledgeDomain === undefined ? session.knowledgeDomain : input.knowledgeDomain,
      createdAt: new Date().toISOString()
    }
    session.queuedMessages.push(item)
    session.updatedAt = new Date().toISOString()
    await this.saveSessionNow(session)

    this.emitEvent({
      type: 'queue_updated',
      sessionId: session.id,
      queuedMessages: structuredClone(session.queuedMessages)
    })

    void this.drainNextQueuedMessage(session)

    return { ok: true, queuedMessages: structuredClone(session.queuedMessages) }
  }

  public async editQueue(sessionId: string, itemId: string, change: string | number): Promise<boolean> {
    const session = this.sessions.get(sessionId)
    if (!session || normalizeSpaceKey(session.spaceKey) !== this.spaceManager.getActiveSpaceKey()) return false
    const queue = session.queuedMessages
    const index = queue.findIndex(m => m.id === itemId)
    if (index < 0 || queue[index] === this.dispatchingQueue.get(session)?.item) return false
    if (typeof change === 'string') {
      const { text, error } = validateMessageInput(session, { ...queue[index]!, text: change })
      if (error) {
        this.emitEvent({ type: 'queue_updated', sessionId, queuedMessages: structuredClone(queue), error })
        return false
      }
      if (!text) return false
      queue[index]!.text = text
    } else if (Number.isInteger(change) && change >= 0 && change < queue.length) {
      queue.splice(change, 0, ...queue.splice(index, 1))
    } else return false
    this.emitEvent({ type: 'queue_updated', sessionId, queuedMessages: structuredClone(queue) })
    await this.saveSessionNow(session)
    return true
  }

  public async removeQueuedMessage(
    sessionId: string,
    queueId: string
  ): Promise<{ ok: boolean; queuedMessages: QueuedMessage[] }> {
    await this.init()
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, queuedMessages: [] }

    if (this.dispatchingQueue.get(session)?.item.id === queueId) {
      return { ok: false, queuedMessages: structuredClone(session.queuedMessages) }
    }
    session.queuedMessages = session.queuedMessages.filter((q) => q.id !== queueId)
    session.updatedAt = new Date().toISOString()
    await this.saveSessionNow(session)

    this.emitEvent({
      type: 'queue_updated',
      sessionId: session.id,
      queuedMessages: structuredClone(session.queuedMessages)
    })
    return { ok: true, queuedMessages: structuredClone(session.queuedMessages) }
  }

  public async deleteSession(id: string, visited: Set<string> = new Set()): Promise<{ ok: boolean }> {
    await this.init()
    if (visited.has(id)) return { ok: true }
    visited.add(id)
    const session = this.sessions.get(id)
    if (!session) return { ok: false }

    this.nonClosableTurnSessionIds.delete(id)
    this.subagentMcpServer?.notifyParentCleared(id)

    // Cascade-abort, close runtime, and delete child subagent sessions (never deleting dirty worktrees).
    const childSubagents = Array.from(this.sessions.values()).filter(
      (s) => s.sessionRole === 'subagent' && s.subagentMeta?.parentSessionId === id
    )
    for (const child of childSubagents) {
      await this.deleteSession(child.id, visited)
    }

    if (session.status === 'running' || session.status === 'waiting_approval') {
      await this.abortTurn(id).catch(() => undefined)
    }
    await this.cancelAutoCompaction(id)
    this.compactionControllers.get(id)?.abort()
    const spaceKey = normalizeSpaceKey(session.spaceKey)
    this.endWorkbenchTurn(id)
    this.subagentMcpServer?.revokeSessionToken(id)
    await this.adapters.get(session.agentType)?.closeSession(id)

    // For subagent sessions with an isolated worktree, remove it ONLY if completely clean (0 diff/dirty/excluded).
    if (session.sessionRole === 'subagent' && session.personalWorktree && this.personalWorktrees) {
      try {
        const preview = await this.personalWorktrees.compare(session.personalWorktree)
        if (!preview.diff && preview.dirty.length === 0 && !preview.removalBlocked) {
          await this.personalWorktrees.finish(session.personalWorktree, 'remove', preview.revision)
        }
      } catch {
        // Preserve worktree if inspection or cleanup fails
      }
    }

    this.sessions.delete(id)
    this.pendingHandoffContexts.delete(id)
    this.pendingTurnContexts.delete(id)
    this.postCompactRefreshSessions.delete(id)
    this.postCompactStageNoteRefreshSessions.delete(id)
    this.autoCompactCooldownTurns.delete(id)
    this.bumpSessionTitleEpoch(id)
    this.sessionTitleEpochs.delete(id)
    this.pendingAutoTitlePromises.delete(id)
    const timer = this.saveTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      this.saveTimers.delete(id)
    }
    await rm(this.sessionFilePath(id, spaceKey), { force: true }).catch(() => undefined)
    return { ok: true }
  }

  /**
   * Moves or copies a session into another space (e.g. Personal -> Enterprise or Enterprise -> Personal).
   * Always clears externalThreadId because each space owns an isolated Codex/Antigravity runtime directory,
   * and attaches a handoff summary so the next turn continues with full context.
   */
  public async transferSession(
    sessionId: string,
    targetSpaceKey: string,
    mode: SpaceTransferMode = 'move',
    overrideProjectId?: string | null
  ): Promise<LocalSession | null> {
    await this.init()
    const source = this.sessions.get(sessionId)
    if (!source) return null

    const sourceSpaceKey = normalizeSpaceKey(source.spaceKey)
    const normalizedTarget = normalizeSpaceKey(targetSpaceKey)
    await this.ensureSpaceLoaded(normalizedTarget)
    if (this.sessions.get(sessionId) !== source || !this.canUseSpace(normalizedTarget)) return null

    if (sourceSpaceKey === normalizedTarget) {
      if (overrideProjectId !== undefined && source.projectId !== overrideProjectId) {
        source.projectId = overrideProjectId
        source.updatedAt = new Date().toISOString()
        await this.saveSessionNow(source)
      }
      return structuredClone(source)
    }

    const descendantSubagentsToMove =
      mode === 'move'
        ? Array.from(this.sessions.values()).filter((s) => this.isDescendantSubagent(sessionId, s))
        : []

    if (mode === 'move') {
      this.nonClosableTurnSessionIds.delete(sessionId)
      this.subagentMcpServer?.notifyParentCleared(sessionId)
      if (source.status === 'running' || source.status === 'waiting_approval') {
        await this.abortTurn(sessionId)
      }
      for (const desc of descendantSubagentsToMove) {
        if (desc.status === 'running' || desc.status === 'waiting_approval' || this.turnControllers.has(desc)) {
          await this.abortTurn(desc.id).catch(() => undefined)
        }
        this.subagentMcpServer?.revokeSessionToken(desc.id)
        await this.adapters.get(desc.agentType)?.closeSession(desc.id).catch(() => undefined)
      }
      this.subagentMcpServer?.revokeSessionToken(sessionId)
      await this.adapters.get(source.agentType)?.closeSession(sessionId)
    }

    const sourcePaths = this.spaceManager.getPaths(sourceSpaceKey)
    const targetPaths = await this.spaceManager.ensureSpaceDirs(normalizedTarget)
    const clonedMessages = structuredClone(source.messages)

    // Copy any space-local attachment files into target space's attachmentsDir so spaces stay self-contained
    const resolvedSourceAttDir = path.resolve(sourcePaths.attachmentsDir)
    for (const msg of clonedMessages.flatMap(m => [m, ...(m.corrections ?? [])])) {
      if (!Array.isArray(msg.attachments)) continue
      for (const att of msg.attachments) {
        if (!att.path) continue
        const resolvedAtt = path.resolve(att.path)
        const rel = path.relative(resolvedSourceAttDir, resolvedAtt)
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
        const destName = `${Date.now()}-${randomBytes(2).toString('hex')}-${path.basename(resolvedAtt)}`
        const destPath = path.join(targetPaths.attachmentsDir, destName)
        try {
          await copyFile(resolvedAtt, destPath)
          att.path = destPath
        } catch {
          // Keep original path if file already cleared
        }
      }
    }

    const now = new Date().toISOString()
    if (this.sessions.get(sessionId) !== source || !this.canUseSpace(normalizedTarget)) return null
    const transferred: LocalSession = {
      ...structuredClone(source),
      ...(mode === 'copy'
        ? {
            sessionRole: 'standard' as const,
            subagentMeta: null,
            promotedFromSubagentMeta: null,
            subagentReportDone: null,
            subagentStopped: false
          }
        : {}),
      // The new provider thread still receives the old space's handoff.
      nativeSharingBlocked: true,
      peerTask: undefined,
      additionalDirectories: undefined,
      additionalProjects: undefined,
      id: mode === 'copy' ? randomUUID() : source.id,
      spaceKey: normalizedTarget,
      projectId: overrideProjectId !== undefined ? overrideProjectId : null,
      externalThreadId: null,
      goal: null,
      interrupted: false,
      taskId: normalizedTarget === PERSONAL_SPACE_KEY ? null : (source.taskId ?? null),
      status: 'idle',
      lastError: null,
      queuedMessages: [],
      messages: clonedMessages,
      updatedAt: now
    }

    if (mode === 'move') {
      const oldTimer = this.saveTimers.get(source.id)
      if (oldTimer) {
        clearTimeout(oldTimer)
        this.saveTimers.delete(source.id)
      }
      await rm(this.sessionFilePath(source.id, sourceSpaceKey), { force: true }).catch(() => undefined)
      this.pendingHandoffContexts.delete(source.id)
      for (const desc of descendantSubagentsToMove) {
        const descTimer = this.saveTimers.get(desc.id)
        if (descTimer) {
          clearTimeout(descTimer)
          this.saveTimers.delete(desc.id)
        }
        const descOldSpace = normalizeSpaceKey(desc.spaceKey)
        await rm(this.sessionFilePath(desc.id, descOldSpace), { force: true }).catch(() => undefined)
        this.pendingHandoffContexts.delete(desc.id)
        const movedDesc: LocalSession = {
          ...structuredClone(desc),
          nativeSharingBlocked: true,
          peerTask: undefined,
          additionalDirectories: undefined,
          additionalProjects: undefined,
          spaceKey: normalizedTarget,
          projectId: overrideProjectId !== undefined ? overrideProjectId : null,
          externalThreadId: null,
          goal: null,
          interrupted: false,
          taskId: normalizedTarget === PERSONAL_SPACE_KEY ? null : (desc.taskId ?? null),
          status: 'idle',
          lastError: null,
          queuedMessages: [],
          updatedAt: now
        }
        if (this.canUseSpace(normalizedTarget)) {
          this.sessions.set(movedDesc.id, movedDesc)
        } else {
          this.sessions.delete(desc.id)
        }
        await this.saveSessionNow(movedDesc)
      }
    }

    if (!this.canUseSpace(normalizedTarget)) {
      if (mode === 'move') this.sessions.delete(source.id)
      await this.saveSessionNow(transferred)
      return null
    }
    this.sessions.set(transferred.id, transferred)
    const handoff = buildHandoffSummary(clonedMessages)
    if (handoff) {
      this.pendingHandoffContexts.set(transferred.id, handoff)
    }
    await this.saveSessionNow(transferred)
    return structuredClone(transferred)
  }

  public async disposeEnterpriseRuntimes(targetSpaceKey?: string | null): Promise<void> {
    const normalizedTarget = targetSpaceKey ? normalizeSpaceKey(targetSpaceKey) : null
    const closing: Promise<void>[] = []
    this.latestKnownGroupSeqByReqId.clear()
    for (const key of this.loadedSpaces) {
      if (isEnterpriseSpaceKey(key) && (!normalizedTarget || key === normalizedTarget)) this.loadedSpaces.delete(key)
    }
    for (const session of this.sessions.values()) {
      const sKey = normalizeSpaceKey(session.spaceKey)
      if (!isEnterpriseSpaceKey(sKey)) continue
      if (normalizedTarget && sKey !== normalizedTarget) continue
      // Remove every ID synchronously before any asynchronous shutdown. Delayed
      // writes keep their original employee path through the session's space key.
      if (this.saveTimers.has(session.id)) closing.push(this.saveSessionNow(session))
      const auto = this.autoCompactions.get(session.id)
      if (auto) closing.push(auto.cancel().catch(() => undefined))
      this.compactionControllers.get(session.id)?.abort()
      this.sessions.delete(session.id)
      this.endWorkbenchTurn(session.id)
      this.subagentMcpServer?.revokeSessionToken(session.id)
      this.pendingHandoffContexts.delete(session.id)
      this.pendingTurnContexts.delete(session.id)
      this.postCompactRefreshSessions.delete(session.id)
      this.postCompactStageNoteRefreshSessions.delete(session.id)
      this.autoCompactCooldownTurns.delete(session.id)
      this.sessionTitleEpochs.delete(session.id)
      this.pendingAutoTitlePromises.delete(session.id)
      this.forkLockedSessionIds.delete(session.id)
      const adapter = this.adapters.get(session.agentType)
      if (adapter) {
        closing.push(adapter.closeSession(session.id).catch(() => undefined))
      }
    }
    for (const [utilityKey, timer] of this.utilityIdleTimers.entries()) {
      const [sKey, kind, lane] = utilityKey.split('::')
      if (!sKey || !isEnterpriseSpaceKey(sKey)) continue
      if (normalizedTarget && sKey !== normalizedTarget) continue
      clearTimeout(timer)
      this.utilityIdleTimers.delete(utilityKey)
      const runtimeId = this.utilityRuntimeSessionId(sKey, kind as AgentKind, lane || 'default')
      const adapter = this.adapters.get(kind as AgentKind)
      if (adapter) {
        closing.push(adapter.closeSession(runtimeId).catch(() => undefined))
      }
    }
    for (const cacheId of this.utilityThreadCache.keys()) {
      const [sKey] = cacheId.split('::')
      if (!sKey || !isEnterpriseSpaceKey(sKey)) continue
      if (normalizedTarget && sKey !== normalizedTarget) continue
      this.utilityThreadCache.delete(cacheId)
    }
    for (const utilKey of this.preCompactUtilityState.keys()) {
      const [sKey] = utilKey.split('::')
      if (!sKey || !isEnterpriseSpaceKey(sKey)) continue
      if (normalizedTarget && sKey !== normalizedTarget) continue
      this.preCompactUtilityState.delete(utilKey)
    }
    await Promise.allSettled(closing)
    this.invalidateSpaceCapabilitiesCache(normalizedTarget ?? undefined)
  }

  private async steerMessage(session: LocalSession, input: SendMessageInput): Promise<SendMessageResult> {
    const adapter = this.adapters.get(session.agentType)
    const pending = input.queuedId ? session.queuedMessages.find(q => q.id === input.queuedId) : undefined
    if (session.status !== 'running' || session.compactionStartedAt || !adapter?.steer || (input.queuedId && !pending)) {
      return { ok: false, error: tMain('adapter.error.processNotRunning') }
    }
    const request = pending ?? input
    const validation = validateMessageInput(session, request)
    if ((pending && this.dispatchingQueue.get(session)?.item === pending) || request.nativeCommand ||
        validation.goalObjective || validation.error ||
        ![request.text.trim(), request.attachments?.length, request.skills?.length].some(Boolean)) {
      return { ok: false, error: tMain('engine.busySend') }
    }
    const index = pending ? session.queuedMessages.indexOf(pending) : -1
    if (pending) session.queuedMessages.splice(index, 1)
    try {
      // The reply can keep streaming while the adapter acknowledges this input.
      const lastBlock = session.messages.at(-1)?.blocks.filter(b => b.type !== 'file_change').at(-1)
      const correctionPosition = {
        blockId: lastBlock?.id ?? null,
        textOffset: lastBlock?.type === 'text' ? lastBlock.text.length : undefined
      }
      const messageId = await adapter.steer(session.id, { ...request, mentions: this.enrichMentions(request.mentions ?? [], session) })
      const correction: LocalMessage = {
        id: randomUUID(), role: 'user', createdAt: new Date().toISOString(), text: request.text,
        correctionPosition, queuedAt: pending?.createdAt,
        attachments: request.attachments, mentions: request.mentions, skills: request.skills,
        blocks: [{ type: 'text', id: randomUUID(), text: request.text }]
      }
      if (!pending) session.draftText = ''
      this.applyAndForwardEvent(session, { type: 'steered', sessionId: session.id, messageId, correction })
      return { ok: true }
    } catch (err) {
      if (pending) session.queuedMessages.splice(index, 0, pending)
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      if (pending) {
        this.emitEvent({ type: 'queue_updated', sessionId: session.id, queuedMessages: session.queuedMessages })
        this.scheduleSave(session.id)
      }
    }
  }

  public async sendMessage(
    sessionId: string,
    input: SendMessageInput,
    scheduled?: (session: LocalSession) => boolean,
    review?: { patch: string; sourcePath: string },
    questionReply?: { displayText: string; resolution: Extract<AgentStreamEvent, { type: 'ask_question_resolved' }> }
  ): Promise<SendMessageResult> {
    await this.init()
    const session = this.sessions.get(sessionId)
    if (!session) {
      return { ok: false, error: tMain('engine.sessionNotFound') }
    }
    // User always wins: preempt any background auto-pre-compact cleanly before dispatching
    if (this.autoCompactions.has(sessionId)) {
      await this.cancelAutoCompaction(sessionId)
    }
    if (scheduled && (!scheduled(session) || session.interrupted || session.queuedMessages.length || session.goal?.status === 'active')) {
      return { ok: false, error: tMain('engine.busySend') }
    }
    if (input.steer) return this.steerMessage(session, input)
    const queued = input.queuedId ? session.queuedMessages.find(q => q.id === input.queuedId) : undefined
    if (input.queuedId && !queued) return { ok: false, error: tMain('engine.busySend') }
    if (!scheduled && !review && !questionReply && canWakeBackgroundTask(session, queued ?? input)) {
      return this.steerMessage(session, input)
    }
    if (queued) input = queued
    if (input.goalAction && input.goalAction !== 'resume') {
      const adapter = this.adapters.get(session.agentType)
      if (!adapter?.controlGoal || !session.externalThreadId) return { ok: false, error: tMain('engine.unsupportedAgent', { agentType: session.agentType }) }
      const key = normalizeSpaceKey(session.spaceKey)
      try {
        const goal = await adapter.controlGoal(session.id, session.externalThreadId, input.goalAction,
          session.workspacePath || this.spaceManager.getPaths(key).scratchDir, this.resolveSpaceIsolation(key))
        this.applyAndForwardEvent(session, {type: 'goal_updated', sessionId: session.id, goal})
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    if (
      session.status === 'running' ||
      session.status === 'waiting_approval' ||
      this.forkLockedSessionIds.has(session.id)
    ) {
      return { ok: false, error: tMain('engine.busySend') }
    }

    // Initial prompts and queued messages can arrive without the composer's command chip.
    if (!scheduled && !review && !input.nativeCommand && !input.goalAction) {
      const slash = /^\/(goal|schedule)(?:\s+([\s\S]*))?$/.exec(input.text?.trim() ?? '')
      if (slash && (session.agentType === 'antigravity' || (session.agentType === 'codex' && slash[1] === 'goal'))) {
        input = { ...input, text: slash[2] ?? '', nativeCommand: {
          name: slash[1]!, agentType: session.agentType, kind: session.agentType === 'codex' ? 'rpc' : 'workflow'
        } }
      }
    }
    const { text, goalObjective, error } = validateMessageInput(session, input, !scheduled)
    if (error) return { ok: false, error }
    const attachments = Array.isArray(input.attachments) ? input.attachments : []
    const skills = Array.isArray(input.skills) ? input.skills : []
    const mentions = this.enrichMentions(Array.isArray(input.mentions) ? input.mentions : [], session)
    const nativeCommand = input.nativeCommand
    if (input.goalAction === 'resume' && (!session.externalThreadId || session.agentType !== 'codex' || !session.goal)) {
      return { ok: false, error: tMain('engine.sessionNotFound') }
    }

    if (!this.isAgentEnabled(session.agentType)) {
      const label = agentName(session.agentType)
      return {
        ok: false,
        error: tMain('engine.providerDisabled', { label })
      }
    }

    const adapter = this.adapters.get(session.agentType)
    if (!adapter) {
      return { ok: false, error: tMain('engine.unsupportedAgent', { agentType: session.agentType }) }
    }

    const now = new Date().toISOString()
    if (this.spaceManager.isCurrentEnterpriseSpace(session.spaceKey) && !session.groupSessionId) {
      if (input.knowledgeDomain !== undefined) session.knowledgeDomain = input.knowledgeDomain?.trim() || null
      session.knowledgeContext = null
      this.notifyKnowledge(session)
    }
    const displayText = questionReply?.displayText ?? text
    const userMessage: LocalMessage = {
      id: randomUUID(),
      role: 'user',
      createdAt: now,
      automated: scheduled ? true : input.automated,
      queuedAt: queued?.createdAt,
      text: displayText,
      attachments: attachments.length > 0 ? attachments : undefined,
      skills: skills.length > 0 ? skills : undefined,
      mentions: mentions.length > 0 ? mentions : undefined,
      nativeCommand,
      resumingGoal: input.goalAction === 'resume' || undefined,
      blocks: [{ type: 'text', id: `user-text-${randomUUID()}`, text: displayText }]
    }

    const assistantMessageId = randomUUID()
    const assistantMessage: LocalMessage = {
      id: assistantMessageId,
      role: 'assistant',
      createdAt: now,
      planning: (!review && session.permissionMode === 'plan') || nativeCommand?.name === 'plan' || undefined,
      blocks: []
    }

    const settings = this.getSettings()
    const isFirstUserMessage = !session.messages.some((m) => m.role === 'user')
    session.messages.push(userMessage, assistantMessage)
    if (!scheduled && !queued && !questionReply) session.draftText = ''

    const titleSeed = buildTitleSeedFromInput({ text, nativeCommand, attachments })
    const currentTitleSource = normalizeTitleSource(
      session.titleSource,
      session.title,
      session.messages.length - 2
    )
    const shouldAutoTitle =
      settings.autoTitleSessions !== false &&
      !this.isSidebarHiddenSession(session) &&
      isFirstUserMessage &&
      currentTitleSource !== 'user' &&
      currentTitleSource !== 'ai' &&
      Boolean(titleSeed)

    let autoTitlePlan: {
      epoch: number
      expectedTitle: string
      fallbackTitle: string
      appliedImmediateFallback: boolean
    } | null = null

    if (shouldAutoTitle) {
      const fallbackTitle = deriveTitleFromPrompt(titleSeed)
      const epoch = this.bumpSessionTitleEpoch(session.id)
      let appliedImmediateFallback = false
      if (isDefaultNewChatTitle(session.title)) {
        session.title = fallbackTitle
        session.titleSource = 'prompt_fallback'
        appliedImmediateFallback = true
        this.emitEvent({
          type: 'session_title_updated',
          sessionId: session.id,
          title: session.title,
          titleSource: session.titleSource
        })
      }
      autoTitlePlan = {
        epoch,
        expectedTitle: session.title,
        fallbackTitle,
        appliedImmediateFallback
      }
    }

    const controller = new AbortController()
    this.turnControllers.set(session, controller)
    this.pausedQueues.delete(session)
    this.resumeQueueOnStop.delete(session)
    const isManualUserTurn = !input.automated && !scheduled && !review && !questionReply
    if (isManualUserTurn) {
      this.subagentMcpServer?.resetCallerCircuitBreakers(session.id)
    }
    if (review || scheduled) {
      this.nonClosableTurnSessionIds.add(session.id)
    } else {
      this.nonClosableTurnSessionIds.delete(session.id)
    }
    if (!this.isSubagentSession(session)) {
      this.subagentMcpServer?.notifyParentTurnStarted(session.id, {
        resetClosureBudget: isManualUserTurn
      })
    }
    if (queued) this.dispatchingQueue.set(session, { item: queued, userMessage })
    session.status = 'running'
    session.interrupted = false
    session.subagentStopped = false
    session.subagentReportDone = null
    session.lastError = null
    session.updatedAt = now
    // Show the accepted turn before disk I/O, context preparation and CLI startup.
    // Queued messages and question replies are acknowledged by the native turn.
    if (!scheduled && !queued && !questionReply && !this.isHiddenBackgroundSession(session)) {
      this.emitEvent({ type: 'turn_preparing', sessionId, sentMessage: userMessage, assistantMessage })
    }
    if (this.isActiveSubagentSession(session)) {
      this.subagentMcpServer?.notifyChildLifecycle(
        session.subagentMeta.parentSessionId,
        session.id,
        'turn_preparing'
      )
      this.mirrorChildSessionToParent(session.id, 'turn_preparing')
    }
    await this.saveSessionNow(session)

    const sessionSpaceKey = normalizeSpaceKey(session.spaceKey)
    if (autoTitlePlan) {
      this.scheduleAutoTitleGeneration(session.id, {
        promptText: titleSeed,
        preferredAgentType: session.agentType,
        modelId: session.modelId,
        spaceKey: sessionSpaceKey,
        epoch: autoTitlePlan.epoch,
        expectedTitle: autoTitlePlan.expectedTitle,
        fallbackTitle: autoTitlePlan.fallbackTitle,
        appliedImmediateFallback: autoTitlePlan.appliedImmediateFallback
      })
    }
    const sessionPaths = await this.spaceManager.ensureSpaceDirs(sessionSpaceKey).catch((err: unknown) => {
      this.applyAndForwardEvent(session, { type: 'turn_failed', sessionId, messageId: assistantMessageId,
        error: err instanceof Error ? err.message : String(err) })
      throw err
    })
    const cwd = session.workspacePath || sessionPaths.scratchDir
    await mkdir(cwd, { recursive: true }).catch(() => undefined)

    // Assemble pure-static SessionStart context (all sync, 0 HTTP):
    // - Turn 1 (!externalThreadId): sent as `systemContext` (+ one-time handoff if present).
    // - Turn 2+ (existing externalThreadId): `systemContext` is `undefined` (0 extra tokens on warm/resumed
    //   turns, 100% Prompt Cache safe), while `fallbackSystemContext` carries the exact static bootstrap so
    //   an adapter that falls back to a fresh thread on `thread/resume` or `session/load` miss never suffers amnesia.
    const staticStartParts: string[] = []
    if (!review && settings.globalInstructions?.trim()) {
      staticStartParts.push(
        `${tMain('engine.globalInstructionsHeader')}\n${settings.globalInstructions.trim()}`
      )
    }
    const project = this.getProject(session.projectId, sessionSpaceKey)
    if (project?.instructions?.trim()) {
      staticStartParts.push(
        `${tMain('engine.projectInstructionsHeader', { name: project.name })}\n${project.instructions.trim()}`
      )
    }
    const isSubagent = this.isSubagentSession(session)
    // The browser is shared by the foreground window, which can change spaces mid-turn.
    // Background subagents do not mount shared foreground browserMcp by default.
    const browserMcp = review || scheduled || isSubagent ? null : this.resolveBrowserControlConfig(session.id)
    const computerMcp =
      review || scheduled || isSubagent || session.sessionRole === 'requirement_bot'
        ? null
        : this.resolveComputerControlConfig(session.id)
    const knowledgeMcp = this.resolveKnowledgeMcpConfig(session, {
      review: Boolean(review),
      scheduled: Boolean(scheduled)
    })
    const subagentMcp = this.resolveSubagentMcpConfig(session, {
      review: Boolean(review),
      scheduled: Boolean(scheduled)
    })
    const workbenchEnabled = !review && session.requirementContextEnabled !== false && !this.isHiddenBackgroundSession(session)
    const isReqDevRetrievalEnabled =
      workbenchEnabled && isEnterpriseSpaceKey(sessionSpaceKey) && Boolean(session.requirementId)
    // Keep `canDelegate` independent of per-turn `assistantMessage.planning` so switching
    // to/from Plan mode NEVER toggles `workbenchMcp` or busts `runtimeFingerprintOf`!
    const canDelegate =
      workbenchEnabled &&
      !session.requirementId &&
      !scheduled &&
      !session.peerTask &&
      !session.groupSessionId &&
      session.sessionRole !== 'requirement_bot' &&
      !isSubagent &&
      this.spaceManager.isCurrentEnterpriseSpace(sessionSpaceKey)
    const isDirectInteractiveChat =
      !review &&
      !scheduled &&
      !session.peerTask &&
      !session.groupSessionId &&
      session.sessionRole !== 'requirement_bot' &&
      !this.isHiddenBackgroundSession(session)
    const workbenchMcp = isReqDevRetrievalEnabled
      ? this.resolveWorkbenchMcpConfig(isSubagent ? 'read_only' : 'dev', session.id)
      : canDelegate
        ? this.resolveWorkbenchMcpConfig('sessions', session.id)
        : null
    if (!review && isEnterpriseSpaceKey(sessionSpaceKey)) {
      staticStartParts.push(
        knowledgeMcp?.mode === 'enterprise_shared_only' || !isDirectInteractiveChat
          ? ENTERPRISE_SHARED_ONLY_KNOWLEDGE_GUIDANCE
          : ENTERPRISE_KNOWLEDGE_GUIDANCE
      )
      staticStartParts.push(buildStaticSessionStartRequirementBoardGuidance(canDelegate && Boolean(workbenchMcp)))
    } else if (isDirectInteractiveChat && !isEnterpriseSpaceKey(sessionSpaceKey)) {
      staticStartParts.push(PERSONAL_KNOWLEDGE_GUIDANCE)
    }
    if (browserMcp) {
      staticStartParts.push(buildStaticSessionStartBrowserGuidance())
    }
    if (computerMcp) {
      staticStartParts.push(buildStaticSessionStartComputerGuidance())
    }
    if (subagentMcp) {
      if (subagentMcp.currentDepth < subagentMcp.maxDepth) {
        staticStartParts.push(buildStaticSessionStartSubagentToolsGuidance())
      }
      if (this.isSubagentSession(session)) {
        staticStartParts.push(buildStaticSessionStartSubagentChildGuidance())
      }
    }
    // Progressive Disclosure (ZERO eager group-chat dumping / ZERO Turn-1 HTTP wait):
    // Tiny (~60 token) static <requirement_reference> pointer + static workbench MCP guidance.
    if (isReqDevRetrievalEnabled && session.requirementId) {
      if (workbenchMcp) {
        staticStartParts.push(buildStaticSessionStartWorkbenchGuidance())
        if (this.workflowSuggestions && !session.personalWorktree && !session.peerTask && !scheduled && !isSubagent) {
          staticStartParts.push(
            'Before editing requirement files — or whenever mountedProjects is empty and you identify or inspect a registered local repository for this requirement — call workbench_list_local_projects with the requirementId to review current mounts, git remotes, and project doc summaries. Use workbench_update_projects to mount matching repositories and unmount unrelated automatic selections. Keep user-selected projects unless asked to remove them. Use the returned absolute workspace paths, never the original checkout when a worktree is mounted.'
          )
        }
      }
      staticStartParts.push(
        buildStaticDevSessionRequirementPointer({
          requirementId: session.requirementId,
          requirementCode: session.requirementCode ?? null,
          requirementTitle: session.requirementTitle ?? null,
          stageId: session.requirementStageId ?? null
        })
      )
    }

    const turnContextPrefixes: string[] = []
    const queuedTurnBlocks = goalObjective || input.goalAction === 'resume'
      ? undefined : this.pendingTurnContexts.get(session.id)
    if (queuedTurnBlocks && queuedTurnBlocks.length > 0) {
      this.pendingTurnContexts.delete(session.id)
      for (const blk of queuedTurnBlocks) {
        if (blk.trim()) turnContextPrefixes.push(blk.trim())
      }
    }

    const isDevWorkbenchTurn = isReqDevRetrievalEnabled && workbenchMcp && !scheduled && !isSubagent &&
      session.permissionMode !== 'plan' && (!nativeCommand || nativeCommand.kind === 'skill')
    if (isDevWorkbenchTurn) {
      this.workflowSuggestions?.beginTurn(session, assistantMessageId)
    }
    const extraRoots = session.additionalProjects?.flatMap(mount => {
      const project = this.getProject(mount.projectId, sessionSpaceKey)
      return project && !project.archived && mount.workspacePath ? [mount.workspacePath] : []
    })
    const hint = this.domainHints.get(session)
    this.domainHints.delete(session)
    const inferred = hint && !session.groupSessionId && !session.knowledgeDomain &&
      hint.workspace === session.workspacePath && hint.requirement === session.requirementId
      ? hint.domain : undefined
    // Resolve session MCP env FIRST so Turn-1 Frozen Snapshot has fresh work binding
    // (and still falls back seamlessly to local cached memories + personal prefs when offline!).
    const mcpEnv = review ? null : await this.resolveSessionMcpEnv(session, inferred)

    const isFirstTurn = !session.externalThreadId
    const needsPostCompactRefresh =
      !isFirstTurn &&
      session.agentType !== 'codex' &&
      this.postCompactRefreshSessions.has(session.id)
    const needsCodexPostCompactStageNoteRefresh =
      !isFirstTurn &&
      session.agentType === 'codex' &&
      this.postCompactStageNoteRefreshSessions.has(session.id)
    const shouldReadStageNote = Boolean(
      this.getStageNote &&
        session.requirementId &&
        session.requirementStageId &&
        isReqDevRetrievalEnabled &&
        (isFirstTurn ||
          needsPostCompactRefresh ||
          needsCodexPostCompactStageNoteRefresh ||
          (isDevWorkbenchTurn && isDirectInteractiveChat))
    )
    // Keep Turn-1 Frozen Snapshot even on Turn-1 `/goal` (skip only on explicit goalAction resume/control turns).
    const allowSnapshot = isFirstTurn || needsPostCompactRefresh || (!goalObjective && !input.goalAction)
    const [personalPrefs, personalTagNetwork, currentStageNote] = await Promise.all([
      isDirectInteractiveChat && allowSnapshot && input.goalAction !== 'resume'
        ? (this.getPersonalPreferencesSnapshot?.().catch(() => null) ?? Promise.resolve(null))
        : Promise.resolve(null),
      isDirectInteractiveChat && allowSnapshot && input.goalAction !== 'resume'
        ? (this.getPersonalTagNetwork?.().catch(() => null) ?? Promise.resolve(null))
        : Promise.resolve(null),
      shouldReadStageNote
        ? (this.getStageNote!(sessionSpaceKey, session.requirementId!, session.requirementStageId!).catch(() => null))
        : Promise.resolve(null)
    ])
    const frozenKnowledge =
      !review && isEnterpriseSpaceKey(sessionSpaceKey) && allowSnapshot && input.goalAction !== 'resume'
        ? this.getKnowledgeContext?.(session, personalPrefs, personalTagNetwork)
        : undefined
    if (frozenKnowledge?.work && !session.groupSessionId) {
      session.knowledgeContext = { ...frozenKnowledge.work, skills: [...frozenKnowledge.work.skills], memories: [] }
      this.notifyKnowledge(session)
    }
    if (frozenKnowledge?.text) {
      staticStartParts.push(frozenKnowledge.text)
    } else if (isDirectInteractiveChat && !isEnterpriseSpaceKey(sessionSpaceKey)) {
      const personalNetworkText = formatPersonalKnowledgeNetworkSnapshot(personalTagNetwork)
      if (personalNetworkText) staticStartParts.push(personalNetworkText)
      if (personalPrefs) staticStartParts.push(personalPrefs)
    } else if (personalPrefs) {
      staticStartParts.push(personalPrefs)
    }

    const staticSessionStartContext =
      staticStartParts.length > 0 ? staticStartParts.join('\n\n') : undefined

    const handoff = this.pendingHandoffContexts.get(session.id) ??
      (isFirstTurn && !isFirstUserMessage && !review ? buildHandoffSummary(session.messages.slice(0, -2)) : '')
    const localStageNoteBlock =
      (isFirstTurn || needsPostCompactRefresh || needsCodexPostCompactStageNoteRefresh) &&
      currentStageNote &&
      !hasDuplicateStageNoteContext(currentStageNote, [handoff, ...turnContextPrefixes])
        ? buildLocalStageNoteContextBlock(currentStageNote, STAGE_NOTE_AGENT_MAX_TOTAL_CHARS)
        : null
    let systemContext: string | undefined
    let fallbackSystemContext: string | undefined
    if (isFirstTurn) {
      const turn1Parts = [...staticStartParts]
      if (localStageNoteBlock) {
        turn1Parts.push(localStageNoteBlock)
      }
      if (handoff) {
        this.pendingHandoffContexts.delete(session.id)
        turn1Parts.push(handoff)
      }
      systemContext = turn1Parts.length > 0 ? turn1Parts.join('\n\n') : undefined
      fallbackSystemContext = undefined
    } else if (needsPostCompactRefresh) {
      if (handoff) {
        this.pendingHandoffContexts.delete(session.id)
        this.queueTurnContext(session.id, handoff)
      }
      const refreshParts = [staticSessionStartContext, localStageNoteBlock].filter(Boolean)
      systemContext = refreshParts.length > 0 ? refreshParts.join('\n\n') : undefined
      fallbackSystemContext = staticSessionStartContext
    } else {
      if (handoff) {
        this.pendingHandoffContexts.delete(session.id)
        this.queueTurnContext(session.id, handoff)
      }
      if (needsCodexPostCompactStageNoteRefresh && localStageNoteBlock) {
        turnContextPrefixes.unshift(localStageNoteBlock)
      }
      systemContext = undefined
      fallbackSystemContext = staticSessionStartContext
    }

    const injectStageNoteTurnCheck =
      isDevWorkbenchTurn &&
      isDirectInteractiveChat &&
      Boolean(session.requirementStageId) &&
      shouldInjectStageNoteTurnCheck({
        isFirstTurn,
        userPromptText: text,
        stageNote: currentStageNote,
        messages: session.messages.slice(0, -2)
      })

    const baseTurnText = text || (nativeCommand ? '' : tMain('engine.attachmentOnlyPrompt'))
    const turnText =
      turnContextPrefixes.length > 0
        ? `${turnContextPrefixes.join('\n\n')}\n\n${baseTurnText}`
        : baseTurnText

    const checkpoint = session.workspacePath && !this.isHiddenBackgroundSession(session) && session.permissionMode !== 'plan'
      ? await startCheckpoint(session.id, cwd).catch(() => undefined)
      : undefined
    if (this.sessions.get(session.id) !== session || session.status !== 'running' ||
        session.messages.at(-1)?.id !== assistantMessageId) {
      if (this.turnControllers.get(session) === controller) this.dispatchingQueue.delete(session)
      return { ok: false, error: tMain('engine.busySend') }
    }
    if (controller.signal.aborted) {
      this.applyAndForwardEvent(session, { type: 'turn_completed', sessionId, messageId: assistantMessageId })
      return { ok: false, error: getMainIntlLocale().startsWith('zh') ? '已停止发送' : 'Send cancelled' }
    }
    if (scheduled && !scheduled(session)) {
      const error = tMain('engine.busySend')
      this.applyAndForwardEvent(session, { type: 'turn_failed', sessionId, messageId: assistantMessageId, error })
      return { ok: false, error }
    }
    void adapter
      .sendTurn({
        sessionId: session.id,
        knowledgeContext: injectStageNoteTurnCheck ? STAGE_NOTE_TURN_CHECK : undefined,
        signal: controller.signal,
        goalAction: input.goalAction,
        goalObjective,
        failOnResumeMiss: input.goalAction === 'resume',
        allowNativeMemories: this.resolveAllowNativeMemories(session, sessionPaths, {
          review: Boolean(review),
          scheduled: Boolean(scheduled)
        }),
        onUsage: this.createUsageReporter?.(
          sessionSpaceKey, review?.sourcePath ?? session.workspacePath ?? null, session.requirementId, Boolean(scheduled) || this.isHiddenBackgroundSession(session)
        ),
        messageId: assistantMessageId,
        cwd,
        additionalDirectories: this.isHiddenBackgroundSession(session) ? undefined
          : session.requirementId ? extraRoots ?? []
            : session.additionalDirectories,
        externalThreadId: session.externalThreadId,
        permissionMode: session.permissionMode,
        modelId: session.modelId,
        reasoningEffort: session.reasoningEffort,
        serviceTier: session.serviceTier,
        text: review ? turnText + '\n\n' + review.patch : turnText,
        sandboxOverride: review ? 'read-only' : undefined,
        disablePlanCollaborationMode: Boolean(review),
        declineAllApprovals: Boolean(review),
        requirePlanMode: Boolean(review),
        attachments,
        skills,
        mentions,
        nativeCommand,
        mcpEnv,
        knowledgeMcp,
        browserMcp,
        computerMcp,
        workbenchMcp,
        subagentMcp,
        runtimeIsolation: this.resolveSpaceIsolation(sessionSpaceKey),
        systemContext,
        fallbackSystemContext,
        reinjectSystemContext: needsPostCompactRefresh || undefined,
        callbacks: {
          onImage: (id, content) => this.receiveImage(session, assistantMessageId, id, content),
          onExternalThreadId: (extId) => {
            if (session.externalThreadId !== extId) {
              session.externalThreadId = extId
              this.scheduleSave(session.id)
            }
          },
          onEvent: (event) => {
            if (questionReply && event.type === 'turn_started') {
              this.applyAndForwardEvent(session, questionReply.resolution)
              event = { ...event, sentMessage: userMessage }
            }
            if (event.type === 'turn_completed' && !event.stopped) {
              if (needsPostCompactRefresh) this.postCompactRefreshSessions.delete(session.id)
              if (needsCodexPostCompactStageNoteRefresh) {
                this.postCompactStageNoteRefreshSessions.delete(session.id)
              }
              frozenKnowledge?.delivered()
            }
            this.applyAndForwardEvent(session, event, event.type === 'file_changed' ? checkpoint?.(event.change.path) : undefined)
          }
        }
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err)
        this.applyAndForwardEvent(session, {
          type: 'turn_failed',
          sessionId: session.id,
          messageId: assistantMessageId,
          error: message
        })
      })

    return {
      ok: true,
      userMessage: structuredClone(userMessage),
      assistantMessageId
    }
  }

  public async abortTurn(sessionId: string, visited: Set<string> = new Set()): Promise<{ ok: boolean }> {
    await this.init()
    if (visited.has(sessionId)) return { ok: true }
    visited.add(sessionId)
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false }
    this.pausedQueues.add(session)
    this.turnControllers.get(session)?.abort()
    this.compactionControllers.get(sessionId)?.abort()
    if (this.autoCompactions.has(sessionId)) {
      await this.cancelAutoCompaction(sessionId)
    }
    // Wake any parent subagent_wait calls immediately.
    this.subagentMcpServer?.notifyParentAborted(sessionId)
    try {
      await this.adapters.get(session.agentType)?.abortTurn(sessionId)
    } catch {
      // Never skip child cleanup / cascade abort if adapter interrupt times out
    } finally {
      if (this.isActiveSubagentSession(session) && !this.interruptingForFollowUp.has(session)) {
        session.subagentStopped = true
        void this.saveSessionNow(session).catch(() => undefined)
        this.subagentMcpServer?.notifyChildStopped(sessionId)
        this.mirrorChildSessionToParent(sessionId, 'turn_aborted', { statusOverride: 'cancelled' })
      }

      // Cascade-abort active TBoat child subagent sessions (NEVER deleting their worktrees).
      const activeChildren = Array.from(this.sessions.values()).filter(
        (s) =>
          this.isActiveSubagentSession(s) &&
          s.subagentMeta.parentSessionId === sessionId &&
          (s.status === 'running' || s.status === 'waiting_approval' || this.turnControllers.has(s))
      )
      for (const child of activeChildren) {
        await this.abortTurn(child.id, visited).catch(() => undefined)
      }
    }
    return { ok: true }
  }

  public async respondApproval(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<{ ok: boolean; error?: string }> {
    await this.init()
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, error: tMain('engine.sessionNotFound') }
    const adapter = this.adapters.get(session.agentType)
    if (!adapter) return { ok: false, error: tMain('engine.adapterNotFound') }
    return adapter.respondApproval(sessionId, approvalId, decision)
  }

  public async respondAskQuestion(
    sessionId: string,
    questionId: string,
    input: RespondAskQuestionInput
  ): Promise<{ ok: boolean; error?: string }> {
    await this.init()
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false, error: tMain('engine.sessionNotFound') }
    const adapter = this.adapters.get(session.agentType)
    if (!adapter) return { ok: false, error: tMain('engine.adapterNotFound') }
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const msg = session.messages[i]!
      const blockSources: Array<{ blocks: LocalMessageBlock[]; subagentId?: string }> = [
        { blocks: msg.blocks },
        ...(msg.subagents ?? [])
          .filter((sub) => Array.isArray(sub.blocks) && sub.blocks.length > 0)
          .map((sub) => ({ blocks: sub.blocks!, subagentId: sub.id }))
      ]
      for (const { blocks, subagentId } of blockSources) {
        const question = blocks.find((b): b is Extract<LocalMessageBlock, { type: 'ask_question' }> =>
          b.type === 'ask_question' && b.questionId === questionId)
        if (!question?.asyncItemId) continue
        if (question.status !== 'pending' || session.agentType !== 'codex') {
          return { ok: false, error: tMain('adapter.error.questionExpired') }
        }
        const chosen = question.options.find(o => o.optionId === input.optionId)
        const answerText = input.cancelled ? undefined : chosen?.label ?? input.freeText?.trim()
        if (!input.cancelled && !answerText) return { ok: false, error: tMain('engine.emptyMessage') }
        const resolution: Extract<AgentStreamEvent, { type: 'ask_question_resolved' }> = {
          type: 'ask_question_resolved', sessionId, questionId,
          ...(subagentId ? { subagentId } : {}),
          status: input.cancelled ? 'cancelled' : 'answered', answerText, chosenOptionId: chosen?.optionId
        }

        // Codex accepts one user message for the whole batch. Skipped questions have no reply.
        const batch = blocks.filter((b): b is typeof question =>
          b.type === 'ask_question' && b.asyncItemId === question.asyncItemId)
        if (!batch.some(q => q !== question && q.status === 'pending')) {
          const replies = batch.flatMap(q => {
            const answer = q === question ? answerText : q.answerText
            return answer ? [{ questionItemId: q.questionId, question: q.question, answer }] : []
          })
          if (replies.length) {
            const text = encodeCodexQuestionReply(replies)
            if (session.status === 'running' || session.status === 'waiting_approval') {
              try {
                await this.codexAdapter.steer(sessionId, { text })
              } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) }
              }
            } else {
              if (this.isHiddenBackgroundSession(session)) return { ok: false, error: tMain('adapter.error.questionExpired') }
              return this.sendMessage(sessionId, { text }, undefined, undefined, {
                displayText: replies.map(r => r.answer).join('\n'), resolution
              })
            }
          }
        }
        this.applyAndForwardEvent(session, resolution)
        return { ok: true }
      }
    }
    return adapter.respondAskQuestion(sessionId, questionId, input)
  }

  public async getStorageStats(projectCount: number): Promise<TboatStorageStats> {
    await this.init()
    const activeSpaceKey = this.spaceManager.getActiveSpaceKey()
    const activePaths = this.spaceManager.getPaths(activeSpaceKey)
    let sessionCount = 0
    let messageCount = 0
    for (const s of this.sessions.values()) {
      if (normalizeSpaceKey(s.spaceKey) !== activeSpaceKey) continue
      sessionCount += 1
      messageCount += s.messages.length
    }
    const [attStats, totalStats] = await Promise.all([
      measureDirectoryStats(activePaths.attachmentsDir),
      measureDirectoryStats(this.userDataPath)
    ])
    return {
      userDataPath: this.userDataPath,
      workspacesRoot: this.spaceManager.getWorkspacesRoot(),
      activeSpaceKey,
      activeWorkspaceRoot: activePaths.rootDir,
      codexHomeDir: activePaths.codexHomeDir,
      agyGeminiDir: activePaths.agyGeminiDir,
      sessionCount,
      messageCount,
      projectCount: Math.max(0, Math.round(projectCount)),
      attachmentCount: attStats.files,
      attachmentBytes: attStats.bytes,
      totalBytes: totalStats.bytes
    }
  }

  public async clearAttachmentCache(): Promise<TboatClearCacheResult> {
    await this.init()
    const resolvedRoot = path.resolve(this.spaceManager.getPaths().attachmentsDir)
    const entries = await readdir(resolvedRoot, { withFileTypes: true }).catch(() => [])
    let removedCount = 0
    let freedBytes = 0

    for (const entry of entries) {
      const target = path.resolve(resolvedRoot, entry.name)
      const rel = path.relative(resolvedRoot, target)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
      try {
        const info = await lstat(target)
        if (info.isSymbolicLink()) continue
        if (info.isDirectory()) {
          const sub = await measureDirectoryStats(target)
          await rm(target, { recursive: true, force: true })
          removedCount += sub.files
          freedBytes += sub.bytes
        } else if (info.isFile()) {
          await rm(target, { force: true })
          removedCount += 1
          freedBytes += info.size
        }
      } catch {
        // Ignore locked or already-removed attachment entries
      }
    }

    return { ok: true, removedCount, freedBytes }
  }

  // ─── Hot-Session Explicit Skill Extraction ───────────────────────────────────

  public queueTurnContext(sessionId: string, contextMarkdown: string): void {
    const trimmed = contextMarkdown.trim()
    if (!trimmed) return
    const existing = this.pendingTurnContexts.get(sessionId) ?? []
    existing.push(trimmed)
    this.pendingTurnContexts.set(sessionId, existing.slice(-4))
  }

  public async setSessionContext(
    sessionId: string,
    contextMarkdown: string
  ): Promise<{ ok: boolean }> {
    await this.init()
    const session = this.sessions.get(sessionId)
    if (!session) return { ok: false }
    const trimmed = contextMarkdown.trim()
    if (trimmed) {
      if (!session.externalThreadId) {
        this.pendingHandoffContexts.set(session.id, trimmed)
      } else {
        // Turn 2+ safe: systemContext is ignored on resumed threads in both Codex & Agy
        this.pendingTurnContexts.set(session.id, [trimmed])
      }
    } else {
      this.pendingHandoffContexts.delete(session.id)
      this.pendingTurnContexts.delete(session.id)
    }
    return { ok: true }
  }

  /**
   * Client-side Zero-LLM-Server handoff summary generator:
   * prioritizes the living Stage Note (if present), injects stage-role & dispatch context,
   * keeps git diff context strictly bounded (never dumps 28k raw diff), and reuses a local warm
   * session via zero-spawn `adapter.runForkedTurn` (falling back to `forkThread` or a local read-only turn).
   */
  public async generateHandoffSummary(
    input: GenerateHandoffSummaryInput,
    worktreeDiff?: WorktreeDiffResult | null,
    stageNote?: StageNoteSnapshot | null,
    { signal, onProgress }: { signal?: AbortSignal; onProgress?: (progress: HandoffSummaryProgress) => void } = {}
  ): Promise<GenerateHandoffSummaryResult & { stageNoteStale?: boolean }> {
    await this.init()
    signal?.throwIfAborted()
    const stageSessions: LocalSession[] = []
    for (const sid of input.sessionIds) {
      const s = this.sessions.get(sid)
      if (s) stageSessions.push(s)
    }
    if (input.activeSessionId && !stageSessions.some((s) => s.id === input.activeSessionId)) {
      const active = this.sessions.get(input.activeSessionId)
      if (active) stageSessions.unshift(active)
    }

    const stageRole: StageWorkRole = inferStageWorkRole(
      input.fromStageName,
      input.handoffPromptHint
    )
    const effectiveStageNote = input.useStageNote === false ? null : stageNote
    const noteMarkdown = effectiveStageNote?.markdown?.trim() ?? ''
    const hasStageNote = Boolean(noteMarkdown)
    const stageNoteUpdatedAt = effectiveStageNote?.updatedAt ?? null
    const diffIncluded = Boolean(
      worktreeDiff?.ok &&
        (worktreeDiff.changedFiles.length > 0 ||
          worktreeDiff.statsSummary.trim() ||
          worktreeDiff.diffText.trim())
    )

    const changedFiles = Array.from(
      new Set([
        ...(worktreeDiff?.changedFiles ?? []),
        ...(input.includeWorktreeDiff === false ? [] : stageSessions.flatMap((s) => s.changedFiles.map((f) => f.path)))
      ])
    )
    const branch = worktreeDiff?.branch ?? (input.includeWorktreeDiff === false ? null : stageSessions[0]?.worktreeBranch ?? null)
    const commitSha = worktreeDiff?.commitSha ?? null

    const noteStaleness = hasStageNote
      ? detectStageNoteStaleness({
          noteUpdatedAt: stageNoteUpdatedAt,
          sessions: stageSessions
        })
      : { stale: false, reason: 'none' as const, postNoteTurns: 0, postNoteFileChanges: 0 }
    const stageNoteStale = noteStaleness.stale

    const baseResultMeta = {
      sessionCount: stageSessions.length,
      changedFiles,
      branch,
      commitSha,
      usedStageNote: hasStageNote,
      stageNoteUpdatedAt,
      stageNoteStale,
      diffIncluded,
      stageRole
    }

    const noteUpdatedMs = effectiveStageNote?.updatedAt
      ? Date.parse(effectiveStageNote.updatedAt)
      : Number.NaN
    const isAfterStageNote = (createdAt: string): boolean => {
      if (!effectiveStageNote?.updatedAt) return true
      const msgMs = Date.parse(createdAt)
      if (Number.isFinite(noteUpdatedMs) && Number.isFinite(msgMs)) {
        return msgMs > noteUpdatedMs
      }
      return createdAt > effectiveStageNote.updatedAt
    }

    const formatTabSummary = (s: LocalSession, idx: number): string => {
      const turns = s.messages
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .slice(-8)
        .map((m) => {
          const body = extractMessageText(m).trim()
          if (!body) return ''
          return `[${m.role}] ${body.slice(0, 700)}`
        })
        .filter(Boolean)
        .join('\n')
      return `### Tab ${idx + 1}: ${s.title}\n${turns || '(no messages yet)'}`
    }

    const formatIncrementalMessages = (sessions: LocalSession[]): string => {
      const items: Array<{ createdAt: string; sortMs: number; line: string }> = []
      const multiTab = sessions.length > 1
      for (const s of sessions) {
        for (const m of s.messages) {
          if (m.role !== 'user' && m.role !== 'assistant') continue
          if (!isAfterStageNote(m.createdAt)) continue
          const body = extractMessageText(m).trim()
          if (!body) continue
          const prefix = multiTab ? `[${s.title} | ${m.role}]` : `[${m.role}]`
          const ms = Date.parse(m.createdAt)
          items.push({
            createdAt: m.createdAt,
            sortMs: Number.isFinite(ms) ? ms : 0,
            line: `${prefix} ${body.slice(0, 500)}`
          })
        }
      }
      items.sort((a, b) =>
        a.sortMs !== b.sortMs ? a.sortMs - b.sortMs : a.createdAt.localeCompare(b.createdAt)
      )
      return items
        .slice(-6)
        .map((item) => item.line)
        .join('\n')
    }

    const tabSummaries = stageSessions.map((s, idx) => formatTabSummary(s, idx))
    const recentCorroborationTabs = stageSessions
      .map((s, idx) => {
        const turns = s.messages
          .filter((m) => (m.role === 'user' || m.role === 'assistant') && (!hasStageNote || !isAfterStageNote(m.createdAt)))
          .slice(-4)
          .map((m) => {
            const body = extractMessageText(m).trim()
            if (!body) return ''
            return `[${m.role}] ${body.slice(0, 450)}`
          })
          .filter(Boolean)
          .join('\n')
        return turns ? `### Tab ${idx + 1}: ${s.title}\n${turns}` : ''
      })
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 4_000)
    const dispatchesBlock = input.stageDispatchesSummary?.trim()
      ? input.stageDispatchesSummary.trim().slice(0, 3_500)
      : ''
    const promptHint = input.handoffPromptHint?.trim() ?? ''

    const handoffKind = input.handoffKind ?? 'stage_complete'
    const isContractChange = handoffKind === 'contract_change'
    const isTaskDispatch = handoffKind === 'task_dispatch'
    const isRework = handoffKind === 'rework'
    const completionOnly = handoffKind === 'stage_complete' && !input.toStageName

    const buildFallbackMarkdown = (): string => {
      if (hasStageNote) {
        const parts: string[] = [noteMarkdown]
        if (diffIncluded) {
          const hasBranchMention = branch ? noteMarkdown.includes(branch) : true
          const listedFiles = (worktreeDiff?.changedFiles ?? changedFiles).slice(0, 12)
          const hasFileMention =
            listedFiles.length === 0 || listedFiles.some((f) => noteMarkdown.includes(f))
          if (!hasBranchMention || !hasFileMention) {
            const footerLines: string[] = ['', '---', '### 代码变更参考']
            if (branch) {
              footerLines.push(`- 分支：\`${branch}\`${commitSha ? ` (\`${commitSha}\`)` : ''}`)
            }
            if (listedFiles.length > 0) {
              const total = worktreeDiff?.changedFiles?.length ?? changedFiles.length
              footerLines.push(
                `- 涉及文件（${total} 个）：${listedFiles.map((f) => `\`${f}\``).join('、')}${total > listedFiles.length ? ' 等' : ''}`
              )
            }
            parts.push(footerLines.join('\n'))
          }
        }
        return parts.join('\n')
      }

      const heading = completionOnly
        ? `## ${input.fromStageName} 交付记录（${input.requirementCode}）`
        : isTaskDispatch
          ? `## ${input.fromStageName} → ${input.toStageName} 协作修复任务（${input.requirementCode}）`
          : isRework
            ? `## ${input.fromStageName} → ${input.toStageName} 打回返工说明（${input.requirementCode}）`
            : isContractChange
              ? `## ${input.fromStageName} → ${input.toStageName} 契约 / 开发变更说明（${input.requirementCode}）`
              : stageRole === 'qa'
                ? `## ${input.fromStageName} → ${input.toStageName} 测试验收与交接报告（${input.requirementCode}）`
                : stageRole === 'design'
                  ? `## ${input.fromStageName} → ${input.toStageName} 方案设计与交接说明（${input.requirementCode}）`
                  : `## ${input.fromStageName} → ${input.toStageName} 交接说明（${input.requirementCode}）`

      const lines: string[] = [heading, '']
      const recentAssistantNotes = stageSessions
        .map((s) => {
          const lastAsst = [...s.messages].reverse().find((m) => m.role === 'assistant')
          const text = lastAsst ? extractMessageText(lastAsst).trim() : ''
          return text ? `- **${s.title}**：${text.slice(0, 400)}` : null
        })
        .filter(Boolean) as string[]

      if (handoffKind === 'stage_complete' && stageRole === 'qa') {
        if (dispatchesBlock) {
          lines.push('### 缺陷派单与返工闭环状态')
          lines.push(dispatchesBlock)
          lines.push('')
        }
        if (recentAssistantNotes.length > 0) {
          lines.push('### 测试验证结论与进展')
          lines.push(...recentAssistantNotes)
          lines.push('')
        }
        if (diffIncluded) {
          lines.push('### 自动化测试 / 代码变更参考')
          if (branch) {
            lines.push(`- 分支：\`${branch}\`${commitSha ? ` (\`${commitSha}\`)` : ''}`)
          }
          if (changedFiles.length > 0) {
            lines.push(`- 涉及文件（${changedFiles.length} 个）：`)
            for (const f of changedFiles.slice(0, 15)) {
              lines.push(`  - \`${f}\``)
            }
          }
          lines.push('')
        }
        if (!completionOnly) {
          lines.push('### 遗留风险与下游建议')
          lines.push(
            `- 请「${input.toStageName}」核对上述测试验收结论、缺陷闭环状态与遗留风险，确认后续推进/发布计划。`
          )
        }
        return lines.join('\n')
      }

      if (handoffKind === 'stage_complete' && stageRole === 'design') {
        if (recentAssistantNotes.length > 0) {
          lines.push('### 设计决策与方案摘要')
          lines.push(...recentAssistantNotes)
          lines.push('')
        }
        if (dispatchesBlock) {
          lines.push('### 协作与评审记录')
          lines.push(dispatchesBlock)
          lines.push('')
        }
        if (diffIncluded) {
          lines.push('### 涉及文档 / 代码变更')
          if (branch) {
            lines.push(`- 分支：\`${branch}\`${commitSha ? ` (\`${commitSha}\`)` : ''}`)
          }
          if (changedFiles.length > 0) {
            lines.push(`- 涉及文件（${changedFiles.length} 个）：`)
            for (const f of changedFiles.slice(0, 15)) {
              lines.push(`  - \`${f}\``)
            }
          }
          lines.push('')
        }
        if (!completionOnly) {
          lines.push('### 实现建议与待确认事项')
          lines.push(`- 请「${input.toStageName}」结合上方设计结论、约束与待确认事项推进后续实现。`)
        }
        return lines.join('\n')
      }

      if (diffIncluded || branch || changedFiles.length > 0) {
        lines.push(isContractChange ? '### 变更契约与涉及文件' : '### 变更范围')
        if (branch) {
          lines.push(`- 分支：\`${branch}\`${commitSha ? ` (\`${commitSha}\`)` : ''}`)
        }
        if (worktreeDiff?.recentCommits && worktreeDiff.recentCommits.length > 0) {
          lines.push('- 最近提交：')
          for (const commit of worktreeDiff.recentCommits.slice(0, 10)) {
            lines.push(`  - \`${commit}\``)
          }
        }
        if (changedFiles.length > 0) {
          lines.push(`- 涉及文件（${changedFiles.length} 个）：`)
          for (const f of changedFiles.slice(0, 20)) {
            lines.push(`  - \`${f}\``)
          }
        }
        lines.push('')
      }
      if (worktreeDiff?.statsSummary?.trim()) {
        lines.push('### Diff 统计')
        lines.push('```text')
        lines.push(worktreeDiff.statsSummary.trim().slice(0, 2000))
        lines.push('```')
        lines.push('')
      }
      if (dispatchesBlock) {
        lines.push('### 协作派单与返工状态')
        lines.push(dispatchesBlock)
        lines.push('')
      }
      if (recentAssistantNotes.length > 0) {
        lines.push(isContractChange ? '### 接口 / Mock / 字段变更摘要' : '### 本阶段关键进展')
        lines.push(...recentAssistantNotes)
        lines.push('')
      }
      if (completionOnly) return lines.join('\n')
      lines.push(isContractChange ? '### 下游适配建议' : '### 下游阶段注意事项')
      lines.push(
        isContractChange
          ? `- 请「${input.toStageName}」结合上述契约变更检查并同步更新本地接口调用、类型定义与 Mock 数据。`
          : `- 请结合上方需求文档（PRD）与变更范围继续推进「${input.toStageName}」阶段。`
      )
      return lines.join('\n')
    }

    const activeHotSession =
      (input.activeSessionId ? this.sessions.get(input.activeSessionId) : null) ??
      stageSessions.find(
        (s) => s.externalThreadId && s.status !== 'running' && s.status !== 'waiting_approval'
      ) ??
      null

    const settings = this.getSettings()
    const targetAgent: AgentKind =
      activeHotSession?.agentType ??
      input.preferredAgentType ??
      settings.defaultAgentType

    if (!this.isAgentEnabled(targetAgent)) {
      return {
        ok: true,
        markdown: buildFallbackMarkdown(),
        usedWarmSession: false,
        generatedByAgentKind: null,
        ...baseResultMeta,
        fallbackUsed: true
      }
    }

    const adapter = this.adapters.get(targetAgent)
    if (!adapter) {
      return {
        ok: true,
        markdown: buildFallbackMarkdown(),
        usedWarmSession: false,
        generatedByAgentKind: null,
        ...baseResultMeta,
        fallbackUsed: true
      }
    }

    const spaceKey = normalizeSpaceKey(
      activeHotSession?.spaceKey ?? this.spaceManager.getActiveSpaceKey()
    )
    const spacePaths = await this.spaceManager.ensureSpaceDirs(spaceKey)
    const cwd =
      input.worktreePath?.trim() || activeHotSession?.workspacePath || spacePaths.scratchDir

    const { modelId, reasoningEffort } = pickFastModelForAgent(
      targetAgent, await this.utilityCatalog(targetAgent), settings, activeHotSession?.modelId
    )
    signal?.throwIfAborted()
    const summaryModel = { modelId, reasoningEffort, serviceTier: activeHotSession?.serviceTier ?? 'default' } as const

    const lightweightDiffBlock =
      worktreeDiff?.ok &&
      (diffIncluded ||
        worktreeDiff.branch ||
        worktreeDiff.commitSha ||
        (worktreeDiff.recentCommits && worktreeDiff.recentCommits.length > 0))
        ? [
            `Branch: ${worktreeDiff.branch ?? '(unknown)'}${worktreeDiff.commitSha ? ` @ ${worktreeDiff.commitSha}` : ''}`,
            worktreeDiff.recentCommits && worktreeDiff.recentCommits.length > 0
              ? `Recent Commits:\n${worktreeDiff.recentCommits
                  .slice(0, 15)
                  .map((c) => `- ${c}`)
                  .join('\n')}`
              : '',
            worktreeDiff.statsSummary?.trim()
              ? `Diff Stat:\n${worktreeDiff.statsSummary.trim().slice(0, 2_000)}`
              : worktreeDiff.changedFiles.length > 0
                ? `Changed Files (${worktreeDiff.changedFiles.length}):\n${worktreeDiff.changedFiles
                    .slice(0, 25)
                    .map((f) => `- ${f}`)
                    .join('\n')}`
                : '',
            (worktreeDiff.filteredNoiseCount ?? 0) > 0
              ? `(Filtered ${worktreeDiff.filteredNoiseCount} noise file(s) such as lockfiles, build outputs, or assets)`
              : ''
          ]
            .filter(Boolean)
            .join('\n\n')
        : ''

    // Bounded diff block ALWAYS included on cold Path B when worktreeDiff is available (tightly capped at 8,000 chars)
    const fallbackDiffBlock = worktreeDiff?.ok
      ? [
          lightweightDiffBlock,
          worktreeDiff.diffText?.trim()
            ? `Git Diff (filtered & bounded):\n\`\`\`diff\n${worktreeDiff.diffText.slice(0, 8_000)}\n\`\`\``
            : ''
        ]
          .filter(Boolean)
          .join('\n\n')
      : ''

    const promptHeaderLines: string[] = completionOnly
      ? [
          `Write a completion record in Markdown for ${input.requirementCode} "${input.requirementTitle}", stage "${input.fromStageName}".`,
          'There is no recipient. Use the language of the requirement and summarize the deliverables, verification evidence, and open points.'
        ]
      : isTaskDispatch
        ? [
            `You are writing a concise, actionable Task / Bug Fix Dispatch in Markdown for requirement ${input.requirementCode}: "${input.requirementTitle}".`,
            `Dispatch route: ${input.fromStageName} -> ${input.toStageName}${input.toAssigneeName ? ` (${input.toAssigneeName})` : ''}.`,
            'Write directly in clear, scannable Markdown (same language as the requirement/conversation, Chinese if Chinese).',
            'Focus strictly on what needs to be fixed or implemented by the target stage: concrete symptoms/repro, expected behavior, affected endpoints/components/files, and acceptance check.'
          ]
        : isRework
          ? [
              `You are writing a concise Rework / Rejection Note in Markdown for requirement ${input.requirementCode}: "${input.requirementTitle}".`,
              `Rework route: ${input.fromStageName} -> ${input.toStageName}${input.toAssigneeName ? ` (${input.toAssigneeName})` : ''}.`,
              'Write directly in clear, scannable Markdown (same language as the requirement/conversation, Chinese if Chinese).',
              'Focus strictly on the blocking defects found, why the previous delivery did not pass, and the exact fix required before handing back.'
            ]
          : isContractChange
            ? [
                `You are generating a concise, high-signal Contract / Development Change Notification in Markdown for requirement ${input.requirementCode}: "${input.requirementTitle}".`,
                `Change notification route: ${input.fromStageName} -> ${input.toStageName}${input.toAssigneeName ? ` (${input.toAssigneeName})` : ''}.`,
                'Write directly in clear, scannable Markdown (use the same language as the requirement/conversation, Chinese if Chinese).',
                'Focus strictly on concrete API, endpoint, request/response payload, schema, field name, enum, error code, or mock data changes from the latest conversation and changes so the downstream stage AI agent can automatically inspect and adapt downstream code.'
              ]
            : stageRole === 'qa'
              ? [
                  `You are generating a concise, high-signal QA / Verification Stage Handoff Report in Markdown for requirement ${input.requirementCode}: "${input.requirementTitle}".`,
                  `Handoff route: ${input.fromStageName} -> ${input.toStageName}${input.toAssigneeName ? ` (${input.toAssigneeName})` : ''}.`,
                  'Write directly in clear, scannable Markdown (use the same language as the requirement/conversation, Chinese if Chinese).',
                  'Focus strictly on QA & release readiness: test coverage / test matrix, verified acceptance items & outcomes, bug dispatch / rework closure status, regression scope, remaining risks, and sign-off / release readiness.',
                  'Do NOT ask for or fabricate API/code diffs unless test automation code was explicitly changed in this stage.'
                ]
              : stageRole === 'design'
                ? [
                    `You are generating a concise, high-signal Design / Planning Stage Handoff Document in Markdown for requirement ${input.requirementCode}: "${input.requirementTitle}".`,
                    `Handoff route: ${input.fromStageName} -> ${input.toStageName}${input.toAssigneeName ? ` (${input.toAssigneeName})` : ''}.`,
                    'Write directly in clear, scannable Markdown (use the same language as the requirement/conversation, Chinese if Chinese).',
                    'Focus strictly on actionable design outcomes: key design decisions & rationale, architecture / API / data contract specifications, edge cases & constraints, open questions, and concrete implementation guidance for the downstream stage.'
                  ]
                : [
                    `You are generating a concise, high-signal stage handoff document in Markdown for requirement ${input.requirementCode}: "${input.requirementTitle}".`,
                    `Handoff route: ${input.fromStageName} -> ${input.toStageName}${input.toAssigneeName ? ` (${input.toAssigneeName})` : ''}.`,
                    'Write directly in clear, scannable Markdown (use the same language as the requirement/conversation, Chinese if Chinese).',
                    'Cover the delivered work, where to find it, checks performed and their results, open questions and next steps. Include technical details when supported by the actual project.'
                  ]

    if (handoffKind === 'stage_complete') {
      promptHeaderLines.push(
        'Use the supplied workflow records for status. Only report verification supported by evidence. Rework submitted for review still needs requester acceptance. Follow the project conventions in the supplied materials.'
      )
    }
    if (promptHint) {
      promptHeaderLines.push(
        `Primary structural requirement from stage template (MUST follow):\n${promptHint}`
      )
    }
    if (hasStageNote) {
      promptHeaderLines.push(
        stageNoteStale
          ? 'A local Stage Note (engineering working memory) is provided for reference, but it is STALE (substantive turns or file changes occurred after it was last updated). Treat the recent session context and actual worktree git diff as authoritative for newer work, and reconcile or drop any outdated claims from the Stage Note.'
          : 'A local Stage Note (engineering working memory) is provided as structured input. Cross-check it against the actual worktree git diff, recent session context, and dispatch records, then synthesize a crisp, concrete teammate-facing handoff (preserving exact repo-relative file paths, API/schema/config contracts, and runnable verification commands without inventing facts).'
      )
    }
    promptHeaderLines.push(
      'Rules: Do NOT include secrets, tokens, boilerplate greetings, process narration, thinking preamble, or pre-tool commentary (e.g. "我会先核对...", "Let me check..."). Portability: DO include exact repo-relative file paths, symbols, config keys, API/data contracts, runnable verification commands, git branches/commits/PRs, and shared team/Feishu/Figma URLs; omit only machine-local absolute/home/temp prefixes (`/Users/...`, `/home/...`, `~/Downloads/...`, `~/Desktop/...`, `C:\\...`, `/tmp/...`, `.tboat-desktop`, or local `scratch` temp files) because downstream teammates on other computers cannot open those local paths. Do NOT wrap the entire output in a markdown code fence. Return only the final handoff Markdown. Do not call memory tools or propose skills.'
    )
    const promptHeader = promptHeaderLines.join('\n')

    // Only retry the warm attempt once, with the supplied context in a new session.
    const warmTimeoutMs = 15_000
    const directTimeoutMs = 25_000
    let warmRetry: HandoffSummaryProgress | null = null
    let writing = false
    const onRetry = () => {
      writing = false
      onProgress?.('reconnecting')
    }
    const onText = () => {
      if (!writing) onProgress?.('writing')
      writing = true
    }
    const runSummaryTurn = async (
      tempSessionId: string,
      externalThreadId: string | null,
      promptText: string
    ): Promise<string> => {
      const timeout = AbortSignal.timeout(externalThreadId ? warmTimeoutMs : directTimeoutMs)
      const turnSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
      turnSignal.throwIfAborted()
      const tempMessageId = randomUUID()
      let onAbort: () => void
      const result = new Promise<string>((resolve, reject) => {
        let textOut = ''
        let lastNonEmptyTextOut = ''
        let sawToolSinceLastText = false
        let lastTextBlockId: string | null = null
        onAbort = () => reject(turnSignal.reason)
        turnSignal.addEventListener('abort', onAbort, { once: true })

        void adapter
          .sendTurn({
            signal: turnSignal,
            sessionId: tempSessionId,
            messageId: tempMessageId,
            cwd,
            externalThreadId,
            failOnResumeMiss: Boolean(externalThreadId),
            onUsage: this.createUsageReporter?.(spaceKey, cwd, input.requirementId),
            permissionMode: targetAgent === 'codex' ? 'full_auto' : 'plan',
            sandboxOverride: 'read-only',
            disablePlanCollaborationMode: true,
            declineAllApprovals: true,
            suppressCommentaryText: true,
            ...summaryModel,
            text: promptText,
            mcpEnv: null,
            browserMcp: null,
            computerMcp: null,
            workbenchMcp: null,
            runtimeIsolation: this.resolveSpaceIsolation(spaceKey),
            callbacks: {
              onExternalThreadId: () => undefined,
              onRetry,
              onEvent: (event) => {
                if (turnSignal.aborted) return
                if (event.type === 'tool_call_started' || event.type === 'tool_call_completed') {
                  if (textOut.trim()) lastNonEmptyTextOut = textOut
                  sawToolSinceLastText = true
                } else if (event.type === 'text_delta') {
                  onText()
                  if (
                    sawToolSinceLastText ||
                    (event.blockId && lastTextBlockId && event.blockId !== lastTextBlockId)
                  ) {
                    if (textOut.trim()) lastNonEmptyTextOut = textOut
                    textOut = ''
                    sawToolSinceLastText = false
                  }
                  if (event.blockId) lastTextBlockId = event.blockId
                  textOut += event.delta
                } else if (event.type === 'turn_completed') {
                  resolve(textOut.trim() || lastNonEmptyTextOut.trim())
                } else if (event.type === 'turn_failed') {
                  reject(new Error(event.error))
                }
              }
            }
          })
          .catch(reject)
      })
      try {
        return await result
      } finally {
        turnSignal.removeEventListener('abort', onAbort!)
        // This runtime belongs exclusively to this request, including while it starts.
        await adapter.closeSession(tempSessionId).catch(() => undefined)
      }
    }

    signal?.throwIfAborted()
    // Path A: Reuse local warm session (prefer zero-spawn runForkedTurn to preserve live process & prompt cache;
    // NEVER re-dump raw diffText into the warm session).
    if (
      activeHotSession &&
      (adapter.runForkedTurn || adapter.forkThread) &&
      activeHotSession.externalThreadId &&
      activeHotSession.status !== 'running' &&
      activeHotSession.status !== 'waiting_approval' &&
      !this.forkLockedSessionIds.has(activeHotSession.id)
    ) {
      const otherSessions = stageSessions.filter((s) => s.id !== activeHotSession.id)
      const warmOtherContext =
        hasStageNote && !stageNoteStale
          ? formatIncrementalMessages(otherSessions)
          : otherSessions
              .map((s, idx) => formatTabSummary(s, idx))
              .join('\n\n')
              .slice(0, 8_000)

      const warmPrompt = [
        promptHeader,
        hasStageNote
          ? stageNoteStale
            ? `\n## Current Stage Local Working Memory (Stale Reference — verify against newer turns & diff)\n${noteMarkdown.slice(0, 6_000)}`
            : `\n## Current Stage Local Working Memory (Cross-check against warm history & diff)\n${noteMarkdown.slice(0, 6_000)}`
          : '',
        dispatchesBlock
          ? `\n## Stage Dispatches & Rework Status\n${dispatchesBlock}`
          : '',
        warmOtherContext
          ? hasStageNote && !stageNoteStale
            ? `\n## Incremental Updates From Other Tabs Since Stage Note\n${warmOtherContext}`
            : `\n## Other Tabs in This Stage\n${warmOtherContext}`
          : '',
        lightweightDiffBlock
          ? `\n## Worktree Summary (Metadata & Diff Stat Only)\n${lightweightDiffBlock}`
          : ''
      ]
        .filter(Boolean)
        .join('\n')

      const browserMcp = this.resolveBrowserControlConfig()
      const warmComputerMcp =
        activeHotSession.sessionRole === 'requirement_bot' || this.isSubagentSession(activeHotSession)
          ? null
          : this.resolveComputerControlConfig(activeHotSession.id)
      const warmKnowledgeMcp = this.resolveKnowledgeMcpConfig(activeHotSession)
      const warmSubagentMcp = this.resolveSubagentMcpConfig(activeHotSession)
      const isHotReqDev = Boolean(
        activeHotSession.requirementId &&
          activeHotSession.requirementContextEnabled !== false &&
          !this.isHiddenBackgroundSession(activeHotSession)
      )
      const warmWorkbenchMcp = isHotReqDev ? this.resolveWorkbenchMcpConfig('dev') : null

      // Path A1: Preferred zero-spawn warm-process forked turn
      if (adapter.runForkedTurn) {
        this.forkLockedSessionIds.add(activeHotSession.id)
        try {
          // A disconnected warm fork can spend its entire turn waiting for the
          // network. Switch to the direct attempt on the first pre-output retry.
          const warm = new AbortController()
          const runFork = async () =>
            adapter.runForkedTurn!({
              parentSessionId: activeHotSession.id,
              signal: signal ? AbortSignal.any([signal, warm.signal]) : warm.signal,
              onRetry: () => {
                if (!writing) warm.abort()
                else onRetry()
              },
              onText,
              onUsage: this.createUsageReporter?.(spaceKey, cwd, input.requirementId),
              cwd,
              prompt: warmPrompt,
              ...summaryModel,
              mcpEnv: null,
              knowledgeMcp: warmKnowledgeMcp,
              browserMcp,
              computerMcp: warmComputerMcp,
              workbenchMcp: warmWorkbenchMcp,
              subagentMcp: warmSubagentMcp,
              timeoutMs: warmTimeoutMs
            })
          const runWithSubagentFreeze = () => this.withSubagentFreeze(activeHotSession.id, runFork)
          const runFrozenFork = () =>
            this.withComputerReadOnlyFreeze
              ? this.withComputerReadOnlyFreeze(runWithSubagentFreeze, activeHotSession.id)
              : runWithSubagentFreeze()
          const forkRes =
            this.withWorkbenchReadOnlyFreeze && input.requirementId
              ? await this.withWorkbenchReadOnlyFreeze(input.requirementId, runFrozenFork)
              : await runFrozenFork()
          signal?.throwIfAborted()
          if (forkRes.forkedThreadId) warmRetry = warm.signal.aborted ? 'reconnecting' : 'retrying'
          const markdown = sanitizeHandoffMarkdown(forkRes.ok ? forkRes.text : '')
          if (markdown.length >= 20) {
            return {
              ok: true,
              markdown,
              usedWarmSession: true,
              generatedByAgentKind: targetAgent,
              ...baseResultMeta
            }
          }
        } catch {
          // Fall through to forkThread or direct local generation
        } finally {
          this.forkLockedSessionIds.delete(activeHotSession.id)
        }
      }

      // Only use the legacy path if the adapter never obtained a warm fork.
      signal?.throwIfAborted()
      if (!warmRetry && adapter.forkThread) {
        const readOnlyWorkbenchMcp = isHotReqDev
          ? this.resolveWorkbenchMcpConfig('read_only')
          : null
        const forkedThreadId = await adapter
          .forkThread(
            activeHotSession.id,
            cwd,
            null,
            browserMcp,
            readOnlyWorkbenchMcp,
            undefined,
            warmKnowledgeMcp,
            warmSubagentMcp,
            warmComputerMcp
          )
          .catch(() => null)
        signal?.throwIfAborted()
        if (forkedThreadId) {
          warmRetry = 'retrying'
          const tempSessionId = `handoff-warm-${randomUUID()}`
          try {
            const markdown = sanitizeHandoffMarkdown(
              await runSummaryTurn(tempSessionId, forkedThreadId, warmPrompt)
            )
            if (markdown.length >= 20) {
              return {
                ok: true,
                markdown,
                usedWarmSession: true,
                generatedByAgentKind: targetAgent,
                ...baseResultMeta
              }
            }
          } catch {
            // Fall through to direct local generation
          }
        }
      }
    }

    // Path B: Direct local read-only turn when warm fork isn't available or failed
    signal?.throwIfAborted()
    const incrementalAllTabs = hasStageNote ? formatIncrementalMessages(stageSessions) : ''
    const hasDirectContext =
      hasStageNote ||
      tabSummaries.length > 0 ||
      Boolean(fallbackDiffBlock) ||
      Boolean(lightweightDiffBlock) ||
      Boolean(dispatchesBlock)

    if (hasDirectContext) {
      if (warmRetry) onProgress?.(warmRetry)
      writing = false
      const tempSessionId = `handoff-local-${randomUUID()}`
      try {
        const directPrompt =
          hasStageNote && !stageNoteStale
            ? [
                promptHeader,
                `\n## Current Stage Local Working Memory\n${noteMarkdown.slice(0, 12_000)}`,
                incrementalAllTabs
                  ? `\n## Incremental Updates Since Stage Note\n${incrementalAllTabs}`
                  : '',
                recentCorroborationTabs
                  ? `\n## Recent Stage Session Context (Corroborating Evidence)\n${recentCorroborationTabs}`
                  : '',
                dispatchesBlock
                  ? `\n## Stage Dispatches & Rework Status\n${dispatchesBlock}`
                  : '',
                fallbackDiffBlock
                  ? `\n## Current Worktree Diff\n${fallbackDiffBlock}`
                  : lightweightDiffBlock
                    ? `\n## Worktree Summary (Metadata & Diff Stat Only)\n${lightweightDiffBlock}`
                    : ''
              ]
                .filter(Boolean)
                .join('\n')
            : [
                promptHeader,
                hasStageNote && stageNoteStale
                  ? `\n## Stage Note (Stale Reference)\n${noteMarkdown.slice(0, 6_000)}`
                  : '',
                input.prdContent?.trim()
                  ? `\n## Requirement PRD\n${input.prdContent.trim().slice(0, 3_000)}`
                  : '',
                dispatchesBlock
                  ? `\n## Stage Dispatches & Rework Status\n${dispatchesBlock}`
                  : '',
                tabSummaries.length > 0
                  ? `\n## Stage Tabs Summary\n${tabSummaries.join('\n\n').slice(0, 10_000)}`
                  : '',
                fallbackDiffBlock ? `\n## Current Worktree Diff\n${fallbackDiffBlock}` : ''
              ]
                .filter(Boolean)
                .join('\n')

        const markdown = sanitizeHandoffMarkdown(
          await runSummaryTurn(tempSessionId, null, directPrompt)
        )
        if (markdown.length >= 20) {
          return {
            ok: true,
            markdown,
            usedWarmSession: false,
            generatedByAgentKind: targetAgent,
            ...baseResultMeta
          }
        }
      } catch {
        // Fall through to deterministic fallback
      }
    }

    signal?.throwIfAborted()
    return {
      ok: true,
      markdown: buildFallbackMarkdown(),
      usedWarmSession: false,
      generatedByAgentKind: null,
      ...baseResultMeta,
      fallbackUsed: true
    }
  }

  /**
   * Local utility turn that reorganizes/deduplicates an existing stage note (plus recent stage
   * session turns/artifacts and multi-worktree diffs) into actionable Engineering Working Memory.
   */
  public async compactStageNote(input: CompactStageNoteInput): Promise<CompactStageNoteResult> {
    await this.init()
    const stageSessions: LocalSession[] = []
    for (const sid of input.sessionIds ?? []) {
      const s = this.sessions.get(sid)
      if (s) stageSessions.push(s)
    }
    if (input.activeSessionId && !stageSessions.some((s) => s.id === input.activeSessionId)) {
      const active = this.sessions.get(input.activeSessionId)
      if (active) stageSessions.unshift(active)
    }

    const existingMd =
      input.existingNote?.markdown?.trim().slice(0, STAGE_NOTE_AGENT_MAX_TOTAL_CHARS) ?? ''
    const turnsSummary = formatStageSessionTurnsForCompaction(stageSessions, {
      maxMessagesPerTab: 12,
      maxCharsPerMessage: 1_200,
      maxTotalChars: 10_000
    })
    const allDiffs: Array<WorktreeDiffResult | null | undefined> = [
      ...(input.worktreeDiffs ?? []),
      input.worktreeDiff
    ]
    const diffSummary = formatStageWorktreeDiffsForCompaction(allDiffs, 6_000)

    if (!existingMd && !turnsSummary && !diffSummary) {
      return {
        ok: false,
        error: 'No stage note, session history, or worktree changes available to organize.'
      }
    }

    const stageRole = inferStageWorkRole(input.stageName)
    const roleHeadingGuide =
      stageRole === 'design'
        ? 'PM/Design stage examples: `## 核心结论`, `## 范围与验收口径` / `## 设计方案与链接`, `## 关键交互决策`, `## 待确认项与交付注意点`.'
        : stageRole === 'qa'
          ? 'QA/Verification stage examples: `## 测试范围与执行方式`, `## 验证结论与缺陷定位`, `## 遗留风险与放行检查`.'
          : stageRole === 'code'
            ? 'Engineering stage examples: `## 当前方案与关键决策`, `## 代码变更与接口契约`, `## 验证命令与待办风险`.'
            : 'Choose 2-4 concise `##` headings matching the actual stage role (e.g. Ops/Growth: `## 变更方案`, `## 发布与回滚步骤`, `## 风险依赖`; PM: `## 核心结论`, `## 范围与验收口径`, `## 待确认项`).'

    const preservedTitles = (input.preservedUserSectionTitles ?? [])
      .map((t) => t.trim())
      .filter(Boolean)

    const systemContext = [
      'You are performing lossless reorganization of a local stage note into Actionable Engineering Working Memory (工程工作记忆 / 接力手册) in Markdown so a fresh AI session or returning developer can continue immediately without re-reading chat history.',
      'Guidelines:',
      `- Choose 2–4 clear \`##\` headings matching this stage's role (${input.stageName || stageRole}); omit empty headings. ${roleHeadingGuide}`,
      '- Preserve concrete reusable engineering anchors (do NOT collapse into vague standup/weekly-report summaries):',
      '  1. Exact repo-relative file paths, symbols/functions/routes, and config/Redis/env keys.',
      '  2. Concrete API / schema / payload / config contracts (compact Markdown tables and short fenced JSON/code/command blocks are encouraged whenever clearer than prose).',
      '  3. Directly runnable verification, test, or reproduction commands with observed outcomes (NEVER write bare status counts like "单测 5 项通过" without the runnable command and scope).',
      '  4. Key technical/product decisions WITH rationale (Why), plus known pitfalls or rejected approaches.',
      '  5. Open blockers and next steps WITH actionable entry points (exact repro case, file/line, log/command, or specific hypothesis to verify; NEVER write vague "待核对 A/B/C").',
      '- Deduplicate & prune noise only: remove superseded plans, canceled/retried tickets, minute-by-minute polling timelines, and mid-debug chatter—while keeping every current concrete anchor intact.',
      '- Portability (positive-first): ALWAYS keep exact repo-relative paths, symbols, config keys, commands, git commits/branches/PRs, and shared team/Feishu/Figma URLs; omit only machine-local home/temp prefixes (`/Users/...`, `/home/...`, `~/Downloads/...`, `~/Desktop/...`, `C:\\...`, `/tmp/...`, `.tboat-desktop`, and local `scratch` temp files).',
      ...(preservedTitles.length > 0
        ? [
            `- User-maintained sections (${preservedTitles.map((t) => `\`## ${t}\``).join(', ')}) are preserved automatically by the system—do NOT rewrite, modify, or duplicate those sections in your output.`
          ]
        : []),
      `- Never invent facts. Keep total length <= ${STAGE_NOTE_AGENT_MAX_TOTAL_CHARS} chars. Match the language of the source material (Simplified Chinese if Chinese).`,
      '- Return ONLY the final Markdown document (no preamble, no outer markdown code fence).'
    ].join('\n')

    const reqLabel = [input.requirementCode, input.requirementTitle].filter(Boolean).join(' · ') || input.requirementId
    const prompt = [
      `Requirement: ${reqLabel}`,
      input.stageName ? `Stage: ${input.stageName}` : '',
      existingMd ? `\n## Existing Stage Note (reorganize & enrich with concrete anchors)\n${existingMd}` : '',
      turnsSummary ? `\n## Recent Stage Session Turns & Tool Artifacts\n${turnsSummary}` : '',
      diffSummary ? `\n## Worktree Changes & Diffs\n${diffSummary}` : ''
    ]
      .filter(Boolean)
      .join('\n')

    const spaceKey = normalizeSpaceKey(
      input.spaceKey ?? stageSessions[0]?.spaceKey ?? this.spaceManager.getActiveSpaceKey()
    )
    const preferredAgentType =
      input.preferredAgentType ?? stageSessions[0]?.agentType ?? this.getSettings().defaultAgentType
    const timeoutMs = Math.max(5_000, Math.min(45_000, input.timeoutMs ?? 30_000))

    const utilityRes = await this.runFastUtilityTurn({
      prompt,
      systemContext,
      preferredAgentType,
      spaceKey,
      requirementId: input.requirementId,
      timeoutMs
    })
    if (!utilityRes.ok || !utilityRes.text.trim()) {
      return {
        ok: false,
        usedAgentType: utilityRes.agentType,
        modelId: utilityRes.modelId,
        error: utilityRes.error || 'Failed to generate compacted stage note.'
      }
    }

    const cleanedMarkdown = utilityRes.text
      .trim()
      .replace(/^```(?:markdown|md)?\s*\n?/i, '')
      .replace(/\n?```\s*$/, '')
      .trim()

    if (!cleanedMarkdown) {
      return {
        ok: false,
        usedAgentType: utilityRes.agentType,
        modelId: utilityRes.modelId,
        error: 'Compacted stage note output was empty.'
      }
    }

    return {
      ok: true,
      markdown: cleanedMarkdown,
      usedAgentType: utilityRes.agentType,
      modelId: utilityRes.modelId
    }
  }

  // ─── Requirement Bot Local Execution ────────────────────────────────────────

  private findRequirementBotSession(
    requirementId: string,
    groupSessionId: string,
    spaceKey: string
  ): LocalSession | null {
    const normalized = normalizeSpaceKey(spaceKey)
    for (const s of this.sessions.values()) {
      if (
        s.sessionRole === 'requirement_bot' &&
        s.groupSessionId === groupSessionId &&
        s.requirementId === requirementId &&
        normalizeSpaceKey(s.spaceKey) === normalized
      ) {
        return s
      }
    }
    return null
  }

  private toBotSessionSnapshot(session: LocalSession): RequirementBotSessionSnapshot {
    const replies = session.messages.filter((m) => m.role === 'assistant')
    const lastAssistant = replies.at(-1) ?? null
    const processByReplyToMessageId: RequirementBotSessionSnapshot['processByReplyToMessageId'] = {}
    for (const reply of replies.slice(-REQUIREMENT_GROUP_MESSAGE_LIMIT)) {
      if (!reply.botReplyToMessageId) continue
      if (reply === lastAssistant && (session.status === 'running' || session.status === 'waiting_approval')) continue
      const { processBlocks, finalBlocks } = splitTurnProcessAndConclusion(reply.blocks, false)
      const hasConclusion = finalBlocks.some((block) => block.type === 'text')
      const actions = reply.botActions ?? (!hasConclusion && session.requirementId
        ? readSavedSessionActions(processBlocks, session.requirementId).filter(action => {
            const target = action.sessionId && this.sessions.get(action.sessionId)
            return target && target.requirementId === session.requirementId && target.spaceKey === session.spaceKey
          })
        : [])
      if (actions.length || reply.botTimedOut || (processBlocks.length && hasConclusion)) {
        processByReplyToMessageId[reply.botReplyToMessageId] = {
          blocks: structuredClone(reply.botTimedOut ? reply.blocks : processBlocks),
          localReceipts: actions.map(action => ({ action, content: botActionReceiptText(action) })),
          timeoutNotice: reply.botTimedOut ? tMain('bot.replyTimedOut') : undefined,
          durationMs: reply.durationMs
        }
      }
    }
    let pendingApproval: Extract<LocalMessageBlock, { type: 'approval' }> | null = null
    let pendingAskUserQuestion: Extract<LocalMessageBlock, { type: 'ask_question' }> | null = null
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const msg = session.messages[i]!
      for (let j = msg.blocks.length - 1; j >= 0; j--) {
        const blk = msg.blocks[j]!
        if (!pendingApproval && blk.type === 'approval' && blk.status === 'pending') {
          pendingApproval = structuredClone(blk)
        }
        if (!pendingAskUserQuestion && blk.type === 'ask_question' && blk.status === 'pending') {
          pendingAskUserQuestion = structuredClone(blk)
        }
      }
      if (pendingApproval && pendingAskUserQuestion) break
    }
    return {
      sessionId: session.id,
      requirementId: session.requirementId || '',
      groupSessionId: session.groupSessionId || '',
      agentType: session.agentType,
      modelId: session.modelId,
      reasoningEffort: session.reasoningEffort,
      serviceTier: session.serviceTier,
      permissionMode: session.permissionMode,
      workspacePath: session.workspacePath,
      status: session.status,
      compactionStartedAt: session.compactionStartedAt,
      externalThreadId: session.externalThreadId,
      lastSyncedGroupSeq: session.lastSyncedGroupSeq ?? 0,
      lastPostedBotSeq: session.lastPostedBotSeq ?? 0,
      usage: session.usage ? structuredClone(session.usage) : null,
      lastTurnDurationMs: session.lastTurnDurationMs,
      activeMessage: lastAssistant ? structuredClone(lastAssistant) : null,
      processByReplyToMessageId,
      pendingApproval,
      pendingAskUserQuestion,
      updatedAt: session.updatedAt
    }
  }

  private async ensureRequirementBotSessionEntity(
    requirementId: string,
    groupSessionId: string,
    meta?: { requirementCode?: string | null; requirementTitle?: string | null }
  ): Promise<{ session: LocalSession; spaceKey: string }> {
    await this.init()
    const spaceKey = this.spaceManager.getEnterpriseSpaceKey()
    if (!spaceKey || !this.spaceManager.isCurrentEnterpriseSpace(spaceKey)) {
      throw new Error(tMain('enterprise.signInRequired'))
    }
    await this.ensureSpaceLoaded(spaceKey)

    const existing = this.findRequirementBotSession(requirementId, groupSessionId, spaceKey)
    if (existing) {
      if (this.migrateLegacyBotSessionInPlace(existing)) {
        await this.saveSessionNow(existing)
      }
      return { session: existing, spaceKey }
    }

    const settings = this.getSettings()
    const requestedAgent: AgentKind = settings.defaultAgentType ?? 'codex'
    const fallbackEnabled = configuredAgents(settings.enabledAgents).find(
      (k) => agentEnabled(settings.enabledAgents, k)
    )
    const agentType: AgentKind =
      agentEnabled(settings.enabledAgents, requestedAgent)
        ? requestedAgent
        : (fallbackEnabled ?? requestedAgent)

    const created = await this.createSession({
      spaceKey,
      sessionRole: 'requirement_bot',
      botProtocolVersion: 2,
      agentType,
      modelId: settings.defaultModelByAgent[agentType] ?? null,
      reasoningEffort: settings.defaultEffortByAgent[agentType] ?? null,
      serviceTier: settings.defaultServiceTier ?? 'default',
      permissionMode: this.resolveNonPlanBotPermissionMode(),
      title: `Bot · ${meta?.requirementCode || meta?.requirementTitle || requirementId.slice(0, 8)}`,
      requirementId,
      groupSessionId,
      lastSyncedGroupSeq: 0
    })
    const live = this.sessions.get(created.id) ?? created
    return { session: live, spaceKey }
  }

  public async getOrCreateRequirementBotSession(
    requirementId: string,
    groupSessionId: string,
    meta?: { requirementCode?: string | null; requirementTitle?: string | null }
  ): Promise<RequirementBotSessionSnapshot> {
    const { session } = await this.ensureRequirementBotSessionEntity(
      requirementId,
      groupSessionId,
      meta
    )
    return this.toBotSessionSnapshot(session)
  }

  public async updateRequirementBotConfig(
    requirementId: string,
    groupSessionId: string,
    patch: {
      agentType?: AgentKind
      modelId?: string | null
      reasoningEffort?: ReasoningEffort | null
      serviceTier?: ServiceTier
      permissionMode?: PermissionMode
      workspacePath?: string | null
    }
  ): Promise<RequirementBotSessionSnapshot> {
    const { session } = await this.ensureRequirementBotSessionEntity(requirementId, groupSessionId)
    const prevAgent = session.agentType
    const prevWorkspace = session.workspacePath

    if (
      isAgentKind(patch.agentType) &&
      patch.agentType !== prevAgent
    ) {
      await this.adapters.get(prevAgent)?.closeSession(session.id).catch(() => undefined)
      session.agentType = patch.agentType
      session.externalThreadId = null
      session.goal = null
      session.lastSyncedGroupSeq = 0
      session.lastPostedBotSeq = 0
      // Reset model/effort to target agent defaults if not explicitly supplied in patch
      const settings = this.getSettings()
      if (patch.modelId === undefined) {
        session.modelId = settings.defaultModelByAgent[patch.agentType] ?? null
      }
      if (patch.reasoningEffort === undefined) {
        session.reasoningEffort = settings.defaultEffortByAgent[patch.agentType] ?? null
      }
    }

    if (patch.workspacePath !== undefined) {
      const nextWs = patch.workspacePath?.trim() ? path.resolve(patch.workspacePath.trim()) : null
      if (nextWs !== prevWorkspace) {
        await this.adapters.get(session.agentType)?.closeSession(session.id).catch(() => undefined)
        session.workspacePath = nextWs
        session.externalThreadId = null
        session.goal = null
        session.lastSyncedGroupSeq = 0
        session.lastPostedBotSeq = 0
      }
    }

    if (patch.modelId !== undefined) session.modelId = patch.modelId
    if (patch.reasoningEffort !== undefined) session.reasoningEffort = patch.reasoningEffort
    if (patch.serviceTier === 'default' || patch.serviceTier === 'priority') {
      session.serviceTier = patch.serviceTier
    }
    if (patch.permissionMode) {
      session.permissionMode = normalizePermissionMode(
        patch.permissionMode,
        undefined,
        session.permissionMode
      )
      session.approvalMode = session.permissionMode === 'full_auto' ? 'auto' : 'ask'
    }

    session.updatedAt = new Date().toISOString()
    await this.saveSessionNow(session)

    if (session.agentType === prevAgent && session.workspacePath === prevWorkspace) {
      await this.adapters
        .get(session.agentType)
        ?.applyLiveConfig?.(session.id, {
          modelId: session.modelId,
          reasoningEffort: session.reasoningEffort,
          serviceTier: session.serviceTier,
          permissionMode: session.permissionMode
        })
        .catch(() => undefined)
    }

    return this.toBotSessionSnapshot(session)
  }

  public async abortRequirementBotTurn(
    requirementId: string,
    groupSessionId: string
  ): Promise<{ ok: boolean }> {
    await this.init()
    const spaceKey = this.spaceManager.getEnterpriseSpaceKey() ?? this.spaceManager.getActiveSpaceKey()
    await this.ensureSpaceLoaded(spaceKey)
    const session = this.findRequirementBotSession(requirementId, groupSessionId, spaceKey)
    if (!session) return { ok: false }
    return this.abortTurn(session.id)
  }

  public async respondRequirementBotApproval(
    requirementId: string,
    groupSessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<{ ok: boolean; error?: string }> {
    await this.init()
    const spaceKey = this.spaceManager.getEnterpriseSpaceKey() ?? this.spaceManager.getActiveSpaceKey()
    await this.ensureSpaceLoaded(spaceKey)
    const session = this.findRequirementBotSession(requirementId, groupSessionId, spaceKey)
    if (!session) return { ok: false, error: tMain('engine.sessionNotFound') }
    return this.respondApproval(session.id, approvalId, decision)
  }

  public async respondRequirementBotQuestion(
    requirementId: string,
    groupSessionId: string,
    questionId: string,
    answers: RespondAskQuestionInput
  ): Promise<{ ok: boolean; error?: string }> {
    await this.init()
    const spaceKey = this.spaceManager.getEnterpriseSpaceKey() ?? this.spaceManager.getActiveSpaceKey()
    await this.ensureSpaceLoaded(spaceKey)
    const session = this.findRequirementBotSession(requirementId, groupSessionId, spaceKey)
    if (!session) return { ok: false, error: tMain('engine.sessionNotFound') }
    return this.respondAskQuestion(session.id, questionId, answers)
  }

  public async compactRequirementBotSession(
    requirementId: string,
    groupSessionId: string
  ): Promise<CompactSessionResult> {
    await this.init()
    const spaceKey = this.spaceManager.getEnterpriseSpaceKey() ?? this.spaceManager.getActiveSpaceKey()
    await this.ensureSpaceLoaded(spaceKey)
    const session = this.findRequirementBotSession(requirementId, groupSessionId, spaceKey)
    if (!session) return { ok: false, error: tMain('engine.sessionNotFound') }
    return this.compactSession(session.id)
  }

  public async getRequirementBotThreadStatus(
    requirementId: string,
    groupSessionId: string
  ): Promise<{
    localSessionId: string | null
    agentType: AgentKind
    modelId: string | null
    reasoningEffort: ReasoningEffort | null
    serviceTier: ServiceTier
    permissionMode: PermissionMode
    workspacePath: string | null
    externalThreadId: string | null
    lastSyncedGroupSeq: number
    lastPostedBotSeq: number
    status: LocalSession['status']
  }> {
    await this.init()
    const spaceKey = this.spaceManager.getEnterpriseSpaceKey() ?? this.spaceManager.getActiveSpaceKey()
    await this.ensureSpaceLoaded(spaceKey)
    const existing = this.findRequirementBotSession(requirementId, groupSessionId, spaceKey)
    if (existing && this.migrateLegacyBotSessionInPlace(existing)) {
      await this.saveSessionNow(existing)
    }
    const settings = this.getSettings()
    const defaultAgent = settings.defaultAgentType ?? 'codex'
    if (!existing) {
      return {
        localSessionId: null,
        agentType: defaultAgent,
        modelId: settings.defaultModelByAgent[defaultAgent] ?? null,
        reasoningEffort: settings.defaultEffortByAgent[defaultAgent] ?? null,
        serviceTier: settings.defaultServiceTier ?? 'default',
        permissionMode: this.resolveNonPlanBotPermissionMode(),
        workspacePath: null,
        externalThreadId: null,
        lastSyncedGroupSeq: 0,
        lastPostedBotSeq: 0,
        status: 'idle'
      }
    }
    return {
      localSessionId: existing.id,
      agentType: existing.agentType,
      modelId: existing.modelId,
      reasoningEffort: existing.reasoningEffort,
      serviceTier: existing.serviceTier,
      permissionMode: existing.permissionMode,
      workspacePath: existing.workspacePath,
      externalThreadId: existing.externalThreadId,
      lastSyncedGroupSeq: existing.lastSyncedGroupSeq ?? 0,
      lastPostedBotSeq: existing.lastPostedBotSeq ?? 0,
      status: existing.status
    }
  }

  public async advanceRequirementBotSeq(
    requirementId: string,
    groupSessionId: string,
    latestSeq: number,
    postedBotSeq?: number
  ): Promise<void> {
    await this.init()
    const spaceKey = this.spaceManager.getEnterpriseSpaceKey() ?? this.spaceManager.getActiveSpaceKey()
    await this.ensureSpaceLoaded(spaceKey)
    const existing = this.findRequirementBotSession(requirementId, groupSessionId, spaceKey)
    if (!existing) return
    const nextSeq = Math.max(existing.lastSyncedGroupSeq ?? 0, Math.floor(latestSeq))
    const nextPosted =
      typeof postedBotSeq === 'number' && Number.isFinite(postedBotSeq)
        ? Math.max(existing.lastPostedBotSeq ?? 0, Math.floor(postedBotSeq))
        : (existing.lastPostedBotSeq ?? 0)
    if (nextSeq > (existing.lastSyncedGroupSeq ?? 0) || nextPosted > (existing.lastPostedBotSeq ?? 0)) {
      existing.lastSyncedGroupSeq = nextSeq
      existing.lastPostedBotSeq = nextPosted
      existing.updatedAt = new Date().toISOString()
      await this.saveSessionNow(existing)
    }
    this.recordRequirementGroupLatestSeq(requirementId, Math.max(nextSeq, nextPosted))
  }

  private utilityRuntimeSessionId(
    spaceKey: string,
    agentType: AgentKind,
    lane = 'default'
  ): string {
    return `__tboat_fast_utility__:${normalizeSpaceKey(spaceKey)}:${agentType}:${lane}`
  }

  private touchUtilityIdleEviction(spaceKey: string, agentType: AgentKind, lane = 'default'): void {
    const normalized = normalizeSpaceKey(spaceKey)
    const key = `${normalized}::${agentType}::${lane}`
    const prev = this.utilityIdleTimers.get(key)
    if (prev) clearTimeout(prev)
    const timer = setTimeout(() => {
      this.utilityIdleTimers.delete(key)
      this.utilityThreadCache.delete(key)
      const runtimeId = this.utilityRuntimeSessionId(normalized, agentType, lane)
      void this.adapters.get(agentType)?.closeSession(runtimeId).catch(() => undefined)
    }, UTILITY_CACHE_TTL_MS)
    timer.unref?.()
    this.utilityIdleTimers.set(key, timer)
  }

  private async utilityCatalog(agentType: AgentKind): Promise<AgentModelCatalog | undefined> {
    const cached = this.catalogCache.get(agentType)
    if (cached) return cached
    // Avoid blocking a utility request on a slow provider during startup.
    const catalogs = await Promise.race([
      this.getModelCatalog({ agentType, refresh: false }).catch(() => null),
      new Promise<null>(resolve => {
        const timer = setTimeout(() => resolve(null), 1_500)
        timer.unref?.()
      })
    ])
    return catalogs?.[agentType]
  }

  /** Read-only turn on the caller's model with its lowest supported effort. */
  public async runFastUtilityTurn(input: FastUtilityTurnInput): Promise<FastUtilityTurnResult> {
    const startedAt = Date.now()
    await this.init()
    const spaceKey = normalizeSpaceKey(input.spaceKey ?? this.spaceManager.getActiveSpaceKey())
    const settings = this.getSettings()
    const providers = this.getCachedProviders?.() ?? null

    const agentType = input.preferredAgentType ?? settings.defaultAgentType
    const selection = selectFastUtilityTarget({
      preferredAgentType: agentType,
      modelId: input.modelId,
      providers,
      catalogs: { [agentType]: await this.utilityCatalog(agentType) },
      settings
    })
    if (!selection) {
      return {
        ok: false,
        text: '',
        agentType: null,
        modelId: null,
        reasoningEffort: null,
        latencyMs: Date.now() - startedAt,
        error: 'No enabled and authenticated local agent available'
      }
    }

    const adapter = this.adapters.get(agentType)
    if (!adapter) {
      return {
        ok: false,
        text: '',
        agentType,
        modelId: null,
        reasoningEffort: null,
        latencyMs: Date.now() - startedAt,
        error: `Unsupported agent: ${agentType}`
      }
    }

    const { modelId, reasoningEffort } = selection
    const serviceTier = input.serviceTier ?? selection.serviceTier
    const timeoutMs = Math.max(1_500, Math.min(45_000, input.timeoutMs ?? 8_000))
    const lane = input.cacheKey ? input.cacheKey.split(':')[0] || 'cached' : 'ephemeral'
    const cacheSlotKey = `${spaceKey}::${agentType}::${lane}`
    const queueKey = cacheSlotKey
    const runtimeSessionId = this.utilityRuntimeSessionId(spaceKey, agentType, lane)
    const maxReuseTurns = Math.max(1, Math.min(30, input.maxReuseTurns ?? 12))

    const execute = async (): Promise<FastUtilityTurnResult> => {
      const paths = await this.spaceManager.ensureSpaceDirs(spaceKey)
      const cwd = paths.scratchDir
      await mkdir(cwd, { recursive: true }).catch(() => undefined)
      const tempMessageId = randomUUID()
      const turnStartedAt = Date.now()

      const slotMap = input.cacheKey ? this.utilityThreadCache.get(cacheSlotKey) : undefined
      const prevEntry = input.cacheKey ? slotMap?.get(input.cacheKey) : undefined
      const canReuse = Boolean(
        input.cacheKey &&
          prevEntry &&
          prevEntry.externalThreadId &&
          prevEntry.turnsUsed < maxReuseTurns &&
          turnStartedAt - prevEntry.lastUsedAt < UTILITY_CACHE_TTL_MS
      )
      const externalThreadId = canReuse ? prevEntry!.externalThreadId : null
      const resetThread = !canReuse
      let capturedThreadId: string | null = externalThreadId

      try {
        const textOut = await new Promise<string>((resolve, reject) => {
          let buf = ''
          let settled = false
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true
              void adapter.abortTurn(runtimeSessionId).catch(() => undefined)
              reject(new Error(`Fast utility turn timed out after ${timeoutMs}ms`))
            }
          }, timeoutMs)
          timer.unref?.()

          if (input.isCurrent && !input.isCurrent()) {
            clearTimeout(timer)
            reject(new Error('Utility context changed'))
            return
          }
          void adapter
            .sendTurn({
              sessionId: runtimeSessionId,
              onUsage: this.createUsageReporter?.(spaceKey, input.usageWorkspace ?? null, input.requirementId),
              messageId: tempMessageId,
              cwd,
              externalThreadId,
              resetThread,
              // NEVER pass permissionMode:'plan' on Codex utility turns (that enters Plan collaborationMode).
              permissionMode: agentType === 'codex' ? 'full_auto' : 'plan',
              sandboxOverride: 'read-only',
              disablePlanCollaborationMode: true,
              declineAllApprovals: true,
              modelId,
              reasoningEffort,
              serviceTier,
              text: input.prompt,
              systemContext: canReuse ? undefined : input.systemContext,
              fallbackSystemContext: canReuse ? input.systemContext : undefined,
              mcpEnv: null,
              browserMcp: null,
              computerMcp: null,
              workbenchMcp: null,
              runtimeIsolation: this.resolveSpaceIsolation(spaceKey),
              callbacks: {
                onExternalThreadId: (extId) => {
                  if (extId) capturedThreadId = extId
                },
                onEvent: (event) => {
                  if (event.type === 'text_delta') {
                    buf += event.delta
                  } else if (event.type === 'turn_completed') {
                    if (!settled) {
                      settled = true
                      clearTimeout(timer)
                      resolve(buf.trim())
                    }
                  } else if (event.type === 'turn_failed') {
                    if (!settled) {
                      settled = true
                      clearTimeout(timer)
                      reject(new Error(event.error || 'Fast utility turn failed'))
                    }
                  }
                }
              }
            })
            .catch((err) => {
              if (!settled) {
                settled = true
                clearTimeout(timer)
                reject(err)
              }
            })
        })

        if (!this.canUseSpace(spaceKey)) throw new Error(tMain('enterprise.signInRequired'))
        const actuallyReused = Boolean(
          canReuse && capturedThreadId && capturedThreadId === prevEntry?.externalThreadId
        )
        if (input.cacheKey && capturedThreadId) {
          let map = this.utilityThreadCache.get(cacheSlotKey)
          if (!map) {
            map = new Map<string, UtilityThreadCacheEntry>()
            this.utilityThreadCache.set(cacheSlotKey, map)
          }
          // Delete then re-insert to promote key to MRU position in the 8-slot LRU cache
          map.delete(input.cacheKey)
          map.set(input.cacheKey, {
            externalThreadId: capturedThreadId,
            turnsUsed: actuallyReused ? (prevEntry?.turnsUsed ?? 0) + 1 : 1,
            lastUsedAt: Date.now()
          })
          while (map.size > UTILITY_CACHE_MAX_SLOTS) {
            const oldestKey = map.keys().next().value
            if (oldestKey === undefined) break
            map.delete(oldestKey)
          }
        }
        this.touchUtilityIdleEviction(spaceKey, agentType, lane)
        return {
          ok: true,
          text: textOut,
          agentType,
          modelId,
          reasoningEffort,
          latencyMs: Date.now() - turnStartedAt,
          reusedCachedThread: actuallyReused
        }
      } catch (err) {
        if (input.cacheKey) {
          this.utilityThreadCache.get(cacheSlotKey)?.delete(input.cacheKey)
        }
        this.touchUtilityIdleEviction(spaceKey, agentType, lane)
        return {
          ok: false,
          text: '',
          agentType,
          modelId,
          reasoningEffort,
          latencyMs: Date.now() - turnStartedAt,
          reusedCachedThread: false,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    }

    const prev = this.utilityQueues.get(queueKey) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(execute)
    this.utilityQueues.set(queueKey, next)
    try {
      return await next
    } finally {
      if (this.utilityQueues.get(queueKey) === next) {
        this.utilityQueues.delete(queueKey)
      }
    }
  }

  /**
   * Attempts a high-cache-hit triage turn by forking the requirement's warm `requirement_bot`
   * thread via native `adapter.forkThread`, inheriting 100% of the parent group chat Prompt Cache
   * without polluting the parent bot thread.
   */
  public async runForkedRequirementTriageTurn(
    input: ForkedRequirementTriageTurnInput
  ): Promise<ForkedRequirementTriageTurnResult> {
    const startedAt = Date.now()
    await this.init()
    const spaceKey = this.spaceManager.getEnterpriseSpaceKey() ?? this.spaceManager.getActiveSpaceKey()
    await this.ensureSpaceLoaded(spaceKey)

    const botSession = this.findRequirementBotSession(
      input.requirementId,
      input.groupSessionId,
      spaceKey
    )
    if (
      !botSession ||
      !botSession.externalThreadId ||
      botSession.status === 'running' ||
      botSession.status === 'waiting_approval' ||
      this.forkLockedSessionIds.has(botSession.id)
    ) {
      return {
        ok: false,
        text: '',
        usedForkedBotThread: false,
        agentType: botSession?.agentType ?? null,
        modelId: botSession?.modelId ?? null,
        latencyMs: Date.now() - startedAt,
        error: 'No warm idle requirement bot thread available to fork'
      }
    }

    const adapter = this.adapters.get(botSession.agentType)
    if (!adapter?.runForkedTurn && !adapter?.forkThread) {
      return {
        ok: false,
        text: '',
        usedForkedBotThread: false,
        agentType: botSession.agentType,
        modelId: botSession.modelId,
        latencyMs: Date.now() - startedAt,
        error: 'Adapter does not support forked turns'
      }
    }

    this.forkLockedSessionIds.add(botSession.id)
    try {
      // A warm fork must not start a second provider process to probe the catalog.
      const { modelId, reasoningEffort } = pickFastModelForAgent(
        botSession.agentType, this.catalogCache.get(botSession.agentType), this.getSettings(), botSession.modelId
      )
      const sessionPaths = await this.spaceManager.ensureSpaceDirs(spaceKey)
      const cwd = botSession.workspacePath || sessionPaths.scratchDir
      const mcpEnv = await this.resolveSessionMcpEnv(botSession)
      const browserMcp = this.resolveBrowserControlConfig()
      const timeoutMs = Math.max(3_000, Math.min(30_000, input.timeoutMs ?? 15_000))

      const runUnderFreeze = async <T>(fn: () => Promise<T>): Promise<T> =>
        this.withWorkbenchReadOnlyFreeze
          ? this.withWorkbenchReadOnlyFreeze(input.requirementId, fn)
          : fn()

      return await runUnderFreeze(async () => {
        const botKnowledgeMcp = this.resolveKnowledgeMcpConfig(botSession)
        // Preferred zero-spawn path: run forked turn directly on the parent's already-warm runtime
        // while `withWorkbenchReadOnlyFreeze` hard-rejects all mutating workbench tools even with botToken
        // and the adapter silently declines any approval/question requests.
        if (adapter.runForkedTurn) {
          const forkRes = await adapter.runForkedTurn({
            parentSessionId: botSession.id,
            onUsage: this.createUsageReporter?.(spaceKey, botSession.workspacePath ?? null, input.requirementId),
            cwd,
            prompt: input.prompt,
            modelId,
            reasoningEffort,
            serviceTier: botSession.serviceTier,
            mcpEnv,
            knowledgeMcp: botKnowledgeMcp,
            browserMcp,
            computerMcp: null,
            workbenchMcp: this.resolveWorkbenchMcpConfig('bot', botSession.id),
            timeoutMs
          })
          if (!forkRes.ok || !forkRes.text) {
            return {
              ok: false,
              text: '',
              usedForkedBotThread: false,
              agentType: botSession.agentType,
              modelId,
              latencyMs: Date.now() - startedAt,
              error: forkRes.error || 'Warm forked turn failed'
            }
          }
          return {
            ok: true,
            text: forkRes.text,
            usedForkedBotThread: true,
            agentType: botSession.agentType,
            modelId,
            latencyMs: Date.now() - startedAt
          }
        }

        // Fallback path for adapters implementing only `forkThread` (spawns temp session with read-only token)
        const workbenchMcp = this.resolveWorkbenchMcpConfig('read_only', botSession.id)
        const forkedThreadId = await adapter
          .forkThread!(botSession.id, cwd, mcpEnv, browserMcp, workbenchMcp, undefined, botKnowledgeMcp, null, null)
          .catch(() => null)
        if (!forkedThreadId) {
          return {
            ok: false,
            text: '',
            usedForkedBotThread: false,
            agentType: botSession.agentType,
            modelId,
            latencyMs: Date.now() - startedAt,
            error: 'forkThread returned null'
          }
        }

        const tempSessionId = `triage-fork-${randomUUID()}`
        const tempMessageId = randomUUID()
        let actualThreadId: string | null = null

        try {
          const textOut = await new Promise<string>((resolve, reject) => {
            let buf = ''
            let settled = false
            const timer = setTimeout(() => {
              if (!settled) {
                settled = true
                void adapter.abortTurn(tempSessionId).catch(() => undefined)
                reject(new Error(`Forked triage turn timed out after ${timeoutMs}ms`))
              }
            }, timeoutMs)
            timer.unref?.()

            void adapter
              .sendTurn({
                sessionId: tempSessionId,
                messageId: tempMessageId,
                cwd,
                externalThreadId: forkedThreadId,
                failOnResumeMiss: true,
                onUsage: this.createUsageReporter?.(spaceKey, botSession.workspacePath ?? null, input.requirementId),
                permissionMode: botSession.agentType === 'codex' ? 'full_auto' : 'plan',
                sandboxOverride: 'read-only',
                disablePlanCollaborationMode: true,
                modelId,
                reasoningEffort,
                serviceTier: botSession.serviceTier,
                text: input.prompt,
                mcpEnv,
                knowledgeMcp: botKnowledgeMcp,
                browserMcp,
                computerMcp: null,
                workbenchMcp,
                runtimeIsolation: this.resolveSpaceIsolation(spaceKey),
                callbacks: {
                  onExternalThreadId: (extId) => {
                    if (extId) actualThreadId = extId
                  },
                  onEvent: (event) => {
                    if (event.type === 'text_delta') {
                      buf += event.delta
                    } else if (event.type === 'turn_completed') {
                      if (!settled) {
                        settled = true
                        clearTimeout(timer)
                        resolve(buf.trim())
                      }
                    } else if (event.type === 'turn_failed') {
                      if (!settled) {
                        settled = true
                        clearTimeout(timer)
                        reject(new Error(event.error || 'Forked triage turn failed'))
                      }
                    }
                  }
                }
              })
              .catch((err) => {
                if (!settled) {
                  settled = true
                  clearTimeout(timer)
                  reject(err)
                }
              })
          })

          if (actualThreadId && actualThreadId !== forkedThreadId) {
            throw new Error(
              `Forked triage resume mismatch: expected ${forkedThreadId}, got ${actualThreadId}`
            )
          }

          return {
            ok: true,
            text: textOut,
            usedForkedBotThread: true,
            agentType: botSession.agentType,
            modelId,
            latencyMs: Date.now() - startedAt
          }
        } catch (err) {
          return {
            ok: false,
            text: '',
            usedForkedBotThread: false,
            agentType: botSession.agentType,
            modelId,
            latencyMs: Date.now() - startedAt,
            error: err instanceof Error ? err.message : String(err)
          }
        } finally {
          await adapter.closeSession(tempSessionId).catch(() => undefined)
        }
      })
    } finally {
      this.forkLockedSessionIds.delete(botSession.id)
    }
  }

  /**
   * Executes a full interactive Requirement Bot turn strictly on the invoking user's local agent.
   * Uses the persistent `sessionRole: 'requirement_bot'` local thread keyed by (requirementId, groupSessionId)
   * with full capabilities (configured permissionMode/model/effort/serviceTier, attachments/skills/mentions,
   * tboat-workbench + browser + memory MCP, live streaming events, approvals, ask_user_question, usage/cache).
   */
  public async runRequirementBotLocalTurn(
    input: RequirementBotLocalTurnInput
  ): Promise<DistributedGroupTurnExecutionResult> {
    const { session, spaceKey } = await this.ensureRequirementBotSessionEntity(
      input.requirementId,
      input.groupSessionId,
      {
        requirementCode: input.requirementCode,
        requirementTitle: input.requirementTitle
      }
    )

    if (
      session.status === 'running' ||
      session.status === 'waiting_approval' ||
      this.forkLockedSessionIds.has(session.id)
    ) {
      return { ok: false, error: tMain('engine.busySend') }
    }

    const requestedAgent: AgentKind = input.agentType ?? session.agentType
    if (!this.isAgentEnabled(requestedAgent)) {
      const label = agentName(requestedAgent)
      return { ok: false, error: tMain('engine.providerDisabled', { label }) }
    }

    if (input.agentType && session.agentType !== input.agentType) {
      await this.adapters.get(session.agentType)?.closeSession(session.id).catch(() => undefined)
      session.agentType = input.agentType
      session.externalThreadId = null
      session.goal = null
      session.lastSyncedGroupSeq = 0
      session.lastPostedBotSeq = 0
    }
    if (input.workspacePath !== undefined) {
      const nextWs = input.workspacePath?.trim() ? path.resolve(input.workspacePath.trim()) : null
      if (nextWs !== session.workspacePath) {
        await this.adapters.get(session.agentType)?.closeSession(session.id).catch(() => undefined)
        session.workspacePath = nextWs
        session.externalThreadId = null
        session.goal = null
        session.lastSyncedGroupSeq = 0
        session.lastPostedBotSeq = 0
      }
    }
    if (input.modelId !== undefined) session.modelId = input.modelId
    if (input.reasoningEffort !== undefined) session.reasoningEffort = input.reasoningEffort
    if (input.serviceTier === 'default' || input.serviceTier === 'priority') {
      session.serviceTier = input.serviceTier
    }
    if (input.permissionMode) {
      session.permissionMode = normalizePermissionMode(
        input.permissionMode,
        undefined,
        session.permissionMode
      )
      session.approvalMode = session.permissionMode === 'full_auto' ? 'auto' : 'ask'
    }

    const adapter = this.adapters.get(session.agentType)
    if (!adapter) {
      return { ok: false, error: tMain('engine.unsupportedAgent', { agentType: session.agentType }) }
    }

    const attachments = Array.isArray(input.attachments) ? input.attachments : []
    const skills = Array.isArray(input.skills) ? input.skills : []
    const mentions = this.enrichMentions(Array.isArray(input.mentions) ? input.mentions : [], session)

    const previousSeq = session.lastSyncedGroupSeq ?? 0
    const isFirstTurn = !session.externalThreadId
    const now = new Date().toISOString()
    const userMessage: LocalMessage = {
      id: randomUUID(),
      role: 'user',
      createdAt: now,
      text: input.turnText,
      attachments: attachments.length > 0 ? attachments : undefined,
      skills: skills.length > 0 ? skills : undefined,
      mentions: mentions.length > 0 ? mentions : undefined,
      blocks: [{ type: 'text', id: `bot-user-${randomUUID()}`, text: input.turnText }]
    }
    const assistantMessageId = randomUUID()
    const assistantMessage: LocalMessage = {
      id: assistantMessageId,
      role: 'assistant',
      botReplyToMessageId: input.replyToMessageId ?? undefined,
      botActions: input.completedActions,
      createdAt: now,
      blocks: []
    }
    session.messages.push(userMessage, assistantMessage)
    session.status = 'running'
    session.interrupted = false
    session.lastError = null
    session.updatedAt = now
    await this.saveSessionNow(session)

    const sessionPaths = await this.spaceManager.ensureSpaceDirs(spaceKey)
    const cwd = session.workspacePath || sessionPaths.scratchDir
    await mkdir(cwd, { recursive: true }).catch(() => undefined)

    const browserMcp = this.resolveBrowserControlConfig(session.id)
    const workbenchMcp = this.resolveWorkbenchMcpConfig('bot', session.id)

    // Resolve session MCP env FIRST so Turn-1 Frozen Snapshot has fresh team binding
    // (and still falls back to local cached read-only team snapshot when offline).
    // Strict Bot isolation: NEVER pass `<personal_preferences>` to Requirement Bot!
    const mcpEnv = await this.resolveSessionMcpEnv(session)
    const botKnowledge = isEnterpriseSpaceKey(spaceKey)
      ? this.getKnowledgeContext?.(session, null, null)
      : undefined

    // Pure static Turn-1 systemContext (Prompt-Cache Safe — never rebuilt or mutated on Turn 2+)
    const settings = this.getSettings()
    const ctxParts: string[] = []
    if (input.systemContext?.trim()) ctxParts.push(input.systemContext.trim())
    if (settings.globalInstructions?.trim()) {
      ctxParts.push(
        `${tMain('engine.globalInstructionsHeader')}\n${settings.globalInstructions.trim()}`
      )
    }
    if (isEnterpriseSpaceKey(spaceKey)) {
      ctxParts.push(ENTERPRISE_SHARED_ONLY_KNOWLEDGE_GUIDANCE)
      ctxParts.push(buildStaticSessionStartRequirementBoardGuidance())
    }
    if (browserMcp) {
      ctxParts.push(buildStaticSessionStartBrowserGuidance())
    }
    if (workbenchMcp && !input.systemContext?.includes('<tboat_workbench_tools>')) {
      ctxParts.push(buildStaticSessionStartWorkbenchGuidance())
    }
    if (botKnowledge?.text) {
      ctxParts.push(botKnowledge.text)
    }
    const staticBotContext = ctxParts.length > 0 ? ctxParts.join('\n\n') : undefined
    const needsBotPostCompactRefresh =
      !isFirstTurn &&
      session.agentType !== 'codex' &&
      this.postCompactRefreshSessions.has(session.id)
    const finalSystemContext = isFirstTurn || needsBotPostCompactRefresh ? staticBotContext : undefined
    const fallbackBotContext = isFirstTurn ? undefined : staticBotContext
    const activeSession = session
    const timeoutMs = Math.max(15_000, Math.min(300_000, input.timeoutMs ?? 180_000))
    let toolCallCount = 0
    let stopped = false

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true
            assistantMessage.botTimedOut = true
            void adapter.abortTurn(activeSession.id).catch(() => undefined)
            reject(new Error(tMain('bot.replyTimedOut')))
          }
        }, timeoutMs)
        timer.unref?.()

        const finish = (err?: Error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (err) reject(err)
          else resolve()
        }

        const botKnowledgeMcp = this.resolveKnowledgeMcpConfig(activeSession)
        void adapter
          .sendTurn({
            sessionId: activeSession.id,
            // Enterprise Requirement Bot MUST NEVER read the host employee's 1:1 native Codex memories into multi-user group replies!
            allowNativeMemories: isEnterpriseSpaceKey(spaceKey)
              ? false
              : this.spaceManager.getPaths(spaceKey).hasCodexIdentity && 'read_only',
            onUsage: this.createUsageReporter?.(spaceKey, activeSession.workspacePath ?? null, input.requirementId),
            messageId: assistantMessageId,
            cwd,
            externalThreadId: activeSession.externalThreadId,
            failOnResumeMiss: !isFirstTurn,
            permissionMode: activeSession.permissionMode,
            modelId: activeSession.modelId,
            reasoningEffort: activeSession.reasoningEffort,
            serviceTier: activeSession.serviceTier,
            text: input.turnText,
            attachments,
            skills,
            mentions,
            mcpEnv,
            knowledgeMcp: botKnowledgeMcp,
            browserMcp,
            computerMcp: null,
            workbenchMcp,
            runtimeIsolation: this.resolveSpaceIsolation(spaceKey),
            systemContext: finalSystemContext,
            fallbackSystemContext: fallbackBotContext,
            reinjectSystemContext: needsBotPostCompactRefresh || undefined,
            knowledgeContext: undefined,
            callbacks: {
              onImage: (id, content) => this.receiveImage(activeSession, assistantMessageId, id, content),
              onExternalThreadId: (extId) => {
                if (activeSession.externalThreadId !== extId) {
                  activeSession.externalThreadId = extId
                  this.scheduleSave(activeSession.id)
                }
              },
              onEvent: (event) => {
                if (event.type === 'tool_call_started') toolCallCount += 1
                if (event.type === 'turn_completed' && !event.stopped) {
                  if (needsBotPostCompactRefresh) this.postCompactRefreshSessions.delete(activeSession.id)
                  botKnowledge?.delivered()
                }
                this.applyAndForwardEvent(activeSession, event)
                if (event.type === 'turn_completed') {
                  stopped = Boolean(event.stopped)
                  finish()
                } else if (event.type === 'turn_failed') {
                  finish(new Error(event.error || 'Requirement bot turn failed'))
                }
              }
            }
          })
          .catch((err) => {
            if (isThreadResumeMissError(err)) {
              finish(err)
              return
            }
            const msg = err instanceof Error ? err.message : String(err)
            this.applyAndForwardEvent(activeSession, {
              type: 'turn_failed',
              sessionId: activeSession.id,
              messageId: assistantMessageId,
              error: msg
            })
            finish(err instanceof Error ? err : new Error(msg))
          })
      })
    } catch (err) {
      if (isThreadResumeMissError(err)) {
        // Silent recovery: roll back placeholder messages & reset thread cursor so orchestrator
        // can seamlessly rehydrate Turn-1 static systemContext + compact recent history (0 wasted tokens).
        activeSession.messages = activeSession.messages.filter(
          (m) => m.id !== userMessage.id && m.id !== assistantMessageId
        )
        activeSession.externalThreadId = null
        activeSession.lastSyncedGroupSeq = 0
        activeSession.lastPostedBotSeq = 0
        activeSession.status = 'idle'
        activeSession.lastError = null
        activeSession.updatedAt = new Date().toISOString()
        await this.saveSessionNow(activeSession)
        return {
          ok: false,
          resumeMissed: true,
          localSessionId: activeSession.id,
          agentKind: activeSession.agentType,
          lastSyncedGroupSeq: 0,
          error: err.message
        }
      }
      activeSession.status = 'idle'
      activeSession.lastError = err instanceof Error ? err.message : String(err)
      await this.saveSessionNow(activeSession)
      return {
        ok: false,
        localSessionId: activeSession.id,
        agentKind: activeSession.agentType,
        lastSyncedGroupSeq: activeSession.lastSyncedGroupSeq ?? previousSeq,
        error: err instanceof Error ? err.message : String(err)
      }
    }

    // A stopped turn may already have streamed text. It is not a publishable conclusion.
    if (stopped) {
      return { ok: false, stopped: true, localSessionId: activeSession.id, agentKind: activeSession.agentType }
    }
    const finalMsg = activeSession.messages.find((m) => m.id === assistantMessageId)
    const replyText = finalMsg ? extractConclusionMarkdown(finalMsg.blocks).trim() : ''

    const nextSeq = Math.max(previousSeq, input.latestSeq ?? 0)
    activeSession.lastSyncedGroupSeq = nextSeq
    activeSession.updatedAt = new Date().toISOString()
    await this.saveSessionNow(activeSession)

    if (!replyText && toolCallCount === 0) {
      return {
        ok: false,
        localSessionId: activeSession.id,
        agentKind: activeSession.agentType,
        lastSyncedGroupSeq: nextSeq,
        error: 'Requirement bot completed with an empty reply'
      }
    }

    return {
      ok: true,
      localSessionId: activeSession.id,
      agentKind: activeSession.agentType,
      externalThreadId: activeSession.externalThreadId,
      modelId: activeSession.modelId,
      replyText,
      compactSummary: buildCompactSummary(replyText, 600),
      lastSyncedGroupSeq: nextSeq,
      toolCallCount
    }
  }

  private bumpSessionTitleEpoch(sessionId: string): number {
    const next = (this.sessionTitleEpochs.get(sessionId) ?? 0) + 1
    this.sessionTitleEpochs.set(sessionId, next)
    return next
  }

  public async generateSessionTitle(
    firstMessage: string,
    options?: {
      usageWorkspace?: string | null
      requirementId?: string | null
      preferredAgentType?: AgentKind | null
      modelId?: string | null
      spaceKey?: string
      timeoutMs?: number
    }
  ): Promise<{
    ok: boolean
    title: string | null
    agentType: AgentKind | null
    modelId: string | null
    reasoningEffort: ReasoningEffort | null
    latencyMs: number
    error?: string
  }> {
    const startedAt = Date.now()
    const trimmed = firstMessage.trim()
    if (!trimmed) {
      return {
        ok: false,
        title: null,
        agentType: null,
        modelId: null,
        reasoningEffort: null,
        latencyMs: 0,
        error: 'Empty prompt'
      }
    }

    const prompt = buildSessionTitlePrompt(trimmed)
    const timeoutMs = options?.timeoutMs ?? 12_000
    const primary = await this.runFastUtilityTurn({
      prompt,
      usageWorkspace: options?.usageWorkspace,
      requirementId: options?.requirementId,
      systemContext: SESSION_TITLE_SYSTEM_CONTEXT,
      preferredAgentType: options?.preferredAgentType,
      modelId: options?.modelId,
      spaceKey: options?.spaceKey,
      serviceTier: 'default',
      timeoutMs,
      cacheKey: SESSION_TITLE_CACHE_KEY,
      maxReuseTurns: 12
    })

    if (primary.ok) {
      const sanitized = sanitizeGeneratedSessionTitle(primary.text)
      if (sanitized) {
        return {
          ok: true,
          title: sanitized,
          agentType: primary.agentType,
          modelId: primary.modelId,
          reasoningEffort: primary.reasoningEffort,
          latencyMs: Date.now() - startedAt
        }
      }
    }

    return {
      ok: false,
      title: null,
      agentType: primary.agentType,
      modelId: primary.modelId,
      reasoningEffort: primary.reasoningEffort,
      latencyMs: Date.now() - startedAt,
      error: primary.error || 'Generated session title was empty after sanitization'
    }
  }

  private scheduleAutoTitleGeneration(
    sessionId: string,
    opts: {
      promptText: string
      preferredAgentType: AgentKind
      modelId: string | null
      spaceKey: string
      epoch: number
      expectedTitle: string
      fallbackTitle: string
      appliedImmediateFallback: boolean
    }
  ): void {
    const task = (async () => {
      try {
        const res = await this.generateSessionTitle(opts.promptText, {
          usageWorkspace: this.sessions.get(sessionId)?.workspacePath,
          requirementId: this.sessions.get(sessionId)?.requirementId,
          preferredAgentType: opts.preferredAgentType,
          modelId: opts.modelId,
          spaceKey: opts.spaceKey
        })

        // Compare-And-Set commit (Orca pattern): never overwrite user renames or stale epochs
        const live = this.sessions.get(sessionId)
        if (!live) return
        if (this.sessionTitleEpochs.get(sessionId) !== opts.epoch) return
        if (live.titleSource === 'user' || live.titleSource === 'ai') return
        if (this.getSettings().autoTitleSessions === false) return
        if (live.title !== opts.expectedTitle) return

        if (res.ok && res.title) {
          live.title = res.title
          live.titleSource = 'ai'
          live.updatedAt = new Date().toISOString()
          await this.saveSessionNow(live)
          this.emitEvent({
            type: 'session_title_updated',
            sessionId: live.id,
            title: live.title,
            titleSource: 'ai'
          })
          return
        }

        if (
          !opts.appliedImmediateFallback &&
          opts.fallbackTitle &&
          !isDefaultNewChatTitle(opts.fallbackTitle) &&
          opts.fallbackTitle !== live.title
        ) {
          live.title = opts.fallbackTitle
          live.titleSource = 'prompt_fallback'
          live.updatedAt = new Date().toISOString()
          await this.saveSessionNow(live)
          this.emitEvent({
            type: 'session_title_updated',
            sessionId: live.id,
            title: live.title,
            titleSource: 'prompt_fallback'
          })
        }
      } catch (err) {
        console.warn(
          `[tboat-agent-engine] Auto-title generation failed for session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    })()

    this.pendingAutoTitlePromises.set(sessionId, task)
    void task.finally(() => {
      if (this.pendingAutoTitlePromises.get(sessionId) === task) {
        this.pendingAutoTitlePromises.delete(sessionId)
      }
    })
  }

  /** Awaits all currently running background auto-title tasks (useful for tests & graceful shutdown). */
  public async flushPendingAutoTitles(): Promise<void> {
    await Promise.allSettled(Array.from(this.pendingAutoTitlePromises.values()))
  }

  public async disposeAll(): Promise<void> {
    for (const timer of this.saveTimers.values()) clearTimeout(timer)
    this.saveTimers.clear()
    for (const timer of this.utilityIdleTimers.values()) clearTimeout(timer)
    this.utilityIdleTimers.clear()
    this.utilityThreadCache.clear()
    this.sessionTitleEpochs.clear()
    this.pendingAutoTitlePromises.clear()
    await Promise.allSettled(Array.from(this.adapters.values()).map((a) => a.disposeAll()))
  }

  private enrichMentions(mentions: PromptMentionRef[], target: LocalSession): PromptMentionRef[] {
    return mentions.map((m) => {
      if (m.kind === 'thread' && !m.content) {
        const refSession = this.sessions.get(m.id)
        if (refSession && normalizeSpaceKey(refSession.spaceKey) === normalizeSpaceKey(target.spaceKey) &&
            !this.isHiddenBackgroundSession(refSession)) {
          const summary = buildHandoffSummary(refSession.messages, 6)
          return { ...m, content: summary }
        }
      }
      return m
    })
  }

  private async drainNextQueuedMessage(session: LocalSession): Promise<void> {
    if (this.sessions.get(session.id) !== session || this.pausedQueues.has(session) ||
        session.interrupted || session.status === 'waiting_approval') return
    const next = session.queuedMessages[0]
    if (!next || (session.status === 'running' && !canWakeBackgroundTask(session, next))) return
    const result = await this.sendMessage(session.id, { queuedId: next.id, text: next.text })
      .catch((err: unknown) => {
        const error = err instanceof Error ? err.message : String(err)
        if (this.dispatchingQueue.get(session)?.item === next) {
          this.applyAndForwardEvent(session, { type: 'turn_failed', sessionId: session.id, error })
        }
        return { ok: false, error }
      })
    if (!result.ok && !this.pausedQueues.has(session) && session.queuedMessages.includes(next) &&
        !this.dispatchingQueue.has(session)) {
      this.pausedQueues.add(session)
      this.emitEvent({ type: 'queue_updated', sessionId: session.id,
        queuedMessages: structuredClone(session.queuedMessages), error: result.error })
      if (this.isActiveSubagentSession(session) && session.status !== 'running') {
        this.subagentMcpServer?.notifyChildLifecycle(session.subagentMeta.parentSessionId, session.id, 'turn_completed')
        this.mirrorChildSessionToParent(session.id, 'turn_completed')
      }
    }
  }

  private notifyKnowledge(session: LocalSession): void {
    this.emitEvent({ type: 'knowledge_updated', sessionId: session.id,
      knowledgeDomain: session.knowledgeDomain ?? null, knowledgeContext: session.knowledgeContext ?? null })
  }

  // Read only the typed MCP result. A tool call starting, or its human-readable
  // title, never counts as a workflow being applied.
  private applyKnowledgeResult(session: LocalSession, output: string): void {
    if (!this.spaceManager.isCurrentEnterpriseSpace(session.spaceKey)) return
    let raw: unknown
    try {
      const result = JSON.parse(output)
      raw = result?.knowledgeUpdate ?? result
    } catch { return }
    const parsed = KnowledgeUpdateSchema.safeParse(raw)
    if (!parsed.success) return
    const update = parsed.data
    if (session.groupSessionId) return
    if (!session.knowledgeDomain && 'domain' in update && update.domain) {
      this.domainHints.set(session, {
        domain: update.domain, workspace: session.workspacePath, requirement: session.requirementId
      })
    }
    const current = session.knowledgeContext ?? {
      domain: session.knowledgeDomain ?? null, departmentId: session.enterpriseDepartmentId,
      memories: [], skills: []
    }
    if (update.kind === 'domain') {
      current.domain = session.knowledgeDomain ?? update.domain
    } else if (update.kind === 'memory_search') {
      current.domain = session.knowledgeDomain ?? update.domain ?? current.domain
      const results = new Map(current.memories.map(item => [item.id, item]))
      for (const { memory } of update.hits) results.set(memory.id, memory)
      current.memories = [...results.values()]
    } else if (update.kind === 'read') {
      const read = { id: update.id, name: update.name, state: 'read' as const, usageId: update.usageId }
      current.skills = [...current.skills.filter(s => s.id !== read.id || s.state === 'applied'), read]
    } else {
      const item = current.skills.find(s => s.usageId === update.usageId)
      if (!item) return
      item.state = 'applied'
      item.outcome = update.outcome
    }
    session.knowledgeContext = current
    this.notifyKnowledge(session)
  }

  private applyAndForwardEvent(session: LocalSession, event: AgentStreamEvent, checkpoint?: FileCheckpoint): void {
    if (this.sessions.get(session.id) !== session) return
    const now = new Date().toISOString()
    session.updatedAt = now

    const findAssistantMessage = (messageId?: string): LocalMessage | undefined => {
      if (messageId) return session.messages.find((m) => m.id === messageId)
      for (let i = session.messages.length - 1; i >= 0; i--) {
        if (session.messages[i]!.role === 'assistant') return session.messages[i]
      }
      return undefined
    }

    const ensureSubagent = (msg: LocalMessage, subagentId: string): NativeSubagent => {
      const agents = (msg.subagents ??= [])
      let agent = agents.find((a) => a.id === subagentId)
      if (!agent) {
        agent = {
          id: subagentId,
          source: 'native',
          blocks: [],
          startedAt: now,
          updatedAt: now
        }
        agents.push(agent)
      } else if (!agent.blocks) {
        agent.blocks = []
      }
      agent.updatedAt = now
      return agent
    }

    const recomputeSubagentPromptCounts = (agent: NativeSubagent): void => {
      const blocks = agent.blocks ?? []
      agent.pendingApprovalCount = blocks.filter(
        (b) => b.type === 'approval' && b.status === 'pending'
      ).length
      agent.pendingQuestionCount = blocks.filter(
        (b) => b.type === 'ask_question' && b.status === 'pending'
      ).length
    }

    const resolveTargetBlocks = (msg: LocalMessage, subagentId?: string): LocalMessageBlock[] => {
      if (!subagentId) return msg.blocks
      const agent = ensureSubagent(msg, subagentId)
      return (agent.blocks ??= [])
    }

    const notifyChildParentMirror = (
      reason:
        | 'turn_started'
        | 'approval_requested'
        | 'approval_resolved'
        | 'ask_question_requested'
        | 'ask_question_resolved'
        | 'turn_completed'
        | 'turn_failed'
        | 'turn_aborted'
    ): void => {
      if (!this.isActiveSubagentSession(session)) return
      const parentId = session.subagentMeta.parentSessionId
      this.subagentMcpServer?.notifyChildLifecycle(parentId, session.id, reason)
      this.mirrorChildSessionToParent(session.id, reason)
    }

    const isFollowUpInterrupt =
      event.type === 'turn_completed' &&
      (this.interruptingForFollowUp.has(session) || this.resumeQueueOnStop.has(session))
    const effectiveStopped =
      event.type === 'turn_completed' && (Boolean(event.stopped) || Boolean(this.turnControllers.get(session)?.signal.aborted))
    let emittedEvent: AgentStreamEvent =
      event.type === 'turn_completed' && effectiveStopped
        ? { ...event, stopped: true }
        : event
    if (event.type === 'turn_completed' && effectiveStopped && !isFollowUpInterrupt) {
      this.pausedQueues.add(session)
    }

    // Keep the item in the persisted queue until the native agent accepts it.
    const pending = this.dispatchingQueue.get(session)
    if (pending && (event.type === 'turn_started' ||
        (event.type === 'turn_completed' && !effectiveStopped))) {
      this.dispatchingQueue.delete(session)
      session.queuedMessages = session.queuedMessages.filter(q => q !== pending.item)
      this.emitEvent({ type: 'queue_updated', sessionId: session.id,
        sentMessage: pending.userMessage,
        queuedMessages: structuredClone(session.queuedMessages) })
      if (event.type === 'turn_started') void this.saveSessionNow(session)
    }
    if (event.type === 'turn_completed' || event.type === 'turn_failed') {
      delete session.backgroundTaskCount
      const msg = findAssistantMessage(event.messageId)
      for (const block of msg?.blocks ?? []) {
        if (msg && block.type === 'generated_image' && block.status === 'running') {
          block.status = 'failed'
          this.emitEvent({ type: 'image_generation', sessionId: session.id, messageId: msg.id, block })
        }
      }
      for (const sub of msg?.subagents ?? []) {
        for (const block of sub.blocks ?? []) {
          if (msg && block.type === 'generated_image' && block.status === 'running') {
            block.status = 'failed'
            this.emitEvent({
              type: 'image_generation',
              sessionId: session.id,
              messageId: msg.id,
              subagentId: sub.id,
              block
            })
          }
        }
      }
      this.dispatchingQueue.delete(session)
      this.turnControllers.delete(session)
      if (event.type === 'turn_failed') this.pausedQueues.add(session)
    }
    let childMirrorReason:
      | 'turn_started'
      | 'approval_requested'
      | 'approval_resolved'
      | 'ask_question_requested'
      | 'ask_question_resolved'
      | 'turn_failed'
      | null = null

    switch (event.type) {
      case 'background_tasks_updated':
        session.backgroundTaskCount = event.count
        // Messages queued during the check need not wait for the entire monitoring turn to end.
        if (event.count && session.queuedMessages.length) void this.drainNextQueuedMessage(session)
        break
      case 'goal_updated':
        if (event.goal && event.goal.status !== 'active' && event.goal.status !== 'complete') {
          this.pausedQueues.add(session)
        }
        session.goal = event.goal
        this.scheduleSave(session.id)
        break
      case 'subagent_updated':
      case 'turn_diff':
      case 'steered':
      case 'fork_point': {
        const msg = findAssistantMessage(event.messageId)
        if (!msg) return
        if (event.type === 'subagent_updated') {
          const agents = (msg.subagents ??= [])
          const current = agents.find((a) => a.id === event.agent.id)
          if (current) {
            const { sanitizedIncoming } = mergeExistingSubagentEntry(current, event.agent, now)
            emittedEvent = { ...event, agent: sanitizedIncoming }
          } else {
            const entry = normalizeNewSubagentEntry(event.agent, 'native', now)
            agents.push(entry)
            if (event.agent.parentSubagentId && event.agent.parentSubagentId === event.agent.id) {
              const sanitizedNew = { ...event.agent }
              delete sanitizedNew.parentSubagentId
              emittedEvent = { ...event, agent: sanitizedNew }
            }
          }
        }
        if (event.type === 'turn_diff') msg.turnDiff = event.diff
        if (event.type === 'fork_point') msg.nativeMessageId = event.nativeMessageId
        if (event.type === 'steered') (msg.corrections ??= []).push(event.correction)
        this.scheduleSave(session.id)
        break
      }
      case 'turn_started': {
        const msg = findAssistantMessage(event.messageId)
        if (msg) {
          event.messageCreatedAt = msg.createdAt
          msg.nativeTurnId = event.turnId
          msg.nativeThreadId = session.externalThreadId ?? undefined
        }
        session.status = 'running'
        session.lastError = null
        this.scheduleSave(session.id)
        childMirrorReason = 'turn_started'
        break
      }

      case 'thinking_delta': {
        const msg = findAssistantMessage(event.messageId)
        if (msg) {
          const blocks = resolveTargetBlocks(msg, event.subagentId)
          const existing = blocks.find(
            (b): b is Extract<LocalMessageBlock, { type: 'thinking' }> =>
              b.type === 'thinking' && b.id === event.blockId
          )
          if (existing) existing.text += event.delta
          else blocks.push({ type: 'thinking', id: event.blockId, text: event.delta, done: false })
        }
        this.scheduleSave(session.id)
        break
      }

      case 'thinking_completed': {
        const msg = findAssistantMessage(event.messageId)
        if (msg) {
          const blocks = resolveTargetBlocks(msg, event.subagentId)
          const existing = blocks.find(
            (b): b is Extract<LocalMessageBlock, { type: 'thinking' }> =>
              b.type === 'thinking' && b.id === event.blockId
          )
          if (existing) existing.done = true
        }
        this.scheduleSave(session.id)
        break
      }

      case 'text_delta': {
        const msg = findAssistantMessage(event.messageId)
        if (msg) {
          const blocks = resolveTargetBlocks(msg, event.subagentId)
          const existing = blocks.find(
            (b): b is Extract<LocalMessageBlock, { type: 'text' }> =>
              b.type === 'text' && b.id === event.blockId
          )
          if (existing) existing.text += event.delta
          else blocks.push({ type: 'text', id: event.blockId, text: event.delta, commentary: event.commentary })
        }
        if (event.delta && this.isActiveSubagentSession(session)) {
          this.subagentMcpServer?.notifyChildProgress(session.id)
        }
        this.scheduleSave(session.id)
        break
      }

      case 'image_generation': {
        const msg = findAssistantMessage(event.messageId)
        if (msg) {
          const blocks = resolveTargetBlocks(msg, event.subagentId)
          const index = blocks.findIndex((b) => b.type === 'generated_image' && b.id === event.block.id)
          if (index < 0) blocks.push(event.block)
          else blocks[index] = event.block
        }
        this.scheduleSave(session.id)
        break
      }

      case 'tool_call_started': {
        const msg = findAssistantMessage(event.messageId)
        if (msg) {
          const blocks = resolveTargetBlocks(msg, event.subagentId)
          if (!blocks.some((b) => b.type === 'tool_call' && b.id === event.blockId)) {
            blocks.push({
              type: 'tool_call',
              id: event.blockId,
              name: event.name,
              title: event.title,
              kind: event.kind,
              input: event.input,
              output: '',
              status: 'running'
            })
          }
        }
        if (this.isActiveSubagentSession(session)) {
          this.subagentMcpServer?.notifyChildProgress(session.id)
        }
        this.scheduleSave(session.id)
        break
      }

      case 'tool_call_delta': {
        const msg = findAssistantMessage(event.messageId)
        if (msg) {
          const blocks = resolveTargetBlocks(msg, event.subagentId)
          const block = blocks.find(
            (b): b is Extract<LocalMessageBlock, { type: 'tool_call' }> =>
              b.type === 'tool_call' && b.id === event.blockId
          )
          if (block) block.output = ((block.output ?? '') + event.delta).slice(-40_000)
        }
        this.scheduleSave(session.id)
        break
      }

      case 'tool_call_completed': {
        const msg = findAssistantMessage(event.messageId)
        if (msg) {
          const blocks = resolveTargetBlocks(msg, event.subagentId)
          const block = blocks.find(
            (b): b is Extract<LocalMessageBlock, { type: 'tool_call' }> =>
              b.type === 'tool_call' && b.id === event.blockId
          )
          if (block) {
            block.status = event.status
            if (event.status === 'completed' && event.output &&
                (block.kind === 'mcpToolCall' || block.name === 'mcpToolCall' || session.agentType !== 'codex')) {
              this.applyKnowledgeResult(session, event.output)
            }
            if (event.output !== undefined) block.output = event.output.slice(-40_000)
            const fullOutput = event.output ?? block.output
            if (event.status === 'completed' && fullOutput && !this.isHiddenBackgroundSession(session) &&
                (block.kind === 'mcpToolCall' || block.name === 'mcpToolCall' || session.agentType !== 'codex')) {
              const dir = this.spaceManager.getPaths(normalizeSpaceKey(session.spaceKey)).attachmentsDir
              const shot =
                archiveSessionScreenshot(fullOutput, dir) ??
                archiveComputerSessionScreenshot(fullOutput, dir)
              if (shot) (msg.attachments ??= []).push(shot)
            }
            if (event.exitCode !== undefined) block.exitCode = event.exitCode
            if (event.durationMs !== undefined) block.durationMs = event.durationMs
          }
        }
        this.scheduleSave(session.id)
        break
      }

      case 'file_changed': {
        const msg = findAssistantMessage(event.messageId)
        if (msg) {
          const blocks = resolveTargetBlocks(msg, event.subagentId)
          if (!blocks.some((b) => b.type === 'file_change' && b.id === event.blockId && b.diff === event.change.diff)) {
            blocks.push({
              type: 'file_change',
              id: event.blockId,
              checkpoint,
              path: event.change.path,
              kind: event.change.kind,
              diff: event.change.diff,
              additions: event.change.additions,
              deletions: event.change.deletions
            })
          }
        }
        const idx = session.changedFiles.findIndex((c) => c.path === event.change.path)
        if (idx >= 0) session.changedFiles[idx] = event.change
        else session.changedFiles.push(event.change)
        this.scheduleSave(session.id)
        break
      }

      case 'approval_requested': {
        session.status = 'waiting_approval'
        const msg = findAssistantMessage(event.messageId)
        if (msg) {
          const approvalBlock: Extract<LocalMessageBlock, { type: 'approval' }> = {
            ...event.approval,
            ...(event.subagentId ? { subagentId: event.subagentId } : {}),
            ...(event.subagentTitle ? { subagentTitle: event.subagentTitle } : {})
          }
          if (event.subagentId) {
            const sub = ensureSubagent(msg, event.subagentId)
            if (event.subagentTitle && !sub.title) sub.title = event.subagentTitle
            const subBlocks = (sub.blocks ??= [])
            if (!subBlocks.some((b) => b.type === 'approval' && b.approvalId === approvalBlock.approvalId)) {
              subBlocks.push(approvalBlock)
            }
            recomputeSubagentPromptCounts(sub)
          } else {
            msg.blocks.push(approvalBlock)
          }
        }
        void this.saveSessionNow(session)
        childMirrorReason = 'approval_requested'
        break
      }

      case 'approval_resolved': {
        for (const msg of session.messages) {
          for (const b of msg.blocks) {
            if (b.type === 'approval' && b.approvalId === event.approvalId) {
              b.status = event.status
              b.chosenOption = event.chosenOption
            }
          }
          for (const sub of msg.subagents ?? []) {
            let touched = false
            for (const b of sub.blocks ?? []) {
              if (b.type === 'approval' && b.approvalId === event.approvalId) {
                b.status = event.status
                b.chosenOption = event.chosenOption
                touched = true
              }
            }
            if (touched) {
              recomputeSubagentPromptCounts(sub)
              sub.updatedAt = now
            }
          }
        }
        const lastMsg = session.messages.at(-1)
        const hasBlocking = Boolean(lastMsg && messageHasBlockingPrompt(lastMsg))
        if (hasBlocking) {
          session.status = 'waiting_approval'
        } else if (session.status === 'waiting_approval') {
          session.status = this.turnControllers.has(session) ? 'running' : 'idle'
        }
        emittedEvent = { ...event, sessionStatus: session.status }
        void this.saveSessionNow(session)
        childMirrorReason = 'approval_resolved'
        break
      }

      case 'ask_question_requested': {
        if (!event.question.asyncItemId) session.status = 'waiting_approval'
        const msg = findAssistantMessage(event.messageId)
        if (msg) {
          const questionBlock: Extract<LocalMessageBlock, { type: 'ask_question' }> = {
            ...event.question,
            ...(event.subagentId ? { subagentId: event.subagentId } : {}),
            ...(event.subagentTitle ? { subagentTitle: event.subagentTitle } : {})
          }
          if (event.subagentId) {
            const sub = ensureSubagent(msg, event.subagentId)
            if (event.subagentTitle && !sub.title) sub.title = event.subagentTitle
            const subBlocks = (sub.blocks ??= [])
            const index = subBlocks.findIndex((b) => b.id === questionBlock.id)
            if (index < 0) subBlocks.push(questionBlock)
            else if (subBlocks[index]?.type === 'text') subBlocks[index] = questionBlock
            else return
            recomputeSubagentPromptCounts(sub)
          } else {
            const index = msg.blocks.findIndex((b) => b.id === questionBlock.id)
            if (index < 0) msg.blocks.push(questionBlock)
            else if (msg.blocks[index]?.type === 'text') msg.blocks[index] = questionBlock
            else return
          }
        }
        void this.saveSessionNow(session)
        childMirrorReason = 'ask_question_requested'
        break
      }

      case 'ask_question_resolved': {
        for (const msg of session.messages) {
          for (const b of msg.blocks) {
            if (b.type === 'ask_question' && b.questionId === event.questionId) {
              b.status = event.status
              b.answerText = event.answerText
              b.chosenOptionId = event.chosenOptionId
            }
          }
          for (const sub of msg.subagents ?? []) {
            let touched = false
            for (const b of sub.blocks ?? []) {
              if (b.type === 'ask_question' && b.questionId === event.questionId) {
                b.status = event.status
                b.answerText = event.answerText
                b.chosenOptionId = event.chosenOptionId
                touched = true
              }
            }
            if (touched) {
              recomputeSubagentPromptCounts(sub)
              sub.updatedAt = now
            }
          }
        }
        const lastMsg = session.messages.at(-1)
        const hasBlocking = Boolean(lastMsg && messageHasBlockingPrompt(lastMsg))
        if (hasBlocking) {
          session.status = 'waiting_approval'
        } else if (session.status === 'waiting_approval') {
          session.status = this.turnControllers.has(session) ? 'running' : 'idle'
        }
        emittedEvent = { ...event, sessionStatus: session.status }
        void this.saveSessionNow(session)
        childMirrorReason = 'ask_question_resolved'
        break
      }

      case 'plan_updated': {
        if (event.subagentId) {
          const msg = findAssistantMessage(event.messageId)
          if (msg) {
            ensureSubagent(msg, event.subagentId).planSteps = event.planSteps
          }
        } else {
          session.planSteps = event.planSteps
          const message = session.messages.at(-1)
          if (message?.role === 'assistant') message.planSteps = event.planSteps
        }
        this.scheduleSave(session.id)
        break
      }

      case 'usage_updated':
        session.usage = event.usage
        this.scheduleSave(session.id)
        break

      case 'session_title_updated': {
        const settings = this.getSettings()
        if (
          settings.autoTitleSessions === false ||
          this.isSidebarHiddenSession(session) ||
          session.titleSource === 'user' ||
          session.titleSource === 'ai'
        ) {
          return
        }
        const sanitized = sanitizeGeneratedSessionTitle(event.title)
        if (!sanitized) return
        session.title = sanitized
        session.titleSource = 'ai'
        this.bumpSessionTitleEpoch(session.id)
        this.scheduleSave(session.id)
        this.emitEvent({
          type: 'session_title_updated',
          sessionId: session.id,
          title: sanitized,
          titleSource: 'ai'
        })
        return
      }

      case 'available_commands_updated': {
        const sessionSpaceKey = normalizeSpaceKey(session.spaceKey)
        const cwd = session.workspacePath || this.spaceManager.getPaths(sessionSpaceKey).scratchDir
        const cwdKey = this.capabilityKey(sessionSpaceKey, event.agentType, cwd)
        const prev = this.capabilitiesCache.get(cwdKey)
        this.capabilitiesCache.set(cwdKey, {
          agentType: event.agentType,
          commands: event.commands,
          skills: agyCommandsToSkills(event.commands),
          plugins: prev?.plugins ?? [],
          apps: prev?.apps ?? [],
          mcpServers: prev?.mcpServers ?? [],
          fetchedAt: now
        })
        break
      }

      case 'turn_completed': {
        this.endWorkbenchTurn(session.id, event.messageId)
        const isNonClosableTurn = this.nonClosableTurnSessionIds.delete(session.id)
        const shouldResumeQueue = this.resumeQueueOnStop.delete(session)
        if (shouldResumeQueue) {
          this.pausedQueues.delete(session)
        }
        const lastMsg = findAssistantMessage(event.messageId) ?? session.messages.at(-1)
        if (effectiveStopped && lastMsg) {
          const finalizeAbortedPrompts = (blocks: LocalMessageBlock[]) => {
            for (const block of blocks) {
              if (block.type === 'approval' && block.status === 'pending') block.status = 'denied'
              if (block.type === 'ask_question' && isBlockingPrompt(block)) block.status = 'cancelled'
            }
          }
          finalizeAbortedPrompts(lastMsg.blocks)
          for (const sub of lastMsg.subagents ?? []) {
            if (sub.blocks) {
              finalizeAbortedPrompts(sub.blocks)
              recomputeSubagentPromptCounts(sub)
            }
          }
        }
        const stillWaitingApproval = !effectiveStopped && Boolean(lastMsg && messageHasBlockingPrompt(lastMsg))
        session.status = stillWaitingApproval ? 'waiting_approval' : 'idle'
        session.lastError = null
        if (effectiveStopped && !isFollowUpInterrupt) {
          session.interrupted = true
          if (this.isActiveSubagentSession(session)) {
            session.subagentStopped = true
          }
        }
        if (typeof event.durationMs === 'number') {
          session.lastTurnDurationMs = event.durationMs
          const msg = findAssistantMessage(event.messageId)
          if (msg) msg.durationMs = event.durationMs
        }
        emittedEvent = {
          ...event,
          ...(effectiveStopped ? { stopped: true } : {}),
          sessionStatus: session.status
        }
        void this.saveSessionNow(session)
        this.notifyTurnSettled(session.id)
        // Emit turn_completed first, then mirror to parent and drain queued message or auto-compact
        this.emitEvent(emittedEvent)
        const willDrainQueue =
          session.queuedMessages.length > 0 && !this.pausedQueues.has(session) && !stillWaitingApproval
        if (isFollowUpInterrupt) {
          if (willDrainQueue && this.isActiveSubagentSession(session)) {
            this.mirrorChildSessionToParent(session.id, 'turn_started', { statusOverride: 'running' })
          }
        } else if (willDrainQueue) {
          // Defer 'turn_completed' lifecycle wake to SubagentMcpServer since Turn 2 drains immediately
          if (this.isActiveSubagentSession(session)) {
            this.mirrorChildSessionToParent(session.id, 'turn_started', { statusOverride: 'running' })
          }
        } else {
          notifyChildParentMirror(effectiveStopped ? 'turn_aborted' : 'turn_completed')
        }
        if (effectiveStopped && !isFollowUpInterrupt) {
          this.subagentMcpServer?.notifyParentAborted(session.id)
        } else if (
          !effectiveStopped &&
          !willDrainQueue &&
          !stillWaitingApproval &&
          !isNonClosableTurn &&
          !this.isSubagentSession(session) &&
          !this.isHiddenBackgroundSession(session) &&
          !session.peerTask &&
          !this.pausedQueues.has(session) &&
          !session.interrupted
        ) {
          const directChildren = Array.from(this.sessions.values()).filter(
            (s) => this.isActiveSubagentSession(s) && s.subagentMeta.parentSessionId === session.id
          )
          void this.subagentMcpServer?.notifyParentTurnCompleted(session.id, directChildren)
        }
        if (willDrainQueue) {
          setImmediate(() => {
            void this.drainNextQueuedMessage(session)
          })
        } else if (!effectiveStopped && !stillWaitingApproval) {
          const remainingCooldown = this.autoCompactCooldownTurns.get(session.id) ?? 0
          if (remainingCooldown > 0) {
            if (remainingCooldown <= 1) {
              this.autoCompactCooldownTurns.delete(session.id)
            } else {
              this.autoCompactCooldownTurns.set(session.id, remainingCooldown - 1)
            }
          } else {
            setImmediate(() => {
              this.maybeStartAutoPreCompact(session)
            })
          }
        }
        return
      }

      case 'turn_failed':
        this.endWorkbenchTurn(session.id, event.messageId)
        this.nonClosableTurnSessionIds.delete(session.id)
        if (!this.isSubagentSession(session)) {
          this.subagentMcpServer?.notifyParentCleared(session.id)
        }
        session.status = 'error'
        session.lastError = event.error
        void this.saveSessionNow(session)
        this.notifyTurnSettled(session.id)
        childMirrorReason = 'turn_failed'
        break
    }

    this.emitEvent(emittedEvent)
    if (childMirrorReason) {
      notifyChildParentMirror(childMirrorReason)
    }
  }

  private sessionFilePath(id: string, spaceKey?: string): string {
    const dir = this.spaceManager.getPaths(normalizeSpaceKey(spaceKey)).sessionsDir
    return path.join(dir, `${id}.json`)
  }

  private scheduleSave(sessionId: string): void {
    if (this.saveTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.saveTimers.delete(sessionId)
      const session = this.sessions.get(sessionId)
      if (session) void this.saveSessionNow(session)
    }, 350)
    timer.unref?.()
    this.saveTimers.set(sessionId, timer)
  }

  private async saveSessionNow(session: LocalSession): Promise<void> {
    const existing = this.saveTimers.get(session.id)
    if (existing) {
      clearTimeout(existing)
      this.saveTimers.delete(session.id)
    }
    try {
      const spaceKey = normalizeSpaceKey(session.spaceKey)
      session.spaceKey = spaceKey
      const sessionsDir = this.spaceManager.getPaths(spaceKey).sessionsDir
      await mkdir(sessionsDir, { recursive: true })
      const dest = path.join(sessionsDir, `${session.id}.json`)
      const tmp = path.join(
        sessionsDir,
        `.${session.id}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
      )
      await writeFile(tmp, `${JSON.stringify(session, null, 2)}\n`, 'utf8')
      await rename(tmp, dest)
    } catch (err) {
      console.warn(
        `[tboat-agent-engine] Failed to persist session ${session.id}: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }
}
