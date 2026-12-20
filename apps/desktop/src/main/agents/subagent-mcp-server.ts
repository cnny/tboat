import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { AGENT_KINDS, agentName, isAgentKind, type BuiltinAgentKind } from '@tboat/protocol'
import { agentEnabled, configuredAgents } from '../../shared/agents.js'
import { SUBAGENT_MCP_TOOL_NAMES, type SubagentMcpToolName } from '../../shared/knowledge-extraction.js'
import { extractConclusionMarkdown, isBlockingPrompt } from '../../shared/turn-blocks.js'
import type {
  AgentKind,
  AgentModelCatalog,
  AiProviderStatus,
  ApprovalDecision,
  AppSettings,
  CreateLocalSessionInput,
  GetModelCatalogOptions,
  LocalMessageBlock,
  LocalSession,
  NativeSubagent,
  PersonalWorktree,
  Project,
  ProjectMount,
  QueuedMessage,
  ReasoningEffort,
  SendMessageInput,
  SendMessageResult,
  UpdateLocalSessionPatch
} from '../../shared/types.js'
import { runGit } from '../worktrees/manager.js'
import type { PersonalWorktrees } from '../worktrees/personal.js'
import type { SubagentMcpConfig } from './types.js'

export { SUBAGENT_MCP_TOOL_NAMES, type SubagentMcpToolName }

const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_MCP_SESSIONS = 256
const DEFAULT_MAX_CONCURRENT_CHILDREN = 4
const DEFAULT_MAX_TOTAL_SPAWNS_PER_SESSION = 20
const DEFAULT_CIRCUIT_BREAKER_THRESHOLD = 3
const CIRCUIT_BREAKER_COOLDOWN_MS = 2 * 60 * 1000
const MIN_WAIT_TIMEOUT_MS = 5_000
const MAX_WAIT_TIMEOUT_MS = 180_000
const DEFAULT_WAIT_TIMEOUT_MS = 60_000
const MIN_ASK_PARENT_TIMEOUT_MS = 5_000
const MAX_ASK_PARENT_TIMEOUT_MS = 300_000
const DEFAULT_ASK_PARENT_TIMEOUT_MS = 120_000
const INTERRUPT_SETTLE_TIMEOUT_MS = 3_000

export const DEFAULT_MAX_CLOSURE_WAKES_PER_TURN = 3
export const DEFAULT_SETTLEMENT_SUMMARY_MAX_CHARS = 800
export const DEFAULT_SETTLEMENT_ERROR_MAX_CHARS = 400
export const DEFAULT_QUESTION_PROMPT_MAX_CHARS = 1_200
export const DEFAULT_QUESTION_OPTION_MAX_CHARS = 120

export const SUBAGENT_TOOLS_GUIDANCE_TAG = 'tboat_subagent_tools'
export const SUBAGENT_CHILD_GUIDANCE_TAG = 'tboat_subagent_child_context'
export const SUBAGENT_SETTLEMENT_TAG = 'tboat_subagent_settlement'
export const SUBAGENT_QUESTION_TAG = 'tboat_subagent_question'

const SUBAGENT_TOOL = {
  listEngines: 'subagent_list_engines',
  spawn: 'subagent_spawn',
  list: 'subagent_list',
  status: 'subagent_status',
  wait: 'subagent_wait',
  read: 'subagent_read',
  send: 'subagent_send',
  stop: 'subagent_stop',
  reply: 'subagent_reply',
  denyApproval: 'subagent_deny_approval',
  approveOnce: 'subagent_approve_once',
  keepOpen: 'subagent_keep_open',
  askParent: 'subagent_ask_parent',
  reportDone: 'subagent_report_done'
} as const satisfies Record<string, SubagentMcpToolName>

export const NATIVE_SUBAGENT_TOOL_HINTS: ReadonlyArray<readonly [BuiltinAgentKind, string]> = [
  ['codex', '`spawn_agent`'],
  ['claude', '`Task`/`Agent`'],
  ['antigravity', '`invoke_subagent`']
] as const

const VALID_REASONING_EFFORTS = new Set<ReasoningEffort>([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
])

export type SubagentWaitState =
  | 'running'
  | 'completed'
  | 'errored'
  | 'cancelled'
  | 'waiting_approval'
  | 'waiting_question'
  | 'waiting_parent'

export const ACTIVE_WAIT_STATES = new Set<SubagentWaitState>([
  'running',
  'waiting_approval',
  'waiting_question',
  'waiting_parent'
])
const TERMINAL_WAIT_STATES = new Set<SubagentWaitState>(['completed', 'errored', 'cancelled'])
const HUMAN_BLOCKED_WAIT_STATES = new Set<SubagentWaitState>(['waiting_approval', 'waiting_question'])
const CHILD_ONLY_TOOL_NAMES = new Set<SubagentMcpToolName>([
  SUBAGENT_TOOL.askParent,
  SUBAGENT_TOOL.reportDone
])

export interface SubagentReportDone {
  outcome: 'succeeded' | 'failed'
  summary: string
  files_modified: string[]
  reported_at: string
}

export interface PendingParentQuestionSummary {
  question_id: string
  question: string
  options: string[]
  created_at: string
}

export interface SubagentChildOverlay {
  reportDone?: SubagentReportDone
  pendingParentQuestion?: PendingParentQuestionSummary
  stopped?: boolean
}

export interface SubagentMcpConnectionInfo {
  baseUrl: string
  mcpUrl: string
}

export interface SubagentEngineBridge {
  getSession(id: string): Promise<LocalSession | null>
  listSubagentSessions(parentSessionId: string): Promise<LocalSession[]>
  createSession(
    input: CreateLocalSessionInput,
    personalWorktree?: PersonalWorktree,
    peerTask?: LocalSession['peerTask'],
    extra?: { additionalDirectories?: string[]; additionalProjects?: ProjectMount[] }
  ): Promise<LocalSession>
  updateSession?(id: string, patch: UpdateLocalSessionPatch): Promise<LocalSession | null>
  sendMessage(sessionId: string, input: SendMessageInput): Promise<SendMessageResult>
  enqueueMessage(
    sessionId: string,
    input: SendMessageInput
  ): Promise<{ ok: boolean; queuedMessages: QueuedMessage[]; error?: string }>
  interruptAndSend?(
    sessionId: string,
    input: SendMessageInput
  ): Promise<{ ok: boolean; delivery?: 'interrupted_and_sent' | 'queued'; error?: string }>
  isQueuePaused?(sessionId: string): boolean
  abortTurn(sessionId: string): Promise<{ ok: boolean }>
  respondApproval?(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<{ ok: boolean; error?: string }>
  promoteSubagentSession?(childSessionId: string): Promise<LocalSession | null>
  markSubagentSpawnFailed?(
    childSessionId: string,
    error: string,
    clearWorktree?: boolean
  ): Promise<void>
  getModelCatalog(options?: GetModelCatalogOptions): Promise<Record<AgentKind, AgentModelCatalog>>
  getActiveAssistantMessageId(sessionId: string): string | null
  mirrorSubagentState(
    parentSessionId: string,
    parentMessageId: string | null | undefined,
    agent: NativeSubagent
  ): void
  mirrorChildSessionToParent(
    childSessionId: string,
    reason?: string,
    extra?: { error?: string | null; statusOverride?: string; messageOverride?: string | null }
  ): void
}

export interface SubagentMcpServerOptions {
  engine: SubagentEngineBridge
  personalWorktrees?: PersonalWorktrees | null
  getSettings: () => AppSettings
  listProjects?: (spaceKey?: string) => Project[]
  listProviders?: () => Promise<AiProviderStatus[]>
  getCachedProviders?: () => AiProviderStatus[]
  serverVersion?: string
  maxConcurrentChildren?: number
  maxTotalSpawnsPerSession?: number
  circuitBreakerThreshold?: number
  maxClosureWakesPerTurn?: number
}

interface SubagentTokenBinding {
  sessionId: string
  rootSessionId: string
  depth: number
  maxDepth: number
  ancestorIds: string[]
  tokenDigest: Buffer
}

interface PendingParentQuestion {
  questionId: string
  subagentId: string
  parentSessionId: string
  question: string
  options: string[]
  createdAt: string
  resolve: (result: { answered: boolean; answer?: string; reason?: string }) => void
  timer: NodeJS.Timeout
}

interface SubagentWaiter {
  callerSessionId: string
  subagentIds: Set<string>
  mode: 'any' | 'all'
  resolve: (reason: string) => void
}

interface IdleWaiter {
  sessionId: string
  resolve: () => void
}

interface ParentClosureTracker {
  trackedChildIds: Set<string>
  generation: number
}

interface SettlementChildSummary {
  subagentId: string
  title: string
  status: SubagentWaitState
  summary: string | null
  error: string | null
  worktreeBranch: string | null
  modifiedFilesCount: number
  promoted: boolean
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface ToolOutcome {
  isError?: boolean
  data: Record<string, unknown>
}

interface McpToolDef {
  name: SubagentMcpToolName
  description: string
  inputSchema: Record<string, unknown>
}

const STATIC_SUBAGENT_MCP_TOOLS: readonly McpToolDef[] = [
  {
    name: 'subagent_list_engines',
    description:
      'List available/enabled TBoat agent engines (e.g. codex, antigravity, claude, cursor), their installation/auth status, default model, and supported models/reasoning efforts.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'subagent_spawn',
    description:
      'Spawn an asynchronous TBoat child subagent session on any enabled engine. Use workspace="worktree" for isolated parallel Git edits (supports cross-repo project_id or workspace_path), workspace="shared" for read-only analysis or non-Git folders, or workspace="existing" with workspace_path/project_id for another allowed project or Git linked worktree. Pass request_id for idempotent retries.',
    inputSchema: {
      type: 'object',
      properties: {
        engine: {
          type: 'string',
          description: 'Target TBoat engine ID (e.g. "codex", "antigravity", "claude", "cursor").'
        },
        model: {
          type: 'string',
          description: 'Optional model ID override for the target engine.'
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          description: 'Optional reasoning effort override.'
        },
        title: {
          type: 'string',
          description: 'Short human-readable task title shown in the Subagents panel.'
        },
        prompt: {
          type: 'string',
          description: 'Complete self-contained task specification and acceptance criteria for the subagent.'
        },
        role: {
          type: 'string',
          description: 'Optional short role label (e.g. "researcher", "implementer", "verifier").'
        },
        workspace: {
          type: 'string',
          enum: ['shared', 'worktree', 'existing'],
          description:
            'Workspace mode: defaults to TBoat settings ("shared" or "worktree"). "worktree" creates an isolated Git worktree (from the parent checkout, or from another registered TBoat project when project_id / workspace_path is supplied). "existing" targets an explicit allowed workspace_path or project_id (including registered TBoat projects, sibling worktrees, and linked Git worktrees of allowed repos).'
        },
        project_id: {
          type: 'string',
          description:
            'Optional registered TBoat project ID (from workbench_list_local_projects) or unique project name. Use with workspace="worktree" to create an isolated cross-repo Git worktree in that project, or with workspace="existing"/"shared" to target that project directly.'
        },
        workspace_path: {
          type: 'string',
          description:
            'Existing absolute directory inside a registered TBoat project, the parent workspace, a sibling worktree, or a linked Git worktree of an allowed repository. Required when workspace="existing" unless project_id is provided; also accepted with workspace="worktree" to branch a new isolated worktree from that target repository.'
        },
        base_branch: {
          type: 'string',
          description:
            'Optional Git branch (e.g. "main" or "origin/main") in the target repository to branch from when workspace="worktree".'
        },
        copy_changes: {
          type: 'boolean',
          description:
            'When workspace="worktree" without base_branch, whether to copy uncommitted changes from the target checkout (default true; pass false for a clean HEAD worktree).'
        },
        keep_open: {
          type: 'boolean',
          description:
            'If true, automatically promote the child subagent to a standalone visible session when it completes cleanly.'
        },
        request_id: {
          type: 'string',
          description: 'Optional caller-supplied idempotency key to avoid duplicate spawns on retry.'
        }
      },
      required: ['engine', 'title', 'prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'subagent_list',
    description: 'List child subagent sessions spawned by the current session with live status and pending prompt indicators.',
    inputSchema: {
      type: 'object',
      properties: {
        include_finished: {
          type: 'boolean',
          description: 'Include completed, errored, and cancelled subagents (default true).'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'subagent_status',
    description:
      'Inspect detailed status of one owned subagent including pending approvals/questions, pending ask_parent question, worktree summary, latest conclusion, and explicit report_done payload.',
    inputSchema: {
      type: 'object',
      properties: {
        subagent_id: {
          type: 'string',
          description: 'The subagent_id returned by subagent_spawn.'
        }
      },
      required: ['subagent_id'],
      additionalProperties: false
    }
  },
  {
    name: 'subagent_wait',
    description:
      'Event-driven wait for one or more owned subagents until any (mode="any") or all (mode="all") reach a notable state (completed, errored, cancelled, waiting_approval, waiting_question, waiting_parent) or timeout. Always prefer subagent_wait over polling subagent_status.',
    inputSchema: {
      type: 'object',
      properties: {
        subagent_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'List of owned subagent IDs to wait on.'
        },
        mode: {
          type: 'string',
          enum: ['any', 'all'],
          description: 'Wait until any subagent changes to a notable state ("any", default) or all do ("all").'
        },
        timeout_ms: {
          type: 'number',
          description: 'Wait timeout in milliseconds (clamped 5000..180000, default 60000).'
        }
      },
      required: ['subagent_ids'],
      additionalProperties: false
    }
  },
  {
    name: 'subagent_read',
    description:
      'Read cursor-paginated structured trace entries (messages, text, tool calls, file changes, approvals, questions) from an owned subagent session, live or post-completion.',
    inputSchema: {
      type: 'object',
      properties: {
        subagent_id: {
          type: 'string',
          description: 'The owned subagent_id to inspect.'
        },
        cursor: {
          type: ['number', 'string'],
          description: 'Optional entry index cursor returned as next_cursor from a previous read (default 0).'
        },
        limit: {
          type: 'number',
          description: 'Maximum entries to return (1..200, default 40).'
        },
        include_tool_calls: {
          type: 'boolean',
          description: 'Include tool_call trace entries (default true).'
        },
        include_thinking: {
          type: 'boolean',
          description: 'Include reasoning/thinking blocks (default false).'
        }
      },
      required: ['subagent_id'],
      additionalProperties: false
    }
  },
  {
    name: 'subagent_send',
    description:
      'Send a follow-up instruction to an owned subagent: queues behind an active turn (or interrupts/steers when interrupt=true), or resumes a completed/idle subagent for a follow-up turn.',
    inputSchema: {
      type: 'object',
      properties: {
        subagent_id: {
          type: 'string',
          description: 'The owned subagent_id to message.'
        },
        message: {
          type: 'string',
          description: 'Follow-up prompt or steering instruction.'
        },
        interrupt: {
          type: 'boolean',
          description: 'If true and the subagent is running, steer or abort the active turn before delivering this message.'
        },
        request_id: {
          type: 'string',
          description: 'Optional idempotency key for safe retries.'
        }
      },
      required: ['subagent_id', 'message'],
      additionalProperties: false
    }
  },
  {
    name: 'subagent_stop',
    description:
      'Stop an owned subagent turn and recursively stop any nested descendants. Never deletes the subagent worktree.',
    inputSchema: {
      type: 'object',
      properties: {
        subagent_id: {
          type: 'string',
          description: 'The owned subagent_id to stop.'
        }
      },
      required: ['subagent_id'],
      additionalProperties: false
    }
  },
  {
    name: 'subagent_reply',
    description:
      'Reply to a pending subagent_ask_parent question from an owned child subagent, immediately unblocking the child.',
    inputSchema: {
      type: 'object',
      properties: {
        question_id: {
          type: 'string',
          description: 'The question_id from subagent_wait / subagent_status / subagent_list.'
        },
        answer: {
          type: 'string',
          description: 'The answer or decision to deliver back to the waiting subagent.'
        }
      },
      required: ['question_id', 'answer'],
      additionalProperties: false
    }
  },
  {
    name: 'subagent_ask_parent',
    description:
      'Child-only tool: ask your parent coordinator agent a blocking clarification or decision question and wait for subagent_reply.',
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'Clear, concise question for the parent coordinator.'
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional concise list of suggested options.'
        },
        timeout_ms: {
          type: 'number',
          description: 'Timeout in milliseconds waiting for parent reply (clamped 5000..300000, default 120000).'
        }
      },
      required: ['question'],
      additionalProperties: false
    }
  },
  {
    name: 'subagent_report_done',
    description:
      'Child-only tool: submit a structured completion report (outcome, concise summary, modified files) to your parent coordinator.',
    inputSchema: {
      type: 'object',
      properties: {
        outcome: {
          type: 'string',
          enum: ['succeeded', 'failed'],
          description: 'Whether you completed the assigned task ("succeeded") or could not finish ("failed").'
        },
        summary: {
          type: 'string',
          description: 'Concise summary of findings, changes, and verification evidence.'
        },
        files_modified: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of modified file paths.'
        }
      },
      required: ['outcome', 'summary'],
      additionalProperties: false
    }
  },
  {
    name: 'subagent_deny_approval',
    description:
      'Decline a pending tool/command approval on an owned child subagent (first-answer-wins with human UI) and optionally deliver a short reason note.',
    inputSchema: {
      type: 'object',
      properties: {
        subagent_id: {
          type: 'string',
          description: 'The owned subagent_id with the pending approval.'
        },
        approval_id: {
          type: 'string',
          description: 'The approval_id from subagent_wait / subagent_status.'
        },
        reason: {
          type: 'string',
          description: 'Optional short reason delivered to the subagent explaining why the action was declined.'
        }
      },
      required: ['subagent_id', 'approval_id'],
      additionalProperties: false
    }
  },
  {
    name: 'subagent_approve_once',
    description:
      'Approve a pending tool/command approval once (never session-wide, never interactive user questions) on an owned child subagent. Requires the opt-in "Allow coordinator approve-once" setting in TBoat Settings.',
    inputSchema: {
      type: 'object',
      properties: {
        subagent_id: {
          type: 'string',
          description: 'The owned subagent_id with the pending approval.'
        },
        approval_id: {
          type: 'string',
          description: 'The approval_id from subagent_wait / subagent_status.'
        },
        reason: {
          type: 'string',
          description: 'Optional audit note explaining why this approval was allowed once.'
        }
      },
      required: ['subagent_id', 'approval_id'],
      additionalProperties: false
    }
  },
  {
    name: 'subagent_keep_open',
    description:
      'Promote an owned child subagent immediately into a standalone top-level TBoat session so the user can inspect and continue it independently.',
    inputSchema: {
      type: 'object',
      properties: {
        subagent_id: {
          type: 'string',
          description: 'The owned subagent_id to promote to a standalone session.'
        }
      },
      required: ['subagent_id'],
      additionalProperties: false
    }
  }
] as const

const STATIC_PARENT_MCP_TOOLS: readonly McpToolDef[] = STATIC_SUBAGENT_MCP_TOOLS.filter(
  (tool) => !CHILD_ONLY_TOOL_NAMES.has(tool.name)
)

const STATIC_CHILD_ONLY_MCP_TOOLS: readonly McpToolDef[] = STATIC_SUBAGENT_MCP_TOOLS.filter((tool) =>
  CHILD_ONLY_TOOL_NAMES.has(tool.name)
)

/**
 * 100%-static Turn-1 guidance injected ONLY on sessions allowed to spawn TBoat subagents
 * (`currentDepth < maxDepth`), preserving Turn 2+ prompt-cache stability.
 */
export function buildStaticSessionStartSubagentToolsGuidance(): string {
  const nativeHints = NATIVE_SUBAGENT_TOOL_HINTS.map(([kind, tools]) => `${agentName(kind)} ${tools}`).join(', ')
  const builtinEngines = AGENT_KINDS.map((kind) => `\`${kind}\``).join(', ')
  const inspectTools = [SUBAGENT_TOOL.list, SUBAGENT_TOOL.status, SUBAGENT_TOOL.read]
    .map((name) => `\`${name}\``)
    .join(', ')
  const controlTools = [
    SUBAGENT_TOOL.send,
    SUBAGENT_TOOL.reply,
    SUBAGENT_TOOL.stop,
    SUBAGENT_TOOL.denyApproval,
    SUBAGENT_TOOL.approveOnce,
    SUBAGENT_TOOL.keepOpen
  ]
    .map((name) => `\`${name}\``)
    .join(', ')

  return [
    `<${SUBAGENT_TOOLS_GUIDANCE_TAG}>`,
    'Subagent routing & collaboration rules (native-first + TBoat cross-engine escalation):',
    `- Native-first routing: When your current engine has built-in native subagent tools (e.g., ${nativeHints}), prefer native subagents for same-engine delegation.`,
    `- When to use \`tboat_subagent\` MCP (\`${SUBAGENT_TOOL.spawn}\`, \`${SUBAGENT_TOOL.wait}\`, etc.): Use it whenever the user asks to delegate to a different agent/engine, run multiple different agents/engines together as subagents, or explicitly needs isolated Git worktree editing (\`workspace: "worktree"\`) or standalone-promotable child chats (\`keep_open: true\`).`,
    '- Collaboration & anti-duplication rules (apply to BOTH native and TBoat subagents):',
    '  1. Never duplicate/redo work or concurrently launch the same test/verification script already assigned to an active subagent.',
    '  2. In a shared workspace, strictly partition file ownership — never edit the same file concurrently from the parent and a subagent (or across sibling subagents); serialize edits or use `tboat_subagent` with `workspace: "worktree"` when edits could overlap.',
    `  3. Always settle/collect subagent results before finishing your turn (for \`tboat_subagent\`, call \`${SUBAGENT_TOOL.wait}(mode: "all")\` or stop unneeded children via \`${SUBAGENT_TOOL.stop}\` before replying).`,
    'Available `tboat-subagent` / `tboat_subagent` MCP tools:',
    `- \`${SUBAGENT_TOOL.listEngines}\`: discover enabled/installed TBoat engines (${builtinEngines}, custom ACP) and models.`,
    `- \`${SUBAGENT_TOOL.spawn}\`: launch an async child subagent (\`workspace: "shared"\`, \`"worktree"\` with optional \`project_id\` / \`workspace_path\` for cross-repo isolation and \`base_branch\` / \`copy_changes\`, or \`"existing"\` with allowed \`workspace_path\` / \`project_id\` including linked Git worktrees; optional \`keep_open: true\`). Children inherit your permission mode (in \`plan\` mode, isolated \`worktree\` spawns require approval) and isolated worktrees are never auto-merged—review changes via \`${SUBAGENT_TOOL.status}\` or let the user apply them in UI.`,
    `- \`${SUBAGENT_TOOL.wait}\`: event-driven wait (\`mode: "any" | "all"\`). \`mode: "all"\` returns \`all_settled\` only when every target reaches a terminal state; it wakes immediately on \`waiting_parent\` and wakes once per new human \`waiting_approval\`/\`waiting_question\` without spinning on repeat waits.`,
    `- ${inspectTools}: inspect owned children and tail cursor-paginated structured traces.`,
    `- ${controlTools} (${SUBAGENT_TOOL.approveOnce} only if enabled in Settings): follow up/steer, answer \`waiting_parent\` questions, stop a child tree (preserving worktrees), manage child approvals, or promote a child to a standalone chat.`,
    `</${SUBAGENT_TOOLS_GUIDANCE_TAG}>`
  ].join('\n')
}

/**
 * 100%-static Turn-1 guidance injected ONLY on TBoat-managed child subagent sessions,
 * explaining workspace ownership discipline, parent escalation (`subagent_ask_parent`),
 * and structured completion (`subagent_report_done`).
 */
export function buildStaticSessionStartSubagentChildGuidance(): string {
  return [
    `<${SUBAGENT_CHILD_GUIDANCE_TAG}>`,
    'You are running as a TBoat-managed child subagent delegated by a parent agent.',
    '- Focus strictly on your assigned scope, owned files, and acceptance criteria.',
    '- In a shared workspace, stay strictly within your owned files/scope and never edit unowned files concurrently with the parent or sibling subagents.',
    `- If you are blocked on an ambiguous decision or requirement that your parent must resolve, call \`${SUBAGENT_TOOL.askParent}({ question, options? })\` to ask the parent agent.`,
    `- Before finishing, call \`${SUBAGENT_TOOL.reportDone}({ outcome: "succeeded" | "failed", summary, files_modified? })\` with concise results and verification evidence (if omitted, your final reply will still settle the task).`,
    `</${SUBAGENT_CHILD_GUIDANCE_TAG}>`
  ].join('\n')
}

export function buildSharedWorkspaceCoordinationHint(): string {
  return `Shared workspace: do not concurrently edit files owned by this subagent or duplicate its work/tests; settle results via \`${SUBAGENT_TOOL.wait}(mode: "all")\` before finishing your turn.`
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key]
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  return trimmed ? trimmed : undefined
}

function optionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const val = obj[key]
  return typeof val === 'boolean' ? val : undefined
}

function optionalNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const val = obj[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined
}

function optionalStringArray(obj: Record<string, unknown>, key: string): string[] {
  const val = obj[key]
  if (!Array.isArray(val)) return []
  return val
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(value)))
}

function clipText(text: string, maxLen: number): string {
  const normalized = text.trim()
  if (normalized.length <= maxLen) return normalized
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`
}

function extractLatestAssistantSummary(session: LocalSession, maxLen = 2000): string | null {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const msg = session.messages[i]!
    if (msg.role !== 'assistant') continue
    const conclusion = extractConclusionMarkdown(msg.blocks).trim()
    if (conclusion) return clipText(conclusion, maxLen)
  }
  return null
}

function collectPendingApprovals(session: LocalSession): Array<{
  approval_id: string
  title: string
  summary: string
  command?: string
  file_path?: string
  options: Array<{ id: string; label: string; kind?: string }>
}> {
  const out: Array<{
    approval_id: string
    title: string
    summary: string
    command?: string
    file_path?: string
    options: Array<{ id: string; label: string; kind?: string }>
  }> = []
  const inspectBlocks = (blocks: readonly LocalMessageBlock[]) => {
    for (const b of blocks) {
      if (b.type === 'approval' && b.status === 'pending') {
        out.push({
          approval_id: b.approvalId,
          title: b.title,
          summary: b.summary,
          ...(b.command ? { command: b.command } : {}),
          ...(b.filePath ? { file_path: b.filePath } : {}),
          options: (b.options ?? []).map((o) => ({ id: o.optionId, label: o.label, kind: o.kind }))
        })
      }
    }
  }
  for (const msg of session.messages ?? []) {
    inspectBlocks(msg.blocks ?? [])
    for (const sub of msg.subagents ?? []) {
      if (sub.blocks) inspectBlocks(sub.blocks)
    }
  }
  return out
}

function collectPendingQuestions(session: LocalSession): Array<{
  question_id: string
  title: string
  question: string
  options: Array<{ id: string; label: string; description?: string }>
  allow_free_text: boolean
}> {
  const out: Array<{
    question_id: string
    title: string
    question: string
    options: Array<{ id: string; label: string; description?: string }>
    allow_free_text: boolean
  }> = []
  const inspectBlocks = (blocks: readonly LocalMessageBlock[]) => {
    for (const b of blocks) {
      if (b.type === 'ask_question' && isBlockingPrompt(b)) {
        out.push({
          question_id: b.questionId,
          title: b.title,
          question: b.question,
          options: (b.options ?? []).map((o) => ({
            id: o.optionId,
            label: o.label,
            ...(o.description ? { description: o.description } : {})
          })),
          allow_free_text: b.allowFreeText
        })
      }
    }
  }
  for (const msg of session.messages ?? []) {
    inspectBlocks(msg.blocks ?? [])
    for (const sub of msg.subagents ?? []) {
      if (sub.blocks) inspectBlocks(sub.blocks)
    }
  }
  return out
}

const ACTIVE_SUBAGENT_STATUS_SET = new Set([
  'running',
  'in_progress',
  'pending',
  'queued',
  'requires_action',
  'waiting_approval',
  'waiting_question',
  'waiting_parent'
])

function buildTraceEntries(
  session: LocalSession,
  options: { includeToolCalls: boolean; includeThinking: boolean }
): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = []
  let seq = 0
  const isChildActive = session.status === 'running' || session.status === 'waiting_approval'

  for (let msgIdx = 0; msgIdx < session.messages.length; msgIdx++) {
    const msg = session.messages[msgIdx]!
    const isLastMessage = msgIdx === session.messages.length - 1

    if (msg.role === 'user') {
      const text =
        msg.text?.trim() ||
        msg.blocks
          .filter((b): b is Extract<LocalMessageBlock, { type: 'text' }> => b.type === 'text')
          .map((b) => b.text.trim())
          .filter(Boolean)
          .join('\n')
      if (text) {
        entries.push({
          seq: seq++,
          role: 'user',
          kind: 'message',
          message_id: msg.id,
          created_at: msg.createdAt,
          text: clipText(text, 4_000)
        })
      }
      continue
    }

    if (msg.role !== 'assistant') continue

    for (const corr of msg.corrections ?? []) {
      const corrText = corr.text?.trim() ?? ''
      entries.push({
        seq: seq++,
        role: 'user',
        kind: 'steering',
        message_id: msg.id,
        correction_id: corr.id,
        created_at: corr.createdAt,
        text: clipText(corrText, 4_000)
      })
    }

    for (let blockIdx = 0; blockIdx < msg.blocks.length; blockIdx++) {
      const block = msg.blocks[blockIdx]!
      const isTailBlock = isLastMessage && blockIdx === msg.blocks.length - 1

      if (block.type === 'text') {
        const trimmed = block.text.trim()
        entries.push({
          seq: seq++,
          role: 'assistant',
          kind: 'text',
          message_id: msg.id,
          block_id: block.id,
          in_progress: isChildActive && isTailBlock,
          ...(block.commentary ? { commentary: true } : {}),
          text: clipText(trimmed, 4_000)
        })
      } else if (block.type === 'thinking') {
        if (!options.includeThinking) continue
        const trimmed = block.text.trim()
        entries.push({
          seq: seq++,
          role: 'assistant',
          kind: 'thinking',
          message_id: msg.id,
          block_id: block.id,
          done: block.done,
          in_progress: !block.done,
          text: clipText(trimmed, 2_000)
        })
      } else if (block.type === 'tool_call') {
        if (!options.includeToolCalls) continue
        entries.push({
          seq: seq++,
          role: 'assistant',
          kind: 'tool_call',
          message_id: msg.id,
          block_id: block.id,
          name: block.name,
          title: block.title,
          status: block.status,
          in_progress: block.status === 'running',
          ...(block.input ? { input: clipText(block.input, 1_000) } : {}),
          ...(block.output ? { output: clipText(block.output, 2_000) } : {}),
          ...(block.exitCode !== undefined ? { exit_code: block.exitCode } : {}),
          ...(block.durationMs !== undefined ? { duration_ms: block.durationMs } : {})
        })
      } else if (block.type === 'file_change') {
        entries.push({
          seq: seq++,
          role: 'assistant',
          kind: 'file_change',
          message_id: msg.id,
          block_id: block.id,
          path: block.path,
          change_kind: block.kind,
          ...(block.additions !== undefined ? { additions: block.additions } : {}),
          ...(block.deletions !== undefined ? { deletions: block.deletions } : {})
        })
      } else if (block.type === 'approval') {
        entries.push({
          seq: seq++,
          role: 'assistant',
          kind: 'approval',
          message_id: msg.id,
          approval_id: block.approvalId,
          title: block.title,
          summary: block.summary,
          status: block.status,
          in_progress: block.status === 'pending',
          ...(block.chosenOption ? { chosen_option: block.chosenOption } : {})
        })
      } else if (block.type === 'ask_question') {
        entries.push({
          seq: seq++,
          role: 'assistant',
          kind: 'ask_question',
          message_id: msg.id,
          question_id: block.questionId,
          title: block.title,
          question: block.question,
          status: block.status,
          in_progress: block.status === 'pending',
          ...(block.answerText ? { answer_text: block.answerText } : {})
        })
      }
    }

    for (const sub of msg.subagents ?? []) {
      const subStatus = sub.status ?? 'running'
      entries.push({
        seq: seq++,
        role: 'assistant',
        kind: 'subagent',
        message_id: msg.id,
        subagent_id: sub.id,
        source: sub.source ?? 'native',
        title: sub.title ?? null,
        role_label: sub.role ?? null,
        status: subStatus,
        in_progress: ACTIVE_SUBAGENT_STATUS_SET.has(subStatus),
        ...(sub.message ? { summary: clipText(sub.message, 1_000) } : {}),
        ...(sub.error ? { error: clipText(sub.error, 500) } : {}),
        ...(sub.pendingApprovalCount ? { pending_approval_count: sub.pendingApprovalCount } : {}),
        ...(sub.pendingQuestionCount ? { pending_question_count: sub.pendingQuestionCount } : {})
      })
    }
  }

  return entries
}

/**
 * Local loopback (`127.0.0.1:0`) Streamable HTTP JSON-RPC 2.0 MCP server enabling
 * cross-engine TBoat subagent orchestration (`tboat-subagent`).
 *
 * Security & caching invariants:
 * - Stable per-session 32-byte Bearer tokens verified via `sha256` + `timingSafeEqual`.
 * - Caller identity (`sessionId`, `rootSessionId`, `depth`, `maxDepth`, `ancestorIds`) is
 *   derived strictly from the verified Bearer token, never from tool arguments.
 * - 100% static 11-tool catalog preserves prompt-cache prefix across turns.
 * - Ref-counted `withReadOnlyFreeze(sessionId, fn)` blocks all mutating calls during
 *   pre-compact knowledge extraction or read-only forked turns.
 */
interface CircuitBreakerEntry {
  failures: number
  lastFailureAt: number
}

interface ChildStartupContext {
  callerSessionId: string
  engine: AgentKind
  hadProgress: boolean
}

export class SubagentMcpServer {
  private readonly engine: SubagentEngineBridge
  private readonly personalWorktrees: PersonalWorktrees | null
  private readonly getSettings: () => AppSettings
  private readonly listProjects?: (spaceKey?: string) => Project[]
  private readonly listProviders?: () => Promise<AiProviderStatus[]>
  private readonly getCachedProviders?: () => AiProviderStatus[]
  private readonly serverVersion: string
  private readonly maxConcurrentOverride?: number
  private readonly maxTotalSpawnsOverride?: number
  private readonly circuitBreakerThreshold: number
  private readonly maxClosureWakesPerTurn: number

  private readonly sessionTokens = new Map<string, string>()
  private readonly bindingsByToken = new Map<string, SubagentTokenBinding>()
  private readonly frozenSessions = new Map<string, number>()
  private readonly mcpSessions = new Set<string>()

  private readonly reportsBySubagentId = new Map<string, SubagentReportDone>()
  private readonly pendingParentQuestionsById = new Map<string, PendingParentQuestion>()
  private readonly pendingParentQuestionIdBySubagent = new Map<string, string>()
  private readonly stoppedSubagentIds = new Set<string>()
  private readonly keepOpenSubagentIds = new Set<string>()

  private readonly spawnIdempotencyByCaller = new Map<string, Map<string, Promise<ToolOutcome>>>()
  private readonly sendIdempotencyByCaller = new Map<string, Map<string, Promise<ToolOutcome>>>()
  private readonly inFlightSpawnsByCaller = new Map<string, number>()
  private readonly inFlightCreatedChildIds = new Set<string>()
  private readonly spawnAdmissionChainByCaller = new Map<string, Promise<void>>()
  private readonly totalSpawnsByCaller = new Map<string, number>()
  private readonly circuitBreakerByCallerEngine = new Map<string, CircuitBreakerEntry>()
  private readonly childStartupContext = new Map<string, ChildStartupContext>()
  private readonly lastReportedBlockedSigByCaller = new Map<string, Map<string, string>>()

  private readonly closureTrackersByParent = new Map<string, ParentClosureTracker>()
  private readonly closureGenerationByParent = new Map<string, number>()
  private readonly closureWakeInFlightParents = new Set<string>()
  private readonly closureWakeCountByParent = new Map<string, number>()
  private readonly notifiedSettlementSigByParent = new Map<string, Map<string, string>>()
  private readonly wokenQuestionIds = new Set<string>()

  private readonly waiters = new Set<SubagentWaiter>()
  private readonly idleWaiters = new Set<IdleWaiter>()
  private stateVersion = 0

  private server: http.Server | null = null
  private connectionInfo: SubagentMcpConnectionInfo | null = null

  constructor(options: SubagentMcpServerOptions) {
    this.engine = options.engine
    this.personalWorktrees = options.personalWorktrees ?? null
    this.getSettings = options.getSettings
    this.listProjects = options.listProjects
    this.listProviders = options.listProviders
    this.getCachedProviders = options.getCachedProviders
    this.serverVersion = options.serverVersion ?? '1.0.0'
    this.maxConcurrentOverride =
      typeof options.maxConcurrentChildren === 'number' && Number.isFinite(options.maxConcurrentChildren)
        ? Math.max(1, Math.floor(options.maxConcurrentChildren))
        : undefined
    this.maxTotalSpawnsOverride =
      typeof options.maxTotalSpawnsPerSession === 'number' &&
      Number.isFinite(options.maxTotalSpawnsPerSession)
        ? Math.max(1, Math.floor(options.maxTotalSpawnsPerSession))
        : undefined
    this.circuitBreakerThreshold = Math.max(
      1,
      options.circuitBreakerThreshold ?? DEFAULT_CIRCUIT_BREAKER_THRESHOLD
    )
    this.maxClosureWakesPerTurn =
      typeof options.maxClosureWakesPerTurn === 'number' && Number.isFinite(options.maxClosureWakesPerTurn)
        ? Math.max(0, Math.floor(options.maxClosureWakesPerTurn))
        : DEFAULT_MAX_CLOSURE_WAKES_PER_TURN
  }

  private resolveMaxConcurrentChildren(): number {
    if (this.maxConcurrentOverride !== undefined) return this.maxConcurrentOverride
    const configured = this.getSettings().subagentMaxConcurrent
    return typeof configured === 'number' && Number.isFinite(configured)
      ? clamp(configured, 1, 8)
      : DEFAULT_MAX_CONCURRENT_CHILDREN
  }

  private resolveMaxTotalSpawns(): number {
    if (this.maxTotalSpawnsOverride !== undefined) return this.maxTotalSpawnsOverride
    const configured = this.getSettings().subagentMaxTotalSpawns
    return typeof configured === 'number' && Number.isFinite(configured)
      ? clamp(configured, 1, 50)
      : DEFAULT_MAX_TOTAL_SPAWNS_PER_SESSION
  }

  private resolveDefaultWorkspace(): 'shared' | 'worktree' {
    return this.getSettings().subagentDefaultWorkspace === 'worktree' ? 'worktree' : 'shared'
  }

  private trackMcpSession(sessionId: string): void {
    if (this.mcpSessions.has(sessionId)) {
      this.mcpSessions.delete(sessionId)
    }
    this.mcpSessions.add(sessionId)
    while (this.mcpSessions.size > MAX_MCP_SESSIONS) {
      const oldest = this.mcpSessions.values().next().value
      if (!oldest) break
      this.mcpSessions.delete(oldest)
    }
  }

  public getConnectionInfo(): SubagentMcpConnectionInfo | null {
    return this.connectionInfo ? { ...this.connectionInfo } : null
  }

  public async start(): Promise<SubagentMcpConnectionInfo> {
    if (this.connectionInfo) return { ...this.connectionInfo }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res)
    })

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(0, '127.0.0.1')
    })

    const addr = server.address() as AddressInfo | null
    if (!addr || typeof addr === 'string') {
      server.close()
      throw new Error('Failed to bind SubagentMcpServer to 127.0.0.1.')
    }

    const baseUrl = `http://127.0.0.1:${addr.port}`
    this.server = server
    this.connectionInfo = {
      baseUrl,
      mcpUrl: `${baseUrl}/mcp`
    }
    return { ...this.connectionInfo }
  }

  public async stop(): Promise<void> {
    // Unblock any active wait / ask_parent calls cleanly before closing sockets.
    for (const pending of Array.from(this.pendingParentQuestionsById.values())) {
      clearTimeout(pending.timer)
      this.pendingParentQuestionsById.delete(pending.questionId)
      this.pendingParentQuestionIdBySubagent.delete(pending.subagentId)
      pending.resolve({ answered: false, reason: 'server_stopped' })
    }
    for (const waiter of Array.from(this.waiters)) {
      this.waiters.delete(waiter)
      waiter.resolve('server_stopped')
    }
    for (const idle of Array.from(this.idleWaiters)) {
      this.idleWaiters.delete(idle)
      idle.resolve()
    }
    this.closureTrackersByParent.clear()
    this.closureGenerationByParent.clear()
    this.closureWakeInFlightParents.clear()
    this.closureWakeCountByParent.clear()
    this.notifiedSettlementSigByParent.clear()
    this.wokenQuestionIds.clear()
    this.mcpSessions.clear()

    const server = this.server
    this.server = null
    this.connectionInfo = null
    if (!server) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 2_000)
      timer.unref?.()
      server.close(() => {
        clearTimeout(timer)
        resolve()
      })
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections()
      }
    })
  }

  public issueSessionConfig(input: {
    sessionId: string
    rootSessionId: string
    depth: number
    maxDepth: number
    ancestorIds: string[]
  }): SubagentMcpConfig | null {
    if (!this.connectionInfo) return null
    let token = this.sessionTokens.get(input.sessionId)
    if (!token) {
      token = randomBytes(32).toString('hex')
      this.sessionTokens.set(input.sessionId, token)
      this.bindingsByToken.set(token, {
        sessionId: input.sessionId,
        rootSessionId: input.rootSessionId,
        depth: input.depth,
        maxDepth: input.maxDepth,
        ancestorIds: [...input.ancestorIds],
        tokenDigest: sha256Buffer(token)
      })
    } else {
      const existing = this.bindingsByToken.get(token)
      if (existing) {
        existing.rootSessionId = input.rootSessionId
        existing.depth = input.depth
        existing.maxDepth = input.maxDepth
        existing.ancestorIds = [...input.ancestorIds]
      }
    }
    return {
      baseUrl: this.connectionInfo.baseUrl,
      mcpUrl: this.connectionInfo.mcpUrl,
      token,
      maxDepth: input.maxDepth,
      currentDepth: input.depth
    }
  }

  public revokeSessionToken(sessionId: string): void {
    const token = this.sessionTokens.get(sessionId)
    if (token) {
      this.sessionTokens.delete(sessionId)
      this.bindingsByToken.delete(token)
    }
    this.frozenSessions.delete(sessionId)
    this.spawnIdempotencyByCaller.delete(sessionId)
    this.sendIdempotencyByCaller.delete(sessionId)
    this.inFlightSpawnsByCaller.delete(sessionId)
    this.inFlightCreatedChildIds.delete(sessionId)
    this.spawnAdmissionChainByCaller.delete(sessionId)
    this.totalSpawnsByCaller.delete(sessionId)
    this.resetCallerCircuitBreakers(sessionId)
    this.childStartupContext.delete(sessionId)
    this.reportsBySubagentId.delete(sessionId)
    this.stoppedSubagentIds.delete(sessionId)
    this.keepOpenSubagentIds.delete(sessionId)
    const affectedClosureParents: string[] = []
    for (const [parentId, tracker] of this.closureTrackersByParent.entries()) {
      if (parentId !== sessionId && tracker.trackedChildIds.has(sessionId)) {
        affectedClosureParents.push(parentId)
      }
    }
    this.clearParentClosureState(sessionId, { clearHistory: true })
    this.lastReportedBlockedSigByCaller.delete(sessionId)
    this.clearReportedBlockedSigForChild(sessionId)
    this.cancelPendingParentQuestion(sessionId, 'session_deleted')
    // Also cancel any pending parent questions raised by children targeting this session as parent
    for (const pending of Array.from(this.pendingParentQuestionsById.values())) {
      if (pending.parentSessionId === sessionId) {
        this.cancelPendingParentQuestion(pending.subagentId, 'parent_deleted')
      }
    }
    this.notifyIdleWaiters(sessionId)
    this.notifyParentAborted(sessionId)
    for (const parentId of affectedClosureParents) {
      void this.evaluateParentClosure(parentId)
    }
  }

  public resetCallerCircuitBreakers(callerSessionId: string): void {
    const prefix = `${callerSessionId}::`
    for (const key of Array.from(this.circuitBreakerByCallerEngine.keys())) {
      if (key.startsWith(prefix)) {
        this.circuitBreakerByCallerEngine.delete(key)
      }
    }
  }

  public notifyChildProgress(childSessionId: string): void {
    const ctx = this.childStartupContext.get(childSessionId)
    if (ctx && !ctx.hadProgress) {
      ctx.hadProgress = true
      this.resetEngineFailures(ctx.callerSessionId, ctx.engine)
    }
  }

  public notifyChildPromoted(parentSessionId: string, childSessionId: string): void {
    this.keepOpenSubagentIds.delete(childSessionId)
    this.clearReportedBlockedSigForChild(childSessionId)
    this.stateVersion += 1
    this.notifyIdleWaiters(childSessionId)
    void this.evaluateWaiters(parentSessionId, childSessionId, 'promoted').finally(() => {
      void this.evaluateParentClosure(parentSessionId)
    })
  }

  public async replySubagentQuestion(
    parentSessionId: string,
    questionId: string,
    answer: string
  ): Promise<{ ok: boolean; error?: string }> {
    const cleanQuestionId = questionId.trim()
    const cleanAnswer = answer.trim()
    if (!cleanQuestionId || !cleanAnswer) {
      return { ok: false, error: 'Both questionId and answer are required.' }
    }
    const pending = this.pendingParentQuestionsById.get(cleanQuestionId)
    if (!pending) {
      return { ok: false, error: 'Question is no longer pending.' }
    }
    // Authorize direct parent OR an ancestor session (so root UI can answer depth-2 grandchild questions)
    let authorized = pending.parentSessionId === parentSessionId
    if (!authorized) {
      const visited = new Set<string>([pending.parentSessionId])
      let cursorId: string | null = pending.parentSessionId
      while (cursorId) {
        const sess: LocalSession | null = await this.engine.getSession(cursorId).catch(() => null)
        const nextParent: string | null =
          sess && sess.sessionRole === 'subagent' ? (sess.subagentMeta?.parentSessionId ?? null) : null
        if (!nextParent || visited.has(nextParent)) break
        if (nextParent === parentSessionId) {
          authorized = true
          break
        }
        visited.add(nextParent)
        cursorId = nextParent
      }
    }
    if (!authorized) {
      return { ok: false, error: 'This question does not belong to a child of the specified session.' }
    }
    // Re-check after async authorization walk to preserve strict first-answer-wins
    if (this.pendingParentQuestionsById.get(cleanQuestionId) !== pending) {
      return { ok: false, error: 'Question was already answered.' }
    }
    this.resolvePendingParentQuestion(pending, cleanAnswer)
    return { ok: true }
  }

  private resolvePendingParentQuestion(pending: PendingParentQuestion, answer: string): void {
    clearTimeout(pending.timer)
    this.pendingParentQuestionsById.delete(pending.questionId)
    this.wokenQuestionIds.delete(pending.questionId)
    if (this.pendingParentQuestionIdBySubagent.get(pending.subagentId) === pending.questionId) {
      this.pendingParentQuestionIdBySubagent.delete(pending.subagentId)
    }
    this.stateVersion += 1
    this.engine.mirrorChildSessionToParent(pending.subagentId, 'parent_replied', {
      messageOverride: null
    })
    pending.resolve({ answered: true, answer })
  }

  private clearReportedBlockedSigForChild(childSessionId: string): void {
    for (const inner of this.lastReportedBlockedSigByCaller.values()) {
      inner.delete(childSessionId)
    }
  }

  private setReportedBlockedSig(callerSessionId: string, childSessionId: string, sig: string): void {
    let map = this.lastReportedBlockedSigByCaller.get(callerSessionId)
    if (!map) {
      map = new Map()
      this.lastReportedBlockedSigByCaller.set(callerSessionId, map)
    }
    map.set(childSessionId, sig)
  }

  public async withReadOnlyFreeze<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.frozenSessions.get(sessionId) ?? 0
    this.frozenSessions.set(sessionId, prev + 1)
    try {
      return await fn()
    } finally {
      const next = (this.frozenSessions.get(sessionId) ?? 1) - 1
      if (next <= 0) this.frozenSessions.delete(sessionId)
      else this.frozenSessions.set(sessionId, next)
    }
  }

  public isFrozen(sessionId: string): boolean {
    return (this.frozenSessions.get(sessionId) ?? 0) > 0
  }

  public getChildStateOverlay(childSessionId: string): SubagentChildOverlay {
    const reportDone = this.reportsBySubagentId.get(childSessionId)
    const qId = this.pendingParentQuestionIdBySubagent.get(childSessionId)
    const pendingQ = qId ? this.pendingParentQuestionsById.get(qId) : undefined
    const stopped = this.stoppedSubagentIds.has(childSessionId)
    return {
      ...(reportDone ? { reportDone } : {}),
      ...(pendingQ
        ? {
            pendingParentQuestion: {
              question_id: pendingQ.questionId,
              question: pendingQ.question,
              options: [...pendingQ.options],
              created_at: pendingQ.createdAt
            }
          }
        : {}),
      ...(stopped ? { stopped: true } : {})
    }
  }

  public notifyChildStopped(childSessionId: string): void {
    this.stoppedSubagentIds.add(childSessionId)
    this.keepOpenSubagentIds.delete(childSessionId)
    this.childStartupContext.delete(childSessionId)
    this.clearReportedBlockedSigForChild(childSessionId)
    const cancelledParent = this.cancelPendingParentQuestion(childSessionId, 'stopped')
    this.stateVersion += 1
    this.notifyIdleWaiters(childSessionId)
    void this.wakeWaitersForChild(childSessionId, 'cancelled', cancelledParent)
  }

  public notifyParentAborted(parentSessionId: string): void {
    this.clearParentClosureState(parentSessionId, { clearHistory: false })
    this.stateVersion += 1
    for (const waiter of Array.from(this.waiters)) {
      if (waiter.callerSessionId === parentSessionId) {
        this.waiters.delete(waiter)
        waiter.resolve('parent_aborted')
      }
    }
  }

  public notifyParentCleared(parentSessionId: string): void {
    this.clearParentClosureState(parentSessionId, { clearHistory: true })
  }

  public notifyParentTurnStarted(
    parentSessionId: string,
    options?: { resetClosureBudget?: boolean }
  ): void {
    this.bumpParentClosureGeneration(parentSessionId)
    this.closureTrackersByParent.delete(parentSessionId)
    if (options?.resetClosureBudget) {
      this.closureWakeCountByParent.delete(parentSessionId)
    }
  }

  public async notifyParentTurnCompleted(
    parentSessionId: string,
    preloadedDirectChildren?: readonly LocalSession[]
  ): Promise<void> {
    if (this.maxClosureWakesPerTurn <= 0) return
    if (this.isFrozen(parentSessionId) || this.engine.isQueuePaused?.(parentSessionId)) {
      this.closureTrackersByParent.delete(parentSessionId)
      return
    }
    const capturedGen = this.closureGenerationByParent.get(parentSessionId) ?? 0
    const startVersion = this.stateVersion

    let activeDirectChildren: LocalSession[]
    if (preloadedDirectChildren) {
      // Register closure tracker synchronously BEFORE any await so a child completing on the very next microtask
      // cannot slip between parent turn_completed and async listSubagentSessions().
      activeDirectChildren = preloadedDirectChildren.filter(
        (child) =>
          child.sessionRole === 'subagent' &&
          child.subagentMeta?.parentSessionId === parentSessionId &&
          ACTIVE_WAIT_STATES.has(this.classifyWaitState(child))
      )
      if (activeDirectChildren.length === 0) {
        this.closureTrackersByParent.delete(parentSessionId)
        return
      }
      const tracker: ParentClosureTracker = {
        trackedChildIds: new Set(activeDirectChildren.map((c) => c.id)),
        generation: capturedGen
      }
      this.closureTrackersByParent.set(parentSessionId, tracker)
    } else {
      const parent = await this.engine.getSession(parentSessionId).catch(() => null)
      if (!this.isParentSessionAutoWakeable(parent, parentSessionId)) {
        this.closureTrackersByParent.delete(parentSessionId)
        return
      }
      if ((this.closureGenerationByParent.get(parentSessionId) ?? 0) !== capturedGen) return

      const descendants = await this.engine.listSubagentSessions(parentSessionId).catch(() => [])
      if ((this.closureGenerationByParent.get(parentSessionId) ?? 0) !== capturedGen) return

      activeDirectChildren = descendants.filter(
        (child) =>
          child.sessionRole === 'subagent' &&
          child.subagentMeta?.parentSessionId === parentSessionId &&
          ACTIVE_WAIT_STATES.has(this.classifyWaitState(child))
      )
      if (activeDirectChildren.length === 0) {
        this.closureTrackersByParent.delete(parentSessionId)
        return
      }

      const tracker: ParentClosureTracker = {
        trackedChildIds: new Set(activeDirectChildren.map((c) => c.id)),
        generation: capturedGen
      }
      this.closureTrackersByParent.set(parentSessionId, tracker)
    }

    // If any tracked child is already blocked on subagent_ask_parent when the parent goes idle, wake immediately.
    for (const child of activeDirectChildren) {
      const qId = this.pendingParentQuestionIdBySubagent.get(child.id)
      const pending = qId ? this.pendingParentQuestionsById.get(qId) : undefined
      if (pending && pending.parentSessionId === parentSessionId && !this.wokenQuestionIds.has(pending.questionId)) {
        await this.maybeWakeParentForQuestion(parentSessionId, pending)
        return
      }
    }

    // Race-free check: if child state changed while awaiting session snapshots, evaluate closure right away.
    if (this.stateVersion !== startVersion) {
      await this.evaluateParentClosure(parentSessionId)
    }
  }

  public notifyChildLifecycle(
    parentSessionId: string,
    childSessionId: string,
    eventType:
      | 'turn_preparing'
      | 'turn_started'
      | 'approval_requested'
      | 'approval_resolved'
      | 'ask_question_requested'
      | 'ask_question_resolved'
      | 'turn_completed'
      | 'turn_failed'
      | 'turn_aborted'
  ): void {
    this.stateVersion += 1
    if (eventType === 'turn_preparing' || eventType === 'turn_started') {
      this.stoppedSubagentIds.delete(childSessionId)
      this.clearReportedBlockedSigForChild(childSessionId)
      if (eventType === 'turn_preparing') {
        this.reportsBySubagentId.delete(childSessionId)
      }
      return
    }
    if (eventType === 'approval_resolved' || eventType === 'ask_question_resolved') {
      this.clearReportedBlockedSigForChild(childSessionId)
      return
    }
    if (eventType === 'turn_aborted') {
      this.stoppedSubagentIds.add(childSessionId)
      this.keepOpenSubagentIds.delete(childSessionId)
      this.childStartupContext.delete(childSessionId)
      this.clearReportedBlockedSigForChild(childSessionId)
      this.cancelPendingParentQuestion(childSessionId, 'aborted')
      this.notifyIdleWaiters(childSessionId)
      void this.evaluateWaiters(parentSessionId, childSessionId, 'cancelled').finally(() => {
        void this.evaluateParentClosure(parentSessionId)
      })
      return
    }
    if (eventType === 'turn_failed') {
      const startupCtx = this.childStartupContext.get(childSessionId)
      this.childStartupContext.delete(childSessionId)
      if (startupCtx && !startupCtx.hadProgress) {
        this.recordEngineFailure(startupCtx.callerSessionId, startupCtx.engine)
      }
      this.clearReportedBlockedSigForChild(childSessionId)
      this.cancelPendingParentQuestion(childSessionId, 'child_failed')
      this.notifyIdleWaiters(childSessionId)
      void this.evaluateWaiters(parentSessionId, childSessionId, 'errored').finally(() => {
        void this.evaluateParentClosure(parentSessionId)
      })
      return
    }
    if (eventType === 'turn_completed') {
      const startupCtx = this.childStartupContext.get(childSessionId)
      this.childStartupContext.delete(childSessionId)
      if (startupCtx) {
        this.resetEngineFailures(startupCtx.callerSessionId, startupCtx.engine)
      }
      this.clearReportedBlockedSigForChild(childSessionId)
      this.cancelPendingParentQuestion(childSessionId, 'child_completed')
      this.notifyIdleWaiters(childSessionId)
      const shouldKeepOpen = this.keepOpenSubagentIds.delete(childSessionId)
      void this.evaluateWaiters(parentSessionId, childSessionId, 'completed')
        .then(() => this.evaluateParentClosure(parentSessionId))
        .finally(() => {
          if (shouldKeepOpen) {
            void this.engine.promoteSubagentSession?.(childSessionId).catch(() => undefined)
          }
        })
      return
    }
    if (eventType === 'approval_requested') {
      this.notifyChildProgress(childSessionId)
      void this.evaluateWaiters(parentSessionId, childSessionId, 'waiting_human')
      return
    }
    if (eventType === 'ask_question_requested') {
      this.notifyChildProgress(childSessionId)
      void this.evaluateWaiters(parentSessionId, childSessionId, 'waiting_human')
    }
  }

  private cancelPendingParentQuestion(subagentId: string, reason: string): string | null {
    const qId = this.pendingParentQuestionIdBySubagent.get(subagentId)
    if (!qId) return null
    this.pendingParentQuestionIdBySubagent.delete(subagentId)
    this.wokenQuestionIds.delete(qId)
    const pending = this.pendingParentQuestionsById.get(qId)
    if (!pending) return null
    this.pendingParentQuestionsById.delete(qId)
    clearTimeout(pending.timer)
    pending.resolve({ answered: false, reason })
    return pending.parentSessionId
  }

  private notifyIdleWaiters(sessionId: string): void {
    for (const w of Array.from(this.idleWaiters)) {
      if (w.sessionId === sessionId) {
        this.idleWaiters.delete(w)
        w.resolve()
      }
    }
  }

  private async wakeWaitersForChild(
    childSessionId: string,
    trigger: string,
    knownParentId?: string | null
  ): Promise<void> {
    const parentId =
      knownParentId ?? (await this.engine.getSession(childSessionId).catch(() => null))?.subagentMeta?.parentSessionId
    if (!parentId) return
    await this.evaluateWaiters(parentId, childSessionId, trigger)
    await this.evaluateParentClosure(parentId)
  }

  private bumpParentClosureGeneration(parentSessionId: string): number {
    const next = (this.closureGenerationByParent.get(parentSessionId) ?? 0) + 1
    this.closureGenerationByParent.set(parentSessionId, next)
    return next
  }

  private clearParentClosureState(
    parentSessionId: string,
    options: { clearHistory: boolean }
  ): void {
    this.bumpParentClosureGeneration(parentSessionId)
    this.closureTrackersByParent.delete(parentSessionId)
    if (options.clearHistory) {
      this.closureWakeCountByParent.delete(parentSessionId)
      this.notifiedSettlementSigByParent.delete(parentSessionId)
    }
  }

  private isParentSessionAutoWakeable(
    parent: LocalSession | null,
    parentSessionId: string
  ): parent is LocalSession {
    if (!parent) return false
    if (parent.status !== 'idle') return false
    if (parent.interrupted) return false
    if (parent.sessionRole === 'subagent' || parent.sessionRole === 'requirement_bot') return false
    if (parent.groupSessionId || parent.peerTask) return false
    if ((parent.queuedMessages?.length ?? 0) > 0) return false
    if (this.isFrozen(parentSessionId) || this.engine.isQueuePaused?.(parentSessionId)) return false
    return true
  }

  private isParentEligibleForClosureWake(
    parent: LocalSession | null,
    parentSessionId: string,
    expectedTracker: ParentClosureTracker,
    expectedGen: number
  ): parent is LocalSession {
    if (this.closureTrackersByParent.get(parentSessionId) !== expectedTracker) return false
    if ((this.closureGenerationByParent.get(parentSessionId) ?? 0) !== expectedGen) return false
    if ((this.closureWakeCountByParent.get(parentSessionId) ?? 0) >= this.maxClosureWakesPerTurn) {
      return false
    }
    return this.isParentSessionAutoWakeable(parent, parentSessionId)
  }

  private computeChildSettlementSignature(
    child: LocalSession,
    state: SubagentWaitState,
    promoted: boolean
  ): string {
    const report = this.resolveReportDone(child)
    let lastAssistantId = 'none'
    for (let i = child.messages.length - 1; i >= 0; i--) {
      if (child.messages[i]?.role === 'assistant') {
        lastAssistantId = child.messages[i]!.id
        break
      }
    }
    const reportPart = report
      ? `report:${report.reported_at}:${report.outcome}`
      : `err:${child.lastError ?? ''}`
    return `${child.id}|${promoted ? 'promoted' : state}|${lastAssistantId}|${child.messages.length}|${reportPart}`
  }

  private async collectModifiedFileCount(
    child: LocalSession,
    report?: SubagentReportDone
  ): Promise<number> {
    const uniquePaths = new Set<string>()
    const addPath = (raw: string | undefined | null) => {
      const normalized = raw?.trim().replace(/\\/g, '/')
      if (normalized) uniquePaths.add(normalized)
    }
    if (child.personalWorktree && this.personalWorktrees) {
      const preview = await this.personalWorktrees.compare(child.personalWorktree).catch(() => null)
      for (const p of preview?.paths ?? []) addPath(p)
    }
    for (const p of report?.files_modified ?? []) addPath(p)
    for (const fc of child.changedFiles ?? []) addPath(fc.path)
    return uniquePaths.size
  }

  private async buildSettlementChildSummary(
    child: LocalSession,
    status: SubagentWaitState,
    promoted: boolean
  ): Promise<SettlementChildSummary> {
    const report = this.resolveReportDone(child)
    const rawSummary = report?.summary ?? extractLatestAssistantSummary(child, DEFAULT_SETTLEMENT_SUMMARY_MAX_CHARS)
    const summary = rawSummary ? clipText(rawSummary, DEFAULT_SETTLEMENT_SUMMARY_MAX_CHARS) : null
    const rawError =
      child.lastError ?? (report?.outcome === 'failed' ? report.summary : null)
    const error = rawError ? clipText(rawError, DEFAULT_SETTLEMENT_ERROR_MAX_CHARS) : null
    const modifiedFilesCount = await this.collectModifiedFileCount(child, report)
    return {
      subagentId: child.id,
      title: child.title,
      status,
      summary,
      error,
      worktreeBranch: child.worktreeBranch ?? null,
      modifiedFilesCount,
      promoted
    }
  }

  private buildSettlementWakePrompt(entries: SettlementChildSummary[]): string {
    const lines: string[] = [
      `<${SUBAGENT_SETTLEMENT_TAG}>`,
      'All previously active TBoat subagents from your last turn have now reached terminal states:',
      ...entries.map((entry) => {
        const parts = [
          `subagent_id=${entry.subagentId}`,
          `title=${JSON.stringify(entry.title)}`,
          `status=${entry.status}`,
          `modified_files_count=${entry.modifiedFilesCount}`
        ]
        if (entry.worktreeBranch) {
          parts.push(`worktree_branch=${JSON.stringify(entry.worktreeBranch)}`)
        }
        if (entry.promoted) {
          parts.push('promoted=true')
        }
        const detailLines = [`- ${parts.join(' | ')}`]
        if (entry.summary) {
          detailLines.push(`  summary: ${entry.summary}`)
        }
        if (entry.error) {
          detailLines.push(`  error: ${entry.error}`)
        }
        return detailLines.join('\n')
      }),
      `Integrate and report these settled results to the user. Do NOT re-run or duplicate work already completed by these subagents; only inspect details via \`${SUBAGENT_TOOL.read}\`/\`${SUBAGENT_TOOL.status}\` if needed or handle any failed/cancelled child.`,
      `</${SUBAGENT_SETTLEMENT_TAG}>`
    ]
    return lines.join('\n')
  }

  private buildQuestionWakePrompt(input: {
    questionId: string
    subagentId: string
    title: string
    question: string
    options: string[]
  }): string {
    const lines: string[] = [
      `<${SUBAGENT_QUESTION_TAG}>`,
      `An active TBoat child subagent is waiting for your answer via \`${SUBAGENT_TOOL.askParent}\`:`,
      `- question_id=${input.questionId}`,
      `- subagent_id=${input.subagentId}`,
      `- title=${JSON.stringify(input.title)}`,
      `- question=${JSON.stringify(clipText(input.question, DEFAULT_QUESTION_PROMPT_MAX_CHARS))}`
    ]
    if (input.options.length > 0) {
      const clippedOptions = input.options.map((opt) => clipText(opt, DEFAULT_QUESTION_OPTION_MAX_CHARS))
      lines.push(`- options=${JSON.stringify(clippedOptions)}`)
    }
    lines.push(
      `Answer immediately by calling \`${SUBAGENT_TOOL.reply}({ question_id: ${JSON.stringify(input.questionId)}, answer: "..." })\`, then settle any remaining active subagents via \`${SUBAGENT_TOOL.wait}(mode: "all")\` before finishing.`
    )
    lines.push(`</${SUBAGENT_QUESTION_TAG}>`)
    return lines.join('\n')
  }

  private async evaluateParentClosure(parentSessionId: string): Promise<void> {
    const tracker = this.closureTrackersByParent.get(parentSessionId)
    if (!tracker || tracker.trackedChildIds.size === 0) return
    if (this.closureWakeInFlightParents.has(parentSessionId)) return
    if (this.isFrozen(parentSessionId) || this.engine.isQueuePaused?.(parentSessionId)) return
    if ((this.closureWakeCountByParent.get(parentSessionId) ?? 0) >= this.maxClosureWakesPerTurn) {
      return
    }

    const capturedGen = tracker.generation
    const parent = await this.engine.getSession(parentSessionId).catch(() => null)
    if (!this.isParentEligibleForClosureWake(parent, parentSessionId, tracker, capturedGen)) return

    const trackedIds = Array.from(tracker.trackedChildIds)
    const childSessions = await Promise.all(
      trackedIds.map((id) => this.engine.getSession(id).catch(() => null))
    )

    const settledEntries: SettlementChildSummary[] = []
    const sigsToRecord = new Map<string, string>()
    const prevNotifiedSigs = this.notifiedSettlementSigByParent.get(parentSessionId)
    let hasUnnotifiedSettlement = false

    for (let i = 0; i < trackedIds.length; i++) {
      const childId = trackedIds[i]!
      const child = childSessions[i]
      if (!child) {
        const sig = `${childId}|missing`
        sigsToRecord.set(childId, sig)
        if (prevNotifiedSigs?.get(childId) !== sig) hasUnnotifiedSettlement = true
        settledEntries.push({
          subagentId: childId,
          title: childId,
          status: 'cancelled',
          summary: null,
          error: 'Subagent session was removed.',
          worktreeBranch: null,
          modifiedFilesCount: 0,
          promoted: false
        })
        continue
      }
      if (child.sessionRole !== 'subagent') {
        const summary = await this.buildSettlementChildSummary(child, 'completed', true)
        const sig = this.computeChildSettlementSignature(child, 'completed', true)
        sigsToRecord.set(childId, sig)
        if (prevNotifiedSigs?.get(childId) !== sig) hasUnnotifiedSettlement = true
        settledEntries.push(summary)
        continue
      }
      const state = this.classifyWaitState(child)
      if (!TERMINAL_WAIT_STATES.has(state)) {
        return
      }
      const summary = await this.buildSettlementChildSummary(child, state, false)
      const sig = this.computeChildSettlementSignature(child, state, false)
      sigsToRecord.set(childId, sig)
      if (prevNotifiedSigs?.get(childId) !== sig) hasUnnotifiedSettlement = true
      settledEntries.push(summary)
    }

    const freshParent = await this.engine.getSession(parentSessionId).catch(() => null)
    if (!this.isParentEligibleForClosureWake(freshParent, parentSessionId, tracker, capturedGen)) {
      return
    }
    if (this.closureWakeInFlightParents.has(parentSessionId)) return
    if (!hasUnnotifiedSettlement) {
      this.closureTrackersByParent.delete(parentSessionId)
      return
    }

    this.closureWakeInFlightParents.add(parentSessionId)
    this.closureTrackersByParent.delete(parentSessionId)
    const prevCount = this.closureWakeCountByParent.get(parentSessionId) ?? 0
    this.closureWakeCountByParent.set(parentSessionId, prevCount + 1)

    const prompt = this.buildSettlementWakePrompt(settledEntries)
    try {
      const result = await this.engine.sendMessage(parentSessionId, {
        text: prompt,
        automated: true
      })
      if (result.ok) {
        let sigMap = this.notifiedSettlementSigByParent.get(parentSessionId)
        if (!sigMap) {
          sigMap = new Map()
          this.notifiedSettlementSigByParent.set(parentSessionId, sigMap)
        }
        for (const [childId, sig] of sigsToRecord.entries()) {
          sigMap.set(childId, sig)
        }
      } else {
        this.closureWakeCountByParent.set(parentSessionId, prevCount)
      }
    } catch {
      this.closureWakeCountByParent.set(parentSessionId, prevCount)
    } finally {
      this.closureWakeInFlightParents.delete(parentSessionId)
    }
  }

  private async maybeWakeParentForQuestion(
    parentSessionId: string,
    pending: PendingParentQuestion
  ): Promise<void> {
    if (this.pendingParentQuestionsById.get(pending.questionId) !== pending) return
    if (this.wokenQuestionIds.has(pending.questionId)) return
    const tracker = this.closureTrackersByParent.get(parentSessionId)
    if (!tracker || !tracker.trackedChildIds.has(pending.subagentId)) return
    if (this.closureWakeInFlightParents.has(parentSessionId)) return
    if (this.isFrozen(parentSessionId) || this.engine.isQueuePaused?.(parentSessionId)) return
    if ((this.closureWakeCountByParent.get(parentSessionId) ?? 0) >= this.maxClosureWakesPerTurn) {
      return
    }

    const capturedGen = tracker.generation
    const [parent, child] = await Promise.all([
      this.engine.getSession(parentSessionId).catch(() => null),
      this.engine.getSession(pending.subagentId).catch(() => null)
    ])

    if (this.pendingParentQuestionsById.get(pending.questionId) !== pending) return
    if (this.wokenQuestionIds.has(pending.questionId)) return
    if (!this.isParentEligibleForClosureWake(parent, parentSessionId, tracker, capturedGen)) return
    if (this.closureWakeInFlightParents.has(parentSessionId)) return
    const hasActiveWaiter = Array.from(this.waiters).some(
      (w) => w.callerSessionId === parentSessionId && w.subagentIds.has(pending.subagentId)
    )
    if (hasActiveWaiter) return

    this.wokenQuestionIds.add(pending.questionId)
    this.closureWakeInFlightParents.add(parentSessionId)
    this.closureTrackersByParent.delete(parentSessionId)
    const prevCount = this.closureWakeCountByParent.get(parentSessionId) ?? 0
    this.closureWakeCountByParent.set(parentSessionId, prevCount + 1)

    const prompt = this.buildQuestionWakePrompt({
      questionId: pending.questionId,
      subagentId: pending.subagentId,
      title: child?.title ?? pending.subagentId,
      question: pending.question,
      options: pending.options
    })
    try {
      const result = await this.engine.sendMessage(parentSessionId, {
        text: prompt,
        automated: true
      })
      if (!result.ok) {
        this.wokenQuestionIds.delete(pending.questionId)
        this.closureWakeCountByParent.set(parentSessionId, prevCount)
      }
    } catch {
      this.wokenQuestionIds.delete(pending.questionId)
      this.closureWakeCountByParent.set(parentSessionId, prevCount)
    } finally {
      this.closureWakeInFlightParents.delete(parentSessionId)
    }
  }

  private async evaluateWaiters(
    parentSessionId: string,
    changedChildId: string,
    trigger: string
  ): Promise<void> {
    const candidates = Array.from(this.waiters).filter(
      (w) => w.callerSessionId === parentSessionId && w.subagentIds.has(changedChildId)
    )
    if (candidates.length === 0) return

    for (const waiter of candidates) {
      if (!this.waiters.has(waiter)) continue
      const satisfiedReason = await this.checkWaiterSatisfied(waiter, trigger)
      if (satisfiedReason && this.waiters.has(waiter)) {
        this.waiters.delete(waiter)
        waiter.resolve(satisfiedReason)
      }
    }
  }

  private resolveReportDone(child: LocalSession): SubagentReportDone | undefined {
    const inMemory = this.reportsBySubagentId.get(child.id)
    if (inMemory) return inMemory
    if (child.subagentReportDone) {
      return {
        outcome: child.subagentReportDone.outcome,
        summary: child.subagentReportDone.summary,
        files_modified: [...(child.subagentReportDone.filesModified ?? [])],
        reported_at: child.subagentReportDone.reportedAt
      }
    }
    return undefined
  }

  private isChildStopped(child: LocalSession): boolean {
    return this.stoppedSubagentIds.has(child.id) || Boolean(child.subagentStopped) || Boolean(child.interrupted)
  }

  private classifyWaitState(child: LocalSession): SubagentWaitState {
    if (this.pendingParentQuestionIdBySubagent.has(child.id)) {
      return 'waiting_parent'
    }
    const pendingApprovals = collectPendingApprovals(child)
    if (pendingApprovals.length > 0) {
      return 'waiting_approval'
    }
    const pendingQuestions = collectPendingQuestions(child)
    if (pendingQuestions.length > 0) {
      return 'waiting_question'
    }
    if (this.isChildStopped(child)) {
      return 'cancelled'
    }
    const hasActiveQueuedFollowUp =
      (child.queuedMessages?.length ?? 0) > 0 &&
      !this.engine.isQueuePaused?.(child.id) &&
      child.status !== 'error'
    if (hasActiveQueuedFollowUp) {
      return 'running'
    }
    const report = this.resolveReportDone(child)
    if (report) {
      return report.outcome === 'failed' ? 'errored' : 'completed'
    }
    if (child.status === 'running') {
      return 'running'
    }
    if (child.status === 'waiting_approval') {
      return 'waiting_approval'
    }
    if (child.status === 'error') {
      return 'errored'
    }
    return 'completed'
  }

  private computeHumanBlockedSignature(child: LocalSession, state: SubagentWaitState): string | null {
    if (!HUMAN_BLOCKED_WAIT_STATES.has(state)) return null
    const approvalIds = collectPendingApprovals(child)
      .map((a) => `a:${a.approval_id}`)
      .sort()
    const questionIds = collectPendingQuestions(child)
      .map((q) => `q:${q.question_id}`)
      .sort()
    if (approvalIds.length === 0 && questionIds.length === 0) {
      return `${state}:status_only`
    }
    return `${state}:${[...approvalIds, ...questionIds].join(',')}`
  }

  private async checkWaiterSatisfied(
    waiter: SubagentWaiter,
    trigger: string
  ): Promise<string | null> {
    const ids = Array.from(waiter.subagentIds)
    const sessions = await Promise.all(ids.map((id) => this.engine.getSession(id)))
    let terminalCount = 0
    let anyWaitingParent = false
    const newlyBlockedSigs = new Map<string, string>()

    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!
      const session = sessions[i]
      if (!session || session.sessionRole !== 'subagent') {
        this.lastReportedBlockedSigByCaller.get(waiter.callerSessionId)?.delete(id)
        terminalCount += 1
        continue
      }
      const state = this.classifyWaitState(session)
      if (TERMINAL_WAIT_STATES.has(state)) {
        this.lastReportedBlockedSigByCaller.get(waiter.callerSessionId)?.delete(id)
        terminalCount += 1
      } else if (state === 'waiting_parent') {
        anyWaitingParent = true
      } else if (HUMAN_BLOCKED_WAIT_STATES.has(state)) {
        const sig = this.computeHumanBlockedSignature(session, state)
        const prevSig = this.lastReportedBlockedSigByCaller.get(waiter.callerSessionId)?.get(id)
        if (sig && sig !== prevSig) {
          newlyBlockedSigs.set(id, sig)
        }
      } else {
        // Running: clear any previously reported blocked signature so future blocks wake cleanly
        this.lastReportedBlockedSigByCaller.get(waiter.callerSessionId)?.delete(id)
      }
    }

    const commitNewlyBlocked = () => {
      for (const [childId, sig] of newlyBlockedSigs.entries()) {
        this.setReportedBlockedSig(waiter.callerSessionId, childId, sig)
      }
    }

    if (waiter.mode === 'all') {
      if (terminalCount === ids.length) return 'all_settled'
      if (anyWaitingParent) return 'waiting_parent'
      if (newlyBlockedSigs.size > 0) {
        commitNewlyBlocked()
        return 'waiting_human'
      }
      return null
    }

    // mode === 'any'
    if (anyWaitingParent) return 'waiting_parent'
    if (terminalCount > 0) return trigger
    if (newlyBlockedSigs.size > 0) {
      commitNewlyBlocked()
      return 'waiting_human'
    }
    return null
  }

  private authenticate(req: IncomingMessage): SubagentTokenBinding | null {
    const header = req.headers.authorization
    if (typeof header !== 'string') return null
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    const presented = match?.[1]?.trim()
    if (!presented) return null
    const presentedDigest = sha256Buffer(presented)
    for (const binding of this.bindingsByToken.values()) {
      if (
        binding.tokenDigest.length === presentedDigest.length &&
        timingSafeEqual(binding.tokenDigest, presentedDigest)
      ) {
        return binding
      }
    }
    return null
  }

  private writeJson(
    res: ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>
  ): void {
    if (res.writableEnded) return
    const body = JSON.stringify(payload)
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
      ...extraHeaders
    })
    res.end(body)
  }

  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    return await new Promise<unknown>((resolve, reject) => {
      const chunks: Buffer[] = []
      let total = 0
      let settled = false
      const cleanup = () => {
        req.off('data', onData)
        req.off('end', onEnd)
        req.off('error', onError)
        req.off('aborted', onAborted)
        req.off('close', onClose)
      }
      const finishResolve = (value: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }
      const finishReject = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      const onData = (chunk: Buffer) => {
        if (settled) return
        total += chunk.length
        if (total > MAX_BODY_BYTES) {
          req.pause()
          finishReject(Object.assign(new Error('Request body too large.'), { statusCode: 413 }))
          return
        }
        chunks.push(chunk)
      }
      const onEnd = () => {
        if (settled) return
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        if (!raw) {
          finishResolve({})
          return
        }
        try {
          finishResolve(JSON.parse(raw))
        } catch {
          finishReject(Object.assign(new Error('Invalid JSON body.'), { statusCode: 400 }))
        }
      }
      const onError = (err: Error) => finishReject(err)
      const onAborted = () => finishReject(Object.assign(new Error('Request aborted.'), { statusCode: 499 }))
      const onClose = () => {
        if (!req.complete) {
          finishReject(Object.assign(new Error('Request closed before completion.'), { statusCode: 499 }))
        }
      }
      req.on('data', onData)
      req.on('end', onEnd)
      req.on('error', onError)
      req.on('aborted', onAborted)
      req.on('close', onClose)
    })
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase()
    let pathname = '/'
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    } catch {
      this.writeJson(res, 400, { ok: false, error: 'Malformed URL.' })
      return
    }

    if (pathname !== '/mcp') {
      this.writeJson(res, 404, { ok: false, error: `Unknown path: ${pathname}` })
      return
    }

    const binding = this.authenticate(req)
    if (!binding) {
      this.writeJson(
        res,
        401,
        { ok: false, code: 'unauthorized', error: 'Missing or invalid Bearer token.' },
        { 'WWW-Authenticate': 'Bearer realm="tboat-subagent"' }
      )
      return
    }

    if (method === 'GET') {
      this.writeJson(
        res,
        405,
        {
          ok: false,
          error: 'Standalone SSE stream is not enabled; send JSON-RPC requests via POST /mcp.'
        },
        { Allow: 'POST, DELETE' }
      )
      return
    }

    if (method === 'DELETE') {
      const sid = req.headers['mcp-session-id']
      if (typeof sid === 'string' && sid.trim()) {
        this.mcpSessions.delete(sid.trim())
      }
      res.writeHead(204, { 'Cache-Control': 'no-store' })
      res.end()
      return
    }

    if (method !== 'POST') {
      this.writeJson(
        res,
        405,
        { ok: false, error: `Method ${method} not allowed.` },
        { Allow: 'POST, DELETE' }
      )
      return
    }

    let payload: unknown
    try {
      payload = await this.readJsonBody(req)
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode ?? 400
      if (status === 499 || res.writableEnded || res.destroyed) return
      this.writeJson(
        res,
        status,
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' }
        },
        status === 413 ? { Connection: 'close' } : undefined
      )
      return
    }

    const incomingSessionId =
      typeof req.headers['mcp-session-id'] === 'string' && req.headers['mcp-session-id'].trim()
        ? req.headers['mcp-session-id'].trim()
        : null

    const requestAbort = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) requestAbort.abort()
    }
    res.on('close', onClose)

    const extraHeaders: Record<string, string> = {}
    const attachSession = (createdSessionId?: string) => {
      if (createdSessionId) extraHeaders['Mcp-Session-Id'] = createdSessionId
      else if (incomingSessionId) extraHeaders['Mcp-Session-Id'] = incomingSessionId
    }

    try {
      if (Array.isArray(payload)) {
        if (payload.length === 0) {
          this.writeJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request: empty batch.' }
          })
          return
        }
        const responses: JsonRpcResponse[] = []
        for (const item of payload) {
          const outcome = await this.processRpc(
            binding,
            asRecord(item) as JsonRpcRequest,
            requestAbort.signal
          )
          attachSession(outcome.sessionId)
          if (outcome.response) responses.push(outcome.response)
        }
        if (responses.length === 0) {
          res.writeHead(202, { 'Cache-Control': 'no-store', ...extraHeaders })
          res.end()
          return
        }
        this.writeJson(res, 200, responses, extraHeaders)
        return
      }

      const outcome = await this.processRpc(
        binding,
        asRecord(payload) as JsonRpcRequest,
        requestAbort.signal
      )
      attachSession(outcome.sessionId)
      if (!outcome.response) {
        res.writeHead(202, { 'Cache-Control': 'no-store', ...extraHeaders })
        res.end()
        return
      }
      this.writeJson(res, 200, outcome.response, extraHeaders)
    } finally {
      res.off('close', onClose)
    }
  }

  private async processRpc(
    binding: SubagentTokenBinding,
    rpc: JsonRpcRequest,
    signal: AbortSignal
  ): Promise<{ response: JsonRpcResponse | null; sessionId?: string }> {
    const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined
    const id = hasId ? (rpc.id ?? null) : null
    const method = typeof rpc.method === 'string' ? rpc.method : ''

    if (!method) {
      return {
        response: hasId
          ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Missing method.' } }
          : null
      }
    }
    if (method.startsWith('notifications/')) {
      return { response: null }
    }
    if (method === 'ping') {
      return { response: { jsonrpc: '2.0', id, result: {} } }
    }
    if (method === 'initialize') {
      const createdSessionId = randomUUID()
      this.trackMcpSession(createdSessionId)
      return {
        sessionId: createdSessionId,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: {
              name: 'tboat-subagent',
              version: this.serverVersion
            }
          }
        }
      }
    }
    if (method === 'tools/list') {
      // Deterministic, static per-session tool filtering by depth/maxDepth (100% KV-cache safe):
      // - Root (depth === 0): omit child-only tools
      // - Leaf child (depth >= maxDepth): expose ONLY child-only tools
      // - Intermediate child (0 < depth < maxDepth): expose all 14 tools
      const tools =
        binding.depth === 0
          ? STATIC_PARENT_MCP_TOOLS
          : binding.depth >= binding.maxDepth
            ? STATIC_CHILD_ONLY_MCP_TOOLS
            : STATIC_SUBAGENT_MCP_TOOLS
      return {
        response: {
          jsonrpc: '2.0',
          id,
          result: { tools }
        }
      }
    }
    if (method === 'tools/call') {
      const params = asRecord(rpc.params)
      const toolName = typeof params.name === 'string' ? params.name.trim() : ''
      const args = asRecord(params.arguments)
      try {
        const outcome = await this.executeTool(binding, toolName, args, signal)
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              ...(outcome.isError ? { isError: true } : {}),
              content: [{ type: 'text', text: JSON.stringify(outcome.data) }]
            }
          }
        }
      } catch (err) {
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: err instanceof Error ? err.message : String(err)
                  })
                }
              ]
            }
          }
        }
      }
    }

    return {
      response: {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      }
    }
  }

  private async executeTool(
    binding: SubagentTokenBinding,
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<ToolOutcome> {
    switch (toolName) {
      case 'subagent_list_engines':
        return this.handleListEngines()
      case 'subagent_spawn':
        return this.handleSpawn(binding, args)
      case 'subagent_list':
        return this.handleList(binding, args)
      case 'subagent_status':
        return this.handleStatus(binding, args)
      case 'subagent_wait':
        return this.handleWait(binding, args, signal)
      case 'subagent_read':
        return this.handleRead(binding, args)
      case 'subagent_send':
        return this.handleSend(binding, args)
      case 'subagent_stop':
        return this.handleStop(binding, args)
      case 'subagent_reply':
        return this.handleReply(binding, args)
      case 'subagent_ask_parent':
        return this.handleAskParent(binding, args, signal)
      case 'subagent_report_done':
        return this.handleReportDone(binding, args)
      case 'subagent_deny_approval':
        return this.handleDenyApproval(binding, args)
      case 'subagent_approve_once':
        return this.handleApproveOnce(binding, args)
      case 'subagent_keep_open':
        return this.handleKeepOpen(binding, args)
      default:
        return {
          isError: true,
          data: { ok: false, code: 'unknown_tool', error: `Unknown subagent tool: ${toolName}` }
        }
    }
  }

  private async resolveProviders(): Promise<AiProviderStatus[]> {
    if (this.listProviders) {
      return await this.listProviders().catch(() => this.getCachedProviders?.() ?? [])
    }
    return this.getCachedProviders?.() ?? []
  }

  private resolveEffectiveAuthStatus(
    provider?: AiProviderStatus,
    catalog?: AgentModelCatalog
  ): AiProviderStatus['authStatus'] {
    if (provider?.authStatus && provider.authStatus !== 'unknown') {
      return provider.authStatus
    }
    if (catalog?.authStatus) {
      return catalog.authStatus
    }
    return provider?.authStatus ?? 'unknown'
  }

  private async requireOwnedChild(
    binding: SubagentTokenBinding,
    subagentId: string
  ): Promise<{ child: LocalSession } | { error: ToolOutcome }> {
    if (!subagentId) {
      return {
        error: {
          isError: true,
          data: { ok: false, code: 'invalid_argument', error: 'subagent_id is required.' }
        }
      }
    }
    if (subagentId === binding.sessionId || binding.ancestorIds.includes(subagentId)) {
      return {
        error: {
          isError: true,
          data: {
            ok: false,
            code: 'cycle_forbidden',
            error: 'Cannot target your own session or an ancestor session.'
          }
        }
      }
    }
    const child = await this.engine.getSession(subagentId)
    if (!child || child.sessionRole !== 'subagent' || child.subagentMeta?.parentSessionId !== binding.sessionId) {
      return {
        error: {
          isError: true,
          data: {
            ok: false,
            code: 'not_found',
            error: `Subagent "${subagentId}" was not found or is not owned by this session.`
          }
        }
      }
    }
    return { child }
  }

  private buildChildSummary(child: LocalSession): Record<string, unknown> {
    const status = this.classifyWaitState(child)
    const pendingApprovals = collectPendingApprovals(child)
    const pendingQuestions = collectPendingQuestions(child)
    const overlay = this.getChildStateOverlay(child.id)
    return {
      subagent_id: child.id,
      session_id: child.id,
      title: child.title,
      role: child.subagentMeta?.role ?? null,
      engine: child.agentType,
      model: child.modelId,
      reasoning_effort: child.reasoningEffort ?? null,
      project_id: child.projectId ?? null,
      status,
      turn_state: child.status,
      has_pending_approval: pendingApprovals.length > 0,
      has_pending_question: pendingQuestions.length > 0,
      pending_parent_question: overlay.pendingParentQuestion ?? null,
      worktree_branch: child.worktreeBranch ?? null,
      workspace_path: child.workspacePath ?? null,
      isolation: child.subagentMeta?.isolation ?? 'shared',
      updated_at: child.updatedAt
    }
  }

  private async buildChildDetailedStatus(
    child: LocalSession,
    options?: { includeWorktreeDiff?: boolean }
  ): Promise<Record<string, unknown>> {
    const status = this.classifyWaitState(child)
    const pendingApprovals = collectPendingApprovals(child)
    const pendingQuestions = collectPendingQuestions(child)
    const overlay = this.getChildStateOverlay(child.id)
    const effectiveReport = this.resolveReportDone(child)

    let worktreeSummary: Record<string, unknown> | null = null
    if (child.personalWorktree) {
      worktreeSummary = {
        branch: child.personalWorktree.branch,
        root: child.personalWorktree.root,
        workspace_path: child.personalWorktree.workspacePath,
        source_path: child.personalWorktree.sourcePath
      }
      if (options?.includeWorktreeDiff && this.personalWorktrees) {
        const preview = await this.personalWorktrees.compare(child.personalWorktree).catch(() => null)
        if (preview) {
          worktreeSummary.changed_files_count = preview.paths.length
          worktreeSummary.dirty_files_count = preview.dirty.length
          worktreeSummary.changed_paths = preview.paths.slice(0, 50)
          worktreeSummary.excluded_files_count = preview.excluded.length
        }
      }
    }

    return {
      subagent_id: child.id,
      session_id: child.id,
      title: child.title,
      role: child.subagentMeta?.role ?? null,
      engine: child.agentType,
      model: child.modelId,
      reasoning_effort: child.reasoningEffort,
      project_id: child.projectId ?? null,
      status,
      turn_state: child.status,
      error: child.lastError ?? (effectiveReport?.outcome === 'failed' ? effectiveReport.summary : null),
      isolation: child.subagentMeta?.isolation ?? 'shared',
      workspace_path: child.workspacePath ?? null,
      worktree_branch: child.worktreeBranch ?? null,
      worktree: worktreeSummary,
      pending_approvals: pendingApprovals,
      pending_questions: pendingQuestions,
      pending_parent_question: overlay.pendingParentQuestion ?? null,
      latest_summary: effectiveReport?.summary ?? extractLatestAssistantSummary(child),
      report_done: effectiveReport ?? null,
      message_count: child.messages.length,
      created_at: child.createdAt,
      updated_at: child.updatedAt
    }
  }

  private async handleListEngines(): Promise<ToolOutcome> {
    const settings = this.getSettings()
    const providers = await this.resolveProviders()
    const providerById = new Map<AgentKind, AiProviderStatus>(providers.map((p) => [p.id, p]))
    const allKinds = configuredAgents(settings.enabledAgents)

    // Skip cold-probing getModelCatalog() for uninstalled engines (P2 #18)
    const catalogs: Partial<Record<AgentKind, AgentModelCatalog>> = {}
    if (providers.length > 0) {
      const installedEnabledKinds = allKinds.filter((kind) => {
        if (!agentEnabled(settings.enabledAgents, kind)) return false
        const provider = providerById.get(kind)
        return provider ? provider.installed : true
      })
      await Promise.all(
        installedEnabledKinds.map(async (kind) => {
          const perKind = await this.engine
            .getModelCatalog({ agentType: kind })
            .catch(() => ({}) as Partial<Record<AgentKind, AgentModelCatalog>>)
          if (perKind[kind]) {
            catalogs[kind] = perKind[kind]
          }
        })
      )
    } else {
      const allCatalogs = await this.engine
        .getModelCatalog()
        .catch(() => ({}) as Partial<Record<AgentKind, AgentModelCatalog>>)
      Object.assign(catalogs, allCatalogs)
    }

    const engines = allKinds.map((kind) => {
      const enabled = agentEnabled(settings.enabledAgents, kind)
      const provider = providerById.get(kind)
      const catalog = catalogs[kind]
      const installed = provider ? provider.installed : Boolean(catalog && catalog.models.length > 0)
      const authStatus = this.resolveEffectiveAuthStatus(provider, catalog)
      const available = enabled && installed && authStatus !== 'unauthenticated'
      const defaultModel = settings.defaultModelByAgent[kind] ?? catalog?.defaultModelId ?? null
      const defaultEffort = settings.defaultEffortByAgent[kind] ?? null

      return {
        engine: kind,
        name: provider?.name ?? agentName(kind),
        enabled,
        installed,
        auth_status: authStatus,
        available,
        default_model: defaultModel,
        default_effort: defaultEffort,
        models: (catalog?.models ?? []).slice(0, 30).map((m) => ({
          id: m.id,
          display_name: m.displayName,
          is_default: Boolean(m.isDefault),
          efforts: m.efforts,
          default_effort: m.defaultEffort ?? null
        }))
      }
    })

    return {
      data: {
        ok: true,
        engines
      }
    }
  }

  private circuitBreakerKey(callerSessionId: string, engine: AgentKind): string {
    return `${callerSessionId}::${engine}`
  }

  private getActiveCircuitFailures(callerSessionId: string, engine: AgentKind): number {
    const key = this.circuitBreakerKey(callerSessionId, engine)
    const entry = this.circuitBreakerByCallerEngine.get(key)
    if (!entry) return 0
    if (Date.now() - entry.lastFailureAt >= CIRCUIT_BREAKER_COOLDOWN_MS) {
      this.circuitBreakerByCallerEngine.delete(key)
      return 0
    }
    return entry.failures
  }

  private recordEngineFailure(callerSessionId: string, engine: AgentKind): void {
    const key = this.circuitBreakerKey(callerSessionId, engine)
    const prev = this.getActiveCircuitFailures(callerSessionId, engine)
    this.circuitBreakerByCallerEngine.set(key, {
      failures: prev + 1,
      lastFailureAt: Date.now()
    })
  }

  private resetEngineFailures(callerSessionId: string, engine: AgentKind): void {
    this.circuitBreakerByCallerEngine.delete(this.circuitBreakerKey(callerSessionId, engine))
  }

  private async withSpawnAdmissionLock<T>(callerSessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.spawnAdmissionChainByCaller.get(callerSessionId) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = prev.then(() => next)
    this.spawnAdmissionChainByCaller.set(callerSessionId, chained)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.spawnAdmissionChainByCaller.get(callerSessionId) === chained) {
        this.spawnAdmissionChainByCaller.delete(callerSessionId)
      }
    }
  }

  private parseGitWorktreePorcelain(
    stdout: string
  ): Array<{ worktreePath: string; branch: string | null; bare: boolean }> {
    const entries: Array<{ worktreePath: string; branch: string | null; bare: boolean }> = []
    let current: { worktreePath: string; branch: string | null; bare: boolean } | null = null
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trimEnd()
      if (!line) {
        if (current) {
          entries.push(current)
          current = null
        }
        continue
      }
      if (line.startsWith('worktree ')) {
        if (current) entries.push(current)
        current = {
          worktreePath: line.slice('worktree '.length).trim(),
          branch: null,
          bare: false
        }
      } else if (current && line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim()
        current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref || null
      } else if (current && line === 'bare') {
        current.bare = true
      }
    }
    if (current) entries.push(current)
    return entries
  }

  private async resolveGitWorktreeIdentity(
    dir: string
  ): Promise<{ topLevel: string; commonDir: string } | null> {
    const res = await runGit(dir, ['rev-parse', '--show-toplevel', '--git-common-dir'], 5_000).catch(
      () => null
    )
    if (!res) return null
    const lines = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    if (lines.length < 2) return null
    const [rawTopLevel, rawCommonDir] = lines
    const topLevel = await realpath(rawTopLevel!).catch(() => null)
    const commonDir = await realpath(path.resolve(dir, rawCommonDir!)).catch(() => null)
    if (!topLevel || !commonDir) return null
    return { topLevel, commonDir }
  }

  private async findVerifiedLinkedWorktree(
    commonDir: string,
    targetTopLevel: string
  ): Promise<{ worktreePath: string; branch: string | null; mainWorktreePath: string | null } | null> {
    const listRes = await runGit(
      commonDir,
      ['--git-dir', commonDir, 'worktree', 'list', '--porcelain'],
      5_000
    ).catch(() => null)
    if (!listRes) return null
    const parsed = this.parseGitWorktreePorcelain(listRes.stdout)
    let mainWorktreePath: string | null = null
    let matched: { worktreePath: string; branch: string | null } | null = null
    for (const entry of parsed) {
      if (entry.bare || !entry.worktreePath) continue
      const canonical = await realpath(entry.worktreePath).catch(() => null)
      if (!canonical) continue
      if (!mainWorktreePath) mainWorktreePath = canonical
      if (canonical === targetTopLevel) {
        matched = { worktreePath: canonical, branch: entry.branch }
      }
    }
    return matched ? { ...matched, mainWorktreePath } : null
  }

  private resolveTargetProject(
    callerSession: LocalSession,
    rawProjectId: string
  ): { project: Project } | { error: ToolOutcome } {
    const activeProjects = (this.listProjects?.(callerSession.spaceKey) ?? []).filter(
      (p): p is Project & { folderPath: string } =>
        !p.archived && typeof p.folderPath === 'string' && p.folderPath.trim().length > 0
    )
    const exactId = activeProjects.find((p) => p.id === rawProjectId)
    if (exactId) return { project: exactId }

    const needle = rawProjectId.trim().toLowerCase()
    const byName = activeProjects.filter((p) => p.name.trim().toLowerCase() === needle)
    if (byName.length === 1) return { project: byName[0]! }

    return {
      error: {
        isError: true,
        data: {
          ok: false,
          code: 'project_not_found',
          error:
            byName.length > 1
              ? `Ambiguous project_id "${rawProjectId}" matched multiple TBoat projects. Pass an exact project ID from available_projects.`
              : `Unknown or archived TBoat project "${rawProjectId}". Pass a registered project ID or workspace_path.`,
          available_projects: activeProjects.slice(0, 30).map((p) => ({
            id: p.id,
            name: p.name,
            folder_path: p.folderPath
          }))
        }
      }
    }
  }

  private async resolveProjectDefaultCheckout(
    callerSession: LocalSession,
    project: Project
  ): Promise<{ rawPath: string; worktreePath: string | null; worktreeBranch: string | null }> {
    const isExistingDir = async (dir: string | null | undefined): Promise<boolean> => {
      if (!dir) return false
      try {
        const resolved = await realpath(dir)
        return (await lstat(resolved)).isDirectory()
      } catch {
        return false
      }
    }

    if (
      callerSession.projectId === project.id &&
      callerSession.workspacePath &&
      (await isExistingDir(callerSession.workspacePath))
    ) {
      return {
        rawPath: callerSession.workspacePath,
        worktreePath: callerSession.worktreePath ?? null,
        worktreeBranch: callerSession.worktreeBranch ?? null
      }
    }

    const mount = (callerSession.additionalProjects ?? []).find(
      (m) => m.projectId === project.id && m.workspacePath
    )
    if (mount?.workspacePath && (await isExistingDir(mount.workspacePath))) {
      return {
        rawPath: mount.workspacePath,
        worktreePath: mount.worktreePath ?? null,
        worktreeBranch: mount.worktreeBranch ?? null
      }
    }

    return {
      rawPath: project.folderPath ?? '',
      worktreePath: null,
      worktreeBranch: null
    }
  }

  private async resolveAllowedExistingWorkspace(
    callerSession: LocalSession,
    binding: SubagentTokenBinding,
    rawPath: string,
    options?: { expectedProject?: Project }
  ): Promise<
    | {
        workspacePath: string
        worktreePath: string | null
        worktreeBranch: string | null
        projectId: string | null
      }
    | { error: ToolOutcome }
  > {
    if (!path.isAbsolute(rawPath)) {
      return {
        error: {
          isError: true,
          data: {
            ok: false,
            code: 'workspace_path_forbidden',
            error: 'workspace_path must be an absolute path to an existing directory.'
          }
        }
      }
    }
    let resolvedTarget: string
    try {
      resolvedTarget = await realpath(rawPath)
      const stat = await lstat(resolvedTarget)
      if (!stat.isDirectory()) {
        return {
          error: {
            isError: true,
            data: {
              ok: false,
              code: 'workspace_path_forbidden',
              error: `workspace_path "${rawPath}" is not a directory.`
            }
          }
        }
      }
    } catch {
      return {
        error: {
          isError: true,
          data: {
            ok: false,
            code: 'workspace_path_forbidden',
            error: `workspace_path "${rawPath}" does not exist or is inaccessible.`
          }
        }
      }
    }

    const activeProjects = (this.listProjects?.(callerSession.spaceKey) ?? []).filter(
      (p): p is Project & { folderPath: string } =>
        !p.archived && typeof p.folderPath === 'string' && p.folderPath.trim().length > 0
    )
    const candidateRoots: string[] = []
    const gitProbeRoots: string[] = []
    const addRoot = (dir: string | null | undefined, probeGit = false) => {
      if (!dir) return
      candidateRoots.push(dir)
      if (probeGit) gitProbeRoots.push(dir)
    }

    addRoot(callerSession.workspacePath, true)
    addRoot(callerSession.worktreePath, true)
    addRoot(callerSession.personalWorktree?.workspacePath, true)
    addRoot(callerSession.personalWorktree?.sourcePath, true)
    addRoot(callerSession.personalWorktree?.root, true)
    for (const dir of callerSession.additionalDirectories ?? []) {
      addRoot(dir)
    }
    for (const mount of callerSession.additionalProjects ?? []) {
      addRoot(mount.workspacePath, true)
      addRoot(mount.worktreePath, true)
    }
    for (const proj of activeProjects) {
      addRoot(proj.folderPath)
    }

    const worktreeSessions: LocalSession[] = []
    if (callerSession.personalWorktree) worktreeSessions.push(callerSession)
    const rootChildren = await this.engine
      .listSubagentSessions(binding.rootSessionId)
      .catch(() => [])
    for (const sibling of rootChildren) {
      addRoot(sibling.workspacePath, true)
      addRoot(sibling.worktreePath, true)
      addRoot(sibling.personalWorktree?.workspacePath, true)
      addRoot(sibling.personalWorktree?.root, true)
      if (sibling.personalWorktree) worktreeSessions.push(sibling)
    }

    const canonicalRoots: string[] = []
    for (const root of new Set(candidateRoots)) {
      const resolved = await realpath(root).catch(() => null)
      if (!resolved) continue
      if (resolved === path.parse(resolved).root) continue
      canonicalRoots.push(resolved)
    }

    const isInside = (target: string, root: string): boolean =>
      target === root || target.startsWith(root + path.sep)

    const canonicalProjects: Array<{ project: Project; canonicalPath: string }> = []
    for (const proj of activeProjects) {
      const canonicalPath = await realpath(proj.folderPath).catch(() => null)
      if (canonicalPath && canonicalPath !== path.parse(canonicalPath).root) {
        canonicalProjects.push({ project: proj, canonicalPath })
      }
    }
    canonicalProjects.sort((a, b) => b.canonicalPath.length - a.canonicalPath.length)

    const matchProjectForPath = (targetPath: string | null): string | null => {
      if (!targetPath) return null
      for (const entry of canonicalProjects) {
        if (isInside(targetPath, entry.canonicalPath)) return entry.project.id
      }
      return null
    }

    let allowed = canonicalRoots.some((root) => isInside(resolvedTarget, root))
    let targetGitIdentity: { topLevel: string; commonDir: string } | null = null
    let verifiedLinkedWorktree: {
      worktreePath: string
      branch: string | null
      mainWorktreePath: string | null
    } | null = null

    if (!allowed) {
      targetGitIdentity = await this.resolveGitWorktreeIdentity(resolvedTarget)
      if (targetGitIdentity && isInside(resolvedTarget, targetGitIdentity.topLevel)) {
        const { topLevel, commonDir } = targetGitIdentity
        let commonDirAllowed = canonicalRoots.some((root) => isInside(commonDir, root))
        if (!commonDirAllowed) {
          for (const probeRoot of new Set(gitProbeRoots)) {
            const canonicalProbe = await realpath(probeRoot).catch(() => null)
            if (!canonicalProbe || canonicalProbe === path.parse(canonicalProbe).root) continue
            const probeIdentity = await this.resolveGitWorktreeIdentity(canonicalProbe)
            if (
              probeIdentity &&
              probeIdentity.commonDir === commonDir &&
              probeIdentity.topLevel === canonicalProbe
            ) {
              commonDirAllowed = true
              break
            }
          }
        }
        if (commonDirAllowed) {
          verifiedLinkedWorktree = await this.findVerifiedLinkedWorktree(commonDir, topLevel)
          if (verifiedLinkedWorktree) {
            allowed = true
          }
        }
      }
    }

    if (!allowed) {
      return {
        error: {
          isError: true,
          data: {
            ok: false,
            code: 'workspace_path_forbidden',
            error: `workspace_path "${rawPath}" is outside allowed TBoat projects, parent workspace, sibling worktrees, and linked Git worktrees of allowed repositories.`
          }
        }
      }
    }

    if (options?.expectedProject) {
      const expected = options.expectedProject
      const expectedCanonical = expected.folderPath
        ? await realpath(expected.folderPath).catch(() => null)
        : null
      const expectedMountRoots: string[] = []
      if (expectedCanonical) expectedMountRoots.push(expectedCanonical)
      if (callerSession.projectId === expected.id && callerSession.workspacePath) {
        const callerCanonical = await realpath(callerSession.workspacePath).catch(() => null)
        if (callerCanonical) expectedMountRoots.push(callerCanonical)
      }
      for (const mount of callerSession.additionalProjects ?? []) {
        if (mount.projectId !== expected.id) continue
        if (mount.workspacePath) {
          const mc = await realpath(mount.workspacePath).catch(() => null)
          if (mc) expectedMountRoots.push(mc)
        }
        if (mount.worktreePath) {
          const mwc = await realpath(mount.worktreePath).catch(() => null)
          if (mwc) expectedMountRoots.push(mwc)
        }
      }

      let belongsToExpected = expectedMountRoots.some((root) => isInside(resolvedTarget, root))
      if (!belongsToExpected && expectedCanonical) {
        const expectedGit = await this.resolveGitWorktreeIdentity(expectedCanonical)
        if (expectedGit) {
          targetGitIdentity ??= await this.resolveGitWorktreeIdentity(resolvedTarget)
          if (
            targetGitIdentity &&
            targetGitIdentity.commonDir === expectedGit.commonDir &&
            isInside(resolvedTarget, targetGitIdentity.topLevel)
          ) {
            verifiedLinkedWorktree ??= await this.findVerifiedLinkedWorktree(
              expectedGit.commonDir,
              targetGitIdentity.topLevel
            )
            if (verifiedLinkedWorktree) {
              belongsToExpected = true
            }
          }
        }
      }

      if (!belongsToExpected) {
        return {
          error: {
            isError: true,
            data: {
              ok: false,
              code: 'workspace_path_forbidden',
              error: `workspace_path "${rawPath}" does not belong to TBoat project "${expected.name}" (${expected.id}).`
            }
          }
        }
      }
    }

    let matchedWorktreePath: string | null = null
    let matchedWorktreeBranch: string | null = null
    let matchedProjectId: string | null = options?.expectedProject?.id ?? null

    for (const s of worktreeSessions) {
      const wtRoot = s.personalWorktree?.root
        ? await realpath(s.personalWorktree.root).catch(() => null)
        : null
      if (wtRoot && isInside(resolvedTarget, wtRoot)) {
        matchedWorktreePath = s.personalWorktree!.root
        matchedWorktreeBranch = s.personalWorktree!.branch
        if (!matchedProjectId && s.projectId) matchedProjectId = s.projectId
        break
      }
    }

    if (!matchedWorktreePath && callerSession.worktreePath) {
      const callerWt = await realpath(callerSession.worktreePath).catch(() => null)
      if (callerWt && isInside(resolvedTarget, callerWt)) {
        matchedWorktreePath = callerWt
        matchedWorktreeBranch = callerSession.worktreeBranch ?? null
        if (!matchedProjectId && callerSession.projectId) matchedProjectId = callerSession.projectId
      }
    }

    if (!matchedWorktreePath || !matchedProjectId) {
      for (const mount of callerSession.additionalProjects ?? []) {
        const mountWt = mount.worktreePath
          ? await realpath(mount.worktreePath).catch(() => null)
          : null
        const mountWs = mount.workspacePath
          ? await realpath(mount.workspacePath).catch(() => null)
          : null
        if (mountWt && isInside(resolvedTarget, mountWt)) {
          if (!matchedWorktreePath) {
            matchedWorktreePath = mountWt
            matchedWorktreeBranch = mount.worktreeBranch ?? null
          }
          if (!matchedProjectId) matchedProjectId = mount.projectId
          break
        }
        if (mountWs && isInside(resolvedTarget, mountWs) && !matchedProjectId) {
          matchedProjectId = mount.projectId
        }
      }
    }

    if (verifiedLinkedWorktree) {
      if (!matchedWorktreePath) {
        matchedWorktreePath = verifiedLinkedWorktree.worktreePath
        matchedWorktreeBranch = verifiedLinkedWorktree.branch
      }
      if (!matchedProjectId) {
        matchedProjectId =
          matchProjectForPath(verifiedLinkedWorktree.mainWorktreePath) ??
          (targetGitIdentity ? matchProjectForPath(path.dirname(targetGitIdentity.commonDir)) : null)
      }
    }

    if (!matchedProjectId) {
      matchedProjectId = matchProjectForPath(resolvedTarget)
    }

    if (!matchedWorktreePath) {
      const probeGit = targetGitIdentity ?? (await this.resolveGitWorktreeIdentity(resolvedTarget))
      if (probeGit && isInside(resolvedTarget, probeGit.topLevel)) {
        const mainRepoGuess = path.dirname(probeGit.commonDir)
        if (probeGit.topLevel !== mainRepoGuess) {
          const verified = await this.findVerifiedLinkedWorktree(probeGit.commonDir, probeGit.topLevel)
          if (verified) {
            matchedWorktreePath = verified.worktreePath
            matchedWorktreeBranch = verified.branch
            if (!matchedProjectId) {
              matchedProjectId =
                matchProjectForPath(verified.mainWorktreePath) ??
                matchProjectForPath(mainRepoGuess)
            }
          }
        }
      }
    }

    return {
      workspacePath: resolvedTarget,
      worktreePath: matchedWorktreePath,
      worktreeBranch: matchedWorktreeBranch,
      projectId: matchedProjectId
    }
  }

  private async handleSpawn(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    if (this.isFrozen(binding.sessionId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'read_only_frozen',
          error: 'Subagent spawning is disabled during read-only extraction or forked turns.'
        }
      }
    }

    const requestId = optionalString(args, 'request_id')
    if (requestId) {
      let map = this.spawnIdempotencyByCaller.get(binding.sessionId)
      const existing = map?.get(requestId)
      if (existing) {
        const outcome = await existing
        if (!outcome.isError) {
          return { data: { ...outcome.data, idempotent_replay: true } }
        }
        return outcome
      }
      if (!map) {
        map = new Map()
        this.spawnIdempotencyByCaller.set(binding.sessionId, map)
      }
      const inFlightPromise = this.executeSpawn(binding, args)
      map.set(requestId, inFlightPromise)
      try {
        const outcome = await inFlightPromise
        if (outcome.isError && map.get(requestId) === inFlightPromise) {
          map.delete(requestId)
        }
        return outcome
      } catch (err) {
        if (map.get(requestId) === inFlightPromise) {
          map.delete(requestId)
        }
        throw err
      }
    }

    return this.executeSpawn(binding, args)
  }

  private async executeSpawn(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    if (binding.depth >= binding.maxDepth) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'max_depth_reached',
          error: `Subagent recursion depth limit reached (${binding.depth}/${binding.maxDepth}). Complete the work directly instead of spawning further subagents.`
        }
      }
    }

    const rawEngine = optionalString(args, 'engine')
    const title = optionalString(args, 'title')
    const prompt = optionalString(args, 'prompt')
    const role = optionalString(args, 'role') ?? null
    const model = optionalString(args, 'model')
    const rawEffort = optionalString(args, 'reasoning_effort')
    const explicitWorkspace = optionalString(args, 'workspace')
    const rawProjectId = optionalString(args, 'project_id')
    const rawWorkspacePath = optionalString(args, 'workspace_path')
    const baseBranch = optionalString(args, 'base_branch')
    const copyChanges = optionalBoolean(args, 'copy_changes') ?? true
    const keepOpen = optionalBoolean(args, 'keep_open') ?? false

    if (!rawEngine || !isAgentKind(rawEngine)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'invalid_engine',
          error: `Invalid or unknown engine "${rawEngine ?? ''}". Call subagent_list_engines to inspect available engines.`
        }
      }
    }
    const engineKind: AgentKind = rawEngine
    const settings = this.getSettings()
    if (!agentEnabled(settings.enabledAgents, engineKind)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'engine_disabled',
          error: `Engine "${engineKind}" is disabled in TBoat settings. Call subagent_list_engines to see enabled engines.`
        }
      }
    }

    const failures = this.getActiveCircuitFailures(binding.sessionId, engineKind)
    if (failures >= this.circuitBreakerThreshold) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'circuit_broken',
          engine: engineKind,
          error: `Subagent spawn circuit breaker tripped for engine "${engineKind}" after ${failures} consecutive failures. Try another engine, wait for cooldown, or continue directly.`
        }
      }
    }

    if (!title) {
      return {
        isError: true,
        data: { ok: false, code: 'invalid_argument', error: 'title must be a non-empty string.' }
      }
    }
    if (!prompt) {
      return {
        isError: true,
        data: { ok: false, code: 'invalid_argument', error: 'prompt must be a non-empty string.' }
      }
    }
    if (
      explicitWorkspace !== undefined &&
      explicitWorkspace !== 'shared' &&
      explicitWorkspace !== 'worktree' &&
      explicitWorkspace !== 'existing'
    ) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'invalid_argument',
          error: `Invalid workspace "${explicitWorkspace}". Expected "shared", "worktree", or "existing".`
        }
      }
    }
    if (explicitWorkspace === 'existing' && !rawWorkspacePath && !rawProjectId) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'invalid_argument',
          error: 'workspace_path or project_id is required when workspace is "existing".'
        }
      }
    }
    if (
      baseBranch &&
      (baseBranch.startsWith('-') ||
        baseBranch.includes('..') ||
        /[\s\0~^:?*[\]\\]/.test(baseBranch) ||
        baseBranch.includes('@{'))
    ) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'invalid_argument',
          error: `Invalid base_branch "${baseBranch}".`
        }
      }
    }
    if (rawEffort && !VALID_REASONING_EFFORTS.has(rawEffort as ReasoningEffort)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'invalid_argument',
          error: `Invalid reasoning_effort "${rawEffort}". Expected one of low, medium, high, xhigh, max, ultra.`
        }
      }
    }

    // Atomically enforce maxConcurrentChildren & maxTotalSpawns across parallel fan-out spawns
    const admission = await this.withSpawnAdmissionLock(
      binding.sessionId,
      async (): Promise<{ callerSession: LocalSession } | { error: ToolOutcome }> => {
        const callerSession = await this.engine.getSession(binding.sessionId)
        if (!callerSession) {
          return {
            error: {
              isError: true,
              data: { ok: false, code: 'caller_not_found', error: 'Caller session no longer exists.' }
            }
          }
        }

        const allChildren = await this.engine.listSubagentSessions(binding.sessionId)
        const directChildren = allChildren.filter(
          (c) => c.sessionRole === 'subagent' && c.subagentMeta?.parentSessionId === binding.sessionId
        )
        const activeChildren = directChildren.filter((c) => {
          if (this.inFlightCreatedChildIds.has(c.id)) return false
          return ACTIVE_WAIT_STATES.has(this.classifyWaitState(c))
        })
        const inFlight = this.inFlightSpawnsByCaller.get(binding.sessionId) ?? 0
        const maxConcurrent = this.resolveMaxConcurrentChildren()
        if (activeChildren.length + inFlight >= maxConcurrent) {
          return {
            error: {
              isError: true,
              data: {
                ok: false,
                code: 'max_concurrent_children',
                active_count: activeChildren.length + inFlight,
                max_concurrent: maxConcurrent,
                error: `Concurrent subagent limit reached (${activeChildren.length + inFlight}/${maxConcurrent}). Wait for or stop an active subagent before spawning another.`
              }
            }
          }
        }

        const maxTotal = this.resolveMaxTotalSpawns()
        const totalSoFar = Math.max(
          this.totalSpawnsByCaller.get(binding.sessionId) ?? 0,
          directChildren.length
        )
        if (totalSoFar >= maxTotal) {
          return {
            error: {
              isError: true,
              data: {
                ok: false,
                code: 'max_total_spawns',
                total_spawns: totalSoFar,
                max_total_spawns: maxTotal,
                error: `Maximum total subagent spawns per session reached (${totalSoFar}/${maxTotal}).`
              }
            }
          }
        }

        this.inFlightSpawnsByCaller.set(binding.sessionId, inFlight + 1)
        this.totalSpawnsByCaller.set(binding.sessionId, totalSoFar + 1)
        return { callerSession }
      }
    )

    if ('error' in admission) return admission.error
    const { callerSession } = admission
    // In plan mode, omitted workspace must never silently escalate to 'worktree' via Settings default,
    // because adapter auto-approve only prompts when workspace='worktree' is explicitly requested.
    const rawWorkspace: 'shared' | 'worktree' | 'existing' =
      (explicitWorkspace as 'shared' | 'worktree' | 'existing' | undefined) ??
      (callerSession.permissionMode === 'plan' ? 'shared' : this.resolveDefaultWorkspace())

    let spawnSucceeded = false
    let createdChildId: string | null = null
    try {
      const providers = await this.resolveProviders()
      const provider = providers.find((p) => p.id === engineKind)
      if (provider && !provider.installed) {
        return {
          isError: true,
          data: {
            ok: false,
            code: 'engine_not_installed',
            error: `Engine "${engineKind}" is not installed on this machine.`
          }
        }
      }

      const targetCatalogMap = await this.engine
        .getModelCatalog({ agentType: engineKind })
        .catch(() => ({}) as Partial<Record<AgentKind, AgentModelCatalog>>)
      const targetCatalog = targetCatalogMap[engineKind]
      const effectiveAuth = this.resolveEffectiveAuthStatus(provider, targetCatalog)
      if (effectiveAuth === 'unauthenticated') {
        return {
          isError: true,
          data: {
            ok: false,
            code: 'engine_unauthenticated',
            error: `Engine "${engineKind}" is not signed in. Choose another authenticated engine.`
          }
        }
      }

      if (model && targetCatalog?.models && targetCatalog.models.length > 0) {
        if (!targetCatalog.models.some((m) => m.id === model)) {
          const validModels = targetCatalog.models.slice(0, 30).map((m) => m.id)
          return {
            isError: true,
            data: {
              ok: false,
              code: 'invalid_model',
              engine: engineKind,
              valid_models: validModels,
              error: `Model "${model}" is not supported by engine "${engineKind}". Valid models: ${validModels.join(', ')}`
            }
          }
        }
      }

      let targetProject: Project | undefined
      if (rawProjectId) {
        const projRes = this.resolveTargetProject(callerSession, rawProjectId)
        if ('error' in projRes) return projRes.error
        targetProject = projRes.project
      }

      let createdWorktree: PersonalWorktree | undefined
      let resolvedProjectId: string | null = targetProject?.id ?? callerSession.projectId
      let resolvedWorkspacePath: string | null = callerSession.workspacePath
      let resolvedWorktreePath: string | null = callerSession.worktreePath ?? null
      let resolvedWorktreeBranch: string | null = callerSession.worktreeBranch ?? null
      const hasExplicitTarget = Boolean(rawWorkspacePath || targetProject)

      const resolveExplicitTargetCheckout = async (): Promise<
        | {
            workspacePath: string
            worktreePath: string | null
            worktreeBranch: string | null
            projectId: string | null
          }
        | { error: ToolOutcome }
      > => {
        if (rawWorkspacePath) {
          return this.resolveAllowedExistingWorkspace(callerSession, binding, rawWorkspacePath, {
            expectedProject: targetProject
          })
        }
        const defaultCheckout = await this.resolveProjectDefaultCheckout(callerSession, targetProject!)
        const checked = await this.resolveAllowedExistingWorkspace(
          callerSession,
          binding,
          defaultCheckout.rawPath,
          { expectedProject: targetProject }
        )
        if ('error' in checked) return checked
        return {
          workspacePath: checked.workspacePath,
          worktreePath: checked.worktreePath ?? defaultCheckout.worktreePath,
          worktreeBranch: checked.worktreeBranch ?? defaultCheckout.worktreeBranch,
          projectId: checked.projectId ?? targetProject!.id
        }
      }

      if (rawWorkspace === 'existing') {
        const existingCheck = await resolveExplicitTargetCheckout()
        if ('error' in existingCheck) return existingCheck.error
        resolvedWorkspacePath = existingCheck.workspacePath
        resolvedWorktreePath = existingCheck.worktreePath
        resolvedWorktreeBranch = existingCheck.worktreeBranch
        resolvedProjectId = existingCheck.projectId ?? targetProject?.id ?? callerSession.projectId
      } else if (rawWorkspace === 'worktree') {
        let worktreeSourcePath = callerSession.workspacePath
        let worktreeSourceBranch: string | null =
          callerSession.worktreePath === callerSession.workspacePath
            ? (callerSession.worktreeBranch ?? null)
            : null
        if (hasExplicitTarget) {
          const targetCheck = await resolveExplicitTargetCheckout()
          if ('error' in targetCheck) return targetCheck.error
          worktreeSourcePath = targetCheck.workspacePath
          worktreeSourceBranch =
            targetCheck.worktreePath && targetCheck.worktreePath === targetCheck.workspacePath
              ? targetCheck.worktreeBranch
              : null
          resolvedProjectId = targetCheck.projectId ?? targetProject?.id ?? callerSession.projectId
        }
        if (!worktreeSourcePath || !this.personalWorktrees) {
          return {
            isError: true,
            data: {
              ok: false,
              code: 'worktree_unavailable',
              error: hasExplicitTarget
                ? 'Target workspace has no local Git checkout available for worktree isolation. Retry with workspace: "existing" or "shared".'
                : 'Parent session has no local Git workspace available for worktree isolation. Retry with workspace: "shared" or pass project_id / workspace_path.',
              suggestion: 'workspace: "shared"'
            }
          }
        }
        const hasCommit = await runGit(
          worktreeSourcePath,
          ['rev-parse', '--verify', 'HEAD^{commit}'],
          10_000
        )
          .then(() => true)
          .catch(() => false)
        if (!hasCommit) {
          return {
            isError: true,
            data: {
              ok: false,
              code: 'worktree_unavailable',
              error: hasExplicitTarget
                ? `Target workspace "${worktreeSourcePath}" is not a Git repository with at least one commit. Retry with workspace: "existing" or "shared".`
                : 'Parent workspace is not a Git repository with at least one commit. Retry with workspace: "shared".',
              suggestion: 'workspace: "shared"'
            }
          }
        }
        try {
          // Pass parent = undefined so item.sourcePath targets the resolved source checkout directly.
          createdWorktree = await this.personalWorktrees.create(
            worktreeSourcePath,
            {
              copyChanges: baseBranch ? false : copyChanges,
              ...(baseBranch ? { baseBranch } : {})
            },
            undefined,
            worktreeSourceBranch
          )
          resolvedWorkspacePath = createdWorktree.workspacePath
          resolvedWorktreePath = createdWorktree.root
          resolvedWorktreeBranch = createdWorktree.branch
        } catch (err) {
          // Do NOT permanently brick the engine circuit breaker on fixable worktree/branch creation errors
          return {
            isError: true,
            data: {
              ok: false,
              code: 'worktree_create_failed',
              error: `Failed to create isolated worktree: ${err instanceof Error ? err.message : String(err)}`
            }
          }
        }
      } else if (hasExplicitTarget) {
        const targetCheck = await resolveExplicitTargetCheckout()
        if ('error' in targetCheck) return targetCheck.error
        resolvedWorkspacePath = targetCheck.workspacePath
        resolvedWorktreePath = targetCheck.worktreePath
        resolvedWorktreeBranch = targetCheck.worktreeBranch
        resolvedProjectId = targetCheck.projectId ?? targetProject?.id ?? callerSession.projectId
      }

      const cleanupUnusedWorktree = async () => {
        if (!createdWorktree || !this.personalWorktrees) return
        try {
          const preview = await this.personalWorktrees.compare(createdWorktree)
          await this.personalWorktrees.finish(createdWorktree, 'remove', preview.revision)
        } catch {
          // Best-effort cleanup of fresh worktree never handed to an agent
        }
      }

      const parentMessageId = this.engine.getActiveAssistantMessageId(binding.sessionId)
      const catalogModels = targetCatalog?.models ?? []
      const isSupportedModel = (id: string | null | undefined): id is string =>
        Boolean(id && (catalogModels.length === 0 || catalogModels.some((m) => m.id === id)))
      const inheritedCallerModel =
        engineKind === callerSession.agentType && isSupportedModel(callerSession.modelId)
          ? callerSession.modelId
          : null
      const configuredDefaultModel = isSupportedModel(settings.defaultModelByAgent[engineKind])
        ? settings.defaultModelByAgent[engineKind]!
        : null
      const resolvedModelId =
        model ??
        inheritedCallerModel ??
        configuredDefaultModel ??
        targetCatalog?.defaultModelId ??
        catalogModels[0]?.id ??
        null
      const resolvedModelOption = resolvedModelId
        ? catalogModels.find((m) => m.id === resolvedModelId)
        : undefined
      const isSupportedEffort = (
        effort: ReasoningEffort | null | undefined
      ): effort is ReasoningEffort =>
        Boolean(
          effort &&
            (!resolvedModelOption ||
              resolvedModelOption.efforts.length === 0 ||
              resolvedModelOption.efforts.includes(effort))
        )
      const inheritedCallerEffort =
        engineKind === callerSession.agentType &&
        resolvedModelId === callerSession.modelId &&
        isSupportedEffort(callerSession.reasoningEffort)
          ? callerSession.reasoningEffort
          : null
      const configuredDefaultEffort = isSupportedEffort(settings.defaultEffortByAgent[engineKind])
        ? settings.defaultEffortByAgent[engineKind]!
        : null
      const resolvedEffort =
        (rawEffort as ReasoningEffort | undefined) ??
        inheritedCallerEffort ??
        configuredDefaultEffort ??
        (isSupportedEffort(resolvedModelOption?.defaultEffort)
          ? resolvedModelOption!.defaultEffort!
          : null)
      const resolvedServiceTier =
        engineKind === callerSession.agentType
          ? callerSession.serviceTier
          : (settings.defaultServiceTier ?? 'default')

      let child: LocalSession
      try {
        child = await this.engine.createSession(
          {
            spaceKey: callerSession.spaceKey,
            agentType: engineKind,
            modelId: resolvedModelId,
            reasoningEffort: resolvedEffort,
            serviceTier: resolvedServiceTier,
            permissionMode: callerSession.permissionMode,
            projectId: resolvedProjectId,
            workspacePath: resolvedWorkspacePath,
            worktreePath: resolvedWorktreePath,
            worktreeBranch: resolvedWorktreeBranch,
            requirementId: callerSession.requirementId,
            requirementCode: callerSession.requirementCode,
            requirementTitle: callerSession.requirementTitle,
            requirementStageId: callerSession.requirementStageId,
            requirementGroupSessionId: callerSession.requirementGroupSessionId,
            requirementContextEnabled: callerSession.requirementContextEnabled,
            enterpriseProjectId: callerSession.enterpriseProjectId,
            enterpriseDepartmentId: callerSession.enterpriseDepartmentId,
            title: clipText(title, 120),
            titleSource: 'user',
            sessionRole: 'subagent',
            subagentMeta: {
              parentSessionId: binding.sessionId,
              parentMessageId,
              subagentId: '',
              depth: binding.depth + 1,
              role,
              isolation: rawWorkspace === 'worktree' ? 'worktree' : 'shared'
            }
          },
          createdWorktree,
          undefined,
          rawWorkspace === 'shared' && !hasExplicitTarget
            ? {
                additionalDirectories: callerSession.additionalDirectories,
                additionalProjects: callerSession.additionalProjects
              }
            : undefined
        )
        createdChildId = child.id
        this.inFlightCreatedChildIds.add(child.id)
      } catch (err) {
        await cleanupUnusedWorktree()
        this.recordEngineFailure(binding.sessionId, engineKind)
        return {
          isError: true,
          data: {
            ok: false,
            code: 'session_create_failed',
            error: `Failed to create subagent session: ${err instanceof Error ? err.message : String(err)}`
          }
        }
      }

      const now = new Date().toISOString()
      this.engine.mirrorSubagentState(binding.sessionId, parentMessageId, {
        id: child.id,
        source: 'tboat',
        childSessionId: child.id,
        agentType: child.agentType,
        role,
        title: child.title,
        model: child.modelId ?? undefined,
        reasoningEffort: child.reasoningEffort ?? null,
        workspacePath: child.workspacePath,
        worktreeBranch: child.worktreeBranch,
        status: 'running',
        pendingApprovalCount: 0,
        pendingQuestionCount: 0,
        startedAt: now,
        updatedAt: now
      })

      // Track startup context BEFORE sendMessage so async zero-progress turn_failed updates the breaker
      this.childStartupContext.set(child.id, {
        callerSessionId: binding.sessionId,
        engine: engineKind,
        hadProgress: false
      })
      if (keepOpen) {
        this.keepOpenSubagentIds.add(child.id)
      }

      const sendResult = await this.engine.sendMessage(child.id, {
        text: prompt,
        automated: true
      })
      if (!sendResult.ok) {
        const errMsg = sendResult.error ?? 'Failed to start subagent turn.'
        this.childStartupContext.delete(child.id)
        this.keepOpenSubagentIds.delete(child.id)
        this.recordEngineFailure(binding.sessionId, engineKind)
        await cleanupUnusedWorktree()
        await this.engine
          .markSubagentSpawnFailed?.(child.id, errMsg, Boolean(createdWorktree))
          .catch(() => undefined)
        this.engine.mirrorChildSessionToParent(child.id, 'turn_failed', {
          statusOverride: 'errored',
          error: errMsg
        })
        return {
          isError: true,
          data: {
            ok: false,
            code: 'spawn_failed',
            subagent_id: child.id,
            error: errMsg
          }
        }
      }

      spawnSucceeded = true
      const payload: Record<string, unknown> = {
        ok: true,
        subagent_id: child.id,
        session_id: child.id,
        engine: child.agentType,
        model: child.modelId,
        ...(resolvedModelOption?.displayName && resolvedModelOption.displayName !== child.modelId
          ? { model_display_name: resolvedModelOption.displayName }
          : {}),
        reasoning_effort: child.reasoningEffort,
        title: child.title,
        role,
        ...(child.projectId ? { project_id: child.projectId } : {}),
        workspace: rawWorkspace,
        workspace_path: child.workspacePath,
        worktree_branch: child.worktreeBranch,
        ...(createdWorktree ? { worktree_source_path: createdWorktree.sourcePath } : {}),
        ...(keepOpen ? { keep_open: true } : {}),
        ...(rawWorkspace === 'shared'
          ? { coordination_hint: buildSharedWorkspaceCoordinationHint() }
          : {}),
        status: 'running'
      }

      return { data: payload }
    } finally {
      if (createdChildId) {
        this.inFlightCreatedChildIds.delete(createdChildId)
      }
      const nextInFlight = (this.inFlightSpawnsByCaller.get(binding.sessionId) ?? 1) - 1
      if (nextInFlight <= 0) this.inFlightSpawnsByCaller.delete(binding.sessionId)
      else this.inFlightSpawnsByCaller.set(binding.sessionId, nextInFlight)
      if (!spawnSucceeded) {
        const nextTotal = (this.totalSpawnsByCaller.get(binding.sessionId) ?? 1) - 1
        if (nextTotal <= 0) this.totalSpawnsByCaller.delete(binding.sessionId)
        else this.totalSpawnsByCaller.set(binding.sessionId, nextTotal)
      }
    }
  }

  private async handleList(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    const includeFinished = optionalBoolean(args, 'include_finished') ?? true
    const allDescendants = await this.engine.listSubagentSessions(binding.sessionId)
    const directChildren = allDescendants.filter(
      (c) => c.sessionRole === 'subagent' && c.subagentMeta?.parentSessionId === binding.sessionId
    )
    const items = directChildren
      .map((child) => this.buildChildSummary(child))
      .filter((item) => {
        if (includeFinished) return true
        return ACTIVE_WAIT_STATES.has(item.status as SubagentWaitState)
      })
    return {
      data: {
        ok: true,
        subagents: items
      }
    }
  }

  private async handleStatus(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    const subagentId = optionalString(args, 'subagent_id') ?? ''
    const owned = await this.requireOwnedChild(binding, subagentId)
    if ('error' in owned) return owned.error
    const detail = await this.buildChildDetailedStatus(owned.child, { includeWorktreeDiff: true })
    return {
      data: {
        ok: true,
        ...detail
      }
    }
  }

  private async handleWait(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<ToolOutcome> {
    const rawIds = optionalStringArray(args, 'subagent_ids')
    const uniqueIds = Array.from(new Set(rawIds))
    if (uniqueIds.length === 0) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'invalid_argument',
          error: 'subagent_ids must be a non-empty array of owned subagent IDs.'
        }
      }
    }

    const rawMode = optionalString(args, 'mode') ?? 'any'
    if (rawMode !== 'any' && rawMode !== 'all') {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'invalid_argument',
          error: `Invalid mode "${rawMode}". Expected "any" or "all".`
        }
      }
    }
    const mode: 'any' | 'all' = rawMode
    const timeoutMs = clamp(
      optionalNumber(args, 'timeout_ms') ?? DEFAULT_WAIT_TIMEOUT_MS,
      MIN_WAIT_TIMEOUT_MS,
      MAX_WAIT_TIMEOUT_MS
    )

    // Verify ownership of every requested subagent upfront.
    for (const id of uniqueIds) {
      const owned = await this.requireOwnedChild(binding, id)
      if ('error' in owned) return owned.error
    }

    const collectResults = async () => {
      const results: Array<Record<string, unknown>> = []
      for (const id of uniqueIds) {
        const child = await this.engine.getSession(id)
        if (child) {
          const detail = await this.buildChildDetailedStatus(child)
          if (child.sessionRole !== 'subagent') {
            detail.promoted = true
          }
          results.push(detail)
        } else {
          results.push({ subagent_id: id, status: 'cancelled', missing: true })
        }
      }
      return results
    }

    const waitReason = await new Promise<string>((resolve) => {
      let settled = false
      let timer: NodeJS.Timeout | null = null
      const finish = (reason: string) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        this.waiters.delete(waiter)
        signal.removeEventListener('abort', onAbort)
        resolve(reason)
      }
      const onAbort = () => finish('client_aborted')
      const waiter: SubagentWaiter = {
        callerSessionId: binding.sessionId,
        subagentIds: new Set(uniqueIds),
        mode,
        resolve: finish
      }

      if (signal.aborted) {
        finish('client_aborted')
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.waiters.add(waiter)
      timer = setTimeout(() => finish('timeout'), timeoutMs)
      timer.unref?.()

      // Race-free initial check: loop if stateVersion changed while checking.
      const runInitialCheck = async () => {
        while (!settled) {
          const v = this.stateVersion
          const immediate = await this.checkWaiterSatisfied(waiter, 'state_changed')
          if (settled) return
          if (immediate) {
            finish(immediate)
            return
          }
          if (this.stateVersion === v) return
        }
      }
      void runInitialCheck()
    })

    const results = await collectResults()
    return {
      data: {
        ok: true,
        timed_out: waitReason === 'timeout',
        reason: waitReason,
        results
      }
    }
  }

  private async handleRead(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    const subagentId = optionalString(args, 'subagent_id') ?? ''
    const owned = await this.requireOwnedChild(binding, subagentId)
    if ('error' in owned) return owned.error

    const includeToolCalls = optionalBoolean(args, 'include_tool_calls') ?? true
    const includeThinking = optionalBoolean(args, 'include_thinking') ?? false
    const rawCursor = args.cursor
    const parsedCursor =
      typeof rawCursor === 'number' && Number.isFinite(rawCursor)
        ? rawCursor
        : typeof rawCursor === 'string' && rawCursor.trim()
          ? Number(rawCursor.trim())
          : 0
    const startIndex = Number.isFinite(parsedCursor) ? Math.max(0, Math.floor(parsedCursor)) : 0
    const limit = clamp(optionalNumber(args, 'limit') ?? 40, 1, 200)

    const allEntries = buildTraceEntries(owned.child, {
      includeToolCalls,
      includeThinking
    })
    const page = allEntries.slice(startIndex, startIndex + limit)
    const nextIndex = startIndex + page.length
    const hasMore = nextIndex < allEntries.length

    return {
      data: {
        ok: true,
        subagent_id: owned.child.id,
        status: this.classifyWaitState(owned.child),
        total_entries: allEntries.length,
        cursor: startIndex,
        next_cursor: nextIndex,
        has_more: hasMore,
        entries: page
      }
    }
  }

  private async waitForChildIdle(childSessionId: string, timeoutMs: number): Promise<void> {
    const current = await this.engine.getSession(childSessionId)
    if (!current || (current.status !== 'running' && current.status !== 'waiting_approval')) return

    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.idleWaiters.delete(entry)
        resolve()
      }
      const entry: IdleWaiter = { sessionId: childSessionId, resolve: finish }
      this.idleWaiters.add(entry)
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()

      void this.engine.getSession(childSessionId).then((snap) => {
        if (!snap || (snap.status !== 'running' && snap.status !== 'waiting_approval')) {
          finish()
        }
      })
    })
  }

  private async handleSend(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    if (this.isFrozen(binding.sessionId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'read_only_frozen',
          error: 'Sending messages to subagents is disabled during read-only extraction or forked turns.'
        }
      }
    }

    const requestId = optionalString(args, 'request_id')
    if (requestId) {
      let map = this.sendIdempotencyByCaller.get(binding.sessionId)
      const existing = map?.get(requestId)
      if (existing) {
        const outcome = await existing
        if (!outcome.isError) {
          return { data: { ...outcome.data, idempotent_replay: true } }
        }
        return outcome
      }
      if (!map) {
        map = new Map()
        this.sendIdempotencyByCaller.set(binding.sessionId, map)
      }
      const inFlightPromise = this.executeSend(binding, args)
      map.set(requestId, inFlightPromise)
      try {
        const outcome = await inFlightPromise
        if (outcome.isError && map.get(requestId) === inFlightPromise) {
          map.delete(requestId)
        }
        return outcome
      } catch (err) {
        if (map.get(requestId) === inFlightPromise) {
          map.delete(requestId)
        }
        throw err
      }
    }

    return this.executeSend(binding, args)
  }

  private async executeSend(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    const subagentId = optionalString(args, 'subagent_id') ?? ''
    const message = optionalString(args, 'message')
    const interrupt = optionalBoolean(args, 'interrupt') ?? false

    if (!message) {
      return {
        isError: true,
        data: { ok: false, code: 'invalid_argument', error: 'message must be a non-empty string.' }
      }
    }

    const owned = await this.requireOwnedChild(binding, subagentId)
    if ('error' in owned) return owned.error
    const child = owned.child

    let delivery: 'steered' | 'interrupted_and_sent' | 'queued' | 'sent' = 'sent'

    if (child.status === 'running' || child.status === 'waiting_approval') {
      if (interrupt) {
        // Always unblock any pending subagent_ask_parent question before steering or interrupting
        if (this.pendingParentQuestionIdBySubagent.has(child.id)) {
          this.cancelPendingParentQuestion(child.id, 'interrupted')
          this.engine.mirrorChildSessionToParent(child.id, 'parent_question_ended', {
            messageOverride: null
          })
        }
        const steered =
          child.status === 'running'
            ? await this.engine.sendMessage(child.id, { text: message, steer: true })
            : { ok: false }
        if (steered.ok) {
          delivery = 'steered'
        } else if (this.engine.interruptAndSend) {
          const res = await this.engine.interruptAndSend(child.id, {
            text: message,
            automated: true
          })
          if (!res.ok) {
            return {
              isError: true,
              data: {
                ok: false,
                code: 'send_failed',
                error: res.error ?? 'Failed to interrupt and deliver message to subagent.'
              }
            }
          }
          delivery = res.delivery ?? 'interrupted_and_sent'
        } else {
          await this.engine.abortTurn(child.id)
          await this.waitForChildIdle(child.id, INTERRUPT_SETTLE_TIMEOUT_MS)
          const restarted = await this.engine.sendMessage(child.id, {
            text: message,
            automated: true
          })
          if (restarted.ok) {
            delivery = 'interrupted_and_sent'
          } else {
            const queued = await this.engine.enqueueMessage(child.id, {
              text: message,
              automated: true
            })
            if (!queued.ok) {
              return {
                isError: true,
                data: {
                  ok: false,
                  code: 'send_failed',
                  error: queued.error ?? restarted.error ?? 'Failed to deliver message to subagent.'
                }
              }
            }
            delivery = 'queued'
          }
        }
      } else {
        const queued = await this.engine.enqueueMessage(child.id, {
          text: message,
          automated: true
        })
        if (!queued.ok) {
          return {
            isError: true,
            data: {
              ok: false,
              code: 'queue_failed',
              error: queued.error ?? 'Failed to queue follow-up message.'
            }
          }
        }
        delivery = 'queued'
      }
    } else {
      const sent = await this.engine.sendMessage(child.id, {
        text: message,
        automated: true
      })
      if (!sent.ok) {
        return {
          isError: true,
          data: {
            ok: false,
            code: 'send_failed',
            error: sent.error ?? 'Failed to send follow-up message to subagent.'
          }
        }
      }
      delivery = 'sent'
    }

    // Clear stopped/report overlays ONLY after send/enqueue succeeds (P2 #19)
    this.stoppedSubagentIds.delete(child.id)
    this.reportsBySubagentId.delete(child.id)
    this.clearReportedBlockedSigForChild(child.id)
    await this.engine
      .updateSession?.(child.id, { subagentStopped: false, subagentReportDone: null })
      .catch(() => undefined)
    this.stateVersion += 1

    const updated = await this.engine.getSession(child.id)
    const payload: Record<string, unknown> = {
      ok: true,
      subagent_id: child.id,
      delivery,
      status: updated ? this.classifyWaitState(updated) : 'running'
    }

    return { data: payload }
  }

  private async stopSubagentTree(
    subagentId: string,
    visited: Set<string> = new Set()
  ): Promise<string[]> {
    if (visited.has(subagentId)) return []
    visited.add(subagentId)

    const stoppedDescendants: string[] = []
    const descendants = await this.engine.listSubagentSessions(subagentId)
    for (const desc of descendants) {
      if (desc.sessionRole !== 'subagent') continue
      const nested = await this.stopSubagentTree(desc.id, visited)
      stoppedDescendants.push(desc.id, ...nested)
    }

    this.notifyChildStopped(subagentId)
    await this.engine.updateSession?.(subagentId, { subagentStopped: true }).catch(() => undefined)
    await this.engine.abortTurn(subagentId).catch(() => undefined)
    this.engine.mirrorChildSessionToParent(subagentId, 'turn_aborted', {
      statusOverride: 'cancelled'
    })
    return stoppedDescendants
  }

  private async handleStop(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    if (this.isFrozen(binding.sessionId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'read_only_frozen',
          error: 'Stopping subagents is disabled during read-only extraction or forked turns.'
        }
      }
    }

    const subagentId = optionalString(args, 'subagent_id') ?? ''
    const owned = await this.requireOwnedChild(binding, subagentId)
    if ('error' in owned) return owned.error

    const stoppedDescendants = await this.stopSubagentTree(owned.child.id)
    return {
      data: {
        ok: true,
        subagent_id: owned.child.id,
        status: 'cancelled',
        stopped_descendants: stoppedDescendants,
        worktree_preserved: Boolean(owned.child.personalWorktree),
        worktree_branch: owned.child.worktreeBranch ?? null
      }
    }
  }

  private async handleReply(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    if (this.isFrozen(binding.sessionId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'read_only_frozen',
          error: 'Replying to subagents is disabled during read-only extraction or forked turns.'
        }
      }
    }

    const questionId = optionalString(args, 'question_id') ?? ''
    const answer = optionalString(args, 'answer') ?? ''
    if (!questionId || !answer) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'invalid_argument',
          error: 'Both question_id and answer are required.'
        }
      }
    }

    const pending = this.pendingParentQuestionsById.get(questionId)
    if (!pending) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'question_not_found',
          error: `No pending parent question found for question_id "${questionId}".`
        }
      }
    }
    if (pending.parentSessionId !== binding.sessionId) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'forbidden',
          error: 'This question does not belong to a child of the current session.'
        }
      }
    }

    this.resolvePendingParentQuestion(pending, answer)

    return {
      data: {
        ok: true,
        question_id: questionId,
        subagent_id: pending.subagentId,
        delivered: true
      }
    }
  }

  private async handleAskParent(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<ToolOutcome> {
    if (this.isFrozen(binding.sessionId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'read_only_frozen',
          error: 'subagent_ask_parent is disabled during read-only extraction or forked turns.'
        }
      }
    }

    const caller = await this.engine.getSession(binding.sessionId)
    if (!caller || caller.sessionRole !== 'subagent' || !caller.subagentMeta?.parentSessionId) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'child_only_tool',
          error: 'subagent_ask_parent may only be called by a TBoat child subagent session.'
        }
      }
    }

    const question = optionalString(args, 'question')
    if (!question) {
      return {
        isError: true,
        data: { ok: false, code: 'invalid_argument', error: 'question must be a non-empty string.' }
      }
    }
    if (this.pendingParentQuestionIdBySubagent.has(caller.id)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'question_already_pending',
          error: 'This subagent already has a pending parent question.'
        }
      }
    }

    const options = optionalStringArray(args, 'options').slice(0, 12)
    const timeoutMs = clamp(
      optionalNumber(args, 'timeout_ms') ?? DEFAULT_ASK_PARENT_TIMEOUT_MS,
      MIN_ASK_PARENT_TIMEOUT_MS,
      MAX_ASK_PARENT_TIMEOUT_MS
    )
    const questionId = randomUUID()
    const parentSessionId = caller.subagentMeta.parentSessionId
    const createdAt = new Date().toISOString()
    this.notifyChildProgress(caller.id)
    const parentSession = await this.engine.getSession(parentSessionId).catch(() => null)
    const parentHasWaiter = Array.from(this.waiters).some(
      (w) => w.callerSessionId === parentSessionId && w.subagentIds.has(caller.id)
    )
    const parentWasIdleWithoutWaiter =
      !parentHasWaiter &&
      (!parentSession || (parentSession.status !== 'running' && parentSession.status !== 'waiting_approval'))

    const outcome = await new Promise<{ answered: boolean; answer?: string; reason?: string }>(
      (resolve) => {
        let settled = false
        const finish = (res: { answered: boolean; answer?: string; reason?: string }) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          this.pendingParentQuestionsById.delete(questionId)
          this.wokenQuestionIds.delete(questionId)
          if (this.pendingParentQuestionIdBySubagent.get(caller.id) === questionId) {
            this.pendingParentQuestionIdBySubagent.delete(caller.id)
          }
          resolve(res)
        }
        const onAbort = () => finish({ answered: false, reason: 'client_aborted' })
        const timer = setTimeout(() => finish({ answered: false, reason: 'timeout' }), timeoutMs)
        timer.unref?.()

        if (signal.aborted) {
          finish({ answered: false, reason: 'client_aborted' })
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })

        const pending: PendingParentQuestion = {
          questionId,
          subagentId: caller.id,
          parentSessionId,
          question,
          options,
          createdAt,
          resolve: finish,
          timer
        }
        this.pendingParentQuestionsById.set(questionId, pending)
        this.pendingParentQuestionIdBySubagent.set(caller.id, questionId)
        this.stateVersion += 1

        this.engine.mirrorChildSessionToParent(caller.id, 'waiting_parent', {
          statusOverride: 'waiting_parent',
          messageOverride: clipText(question, 300)
        })
        void this.evaluateWaiters(parentSessionId, caller.id, 'waiting_parent')
        void this.maybeWakeParentForQuestion(parentSessionId, pending)
      }
    )

    if (outcome.answered) {
      return {
        data: {
          ok: true,
          question_id: questionId,
          answered: true,
          answer: outcome.answer ?? ''
        }
      }
    }

    this.stateVersion += 1
    this.engine.mirrorChildSessionToParent(caller.id, 'parent_question_ended', {
      messageOverride: null
    })

    return {
      isError: outcome.reason !== 'timeout',
      data: {
        ok: false,
        question_id: questionId,
        answered: false,
        timed_out: outcome.reason === 'timeout',
        reason: outcome.reason ?? 'cancelled',
        ...(outcome.reason === 'timeout' && parentWasIdleWithoutWaiter
          ? { parent_not_waiting: true }
          : {})
      }
    }
  }

  private async handleReportDone(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    if (this.isFrozen(binding.sessionId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'read_only_frozen',
          error: 'subagent_report_done is disabled during read-only extraction or forked turns.'
        }
      }
    }

    const caller = await this.engine.getSession(binding.sessionId)
    if (!caller || caller.sessionRole !== 'subagent' || !caller.subagentMeta?.parentSessionId) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'child_only_tool',
          error: 'subagent_report_done may only be called by a TBoat child subagent session.'
        }
      }
    }

    const rawOutcome = optionalString(args, 'outcome')
    const summary = optionalString(args, 'summary')
    if (rawOutcome !== 'succeeded' && rawOutcome !== 'failed') {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'invalid_argument',
          error: 'outcome must be "succeeded" or "failed".'
        }
      }
    }
    if (!summary) {
      return {
        isError: true,
        data: { ok: false, code: 'invalid_argument', error: 'summary must be a non-empty string.' }
      }
    }

    const filesModified = optionalStringArray(args, 'files_modified').slice(0, 200)
    const report: SubagentReportDone = {
      outcome: rawOutcome,
      summary: clipText(summary, 4_000),
      files_modified: filesModified,
      reported_at: new Date().toISOString()
    }
    this.reportsBySubagentId.set(caller.id, report)
    this.notifyChildProgress(caller.id)
    await this.engine
      .updateSession?.(caller.id, {
        subagentReportDone: {
          outcome: report.outcome,
          summary: report.summary,
          filesModified: report.files_modified,
          reportedAt: report.reported_at
        }
      })
      .catch(() => undefined)
    this.stateVersion += 1

    this.engine.mirrorChildSessionToParent(caller.id, 'report_done', {
      statusOverride: rawOutcome === 'failed' ? 'errored' : 'completed',
      messageOverride: clipText(report.summary, 300),
      ...(rawOutcome === 'failed' ? { error: clipText(report.summary, 300) } : {})
    })
    const parentSessionId = caller.subagentMeta.parentSessionId
    void this.evaluateWaiters(parentSessionId, caller.id, 'report_done').finally(() => {
      void this.evaluateParentClosure(parentSessionId)
    })

    return {
      data: {
        ok: true,
        recorded: true,
        outcome: report.outcome,
        summary: report.summary,
        files_modified: report.files_modified
      }
    }
  }

  private async handleDenyApproval(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    if (this.isFrozen(binding.sessionId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'read_only_frozen',
          error: 'Modifying child approvals is disabled during read-only extraction or forked turns.'
        }
      }
    }

    const subagentId = optionalString(args, 'subagent_id') ?? ''
    const approvalId = optionalString(args, 'approval_id') ?? ''
    const reason = optionalString(args, 'reason')
    if (!approvalId) {
      return {
        isError: true,
        data: { ok: false, code: 'invalid_argument', error: 'approval_id is required.' }
      }
    }

    const owned = await this.requireOwnedChild(binding, subagentId)
    if ('error' in owned) return owned.error

    if (collectPendingQuestions(owned.child).some((q) => q.question_id === approvalId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'human_question_only',
          error: 'human_question_only',
          message: 'Interactive user questions must be answered by the human in TBoat UI.'
        }
      }
    }
    if (!collectPendingApprovals(owned.child).some((a) => a.approval_id === approvalId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'approval_not_pending',
          error: 'approval_not_pending',
          message: `Approval "${approvalId}" is not pending (it may have already been resolved).`
        }
      }
    }
    if (!this.engine.respondApproval) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'unsupported',
          error: 'Engine bridge does not support respondApproval.'
        }
      }
    }

    const result = await this.engine.respondApproval(owned.child.id, approvalId, 'deny')
    if (!result.ok) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'approval_not_pending',
          error: 'approval_not_pending',
          message: result.error ?? `Approval "${approvalId}" was already resolved.`
        }
      }
    }

    let reasonDelivered = false
    if (reason) {
      const note = `Parent coordinator declined approval (${approvalId}): ${reason}`
      const steered = await this.engine
        .sendMessage(owned.child.id, { text: note, steer: true })
        .catch(() => ({ ok: false }))
      if (steered.ok) {
        reasonDelivered = true
      } else {
        const queued = await this.engine
          .enqueueMessage(owned.child.id, { text: note, automated: true })
          .catch(() => ({ ok: false, queuedMessages: [] }))
        reasonDelivered = queued.ok
      }
    }

    return {
      data: {
        ok: true,
        subagent_id: owned.child.id,
        approval_id: approvalId,
        decision: 'decline',
        reason: reason ?? null,
        ...(reason ? { reason_delivered: reasonDelivered } : {})
      }
    }
  }

  private async handleApproveOnce(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    if (this.isFrozen(binding.sessionId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'read_only_frozen',
          error: 'Approving child actions is disabled during read-only extraction or forked turns.'
        }
      }
    }

    if (this.getSettings().subagentAllowCoordinatorApproveOnce !== true) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'coordinator_approve_disabled',
          error: 'coordinator_approve_disabled',
          message: 'Enable "Allow coordinator approve-once" in Settings to use this tool.'
        }
      }
    }

    const subagentId = optionalString(args, 'subagent_id') ?? ''
    const approvalId = optionalString(args, 'approval_id') ?? ''
    const reason = optionalString(args, 'reason')
    if (!approvalId) {
      return {
        isError: true,
        data: { ok: false, code: 'invalid_argument', error: 'approval_id is required.' }
      }
    }

    const owned = await this.requireOwnedChild(binding, subagentId)
    if ('error' in owned) return owned.error

    if (collectPendingQuestions(owned.child).some((q) => q.question_id === approvalId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'human_question_only',
          error: 'human_question_only',
          message: 'Interactive user questions are human-only and cannot be approved by a coordinator.'
        }
      }
    }
    if (!collectPendingApprovals(owned.child).some((a) => a.approval_id === approvalId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'approval_not_pending',
          error: 'approval_not_pending',
          message: `Approval "${approvalId}" is not pending (it may have already been resolved).`
        }
      }
    }
    if (!this.engine.respondApproval) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'unsupported',
          error: 'Engine bridge does not support respondApproval.'
        }
      }
    }

    // Strictly allow-once ONLY (NEVER allow_always / acceptForSession)
    const result = await this.engine.respondApproval(owned.child.id, approvalId, 'allow_once')
    if (!result.ok) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'approval_not_pending',
          error: 'approval_not_pending',
          message: result.error ?? `Approval "${approvalId}" was already resolved.`
        }
      }
    }

    return {
      data: {
        ok: true,
        subagent_id: owned.child.id,
        approval_id: approvalId,
        decision: 'allow_once',
        ...(reason ? { reason } : {})
      }
    }
  }

  private async handleKeepOpen(
    binding: SubagentTokenBinding,
    args: Record<string, unknown>
  ): Promise<ToolOutcome> {
    if (this.isFrozen(binding.sessionId)) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'read_only_frozen',
          error: 'Promoting subagents is disabled during read-only extraction or forked turns.'
        }
      }
    }

    const subagentId = optionalString(args, 'subagent_id') ?? ''
    const owned = await this.requireOwnedChild(binding, subagentId)
    if ('error' in owned) return owned.error

    if (!this.engine.promoteSubagentSession) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'unsupported',
          error: 'Engine bridge does not support promoteSubagentSession.'
        }
      }
    }

    const promoted = await this.engine.promoteSubagentSession(owned.child.id)
    if (!promoted) {
      return {
        isError: true,
        data: {
          ok: false,
          code: 'promote_failed',
          error: `Failed to promote subagent "${owned.child.id}".`
        }
      }
    }

    return {
      data: {
        ok: true,
        promoted: true,
        subagent_id: owned.child.id,
        session_id: promoted.id,
        title: promoted.title
      }
    }
  }
}
