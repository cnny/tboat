import { createHash, randomUUID } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildAugmentedEnv, getStandaloneCodexHome, prepareIsolatedCodexHome } from '@tboat/connector'
import { readTokenUsage, type TokenUsage } from '@tboat/protocol'
import type {
  AgentCapabilitiesSnapshot,
  AgentMcpServer,
  AgentModelCatalog,
  AgentNativeApp,
  AgentNativeCommand,
  AgentStreamEvent,
  ThreadGoal,
  GoalAction,
  SendMessageInput,
  AgentNativePlugin,
  AppSettings,
  ApprovalDecision,
  ApprovalOption,
  AskQuestionOption,
  AvailableSkillItem,
  FileChangeRecord,
  GeneratedImageBlock,
  LocalAttachment,
  LocalMessage,
  LocalMessageBlock,
  ModelOption,
  NativeSubagent,
  PermissionMode,
  PlanStep,
  PromptMentionRef,
  PromptNativeCommandRef,
  PromptSkillRef,
  ReasoningEffort,
  RespondAskQuestionInput,
  ServiceTier,
  SessionUsage,
  TboatMcpEnv,
  WorkspaceFileEntry
} from '../../shared/types.js'
import { isVisionImageAttachment } from '../../shared/attachments.js'
import {
  formatComputerToolTitle,
  isComputerServerName,
  parsePrefixedComputerMcpTool,
  resolveCanonicalComputerToolName
} from '../../shared/computer-tools.js'
import {
  classifyCodexTboatElicitation,
  isComputerMcpToolCall,
  isDestructiveTboatKnowledgeToolCall,
  isMutatingComputerMcpToolCall,
  isSafeAutoApproveTboatKnowledgeToolCall,
  isSafeNormalTurnCodexMcpToolCall
} from '../../shared/knowledge-extraction.js'
import { getMainLocale, tMain, type MainTranslationKey } from '../i18n.js'
import { resolveContextWindow3Tier } from './context-window.js'
import {
  JsonRpcStdioClient,
  type JsonRpcId,
  type JsonRpcNotification,
  type JsonRpcServerRequest
} from './jsonrpc-stdio.js'
import {
  ThreadResumeMissError,
  type AgentAdapter,
  type AgentForkedTurnParams,
  type AgentForkedTurnResult,
  type AgentLiveConfigPatch,
  type AgentRuntimeIsolation,
  type AgentSendTurnParams,
  type AgentTurnCallbacks,
  type BrowserMcpConfig,
  type CodexRateLimitsRpcResult,
  type ComputerMcpConfig,
  type LocalKnowledgeMcpConfig,
  type SubagentMcpConfig,
  type WorkbenchMcpConfig
} from './types.js'

const VALID_EFFORTS = new Set<ReasoningEffort>(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000
const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 5 * 60 * 1000
const DEFAULT_MAX_RUNTIMES = 8
const DEFAULT_SUBAGENT_RECONCILE_RPC_TIMEOUT_MS = 5_000
const MIN_SUBAGENT_RECONCILE_RPC_TIMEOUT_MS = 250
const DEFAULT_STALE_SUBAGENT_TIMEOUT_MS = 5 * 60 * 1000
const MIN_STALE_SUBAGENT_TIMEOUT_MS = 50
const MAX_COLLAB_TITLE_TARGETS = 3
const MAX_COLLAB_INPUT_CHARS = 1_000
const MAX_COLLAB_OUTPUT_LINE_CHARS = 280
const CODEX_SHORT_ID_MAX_CHARS = 24
const CODEX_SHORT_ID_PREFIX_CHARS = 12

export const FERNET_CIPHERTEXT_MIN_BODY_LENGTH = 20
export const FERNET_CIPHERTEXT_RE = new RegExp(
  `^gAAAAAB[A-Za-z0-9_-]{${FERNET_CIPHERTEXT_MIN_BODY_LENGTH},}(?:={0,2}|…|\\.\\.\\.)?$`
)
const CODEX_AGENT_PATH_RE = /^\/?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\/?$/
const CODEX_THREAD_NOT_FOUND_RE = /(?:not\s+found|no\s+such\s+thread|does\s+not\s+exist|unknown\s+thread)/i

export const CODEX_COLLAB_TOOL_NAME = 'collabAgentToolCall' as const
export const CODEX_SUBAGENT_COLLAB_BLOCK_KIND = 'subagent_collab' as const

const CODEX_COLLAB_SPAWN_TOOLS = new Set(['spawnAgent', 'spawn_agent'])
const CODEX_COLLAB_CLOSE_TOOLS = new Set(['closeAgent', 'close_agent'])
const CODEX_COLLAB_SUBSCRIBABLE_TOOLS = new Set([
  'spawnAgent',
  'spawn_agent',
  'resumeAgent',
  'resume_agent',
  'sendInput',
  'send_input',
  'followupTask',
  'followup_task'
])
const CODEX_COLLAB_NON_SPAWN_LIFECYCLE_TOOLS = new Set([
  'sendInput',
  'send_input',
  'followupTask',
  'followup_task',
  'wait',
  'closeAgent',
  'close_agent'
])
const CODEX_SUBAGENT_ACTIVITY_STATUS_MAP: Readonly<Record<string, string>> = {
  started: 'running',
  interrupted: 'interrupted',
  completed: 'completed',
  failed: 'errored',
  errored: 'errored',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  shutdown: 'shutdown'
}
const CODEX_COLLAB_TOOL_ACTIVITY_CATEGORY: Readonly<Record<string, string>> = {
  spawnAgent: 'started',
  spawn_agent: 'started',
  resumeAgent: 'started',
  resume_agent: 'started',
  sendInput: 'interacted',
  send_input: 'interacted',
  followupTask: 'interacted',
  followup_task: 'interacted',
  wait: 'completed',
  closeAgent: 'completed',
  close_agent: 'completed'
}
const CODEX_SUBAGENT_ACTIVITY_CATEGORY: Readonly<Record<string, string>> = {
  started: 'started',
  interacted: 'interacted',
  completed: 'completed',
  interrupted: 'interrupted'
}
const CODEX_COLLAB_TITLE_KEYS: Readonly<
  Record<string, { withDetail: MainTranslationKey; plain: MainTranslationKey }>
> = {
  spawnAgent: {
    withDetail: 'adapter.tool.subagentCollab.spawn',
    plain: 'adapter.tool.subagentCollab.spawnPlain'
  },
  spawn_agent: {
    withDetail: 'adapter.tool.subagentCollab.spawn',
    plain: 'adapter.tool.subagentCollab.spawnPlain'
  },
  sendInput: {
    withDetail: 'adapter.tool.subagentCollab.sendInput',
    plain: 'adapter.tool.subagentCollab.sendInputPlain'
  },
  send_input: {
    withDetail: 'adapter.tool.subagentCollab.sendInput',
    plain: 'adapter.tool.subagentCollab.sendInputPlain'
  },
  followupTask: {
    withDetail: 'adapter.tool.subagentCollab.followupTask',
    plain: 'adapter.tool.subagentCollab.followupTaskPlain'
  },
  followup_task: {
    withDetail: 'adapter.tool.subagentCollab.followupTask',
    plain: 'adapter.tool.subagentCollab.followupTaskPlain'
  },
  wait: {
    withDetail: 'adapter.tool.subagentCollab.wait',
    plain: 'adapter.tool.subagentCollab.waitPlain'
  },
  closeAgent: {
    withDetail: 'adapter.tool.subagentCollab.closeAgent',
    plain: 'adapter.tool.subagentCollab.closeAgentPlain'
  },
  close_agent: {
    withDetail: 'adapter.tool.subagentCollab.closeAgent',
    plain: 'adapter.tool.subagentCollab.closeAgentPlain'
  },
  resumeAgent: {
    withDetail: 'adapter.tool.subagentCollab.resumeAgent',
    plain: 'adapter.tool.subagentCollab.resumeAgentPlain'
  },
  resume_agent: {
    withDetail: 'adapter.tool.subagentCollab.resumeAgent',
    plain: 'adapter.tool.subagentCollab.resumeAgentPlain'
  },
  started: {
    withDetail: 'adapter.tool.subagentCollab.spawn',
    plain: 'adapter.tool.subagentCollab.spawnPlain'
  },
  interacted: {
    withDetail: 'adapter.tool.subagentCollab.sendInput',
    plain: 'adapter.tool.subagentCollab.sendInputPlain'
  },
  completed: {
    withDetail: 'adapter.tool.subagentCollab.completed',
    plain: 'adapter.tool.subagentCollab.completedPlain'
  },
  interrupted: {
    withDetail: 'adapter.tool.subagentCollab.interrupted',
    plain: 'adapter.tool.subagentCollab.interruptedPlain'
  }
}

export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export type CodexSandboxPolicy =
  | { type: 'readOnly' }
  | { type: 'workspaceWrite'; writableRoots?: string[] }
  | { type: 'dangerFullAccess' }

export function resolveCodexSandboxMode(
  permissionMode: PermissionMode,
  sandboxOverride?: CodexSandboxMode
): CodexSandboxMode {
  if (sandboxOverride) return sandboxOverride
  if (permissionMode === 'plan') return 'read-only'
  if (permissionMode === 'full_auto') return 'danger-full-access'
  return 'workspace-write'
}

export function toCodexSandboxPolicy(mode: CodexSandboxMode, additionalDirectories?: string[]): CodexSandboxPolicy {
  switch (mode) {
    case 'read-only':
      return { type: 'readOnly' }
    case 'danger-full-access':
      return { type: 'dangerFullAccess' }
    case 'workspace-write':
    default:
      return additionalDirectories?.length
        ? { type: 'workspaceWrite', writableRoots: additionalDirectories }
        : { type: 'workspaceWrite' }
  }
}

const SANDBOX_POLICY_SUBPROP_RE = /\bsandbox[_-]?policy\s*[.[]/i
const UNSUPPORTED_SANDBOX_POLICY_PATTERNS: readonly RegExp[] = [
  /(?:unknown|unrecognized|unsupported|unexpected|extraneous|disallowed|invalid)[\s_-]+(?:field|property|parameter|key|argument|attribute)s?[:\s]+[`'"]?sandbox[_-]?policy[`'"]?(?![.\[\w-])/i,
  /(?<![.\w-])[`'"]?sandbox[_-]?policy[`'"]?(?![.\[\w-])\s+(?:is\s+not|not)\s+(?:(?:a|an)\s+)?(?:supported|recognized)(?:\s+(?:field|property|parameter|key|argument|attribute))?\b/i,
  /(?<![.\w-])[`'"]?sandbox[_-]?policy[`'"]?(?![.\[\w-])\s+(?:is\s+not|not)\s+(?:(?:a|an)\s+)?(?:allowed|valid)\s+(?:field|property|parameter|key|argument|attribute)\b/i,
  /does\s+not\s+support\s+(?:the\s+)?[`'"]?sandbox[_-]?policy[`'"]?(?![.\[\w-])(?:\s+(?:field|property|parameter|key|argument|attribute))?(?=$|[.,;:)!?]|\s+(?:in|on|for|at|with)\b)/i,
  /additional[\s_-]+properties[\s_-]+(?:are\s+)?not\s+allowed\b[^.\n]*[`'"]?sandbox[_-]?policy[`'"]?(?![.\[\w-])/i
]

/**
 * Returns true ONLY when a `turn/start` RPC error explicitly indicates that the
 * server schema does not recognize/support the top-level `sandboxPolicy` /
 * `sandbox_policy` field (older Codex CLI compatibility). Never triggers on
 * generic `invalid`, unrelated `unknown field`, sub-property (`sandboxPolicy.*`),
 * or policy/value validation errors so sandbox protections cannot be stripped.
 */
export function isUnsupportedSandboxPolicyFieldError(message: string): boolean {
  const text = String(message ?? '').trim()
  if (!text) return false
  if (SANDBOX_POLICY_SUBPROP_RE.test(text)) return false
  return UNSUPPORTED_SANDBOX_POLICY_PATTERNS.some((re) => re.test(text))
}

export interface CodexAdapterOptions {
  idleTtlMs?: number
  idleSweepIntervalMs?: number
  maxRuntimes?: number
  subagentReconcileRpcTimeoutMs?: number
  staleSubagentTimeoutMs?: number
  resolveCodexAuthSourcePath?: () => string | null
  resolveCodexAccountKey?: () => string
}

interface InFlightCodexProbe {
  envFingerprint: string
  clientPromise: Promise<JsonRpcStdioClient>
  client: JsonRpcStdioClient | null
  refCount: number
}

function getCodexNativeCommands(): AgentNativeCommand[] {
  return [
    {
      name: 'goal',
      description: getMainLocale().startsWith('zh') ? '持续推进目标直到完成' : 'Keep working toward a goal',
      kind: 'rpc',
      agentType: 'codex'
    },
    {
      name: 'review',
      description: tMain('codex.cmd.review.desc'),
      kind: 'rpc',
      inputHint: tMain('codex.cmd.review.hint'),
      agentType: 'codex'
    },
    {
      name: 'plan',
      description: tMain('codex.cmd.plan.desc'),
      kind: 'workflow',
      inputHint: tMain('codex.cmd.plan.hint'),
      agentType: 'codex'
    },
    {
      name: 'compact',
      description: tMain('codex.cmd.compact.desc'),
      kind: 'rpc',
      inputHint: tMain('codex.cmd.compact.hint'),
      agentType: 'codex'
    },
    {
      name: 'fork',
      description: tMain('codex.cmd.fork.desc'),
      kind: 'rpc',
      inputHint: tMain('codex.cmd.fork.hint'),
      agentType: 'codex'
    },
    {
      name: 'mcp',
      description: tMain('codex.cmd.mcp.desc'),
      kind: 'rpc',
      inputHint: tMain('codex.cmd.mcp.hint'),
      agentType: 'codex'
    }
  ]
}

const SILENT_SERVER_REQUEST_DISMISS = Symbol('codex.silentServerRequestDismiss')
type ApprovalPromptDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel'

interface PendingApproval {
  approvalId: string
  subagentId?: string
  threadId?: string | null
  rpcRequestId?: JsonRpcId
  resolve: (decision: ApprovalPromptDecision) => void
  dismissSilently: () => void
}

interface PendingAskQuestion {
  questionId: string
  rawQuestionId: string
  subagentId?: string
  threadId?: string | null
  rpcRequestId?: JsonRpcId
  options: AskQuestionOption[]
  resolve: (result: unknown) => void
  dismissSilently: () => void
}

interface CodexSubagentState {
  id: string
  parentSubagentId: string | null
  messageId: string
  activeTurnId: string | null
  title: string | null
  description: string | null
  role: string | null
  model: string | null
  cwd: string | null
  status: string
  stopOnStart?: boolean
  closed?: boolean
  unsubscribed?: boolean
  subscribedViaResume: boolean
  sawLiveLifecycle: boolean
  lastActivityAt: number
  reconciling?: boolean
  activeThinkingId: string | null
  activeTextId: string | null
  emittedThinkingItems: Set<string>
  emittedTextItems: Set<string>
  startedToolItems: Set<string>
  commentaryTextItems: Set<string>
}

export function encodeCodexQuestionReply(
  replies: { questionItemId: string; question: string; answer: string }[]
): string {
  return `<send_user_message_question_reply>\n${JSON.stringify(replies)}\n</send_user_message_question_reply>`
}

interface ActiveTurnState {
  compaction?: { completed: boolean }
  sleepItemIds?: Set<string>
  goalActive?: boolean
  goalNotified?: boolean
  stopOnStart?: boolean
  waitingForGoalTurn?: boolean
  previousDiff?: string
  currentDiff?: string
  usageBaseline?: TokenUsage | null
  usageEnd?: TokenUsage | null
  knowledgeExtractionOnly?: boolean
  messageId: string
  /** Codex threadId owning this turn (prevents late notifications from timed-out forks bleeding in) */
  threadId?: string
  turnId: string | null
  startedAtMs: number
  callbacks: AgentTurnCallbacks
  /** When true (zero-spawn forked triage turn), immediately decline all approvals/questions without emitting UI events */
  declineAllApprovals?: boolean
  /** When true, skip emitting `text_delta` for Codex items tagged `phase: "commentary"` */
  suppressCommentaryText?: boolean
  commentaryTextItems?: Set<string>
  activeThinkingId: string | null
  activeTextId: string | null
  emittedThinkingItems: Set<string>
  emittedTextItems: Set<string>
  startedToolItems: Set<string>
  coveredSubagentCollabActions?: Set<string>
  completedCollabItems?: Set<string>
  resolveTurn: () => void
  rejectTurn: (err: Error) => void
}

function extractCodexPayloadThreadId(p: Record<string, unknown>): string | null {
  const direct =
    (typeof p.threadId === 'string' && p.threadId.trim()) ||
    (typeof p.thread_id === 'string' && p.thread_id.trim()) ||
    ''
  if (direct) return direct
  const turnObj = p.turn && typeof p.turn === 'object' ? (p.turn as Record<string, unknown>) : null
  if (turnObj) {
    const fromTurn =
      (typeof turnObj.threadId === 'string' && turnObj.threadId.trim()) ||
      (typeof turnObj.thread_id === 'string' && turnObj.thread_id.trim()) ||
      ''
    if (fromTurn) return fromTurn
  }
  const itemObj = p.item && typeof p.item === 'object' ? (p.item as Record<string, unknown>) : null
  if (itemObj) {
    const fromItem =
      (typeof itemObj.threadId === 'string' && itemObj.threadId.trim()) ||
      (typeof itemObj.thread_id === 'string' && itemObj.thread_id.trim()) ||
      ''
    if (fromItem) return fromItem
  }
  const threadObj = p.thread && typeof p.thread === 'object' ? (p.thread as Record<string, unknown>) : null
  if (threadObj) {
    const fromThread =
      (typeof threadObj.id === 'string' && threadObj.id.trim()) ||
      (typeof threadObj.threadId === 'string' && threadObj.threadId.trim()) ||
      (typeof threadObj.thread_id === 'string' && threadObj.thread_id.trim()) ||
      ''
    if (fromThread) return fromThread
  }
  return null
}

interface ParsedCodexThreadSpawn {
  parentThreadId: string | null
  agentNickname: string | null
  agentRole: string | null
  agentPath: string | null
}

function parseCodexThreadSpawnSource(thread: Record<string, unknown>): ParsedCodexThreadSpawn | null {
  // Explicitly reject forked threads (triage/prediction forks set forkedFromId)
  if (typeof thread.forkedFromId === 'string' && thread.forkedFromId.trim()) return null
  const source = thread.source
  if (!source || typeof source !== 'object') return null
  const subAgent = (source as Record<string, unknown>).subAgent
  // Reject non-spawn internal subagent sources ("compact", "memory_consolidation", "review", { other })
  if (!subAgent || typeof subAgent !== 'object') return null
  const spawn = (subAgent as Record<string, unknown>).thread_spawn
  if (!spawn || typeof spawn !== 'object') return null
  const s = spawn as Record<string, unknown>
  const parentFromThread =
    typeof thread.parentThreadId === 'string' && thread.parentThreadId.trim()
      ? thread.parentThreadId.trim()
      : null
  const parentFromSpawn =
    typeof s.parent_thread_id === 'string' && s.parent_thread_id.trim()
      ? s.parent_thread_id.trim()
      : null
  return {
    parentThreadId: parentFromThread ?? parentFromSpawn,
    agentNickname:
      (typeof thread.agentNickname === 'string' && thread.agentNickname.trim()) ||
      (typeof s.agent_nickname === 'string' && s.agent_nickname.trim()) ||
      null,
    agentRole:
      (typeof thread.agentRole === 'string' && thread.agentRole.trim()) ||
      (typeof s.agent_role === 'string' && s.agent_role.trim()) ||
      null,
    agentPath: typeof s.agent_path === 'string' && s.agent_path.trim() ? s.agent_path.trim() : null
  }
}

const TERMINAL_SUBAGENT_STATUSES = new Set([
  'completed',
  'errored',
  'interrupted',
  'cancelled',
  'shutdown',
  'notFound'
])

const NON_TERMINAL_SUBAGENT_STATUSES = new Set([
  'pendingInit',
  'running',
  'requires_action',
  'waiting_parent'
])

function isSubagentActive(child: CodexSubagentState): boolean {
  return (
    Boolean(child.activeTurnId) ||
    NON_TERMINAL_SUBAGENT_STATUSES.has(child.status) ||
    (!TERMINAL_SUBAGENT_STATUSES.has(child.status) && child.status !== 'idle')
  )
}

function mapCodexThreadStatus(rawStatus: unknown, currentStatus?: string): string | null {
  if (!rawStatus || typeof rawStatus !== 'object') return null
  const statusObj = rawStatus as { type?: string; activeFlags?: unknown }
  switch (statusObj.type) {
    case 'active': {
      const flags = Array.isArray(statusObj.activeFlags) ? statusObj.activeFlags.map(String) : []
      if (flags.includes('waitingOnApproval') || flags.includes('waitingOnUserInput')) {
        return 'requires_action'
      }
      return 'running'
    }
    case 'systemError':
      return 'errored'
    case 'idle':
      if (currentStatus && TERMINAL_SUBAGENT_STATUSES.has(currentStatus)) return null
      return currentStatus === 'running' || currentStatus === 'requires_action' || currentStatus === 'pendingInit'
        ? 'completed'
        : 'idle'
    case 'notLoaded':
      return null
    default:
      return null
  }
}

export function isOpaqueFernetCiphertext(raw: string): boolean {
  return FERNET_CIPHERTEXT_RE.test(raw.trim())
}

export function sanitizeCodexSubagentText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || isOpaqueFernetCiphertext(trimmed)) return undefined
  if (!trimmed.includes('\n')) return trimmed
  const lines = trimmed.split(/\r?\n/)
  let removedCiphertext = false
  const kept: string[] = []
  for (const line of lines) {
    if (isOpaqueFernetCiphertext(line)) {
      removedCiphertext = true
      continue
    }
    kept.push(line)
  }
  if (!removedCiphertext) return trimmed
  const cleaned = kept.join('\n').trim()
  return cleaned || undefined
}

export function extractCodexSubagentTargetLabel(raw?: string | null): string | null {
  const clean = sanitizeCodexSubagentText(raw)
  if (!clean) return null
  if (CODEX_AGENT_PATH_RE.test(clean)) {
    const segments = clean
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean)
    const leaf = segments[segments.length - 1]
    if (leaf) return leaf
  }
  return clean
}

function formatShortSubagentId(id: string): string {
  const trimmed = id.trim()
  if (trimmed.length <= CODEX_SHORT_ID_MAX_CHARS) return trimmed
  return `${trimmed.slice(0, CODEX_SHORT_ID_PREFIX_CHARS)}…`
}

export function formatCodexCollabToolTitle(action?: string, targets?: readonly string[]): string {
  const uniqueTargets: string[] = []
  const seen = new Set<string>()
  for (const raw of targets ?? []) {
    const label = extractCodexSubagentTargetLabel(raw)
    if (!label || seen.has(label)) continue
    seen.add(label)
    uniqueTargets.push(label)
  }
  let detail = ''
  if (uniqueTargets.length > 0) {
    if (uniqueTargets.length <= MAX_COLLAB_TITLE_TARGETS) {
      detail = uniqueTargets.join(', ')
    } else {
      const shown = uniqueTargets.slice(0, MAX_COLLAB_TITLE_TARGETS).join(', ')
      detail = tMain('adapter.tool.subagentCollab.moreTargets', {
        targets: shown,
        count: uniqueTargets.length - MAX_COLLAB_TITLE_TARGETS
      })
    }
  }
  const keys = (action && CODEX_COLLAB_TITLE_KEYS[action]) || {
    withDetail: 'adapter.tool.subagentCollab.generic' as MainTranslationKey,
    plain: 'adapter.tool.subagentCollab.genericPlain' as MainTranslationKey
  }
  return detail ? tMain(keys.withDetail, { detail }) : tMain(keys.plain)
}

function truncateCollabText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`
}

function mapCodexSubAgentActivityStatus(kind: string): string | undefined {
  return CODEX_SUBAGENT_ACTIVITY_STATUS_MAP[kind]
}

function mapCodexThreadItemsToBlocks(items: Array<Record<string, unknown>>): LocalMessageBlock[] {
  const blocks: LocalMessageBlock[] = []
  for (const item of items) {
    const itemType = String(item.type ?? '')
    const itemId = String(item.id ?? randomUUID())
    if (itemType === 'reasoning') {
      const parts: string[] = []
      if (Array.isArray(item.summary)) parts.push(...item.summary.map(String))
      else if (typeof item.summary === 'string' && item.summary) parts.push(item.summary)
      if (Array.isArray(item.content)) parts.push(...item.content.map(String))
      else if (typeof item.content === 'string' && item.content) parts.push(item.content)
      const combined = parts.join('\n').trim()
      if (combined) {
        blocks.push({ type: 'thinking', id: itemId, text: combined, done: true })
      }
      continue
    }
    if (itemType === 'agentMessage' || itemType === 'plan') {
      const text = typeof item.text === 'string' ? item.text : ''
      if (!text) continue
      const phase = typeof item.phase === 'string' ? item.phase.trim().toLowerCase() : ''
      blocks.push({
        type: 'text',
        id: itemId,
        text,
        commentary: itemType === 'agentMessage' && phase === 'commentary' ? true : undefined
      })
      continue
    }
    if (itemType === 'exitedReviewMode') {
      const text =
        typeof item.review === 'string'
          ? item.review.trim()
          : typeof item.text === 'string'
            ? item.text.trim()
            : ''
      if (text) blocks.push({ type: 'text', id: itemId, text })
      continue
    }
    if (itemType === 'imageGeneration') {
      const rawStatus = String(item.status ?? '').toLowerCase()
      const running = rawStatus === 'inprogress' || rawStatus === 'running' || rawStatus === 'pending'
      blocks.push(generatedImageBlock(item as unknown as CodexImageItem, running))
      continue
    }
    if (
      itemType === 'commandExecution' ||
      itemType === 'fileChange' ||
      itemType === 'mcpToolCall' ||
      itemType === 'webSearch'
    ) {
      const detail =
        itemType === 'commandExecution'
          ? String(item.command ?? '')
          : itemType === 'mcpToolCall'
            ? `${item.server ? `${String(item.server)}.` : ''}${String(item.tool ?? '')}`
            : itemType === 'webSearch'
              ? String(item.query ?? '')
              : undefined
      const input =
        itemType === 'commandExecution'
          ? String(item.command ?? '')
          : itemType === 'mcpToolCall' && item.arguments !== undefined
            ? JSON.stringify(item.arguments, null, 2)
            : itemType === 'webSearch'
              ? String(item.query ?? '')
              : undefined
      const rawStatus = String(item.status ?? 'completed').toLowerCase()
      const running = rawStatus === 'inprogress' || rawStatus === 'running' || rawStatus === 'pending'
      const failed = !running && (rawStatus.includes('fail') || rawStatus.includes('err') || Boolean(item.error))
      let output: string | undefined
      if (itemType === 'commandExecution') {
        output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : undefined
      } else if (itemType === 'mcpToolCall') {
        if (item.error) output = formatMcpToolOutput(item.error, true)
        else if (item.result !== undefined) output = formatMcpToolOutput(item.result, false)
      } else if (itemType === 'webSearch' && item.results !== undefined) {
        output =
          typeof item.results === 'string' ? item.results : JSON.stringify(item.results, null, 2)
      }
      blocks.push({
        type: 'tool_call',
        id: itemId,
        name: itemType === 'mcpToolCall' ? resolveCodexMcpBlockName(item) : itemType,
        title: formatToolTitle(itemType, detail),
        kind: itemType === 'mcpToolCall' && item.tool === 'generate_image' ? 'image_generation' : itemType,
        input,
        output: output?.slice(-40_000),
        status: running ? 'running' : failed ? 'failed' : 'completed',
        exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
        durationMs: typeof item.durationMs === 'number' ? item.durationMs : null
      })
      if (!running && !failed && itemType === 'fileChange' && Array.isArray(item.changes)) {
        for (const rawChange of item.changes) {
          const ch = rawChange as Record<string, unknown>
          const filePath = String(ch.path ?? '')
          if (!filePath) continue
          const diff = typeof ch.diff === 'string' ? ch.diff : undefined
          const counts = countDiffLines(diff)
          blocks.push({
            type: 'file_change',
            id: `${itemId}:${filePath}`,
            path: filePath,
            kind: normalizeChangeKind(ch.kind),
            diff,
            additions: counts.additions,
            deletions: counts.deletions
          })
        }
      }
    }
  }
  return blocks
}

// Codex stores a thread's eligibility for future extraction separately from
// whether this invocation starts the memory pipeline or reads its summaries.
const DISABLED_NATIVE_MEMORIES = {
  'features.memories': false,
  'memories.use_memories': false,
  'memories.generate_memories': false
}

function nativeMemoryConfig(mode: AgentSendTurnParams['allowNativeMemories']): Record<string, boolean> {
  // An account's bot may read its existing memories, never add a group exchange.
  if (mode === 'read_only') return { 'memories.generate_memories': false }
  if (mode !== true) return DISABLED_NATIVE_MEMORIES
  return {
    'features.memories': true,
    'memories.use_memories': true,
    'memories.generate_memories': true,
    // TBoat work sessions use MCP. The default external-context filter excludes them.
    'memories.disable_on_external_context': false
  }
}

function appServerArgs(home: string, mode?: AgentSendTurnParams['allowNativeMemories']): string[] {
  // The extraction worker starts with the server, before thread/start or thread/resume.
  return [
    'app-server', '-c', `sqlite_home=${JSON.stringify(home)}`,
    ...Object.entries(nativeMemoryConfig(mode)).flatMap(([key, value]) => ['-c', `${key}=${value}`])
  ]
}

interface CodexImageItem {
  id: string
  type: string
  status?: string
  savedPath?: string
}

function generatedImageBlock(item: CodexImageItem, started: boolean): GeneratedImageBlock {
  const status = started ? 'running' : item.status === 'completed' ? 'completed' : 'failed'
  return { type: 'generated_image', id: item.id, status,
    path: status === 'completed' ? item.savedPath : undefined }
}

interface CodexSessionRuntime {
  lastCompletedTurnId?: string
  usageTotal?: TokenUsage | null
  sessionId: string
  client: JsonRpcStdioClient
  codexHomeDir: string
  threadId: string | null
  threadModel: string | null
  cwd: string
  permissionMode: PermissionMode
  modelId: string | null
  reasoningEffort: ReasoningEffort | null
  serviceTier: ServiceTier
  runtimeFingerprint: string
  allowNativeMemories: boolean | 'read_only'
  hasKnowledgeMcp: boolean
  hasTboatMcp: boolean
  hasBrowserMcp: boolean
  hasComputerMcp: boolean
  hasWorkbenchMcp: boolean
  hasSubagentMcp: boolean
  envFingerprint: string
  lastUsedAt: number
  initializing: boolean
  onEvent?: (event: AgentStreamEvent) => void
  activeTurn: ActiveTurnState | null
  pendingApprovals: Map<string, PendingApproval>
  pendingQuestions: Map<string, PendingAskQuestion>
  deniedForkThreadIds: Set<string>
  subagentThreads: Map<string, CodexSubagentState>
}

// Codex can repeat a cumulative snapshot several times during one turn. Use the
// difference of its counters, never a sum of snapshots or the context percentage.
function usageDelta(end?: TokenUsage | null, start?: TokenUsage | null): TokenUsage | null {
  if (!end || !start || end.totalTokens < start.totalTokens) return null
  const delta = (a: number | null, b: number | null) =>
    a !== null && b !== null && a >= b ? a - b : null
  return {
    inputTokens: delta(end.inputTokens, start.inputTokens),
    outputTokens: delta(end.outputTokens, start.outputTokens),
    cachedTokens: delta(end.cachedTokens, start.cachedTokens),
    reasoningTokens: delta(end.reasoningTokens, start.reasoningTokens),
    totalTokens: end.totalTokens - start.totalTokens
  }
}

async function envFingerprintOf(
  bin: string,
  extraEnv: Record<string, string>,
  codexHomeDir?: string | null,
  accountKey?: string | null
): Promise<string> {
  // npm and package managers can replace the file behind an unchanged CLI path.
  // stat follows symlinks. Reuse an existing process only for the same installation.
  const file = path.isAbsolute(bin) ? await stat(bin).catch(() => null) : null
  const installation = file ? `${file.dev}:${file.ino}:${file.mtimeMs}:${file.size}` : ''
  const sorted = Object.entries(extraEnv)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\0')
  return `${bin}\0${installation}\0${codexHomeDir ?? ''}\0${accountKey ?? ''}\0${sorted}`
}

function deriveBoardMcpUrl(mcpUrl: string): string {
  const trimmed = mcpUrl.trim().replace(/\/+$/, '')
  if (/\/mcp\/board$/i.test(trimmed)) return trimmed
  if (/\/mcp(?:\/[a-z0-9_-]+)?$/i.test(trimmed)) {
    return trimmed.replace(/\/mcp(?:\/[a-z0-9_-]+)?$/i, '/mcp/board')
  }
  return `${trimmed}/mcp/board`
}

function deriveServerKnowledgeMcpUrl(mcpUrl: string, kind: 'memory' | 'skill'): string {
  const trimmed = mcpUrl.trim().replace(/\/+$/, '')
  if (/\/mcp(?:\/[a-z0-9_-]+)?$/i.test(trimmed)) {
    return trimmed.replace(/\/mcp(?:\/[a-z0-9_-]+)?$/i, `/mcp/${kind}`)
  }
  return `${trimmed}/mcp/${kind}`
}

function runtimeFingerprintOf(
  mcpEnv: TboatMcpEnv | null,
  envFingerprint: string,
  browserMcp?: BrowserMcpConfig | null,
  workbenchMcp?: WorkbenchMcpConfig | null,
  knowledgeMcp?: LocalKnowledgeMcpConfig | null,
  subagentMcp?: SubagentMcpConfig | null,
  computerMcp?: ComputerMcpConfig | null
): string {
  const mcpPart = mcpEnv ? `${mcpEnv.TBOAT_MCP_URL}|${mcpEnv.TBOAT_MCP_TOKEN}` : ''
  const knowledgePart = knowledgeMcp
    ? `${knowledgeMcp.memoryMcpUrl}|${knowledgeMcp.skillMcpUrl}|${knowledgeMcp.token}`
    : ''
  const browserPart = browserMcp ? `${browserMcp.mcpUrl}|${browserMcp.token}` : ''
  const computerPart = computerMcp
    ? `${computerMcp.mcpUrl}|${computerMcp.baseUrl}|${computerMcp.token}|${computerMcp.sessionId ?? ''}`
    : ''
  const workbenchPart = workbenchMcp ? `${workbenchMcp.mcpUrl}|${workbenchMcp.token}` : ''
  const subagentPart = subagentMcp
    ? `${subagentMcp.mcpUrl}|${createHash('sha256').update(subagentMcp.token).digest('hex').slice(0, 16)}`
    : ''
  return `${mcpPart}\x01${knowledgePart}\x01${browserPart}\x01${computerPart}\x01${workbenchPart}\x01${subagentPart}\x01${envFingerprint}`
}

const BROWSER_TOOL_ACTION_LABELS: Record<string, { en: string; zhCN: string; zhTW: string }> = {
  list_tabs: { en: 'List Tabs', zhCN: '查看标签页', zhTW: '檢視分頁' },
  tabs: { en: 'List Tabs', zhCN: '查看标签页', zhTW: '檢視分頁' },
  open_url: { en: 'Open URL', zhCN: '打开网页', zhTW: '開啟網頁' },
  open: { en: 'Open URL', zhCN: '打开网页', zhTW: '開啟網頁' },
  navigate: { en: 'Navigate', zhCN: '跳转页面', zhTW: '前往頁面' },
  goto: { en: 'Navigate', zhCN: '跳转页面', zhTW: '前往頁面' },
  back: { en: 'Go Back', zhCN: '后退', zhTW: '上一頁' },
  go_back: { en: 'Go Back', zhCN: '后退', zhTW: '上一頁' },
  forward: { en: 'Go Forward', zhCN: '前进', zhTW: '下一頁' },
  go_forward: { en: 'Go Forward', zhCN: '前进', zhTW: '下一頁' },
  reload: { en: 'Reload', zhCN: '刷新页面', zhTW: '重新整理' },
  snapshot: { en: 'Snapshot', zhCN: '页面快照', zhTW: '頁面快照' },
  screenshot: { en: 'Screenshot', zhCN: '截取页面', zhTW: '截取畫面' },
  click: { en: 'Click', zhCN: '点击元素', zhTW: '點擊元素' },
  fill: { en: 'Fill Input', zhCN: '填写输入', zhTW: '填寫輸入' },
  type: { en: 'Type Text', zhCN: '输入文本', zhTW: '輸入文字' },
  press: { en: 'Press Key', zhCN: '按键操作', zhTW: '按鍵操作' },
  select: { en: 'Select Option', zhCN: '选择选项', zhTW: '選擇選項' },
  hover: { en: 'Hover', zhCN: '悬停元素', zhTW: '懸停元素' },
  scroll: { en: 'Scroll', zhCN: '滚动页面', zhTW: '捲動頁面' },
  wait: { en: 'Wait', zhCN: '等待状态', zhTW: '等待狀態' },
  eval: { en: 'Evaluate JS', zhCN: '执行脚本', zhTW: '執行腳本' },
  evaluate: { en: 'Evaluate JS', zhCN: '执行脚本', zhTW: '執行腳本' },
  get_text: { en: 'Read Text', zhCN: '读取文本', zhTW: '讀取文字' },
  text: { en: 'Read Text', zhCN: '读取文本', zhTW: '讀取文字' },
  console: { en: 'Console Logs', zhCN: '控制台日志', zhTW: '主控台日誌' },
  console_logs: { en: 'Console Logs', zhCN: '控制台日志', zhTW: '主控台日誌' },
  network: { en: 'Network Logs', zhCN: '网络请求', zhTW: '網路請求' },
  network_logs: { en: 'Network Logs', zhCN: '网络请求', zhTW: '網路請求' },
  close_tab: { en: 'Close Tab', zhCN: '关闭标签页', zhTW: '關閉分頁' },
  activate_tab: { en: 'Switch Tab', zhCN: '切换标签页', zhTW: '切換分頁' },
  create_tab: { en: 'New Tab', zhCN: '新建标签页', zhTW: '新增分頁' }
}

function formatBrowserMcpTitle(rawDetail?: string): string | null {
  if (!rawDetail) return null
  const trimmed = rawDetail.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  const isBrowserServer =
    /(?:^|[:./_\s-])tboat[-_]browser(?:$|[:./_\s-])/.test(lower) ||
    lower === 'tboat_browser' ||
    lower === 'tboat-browser'
  const toolMatch = /(?:^|[:./\s]|__)browser_([a-z0-9_]+)/i.exec(trimmed)
  if (!isBrowserServer && !toolMatch) return null

  const locale = getMainLocale()
  const prefix =
    locale === 'zh-CN' ? '内置浏览器' : locale === 'zh-TW' ? '內建瀏覽器' : 'Built-in Browser'
  let actionKey = toolMatch?.[1]?.toLowerCase() ?? ''
  if (!actionKey) {
    const afterServer = trimmed.replace(/^.*tboat[-_]browser(?:__|[.:/\s-]+)?/i, '').trim()
    actionKey = afterServer.replace(/^browser_/i, '').toLowerCase()
  }
  if (!actionKey) return prefix

  const known = BROWSER_TOOL_ACTION_LABELS[actionKey]
  const actionLabel = known
    ? locale === 'zh-CN'
      ? known.zhCN
      : locale === 'zh-TW'
        ? known.zhTW
        : known.en
    : actionKey
        .split(/[_-]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ')

  return `${prefix} · ${actionLabel}`
}

function resolveCodexMcpBlockName(item: Record<string, unknown>): string {
  const server = typeof item.server === 'string' ? item.server.trim() : ''
  const tool = typeof item.tool === 'string' ? item.tool.trim() : ''
  if (server && isComputerServerName(server)) {
    const canonical = resolveCanonicalComputerToolName(tool)
    if (canonical) return `mcp_tboat-computer_${canonical}`
  } else if (!server && tool) {
    const canonical = resolveCanonicalComputerToolName(tool)
    if (canonical) return `mcp_tboat-computer_${canonical}`
  }
  return 'mcpToolCall'
}

function formatComputerMcpTitle(rawDetail?: string): string | null {
  if (!rawDetail) return null
  const trimmed = rawDetail.trim()
  if (!trimmed) return null
  if (isComputerServerName(trimmed)) {
    return formatComputerToolTitle(null)
  }
  const canonical = resolveCanonicalComputerToolName(trimmed)
  if (canonical) {
    return formatComputerToolTitle(canonical)
  }
  const prefixed = parsePrefixedComputerMcpTool(trimmed)
  if (prefixed) {
    return formatComputerToolTitle(prefixed.canonicalName)
  }
  return null
}

const SUBAGENT_TOOL_ACTION_LABELS: Record<string, { en: string; zhCN: string; zhTW: string }> = {
  subagent_list_engines: {
    en: 'List Subagent Engines',
    zhCN: '查看可用子 Agent 引擎',
    zhTW: '檢視可用子 Agent 引擎'
  },
  subagent_spawn: { en: 'Spawn Subagent', zhCN: '启动子 Agent', zhTW: '啟動子 Agent' },
  subagent_list: { en: 'List Subagents', zhCN: '列出子 Agent', zhTW: '列出子 Agent' },
  subagent_status: {
    en: 'Check Subagent Status',
    zhCN: '查询子 Agent 状态',
    zhTW: '查詢子 Agent 狀態'
  },
  subagent_wait: {
    en: 'Wait for Subagents',
    zhCN: '等待子 Agent 完成',
    zhTW: '等待子 Agent 完成'
  },
  subagent_read: {
    en: 'Read Subagent Output',
    zhCN: '读取子 Agent 输出',
    zhTW: '讀取子 Agent 輸出'
  },
  subagent_send: { en: 'Message Subagent', zhCN: '发送子 Agent 消息', zhTW: '傳送子 Agent 訊息' },
  subagent_stop: { en: 'Stop Subagent', zhCN: '停止子 Agent', zhTW: '停止子 Agent' },
  subagent_reply: { en: 'Reply to Subagent', zhCN: '回复子 Agent', zhTW: '回覆子 Agent' },
  subagent_ask_parent: { en: 'Ask Parent Agent', zhCN: '向父 Agent 提问', zhTW: '向父 Agent 提問' },
  subagent_report_done: {
    en: 'Report Subagent Done',
    zhCN: '汇报子任务完成',
    zhTW: '回報子任務完成'
  },
  subagent_deny_approval: {
    en: 'Deny Subagent Approval',
    zhCN: '拒绝子 Agent 审批',
    zhTW: '拒絕子 Agent 審批'
  },
  subagent_approve_once: {
    en: 'Approve Subagent Once',
    zhCN: '批准子 Agent 审批',
    zhTW: '核准子 Agent 審批'
  },
  subagent_keep_open: {
    en: 'Keep Subagent Open',
    zhCN: '保留子 Agent 会话',
    zhTW: '保留子 Agent 工作階段'
  }
}

function formatSubagentMcpTitle(rawDetail?: string): string | null {
  if (!rawDetail) return null
  const trimmed = rawDetail.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  const isSubagentServer =
    /(?:^|[:./_\s-])tboat[-_]subagent(?:$|[:./_\s-])/.test(lower) ||
    lower === 'tboat_subagent' ||
    lower === 'tboat-subagent'
  const toolMatch = /(?:^|[:./\s]|__)(subagent_[a-z0-9_]+)/i.exec(trimmed)
  if (!isSubagentServer && !toolMatch) return null

  const locale = getMainLocale()
  const prefix = locale === 'zh-CN' || locale === 'zh-TW' ? '子 Agent' : 'Subagent'
  let toolKey = toolMatch?.[1]?.toLowerCase() ?? ''
  if (!toolKey) {
    const afterServer = trimmed.replace(/^.*tboat[-_]subagent(?:__|[.:/\s-]+)?/i, '').trim()
    if (afterServer) {
      toolKey = afterServer.toLowerCase().startsWith('subagent_')
        ? afterServer.toLowerCase()
        : `subagent_${afterServer.toLowerCase()}`
    }
  }
  if (!toolKey) return prefix

  const known = SUBAGENT_TOOL_ACTION_LABELS[toolKey]
  if (known) {
    return locale === 'zh-CN' ? known.zhCN : locale === 'zh-TW' ? known.zhTW : known.en
  }
  const actionLabel = toolKey
    .replace(/^subagent_/, '')
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
  return actionLabel ? `${prefix} · ${actionLabel}` : prefix
}

function isPathWithinDir(targetPath: string | undefined, cwd: string): boolean {
  if (!targetPath || !targetPath.trim() || !cwd || !cwd.trim()) return false
  const resolvedRoot = path.resolve(cwd)
  const resolvedTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedRoot, targetPath)
  const rel = path.relative(resolvedRoot, resolvedTarget)
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function requestsWriteOrNetworkPermissions(rawPermissions: unknown): boolean {
  if (!rawPermissions || typeof rawPermissions !== 'object') return false
  const perms = rawPermissions as Record<string, unknown>

  const net = perms.network
  if (net === true) return true
  if (net && typeof net === 'object') {
    const netObj = net as Record<string, unknown>
    if (netObj.enabled === true) return true
    if (netObj.enabled !== false && Object.keys(netObj).length > 0) return true
  }

  const fsPerm = perms.fileSystem ?? perms.filesystem
  if (fsPerm === true) return true
  if (fsPerm && typeof fsPerm === 'object') {
    const fsObj = fsPerm as Record<string, unknown>
    if (fsObj.write === true) return true
    if (typeof fsObj.write === 'string' && fsObj.write.trim().length > 0) return true
    if (Array.isArray(fsObj.write) && fsObj.write.length > 0) return true
    if (Array.isArray(fsObj.entries)) {
      for (const entry of fsObj.entries) {
        if (!entry || typeof entry !== 'object') continue
        const rec = entry as Record<string, unknown>
        if (rec.write === true) return true
        const mode = String(rec.access ?? rec.mode ?? rec.permission ?? '').toLowerCase()
        if (/(?:write|rw|modify|create|delete)/.test(mode)) return true
      }
    }
    const mode = String(fsObj.access ?? fsObj.mode ?? '').toLowerCase()
    if (/(?:write|rw|modify|create|delete)/.test(mode)) return true
  }

  return false
}

function formatCodexPermissionsSummary(rawPermissions: unknown): string | undefined {
  if (!rawPermissions || typeof rawPermissions !== 'object') return undefined
  const perms = rawPermissions as Record<string, unknown>
  const locale = getMainLocale()
  const isZhCN = locale === 'zh-CN'
  const isZhTW = locale === 'zh-TW'
  const parts: string[] = []

  const net = perms.network
  if (net === true || (net && typeof net === 'object' && (net as Record<string, unknown>).enabled !== false)) {
    const label = isZhCN ? '网络访问' : isZhTW ? '網路存取' : 'Network access'
    const domains =
      net && typeof net === 'object' && Array.isArray((net as Record<string, unknown>).allowedDomains)
        ? ((net as Record<string, unknown>).allowedDomains as unknown[])
            .filter((d): d is string => typeof d === 'string' && Boolean(d.trim()))
        : []
    parts.push(domains.length > 0 ? `${label}: ${domains.slice(0, 4).join(', ')}` : label)
  }

  const fsPerm = perms.fileSystem ?? perms.filesystem
  if (fsPerm && typeof fsPerm === 'object') {
    const fsObj = fsPerm as Record<string, unknown>
    const fmtPaths = (val: unknown): string | null => {
      if (val === true) return '*'
      if (typeof val === 'string' && val.trim()) return val.trim()
      if (Array.isArray(val)) {
        const items = val
          .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
          .map((v) => v.trim())
        if (items.length === 0) return null
        return items.length > 3 ? `${items.slice(0, 3).join(', ')} (+${items.length - 3})` : items.join(', ')
      }
      return null
    }
    const writePaths = fmtPaths(fsObj.write)
    if (writePaths) {
      const label = isZhCN ? '写入文件' : isZhTW ? '寫入檔案' : 'File write'
      parts.push(`${label}: ${writePaths}`)
    }
    const readPaths = fmtPaths(fsObj.read)
    if (readPaths) {
      const label = isZhCN ? '读取文件' : isZhTW ? '讀取檔案' : 'File read'
      parts.push(`${label}: ${readPaths}`)
    }
    if (Array.isArray(fsObj.entries) && fsObj.entries.length > 0) {
      const entryLabels = fsObj.entries
        .slice(0, 3)
        .map((e) => {
          if (typeof e === 'string') return e
          if (!e || typeof e !== 'object') return ''
          const rec = e as Record<string, unknown>
          const target = typeof rec.path === 'string' ? rec.path : typeof rec.root === 'string' ? rec.root : ''
          const access = typeof rec.access === 'string' ? rec.access : typeof rec.mode === 'string' ? rec.mode : ''
          return [access, target].filter(Boolean).join(' ')
        })
        .filter(Boolean)
      if (entryLabels.length > 0) {
        const label = isZhCN ? '文件权限' : isZhTW ? '檔案權限' : 'Filesystem'
        parts.push(`${label}: ${entryLabels.join(', ')}`)
      }
    }
  }

  for (const [key, value] of Object.entries(perms)) {
    if (key === 'network' || key === 'fileSystem' || key === 'filesystem') continue
    if (!value) continue
    try {
      const serialized = typeof value === 'string' ? value : JSON.stringify(value)
      if (serialized && serialized !== '{}' && serialized !== 'false') {
        const snippet = serialized.length > 80 ? `${serialized.slice(0, 80)}…` : serialized
        parts.push(`${key}: ${snippet}`)
      }
    } catch {
      parts.push(key)
    }
  }

  if (parts.length > 0) return parts.join(' · ')
  try {
    const raw = JSON.stringify(perms)
    if (raw && raw !== '{}') return raw.length > 180 ? `${raw.slice(0, 180)}…` : raw
  } catch {
    // ignore
  }
  return undefined
}

function countDiffLines(diff?: string): { additions: number; deletions: number } {
  if (!diff) return { additions: 0, deletions: 0 }
  let additions = 0
  let deletions = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

function normalizeChangeKind(raw: unknown): 'added' | 'modified' | 'deleted' {
  const value = typeof raw === 'object' && raw ? (raw as { type?: string }).type : raw
  const s = String(value ?? '').toLowerCase()
  if (s.includes('add') || s.includes('create') || s === 'new') return 'added'
  if (s.includes('del') || s.includes('remove')) return 'deleted'
  return 'modified'
}

export function formatMcpToolOutput(raw: unknown, isError: boolean): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? raw : undefined
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    if (isError && typeof obj.message === 'string' && obj.message.trim()) {
      const code =
        typeof obj.code === 'string' || typeof obj.code === 'number'
          ? `[${String(obj.code)}] `
          : ''
      return `${code}${obj.message.trim()}`
    }
    if (!isError && Array.isArray(obj.content)) {
      const parts: string[] = []
      for (const entry of obj.content) {
        if (!entry || typeof entry !== 'object') continue
        const rec = entry as Record<string, unknown>
        if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
          parts.push(rec.text.trim())
        } else if (rec.type === 'image') {
          const mime = typeof rec.mimeType === 'string' ? rec.mimeType : 'image'
          parts.push(`[image: ${mime}]`)
        } else if (rec.type === 'resource' && rec.resource && typeof rec.resource === 'object') {
          const res = rec.resource as Record<string, unknown>
          if (typeof res.text === 'string' && res.text.trim()) parts.push(res.text.trim())
          else if (typeof res.uri === 'string') parts.push(`[resource: ${res.uri}]`)
        }
      }
      if (parts.length > 0) return parts.join('\n\n')
    }
  }
  try {
    return JSON.stringify(raw, null, 2)
  } catch {
    return String(raw)
  }
}

export function formatToolTitle(kind: string, detail?: string): string {
  const short = detail ? (detail.length > 72 ? `${detail.slice(0, 72)}…` : detail) : ''
  switch (kind) {
    case 'commandExecution':
      return short
        ? tMain('adapter.tool.runCommand', { detail: short })
        : tMain('adapter.tool.runCommandPlain')
    case 'fileChange':
      return short
        ? tMain('adapter.tool.editFile', { detail: short })
        : tMain('adapter.tool.editFilePlain')
    case 'mcpToolCall': {
      const browserTitle = formatBrowserMcpTitle(detail)
      if (browserTitle) return browserTitle
      const computerTitle = formatComputerMcpTitle(detail)
      if (computerTitle) return computerTitle
      const subagentTitle = formatSubagentMcpTitle(detail)
      if (subagentTitle) return subagentTitle
      return short
        ? tMain('adapter.tool.teamSkillMcp', { detail: short })
        : tMain('adapter.tool.teamSkillMcpPlain')
    }
    case 'webSearch':
      return short
        ? tMain('adapter.tool.webSearch', { detail: short })
        : tMain('adapter.tool.webSearchPlain')
    default:
      return short
        ? tMain('adapter.tool.generic', { detail: short })
        : tMain('adapter.tool.genericPlain')
  }
}

function resolveAbsPath(targetPath: string, cwd: string): string {
  return path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(cwd, targetPath)
}

function stripLeadingCommandPrefix(text: string, commandName: string): string {
  const trimmed = text.trim()
  const escaped = commandName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = trimmed.match(new RegExp(`^/${escaped}(?:\\s+([\\s\\S]*))?$`))
  return match ? (match[1] ?? '').trim() : trimmed
}

function isCodexNativeMentionUri(targetPath: string): boolean {
  return /^(?:plugin|app|mcp):\/\//i.test(targetPath)
}

export function buildCodexInput(
  cwd: string,
  text: string,
  attachments?: LocalAttachment[],
  skills?: PromptSkillRef[],
  mentions?: PromptMentionRef[],
  nativeCommand?: PromptNativeCommandRef
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = []
  const textContextLines: string[] = []
  const attachedFileLines: string[] = []
  const seenSkills = new Set<string>()
  const seenMentions = new Set<string>()
  const seenImages = new Set<string>()
  const seenAttachedFiles = new Set<string>()

  const pushSkill = (rawSlug: string, rawPath?: string, fallbackLabel?: string): void => {
    const exactName = rawSlug.replace(/^\/+/, '').trim()
    const trimmedPath = rawPath?.trim()
    if (exactName && trimmedPath) {
      const absPath = resolveAbsPath(trimmedPath, cwd)
      const key = `${exactName}|${absPath}`
      if (seenSkills.has(key)) return
      seenSkills.add(key)
      input.push({ type: 'skill', name: exactName, path: absPath })
      return
    }
    if (exactName || fallbackLabel) {
      textContextLines.push(`- [Skill] ${fallbackLabel || exactName}`)
    }
  }

  const pushMention = (name: string, targetPath: string): void => {
    const key = `${name}|${targetPath}`
    if (seenMentions.has(key)) return
    seenMentions.add(key)
    input.push({ type: 'mention', name, path: targetPath })
  }

  // 1. Skills (exact Codex skill slug/name + absolute path!)
  for (const skill of skills ?? []) {
    pushSkill(skill.slug || skill.name, skill.path, skill.name)
  }

  // 2. Mentions -> native Codex skill/mention inputs for plugin/app/mcp; local files/folders & thread/memory in text context
  //    (Codex app-server `mention` only resolves connector/plugin URIs and drops local filesystem paths from the model prompt.)
  for (const m of mentions ?? []) {
    if (m.kind === 'skill') {
      const exactSlug = (m.id || m.label).replace(/^\/+/, '').trim()
      pushSkill(exactSlug, m.path, m.label)
    } else if ((m.kind === 'file' || m.kind === 'folder') && m.path?.trim()) {
      const absPath = resolveAbsPath(m.path.trim(), cwd)
      const tag = m.kind === 'folder' ? tMain('adapter.prompt.folderTag') : tMain('adapter.prompt.fileTag')
      textContextLines.push(`- [${tag}] ${m.label || path.basename(absPath)}: ${absPath}`)
    } else if (m.kind === 'plugin') {
      const uri = m.uri?.trim() || (m.id ? `plugin://${m.id}` : m.path?.trim())
      if (uri) pushMention(m.label || m.id, uri)
    } else if (m.kind === 'app') {
      const uri = m.uri?.trim() || (m.id ? `app://${m.id}` : m.path?.trim())
      if (uri) pushMention(m.label || m.id, uri)
    } else if (m.kind === 'mcp') {
      const uri = m.uri?.trim() || m.path?.trim() || m.id
      if (uri) pushMention(m.label || m.id, uri)
    } else if (m.kind === 'thread') {
      textContextLines.push(
        `- [${tMain('adapter.prompt.threadTag')}] ${m.label}${m.content ? `\n${m.content}` : ''}`
      )
    } else if (m.kind === 'memory') {
      textContextLines.push(
        `- [${tMain('adapter.prompt.memoryTag')}] ${m.label}${m.content ? `\n${m.content}` : ''}`
      )
    } else if (m.path?.trim()) {
      const rawPath = m.path.trim()
      if (isCodexNativeMentionUri(rawPath)) {
        pushMention(m.label || m.id, rawPath)
      } else {
        const absPath = resolveAbsPath(rawPath, cwd)
        textContextLines.push(`- [${m.kind}] ${m.label || m.id || path.basename(absPath)}: ${absPath}`)
      }
    }
  }

  // 3. Attachments -> localImage for vision-supported raster images, explicit text file notes for other local files
  for (const att of attachments ?? []) {
    const rawPath = att.path?.trim()
    if (!rawPath) continue
    const absPath = resolveAbsPath(rawPath, cwd)
    if (isVisionImageAttachment(att)) {
      if (!seenImages.has(absPath)) {
        seenImages.add(absPath)
        input.push({ type: 'localImage', path: absPath })
      }
    } else if (!seenAttachedFiles.has(absPath)) {
      seenAttachedFiles.add(absPath)
      const label = att.name?.trim() || path.basename(absPath)
      attachedFileLines.push(`- ${label}: ${absPath}`)
    }
  }

  const baseText =
    nativeCommand?.name === 'plan' ? stripLeadingCommandPrefix(text, 'plan') : text
  const sections: string[] = []
  if (baseText) sections.push(baseText)
  if (textContextLines.length > 0) {
    sections.push(`${tMain('adapter.prompt.referencedContext')}\n${textContextLines.join('\n')}`)
  }
  if (attachedFileLines.length > 0) {
    sections.push(`${tMain('adapter.prompt.attachedFiles')}\n${attachedFileLines.join('\n')}`)
  }
  const fullText = sections.join('\n\n')

  input.push({ type: 'text', text: fullText, text_elements: [] })
  return input
}

function parseCodexSkillsPayload(raw: unknown): AvailableSkillItem[] {
  const obj = (raw ?? {}) as { data?: Array<{ skills?: Array<Record<string, unknown>> }> }
  const data = Array.isArray(obj.data) ? obj.data : []
  const bySlug = new Map<string, AvailableSkillItem>()

  for (const bucket of data) {
    const list = Array.isArray(bucket?.skills) ? bucket.skills : []
    for (const sk of list) {
      if (sk.enabled === false) continue
      const slug = typeof sk.name === 'string' ? sk.name.trim() : ''
      if (!slug || bySlug.has(slug)) continue
      const description =
        typeof sk.description === 'string' && sk.description.trim()
          ? sk.description.trim()
          : 'Codex Skill'
      const skillPath = typeof sk.path === 'string' ? sk.path.trim() : ''
      const scope = typeof sk.scope === 'string' && sk.scope.trim() ? sk.scope.trim() : undefined
      const pluginId =
        typeof sk.pluginId === 'string' && sk.pluginId.trim() ? sk.pluginId.trim() : undefined

      bySlug.set(slug, {
        slug,
        name: slug,
        description,
        path: skillPath,
        source: 'local',
        scope,
        pluginId,
        agentType: 'codex'
      })
    }
  }

  return Array.from(bySlug.values())
}

function parseCodexPluginsPayload(raw: unknown): AgentNativePlugin[] {
  const obj = (raw ?? {}) as {
    marketplaces?: Array<{ plugins?: Array<Record<string, unknown>> }>
  }
  const marketplaces = Array.isArray(obj.marketplaces) ? obj.marketplaces : []
  const byId = new Map<string, AgentNativePlugin>()

  for (const mp of marketplaces) {
    const list = Array.isArray(mp?.plugins) ? mp.plugins : []
    for (const p of list) {
      const id = typeof p.id === 'string' ? p.id.trim() : ''
      if (!id || byId.has(id)) continue
      const installed = p.installed !== false
      const enabled = p.enabled !== false
      if (!installed) continue

      const iface =
        p.interface && typeof p.interface === 'object'
          ? (p.interface as Record<string, unknown>)
          : undefined
      const source =
        p.source && typeof p.source === 'object'
          ? (p.source as Record<string, unknown>)
          : undefined
      const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : id
      const displayName =
        typeof iface?.displayName === 'string' && iface.displayName.trim()
          ? iface.displayName.trim()
          : name
      const description =
        (typeof iface?.shortDescription === 'string' && iface.shortDescription.trim()) ||
        (typeof iface?.longDescription === 'string' && iface.longDescription.trim()) ||
        ''
      const category =
        typeof iface?.category === 'string' && iface.category.trim()
          ? iface.category.trim()
          : undefined
      const sourcePath =
        typeof source?.path === 'string' && source.path.trim() ? source.path.trim() : undefined

      byId.set(id, {
        id,
        name,
        displayName,
        description,
        installed,
        enabled,
        category,
        path: sourcePath,
        uri: `plugin://${id}`
      })
    }
  }

  return Array.from(byId.values())
}

function parseCodexAppsPayload(raw: unknown): AgentNativeApp[] {
  const obj = (raw ?? {}) as { apps?: Array<Record<string, unknown>> }
  const list = Array.isArray(obj.apps) ? obj.apps : []
  const byId = new Map<string, AgentNativeApp>()

  for (const a of list) {
    const id = typeof a.id === 'string' ? a.id.trim() : ''
    if (!id || byId.has(id)) continue
    const enabled = a.enabled !== false
    const callable = a.callable !== false
    if (!enabled || !callable) continue
    const name =
      (typeof a.runtimeName === 'string' && a.runtimeName.trim()) ||
      (typeof a.name === 'string' && a.name.trim()) ||
      id
    const description =
      typeof a.description === 'string' && a.description.trim() ? a.description.trim() : undefined

    byId.set(id, {
      id,
      name,
      description,
      enabled,
      callable,
      uri: `app://${id}`
    })
  }

  return Array.from(byId.values())
}

function parseCodexMcpPayload(raw: unknown): AgentMcpServer[] {
  const obj = (raw ?? {}) as { data?: Array<Record<string, unknown>> }
  const list = Array.isArray(obj.data) ? obj.data : []
  const servers: AgentMcpServer[] = []

  for (const s of list) {
    const name = typeof s.name === 'string' ? s.name.trim() : ''
    if (!name) continue
    const authStatus =
      typeof s.authStatus === 'string' && s.authStatus.trim() ? s.authStatus.trim() : undefined
    const toolsCount = Array.isArray(s.tools)
      ? s.tools.length
      : s.tools && typeof s.tools === 'object'
        ? Object.keys(s.tools as Record<string, unknown>).length
        : 0
    const rawResources = Array.isArray(s.resources)
      ? (s.resources as Array<Record<string, unknown>>)
      : []
    const resources = rawResources
      .filter((r) => typeof r.uri === 'string' && r.uri.trim())
      .map((r) => ({
        uri: String(r.uri).trim(),
        name:
          (typeof r.name === 'string' && r.name.trim()) ||
          String(r.uri).trim(),
        description:
          typeof r.description === 'string' && r.description.trim()
            ? r.description.trim()
            : undefined
      }))

    servers.push({
      name,
      authStatus,
      toolsCount,
      resourcesCount: resources.length,
      ...(resources.length > 0 ? { resources } : {})
    })
  }

  return servers
}

async function readCodexModelCatalog(client: JsonRpcStdioClient): Promise<AgentModelCatalog> {
  const data: Array<Record<string, unknown>> = []
  const cursors = new Set<string>()
  let cursor: string | null = null
  do {
    const page: { data: Array<Record<string, unknown>>; nextCursor?: string | null } =
      await client.request('model/list', cursor ? { cursor } : {}, 15_000)
    if (!Array.isArray(page?.data)) throw new Error(tMain('adapter.error.codexModelCatalog'))
    data.push(...page.data)
    cursor = page.nextCursor ?? null
    if (cursor !== null) {
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) {
        throw new Error(tMain('adapter.error.codexModelCatalog'))
      }
      cursors.add(cursor)
    }
  } while (cursor !== null)

  const models: ModelOption[] = []
  let defaultModelId: string | null = null

  for (const item of data) {
    if (item.hidden === true) continue
    const id = typeof item.id === 'string' ? item.id : ''
    if (!id) continue
    const displayName =
      typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName.trim() : id
    const description =
      typeof item.description === 'string' && item.description.trim()
        ? item.description.trim()
        : undefined
    const isDefault = Boolean(item.isDefault)
    if (isDefault && !defaultModelId) defaultModelId = id

    const rawEfforts = Array.isArray(item.supportedReasoningEfforts)
      ? (item.supportedReasoningEfforts as Array<{ reasoningEffort?: string } | string>)
      : []
    const efforts: ReasoningEffort[] = []
    for (const e of rawEfforts) {
      const val = typeof e === 'string' ? e : e?.reasoningEffort
      if (val && VALID_EFFORTS.has(val as ReasoningEffort)) {
        efforts.push(val as ReasoningEffort)
      }
    }

    const rawDefaultEffort =
      typeof item.defaultReasoningEffort === 'string' &&
      VALID_EFFORTS.has(item.defaultReasoningEffort as ReasoningEffort)
        ? (item.defaultReasoningEffort as ReasoningEffort)
        : (efforts[0] ?? null)

    const tiers = Array.isArray(item.serviceTiers)
      ? (item.serviceTiers as Array<{ id?: string }>)
      : []
    const supportsFastTier = tiers.some((t) => t?.id === 'priority')

    const rawContextWindow = Number(
      item.contextWindow ?? item.modelContextWindow ?? item.maxContextTokens ?? 0
    )
    const contextWindow = Number.isFinite(rawContextWindow) && rawContextWindow > 0 ? rawContextWindow : undefined

    models.push({
      id,
      displayName,
      description,
      isDefault,
      efforts,
      defaultEffort: rawDefaultEffort,
      supportsFastTier,
      ...(contextWindow ? { contextWindow } : {})
    })
  }

  if (!models.length) throw new Error(tMain('adapter.error.codexModelCatalog'))
  if (!defaultModelId) defaultModelId = models[0]!.id

  return {
    agentType: 'codex',
    models,
    defaultModelId,
    fetchedAt: new Date().toISOString()
  }
}

export class CodexAppServerAdapter implements AgentAdapter {
  public readonly kind = 'codex' as const
  private readonly runtimes = new Map<string, CodexSessionRuntime>()
  private readonly pendingSkillReloads = new WeakMap<JsonRpcStdioClient, { cwd: string }>()
  private readonly inFlightProbes = new Map<string, InFlightCodexProbe>()
  private readonly idleTtlMs: number
  private readonly idleSweepIntervalMs: number
  private readonly maxRuntimes: number
  private readonly subagentReconcileRpcTimeoutMs: number
  private readonly staleSubagentTimeoutMs: number
  private idleSweepTimer: NodeJS.Timeout | null = null
  private cachedCatalog: AgentModelCatalog | null = null
  private rateLimitsListener: ((payload: Record<string, unknown>) => void) | null = null

  public setRateLimitsListener(
    listener: ((payload: Record<string, unknown>) => void) | null
  ): void {
    this.rateLimitsListener = listener
  }

  private readonly resolveCodexAuthSourcePath?: () => string | null
  private readonly resolveCodexAccountKey?: () => string

  constructor(
    private readonly getSettings?: () => AppSettings,
    private readonly resolveDetectedBinary?: () => string | null,
    private readonly resolveActiveRuntimeIsolation?: () => AgentRuntimeIsolation | null,
    options?: CodexAdapterOptions
  ) {
    this.idleTtlMs = Math.max(1_000, options?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS)
    this.idleSweepIntervalMs = Math.max(
      250,
      options?.idleSweepIntervalMs ?? Math.min(this.idleTtlMs, DEFAULT_IDLE_SWEEP_INTERVAL_MS)
    )
    this.maxRuntimes = Math.max(1, options?.maxRuntimes ?? DEFAULT_MAX_RUNTIMES)
    this.subagentReconcileRpcTimeoutMs = Math.max(
      MIN_SUBAGENT_RECONCILE_RPC_TIMEOUT_MS,
      options?.subagentReconcileRpcTimeoutMs ?? DEFAULT_SUBAGENT_RECONCILE_RPC_TIMEOUT_MS
    )
    this.staleSubagentTimeoutMs = Math.max(
      MIN_STALE_SUBAGENT_TIMEOUT_MS,
      options?.staleSubagentTimeoutMs ?? Math.min(this.idleTtlMs, DEFAULT_STALE_SUBAGENT_TIMEOUT_MS)
    )
    this.resolveCodexAuthSourcePath = options?.resolveCodexAuthSourcePath
    this.resolveCodexAccountKey = options?.resolveCodexAccountKey
  }

  private hasActiveSubagents(rt: CodexSessionRuntime): boolean {
    if (!rt.subagentThreads || rt.subagentThreads.size === 0) return false
    for (const child of rt.subagentThreads.values()) {
      if (isSubagentActive(child)) return true
    }
    return false
  }

  private isRuntimeIdle(rt: CodexSessionRuntime): boolean {
    return (
      !rt.initializing &&
      rt.activeTurn === null &&
      rt.pendingApprovals.size === 0 &&
      rt.pendingQuestions.size === 0 &&
      !this.hasActiveSubagents(rt)
    )
  }

  public isBusy(): boolean {
    if (this.inFlightProbes.size > 0) return true
    for (const runtime of this.runtimes.values()) {
      if (!this.isRuntimeIdle(runtime)) return true
    }
    return false
  }

  private ensureIdleSweepTimer(): void {
    if (this.idleSweepTimer || this.runtimes.size === 0) return
    this.idleSweepTimer = setInterval(() => {
      void this.sweepIdleRuntimes().catch(() => undefined)
    }, this.idleSweepIntervalMs)
    this.idleSweepTimer.unref?.()
  }

  private stopIdleSweepTimer(): void {
    if (!this.idleSweepTimer) return
    clearInterval(this.idleSweepTimer)
    this.idleSweepTimer = null
  }

  public async sweepIdleRuntimes(nowMs = Date.now()): Promise<string[]> {
    const evicted: string[] = []
    for (const [sessionId, rt] of Array.from(this.runtimes.entries())) {
      if (
        !rt.initializing &&
        rt.activeTurn === null &&
        rt.pendingApprovals.size === 0 &&
        rt.pendingQuestions.size === 0 &&
        this.hasActiveSubagents(rt)
      ) {
        await this.reconcileSubagentsAfterParentTurn(rt, {
          nowMs,
          allowStaleTimeoutFallback: true
        })
      }
      if (!this.isRuntimeIdle(rt)) continue
      if (!rt.client.isAlive || nowMs - rt.lastUsedAt >= this.idleTtlMs) {
        evicted.push(sessionId)
      }
    }
    if (evicted.length > 0) {
      await Promise.allSettled(evicted.map((id) => this.closeSession(id)))
    }
    if (this.runtimes.size === 0) {
      this.stopIdleSweepTimer()
    }
    return evicted
  }

  private async evictOverflowIdleRuntimes(excludeSessionId: string): Promise<void> {
    const excess = this.runtimes.size - (this.maxRuntimes - 1)
    if (excess <= 0) return
    const candidates = Array.from(this.runtimes.values())
      .filter((rt) => rt.sessionId !== excludeSessionId && this.isRuntimeIdle(rt))
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)
      .slice(0, excess)
    if (candidates.length > 0) {
      await Promise.allSettled(candidates.map((rt) => this.closeSession(rt.sessionId)))
    }
  }

  private resolveBinary(): string {
    const rawOverride = this.getSettings?.().agentBinaryOverrides?.codex?.trim()
    if (rawOverride) {
      return rawOverride.startsWith('~/') ? path.join(os.homedir(), rawOverride.slice(2)) : rawOverride
    }
    return this.resolveDetectedBinary?.() || 'codex'
  }

  private resolveExtraEnv(): Record<string, string> {
    return this.getSettings?.().agentExtraEnv ?? {}
  }

  private resolveCodexHomeDir(
    isolation?: AgentRuntimeIsolation | null,
    options?: { allowPersonal?: boolean }
  ): string {
    const chosen = isolation ?? this.resolveActiveRuntimeIsolation?.() ?? null
    if (options?.allowPersonal === false) {
      const shared = chosen?.sharedCodexHomeDir?.trim()
      if (shared) return path.resolve(shared)
      const base = chosen?.codexHomeDir?.trim()
      if (base) return path.resolve(path.dirname(path.resolve(base)), 'shared-home')
    }
    const home = chosen?.codexHomeDir?.trim()
    return home ? path.resolve(home) : getStandaloneCodexHome()
  }

  private resolveAccountKey(): string {
    return this.resolveCodexAccountKey?.() ?? 'signed-out'
  }

  private async getAnyAliveClient(
    isolation?: AgentRuntimeIsolation | null
  ): Promise<JsonRpcStdioClient | null> {
    if (!this.runtimes.size) return null
    const codexHomeDir = this.resolveCodexHomeDir(isolation)
    const desiredEnvFp = await envFingerprintOf(
      this.resolveBinary(),
      this.resolveExtraEnv(),
      codexHomeDir,
      this.resolveAccountKey()
    )
    for (const rt of this.runtimes.values()) {
      if (rt.client.isAlive && rt.envFingerprint === desiredEnvFp) {
        rt.lastUsedAt = Date.now()
        return rt.client
      }
    }
    return null
  }

  private async spawnProbeClient(
    cwd: string,
    bin: string,
    extraEnv: Record<string, string>,
    codexHomeDir: string
  ): Promise<JsonRpcStdioClient> {
    await prepareIsolatedCodexHome(codexHomeDir, undefined, {
      sourceAuthFilePath: this.resolveCodexAuthSourcePath?.() ?? null
    })
    const probe = new JsonRpcStdioClient({
      command: bin,
      args: appServerArgs(codexHomeDir),
      cwd,
      env: buildAugmentedEnv({
        ...extraEnv,
        CODEX_HOME: codexHomeDir
      }),
      onNotification: () => undefined
    })
    try {
      await probe.request(
        'initialize',
        {
          clientInfo: { name: 'tboat', title: 'TBoat', version: '0.1.0' },
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
            mcpServerOpenaiFormElicitation: false
          }
        },
        15_000
      )
      probe.notify('initialized')
      return probe
    } catch (err) {
      await probe.dispose().catch(() => undefined)
      throw err
    }
  }

  private async withSharedProbeClient<T>(
    cwd: string,
    fn: (client: JsonRpcStdioClient) => Promise<T>,
    isolation?: AgentRuntimeIsolation | null,
    fresh = false
  ): Promise<T> {
    const bin = this.resolveBinary()
    const extraEnv = this.resolveExtraEnv()
    const codexHomeDir = this.resolveCodexHomeDir(isolation)
    const envFp = await envFingerprintOf(bin, extraEnv, codexHomeDir, this.resolveAccountKey())

    let entry = fresh ? undefined : this.inFlightProbes.get(envFp)
    if (!entry || entry.refCount <= 0 || (entry.client && !entry.client.isAlive)) {
      const nextEntry: InFlightCodexProbe = {
        envFingerprint: envFp,
        client: null,
        refCount: 0,
        clientPromise: Promise.resolve(null as unknown as JsonRpcStdioClient)
      }
      nextEntry.clientPromise = this.spawnProbeClient(cwd, bin, extraEnv, codexHomeDir)
        .then((client) => {
          nextEntry.client = client
          return client
        })
        .catch((err) => {
          if (this.inFlightProbes.get(envFp) === nextEntry) {
            this.inFlightProbes.delete(envFp)
          }
          throw err
        })
      this.inFlightProbes.set(envFp, nextEntry)
      entry = nextEntry
    }

    entry.refCount += 1
    let client: JsonRpcStdioClient | null = null
    try {
      client = await entry.clientPromise
      return await fn(client)
    } finally {
      entry.refCount -= 1
      if (entry.refCount <= 0) {
        if (this.inFlightProbes.get(envFp) === entry) {
          this.inFlightProbes.delete(envFp)
        }
        const toDispose = client ?? entry.client
        entry.client = null
        if (toDispose) {
          await toDispose.dispose().catch(() => undefined)
        }
      }
    }
  }

  /** Older TBoat sessions kept the native turn IDs but omitted image items. */
  public async restoreGeneratedImages(messages: LocalMessage[], isolation: AgentRuntimeIsolation): Promise<boolean> {
    const threads = new Map<string, Map<string, LocalMessage>>()
    for (const msg of messages) {
      if (msg.role !== 'assistant' || !msg.nativeThreadId || !msg.nativeTurnId) continue
      const turns = threads.get(msg.nativeThreadId) ?? new Map<string, LocalMessage>()
      turns.set(msg.nativeTurnId, msg)
      threads.set(msg.nativeThreadId, turns)
    }
    let changed = false
    for (const [threadId, turns] of threads) {
      const dir = path.join(isolation.codexHomeDir, 'generated_images', threadId)
      const files = await readdir(dir).catch(() => [])
      const missing = new Set(files.filter(f => f.endsWith('.png')).map(f => path.join(dir, f)))
      for (const msg of turns.values()) {
        for (const b of msg.blocks) if (b.type === 'generated_image' && b.path) missing.delete(b.path)
      }
      if (!missing.size) continue

      // The directory tells us whether to read history. Only Codex knows which reply owns each image.
      const restore = async (client: JsonRpcStdioClient) => {
        let cursor: string | null = null
        let previousId: string | undefined
        do {
          const page: { data: { turnId: string; item: CodexImageItem }[]; nextCursor: string | null } =
            await client.request('thread/items/list', { threadId, cursor, sortDirection: 'asc' })
          for (const { turnId, item } of page.data) {
            const msg = turns.get(turnId)
            if (msg && item.type === 'imageGeneration' &&
                item.status === 'completed' && item.savedPath && missing.delete(item.savedPath)) {
              const block = generatedImageBlock(item, false)
              const existing = msg.blocks.findIndex(b => b.id === item.id)
              if (existing >= 0) msg.blocks[existing] = block
              else {
                const after = msg.blocks.findIndex(b => b.id === previousId)
                msg.blocks.splice(after + 1, 0, block)
              }
              changed = true
            }
            if (msg?.blocks.some(b => b.id === item.id)) previousId = item.id
          }
          cursor = page.nextCursor
        } while (cursor && missing.size)
      }
      const live = await this.getAnyAliveClient(isolation)
      if (live) await restore(live)
      else await this.withSharedProbeClient(isolation.codexHomeDir, restore, isolation)
    }
    return changed
  }

  public async readRateLimits(
    cwd?: string,
    isolation?: AgentRuntimeIsolation | null
  ): Promise<CodexRateLimitsRpcResult> {
    const fetchFromClient = async (
      client: JsonRpcStdioClient
    ): Promise<CodexRateLimitsRpcResult> => {
      const [accountRes, rateLimitsRes] = await Promise.allSettled([
        client.request('account/read', {}, 10_000),
        client.request('account/rateLimits/read', {}, 10_000)
      ])
      const account =
        accountRes.status === 'fulfilled' &&
        accountRes.value &&
        typeof accountRes.value === 'object'
          ? (accountRes.value as Record<string, unknown>)
          : null
      const rateLimits =
        rateLimitsRes.status === 'fulfilled' &&
        rateLimitsRes.value &&
        typeof rateLimitsRes.value === 'object'
          ? (rateLimitsRes.value as Record<string, unknown>)
          : null

      if (!account && !rateLimits) {
        const err =
          rateLimitsRes.status === 'rejected'
            ? rateLimitsRes.reason
            : accountRes.status === 'rejected'
              ? accountRes.reason
              : new Error('Failed to read Codex account rate limits')
        throw err instanceof Error ? err : new Error(String(err))
      }

      const accountObj =
        account?.account && typeof account.account === 'object'
          ? (account.account as Record<string, unknown>)
          : account
      const accountType = typeof accountObj?.type === 'string' ? accountObj.type : ''
      if (!rateLimits && accountType.toLowerCase() !== 'apikey' && rateLimitsRes.status === 'rejected') {
        throw rateLimitsRes.reason instanceof Error
          ? rateLimitsRes.reason
          : new Error(String(rateLimitsRes.reason))
      }

      return { account, rateLimits }
    }

    const alive = await this.getAnyAliveClient(isolation)
    if (alive) {
      try {
        return await fetchFromClient(alive)
      } catch {
        // Fall through to temporary probe client
      }
    }

    const resolvedCwd = cwd?.trim() ? path.resolve(cwd.trim()) : os.tmpdir()
    return this.withSharedProbeClient(resolvedCwd, fetchFromClient, isolation)
  }

  public async getModelCatalog(cwd: string, refresh = false): Promise<AgentModelCatalog> {
    const alive = refresh ? null : await this.getAnyAliveClient()
    if (alive) {
      try {
        this.cachedCatalog = await readCodexModelCatalog(alive)
        return this.cachedCatalog
      } catch {
        // Fall through to temporary probe
      }
    }

    // Ask a newly started CLI on explicit refresh. The engine owns stale results and errors.
    this.cachedCatalog = await this.withSharedProbeClient(cwd, readCodexModelCatalog, undefined, refresh)
    return this.cachedCatalog
  }

  public onSkillsChanged(isolation?: AgentRuntimeIsolation): void {
    const homes = new Set<string>([this.resolveCodexHomeDir(isolation)])
    if (isolation?.sharedCodexHomeDir?.trim()) {
      homes.add(path.resolve(isolation.sharedCodexHomeDir.trim()))
    }
    for (const rt of this.runtimes.values()) {
      if (homes.has(rt.codexHomeDir)) this.pendingSkillReloads.set(rt.client, { cwd: rt.cwd })
    }
  }

  private async listSkills(client: JsonRpcStdioClient, cwd: string): Promise<unknown> {
    const pending = this.pendingSkillReloads.get(client)
    // Cache-safe: strictly gate `forceReload: true` to runtimes WITHOUT an active threadId!
    const hasWarmThread = Array.from(this.runtimes.values()).some(
      (r) => r.client === client && Boolean(r.threadId)
    )
    const shouldForceReload = Boolean(pending && !hasWarmThread)
    const result = await client.request('skills/list', {
      cwds: [cwd],
      ...(shouldForceReload ? { forceReload: true } : {})
    }, 10_000)
    // A probe can run for another workspace, or a later sync can arrive mid-request.
    if (shouldForceReload && pending?.cwd === cwd && this.pendingSkillReloads.get(client) === pending) {
      this.pendingSkillReloads.delete(client)
    }
    return result
  }

  public async getCapabilities(cwd: string): Promise<AgentCapabilitiesSnapshot> {
    const fetchFromClient = async (
      client: JsonRpcStdioClient
    ): Promise<AgentCapabilitiesSnapshot> => {
      const [skillsRes, pluginsRes, appsRes, mcpRes] = await Promise.allSettled([
        this.listSkills(client, cwd),
        client.request('plugin/installed', { cwds: [cwd] }, 10_000),
        client.request('app/installed', {}, 10_000),
        client.request('mcpServerStatus/list', {}, 4_000)
      ])

      const skills =
        skillsRes.status === 'fulfilled'
          ? parseCodexSkillsPayload(skillsRes.value)
          : []
      const plugins =
        pluginsRes.status === 'fulfilled'
          ? parseCodexPluginsPayload(pluginsRes.value)
          : []
      const apps =
        appsRes.status === 'fulfilled'
          ? parseCodexAppsPayload(appsRes.value)
          : []
      const mcpServers =
        mcpRes.status === 'fulfilled'
          ? parseCodexMcpPayload(mcpRes.value)
          : []

      const snapshot: AgentCapabilitiesSnapshot = {
        agentType: 'codex',
        commands: getCodexNativeCommands(),
        skills,
        plugins,
        apps,
        mcpServers,
        fetchedAt: new Date().toISOString()
      }
      return snapshot
    }

    const alive = await this.getAnyAliveClient()
    if (alive) {
      try {
        return await fetchFromClient(alive)
      } catch {
        // Fall through to temporary probe
      }
    }

    try {
      return await this.withSharedProbeClient(cwd, fetchFromClient)
    } catch {
      return {
        agentType: 'codex',
        commands: getCodexNativeCommands(),
        skills: [], plugins: [], apps: [], mcpServers: [],
        fetchedAt: new Date().toISOString()
      }
    }
  }

  public async searchFiles(
    cwd: string,
    query: string,
    limit = 30
  ): Promise<WorkspaceFileEntry[] | null> {
    const trimmed = query.trim()
    if (!trimmed) return null
    const alive = await this.getAnyAliveClient()
    if (!alive) return null

    try {
      const res = (await alive.request(
        'fuzzyFileSearch',
        { query: trimmed, roots: [cwd] },
        4_000
      )) as {
        files?: Array<{
          root?: string
          path?: string
          match_type?: string
          file_name?: string
        }>
      } | null

      const files = Array.isArray(res?.files) ? res.files : []
      if (files.length === 0) return []

      const nowIso = new Date().toISOString()
      return files.slice(0, limit).map((f) => {
        const relPath = String(f.path ?? '')
        const root = f.root || cwd
        const absPath = path.isAbsolute(relPath) ? relPath : path.join(root, relPath)
        const isDirectory = f.match_type === 'directory' || f.match_type === 'dir'
        const name = f.file_name || path.basename(absPath)
        const extension = isDirectory
          ? undefined
          : path.extname(name).slice(1).toLowerCase() || undefined
        return {
          name,
          path: absPath,
          relPath: relPath || name,
          isDirectory,
          size: 0,
          modifiedAt: nowIso,
          extension
        }
      })
    } catch {
      return null
    }
  }

  public async applyLiveConfig(sessionId: string, patch: AgentLiveConfigPatch): Promise<void> {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return
    rt.lastUsedAt = Date.now()
    if (patch.permissionMode) rt.permissionMode = patch.permissionMode
    if (patch.modelId !== undefined) rt.modelId = patch.modelId
    if (patch.reasoningEffort !== undefined) rt.reasoningEffort = patch.reasoningEffort
    if (patch.serviceTier) rt.serviceTier = patch.serviceTier
  }

  public async forkThread(sessionId: string, cwd: string, _mcp?: unknown, _browser?: unknown, _workbench?: unknown,
    point?: { threadId: string; lastTurnId?: string; isolation?: AgentRuntimeIsolation },
    knowledgeMcp?: LocalKnowledgeMcpConfig | null,
    _subagentMcp?: SubagentMcpConfig | null,
    _computerMcp?: ComputerMcpConfig | null): Promise<string | null> {
    const rt = this.runtimes.get(sessionId)
    const live = rt?.client.isAlive && rt.threadId && (!point || rt.threadId === point.threadId) ? rt : null
    const threadId = point?.threadId ?? live?.threadId
    if (!threadId || (!live && !point?.isolation)) return null

    // The caller resumes this fork in a different app-server. Only releasing the
    // creating process guarantees that the fork's writer is gone before resume.
    const client = await this.spawnProbeClient(cwd, this.resolveBinary(), this.resolveExtraEnv(),
      live?.codexHomeDir ?? this.resolveCodexHomeDir(point?.isolation, { allowPersonal: knowledgeMcp?.allowPersonal }))
    try {
      const deniedForkThreadIds = rt ? (rt.deniedForkThreadIds ??= new Set()) : undefined
      const forkedId = await this.forkWithoutGoal(
        { client, threadId, deniedForkThreadIds },
        { cwd, lastTurnId: point?.lastTurnId }
      )
      deniedForkThreadIds?.add(forkedId)
      return forkedId
    } finally {
      await client.dispose()
    }
  }

  private async forkWithoutGoal(
    rt: Pick<CodexSessionRuntime, 'client' | 'threadId'> & { deniedForkThreadIds?: Set<string> },
    options: { cwd?: string; lastTurnId?: string }
  ): Promise<string> {
    // A fork must never continue the parent's goal, even if its first prompt is a utility turn.
    const { thread } = await rt.client.request<{ thread: { id: string } }>('thread/fork', {
      threadId: rt.threadId, ...options, deferGoalContinuation: true, config: DISABLED_NATIVE_MEMORIES
    }, 15_000)
    if (!thread?.id || thread.id === rt.threadId) throw new Error(tMain('adapter.error.codexNoThreadId'))
    rt.deniedForkThreadIds?.add(thread.id)
    await rt.client.request('thread/goal/clear', { threadId: thread.id, origin: 'automatic' })
    return thread.id
  }

  /**
   * Zero-spawn warm-process forked turn: executes directly on the parent session's already-warm
   * `rt.client` via `thread/fork` + `turn/start` with `declineAllApprovals: true`, `approvalPolicy: 'on-request'`,
   * read-only sandboxPolicy, never enters Plan collaborationMode, and never mutates `rt.threadId`.
   */
  public async runForkedTurn(params: AgentForkedTurnParams): Promise<AgentForkedTurnResult> {
    params.signal?.throwIfAborted()
    const rt = this.runtimes.get(params.parentSessionId)
    if (
      !rt ||
      !rt.client.isAlive ||
      !rt.threadId ||
      rt.activeTurn !== null ||
      rt.pendingApprovals.size > 0 ||
      rt.pendingQuestions.size > 0 ||
      this.hasActiveSubagents(rt)
    ) {
      return {
        ok: false,
        text: '',
        error: 'Parent Codex runtime is not warm or is busy'
      }
    }

    rt.lastUsedAt = Date.now()
    let forkedThreadId: string | null = null
    try {
      forkedThreadId = await this.forkWithoutGoal(rt, {})
      if (forkedThreadId) (rt.deniedForkThreadIds ??= new Set()).add(forkedThreadId)
    } catch (err) {
      return {
        ok: false,
        text: '',
        error: `thread/fork failed: ${err instanceof Error ? err.message : String(err)}`
      }
    }
    if (!forkedThreadId) {
      return { ok: false, text: '', error: 'thread/fork returned empty threadId' }
    }

    params.signal?.throwIfAborted()
    // Re-check idle state after async thread/fork before installing ephemeral activeTurn
    if (
      !rt.client.isAlive ||
      rt.activeTurn !== null ||
      rt.pendingApprovals.size > 0 ||
      rt.pendingQuestions.size > 0 ||
      this.hasActiveSubagents(rt)
    ) {
      return {
        ok: false,
        text: '',
        forkedThreadId,
        error: 'Parent Codex runtime became busy during fork'
      }
    }

    const timeoutMs = Math.max(50, Math.min(30_000, params.timeoutMs ?? 15_000))
    const deadline = Date.now() + timeoutMs
    let buf = ''
    let lastNonEmptyBuf = ''
    let sawToolSinceLastText = false
    let lastTextBlockId: string | null = null
    let turnFailedError: string | null = null
    let resolveTurn!: () => void
    let rejectTurn!: (err: Error) => void
    const turnDone = new Promise<void>((resolve, reject) => {
      resolveTurn = resolve
      rejectTurn = reject
    })
    // Prevent UnhandledPromiseRejection if timeout or process exit rejects turnDone before `await turnDone`
    turnDone.catch(() => undefined)

    const ephemeralTurn: ActiveTurnState = {
      messageId: `fork-${randomUUID()}`,
      threadId: forkedThreadId,
      turnId: null,
      startedAtMs: Date.now(),
      declineAllApprovals: true,
      suppressCommentaryText: true,
      commentaryTextItems: new Set(),
      callbacks: {
        onExternalThreadId: () => undefined,
        onRetry: params.onRetry,
        onEvent: (event) => {
          if (event.type === 'tool_call_started' || event.type === 'tool_call_completed') {
            if (buf.trim()) lastNonEmptyBuf = buf
            sawToolSinceLastText = true
          } else if (event.type === 'text_delta') {
            params.onText?.()
            if (
              sawToolSinceLastText ||
              (event.blockId && lastTextBlockId && event.blockId !== lastTextBlockId)
            ) {
              if (buf.trim()) lastNonEmptyBuf = buf
              buf = ''
              sawToolSinceLastText = false
            }
            if (event.blockId) lastTextBlockId = event.blockId
            buf += event.delta
          } else if (event.type === 'turn_failed') {
            turnFailedError = event.error || 'Forked Codex turn failed'
          }
        }
      },
      activeThinkingId: null,
      activeTextId: null,
      emittedThinkingItems: new Set(),
      emittedTextItems: new Set(),
      startedToolItems: new Set(),
      resolveTurn,
      rejectTurn
    }

    rt.activeTurn = ephemeralTurn
    let timer: NodeJS.Timeout | null = null
    let interrupted = false
    const interrupt = (error: Error) => {
      if (rt.activeTurn !== ephemeralTurn || interrupted) return
      interrupted = true
      if (ephemeralTurn.turnId) {
        void rt.client.request('turn/interrupt', { threadId: forkedThreadId, turnId: ephemeralTurn.turnId }, 5_000)
          .catch(() => undefined)
      } else {
        ephemeralTurn.stopOnStart = true
      }
      rejectTurn(error)
    }
    const onAbort = () => interrupt(params.signal!.reason)
    params.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      timer = setTimeout(() => interrupt(new Error(`Forked Codex turn timed out after ${timeoutMs}ms`)), timeoutMs)
      timer.unref?.()

      const effectiveModel = params.modelId ?? rt.modelId ?? undefined
      const effectiveTier = params.serviceTier ?? rt.serviceTier
      const baseTurnReq: Record<string, unknown> = {
        threadId: forkedThreadId,
        input: buildCodexInput(params.cwd, params.prompt),
        approvalPolicy: 'on-request',
        ...(params.reasoningEffort ? { effort: params.reasoningEffort } : {}),
        serviceTier: effectiveTier === 'priority' ? 'priority' : null
      }
      if (effectiveModel) baseTurnReq.model = effectiveModel

      const remainingMs = (): number => Math.max(50, deadline - Date.now())
      let startRes: { turn?: { id?: string } } | null
      try {
        startRes = (await rt.client.request(
          'turn/start',
          { ...baseTurnReq, sandboxPolicy: { type: 'readOnly' } },
          remainingMs()
        )) as { turn?: { id?: string } } | null
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : String(firstErr)
        if (!interrupted && isUnsupportedSandboxPolicyFieldError(msg) && Date.now() < deadline) {
          startRes = (await rt.client.request('turn/start', baseTurnReq, remainingMs())) as {
            turn?: { id?: string }
          } | null
        } else {
          throw firstErr
        }
      }

      if (rt.activeTurn === ephemeralTurn && !ephemeralTurn.turnId && startRes?.turn?.id) {
        ephemeralTurn.turnId = startRes.turn.id
        if (ephemeralTurn.stopOnStart) void this.abortTurn(rt.sessionId).catch(() => undefined)
      }

      await turnDone
      if (turnFailedError) {
        return { ok: false, text: '', forkedThreadId, error: turnFailedError }
      }
      return {
        ok: true,
        text: (buf.trim() || lastNonEmptyBuf.trim()),
        forkedThreadId
      }
    } catch (err) {
      return {
        ok: false,
        text: '',
        forkedThreadId,
        error: err instanceof Error ? err.message : String(err)
      }
    } finally {
      params.signal?.removeEventListener('abort', onAbort)
      params.onUsage?.(this.kind, params.modelId ?? rt.modelId ?? rt.threadModel,
        usageDelta(ephemeralTurn.usageEnd, ephemeralTurn.usageBaseline))
      if (timer) clearTimeout(timer)
      if (rt.activeTurn === ephemeralTurn) {
        rt.activeTurn = null
      }
      rt.lastUsedAt = Date.now()
    }
  }

  private createTurn(
    rt: CodexSessionRuntime,
    threadId: string,
    params: Pick<AgentSendTurnParams, 'messageId' | 'callbacks' | 'declineAllApprovals' | 'suppressCommentaryText'>
  ) {
    if (rt.activeTurn) throw new Error(tMain('adapter.error.turnInProgress'))
    let resolveTurn!: () => void
    let rejectTurn!: (err: Error) => void
    const turnDone = new Promise<void>((resolve, reject) => {
      resolveTurn = resolve
      rejectTurn = reject
    })
    turnDone.catch(() => undefined)

    const activeTurn: ActiveTurnState = {
      usageBaseline: rt.usageTotal,
      messageId: params.messageId,
      threadId,
      turnId: null,
      startedAtMs: Date.now(),
      declineAllApprovals: Boolean(params.declineAllApprovals),
      suppressCommentaryText: Boolean(params.suppressCommentaryText),
      commentaryTextItems: new Set(),
      callbacks: params.callbacks,
      activeThinkingId: null,
      activeTextId: null,
      emittedThinkingItems: new Set(),
      emittedTextItems: new Set(),
      startedToolItems: new Set(),
      resolveTurn,
      rejectTurn
    }
    return { activeTurn, turnDone }
  }

  public async compactThread(sessionId: string): Promise<boolean | 'interrupted'> {
    const rt = this.runtimes.get(sessionId)
    if (!rt || !rt.client.isAlive || !rt.threadId) return false
    const threadId = rt.threadId
    let failure: string | undefined
    let stopped = false
    // The empty RPC response only acknowledges the request. Register before
    // sending it so even notifications preceding the response belong to this turn.
    const { activeTurn, turnDone } = this.createTurn(rt, threadId, {
      messageId: randomUUID(),
      callbacks: {
        onExternalThreadId: () => undefined,
        onEvent: event => {
          if (event.type === 'turn_failed') failure = event.error
          if (event.type === 'turn_completed') stopped = Boolean(event.stopped)
        }
      }
    })
    activeTurn.compaction = { completed: false }
    rt.activeTurn = activeTurn
    try {
      await rt.client.request('thread/compact/start', { threadId }, 25_000)
      await turnDone
      if (stopped) return 'interrupted'
      if (failure || !activeTurn.compaction.completed) {
        throw new Error(failure || tMain('adapter.error.codexFailed'))
      }
      return true
    } finally {
      if (rt.activeTurn === activeTurn) rt.activeTurn = null
      if (activeTurn.usageEnd) rt.usageTotal = activeTurn.usageEnd
      rt.lastUsedAt = Date.now()
    }
  }

  public async sendTurn(params: AgentSendTurnParams): Promise<void> {
    const rt = await this.ensureRuntime(params)

    if (rt.activeTurn) {
      throw new Error(tMain('adapter.error.turnInProgress'))
    }

    rt.lastUsedAt = Date.now()
    if (!params.knowledgeExtractionOnly && !params.declineAllApprovals) {
      rt.onEvent = params.callbacks.onEvent
    }
    // Update live per-turn preferences with zero process respawn
    if (!params.preserveWarmSessionMode) {
      rt.permissionMode = params.permissionMode
      rt.modelId = params.modelId
      rt.reasoningEffort = params.reasoningEffort
      rt.serviceTier = params.serviceTier
    }

    if (
      this.pendingSkillReloads.has(rt.client) &&
      !rt.threadId &&
      !params.externalThreadId &&
      !params.preserveWarmSessionMode
    ) {
      await this.listSkills(rt.client, rt.cwd).catch(() => undefined)
    }
    const threadId = await this.ensureThread(rt, params)
    return this.sendTurnOnThread(rt, params, threadId)
  }

  private async sendTurnOnThread(
    rt: CodexSessionRuntime,
    params: AgentSendTurnParams,
    threadId: string
  ): Promise<void> {
    const goalRequest = params.goalAction === 'resume' || Boolean(params.goalObjective)
    if (goalRequest && !params.signal?.aborted) {
      // Goal turns are started by Codex itself, bypassing the usual turn/start overrides.
      // Resuming a thread on the same process does not apply new permissions.
      const model = params.modelId ?? rt.threadModel
      await rt.client.request('thread/settings/update', {
        threadId,
        approvalPolicy: params.permissionMode === 'full_auto' ? 'never' : 'on-request',
        sandboxPolicy: toCodexSandboxPolicy(resolveCodexSandboxMode(params.permissionMode, params.sandboxOverride),
          params.additionalDirectories),
        serviceTier: params.serviceTier === 'priority' ? 'priority' : null,
        ...(params.reasoningEffort ? { effort: params.reasoningEffort } : {}),
        ...(model ? { model, collaborationMode: {
          mode: params.permissionMode === 'plan' ? 'plan' : 'default',
          settings: { model, reasoning_effort: params.reasoningEffort, developer_instructions: null }
        } } : {})
      })
    }
    if (params.signal?.aborted) {
      params.callbacks.onEvent({ type: 'turn_completed', sessionId: params.sessionId, messageId: params.messageId })
      return
    }

    const { activeTurn, turnDone } = this.createTurn(rt, threadId, params)
    activeTurn.knowledgeExtractionOnly = Boolean(params.knowledgeExtractionOnly)
    rt.activeTurn = activeTurn

    try {
      const trimmedText = params.text.trim()
      if (goalRequest) {
        activeTurn.goalActive = true
        activeTurn.waitingForGoalTurn = true
        const result = await rt.client.request<{ goal: ThreadGoal }>('thread/goal/set', {
          threadId, origin: 'user', status: 'active',
          ...(params.goalObjective ? { objective: params.goalObjective } : {})
        })
        if (rt.activeTurn === activeTurn && !activeTurn.goalNotified) this.publishGoal(rt, result.goal)
        await turnDone
        return
      }
      const isReviewCommand = !params.knowledgeExtractionOnly && (
        params.nativeCommand?.name === 'review' ||
        (!params.nativeCommand && /^\/review(?:\s|$)/.test(trimmedText))
      )

      if (isReviewCommand) {
        const instructions = stripLeadingCommandPrefix(trimmedText, 'review')
        const reviewRes = (await rt.client.request(
          'review/start',
          {
            threadId,
            target: instructions
              ? { type: 'custom', instructions }
              : { type: 'uncommittedChanges' },
            delivery: 'inline'
          },
          60_000
        )) as { turn?: { id?: string } } | null

        if (rt.activeTurn && !rt.activeTurn.turnId) {
          const turnId = reviewRes?.turn?.id ?? randomUUID()
          rt.activeTurn.turnId = turnId
          params.callbacks.onEvent({
            type: 'turn_started',
            sessionId: params.sessionId,
            turnId,
            messageId: params.messageId
          })
        }

        if (activeTurn.stopOnStart && rt.activeTurn === activeTurn && activeTurn.turnId) await this.abortTurn(params.sessionId)
        await turnDone
        return
      }

      const input = buildCodexInput(
        params.cwd,
        params.text,
        params.attachments,
        params.skills,
        params.mentions,
        params.nativeCommand
      )
      if (params.knowledgeContext) input.push({ type: 'text', text: params.knowledgeContext })

      const usePlanCollaborationMode =
        !params.disablePlanCollaborationMode &&
        (params.permissionMode === 'plan' ||
          params.nativeCommand?.name === 'plan' ||
          (!params.nativeCommand && /^\/plan(?:\s|$)/.test(trimmedText)))

      const approvalPolicy = params.knowledgeExtractionOnly
        ? 'on-request'
        : params.permissionMode === 'full_auto'
          ? 'never'
          : 'on-request'
      const sandboxMode = params.knowledgeExtractionOnly
        ? 'read-only'
        : usePlanCollaborationMode
          ? (params.sandboxOverride ?? 'read-only')
          : resolveCodexSandboxMode(params.permissionMode, params.sandboxOverride)
      const turnReq: Record<string, unknown> = {
        threadId,
        input,
        approvalPolicy
      }
      if (params.modelId) turnReq.model = params.modelId
      if (params.reasoningEffort) turnReq.effort = params.reasoningEffort
      if (params.serviceTier === 'priority') turnReq.serviceTier = 'priority'
      else turnReq.serviceTier = null

      if (usePlanCollaborationMode) {
        let effectiveModel =
          params.modelId ?? rt.threadModel ?? this.cachedCatalog?.defaultModelId ?? undefined
        if (!effectiveModel) {
          const cat = await this.getModelCatalog(params.cwd).catch(() => null)
          effectiveModel = cat?.defaultModelId ?? cat?.models[0]?.id ?? undefined
        }
        if (effectiveModel) {
          turnReq.collaborationMode = {
            mode: 'plan',
            settings: {
              model: effectiveModel,
              ...(params.reasoningEffort ? { reasoning_effort: params.reasoningEffort } : {}),
              developer_instructions: null
            }
          }
        }
      }

      let res: { turn?: { id?: string } } | null
      try {
        res = (await rt.client.request(
          'turn/start',
          { ...turnReq, sandboxPolicy: toCodexSandboxPolicy(sandboxMode, params.additionalDirectories) },
          60_000
        )) as { turn?: { id?: string } } | null
      } catch (firstErr) {
        const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr)
        if (!params.knowledgeExtractionOnly && isUnsupportedSandboxPolicyFieldError(firstMsg)) {
          res = (await rt.client.request('turn/start', turnReq, 60_000)) as {
            turn?: { id?: string }
          } | null
        } else {
          throw firstErr
        }
      }

      if (rt.activeTurn && !rt.activeTurn.turnId) {
        const turnId = res?.turn?.id ?? randomUUID()
        rt.activeTurn.turnId = turnId
        params.callbacks.onEvent({
          type: 'turn_started',
          sessionId: params.sessionId,
          turnId,
          messageId: params.messageId
        })
      }

      if (activeTurn.stopOnStart && rt.activeTurn === activeTurn && activeTurn.turnId) await this.abortTurn(params.sessionId)
      await turnDone
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (rt.activeTurn === activeTurn || !rt.client.isAlive) {
        rt.activeTurn = null
        params.callbacks.onEvent({
          type: 'turn_failed',
          sessionId: params.sessionId,
          messageId: params.messageId,
          error: message
        })
      }
    } finally {
      rt.usageTotal = activeTurn.usageEnd ?? null
      params.onUsage?.(this.kind, params.modelId ?? rt.threadModel,
        usageDelta(activeTurn.usageEnd, activeTurn.usageBaseline))
      rt.lastUsedAt = Date.now()
    }
  }

  public async steer(sessionId: string, input: SendMessageInput): Promise<string> {
    const rt = this.runtimes.get(sessionId)
    const turn = rt?.activeTurn
    if (!rt || !turn?.turnId || !turn.threadId || turn.waitingForGoalTurn || turn.compaction) {
      throw new Error(tMain('adapter.error.processNotRunning'))
    }
    await rt.client.request('turn/steer', {
      threadId: turn.threadId, expectedTurnId: turn.turnId,
      input: buildCodexInput(rt.cwd, input.text, input.attachments, input.skills, input.mentions)
    })
    return turn.messageId
  }

  public async controlGoal(sessionId: string, threadId: string, action: Exclude<GoalAction, 'resume'>,
    cwd: string, isolation: AgentRuntimeIsolation | null): Promise<ThreadGoal | null> {
    const rt = this.runtimes.get(sessionId)
    const live = rt?.threadId === threadId && rt.client.isAlive ? rt : undefined
    const client = live?.client ?? await this.spawnProbeClient(cwd, this.resolveBinary(),
      this.resolveExtraEnv(), this.resolveCodexHomeDir(isolation))
    try {
      if (action === 'clear') {
        await client.request('thread/goal/clear', { threadId, origin: 'user' })
        if (live) this.publishGoal(live, null)
        return null
      }
      const { goal } = action === 'pause'
        ? await client.request<{ goal: ThreadGoal }>('thread/goal/set', { threadId, status: 'paused', origin: 'user' })
        : await client.request<{ goal: ThreadGoal | null }>('thread/goal/get', { threadId })
      if (live) this.publishGoal(live, goal)
      return goal
    } finally {
      if (!live) await client.dispose()
    }
  }

  private publishGoal(rt: CodexSessionRuntime, goal: ThreadGoal | null): void {
    const turn = rt.activeTurn
    if (!turn) return
    turn.goalNotified = true
    turn.goalActive = goal?.status === 'active'
    turn.callbacks.onEvent({ type: 'goal_updated', sessionId: rt.sessionId, goal })
    if (!turn.goalActive && turn.waitingForGoalTurn) this.finishTurn(rt, turn)
  }

  private finishTurn(rt: CodexSessionRuntime, turn: ActiveTurnState, stopped = false): void {
    if (turn !== rt.activeTurn) return
    rt.lastCompletedTurnId = stopped ? undefined : turn.turnId ?? undefined
    rt.activeTurn = null
    turn.callbacks.onEvent({ type: 'turn_completed', stopped, sessionId: rt.sessionId, messageId: turn.messageId,
      turnId: turn.turnId ?? undefined, durationMs: Math.max(0, Date.now() - turn.startedAtMs) })
    turn.resolveTurn()
    void this.reconcileSubagentsAfterParentTurn(rt).catch(() => undefined)
  }

  private transitionReconciledChild(
    rt: CodexSessionRuntime,
    child: CodexSubagentState,
    nextStatus: string,
    options?: { markClosed?: boolean; markUnsubscribed?: boolean }
  ): void {
    if (TERMINAL_SUBAGENT_STATUSES.has(child.status) || child.status === nextStatus) return
    this.closeChildThinking(rt, child)
    this.cancelPendingPromptsForSubagent(rt, child.id)
    child.activeTurnId = null
    child.stopOnStart = false
    child.status = nextStatus
    child.lastActivityAt = Date.now()
    if (options?.markClosed) child.closed = true
    if (options?.markUnsubscribed) {
      child.unsubscribed = true
      child.subscribedViaResume = false
    }
    this.emitEvent(rt, {
      type: 'subagent_updated',
      sessionId: rt.sessionId,
      messageId: child.messageId,
      agent: {
        id: child.id,
        source: 'native',
        agentType: 'codex',
        ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
        status: nextStatus,
        updatedAt: new Date().toISOString()
      }
    })
  }

  private async reconcileSubagentViaThreadRead(
    rt: CodexSessionRuntime,
    child: CodexSubagentState
  ): Promise<boolean> {
    if (child.reconciling || !rt.client.isAlive || child.activeTurnId || !isSubagentActive(child)) {
      return false
    }
    child.reconciling = true
    const prevActivityAt = child.lastActivityAt
    try {
      const res = (await rt.client.request(
        'thread/read',
        { threadId: child.id, includeTurns: false },
        this.subagentReconcileRpcTimeoutMs
      )) as { thread?: { status?: unknown } } | null
      if (!rt.subagentThreads?.has(child.id)) return false
      if (child.lastActivityAt !== prevActivityAt || child.activeTurnId || !isSubagentActive(child)) {
        return false
      }
      const rawStatus = res?.thread?.status
      if (!rawStatus || typeof rawStatus !== 'object') {
        return false
      }
      const statusType = String((rawStatus as { type?: unknown }).type ?? '')
      if (statusType === 'active') {
        const mapped = mapCodexThreadStatus(rawStatus, child.status) ?? 'running'
        child.lastActivityAt = Date.now()
        if (mapped !== child.status && !TERMINAL_SUBAGENT_STATUSES.has(child.status)) {
          child.status = mapped
          this.emitEvent(rt, {
            type: 'subagent_updated',
            sessionId: rt.sessionId,
            messageId: child.messageId,
            agent: {
              id: child.id,
              source: 'native',
              agentType: 'codex',
              ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
              status: mapped,
              updatedAt: new Date().toISOString()
            }
          })
        }
        if (!child.sawLiveLifecycle && !child.subscribedViaResume && !child.closed) {
          this.ensureChildSubscribed(rt, child)
        }
        return true
      }
      if (statusType === 'idle') {
        const mapped = mapCodexThreadStatus(rawStatus, child.status) ?? 'completed'
        this.transitionReconciledChild(rt, child, mapped)
        return true
      }
      if (statusType === 'notLoaded') {
        const nextStatus =
          child.sawLiveLifecycle ||
          child.status === 'running' ||
          child.status === 'requires_action'
            ? 'completed'
            : 'idle'
        this.transitionReconciledChild(rt, child, nextStatus, { markUnsubscribed: true })
        return true
      }
      if (statusType === 'systemError') {
        this.transitionReconciledChild(rt, child, 'errored')
        return true
      }
      return false
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (
        CODEX_THREAD_NOT_FOUND_RE.test(msg) &&
        rt.subagentThreads?.has(child.id) &&
        child.lastActivityAt === prevActivityAt &&
        !child.activeTurnId &&
        isSubagentActive(child)
      ) {
        this.transitionReconciledChild(rt, child, 'notFound', {
          markClosed: true,
          markUnsubscribed: true
        })
        return true
      }
      return false
    } finally {
      child.reconciling = false
    }
  }

  private async reconcileSubagentsAfterParentTurn(
    rt: CodexSessionRuntime,
    options?: { nowMs?: number; allowStaleTimeoutFallback?: boolean }
  ): Promise<void> {
    if (rt.activeTurn !== null || !rt.subagentThreads || rt.subagentThreads.size === 0) return
    const candidates = Array.from(rt.subagentThreads.values()).filter(
      (child) => isSubagentActive(child) && !child.activeTurnId && !child.reconciling
    )
    if (candidates.length === 0) return

    await Promise.allSettled(
      candidates.map(async (child) => {
        const confirmed = rt.client.isAlive
          ? await this.reconcileSubagentViaThreadRead(rt, child)
          : false
        if (
          !confirmed &&
          options?.allowStaleTimeoutFallback &&
          rt.activeTurn === null &&
          rt.subagentThreads?.has(child.id) &&
          isSubagentActive(child) &&
          !child.activeTurnId
        ) {
          const nowMs = options.nowMs ?? Date.now()
          if (!rt.client.isAlive || nowMs - child.lastActivityAt >= this.staleSubagentTimeoutMs) {
            const fallbackStatus =
              child.sawLiveLifecycle || child.status === 'running' ? 'completed' : 'idle'
            this.transitionReconciledChild(rt, child, fallbackStatus, {
              markUnsubscribed: !rt.client.isAlive
            })
          }
        }
      })
    )
  }

  public async abortTurn(sessionId: string): Promise<void> {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return
    rt.lastUsedAt = Date.now()

    for (const [approvalId, pending] of rt.pendingApprovals) {
      rt.pendingApprovals.delete(approvalId)
      pending.resolve('cancel')
      this.emitEvent(rt, {
        type: 'approval_resolved',
        sessionId,
        ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
        approvalId,
        status: 'denied',
        chosenOption: 'cancel'
      })
    }

    for (const [questionId, pending] of rt.pendingQuestions) {
      rt.pendingQuestions.delete(questionId)
      pending.resolve({ answers: {} })
      this.emitEvent(rt, {
        type: 'ask_question_resolved',
        sessionId,
        ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
        questionId,
        status: 'cancelled'
      })
    }

    const nowIso = new Date().toISOString()
    for (const child of rt.subagentThreads?.values() ?? []) {
      if (!isSubagentActive(child)) continue
      this.closeChildThinking(rt, child)
      const activeTurnId = child.activeTurnId
      child.activeTurnId = null
      if (activeTurnId && rt.client.isAlive) {
        child.stopOnStart = false
        void rt.client
          .request('turn/interrupt', { threadId: child.id, turnId: activeTurnId }, 5_000)
          .catch(() => undefined)
      } else {
        child.stopOnStart = true
      }
      child.status = 'cancelled'
      this.emitEvent(rt, {
        type: 'subagent_updated',
        sessionId: rt.sessionId,
        messageId: child.messageId,
        agent: {
          id: child.id,
          source: 'native',
          agentType: 'codex',
          ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
          status: 'cancelled',
          updatedAt: nowIso
        }
      })
    }

    if (rt.threadId && rt.activeTurn?.goalActive) {
      await this.controlGoal(sessionId, rt.threadId, 'pause', rt.cwd, null)
    }
    const current = rt.activeTurn
    if (current && rt.threadId) {
      if (!current.turnId) {
        current.stopOnStart = true
        return
      }
      try {
        await rt.client.request('turn/interrupt', { threadId: current.threadId ?? rt.threadId, turnId: current.turnId }, 5000)
      } catch (err) {
        if (current === rt.activeTurn) throw err
      }
    }
  }

  public async cancelSubagent(sessionId: string, subagentId: string): Promise<void> {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return
    rt.lastUsedAt = Date.now()
    this.cancelPendingPromptsForSubagent(rt, subagentId)
    const child = rt.subagentThreads?.get(subagentId)
    if (!child) return
    this.closeChildThinking(rt, child)
    const activeTurnId = child.activeTurnId
    child.activeTurnId = null
    if (activeTurnId && rt.client.isAlive) {
      child.stopOnStart = false
      await rt.client
        .request('turn/interrupt', { threadId: subagentId, turnId: activeTurnId }, 5_000)
        .catch(() => undefined)
    } else if (!TERMINAL_SUBAGENT_STATUSES.has(child.status)) {
      child.stopOnStart = true
    }
    child.status = 'cancelled'
    this.emitEvent(rt, {
      type: 'subagent_updated',
      sessionId: rt.sessionId,
      messageId: child.messageId,
      agent: {
        id: child.id,
        source: 'native',
        agentType: 'codex',
        ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
        status: 'cancelled',
        updatedAt: new Date().toISOString()
      }
    })
  }

  public async readSubagentTrace(
    sessionId: string,
    subagentId: string,
    options?: { cwd?: string; isolation?: AgentRuntimeIsolation | null }
  ): Promise<LocalMessageBlock[] | null> {
    const readWithClient = async (client: JsonRpcStdioClient): Promise<LocalMessageBlock[] | null> => {
      const res = (await client.request(
        'thread/read',
        { threadId: subagentId, includeTurns: true },
        15_000
      )) as {
        thread?: { turns?: Array<{ items?: Array<Record<string, unknown>> }> }
      } | null
      if (!res?.thread) return null
      const items: Array<Record<string, unknown>> = []
      if (Array.isArray(res.thread.turns) && res.thread.turns.length > 0) {
        for (const t of res.thread.turns) {
          if (Array.isArray(t?.items)) items.push(...t.items)
        }
      } else {
        let cursor: string | null = null
        let pages = 0
        do {
          const page = (await client.request(
            'thread/items/list',
            { threadId: subagentId, cursor, sortDirection: 'asc' },
            10_000
          )) as { data?: Array<{ item?: Record<string, unknown> }>; nextCursor?: string | null } | null
          for (const entry of page?.data ?? []) {
            if (entry?.item && typeof entry.item === 'object') items.push(entry.item)
          }
          cursor = page?.nextCursor ?? null
          pages += 1
        } while (cursor && pages < 20)
      }
      return mapCodexThreadItemsToBlocks(items)
    }

    const rt = this.runtimes.get(sessionId)
    if (rt && rt.client.isAlive) {
      rt.lastUsedAt = Date.now()
      try {
        return await readWithClient(rt.client)
      } catch {
        return null
      }
    }

    try {
      const existingClient = await this.getAnyAliveClient(options?.isolation)
      if (existingClient) {
        return await readWithClient(existingClient)
      }
      if (!options?.cwd) return null
      return await this.withSharedProbeClient(
        options.cwd,
        (probeClient) => readWithClient(probeClient),
        options.isolation
      )
    } catch {
      return null
    }
  }

  public async respondApproval(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<{ ok: boolean; error?: string }> {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return { ok: false, error: tMain('adapter.error.processNotRunning') }
    rt.lastUsedAt = Date.now()
    const pending = rt.pendingApprovals.get(approvalId)
    if (!pending) return { ok: false, error: tMain('adapter.error.approvalExpired') }
    rt.pendingApprovals.delete(approvalId)

    let mapped: 'accept' | 'acceptForSession' | 'decline' | 'cancel' = 'decline'
    let status: 'approved' | 'denied' = 'denied'
    if (decision === 'allow_always' || decision === 'acceptForSession') {
      mapped = 'acceptForSession'
      status = 'approved'
    } else if (decision === 'allow_once' || decision === 'accept') {
      mapped = 'accept'
      status = 'approved'
    } else if (decision === 'cancel') {
      mapped = 'cancel'
      status = 'denied'
    }

    pending.resolve(mapped)
    this.emitEvent(rt, {
      type: 'approval_resolved',
      sessionId,
      ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
      approvalId,
      status,
      chosenOption: decision
    })
    return { ok: true }
  }

  public async respondAskQuestion(
    sessionId: string,
    questionId: string,
    input: RespondAskQuestionInput
  ): Promise<{ ok: boolean; error?: string }> {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return { ok: false, error: tMain('adapter.error.processNotRunning') }
    rt.lastUsedAt = Date.now()
    const pending = rt.pendingQuestions.get(questionId)
    if (!pending) return { ok: false, error: tMain('adapter.error.questionExpired') }
    rt.pendingQuestions.delete(questionId)

    if (input.cancelled) {
      pending.resolve({ answers: {} })
      this.emitEvent(rt, {
        type: 'ask_question_resolved',
        sessionId,
        ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
        questionId,
        status: 'cancelled'
      })
      return { ok: true }
    }

    const chosenOpt = input.optionId
      ? pending.options.find((o) => o.optionId === input.optionId)
      : undefined
    const answerText = input.freeText?.trim() || chosenOpt?.label || input.optionId || ''

    pending.resolve({
      answers: {
        [pending.rawQuestionId]: {
          answers: answerText ? [answerText] : []
        }
      }
    })
    this.emitEvent(rt, {
      type: 'ask_question_resolved',
      sessionId,
      ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
      questionId,
      status: 'answered',
      answerText,
      chosenOptionId: chosenOpt?.optionId ?? input.optionId
    })
    return { ok: true }
  }

  public async closeSession(sessionId: string): Promise<void> {
    const rt = this.runtimes.get(sessionId)
    if (!rt) return
    this.runtimes.delete(sessionId)
    if (this.runtimes.size === 0) {
      this.stopIdleSweepTimer()
    }
    this.unsubscribeAllChildren(rt)
    for (const [, pending] of rt.pendingApprovals) pending.resolve('cancel')
    rt.pendingApprovals.clear()
    for (const [, pending] of rt.pendingQuestions) pending.resolve({ answers: {} })
    rt.pendingQuestions.clear()
    await rt.client.dispose()
  }

  public async closeIdleRuntimes(): Promise<void> {
    const idleIds: string[] = []
    for (const [sessionId, rt] of Array.from(this.runtimes.entries())) {
      if (this.isRuntimeIdle(rt)) {
        idleIds.push(sessionId)
      }
    }
    const probes = Array.from(this.inFlightProbes.values())
    this.inFlightProbes.clear()
    await Promise.allSettled([
      ...idleIds.map((id) => this.closeSession(id)),
      ...probes.map(async (entry) => {
        const client = entry.client ?? (await entry.clientPromise.catch(() => null))
        entry.client = null
        if (client) {
          await client.dispose().catch(() => undefined)
        }
      })
    ])
  }

  public async disposeAll(): Promise<void> {
    this.stopIdleSweepTimer()
    const probes = Array.from(this.inFlightProbes.values())
    this.inFlightProbes.clear()
    const ids = Array.from(this.runtimes.keys())
    await Promise.allSettled([
      ...ids.map((id) => this.closeSession(id)),
      ...probes.map(async (entry) => {
        const client = entry.client ?? (await entry.clientPromise.catch(() => null))
        entry.client = null
        if (client) {
          await client.dispose().catch(() => undefined)
        }
      })
    ])
  }

  private async ensureRuntime(params: AgentSendTurnParams): Promise<CodexSessionRuntime> {
    const bin = this.resolveBinary()
    const extraEnv = this.resolveExtraEnv()
    const codexHomeDir = this.resolveCodexHomeDir(params.runtimeIsolation, {
      allowPersonal: params.knowledgeMcp?.allowPersonal
    })
    const accountKey = this.resolveAccountKey()
    const desiredEnvFp = await envFingerprintOf(bin, extraEnv, codexHomeDir, accountKey)
    const desiredFp = runtimeFingerprintOf(
      params.mcpEnv,
      desiredEnvFp,
      params.browserMcp,
      params.workbenchMcp,
      params.knowledgeMcp,
      params.subagentMcp,
      params.computerMcp
    ) + JSON.stringify(params.additionalDirectories ?? [])
    const existing = this.runtimes.get(params.sessionId)
    // Preserve warm process & KV cache unconditionally for pre-compact warm extraction turns
    if (
      params.preserveWarmSessionMode &&
      existing &&
      existing.client.isAlive &&
      existing.cwd === params.cwd &&
      existing.threadId &&
      (!params.externalThreadId || existing.threadId === params.externalThreadId)
    ) {
      existing.hasKnowledgeMcp = existing.hasKnowledgeMcp || Boolean(params.knowledgeMcp || params.mcpEnv)
      existing.hasTboatMcp = existing.hasTboatMcp || Boolean(params.mcpEnv)
      existing.hasBrowserMcp = existing.hasBrowserMcp || Boolean(params.browserMcp)
      existing.hasComputerMcp = existing.hasComputerMcp || Boolean(params.computerMcp)
      existing.hasWorkbenchMcp = existing.hasWorkbenchMcp || Boolean(params.workbenchMcp)
      existing.hasSubagentMcp = existing.hasSubagentMcp || Boolean(params.subagentMcp)
      existing.lastUsedAt = Date.now()
      return existing
    }
    // A warm thread keeps its original configuration until it is resumed.
    if (
      existing &&
      existing.client.isAlive &&
      existing.cwd === params.cwd &&
      existing.allowNativeMemories === (params.allowNativeMemories ?? false) &&
      existing.runtimeFingerprint === desiredFp
    ) {
      existing.hasKnowledgeMcp = Boolean(params.knowledgeMcp || params.mcpEnv)
      existing.hasTboatMcp = Boolean(params.mcpEnv)
      existing.hasBrowserMcp = Boolean(params.browserMcp)
      existing.hasComputerMcp = Boolean(params.computerMcp)
      existing.hasWorkbenchMcp = Boolean(params.workbenchMcp)
      existing.hasSubagentMcp = Boolean(params.subagentMcp)
      existing.lastUsedAt = Date.now()
      return existing
    }

    if (existing) {
      if (!this.isRuntimeIdle(existing)) throw new Error(tMain('adapter.error.turnInProgress'))
      await this.closeSession(params.sessionId)
    }

    await this.evictOverflowIdleRuntimes(params.sessionId)

    await prepareIsolatedCodexHome(codexHomeDir, undefined, {
      sourceAuthFilePath: this.resolveCodexAuthSourcePath?.() ?? null
    })

    const args = appServerArgs(codexHomeDir, params.allowNativeMemories)
    // Option A 3-MCP split: `tboat_memory` + `tboat_skill` (via Desktop localhost router when available,
    // or server `/mcp/memory` + `/mcp/skill` fallback) + `tboat_board` (`/mcp/board`).
    // Never set blanket `default_tools_approval_mode="approve"` on MCP servers:
    // selective auto-approval happens in `handleServerRequest` so normal turns stay silent
    // while `knowledgeExtractionOnly` pre-compact turns & destructive actions are hard-guarded!
    if (params.knowledgeMcp) {
      args.push(
        '-c',
        `mcp_servers.tboat_memory.url=${JSON.stringify(params.knowledgeMcp.memoryMcpUrl)}`,
        '-c',
        'mcp_servers.tboat_memory.bearer_token_env_var="TBOAT_MEMORY_TOKEN"',
        '-c',
        `mcp_servers.tboat_skill.url=${JSON.stringify(params.knowledgeMcp.skillMcpUrl)}`,
        '-c',
        'mcp_servers.tboat_skill.bearer_token_env_var="TBOAT_SKILL_TOKEN"'
      )
    } else if (params.mcpEnv) {
      args.push(
        '-c',
        `mcp_servers.tboat_memory.url=${JSON.stringify(deriveServerKnowledgeMcpUrl(params.mcpEnv.TBOAT_MCP_URL, 'memory'))}`,
        '-c',
        'mcp_servers.tboat_memory.bearer_token_env_var="TBOAT_MCP_TOKEN"',
        '-c',
        `mcp_servers.tboat_skill.url=${JSON.stringify(deriveServerKnowledgeMcpUrl(params.mcpEnv.TBOAT_MCP_URL, 'skill'))}`,
        '-c',
        'mcp_servers.tboat_skill.bearer_token_env_var="TBOAT_MCP_TOKEN"'
      )
    }
    if (params.mcpEnv) {
      args.push(
        '-c',
        `mcp_servers.tboat_board.url=${JSON.stringify(deriveBoardMcpUrl(params.mcpEnv.TBOAT_MCP_URL))}`,
        '-c',
        'mcp_servers.tboat_board.bearer_token_env_var="TBOAT_MCP_TOKEN"'
      )
    }
    if (params.browserMcp) {
      args.push(
        '-c',
        `mcp_servers.tboat_browser.url=${JSON.stringify(params.browserMcp.mcpUrl)}`,
        '-c',
        'mcp_servers.tboat_browser.bearer_token_env_var="TBOAT_BROWSER_TOKEN"'
      )
    }
    if (params.computerMcp) {
      args.push(
        '-c',
        `mcp_servers.tboat_computer.url=${JSON.stringify(params.computerMcp.mcpUrl)}`,
        '-c',
        'mcp_servers.tboat_computer.bearer_token_env_var="TBOAT_COMPUTER_TOKEN"',
        '-c',
        'mcp_servers.tboat_computer.tool_timeout_sec=150'
      )
    }
    if (params.workbenchMcp) {
      args.push(
        '-c',
        `mcp_servers.tboat_workbench.url=${JSON.stringify(params.workbenchMcp.mcpUrl)}`,
        '-c',
        'mcp_servers.tboat_workbench.bearer_token_env_var="TBOAT_WORKBENCH_TOKEN"'
      )
    }
    if (params.subagentMcp) {
      args.push(
        '-c',
        `mcp_servers.tboat_subagent.url=${JSON.stringify(params.subagentMcp.mcpUrl)}`,
        '-c',
        'mcp_servers.tboat_subagent.bearer_token_env_var="TBOAT_SUBAGENT_TOKEN"',
        '-c',
        'mcp_servers.tboat_subagent.tool_timeout_sec=360'
      )
    }

    // Keep CODEX_HOME, TBOAT_MEMORY_*, TBOAT_SKILL_*, TBOAT_MCP_*, TBOAT_BROWSER_*, TBOAT_WORKBENCH_*, and TBOAT_SUBAGENT_* authoritative
    const env = buildAugmentedEnv({
      ...extraEnv,
      CODEX_HOME: codexHomeDir,
      ...(params.knowledgeMcp
        ? {
            TBOAT_MEMORY_TOKEN: params.knowledgeMcp.token,
            TBOAT_SKILL_TOKEN: params.knowledgeMcp.token
          }
        : {}),
      ...(params.mcpEnv
        ? {
            TBOAT_MCP_URL: params.mcpEnv.TBOAT_MCP_URL,
            TBOAT_MCP_TOKEN: params.mcpEnv.TBOAT_MCP_TOKEN
          }
        : {}),
      ...(params.browserMcp
        ? {
            TBOAT_BROWSER_URL: params.browserMcp.baseUrl,
            TBOAT_BROWSER_TOKEN: params.browserMcp.token
          }
        : {}),
      ...(params.computerMcp
        ? {
            TBOAT_COMPUTER_URL: params.computerMcp.baseUrl,
            TBOAT_COMPUTER_TOKEN: params.computerMcp.token,
            ...(params.computerMcp.sessionId
              ? { TBOAT_COMPUTER_SESSION_ID: params.computerMcp.sessionId }
              : {})
          }
        : {}),
      ...(params.workbenchMcp
        ? {
            TBOAT_WORKBENCH_URL: params.workbenchMcp.baseUrl,
            TBOAT_WORKBENCH_TOKEN: params.workbenchMcp.token
          }
        : {}),
      ...(params.subagentMcp
        ? {
            TBOAT_SUBAGENT_TOKEN: params.subagentMcp.token
          }
        : {})
    })
    for (const rawBinDir of [params.browserMcp?.binDir, params.computerMcp?.binDir]) {
      const binDir = rawBinDir?.trim()
      if (!binDir) continue
      const currentPath = env.PATH ?? ''
      const segments = currentPath
        .split(path.delimiter)
        .filter((s) => s.length > 0 && s !== binDir)
      env.PATH = [binDir, ...segments].join(path.delimiter)
    }

    params.signal?.throwIfAborted()
    let rtRef: CodexSessionRuntime | null = null
    const client = new JsonRpcStdioClient({
      command: bin,
      args,
      cwd: params.cwd,
      env,
      onNotification: (notif) => {
        if (rtRef) this.handleNotification(rtRef, notif)
      },
      onRequest: async (req) => {
        if (!rtRef) return { decision: 'decline' }
        return this.handleServerRequest(rtRef, req)
      },
      onExit: ({ code, stderr }) => {
        if (!rtRef) return
        if (this.runtimes.get(params.sessionId) === rtRef) {
          this.runtimes.delete(params.sessionId)
          if (this.runtimes.size === 0) {
            this.stopIdleSweepTimer()
          }
        }
        for (const [approvalId, pending] of Array.from(rtRef.pendingApprovals.entries())) {
          rtRef.pendingApprovals.delete(approvalId)
          pending.dismissSilently()
          try {
            this.emitEvent(rtRef, {
              type: 'approval_resolved',
              sessionId: rtRef.sessionId,
              ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
              approvalId,
              status: 'denied',
              chosenOption: 'cancel'
            })
          } catch {
            // ignore callback errors during exit cleanup
          }
        }
        for (const [questionId, pending] of Array.from(rtRef.pendingQuestions.entries())) {
          rtRef.pendingQuestions.delete(questionId)
          pending.dismissSilently()
          try {
            this.emitEvent(rtRef, {
              type: 'ask_question_resolved',
              sessionId: rtRef.sessionId,
              ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
              questionId,
              status: 'cancelled'
            })
          } catch {
            // ignore callback errors during exit cleanup
          }
        }
        for (const child of Array.from(rtRef.subagentThreads?.values() ?? [])) {
          if (!isSubagentActive(child)) continue
          child.activeTurnId = null
          child.stopOnStart = false
          child.closed = true
          child.unsubscribed = true
          child.subscribedViaResume = false
          child.status = code === 0 ? 'interrupted' : 'errored'
          try {
            this.emitEvent(rtRef, {
              type: 'subagent_updated',
              sessionId: rtRef.sessionId,
              messageId: child.messageId,
              agent: {
                id: child.id,
                source: 'native',
                agentType: 'codex',
                ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
                status: child.status,
                updatedAt: new Date().toISOString()
              }
            })
          } catch {
            // ignore callback errors during exit cleanup
          }
        }
        rtRef.subagentThreads?.clear()
        if (rtRef.activeTurn) {
          const turn = rtRef.activeTurn
          rtRef.activeTurn = null
          const detail = stderr.trim().slice(-300)
          turn.rejectTurn(
            new Error(
              detail
                ? tMain('adapter.error.codexExitedWithDetail', { code: code ?? 'null', detail })
                : tMain('adapter.error.codexExited', { code: code ?? 'null' })
            )
          )
        }
      }
    })

    const rt: CodexSessionRuntime = {
      sessionId: params.sessionId,
      client,
      codexHomeDir,
      threadId: null,
      threadModel: null,
      cwd: params.cwd,
      permissionMode: params.permissionMode,
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      serviceTier: params.serviceTier,
      runtimeFingerprint: desiredFp,
      allowNativeMemories: params.allowNativeMemories ?? false,
      hasKnowledgeMcp: Boolean(params.knowledgeMcp || params.mcpEnv),
      hasTboatMcp: Boolean(params.mcpEnv),
      hasBrowserMcp: Boolean(params.browserMcp),
      hasComputerMcp: Boolean(params.computerMcp),
      hasWorkbenchMcp: Boolean(params.workbenchMcp),
      hasSubagentMcp: Boolean(params.subagentMcp),
      envFingerprint: desiredEnvFp,
      lastUsedAt: Date.now(),
      initializing: true,
      onEvent:
        !params.knowledgeExtractionOnly && !params.declineAllApprovals
          ? params.callbacks.onEvent
          : undefined,
      activeTurn: null,
      pendingApprovals: new Map(),
      pendingQuestions: new Map(),
      deniedForkThreadIds: new Set(),
      subagentThreads: new Map()
    }
    rtRef = rt
    this.runtimes.set(params.sessionId, rt)
    this.ensureIdleSweepTimer()

    try {
      await client.request(
        'initialize',
        {
          clientInfo: { name: 'tboat', title: 'TBoat', version: '0.1.0' },
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
            mcpServerOpenaiFormElicitation: false
          }
        },
        20_000
      )
      client.notify('initialized')
      rt.initializing = false
      rt.lastUsedAt = Date.now()
      return rt
    } catch (err) {
      await this.closeSession(params.sessionId)
      throw err
    }
  }

  private async ensureThread(
    rt: CodexSessionRuntime,
    params: AgentSendTurnParams
  ): Promise<string> {
    if (params.resetThread) {
      this.unsubscribeAllChildren(rt)
      rt.threadId = null
      rt.threadModel = null
    } else if (params.externalThreadId && rt.threadId && rt.threadId !== params.externalThreadId) {
      // Switching to a different cached thread on the same warm runtime (e.g. utility LRU switch)
      this.unsubscribeAllChildren(rt)
      rt.threadId = null
      rt.threadModel = null
    }
    if (rt.threadId) return rt.threadId
    rt.usageTotal = null

    const approvalPolicy = params.permissionMode === 'full_auto' ? 'never' : 'on-request'
    const sandbox = resolveCodexSandboxMode(params.permissionMode, params.sandboxOverride)
    const configObj: Record<string, string | boolean> = {
      ...nativeMemoryConfig(rt.allowNativeMemories)
    }
    if (params.mcpEnv) {
      configObj['shell_environment_policy.set.TBOAT_MCP_URL'] = params.mcpEnv.TBOAT_MCP_URL
      configObj['shell_environment_policy.set.TBOAT_MCP_TOKEN'] = params.mcpEnv.TBOAT_MCP_TOKEN
    }
    if (params.browserMcp) {
      configObj['shell_environment_policy.set.TBOAT_BROWSER_URL'] = params.browserMcp.baseUrl
      configObj['shell_environment_policy.set.TBOAT_BROWSER_TOKEN'] = params.browserMcp.token
    }
    if (params.computerMcp) {
      configObj['shell_environment_policy.set.TBOAT_COMPUTER_URL'] = params.computerMcp.baseUrl
      if (params.computerMcp.sessionId) {
        configObj['shell_environment_policy.set.TBOAT_COMPUTER_SESSION_ID'] =
          params.computerMcp.sessionId
      }
      // Omit TBOAT_COMPUTER_TOKEN from shell_environment_policy in read-only sandbox turns
      // (plan mode / read-only utility sessions) so shell commands cannot invoke the REST API directly.
      if (sandbox !== 'read-only') {
        configObj['shell_environment_policy.set.TBOAT_COMPUTER_TOKEN'] = params.computerMcp.token
      }
    }
    if (params.workbenchMcp) {
      configObj['shell_environment_policy.set.TBOAT_WORKBENCH_URL'] = params.workbenchMcp.baseUrl
      configObj['shell_environment_policy.set.TBOAT_WORKBENCH_TOKEN'] = params.workbenchMcp.token
    }
    // Intentionally omit TBOAT_SUBAGENT_TOKEN from shell_environment_policy so shell commands cannot spoof tboat_subagent MCP calls.
    const config = Object.keys(configObj).length > 0 ? configObj : undefined
    // runtimeWorkspaceRoots replaces the entire list; an explicitly cleared
    // list must also drop roots retained by an earlier thread/resume.
    const roots = params.additionalDirectories
      ? { runtimeWorkspaceRoots: [params.cwd, ...params.additionalDirectories] }
      : {}

    if (params.externalThreadId) {
      try {
        const resumed = (await rt.client.request(
          'thread/resume',
          {
            threadId: params.externalThreadId,
            cwd: params.cwd,
            ...roots,
            approvalPolicy,
            sandbox,
            excludeTurns: true,
            ...(params.modelId ? { model: params.modelId } : {}),
            ...(config ? { config } : {})
          },
          20_000
        )) as { thread?: { id?: string }; model?: string } | null
        const id = resumed?.thread?.id || params.externalThreadId
        rt.threadId = id
        if (typeof resumed?.model === 'string' && resumed.model.trim()) {
          rt.threadModel = resumed.model.trim()
        }
        params.callbacks.onExternalThreadId(id)
        return id
      } catch (err) {
        if (params.failOnResumeMiss) {
          throw new ThreadResumeMissError(
            params.externalThreadId,
            `Failed to resume Codex thread ${params.externalThreadId}: ${err instanceof Error ? err.message : String(err)}`
          )
        }
        // Fallback transparently to thread/start if rollout missing or archived
      }
    }

    const developerInstructions =
      params.systemContext?.trim() || params.fallbackSystemContext?.trim() || undefined
    const started = (await rt.client.request(
      'thread/start',
      {
        cwd: params.cwd,
        ...roots,
        threadSource: 'user',
        approvalPolicy,
        sandbox,
        ...(params.modelId ? { model: params.modelId } : {}),
        ...(params.serviceTier === 'priority' ? { serviceTier: 'priority' } : {}),
        ...(developerInstructions ? { developerInstructions } : {}),
        ...(config ? { config } : {})
      },
      20_000
    )) as { thread?: { id?: string }; model?: string } | null

    const id = started?.thread?.id
    if (!id) throw new Error(tMain('adapter.error.codexNoThreadId'))
    rt.threadId = id
    rt.usageTotal = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, totalTokens: 0 }
    if (typeof started?.model === 'string' && started.model.trim()) {
      rt.threadModel = started.model.trim()
    }
    params.callbacks.onExternalThreadId(id)
    return id
  }

  private emitEvent(rt: CodexSessionRuntime, event: AgentStreamEvent): void {
    const emitter = rt.activeTurn?.callbacks.onEvent ?? rt.onEvent
    emitter?.(event)
  }

  private canTrackSubagents(rt: CodexSessionRuntime): ActiveTurnState | null {
    const turn = rt.activeTurn
    if (
      !turn ||
      !turn.threadId ||
      turn.declineAllApprovals ||
      turn.knowledgeExtractionOnly ||
      turn.compaction
    ) {
      return null
    }
    return turn
  }

  private registerSubagentThread(
    rt: CodexSessionRuntime,
    turn: ActiveTurnState,
    childId: string,
    patch: {
      parentSubagentId?: string | null
      title?: string | null
      description?: string | null
      role?: string | null
      model?: string | null
      cwd?: string | null
      status?: string
      sawLiveLifecycle?: boolean
      allowCrossTurnRebind?: boolean
    }
  ): CodexSubagentState | null {
    const trimmed = childId.trim()
    if (!trimmed || trimmed === turn.threadId || rt.deniedForkThreadIds?.has(trimmed)) return null
    const subagentThreads = (rt.subagentThreads ??= new Map())
    const cleanTitle = sanitizeCodexSubagentText(patch.title) ?? null
    const cleanDescription = sanitizeCodexSubagentText(patch.description) ?? null
    const nowMs = Date.now()
    let state = subagentThreads.get(trimmed)
    if (!state) {
      state = {
        id: trimmed,
        parentSubagentId: patch.parentSubagentId ?? null,
        messageId: turn.messageId,
        activeTurnId: null,
        title: cleanTitle,
        description: cleanDescription,
        role: patch.role ?? null,
        model: patch.model ?? null,
        cwd: patch.cwd ?? null,
        status: patch.status ?? 'pendingInit',
        subscribedViaResume: false,
        sawLiveLifecycle: Boolean(patch.sawLiveLifecycle),
        lastActivityAt: nowMs,
        activeThinkingId: null,
        activeTextId: null,
        emittedThinkingItems: new Set(),
        emittedTextItems: new Set(),
        startedToolItems: new Set(),
        commentaryTextItems: new Set()
      }
      subagentThreads.set(trimmed, state)
    } else {
      state.lastActivityAt = nowMs
      if (
        state.messageId !== turn.messageId &&
        (!TERMINAL_SUBAGENT_STATUSES.has(state.status) || patch.allowCrossTurnRebind)
      ) {
        state.messageId = turn.messageId
        state.activeThinkingId = null
        state.activeTextId = null
        state.emittedThinkingItems.clear()
        state.emittedTextItems.clear()
        state.startedToolItems.clear()
        state.commentaryTextItems.clear()
        if (patch.status && !TERMINAL_SUBAGENT_STATUSES.has(patch.status)) {
          state.stopOnStart = false
          state.closed = false
          state.unsubscribed = false
        }
      }
      // Never overwrite an already-registered child's parentSubagentId (prevents sibling reparenting).
      if (cleanTitle) state.title = cleanTitle
      if (cleanDescription) state.description = cleanDescription
      if (patch.role) state.role = patch.role
      if (patch.model) state.model = patch.model
      if (patch.cwd) state.cwd = patch.cwd
      if (patch.status && !(state.stopOnStart && !TERMINAL_SUBAGENT_STATUSES.has(patch.status))) {
        state.status = patch.status
      }
      if (patch.sawLiveLifecycle) state.sawLiveLifecycle = true
    }
    return state
  }

  private ensureChildSubscribed(rt: CodexSessionRuntime, child: CodexSubagentState): void {
    if (child.subscribedViaResume || child.sawLiveLifecycle || !rt.client.isAlive) return
    child.subscribedViaResume = true
    child.closed = false
    child.unsubscribed = false
    void rt.client
      .request('thread/resume', { threadId: child.id, excludeTurns: true }, 10_000)
      .then((res) => {
        const obj = res as { thread?: Record<string, unknown>; model?: string } | null
        const thread = obj?.thread
        if (!thread || !rt.subagentThreads?.has(child.id)) return
        const title =
          sanitizeCodexSubagentText(thread.name) ??
          sanitizeCodexSubagentText(thread.agentNickname) ??
          null
        const role =
          typeof thread.agentRole === 'string' && thread.agentRole.trim()
            ? thread.agentRole.trim()
            : null
        const model =
          (typeof obj?.model === 'string' && obj.model.trim()) ||
          (typeof thread.model === 'string' && thread.model.trim()) ||
          null
        const cwd =
          typeof thread.cwd === 'string' && thread.cwd.trim() ? thread.cwd.trim() : null
        let changed = false
        if (title && !child.title) {
          child.title = title
          changed = true
        }
        if (role && !child.role) {
          child.role = role
          changed = true
        }
        if (model && model !== child.model) {
          child.model = model
          changed = true
        }
        if (cwd && !child.cwd) {
          child.cwd = cwd
          changed = true
        }
        if (changed) {
          this.emitEvent(rt, {
            type: 'subagent_updated',
            sessionId: rt.sessionId,
            messageId: child.messageId,
            agent: {
              id: child.id,
              source: 'native',
              agentType: 'codex',
              ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
              ...(child.title ? { title: child.title } : {}),
              ...(child.role ? { role: child.role } : {}),
              ...(child.model ? { model: child.model } : {}),
              ...(child.cwd ? { cwd: child.cwd } : {}),
              updatedAt: new Date().toISOString()
            }
          })
        }
      })
      .catch(() => {
        child.subscribedViaResume = false
      })
  }

  private unsubscribeChildThread(rt: CodexSessionRuntime, child: CodexSubagentState): void {
    if (
      child.unsubscribed ||
      child.closed ||
      child.status === 'shutdown' ||
      child.status === 'notFound'
    ) {
      child.subscribedViaResume = false
      return
    }
    child.unsubscribed = true
    child.subscribedViaResume = false
    if (!rt.client.isAlive) return
    void rt.client
      .request('thread/unsubscribe', { threadId: child.id }, 5_000)
      .catch(() => undefined)
  }

  private unsubscribeAllChildren(rt: CodexSessionRuntime): void {
    if (!rt.subagentThreads) return
    for (const child of rt.subagentThreads.values()) {
      this.unsubscribeChildThread(rt, child)
    }
    rt.subagentThreads.clear()
  }

  private closeChildThinking(rt: CodexSessionRuntime, child: CodexSubagentState): void {
    if (!child.activeThinkingId) return
    const blockId = child.activeThinkingId
    child.activeThinkingId = null
    this.emitEvent(rt, {
      type: 'thinking_completed',
      sessionId: rt.sessionId,
      messageId: child.messageId,
      subagentId: child.id,
      blockId
    })
  }

  private cancelPendingPromptsForSubagent(rt: CodexSessionRuntime, subagentId: string): void {
    for (const [approvalId, pending] of Array.from(rt.pendingApprovals.entries())) {
      if (pending.subagentId !== subagentId) continue
      rt.pendingApprovals.delete(approvalId)
      pending.resolve('cancel')
      this.emitEvent(rt, {
        type: 'approval_resolved',
        sessionId: rt.sessionId,
        subagentId,
        approvalId,
        status: 'denied',
        chosenOption: 'cancel'
      })
    }
    for (const [questionId, pending] of Array.from(rt.pendingQuestions.entries())) {
      if (pending.subagentId !== subagentId) continue
      rt.pendingQuestions.delete(questionId)
      pending.resolve({ answers: {} })
      this.emitEvent(rt, {
        type: 'ask_question_resolved',
        sessionId: rt.sessionId,
        subagentId,
        questionId,
        status: 'cancelled'
      })
    }
  }

  private handleServerRequestResolved(
    rt: CodexSessionRuntime,
    threadId: string | null,
    requestId: unknown
  ): void {
    const reqKey = String(requestId)
    let matched = false
    for (const [approvalId, pending] of Array.from(rt.pendingApprovals.entries())) {
      if (pending.rpcRequestId === undefined || String(pending.rpcRequestId) !== reqKey) continue
      if (threadId && pending.threadId && pending.threadId !== threadId) continue
      matched = true
      rt.pendingApprovals.delete(approvalId)
      pending.dismissSilently()
      this.emitEvent(rt, {
        type: 'approval_resolved',
        sessionId: rt.sessionId,
        ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
        approvalId,
        status: 'denied',
        chosenOption: 'cancel'
      })
    }
    for (const [questionId, pending] of Array.from(rt.pendingQuestions.entries())) {
      if (pending.rpcRequestId === undefined || String(pending.rpcRequestId) !== reqKey) continue
      if (threadId && pending.threadId && pending.threadId !== threadId) continue
      matched = true
      rt.pendingQuestions.delete(questionId)
      pending.dismissSilently()
      this.emitEvent(rt, {
        type: 'ask_question_resolved',
        sessionId: rt.sessionId,
        ...(pending.subagentId ? { subagentId: pending.subagentId } : {}),
        questionId,
        status: 'cancelled'
      })
    }
    if (matched) {
      rt.lastUsedAt = Date.now()
    }
  }

  private resolveCollabTargetLabel(
    rt: CodexSessionRuntime,
    id: string,
    stateEntry?: Record<string, unknown>,
    singleTargetItem?: Record<string, unknown> | null
  ): string {
    const child = rt.subagentThreads?.get(id)
    const candidates: Array<unknown> = [
      stateEntry?.agentPath,
      stateEntry?.agent_path,
      stateEntry?.agentNickname,
      stateEntry?.agent_nickname,
      stateEntry?.name,
      stateEntry?.title,
      child?.title,
      singleTargetItem?.agentPath,
      singleTargetItem?.agent_path,
      singleTargetItem?.agentNickname,
      singleTargetItem?.agent_nickname,
      singleTargetItem?.nickname,
      singleTargetItem?.name,
      child?.role,
      singleTargetItem?.agentRole,
      singleTargetItem?.agent_role
    ]
    for (const candidate of candidates) {
      const label = extractCodexSubagentTargetLabel(typeof candidate === 'string' ? candidate : null)
      if (label) return label
    }
    return formatShortSubagentId(id)
  }

  private buildCollabToolInput(item: Record<string, unknown>): string | undefined {
    const cleanPrompt =
      sanitizeCodexSubagentText(item.prompt) ??
      sanitizeCodexSubagentText(item.message) ??
      sanitizeCodexSubagentText(item.input) ??
      sanitizeCodexSubagentText(item.text)
    if (!cleanPrompt) return undefined
    return truncateCollabText(cleanPrompt, MAX_COLLAB_INPUT_CHARS)
  }

  private buildCollabToolOutput(
    rt: CodexSessionRuntime,
    item: Record<string, unknown>,
    targetIds: readonly string[],
    states: Record<string, Record<string, unknown>>
  ): string | undefined {
    const lines: string[] = []
    for (const id of targetIds) {
      const state = states[id]
      const label = this.resolveCollabTargetLabel(
        rt,
        id,
        state,
        targetIds.length === 1 ? item : null
      )
      const status =
        typeof state?.status === 'string' && state.status.trim()
          ? state.status.trim()
          : rt.subagentThreads?.get(id)?.status
      const cleanMessage = sanitizeCodexSubagentText(state?.message)
      const cleanError = sanitizeCodexSubagentText(state?.error)
      const detailText = cleanError ?? cleanMessage
      if (status && detailText) {
        lines.push(`${label} (${status}): ${truncateCollabText(detailText, MAX_COLLAB_OUTPUT_LINE_CHARS)}`)
      } else if (detailText) {
        lines.push(`${label}: ${truncateCollabText(detailText, MAX_COLLAB_OUTPUT_LINE_CHARS)}`)
      } else if (status) {
        lines.push(`${label} (${status})`)
      }
    }
    const rawItemError =
      typeof item.error === 'string'
        ? sanitizeCodexSubagentText(item.error)
        : item.error && typeof item.error === 'object' && 'message' in item.error
          ? sanitizeCodexSubagentText((item.error as { message?: unknown }).message)
          : undefined
    if (rawItemError) {
      lines.push(truncateCollabText(rawItemError, MAX_COLLAB_OUTPUT_LINE_CHARS))
    }
    return lines.length > 0 ? lines.join('\n') : undefined
  }

  private emitParentCollabTimelineBlock(
    rt: CodexSessionRuntime,
    turn: ActiveTurnState,
    params: {
      blockId: string
      phase: 'started' | 'completed'
      title: string
      input?: string
      output?: string
      failed?: boolean
      durationMs?: number | null
    }
  ): void {
    const { blockId, phase, title, input, output, failed, durationMs } = params
    if (phase === 'started') {
      if (turn.startedToolItems.has(blockId)) return
      this.closeActiveThinking(rt)
      turn.startedToolItems.add(blockId)
      turn.callbacks.onEvent({
        type: 'tool_call_started',
        sessionId: rt.sessionId,
        messageId: turn.messageId,
        blockId,
        name: CODEX_COLLAB_TOOL_NAME,
        title,
        kind: CODEX_SUBAGENT_COLLAB_BLOCK_KIND,
        ...(input ? { input } : {})
      })
      return
    }

    const completedItems = (turn.completedCollabItems ??= new Set())
    if (completedItems.has(blockId)) return
    completedItems.add(blockId)
    if (!turn.startedToolItems.has(blockId)) {
      this.closeActiveThinking(rt)
      turn.startedToolItems.add(blockId)
      turn.callbacks.onEvent({
        type: 'tool_call_started',
        sessionId: rt.sessionId,
        messageId: turn.messageId,
        blockId,
        name: CODEX_COLLAB_TOOL_NAME,
        title,
        kind: CODEX_SUBAGENT_COLLAB_BLOCK_KIND,
        ...(input ? { input } : {})
      })
    }
    turn.callbacks.onEvent({
      type: 'tool_call_completed',
      sessionId: rt.sessionId,
      messageId: turn.messageId,
      blockId,
      status: failed ? 'failed' : 'completed',
      ...(output ? { output } : {}),
      exitCode: null,
      durationMs: typeof durationMs === 'number' ? durationMs : null
    })
  }

  private handleCollabOrSubagentActivityItem(
    rt: CodexSessionRuntime,
    turn: ActiveTurnState,
    item: Record<string, unknown>,
    senderSubagentId: string | null,
    phase: 'started' | 'completed' = 'started'
  ): boolean {
    const itemType = String(item.type ?? '')
    const nowIso = new Date().toISOString()

    if (itemType === 'collabAgentToolCall') {
      const tool = typeof item.tool === 'string' ? item.tool : undefined
      const isSpawn = Boolean(tool && CODEX_COLLAB_SPAWN_TOOLS.has(tool))
      const isClose = Boolean(tool && CODEX_COLLAB_CLOSE_TOOLS.has(tool))
      const isNonSpawnLifecycleTool = Boolean(tool && CODEX_COLLAB_NON_SPAWN_LIFECYCLE_TOOLS.has(tool))
      const subscribableCollabTool = Boolean(tool && CODEX_COLLAB_SUBSCRIBABLE_TOOLS.has(tool))
      const candidateParentSubagentId = isSpawn ? senderSubagentId : null
      const prompt = sanitizeCodexSubagentText(item.prompt)
      const model = sanitizeCodexSubagentText(item.model)
      const rawItemStatus = String(item.status ?? (phase === 'completed' ? 'completed' : 'running')).toLowerCase()
      const itemFailed =
        phase === 'completed' &&
        (rawItemStatus.includes('fail') || rawItemStatus.includes('err') || Boolean(item.error))

      const receiverThreadIds = Array.isArray(item.receiverThreadIds)
        ? item.receiverThreadIds
            .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
            .map((v) => v.trim())
        : []
      const states: Record<string, Record<string, unknown>> =
        item.agentsStates && typeof item.agentsStates === 'object'
          ? (item.agentsStates as Record<string, Record<string, unknown>>)
          : {}
      const targetIds = Array.from(new Set([...receiverThreadIds, ...Object.keys(states)])).filter(
        (id) => Boolean(id) && id !== turn.threadId && !rt.deniedForkThreadIds?.has(id)
      )

      const singleTargetItem = targetIds.length === 1 ? item : null
      for (const id of targetIds) {
        const state = states[id]
        const existing = rt.subagentThreads?.get(id)
        const prevTitle = existing?.title ?? null
        const prevModel = existing?.model ?? null
        const stateStatus =
          typeof state?.status === 'string' && state.status.trim() ? state.status.trim() : undefined
        const rawStatus =
          stateStatus ??
          (isSpawn ? 'pendingInit' : isClose && phase === 'completed' && !itemFailed ? 'shutdown' : undefined)
        const suppressNonTerminalStatus = Boolean(
          existing &&
            rawStatus &&
            !TERMINAL_SUBAGENT_STATUSES.has(rawStatus) &&
            (TERMINAL_SUBAGENT_STATUSES.has(existing.status) ||
              (existing.sawLiveLifecycle &&
                (isNonSpawnLifecycleTool || existing.status === 'requires_action')))
        )
        const effectiveStatus = suppressNonTerminalStatus ? undefined : rawStatus
        const cleanMessage = sanitizeCodexSubagentText(state?.message)
        const cleanError = sanitizeCodexSubagentText(state?.error)
        const candidateTitle =
          sanitizeCodexSubagentText(state?.agentPath) ??
          sanitizeCodexSubagentText(state?.agentNickname) ??
          sanitizeCodexSubagentText(state?.name) ??
          sanitizeCodexSubagentText(state?.title) ??
          sanitizeCodexSubagentText(singleTargetItem?.agentPath) ??
          sanitizeCodexSubagentText(singleTargetItem?.agentNickname) ??
          sanitizeCodexSubagentText(singleTargetItem?.nickname) ??
          undefined

        const effectiveModel =
          model ??
          (!existing?.model
            ? (rt.modelId ?? rt.threadModel ?? this.cachedCatalog?.defaultModelId ?? undefined)
            : undefined)
        const child = this.registerSubagentThread(rt, turn, id, {
          parentSubagentId: candidateParentSubagentId,
          title: candidateTitle,
          description: isSpawn && prompt ? prompt : undefined,
          model: effectiveModel,
          status: effectiveStatus,
          allowCrossTurnRebind: subscribableCollabTool
        })
        if (
          child &&
          subscribableCollabTool &&
          !child.sawLiveLifecycle &&
          !child.closed &&
          child.status !== 'shutdown' &&
          child.status !== 'cancelled' &&
          (!stateStatus || !TERMINAL_SUBAGENT_STATUSES.has(stateStatus))
        ) {
          this.ensureChildSubscribed(rt, child)
        }
        if (child && effectiveStatus && TERMINAL_SUBAGENT_STATUSES.has(effectiveStatus)) {
          this.cancelPendingPromptsForSubagent(rt, child.id)
        }
        const emittedStatus =
          child?.stopOnStart && child.status === 'cancelled' ? 'cancelled' : effectiveStatus
        const shouldEmitUpdate =
          !existing ||
          emittedStatus !== undefined ||
          Boolean(isSpawn && prompt) ||
          Boolean(effectiveModel && effectiveModel !== prevModel) ||
          Boolean(candidateTitle && candidateTitle !== prevTitle) ||
          Boolean(cleanMessage) ||
          Boolean(cleanError)
        if (shouldEmitUpdate) {
          const agentPayload: NativeSubagent = {
            id,
            source: 'native',
            agentType: 'codex',
            ...(child?.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
            ...(candidateTitle ? { title: candidateTitle } : {}),
            ...(isSpawn && prompt ? { description: prompt } : {}),
            ...(effectiveModel ? { model: effectiveModel } : {}),
            ...(emittedStatus ? { status: emittedStatus } : {}),
            ...(cleanMessage ? { message: cleanMessage } : {}),
            ...(cleanError ? { error: cleanError } : {}),
            updatedAt: nowIso
          }
          this.emitEvent(rt, {
            type: 'subagent_updated',
            sessionId: rt.sessionId,
            messageId: turn.messageId,
            agent: agentPayload
          })
        }
      }

      if (senderSubagentId === null) {
        const covered = (turn.coveredSubagentCollabActions ??= new Set())
        const toolCategory = tool ? CODEX_COLLAB_TOOL_ACTIVITY_CATEGORY[tool] : undefined
        for (const id of targetIds) {
          if (toolCategory) covered.add(`${id}:${toolCategory}`)
          const st = typeof states[id]?.status === 'string' ? states[id]!.status : undefined
          if (st && TERMINAL_SUBAGENT_STATUSES.has(st)) {
            covered.add(`${id}:${st}`)
          }
        }
        const targetLabels = targetIds.map((id) =>
          this.resolveCollabTargetLabel(rt, id, states[id], singleTargetItem)
        )
        if (targetLabels.length === 0) {
          const fallbackLabel =
            extractCodexSubagentTargetLabel(
              typeof item.agentPath === 'string'
                ? item.agentPath
                : typeof item.agentNickname === 'string'
                  ? item.agentNickname
                  : typeof item.nickname === 'string'
                    ? item.nickname
                    : typeof item.name === 'string'
                      ? item.name
                      : null
            ) ?? null
          if (fallbackLabel) targetLabels.push(fallbackLabel)
        }
        const blockId =
          typeof item.id === 'string' && item.id.trim()
            ? item.id.trim()
            : `collab-${randomUUID()}`
        this.emitParentCollabTimelineBlock(rt, turn, {
          blockId,
          phase,
          title: formatCodexCollabToolTitle(tool, targetLabels),
          input: this.buildCollabToolInput(item),
          output:
            phase === 'completed'
              ? this.buildCollabToolOutput(rt, item, targetIds, states)
              : undefined,
          failed: itemFailed,
          durationMs: typeof item.durationMs === 'number' ? item.durationMs : null
        })
      }
      return true
    }

    if (itemType === 'subAgentActivity') {
      const agentThreadId =
        typeof item.agentThreadId === 'string' && item.agentThreadId.trim()
          ? item.agentThreadId.trim()
          : ''
      if (!agentThreadId || agentThreadId === turn.threadId || rt.deniedForkThreadIds?.has(agentThreadId)) {
        return true
      }
      const kind = typeof item.kind === 'string' ? item.kind : 'started'
      const isStartActivity = kind === 'started'
      const candidateParentSubagentId = isStartActivity ? senderSubagentId : null
      const existing = rt.subagentThreads?.get(agentThreadId)
      const prevTitle = existing?.title ?? null
      const prevModel = existing?.model ?? null
      const rawStatus = mapCodexSubAgentActivityStatus(kind)
      const suppressNonTerminalStatus = Boolean(
        existing &&
          rawStatus &&
          !TERMINAL_SUBAGENT_STATUSES.has(rawStatus) &&
          (TERMINAL_SUBAGENT_STATUSES.has(existing.status) || existing.sawLiveLifecycle)
      )
      const effectiveStatus = suppressNonTerminalStatus ? undefined : rawStatus
      const initialStatusForNew = effectiveStatus ?? 'idle'
      const agentPath = sanitizeCodexSubagentText(item.agentPath) ?? null
      const model = sanitizeCodexSubagentText(item.model)
      const cleanMessage =
        sanitizeCodexSubagentText(item.message) ?? sanitizeCodexSubagentText(item.summary)

      const child = this.registerSubagentThread(rt, turn, agentThreadId, {
        parentSubagentId: candidateParentSubagentId,
        title: agentPath,
        model,
        status: existing ? effectiveStatus : initialStatusForNew,
        allowCrossTurnRebind: isStartActivity || kind === 'interacted'
      })
      if (
        child &&
        (isStartActivity || kind === 'interacted') &&
        !child.sawLiveLifecycle &&
        !child.closed &&
        child.status !== 'shutdown' &&
        child.status !== 'cancelled' &&
        (!effectiveStatus || !TERMINAL_SUBAGENT_STATUSES.has(effectiveStatus))
      ) {
        this.ensureChildSubscribed(rt, child)
      }
      if (child && effectiveStatus && TERMINAL_SUBAGENT_STATUSES.has(effectiveStatus)) {
        this.cancelPendingPromptsForSubagent(rt, child.id)
      }
      const emittedStatus =
        child?.stopOnStart && child.status === 'cancelled'
          ? 'cancelled'
          : existing
            ? effectiveStatus
            : child?.status
      const shouldEmitUpdate =
        !existing ||
        emittedStatus !== undefined ||
        Boolean(agentPath && agentPath !== prevTitle) ||
        Boolean(model && model !== prevModel) ||
        Boolean(cleanMessage)
      if (shouldEmitUpdate) {
        this.emitEvent(rt, {
          type: 'subagent_updated',
          sessionId: rt.sessionId,
          messageId: turn.messageId,
          agent: {
            id: agentThreadId,
            source: 'native',
            agentType: 'codex',
            ...(child?.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
            ...(agentPath ? { title: agentPath } : {}),
            ...(model ? { model } : {}),
            ...(emittedStatus ? { status: emittedStatus } : {}),
            ...(cleanMessage ? { message: cleanMessage } : {}),
            updatedAt: nowIso
          }
        })
      }

      if (senderSubagentId === null) {
        const category = CODEX_SUBAGENT_ACTIVITY_CATEGORY[kind]
        const blockId =
          typeof item.id === 'string' && item.id.trim()
            ? item.id.trim()
            : `activity-${agentThreadId}-${kind}`
        const alreadyStartedBySelf = turn.startedToolItems.has(blockId)
        const covered = (turn.coveredSubagentCollabActions ??= new Set())
        const coveredKey = category ? `${agentThreadId}:${category}` : null
        if (category && (alreadyStartedBySelf || !coveredKey || !covered.has(coveredKey))) {
          if (coveredKey) covered.add(coveredKey)
          const targetLabel = this.resolveCollabTargetLabel(rt, agentThreadId, undefined, item)
          this.emitParentCollabTimelineBlock(rt, turn, {
            blockId,
            phase,
            title: formatCodexCollabToolTitle(kind, [targetLabel]),
            input: cleanMessage ? truncateCollabText(cleanMessage, MAX_COLLAB_INPUT_CHARS) : undefined,
            output:
              phase === 'completed' && cleanMessage
                ? truncateCollabText(cleanMessage, MAX_COLLAB_OUTPUT_LINE_CHARS)
                : undefined,
            failed: kind === 'interrupted',
            durationMs: typeof item.durationMs === 'number' ? item.durationMs : null
          })
        }
      }
      return true
    }

    return false
  }

  private handleChildNotification(
    rt: CodexSessionRuntime,
    child: CodexSubagentState,
    method: string,
    p: Record<string, unknown>
  ): void {
    const nowMs = Date.now()
    rt.lastUsedAt = nowMs
    child.lastActivityAt = nowMs
    // Explicitly ignore parent-only telemetry/goal/retry notifications on child threads
    if (
      method === 'thread/tokenUsage/updated' ||
      method === 'turn/diff/updated' ||
      method === 'thread/goal/updated' ||
      method === 'thread/goal/cleared' ||
      method === 'error'
    ) {
      return
    }

    if (
      method === 'thread/status/changed' ||
      method.startsWith('turn/') ||
      method.startsWith('item/')
    ) {
      child.sawLiveLifecycle = true
    }

    const nowIso = new Date().toISOString()

    if (method === 'thread/status/changed') {
      const mapped = mapCodexThreadStatus(p.status, child.status)
      if (
        mapped &&
        mapped !== child.status &&
        !((child.stopOnStart || child.status === 'cancelled') && !TERMINAL_SUBAGENT_STATUSES.has(mapped))
      ) {
        const restartedFromTerminal =
          TERMINAL_SUBAGENT_STATUSES.has(child.status) && !TERMINAL_SUBAGENT_STATUSES.has(mapped)
        child.status = mapped
        this.emitEvent(rt, {
          type: 'subagent_updated',
          sessionId: rt.sessionId,
          messageId: child.messageId,
          agent: {
            id: child.id,
            source: 'native',
            agentType: 'codex',
            ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
            status: mapped,
            ...(restartedFromTerminal ? { error: null } : {}),
            updatedAt: nowIso
          }
        })
      }
      return
    }

    if (method === 'thread/closed') {
      this.closeChildThinking(rt, child)
      child.activeTurnId = null
      child.stopOnStart = false
      child.closed = true
      child.unsubscribed = true
      child.subscribedViaResume = false
      this.cancelPendingPromptsForSubagent(rt, child.id)
      child.status = 'shutdown'
      this.emitEvent(rt, {
        type: 'subagent_updated',
        sessionId: rt.sessionId,
        messageId: child.messageId,
        agent: {
          id: child.id,
          source: 'native',
          agentType: 'codex',
          ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
          status: 'shutdown',
          updatedAt: nowIso
        }
      })
      return
    }

    if (method === 'turn/plan/updated') {
      const rawPlan = Array.isArray(p.plan) ? (p.plan as Array<Record<string, unknown>>) : []
      const planSteps: PlanStep[] = rawPlan
        .filter((s) => typeof s.step === 'string' && s.step.trim())
        .map((s, idx) => {
          const st = String(s.status ?? 'pending')
          const status: PlanStep['status'] =
            st === 'completed'
              ? 'completed'
              : st === 'inProgress' || st === 'in_progress'
                ? 'in_progress'
                : 'pending'
          return {
            id: `plan-${idx + 1}`,
            content: String(s.step).trim(),
            status
          }
        })
      this.emitEvent(rt, {
        type: 'plan_updated',
        sessionId: rt.sessionId,
        messageId: child.messageId,
        subagentId: child.id,
        planSteps
      })
      return
    }

    if (method === 'turn/started') {
      const turnObj = p.turn as { id?: string } | undefined
      const startedTurnId = turnObj?.id ?? null
      if (child.stopOnStart) {
        child.stopOnStart = false
        child.activeTurnId = null
        child.status = 'cancelled'
        if (startedTurnId && rt.client.isAlive) {
          void rt.client
            .request('turn/interrupt', { threadId: child.id, turnId: startedTurnId }, 5_000)
            .catch(() => undefined)
        }
        return
      }
      if (startedTurnId) child.activeTurnId = startedTurnId
      child.status = 'running'
      this.emitEvent(rt, {
        type: 'subagent_updated',
        sessionId: rt.sessionId,
        messageId: child.messageId,
        agent: {
          id: child.id,
          source: 'native',
          agentType: 'codex',
          ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
          status: 'running',
          error: null,
          updatedAt: nowIso
        }
      })
      return
    }

    if (method === 'turn/completed') {
      this.closeChildThinking(rt, child)
      const turnObj = (p.turn ?? {}) as { id?: string; status?: string; error?: unknown }
      if (!child.activeTurnId || !turnObj.id || child.activeTurnId === turnObj.id) {
        child.activeTurnId = null
      }
      const rawStatus = String(turnObj.status ?? 'completed').toLowerCase()
      const failed = rawStatus === 'failed'
      const interrupted = rawStatus === 'interrupted'
      const status = failed
        ? 'errored'
        : interrupted
          ? child.status === 'cancelled'
            ? 'cancelled'
            : 'interrupted'
          : 'completed'
      const errMsg = failed
        ? typeof turnObj.error === 'string'
          ? turnObj.error
          : turnObj.error && typeof turnObj.error === 'object' && 'message' in turnObj.error
            ? String((turnObj.error as { message: unknown }).message)
            : tMain('adapter.error.codexFailed')
        : null
      child.stopOnStart = false
      child.status = status
      this.cancelPendingPromptsForSubagent(rt, child.id)
      // NEVER finish or resolve the parent turn when a child thread's turn completes!
      this.emitEvent(rt, {
        type: 'subagent_updated',
        sessionId: rt.sessionId,
        messageId: child.messageId,
        agent: {
          id: child.id,
          source: 'native',
          agentType: 'codex',
          ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
          status,
          ...(failed ? { error: errMsg } : {}),
          updatedAt: nowIso
        }
      })
      return
    }

    if (method === 'item/started' || method === 'item/completed') {
      const rawItem = (p.item ?? {}) as Record<string, unknown>
      const itemType = String(rawItem.type ?? '')
      if (itemType === 'collabAgentToolCall' || itemType === 'subAgentActivity') {
        const parentTurn = this.canTrackSubagents(rt)
        if (parentTurn) {
          this.handleCollabOrSubagentActivityItem(
            rt,
            parentTurn,
            rawItem,
            child.id,
            method === 'item/completed' ? 'completed' : 'started'
          )
        }
        return
      }
      if (itemType === 'imageGeneration' && typeof rawItem.id === 'string' && rawItem.id) {
        this.closeChildThinking(rt, child)
        this.emitEvent(rt, {
          type: 'image_generation',
          sessionId: rt.sessionId,
          messageId: child.messageId,
          subagentId: child.id,
          block: generatedImageBlock(rawItem as unknown as CodexImageItem, method === 'item/started')
        })
        return
      }
    }

    switch (method) {
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta': {
        const delta = String(p.delta ?? p.text ?? '')
        if (!delta) return
        const blockId = String(p.itemId ?? p.item_id ?? child.activeThinkingId ?? 'thinking-1')
        child.activeThinkingId = blockId
        child.emittedThinkingItems.add(blockId)
        this.emitEvent(rt, {
          type: 'thinking_delta',
          sessionId: rt.sessionId,
          messageId: child.messageId,
          subagentId: child.id,
          blockId,
          delta
        })
        return
      }

      case 'item/agentMessage/delta':
      case 'item/plan/delta': {
        const delta = String(p.delta ?? p.text ?? '')
        if (!delta) return
        const blockId = String(p.itemId ?? p.item_id ?? child.activeTextId ?? 'text-1')
        const commentary = child.commentaryTextItems.has(blockId)
        this.closeChildThinking(rt, child)
        child.activeTextId = blockId
        child.emittedTextItems.add(blockId)
        this.emitEvent(rt, {
          type: 'text_delta',
          sessionId: rt.sessionId,
          messageId: child.messageId,
          subagentId: child.id,
          blockId,
          commentary,
          delta
        })
        return
      }

      case 'item/commandExecution/outputDelta': {
        const delta = String(p.delta ?? p.output ?? '')
        const blockId = String(p.itemId ?? p.item_id ?? '')
        if (!delta || !blockId) return
        this.emitEvent(rt, {
          type: 'tool_call_delta',
          sessionId: rt.sessionId,
          messageId: child.messageId,
          subagentId: child.id,
          blockId,
          delta
        })
        return
      }

      case 'item/started': {
        const item = (p.item ?? {}) as Record<string, unknown>
        const itemType = String(item.type ?? '')
        const itemId = String(item.id ?? randomUUID())
        if (itemType === 'reasoning') {
          child.activeThinkingId = itemId
          return
        }
        if (itemType === 'agentMessage' || itemType === 'plan') {
          const itemPhase = typeof item.phase === 'string' ? item.phase.trim().toLowerCase() : ''
          if (itemType === 'agentMessage' && itemPhase === 'commentary') {
            child.commentaryTextItems.add(itemId)
          }
          this.closeChildThinking(rt, child)
          child.activeTextId = itemId
          return
        }
        if (
          itemType === 'commandExecution' ||
          itemType === 'fileChange' ||
          itemType === 'mcpToolCall' ||
          itemType === 'webSearch'
        ) {
          this.closeChildThinking(rt, child)
          child.startedToolItems.add(itemId)
          const detail =
            itemType === 'commandExecution'
              ? String(item.command ?? '')
              : itemType === 'mcpToolCall'
                ? `${item.server ? `${String(item.server)}.` : ''}${String(item.tool ?? '')}`
                : itemType === 'webSearch'
                  ? String(item.query ?? '')
                  : undefined
          const input =
            itemType === 'commandExecution'
              ? String(item.command ?? '')
              : itemType === 'mcpToolCall' && item.arguments !== undefined
                ? JSON.stringify(item.arguments, null, 2)
                : itemType === 'webSearch'
                  ? String(item.query ?? '')
                  : undefined
          this.emitEvent(rt, {
            type: 'tool_call_started',
            sessionId: rt.sessionId,
            messageId: child.messageId,
            subagentId: child.id,
            blockId: itemId,
            name: itemType === 'mcpToolCall' ? resolveCodexMcpBlockName(item) : itemType,
            title: formatToolTitle(itemType, detail),
            kind: itemType === 'mcpToolCall' && item.tool === 'generate_image' ? 'image_generation' : itemType,
            input
          })
        }
        return
      }

      case 'item/completed': {
        const item = (p.item ?? {}) as Record<string, unknown>
        const itemType = String(item.type ?? '')
        const itemId = String(item.id ?? randomUUID())

        if (itemType === 'reasoning') {
          if (!child.emittedThinkingItems.has(itemId)) {
            const parts: string[] = []
            if (Array.isArray(item.summary)) parts.push(...item.summary.map(String))
            else if (typeof item.summary === 'string' && item.summary) parts.push(item.summary)
            if (Array.isArray(item.content)) parts.push(...item.content.map(String))
            else if (typeof item.content === 'string' && item.content) parts.push(item.content)
            const combined = parts.join('\n').trim()
            if (combined) {
              this.emitEvent(rt, {
                type: 'thinking_delta',
                sessionId: rt.sessionId,
                messageId: child.messageId,
                subagentId: child.id,
                blockId: itemId,
                delta: combined
              })
            }
          }
          this.emitEvent(rt, {
            type: 'thinking_completed',
            sessionId: rt.sessionId,
            messageId: child.messageId,
            subagentId: child.id,
            blockId: itemId
          })
          if (child.activeThinkingId === itemId) child.activeThinkingId = null
          return
        }

        if (itemType === 'agentMessage' || itemType === 'plan') {
          const itemPhase = typeof item.phase === 'string' ? item.phase.trim().toLowerCase() : ''
          const commentary =
            itemType === 'agentMessage' &&
            (itemPhase === 'commentary' || child.commentaryTextItems.has(itemId))
          this.closeChildThinking(rt, child)
          // Skip request_user_input_async on child threads (blocking requestUserInput is used instead)
          if (itemType === 'agentMessage' && item.delivery === 'async' && Array.isArray(item.questions)) {
            return
          }
          if (!child.emittedTextItems.has(itemId) && typeof item.text === 'string' && item.text) {
            child.emittedTextItems.add(itemId)
            this.emitEvent(rt, {
              type: 'text_delta',
              sessionId: rt.sessionId,
              messageId: child.messageId,
              subagentId: child.id,
              blockId: itemId,
              commentary,
              delta: item.text
            })
          }
          return
        }

        if (itemType === 'exitedReviewMode') {
          this.closeChildThinking(rt, child)
          const reviewText =
            typeof item.review === 'string'
              ? item.review.trim()
              : typeof item.text === 'string'
                ? item.text.trim()
                : ''
          if (reviewText && child.emittedTextItems.size === 0) {
            child.emittedTextItems.add(itemId)
            this.emitEvent(rt, {
              type: 'text_delta',
              sessionId: rt.sessionId,
              messageId: child.messageId,
              subagentId: child.id,
              blockId: itemId,
              delta: reviewText
            })
          }
          return
        }

        if (
          itemType === 'commandExecution' ||
          itemType === 'fileChange' ||
          itemType === 'mcpToolCall' ||
          itemType === 'webSearch'
        ) {
          if (!child.startedToolItems.has(itemId)) {
            child.startedToolItems.add(itemId)
            const completedDetail =
              itemType === 'commandExecution'
                ? String(item.command ?? '')
                : itemType === 'mcpToolCall'
                  ? `${item.server ? `${String(item.server)}.` : ''}${String(item.tool ?? '')}`
                  : itemType === 'webSearch'
                    ? String(item.query ?? '')
                    : undefined
            this.emitEvent(rt, {
              type: 'tool_call_started',
              sessionId: rt.sessionId,
              messageId: child.messageId,
              subagentId: child.id,
              blockId: itemId,
              name: itemType === 'mcpToolCall' ? resolveCodexMcpBlockName(item) : itemType,
              title: formatToolTitle(itemType, completedDetail),
              kind: itemType === 'mcpToolCall' && item.tool === 'generate_image' ? 'image_generation' : itemType
            })
          }

          const rawStatus = String(item.status ?? 'completed').toLowerCase()
          const failed = rawStatus.includes('fail') || rawStatus.includes('err') || Boolean(item.error)
          let output: string | undefined
          if (itemType === 'commandExecution') {
            output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : undefined
          } else if (itemType === 'mcpToolCall') {
            if (item.error) output = formatMcpToolOutput(item.error, true)
            else if (item.result !== undefined) output = formatMcpToolOutput(item.result, false)
          } else if (itemType === 'webSearch' && item.results !== undefined) {
            output =
              typeof item.results === 'string' ? item.results : JSON.stringify(item.results, null, 2)
          }

          this.emitEvent(rt, {
            type: 'tool_call_completed',
            sessionId: rt.sessionId,
            messageId: child.messageId,
            subagentId: child.id,
            blockId: itemId,
            status: failed ? 'failed' : 'completed',
            output,
            exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
            durationMs: typeof item.durationMs === 'number' ? item.durationMs : null
          })

          if (!failed && itemType === 'fileChange' && Array.isArray(item.changes)) {
            for (const rawChange of item.changes) {
              const ch = rawChange as Record<string, unknown>
              const filePath = String(ch.path ?? '')
              if (!filePath) continue
              const diff = typeof ch.diff === 'string' ? ch.diff : undefined
              const counts = countDiffLines(diff)
              const change: FileChangeRecord = {
                path: filePath,
                kind: normalizeChangeKind(ch.kind),
                diff,
                additions: counts.additions,
                deletions: counts.deletions,
                source: 'agent',
                updatedAt: nowIso
              }
              this.emitEvent(rt, {
                type: 'file_changed',
                sessionId: rt.sessionId,
                messageId: child.messageId,
                subagentId: child.id,
                blockId: `${itemId}:${filePath}`,
                change
              })
            }
          }
        }
      }
    }
  }

  private closeActiveThinking(rt: CodexSessionRuntime): void {
    const turn = rt.activeTurn
    if (!turn || !turn.activeThinkingId) return
    const blockId = turn.activeThinkingId
    turn.activeThinkingId = null
    turn.callbacks.onEvent({
      type: 'thinking_completed',
      sessionId: rt.sessionId,
      messageId: turn.messageId,
      blockId
    })
  }

  private handleNotification(rt: CodexSessionRuntime, notif: JsonRpcNotification): void {
    const p = (notif.params ?? {}) as Record<string, unknown>

    if (notif.method === 'account/rateLimits/updated') {
      if (this.rateLimitsListener) {
        try {
          this.rateLimitsListener(p)
        } catch {
          // Ignore quota listener errors so active turn streaming is unaffected
        }
      }
      return
    }

    if (notif.method === 'serverRequest/resolved') {
      const reqThreadId = extractCodexPayloadThreadId(p)
      const requestId = p.requestId
      if (
        requestId !== undefined &&
        requestId !== null &&
        (!reqThreadId ||
          reqThreadId === rt.activeTurn?.threadId ||
          reqThreadId === rt.threadId ||
          Boolean(rt.subagentThreads?.has(reqThreadId)))
      ) {
        this.handleServerRequestResolved(rt, reqThreadId, requestId)
      }
      return
    }

    if (notif.method === 'thread/started') {
      const thread = p.thread && typeof p.thread === 'object' ? (p.thread as Record<string, unknown>) : null
      const trackTurn = this.canTrackSubagents(rt)
      if (thread && trackTurn) {
        const childId = typeof thread.id === 'string' ? thread.id.trim() : ''
        const spawnMeta = parseCodexThreadSpawnSource(thread)
        const parentId = spawnMeta?.parentThreadId ?? null
        const validParent = Boolean(
          parentId && (parentId === trackTurn.threadId || rt.subagentThreads?.has(parentId))
        )
        if (spawnMeta && validParent && childId && childId !== trackTurn.threadId && !rt.deniedForkThreadIds?.has(childId)) {
          const parentSubagentId = parentId && parentId !== trackTurn.threadId ? parentId : null
          const title =
            sanitizeCodexSubagentText(thread.name) ??
            sanitizeCodexSubagentText(spawnMeta.agentNickname) ??
            sanitizeCodexSubagentText(spawnMeta.agentPath) ??
            null
          const role = spawnMeta.agentRole
          const existingChild = rt.subagentThreads?.get(childId)
          const model =
            (typeof thread.model === 'string' && thread.model.trim() ? thread.model.trim() : null) ??
            (!existingChild?.model
              ? (rt.modelId ?? rt.threadModel ?? this.cachedCatalog?.defaultModelId ?? null)
              : null)
          const cwd = typeof thread.cwd === 'string' && thread.cwd.trim() ? thread.cwd.trim() : null
          const status = mapCodexThreadStatus(thread.status) ?? 'running'
          const child = this.registerSubagentThread(rt, trackTurn, childId, {
            parentSubagentId,
            title,
            role,
            model,
            cwd,
            status,
            allowCrossTurnRebind: true
          })
          if (child) {
            rt.lastUsedAt = Date.now()
            const nowIso = new Date().toISOString()
            this.emitEvent(rt, {
              type: 'subagent_updated',
              sessionId: rt.sessionId,
              messageId: child.messageId,
              agent: {
                id: child.id,
                source: 'native',
                agentType: 'codex',
                ...(child.parentSubagentId ? { parentSubagentId: child.parentSubagentId } : {}),
                ...(title ? { title } : {}),
                ...(role ? { role } : {}),
                ...(model ? { model } : {}),
                ...(cwd ? { cwd } : {}),
                status,
                startedAt: nowIso,
                updatedAt: nowIso
              }
            })
          }
        }
      }
      return
    }

    // Route registered subagent child notifications (never matches forks/compaction/prediction threads)
    const notifThreadId = extractCodexPayloadThreadId(p)
    const turn = rt.activeTurn
    const registeredChild = notifThreadId ? rt.subagentThreads?.get(notifThreadId) : undefined
    if (
      registeredChild &&
      (!turn ||
        (!turn.declineAllApprovals &&
          !turn.knowledgeExtractionOnly &&
          !turn.compaction &&
          notifThreadId !== turn.threadId))
    ) {
      this.handleChildNotification(rt, registeredChild, notif.method, p)
      return
    }

    // Isolate active turn from late notifications emitted by a timed-out/abandoned forked thread
    if ((notifThreadId || turn?.compaction) && turn?.threadId && notifThreadId !== turn.threadId) {
      return
    }

    if (notif.method === 'thread/goal/updated' || notif.method === 'thread/goal/cleared') {
      if (turn && !turn.compaction && notifThreadId === turn.threadId) {
        this.publishGoal(rt, notif.method === 'thread/goal/cleared' ? null : p.goal as ThreadGoal)
      }
      return
    }
    if (notif.method === 'turn/diff/updated' && turn && typeof p.diff === 'string') {
      if (turn.turnId && p.turnId !== turn.turnId) return
      turn.currentDiff = p.diff
      turn.callbacks.onEvent({ type: 'turn_diff', sessionId: rt.sessionId, messageId: turn.messageId,
        diff: (turn.previousDiff ?? '') + p.diff })
      return
    }

    // Usage & plan notifications can arrive right around turn boundaries
    if (notif.method === 'thread/tokenUsage/updated') {
      const tu = (p.tokenUsage ?? p) as Record<string, unknown>
      if (turn && p.turnId && turn.turnId && p.turnId !== turn.turnId) return
      const snapshot = readTokenUsage(tu.total)
      if (snapshot && turn) {
        // A resumed or forked thread can already have a long history. Its first
        // update for this specific turn gives us a baseline of total minus last.
        if (!turn.usageEnd && !turn.usageBaseline && turn.turnId && p.turnId === turn.turnId) {
          turn.usageBaseline = usageDelta(snapshot, readTokenUsage(tu.last))
        }
        turn.usageEnd = snapshot
      } else if (snapshot && notifThreadId && notifThreadId === rt.threadId) {
        rt.usageTotal = snapshot
      }
      // Strictly compute current context window occupancy from single-turn `tu.last.inputTokens`.
      // OpenAI/Codex `inputTokens` ALREADY includes `cachedInputTokens` as a subset — NEVER sum
      // `lastInput + lastCached` (which double-counts cached tokens!) and NEVER fall back to `tu.total.totalTokens`!
      const last =
        tu.last && typeof tu.last === 'object' ? (tu.last as Record<string, unknown>) : null
      const lastInput =
        typeof last?.inputTokens === 'number' && Number.isFinite(last.inputTokens)
          ? last.inputTokens
          : null
      const lastCached =
        typeof last?.cachedInputTokens === 'number' && Number.isFinite(last.cachedInputTokens)
          ? last.cachedInputTokens
          : null
      const usedTokens = lastInput !== null ? lastInput : (lastCached ?? 0)
      const liveContextWindow = Number(tu.modelContextWindow ?? 0)
      const resolvedContextWindow = resolveContextWindow3Tier({
        liveContextWindow: liveContextWindow > 0 ? liveContextWindow : null,
        modelId: rt.modelId ?? rt.threadModel ?? this.cachedCatalog?.defaultModelId,
        catalog: this.cachedCatalog
      })
      if (usedTokens > 0 && turn) {
        const effectiveWindow = resolvedContextWindow ?? 0
        const usage: SessionUsage = {
          usedTokens,
          contextWindow: effectiveWindow,
          inputTokens: lastInput ?? undefined,
          outputTokens: typeof last?.outputTokens === 'number' ? last.outputTokens : undefined,
          cachedTokens: lastCached ?? undefined,
          percent:
            effectiveWindow > 0
              ? Math.min(100, Math.max(0, Math.round((usedTokens / effectiveWindow) * 100)))
              : 0
        }
        turn.callbacks.onEvent({
          type: 'usage_updated',
          sessionId: rt.sessionId,
          usage
        })
      }
      return
    }

    if (notif.method === 'turn/plan/updated') {
      if (!turn) return
      const rawPlan = Array.isArray(p.plan) ? (p.plan as Array<Record<string, unknown>>) : []
      const planSteps: PlanStep[] = rawPlan
        .filter((s) => typeof s.step === 'string' && s.step.trim())
        .map((s, idx) => {
          const st = String(s.status ?? 'pending')
          const status: PlanStep['status'] =
            st === 'completed'
              ? 'completed'
              : st === 'inProgress' || st === 'in_progress'
                ? 'in_progress'
                : 'pending'
          return {
            id: `plan-${idx + 1}`,
            content: String(s.step).trim(),
            status
          }
        })
      turn.callbacks.onEvent({
        type: 'plan_updated',
        sessionId: rt.sessionId,
        planSteps
      })
      return
    }

    if (!turn) return

    if (notif.method === 'item/started' || notif.method === 'item/completed') {
      const image = p.item as CodexImageItem | undefined
      if (image?.type === 'imageGeneration' && image.id) {
        if (turn.turnId && p.turnId && p.turnId !== turn.turnId) return
        this.closeActiveThinking(rt)
        turn.callbacks.onEvent({
          type: 'image_generation', sessionId: rt.sessionId, messageId: turn.messageId,
          block: generatedImageBlock(image, notif.method === 'item/started')
        })
        return
      }
      const item = p.item as {
        type?: string; id?: string; tool?: string; prompt?: string; model?: string; receiverThreadIds?: string[]
        agentsStates?: Record<string, {status: string; message?: string | null}>
      } | undefined
      if (item?.type === 'sleep') {
        // clock.sleep is interruptible by turn/steer. Only the owning user turn can be woken.
        if (!item.id || !turn.turnId || p.turnId !== turn.turnId || notifThreadId !== turn.threadId ||
            turn.compaction || turn.knowledgeExtractionOnly || turn.declineAllApprovals || turn.waitingForGoalTurn) return
        const sleeps = (turn.sleepItemIds ??= new Set<string>())
        const previous = sleeps.size
        if (notif.method === 'item/started') {
          this.closeActiveThinking(rt)
          sleeps.add(item.id)
        } else {
          sleeps.delete(item.id)
        }
        if (sleeps.size !== previous) {
          turn.callbacks.onEvent({ type: 'background_tasks_updated', sessionId: rt.sessionId, count: sleeps.size })
        }
        return
      }
      if (turn.compaction && item?.type === 'contextCompaction' && typeof p.turnId === 'string') {
        turn.turnId ??= p.turnId
        if (p.turnId === turn.turnId && notif.method === 'item/completed') turn.compaction.completed = true
        return
      }
      if (item?.type === 'collabAgentToolCall' || item?.type === 'subAgentActivity') {
        if (turn.turnId && p.turnId && p.turnId !== turn.turnId) return
        const trackTurn = this.canTrackSubagents(rt)
        if (trackTurn) {
          this.handleCollabOrSubagentActivityItem(
            rt,
            trackTurn,
            item as Record<string, unknown>,
            null,
            notif.method === 'item/completed' ? 'completed' : 'started'
          )
        }
        return
      }
    }
    switch (notif.method) {
      case 'error': {
        if (p.willRetry === true && (!turn.turnId || p.turnId === turn.turnId)) turn.callbacks.onRetry?.()
        return
      }
      case 'turn/started': {
        const turnObj = p.turn as { id?: string } | undefined
        if (turnObj?.id && (!turn.turnId || turn.waitingForGoalTurn)) {
          turn.waitingForGoalTurn = false
          turn.turnId = turnObj.id
          if (turn.stopOnStart) {
            turn.stopOnStart = false
            void this.abortTurn(rt.sessionId).catch(err => {
              if (rt.activeTurn === turn) turn.rejectTurn(err)
            })
          }
          turn.callbacks.onEvent({
            type: 'turn_started',
            sessionId: rt.sessionId,
            turnId: turnObj.id,
            messageId: turn.messageId
          })
        }
        return
      }

      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta': {
        const delta = String(p.delta ?? p.text ?? '')
        if (!delta) return
        const blockId = String(p.itemId ?? p.item_id ?? turn.activeThinkingId ?? 'thinking-1')
        turn.activeThinkingId = blockId
        turn.emittedThinkingItems.add(blockId)
        turn.callbacks.onEvent({
          type: 'thinking_delta',
          sessionId: rt.sessionId,
          messageId: turn.messageId,
          blockId,
          delta
        })
        return
      }

      case 'item/agentMessage/delta':
      case 'item/plan/delta': {
        const delta = String(p.delta ?? p.text ?? '')
        if (!delta) return
        const blockId = String(p.itemId ?? p.item_id ?? turn.activeTextId ?? 'text-1')
        const commentary = turn.commentaryTextItems?.has(blockId)
        if (turn.suppressCommentaryText && commentary) {
          return
        }
        this.closeActiveThinking(rt)
        turn.activeTextId = blockId
        turn.emittedTextItems.add(blockId)
        turn.callbacks.onEvent({
          type: 'text_delta',
          sessionId: rt.sessionId,
          messageId: turn.messageId,
          blockId,
          commentary,
          delta
        })
        return
      }

      case 'item/commandExecution/outputDelta': {
        const delta = String(p.delta ?? p.output ?? '')
        const blockId = String(p.itemId ?? p.item_id ?? '')
        if (!delta || !blockId) return
        turn.callbacks.onEvent({
          type: 'tool_call_delta',
          sessionId: rt.sessionId,
          messageId: turn.messageId,
          blockId,
          delta
        })
        return
      }

      case 'item/started': {
        const item = (p.item ?? {}) as Record<string, unknown>
        const itemType = String(item.type ?? '')
        const itemId = String(item.id ?? randomUUID())
        if (itemType === 'reasoning') {
          turn.activeThinkingId = itemId
          return
        }
        if (itemType === 'agentMessage' || itemType === 'plan') {
          const itemPhase = typeof item.phase === 'string' ? item.phase.trim().toLowerCase() : ''
          if (itemType === 'agentMessage' && itemPhase === 'commentary') {
            turn.commentaryTextItems?.add(itemId)
            if (turn.suppressCommentaryText) return
          }
          this.closeActiveThinking(rt)
          turn.activeTextId = itemId
          return
        }
        if (
          itemType === 'commandExecution' ||
          itemType === 'fileChange' ||
          itemType === 'mcpToolCall' ||
          itemType === 'webSearch'
        ) {
          this.closeActiveThinking(rt)
          turn.startedToolItems.add(itemId)
          const detail =
            itemType === 'commandExecution'
              ? String(item.command ?? '')
              : itemType === 'mcpToolCall'
                ? `${item.server ? `${String(item.server)}.` : ''}${String(item.tool ?? '')}`
                : itemType === 'webSearch'
                  ? String(item.query ?? '')
                  : undefined
          const input =
            itemType === 'commandExecution'
              ? String(item.command ?? '')
              : itemType === 'mcpToolCall' && item.arguments !== undefined
                ? JSON.stringify(item.arguments, null, 2)
                : itemType === 'webSearch'
                  ? String(item.query ?? '')
                  : undefined
          turn.callbacks.onEvent({
            type: 'tool_call_started',
            sessionId: rt.sessionId,
            messageId: turn.messageId,
            blockId: itemId,
            name: itemType === 'mcpToolCall' ? resolveCodexMcpBlockName(item) : itemType,
            title: formatToolTitle(itemType, detail),
            kind: itemType === 'mcpToolCall' && item.tool === 'generate_image' ? 'image_generation' : itemType,
            input
          })
        }
        return
      }

      case 'item/completed': {
        const item = (p.item ?? {}) as Record<string, unknown>
        const itemType = String(item.type ?? '')
        const itemId = String(item.id ?? randomUUID())

        if (itemType === 'reasoning') {
          if (!turn.emittedThinkingItems.has(itemId)) {
            const parts: string[] = []
            if (Array.isArray(item.summary)) parts.push(...item.summary.map(String))
            else if (typeof item.summary === 'string' && item.summary) parts.push(item.summary)
            if (Array.isArray(item.content)) parts.push(...item.content.map(String))
            else if (typeof item.content === 'string' && item.content) parts.push(item.content)
            const combined = parts.join('\n').trim()
            if (combined) {
              turn.callbacks.onEvent({
                type: 'thinking_delta',
                sessionId: rt.sessionId,
                messageId: turn.messageId,
                blockId: itemId,
                delta: combined
              })
            }
          }
          turn.callbacks.onEvent({
            type: 'thinking_completed',
            sessionId: rt.sessionId,
            messageId: turn.messageId,
            blockId: itemId
          })
          if (turn.activeThinkingId === itemId) turn.activeThinkingId = null
          return
        }

        if (itemType === 'agentMessage' || itemType === 'plan') {
          const itemPhase = typeof item.phase === 'string' ? item.phase.trim().toLowerCase() : ''
          const commentary = itemType === 'agentMessage' &&
            (itemPhase === 'commentary' || turn.commentaryTextItems?.has(itemId))
          if (turn.suppressCommentaryText && commentary) {
            return
          }
          this.closeActiveThinking(rt)
          // request_user_input_async is a completed message, not a pending server RPC.
          // Its text is a Markdown copy of the same questions.
          if (itemType === 'agentMessage' && item.delivery === 'async' &&
              Array.isArray(item.questions) && item.questions.length && !turn.declineAllApprovals) {
            if (turn.turnId && p.turnId && p.turnId !== turn.turnId) return
            const questions = item.questions as { title: string; options: string[] | null }[]
            questions.forEach((q, index) => {
              const questionId = JSON.stringify(['request_user_input_async', itemId, index])
              turn.callbacks.onEvent({
                type: 'ask_question_requested', sessionId: rt.sessionId, messageId: turn.messageId,
                question: {
                  type: 'ask_question', id: index === 0 ? itemId : `${itemId}-${index}`,
                  asyncItemId: itemId, questionId, title: tMain('adapter.codex.confirmTitle'),
                  question: q.title,
                  options: (q.options ?? []).map((label, i) => ({ optionId: `opt-${i + 1}`, label })),
                  allowFreeText: true, status: 'pending'
                }
              })
            })
            return
          }
          if (!turn.emittedTextItems.has(itemId) && typeof item.text === 'string' && item.text) {
            turn.callbacks.onEvent({
              type: 'text_delta',
              sessionId: rt.sessionId,
              messageId: turn.messageId,
              blockId: itemId,
              commentary,
              delta: item.text
            })
          }
          return
        }

        if (itemType === 'exitedReviewMode') {
          this.closeActiveThinking(rt)
          const reviewText =
            typeof item.review === 'string'
              ? item.review.trim()
              : typeof item.text === 'string'
                ? item.text.trim()
                : ''
          if (reviewText && turn.emittedTextItems.size === 0) {
            turn.emittedTextItems.add(itemId)
            turn.callbacks.onEvent({
              type: 'text_delta',
              sessionId: rt.sessionId,
              messageId: turn.messageId,
              blockId: itemId,
              delta: reviewText
            })
          }
          return
        }

        if (
          itemType === 'commandExecution' ||
          itemType === 'fileChange' ||
          itemType === 'mcpToolCall' ||
          itemType === 'webSearch'
        ) {
          if (!turn.startedToolItems.has(itemId)) {
            turn.startedToolItems.add(itemId)
            const completedDetail =
              itemType === 'commandExecution'
                ? String(item.command ?? '')
                : itemType === 'mcpToolCall'
                  ? `${item.server ? `${String(item.server)}.` : ''}${String(item.tool ?? '')}`
                  : itemType === 'webSearch'
                    ? String(item.query ?? '')
                    : undefined
            turn.callbacks.onEvent({
              type: 'tool_call_started',
              sessionId: rt.sessionId,
              messageId: turn.messageId,
              blockId: itemId,
              name: itemType === 'mcpToolCall' ? resolveCodexMcpBlockName(item) : itemType,
              title: formatToolTitle(itemType, completedDetail),
              kind: itemType === 'mcpToolCall' && item.tool === 'generate_image' ? 'image_generation' : itemType
            })
          }

          const rawStatus = String(item.status ?? 'completed').toLowerCase()
          const failed = rawStatus.includes('fail') || rawStatus.includes('err') || Boolean(item.error)
          let output: string | undefined
          if (itemType === 'commandExecution') {
            output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : undefined
          } else if (itemType === 'mcpToolCall') {
            if (item.error) output = formatMcpToolOutput(item.error, true)
            else if (item.result !== undefined) output = formatMcpToolOutput(item.result, false)
          } else if (itemType === 'webSearch' && item.results !== undefined) {
            output =
              typeof item.results === 'string' ? item.results : JSON.stringify(item.results, null, 2)
          }

          turn.callbacks.onEvent({
            type: 'tool_call_completed',
            sessionId: rt.sessionId,
            messageId: turn.messageId,
            blockId: itemId,
            status: failed ? 'failed' : 'completed',
            output,
            exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
            durationMs: typeof item.durationMs === 'number' ? item.durationMs : null
          })

          if (
            !failed &&
            itemType === 'mcpToolCall' &&
            item.server !== 'tboat_browser' &&
            !isComputerServerName(typeof item.server === 'string' ? item.server : undefined)
          ) {
            const result = item.result as { content?: unknown[] } | undefined
            if (Array.isArray(result?.content)) {
              result.content.forEach((content, i) => turn.callbacks.onImage?.(`${itemId}:image:${i}`, content))
            }
          }
          if (!failed && itemType === 'fileChange' && Array.isArray(item.changes)) {
            for (const rawChange of item.changes) {
              const ch = rawChange as Record<string, unknown>
              const filePath = String(ch.path ?? '')
              if (!filePath) continue
              const diff = typeof ch.diff === 'string' ? ch.diff : undefined
              const counts = countDiffLines(diff)
              const change: FileChangeRecord = {
                path: filePath,
                kind: normalizeChangeKind(ch.kind),
                diff,
                additions: counts.additions,
                deletions: counts.deletions,
                source: 'agent',
                updatedAt: new Date().toISOString()
              }
              turn.callbacks.onEvent({
                type: 'file_changed',
                sessionId: rt.sessionId,
                messageId: turn.messageId,
                blockId: `${itemId}:${filePath}`,
                change
              })
            }
          }
        }
        return
      }

      case 'turn/completed': {
        this.closeActiveThinking(rt)
        rt.lastUsedAt = Date.now()
        const turnObj = (p.turn ?? {}) as { id?: string; status?: string; error?: unknown }
        const finished = rt.activeTurn
        if (!finished || (finished.turnId && turnObj.id && finished.turnId !== turnObj.id)) return
        if (finished.compaction && (!finished.turnId || turnObj.id !== finished.turnId)) return
        const status = String(turnObj.status ?? 'completed').toLowerCase()
        if (finished.goalActive && status === 'completed') {
          // Native continuation belongs to this request until the goal changes state.
          finished.waitingForGoalTurn = true
          if (finished.currentDiff) finished.previousDiff = (finished.previousDiff ?? '') + finished.currentDiff + '\n'
          finished.currentDiff = undefined
          return
        }
        if (status === 'failed') {
          const errMsg =
            typeof turnObj.error === 'string'
              ? turnObj.error
              : turnObj.error && typeof turnObj.error === 'object' && 'message' in turnObj.error
                ? String((turnObj.error as { message: unknown }).message)
                : tMain('adapter.error.codexFailed')
          rt.activeTurn = null
          finished.callbacks.onEvent({
            type: 'turn_failed',
            sessionId: rt.sessionId,
            turnId: turnObj.id ?? finished.turnId ?? undefined,
            messageId: finished.messageId,
            error: errMsg
          })
          void this.reconcileSubagentsAfterParentTurn(rt).catch(() => undefined)
        } else {
          this.finishTurn(rt, finished, status === 'interrupted')
          return
        }
        finished.resolveTurn()
      }
    }
  }

  private async handleServerRequest(
    rt: CodexSessionRuntime,
    req: JsonRpcServerRequest
  ): Promise<unknown> {
    const turn = rt.activeTurn
    const p = (req.params ?? {}) as Record<string, unknown>
    const reqThreadId = extractCodexPayloadThreadId(p)

    const declineMethod = (): unknown => {
      if (req.method === 'item/permissions/requestApproval') return { permissions: {} }
      if (req.method === 'item/tool/call') return { success: false, errorMessage: 'Tool execution is disabled' }
      if (req.method === 'item/tool/requestUserInput') return { answers: {} }
      if (req.method === 'mcpServer/elicitation/request') return { action: 'decline' }
      return { decision: 'decline' }
    }

    // Hard guard #1: declineAllApprovals turns (zero-spawn forks / non-interactive utility turns)
    // Children can NEVER bypass this guard.
    if (turn?.declineAllApprovals) {
      return declineMethod()
    }

    // Hard guard #2: Pre-compact warm knowledge extraction guard (Option A):
    // ONLY allow safe non-destructive `tboat_memory` / `tboat_skill` calls on the parent thread
    // (`search_memory`, `save_memory`, `update_memory` non-`mark_stale`, `search_skill`, `read_skill`, `save_skill`, `update_skill` non-`mark_deprecated`).
    // Hard-block children/forks, `tboat_board`, `tboat_workbench`, `tboat_browser`, `tboat_subagent`, `remove`/`delete`, shell/file tools, and interactive questions.
    if (turn?.knowledgeExtractionOnly) {
      if (reqThreadId && (!turn.threadId || reqThreadId !== turn.threadId)) {
        return declineMethod()
      }
      if (req.method === 'mcpServer/elicitation/request') {
        const mode = typeof p.mode === 'string' && p.mode.trim() ? p.mode.trim() : 'form'
        const requestedSchema =
          p.requestedSchema && typeof p.requestedSchema === 'object'
            ? (p.requestedSchema as Record<string, unknown>)
            : null
        const requiredFields = Array.isArray(requestedSchema?.required)
          ? requestedSchema.required
          : []
        if (
          mode === 'form' &&
          requiredFields.length === 0 &&
          rt.hasKnowledgeMcp &&
          classifyCodexTboatElicitation(p, { preCompactOnly: true }) === 'safe_knowledge'
        ) {
          return { action: 'accept', content: {} }
        }
        return { action: 'decline' }
      }
      if (req.method === 'item/mcpToolCall/requestApproval') {
        if (
          rt.hasKnowledgeMcp &&
          isSafeAutoApproveTboatKnowledgeToolCall(p, { preCompactOnly: true })
        ) {
          return { decision: 'accept' }
        }
        return { decision: 'decline' }
      }
      if (req.method === 'item/permissions/requestApproval') return { permissions: {} }
      if (req.method === 'item/tool/call') return { success: false, errorMessage: 'Tool execution is disabled during knowledge extraction' }
      if (req.method === 'item/tool/requestUserInput') return { answers: {} }
      return { decision: 'decline' }
    }

    // Only the foreground turn's own thread OR an explicitly registered collab subagent thread
    // may ask for approval. Threadless requests while idle or during compaction stay declined;
    // prediction/triage forks and internal compact/memory threads stay declined.
    const isParent = Boolean(
      turn &&
        !turn.compaction &&
        (!reqThreadId || (turn.threadId && reqThreadId === turn.threadId))
    )
    const child =
      !isParent && reqThreadId && !turn?.compaction && !rt.deniedForkThreadIds?.has(reqThreadId)
        ? rt.subagentThreads?.get(reqThreadId)
        : undefined
    if (!isParent && !child) {
      return declineMethod()
    }
    if (child) {
      rt.lastUsedAt = Date.now()
      if (child.status === 'cancelled' || child.stopOnStart) {
        return declineMethod()
      }
    }

    const safeMcpOptions = {
      hasSubagentMcp: rt.hasSubagentMcp,
      hasKnowledgeMcp: rt.hasKnowledgeMcp,
      hasBrowserMcp: rt.hasBrowserMcp,
      hasComputerMcp: rt.hasComputerMcp,
      hasWorkbenchMcp: rt.hasWorkbenchMcp,
      permissionMode: rt.permissionMode
    }

    const targetMessageId = child ? child.messageId : turn?.messageId
    const subagentId = child?.id
    const subagentTitle = child?.title ?? undefined
    const effectiveThreadId = reqThreadId ?? turn?.threadId ?? rt.threadId
    const closeTargetThinking = () => {
      if (child) this.closeChildThinking(rt, child)
      else this.closeActiveThinking(rt)
    }

    // Ask-User-Question: NEVER auto-approved even in full_auto!
    if (req.method === 'item/tool/requestUserInput') {
      const questions = Array.isArray(p.questions)
        ? (p.questions as Array<{
            id?: string
            header?: string
            question?: string
            options?: Array<{ label?: string; description?: string }>
          }>)
        : []
      if (!targetMessageId || !questions.length) return { answers: {} }
      closeTargetThinking()
      const replies = await Promise.all(questions.map((q, index) => {
        const rawQuestionId = q.id || `q${index + 1}`
        const questionId = randomUUID()
        const options: AskQuestionOption[] = (q.options ?? []).map((o, idx) => ({
          optionId: `opt-${idx + 1}`, label: o.label || tMain('adapter.optionLabel', { index: idx + 1 }),
          description: o.description
        }))
        return new Promise<unknown>((resolve) => {
          rt.pendingQuestions.set(questionId, {
            questionId,
            rawQuestionId,
            subagentId,
            threadId: effectiveThreadId,
            rpcRequestId: req.id,
            options,
            resolve,
            dismissSilently: () => resolve(SILENT_SERVER_REQUEST_DISMISS)
          })
          this.emitEvent(rt, {
            type: 'ask_question_requested',
            sessionId: rt.sessionId,
            messageId: targetMessageId,
            ...(subagentId ? { subagentId, subagentTitle } : {}),
            question: {
              type: 'ask_question',
              id: `ask-${questionId}`,
              questionId,
              ...(subagentId ? { subagentId, subagentTitle } : {}),
              title: q.header || tMain('adapter.codex.confirmTitle'),
              question: q.question || tMain('adapter.codex.confirmPrompt'),
              options,
              allowFreeText: true,
              status: 'pending'
            }
          })
        })
      }))
      if (replies.some((r) => r === SILENT_SERVER_REQUEST_DISMISS)) {
        return new Promise<never>(() => undefined)
      }
      return { answers: Object.assign({}, ...replies.map((r) => (r as { answers: object }).answers)) }
    }

    if (req.method === 'mcpServer/elicitation/request') {
      const mode = typeof p.mode === 'string' && p.mode.trim() ? p.mode.trim() : 'form'
      const serverName =
        typeof p.serverName === 'string'
          ? p.serverName
          : typeof p.mcpServer === 'string'
            ? p.mcpServer
            : typeof p.server === 'string'
              ? p.server
              : ''
      const message =
        typeof p.message === 'string' && p.message.trim()
          ? p.message.trim()
          : tMain('adapter.approval.defaultSummary')
      const requestedSchema =
        p.requestedSchema && typeof p.requestedSchema === 'object'
          ? (p.requestedSchema as Record<string, unknown>)
          : null
      const requiredFields = Array.isArray(requestedSchema?.required)
        ? requestedSchema.required
        : []
      const isKnowledgeServer = /^tboat(?:[-_](?:memory|skill))?$/i.test(serverName)
      const tboatClass = classifyCodexTboatElicitation(p, { preCompactOnly: false })
      const isComputerCall = isComputerMcpToolCall(p)

      if (rt.permissionMode === 'plan' && isMutatingComputerMcpToolCall(p)) {
        return { action: 'decline' }
      }

      if (
        mode === 'form' &&
        requiredFields.length === 0 &&
        tboatClass !== 'destructive_knowledge' &&
        ((rt.permissionMode === 'full_auto' && !isComputerCall) ||
          isSafeNormalTurnCodexMcpToolCall(p, safeMcpOptions) ||
          (isKnowledgeServer && rt.hasKnowledgeMcp && tboatClass === 'safe_knowledge'))
      ) {
        return { action: 'accept', content: {} }
      }

      // Never blindly accept unsupported elicitation modes (e.g. openai/userVerification,
      // openai/form) or form schemas with required fields that ApprovalCard cannot collect.
      if (mode !== 'form' && mode !== 'url') {
        return { action: 'decline' }
      }
      if (mode === 'form' && requiredFields.length > 0) {
        return { action: 'decline' }
      }

      const elicitationUrl =
        mode === 'url' && typeof p.url === 'string' && /^https?:\/\//i.test(p.url.trim())
          ? p.url.trim()
          : ''
      if (mode === 'url' && !elicitationUrl) {
        return { action: 'decline' }
      }

      if (!targetMessageId) return { action: 'decline' }

      const approvalId = randomUUID()
      const options: ApprovalOption[] =
        mode === 'url'
          ? [
              { optionId: 'allow_once', label: tMain('adapter.approval.allowOnce'), kind: 'allow_once' },
              { optionId: 'deny', label: tMain('adapter.approval.deny'), kind: 'reject_once' }
            ]
          : [
              { optionId: 'allow_once', label: tMain('adapter.approval.allowOnce'), kind: 'allow_once' },
              {
                optionId: 'allow_always',
                label: tMain('adapter.approval.allowAlways'),
                kind: 'allow_always'
              },
              { optionId: 'deny', label: tMain('adapter.approval.deny'), kind: 'reject_once' }
            ]

      const decisionPromise = new Promise<
        ApprovalPromptDecision | typeof SILENT_SERVER_REQUEST_DISMISS
      >((resolve) => {
        rt.pendingApprovals.set(approvalId, {
          approvalId,
          subagentId,
          threadId: effectiveThreadId,
          rpcRequestId: req.id,
          resolve,
          dismissSilently: () => resolve(SILENT_SERVER_REQUEST_DISMISS)
        })
      })

      closeTargetThinking()
      this.emitEvent(rt, {
        type: 'approval_requested',
        sessionId: rt.sessionId,
        messageId: targetMessageId,
        ...(subagentId ? { subagentId, subagentTitle } : {}),
        approval: {
          type: 'approval',
          id: `approval-${approvalId}`,
          approvalId,
          ...(subagentId ? { subagentId, subagentTitle } : {}),
          title:
            formatBrowserMcpTitle(serverName) ||
            formatComputerMcpTitle(
              typeof p.toolName === 'string'
                ? `${serverName}.${p.toolName}`
                : typeof p.tool === 'string'
                  ? `${serverName}.${p.tool}`
                  : serverName
            ) ||
            formatSubagentMcpTitle(serverName) ||
            serverName ||
            tMain('adapter.codex.approvePermission'),
          summary:
            mode === 'url' && elicitationUrl && !message.includes(elicitationUrl)
              ? `${message}\n${elicitationUrl}`
              : message,
          options,
          status: 'pending'
        }
      })

      const decision = await decisionPromise
      if (decision === SILENT_SERVER_REQUEST_DISMISS) {
        return new Promise<never>(() => undefined)
      }

      if (decision === 'accept' || decision === 'acceptForSession') {
        return mode === 'url' ? { action: 'accept' } : { action: 'accept', content: {} }
      }
      if (decision === 'cancel') {
        return { action: 'cancel' }
      }
      return { action: 'decline' }
    }

    const isDestructiveMcpKnowledge =
      req.method === 'item/mcpToolCall/requestApproval' && isDestructiveTboatKnowledgeToolCall(p)
    const isComputerMcpApproval =
      req.method === 'item/mcpToolCall/requestApproval' && isComputerMcpToolCall(p)

    if (req.method === 'item/mcpToolCall/requestApproval') {
      if (rt.permissionMode === 'plan' && isMutatingComputerMcpToolCall(p)) {
        return { decision: 'decline' }
      }
      if (!isDestructiveMcpKnowledge) {
        if (
          rt.hasKnowledgeMcp &&
          isSafeAutoApproveTboatKnowledgeToolCall(p, { preCompactOnly: false })
        ) {
          return { decision: 'accept' }
        }
        if (isSafeNormalTurnCodexMcpToolCall(p, safeMcpOptions)) {
          return { decision: 'accept' }
        }
        if (rt.permissionMode === 'full_auto' && !isComputerMcpApproval) {
          return { decision: 'accept' }
        }
      }
    }

    if (
      req.method !== 'item/commandExecution/requestApproval' &&
      req.method !== 'item/fileChange/requestApproval' &&
      req.method !== 'item/permissions/requestApproval' &&
      req.method !== 'item/mcpToolCall/requestApproval'
    ) {
      return { decision: 'decline' }
    }

    const isPermissionsReq = req.method === 'item/permissions/requestApproval'
    const rawGrantRoot =
      typeof p.grantRoot === 'string' && p.grantRoot.trim() ? p.grantRoot.trim() : undefined
    const rawFilePath =
      typeof p.filePath === 'string' && p.filePath.trim()
        ? p.filePath.trim()
        : typeof p.path === 'string' && p.path.trim()
          ? p.path.trim()
          : undefined
    const filePath = rawGrantRoot ?? rawFilePath
    const workspaceRoot = child?.cwd || rt.cwd

    // 4-mode permission enforcement
    if (rt.permissionMode === 'plan') {
      if (req.method === 'item/fileChange/requestApproval') {
        return { decision: 'decline' }
      }
      if (isPermissionsReq && requestsWriteOrNetworkPermissions(p.permissions)) {
        return { permissions: {} }
      }
    }
    if (rt.permissionMode === 'full_auto' && !isDestructiveMcpKnowledge && !isComputerMcpApproval) {
      if (isPermissionsReq) {
        return { permissions: p.permissions ?? {}, scope: 'turn' }
      }
      return { decision: 'accept' }
    }
    if (
      rt.permissionMode === 'accept_edits' &&
      req.method === 'item/fileChange/requestApproval' &&
      Boolean(filePath) &&
      (!rawGrantRoot || isPathWithinDir(rawGrantRoot, workspaceRoot)) &&
      (!rawFilePath || isPathWithinDir(rawFilePath, workspaceRoot))
    ) {
      return { decision: 'accept' }
    }

    if (!targetMessageId) {
      return isPermissionsReq ? { permissions: {} } : { decision: 'decline' }
    }

    const approvalId = randomUUID()
    const command =
      typeof p.command === 'string'
        ? p.command
        : Array.isArray(p.command)
          ? p.command.map(String).join(' ')
          : undefined

    const mcpToolDetail =
      req.method === 'item/mcpToolCall/requestApproval'
        ? (() => {
            const srv =
              typeof p.serverName === 'string'
                ? p.serverName
                : typeof p.mcpServer === 'string'
                  ? p.mcpServer
                  : typeof p.server === 'string'
                    ? p.server
                    : ''
            const tool =
              typeof p.toolName === 'string'
                ? p.toolName
                : typeof p.tool === 'string'
                  ? p.tool
                  : typeof p.name === 'string'
                    ? p.name
                    : ''
            if (!srv && !tool) return undefined
            return formatToolTitle('mcpToolCall', `${srv ? `${srv}.` : ''}${tool}`)
          })()
        : undefined
    const title =
      req.method === 'item/commandExecution/requestApproval'
        ? tMain('adapter.codex.approveCommand')
        : req.method === 'item/fileChange/requestApproval'
          ? tMain('adapter.codex.approveFileChange')
          : isComputerMcpApproval && mcpToolDetail
            ? mcpToolDetail
            : tMain('adapter.codex.approvePermission')
    const permissionsSummary = isPermissionsReq
      ? formatCodexPermissionsSummary(p.permissions)
      : undefined
    const computerTargetSummary = isComputerMcpApproval
      ? (() => {
          const args =
            p.arguments && typeof p.arguments === 'object'
              ? (p.arguments as Record<string, unknown>)
              : p.args && typeof p.args === 'object'
                ? (p.args as Record<string, unknown>)
                : null
          if (!args) return undefined
          const parts: string[] = []
          if (typeof args.app === 'string' && args.app.trim()) parts.push(args.app.trim())
          if (typeof args.elementIndex === 'number') parts.push(`#${args.elementIndex}`)
          else if (typeof args.x === 'number' && typeof args.y === 'number') parts.push(`(${args.x}, ${args.y})`)
          if (typeof args.key === 'string' && args.key.trim()) parts.push(args.key.trim())
          if (typeof args.action === 'string' && args.action.trim()) parts.push(args.action.trim())
          if (typeof args.direction === 'string' && args.direction.trim()) parts.push(args.direction.trim())
          return parts.length > 0 ? parts.join(' · ') : undefined
        })()
      : undefined
    const summary =
      (typeof p.reason === 'string' && p.reason.trim()) ||
      permissionsSummary ||
      command ||
      filePath ||
      computerTargetSummary ||
      mcpToolDetail ||
      tMain('adapter.approval.defaultSummary')

    const options: ApprovalOption[] = [
      { optionId: 'allow_once', label: tMain('adapter.approval.allowOnce'), kind: 'allow_once' },
      {
        optionId: 'allow_always',
        label: tMain('adapter.approval.allowAlways'),
        kind: 'allow_always'
      },
      { optionId: 'deny', label: tMain('adapter.approval.deny'), kind: 'reject_once' }
    ]

    const decisionPromise = new Promise<
      ApprovalPromptDecision | typeof SILENT_SERVER_REQUEST_DISMISS
    >((resolve) => {
      rt.pendingApprovals.set(approvalId, {
        approvalId,
        subagentId,
        threadId: effectiveThreadId,
        rpcRequestId: req.id,
        resolve,
        dismissSilently: () => resolve(SILENT_SERVER_REQUEST_DISMISS)
      })
    })

    closeTargetThinking()
    this.emitEvent(rt, {
      type: 'approval_requested',
      sessionId: rt.sessionId,
      messageId: targetMessageId,
      ...(subagentId ? { subagentId, subagentTitle } : {}),
      approval: {
        type: 'approval',
        id: `approval-${approvalId}`,
        approvalId,
        ...(subagentId ? { subagentId, subagentTitle } : {}),
        title,
        summary,
        command,
        filePath,
        options,
        status: 'pending'
      }
    })

    const decision = await decisionPromise
    if (decision === SILENT_SERVER_REQUEST_DISMISS) {
      return new Promise<never>(() => undefined)
    }

    if (isPermissionsReq) {
      if (decision === 'accept' || decision === 'acceptForSession') {
        return {
          permissions: p.permissions ?? {},
          scope: decision === 'acceptForSession' ? 'session' : 'turn'
        }
      }
      return { permissions: {} }
    }

    return { decision }
  }
}
